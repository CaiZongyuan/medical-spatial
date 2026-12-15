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
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")

const CORE_PORT = Number(process.env.MS17_CORE_PORT ?? 45101)
const HOST_PORT = Number(process.env.MS17_HOST_PORT ?? 45102)
const HOST_ORIGIN = `http://127.0.0.1:${HOST_PORT}`
const WORKSPACE_ID = "ws-crlm-ms17"
const PROJECT_ID = "proj-crlm-ms17"
const LANDMARK_TUMOR = [124, 167, 87]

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

function assertClose(actual, expected, tol, label) {
  if (Math.abs(actual - expected) > tol) {
    throw new Error(
      `ASSERTION FAILED: ${label} expected ${expected} (±${tol}), got ${actual}`,
    )
  }
}

async function main() {
  if (!existsSync(join(HOST_DIST_DIR, "index.html"))) {
    throw new Error("Built host-example dist not found. Run `pnpm build` first.")
  }

  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-17")
  const workspaceDir = join(scratchRoot, "crlm-workspace")
  const contextFile = join(scratchRoot, "cli-context.json")
  const reportPath = join(scratchRoot, "ms17-crlm-mpr-report.json")
  const screenshotMprPath = join(scratchRoot, "chromium-ms17-3plane-mpr.png")
  const screenshotHiddenPath = join(
    scratchRoot,
    "chromium-ms17-liver-hidden.png",
  )

  rmSync(workspaceDir, { recursive: true, force: true })
  rmSync(contextFile, { force: true })
  mkdirSync(workspaceDir, { recursive: true })

  let staticServer = null
  let coreService = null
  let browser = null

  try {
    staticServer = await startStaticHostServer(HOST_DIST_DIR, HOST_PORT)
    console.log(`[ms17-e2e] Serving vanilla host at ${staticServer.origin}`)

    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms17-crlm-core",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedImportRoots: [crlm.dataRoot],
      initialCredentials: [
        {
          principal: {
            actorId: "cli-importer",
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
            actorId: "browser-mpr-host-readonly",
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
    assert(coreService.role === "owner", "Expected fresh owned Core service")
    const cliToken = coreService.issuedCredentials[0].token
    const browserSessionToken = coreService.issuedCredentials[1].token
    console.log(`[ms17-e2e] Core service started at ${coreService.baseUrl}`)

    const cliFlags = [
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

    console.log("[ms17-e2e] Importing real CRLM-CT-1005 CT + BINARY SEG via CLI...")
    await runCliJson([
      "project",
      "create",
      "--name",
      "CRLM-CT-1005 MS-17 MPR",
      "--project-id",
      PROJECT_ID,
      "--idempotency-key",
      "ms17-proj-1",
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
      "ms17-ct-1",
      "--wait",
      ...cliFlags,
    ])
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
      "ms17-seg-1",
      "--wait",
      ...cliFlags,
    ])
    const segRef = segImport.data.result.segmentation
    console.log(
      `[ms17-e2e] Imported vol=${ctVolRef.id}@${ctVolRef.revision}, seg=${segRef.id}@${segRef.revision}`,
    )

    // Launch real Headless Chromium with WebGL2 enabled
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: [
        "--use-gl=angle",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--no-sandbox",
      ],
    })
    const context = await browser.newContext({
      viewport: { width: 1480, height: 1020 },
    })
    const page = await context.newPage()

    const consoleErrors = []
    const pageErrors = []
    const webglErrors = []

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text()
        consoleErrors.push(text)
        if (/webgl|gl_invalid|shader|context lost/i.test(text)) {
          webglErrors.push(text)
        }
      }
    })
    page.on("pageerror", (err) => {
      pageErrors.push(String(err))
    })

    const mprUrl = new URL(`${HOST_ORIGIN}/`)
    mprUrl.searchParams.set("mode", "mpr")
    mprUrl.searchParams.set("baseUrl", coreService.baseUrl)
    mprUrl.searchParams.set("workspaceId", WORKSPACE_ID)
    mprUrl.searchParams.set("projectId", PROJECT_ID)
    mprUrl.searchParams.set("volumeRef", `${ctVolRef.id}@${ctVolRef.revision}`)
    mprUrl.searchParams.set("segRef", `${segRef.id}@${segRef.revision}`)
    mprUrl.searchParams.set("landmark", LANDMARK_TUMOR.join(","))
    mprUrl.searchParams.set("sessionToken", browserSessionToken)

    console.log("[ms17-e2e] Opening minimal vanilla MPR host in Chromium WebGL2...")
    await page.goto(mprUrl.toString(), { waitUntil: "domcontentloaded" })

    // 1. Wait for Stage 1 First Frame
    await page.waitForFunction(
      () => {
        const api = window.__MS_HOST_MPR__
        if (!api) return false
        const st = api.getState()
        return st && (st.firstFrameCount >= 1 || st.stage === "error")
      },
      null,
      { timeout: 30_000 },
    )
    const stage1Snapshot = await page.evaluate(() => ({
      state: window.__MS_HOST_MPR__.getState(),
      firstFrameEvents: window.__MS_HOST_MPR__.getFirstFrameEvents(),
    }))
    assert(
      stage1Snapshot.state.stage !== "error",
      `MPR host errored in Stage 1: ${JSON.stringify(stage1Snapshot.state.lastError)}`,
    )
    assert(
      stage1Snapshot.firstFrameEvents.length === 1,
      `Expected onFirstFrame to fire strictly once, got ${stage1Snapshot.firstFrameEvents.length}`,
    )
    assert(
      stage1Snapshot.state.interactive === true,
      "Expected interactive=true immediately after first frame",
    )
    console.log(
      `[ms17-e2e] Stage 1 First Frame ready in ${stage1Snapshot.firstFrameEvents[0].firstFrameMs} ms (slice z=${stage1Snapshot.firstFrameEvents[0].sliceIndex})`,
    )

    // 2. Wait for Stage 2 Full Shared-Volume 3-Plane MPR
    await page.waitForFunction(
      () => {
        const st = window.__MS_HOST_MPR__?.getState()
        return st && (st.stage === "mpr-ready" || st.stage === "error")
      },
      null,
      { timeout: 60_000 },
    )

    const mprSnapshot = await page.evaluate(() => ({
      state: window.__MS_HOST_MPR__.getState(),
      firstFrameEvents: window.__MS_HOST_MPR__.getFirstFrameEvents(),
      mprReadyEvents: window.__MS_HOST_MPR__.getMprReadyEvents(),
      probes: window.__MS_HOST_MPR__.probePlaneLandmarks(),
      digestBefore: window.__MS_HOST_MPR__.getDataIntegrityDigest(),
      domText: document.body.textContent ?? "",
    }))

    assert(
      mprSnapshot.state.stage === "mpr-ready",
      `Expected stage=mpr-ready, got ${mprSnapshot.state.stage} (${JSON.stringify(mprSnapshot.state.lastError)})`,
    )
    assert(
      mprSnapshot.firstFrameEvents.length === 1,
      `onFirstFrame count drifted after MPR ready: ${mprSnapshot.firstFrameEvents.length}`,
    )
    assert(
      mprSnapshot.mprReadyEvents.length === 1,
      `Expected onMprReady count=1, got ${mprSnapshot.mprReadyEvents.length}`,
    )
    assert(
      mprSnapshot.state.telemetry.renderMode === "cornerstone-webgl2",
      `Expected renderMode=cornerstone-webgl2, got ${mprSnapshot.state.telemetry.renderMode}`,
    )
    assert(
      mprSnapshot.state.telemetry.cachedVolumeCount === 1 &&
        mprSnapshot.state.telemetry.cornerstoneCachedVolumeCount === 1 &&
        mprSnapshot.state.telemetry.sharedVolumeCount === 1,
      `Expected single shared volume === 1, got ${JSON.stringify(mprSnapshot.state.telemetry)}`,
    )
    assert(
      mprSnapshot.state.telemetry.reusedSliceCount >= 1,
      `Expected Stage 2 to reuse already-fetched first-frame slice, got reusedSliceCount=${mprSnapshot.state.telemetry.reusedSliceCount}`,
    )
    assert(
      !containsLocalFilesystemPath(mprSnapshot.domText),
      "Detected local filesystem path leak in rendered DOM!",
    )

    console.log(
      `[ms17-e2e] Stage 2 Full 3-Plane MPR ready in ${mprSnapshot.mprReadyEvents[0].mprReadyMs} ms (WebGL2 single shared volume=1, reused=${mprSnapshot.state.telemetry.reusedSliceCount})`,
    )

    // 3. Verify 3-Plane Linked Landmark Parity at CRLM-CT-1005 [124, 167, 87]
    const probesTumor = mprSnapshot.probes
    for (const plane of ["axial", "coronal", "sagittal"]) {
      const p = probesTumor[plane]
      assert(p.active === true, `Plane ${plane} not active`)
      assertClose(p.worldLPS[0], -101.835984, 0.002, `${plane} LPS.x`)
      assertClose(p.worldLPS[1], -84.662172, 0.002, `${plane} LPS.y`)
      assertClose(p.worldLPS[2], -292.5, 0.002, `${plane} LPS.z`)
      assert(p.hu === 77, `${plane} expected HU=77, got ${p.hu}`)
      assert(p.rawValue === 1101, `${plane} expected rawValue=1101, got ${p.rawValue}`)
      assert(
        p.roundtripErrorMm !== null && p.roundtripErrorMm < 0.01,
        `${plane} Cornerstone roundtripErrorMm too high: ${p.roundtripErrorMm}`,
      )
      assert(
        p.hitSegmentIds.length >= 2,
        `${plane} expected >=2 overlapping segments at [124,167,87], got ${JSON.stringify(p.hitSegmentIds)}`,
      )
    }
    assert(probesTumor.axial.sliceIndex === 87, "Axial sliceIndex != 87")
    assert(probesTumor.coronal.sliceIndex === 167, "Coronal sliceIndex != 167")
    assert(probesTumor.sagittal.sliceIndex === 124, "Sagittal sliceIndex != 124")
    assert(
      probesTumor.axial.orientationLabels.top === "A" &&
        probesTumor.axial.orientationLabels.bottom === "P" &&
        probesTumor.axial.orientationLabels.left === "R" &&
        probesTumor.axial.orientationLabels.right === "L",
      `Unexpected axial orientations: ${JSON.stringify(probesTumor.axial.orientationLabels)}`,
    )
    assert(
      probesTumor.coronal.orientationLabels.top === "S" &&
        probesTumor.coronal.orientationLabels.bottom === "I" &&
        probesTumor.coronal.orientationLabels.left === "R" &&
        probesTumor.coronal.orientationLabels.right === "L",
      `Unexpected coronal orientations: ${JSON.stringify(probesTumor.coronal.orientationLabels)}`,
    )
    assert(
      probesTumor.sagittal.orientationLabels.top === "S" &&
        probesTumor.sagittal.orientationLabels.bottom === "I" &&
        probesTumor.sagittal.orientationLabels.left === "A" &&
        probesTumor.sagittal.orientationLabels.right === "P",
      `Unexpected sagittal orientations: ${JSON.stringify(probesTumor.sagittal.orientationLabels)}`,
    )

    // 4. Verify Crosshair Linkage to Second Landmark [155, 218, 84] via LPS, then back to [124, 167, 87]
    const secondLandmarkProbes = await page.evaluate(() => {
      window.__MS_HOST_MPR__.setCrosshair([-77.91998, -45.316488, -297.0])
      return window.__MS_HOST_MPR__.probePlaneLandmarks()
    })
    assert(secondLandmarkProbes.axial.sliceIndex === 84, "Second landmark axial z != 84")
    assert(secondLandmarkProbes.coronal.sliceIndex === 218, "Second landmark coronal y != 218")
    assert(secondLandmarkProbes.sagittal.sliceIndex === 155, "Second landmark sagittal x != 155")
    assert(secondLandmarkProbes.axial.hu === 150, `Expected HU=150 at [155,218,84], got ${secondLandmarkProbes.axial.hu}`)

    await page.evaluate((xyz) => {
      window.__MS_HOST_MPR__.setCrosshairVoxel(xyz)
    }, LANDMARK_TUMOR)

    // 5. Non-mutating W/L, Zoom, Pan & Independent Overlapping Segment Controls (Liver & Tumor_1)
    const segIds = await page.evaluate(() => {
      const segs = window.__MS_HOST_MPR__.getState().segments
      const liver = segs.find((s) => s.label === "Liver" || s.segmentNumber === 1)
      const tumor = segs.find((s) => s.label === "Tumor_1" || s.segmentNumber === 5)
      return { liverId: liver?.segmentId ?? null, tumorId: tumor?.segmentId ?? null }
    })
    assert(segIds.liverId && segIds.tumorId, `Missing Liver/Tumor_1 segment IDs: ${JSON.stringify(segIds)}`)

    // Hide Liver while keeping Tumor_1 visible, change W/L + Zoom + Pan
    const afterLiverHidden = await page.evaluate(({ liverId }) => {
      window.__MS_HOST_MPR__.setWindowPreset("bone")
      window.__MS_HOST_MPR__.setZoom(1.6)
      window.__MS_HOST_MPR__.setPan(18, -12)
      window.__MS_HOST_MPR__.setSegmentVisibility(liverId, false)
      return {
        state: window.__MS_HOST_MPR__.getState(),
        digest: window.__MS_HOST_MPR__.getDataIntegrityDigest(),
      }
    }, segIds)
    await page.screenshot({ path: screenshotHiddenPath, fullPage: true })

    assert(
      afterLiverHidden.state.segments.find((s) => s.segmentId === segIds.liverId)
        .visible === false,
      "Expected Liver visible=false",
    )
    assert(
      afterLiverHidden.state.segments.find((s) => s.segmentId === segIds.tumorId)
        .visible === true,
      "Expected Tumor_1 visible=true while Liver hidden",
    )
    assert(
      afterLiverHidden.state.crosshair.hu === 77,
      `Expected HU=77 invariant after W/L+zoom+pan+hide, got ${afterLiverHidden.state.crosshair.hu}`,
    )

    // Re-show Liver, independently modify Tumor_1 color, opacity, and selection
    const afterControls = await page.evaluate(({ liverId, tumorId }) => {
      window.__MS_HOST_MPR__.setWindowPreset("liver")
      window.__MS_HOST_MPR__.resetView()
      window.__MS_HOST_MPR__.setSegmentVisibility(liverId, true)
      window.__MS_HOST_MPR__.setSegmentColor(tumorId, [0, 210, 255])
      window.__MS_HOST_MPR__.setSegmentOpacity(tumorId, 0.9)
      window.__MS_HOST_MPR__.setSelectedSegment(tumorId)
      return {
        state: window.__MS_HOST_MPR__.getState(),
        digest: window.__MS_HOST_MPR__.getDataIntegrityDigest(),
        firstFrameCount: window.__MS_HOST_MPR__.getFirstFrameEvents().length,
      }
    }, segIds)
    await page.screenshot({ path: screenshotMprPath, fullPage: true })

    const liverAfter = afterControls.state.segments.find(
      (s) => s.segmentId === segIds.liverId,
    )
    const tumorAfter = afterControls.state.segments.find(
      (s) => s.segmentId === segIds.tumorId,
    )
    assert(liverAfter.visible === true, "Expected Liver re-shown")
    assert(liverAfter.selected === false, "Expected Liver NOT selected")
    assert(
      tumorAfter.visible === true &&
        tumorAfter.selected === true &&
        tumorAfter.colorRgb[0] === 0 &&
        tumorAfter.colorRgb[1] === 210 &&
        tumorAfter.colorRgb[2] === 255 &&
        Math.abs(tumorAfter.opacity - 0.9) < 1e-6,
      `Tumor_1 independent controls failed: ${JSON.stringify(tumorAfter)}`,
    )
    assert(
      JSON.stringify(afterControls.digest) ===
        JSON.stringify(mprSnapshot.digestBefore),
      "Medical data integrity digest mutated during view/mask interactions!",
    )
    assert(
      afterControls.firstFrameCount === 1,
      `onFirstFrame count must remain 1, got ${afterControls.firstFrameCount}`,
    )

    // 6. Verify Coalesced Rapid Slice Jumping & Stale Read Cancellation over live Core HTTP 206 Range
    const rapidJumpResult = await page.evaluate(
      async ({ baseUrl, workspaceId, projectId, sessionToken, volRef, segRef }) => {
        await window.__MS_HOST_MPR__.openCore({
          baseUrl,
          workspaceId,
          projectId,
          sessionToken,
          volumeRef: volRef,
          segmentationRef: segRef,
          landmarkVoxel: [124, 167, 5],
          hydrateMpr: false,
        })
        const firstFrameCountBefore =
          window.__MS_HOST_MPR__.getFirstFrameEvents().length
        const jumps = [
          window.__MS_HOST_MPR__.setSlice("axial", 10),
          window.__MS_HOST_MPR__.setSlice("axial", 25),
          window.__MS_HOST_MPR__.setSlice("axial", 40),
          window.__MS_HOST_MPR__.setSlice("axial", 60),
          window.__MS_HOST_MPR__.setSlice("axial", 87),
          window.__MS_HOST_MPR__.setSlice("axial", 87),
        ]
        await Promise.allSettled(jumps)
        const st = window.__MS_HOST_MPR__.getState()
        return {
          firstFrameCountBefore,
          firstFrameCountAfter: window.__MS_HOST_MPR__.getFirstFrameEvents().length,
          finalVoxelXYZ: st.crosshair?.voxelXYZ ?? null,
          finalHu: st.crosshair?.hu ?? null,
          fetchMetrics: st.telemetry.fetchMetrics,
        }
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        sessionToken: browserSessionToken,
        volRef: ctVolRef,
        segRef,
      },
    )
    assert(
      rapidJumpResult.firstFrameCountBefore === 1 &&
        rapidJumpResult.firstFrameCountAfter === 1,
      `Rapid jump firstFrameCount must stay 1: ${JSON.stringify(rapidJumpResult)}`,
    )
    assert(
      rapidJumpResult.finalVoxelXYZ?.[2] === 87 &&
        rapidJumpResult.fetchMetrics.finalDisplayedSlice === 87,
      `Rapid jump did not land on z=87: ${JSON.stringify(rapidJumpResult)}`,
    )
    assert(
      rapidJumpResult.finalHu === 77,
      `Rapid jump final slice z=87 expected HU=77 at [124,167,87], got ${rapidJumpResult.finalHu}`,
    )
    assert(
      rapidJumpResult.fetchMetrics.abortedCount >= 4 &&
        rapidJumpResult.fetchMetrics.deduplicatedCount >= 1,
      `Expected rapid jump coalescing (aborted>=4, dedup>=1), got ${JSON.stringify(rapidJumpResult.fetchMetrics)}`,
    )
    console.log(
      `[ms17-e2e] Rapid slice jump coalesced: req=${rapidJumpResult.fetchMetrics.requestedCount}, aborted=${rapidJumpResult.fetchMetrics.abortedCount}, dedup=${rapidJumpResult.fetchMetrics.deduplicatedCount}, finalZ=${rapidJumpResult.fetchMetrics.finalDisplayedSlice}`,
    )

    // 7. Verify Clean Unmount / Dispose (zero cached volumes, zero DOM children)
    const afterDispose = await page.evaluate(() => {
      window.__MS_HOST_MPR__.unmount()
      const mountEl = document.getElementById("viewport-mount-target")
      return {
        state: window.__MS_HOST_MPR__.getState(),
        mountChildCount: mountEl ? mountEl.children.length : -1,
      }
    })
    assert(
      afterDispose.mountChildCount === 0,
      `Expected 0 DOM children after unmount, got ${afterDispose.mountChildCount}`,
    )
    assert(
      afterDispose.state === null ||
        (afterDispose.state.disposed === true &&
          afterDispose.state.telemetry.cachedVolumeCount === 0 &&
          afterDispose.state.telemetry.cornerstoneCachedVolumeCount === 0),
      `Expected clean cache release after dispose, got ${JSON.stringify(afterDispose.state)}`,
    )

    assert(
      consoleErrors.length === 0,
      `Unexpected console errors: ${JSON.stringify(consoleErrors)}`,
    )
    assert(
      pageErrors.length === 0,
      `Unexpected page errors: ${JSON.stringify(pageErrors)}`,
    )
    assert(
      webglErrors.length === 0,
      `Unexpected WebGL errors: ${JSON.stringify(webglErrors)}`,
    )

    const report = {
      schemaVersion: 1,
      ticket: "MS-17",
      caseId: "CRLM-CT-1005",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      pinnedRefs: {
        volume: ctVolRef,
        segmentation: segRef,
      },
      timings: {
        firstFrameMs: stage1Snapshot.firstFrameEvents[0].firstFrameMs,
        mprReadyMs: mprSnapshot.mprReadyEvents[0].mprReadyMs,
        firstFrameCallbackCount: afterControls.firstFrameCount,
        mprReadyCallbackCount: mprSnapshot.mprReadyEvents.length,
        reusedSliceCount: mprSnapshot.state.telemetry.reusedSliceCount,
      },
      sharedVolumeTelemetry: {
        renderMode: mprSnapshot.state.telemetry.renderMode,
        cachedVolumeCount: mprSnapshot.state.telemetry.cachedVolumeCount,
        cornerstoneCachedVolumeCount:
          mprSnapshot.state.telemetry.cornerstoneCachedVolumeCount,
        sharedVolumeCount: mprSnapshot.state.telemetry.sharedVolumeCount,
        cornerstoneCacheBytes: mprSnapshot.state.telemetry.cornerstoneCacheBytes,
        cornerstoneGpuMemoryBytes:
          mprSnapshot.state.telemetry.cornerstoneGpuMemoryBytes,
        sharedVolumeBytes: mprSnapshot.state.telemetry.sharedVolumeBytes,
        maskBufferBytes: mprSnapshot.state.telemetry.maskBufferBytes,
        driverLimits: mprSnapshot.state.telemetry.driverLimits,
      },
      landmarkParity: {
        tumor_1_interior: probesTumor,
        liver_remnant_parenchyma: secondLandmarkProbes,
      },
      overlappingMaskControls: {
        liverHiddenThenReshown: true,
        tumorIndependentColorRgb: tumorAfter.colorRgb,
        tumorIndependentOpacity: tumorAfter.opacity,
        tumorSelected: tumorAfter.selected,
        liverUnchangedColorRgb: liverAfter.colorRgb,
        liverUnchangedOpacity: liverAfter.opacity,
        liverSelected: liverAfter.selected,
        dataIntegrityDigestUnchanged: true,
      },
      rapidSliceJumpCoalescing: rapidJumpResult,
      disposeCleanup: {
        mountChildCount: afterDispose.mountChildCount,
        cachedVolumeCount: 0,
        cornerstoneCachedVolumeCount: 0,
      },
      diagnostics: {
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
        webglErrorCount: webglErrors.length,
        zeroHostPathsInDom: true,
        zeroHostPathsInReport: false,
      },
    }

    const reportText = JSON.stringify(report, null, 2)
    assert(
      !containsLocalFilesystemPath(reportText),
      "Detected local filesystem path leak in JSON report!",
    )
    report.diagnostics.zeroHostPathsInReport = true
    writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8")

    console.log("[ms17-e2e] PASS: All MS-17 Chromium WebGL2 CRLM-CT-1005 checks succeeded!")
    console.log(
      JSON.stringify(
        {
          firstFrameMs: report.timings.firstFrameMs,
          mprReadyMs: report.timings.mprReadyMs,
          firstFrameCallbackCount: report.timings.firstFrameCallbackCount,
          cachedVolumeCount: report.sharedVolumeTelemetry.cachedVolumeCount,
          cornerstoneCachedVolumeCount:
            report.sharedVolumeTelemetry.cornerstoneCachedVolumeCount,
          renderMode: report.sharedVolumeTelemetry.renderMode,
          rapidJump: report.rapidSliceJumpCoalescing.fetchMetrics,
          diagnostics: report.diagnostics,
        },
        null,
        2,
      ),
    )
  } finally {
    if (browser) {
      await browser.close().catch(() => {})
    }
    if (coreService) {
      await coreService.stop().catch(() => {})
    }
    if (staticServer) {
      await staticServer.close().catch(() => {})
    }
  }
}

main().catch((err) => {
  console.error("[ms17-e2e] FAILED:", err)
  process.exit(1)
})
