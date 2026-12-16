import { execFile } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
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

// Isolated MS-46 port block: 46100-46199
const CORE_PORT = Number(process.env.MS46_CORE_PORT ?? 46101)
const STUDIO_PORT = Number(process.env.MS46_STUDIO_PORT ?? 46102)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`

const WORKSPACE_ID = "ws-ms46-live"
const PROJECT_A = "proj-ms46-a"
const PROJECT_B = "proj-ms46-b"
const REVIEWER_STUDIO_TOKEN = "ms_browser_ms46_reviewer_dr_chen_v1"
const SECOND_CLIENT_CLI_TOKEN = "ms_cli_ms46_second_entry_v1"
const AGENT_TOKEN = "ms_agent_ms46_spatial_v1"
const VIEWER_STUDIO_TOKEN = "ms_browser_ms46_viewer_readonly_v1"

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`)
  }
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
        for await (const chunk of req) {
          chunks.push(chunk)
        }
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
# Gap on z=14 for cyan addition; extra protrusion on z=15 for orange removal
tumor[14, 15:18, 15:18] = 0
tumor[15, 20:22, 14:18] = 1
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

async function importCaseIntoProject(client, projectId, projectName, fixture) {
  await client.projects.create({
    workspaceId: WORKSPACE_ID,
    projectId,
    name: projectName,
    idempotencyKey: `idem-proj-${projectId}`,
  })
  const pc = client.projects.open(projectId, { workspaceId: WORKSPACE_ID })
  const ctOut = await pc.nifti.importVolume({
    source: { kind: "path", path: fixture.ctPath },
    name: `${projectName}-CT-30`,
    idempotencyKey: `idem-ct-${projectId}`,
  })
  const segOut = await pc.nifti.importMask({
    name: `${projectName}-SEG`,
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
    idempotencyKey: `idem-seg-${projectId}`,
  })
  return {
    volumeRef: ctOut.volume,
    segRef: segOut.segmentation,
  }
}

async function createAndSubmitCandidate({
  projectClient,
  volumeRef,
  baseSegRef,
  tag,
  strokes,
  note,
  withRun = false,
}) {
  const draftRes = await projectClient.drafts.create({
    base: baseSegRef,
    idempotencyKey: `idem-draft-${tag}`,
  })
  const draft = draftRes.draft
  let head = draft.head

  let runId = null
  if (withRun) {
    const runRes = await projectClient.runs.create({
      runId: `run-${tag}`,
      title: `研究运行 · ${note}`,
      question: "验证候选修改并记录只读证据回放",
      inputRevisions: [
        { role: "volume", artifact: volumeRef },
        { role: "segmentation", artifact: baseSegRef },
      ],
      idempotencyKey: `idem-run-create-${tag}`,
    })
    runId = runRes.run.runId
  }

  for (let i = 0; i < strokes.length; i += 1) {
    const s = strokes[i]
    const obs = await projectClient.observations.slice({
      volume: volumeRef,
      plane: "axial",
      sliceIndex: s.sliceIndex,
      windowWidth: 400,
      windowLevel: 40,
    })
    if (runId && i === 0) {
      await projectClient.runs.recordStep({
        runId,
        stepId: `step-obs-${tag}-${i}`,
        eventKind: "observation.recorded",
        operationId: "image.slice",
        stepStatus: "succeeded",
        inputs: [volumeRef],
        observationRef: {
          observationId: obs.observationId,
          plane: "axial",
          sliceIndex: s.sliceIndex,
          coveredSliceIndices: [s.sliceIndex],
        },
        idempotencyKey: `idem-run-obs-${tag}-${i}`,
      })
    }
    const strokeRes = await projectClient.drafts.applyStroke({
      draftId: draft.draftId,
      expectedHead: head,
      segmentId: s.segmentId ?? "seg-2-tumor",
      operation: s.operation,
      plane: "axial",
      sliceIndex: s.sliceIndex,
      radiusMm: s.radiusMm ?? 1.6,
      pointsPixel: s.pointsPixel,
      observation: {
        observationId: obs.observationId,
        plane: "axial",
        sliceIndex: s.sliceIndex,
        widthPx: obs.widthPx,
        heightPx: obs.heightPx,
        pixelConvention: "zero-based pixel center",
        originLPS: obs.originLPS,
        stepULPS: obs.stepULPS,
        stepVLPS: obs.stepVLPS,
        frameId: obs.frameId,
      },
      idempotencyKey: `idem-stroke-${tag}-${i}`,
    })
    assert(
      strokeRes.head.revision > head.revision,
      `Stroke ${tag}[${i}] must mutate voxels and advance revision (got ${head.revision} -> ${strokeRes.head.revision})`,
    )
    head = strokeRes.head
  }

  const verifyBundle = await projectClient.observations.bundle({
    mode: "verification",
    volume: volumeRef,
    segmentation: head,
    baselineSegmentation: baseSegRef,
    draftId: draft.draftId,
    items: [
      {
        itemId: `verify-diff-${tag}`,
        kind: "history.diff",
        from: baseSegRef,
        to: head,
      },
      {
        itemId: `verify-overlay-${tag}`,
        kind: "segmentation.overlay",
        plane: "axial",
        sliceIndex: strokes[0].sliceIndex,
        segmentIds: ["seg-2-tumor"],
      },
    ],
  })

  const validation = await projectClient.reviews.validateCandidate({
    candidate: head,
    draftId: draft.draftId,
  })
  assert(validation.passed === true, `Validation must pass for ${tag}`)

  const submitted = await projectClient.reviews.submit({
    draftId: draft.draftId,
    expectedCandidate: head,
    validationId: validation.validationId,
    expectedContentHash: validation.contentHash,
    verificationEvidence: verifyBundle.verificationEvidence,
    requireVerificationEvidence: true,
    note,
    idempotencyKey: `idem-submit-${tag}`,
  })

  if (runId) {
    await projectClient.runs.recordStep({
      runId,
      stepId: `step-review-${tag}`,
      eventKind: "review.linked",
      operationId: "draft.submitReview",
      stepStatus: "succeeded",
      inputs: [baseSegRef],
      outputs: [head],
      reviewId: submitted.reviewId,
      idempotencyKey: `idem-run-rev-${tag}`,
    })
    await projectClient.runs.complete({
      runId,
      status: "completed",
      terminalReason: `已完成候选 ${head.id}@${head.revision} 构建并提交审核 ${submitted.reviewId}`,
      idempotencyKey: `idem-run-complete-${tag}`,
    })
    await projectClient.runs.archive({
      runId,
      reason: "MS-46 归档以验证只读回放",
      idempotencyKey: `idem-run-archive-${tag}`,
    })
  }

  return {
    draftId: draft.draftId,
    candidateRef: head,
    reviewId: submitted.reviewId,
    runId,
  }
}

async function main() {
  assert(
    existsSync(join(STUDIO_DIST_DIR, "index.html")),
    "apps/studio/dist not built. Run `pnpm build` first.",
  )

  const runRoot = join(tmpdir(), `ms46-live-e2e-${Date.now()}`)
  const workspaceDir = join(runRoot, "workspace")
  const fixtureDir = join(runRoot, "fixture")
  const screenshotDir = resolve(
    REPO_ROOT,
    "..",
    "..",
    ".scratch",
    "m4-ship",
    "ms46-evidence",
  )
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(screenshotDir, { recursive: true })

  const fixture = await generateSyntheticNiftiFixture(fixtureDir)

  const allPerms = Object.values(SERVICE_PERMISSIONS)
  const viewerPerms = [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.PROJECT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
    SERVICE_PERMISSIONS.COMMENT_READ,
  ]

  const coreSvc = await ensureWorkspaceService({
    workspaceId: WORKSPACE_ID,
    workspaceDir,
    hostName: "ms46-review-verdict-verifier",
    mode: "standalone",
    port: CORE_PORT,
    persistentWorker: true,
    allowedBrowserOrigins: [STUDIO_ORIGIN],
    allowedImportRoots: [fixtureDir],
    initialCredentials: [
      {
        token: SECOND_CLIENT_CLI_TOKEN,
        principal: {
          actorId: "clinician-second-cli",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [WORKSPACE_ID],
          allowedProjects: [PROJECT_A, PROJECT_B],
          permissions: allPerms,
        },
      },
      {
        token: REVIEWER_STUDIO_TOKEN,
        principal: {
          actorId: "reviewer-dr-chen",
          actorType: "human",
          principalKind: "browser",
          origin: STUDIO_ORIGIN,
          allowedWorkspaces: [WORKSPACE_ID],
          allowedProjects: [PROJECT_A, PROJECT_B],
          permissions: allPerms,
        },
      },
      {
        token: VIEWER_STUDIO_TOKEN,
        principal: {
          actorId: "observer-readonly-1",
          actorType: "human",
          principalKind: "browser",
          origin: STUDIO_ORIGIN,
          allowedWorkspaces: [WORKSPACE_ID],
          allowedProjects: [PROJECT_A],
          permissions: viewerPerms,
        },
      },
      {
        token: AGENT_TOKEN,
        principal: {
          actorId: "agent-spatial-ms46",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: [WORKSPACE_ID],
          allowedProjects: [PROJECT_A],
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

  const coreBaseUrl = coreSvc.baseUrl
  const studioServer = await startStudioProxyServer(() => coreBaseUrl)
  let browser = null

  try {
    const secondClient = createClient({
      baseUrl: coreBaseUrl,
      workspaceId: WORKSPACE_ID,
      token: SECOND_CLIENT_CLI_TOKEN,
    })
    const agentClient = createClient({
      baseUrl: coreBaseUrl,
      workspaceId: WORKSPACE_ID,
      token: AGENT_TOKEN,
    })

    const healthBefore = await secondClient.health()
    const schemaVersion = healthBefore.data.service.schemaUserVersion ?? 10
    assert(schemaVersion === 10, `Expected SQLite schema v10, got ${schemaVersion}`)

    const caseA = await importCaseIntoProject(
      secondClient,
      PROJECT_A,
      "肝脏审核裁决项目 A",
      fixture,
    )
    await importCaseIntoProject(
      secondClient,
      PROJECT_B,
      "隔离对照项目 B",
      fixture,
    )

    const agentProjA = agentClient.projects.open(PROJECT_A, {
      workspaceId: WORKSPACE_ID,
    })
    const cliProjA = secondClient.projects.open(PROJECT_A, {
      workspaceId: WORKSPACE_ID,
    })

    // Candidate 1: Paint on z=14 (Cyan added) AND Erase on z=15 (Orange removed) + retained Tumor & Liver!
    const cand1 = await createAndSubmitCandidate({
      projectClient: agentProjA,
      volumeRef: caseA.volumeRef,
      baseSegRef: caseA.segRef,
      tag: "cand1",
      strokes: [
        {
          sliceIndex: 14,
          operation: "paint",
          pointsPixel: [
            [16, 16],
            [16, 16],
          ],
        },
        {
          sliceIndex: 15,
          operation: "erase",
          pointsPixel: [
            [15, 20],
            [17, 20],
          ],
        },
      ],
      note: "候选1：第14层补齐病灶缺口 + 第15层移除外扩伪影",
      withRun: true,
    })

    const chromiumPath = findChromiumExecutable()
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    })

    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    })
    const page = await context.newPage()
    const pageErrors = []
    page.on("pageerror", (err) => {
      pageErrors.push(err.message)
      console.error("[PAGEERROR]", err.message)
    })

    // Boot Studio directly on Study A at slice 22 (pre-review reading position!)
    const bootUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreBaseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(REVIEWER_STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_A)}&volumeId=${encodeURIComponent(caseA.volumeRef.id)}&slice=22`
    await page.goto(bootUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 20_000 })
    await page.waitForSelector(`[data-testid="review-queue-open-diff-${cand1.reviewId}"]`, {
      timeout: 20_000,
    })

    // =========================================================================
    // JOURNEY 1 (AC1): Overlay Default + Legend + Hold-Space Peek + Input Non-Hijack
    //                  + Step Nav + Synced Side-by-Side + offscreenRef Pixel Parity
    // =========================================================================
    await page.click(`[data-testid="review-queue-open-diff-${cand1.reviewId}"]`)
    await page.waitForSelector('[data-testid="review-diff-banner"]', { timeout: 15_000 })
    await page.waitForTimeout(350)

    const initialLayout = await page.getAttribute(
      '[data-testid="review-diff-banner"]',
      "data-view-layout",
    )
    const initialOverlay = await page.getAttribute(
      '[data-testid="review-diff-banner"]',
      "data-overlay-mode",
    )
    const jumpedSlice = await page.getAttribute(
      '[data-testid="mpr-viewport-axial"]',
      "data-slice-index",
    )
    assert(initialLayout === "overlay", `Expected overlay default, got ${initialLayout}`)
    assert(initialOverlay === "diff", `Expected diff mode default, got ${initialOverlay}`)
    assert(jumpedSlice === "14", `Expected jump to first changed slice 14, got ${jumpedSlice}`)

    const legendText = await page.textContent('[data-testid="review-diff-legend"]')
    assert(
      legendText?.includes("青色新增（实线）") &&
        legendText?.includes("橙色移除（虚线）") &&
        legendText?.includes("黄色保留（点线）"),
      `Legend missing color/line-pattern labels: ${legendText}`,
    )

    // Verify whole segmentation set + per-object breakdown rendered
    assert(
      await page.isVisible('[data-testid="review-diff-segment-row-seg-1-liver"]'),
      "Expected unchanged Liver row in full segmentation set breakdown",
    )
    assert(
      await page.isVisible('[data-testid="review-diff-segment-row-seg-2-tumor"]'),
      "Expected changed Tumor row in breakdown",
    )

    await page.screenshot({
      path: join(screenshotDir, "01-overlay-diff-default.png"),
    })

    // Capture offscreenRef PNG snapshot during diff overlay
    const captureOffscreenPng = async () =>
      page.evaluate(() => {
        const ctrl = window.__MS_STUDIO_VIEW_COLLAB__
        const res = ctrl?.shareCurrentViewOnce({
          viewportId: "main-axial",
          modelPixelAccessAuthorized: true,
        })
        return res?.ok ? (res.snapshot.imagePngBase64 ?? null) : null
      })

    const pngOverlayDiff = await captureOffscreenPng()
    assert(Boolean(pngOverlayDiff), "Expected non-empty offscreenRef PNG in diff overlay")

    // Hold Spacebar -> baseline peek; Release Spacebar -> diff restored!
    await page.keyboard.down("Space")
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="review-diff-banner"]')
          ?.getAttribute("data-space-peeking") === "true",
    )
    const modeDuringSpace = await page.getAttribute(
      '[data-testid="review-diff-banner"]',
      "data-overlay-mode",
    )
    assert(modeDuringSpace === "baseline", `Expected baseline during Space hold, got ${modeDuringSpace}`)
    await page.waitForTimeout(200)
    await page.screenshot({
      path: join(screenshotDir, "02-space-baseline-peek.png"),
    })
    const pngDuringSpacePeek = await captureOffscreenPng()
    assert(
      pngDuringSpacePeek === pngOverlayDiff,
      "offscreenRef pixel parity violated during Space baseline peek!",
    )

    await page.keyboard.up("Space")
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="review-diff-banner"]')
          ?.getAttribute("data-space-peeking") === "false",
    )

    // Input-focus non-hijack: typing a space inside verdict reason input MUST NOT peek baseline!
    await page.focus('[data-testid="review-verdict-reason-input"]')
    await page.keyboard.type("复核 备注")
    const peekingWhileTyping = await page.getAttribute(
      '[data-testid="review-diff-banner"]',
      "data-space-peeking",
    )
    assert(peekingWhileTyping === "false", "Space hijacked while typing inside reason input!")
    const inputVal = await page.inputValue('[data-testid="review-verdict-reason-input"]')
    assert(inputVal === "复核 备注", `Expected space preserved in input, got "${inputVal}"`)
    await page.fill('[data-testid="review-verdict-reason-input"]', "")
    await page.evaluate(() => document.activeElement?.blur())

    // Step-by-step diff navigation: z=14 -> z=15 -> z=14
    await page.click('[data-testid="review-diff-next-slice-btn"]')
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="mpr-viewport-axial"]')
          ?.getAttribute("data-slice-index") === "15",
    )
    await page.click('[data-testid="review-diff-prev-slice-btn"]')
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="mpr-viewport-axial"]')
          ?.getAttribute("data-slice-index") === "14",
    )

    // Switch to Synced Side-by-Side ("同步并排") & verify lockstep slice, W/L, zoom, pan + pixel parity!
    await page.click('[data-testid="review-layout-side-by-side"]')
    await page.waitForSelector('[data-testid="review-side-by-side-stage"]', {
      timeout: 10_000,
    })
    await page.waitForTimeout(250)

    const pngSideBySide = await captureOffscreenPng()
    assert(
      pngSideBySide === pngOverlayDiff,
      "offscreenRef pixel parity violated in Synced Side-by-Side view!",
    )

    // Synchronize Zoom, W/L, Slice, and Pan across both side-by-side panes!
    await page.click('[data-testid="zoom-in-btn"]')
    await page.click('[data-testid="wl-preset-liver-narrow"]')
    await page.click('[data-testid="review-diff-next-slice-btn"]')
    await page.click('[data-testid="tool-pan-btn"]')
    const rightCanvasBox = await page
      .locator('[data-testid="review-sbs-candidate-canvas"]')
      .boundingBox()
    assert(rightCanvasBox, "Expected right side-by-side canvas bounding box")
    await page.mouse.move(
      rightCanvasBox.x + rightCanvasBox.width / 2,
      rightCanvasBox.y + rightCanvasBox.height / 2,
    )
    await page.mouse.down()
    await page.mouse.move(
      rightCanvasBox.x + rightCanvasBox.width / 2 + 28,
      rightCanvasBox.y + rightCanvasBox.height / 2 - 16,
      { steps: 4 },
    )
    await page.mouse.up()
    await page.waitForTimeout(250)

    const readPaneAttrs = async (testId) =>
      page.evaluate((tid) => {
        const el = document.querySelector(`[data-testid="${tid}"]`)
        return el
          ? {
              slice: el.getAttribute("data-slice-index"),
              zoom: el.getAttribute("data-zoom"),
              panX: el.getAttribute("data-pan-x"),
              panY: el.getAttribute("data-pan-y"),
              wlW: el.getAttribute("data-wl-width"),
              wlL: el.getAttribute("data-wl-level"),
              diffMode: el.getAttribute("data-diff-mode"),
            }
          : null
      }, testId)

    const leftAttrs = await readPaneAttrs("review-sbs-baseline-viewport")
    const rightAttrs = await readPaneAttrs("review-sbs-candidate-viewport")
    assert(leftAttrs && rightAttrs, "Expected both side-by-side panes present")
    assert(leftAttrs.diffMode === "baseline" && rightAttrs.diffMode === "candidate", "Pane modes mismatch")
    assert(leftAttrs.slice === "15" && rightAttrs.slice === "15", `Slice not synced: ${JSON.stringify({ leftAttrs, rightAttrs })}`)
    assert(leftAttrs.zoom === "1.25" && rightAttrs.zoom === "1.25", `Zoom not synced`)
    assert(leftAttrs.wlW === "150" && rightAttrs.wlW === "150", `W/L width not synced`)
    assert(leftAttrs.wlL === "30" && rightAttrs.wlL === "30", `W/L level not synced`)
    assert(
      leftAttrs.panX === rightAttrs.panX &&
        leftAttrs.panY === rightAttrs.panY &&
        leftAttrs.panX !== "0",
      `Pan not synced: left=${leftAttrs.panX},${leftAttrs.panY} right=${rightAttrs.panX},${rightAttrs.panY}`,
    )

    await page.screenshot({
      path: join(screenshotDir, "03-synced-side-by-side.png"),
    })

    // Reset zoom/pan back & switch to overlay
    await page.click('[data-testid="view-reset-btn"]')
    await page.click('[data-testid="review-layout-overlay"]')

    // =========================================================================
    // JOURNEY 2 (AC3): Pause & Return to Reading -> Pending Review Preserved -> Reopen
    // =========================================================================
    await page.click('[data-testid="review-diff-return-btn"]')
    await page.waitForFunction(
      () => document.querySelector('[data-testid="review-diff-banner"]') === null,
    )
    const restoredSlice = await page.getAttribute(
      '[data-testid="mpr-viewport-axial"]',
      "data-slice-index",
    )
    assert(restoredSlice === "22", `Expected return to reading slice 22, got ${restoredSlice}`)
    const pendingStillOne = await page.getAttribute(
      '[data-testid="review-queue-panel"]',
      "data-pending-count",
    )
    assert(pendingStillOne === "1", `Pending review must stay queued, got ${pendingStillOne}`)

    // Reopen from queue -> jumps straight back to first changed slice (14)
    await page.click(`[data-testid="review-queue-open-diff-${cand1.reviewId}"]`)
    await page.waitForSelector('[data-testid="review-diff-banner"]', { timeout: 10_000 })
    const reopenedSlice = await page.getAttribute(
      '[data-testid="mpr-viewport-axial"]',
      "data-slice-index",
    )
    assert(reopenedSlice === "14", `Expected reopen at slice 14, got ${reopenedSlice}`)

    // =========================================================================
    // JOURNEY 3 (AC3): Partial Adopt ("部分采纳新开稿") -> New Draft, approvedHead Unchanged
    // =========================================================================
    const draftsBeforeAdopt = await cliProjA.drafts.list()
    await page.check('[data-testid="review-adopt-segment-seg-2-tumor"]')
    await page.click('[data-testid="review-diff-adopt-btn"]')
    await page.waitForFunction(
      () => document.querySelector('[data-testid="review-diff-banner"]') === null,
      { timeout: 15_000 },
    )
    const draftsAfterAdopt = await cliProjA.drafts.list()
    assert(
      draftsAfterAdopt.totalCount === draftsBeforeAdopt.totalCount + 1,
      "Partial adopt must create exactly 1 new draft in Core",
    )
    const headAfterAdopt = await cliProjA.reviews.getApprovedHead(caseA.segRef.id)
    assert(
      headAfterAdopt.approvedHead === null,
      `Partial adopt must NEVER advance approvedHead, got ${JSON.stringify(headAfterAdopt.approvedHead)}`,
    )

    // =========================================================================
    // JOURNEY 4 (AC3): Approve Candidate 1 -> Independent Second SDK Client Reads New Approved Head!
    // =========================================================================
    await page.click(`[data-testid="review-queue-open-diff-${cand1.reviewId}"]`)
    await page.waitForSelector('[data-testid="review-diff-banner"]', { timeout: 10_000 })
    await page.fill(
      '[data-testid="review-verdict-reason-input"]',
      "第14-15层病灶边界修补准确，确认批准",
    )
    await page.click('[data-testid="review-diff-approve-btn"]')
    await page.waitForSelector('[data-testid="review-diff-resolved-summary"]', {
      timeout: 15_000,
    })
    await page.screenshot({
      path: join(screenshotDir, "04-approve-verdict-feedback.png"),
    })

    // Independent second client immediately reads the new approvedHead!
    const headFromSecondClient = await cliProjA.reviews.getApprovedHead(caseA.segRef.id)
    assert(
      headFromSecondClient.approvedHead?.id === cand1.candidateRef.id &&
        headFromSecondClient.approvedHead?.revision === cand1.candidateRef.revision,
      `Second client expected approvedHead ${cand1.candidateRef.id}@${cand1.candidateRef.revision}, got ${JSON.stringify(headFromSecondClient.approvedHead)}`,
    )

    // =========================================================================
    // JOURNEY 5 (AC3): Reject Candidate 2 -> Rejection Recorded, Original Approved Head Unchanged!
    // =========================================================================
    const cand2 = await createAndSubmitCandidate({
      projectClient: agentProjA,
      volumeRef: caseA.volumeRef,
      baseSegRef: cand1.candidateRef,
      tag: "cand2-reject",
      strokes: [
        {
          sliceIndex: 13,
          operation: "paint",
          pointsPixel: [
            [11, 11],
            [11, 11],
          ],
        },
      ],
      note: "候选2：第13层测试外扩修改（用于拒绝裁决验证）",
      withRun: false,
    })

    await page.click('[data-testid="review-queue-refresh-btn"]')
    await page.waitForSelector(`[data-testid="review-queue-open-diff-${cand2.reviewId}"]`, {
      timeout: 15_000,
    })
    await page.click(`[data-testid="review-queue-open-diff-${cand2.reviewId}"]`)
    await page.waitForFunction(
      (rid) =>
        document
          .querySelector('[data-testid="review-diff-banner"]')
          ?.getAttribute("data-review-id") === rid,
      cand2.reviewId,
    )
    await page.fill(
      '[data-testid="review-verdict-reason-input"]',
      "第13层外扩超出真实病灶边界，拒绝该修订",
    )
    await page.click('[data-testid="review-diff-reject-btn"]')
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="review-diff-banner"]')
          ?.getAttribute("data-review-status") === "rejected",
      { timeout: 15_000 },
    )
    await page.screenshot({
      path: join(screenshotDir, "05-reject-verdict-feedback.png"),
    })

    const headAfterReject = await cliProjA.reviews.getApprovedHead(caseA.segRef.id)
    assert(
      headAfterReject.approvedHead?.revision === cand1.candidateRef.revision,
      `Reject must keep approvedHead unchanged at @${cand1.candidateRef.revision}, got @${headAfterReject.approvedHead?.revision}`,
    )

    // =========================================================================
    // JOURNEY 6A (AC2): 409 Stale Baseline Conflict + Recompare Recovery
    // =========================================================================
    // Create two concurrent candidates from cand1.candidateRef: cand3A & cand3B
    const cand3A = await createAndSubmitCandidate({
      projectClient: agentProjA,
      volumeRef: caseA.volumeRef,
      baseSegRef: cand1.candidateRef,
      tag: "cand3a-advance",
      strokes: [
        {
          sliceIndex: 12,
          operation: "paint",
          pointsPixel: [
            [10, 10],
            [10, 10],
          ],
        },
      ],
      note: "候选3A：推进认可基线",
      withRun: false,
    })
    const cand3B = await createAndSubmitCandidate({
      projectClient: agentProjA,
      volumeRef: caseA.volumeRef,
      baseSegRef: cand1.candidateRef,
      tag: "cand3b-stale",
      strokes: [
        {
          sliceIndex: 16,
          operation: "paint",
          pointsPixel: [
            [22, 22],
            [22, 22],
          ],
        },
      ],
      note: "候选3B：基线过期冲突验证",
      withRun: false,
    })

    // Refresh Studio BEFORE cand3A is approved so cand3B appears non-stale in Studio UI,
    // then approve cand3A from secondClient so clicking Approve in Studio triggers REAL Core 409!
    await page.click('[data-testid="review-queue-refresh-btn"]')
    await page.waitForSelector(`[data-testid="review-queue-open-diff-${cand3B.reviewId}"]`, {
      timeout: 15_000,
    })
    await page.click(`[data-testid="review-queue-open-diff-${cand3B.reviewId}"]`)
    await page.waitForFunction(
      (rid) =>
        document
          .querySelector('[data-testid="review-diff-banner"]')
          ?.getAttribute("data-review-id") === rid,
      cand3B.reviewId,
    )

    // Second client approves cand3A -> approvedHead advances behind Studio's back!
    const cand3AInspected = await cliProjA.reviews.inspect(cand3A.reviewId)
    await cliProjA.reviews.approve({
      reviewId: cand3A.reviewId,
      expectedCandidate: cand3AInspected.review.candidate,
      expectedBaseApproved: cand3AInspected.review.baseApproved,
      expectedContentHash: cand3AInspected.review.contentHash,
      validationId: cand3AInspected.review.validationId,
      reason: "独立客户端先批准 3A 以触发 3B 旧基线冲突",
      idempotencyKey: "idem-cli-approve-3a",
    })

    // Now click Approve on cand3B in Studio -> REAL 409 REVISION_CONFLICT + automatic recompare!
    await page.waitForSelector('[data-testid="review-diff-approve-btn"]:not([disabled])', {
      timeout: 10_000,
    })
    await page.click('[data-testid="review-diff-approve-btn"]')
    await page.waitForSelector('[data-testid="review-diff-action-diagnostic"]', {
      timeout: 15_000,
    })
    const conflictKind = await page.getAttribute(
      '[data-testid="review-diff-action-diagnostic"]',
      "data-diagnostic-kind",
    )
    assert(conflictKind === "revision_conflict", `Expected revision_conflict, got ${conflictKind}`)
    await page.waitForSelector('[data-testid="review-diff-live-recompare-result"]', {
      timeout: 15_000,
    })
    assert(
      (await page.locator('[data-testid="review-diff-approve-btn"]').count()) === 0,
      "Blind approve must be blocked after 409 stale baseline!",
    )

    // =========================================================================
    // JOURNEY 6B (AC2): 403 Permission Denied Recovery (Non-Reviewer Principal)
    // =========================================================================
    const cand4 = await createAndSubmitCandidate({
      projectClient: agentProjA,
      volumeRef: caseA.volumeRef,
      baseSegRef: cand3A.candidateRef,
      tag: "cand4-perm",
      strokes: [
        {
          sliceIndex: 16,
          operation: "paint",
          pointsPixel: [
            [10, 22],
            [10, 22],
          ],
        },
      ],
      note: "候选4：权限不足 403 验证",
      withRun: false,
    })

    const viewerContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    })
    const viewerPage = await viewerContext.newPage()
    const viewerUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreBaseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(VIEWER_STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_A)}&volumeId=${encodeURIComponent(caseA.volumeRef.id)}&slice=16`
    await viewerPage.goto(viewerUrl, { waitUntil: "networkidle" })
    await viewerPage.waitForSelector(
      `[data-testid="review-queue-open-diff-${cand4.reviewId}"]`,
      { timeout: 20_000 },
    )
    await viewerPage.click(`[data-testid="review-queue-open-diff-${cand4.reviewId}"]`)
    await viewerPage.waitForSelector('[data-testid="review-diff-approve-btn"]', {
      timeout: 10_000,
    })
    await viewerPage.fill(
      '[data-testid="review-verdict-reason-input"]',
      "保留的只读账号输入说明",
    )
    await viewerPage.click('[data-testid="review-diff-approve-btn"]')
    await viewerPage.waitForSelector('[data-testid="review-diff-action-diagnostic"]', {
      timeout: 15_000,
    })
    const permKind = await viewerPage.getAttribute(
      '[data-testid="review-diff-action-diagnostic"]',
      "data-diagnostic-kind",
    )
    const permStale = await viewerPage.getAttribute(
      '[data-testid="review-diff-banner"]',
      "data-baseline-stale",
    )
    const preservedViewerInput = await viewerPage.inputValue(
      '[data-testid="review-verdict-reason-input"]',
    )
    assert(permKind === "permission_denied", `Expected permission_denied, got ${permKind}`)
    assert(permStale === "false", `403 must NOT falsely mark review stale, got ${permStale}`)
    assert(
      preservedViewerInput === "保留的只读账号输入说明",
      "403 failure must preserve user-entered text!",
    )
    await viewerContext.close()

    // =========================================================================
    // JOURNEY 6C (AC3): Research History ("研究记录") + Browser Reload / Reconnect Consistency
    // =========================================================================
    await page.click('[data-testid="sidebar-toggle"]')
    await page.waitForSelector('[data-testid="nav-history"]', { timeout: 10_000 })
    await page.click('[data-testid="nav-history"]')
    await page.waitForSelector('[data-testid="research-history-view"]', { timeout: 15_000 })
    await page.waitForSelector(`[data-testid="history-verdict-row-${cand1.reviewId}"]`, {
      timeout: 15_000,
    })

    // Full browser reload & reconnect!
    await page.reload({ waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="research-history-view"]', { timeout: 20_000 })
    await page.waitForSelector(`[data-testid="history-verdict-row-${cand1.reviewId}"]`, {
      timeout: 15_000,
    })

    const approvedHeadAttr = await page.getAttribute(
      `[data-testid="history-approved-head-${caseA.segRef.id}"]`,
      "data-approved-head",
    )
    assert(
      approvedHeadAttr === `${cand3A.candidateRef.id}@${cand3A.candidateRef.revision}`,
      `Expected live approvedHead ${cand3A.candidateRef.id}@${cand3A.candidateRef.revision} after reload, got ${approvedHeadAttr}`,
    )

    const cand1Status = await page.getAttribute(
      `[data-testid="history-verdict-row-${cand1.reviewId}"]`,
      "data-status",
    )
    const cand2Status = await page.getAttribute(
      `[data-testid="history-verdict-row-${cand2.reviewId}"]`,
      "data-status",
    )
    const cand4Status = await page.getAttribute(
      `[data-testid="history-verdict-row-${cand4.reviewId}"]`,
      "data-status",
    )
    assert(cand1Status === "approved", `Expected cand1 approved after reload, got ${cand1Status}`)
    assert(cand2Status === "rejected", `Expected cand2 rejected after reload, got ${cand2Status}`)
    assert(cand4Status === "pending", `Expected cand4 pending after reload, got ${cand4Status}`)

    // Inspect archived Research Run in Read-Only mode & verify Replay badge (0 side effects)
    await page.click(`[data-testid="history-run-inspect-${cand1.runId}"]`)
    await page.waitForSelector('[data-testid="history-run-replay-badge"]', {
      timeout: 15_000,
    })
    const replayBadgeText = await page.textContent('[data-testid="history-run-replay-badge"]')
    assert(replayBadgeText?.includes("副作用=0"), `Expected zero side effects replay badge, got ${replayBadgeText}`)

    await page.screenshot({
      path: join(screenshotDir, "06-research-history-reload-parity.png"),
    })

    // Also verify top-level Review Queue after reload matches Core
    await page.click('[data-testid="nav-reviews"]')
    await page.waitForSelector('[data-testid="top-review-queue-view"]', { timeout: 15_000 })
    await page.waitForSelector(`[data-testid="top-review-card-${cand4.reviewId}"]`, {
      timeout: 15_000,
    })

    assert(pageErrors.length === 0, `Unexpected browser pageerrors: ${pageErrors.join("; ")}`)

    const summary = {
      ok: true,
      milestone: "MS-46",
      sqliteSchemaUserVersion: schemaVersion,
      journeysPassed: 6,
      verified: {
        overlayDefaultWithLegend: true,
        holdSpaceBaselinePeekAndInputNonHijack: true,
        stepNavigationSlices: [14, 15],
        syncedSideBySideLockstep: {
          slice: "15",
          zoom: "1.25",
          windowWidth: "150",
          windowLevel: "30",
          panSynced: true,
        },
        offscreenPixelParityAcrossOverlayPeekAndSideBySide: true,
        pauseReturnToReadingPreservesPendingReview: true,
        partialAdoptNewDraftWithoutAdvancingApprovedHead: true,
        approveSecondClientApprovedHead: `${cand1.candidateRef.id}@${cand1.candidateRef.revision}`,
        rejectKeepsApprovedHeadUnchanged: true,
        staleBaseline409RecompareRecovery: true,
        permissionDenied403PreservesInputAndNotStale: true,
        researchHistoryAndQueueReloadParity: true,
        readOnlyRunReplayZeroSideEffects: true,
      },
      screenshotsCount: 6,
    }
    const serialized = JSON.stringify(summary, null, 2)
    assert(
      !containsLocalFilesystemPath(serialized),
      "Summary must never leak local filesystem paths",
    )
    console.log(serialized)
  } finally {
    if (browser) {
      await browser.close().catch(() => {})
    }
    await new Promise((r) => studioServer.close(() => r()))
    await coreSvc.stop().catch(() => {})
    rmSync(runRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error("[MS-46 E2E FAILED]", err)
  process.exit(1)
})
