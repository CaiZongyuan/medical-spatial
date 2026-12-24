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

const CORE_PORT = Number(process.env.MS18_CORE_PORT ?? 45401)
const HOST_PORT = Number(process.env.MS18_HOST_PORT ?? 45402)
const HOST_ORIGIN = `http://127.0.0.1:${HOST_PORT}`
const WORKSPACE_ID = "ws-crlm-ms18"
const PROJECT_ID = "proj-crlm-ms18"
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

async function sampleOsProcessTelemetry() {
  const nodeMem = process.memoryUsage()
  let chromiumProcessCount = 0
  let chromiumTreeWorkingSetBytes = null
  let chromiumTreePrivateBytes = null
  let pythonWorkerWorkingSetBytes = null

  if (process.platform === "win32") {
    try {
      const psCmd = `
        $rootPid = ${process.pid}
        $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, PageFileUsage
        $seen = New-Object System.Collections.Generic.HashSet[int]
        $queue = New-Object System.Collections.Generic.Queue[int]
        [void]$seen.Add($rootPid); $queue.Enqueue($rootPid)
        while ($queue.Count -gt 0) {
          $p = $queue.Dequeue()
          foreach ($row in $all) {
            if ($row.ParentProcessId -eq $p -and -not $seen.Contains([int]$row.ProcessId)) {
              [void]$seen.Add([int]$row.ProcessId)
              $queue.Enqueue([int]$row.ProcessId)
            }
          }
        }
        $desc = $all | Where-Object { $seen.Contains([int]$_.ProcessId) -and $_.ProcessId -ne $rootPid }
        $chrome = $desc | Where-Object { $_.Name -like 'chrome*' }
        $py = $desc | Where-Object { $_.Name -like 'python*' }
        $chromeWs = ($chrome | Measure-Object -Property WorkingSetSize -Sum).Sum
        $chromePriv = ($chrome | Measure-Object -Property PageFileUsage -Sum).Sum * 1024
        $pyWs = ($py | Measure-Object -Property WorkingSetSize -Sum).Sum
        @{
          chromeCount = ($chrome | Measure-Object).Count
          chromeWorkingSetBytes = [int64]$chromeWs
          chromePrivateBytes = [int64]$chromePriv
          pythonWorkingSetBytes = [int64]$pyWs
        } | ConvertTo-Json -Compress
      `
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", psCmd],
        { timeout: 10_000 },
      )
      const parsed = JSON.parse(stdout.trim())
      chromiumProcessCount = parsed.chromeCount ?? 0
      chromiumTreeWorkingSetBytes = parsed.chromeWorkingSetBytes ?? null
      chromiumTreePrivateBytes = parsed.chromePrivateBytes ?? null
      pythonWorkerWorkingSetBytes = parsed.pythonWorkingSetBytes ?? null
    } catch {
      // Best-effort OS process tree sampling
    }
  }

  return {
    nodeRssBytes: nodeMem.rss,
    nodeHeapUsedBytes: nodeMem.heapUsed,
    nodeExternalBytes: nodeMem.external,
    chromiumProcessCount,
    chromiumTreeWorkingSetBytes,
    chromiumTreePrivateBytes,
    pythonWorkerWorkingSetBytes,
  }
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

function assertTumorLandmarkParity(probes, label) {
  for (const plane of ["axial", "coronal", "sagittal"]) {
    const p = probes[plane]
    assert(p.active === true, `[${label}] Plane ${plane} not active`)
    assertClose(p.worldLPS[0], -101.835984, 0.002, `[${label}] ${plane} LPS.x`)
    assertClose(p.worldLPS[1], -84.662172, 0.002, `[${label}] ${plane} LPS.y`)
    assertClose(p.worldLPS[2], -292.5, 0.002, `[${label}] ${plane} LPS.z`)
    assert(p.hu === 77, `[${label}] ${plane} expected HU=77, got ${p.hu}`)
    assert(
      p.rawValue === 1101,
      `[${label}] ${plane} expected rawValue=1101, got ${p.rawValue}`,
    )
    assert(
      p.hitSegmentIds.some((id) => id.includes("liver")) &&
        p.hitSegmentIds.some((id) => id.includes("tumor")),
      `[${label}] ${plane} missing Liver+Tumor_1 overlap hits: ${JSON.stringify(p.hitSegmentIds)}`,
    )
  }
  assert(probes.axial.sliceIndex === 87, `[${label}] Axial sliceIndex != 87`)
  assert(probes.coronal.sliceIndex === 167, `[${label}] Coronal sliceIndex != 167`)
  assert(probes.sagittal.sliceIndex === 124, `[${label}] Sagittal sliceIndex != 124`)
}

async function main() {
  if (!existsSync(join(HOST_DIST_DIR, "index.html"))) {
    throw new Error("Built host-example dist not found. Run `pnpm build` first.")
  }

  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-18")
  const workspaceDir = join(scratchRoot, "crlm-workspace")
  const contextFile = join(scratchRoot, "cli-context.json")
  const reportPath = join(scratchRoot, "ms18-degradation-report.json")

  const shotStudySwitch = join(scratchRoot, "chromium-ms18-study-switch-b.png")
  const shotTwoDOnly = join(scratchRoot, "chromium-ms18-2d-only.png")
  const shotLowVram = join(scratchRoot, "chromium-ms18-low-vram-reslice.png")
  const shotContextRecovered = join(
    scratchRoot,
    "chromium-ms18-context-recovered.png",
  )

  rmSync(workspaceDir, { recursive: true, force: true })
  rmSync(contextFile, { force: true })
  mkdirSync(workspaceDir, { recursive: true })

  let staticServer = null
  let coreService = null
  let browser = null

  try {
    staticServer = await startStaticHostServer(HOST_DIST_DIR, HOST_PORT)
    console.log(`[ms18-e2e] Serving vanilla host at ${staticServer.origin}`)

    const studyBPermissions = [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
      SERVICE_PERMISSIONS.EVENTS_READ,
    ]

    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms18-crlm-core",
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
            actorId: "browser-mpr-study-b",
            principalKind: "browser",
            origin: HOST_ORIGIN,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_ID],
            permissions: studyBPermissions,
          },
        },
      ],
    })
    assert(coreService.role === "owner", "Expected fresh owned Core service")
    const cliToken = coreService.issuedCredentials[0].token
    const browserSessionToken = coreService.issuedCredentials[1].token
    console.log(`[ms18-e2e] Core service started at ${coreService.baseUrl}`)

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

    console.log("[ms18-e2e] Importing real CRLM-CT-1005 CT + BINARY SEG via CLI...")
    await runCliJson([
      "project",
      "create",
      "--name",
      "CRLM-CT-1005 MS-18 Resilience",
      "--project-id",
      PROJECT_ID,
      "--idempotency-key",
      "ms18-proj-1",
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
      "ms18-ct-1",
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
      "ms18-seg-1",
      "--wait",
      ...cliFlags,
    ])
    const segRef = segImport.data.result.segmentation
    console.log(
      `[ms18-e2e] Imported vol=${ctVolRef.id}@${ctVolRef.revision}, seg=${segRef.id}@${segRef.revision}`,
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
      viewport: { width: 1520, height: 1080 },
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
    mprUrl.searchParams.set("source", "synthetic")
    await page.goto(mprUrl.toString(), { waitUntil: "domcontentloaded" })
    await page.waitForFunction(() => Boolean(window.__MS_HOST_MPR__), null, {
      timeout: 20_000,
    })

    // ------------------------------------------------------------------
    // 1. Slow Study A -> Fast Study B (Real Core CRLM-CT-1005) Isolation
    // ------------------------------------------------------------------
    console.log(
      "[ms18-e2e] Test 1: Slow Study A -> Fast Study B (CRLM-CT-1005) switching isolation...",
    )
    const studySwitchResult = await page.evaluate(
      async ({
        baseUrl,
        workspaceId,
        projectId,
        sessionToken,
        volumeRef,
        segmentationRef,
        landmarkVoxel,
        permissions,
      }) => {
        const res = await window.__MS_HOST_MPR__.runSlowStudySwitchDemo({
          studyADelayMs: 450,
          targetCoreConfig: {
            baseUrl,
            workspaceId,
            projectId,
            sessionToken,
            volumeRef,
            segmentationRef,
            landmarkVoxel,
            permissions,
            authSessionId: "browser-session-study-b",
            studySessionId: "session-crlm-study-b",
            hydrateMpr: true,
            waitForMpr: true,
          },
        })
        return {
          ...res,
          firstFrameEvents: window.__MS_HOST_MPR__.getFirstFrameEvents(),
          mprReadyEvents: window.__MS_HOST_MPR__.getMprReadyEvents(),
          progressEvents: window.__MS_HOST_MPR__.getProgressEvents(),
          probes: window.__MS_HOST_MPR__.probePlaneLandmarks(),
          domText: document.body.textContent ?? "",
        }
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        sessionToken: browserSessionToken,
        volumeRef: ctVolRef,
        segmentationRef: segRef,
        landmarkVoxel: LANDMARK_TUMOR,
        permissions: studyBPermissions,
      },
    )

    assert(
      studySwitchResult.stateAfterSwitch.stage === "mpr-ready",
      `Study B expected mpr-ready, got ${studySwitchResult.stateAfterSwitch.stage}`,
    )
    assert(
      studySwitchResult.stateAfterSwitch.studySessionId === "session-crlm-study-b",
      `Expected Study B session, got ${studySwitchResult.stateAfterSwitch.studySessionId}`,
    )
    assert(
      studySwitchResult.stateAfterSwitch.volumeRef.id === ctVolRef.id &&
        studySwitchResult.stateAfterSwitch.volumeRef.revision === ctVolRef.revision,
      `Study B volumeRef mismatch: ${JSON.stringify(studySwitchResult.stateAfterSwitch.volumeRef)}`,
    )
    assert(
      studySwitchResult.stateAfterSwitch.projectId === PROJECT_ID &&
        studySwitchResult.stateAfterSwitch.authSessionId === "browser-session-study-b",
      "Study B projectId or authSessionId leaked from Study A!",
    )
    assert(
      JSON.stringify(studySwitchResult.stateAfterSwitch.activeStudyPermissions) ===
        JSON.stringify(studyBPermissions),
      `Study B permissions mismatch: ${JSON.stringify(studySwitchResult.stateAfterSwitch.activeStudyPermissions)}`,
    )
    assert(
      studySwitchResult.stateAfterSwitch.isolatedLateEventCount >= 1 &&
        studySwitchResult.isolatedLateEvents.length >= 1,
      `Expected >=1 isolated late event from Study A, got ${studySwitchResult.stateAfterSwitch.isolatedLateEventCount}`,
    )
    for (const ev of studySwitchResult.isolatedLateEvents) {
      assert(
        ev.studySessionId === studySwitchResult.studyASessionId &&
          ev.volumeRefKey === "vol-study-a-slow@1" &&
          ev.projectId === "proj-study-a",
        `Late event misattributed: ${JSON.stringify(ev)}`,
      )
    }
    assert(
      studySwitchResult.firstFrameEvents.length === 1 &&
        studySwitchResult.firstFrameEvents[0].studySessionId ===
          "session-crlm-study-b" &&
        studySwitchResult.firstFrameEvents[0].volume.id === ctVolRef.id,
      `Study A leaked into onFirstFrame: ${JSON.stringify(studySwitchResult.firstFrameEvents)}`,
    )
    assert(
      studySwitchResult.progressEvents.every(
        (p) => p.studySessionId === "session-crlm-study-b",
      ),
      "Study A progress leaked into Study B!",
    )
    assertTumorLandmarkParity(studySwitchResult.probes, "post-study-switch-B")
    assert(
      !containsLocalFilesystemPath(studySwitchResult.domText),
      "Detected local filesystem path leak in DOM!",
    )
    await page.screenshot({ path: shotStudySwitch, fullPage: true })
    const baselineTelemetry = studySwitchResult.stateAfterSwitch.telemetry
    const baselineOs = await sampleOsProcessTelemetry()
    console.log(
      `[ms18-e2e] Study A -> B isolated ${studySwitchResult.stateAfterSwitch.isolatedLateEventCount} late event(s); Study B CRLM-CT-1005 HU=77 & WebGL2 verified!`,
    )

    // ------------------------------------------------------------------
    // 2. 2D-Only Geometry Capability & Frame Quality Gating
    // ------------------------------------------------------------------
    console.log(
      "[ms18-e2e] Test 2: 2D-only geometry gating & degraded frame quality states...",
    )
    const twoDCheck = await page.evaluate(async () => {
      const st = await window.__MS_HOST_MPR__.openTwoDOnly({ reuseViewer: true })
      const editTry = window.__MS_HOST_MPR__.tryQuantitativeAction("edit")
      const measureTry = window.__MS_HOST_MPR__.tryQuantitativeAction("measure-3d")
      const obsTry = window.__MS_HOST_MPR__.tryQuantitativeAction(
        "observe-quantitative",
      )
      return {
        state: st,
        badgeText:
          document.querySelector('[data-testid="mpr-quality-badge"]')
            ?.textContent ?? "",
        editDisabled:
          document.querySelector('[data-testid="mpr-tool-edit"]')?.disabled ??
          false,
        measureDisabled:
          document.querySelector('[data-testid="mpr-tool-measure3d"]')
            ?.disabled ?? false,
        obsDisabled:
          document.querySelector('[data-testid="mpr-tool-observe"]')?.disabled ??
          false,
        editTry,
        measureTry,
        obsTry,
      }
    })
    assert(twoDCheck.state.geometryCapability === "2d-only", "Expected 2d-only")
    assert(twoDCheck.state.grid === null, "2D-only must not fabricate 3D grid")
    assert(
      twoDCheck.state.crosshair?.worldLPS === null,
      "2D-only must not fabricate LPS world coords",
    )
    assert(
      twoDCheck.state.capabilities.canView2D === true &&
        twoDCheck.state.capabilities.canViewMpr3D === false &&
        twoDCheck.state.capabilities.canEdit === false &&
        twoDCheck.state.capabilities.canMeasure3D === false &&
        twoDCheck.state.capabilities.canObserveQuantitative === false &&
        twoDCheck.state.capabilities.blockReasonCode === "MISSING_3D_GEOMETRY",
      `Unexpected 2D-only capabilities: ${JSON.stringify(twoDCheck.state.capabilities)}`,
    )
    assert(
      twoDCheck.badgeText.includes("2D Only"),
      `Expected 2D Only badge, got "${twoDCheck.badgeText}"`,
    )
    assert(
      twoDCheck.editDisabled &&
        twoDCheck.measureDisabled &&
        twoDCheck.obsDisabled,
      "Expected all quantitative tool buttons disabled in 2D-only mode",
    )
    assert(
      twoDCheck.editTry.code === "MISSING_3D_GEOMETRY" &&
        twoDCheck.measureTry.code === "MISSING_3D_GEOMETRY" &&
        twoDCheck.obsTry.code === "MISSING_3D_GEOMETRY",
      "Quantitative guard did not return MISSING_3D_GEOMETRY",
    )
    await page.screenshot({ path: shotTwoDOnly, fullPage: true })

    // Re-open verified real CRLM-CT-1005 and verify frame quality gating matrix
    const qualityMatrix = await page.evaluate(
      async ({
        baseUrl,
        workspaceId,
        projectId,
        sessionToken,
        volumeRef,
        segmentationRef,
        landmarkVoxel,
        permissions,
      }) => {
        await window.__MS_HOST_MPR__.switchStudyCore({
          baseUrl,
          workspaceId,
          projectId,
          sessionToken,
          volumeRef,
          segmentationRef,
          landmarkVoxel,
          permissions,
          authSessionId: "browser-session-study-b",
          studySessionId: "session-crlm-verified",
          hydrateMpr: true,
          waitForMpr: true,
        })

        const probeQuality = (label) => ({
          label,
          frameQuality: window.__MS_HOST_MPR__.getState().frameQuality,
          capabilities: window.__MS_HOST_MPR__.getState().capabilities,
          badgeText:
            document.querySelector('[data-testid="mpr-quality-badge"]')
              ?.textContent ?? "",
          editTry: window.__MS_HOST_MPR__.tryQuantitativeAction("edit"),
          measureTry: window.__MS_HOST_MPR__.tryQuantitativeAction("measure-3d"),
          obsTry: window.__MS_HOST_MPR__.tryQuantitativeAction(
            "observe-quantitative",
          ),
        })

        const verified = probeQuality("verified-lossless")
        window.__MS_HOST_MPR__.setFrameQuality(
          "incomplete-frames",
          "Simulated missing slice gap in series",
        )
        const incomplete = probeQuality("incomplete-frames")
        window.__MS_HOST_MPR__.setFrameQuality(
          "lossy-placeholder",
          "Downsampled preview placeholder",
        )
        const lossy = probeQuality("lossy-placeholder")
        window.__MS_HOST_MPR__.invalidateSpatialMapping(
          "Viewport transform revision invalidated",
        )
        const stale = probeQuality("stale-mapping")
        window.__MS_HOST_MPR__.revalidateSpatialMapping()
        const revalidatedStillLossy = probeQuality("revalidated-still-lossy")
        window.__MS_HOST_MPR__.setFrameQuality("verified-lossless")
        const revalidated = probeQuality("revalidated")

        return {
          verified,
          incomplete,
          lossy,
          stale,
          revalidatedStillLossy,
          revalidated,
        }
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        sessionToken: browserSessionToken,
        volumeRef: ctVolRef,
        segmentationRef: segRef,
        landmarkVoxel: LANDMARK_TUMOR,
        permissions: studyBPermissions,
      },
    )

    assert(
      qualityMatrix.verified.editTry.ok &&
        qualityMatrix.verified.measureTry.ok &&
        qualityMatrix.verified.obsTry.ok,
      "Verified lossless 3D volume must allow all quantitative actions",
    )
    for (const q of [
      qualityMatrix.incomplete,
      qualityMatrix.lossy,
      qualityMatrix.stale,
      qualityMatrix.revalidatedStillLossy,
    ]) {
      assert(
        q.capabilities.canEdit === false &&
          q.capabilities.canMeasure3D === false &&
          q.capabilities.canObserveQuantitative === false &&
          q.capabilities.blockReasonCode === "FRAME_QUALITY_BLOCKED",
        `Quality ${q.label} failed capability gate: ${JSON.stringify(q.capabilities)}`,
      )
      assert(
        q.editTry.code === "FRAME_QUALITY_BLOCKED" &&
          q.measureTry.code === "FRAME_QUALITY_BLOCKED" &&
          q.obsTry.code === "FRAME_QUALITY_BLOCKED",
        `Quality ${q.label} guard did not block actions`,
      )
    }
    assert(
      qualityMatrix.revalidatedStillLossy.frameQuality === "lossy-placeholder",
      `Expected revalidateSpatialMapping() to preserve lossy-placeholder, got ${qualityMatrix.revalidatedStillLossy.frameQuality}`,
    )
    assert(
      qualityMatrix.revalidated.frameQuality === "verified-lossless" &&
        qualityMatrix.revalidated.measureTry.ok === true,
      "Revalidation did not restore quantitative actions on genuinely verified CT",
    )
    console.log(
      "[ms18-e2e] 2D-only & frame quality gating (incomplete/lossy/stale -> verified) passed!",
    )

    // ------------------------------------------------------------------
    // 3. Low-VRAM 4-Step Degradation -> local-fullres-reslice & Exact Landmark Parity
    // ------------------------------------------------------------------
    console.log(
      "[ms18-e2e] Test 3: Low-VRAM 4-step degradation -> local-fullres-reslice + exact landmark parity...",
    )
    const degradationResult = await page.evaluate(async () => {
      const beforeState = window.__MS_HOST_MPR__.getState()
      const beforeProbes = window.__MS_HOST_MPR__.probePlaneLandmarks()
      const beforeDigest = window.__MS_HOST_MPR__.getDataIntegrityDigest()

      // Step into tight low-VRAM budget triggering Steps 1 -> 2 -> 3 -> 4
      const degradedBudget = await window.__MS_HOST_MPR__.simulateLowVram({
        cpuDataBudgetBytes: 16 * 1024 * 1024,
        imageCacheBudgetBytes: 2 * 1024 * 1024,
        gpuBudgetBytes: 8 * 1024 * 1024,
      })

      const degradedState = window.__MS_HOST_MPR__.getState()
      const degradedProbes = window.__MS_HOST_MPR__.probePlaneLandmarks()
      const degradedBanner =
        document.querySelector('[data-testid="mpr-degradation-banner"]')
          ?.textContent ?? ""

      // Relocate to second landmark [155, 218, 84] via LPS and back to [124, 167, 87] WHILE DEGRADED!
      window.__MS_HOST_MPR__.setCrosshair([-77.91998, -45.316488, -297.0])
      const secondLandmarkDegraded =
        window.__MS_HOST_MPR__.probePlaneLandmarks()
      window.__MS_HOST_MPR__.setCrosshair([-101.835984, -84.662172, -292.5])
      const relocatedBackProbes = window.__MS_HOST_MPR__.probePlaneLandmarks()
      const afterDigest = window.__MS_HOST_MPR__.getDataIntegrityDigest()

      return {
        beforeTelemetry: beforeState.telemetry,
        beforeProbes,
        degradedBudget,
        degradedTelemetry: degradedState.telemetry,
        degradedProbes,
        degradedBanner,
        secondLandmarkDegraded,
        relocatedBackProbes,
        digestUnchanged:
          JSON.stringify(beforeDigest) === JSON.stringify(afterDigest),
      }
    })

    assert(
      degradationResult.beforeTelemetry.renderMode === "cornerstone-webgl2" &&
        degradationResult.beforeTelemetry.renderStrategy === "shared-volume-mpr" &&
        degradationResult.beforeTelemetry.cornerstoneCachedVolumeCount === 1 &&
        degradationResult.beforeTelemetry.imageCacheBytes === 0,
      `Expected WebGL2 shared-volume-mpr with zero duplicate slice cache before degradation: ${JSON.stringify(degradationResult.beforeTelemetry)}`,
    )
    assert(
      degradationResult.degradedBudget.degradationLevel === 4 &&
        degradationResult.degradedBudget.renderStrategy ===
          "local-fullres-reslice" &&
        degradationResult.degradedBudget.degradationReasons.some((r) =>
          r.includes("EVICT_UNPINNED_CACHE"),
        ) &&
        degradationResult.degradedBudget.unpinnedResourceCount === 0 &&
        degradationResult.degradedBudget.prefetchPaused === true &&
        degradationResult.degradedBudget.previewMeshLod === "disabled" &&
        degradationResult.degradedBudget.previewMeshBytes === 0 &&
        degradationResult.degradedTelemetry.cornerstoneCachedVolumeCount === 0 &&
        degradationResult.degradedTelemetry.gpuTextureBytes <
          degradationResult.beforeTelemetry.gpuTextureBytes / 5,
      `Low-VRAM 4-step degradation incomplete: ${JSON.stringify(degradationResult.degradedBudget)}`,
    )
    assert(
      degradationResult.degradedBanner.includes("local-fullres-reslice"),
      `Degradation banner missing reason: "${degradationResult.degradedBanner}"`,
    )
    assertTumorLandmarkParity(
      degradationResult.degradedProbes,
      "degraded-local-fullres-reslice",
    )
    assert(
      degradationResult.secondLandmarkDegraded.axial.sliceIndex === 84 &&
        degradationResult.secondLandmarkDegraded.axial.hu === 150,
      "Degraded relocation to [155,218,84] failed",
    )
    assertTumorLandmarkParity(
      degradationResult.relocatedBackProbes,
      "degraded-relocated-back",
    )
    assert(
      degradationResult.digestUnchanged,
      "Data integrity digest changed during degradation!",
    )
    await page.screenshot({ path: shotLowVram, fullPage: true })
    const degradedOs = await sampleOsProcessTelemetry()

    // Restore normal budget back to WebGL2 shared-volume-mpr
    const budgetRestored = await page.evaluate(async () => {
      await window.__MS_HOST_MPR__.recoverFromDegradation()
      return window.__MS_HOST_MPR__.getState().telemetry
    })
    assert(
      budgetRestored.degradationLevel === 0 &&
        budgetRestored.renderStrategy === "shared-volume-mpr" &&
        budgetRestored.renderMode === "cornerstone-webgl2" &&
        budgetRestored.previewMeshLod === "full",
      `Failed to recover from low-VRAM degradation: ${JSON.stringify(budgetRestored)}`,
    )
    console.log(
      `[ms18-e2e] Low-VRAM 4-step degradation -> local-fullres-reslice passed (GPU tex ${degradationResult.beforeTelemetry.gpuTextureBytes} B -> ${degradationResult.degradedTelemetry.gpuTextureBytes} B, evicted=${degradationResult.degradedBudget.evictedUnpinnedCount}, exact HU=77 & LPS parity)!`,
    )

    // ------------------------------------------------------------------
    // 4. Tab Hide Pause, WebGL Context-Loss Recovery & Core Background Job Independence
    // ------------------------------------------------------------------
    console.log(
      "[ms18-e2e] Test 4: Tab hide pause, WebGL context-loss recovery, and Core background job independence...",
    )

    // Start a REAL accepted Core background job on the Python spatial worker via public SDK
    const adminClient = createClient({
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      token: cliToken,
    })
    const bgJobRes = await adminClient.executeOperation(
      "probe.asyncCompute",
      {
        artifactId: "probe-ms18-bg-artifact",
        seed: "ms18-bg-seed-1",
        byteCount: 4096,
        delayMs: 1200,
        simulateFailure: false,
      },
      {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        idempotencyKey: "ms18-bg-job-1",
      },
    )
    assert(
      "jobId" in bgJobRes && typeof bgJobRes.jobId === "string",
      `Expected async 202 jobId from probe.asyncCompute, got ${JSON.stringify(bgJobRes)}`,
    )
    const bgJobId = bgJobRes.jobId
    console.log(`[ms18-e2e] Accepted Core background jobId=${bgJobId}`)

    // Tab hide pause -> resume -> dispatch REAL DOM webglcontextlost on the Cornerstone WebGL2 canvas
    const contextLossCheck = await page.evaluate(() => {
      window.__MS_HOST_MPR__.setDocumentHidden(true)
      const hiddenState = window.__MS_HOST_MPR__.getState()
      window.__MS_HOST_MPR__.setDocumentHidden(false)
      const visibleState = window.__MS_HOST_MPR__.getState()

      const glCanvas = document.querySelector(".ms-cs-viewport-axial canvas")
      if (!(glCanvas instanceof HTMLCanvasElement)) {
        throw new Error("Expected live Cornerstone WebGL2 canvas in .ms-cs-viewport-axial")
      }
      window.__MS18_LOST_CANVAS__ = glCanvas
      const lostEv = new Event("webglcontextlost", { cancelable: true })
      glCanvas.dispatchEvent(lostEv)

      const lostState = window.__MS_HOST_MPR__.getState()
      const blockedTry =
        window.__MS_HOST_MPR__.tryQuantitativeAction("measure-3d")
      return {
        hiddenPaused: hiddenState.visibilityPaused,
        hiddenPrefetchPaused: hiddenState.telemetry.prefetchPaused,
        visiblePaused: visibleState.visibilityPaused,
        lostEventPrevented: lostEv.defaultPrevented,
        lostStage: lostState.stage,
        lostFlag: lostState.contextLost,
        lostCount: lostState.telemetry.contextLossCount,
        blockedTry,
      }
    })
    assert(
      contextLossCheck.hiddenPaused === true &&
        contextLossCheck.hiddenPrefetchPaused === true &&
        contextLossCheck.visiblePaused === false,
      `Tab visibility pause/resume failed: ${JSON.stringify(contextLossCheck)}`,
    )
    assert(
      contextLossCheck.lostEventPrevented === true &&
        contextLossCheck.lostStage === "context-lost" &&
        contextLossCheck.lostFlag === true &&
        contextLossCheck.lostCount === 1 &&
        contextLossCheck.blockedTry.code === "CONTEXT_LOST",
      `Context loss state invalid: ${JSON.stringify(contextLossCheck)}`,
    )

    // Verify accepted Core background job stays queryable during WebGL context loss!
    const jobDuringContextLoss = await adminClient.getJob(bgJobId, {
      workspaceId: WORKSPACE_ID,
    })
    assert(
      jobDuringContextLoss.jobId === bgJobId,
      "Core job not queryable during WebGL context loss!",
    )

    // Dispatch REAL DOM webglcontextrestored on the lost canvas -> MUST auto-recover without calling restoreContext() manually!
    await page.evaluate(() => {
      const lostCanvas = window.__MS18_LOST_CANVAS__
      if (!(lostCanvas instanceof HTMLCanvasElement)) {
        throw new Error("Missing saved lost WebGL2 canvas reference")
      }
      lostCanvas.dispatchEvent(new Event("webglcontextrestored"))
      delete window.__MS18_LOST_CANVAS__
    })
    await page.waitForFunction(
      () => {
        const st = window.__MS_HOST_MPR__?.getState()
        return (
          st &&
          st.stage === "mpr-ready" &&
          st.contextLost === false &&
          st.telemetry.contextRecoveryCount === 1 &&
          st.telemetry.renderMode === "cornerstone-webgl2"
        )
      },
      null,
      { timeout: 15_000 },
    )
    const contextRestoredCheck = await page.evaluate(() => {
      const recovered = window.__MS_HOST_MPR__.getState()
      const probes = window.__MS_HOST_MPR__.probePlaneLandmarks()
      return {
        state: recovered,
        probes,
        domText: document.body.textContent ?? "",
      }
    })
    assert(
      contextRestoredCheck.state.stage === "mpr-ready" &&
        contextRestoredCheck.state.contextLost === false &&
        contextRestoredCheck.state.interactive === true &&
        contextRestoredCheck.state.telemetry.contextRecoveryCount === 1 &&
        contextRestoredCheck.state.telemetry.renderMode === "cornerstone-webgl2" &&
        contextRestoredCheck.state.telemetry.cornerstoneCachedVolumeCount === 1 &&
        contextRestoredCheck.state.volumeRef.id === ctVolRef.id &&
        contextRestoredCheck.state.volumeRef.revision === ctVolRef.revision &&
        contextRestoredCheck.state.segmentationRef.id === segRef.id &&
        contextRestoredCheck.state.segmentationRef.revision === segRef.revision,
      `Context recovery failed: ${JSON.stringify(contextRestoredCheck.state)}`,
    )
    assertTumorLandmarkParity(
      contextRestoredCheck.probes,
      "post-context-recovery",
    )
    assert(
      !containsLocalFilesystemPath(contextRestoredCheck.domText),
      "Detected local filesystem path leak after context recovery!",
    )
    await page.screenshot({ path: shotContextRecovered, fullPage: true })
    const recoveredOs = await sampleOsProcessTelemetry()

    // Last-view release (unmount) -> verify complete zeroing of caches/arrays/textures/meshes/listeners
    const afterRelease = await page.evaluate(() => {
      window.__MS_HOST_MPR__.unmount()
      const mountEl = document.getElementById("viewport-mount-target")
      return {
        state: window.__MS_HOST_MPR__.getState(),
        mountChildCount: mountEl ? mountEl.children.length : -1,
      }
    })
    const disposedOs = await sampleOsProcessTelemetry()
    assert(
      afterRelease.mountChildCount === 0,
      `Expected 0 DOM children after unmount, got ${afterRelease.mountChildCount}`,
    )
    assert(
      afterRelease.state === null ||
        (afterRelease.state.disposed === true &&
          afterRelease.state.telemetry.imageCacheBytes === 0 &&
          afterRelease.state.telemetry.extraArrayBytes === 0 &&
          afterRelease.state.telemetry.gpuTextureBytes === 0 &&
          afterRelease.state.telemetry.previewMeshBytes === 0 &&
          afterRelease.state.telemetry.cachedVolumeCount === 0 &&
          afterRelease.state.telemetry.activeListenerCount === 0),
      `Expected all caches/arrays/textures/meshes/listeners === 0 after dispose, got ${JSON.stringify(afterRelease.state?.telemetry)}`,
    )

    // Verify accepted Core background job completes cleanly AFTER viewer is unmounted & disposed!
    const jobAfterUnmount = await adminClient.waitForJob(bgJobId, {
      workspaceId: WORKSPACE_ID,
      timeoutMs: 15_000,
    })
    assert(
      jobAfterUnmount.status === "succeeded",
      `Expected Core background job to succeed after viewer unmount, got ${jobAfterUnmount.status}`,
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
      ticket: "MS-18",
      caseId: "CRLM-CT-1005",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      pinnedRefs: {
        volume: ctVolRef,
        segmentation: segRef,
      },
      studySwitchIsolation: {
        studyASessionId: studySwitchResult.studyASessionId,
        studyBSessionId: studySwitchResult.studyBSessionId,
        isolatedLateEventCount:
          studySwitchResult.stateAfterSwitch.isolatedLateEventCount,
        isolatedLateEvents: studySwitchResult.isolatedLateEvents,
        studyBVolumeRef: studySwitchResult.stateAfterSwitch.volumeRef,
        studyBPermissions:
          studySwitchResult.stateAfterSwitch.activeStudyPermissions,
        studyBFirstFrameCount: studySwitchResult.firstFrameEvents.length,
        studyBProgressCount: studySwitchResult.progressEvents.length,
      },
      twoDOnlyAndFrameQualityGating: {
        twoDOnly: {
          geometryCapability: twoDCheck.state.geometryCapability,
          missingGeometryFields: twoDCheck.state.missingGeometryFields,
          worldLPS: twoDCheck.state.crosshair?.worldLPS ?? null,
          capabilities: twoDCheck.state.capabilities,
          badgeText: twoDCheck.badgeText,
        },
        frameQualityMatrix: qualityMatrix,
      },
      lowVramStagedDegradation: {
        before: {
          renderMode: degradationResult.beforeTelemetry.renderMode,
          renderStrategy: degradationResult.beforeTelemetry.renderStrategy,
          degradationLevel: degradationResult.beforeTelemetry.degradationLevel,
          imageCacheBytes: degradationResult.beforeTelemetry.imageCacheBytes,
          extraArrayBytes: degradationResult.beforeTelemetry.extraArrayBytes,
          sharedVolumeBytes: degradationResult.beforeTelemetry.sharedVolumeBytes,
          maskBufferBytes: degradationResult.beforeTelemetry.maskBufferBytes,
          stagingArrayBytes: degradationResult.beforeTelemetry.stagingArrayBytes,
          gpuTextureBytes: degradationResult.beforeTelemetry.gpuTextureBytes,
          previewMeshBytes: degradationResult.beforeTelemetry.previewMeshBytes,
          previewMeshLod: degradationResult.beforeTelemetry.previewMeshLod,
          pinnedResourceCount:
            degradationResult.beforeTelemetry.pinnedResourceCount,
          unpinnedResourceCount:
            degradationResult.beforeTelemetry.unpinnedResourceCount,
          jsHeapUsedBytes: degradationResult.beforeTelemetry.jsHeapUsedBytes,
          driverLimits: degradationResult.beforeTelemetry.driverLimits,
          processTelemetry: baselineOs,
        },
        degraded: {
          renderMode: degradationResult.degradedTelemetry.renderMode,
          renderStrategy: degradationResult.degradedTelemetry.renderStrategy,
          degradationLevel: degradationResult.degradedTelemetry.degradationLevel,
          degradationReasons:
            degradationResult.degradedTelemetry.degradationReasons,
          prefetchPaused: degradationResult.degradedTelemetry.prefetchPaused,
          imageCacheBytes: degradationResult.degradedTelemetry.imageCacheBytes,
          extraArrayBytes: degradationResult.degradedTelemetry.extraArrayBytes,
          sharedVolumeBytes:
            degradationResult.degradedTelemetry.sharedVolumeBytes,
          maskBufferBytes: degradationResult.degradedTelemetry.maskBufferBytes,
          stagingArrayBytes:
            degradationResult.degradedTelemetry.stagingArrayBytes,
          gpuTextureBytes: degradationResult.degradedTelemetry.gpuTextureBytes,
          previewMeshBytes:
            degradationResult.degradedTelemetry.previewMeshBytes,
          previewMeshLod: degradationResult.degradedTelemetry.previewMeshLod,
          pinnedResourceCount:
            degradationResult.degradedTelemetry.pinnedResourceCount,
          unpinnedResourceCount:
            degradationResult.degradedTelemetry.unpinnedResourceCount,
          evictedUnpinnedCount:
            degradationResult.degradedTelemetry.evictedUnpinnedCount,
          cornerstoneCachedVolumeCount:
            degradationResult.degradedTelemetry.cornerstoneCachedVolumeCount,
          jsHeapUsedBytes: degradationResult.degradedTelemetry.jsHeapUsedBytes,
          processTelemetry: degradedOs,
        },
        landmarkParityBefore: degradationResult.beforeProbes,
        landmarkParityDegraded: degradationResult.degradedProbes,
        landmarkParityRelocatedBack: degradationResult.relocatedBackProbes,
        secondLandmarkDegraded: degradationResult.secondLandmarkDegraded,
        dataIntegrityDigestUnchanged: degradationResult.digestUnchanged,
      },
      lifecycleAndContextRecovery: {
        tabVisibilityPauseVerified: true,
        contextLossCount: contextRestoredCheck.state.telemetry.contextLossCount,
        contextRecoveryCount:
          contextRestoredCheck.state.telemetry.contextRecoveryCount,
        recoveredPinnedVolume: contextRestoredCheck.state.volumeRef,
        recoveredPinnedSegmentation: contextRestoredCheck.state.segmentationRef,
        recoveredLandmarkProbes: contextRestoredCheck.probes,
        recoveredTelemetry: {
          renderMode: contextRestoredCheck.state.telemetry.renderMode,
          gpuTextureBytes: contextRestoredCheck.state.telemetry.gpuTextureBytes,
          imageCacheBytes: contextRestoredCheck.state.telemetry.imageCacheBytes,
          extraArrayBytes: contextRestoredCheck.state.telemetry.extraArrayBytes,
          previewMeshBytes:
            contextRestoredCheck.state.telemetry.previewMeshBytes,
          jsHeapUsedBytes: contextRestoredCheck.state.telemetry.jsHeapUsedBytes,
          processTelemetry: recoveredOs,
        },
        lastViewRelease: {
          mountChildCount: afterRelease.mountChildCount,
          disposed: afterRelease.state?.disposed ?? true,
          imageCacheBytes: afterRelease.state?.telemetry.imageCacheBytes ?? 0,
          extraArrayBytes: afterRelease.state?.telemetry.extraArrayBytes ?? 0,
          gpuTextureBytes: afterRelease.state?.telemetry.gpuTextureBytes ?? 0,
          previewMeshBytes: afterRelease.state?.telemetry.previewMeshBytes ?? 0,
          cachedVolumeCount:
            afterRelease.state?.telemetry.cachedVolumeCount ?? 0,
          activeListenerCount:
            afterRelease.state?.telemetry.activeListenerCount ?? 0,
          processTelemetry: disposedOs,
        },
        backgroundCoreJobIndependence: {
          jobId: bgJobId,
          statusDuringContextLoss: jobDuringContextLoss.status,
          statusAfterViewerUnmount: jobAfterUnmount.status,
        },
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

    console.log(
      "[ms18-e2e] PASS: All MS-18 Chromium WebGL2 CRLM-CT-1005 checks succeeded!",
    )
    console.log(
      JSON.stringify(
        {
          isolatedLateEventCount:
            report.studySwitchIsolation.isolatedLateEventCount,
          twoDOnlyBlockedCode:
            report.twoDOnlyAndFrameQualityGating.twoDOnly.capabilities
              .blockReasonCode,
          degradationLevel:
            report.lowVramStagedDegradation.degraded.degradationLevel,
          degradedStrategy:
            report.lowVramStagedDegradation.degraded.renderStrategy,
          gpuTextureBeforeBytes:
            report.lowVramStagedDegradation.before.gpuTextureBytes,
          gpuTextureDegradedBytes:
            report.lowVramStagedDegradation.degraded.gpuTextureBytes,
          evictedUnpinnedCount:
            report.lowVramStagedDegradation.degraded.evictedUnpinnedCount,
          contextRecoveryCount:
            report.lifecycleAndContextRecovery.contextRecoveryCount,
          backgroundCoreJobAfterUnmount:
            report.lifecycleAndContextRecovery.backgroundCoreJobIndependence
              .statusAfterViewerUnmount,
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
  console.error("[ms18-e2e] FAILED:", err)
  process.exit(1)
})
