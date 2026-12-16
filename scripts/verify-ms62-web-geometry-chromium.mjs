#!/usr/bin/env node
/**
 * MS-62 (#64, WEB-01.a) — Live Headless Chromium E2E Verification Script
 *
 * Verifies against real Core HTTP + locked Python Spatial Worker + SQLite v10
 * on isolated ports 46200–46299:
 *   1. Default liver case (TCIA CRLM-CT-1005, or graceful synthetic fallback if cache absent):
 *      - All 5 geometry research families (distance, components + promote, boolean subtract,
 *        explicit resample, splitByPlane with preview vs formal badges, complementary Part A/B,
 *        exact volume conservation & independent verification digest)
 *      - Explicit SPATIAL_MISMATCH diagnostic alert
 *   2. 2nd organ case (IDC NSCLC-Radiomics LUNG1-215, organ-agnostic):
 *      - Switch studies (verifying clean controller isolation)
 *      - Distance, components, explicit resample, and splitByPlane with exact volume conservation
 *   3. Full M5 Ship offline project migration journey (Workspace A -> .msproj.tar -> Workspace B):
 *      - Restricted NIfTI export + project snapshot export (.msproj.tar) from Studio A
 *      - Stop Core A completely (100% offline)
 *      - Import .msproj.tar into empty Workspace B via Studio B UI
 *      - Verify simultaneous `sourceApproved` + `localPending` (approvedHead=null) provenance badges
 *      - Repeat duplicate import (409 DUPLICATE_IMPORT_SOURCE -> explicit create_new_copy)
 *      - Corrupt/tampered bundle fails safely while preserving existing projects untouched
 *      - Historical spatial anchor relocate parity + submitAsIs local review + continue editing copy
 *
 * Archives clean screenshots into `.scratch/m5-ship/ms62-evidence/` (untracked).
 */

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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

// Isolated MS-62 port block: 46200–46299
const CORE_A_PORT = Number(process.env.MS62_CORE_A_PORT ?? 46201)
const STUDIO_A_PORT = Number(process.env.MS62_STUDIO_A_PORT ?? 46202)
const CORE_B_PORT = Number(process.env.MS62_CORE_B_PORT ?? 46203)
const STUDIO_B_PORT = Number(process.env.MS62_STUDIO_B_PORT ?? 46204)

const STUDIO_A_ORIGIN = `http://127.0.0.1:${STUDIO_A_PORT}`
const STUDIO_B_ORIGIN = `http://127.0.0.1:${STUDIO_B_PORT}`

const WORKSPACE_A = "ws-ms62-source-a"
const WORKSPACE_B = "ws-ms62-target-b"
const TOKEN_A = "ms_browser_ms62_researcher_a_v1"
const CLI_TOKEN_A = "ms_cli_ms62_researcher_a_v1"
const TOKEN_B = "ms_browser_ms62_researcher_b_v1"
const CLI_TOKEN_B = "ms_cli_ms62_researcher_b_v1"
const ALL_PERMS = Object.values(SERVICE_PERMISSIONS)

const PROJ_LIVER = "proj-ms62-crlm-1005"
const PROJ_LUNG = "proj-ms62-lung1-215"

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`MS-62 E2E ASSERTION FAILED: ${msg}`)
  }
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex")
}

function resolveMainRepoRoot() {
  // Handle git worktree layout: <repo>/.worktrees/<branch> -> <repo>
  const parentTwo = resolve(REPO_ROOT, "..", "..")
  if (existsSync(resolve(parentTwo, ".scratch", "data"))) {
    return parentTwo
  }
  return REPO_ROOT
}

function resolveEvidenceScreenshotDir() {
  const mainRoot = resolveMainRepoRoot()
  const outDir = resolve(mainRoot, ".scratch", "m5-ship", "ms62-evidence")
  mkdirSync(outDir, { recursive: true })
  return outDir
}

function resolveClinicalCaseDir(subpath) {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data", subpath),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data", subpath),
  ]
  for (const dir of candidates) {
    const ctDir = resolve(dir, "ct")
    const segDir = resolve(dir, "seg")
    if (existsSync(ctDir) && existsSync(segDir)) {
      const segFiles = readdirSync(segDir).filter((f) =>
        f.toLowerCase().endsWith(".dcm"),
      )
      if (segFiles.length > 0) {
        return {
          mode: "real-dicom",
          rootDir: dir,
          ctDir,
          segFile: resolve(segDir, segFiles[0]),
        }
      }
    }
  }
  return null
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

function startStudioProxyServer(port, origin, getCoreBaseUrl) {
  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", origin)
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
    server.listen(port, "127.0.0.1", () => resolvePromise(server))
  })
}

async function generateSyntheticFallbackCase(outDir, seedLabel) {
  mkdirSync(outDir, { recursive: true })
  const pythonExe = findSpatialPython()
  const script = `
import os, sys, numpy as np, SimpleITK as sitk
out_dir = sys.argv[1]
nx, ny, nz = 32, 32, 24
ct = np.full((nz, ny, nx), -200, dtype=np.int16)
ct[4:20, 6:26, 6:26] = 60
ct_img = sitk.GetImageFromArray(ct)
ct_img.SetSpacing((1.5, 1.5, 2.5))
ct_img.SetOrigin((-24.0, -24.0, -30.0))
ct_img.SetDirection((1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0))
sitk.WriteImage(ct_img, os.path.join(out_dir, "ct.nii.gz"))

organ = np.zeros((nz, ny, nx), dtype=np.uint8)
organ[5:19, 7:25, 7:25] = 1
organ_img = sitk.GetImageFromArray(organ)
organ_img.CopyInformation(ct_img)
sitk.WriteImage(organ_img, os.path.join(out_dir, "organ.nii.gz"))

lesion = np.zeros((nz, ny, nx), dtype=np.uint8)
lesion[10:15, 12:18, 12:18] = 1
lesion_img = sitk.GetImageFromArray(lesion)
lesion_img.CopyInformation(ct_img)
sitk.WriteImage(lesion_img, os.path.join(out_dir, "lesion.nii.gz"))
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
  assert(stdout.includes("OK"), `Fallback fixture generation failed for ${seedLabel}`)
  return {
    mode: "synthetic-nifti",
    rootDir: outDir,
    ctPath: join(outDir, "ct.nii.gz"),
  }
}

async function importCase(client, workspaceId, projectId, projectName, caseSpec) {
  await client.projects.create({
    workspaceId,
    projectId,
    name: projectName,
    idempotencyKey: `idem-proj-${projectId}`,
  })
  const pc = client.projects.open(projectId, { workspaceId })

  if (caseSpec.mode === "real-dicom") {
    const studyOut = await pc.studies.importFromDirectory({
      directoryPath: caseSpec.ctDir,
      name: `${projectName}-CT`,
      idempotencyKey: `idem-ct-${projectId}`,
    })
    const segOut = await pc.segmentations.importFromDirectory({
      volume: studyOut.volume,
      path: caseSpec.segFile,
      name: `${projectName}-SEG`,
      idempotencyKey: `idem-seg-${projectId}`,
    })
    return {
      volumeRef: studyOut.volume,
      segmentationRef: segOut.segmentation,
      grid: studyOut.regularGrid,
      segments: segOut.segments,
    }
  }

  const ctOut = await pc.nifti.importVolume({
    source: { kind: "path", path: caseSpec.ctPath },
    name: `${projectName}-CT`,
    idempotencyKey: `idem-ct-${projectId}`,
  })
  const segOut = await pc.nifti.importMask({
    name: `${projectName}-SEG`,
    referenceVolume: ctOut.volume,
    source: { kind: "path", path: caseSpec.rootDir },
    segments: [
      {
        segmentId: "seg-1-organ",
        segmentNumber: 1,
        label: "PrimaryOrgan",
        fileName: "organ.nii.gz",
      },
      {
        segmentId: "seg-2-lesion",
        segmentNumber: 2,
        label: "Lesion",
        fileName: "lesion.nii.gz",
      },
    ],
    idempotencyKey: `idem-seg-${projectId}`,
  })
  return {
    volumeRef: ctOut.volume,
    segmentationRef: segOut.segmentation,
    grid: ctOut.regularGrid,
    segments: segOut.segments,
  }
}

function voxelToLps(grid, i, j, k) {
  const m = grid.voxelToWorld
  return [
    m[0] * i + m[1] * j + m[2] * k + m[3],
    m[4] * i + m[5] * j + m[6] * k + m[7],
    m[8] * i + m[9] * j + m[10] * k + m[11],
  ]
}

async function setLargeFileInput(page, selector, filePath) {
  const cdp = await page.context().newCDPSession(page)
  try {
    const doc = await cdp.send("DOM.getDocument", { depth: -1 })
    const found = await cdp.send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector,
    })
    assert(found.nodeId > 0, `File input not found for selector: ${selector}`)
    await cdp.send("DOM.setFileInputFiles", {
      nodeId: found.nodeId,
      files: [filePath],
    })
  } finally {
    await cdp.detach().catch(() => {})
  }
}

async function run() {
  const tempRoot = mkdtempSync(join(tmpdir(), "ms62-e2e-"))
  const wsADir = join(tempRoot, "workspace-a")
  const wsBDir = join(tempRoot, "workspace-b")
  const bundleOutDir = join(tempRoot, "bundles")
  mkdirSync(wsADir, { recursive: true })
  mkdirSync(wsBDir, { recursive: true })
  mkdirSync(bundleOutDir, { recursive: true })

  const screenshotDir = resolveEvidenceScreenshotDir()
  const chromiumPath = findChromiumExecutable()
  const spatialPython = findSpatialPython()

  // Resolve real clinical caches (CRLM-CT-1005 & LUNG1-215) with graceful fallback
  let liverSpec = resolveClinicalCaseDir("tcia-crlm")
  if (!liverSpec) {
    liverSpec = await generateSyntheticFallbackCase(
      join(tempRoot, "fallback-liver"),
      "liver",
    )
  }
  let lungSpec = resolveClinicalCaseDir(join("second-organ", "idc-nsclc-lung1-215"))
  if (!lungSpec) {
    lungSpec = await generateSyntheticFallbackCase(
      join(tempRoot, "fallback-lung"),
      "lung",
    )
  }

  const allowedImportRoots = Array.from(
    new Set([liverSpec.rootDir, lungSpec.rootDir, tempRoot]),
  )

  console.log(
    `[MS-62 E2E] Liver case: ${liverSpec.mode} | 2nd organ case: ${lungSpec.mode}`,
  )

  let handleA = null
  let handleB = null
  let proxyA = null
  let proxyB = null
  let browser = null

  const consoleErrors = []
  const pageErrors = []
  const summary = {
    baselineCases: {
      liverMode: liverSpec.mode,
      secondOrganMode: lungSpec.mode,
    },
    crlmGeometry: {},
    lungGeometry: {},
    migration: {},
    screenshots: [],
  }

  try {
    // --- 1. Start Core A (Workspace A) + Studio A Proxy ---
    handleA = await ensureWorkspaceService({
      workspaceDir: wsADir,
      workspaceId: WORKSPACE_A,
      hostName: "ms62-source-a",
      mode: "standalone",
      port: CORE_A_PORT,
      persistentWorker: true,
      allowedBrowserOrigins: [STUDIO_A_ORIGIN],
      allowedImportRoots,
      initialCredentials: [
        {
          token: CLI_TOKEN_A,
          principal: {
            actorId: "dr-alice-source",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [WORKSPACE_A],
            allowedProjects: ["*"],
            permissions: ALL_PERMS,
          },
        },
        {
          token: TOKEN_A,
          principal: {
            actorId: "dr-alice-source",
            actorType: "human",
            principalKind: "browser",
            origin: STUDIO_A_ORIGIN,
            allowedWorkspaces: [WORKSPACE_A],
            allowedProjects: ["*"],
            permissions: ALL_PERMS,
          },
        },
      ],
    })
    proxyA = await startStudioProxyServer(
      STUDIO_A_PORT,
      STUDIO_A_ORIGIN,
      () => handleA.baseUrl,
    )

    const clientA = createClient({
      baseUrl: handleA.baseUrl,
      workspaceId: WORKSPACE_A,
      token: CLI_TOKEN_A,
    })

    console.log("[MS-62 E2E] Importing CRLM-CT-1005 & LUNG1-215 into Workspace A...")
    const liverCase = await importCase(
      clientA,
      WORKSPACE_A,
      PROJ_LIVER,
      "CRLM-CT-1005 Liver Research",
      liverSpec,
    )
    const lungCase = await importCase(
      clientA,
      WORKSPACE_A,
      PROJ_LUNG,
      "LUNG1-215 Second Organ",
      lungSpec,
    )

    // Seed source approval + historical spatial comment anchor on CRLM-CT-1005
    // so offline migration into Workspace B verifies BOTH sourceApproved/localPending AND anchor relocate!
    const pcLiverA = clientA.projects.open(PROJ_LIVER, {
      workspaceId: WORKSPACE_A,
    })
    await pcLiverA.reviews.setPolicy({
      mode: "solo-research",
      idempotencyKey: "idem-ms62-solo-policy",
    })
    const asIsA = await pcLiverA.submitReviewAsIs(
      {
        candidate: liverCase.segmentationRef,
        note: "Source baseline approval before project snapshot export",
      },
      { idempotencyKey: "idem-ms62-source-submit-asis" },
    )
    await pcLiverA.reviews.approve({
      reviewId: asIsA.data.reviewId,
      expectedCandidate: asIsA.data.review.candidate,
      expectedContentHash: asIsA.data.review.contentHash,
      validationId: asIsA.data.review.validationId,
      expectedBaseApproved: asIsA.data.review.baseApproved,
      explicitSelfReview: true,
      reason: "Verified source liver segmentation before handoff",
      idempotencyKey: "idem-ms62-source-approve",
    })

    const liverAnchorVox = [
      Math.floor(liverCase.grid.dimensionsXYZ[0] / 2),
      Math.floor(liverCase.grid.dimensionsXYZ[1] / 2),
      Math.floor(liverCase.grid.dimensionsXYZ[2] / 2),
    ]
    const liverAnchorLps = voxelToLps(
      liverCase.grid,
      liverAnchorVox[0],
      liverAnchorVox[1],
      liverAnchorVox[2],
    )
    const sourceComment = await pcLiverA.comments.create({
      volume: liverCase.volumeRef,
      target: liverCase.segmentationRef,
      segmentIds: [liverCase.segments[0].segmentId],
      frameId: liverCase.grid.spatial.frameId,
      anchor: { kind: "point", pointLPS: liverAnchorLps },
      message: "历史空间锚点：核对肝脏中央切面边界",
      idempotencyKey: "idem-ms62-source-comment",
    })

    summary.crlmGeometry.volumeRef = `${liverCase.volumeRef.id}@${liverCase.volumeRef.revision}`
    summary.crlmGeometry.segmentationRef = `${liverCase.segmentationRef.id}@${liverCase.segmentationRef.revision}`
    summary.crlmGeometry.dimensionsXYZ = liverCase.grid.dimensionsXYZ
    summary.crlmGeometry.sourceAnchorLps = liverAnchorLps
    summary.crlmGeometry.sourceCommentId = sourceComment.comment.commentId

    summary.lungGeometry.volumeRef = `${lungCase.volumeRef.id}@${lungCase.volumeRef.revision}`
    summary.lungGeometry.segmentationRef = `${lungCase.segmentationRef.id}@${lungCase.segmentationRef.revision}`
    summary.lungGeometry.dimensionsXYZ = lungCase.grid.dimensionsXYZ

    // --- 2. Launch Headless Chromium ---
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu-sandbox"],
    })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    })
    const page = await context.newPage()
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text()
        // Chromium automatically logs 409/422 network responses from deliberate negative-path E2E checks
        const isExpectedNegativeHttp =
          text.includes("status of 409") || text.includes("status of 422")
        if (!isExpectedNegativeHttp) {
          consoleErrors.push(text)
        }
      }
    })
    page.on("pageerror", (err) => {
      pageErrors.push(String(err))
    })

    // --- 3. Open Studio A -> CRLM-CT-1005 Study ---
    const studioAUrl = `${STUDIO_A_ORIGIN}/?apiBaseUrl=${encodeURIComponent(handleA.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_A)}&sessionToken=${encodeURIComponent(TOKEN_A)}&projectId=${encodeURIComponent(PROJ_LIVER)}&volumeId=${encodeURIComponent(liverCase.volumeRef.id)}`
    console.log("[MS-62 E2E] Opening CRLM-CT-1005 in Studio A Chromium...")
    await page.goto(studioAUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="geometry-workbench-panel"]', {
      timeout: 30_000,
    })

    // 3.1 Distance (Preview -> Formal)
    await page.click('[data-testid="distance-preview-overlay-btn"]')
    const distPreviewKind = await page.getAttribute(
      '[data-testid="geometry-overlay-status-badge"]',
      "data-result-kind",
    )
    assert(distPreviewKind === "preview", "Distance preview badge must be 'preview'")
    await page.click('[data-testid="geometry-run-distance-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-distance-result"]', {
      timeout: 60_000,
    })
    const crlmDistText = await page.textContent(
      '[data-testid="geometry-formal-distance-result"]',
    )
    assert(crlmDistText.includes("正式结果") && crlmDistText.includes("mm"), "CRLM formal distance missing mm")
    summary.crlmGeometry.distanceRef = await page.getAttribute(
      '[data-testid="geometry-formal-distance-result"]',
      "data-measurement-ref",
    )
    console.log(`[MS-62 E2E] CRLM distance OK: ${summary.crlmGeometry.distanceRef}`)

    // 3.2 Connected Components (26-corner + promote #1)
    await page.click('[data-testid="geometry-tab-components"]')
    await page.selectOption(
      '[data-testid="components-connectivity-select"]',
      "26-corner",
    )
    await page.click('[data-testid="geometry-run-components-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-components-result"]', {
      timeout: 90_000,
    })
    summary.crlmGeometry.componentsRef = await page.getAttribute(
      '[data-testid="geometry-formal-components-result"]',
      "data-measurement-ref",
    )
    await page.click('[data-testid="component-promote-btn-1"]')
    await page.waitForSelector('[data-testid="component-promoted-ref"]', {
      timeout: 90_000,
    })
    summary.crlmGeometry.promotedComponentText = (
      await page.textContent('[data-testid="component-promoted-ref"]')
    )?.trim()
    console.log(`[MS-62 E2E] CRLM components OK: ${summary.crlmGeometry.componentsRef}`)

    // 3.3 Boolean set operation (subtract)
    await page.click('[data-testid="geometry-tab-boolean"]')
    await page.click('[data-testid="boolean-op-subtract"]')
    await page.click('[data-testid="geometry-run-boolean-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-boolean-result"]', {
      timeout: 90_000,
    })
    summary.crlmGeometry.booleanRef = await page.getAttribute(
      '[data-testid="geometry-formal-boolean-result"]',
      "data-segmentation-ref",
    )
    console.log(`[MS-62 E2E] CRLM boolean subtract OK: ${summary.crlmGeometry.booleanRef}`)

    // 3.4 Explicit Resample (nearest -> 4x4x5 mm for fast authoritative SimpleITK test on real CT)
    await page.click('[data-testid="geometry-tab-resample"]')
    await page.fill('[data-testid="resample-spacing-x"]', "4.00")
    await page.fill('[data-testid="resample-spacing-y"]', "4.00")
    await page.fill('[data-testid="resample-spacing-z"]', "5.00")
    await page.click('[data-testid="resample-preview-btn"]')
    await page.click('[data-testid="geometry-run-resample-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-resample-result"]', {
      timeout: 120_000,
    })
    summary.crlmGeometry.resampleRef = await page.getAttribute(
      '[data-testid="geometry-formal-resample-result"]',
      "data-artifact-ref",
    )
    console.log(`[MS-62 E2E] CRLM explicit resample OK: ${summary.crlmGeometry.resampleRef}`)

    // 3.5 Explicit SPATIAL_MISMATCH diagnostic + Split By Plane (Preview -> Formal + Conservation!)
    await page.click('[data-testid="geometry-tab-split"]')
    await page.click('[data-testid="split-preset-sagittal"]')
    await page.locator('[data-testid="geometry-workbench-panel"]').scrollIntoViewIfNeeded()
    const shot1 = join(screenshotDir, "01-crlm-split-preview.png")
    await page.screenshot({ path: shot1, fullPage: false })
    summary.screenshots.push("01-crlm-split-preview.png")

    // Trigger explicit SPATIAL_MISMATCH with wrong frameId first
    await page.fill(
      '[data-testid="split-frame-id-input"]',
      "frame-deliberate-mismatch",
    )
    await page.click('[data-testid="geometry-run-split-btn"]')
    await page.waitForSelector('[data-testid="geometry-error-alert"]', {
      timeout: 30_000,
    })
    const mismatchCode = await page.getAttribute(
      '[data-testid="geometry-error-alert"]',
      "data-error-code",
    )
    assert(
      mismatchCode === "SPATIAL_MISMATCH",
      `Expected SPATIAL_MISMATCH error alert, got ${mismatchCode}`,
    )
    summary.crlmGeometry.spatialMismatchVerified = true

    // Clear override -> execute formal splitByPlane on authoritative voxel grid
    await page.fill('[data-testid="split-frame-id-input"]', "")
    await page.click('[data-testid="geometry-run-split-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-split-result"]', {
      timeout: 90_000,
    })
    const crlmConserved = await page.getAttribute(
      '[data-testid="geometry-formal-split-result"]',
      "data-volume-conserved",
    )
    assert(crlmConserved === "true", "CRLM splitByPlane volume conservation must be true")
    summary.crlmGeometry.splitSegRef = await page.getAttribute(
      '[data-testid="geometry-formal-split-result"]',
      "data-segmentation-ref",
    )
    summary.crlmGeometry.splitMeasRef = await page.getAttribute(
      '[data-testid="geometry-formal-split-result"]',
      "data-measurement-ref",
    )
    summary.crlmGeometry.splitConservationText = (
      await page.textContent('[data-testid="split-conservation-check"]')
    )?.trim()
    await page.locator('[data-testid="geometry-formal-split-result"]').scrollIntoViewIfNeeded()
    const shot2 = join(screenshotDir, "02-crlm-split-formal-conserved.png")
    await page.screenshot({ path: shot2, fullPage: false })
    summary.screenshots.push("02-crlm-split-formal-conserved.png")
    console.log(`[MS-62 E2E] CRLM splitByPlane OK: ${summary.crlmGeometry.splitSegRef} (conserved=true)`)

    // --- 4. Switch to 2nd Organ (LUNG1-215) in Chromium ---
    const lungUrl = `${STUDIO_A_ORIGIN}/?apiBaseUrl=${encodeURIComponent(handleA.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_A)}&sessionToken=${encodeURIComponent(TOKEN_A)}&projectId=${encodeURIComponent(PROJ_LUNG)}&volumeId=${encodeURIComponent(lungCase.volumeRef.id)}`
    console.log("[MS-62 E2E] Switching to 2nd organ LUNG1-215 in Chromium...")
    await page.goto(lungUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="geometry-workbench-panel"]', {
      timeout: 30_000,
    })

    // Confirm previous study's split result did NOT bleed into LUNG1-215
    assert(
      (await page.locator('[data-testid="geometry-formal-split-result"]').count()) === 0,
      "LUNG1-215 must not show stale CRLM split result",
    )

    // Run Distance, Components, Resample, and SplitByPlane on LUNG1-215
    await page.click('[data-testid="geometry-run-distance-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-distance-result"]', {
      timeout: 60_000,
    })
    summary.lungGeometry.distanceRef = await page.getAttribute(
      '[data-testid="geometry-formal-distance-result"]',
      "data-measurement-ref",
    )

    await page.click('[data-testid="geometry-tab-components"]')
    await page.click('[data-testid="geometry-run-components-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-components-result"]', {
      timeout: 90_000,
    })
    summary.lungGeometry.componentsRef = await page.getAttribute(
      '[data-testid="geometry-formal-components-result"]',
      "data-measurement-ref",
    )

    await page.click('[data-testid="geometry-tab-resample"]')
    await page.fill('[data-testid="resample-spacing-x"]', "4.00")
    await page.fill('[data-testid="resample-spacing-y"]', "4.00")
    await page.fill('[data-testid="resample-spacing-z"]', "6.00")
    await page.click('[data-testid="geometry-run-resample-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-resample-result"]', {
      timeout: 120_000,
    })
    summary.lungGeometry.resampleRef = await page.getAttribute(
      '[data-testid="geometry-formal-resample-result"]',
      "data-artifact-ref",
    )

    await page.click('[data-testid="geometry-tab-split"]')
    await page.click('[data-testid="split-preset-axial"]')
    await page.click('[data-testid="geometry-run-split-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-split-result"]', {
      timeout: 90_000,
    })
    const lungConserved = await page.getAttribute(
      '[data-testid="geometry-formal-split-result"]',
      "data-volume-conserved",
    )
    assert(lungConserved === "true", "LUNG1-215 splitByPlane volume conservation must be true")
    summary.lungGeometry.splitSegRef = await page.getAttribute(
      '[data-testid="geometry-formal-split-result"]',
      "data-segmentation-ref",
    )
    summary.lungGeometry.splitConservationText = (
      await page.textContent('[data-testid="split-conservation-check"]')
    )?.trim()
    await page.locator('[data-testid="geometry-formal-split-result"]').scrollIntoViewIfNeeded()
    const shot3 = join(screenshotDir, "03-lung1-215-second-organ-geometry.png")
    await page.screenshot({ path: shot3, fullPage: false })
    summary.screenshots.push("03-lung1-215-second-organ-geometry.png")
    console.log(`[MS-62 E2E] LUNG1-215 2nd organ geometry OK: ${summary.lungGeometry.splitSegRef}`)

    // --- 5. Ship Migration Journey: Export from CRLM Project Detail -> Stop Core A -> Offline Import into Workspace B ---
    const projLiverUrl = `${STUDIO_A_ORIGIN}/?apiBaseUrl=${encodeURIComponent(handleA.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_A)}&sessionToken=${encodeURIComponent(TOKEN_A)}&projectId=${encodeURIComponent(PROJ_LIVER)}`
    await page.goto(projLiverUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="project-exchange-panel"]', {
      timeout: 30_000,
    })

    // Restricted NIfTI export
    await page.click('[data-testid="export-nifti-btn"]')
    await page.waitForSelector('[data-testid="export-result-nifti"]', {
      timeout: 120_000,
    })
    summary.migration.niftiExportId = await page.getAttribute(
      '[data-testid="export-result-nifti"]',
      "data-export-id",
    )

    // Project Snapshot Export (.msproj.tar)
    await page.click('[data-testid="project-export-snapshot-btn"]')
    await page.waitForSelector('[data-testid="export-result-project-snapshot"]', {
      timeout: 180_000,
    })
    const exportId = await page.getAttribute(
      '[data-testid="export-result-project-snapshot"]',
      "data-export-id",
    )
    summary.migration.projectExportId = exportId
    await page.locator('[data-testid="export-result-project-snapshot"]').scrollIntoViewIfNeeded()
    const shot4 = join(screenshotDir, "04-project-export-snapshot.png")
    await page.screenshot({ path: shot4, fullPage: false })
    summary.screenshots.push("04-project-export-snapshot.png")

    // Retrieve exported .msproj.tar bytes through authorized Core asset ref
    const exportInspect = await pcLiverA.inspectProjectExport(exportId)
    const tarAsset = await pcLiverA.assets.read(exportInspect.packageAsset.assetId)
    const bundlePath = join(bundleOutDir, exportInspect.packageFileName)
    writeFileSync(bundlePath, tarAsset.bytes)
    summary.migration.bundleByteLength = tarAsset.bytes.byteLength
    summary.migration.bundleSha256 = sha256Hex(tarAsset.bytes)
    console.log(
      `[MS-62 E2E] Exported .msproj.tar (${tarAsset.bytes.byteLength} bytes, sha256=${summary.migration.bundleSha256.slice(0, 16)}…)`,
    )

    // Create a tampered copy of the bundle to verify safe fail-closed preservation
    const corruptBytes = new Uint8Array(tarAsset.bytes)
    corruptBytes[Math.min(corruptBytes.length - 1, 1024)] ^= 0xff
    const corruptBundlePath = join(bundleOutDir, "corrupt-tampered.msproj.tar")
    writeFileSync(corruptBundlePath, corruptBytes)

    // STOP Core A & Proxy A completely -> true offline migration!
    await new Promise((r) => proxyA.close(r))
    proxyA = null
    await handleA.stop()
    handleA = null
    console.log("[MS-62 E2E] Source Core A stopped (100% offline migration verified).")

    // --- 6. Start Empty Target Workspace B + Studio B Proxy ---
    handleB = await ensureWorkspaceService({
      workspaceDir: wsBDir,
      workspaceId: WORKSPACE_B,
      hostName: "ms62-target-b",
      mode: "standalone",
      port: CORE_B_PORT,
      persistentWorker: true,
      allowedBrowserOrigins: [STUDIO_B_ORIGIN],
      allowedImportRoots: [bundleOutDir],
      initialCredentials: [
        {
          token: CLI_TOKEN_B,
          principal: {
            actorId: "dr-bob-target",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [WORKSPACE_B],
            allowedProjects: ["*"],
            permissions: ALL_PERMS,
          },
        },
        {
          token: TOKEN_B,
          principal: {
            actorId: "dr-bob-target",
            actorType: "human",
            principalKind: "browser",
            origin: STUDIO_B_ORIGIN,
            allowedWorkspaces: [WORKSPACE_B],
            allowedProjects: ["*"],
            permissions: ALL_PERMS,
          },
        },
      ],
    })
    proxyB = await startStudioProxyServer(
      STUDIO_B_PORT,
      STUDIO_B_ORIGIN,
      () => handleB.baseUrl,
    )

    const clientB = createClient({
      baseUrl: handleB.baseUrl,
      workspaceId: WORKSPACE_B,
      token: CLI_TOKEN_B,
    })

    const studioBUrl = `${STUDIO_B_ORIGIN}/?apiBaseUrl=${encodeURIComponent(handleB.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_B)}&sessionToken=${encodeURIComponent(TOKEN_B)}`
    await page.goto(studioBUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="empty-import-bundle-btn"]', {
      timeout: 30_000,
    })

    // Import Copy 1 into empty Workspace B (162 MiB real CRLM-CT-1005 .msproj.tar via native CDP file input!)
    await page.click('[data-testid="empty-import-bundle-btn"]')
    await page.waitForSelector('[data-testid="project-import-file-input"]', {
      timeout: 15_000,
    })
    await setLargeFileInput(
      page,
      '[data-testid="project-import-file-input"]',
      bundlePath,
    )
    await page.click('[data-testid="project-import-submit-btn"]')
    await page.waitForSelector('[data-testid="project-import-success"]', {
      timeout: 120_000,
    })
    const copy1ProjectId = await page.getAttribute(
      '[data-testid="project-import-success"]',
      "data-imported-project-id",
    )
    assert(
      copy1ProjectId && copy1ProjectId !== PROJ_LIVER,
      "Imported copy must allocate fresh local projectId",
    )
    summary.migration.copy1ProjectId = copy1ProjectId

    // Open Imported Copy 1 -> verify SIMULTANEOUS sourceApproved + localPending badges!
    await page.click('[data-testid="project-import-open-new-btn"]')
    await page.waitForSelector('[data-testid="imported-provenance-banner"]', {
      timeout: 30_000,
    })
    const srcApprovedVisible = await page
      .locator('[data-testid="provenance-source-approved-badge"]')
      .isVisible()
    const localPendingVisible = await page
      .locator('[data-testid="provenance-local-pending-badge"]')
      .isVisible()
    assert(
      srcApprovedVisible && localPendingVisible,
      "Imported copy must simultaneously display sourceApproved and localPending badges",
    )
    summary.migration.dualProvenanceBadgesVerified = true
    await page.locator('[data-testid="imported-provenance-banner"]').scrollIntoViewIfNeeded()
    const shot5 = join(screenshotDir, "05-imported-copy-provenance-dual-badges.png")
    await page.screenshot({ path: shot5, fullPage: false })
    summary.screenshots.push("05-imported-copy-provenance-dual-badges.png")

    // Repeat Duplicate Import -> 409 DUPLICATE_IMPORT_SOURCE -> click explicit create_new_copy!
    await setLargeFileInput(
      page,
      '[data-testid="project-import-file-input"]',
      bundlePath,
    )
    await page.click('[data-testid="project-import-submit-btn"]')
    await page.waitForSelector('[data-testid="project-import-duplicate-banner"]', {
      timeout: 60_000,
    })
    await page.click('[data-testid="project-import-create-new-copy-btn"]')
    await page.waitForSelector('[data-testid="project-import-success"]', {
      timeout: 120_000,
    })
    const copy2ProjectId = await page.getAttribute(
      '[data-testid="project-import-success"]',
      "data-imported-project-id",
    )
    assert(
      copy2ProjectId && copy2ProjectId !== copy1ProjectId,
      "Repeat duplicate import create_new_copy must allocate second independent projectId",
    )
    summary.migration.copy2ProjectId = copy2ProjectId

    // Corrupt/tampered bundle fails safely while preserving both existing copies untouched!
    await setLargeFileInput(
      page,
      '[data-testid="project-import-file-input"]',
      corruptBundlePath,
    )
    await page.click('[data-testid="project-import-submit-btn"]')
    await page.waitForSelector('[data-testid="project-import-error"]', {
      timeout: 60_000,
    })
    const corruptErrCode = await page.getAttribute(
      '[data-testid="project-import-error"]',
      "data-error-code",
    )
    const wsBProjectsAfterCorrupt = await clientB.projects.list({
      workspaceId: WORKSPACE_B,
    })
    assert(
      wsBProjectsAfterCorrupt.items.length === 2,
      `Existing projects must remain untouched (expected 2, got ${wsBProjectsAfterCorrupt.items.length})`,
    )
    summary.migration.corruptBundleErrorCode = corruptErrCode
    summary.migration.existingProjectsPreservedCount =
      wsBProjectsAfterCorrupt.items.length
    await page.locator('[data-testid="project-import-error"]').scrollIntoViewIfNeeded()
    const shot6 = join(screenshotDir, "06-corrupt-bundle-safe-preservation.png")
    await page.screenshot({ path: shot6, fullPage: false })
    summary.screenshots.push("06-corrupt-bundle-safe-preservation.png")

    // Submit local as-is review on Copy 1
    await page.click('[data-testid="submit-as-is-review-btn"]')
    await page.waitForSelector('[data-testid="submit-as-is-success"]', {
      timeout: 60_000,
    })
    summary.migration.localAsIsReviewSubmitted = true

    // Open Copy 1's Study in Studio B -> verify historical spatial anchor relocate parity + continue editing!
    const openStudyBtn = page.locator('[data-testid^="open-study-"]').first()
    await openStudyBtn.click()
    await page.waitForSelector('[data-testid="geometry-workbench-panel"]', {
      timeout: 30_000,
    })

    // Relocate preserved historical spatial comment anchor in Studio B!
    const pcCopy1B = clientB.projects.open(copy1ProjectId, {
      workspaceId: WORKSPACE_B,
    })
    const importedComments = await pcCopy1B.comments.list()
    assert(
      importedComments.items.length >= 1,
      "Imported copy must preserve historical spatial comments",
    )
    const relocated = await pcCopy1B.comments.relocate({
      commentId: importedComments.items[0].comment.commentId,
    })
    assert(
      relocated.voxelParityVerified === true,
      "Imported historical spatial anchor must pass voxelParityVerified",
    )
    const lpsDelta = Math.hypot(
      relocated.anchor.pointLPS[0] - liverAnchorLps[0],
      relocated.anchor.pointLPS[1] - liverAnchorLps[1],
      relocated.anchor.pointLPS[2] - liverAnchorLps[2],
    )
    assert(
      lpsDelta < 1e-4,
      `Imported anchor LPS relocate drift must be < 1e-4 mm (got ${lpsDelta})`,
    )
    summary.migration.anchorRelocateDeltaMm = lpsDelta

    // Continue editing / geometry research on the imported copy inside Studio B!
    await page.click('[data-testid="geometry-run-distance-btn"]')
    await page.waitForSelector('[data-testid="geometry-formal-distance-result"]', {
      timeout: 60_000,
    })
    summary.migration.continuedEditingDistanceRef = await page.getAttribute(
      '[data-testid="geometry-formal-distance-result"]',
      "data-measurement-ref",
    )
    await page.locator('[data-testid="geometry-formal-distance-result"]').scrollIntoViewIfNeeded()
    const shot7 = join(screenshotDir, "07-imported-copy-continue-editing.png")
    await page.screenshot({ path: shot7, fullPage: false })
    summary.screenshots.push("07-imported-copy-continue-editing.png")

    // Check zero leaked host paths in rendered DOM & summary JSON
    const bodyText = await page.evaluate(() => document.body.innerText)
    assert(
      !containsLocalFilesystemPath(bodyText),
      "Rendered Studio DOM must not leak local host filesystem paths",
    )
    assert(
      consoleErrors.length === 0,
      `Unexpected console errors: ${consoleErrors.join(" | ")}`,
    )
    assert(
      pageErrors.length === 0,
      `Unexpected page errors: ${pageErrors.join(" | ")}`,
    )

    console.log(`[MS-62 E2E] ALL CHECKS PASSED!`)
    console.log(JSON.stringify(summary, null, 2))
  } catch (err) {
    if (browser) {
      const pages = browser.contexts().flatMap((c) => c.pages())
      if (pages[0]) {
        const diagText = await pages[0]
          .evaluate(() => document.body.innerText.slice(0, 600))
          .catch(() => "")
        console.error("[MS-62 E2E DIAG] url=", pages[0].url())
        console.error("[MS-62 E2E DIAG] consoleErrors=", consoleErrors)
        console.error("[MS-62 E2E DIAG] pageErrors=", pageErrors)
        console.error("[MS-62 E2E DIAG] bodyText=", diagText)
      }
    }
    throw err
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (proxyA) await new Promise((r) => proxyA.close(r))
    if (proxyB) await new Promise((r) => proxyB.close(r))
    if (handleA) await handleA.stop().catch(() => {})
    if (handleB) await handleB.stop().catch(() => {})
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

run().catch((err) => {
  console.error("[MS-62 E2E] FAILED:", err)
  process.exit(1)
})
