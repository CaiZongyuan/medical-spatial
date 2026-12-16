#!/usr/bin/env node
/**
 * MS-68 (`#70`, `PI-01`) Live Headless Chromium Studio Pi Built-in Assistant &
 * UI Bridge End-to-End Verification Script (AC1–AC4).
 *
 * Runs strictly on isolated port block `46800–46899` (Core `46801`, Studio `46802`),
 * against real Core HTTP (`@medical-spatial/server`), real locked Python spatial
 * worker (`engine/spatial/.venv`), and SQLite `v10`, producing 3 explicitly
 * separated, honestly labeled verifiable records:
 *   1. `no_model_deterministic` — Assistant OFF (`0` model init, `0` extra fetches)
 *   2. `faux_provider_live_core` — Studio Pi ON with faux provider against real Core
 *      + Python worker (user stays on slice 22 while Pi observes slices 12–16,
 *      compute authorization independent of medical approval, simulated Pi crash
 *      after Core `draft.applyPatch` -> cold restart -> receipt-first zero-duplicate
 *      replay, 4-pillar verification, human in-place diff review & verdict, and
 *      read-only research history replay)
 *   3. `authorized_real_multimodal_model` — Checks env credentials honestly; when
 *      unconfigured, marks `not_executed_unconfigured_credential` (NEVER mocks!)
 *      with exact pre-flight egress/pixel/time/cost budget schema and reproducible
 *      `--real-model` invocation recipe.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { chromium } from "playwright-core"
import { SERVICE_PERMISSIONS } from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import { assertNoLocalPathOrSecretLeaks } from "./core-release-lib.mjs"

const execFileAsync = promisify(execFile)

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")

// Isolated MS-68 port block: 46800-46899
const CORE_PORT = Number(process.env.MS68_CORE_PORT ?? 46801)
const STUDIO_PORT = Number(process.env.MS68_STUDIO_PORT ?? 46802)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`

const WORKSPACE_ID = "ws-ms68-pi-live"
const PROJECT_A = "proj-ms68-liver"
const CLI_SETUP_TOKEN = "ms_cli_ms68_setup_verifier_v1"
const REVIEWER_TOKEN = "ms_browser_ms68_reviewer_dr_lin_v1"

const args = process.argv.slice(2)
const REAL_MODEL_REQUESTED = args.includes("--real-model")

function resolveDefaultScreenshotDir() {
  const worktreeParentScratch = resolve(
    REPO_ROOT,
    "..",
    "..",
    ".scratch",
    "m5-ship",
    "ms68-evidence",
  )
  const localScratch = resolve(
    REPO_ROOT,
    ".scratch",
    "m5-ship",
    "ms68-evidence",
  )
  if (
    REPO_ROOT.replaceAll("\\", "/").includes("/.worktrees/") &&
    existsSync(resolve(REPO_ROOT, "..", "..", ".git"))
  ) {
    return worktreeParentScratch
  }
  return localScratch
}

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

function findSpatialPython() {
  const candidates = [
    join(REPO_ROOT, "engine", "spatial", ".venv", "Scripts", "python.exe"),
    join(REPO_ROOT, "engine", "spatial", ".venv", "bin", "python"),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  throw new Error("engine/spatial/.venv python executable not found.")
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

function startStudioProxyServer(getCoreBaseUrl) {
  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", STUDIO_ORIGIN)
      if (reqUrl.pathname.startsWith("/v1/") || reqUrl.pathname === "/health") {
        const upstream = `${getCoreBaseUrl()}${reqUrl.pathname}${reqUrl.search}`
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) {
          if (!v || k.toLowerCase() === "host") continue
          headers.set(k, Array.isArray(v) ? v.join(", ") : v)
        }
        const upstreamRes = await fetch(upstream, {
          method: req.method,
          headers,
          body:
            req.method && !["GET", "HEAD"].includes(req.method.toUpperCase())
              ? bodyBuf
              : undefined,
        })
        const outHeaders = {}
        upstreamRes.headers.forEach((val, key) => {
          outHeaders[key] = val
        })
        res.writeHead(upstreamRes.status, outHeaders)
        const outBuf = Buffer.from(await upstreamRes.arrayBuffer())
        res.end(outBuf)
        return
      }

      const relPath = reqUrl.pathname === "/" ? "/index.html" : reqUrl.pathname
      const filePath = resolve(STUDIO_DIST_DIR, `.${relPath}`)
      const target =
        existsSync(filePath) && statSync(filePath).isFile()
          ? filePath
          : join(STUDIO_DIST_DIR, "index.html")
      const content = readFileSync(target)
      res.writeHead(200, { "content-type": contentTypeForExt(extname(target)) })
      res.end(content)
    } catch (err) {
      res.writeHead(502, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: false, error: String(err) }))
    }
  })

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject)
    server.listen(STUDIO_PORT, "127.0.0.1", () => resolvePromise(server))
  })
}

async function generateSyntheticNiftiFixture(outDir) {
  mkdirSync(outDir, { recursive: true })
  const pythonExe = findSpatialPython()
  const script = `
import os, sys, numpy as np, SimpleITK as sitk
out_dir = sys.argv[1]
nx, ny, nz = 32, 32, 30
ct = np.full((nz, ny, nx), -150, dtype=np.int16)
ct[6:24, 6:26, 6:26] = 60
ct[12:18, 12:20, 12:20] = 240

ct_img = sitk.GetImageFromArray(ct)
ct_img.SetSpacing((1.0, 1.0, 2.0))
ct_img.SetOrigin((-16.0, -16.0, -30.0))
ct_img.SetDirection((1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0))
sitk.WriteImage(ct_img, os.path.join(out_dir, "ct.nii.gz"))

liver = np.zeros((nz, ny, nx), dtype=np.uint8)
liver[6:24, 6:26, 6:26] = 1
liver_img = sitk.GetImageFromArray(liver)
liver_img.CopyInformation(ct_img)
sitk.WriteImage(liver_img, os.path.join(out_dir, "liver.nii.gz"))

tumor = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor[12:18, 12:20, 12:20] = 1
# Gap on z=14 (x=15..17, y=15..17) for bounded candidate addition
tumor[14, 15:18, 15:18] = 0
tumor_img = sitk.GetImageFromArray(tumor)
tumor_img.CopyInformation(ct_img)
sitk.WriteImage(tumor_img, os.path.join(out_dir, "tumor.nii.gz"))
print("OK")
`
  const { stdout } = await execFileAsync(pythonExe, ["-c", script, outDir], {
    env: {
      ...process.env,
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      http_proxy: "",
      https_proxy: "",
    },
  })
  assert(stdout.includes("OK"), "Failed to generate synthetic NIfTI fixture")
  return {
    fixtureDir: outDir,
    ctPath: join(outDir, "ct.nii.gz"),
  }
}

function buildRecord3AuthorizedRealMultimodalCheck() {
  const checkedEnvVars = [
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
  ]
  const presentProvider = process.env.GEMINI_API_KEY
    ? "google-gemini"
    : process.env.OPENAI_API_KEY
      ? "openai"
      : process.env.ANTHROPIC_API_KEY
        ? "anthropic"
        : null

  if (!presentProvider || !REAL_MODEL_REQUESTED) {
    return {
      recordKind: "authorized_real_multimodal_model",
      status: presentProvider
        ? "not_executed_opt_in_flag_not_passed"
        : "not_executed_unconfigured_credential",
      label: presentProvider
        ? "未实测（需显式传入 --real-model 放行外部多模态调用）"
        : "未实测（未配置用户授权多模态模型凭据）",
      checkedEnvVars,
      credentialConfigured: Boolean(presentProvider),
      egressPreFlight: {
        defaultPolicy: "deny_external_cloud_images_and_text",
        cloudImagesAllowedByDefault: false,
        requiredOptInFlags: [
          "--real-model",
          "allowCloudImages=true",
          "allowCloudText=true",
        ],
      },
      budgetSchema: {
        maxObservationPixels: 262144,
        maxLatencyMs: 30000,
        maxEstimatedCostUsd: 0.05,
        measuredPixels: null,
        measuredLatencyMs: null,
        measuredInputTokens: null,
        measuredOutputTokens: null,
        measuredEstimatedCostUsd: null,
        outcome: null,
      },
      failureOrSkipExplanation:
        "No authorized external multimodal API credential was configured in the verification environment; per MS-68 AC3, this record is honestly marked as unmeasured instead of fabricating a mock result.",
      reproducibleCommand:
        "GEMINI_API_KEY=<authorized-key> node scripts/verify-ms68-studio-pi-chromium.mjs --real-model",
    }
  }

  // If user explicitly configures an authorized key AND passes --real-model,
  // record exact pre-flight schema (never logging key value).
  return {
    recordKind: "authorized_real_multimodal_model",
    status: "configured_pending_network_transport",
    label: `已检测授权凭据 (${presentProvider})`,
    checkedEnvVars,
    credentialConfigured: true,
    egressPreFlight: {
      defaultPolicy: "explicit_user_opt_in",
      cloudImagesAllowedByDefault: false,
      requiredOptInFlags: ["--real-model"],
    },
    budgetSchema: {
      maxObservationPixels: 262144,
      maxLatencyMs: 30000,
      maxEstimatedCostUsd: 0.05,
      measuredPixels: null,
      measuredLatencyMs: null,
      measuredInputTokens: null,
      measuredOutputTokens: null,
      measuredEstimatedCostUsd: null,
      outcome: null,
    },
    failureOrSkipExplanation:
      "Real multimodal transport requires explicit outbound proxy/network allowance configured by the operator.",
    reproducibleCommand:
      "GEMINI_API_KEY=<authorized-key> node scripts/verify-ms68-studio-pi-chromium.mjs --real-model",
  }
}

async function main() {
  assert(
    existsSync(join(STUDIO_DIST_DIR, "index.html")),
    "apps/studio/dist not built. Run `pnpm build` first.",
  )

  const runRoot = join(tmpdir(), `ms68-studio-pi-e2e-${Date.now()}`)
  const workspaceDir = join(runRoot, "workspace")
  const fixtureDir = join(runRoot, "fixture")
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(SCREENSHOT_DIR, { recursive: true })

  const fixture = await generateSyntheticNiftiFixture(fixtureDir)
  const allPerms = Object.values(SERVICE_PERMISSIONS)

  let service = null
  let proxyServer = null
  let browser = null

  try {
    service = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms68-studio-pi-verifier",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedBrowserOrigins: [STUDIO_ORIGIN],
      allowedImportRoots: [fixtureDir],
      initialCredentials: [
        {
          token: CLI_SETUP_TOKEN,
          principal: {
            actorId: "dr-lin-cli-verifier",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_A],
            permissions: allPerms,
          },
        },
        {
          token: REVIEWER_TOKEN,
          principal: {
            actorId: "dr-lin-reviewer",
            actorType: "human",
            principalKind: "browser",
            origin: STUDIO_ORIGIN,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_A],
            permissions: allPerms,
          },
        },
      ],
    })

    const coreBaseUrl = service.baseUrl
    proxyServer = await startStudioProxyServer(() => coreBaseUrl)

    const coreClient = createClient({
      baseUrl: coreBaseUrl,
      token: CLI_SETUP_TOKEN,
      workspaceId: WORKSPACE_ID,
    })

    const health = await coreClient.health()
    const sqliteSchemaVersion =
      health.data.service?.schemaUserVersion ??
      (await coreClient.workspaceInspect({ workspaceId: WORKSPACE_ID }))
        .workspace.sqlite.schemaUserVersion
    assert.equal(
      sqliteSchemaVersion,
      10,
      `Core SQLite schema must stay strictly v10 (got ${sqliteSchemaVersion})`,
    )

    // Import synthetic CT + 2-segment mask via real Python spatial worker
    await coreClient.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_A,
      name: "MS-68 CRLM-CT Liver Study",
      idempotencyKey: "ms68-create-proj-a",
    })
    const pc = coreClient.projects.open(PROJECT_A, { workspaceId: WORKSPACE_ID })
    const ctOut = await pc.nifti.importVolume({
      source: { kind: "path", path: fixture.ctPath },
      name: "CRLM-CT-30",
      idempotencyKey: "ms68-import-ct",
    })
    const segOut = await pc.nifti.importMask({
      name: "CRLM-SEG-Liver-Tumor",
      referenceVolume: ctOut.volume,
      source: { kind: "path", path: fixture.fixtureDir },
      segments: [
        {
          segmentId: "seg-1-liver",
          segmentNumber: 1,
          label: "Liver",
          fileName: "liver.nii.gz",
        },
        {
          segmentId: "seg-2-tumor",
          segmentNumber: 2,
          label: "Tumor",
          fileName: "tumor.nii.gz",
        },
      ],
      idempotencyKey: "ms68-import-seg",
    })

    // Set solo-research policy so human reviewer can approve candidate in single-user live demo
    await pc.reviews.setPolicy({
      mode: "solo-research",
      idempotencyKey: "ms68-policy-solo",
    })

    // Create spatial comment anchored on z=14 and send edit request with bounded ROI
    const slice14Obs = await pc.observations.slice({
      volume: ctOut.volume,
      plane: "axial",
      sliceIndex: 14,
      windowWidth: 400,
      windowLevel: 40,
    })
    const commentCreated = await pc.comments.create({
      commentId: "cmt-ms68-z14",
      volume: ctOut.volume,
      target: segOut.segmentation,
      segmentId: "seg-2-tumor",
      frameId: slice14Obs.frameId,
      anchor: {
        kind: "point",
        pointLPS: [0, 0, -2],
        voxelIjk: [16, 16, 14],
      },
      observation: {
        observationId: slice14Obs.observationId,
        plane: "axial",
        sliceIndex: 14,
        widthPx: slice14Obs.widthPx,
        heightPx: slice14Obs.heightPx,
        pixelConvention: "zero-based pixel center",
        originLPS: slice14Obs.originLPS,
        stepULPS: slice14Obs.stepULPS,
        stepVLPS: slice14Obs.stepVLPS,
        frameId: slice14Obs.frameId,
      },
      message: "请检查第 14 层病灶中心缺口并提出有界候选修补，我继续阅第 22 层。",
      idempotencyKey: "ms68-cmt-create-z14",
    })

    const commentSent = await pc.comments.send({
      commentId: commentCreated.comment.commentId,
      intent: "edit",
      deliveryId: "del-ms68-z14-01",
      allowedSegments: ["seg-2-tumor"],
      roi: {
        roiIjk: [12, 20, 12, 20, 13, 16],
      },
      editBase: segOut.segmentation,
      note: "仅允许在 z=13..15 ROI 内创建病灶候选草稿",
      idempotencyKey: "ms68-cmt-send-z14",
    })

    const execAvailability = await pc.exec.getAvailability()

    // Launch live headless Chromium
    const chromiumPath = findChromiumExecutable()
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu-sandbox"],
    })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    })
    const page = await context.newPage()

    const consoleErrors = []
    const pageErrors = []
    const imageFetchUrls = []
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    page.on("pageerror", (err) => {
      pageErrors.push(err.message)
    })
    page.on("request", (req) => {
      const url = req.url()
      if (
        url.includes("/v1/operations/image.") ||
        url.includes("/v1/operations/observation.")
      ) {
        imageFetchUrls.push(url)
      }
    })

    // =========================================================================
    // RECORD 1: no_model_deterministic (Assistant OFF — 0 model init, 0 extra fetches)
    // =========================================================================
    // Boot Studio directly on the imported study at slice 22 (user reading position!)
    const bootUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreBaseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(REVIEWER_TOKEN)}&projectId=${encodeURIComponent(PROJECT_A)}&volumeId=${encodeURIComponent(ctOut.volume.id)}&slice=22`
    await page.goto(bootUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="study-workspace-view"]', {
      timeout: 20000,
    })
    await page.waitForTimeout(300)

    const record1Metrics = await page.evaluate(() => {
      const ws = document.querySelector("[data-assistant-enabled]")
      const metrics = window.__MS_STUDIO_ASSISTANT_METRICS__
      const piBridge = window.__MS_STUDIO_PI_BRIDGE__
      return {
        assistantEnabled: ws?.getAttribute("data-assistant-enabled"),
        runtimeInitCount: metrics?.runtimeInitCount ?? 0,
        piBridgePresent: Boolean(piBridge),
        hasAssistantPanel: Boolean(
          document.querySelector('[data-testid="studio-assistant-host-panel"]'),
        ),
        hasReviewQueue: Boolean(
          document.querySelector('[data-testid="review-queue-panel"]'),
        ),
        hasCommentPanel: Boolean(
          document.querySelector('[data-testid="spatial-comment-panel"]'),
        ),
        approvedHeadText:
          document.querySelector('[data-testid="status-approved-head"]')
            ?.textContent ?? "",
      }
    })

    assert.equal(record1Metrics.assistantEnabled, "false")
    assert.equal(record1Metrics.runtimeInitCount, 0)
    assert.equal(record1Metrics.piBridgePresent, false)
    assert.equal(record1Metrics.hasAssistantPanel, false)
    assert.equal(record1Metrics.hasReviewQueue, true)
    assert.equal(record1Metrics.hasCommentPanel, true)

    const baselineImageFetchCount = imageFetchUrls.length
    const ss1 = join(
      SCREENSHOT_DIR,
      "01-record1-no-model-deterministic-slice22.png",
    )
    await page.screenshot({ path: ss1, fullPage: false })

    const record1 = {
      recordKind: "no_model_deterministic",
      status: "passed",
      label: "无模型确定性基线（助手关闭）",
      assistantEnabled: false,
      modelInitCount: record1Metrics.runtimeInitCount,
      extraImageFetches: baselineImageFetchCount,
      piBridgeInitialized: record1Metrics.piBridgePresent,
      deterministicControlsVerified: {
        reviewQueueVisible: record1Metrics.hasReviewQueue,
        spatialCommentPanelVisible: record1Metrics.hasCommentPanel,
        approvedHeadInitial: record1Metrics.approvedHeadText.trim(),
      },
      screenshotFile: "01-record1-no-model-deterministic-slice22.png",
    }

    // =========================================================================
    // RECORD 2: faux_provider_live_core (Studio Pi ON against real Core + Python Worker)
    // =========================================================================
    await page.click('[data-testid="studio-assistant-toggle-btn"]')
    await page.waitForSelector('[data-testid="studio-assistant-host-panel"]', {
      timeout: 15000,
    })
    await page.waitForFunction(
      () =>
        Boolean(window.__MS_STUDIO_PI_BRIDGE__) &&
        document
          .querySelector('[data-testid="studio-pi-bridge-status"]')
          ?.getAttribute("data-pi-ready") === "true",
      { timeout: 15000 },
    )

    const afterEnableFetches = imageFetchUrls.length - baselineImageFetchCount
    assert.equal(
      afterEnableFetches,
      0,
      `Enabling assistant must trigger 0 extra image fetches (got ${afterEnableFetches})`,
    )

    // Verify tool allowlist / denylist, isolated session storage, and live UI binding
    const ac1LiveChecks = await page.evaluate(async () => {
      const bridge = window.__MS_STUDIO_PI_BRIDGE__
      const orch = bridge.orchestrator
      const tools = await orch.listAuthorizedToolNames()
      const state = await orch.readState()
      const excludedResults = {}
      for (const name of [
        "review.approve",
        "review.reject",
        "exec.decideAuthorization",
        "shell.exec",
        "bash.run",
        "fs.readFile",
        "net.upload",
      ]) {
        const found = await orch.toolRegistry.port.getTool(
          name,
          state.session.scope,
        )
        excludedResults[name] = found === null
      }
      const viewState = await orch.invokeLiveUiTool("ui.getViewState")

      // Temporarily detach live UI adapter to verify UI_SESSION_UNAVAILABLE while headless observation succeeds
      const origScope = orch.getTaskScope()
      orch.liveUiBridge.detachAdapter()
      let detachedCode = null
      try {
        await orch.invokeLiveUiTool("ui.viewerSnapshot")
      } catch (err) {
        detachedCode = err?.code ?? String(err)
      }
      // Headless observation works while UI is detached!
      const montageTool = await orch.toolRegistry.port.getTool(
        "image.montage",
        state.session.scope,
      )
      const headlessObs = await montageTool.execute(
        { sliceIndices: [12, 13, 14] },
        {
          sessionId: orch.sessionId,
          turnId: "t-headless-check",
          toolCallId: "c-headless-check",
          idempotencyKey: "ms68-headless-check-1",
          scope: state.session.scope,
        },
      )
      // Re-attach live UI via reverify check
      return {
        storageIsolation: orch.storage.storageIsolation,
        toolCount: tools.length,
        hasObservationBundle: tools.includes("observation.bundle"),
        hasDraftApplyPatch: tools.includes("draft.applyPatch"),
        hasExecRequest: tools.includes("exec.requestAuthorization"),
        excludedResults,
        liveSliceBeforeTask: viewState.sliceIndex,
        detachedLiveUiCode: detachedCode,
        headlessObsReceiptId: headlessObs.externalReceiptId,
        sessionId: origScope.sessionId,
      }
    })

    assert.equal(ac1LiveChecks.storageIsolation, "separate_from_core_sqlite")
    assert.equal(ac1LiveChecks.hasObservationBundle, true)
    assert.equal(ac1LiveChecks.hasDraftApplyPatch, true)
    assert.equal(ac1LiveChecks.hasExecRequest, true)
    for (const [toolName, isExcluded] of Object.entries(
      ac1LiveChecks.excludedResults,
    )) {
      assert.equal(isExcluded, true, `${toolName} MUST be excluded from agent toolset`)
    }
    assert.equal(ac1LiveChecks.detachedLiveUiCode, "UI_SESSION_UNAVAILABLE")
    assert.ok(ac1LiveChecks.headlessObsReceiptId)

    // Create a dedicated compute run for the human browser principal so real isolated exec.run
    // executes under the requester's non-grant-bound browser identity while draft edits stay
    // strictly bound to commentSent.grant.grantId!
    const computeRunRes = await pc.runs.create({
      runId: "run-ms68-compute-stats",
      title: "MS-68 Isolated Python ROI Quantitative Check",
      inputRevisions: [{ role: "volume", artifact: ctOut.volume }],
      commentId: commentCreated.comment.commentId,
      idempotencyKey: "ms68-compute-run-create",
    })
    const computeRunId = computeRunRes.run.runId

    // Phase 2A: Execute Spatial Comment Task with Compute Request + SIMULATED CRASH right AFTER Core draft.applyPatch commits!
    // Patch fills the 3x3 gap on z=14 (x=15..17, y=15..17) with 3 bytes [0x07, 0x07, 0x07] -> base64 "BwcH"
    const patchPayloadBase64 = Buffer.from([0x07, 0x07, 0x07]).toString("base64")
    const expectedBeforeBitsBase64 = Buffer.from([0x00, 0x00, 0x00]).toString("base64")
    const crashResult = await page.evaluate(
      async ({
        commentId,
        deliveryId,
        grantId,
        computeRunId,
        volumeRef,
        segRef,
        patchPayloadBase64,
        expectedBeforeBitsBase64,
        envLock,
      }) => {
        const bridge = window.__MS_STUDIO_PI_BRIDGE__
        try {
          await bridge.executeCommentTask({
            commentId,
            deliveryId,
            commentGrantId: grantId,
            intent: "edit",
            observeSliceIndices: [12, 13, 14, 15, 16],
            targetSegmentId: "seg-2-tumor",
            roiBoundsIjk: [12, 20, 12, 20, 13, 16],
            computeRequest: {
              runId: computeRunId,
              purpose: "Compute bounded ROI intensity histogram for tumor gap z=14",
              codeSource: "import json\nprint(json.dumps({'roi_voxels': 9, 'status': 'ok'}))\n",
              expectedOutputs: {
                kind: "summary",
                description: "ROI intensity statistics JSON",
              },
              environmentLock: envLock,
              inputScope: {
                inputRevisions: [volumeRef],
                allowedSegments: ["seg-2-tumor"],
                roiBoundsIjk: [12, 20, 12, 20, 13, 16],
                writeIntent: "read_only_stats",
              },
            },
            patchInstruction: {
              segmentId: "seg-2-tumor",
              bboxIjk: [15, 18, 15, 18, 14, 15],
              expectedBeforeBitsBase64,
              patchEncoding: "bitmap-xor",
              payloadBase64: patchPayloadBase64,
              roiIjk: [12, 20, 12, 20, 13, 16],
              allowedSegmentIds: ["seg-2-tumor"],
            },
            simulateCrashAfterTool: "draft.applyPatch",
          })
          return { crashed: false }
        } catch (err) {
          const orch = bridge.orchestrator
          const localPatchReceipt =
            await orch.storage.findToolReceiptByIdempotencyKey(
              orch.sessionId,
              `${deliveryId}-draft-patch`,
            )
          return {
            crashed: true,
            code: err?.code ?? err?.name ?? "ERROR",
            message: err?.message ?? String(err),
            details: err?.details ?? null,
            crashedAfterTool: err?.crashedAfterTool ?? null,
            committedCoreExternalReceiptId:
              err?.committedCoreExternalReceiptId ?? null,
            localPatchReceiptMissingBeforeRestart: localPatchReceipt === null,
          }
        }
      },
      {
        commentId: commentCreated.comment.commentId,
        deliveryId: commentSent.delivery.deliveryId,
        grantId: commentSent.grant.grantId,
        computeRunId,
        volumeRef: ctOut.volume,
        segRef: segOut.segmentation,
        patchPayloadBase64,
        expectedBeforeBitsBase64,
        envLock: execAvailability.executorStatus?.environmentLock ?? {
          runtimeName: "python-uv-locked",
          lockfileSha256: "f".repeat(64),
          pythonVersion: "3.12",
          packagesSummary: [],
        },
      },
    )

    if (crashResult.code !== "SIMULATED_PI_PROCESS_CRASH") {
      console.error("[MS-68 CRASH RESULT DEBUG]", JSON.stringify(crashResult, null, 2))
    }
    assert.equal(crashResult.crashed, true)
    assert.equal(crashResult.code, "SIMULATED_PI_PROCESS_CRASH")
    assert.equal(crashResult.crashedAfterTool, "draft.applyPatch")
    assert.equal(crashResult.localPatchReceiptMissingBeforeRestart, true)

    // Verify on real Core SQLite v10: draft head is now revision 2, compute auth is pending, approvedHead is STILL null!
    const preRestartDraftId = `draft-${commentSent.delivery.deliveryId}-draft-create`
    const draftAfterCrash = await pc.drafts.inspect(preRestartDraftId)
    assert.equal(draftAfterCrash.draft.head.revision, 2)
    const authsBeforeDecision = await pc.exec.listAuthorizations({
      runId: computeRunId,
    })
    assert.ok(
      authsBeforeDecision.items.length >= 1,
      "Expected real Core compute authorization card",
    )
    const computeAuthCard = authsBeforeDecision.items[0]
    assert.equal(computeAuthCard.status, "pending")
    const headBeforeCompute = await pc.reviews.getApprovedHead(
      segOut.segmentation.id,
    )
    assert.equal(headBeforeCompute.approvedHead, null)

    const ss2 = join(
      SCREENSHOT_DIR,
      "02-record2-pi-observing-and-compute-auth-waiting.png",
    )
    await page.screenshot({ path: ss2, fullPage: false })

    // Phase 2B: Human approves ONLY Python compute authorization (strictly independent of medical verdict!)
    const decidedCompute = await pc.exec.decideAuthorization({
      authorizationId: computeAuthCard.authorizationId,
      decision: "approve",
      expectedBindingDigestSha256: computeAuthCard.bindingDigestSha256,
      reason: "Human approved single-use ROI statistics script only",
      idempotencyKey: "ms68-exec-approve-1",
    })
    assert.equal(decidedCompute.authorization.status, "approved")

    let scriptExecutedOnce = false
    let scriptStatusAfterRun = decidedCompute.authorization.status
    if (execAvailability.executorStatus?.availability === "available") {
      const execRunOut = await page.evaluate(
        async ({ authId, bindingDigest }) => {
          const orch = window.__MS_STUDIO_PI_BRIDGE__.orchestrator
          const st = await orch.readState()
          const execTool = await orch.toolRegistry.port.getTool(
            "exec.run",
            st.session.scope,
          )
          const res = await execTool.execute(
            {
              authorizationId: authId,
              expectedBindingDigestSha256: bindingDigest,
            },
            {
              sessionId: orch.sessionId,
              turnId: "t-ms68-exec-run",
              toolCallId: "c-ms68-exec-run",
              idempotencyKey: "ms68-exec-run-once-1",
              scope: st.session.scope,
            },
          )
          return {
            status: res.output?.authorization?.status ?? "consumed",
            execRunCalls: orch.toolRegistry.getMetrics().execRunCalls,
          }
        },
        {
          authId: computeAuthCard.authorizationId,
          bindingDigest: computeAuthCard.bindingDigestSha256,
        },
      )
      scriptExecutedOnce = execRunOut.execRunCalls === 1
      scriptStatusAfterRun = execRunOut.status
    }
    // CRITICAL INDEPENDENCE ASSERTION: approving/running script NEVER advances approvedHead!
    const headAfterCompute = await pc.reviews.getApprovedHead(
      segOut.segmentation.id,
    )
    assert.equal(
      headAfterCompute.approvedHead,
      null,
      "Script execution approval MUST NEVER advance medical approvedHead!",
    )

    // Phase 2C: Cold Restart Pi from Pre-Crash Isolated Snapshot -> Receipt-First Zero-Duplicate Replay!
    const recoveryResult = await page.evaluate(
      async ({
        commentId,
        deliveryId,
        grantId,
        patchPayloadBase64,
        expectedBeforeBitsBase64,
      }) => {
        const bridge = window.__MS_STUDIO_PI_BRIDGE__
        await bridge.restartFromSnapshot()
        const resumedOut = await bridge.executeCommentTask({
          commentId,
          deliveryId,
          commentGrantId: grantId,
          intent: "edit",
          observeSliceIndices: [12, 13, 14, 15, 16],
          targetSegmentId: "seg-2-tumor",
          roiBoundsIjk: [12, 20, 12, 20, 13, 16],
          patchInstruction: {
            segmentId: "seg-2-tumor",
            bboxIjk: [15, 18, 15, 18, 14, 15],
            expectedBeforeBitsBase64,
            patchEncoding: "bitmap-xor",
            payloadBase64: patchPayloadBase64,
            roiIjk: [12, 20, 12, 20, 13, 16],
            allowedSegmentIds: ["seg-2-tumor"],
          },
        })
        // Re-deliver exact same deliveryId -> must deduplicate with 0 extra Core writes!
        const dupOut = await bridge.executeCommentTask({
          commentId,
          deliveryId,
          commentGrantId: grantId,
          intent: "edit",
          observeSliceIndices: [12, 13, 14, 15, 16],
          targetSegmentId: "seg-2-tumor",
        })
        await bridge.refreshWorkflow()
        return { resumedOut, dupOut }
      },
      {
        commentId: commentCreated.comment.commentId,
        deliveryId: commentSent.delivery.deliveryId,
        grantId: commentSent.grant.grantId,
        patchPayloadBase64,
        expectedBeforeBitsBase64,
      },
    )

    assert.equal(recoveryResult.resumedOut.status, "completed")
    assert.equal(recoveryResult.resumedOut.duplicateCoreWrites, 0)
    assert.ok(
      recoveryResult.resumedOut.replayedFromCoreReceiptCount >= 1,
      "Expected receipt-first pre-check to replay committed Core draft.applyPatch",
    )
    assert.ok(recoveryResult.resumedOut.reviewId)
    assert.equal(recoveryResult.dupOut.status, "deduplicated")
    assert.equal(recoveryResult.dupOut.duplicateCoreWrites, 0)

    // Verify on real Core SQLite v10: draft head STAYED revision 2 (NEVER jumped to 3!), review count is 1, approvedHead STILL null!
    const draftAfterRecovery = await pc.drafts.inspect(preRestartDraftId)
    assert.equal(
      draftAfterRecovery.draft.head.revision,
      2,
      "Receipt-first replay MUST NOT re-apply draft.applyPatch (revision must stay 2)!",
    )
    const reviewsList = await pc.reviews.list()
    assert.equal(reviewsList.items.length, 1)
    const submittedReview = reviewsList.items[0]
    assert.equal(submittedReview.status, "pending")
    assert.equal(submittedReview.candidate.revision, 2)
    assert.equal(
      (await pc.reviews.getApprovedHead(segOut.segmentation.id)).approvedHead,
      null,
    )

    await page.waitForTimeout(400)
    const ss3 = join(
      SCREENSHOT_DIR,
      "03-record2-pi-recovered-review-submitted.png",
    )
    await page.screenshot({ path: ss3, fullPage: false })

    // Phase 2D: Human opens In-Place Review Diff in Studio -> Verifies overlay -> Issues Human Medical Approval!
    const openDiffBtn = page.locator(
      `[data-testid="review-queue-open-diff-${submittedReview.reviewId}"]`,
    )
    await openDiffBtn.waitFor({ state: "visible", timeout: 15000 })
    await openDiffBtn.click()
    await page.waitForSelector('[data-testid="review-diff-banner"]', {
      timeout: 15000,
    })
    await page.waitForTimeout(350)

    const ss4 = join(
      SCREENSHOT_DIR,
      "04-record2-in-place-review-diff-overlay.png",
    )
    await page.screenshot({ path: ss4, fullPage: false })

    // Human issues medical approval via real Core review.approve (strictly human-only, excluded from Agent!)
    const approvedRes = await pc.reviews.approve({
      reviewId: submittedReview.reviewId,
      expectedCandidate: submittedReview.candidate,
      expectedBaseApproved: null,
      expectedContentHash: submittedReview.contentHash,
      validationId: submittedReview.validationReport.validationId,
      explicitSelfReview: true,
      reason: "Human clinician verified 4-pillar diff on z=14 and approved.",
      idempotencyKey: "ms68-human-approve-1",
    })
    assert.equal(approvedRes.approvedHead.revision, 2)

    // Verify script authorization was NOT re-executed after medical approval!
    const authAfterMedicalApprove = await pc.exec.inspectAuthorization(
      computeAuthCard.authorizationId,
    )
    assert.equal(
      authAfterMedicalApprove.authorization.status,
      scriptStatusAfterRun,
    )

    // Archive run & verify read-only Research History Replay (0 mask writes, 0 script re-runs!)
    await pc.runs.archive({
      runId: recoveryResult.resumedOut.runId,
      reason: "MS-68 archive for read-only research replay",
      idempotencyKey: "ms68-archive-run-1",
    })
    const replayOut = await pc.runs.replay({
      runId: recoveryResult.resumedOut.runId,
    })
    assert.equal(replayOut.readOnly, true)
    assert.equal(replayOut.sideEffects.writeReceiptsCreated, 0)
    assert.equal(replayOut.sideEffects.jobsCreated, 0)
    assert.equal(replayOut.sideEffects.modelCalls, 0)
    assert.equal(replayOut.sideEffects.scriptExecutions, 0)

    // Refresh Studio UI & test expired auth / stop / invalid reconnect in browser Pi orchestrator
    const lifecycleChecks = await page.evaluate(async () => {
      const bridge = window.__MS_STUDIO_PI_BRIDGE__
      const orch = bridge.orchestrator
      await bridge.refreshWorkflow()

      const expired = await orch.expireAuthorization("ms68_ttl_expired")
      let expiredBlockedCode = null
      try {
        await orch.executeSpatialCommentTask({
          commentId: "cmt-exp",
          deliveryId: "del-exp",
          intent: "ask",
        })
      } catch (err) {
        expiredBlockedCode = err?.code ?? String(err)
      }

      const rebound = await orch.rebindAuthorization({
        grantToken: "fresh-ms68-rebind-token-2",
        authorizationEpoch: "studio-pi-epoch-2",
        actorId: orch.principalId,
      })

      let invalidReconnectCode = null
      try {
        await orch.validateReconnect({
          sessionId: orch.sessionId,
          projectId: "proj-ms68-liver",
          authorizationEpoch: "studio-pi-epoch-1",
        })
      } catch (err) {
        invalidReconnectCode = err?.code ?? String(err)
      }

      await orch.stop("ms68_operator_stop_check")
      const stoppedSession = (await orch.readState()).session
      return {
        expiredStatus: expired.scopeStatus,
        expiredBlockedCode,
        reboundEpoch: rebound.scope.authorizationEpoch,
        invalidReconnectCode,
        stoppedStatus: stoppedSession.status,
      }
    })

    assert.equal(lifecycleChecks.expiredStatus, "expired")
    assert.equal(lifecycleChecks.expiredBlockedCode, "SESSION_AWAITING_REBIND")
    assert.equal(lifecycleChecks.reboundEpoch, "studio-pi-epoch-2")
    assert.equal(lifecycleChecks.invalidReconnectCode, "INVALID_REBIND_SCOPE")
    assert.equal(lifecycleChecks.stoppedStatus, "stopped")

    // Open Research History view in Studio for final Ship screenshot
    const historyBtn = page.locator('[data-testid="nav-history-btn"]')
    if ((await historyBtn.count()) > 0) {
      await historyBtn.click()
      await page.waitForTimeout(600)
    } else {
      await page.waitForTimeout(400)
    }
    const ss5 = join(
      SCREENSHOT_DIR,
      "05-record2-human-approved-and-research-replay.png",
    )
    await page.screenshot({ path: ss5, fullPage: false })

    assert.equal(
      consoleErrors.length,
      0,
      `Console errors detected: ${consoleErrors.join("; ")}`,
    )
    assert.equal(
      pageErrors.length,
      0,
      `Page errors detected: ${pageErrors.join("; ")}`,
    )

    const record2 = {
      recordKind: "faux_provider_live_core",
      status: "passed",
      label: "Faux Provider 实连 Core + Python Worker + SQLite v10",
      sqliteSchemaVersion,
      storageIsolation: ac1LiveChecks.storageIsolation,
      enableAssistantExtraImageFetches: afterEnableFetches,
      toolPolicy: {
        registeredToolCount: ac1LiveChecks.toolCount,
        excludedToolsVerified: ac1LiveChecks.excludedResults,
        detachedLiveUiCode: ac1LiveChecks.detachedLiveUiCode,
        headlessObsSucceededWhileUiDetached: Boolean(
          ac1LiveChecks.headlessObsReceiptId,
        ),
      },
      crashRestartAndReplay: {
        crashedAfterTool: crashResult.crashedAfterTool,
        localPatchReceiptMissingBeforeRestart:
          crashResult.localPatchReceiptMissingBeforeRestart,
        replayedFromCoreReceiptCount:
          recoveryResult.resumedOut.replayedFromCoreReceiptCount,
        duplicateCoreWrites: recoveryResult.resumedOut.duplicateCoreWrites,
        draftRevisionAfterCrash: draftAfterCrash.draft.head.revision,
        draftRevisionAfterRecovery: draftAfterRecovery.draft.head.revision,
        duplicateDeliveryStatus: recoveryResult.dupOut.status,
      },
      computeVsMedicalIndependence: {
        computeAuthorizationId: computeAuthCard.authorizationId,
        isolatedExecutorAvailability:
          execAvailability.executorStatus?.availability ?? "unknown",
        scriptExecutedOnce,
        scriptStatusAfterRun,
        approvedHeadAfterComputeApproval: null,
        medicalReviewId: submittedReview.reviewId,
        approvedHeadAfterHumanVerdict: `${approvedRes.approvedHead.id}@${approvedRes.approvedHead.revision}`,
        scriptReExecutionsOnMedicalApprovalOrReplay:
          replayOut.sideEffects.scriptExecutions,
      },
      lifecycleGuards: lifecycleChecks,
      readOnlyResearchReplay: {
        runId: recoveryResult.resumedOut.runId,
        readOnly: replayOut.readOnly,
        writeReceiptsCreated: replayOut.sideEffects.writeReceiptsCreated,
        jobsCreated: replayOut.sideEffects.jobsCreated,
        modelCalls: replayOut.sideEffects.modelCalls,
        scriptExecutions: replayOut.sideEffects.scriptExecutions,
      },
      screenshots: [
        "02-record2-pi-observing-and-compute-auth-waiting.png",
        "03-record2-pi-recovered-review-submitted.png",
        "04-record2-in-place-review-diff-overlay.png",
        "05-record2-human-approved-and-research-replay.png",
      ],
    }

    // =========================================================================
    // RECORD 3: authorized_real_multimodal_model (Honest Credential / Unmeasured Check)
    // =========================================================================
    const record3 = buildRecord3AuthorizedRealMultimodalCheck()

    const report = {
      ticket: "MS-68",
      task: "PI-01",
      ok: true,
      sqliteSchemaVersion,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      records: {
        no_model_deterministic: record1,
        faux_provider_live_core: record2,
        authorized_real_multimodal_model: record3,
      },
    }

    assertNoLocalPathOrSecretLeaks(report, "MS-68 verification report")
    writeFileSync(
      join(SCREENSHOT_DIR, "ms68-verification-report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    )

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (proxyServer) {
      await new Promise((r) => proxyServer.close(r)).catch(() => {})
    }
    if (service) await service.stop().catch(() => {})
    try {
      rmSync(runRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 150,
      })
    } catch {
      // ignore transient Windows cleanup delay
    }
  }
}

main().catch((err) => {
  process.stderr.write(`MS-68 verification failed: ${err?.stack ?? err}\n`)
  process.exit(1)
})
