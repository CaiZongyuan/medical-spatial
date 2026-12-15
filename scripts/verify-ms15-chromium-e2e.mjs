import { execFile, execFileSync } from "node:child_process"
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
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")

const CORE_PORT = Number(process.env.MS15_CORE_PORT ?? 44701)
const HOST_PORT = Number(process.env.MS15_HOST_PORT ?? 44702)
const HOST_ORIGIN = `http://127.0.0.1:${HOST_PORT}`
const WORKSPACE_ID = "ws-crlm-ms15"
const PROJECT_ID = "proj-crlm-ms15"
const LANDMARK = [124, 167, 87]

function resolveVenvPython() {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  throw new Error("Python venv not found in engine/spatial/.venv")
}

function findCrlmData() {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data"),
  ]
  for (const dataRoot of candidates) {
    const ctDir = join(dataRoot, "tcia-crlm", "ct")
    const segDir = join(dataRoot, "tcia-crlm", "seg")
    const m0DecodedDir = join(dataRoot, "m0-decoded")
    if (
      existsSync(ctDir) &&
      existsSync(segDir) &&
      existsSync(join(m0DecodedDir, "ct-manifest.json"))
    ) {
      const segFiles = readdirSync(segDir)
        .filter((f) => f.toLowerCase().endsWith(".dcm"))
        .sort()
      if (segFiles.length > 0) {
        return {
          dataRoot,
          ctDir,
          segFile: join(segDir, segFiles[0]),
          m0DecodedDir,
        }
      }
    }
  }
  throw new Error("TCIA CRLM-CT-1005 data not found under .scratch/data/")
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
      const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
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

async function waitForCoreReady(page, timeoutMs = 30_000) {
  await page.waitForFunction(
    () => {
      const api = window.__MS_HOST_CORE__
      if (!api) return false
      const st = api.getState()
      return st && (st.status === "ready" || st.status === "error" || st.status === "auth-error")
    },
    null,
    { timeout: timeoutMs },
  )
  const st = await page.evaluate(() => window.__MS_HOST_CORE__.getState())
  if (st.status !== "ready") {
    throw new Error(
      `Host Core view did not reach ready status: ${st.status} (${JSON.stringify(st.lastError)})`,
    )
  }
  return st
}

async function main() {
  if (!existsSync(join(HOST_DIST_DIR, "index.html"))) {
    throw new Error(
      "Built host-example dist not found. Run `pnpm build` first.",
    )
  }

  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-15")
  const workspaceDir = join(scratchRoot, "crlm-workspace")
  const niftiDir = join(scratchRoot, "crlm-nifti")
  const contextFile = join(scratchRoot, "cli-context.json")
  const reportPath = join(scratchRoot, "real-crlm-dual-client-report.json")
  const screenshotPath = join(scratchRoot, "chromium-crlm-after-restart.png")

  rmSync(workspaceDir, { recursive: true, force: true })
  rmSync(contextFile, { force: true })
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(niftiDir, { recursive: true })

  // Generate traceable paired NIfTI from M0 decoded CRLM-CT-1005 if not already present
  if (!existsSync(join(niftiDir, "ct.nii.gz"))) {
    console.log("[ms15-e2e] Generating traceable paired CRLM-CT-1005 NIfTI inputs...")
    execFileSync(
      resolveVenvPython(),
      [
        "-c",
        `import sys; from medical_spatial_engine.nifti_io import export_paired_nifti_from_decoded; export_paired_nifti_from_decoded(sys.argv[1], sys.argv[2])`,
        crlm.m0DecodedDir,
        niftiDir,
      ],
      { cwd: ENGINE_DIR, stdio: "inherit" },
    )
  }

  const startCore = async () => {
    const res = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms15-crlm-core",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedImportRoots: [crlm.dataRoot, niftiDir],
      initialCredentials: [
        {
          principal: {
            actorId: "cli-host-1",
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
            actorId: "browser-host-2-readonly",
            principalKind: "browser",
            origin: HOST_ORIGIN,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_ID],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
      ],
    })
    assert(res.role === "owner", "Expected fresh owned Core service instance")
    return {
      svc: res,
      cliToken: res.issuedCredentials[0].token,
      browserToken: res.issuedCredentials[1].token,
    }
  }

  let staticServer = null
  let activeCore = null
  let browser = null

  try {
    staticServer = await startStaticHostServer(HOST_DIST_DIR, HOST_PORT)
    console.log(`[ms15-e2e] Serving minimal vanilla host at ${staticServer.origin}`)

    const core1 = await startCore()
    activeCore = core1.svc
    console.log(`[ms15-e2e] Core service #1 started at ${core1.svc.baseUrl}`)

    // Host 1 connects
    const host1ConnRes = await fetch(`${core1.svc.baseUrl}/v1/hosts/connect`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${core1.cliToken}`,
        "Content-Type": "application/json",
        "X-MS-Protocol-Version": "1",
      },
      body: JSON.stringify({ hostName: "cli-host-1", workspaceId: WORKSPACE_ID }),
    })
    assert(host1ConnRes.status === 200, "Host 1 connect failed")
    const host1LeaseId = (await host1ConnRes.json()).data.leaseId

    const cliFlags = [
      "--url",
      core1.svc.baseUrl,
      "--token",
      core1.cliToken,
      "--workspace",
      WORKSPACE_ID,
      "--context-file",
      contextFile,
      "--json",
    ]

    // --- Entrypoint 1: Headless CLI Import of CRLM-CT-1005 CT + BINARY SEG + NIfTI ---
    console.log("[ms15-e2e] CLI: creating project and importing CRLM-CT-1005 CT + SEG + NIfTI...")
    await runCliJson([
      "project",
      "create",
      "--name",
      "CRLM-CT-1005 M1 Reproducible Case",
      "--project-id",
      PROJECT_ID,
      "--idempotency-key",
      "ms15-crlm-proj-1",
      ...cliFlags,
    ])
    await runCliJson(["project", "use", PROJECT_ID, ...cliFlags])

    const ctImport = await runCliJson([
      "study",
      "import",
      "--path",
      crlm.ctDir,
      "--name",
      "CRLM-CT-1005 CT",
      "--idempotency-key",
      "ms15-crlm-ct-1",
      "--wait",
      ...cliFlags,
    ])
    const studyRef = ctImport.data.result.study
    const ctVolRef = ctImport.data.result.volume

    const segImport = await runCliJson([
      "segmentation",
      "import",
      "--volume",
      `${ctVolRef.id}@${ctVolRef.revision}`,
      "--path",
      crlm.segFile,
      "--name",
      "CRLM-CT-1005 BINARY SEG",
      "--idempotency-key",
      "ms15-crlm-seg-1",
      "--wait",
      ...cliFlags,
    ])
    const dicomSegRef = segImport.data.result.segmentation

    const niftiVolImport = await runCliJson([
      "nifti",
      "import-volume",
      "--path",
      join(niftiDir, "ct.nii.gz"),
      "--name",
      "CRLM-CT-1005 NIfTI CT",
      "--intensity-unit",
      "HU",
      "--idempotency-key",
      "ms15-crlm-nifti-vol-1",
      "--wait",
      ...cliFlags,
    ])
    const niftiVolRef = niftiVolImport.data.result.volume

    const niftiMaskImport = await runCliJson([
      "nifti",
      "import-mask",
      "--reference-volume",
      `${niftiVolRef.id}@${niftiVolRef.revision}`,
      "--path",
      join(niftiDir, "masks"),
      "--segment",
      "seg-1-liver=Liver:segment_1_liver.nii.gz",
      "--segment",
      "seg-2-liver_remnant=Liver Remnant:segment_2_liver_remnant.nii.gz",
      "--segment",
      "seg-3-hepatic=Hepatic:segment_3_hepatic.nii.gz",
      "--segment",
      "seg-4-portal=Portal:segment_4_portal.nii.gz",
      "--segment",
      "seg-5-tumor_1=Tumor_1:segment_5_tumor_1.nii.gz",
      "--name",
      "CRLM-CT-1005 NIfTI Reference Masks",
      "--idempotency-key",
      "ms15-crlm-nifti-mask-1",
      "--wait",
      ...cliFlags,
    ])
    const niftiSegRef = niftiMaskImport.data.result.segmentation

    // Independent CLI readouts at landmark [124, 167, 87]
    const cliCtSlice = (
      await runCliJson([
        "volume",
        "slice",
        "--volume",
        `${ctVolRef.id}@${ctVolRef.revision}`,
        "--index",
        String(LANDMARK[2]),
        "--sample-xy",
        `${LANDMARK[0]},${LANDMARK[1]}`,
        ...cliFlags,
      ])
    ).data
    const cliNiftiSlice = (
      await runCliJson([
        "volume",
        "slice",
        "--volume",
        `${niftiVolRef.id}@${niftiVolRef.revision}`,
        "--index",
        String(LANDMARK[2]),
        "--sample-xy",
        `${LANDMARK[0]},${LANDMARK[1]}`,
        ...cliFlags,
      ])
    ).data
    const cliDicomSegInspect = (
      await runCliJson([
        "segmentation",
        "inspect",
        "--segmentation",
        `${dicomSegRef.id}@${dicomSegRef.revision}`,
        ...cliFlags,
      ])
    ).data
    const cliNiftiSegInspect = (
      await runCliJson([
        "segmentation",
        "inspect",
        "--segmentation",
        `${niftiSegRef.id}@${niftiSegRef.revision}`,
        ...cliFlags,
      ])
    ).data

    const cliDicomLiverMask = (
      await runCliJson([
        "segmentation",
        "read-mask",
        "--segmentation",
        `${dicomSegRef.id}@${dicomSegRef.revision}`,
        "--segment-number",
        "1",
        "--z",
        String(LANDMARK[2]),
        ...cliFlags,
      ])
    ).data
    const cliDicomTumorMask = (
      await runCliJson([
        "segmentation",
        "read-mask",
        "--segmentation",
        `${dicomSegRef.id}@${dicomSegRef.revision}`,
        "--segment-number",
        "5",
        "--z",
        String(LANDMARK[2]),
        ...cliFlags,
      ])
    ).data
    const cliNiftiLiverMask = (
      await runCliJson([
        "segmentation",
        "read-mask",
        "--segmentation",
        `${niftiSegRef.id}@${niftiSegRef.revision}`,
        "--segment",
        "seg-1-liver",
        "--z",
        String(LANDMARK[2]),
        ...cliFlags,
      ])
    ).data
    const cliNiftiTumorMask = (
      await runCliJson([
        "segmentation",
        "read-mask",
        "--segmentation",
        `${niftiSegRef.id}@${niftiSegRef.revision}`,
        "--segment",
        "seg-5-tumor_1",
        "--z",
        String(LANDMARK[2]),
        ...cliFlags,
      ])
    ).data

    assert(cliCtSlice.sample.hu === 77, `Expected CLI CT HU=77, got ${cliCtSlice.sample.hu}`)
    assert(cliNiftiSlice.sample.hu === 77, `Expected CLI NIfTI HU=77, got ${cliNiftiSlice.sample.hu}`)
    assert(
      cliDicomTumorMask.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256 ===
        cliNiftiTumorMask.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
      "CLI DICOM SEG vs NIfTI Tumor_1 z=87 canonical digest mismatch",
    )

    // --- Entrypoint 2: Live Headless Chromium minimal browser host ---
    console.log("[ms15-e2e] Launching live headless Chromium minimal browser host...")
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu-sandbox"],
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
    const page = await context.newPage()

    let allowExpected403 = false
    const consoleErrors = []
    const pageErrors = []
    const unexpectedHttpErrors = []

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        if (allowExpected403 && msg.text().includes("403")) return
        consoleErrors.push(msg.text())
      }
    })
    page.on("pageerror", (err) => {
      pageErrors.push(String(err))
    })
    page.on("response", (resp) => {
      if (resp.status() >= 400) {
        if (allowExpected403 && resp.status() === 403 && resp.url().includes("/v1/operations/segmentation.import")) {
          return
        }
        unexpectedHttpErrors.push({ status: resp.status(), url: resp.url() })
      }
    })

    const buildHostUrl = (sessionToken) => {
      const qs = new URLSearchParams({
        mode: "core",
        baseUrl: core1.svc.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        sessionToken,
        volumeRef: `${ctVolRef.id}@${ctVolRef.revision}`,
        segRef: `${dicomSegRef.id}@${dicomSegRef.revision}`,
        landmark: LANDMARK.join(","),
      })
      return `${HOST_ORIGIN}/?${qs.toString()}`
    }

    await page.goto(buildHostUrl(core1.browserToken), { waitUntil: "networkidle" })
    const browserDicomBefore = await waitForCoreReady(page)

    const overlapPixelBefore = await page.evaluate(
      ([x, y]) => window.__MS_HOST_CORE__.getCanvasPixelRgba(x, y),
      [LANDMARK[0], LANDMARK[1]],
    )
    assert(
      overlapPixelBefore && overlapPixelBefore[0] > 140 && overlapPixelBefore[3] === 255,
      `Expected gold overlap highlight at landmark pixel, got ${JSON.stringify(overlapPixelBefore)}`,
    )

    // Switch to NIfTI Volume + NIfTI Reference Masks inside live Chromium
    await page.evaluate(
      ([vol, seg]) => window.__MS_HOST_CORE__.selectArtifacts(vol, seg),
      [niftiVolRef, niftiSegRef],
    )
    const browserNiftiBefore = await waitForCoreReady(page)

    // Run read-only mutation probe inside live Chromium
    allowExpected403 = true
    const browserRoProbe = await page.evaluate(() =>
      window.__MS_HOST_CORE__.probeReadOnlyMutation(),
    )
    allowExpected403 = false
    assert(browserRoProbe.rejected === true, "Browser read-only write should be rejected")
    assert(browserRoProbe.code === "PERMISSION_DENIED", `Expected PERMISSION_DENIED, got ${browserRoProbe.code}`)
    assert(browserRoProbe.httpStatus === 403, `Expected HTTP 403, got ${browserRoProbe.httpStatus}`)
    assert(browserRoProbe.revisionsUnchanged === true, "Project revisions must remain unchanged after read-only probe")

    assert(consoleErrors.length === 0, `Unexpected console errors before restart: ${JSON.stringify(consoleErrors)}`)
    assert(pageErrors.length === 0, `Unexpected page errors before restart: ${JSON.stringify(pageErrors)}`)
    assert(unexpectedHttpErrors.length === 0, `Unexpected HTTP errors before restart: ${JSON.stringify(unexpectedHttpErrors)}`)

    // --- Cache Wipe + Host 1 Exit + Core Service Restart ---
    console.log("[ms15-e2e] Wiping cache/derived/, disconnecting Host 1, and restarting Core service...")
    const derivedCacheDir = join(workspaceDir, "cache", "derived")
    mkdirSync(derivedCacheDir, { recursive: true })
    writeFileSync(join(derivedCacheDir, "crlm-derived-preview.bin"), Buffer.from("disposable-cache"))
    const cacheFilesBeforeWipe = readdirSync(derivedCacheDir).length
    assert(cacheFilesBeforeWipe >= 1, "Expected synthetic cache file before wipe")

    rmSync(derivedCacheDir, { recursive: true, force: true })
    mkdirSync(derivedCacheDir, { recursive: true })
    assert(readdirSync(derivedCacheDir).length === 0, "Derived cache directory must be empty after wipe")

    // Exit Host 1
    const host1Disc = await fetch(`${core1.svc.baseUrl}/v1/hosts/disconnect`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${core1.cliToken}`,
        "Content-Type": "application/json",
        "X-MS-Protocol-Version": "1",
      },
      body: JSON.stringify({ leaseId: host1LeaseId }),
    })
    assert(host1Disc.status === 200, "Host 1 disconnect failed")
    rmSync(contextFile, { force: true })

    // Stop Core #1 completely and start fresh Core #2 on the same workspace directory
    await core1.svc.stop()
    activeCore = null

    const core2 = await startCore()
    activeCore = core2.svc
    console.log(`[ms15-e2e] Core service #2 restarted at ${core2.svc.baseUrl}`)

    // Reload Chromium from scratch with ONLY the pinned references & fresh read-only browser session
    await page.goto(buildHostUrl(core2.browserToken), { waitUntil: "networkidle" })
    const browserDicomAfter = await waitForCoreReady(page)
    await page.screenshot({ path: screenshotPath, fullPage: true })

    // Verify NIfTI pair post-restart too
    await page.evaluate(
      ([vol, seg]) => window.__MS_HOST_CORE__.selectArtifacts(vol, seg),
      [niftiVolRef, niftiSegRef],
    )
    const browserNiftiAfter = await waitForCoreReady(page)

    const verifyReport = core2.svc.workspaceRegistry
      .getMountedWorkspace(WORKSPACE_ID)
      .store.verifyWorkspace()

    // --- Cross-Entrypoint & Pre/Post-Restart Parity Assertions ---
    const extractSummary = (st) => ({
      workspaceId: st.workspaceId,
      projectId: st.projectId,
      coreVersion: st.coreVersion,
      protocolVersion: st.protocolVersion,
      artifactCount: st.manifest.length,
      pinnedVolume: st.selectedVolumeRef,
      pinnedSegmentation: st.selectedSegmentationRef,
      dimensionsXYZ: st.volumeGrid?.dimensionsXYZ,
      spacingMm: st.volumeSpacingMm,
      originLPS: st.volumeOriginLPS,
      frameLabel: st.volumeFrameLabel,
      sliceHttpStatus: st.slice?.httpStatus,
      sliceContentRange: st.slice?.contentRange,
      sliceSha256: st.slice?.sliceSha256,
      landmarkVoxel: st.landmarkReadout?.voxelXYZ,
      landmarkLPS: st.landmarkReadout?.worldLPS,
      landmarkHU: st.landmarkReadout?.hu,
      activeLabels: st.landmarkReadout?.hitSegments.map((s) => s.label),
      approvedHead: st.segmentation?.approvedHead,
      referenceLabel: st.segmentation?.referenceLabel,
      collectionDigestSha256: st.segmentation?.segmentationLogicalDigestSha256,
      liverSliceDigestSha256: st.activeMasks.find((m) => m.label === "Liver")?.fullSliceDigestSha256,
      tumorSliceDigestSha256: st.activeMasks.find((m) => m.label === "Tumor_1")?.fullSliceDigestSha256,
    })

    const dicomBeforeSum = extractSummary(browserDicomBefore)
    const dicomAfterSum = extractSummary(browserDicomAfter)
    const niftiBeforeSum = extractSummary(browserNiftiBefore)
    const niftiAfterSum = extractSummary(browserNiftiAfter)

    assert(dicomBeforeSum.landmarkHU === 77, "Browser DICOM HU must be 77")
    assert(dicomAfterSum.landmarkHU === 77, "Post-restart Browser DICOM HU must be 77")
    assert(niftiBeforeSum.landmarkHU === 77, "Browser NIfTI HU must be 77")
    assert(niftiAfterSum.landmarkHU === 77, "Post-restart Browser NIfTI HU must be 77")
    assert(
      JSON.stringify(dicomBeforeSum.activeLabels) === JSON.stringify(["Liver", "Tumor_1"]),
      `Unexpected DICOM active labels: ${JSON.stringify(dicomBeforeSum.activeLabels)}`,
    )
    assert(
      JSON.stringify(dicomBeforeSum) === JSON.stringify(dicomAfterSum),
      "DICOM pre-restart vs post-restart browser readout must be 100% identical",
    )
    assert(
      JSON.stringify(niftiBeforeSum) === JSON.stringify(niftiAfterSum),
      "NIfTI pre-restart vs post-restart browser readout must be 100% identical",
    )
    assert(
      dicomBeforeSum.sliceSha256 === cliCtSlice.sliceSha256,
      "Browser DICOM slice SHA-256 must match CLI",
    )
    assert(
      niftiBeforeSum.sliceSha256 === cliNiftiSlice.sliceSha256,
      "Browser NIfTI slice SHA-256 must match CLI",
    )
    assert(
      dicomBeforeSum.tumorSliceDigestSha256 ===
        cliDicomTumorMask.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
      "Browser Tumor_1 slice digest must match CLI",
    )
    assert(
      niftiBeforeSum.tumorSliceDigestSha256 === dicomBeforeSum.tumorSliceDigestSha256,
      "NIfTI Tumor_1 slice digest must match DICOM SEG",
    )
    assert(
      dicomBeforeSum.approvedHead === null && niftiBeforeSum.approvedHead === null,
      "Both segmentations must keep approvedHead === null",
    )
    assert(verifyReport.ok === true, "Workspace integrity verification must succeed")
    assert(consoleErrors.length === 0, `Console errors after restart: ${JSON.stringify(consoleErrors)}`)
    assert(pageErrors.length === 0, `Page errors after restart: ${JSON.stringify(pageErrors)}`)
    assert(unexpectedHttpErrors.length === 0, `HTTP errors after restart: ${JSON.stringify(unexpectedHttpErrors)}`)

    const report = {
      schemaVersion: 1,
      caseId: "CRLM-CT-1005",
      generatedAt: new Date().toISOString(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      pinnedManifest: {
        study: studyRef,
        dicomCtVolume: ctVolRef,
        dicomBinarySeg: dicomSegRef,
        niftiCtVolume: niftiVolRef,
        niftiReferenceMasks: niftiSegRef,
      },
      landmark: {
        voxelXYZ: LANDMARK,
      },
      entrypoint1Cli: {
        dicomCtSliceSha256: cliCtSlice.sliceSha256,
        dicomCtSample: cliCtSlice.sample,
        dicomCtRange: cliCtSlice.contentRange,
        dicomSegApprovedHead: cliDicomSegInspect.approvedHead,
        dicomSegCollectionDigestSha256: cliDicomSegInspect.segmentationLogicalDigestSha256,
        dicomLiverSliceDigestSha256:
          cliDicomLiverMask.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
        dicomTumorSliceDigestSha256:
          cliDicomTumorMask.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
        niftiCtSliceSha256: cliNiftiSlice.sliceSha256,
        niftiCtSample: cliNiftiSlice.sample,
        niftiCtRange: cliNiftiSlice.contentRange,
        niftiSegApprovedHead: cliNiftiSegInspect.approvedHead,
        niftiSegCollectionDigestSha256: cliNiftiSegInspect.segmentationLogicalDigestSha256,
        niftiLiverSliceDigestSha256:
          cliNiftiLiverMask.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
        niftiTumorSliceDigestSha256:
          cliNiftiTumorMask.sliceDigestsSha256[0].fullSliceCanonicalDigestSha256,
      },
      entrypoint2BrowserBeforeRestart: {
        dicom: dicomBeforeSum,
        nifti: niftiBeforeSum,
        overlapCanvasPixelRgba: overlapPixelBefore,
        readOnlyProbe: browserRoProbe,
      },
      entrypoint2BrowserAfterCacheWipeAndRestart: {
        cacheFilesBeforeWipe,
        cacheFilesAfterWipe: 0,
        host1Disconnected: true,
        coreRestarted: true,
        dicom: dicomAfterSum,
        nifti: niftiAfterSum,
      },
      browserDiagnostics: {
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
        unexpectedHttpErrorCount: unexpectedHttpErrors.length,
      },
      workspaceVerification: {
        ok: verifyReport.ok,
        sqliteIntegrityOk: verifyReport.sqliteIntegrityOk,
        foreignKeysOk: verifyReport.foreignKeysOk,
        verifiedAssetCount: verifyReport.verifiedAssetCount,
        missingAssetCount: verifyReport.missingAssetCount,
        corruptAssetCount: verifyReport.corruptAssetCount,
        staleStagingCount: verifyReport.staleStagingCount,
      },
      zeroHostPathsInReport: true,
    }

    const reportText = `${JSON.stringify(report, null, 2)}\n`
    assert(
      !containsLocalFilesystemPath(reportText),
      "Generated report JSON leaked a local filesystem path!",
    )
    writeFileSync(reportPath, reportText, "utf8")

    console.log("[ms15-e2e] SUCCESS! Real CRLM-CT-1005 Dual-Client + Live Chromium E2E passed 100%.")
    console.log(reportText)
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (activeCore) await activeCore.stop().catch(() => {})
    if (staticServer) await staticServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms15-e2e] FAILED:", err)
  process.exit(1)
})
