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
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")

const CORE_PORT = Number(process.env.MS23_CORE_PORT ?? 46301)
const HOST_PORT = Number(process.env.MS23_HOST_PORT ?? 46302)
const HOST_ORIGIN = `http://127.0.0.1:${HOST_PORT}`
const WORKSPACE_ID = "ws-crlm-ms23"
const PROJECT_A = "proj-crlm-ms23-a"
const PROJECT_B = "proj-crlm-ms23-b"
const TARGET_SLICE_Z = 87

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
  throw new Error("TCIA CRLM-CT-1005 data not found under .scratch/data/")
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
      const relPath =
        urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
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
      resolveStart({
        origin: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((resolveClose) => server.close(() => resolveClose())),
      })
    })
  })
}

async function runCliJson(args) {
  const res = await execFileAsync(process.execPath, [CLI_DIST, ...args], {
    cwd: REPO_ROOT,
    maxBuffer: 32 * 1024 * 1024,
  })
  return JSON.parse(res.stdout)
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`)
  }
}

async function main() {
  if (!existsSync(join(HOST_DIST_DIR, "index.html"))) {
    throw new Error(
      "Built host-example dist not found. Run `pnpm build` first.",
    )
  }

  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-23")
  const workspaceDir = join(scratchRoot, "crlm-workspace")
  const contextFile = join(scratchRoot, "cli-context.json")
  const reportPath = join(scratchRoot, "ms23-embed-chromium-report.json")

  const shotPreviewSubmitting = join(
    scratchRoot,
    "chromium-ms23-01-preview-submitting.png",
  )
  const shotSavedReconciled = join(
    scratchRoot,
    "chromium-ms23-02-saved-reconciled.png",
  )
  const shotOfflinePreview = join(
    scratchRoot,
    "chromium-ms23-03-offline-preserved-preview.png",
  )
  const shotConflictAndRo = join(
    scratchRoot,
    "chromium-ms23-04-readonly-403.png",
  )

  rmSync(workspaceDir, { recursive: true, force: true })
  rmSync(contextFile, { force: true })
  mkdirSync(workspaceDir, { recursive: true })

  let staticServer = null
  let coreService = null
  let browser = null

  try {
    staticServer = await startStaticHostServer(HOST_DIST_DIR, HOST_PORT)
    console.log(`[ms23-e2e] Serving built vanilla host at ${staticServer.origin}`)

    const writerPermissions = [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
      SERVICE_PERMISSIONS.EVENTS_READ,
    ]
    const readOnlyPermissions = [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ASSET_READ,
      SERVICE_PERMISSIONS.EVENTS_READ,
    ]

    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms23-crlm-core",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedImportRoots: [crlm.dataRoot],
      initialCredentials: [
        {
          principal: {
            actorId: "cli-reviewer",
            principalKind: "cli",
            allowedWorkspaces: [WORKSPACE_ID],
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
              SERVICE_PERMISSIONS.HOSTS_MANAGE,
            ],
          },
        },
        {
          principal: {
            actorId: "browser-embed-writer",
            principalKind: "browser",
            origin: HOST_ORIGIN,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_A, PROJECT_B],
            permissions: writerPermissions,
          },
        },
        {
          principal: {
            actorId: "browser-embed-readonly",
            principalKind: "browser",
            origin: HOST_ORIGIN,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_A],
            permissions: readOnlyPermissions,
          },
        },
      ],
    })
    assert(coreService.role === "owner", "Expected fresh owned Core service")
    const cliToken = coreService.issuedCredentials[0].token
    const browserWriteToken = coreService.issuedCredentials[1].token
    const browserReadOnlyToken = coreService.issuedCredentials[2].token
    console.log(`[ms23-e2e] Core service started at ${coreService.baseUrl}`)

    const cliBaseFlags = [
      "--url",
      coreService.baseUrl,
      "--token",
      cliToken,
      "--workspace",
      WORKSPACE_ID,
      "--context-file",
      contextFile,
      "--json",
    ]

    // 1. Seed Study A & Study B with real CRLM-CT-1005 CT + BINARY SEG via CLI
    await runCliJson([
      "project",
      "create",
      "--name",
      "MS-23 Embed Study A",
      "--project-id",
      PROJECT_A,
      "--idempotency-key",
      "ms23-proj-a",
      ...cliBaseFlags,
    ])
    const studyAImportEnv = await runCliJson([
      "study",
      "import",
      "--project",
      PROJECT_A,
      "--path",
      crlm.ctDir,
      "--idempotency-key",
      "ms23-study-a",
      "--wait",
      ...cliBaseFlags,
    ])
    const studyAImport = studyAImportEnv.data.result
    const segAImportEnv = await runCliJson([
      "segmentation",
      "import",
      "--project",
      PROJECT_A,
      "--volume",
      `${studyAImport.volume.id}@${studyAImport.volume.revision}`,
      "--path",
      crlm.segFile,
      "--idempotency-key",
      "ms23-seg-a",
      "--wait",
      ...cliBaseFlags,
    ])
    const segAImport = segAImportEnv.data.result
    console.log(
      `[ms23-e2e] Imported Study A: vol=${studyAImport.volume.id}@${studyAImport.volume.revision}, seg=${segAImport.segmentation.id}@${segAImport.segmentation.revision}`,
    )

    await runCliJson([
      "project",
      "create",
      "--name",
      "MS-23 Embed Study B",
      "--project-id",
      PROJECT_B,
      "--idempotency-key",
      "ms23-proj-b",
      ...cliBaseFlags,
    ])
    const studyBImportEnv = await runCliJson([
      "study",
      "import",
      "--project",
      PROJECT_B,
      "--path",
      crlm.ctDir,
      "--idempotency-key",
      "ms23-study-b",
      "--wait",
      ...cliBaseFlags,
    ])
    const studyBImport = studyBImportEnv.data.result
    const segBImportEnv = await runCliJson([
      "segmentation",
      "import",
      "--project",
      PROJECT_B,
      "--volume",
      `${studyBImport.volume.id}@${studyBImport.volume.revision}`,
      "--path",
      crlm.segFile,
      "--idempotency-key",
      "ms23-seg-b",
      "--wait",
      ...cliBaseFlags,
    ])
    const segBImport = segBImportEnv.data.result
    console.log(
      `[ms23-e2e] Imported Study B: vol=${studyBImport.volume.id}@${studyBImport.volume.revision}, seg=${segBImport.segmentation.id}@${segBImport.segmentation.revision}`,
    )

    // Pick Tumor_1 segment (or Liver) for clear visible edits on z=87
    const targetSegment =
      segAImport.segments.find((s) =>
        s.label.toLowerCase().includes("tumor"),
      ) ?? segAImport.segments[0]
    assert(targetSegment, "Expected at least one segment in CRLM-CT-1005")
    const targetSegmentId = targetSegment.segmentId
    console.log(
      `[ms23-e2e] Target segment: ${targetSegmentId} (${targetSegment.label}, initial voxels=${targetSegment.voxelCount})`,
    )

    // 2. Launch Real Headless Chromium
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: ["--no-sandbox"],
    })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    })
    const page = await context.newPage()

    const consoleErrors = []
    const pageErrors = []
    const fetchedJsChunks = []
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    page.on("pageerror", (err) => {
      pageErrors.push(String(err))
    })
    page.on("response", (resp) => {
      const url = resp.url()
      if (url.startsWith(HOST_ORIGIN) && url.endsWith(".js")) {
        fetchedJsChunks.push(url.slice(HOST_ORIGIN.length))
      }
    })

    // --- SCENARIO 1: Blank Host -> On-Demand Lazy Load ---
    const blankUrl = `${HOST_ORIGIN}/?mode=embed&lazy=true`
    await page.goto(blankUrl, { waitUntil: "networkidle" })
    await page.evaluate(() => window.__MS_HOST_EMBED__.whenReady())

    const stateBeforeLoad = await page.evaluate(() =>
      window.__MS_HOST_EMBED__.getState(),
    )
    assert(
      stateBeforeLoad.toolsLoaded === false,
      "Expected annotation tools NOT loaded before on-demand trigger",
    )
    const chunksBeforeLoad = [...fetchedJsChunks]
    assert(
      !chunksBeforeLoad.some((c) => c.includes("embed-editor")),
      `embed-editor chunk was eagerly loaded before on-demand trigger: ${JSON.stringify(chunksBeforeLoad)}`,
    )

    // Trigger on-demand lazy load via UI button
    await page.click('[data-testid="embed-load-tools-btn"]')
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-tools-loaded="true"]',
    )
    const stateAfterLoad = await page.evaluate(() =>
      window.__MS_HOST_EMBED__.getState(),
    )
    assert(stateAfterLoad.toolsLoaded === true, "Tools failed to load on demand")
    assert(stateAfterLoad.toolsLoadMs > 0, "toolsLoadMs must be positive")
    const chunksAfterLoad = fetchedJsChunks.filter(
      (c) => !chunksBeforeLoad.includes(c),
    )
    assert(
      chunksAfterLoad.some((c) => c.includes("embed-editor")),
      `Expected lazy embed-editor chunk to load on demand; newly fetched chunks: ${JSON.stringify(chunksAfterLoad)}`,
    )
    console.log(
      `[ms23-e2e] On-demand lazy load OK (${stateAfterLoad.toolsLoadMs} ms), lazy chunks=${JSON.stringify(chunksAfterLoad)}`,
    )

    // --- SCENARIO 2: Slow Core Commit + Real Mouse Drag + Preview vs Receipt Timing + CLI & SDK Cross-Check ---
    await page.evaluate(
      async (cfg) => {
        await window.__MS_HOST_EMBED__.openCore(cfg)
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_A,
        sessionToken: browserWriteToken,
        volumeRef: studyAImport.volume,
        segmentationRef: segAImport.segmentation,
        segmentId: targetSegmentId,
        sliceIndex: TARGET_SLICE_Z,
        studySessionId: "study-a-crlm",
        commitDelayMs: 900,
      },
    )
    await page.evaluate(() => {
      window.__MS_HOST_EMBED__.setTool("brush")
      window.__MS_HOST_EMBED__.setRadiusMm(6)
    })

    const draftAId = await page.evaluate(
      () => window.__MS_HOST_EMBED__.getState().editor.draftId,
    )
    assert(draftAId, "Expected Study A draftId to be created")

    // Perform REAL mouse pointerdown -> pointermove -> verify local preview only (0 HTTP) -> pointerup
    const overlayBox = await page
      .locator('[data-testid="ms-embed-editor-overlay"]')
      .boundingBox()
    assert(overlayBox && overlayBox.width > 100, "Overlay canvas missing")

    // Stroke near Tumor_1 on z=87 (around voxel x=140..158, y=175 in 512x512 -> normalized ~0.28..0.31, 0.34)
    const startX = overlayBox.x + overlayBox.width * (142 / 512)
    const startY = overlayBox.y + overlayBox.height * (175 / 512)
    const midX = overlayBox.x + overlayBox.width * (150 / 512)
    const endX = overlayBox.x + overlayBox.width * (158 / 512)

    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(midX, startY, { steps: 3 })
    await page.mouse.move(endX, startY, { steps: 3 })

    // Verify while mouse is down: dirty=true, previewPixelCount > 0, ZERO HTTP commits during drag!
    const midDragState = await page.evaluate(() => ({
      state: window.__MS_HOST_EMBED__.getState().editor,
      requests: window.__MS_HOST_EMBED__.getAppliedCommitRequests().length,
    }))
    assert(
      midDragState.state.status === "dirty" && midDragState.state.dirty === true,
      `Expected status=dirty during drag, got ${midDragState.state.status}`,
    )
    assert(
      midDragState.state.previewPixelCount > 0,
      "Expected non-zero local preview pixels during pointermove",
    )
    assert(
      midDragState.requests === 0 &&
        midDragState.state.httpCommitCallsDuringDrag === 0,
      `Expected 0 HTTP commits during drag, got requests=${midDragState.requests}`,
    )

    // pointerup -> enters submitting while 900ms slow commit runs
    await page.mouse.up()
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-status="submitting"]',
    )
    const submittingState = await page.evaluate(
      () => window.__MS_HOST_EMBED__.getState().editor,
    )
    assert(
      submittingState.unconfirmedCount === 1 &&
        submittingState.previewPixelCount > 0,
      "Expected preview preserved during slow submitting phase",
    )
    await page.screenshot({ path: shotPreviewSubmitting, fullPage: true })

    // Wait for official Core receipt & mask reconciliation
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-status="saved"]',
      { timeout: 20_000 },
    )
    await page.evaluate(
      () => window.__MS_HOST_EMBED__.waitForPendingCommits(),
    )
    // Allow reconciled mask slice reload to settle
    await page.waitForFunction(() => {
      const log = window.__MS_HOST_EMBED__.getEventLog()
      return log.some((e) => e.type === "reconciled")
    })
    await page.screenshot({ path: shotSavedReconciled, fullPage: true })

    const afterStroke1 = await page.evaluate(() => ({
      state: window.__MS_HOST_EMBED__.getState().editor,
      events: window.__MS_HOST_EMBED__.getEventLog(),
      req: window.__MS_HOST_EMBED__.getAppliedCommitRequests()[0],
    }))
    assert(
      afterStroke1.state.status === "saved" &&
        afterStroke1.state.dirty === false &&
        afterStroke1.state.previewPixelCount === 0,
      "Expected clean saved state & 0 residual preview pixels after reconciliation",
    )
    assert(
      afterStroke1.state.draftHead.revision === 2,
      `Expected draft head rev 2, got ${afterStroke1.state.draftHead.revision}`,
    )
    assert(
      afterStroke1.state.lastReceipt.addedVoxels > 0,
      "Expected stroke #1 to add voxels",
    )

    // Extract event timing sequence (preview vs official receipt latency)
    const findFirstEvent = (type) =>
      afterStroke1.events.find((e) => e.type === type)
    const tDown = findFirstEvent("pointerdown").timestampMs
    const tPreview = findFirstEvent("previewUpdated").timestampMs
    const tQueued = findFirstEvent("commitQueued").timestampMs
    const tStarted = findFirstEvent("commitStarted").timestampMs
    const tSucceeded = findFirstEvent("commitSucceeded").timestampMs
    const tReconciled = findFirstEvent("reconciled").timestampMs
    const previewLatencyMs = Math.round((tPreview - tDown) * 100) / 100
    const receiptLatencyMs = Math.round((tSucceeded - tQueued) * 100) / 100
    assert(
      receiptLatencyMs >= 700,
      `Expected slow receipt latency >= 700ms (with 900ms delay), got ${receiptLatencyMs}ms`,
    )

    // REAL CLI CROSS-CHECK: medical draft inspect & medical segmentation read-mask
    const cliInspect1 = (
      await runCliJson([
        "draft",
        "inspect",
        "--project",
        PROJECT_A,
        "--draft",
        draftAId,
        ...cliBaseFlags,
      ])
    ).data
    const browserReceipt1 = afterStroke1.state.lastReceipt
    assert(
      cliInspect1.draft.head.id === browserReceipt1.head.id &&
        cliInspect1.draft.head.revision === browserReceipt1.head.revision,
      `CLI head mismatch: CLI=${JSON.stringify(cliInspect1.draft.head)} vs Browser=${JSON.stringify(browserReceipt1.head)}`,
    )
    assert(
      cliInspect1.edits[0].commandId === browserReceipt1.commandId,
      "CLI commandId mismatch",
    )
    assert(
      cliInspect1.edits[0].addedVoxels === browserReceipt1.addedVoxels &&
        cliInspect1.edits[0].voxelCountAfter ===
          browserReceipt1.voxelCountAfter,
      "CLI addedVoxels / voxelCountAfter mismatch with Browser receipt",
    )
    const cliSegSummary1 = cliInspect1.segmentSummary.find(
      (s) => s.segmentId === targetSegmentId,
    )
    assert(
      cliSegSummary1.voxelCount === browserReceipt1.voxelCountAfter,
      "CLI segmentSummary voxelCount mismatch",
    )

    const cliReadMask1 = (
      await runCliJson([
        "segmentation",
        "read-mask",
        "--project",
        PROJECT_A,
        "--segmentation",
        `${browserReceipt1.head.id}@${browserReceipt1.head.revision}`,
        "--segment",
        targetSegmentId,
        "--z",
        String(TARGET_SLICE_Z),
        ...cliBaseFlags,
      ])
    ).data
    assert(
      cliReadMask1.nonEmptyVoxelCount > 0,
      "CLI read-mask returned empty slice after browser stroke",
    )

    // SAME-STROKE SDK PARITY CHECK: apply exact same stroke via TS SDK on parallel draft from base rev 1
    const sdkClient = createClient({
      baseUrl: coreService.baseUrl,
      token: cliToken,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_A,
    })
    const sdkProjectA = sdkClient.projects.open(PROJECT_A, {
      workspaceId: WORKSPACE_ID,
    })
    const parityDraft = await sdkProjectA.drafts.create({
      base: segAImport.segmentation,
      draftId: "draft-sdk-parity-ms23",
      idempotencyKey: "ms23-sdk-parity-create",
    })
    const sdkStrokeReceipt = await sdkProjectA.drafts.applyStroke({
      draftId: parityDraft.draft.draftId,
      expectedHead: parityDraft.head,
      segmentId: afterStroke1.req.segmentId,
      operation: afterStroke1.req.operation,
      plane: afterStroke1.req.plane,
      sliceIndex: afterStroke1.req.sliceIndex,
      pointsLPS: afterStroke1.req.pointsLPS,
      radiusMm: afterStroke1.req.radiusMm,
      unit: "mm",
      expectedFrameId: afterStroke1.req.expectedFrameId,
      idempotencyKey: "ms23-sdk-parity-stroke-1",
    })
    assert(
      sdkStrokeReceipt.addedVoxels === browserReceipt1.addedVoxels &&
        sdkStrokeReceipt.voxelCountAfter === browserReceipt1.voxelCountAfter &&
        sdkStrokeReceipt.segmentationLogicalDigestSha256 ===
          browserReceipt1.segmentationLogicalDigestSha256,
      `Browser vs SDK identical-stroke parity mismatch! Browser=${browserReceipt1.segmentationLogicalDigestSha256} vs SDK=${sdkStrokeReceipt.segmentationLogicalDigestSha256}`,
    )
    console.log(
      `[ms23-e2e] Stroke #1 Browser == CLI == SDK parity VERIFIED (+${browserReceipt1.addedVoxels} vox, total=${browserReceipt1.voxelCountAfter}, digest=${browserReceipt1.segmentationLogicalDigestSha256.slice(0, 16)}...)`,
    )

    // --- SCENARIO 3: Disconnect -> Preserve Preview -> Reconnect & Same-Key Retry (0 Duplicates) ---
    await page.evaluate(() => {
      window.__MS_HOST_EMBED__.setCommitDelayMs(0)
      window.__MS_HOST_EMBED__.setDisconnectMode(true)
      window.__MS_HOST_EMBED__.performStroke([
        [170, 175],
        [178, 175],
      ])
    })
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-status="error"]',
    )
    const offlineState = await page.evaluate(
      () => window.__MS_HOST_EMBED__.getState().editor,
    )
    assert(
      offlineState.detailedStatus === "offline-paused" &&
        offlineState.previewPixelCount > 0,
      `Expected offline-paused with preserved preview, got ${JSON.stringify(offlineState.detailedStatus)} px=${offlineState.previewPixelCount}`,
    )
    const offlineKey = offlineState.lastError.idempotencyKey
    await page.screenshot({ path: shotOfflinePreview, fullPage: true })

    // Reconnect and click Retry button
    await page.evaluate(() => {
      window.__MS_HOST_EMBED__.setDisconnectMode(false)
    })
    await page.click('[data-testid="embed-retry-btn"]')
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-status="saved"]',
    )
    await page.evaluate(() => window.__MS_HOST_EMBED__.waitForPendingCommits())

    const afterRetry = await page.evaluate(() => ({
      state: window.__MS_HOST_EMBED__.getState().editor,
      reqs: window.__MS_HOST_EMBED__.getAppliedCommitRequests(),
    }))
    const retryAttempt1 = afterRetry.reqs[afterRetry.reqs.length - 2]
    const retryAttempt2 = afterRetry.reqs[afterRetry.reqs.length - 1]
    assert(
      retryAttempt1.idempotencyKey === offlineKey &&
        retryAttempt2.idempotencyKey === offlineKey &&
        retryAttempt1.commandId === retryAttempt2.commandId,
      "Disconnect/reconnect retry did NOT reuse exact same idempotencyKey + commandId!",
    )
    assert(
      afterRetry.state.draftHead.revision === 4,
      // Wait: rev 2 was browser stroke #1, rev 3 was parity draft stroke on same seg artifact, so browser retry is rev 4!
      `Expected revision to advance cleanly by 1 draft edit, got ${afterRetry.state.draftHead.revision}`,
    )
    const cliInspectAfterRetry = (
      await runCliJson([
        "draft",
        "inspect",
        "--project",
        PROJECT_A,
        "--draft",
        draftAId,
        ...cliBaseFlags,
      ])
    ).data
    assert(
      cliInspectAfterRetry.totals.editCount === 2,
      `Expected exactly 2 edits on draftA (0 duplicates), got ${cliInspectAfterRetry.totals.editCount}`,
    )
    console.log(
      `[ms23-e2e] Disconnect -> Reconnect same-key retry OK (key=${offlineKey}, draftA edits=${cliInspectAfterRetry.totals.editCount}, head=@${cliInspectAfterRetry.draft.head.revision})`,
    )

    // --- SCENARIO 4: Same-Draft REVISION_CONFLICT from External SDK Collaborator ---
    const extPointLPS = [
      afterStroke1.req.pointsLPS[0][0],
      afterStroke1.req.pointsLPS[0][1] + 25,
      afterStroke1.req.pointsLPS[0][2],
    ]
    const extStroke = await sdkProjectA.drafts.applyStroke({
      draftId: draftAId,
      expectedHead: cliInspectAfterRetry.draft.head,
      segmentId: targetSegmentId,
      operation: "paint",
      plane: "axial",
      sliceIndex: TARGET_SLICE_Z,
      pointsLPS: [extPointLPS],
      radiusMm: 4,
      unit: "mm",
      idempotencyKey: "ms23-external-conflict-stroke",
    })
    assert(
      extStroke.changed &&
        extStroke.head.revision > cliInspectAfterRetry.draft.head.revision,
      `Expected external stroke to advance draftA revision beyond @${cliInspectAfterRetry.draft.head.revision}, got @${extStroke.head.revision}`,
    )
    console.log(
      `[ms23-e2e] External SDK advanced draftA to @${extStroke.head.revision}`,
    )

    // Browser (still holding stale head) submits a stroke -> real Core returns 409 REVISION_CONFLICT
    await page.evaluate(() => {
      window.__MS_HOST_EMBED__.performStroke([
        [190, 175],
        [196, 175],
      ])
    })
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-detailed-status="conflict"]',
    )
    const conflictState = await page.evaluate(
      () => window.__MS_HOST_EMBED__.getState().editor,
    )
    assert(
      conflictState.lastError.code === "REVISION_CONFLICT" &&
        conflictState.lastError.latestServerHead?.revision ===
          extStroke.head.revision &&
        conflictState.previewPixelCount > 0,
      `Expected REVISION_CONFLICT with latestServerHead=@${extStroke.head.revision} and preserved preview`,
    )

    // Explicit Rebase & Retry resolves conflict cleanly
    await page.click('[data-testid="embed-rebase-btn"]')
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-status="saved"]',
    )
    await page.evaluate(() => window.__MS_HOST_EMBED__.waitForPendingCommits())
    const afterRebaseHead = await page.evaluate(
      () => window.__MS_HOST_EMBED__.getState().editor.draftHead,
    )
    assert(
      afterRebaseHead.revision > extStroke.head.revision,
      "Expected draft head to advance after explicit rebase & retry",
    )
    console.log(
      `[ms23-e2e] Same-draft REVISION_CONFLICT detected & rebased cleanly -> @${afterRebaseHead.revision}`,
    )

    // --- SCENARIO 5: Study Switch Isolation (Slow Study A -> Study B) ---
    await page.evaluate(() => {
      window.__MS_HOST_EMBED__.setCommitDelayMs(900)
      window.__MS_HOST_EMBED__.performStroke([
        [204, 175],
        [210, 175],
      ])
    })
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-status="submitting"]',
    )

    // Immediately switch to Study B while Study A's stroke is still in-flight!
    await page.evaluate(
      async (cfg) => {
        await window.__MS_HOST_EMBED__.switchStudyCore(cfg)
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_B,
        sessionToken: browserWriteToken,
        volumeRef: studyBImport.volume,
        segmentationRef: segBImport.segmentation,
        segmentId: segBImport.segments[0].segmentId,
        sliceIndex: TARGET_SLICE_Z,
        studySessionId: "study-b-crlm",
        commitDelayMs: 0,
      },
    )
    const draftBId = await page.evaluate(
      () => window.__MS_HOST_EMBED__.getState().editor.draftId,
    )
    assert(draftBId && draftBId !== draftAId, "Expected distinct Study B draft")

    // Wait for Study A's slow background commit to arrive and be isolated!
    await page.waitForFunction(
      () =>
        window.__MS_HOST_EMBED__.getState().editor.isolatedDraftReceiptCount >=
        1,
      { timeout: 15_000 },
    )
    const afterSwitchIsolation = await page.evaluate((dA) => ({
      activeB: window.__MS_HOST_EMBED__.getState().editor,
      recA: window.__MS_HOST_EMBED__.getDraftRecord(dA),
    }), draftAId)

    assert(
      afterSwitchIsolation.activeB.draftId === draftBId &&
        afterSwitchIsolation.activeB.draftHead.revision === 1 &&
        afterSwitchIsolation.activeB.status === "saved",
      "Late Study A receipt contaminated Study B!",
    )
    assert(
      afterSwitchIsolation.recA.confirmedHead.revision >
        afterRebaseHead.revision &&
        afterSwitchIsolation.recA.isolatedUpdatesCount === 1,
      "Study A draft record was not updated by isolated late receipt!",
    )
    const cliInspectDraftAAfterSwitch = (
      await runCliJson([
        "draft",
        "inspect",
        "--project",
        PROJECT_A,
        "--draft",
        draftAId,
        ...cliBaseFlags,
      ])
    ).data
    assert(
      cliInspectDraftAAfterSwitch.draft.head.revision ===
        afterSwitchIsolation.recA.confirmedHead.revision,
      "CLI draftA head does not match isolated late receipt head!",
    )
    console.log(
      `[ms23-e2e] Study Switch Isolation OK: Study B stayed at @1 while late Study A receipt updated ONLY draftA -> @${afterSwitchIsolation.recA.confirmedHead.revision}`,
    )

    // --- SCENARIO 6: Save / Export / SubmitReview wait for pending receipts ---
    const flushSummary = await page.evaluate(async () => {
      window.__MS_HOST_EMBED__.setCommitDelayMs(300)
      const t0 = performance.now()
      window.__MS_HOST_EMBED__.performStroke([
        [60, 60],
        [68, 60],
      ])
      const [rSave, rExport, rSubmit] = await Promise.all([
        window.__MS_HOST_EMBED__.flushBeforeAction("save"),
        window.__MS_HOST_EMBED__.flushBeforeAction("export"),
        window.__MS_HOST_EMBED__.flushBeforeAction("submitReview"),
      ])
      const waitMs = Math.round((performance.now() - t0) * 100) / 100
      return {
        waitMs,
        saveHead: rSave.lastFlushAction.head,
        exportHead: rExport.lastFlushAction.head,
        submitHead: rSubmit.lastFlushAction.head,
      }
    })
    assert(
      flushSummary.waitMs >= 250 &&
        flushSummary.saveHead.revision === 2 &&
        flushSummary.exportHead.revision === 2 &&
        flushSummary.submitHead.revision === 2,
      `Expected save/export/submitReview to wait (>=250ms) for rev 2 receipt, got ${JSON.stringify(flushSummary)}`,
    )
    console.log(
      `[ms23-e2e] save / export / submitReview flush barrier OK (waited ${flushSummary.waitMs} ms -> @2)`,
    )

    // --- SCENARIO 7: Server-Enforced Read-Only Host (Real Core 403 PERMISSION_DENIED) ---
    await page.evaluate(
      async (cfg) => {
        await window.__MS_HOST_EMBED__.openCore(cfg)
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_A,
        sessionToken: browserReadOnlyToken,
        volumeRef: studyAImport.volume,
        segmentationRef: segAImport.segmentation,
        draftId: draftAId,
        draftHead: cliInspectDraftAAfterSwitch.draft.head,
        segmentId: targetSegmentId,
        sliceIndex: TARGET_SLICE_Z,
        studySessionId: "study-a-readonly",
        readOnly: true,
        commitDelayMs: 0,
      },
    )
    await page.evaluate(() => {
      window.__MS_HOST_EMBED__.performStroke([[160, 160]])
    })
    await page.waitForSelector(
      '[data-testid="embed-status-banner"][data-status="error"]',
    )
    const roState = await page.evaluate(
      () => window.__MS_HOST_EMBED__.getState().editor,
    )
    assert(
      roState.readOnly === true &&
        roState.lastError.code === "PERMISSION_DENIED" &&
        roState.lastError.httpStatus === 403,
      `Expected real Core 403 PERMISSION_DENIED on read-only host, got ${JSON.stringify(roState.lastError)}`,
    )
    await page.screenshot({ path: shotConflictAndRo, fullPage: true })

    // Verify via CLI that read-only write attempt did NOT mutate draftA
    const cliInspectAfterRo = (
      await runCliJson([
        "draft",
        "inspect",
        "--project",
        PROJECT_A,
        "--draft",
        draftAId,
        ...cliBaseFlags,
      ])
    ).data
    assert(
      cliInspectAfterRo.draft.head.revision ===
        cliInspectDraftAAfterSwitch.draft.head.revision,
      "Read-only write attempt mutated draftA!",
    )
    console.log(
      `[ms23-e2e] Read-only host server-enforced 403 PERMISSION_DENIED verified (draftA unchanged @${cliInspectAfterRo.draft.head.revision})`,
    )

    // --- SCENARIO 8: Clean Unmount & Path-Leak Audit ---
    const domTextBeforeUnmount = await page.evaluate(
      () => document.body.innerText,
    )
    await page.evaluate(() => window.__MS_HOST_EMBED__.unmount())
    const afterUnmount = await page.evaluate(() => ({
      childCount: document.getElementById("viewport-mount-target").children
        .length,
      state: window.__MS_HOST_EMBED__.getState(),
    }))
    assert(
      afterUnmount.childCount === 0,
      `Expected 0 DOM children after unmount, got ${afterUnmount.childCount}`,
    )
    assert(
      afterUnmount.state.disposed === true,
      "Expected host state disposed === true",
    )

    // Assert zero local filesystem path leaks in DOM & CLI JSON
    assert(
      !containsLocalFilesystemPath(domTextBeforeUnmount),
      "Local filesystem path leaked into browser DOM!",
    )
    assert(
      !containsLocalFilesystemPath(JSON.stringify(cliInspect1)),
      "Local filesystem path leaked into CLI draft inspect JSON!",
    )
    const unexpectedConsoleErrors = consoleErrors.filter(
      (msg) =>
        !(
          msg.includes("Failed to load resource") &&
          (msg.includes("409 (Conflict)") || msg.includes("403 (Forbidden)"))
        ),
    )
    assert(
      unexpectedConsoleErrors.length === 0,
      `Unexpected browser console errors: ${JSON.stringify(unexpectedConsoleErrors)}`,
    )
    assert(
      pageErrors.length === 0,
      `Unexpected browser page errors: ${JSON.stringify(pageErrors)}`,
    )

    const report = {
      ok: true,
      dataset: "TCIA CRLM-CT-1005",
      sliceIndex: TARGET_SLICE_Z,
      targetSegmentId,
      targetSegmentLabel: targetSegment.label,
      onDemandLoad: {
        toolsLoadedInitially: stateBeforeLoad.toolsLoaded,
        toolsLoadMs: stateAfterLoad.toolsLoadMs,
        lazyChunksFetched: chunksAfterLoad,
      },
      eventTimingMs: {
        pointerdown: tDown,
        previewUpdated: tPreview,
        commitQueued: tQueued,
        commitStarted: tStarted,
        commitSucceeded: tSucceeded,
        reconciled: tReconciled,
        previewLatencyMs,
        receiptLatencyMs,
        httpCallsDuringDrag: midDragState.requests,
      },
      browserVsCliVsSdkParity: {
        draftId: draftAId,
        revision: browserReceipt1.head.revision,
        commandId: browserReceipt1.commandId,
        browserAddedVoxels: browserReceipt1.addedVoxels,
        cliAddedVoxels: cliInspect1.edits[0].addedVoxels,
        sdkAddedVoxels: sdkStrokeReceipt.addedVoxels,
        browserVoxelCountAfter: browserReceipt1.voxelCountAfter,
        cliVoxelCountAfter: cliSegSummary1.voxelCount,
        sdkVoxelCountAfter: sdkStrokeReceipt.voxelCountAfter,
        browserLogicalDigestSha256:
          browserReceipt1.segmentationLogicalDigestSha256,
        sdkLogicalDigestSha256: sdkStrokeReceipt.segmentationLogicalDigestSha256,
        cliReadMaskSliceNonEmptyVoxels: cliReadMask1.nonEmptyVoxelCount,
        cliReadMaskSliceSha256: cliReadMask1.payloadSha256,
      },
      disconnectReconnect: {
        idempotencyKeyAttempt1: retryAttempt1.idempotencyKey,
        idempotencyKeyAttempt2: retryAttempt2.idempotencyKey,
        sameKeyReused:
          retryAttempt1.idempotencyKey === retryAttempt2.idempotencyKey,
        draftAEditCountAfterRetry: cliInspectAfterRetry.totals.editCount,
      },
      sameDraftConflict: {
        externalHeadRev: extStroke.head.revision,
        detectedErrorCode: conflictState.lastError.code,
        detectedLatestServerHeadRev:
          conflictState.lastError.latestServerHead?.revision ?? null,
        previewPreservedPx: conflictState.previewPixelCount,
        rebasedHeadRev: afterRebaseHead.revision,
      },
      studySwitchIsolation: {
        studyADraftId: draftAId,
        studyBDraftId: draftBId,
        studyBHeadAfterLateA: afterSwitchIsolation.activeB.draftHead,
        studyAHeadUpdatedInBackground:
          afterSwitchIsolation.recA.confirmedHead,
        isolatedDraftReceiptCount:
          afterSwitchIsolation.activeB.isolatedDraftReceiptCount,
      },
      flushBeforeActions: flushSummary,
      readOnlyServerEnforcement: {
        httpStatus: roState.lastError.httpStatus,
        code: roState.lastError.code,
        draftAMutated:
          cliInspectAfterRo.draft.head.revision !==
          cliInspectDraftAAfterSwitch.draft.head.revision,
      },
      cleanup: {
        unmountedChildCount: afterUnmount.childCount,
        disposed: afterUnmount.state.disposed,
        unexpectedConsoleErrorCount: unexpectedConsoleErrors.length,
        expectedHttpErrorLogCount: consoleErrors.length - unexpectedConsoleErrors.length,
        pageErrorCount: pageErrors.length,
        hostPathLeaks: 0,
      },
    }

    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(
      `[ms23-e2e] ALL MS-23 LIVE CHROMIUM + CORE + CLI CHECKS PASSED! Report saved to .scratch/ms-23/ms23-embed-chromium-report.json`,
    )
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (coreService) await coreService.stop().catch(() => {})
    if (staticServer) await staticServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms23-e2e] FAILED:", err)
  process.exit(1)
})
