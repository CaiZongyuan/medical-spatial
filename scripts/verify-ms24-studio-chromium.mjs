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
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")

const CORE_PORT = Number(process.env.MS24_CORE_PORT ?? 42401)
const STUDIO_PORT = Number(process.env.MS24_STUDIO_PORT ?? 42402)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`
const WORKSPACE_ID = "ws-crlm-ms24"
const PROJECT_A_ID = "proj-crlm-a"
const PROJECT_B_ID = "proj-crlm-b"
const OWNER_TOKEN = "ms_browser_ms24_owner_session_token_v1"
const RESTRICTED_A_TOKEN = "ms_browser_ms24_restricted_a_token_v1"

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
        return {
          dataRoot,
          ctDir,
          ctFiles,
          segFile: segFiles[0],
        }
      }
    }
  }
  throw new Error("TCIA CRLM-CT-1005 data not found under .scratch/data/tcia-crlm")
}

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
  throw new Error(
    "Pre-installed Playwright Chromium executable not found. Set MS_CHROMIUM_PATH.",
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
    case ".woff2":
      return "font/woff2"
    case ".wasm":
      return "application/wasm"
    default:
      return "application/octet-stream"
  }
}

function startStaticStudioServer(distDir, port) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      const relPath =
        urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const fullPath = resolve(distDir, relPath)
      if (
        !fullPath.startsWith(distDir) ||
        !existsSync(fullPath) ||
        !statSync(fullPath).isFile()
      ) {
        const indexPath = join(distDir, "index.html")
        const html = readFileSync(indexPath)
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(html.byteLength),
          "Cache-Control": "no-store",
        })
        res.end(html)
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
        close: () =>
          new Promise((resolveClose) => server.close(() => resolveClose())),
      })
    })
  })
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`)
  }
}

function buildCoreCredentials() {
  const fullBrowserPerms = [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    SERVICE_PERMISSIONS.PROJECT_READ,
    SERVICE_PERMISSIONS.PROJECT_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
  ]
  const restrictedReadPerms = [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.PROJECT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
  ]
  return [
    {
      token: OWNER_TOKEN,
      principal: {
        actorId: "studio-researcher",
        principalKind: "browser",
        origin: STUDIO_ORIGIN,
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: ["*"],
        permissions: fullBrowserPerms,
      },
    },
    {
      token: RESTRICTED_A_TOKEN,
      principal: {
        actorId: "studio-restricted-a",
        principalKind: "browser",
        origin: STUDIO_ORIGIN,
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: [PROJECT_A_ID],
        permissions: restrictedReadPerms,
      },
    },
  ]
}

async function startCore(workspaceDir, allowedImportRoots) {
  const service = await ensureWorkspaceService({
    workspaceDir,
    workspaceId: WORKSPACE_ID,
    hostName: "ms24-studio-core",
    mode: "standalone",
    port: CORE_PORT,
    persistentWorker: true,
    allowedImportRoots,
    initialCredentials: buildCoreCredentials(),
  })
  assert(service.role === "owner", "Expected fresh owned Core service instance")
  return service
}

async function main() {
  if (!existsSync(join(STUDIO_DIST_DIR, "index.html"))) {
    throw new Error(
      "Built apps/studio/dist not found. Run `pnpm --filter @medical-spatial/studio build` first.",
    )
  }

  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-24")
  const workspaceDir = join(scratchRoot, "crlm-workspace")
  const corruptDcmPath1 = join(scratchRoot, "corrupt-upload-01.dcm")
  const corruptDcmPath2 = join(scratchRoot, "corrupt-upload-02.dcm")
  const reportPath = join(scratchRoot, "ms24-studio-chromium-report.json")

  rmSync(workspaceDir, { recursive: true, force: true })
  mkdirSync(workspaceDir, { recursive: true })
  writeFileSync(
    corruptDcmPath1,
    Buffer.from("NOT_A_VALID_DICOM_STREAM_MS24_SLICE_01", "utf8"),
  )
  writeFileSync(
    corruptDcmPath2,
    Buffer.from("NOT_A_VALID_DICOM_STREAM_MS24_SLICE_02", "utf8"),
  )

  const shots = {
    emptyWorkbench: join(scratchRoot, "chromium-ms24-01-empty-workbench.png"),
    projectAStudy: join(scratchRoot, "chromium-ms24-02-project-a-study.png"),
    imagingLibrary: join(scratchRoot, "chromium-ms24-03-imaging-library.png"),
    ctrlKResume: join(scratchRoot, "chromium-ms24-04-ctrlk-resume.png"),
    restrictedToken: join(scratchRoot, "chromium-ms24-05-restricted-ctrlk.png"),
  }

  let studioServer = null
  let coreService = null
  let browser = null

  const consoleErrors = []
  const pageErrors = []
  let expectAuth401ConsoleError = false
  const trace = []
  const recordStep = (step, details) => {
    const entry = {
      step,
      at: new Date().toISOString(),
      ...details,
    }
    trace.push(entry)
    console.log(`[ms24-e2e] ${step}: ${JSON.stringify(details)}`)
  }

  try {
    studioServer = await startStaticStudioServer(STUDIO_DIST_DIR, STUDIO_PORT)
    coreService = await startCore(workspaceDir, [crlm.dataRoot])
    recordStep("bootstrap_services", {
      studioOrigin: studioServer.origin,
      coreBaseUrl: coreService.baseUrl,
      ctFileCount: crlm.ctFiles.length,
    })

    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu-sandbox"],
    })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 920 },
    })
    const page = await context.newPage()

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text()
        if (expectAuth401ConsoleError && text.includes("401")) {
          return
        }
        consoleErrors.push(text)
      }
    })
    page.on("pageerror", (err) => {
      pageErrors.push(err.message)
    })

    // 1. Open Studio with URL bootstrap token -> verify immediate token scrubbing + empty Warm Atelier workbench
    const bootstrapUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(OWNER_TOKEN)}`
    await page.goto(bootstrapUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="workbench-empty-state"]', {
      timeout: 20_000,
    })

    const currentUrlAfterLoad = page.url()
    assert(
      !currentUrlAfterLoad.includes("token") &&
        !currentUrlAfterLoad.includes(OWNER_TOKEN),
      `URL token was not scrubbed: ${currentUrlAfterLoad}`,
    )

    // Verify Warm Atelier clay light/dark toggle & collapsible left rail
    const lightColors = await page.evaluate(() => {
      const rootStyle = getComputedStyle(document.documentElement)
      return {
        isDark: document.documentElement.classList.contains("dark"),
        sidebarBg: rootStyle.getPropertyValue("--sidebar").trim(),
        paperBg: rootStyle.getPropertyValue("--background").trim(),
        brandClay: rootStyle.getPropertyValue("--brand-clay").trim(),
      }
    })
    assert(!lightColors.isDark, "Expected initial light Warm Atelier clay mode")
    assert(lightColors.brandClay === "#d97757", `Expected clay brand #d97757, got ${lightColors.brandClay}`)

    await page.click('[data-testid="theme-toggle"]')
    const darkState = await page.evaluate(() => ({
      isDark: document.documentElement.classList.contains("dark"),
      paperBg: getComputedStyle(document.documentElement)
        .getPropertyValue("--background")
        .trim(),
    }))
    assert(darkState.isDark, "Expected dark clay theme after toggle")
    assert(darkState.paperBg === "#191919", `Expected dark paper #191919, got ${darkState.paperBg}`)
    await page.click('[data-testid="theme-toggle"]')

    await page.click('[data-testid="sidebar-toggle"]')
    assert(
      (await page.getAttribute('[data-testid="studio-rail"]', "data-collapsed")) ===
        "true",
      "Expected rail to collapse",
    )
    await page.click('[data-testid="sidebar-toggle"]')
    assert(
      (await page.getAttribute('[data-testid="studio-rail"]', "data-collapsed")) ===
        "false",
      "Expected rail to expand",
    )
    await page.waitForTimeout(220)
    await page.screenshot({ path: shots.emptyWorkbench })
    recordStep("empty_workbench_theme_rail", {
      urlScrubbed: true,
      lightColors,
      darkPaperBg: darkState.paperBg,
    })

    // 2. Create Project A & stream-upload real CRLM-CT-1005 CT + DICOM SEG
    await page.click('[data-testid="empty-create-project-btn"]')
    await page.fill('[data-testid="create-project-name-input"]', "肝脏病灶研究项目 A")
    await page.fill('[data-testid="create-project-id-input"]', PROJECT_A_ID)
    await page.click('[data-testid="create-project-submit-btn"]')
    await page.waitForSelector(
      `[data-testid="project-detail-view"][data-project-id="${PROJECT_A_ID}"]`,
      { timeout: 15_000 },
    )

    await page.click('[data-testid="project-empty-import-btn"]')
    await page.fill(
      '[data-testid="import-study-name-input"]',
      "CRLM-CT-1005 肝转移病例 A",
    )
    await page.setInputFiles('[data-testid="import-ct-files-input"]', crlm.ctFiles)
    await page.setInputFiles('[data-testid="import-seg-file-input"]', crlm.segFile)
    await page.click('[data-testid="import-submit-btn"]')

    // Wait for real Core streaming upload + CT decode + SEG import -> auto-open Study View
    const step2Outcome = await Promise.race([
      page
        .waitForSelector(
          `[data-testid="study-workspace-view"][data-project-id="${PROJECT_A_ID}"]`,
          { timeout: 120_000 },
        )
        .then(() => "study"),
      page
        .waitForSelector('[data-testid="import-error-alert"]', {
          timeout: 120_000,
        })
        .then(async () => {
          const text = await page.textContent('[data-testid="import-error-alert"]')
          throw new Error(`Step 2 import failed with UI alert: ${text}`)
        }),
    ])
    assert(step2Outcome === "study", "Expected study view after import")
    await page.waitForSelector('[data-testid="canvas-loaded-scope"]', {
      timeout: 30_000,
    })

    const studyAMeta = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="axial-slice-canvas"]')
      const ctx = canvas?.getContext("2d")
      let nonZeroPixels = 0
      if (canvas && ctx && canvas.width > 0 && canvas.height > 0) {
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] > 0 || data[i + 1] > 0 || data[i + 2] > 0) {
            nonZeroPixels += 1
          }
        }
      }
      const medicalCanvasEl = document.querySelector('[data-testid="medical-canvas"]')
      return {
        projectId: document
          .querySelector('[data-testid="inspector-project-id"]')
          ?.textContent?.trim(),
        volumeRef: document
          .querySelector('[data-testid="inspector-volume-ref"]')
          ?.textContent?.trim(),
        segRef: document
          .querySelector('[data-testid="inspector-seg-ref"]')
          ?.textContent?.trim(),
        sliceCountText: document
          .querySelector('[data-testid="inspector-slice-count"]')
          ?.textContent?.trim(),
        spacingText: document
          .querySelector('[data-testid="inspector-spacing-mm"]')
          ?.textContent?.trim(),
        canvasBg: medicalCanvasEl
          ? getComputedStyle(medicalCanvasEl).backgroundColor
          : "",
        canvasWidth: canvas?.width ?? 0,
        canvasHeight: canvas?.height ?? 0,
        nonZeroPixels,
      }
    })

    assert(studyAMeta.projectId === PROJECT_A_ID, `Expected ${PROJECT_A_ID}`)
    assert(studyAMeta.volumeRef?.includes("@1"), `Missing volumeRef: ${studyAMeta.volumeRef}`)
    assert(studyAMeta.segRef?.includes("@1"), `Missing segRef: ${studyAMeta.segRef}`)
    assert(studyAMeta.nonZeroPixels > 1000, `Expected non-blank rendered CT canvas, got ${studyAMeta.nonZeroPixels}`)
    assert(
      studyAMeta.canvasBg === "rgb(15, 17, 21)",
      `Expected neutral dark medical canvas rgb(15, 17, 21), got ${studyAMeta.canvasBg}`,
    )

    const sliceCountMatch = /(\d+)/.exec(studyAMeta.sliceCountText ?? "")
    const sliceCount = sliceCountMatch ? Number(sliceCountMatch[1]) : 0
    assert(sliceCount === crlm.ctFiles.length, `Expected ${crlm.ctFiles.length} slices, got ${sliceCount}`)

    // Navigate to specific slice position & open independent draft in Project A
    const targetSliceA = Math.min(87, sliceCount - 1)
    await page.locator('[data-testid="slice-slider"]').fill(String(targetSliceA))
    await page.waitForFunction(
      (expected) =>
        document
          .querySelector('[data-testid="slice-indicator"]')
          ?.textContent?.includes(expected),
      `层 ${targetSliceA + 1} / ${sliceCount}`,
      { timeout: 15_000 },
    )
    await page.waitForSelector('[data-testid="canvas-loaded-scope"]', {
      timeout: 20_000,
    })

    await page.click('[data-testid="study-create-draft-btn"]')
    await page.waitForSelector('[data-testid="study-drafts-list"]', {
      timeout: 15_000,
    })
    const draftAId = await page.evaluate(() => {
      const first = document.querySelector('[data-testid^="draft-item-"]')
      return first?.getAttribute("data-testid")?.replace("draft-item-", "") ?? null
    })
    assert(Boolean(draftAId), "Expected independent draft created for Project A")
    await page.screenshot({ path: shots.projectAStudy })
    recordStep("project_a_import_study_draft", {
      ...studyAMeta,
      targetSliceA,
      draftAId,
    })

    // 3. Create Project B & stream-upload the EXACT SAME CRLM-CT-1005 CT + SEG -> independent draft B
    await page.click('[data-testid="sidebar-toggle"]') // expand rail from study view
    await page.click('[data-testid="rail-create-project-btn"]')
    await page.fill('[data-testid="create-project-name-input"]', "肝脏病灶研究项目 B")
    await page.fill('[data-testid="create-project-id-input"]', PROJECT_B_ID)
    await page.click('[data-testid="create-project-submit-btn"]')
    await page.waitForSelector(
      `[data-testid="project-detail-view"][data-project-id="${PROJECT_B_ID}"]`,
      { timeout: 15_000 },
    )

    await page.click('[data-testid="project-empty-import-btn"]')
    await page.fill(
      '[data-testid="import-study-name-input"]',
      "CRLM-CT-1005 肝转移病例 B",
    )
    await page.setInputFiles('[data-testid="import-ct-files-input"]', crlm.ctFiles)
    await page.setInputFiles('[data-testid="import-seg-file-input"]', crlm.segFile)
    await page.click('[data-testid="import-submit-btn"]')

    await page.waitForSelector(
      `[data-testid="study-workspace-view"][data-project-id="${PROJECT_B_ID}"]`,
      { timeout: 120_000 },
    )
    await page.waitForSelector('[data-testid="canvas-loaded-scope"]', {
      timeout: 30_000,
    })

    const targetSliceB = Math.min(24, sliceCount - 1)
    await page.locator('[data-testid="slice-slider"]').fill(String(targetSliceB))
    await page.click('[data-testid="study-create-draft-btn"]')
    await page.waitForSelector('[data-testid="study-drafts-list"]', {
      timeout: 15_000,
    })
    const studyBMeta = await page.evaluate(() => ({
      projectId: document
        .querySelector('[data-testid="inspector-project-id"]')
        ?.textContent?.trim(),
      volumeRef: document
        .querySelector('[data-testid="inspector-volume-ref"]')
        ?.textContent?.trim(),
      segRef: document
        .querySelector('[data-testid="inspector-seg-ref"]')
        ?.textContent?.trim(),
      draftBId:
        document
          .querySelector('[data-testid^="draft-item-"]')
          ?.getAttribute("data-testid")
          ?.replace("draft-item-", "") ?? null,
    }))
    assert(studyBMeta.projectId === PROJECT_B_ID, "Expected Project B scope")
    assert(
      studyBMeta.volumeRef !== studyAMeta.volumeRef,
      `Expected isolated volume IDs between A (${studyAMeta.volumeRef}) and B (${studyBMeta.volumeRef})`,
    )
    assert(
      studyBMeta.segRef !== studyAMeta.segRef,
      `Expected isolated segmentation IDs between A and B`,
    )
    assert(
      studyBMeta.draftBId && studyBMeta.draftBId !== draftAId,
      `Expected isolated draft IDs between A (${draftAId}) and B (${studyBMeta.draftBId})`,
    )
    recordStep("project_b_same_source_isolated_draft", {
      ...studyBMeta,
      targetSliceB,
    })

    // Inspect Imaging Library showing both projects cleanly
    await page.click('[data-testid="sidebar-toggle"]')
    await page.click('[data-testid="nav-library"]')
    await page.waitForSelector('[data-testid="library-studies-list"]', {
      timeout: 15_000,
    })
    const libraryText = await page.textContent('[data-testid="library-studies-list"]')
    assert(
      libraryText?.includes("CRLM-CT-1005 肝转移病例 A") &&
        libraryText?.includes("CRLM-CT-1005 肝转移病例 B"),
      "Expected both Project A and Project B studies in Imaging Library",
    )
    await page.screenshot({ path: shots.imagingLibrary })

    // 4. Slow Project A request race while switching to Project B -> late A MUST NOT overwrite B
    let delayedProjectAResolved = false
    const raceHandler = async (route) => {
      const req = route.request()
      const postData = req.postData() ?? ""
      if (postData.includes(`"${PROJECT_A_ID}"`)) {
        await new Promise((r) => setTimeout(r, 1500))
        await route.continue()
        delayedProjectAResolved = true
        return
      }
      await route.continue()
    }
    await page.route("**/v1/operations/project.inspect", raceHandler)
    await page.click(`[data-testid="rail-project-${PROJECT_A_ID}"]`)
    await page.waitForTimeout(120)
    await page.click(`[data-testid="rail-project-${PROJECT_B_ID}"]`)
    await page.waitForSelector(
      `[data-testid="project-detail-view"][data-project-id="${PROJECT_B_ID}"]`,
      { timeout: 15_000 },
    )
    // Wait until Project A's delayed response has finished arriving
    await page.waitForTimeout(1900)
    const activeProjectAfterRace = await page.getAttribute(
      '[data-testid="project-detail-view"]',
      "data-project-id",
    )
    const activeTitleAfterRace = await page.textContent(
      '[data-testid="project-detail-title"]',
    )
    assert(
      activeProjectAfterRace === PROJECT_B_ID &&
        activeTitleAfterRace?.includes("项目 B"),
      `Late Project A response overwrote Project B: got ${activeProjectAfterRace}`,
    )
    await page.unroute("**/v1/operations/project.inspect", raceHandler)
    recordStep("late_response_race_guard", {
      delayedProjectAResolved,
      activeProjectAfterRace,
    })

    // 5. Ctrl+K search & return directly to Project A's exact recent slice position
    await page.keyboard.press("Control+k")
    await page.waitForSelector('[data-testid="global-search-dialog"]', {
      timeout: 10_000,
    })
    await page.fill('[data-testid="global-search-input"]', "病例 A")
    const recentSelectorA = `[data-testid^="search-recent-${PROJECT_A_ID}-"]`
    await page.waitForSelector(recentSelectorA, { timeout: 10_000 })
    await page.screenshot({ path: shots.ctrlKResume })
    await page.click(recentSelectorA)

    await page.waitForSelector(
      `[data-testid="study-workspace-view"][data-project-id="${PROJECT_A_ID}"]`,
      { timeout: 15_000 },
    )
    const sliceAfterCtrlK = await page.textContent('[data-testid="slice-indicator"]')
    assert(
      sliceAfterCtrlK?.includes(`层 ${targetSliceA + 1} / ${sliceCount}`),
      `Expected Ctrl+K to restore exact slice ${targetSliceA + 1}, got ${sliceAfterCtrlK}`,
    )
    recordStep("ctrlk_search_resume", { sliceAfterCtrlK })

    // 6. Browser reload AND Real Core server restart -> return cleanly to exact Project A / slice position
    await page.reload({ waitUntil: "networkidle" })
    await page.waitForSelector(
      `[data-testid="study-workspace-view"][data-project-id="${PROJECT_A_ID}"]`,
      { timeout: 20_000 },
    )
    await page.waitForSelector('[data-testid="canvas-loaded-scope"]', {
      timeout: 20_000,
    })
    const sliceAfterReload = await page.textContent('[data-testid="slice-indicator"]')
    assert(
      sliceAfterReload?.includes(`层 ${targetSliceA + 1} / ${sliceCount}`),
      `Expected reload to restore slice ${targetSliceA + 1}, got ${sliceAfterReload}`,
    )

    // Restart real Core server on the same workspace
    await coreService.stop()
    coreService = null
    coreService = await startCore(workspaceDir, [crlm.dataRoot])
    await page.reload({ waitUntil: "networkidle" })
    await page.waitForSelector(
      `[data-testid="study-workspace-view"][data-project-id="${PROJECT_A_ID}"]`,
      { timeout: 25_000 },
    )
    await page.waitForSelector('[data-testid="canvas-loaded-scope"]', {
      timeout: 25_000,
    })
    const sliceAfterRestart = await page.textContent('[data-testid="slice-indicator"]')
    assert(
      sliceAfterRestart?.includes(`层 ${targetSliceA + 1} / ${sliceCount}`),
      `Expected Core restart to restore slice ${targetSliceA + 1}, got ${sliceAfterRestart}`,
    )
    recordStep("reload_and_core_restart_recovery", {
      sliceAfterReload,
      sliceAfterRestart,
    })

    // 6b. Delayed draft.create on Study A -> Ctrl+K switch to Study B -> late A MUST NOT hijack Study B or localStorage
    let delayedDraftAResolved = false
    const draftRaceHandler = async (route) => {
      const req = route.request()
      const postData = req.postData() ?? ""
      if (postData.includes(`"${PROJECT_A_ID}"`)) {
        await new Promise((r) => setTimeout(r, 1500))
        await route.continue()
        delayedDraftAResolved = true
        return
      }
      await route.continue()
    }
    await page.route("**/v1/operations/draft.create", draftRaceHandler)
    await page.click('[data-testid="study-create-draft-btn"]')
    await page.waitForTimeout(100)
    await page.keyboard.press("Control+k")
    await page.waitForSelector('[data-testid="global-search-dialog"]', {
      timeout: 10_000,
    })
    await page.fill('[data-testid="global-search-input"]', "病例 B")
    await page.click(`[data-testid^="search-recent-${PROJECT_B_ID}-"]`)
    await page.waitForSelector(
      `[data-testid="study-workspace-view"][data-project-id="${PROJECT_B_ID}"]`,
      { timeout: 15_000 },
    )
    await page.waitForTimeout(1900)
    await page.unroute("**/v1/operations/draft.create", draftRaceHandler)

    const studyBAfterDraftRace = await page.evaluate((wsKey) => {
      const view = document.querySelector('[data-testid="study-workspace-view"]')
      const raw = window.localStorage.getItem(wsKey)
      const persisted = raw ? JSON.parse(raw) : null
      return {
        projectId: view?.getAttribute("data-project-id") ?? null,
        persistedProjectId: persisted?.activeProjectId ?? null,
        persistedStudyProjectId: persisted?.activeStudy?.projectId ?? null,
        persistedDraftId: persisted?.activeStudy?.draftId ?? null,
      }
    }, `medical-spatial:studio:workspace:v1:${WORKSPACE_ID}`)
    assert(
      delayedDraftAResolved &&
        studyBAfterDraftRace.projectId === PROJECT_B_ID &&
        studyBAfterDraftRace.persistedProjectId === PROJECT_B_ID &&
        studyBAfterDraftRace.persistedStudyProjectId === PROJECT_B_ID &&
        studyBAfterDraftRace.persistedDraftId === studyBMeta.draftBId,
      `Late Study A draft.create hijacked Study B: ${JSON.stringify(studyBAfterDraftRace)}`,
    )
    recordStep("late_draft_create_race_guard", {
      delayedDraftAResolved,
      ...studyBAfterDraftRace,
    })

    // Switch back to Study A for Step 7
    await page.keyboard.press("Control+k")
    await page.waitForSelector('[data-testid="global-search-dialog"]', {
      timeout: 10_000,
    })
    await page.fill('[data-testid="global-search-input"]', "病例 A")
    await page.click(`[data-testid^="search-recent-${PROJECT_A_ID}-"]`)
    await page.waitForSelector(
      `[data-testid="study-workspace-view"][data-project-id="${PROJECT_A_ID}"]`,
      { timeout: 15_000 },
    )

    // 7. Failed import -> clear diagnostic error + safe return to Project A without corruption
    await page.click('[data-testid="study-back-project-btn"]')
    await page.waitForSelector(
      `[data-testid="project-detail-view"][data-project-id="${PROJECT_A_ID}"]`,
      { timeout: 15_000 },
    )
    await page.click('[data-testid="project-import-btn"]')
    await page.setInputFiles('[data-testid="import-ct-files-input"]', [
      corruptDcmPath1,
      corruptDcmPath2,
    ])
    await page.click('[data-testid="import-submit-btn"]')
    await page.waitForSelector('[data-testid="import-error-alert"]', {
      timeout: 30_000,
    })
    const importErrorText = await page.textContent('[data-testid="import-error-alert"]')
    assert(
      importErrorText && !containsLocalFilesystemPath(importErrorText),
      `Import error leaked local path or was empty: ${importErrorText}`,
    )
    await page.click('[data-testid="import-return-project-btn"]')
    await page.waitForSelector(
      `[data-testid="project-detail-view"][data-project-id="${PROJECT_A_ID}"]`,
      { timeout: 15_000 },
    )
    const projectATextAfterFailedImport = await page.textContent(
      '[data-testid="project-studies-list"]',
    )
    assert(
      projectATextAfterFailedImport?.includes("CRLM-CT-1005 肝转移病例 A"),
      "Original Project A study was corrupted after failed import",
    )
    recordStep("failed_import_safe_return", {
      importErrorText: importErrorText?.trim(),
      projectAIntact: true,
    })

    // 8. Restricted Project-A-only token in SAME browser context (with stale Project B recents in localStorage!)
    const restrictedUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(RESTRICTED_A_TOKEN)}&view=workbench`
    await page.goto(restrictedUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="workbench-view"]', {
      timeout: 20_000,
    })
    assert(
      !page.url().includes(RESTRICTED_A_TOKEN),
      "Restricted token was not scrubbed from URL",
    )
    const restrictedBodyText = await page.textContent("body")
    assert(
      restrictedBodyText?.includes("肝脏病灶研究项目 A"),
      "Restricted token should still see authorized Project A",
    )
    assert(
      !restrictedBodyText?.includes("肝脏病灶研究项目 B") &&
        !restrictedBodyText?.includes(PROJECT_B_ID) &&
        !restrictedBodyText?.includes("病例 B"),
      "Unauthorized Project B leaked into Workbench for restricted principal!",
    )

    // Verify Ctrl+K strictly excludes unauthorized Project B
    await page.keyboard.press("Control+k")
    await page.waitForSelector('[data-testid="global-search-dialog"]', {
      timeout: 10_000,
    })
    await page.fill('[data-testid="global-search-input"]', "项目 B")
    await page.waitForSelector('[data-testid="global-search-empty"]', {
      timeout: 10_000,
    })
    const searchDialogText = await page.textContent(
      '[data-testid="global-search-dialog"]',
    )
    assert(
      !searchDialogText?.includes("肝脏病灶研究项目 B") &&
        !searchDialogText?.includes(PROJECT_B_ID),
      "Unauthorized Project B leaked into Ctrl+K search!",
    )
    await page.screenshot({ path: shots.restrictedToken })
    recordStep("restricted_token_isolation_ctrlk", {
      projectAVisible: true,
      projectBLeaked: false,
    })

    // 9. Credential switch via ConnectionDialog to invalid 401 token -> stale authorized projects MUST purge from DOM & Ctrl+K
    await page.keyboard.press("Escape")
    await page.click('[data-testid="connection-btn"]')
    await page.waitForSelector('[data-testid="connection-dialog"]', {
      timeout: 10_000,
    })
    await page.fill(
      '[data-testid="conn-token-input"]',
      "ms_browser_revoked_invalid_token_401",
    )
    expectAuth401ConsoleError = true
    await page.click('[data-testid="conn-apply-btn"]')
    await page.waitForSelector('[data-testid="workspace-error-alert"]', {
      timeout: 15_000,
    })
    expectAuth401ConsoleError = false

    const bodyAfter401 = (await page.textContent("body")) ?? ""
    assert(
      bodyAfter401.includes("UNAUTHORIZED"),
      "Expected UNAUTHORIZED diagnostic alert after invalid credential switch",
    )
    assert(
      !bodyAfter401.includes("肝脏病灶研究项目 A") &&
        !bodyAfter401.includes(PROJECT_A_ID) &&
        !bodyAfter401.includes("肝脏病灶研究项目 B"),
      "Stale authorized projects leaked into DOM after 401 credential switch!",
    )
    await page.keyboard.press("Control+k")
    await page.waitForSelector('[data-testid="global-search-empty"]', {
      timeout: 10_000,
    })
    const ctrlKAfter401 =
      (await page.textContent('[data-testid="global-search-dialog"]')) ?? ""
    assert(
      !ctrlKAfter401.includes("肝脏病灶研究项目 A") &&
        !ctrlKAfter401.includes(PROJECT_A_ID),
      "Stale authorized projects leaked into Ctrl+K after 401 credential switch!",
    )
    await page.keyboard.press("Escape")
    recordStep("credential_switch_401_purges_stale_scope", {
      unauthorizedAlertShown: true,
      staleProjectsLeaked: false,
    })

    // Final DOM leak & error invariants
    const finalDomText = (await page.textContent("body")) ?? ""
    assert(
      !containsLocalFilesystemPath(finalDomText),
      "Detected local host filesystem path leak in rendered Studio DOM!",
    )
    assert(
      consoleErrors.length === 0,
      `Unexpected browser console errors: ${consoleErrors.join(" | ")}`,
    )
    assert(
      pageErrors.length === 0,
      `Unexpected browser page errors: ${pageErrors.join(" | ")}`,
    )

    const report = {
      ok: true,
      ticket: "MS-24",
      workspaceId: WORKSPACE_ID,
      sourceDataset: "TCIA CRLM-CT-1005",
      ctSliceCount: sliceCount,
      projectA: {
        projectId: PROJECT_A_ID,
        volumeRef: studyAMeta.volumeRef,
        segRef: studyAMeta.segRef,
        draftId: draftAId,
        spacingText: studyAMeta.spacingText,
        resumedSliceIndex: targetSliceA,
      },
      projectB: {
        projectId: PROJECT_B_ID,
        volumeRef: studyBMeta.volumeRef,
        segRef: studyBMeta.segRef,
        draftId: studyBMeta.draftBId,
        resumedSliceIndex: targetSliceB,
      },
      invariants: {
        urlTokenScrubbed: true,
        clayThemeToggled: true,
        collapsibleRailVerified: true,
        neutralDarkMedicalCanvasRgb: studyAMeta.canvasBg,
        lateResponseGuardPassed: true,
        lateDraftCreateGuardPassed: true,
        reloadAndCoreRestartRecovered: true,
        failedImportReturnedSafely: true,
        restrictedTokenCtrlKIsolated: true,
        credentialSwitch401Purged: true,
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
        localPathLeaks: 0,
      },
      trace,
    }

    assert(
      !containsLocalFilesystemPath(JSON.stringify(report)),
      "Sanity check failed: report JSON contained a local filesystem path!",
    )

    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[ms24-e2e] PASS — full report saved to ${reportPath}`)
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (coreService) await coreService.stop().catch(() => {})
    if (studioServer) await studioServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms24-e2e] FAIL:", err)
  process.exit(1)
})
