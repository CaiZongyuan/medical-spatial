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

const CORE_PORT = Number(process.env.MS45_CORE_PORT ?? 45101)
const STUDIO_PORT = Number(process.env.MS45_STUDIO_PORT ?? 45102)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`

const WORKSPACE_ID = "ws-ms45-live"
const PROJECT_A = "proj-ms45-a"
const PROJECT_B = "proj-ms45-b"
const STUDIO_TOKEN = "ms_browser_ms45_clinician_owner_v1"
const CLI_TOKEN = "ms_cli_ms45_clinician_admin_v1"
const AGENT_BASE_TOKEN = "ms_agent_ms45_external_v1"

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

      let relPath = reqUrl.pathname === "/" ? "/index.html" : reqUrl.pathname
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
# Liver parenchyma box
ct[6:24, 6:26, 6:26] = 60
# Enhancing tumor centered around [16, 16, 14]
ct[12:17, 13:19, 13:19] = 260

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

# Tumor mask missing a 3x3 patch on slice z=14 (for Agent repair)
tumor = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor[12:17, 13:19, 13:19] = 1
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
  assert(stdout.includes("OK"), "Failed to generate NIfTI fixture")
  return {
    fixtureDir: outDir,
    ctPath: join(outDir, "ct.nii.gz"),
    liverPath: join(outDir, "liver.nii.gz"),
    tumorPath: join(outDir, "tumor.nii.gz"),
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

async function main() {
  assert(
    existsSync(join(STUDIO_DIST_DIR, "index.html")),
    "apps/studio/dist not built. Run `pnpm build` first.",
  )

  const runRoot = join(tmpdir(), `ms45-live-e2e-${Date.now()}`)
  const workspaceDir = join(runRoot, "workspace")
  const fixtureDir = join(runRoot, "fixture")
  const screenshotDir = resolve(
    REPO_ROOT,
    "..",
    "..",
    ".scratch",
    "m4-ship",
    "ms45-evidence",
  )
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(screenshotDir, { recursive: true })

  const fixture = await generateSyntheticNiftiFixture(fixtureDir)

  const allPerms = Object.values(SERVICE_PERMISSIONS)
  const startCore = async () =>
    ensureWorkspaceService({
      workspaceId: WORKSPACE_ID,
      workspaceDir,
      hostName: "ms45-comment-queue-verifier",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedBrowserOrigins: [STUDIO_ORIGIN],
      allowedImportRoots: [fixtureDir],
      initialCredentials: [
        {
          token: CLI_TOKEN,
          principal: {
            actorId: "clinician-dr-lin",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_A, PROJECT_B],
            permissions: allPerms,
          },
        },
        {
          token: STUDIO_TOKEN,
          principal: {
            actorId: "clinician-dr-lin",
            actorType: "human",
            principalKind: "browser",
            origin: STUDIO_ORIGIN,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_A, PROJECT_B],
            permissions: allPerms,
          },
        },
        {
          token: AGENT_BASE_TOKEN,
          principal: {
            actorId: "agent-external-spatial",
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

  let coreSvc = await startCore()
  let coreBaseUrl = coreSvc.baseUrl
  const studioServer = await startStudioProxyServer(() => coreBaseUrl)
  let browser = null

  try {
    const clinicianClient = createClient({
      baseUrl: coreBaseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })

    const healthBefore = await clinicianClient.health()
    const schemaVersionBefore = healthBefore.data.service.schemaUserVersion ?? 10

    const caseA = await importCaseIntoProject(
      clinicianClient,
      PROJECT_A,
      "肝脏研究项目 A",
      fixture,
    )
    const caseB = await importCaseIntoProject(
      clinicianClient,
      PROJECT_B,
      "对照隔离项目 B",
      fixture,
    )

    const chromiumPath = findChromiumExecutable()
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    })
    const page = await context.newPage()
    page.on("pageerror", (err) => console.error("[PAGEERROR]", err.message))

    const bootUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreBaseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_A)}&volumeId=${encodeURIComponent(caseA.volumeRef.id)}&slice=14`
    await page.goto(bootUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="study-workspace-view"]', {
      timeout: 20_000,
    })
    await page.waitForSelector('[data-testid="mpr-viewport-axial"]', {
      timeout: 20_000,
    })

    // Ensure slice 14
    const initialSlice = await page.getAttribute(
      '[data-testid="mpr-viewport-axial"]',
      "data-slice-index",
    )
    assert(initialSlice === "14", `Expected initial slice 14, got ${initialSlice}`)

    const projAClient = clinicianClient.projects.open(PROJECT_A, {
      workspaceId: WORKSPACE_ID,
    })

    // -------------------------------------------------------------------------
    // TEST 1 (AC1): Plain note ("留下评论") -> 0 deliveries, 0 runs, 0 mask edits
    // -------------------------------------------------------------------------
    await page.click('[data-testid="comment-quick-roi-btn"]')
    await page.click('[data-testid="comment-action-note"]')
    await page.fill(
      '[data-testid="comment-message-input"]',
      "第14层纯空间备注：仅记录病灶区域观察，不触发运行",
    )
    await page.click('[data-testid="comment-submit-btn"]')
    await page.waitForSelector('[data-testid="comment-panel-feedback"]', {
      timeout: 15_000,
    })

    const afterNoteDeliveries = await projAClient.comments.listDeliveries()
    const afterNoteRuns = await projAClient.runs.list()
    assert(
      afterNoteDeliveries.totalCount === 0,
      `Plain note must create 0 deliveries, got ${afterNoteDeliveries.totalCount}`,
    )
    assert(
      afterNoteRuns.totalCount === 0,
      `Plain note must start 0 runs, got ${afterNoteRuns.totalCount}`,
    )

    // -------------------------------------------------------------------------
    // TEST 2 (AC1 & AC2): Ask ("询问 Agent") -> read-only grant blocks draft write;
    //                     no-change reply creates 0 fake pending review items!
    // -------------------------------------------------------------------------
    await page.click('[data-testid="comment-quick-roi-btn"]')
    await page.click('[data-testid="comment-action-ask"]')
    await page.fill(
      '[data-testid="comment-message-input"]',
      "询问第14层病灶高密度核心边界特征（只读）",
    )
    await page.click('[data-testid="comment-submit-btn"]')
    await page.waitForFunction(() => {
      const cards = document.querySelectorAll('[data-testid^="comment-card-"]')
      return cards.length >= 2
    })

    const askDeliveries = await projAClient.comments.listDeliveries({
      intent: "ask",
    })
    assert(askDeliveries.items.length === 1, "Expected 1 ask delivery")
    const askDelivery = askDeliveries.items[0].delivery
    const askGrant = askDeliveries.items[0].grant

    // Controlled external Agent with ask grant tries to write draft -> MUST FAIL!
    const agentClient = createClient({
      baseUrl: coreBaseUrl,
      workspaceId: WORKSPACE_ID,
      token: AGENT_BASE_TOKEN,
    })
    const agentProjA = agentClient.projects.open(PROJECT_A, {
      workspaceId: WORKSPACE_ID,
    })

    await agentProjA.comments.claimDelivery({
      deliveryId: askDelivery.deliveryId,
      sessionId: "sess-agent-ask",
      idempotencyKey: "idem-claim-ask-1",
    })

    let askWriteErrorCode = null
    let askWriteErrorReason = null
    try {
      await agentProjA.drafts.create({
        base: caseA.segRef,
        commentGrantId: askGrant.grantId,
        idempotencyKey: "idem-ask-forbidden-draft",
      })
    } catch (err) {
      askWriteErrorCode = err?.code ?? null
      askWriteErrorReason = err?.details?.reason ?? null
    }
    assert(
      askWriteErrorCode === "PERMISSION_DENIED",
      `Expected ask draft.create to fail with PERMISSION_DENIED, got ${askWriteErrorCode}`,
    )

    // Agent posts grounded no-change reply
    await agentProjA.comments.reply({
      commentId: askDelivery.commentId,
      commentGrantId: askGrant.grantId,
      deliveryId: askDelivery.deliveryId,
      sessionId: "sess-agent-ask",
      message: "只读观察完成：高密度核心 HU≈260，本次仅答复无需创建候选。",
      noChangeNeeded: true,
      idempotencyKey: "idem-ask-reply-1",
    })

    await page.click('[data-testid="comments-refresh-btn"]')
    await page.waitForSelector('[data-testid^="comment-reply-no-change-"]', {
      timeout: 15_000,
    })
    const pendingAfterNoChange = await page.getAttribute(
      '[data-testid="review-queue-panel"]',
      "data-pending-count",
    )
    assert(
      pendingAfterNoChange === "0",
      `No-change reply must create 0 pending review items, got ${pendingAfterNoChange}`,
    )

    // -------------------------------------------------------------------------
    // TEST 3 (AC1): Slice 14 ROI "请求修改" (edit) + Reassign Session
    // -------------------------------------------------------------------------
    await page.selectOption('[data-testid="comment-segment-select"]', "seg-2-tumor")
    await page.click('[data-testid="comment-quick-roi-btn"]')
    await page.click('[data-testid="comment-action-edit"]')
    await page.fill(
      '[data-testid="comment-target-session-input"]',
      "sess-old-disconnected",
    )
    await page.fill(
      '[data-testid="comment-message-input"]',
      "第14层病灶中心存在漏标缺口，请在选定 ROI 内补齐 Tumor 掩膜并提审",
    )
    await page.click('[data-testid="comment-submit-btn"]')
    await page.waitForFunction(() => {
      const cards = document.querySelectorAll('[data-testid^="comment-card-"]')
      return cards.length >= 3
    })

    await page.screenshot({
      path: join(screenshotDir, "01-slice14-edit-request.png"),
    })

    const editDeliveries = await projAClient.comments.listDeliveries({
      intent: "edit",
    })
    assert(editDeliveries.items.length === 1, "Expected 1 edit delivery")
    const editDelivery = editDeliveries.items[0].delivery
    const editGrant = editDeliveries.items[0].grant
    assert(
      editGrant.allowedSegments.includes("seg-2-tumor"),
      "Edit grant must pin seg-2-tumor",
    )
    assert(editGrant.roiBoundsLPS !== null, "Edit grant must pin roiBoundsLPS")

    // Reassign delivery from sess-old-disconnected -> sess-agent-live in Studio UI!
    await page.fill(
      `[data-testid="delivery-reassign-input-${editDelivery.deliveryId}"]`,
      "sess-agent-live",
    )
    await page.click(
      `[data-testid="delivery-reassign-btn-${editDelivery.deliveryId}"]`,
    )
    await page.waitForSelector(
      `[data-testid="delivery-previous-sessions-${editDelivery.deliveryId}"]`,
      { timeout: 15_000 },
    )

    // Verify old session is blocked from claiming!
    let oldSessionClaimCode = null
    try {
      await agentProjA.comments.claimDelivery({
        deliveryId: editDelivery.deliveryId,
        sessionId: "sess-old-disconnected",
        idempotencyKey: "idem-old-claim-blocked",
      })
    } catch (err) {
      oldSessionClaimCode = err?.code ?? null
    }
    assert(
      oldSessionClaimCode === "REVISION_CONFLICT",
      `Old session claim must fail with REVISION_CONFLICT, got ${oldSessionClaimCode}`,
    )

    // -------------------------------------------------------------------------
    // TEST 4 (AC2): Researcher moves to SLICE 22; Controlled External Agent
    //               completes bounded edit + verification + review + reply ->
    //               Studio receives reply WITHOUT hijacking SLICE 22!
    // -------------------------------------------------------------------------
    await page.locator('[data-testid="slice-slider"]').evaluate((el) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      ).set
      setter.call(el, "22")
      el.dispatchEvent(new Event("input", { bubbles: true }))
      el.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="mpr-viewport-axial"]')
          ?.getAttribute("data-slice-index") === "22",
    )

    // Controlled external Agent workflow on sess-agent-live with edit grant
    await agentProjA.comments.claimDelivery({
      deliveryId: editDelivery.deliveryId,
      sessionId: "sess-agent-live",
      idempotencyKey: "idem-claim-edit-live",
    })

    const runCreated = await agentProjA.runs.create({
      runId: "run-ms45-live-01",
      title: "第14层病灶漏标边界复查与修复",
      question: "核查并修补第14层 Tumor ROI 缺口",
      commentId: editDelivery.commentId,
      deliveryId: editDelivery.deliveryId,
      commentGrantId: editGrant.grantId,
      inputRevisions: [
        { role: "volume", artifact: caseA.volumeRef },
        { role: "segmentation", artifact: caseA.segRef },
      ],
      idempotencyKey: "idem-run-ms45-01",
    })
    const runId = runCreated.run.runId

    // Agent observes slice 14
    const obsSlice = await agentProjA.observations.slice({
      volume: caseA.volumeRef,
      plane: "axial",
      sliceIndex: 14,
      windowWidth: 400,
      windowLevel: 40,
      commentGrantId: editGrant.grantId,
    })

    // Agent creates bounded draft & paints missing tumor voxels strictly inside ROI on z=14
    const agentDraftRes = await agentProjA.drafts.create({
      base: caseA.segRef,
      commentGrantId: editGrant.grantId,
      idempotencyKey: "idem-agent-draft-edit",
    })
    const agentDraft = agentDraftRes.draft

    const strokeRes = await agentProjA.drafts.applyStroke({
      draftId: agentDraft.draftId,
      expectedHead: agentDraft.head,
      segmentId: "seg-2-tumor",
      operation: "paint",
      plane: "axial",
      sliceIndex: 14,
      radiusMm: 1.5,
      pointsPixel: [
        [16, 16],
        [16, 16],
      ],
      observation: {
        observationId: obsSlice.observationId,
        plane: "axial",
        sliceIndex: 14,
        widthPx: obsSlice.widthPx,
        heightPx: obsSlice.heightPx,
        pixelConvention: "zero-based pixel center",
        originLPS: obsSlice.originLPS,
        stepULPS: obsSlice.stepULPS,
        stepVLPS: obsSlice.stepVLPS,
        frameId: obsSlice.frameId,
      },
      commentGrantId: editGrant.grantId,
      idempotencyKey: "idem-agent-stroke-14",
    })
    const candidateRef = strokeRes.head

    // Run 4-pillar verification bundle + Core review validation
    const verifyBundle = await agentProjA.observations.bundle({
      mode: "verification",
      volume: caseA.volumeRef,
      segmentation: candidateRef,
      baselineSegmentation: caseA.segRef,
      draftId: agentDraft.draftId,
      roiIjk: editGrant.roiIjk ?? undefined,
      commentGrantId: editGrant.grantId,
      items: [
        {
          itemId: "verify-diff",
          kind: "history.diff",
          from: caseA.segRef,
          to: candidateRef,
        },
        {
          itemId: "verify-overlay-14",
          kind: "segmentation.overlay",
          plane: "axial",
          sliceIndex: 14,
          segmentIds: ["seg-2-tumor"],
        },
      ],
    })
    const validationRes = await agentProjA.reviews.validateCandidate({
      candidate: candidateRef,
      draftId: agentDraft.draftId,
      commentGrantId: editGrant.grantId,
    })
    assert(validationRes.passed === true, "Candidate validation must pass")

    const submittedReview = await agentProjA.reviews.submit({
      draftId: agentDraft.draftId,
      expectedCandidate: candidateRef,
      validationId: validationRes.validationId,
      expectedContentHash: validationRes.contentHash,
      verificationEvidence: verifyBundle.verificationEvidence,
      requireVerificationEvidence: true,
      commentGrantId: editGrant.grantId,
      note: "已按第14层 ROI 补齐病灶缺口并通过4支柱校验",
      idempotencyKey: "idem-agent-submit-review-1",
    })
    const reviewId = submittedReview.reviewId

    await agentProjA.runs.recordStep({
      runId,
      stepId: "step-submit-review",
      operationId: "draft.submitReview",
      stepStatus: "succeeded",
      outputs: [candidateRef],
      reviewId,
      idempotencyKey: "idem-run-step-review",
    })
    await agentProjA.runs.complete({
      runId,
      status: "completed",
      terminalReason: "已在第14层授权 ROI 内完成病灶修补、4支柱复核并提交人工审核。",
      idempotencyKey: "idem-run-complete-1",
    })

    const agentReply = await agentProjA.comments.reply({
      commentId: editDelivery.commentId,
      commentGrantId: editGrant.grantId,
      deliveryId: editDelivery.deliveryId,
      sessionId: "sess-agent-live",
      message: "已在授权 ROI 内修复第14层 Tumor 缺口并提交审核候选。",
      observationIds: [obsSlice.observationId],
      candidate: candidateRef,
      reviewId,
      noChangeNeeded: false,
      idempotencyKey: "idem-agent-edit-reply-1",
    })

    // Sync Studio while user is reading SLICE 22 -> MUST NOT hijack slice 22!
    await page.click('[data-testid="comments-refresh-btn"]')
    await page.waitForSelector(
      `[data-testid="comment-reply-view-diff-${agentReply.reply.replyId}"]`,
      { timeout: 15_000 },
    )
    const sliceAfterReply = await page.getAttribute(
      '[data-testid="mpr-viewport-axial"]',
      "data-slice-index",
    )
    assert(
      sliceAfterReply === "22",
      `NON-HIJACK VIOLATION: viewport moved from slice 22 to ${sliceAfterReply} upon reply arrival!`,
    )
    await page.screenshot({
      path: join(screenshotDir, "02-slice22-non-hijack-reply-arrived.png"),
    })

    // -------------------------------------------------------------------------
    // TEST 5 (AC2 & AC4): Click "查看差异" -> jumps to FIRST changed slice (14),
    //                     shows object/baseline/candidate/delta/4-pillar/citation chain,
    //                     and "返回原视图" returns to slice 22!
    // -------------------------------------------------------------------------
    await page.click(
      `[data-testid="comment-reply-view-diff-${agentReply.reply.replyId}"]`,
    )
    await page.waitForSelector('[data-testid="review-diff-banner"]', {
      timeout: 15_000,
    })

    const sliceAfterJump = await page.getAttribute(
      '[data-testid="mpr-viewport-axial"]',
      "data-slice-index",
    )
    assert(
      sliceAfterJump === "14",
      `Expected jump to first changed slice 14, got ${sliceAfterJump}`,
    )

    const diffTargetText = await page.textContent(
      '[data-testid="review-diff-target-objects"]',
    )
    const diffBaseText = await page.textContent(
      '[data-testid="review-diff-baseline-ref"]',
    )
    const diffCandText = await page.textContent(
      '[data-testid="review-diff-candidate-ref"]',
    )
    const diffDeltaText = await page.textContent(
      '[data-testid="review-diff-delta"]',
    )
    const diffValText = await page.textContent(
      '[data-testid="review-diff-validation-summary"]',
    )
    const chainEl = page.locator('[data-testid="review-diff-citation-chain"]')
    const chainCommentId = await chainEl.getAttribute("data-comment-id")
    const chainDeliveryId = await chainEl.getAttribute("data-delivery-id")
    const chainRunId = await chainEl.getAttribute("data-run-id")
    const chainCandRef = await chainEl.getAttribute("data-candidate-ref")
    const chainReviewId = await chainEl.getAttribute("data-review-id")

    assert(diffTargetText?.includes("seg-2-tumor"), "Missing target object seg-2-tumor")
    assert(diffBaseText?.includes(`${caseA.segRef.id}@1`), "Missing baseline ref")
    assert(diffCandText?.includes(`${caseA.segRef.id}@2`), "Missing candidate ref")
    assert(diffValText?.includes("改动范围 通过 ✓"), "Missing 4-pillar summary")
    assert(chainCommentId === editDelivery.commentId, "Chain commentId mismatch")
    assert(chainDeliveryId === editDelivery.deliveryId, "Chain deliveryId mismatch")
    assert(chainRunId === runId, "Chain runId mismatch")
    assert(chainCandRef === `${candidateRef.id}@${candidateRef.revision}`, "Chain candidateRef mismatch")
    assert(chainReviewId === reviewId, "Chain reviewId mismatch")

    await page.screenshot({
      path: join(screenshotDir, "03-first-diff-jump-slice14.png"),
    })

    // Return to previous view -> back to slice 22!
    await page.click('[data-testid="review-diff-return-btn"]')
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="mpr-viewport-axial"]')
          ?.getAttribute("data-slice-index") === "22",
    )

    // -------------------------------------------------------------------------
    // TEST 6 (AC3): Core Server Restart + Browser Reload -> Relocate Anchor
    //               lands on exact original voxel (voxelParityVerified=true)!
    // -------------------------------------------------------------------------
    await coreSvc.stop()
    coreSvc = await startCore()
    coreBaseUrl = coreSvc.baseUrl

    await page.reload({ waitUntil: "networkidle" })
    await page.waitForSelector(
      `[data-testid="comment-relocate-btn-${editDelivery.commentId}"]`,
      { timeout: 20_000 },
    )
    await page.click(
      `[data-testid="comment-relocate-btn-${editDelivery.commentId}"]`,
    )
    await page.waitForSelector('[data-testid="relocated-anchor-banner"]', {
      timeout: 15_000,
    })
    const parity = await page.getAttribute(
      '[data-testid="relocated-anchor-banner"]',
      "data-voxel-parity",
    )
    const relocatedSlice = await page.getAttribute(
      '[data-testid="mpr-viewport-axial"]',
      "data-slice-index",
    )
    assert(parity === "true", `Expected voxelParityVerified=true, got ${parity}`)
    assert(relocatedSlice === "14", `Expected relocated slice 14, got ${relocatedSlice}`)
    await page.screenshot({
      path: join(screenshotDir, "04-post-restart-relocate-parity.png"),
    })

    // -------------------------------------------------------------------------
    // TEST 7 (AC3): Strict Project Isolation -> Switch to Project B -> 0 comments, 0 pending
    // -------------------------------------------------------------------------
    await page.click('[data-testid="sidebar-toggle"]')
    await page.waitForSelector(`[data-testid="rail-project-${PROJECT_B}"]`, {
      timeout: 10_000,
    })
    await page.click(`[data-testid="rail-project-${PROJECT_B}"]`)
    await page.waitForSelector(`[data-testid="open-study-${caseB.volumeRef.id}"]`, {
      timeout: 15_000,
    })
    await page.click(`[data-testid="open-study-${caseB.volumeRef.id}"]`)
    await page.waitForSelector('[data-testid="spatial-comment-panel"]', {
      timeout: 15_000,
    })
    await page.waitForFunction(
      (pb) =>
        document
          .querySelector('[data-testid="spatial-comment-panel"]')
          ?.getAttribute("data-project-id") === pb,
      PROJECT_B,
    )
    const projBCommentCount = await page.getAttribute(
      '[data-testid="spatial-comment-panel"]',
      "data-comment-count",
    )
    const projBPendingReviews = await page.getAttribute(
      '[data-testid="review-queue-panel"]',
      "data-pending-count",
    )
    assert(
      projBCommentCount === "0" && projBPendingReviews === "0",
      `Project B leaked counts: comments=${projBCommentCount}, reviews=${projBPendingReviews}`,
    )
    await page.screenshot({
      path: join(screenshotDir, "05-project-b-isolation.png"),
    })

    // -------------------------------------------------------------------------
    // TEST 8 (AC3): Stale Candidate Warning & Explicit "重新比较"
    // -------------------------------------------------------------------------
    // Create a second competing review from baseline @1, then approve rev-1 (advancing approvedHead to @2)
    const freshClient = createClient({
      baseUrl: coreBaseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })
    const freshProjA = freshClient.projects.open(PROJECT_A, {
      workspaceId: WORKSPACE_ID,
    })
    const draft2 = (
      await freshProjA.drafts.create({
        base: caseA.segRef,
        idempotencyKey: "idem-stale-competing-draft",
      })
    ).draft
    const obs14Human = await freshProjA.observations.slice({
      volume: caseA.volumeRef,
      plane: "axial",
      sliceIndex: 14,
      windowWidth: 400,
      windowLevel: 40,
    })
    const stroke2 = await freshProjA.drafts.applyStroke({
      draftId: draft2.draftId,
      expectedHead: draft2.head,
      segmentId: "seg-2-tumor",
      operation: "paint",
      plane: "axial",
      sliceIndex: 14,
      radiusMm: 2.0,
      pointsPixel: [
        [15, 15],
        [17, 17],
      ],
      observation: {
        observationId: obs14Human.observationId,
        plane: "axial",
        sliceIndex: 14,
        widthPx: obs14Human.widthPx,
        heightPx: obs14Human.heightPx,
        pixelConvention: "zero-based pixel center",
        originLPS: obs14Human.originLPS,
        stepULPS: obs14Human.stepULPS,
        stepVLPS: obs14Human.stepVLPS,
        frameId: obs14Human.frameId,
      },
      idempotencyKey: "idem-stale-stroke-2",
    })
    const val2 = await freshProjA.reviews.validateCandidate({
      candidate: stroke2.head,
      draftId: draft2.draftId,
    })
    const rev2 = await freshProjA.reviews.submit({
      draftId: draft2.draftId,
      expectedCandidate: stroke2.head,
      validationId: val2.validationId,
      expectedContentHash: val2.contentHash,
      note: "竞争候选修订（稍后将因基线推进变为过期）",
      idempotencyKey: "idem-stale-submit-2",
    })

    // Approve first review (rev-1) -> approvedHead advances to @2 -> rev2 becomes STALE!
    const rev1Inspected = await freshProjA.reviews.inspect(reviewId)
    await freshProjA.reviews.approve({
      reviewId,
      expectedCandidate: rev1Inspected.review.candidate,
      expectedBaseApproved: rev1Inspected.review.baseApproved,
      expectedContentHash: rev1Inspected.review.contentHash,
      validationId: rev1Inspected.review.validationId,
      explicitSelfReview: true,
      idempotencyKey: "idem-approve-rev1-make-rev2-stale",
    })

    // Return to Project A Study A in Studio and verify stale warning + "重新比较"
    await page.click('[data-testid="sidebar-toggle"]')
    await page.click(`[data-testid="rail-project-${PROJECT_A}"]`)
    await page.waitForSelector(`[data-testid="open-study-${caseA.volumeRef.id}"]`, {
      timeout: 15_000,
    })
    await page.click(`[data-testid="open-study-${caseA.volumeRef.id}"]`)
    await page.waitForSelector(
      `[data-testid="review-queue-recompare-${rev2.reviewId}"]`,
      { timeout: 15_000 },
    )
    const blindApproveCount = await page
      .locator(`[data-testid="review-queue-approve-${rev2.reviewId}"]`)
      .count()
    assert(
      blindApproveCount === 0,
      "Stale review must NOT expose blind direct approve button",
    )
    await page.click(`[data-testid="review-queue-open-diff-${rev2.reviewId}"]`)
    await page.waitForSelector('[data-testid="review-diff-recompare-btn"]', {
      timeout: 15_000,
    })
    await page.click('[data-testid="review-diff-recompare-btn"]')
    await page.waitForSelector('[data-testid="review-diff-live-recompare-result"]', {
      timeout: 15_000,
    })
    const liveRecompareText = await page.textContent(
      '[data-testid="review-diff-live-recompare-result"]',
    )
    await page.screenshot({
      path: join(screenshotDir, "06-stale-candidate-recompare.png"),
    })

    const summary = {
      ok: true,
      schemaUserVersion: schemaVersionBefore,
      plainNoteZeroRunsVerified: true,
      askGrantWriteBlocked: {
        code: askWriteErrorCode,
        reason: askWriteErrorReason,
      },
      noChangeReplyZeroFakeReviews: pendingAfterNoChange === "0",
      reassignmentOldSessionBlockedCode: oldSessionClaimCode,
      nonHijackSlicePreserved: Number(sliceAfterReply),
      firstChangedSliceJumped: Number(sliceAfterJump),
      diffDeltaText: diffDeltaText?.trim(),
      citationChain: {
        commentId: chainCommentId,
        deliveryId: chainDeliveryId,
        runId: chainRunId,
        candidateRef: chainCandRef,
        reviewId: chainReviewId,
      },
      postRestartRelocateVoxelParityVerified: parity === "true",
      postRestartRelocatedSlice: Number(relocatedSlice),
      projectBIsolated: {
        comments: Number(projBCommentCount),
        pendingReviews: Number(projBPendingReviews),
      },
      staleCandidateRecompare: {
        staleReviewId: rev2.reviewId,
        blindApproveBlocked: blindApproveCount === 0,
        liveRecompareText: liveRecompareText?.trim(),
      },
      screenshotsArchivedCount: 6,
    }

    assert(
      !containsLocalFilesystemPath(JSON.stringify(summary)),
      "Summary must not leak local filesystem paths",
    )
    console.log(JSON.stringify(summary, null, 2))
  } finally {
    if (browser) await browser.close().catch(() => {})
    await new Promise((r) => studioServer.close(() => r()))
    await coreSvc.stop().catch(() => {})
    rmSync(runRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
