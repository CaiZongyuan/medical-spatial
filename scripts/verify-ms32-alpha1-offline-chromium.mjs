import { execFile } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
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
import {
  DEFAULT_LOCKED_MANIFEST_PATH,
  PACK_ERROR_CODES,
} from "./default-case-pack.mjs"

const execFileAsync = promisify(execFile)

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const PACK_CLI_PATH = resolve(REPO_ROOT, "scripts", "default-case-pack.mjs")

// Dedicated MS-32 port block (43200-43299)
const CORE_PORT = Number(process.env.MS32_CORE_PORT ?? 43201)
const STUDIO_PORT = Number(process.env.MS32_STUDIO_PORT ?? 43202)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`

const WORKSPACE_ID = "ws-crlm-ms32-offline"
const PROJECT_ID = "proj-crlm-ms32-offline"
const TARGET_SLICE_Z = 87

const STUDIO_TOKEN = "ms_browser_ms32_offline_studio_owner_v1"
const CLI_TOKEN = "ms_cli_ms32_offline_admin_v1"

const FORBIDDEN_OFFLINE_ENV_KEYS = [
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
  "BAILIAN_TOKEN",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
]

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`)
  }
}

function buildOfflineEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of FORBIDDEN_OFFLINE_ENV_KEYS) {
    delete env[key]
  }
  return { ...env, ...extra }
}

function enforceProcessOfflineEnv() {
  const saved = {}
  for (const key of FORBIDDEN_OFFLINE_ENV_KEYS) {
    if (key in process.env) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
  }
  return () => {
    for (const key of FORBIDDEN_OFFLINE_ENV_KEYS) {
      if (key in saved) {
        process.env[key] = saved[key]
      } else {
        delete process.env[key]
      }
    }
  }
}

function hasLeakedPathInJson(value) {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInJson(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((entry) => hasLeakedPathInJson(entry))
  }
  return false
}

function findCrlmSourceDir() {
  const candidates = [
    process.env.MS_CRLM_SOURCE_DIR ? resolve(process.env.MS_CRLM_SOURCE_DIR) : null,
    resolve(REPO_ROOT, ".scratch", "data", "tcia-crlm"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data", "tcia-crlm"),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (existsSync(join(dir, "ct")) && existsSync(join(dir, "seg"))) {
      return dir
    }
  }
  throw new Error(
    "TCIA CRLM-CT-1005 raw source directory not found under .scratch/data/tcia-crlm (set MS_CRLM_SOURCE_DIR).",
  )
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

function startStaticServer(distDir, port, spaFallback = true) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const fullPath = resolve(distDir, relPath)
      if (!fullPath.startsWith(distDir) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
        if (spaFallback) {
          const html = readFileSync(join(distDir, "index.html"))
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": String(html.byteLength),
            "Cache-Control": "no-store",
          })
          res.end(html)
          return
        }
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
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

async function runPackCliJson(args, expectSuccess = true) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [PACK_CLI_PATH, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: buildOfflineEnv(),
      },
    )
    assert(expectSuccess, `Expected pack CLI to fail for args: ${args.join(" ")}`)
    const parsed = JSON.parse(stdout)
    assert(!hasLeakedPathInJson(parsed), `Pack CLI stdout leaked local path for args: ${args.join(" ")}`)
    assert(!containsLocalFilesystemPath(stderr), `Pack CLI stderr leaked local path: ${stderr}`)
    return { exitCode: 0, parsed }
  } catch (err) {
    if (expectSuccess) {
      throw err
    }
    const exitCode = Number(err.code ?? 1)
    assert(exitCode !== 0, `Expected non-zero exit code for failing pack CLI`)
    const stdout = String(err.stdout ?? "")
    const stderr = String(err.stderr ?? "")
    const parsed = JSON.parse(stdout)
    assert(!hasLeakedPathInJson(parsed), `Failing pack CLI stdout leaked local path`)
    assert(!containsLocalFilesystemPath(stderr), `Failing pack CLI stderr leaked local path`)
    return { exitCode, parsed }
  }
}

async function runMedicalCliJson(args, env) {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [CLI_DIST_PATH, ...args],
    {
      cwd: REPO_ROOT,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: buildOfflineEnv(env),
    },
  )
  const parsed = JSON.parse(stdout)
  assert(!hasLeakedPathInJson(parsed), `CLI output leaked local path for args: ${args.join(" ")}`)
  assert(!containsLocalFilesystemPath(stderr), `CLI stderr leaked local path: ${stderr}`)
  return parsed
}

function isLocalOfflineAllowedUrl(rawUrl) {
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:") || rawUrl.startsWith("about:")) {
    return true
  }
  try {
    const u = new URL(rawUrl)
    return u.hostname === "127.0.0.1" || u.hostname === "localhost"
  } catch {
    return false
  }
}

async function attachStrictOfflineGuard(context, externalRequestsLog) {
  await context.route("**/*", async (route) => {
    const url = route.request().url()
    if (!isLocalOfflineAllowedUrl(url)) {
      externalRequestsLog.push({
        url,
        method: route.request().method(),
        resourceType: route.request().resourceType(),
      })
      await route.abort("internetdisconnected")
      return
    }
    await route.continue()
  })
}

async function mapImagePixelToPageCoords(page, plane, u, v) {
  return page.evaluate(
    ({ p, imgU, imgV }) => {
      const vp = document.querySelector(`[data-testid="mpr-viewport-${p}"]`)
      const canvas = vp?.querySelector("canvas")
      if (!vp || !canvas) throw new Error(`Viewport ${p} not found`)
      const rect = canvas.getBoundingClientRect()
      const drawX = Number(vp.getAttribute("data-draw-x"))
      const drawY = Number(vp.getAttribute("data-draw-y"))
      const drawW = Number(vp.getAttribute("data-draw-w"))
      const drawH = Number(vp.getAttribute("data-draw-h"))
      const imgW = Number(vp.getAttribute("data-img-w"))
      const imgH = Number(vp.getAttribute("data-img-h"))
      const localX = drawX + ((imgU + 0.5) / imgW) * drawW
      const localY = drawY + ((imgV + 0.5) / imgH) * drawH
      return {
        clientX: rect.left + localX,
        clientY: rect.top + localY,
      }
    },
    { p: plane, imgU: u, imgV: v },
  )
}

async function sampleWebglNonBackgroundPixels(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector('[data-testid="surface-3d-canvas"]')
    if (!canvas || !(canvas instanceof HTMLCanvasElement)) {
      return { ok: false, nonBgCount: 0, width: 0, height: 0 }
    }
    const gl = canvas.getContext("webgl2")
    if (!gl) return { ok: false, nonBgCount: 0, width: canvas.width, height: canvas.height }
    const w = canvas.width
    const h = canvas.height
    const buf = new Uint8Array(w * h * 4)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf)
    let nonBgCount = 0
    for (let i = 0; i < buf.length; i += 4) {
      if (
        Math.abs(buf[i] - 10) > 15 ||
        Math.abs(buf[i + 1] - 14) > 15 ||
        Math.abs(buf[i + 2] - 19) > 15
      ) {
        nonBgCount += 1
      }
    }
    return { ok: true, nonBgCount, width: w, height: h }
  })
}

async function launchHeadlessChromium(chromiumExe) {
  return chromium.launch({
    executablePath: chromiumExe,
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-gpu-sandbox",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ],
  })
}

function buildCoreCredentials() {
  const fullPerms = [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    SERVICE_PERMISSIONS.PROJECT_READ,
    SERVICE_PERMISSIONS.PROJECT_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
    SERVICE_PERMISSIONS.HOSTS_MANAGE,
  ]
  return [
    {
      token: CLI_TOKEN,
      principal: {
        actorId: "ms32-cli-offline-verifier",
        principalKind: "cli",
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: ["*"],
        permissions: fullPerms,
      },
    },
    {
      token: STUDIO_TOKEN,
      principal: {
        actorId: "ms32-studio-offline-researcher",
        principalKind: "browser",
        origin: STUDIO_ORIGIN,
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: ["*"],
        permissions: fullPerms,
      },
    },
  ]
}

async function main() {
  const restoreEnv = enforceProcessOfflineEnv()
  const prevStepDelay = process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS
  process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS = "140"

  assert(existsSync(join(STUDIO_DIST_DIR, "index.html")), "Build apps/studio first (`pnpm build`)")
  assert(existsSync(CLI_DIST_PATH), "Build packages/cli first (`pnpm build`)")

  const rawCrlmDir = findCrlmSourceDir()
  const chromiumExe = findChromiumExecutable()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-32")
  const packDir = join(scratchRoot, "default-case-pack")
  const tamperDir = join(scratchRoot, "default-case-pack-tamper-check")
  const workspaceDir = join(scratchRoot, "crlm-offline-workspace")
  const reportPath = join(scratchRoot, "ms32-alpha1-offline-report.json")

  rmSync(packDir, { recursive: true, force: true })
  rmSync(tamperDir, { recursive: true, force: true })
  rmSync(workspaceDir, { recursive: true, force: true })
  mkdirSync(scratchRoot, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const shots = {
    workbenchOffline: join(scratchRoot, "chromium-ms32-01-workbench-offline.png"),
    studyOriginsR1: join(scratchRoot, "chromium-ms32-02-study-origin-badges-r1.png"),
    r2Delta3dScene2: join(scratchRoot, "chromium-ms32-03-r2-delta-formal-3d-scene2.png"),
    midJobCancelPreserved: join(scratchRoot, "chromium-ms32-04-mid-job-cancel-preserved.png"),
    postRestartParity: join(scratchRoot, "chromium-ms32-05-post-restart-studio-r2-parity.png"),
    postRestartScene1: join(scratchRoot, "chromium-ms32-06-post-restart-scene1-reopened.png"),
    postRestartScene2: join(scratchRoot, "chromium-ms32-07-post-restart-scene2-reopened.png"),
  }

  let studioServer = null
  let coreService = null
  let browser = null

  const consoleErrors = []
  const pageErrors = []
  const externalRequests = []
  const trace = []
  const record = (step, details) => {
    const entry = { step, at: new Date().toISOString(), ...details }
    trace.push(entry)
    console.log(`[ms32-offline] ${step}: ${JSON.stringify(details)}`)
  }

  try {
    // Verify zero model keys & zero proxy env vars are present
    const remainingForbidden = FORBIDDEN_OFFLINE_ENV_KEYS.filter(
      (k) => process.env[k] !== undefined && process.env[k] !== "",
    )
    assert(remainingForbidden.length === 0, `Offline env still has keys: ${remainingForbidden.join(", ")}`)
    record("offline_env_verified", {
      clearedEnvKeys: FORBIDDEN_OFFLINE_ENV_KEYS,
      modelDependencies: 0,
    })

    // =========================================================================
    // STEP 1: Build & verify default case pack + negative corrupt/wrong-version checks
    // =========================================================================
    const buildCli = await runPackCliJson(
      ["build", "--source", rawCrlmDir, "--out", packDir, "--json"],
      true,
    )
    assert(buildCli.parsed.ok === true, "Default case pack build failed")
    assert(buildCli.parsed.verifiedDicomFiles === 142, `Expected 142 verified DICOM files, got ${buildCli.parsed.verifiedDicomFiles}`)
    assert(buildCli.parsed.ctFileCount === 141, `Expected 141 CT files`)
    assert(buildCli.parsed.segFileCount === 1, `Expected 1 SEG file`)
    assert(buildCli.parsed.verifiedTotalBytes === 87_112_054, `Unexpected total bytes: ${buildCli.parsed.verifiedTotalBytes}`)

    const verifyCli = await runPackCliJson(
      ["verify", "--pack", packDir, "--manifest", DEFAULT_LOCKED_MANIFEST_PATH, "--json"],
      true,
    )
    assert(verifyCli.parsed.ok === true, "Default case pack verify failed")

    // Negative check A: bit-flipped DICOM file rejected with FILE_DIGEST_MISMATCH
    cpSync(packDir, tamperDir, { recursive: true })
    const packManifest = JSON.parse(readFileSync(join(packDir, "pack-manifest.json"), "utf8"))
    const firstCtRel = packManifest.files.ct[0].relativePath
    const tamperedCtPath = join(tamperDir, firstCtRel)
    const origCtBytes = readFileSync(tamperedCtPath)
    const flippedCtBytes = Buffer.from(origCtBytes)
    flippedCtBytes[128] ^= 0xff
    writeFileSync(tamperedCtPath, flippedCtBytes)
    const corruptCheck = await runPackCliJson(
      ["verify", "--pack", tamperDir, "--manifest", DEFAULT_LOCKED_MANIFEST_PATH, "--json"],
      false,
    )
    assert(
      corruptCheck.parsed.ok === false &&
        corruptCheck.parsed.issues.some(
          (i) => i.code === PACK_ERROR_CODES.FILE_DIGEST_MISMATCH && i.relativePath === firstCtRel,
        ),
      `Expected FILE_DIGEST_MISMATCH on tampered CT, got ${JSON.stringify(corruptCheck.parsed.issues)}`,
    )
    writeFileSync(tamperedCtPath, origCtBytes)

    // Negative check B: wrong pack version rejected with PACK_VERSION_MISMATCH
    const tamperManifestPath = join(tamperDir, "pack-manifest.json")
    const origPackManifestText = readFileSync(tamperManifestPath, "utf8")
    const wrongVerManifest = JSON.parse(origPackManifestText)
    wrongVerManifest.packVersion = "9.9.9"
    wrongVerManifest.manifestSchemaVersion = 99
    writeFileSync(tamperManifestPath, JSON.stringify(wrongVerManifest, null, 2), "utf8")
    const wrongVerCheck = await runPackCliJson(
      ["verify", "--pack", tamperDir, "--manifest", DEFAULT_LOCKED_MANIFEST_PATH, "--json"],
      false,
    )
    assert(
      wrongVerCheck.parsed.ok === false &&
        wrongVerCheck.parsed.issues.some((i) => i.code === PACK_ERROR_CODES.PACK_VERSION_MISMATCH),
      `Expected PACK_VERSION_MISMATCH, got ${JSON.stringify(wrongVerCheck.parsed.issues)}`,
    )
    writeFileSync(tamperManifestPath, origPackManifestText, "utf8")

    // Negative check C: missing SEG file rejected with MISSING_PACK_FILE
    const segRel = packManifest.files.seg[0].relativePath
    unlinkSync(join(tamperDir, segRel))
    const missingSegCheck = await runPackCliJson(
      ["verify", "--pack", tamperDir, "--manifest", DEFAULT_LOCKED_MANIFEST_PATH, "--json"],
      false,
    )
    assert(
      missingSegCheck.parsed.ok === false &&
        missingSegCheck.parsed.issues.some(
          (i) => i.code === PACK_ERROR_CODES.MISSING_PACK_FILE && i.relativePath === segRel,
        ),
      `Expected MISSING_PACK_FILE on missing SEG, got ${JSON.stringify(missingSegCheck.parsed.issues)}`,
    )
    rmSync(tamperDir, { recursive: true, force: true })

    record("step1_default_case_pack_build_verify_and_negative_checks", {
      packId: buildCli.parsed.packId,
      packVersion: buildCli.parsed.packVersion,
      verifiedDicomFiles: buildCli.parsed.verifiedDicomFiles,
      verifiedTotalBytes: buildCli.parsed.verifiedTotalBytes,
      aggregateInventorySha256: buildCli.parsed.aggregateInventorySha256,
      negativeChecks: {
        corruptCtCode: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
        wrongVersionCode: PACK_ERROR_CODES.PACK_VERSION_MISMATCH,
        missingSegCode: PACK_ERROR_CODES.MISSING_PACK_FILE,
      },
    })

    // =========================================================================
    // STEP 2: Brand-new workspace -> ingest default pack + Initial Scene 1 + LPS Landmark -> Studio Workbench & Study
    // =========================================================================
    studioServer = await startStaticServer(STUDIO_DIST_DIR, STUDIO_PORT, true)

    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms32-alpha1-offline-verifier",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedImportRoots: [packDir],
      allowedBrowserOrigins: [STUDIO_ORIGIN],
      initialCredentials: buildCoreCredentials(),
    })

    const sdk = createClient({
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })

    await sdk.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      name: "CRLM-CT-1005 离线默认案例 (Alpha 1)",
      idempotencyKey: "ms32-proj-create",
    })
    const proj = sdk.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID })

    const packCtDir = join(packDir, "ct")
    const packSegFile = join(packDir, segRel)
    const initialSceneJson = JSON.parse(
      readFileSync(join(packDir, "initial-display-scene.json"), "utf8"),
    )

    const studyOut = await proj.studies.importFromDirectory({
      directoryPath: packCtDir,
      name: "CRLM-CT-1005",
      idempotencyKey: "ms32-import-ct",
    })
    const segOut = await proj.segmentations.importFromDirectory({
      volume: studyOut.volume,
      path: packSegFile,
      name: "CRLM-CT-1005 参考分割",
      idempotencyKey: "ms32-import-seg",
    })

    const liverSeg =
      segOut.segments.find((s) => s.label.toLowerCase() === "liver") ??
      segOut.segments[0]
    const tumorSeg =
      segOut.segments.find((s) => s.label.toLowerCase().includes("tumor")) ??
      segOut.segments[segOut.segments.length - 1]

    const volRev1Before = await proj.artifacts.getRevision(
      studyOut.volume.id,
      studyOut.volume.revision,
    )
    const segRev1Before = await proj.artifacts.getRevision(
      segOut.segmentation.id,
      segOut.segmentation.revision,
    )
    const segInspect1 = await proj.segmentations.inspect(
      segOut.segmentation.id,
      segOut.segmentation.revision,
    )

    // Save Initial Display Scene (Scene 1) pinned to @1 using pack's initial-display-scene.json
    const segmentAppearance = segOut.segments.map((s) => {
      const match = initialSceneJson.segmentAppearance.find(
        (a) => a.segmentNumber === s.segmentNumber,
      )
      return {
        segmentId: s.segmentId,
        visible: match?.visible ?? true,
        opacity: match?.opacity ?? 0.65,
      }
    })
    const scene1Save = await proj.scenes.save({
      name: initialSceneJson.name,
      description: "随附案例初始显示场景（仅展示状态，独立于医学修订）",
      volumeRef: studyOut.volume,
      segmentationRef: segOut.segmentation,
      meshRefs: [],
      measurementRefs: [],
      draftId: null,
      viewport: {
        layout: initialSceneJson.layout,
        show3DPanel: initialSceneJson.show3DPanel,
        windowWidth: initialSceneJson.windowWidth,
        windowLevel: initialSceneJson.windowLevel,
        crosshairVoxel: initialSceneJson.crosshairVoxel,
        activePlane: "axial",
        selectedSegmentId: tumorSeg.segmentId,
        camera3D: initialSceneJson.camera3D,
        segmentAppearance,
      },
      idempotencyKey: "ms32-initial-scene-1",
    })
    const scene1Ref = scene1Save.scene
    const scene1RefStr = `${scene1Ref.id}@${scene1Ref.revision}`

    // Save verified patient-LPS landmark from pack metadata via annotation.createPoint
    const tumorLandmarkSpec = packManifest.landmarks.find((l) => l.id === "tumor_1_interior")
    assert(tumorLandmarkSpec, "Missing tumor_1_interior landmark in locked manifest")
    const landmarkRes = await proj.annotations.createPoint({
      label: "Tumor_1_Interior_LPS",
      description: tumorLandmarkSpec.description,
      pointLPS: tumorLandmarkSpec.lpsMm,
      frameId: packManifest.regularGrid.spatial.frameId,
      dicomFrameOfReferenceUID: packManifest.regularGrid.spatial.dicomFrameOfReferenceUID,
      referenceArtifact: segOut.segmentation,
      segmentId: tumorSeg.segmentId,
      idempotencyKey: "ms32-landmark-tumor1",
    })
    const landmarkRef = landmarkRes.annotation
    const landmarkRefStr = `${landmarkRef.id}@${landmarkRef.revision}`

    // Confirm saving Initial Scene 1 & LPS Landmark did NOT mutate @1 medical revision or digests
    const segRev1AfterSeed = await proj.artifacts.getRevision(segOut.segmentation.id, 1)
    assert(
      segRev1AfterSeed.contentSha256 === segRev1Before.contentSha256,
      "Initial scene/landmark altered seg@1 digest!",
    )

    record("step2_workspace_ingested_default_pack", {
      volumeRef: studyOut.volume,
      segmentationRef: segOut.segmentation,
      scene1Ref,
      landmarkRef,
      landmarkLPS: tumorLandmarkSpec.lpsMm,
      tumorSegId: tumorSeg.segmentId,
      liverSegId: liverSeg.segmentId,
      seg1LogicalDigest: segInspect1.segmentationLogicalDigestSha256,
    })

    // Launch headless Chromium with strict offline network guard
    browser = await launchHeadlessChromium(chromiumExe)
    const context = await browser.newContext({ viewport: { width: 1520, height: 960 } })
    await attachStrictOfflineGuard(context, externalRequests)
    const page = await context.newPage()
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    page.on("pageerror", (err) => pageErrors.push(err.message))

    // Open Studio Workbench first (brand-new user entry!)
    const workbenchUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}`
    await page.goto(workbenchUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="workbench-view"]', { timeout: 25_000 })
    await page.waitForSelector(`[data-testid="directory-project-row-${PROJECT_ID}"]`, {
      timeout: 20_000,
    })
    await page.screenshot({ path: shots.workbenchOffline, fullPage: true })

    // Select project in Research Directory -> open project detail -> open CRLM-CT-1005 study
    await page.click(`[data-testid="directory-project-row-${PROJECT_ID}"]`)
    await page.waitForSelector('[data-testid="directory-inspect-project-btn"]', {
      timeout: 20_000,
    })
    await page.click('[data-testid="directory-inspect-project-btn"]')
    await page.waitForSelector(`[data-testid="open-study-${studyOut.volume.id}"]`, {
      timeout: 20_000,
    })
    await page.click(`[data-testid="open-study-${studyOut.volume.id}"]`)
    await page.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="canvas-hydration-status"]')
          ?.textContent?.includes("3D MPR 就绪"),
      { timeout: 30_000 },
    )

    // Jump to slice z=87 (Tumor_1 interior) by reopening Initial Scene 1 (which sets z=87, W/L 150/30, Tumor_1!)
    await page.waitForSelector(`[data-testid="scene-reopen-${scene1Ref.id}"]`, { timeout: 20_000 })
    await page.click(`[data-testid="scene-reopen-${scene1Ref.id}"]`)
    await page.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="active-restored-scene-banner"]')
          ?.getAttribute("data-scene-ref") === expectedRef,
      scene1RefStr,
      { timeout: 15_000 },
    )
    // Wait for saved landmark & logical digest to hydrate in Study Inspector
    await page.waitForSelector(`[data-testid="landmark-item-${landmarkRef.id}"]`, {
      timeout: 15_000,
    })
    await page.waitForSelector('[data-testid="inspector-mask-digest"]', { timeout: 15_000 })

    // Verify all 5 explicit content origin badges in Studio UI!
    const originBadgesR1 = await page.evaluate(() => ({
      originalImaging: document.querySelector('[data-testid="origin-tag-original-imaging"]')?.textContent?.trim(),
      referenceSeg: document.querySelector('[data-testid="origin-tag-reference-segmentation"]')?.textContent?.trim(),
      initialScene: document.querySelector('[data-testid="origin-tag-initial-scene"]')?.textContent?.trim(),
      manualEdit: document.querySelector('[data-testid="origin-tag-manual-edit"]')?.textContent?.trim(),
      manualEditHas: document.querySelector('[data-testid="origin-tag-manual-edit"]')?.getAttribute("data-has-manual-edit"),
      prediction: document.querySelector('[data-testid="origin-tag-prediction"]')?.textContent?.trim(),
      predictionStatus: document.querySelector('[data-testid="origin-tag-prediction"]')?.getAttribute("data-prediction-status"),
    }))
    assert(originBadgesR1.originalImaging?.includes("原始影像"), `Missing 原始影像 badge: ${JSON.stringify(originBadgesR1)}`)
    assert(originBadgesR1.referenceSeg?.includes("参考分割") && originBadgesR1.referenceSeg?.includes("@1"), `Missing 参考分割 @1 badge: ${JSON.stringify(originBadgesR1)}`)
    assert(originBadgesR1.initialScene?.includes("初始场景"), `Missing 初始场景 badge: ${JSON.stringify(originBadgesR1)}`)
    assert(originBadgesR1.manualEdit?.includes("人工草稿") && originBadgesR1.manualEditHas === "false", `Unexpected initial manual edit badge: ${JSON.stringify(originBadgesR1)}`)
    assert(originBadgesR1.prediction?.includes("无模型预测") && originBadgesR1.predictionStatus === "none", `Missing 无模型预测 badge: ${JSON.stringify(originBadgesR1)}`)

    await page.screenshot({ path: shots.studyOriginsR1, fullPage: true })
    record("step2_studio_workbench_and_origin_badges_verified", {
      originBadgesR1,
      externalRequestsSoFar: externalRequests.length,
    })

    // =========================================================================
    // STEP 3: Create personal draft -> @1 baseline volume -> brush edit Tumor_1 (@1 -> @2) ->
    //         @2 volume & exact delta parity -> @2 formal 3D VTK surface -> save Scene 2
    // =========================================================================
    await page.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)

    // Compute @1 baseline volume first
    await page.click('[data-testid="spatial-compute-volume-btn"]')
    await page.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="spatial-volume-card"]')
          ?.getAttribute("data-source-ref") === expectedRef,
      `${segOut.segmentation.id}@1`,
      { timeout: 30_000 },
    )
    const r1MeasRef = await page.getAttribute('[data-testid="spatial-volume-card"]', "data-measurement-ref")

    // Create personal draft directly in Studio UI
    await page.click('[data-testid="study-create-draft-btn"]')
    await page.waitForSelector('[data-testid="study-drafts-list"] button', { timeout: 20_000 })

    // Switch to Brush (auto-enters Single-Slice Refine on z=87) and paint on Tumor_1 (@1 -> @2)
    await page.keyboard.press("b")
    await page.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })
    const p0 = await mapImagePixelToPageCoords(page, "axial", 140, 175)
    const p1 = await mapImagePixelToPageCoords(page, "axial", 158, 175)
    await page.mouse.move(p0.clientX, p0.clientY)
    await page.mouse.down()
    await page.mouse.move((p0.clientX + p1.clientX) / 2, p0.clientY, { steps: 3 })
    await page.mouse.move(p1.clientX, p1.clientY, { steps: 3 })
    await page.mouse.up()

    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="status-commit-badge"]')
          ?.getAttribute("data-commit-state") === "saved" &&
        document
          .querySelector('[data-testid="status-current-revision"]')
          ?.textContent?.includes("@2"),
      { timeout: 25_000 },
    )

    // Return to MPR and confirm manual-edit origin tag updated to @2 while reference stays @1
    await page.click('[data-testid="mode-mpr-btn"]')
    await page.waitForSelector('[data-testid="mpr-3plane-grid"]', { timeout: 5_000 })
    const manualBadgeR2 = await page.evaluate(() => ({
      text: document.querySelector('[data-testid="origin-tag-manual-edit"]')?.textContent?.trim(),
      hasEdit: document.querySelector('[data-testid="origin-tag-manual-edit"]')?.getAttribute("data-has-manual-edit"),
      refText: document.querySelector('[data-testid="origin-tag-reference-segmentation"]')?.textContent?.trim(),
      volHistorical: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-historical"),
    }))
    assert(manualBadgeR2.hasEdit === "true" && manualBadgeR2.text?.includes("@2"), `Expected @2 manual edit badge: ${JSON.stringify(manualBadgeR2)}`)
    assert(manualBadgeR2.refText?.includes("@1"), `Reference segmentation badge should remain @1: ${JSON.stringify(manualBadgeR2)}`)
    assert(manualBadgeR2.volHistorical === "true", `@1 volume must be marked historical after edit`)

    // Compute @2 volume and verify exact before/after delta parity!
    await page.click('[data-testid="spatial-compute-volume-btn"]')
    await page.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="spatial-volume-card"]')
          ?.getAttribute("data-source-ref") === expectedRef &&
        document.querySelector('[data-testid="spatial-volume-delta-card"]') !== null,
      `${segOut.segmentation.id}@2`,
      { timeout: 30_000 },
    )
    const r2MeasRefStr = await page.getAttribute('[data-testid="spatial-volume-card"]', "data-measurement-ref")
    assert(r2MeasRefStr && r2MeasRefStr !== r1MeasRef, `Expected distinct @2 measurement ref, got ${r2MeasRefStr}`)

    // Reconstruct @2 formal 3D VTK surface
    await page.click('[data-testid="spatial-reconstruct-btn"]')
    await page.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="surface-3d-panel"]')
          ?.getAttribute("data-mesh-source-ref") === expectedRef &&
        document
          .querySelector('[data-testid="surface-3d-panel"]')
          ?.getAttribute("data-mesh-historical") === "false" &&
        Number(
          document
            .querySelector('[data-testid="surface-3d-panel"]')
            ?.getAttribute("data-rendered-surfaces") ?? "0",
        ) >= 1,
      `${segOut.segmentation.id}@2`,
      { timeout: 60_000 },
    )
    await page.waitForTimeout(300)
    const r2MeshRefStr = await page.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-ref")
    assert(r2MeshRefStr && r2MeshRefStr.includes("@1"), `Expected formal mesh ref, got ${r2MeshRefStr}`)
    const preRestartWebglPixels = await sampleWebglNonBackgroundPixels(page)
    assert(
      preRestartWebglPixels.ok && preRestartWebglPixels.nonBgCount > 50,
      `Expected non-blank WebGL2 formal 3D pixels, got ${JSON.stringify(preRestartWebglPixels)}`,
    )

    // Configure distinct Scene 2 (Refine + W/L Abdomen 400/40 + Liver hidden + lateral 3D camera, pinned @2) & Save!
    await page.click('[data-testid="mode-refine-btn"]')
    await page.click('[data-testid="wl-preset-abdomen"]')
    await page.click(`[data-testid="segment-vis-${liverSeg.segmentId}"]`)
    await page.click('[data-testid="camera3d-preset-lateral"]')
    await page.fill('[data-testid="scene-name-input"]', "场景 2 · 离线人工精修 (@2)")
    await page.click('[data-testid="scene-save-btn"]')
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="scene-item-"]').length >= 2,
      { timeout: 15_000 },
    )
    const scene2RefStr = await page.getAttribute(
      '[data-testid="study-workspace-view"]',
      "data-active-scene-ref",
    )
    assert(scene2RefStr && scene2RefStr !== scene1RefStr, `Expected distinct Scene 2 ref, got ${scene2RefStr}`)

    await page.screenshot({ path: shots.r2Delta3dScene2, fullPage: true })
    record("step3_draft_edit_volume_delta_formal_3d_scene2_verified", {
      r1MeasRef,
      r2MeasRef: r2MeasRefStr,
      r2MeshRef: r2MeshRefStr,
      scene1Ref: scene1RefStr,
      scene2Ref: scene2RefStr,
      preRestartWebglPixels,
    })

    // =========================================================================
    // STEP 4: Start another formal reconstruct and cancel mid-job (jobs.cancel)
    //         -> cancelled terminal state, prior @2 surface & measurement preserved,
    //            AND 0 unpublished intermediate artifacts visible!
    // =========================================================================
    const meshCountBeforeCancel = (await proj.artifacts.list({ kind: "mesh", limit: 100 })).items.length
    const totalArtifactsBeforeCancel = (await proj.artifacts.list({ limit: 200 })).items.length

    await page.selectOption('[data-testid="spatial-smoothing-select"]', "10")
    await page.click('[data-testid="spatial-reconstruct-btn"]')
    await page.waitForSelector('[data-testid="spatial-cancel-job-btn"]', { timeout: 15_000 })

    const activeJobTestId = await page.getAttribute('[data-testid^="spatial-job-"]', "data-testid")
    const cancelledJobId = activeJobTestId ? activeJobTestId.replace(/^spatial-job-/, "") : null
    assert(cancelledJobId, `Could not capture active reconstruct jobId before cancel`)

    await page.click('[data-testid="spatial-cancel-job-btn"]')
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="spatial-active-jobs"]') === null &&
        document.querySelector('[data-testid="spatial-notice-banner"]')?.getAttribute("data-notice-code") === "CANCELLED",
      { timeout: 30_000 },
    )

    // Verify terminal job state === "cancelled" via Core API
    const cancelledJobRecord = await sdk.getJob(cancelledJobId, { workspaceId: WORKSPACE_ID })
    assert(
      cancelledJobRecord.status === "cancelled",
      `Expected cancelled terminal state for ${cancelledJobId}, got ${cancelledJobRecord.status}`,
    )

    // Verify prior @2 formal surface & @2 volume remain readable and active
    const afterCancelState = await page.evaluate(() => ({
      meshRef: document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-ref"),
      meshSourceRef: document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-source-ref"),
      volRef: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-measurement-ref"),
      volSourceRef: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-source-ref"),
    }))
    assert(afterCancelState.meshRef === r2MeshRefStr, `Mid-job cancel altered active mesh: ${afterCancelState.meshRef}`)
    assert(afterCancelState.volRef === r2MeasRefStr, `Mid-job cancel altered active measurement: ${afterCancelState.volRef}`)

    // Verify 0 unpublished intermediate artifacts exist!
    const meshCountAfterCancel = (await proj.artifacts.list({ kind: "mesh", limit: 100 })).items.length
    const totalArtifactsAfterCancel = (await proj.artifacts.list({ limit: 200 })).items.length
    assert(
      meshCountAfterCancel === meshCountBeforeCancel,
      `Cancelled reconstruct published an intermediate mesh! before=${meshCountBeforeCancel} after=${meshCountAfterCancel}`,
    )
    assert(
      totalArtifactsAfterCancel === totalArtifactsBeforeCancel,
      `Cancelled reconstruct leaked an artifact! before=${totalArtifactsBeforeCancel} after=${totalArtifactsAfterCancel}`,
    )
    await page.selectOption('[data-testid="spatial-smoothing-select"]', "0")

    await page.screenshot({ path: shots.midJobCancelPreserved, fullPage: true })
    record("step4_mid_job_cancel_and_zero_intermediate_artifacts_verified", {
      cancelledJobId,
      cancelledJobStatus: cancelledJobRecord.status,
      preservedMeshRef: afterCancelState.meshRef,
      preservedMeasurementRef: afterCancelState.volRef,
      meshCountBeforeCancel,
      meshCountAfterCancel,
      totalArtifactsBeforeCancel,
      totalArtifactsAfterCancel,
      unpublishedIntermediateArtifacts: totalArtifactsAfterCancel - totalArtifactsBeforeCancel,
    })

    // Snapshot pre-restart ground truth from Core before full shutdown
    const preRestartSeg2 = await proj.segmentations.inspect(segOut.segmentation.id, 2)
    const preRestartTumor2 = preRestartSeg2.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const preRestartDiff = await proj.history.diff({
      from: { id: segOut.segmentation.id, revision: 1 },
      to: { id: segOut.segmentation.id, revision: 2 },
    })
    const preRestartTumorDiff = preRestartDiff.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const [r2MeshId, r2MeshRevRaw] = r2MeshRefStr.split("@")
    const r2MeshRefObj = { id: r2MeshId, revision: Number(r2MeshRevRaw) }
    const [r2MeasId, r2MeasRevRaw] = r2MeasRefStr.split("@")
    const r2MeasRefObj = { id: r2MeasId, revision: Number(r2MeasRevRaw) }
    const [scene2Id, scene2RevRaw] = scene2RefStr.split("@")
    const scene2RefObj = { id: scene2Id, revision: Number(scene2RevRaw) }
    const preRestartMesh2 = await proj.spatial.inspectMesh(r2MeshRefObj)

    // =========================================================================
    // STEP 5: Close browser AND stop Core server completely -> verify port down ->
    //         restart Core server offline -> verify exact 3-entry parity (CLI + SDK + Web Studio)!
    // =========================================================================
    assert(externalRequests.length === 0, `Pre-restart Chromium made external requests: ${JSON.stringify(externalRequests)}`)

    const oldCoreBaseUrl = coreService.baseUrl
    await browser.close()
    browser = null
    await coreService.stop()
    coreService = null

    // Confirm Core server is genuinely down before restart
    let coreDownVerified = false
    try {
      await fetch(`${oldCoreBaseUrl}/v1/health`, { signal: AbortSignal.timeout(1500) })
    } catch {
      coreDownVerified = true
    }
    assert(coreDownVerified, "Core server still responded after stop()!")

    // Restart Core server completely offline on the SAME workspaceDir
    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms32-alpha1-offline-restarted",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedImportRoots: [packDir],
      allowedBrowserOrigins: [STUDIO_ORIGIN],
      initialCredentials: buildCoreCredentials(),
    })

    const restartedHealthRes = await fetch(`${coreService.baseUrl}/v1/health`)
    assert(restartedHealthRes.ok, "Restarted Core health check failed")
    record("step5_full_shutdown_and_offline_restart_complete", {
      coreDownVerified,
      restartedHealthOk: restartedHealthRes.ok,
      baseUrl: coreService.baseUrl,
    })

    // --- Entrypoint 1: CLI (fresh process, completely offline env) ---
    const cliEnv = {
      MS_SERVICE_URL: coreService.baseUrl,
      MS_TOKEN: CLI_TOKEN,
      MS_WORKSPACE_ID: WORKSPACE_ID,
      MS_PROJECT_ID: PROJECT_ID,
    }
    const cliSeg2 = await runMedicalCliJson(
      ["segmentation", "inspect", "--segmentation", `${segOut.segmentation.id}@2`, "--json"],
      cliEnv,
    )
    const cliDiff = await runMedicalCliJson(
      ["history", "diff", "--artifact", segOut.segmentation.id, "--from", "1", "--to", "2", "--json"],
      cliEnv,
    )
    const cliMeas2 = await runMedicalCliJson(
      ["artifacts", "get", r2MeasRefStr, "--json"],
      cliEnv,
    )
    const cliLandmark = await runMedicalCliJson(
      ["artifacts", "get", landmarkRefStr, "--json"],
      cliEnv,
    )
    const cliMesh2 = await runMedicalCliJson(
      ["spatial", "inspect-mesh", "--mesh", r2MeshRefStr, "--json"],
      cliEnv,
    )
    const cliScene1 = await runMedicalCliJson(
      ["scene", "inspect", "--scene", scene1RefStr, "--json"],
      cliEnv,
    )
    const cliScene2 = await runMedicalCliJson(
      ["scene", "inspect", "--scene", scene2RefStr, "--json"],
      cliEnv,
    )
    const cliCancelledJob = await runMedicalCliJson(
      ["jobs", "status", cancelledJobId, "--json"],
      cliEnv,
    )
    assert(cliCancelledJob.ok === true && cliCancelledJob.data.status === "cancelled", "CLI cancelled job check failed after restart")

    // --- Entrypoint 2: TypeScript SDK (fresh client instance after restart) ---
    const sdkAfter = createClient({
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })
    const projAfter = sdkAfter.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID })

    const sdkSeg2 = await projAfter.segmentations.inspect(segOut.segmentation.id, 2)
    const sdkDiff = await projAfter.history.diff({
      from: { id: segOut.segmentation.id, revision: 1 },
      to: { id: segOut.segmentation.id, revision: 2 },
    })
    const sdkMeas2 = await projAfter.artifacts.getRevision(r2MeasRefObj.id, r2MeasRefObj.revision)
    const sdkLandmark = await projAfter.artifacts.getRevision(landmarkRef.id, landmarkRef.revision)
    const sdkMesh2 = await projAfter.spatial.inspectMesh(r2MeshRefObj)
    const sdkScene1 = await projAfter.scenes.inspect(scene1Ref)
    const sdkScene2 = await projAfter.scenes.inspect(scene2RefObj)
    const sdkMeshesAfterRestart = await projAfter.artifacts.list({ kind: "mesh", limit: 100 })
    assert(
      sdkMeshesAfterRestart.items.length === meshCountBeforeCancel,
      `Mesh count drifted after restart: expected ${meshCountBeforeCancel}, got ${sdkMeshesAfterRestart.items.length}`,
    )

    // --- Entrypoint 3: Web Studio (fresh Chromium process + fresh browser context, strict offline guard!) ---
    browser = await launchHeadlessChromium(chromiumExe)
    const postContext = await browser.newContext({ viewport: { width: 1520, height: 960 } })
    await attachStrictOfflineGuard(postContext, externalRequests)
    const postPage = await postContext.newPage()
    postPage.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    postPage.on("pageerror", (err) => pageErrors.push(err.message))

    const postRestartUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_ID)}&volumeId=${encodeURIComponent(studyOut.volume.id)}&sliceIndex=${TARGET_SLICE_Z}`
    await postPage.goto(postRestartUrl, { waitUntil: "networkidle" })
    await postPage.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await postPage.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="canvas-hydration-status"]')
          ?.textContent?.includes("3D MPR 就绪"),
      { timeout: 30_000 },
    )

    // Select Tumor_1 and wait for full persisted hydration of @2 digest, volume, delta, formal 3D surface, landmark, and scenes!
    await postPage.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await postPage.waitForFunction(
      ({ expectedSegRef, expectedMeshRef, expectedLmId }) => {
        const digestEl = document.querySelector('[data-testid="inspector-mask-digest"]')
        const volEl = document.querySelector('[data-testid="spatial-volume-card"]')
        const deltaEl = document.querySelector('[data-testid="spatial-volume-delta-card"]')
        const panelEl = document.querySelector('[data-testid="surface-3d-panel"]')
        const lmEl = document.querySelector(`[data-testid="landmark-item-${expectedLmId}"]`)
        const scenesCount = document.querySelectorAll('[data-testid^="scene-item-"]').length
        return (
          Boolean(digestEl?.getAttribute("data-seg-logical-digest")) &&
          Boolean(digestEl?.getAttribute("data-segment-mask-digest")) &&
          volEl?.getAttribute("data-source-ref") === expectedSegRef &&
          deltaEl?.getAttribute("data-parity-ok") === "true" &&
          panelEl?.getAttribute("data-mesh-ref") === expectedMeshRef &&
          Number(panelEl?.getAttribute("data-rendered-surfaces") ?? "0") >= 1 &&
          lmEl !== null &&
          scenesCount >= 2
        )
      },
      {
        expectedSegRef: `${segOut.segmentation.id}@2`,
        expectedMeshRef: r2MeshRefStr,
        expectedLmId: landmarkRef.id,
      },
      { timeout: 45_000 },
    )
    await postPage.waitForTimeout(300)

    const postRestartWebglPixels = await sampleWebglNonBackgroundPixels(postPage)
    assert(
      postRestartWebglPixels.ok && postRestartWebglPixels.nonBgCount > 50,
      `Expected non-blank post-restart WebGL2 formal 3D pixels, got ${JSON.stringify(postRestartWebglPixels)}`,
    )

    const webStudioState = await postPage.evaluate((lmId) => {
      const digestEl = document.querySelector('[data-testid="inspector-mask-digest"]')
      const volEl = document.querySelector('[data-testid="spatial-volume-card"]')
      const deltaEl = document.querySelector('[data-testid="spatial-volume-delta-card"]')
      const panelEl = document.querySelector('[data-testid="surface-3d-panel"]')
      const lmEl = document.querySelector(`[data-testid="landmark-item-${lmId}"]`)
      return {
        currentRevisionText: document.querySelector('[data-testid="status-current-revision"]')?.textContent?.trim(),
        segLogicalDigest: digestEl?.getAttribute("data-seg-logical-digest"),
        tumorMaskDigest: digestEl?.getAttribute("data-segment-mask-digest"),
        volumeSourceRef: volEl?.getAttribute("data-source-ref"),
        volumeMeasRef: volEl?.getAttribute("data-measurement-ref"),
        volumeAuditBasis: document.querySelector('[data-testid="volume-audit-basis"]')?.textContent?.trim(),
        volumeVoxelsText: document.querySelector('[data-testid="volume-voxel-count"]')?.textContent?.trim(),
        volumeMm3Text: document.querySelector('[data-testid="volume-value-mm3"]')?.textContent?.trim(),
        volumeMlText: document.querySelector('[data-testid="volume-value-ml"]')?.textContent?.trim(),
        deltaFromRef: deltaEl?.getAttribute("data-from-ref"),
        deltaToRef: deltaEl?.getAttribute("data-to-ref"),
        deltaParityOk: deltaEl?.getAttribute("data-parity-ok"),
        deltaAddedText: document.querySelector('[data-testid="delta-added-voxels"]')?.textContent?.trim(),
        deltaRemovedText: document.querySelector('[data-testid="delta-removed-voxels"]')?.textContent?.trim(),
        deltaNetText: document.querySelector('[data-testid="delta-net-voxels"]')?.textContent?.trim(),
        deltaMm3Text: document.querySelector('[data-testid="delta-volume-mm3"]')?.textContent?.trim(),
        meshRef: panelEl?.getAttribute("data-mesh-ref"),
        meshSourceRef: panelEl?.getAttribute("data-mesh-source-ref"),
        meshRole: panelEl?.getAttribute("data-mesh-role"),
        meshTriangles: Number(panelEl?.getAttribute("data-mesh-triangles") ?? "0"),
        meshSourceMaskVolumeMm3: Number(panelEl?.getAttribute("data-mesh-source-mask-volume-mm3") ?? "0"),
        meshHistorical: panelEl?.getAttribute("data-mesh-historical"),
        landmarkRef: lmEl?.getAttribute("data-landmark-ref"),
        landmarkLabel: lmEl?.getAttribute("data-landmark-label"),
        landmarkPointLpsRaw: lmEl?.getAttribute("data-point-lps"),
      }
    }, landmarkRef.id)

    await postPage.screenshot({ path: shots.postRestartParity, fullPage: true })

    // Reopen Scene 1 & Scene 2 in fresh post-restart Chromium and verify medicalDigestUnchanged === true
    await postPage.click(`[data-testid="scene-reopen-${scene1Ref.id}"]`)
    await postPage.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="active-restored-scene-banner"]')
          ?.getAttribute("data-scene-ref") === expectedRef,
      scene1RefStr,
      { timeout: 15_000 },
    )
    await postPage.waitForTimeout(250)
    const webScene1Restored = await postPage.evaluate((liverId) => ({
      layout: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      displayedSegRef: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-displayed-seg-ref"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      digestUnchanged: document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-digest-unchanged"),
    }), liverSeg.segmentId)
    await postPage.screenshot({ path: shots.postRestartScene1, fullPage: true })

    await postPage.click(`[data-testid="scene-reopen-${scene2Id}"]`)
    await postPage.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="active-restored-scene-banner"]')
          ?.getAttribute("data-scene-ref") === expectedRef,
      scene2RefStr,
      { timeout: 15_000 },
    )
    await postPage.waitForTimeout(250)
    const webScene2Restored = await postPage.evaluate((liverId) => ({
      layout: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      displayedSegRef: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-displayed-seg-ref"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      digestUnchanged: document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-digest-unchanged"),
    }), liverSeg.segmentId)
    await postPage.screenshot({ path: shots.postRestartScene2, fullPage: true })

    // =========================================================================
    // ITEM-BY-ITEM EXACT 3-ENTRY PARITY ASSERTIONS (Pre-Restart == CLI == SDK == Web Studio)
    // =========================================================================
    const cliTumor2 = cliSeg2.data.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const sdkTumor2 = sdkSeg2.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const cliTumorDiff = cliDiff.data.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const sdkTumorDiff = sdkDiff.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const cliMeas2Seg = cliMeas2.data.payload.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const sdkMeas2Seg = sdkMeas2.payload.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const webVoxelsParsed = Number(webStudioState.volumeVoxelsText.replace(/[^\d]/g, ""))
    const webDeltaNetParsed = Number(webStudioState.deltaNetText.replace(/[^\d+-]/g, ""))
    const webDeltaMm3Parsed = Number.parseFloat(webStudioState.deltaMm3Text.replace(/[^\d.+-]/g, ""))
    const webLandmarkLps = webStudioState.landmarkPointLpsRaw.split(",").map(Number)

    // 1. Pinned segmentation logical digest & segment mask SHA-256
    assert(
      preRestartSeg2.segmentationLogicalDigestSha256 === cliSeg2.data.segmentationLogicalDigestSha256 &&
        cliSeg2.data.segmentationLogicalDigestSha256 === sdkSeg2.segmentationLogicalDigestSha256 &&
        sdkSeg2.segmentationLogicalDigestSha256 === webStudioState.segLogicalDigest,
      `segmentationLogicalDigestSha256 mismatch across 3 entrypoints!`,
    )
    assert(
      preRestartTumor2.logicalMaskSha256 === cliTumor2.logicalMaskSha256 &&
        cliTumor2.logicalMaskSha256 === sdkTumor2.logicalMaskSha256 &&
        sdkTumor2.logicalMaskSha256 === webStudioState.tumorMaskDigest,
      `Tumor_1 logicalMaskSha256 mismatch across 3 entrypoints!`,
    )

    // 2. Voxel counts & net delta voxels
    assert(
      preRestartTumor2.voxelCount === cliTumor2.voxelCount &&
        cliTumor2.voxelCount === sdkTumor2.voxelCount &&
        sdkTumor2.voxelCount === cliMeas2Seg.voxelCount &&
        sdkMeas2Seg.voxelCount === webVoxelsParsed,
      `Tumor_1 @2 voxelCount mismatch across 3 entrypoints!`,
    )
    assert(
      preRestartTumorDiff.netDeltaVoxels === cliTumorDiff.netDeltaVoxels &&
        cliTumorDiff.netDeltaVoxels === sdkTumorDiff.netDeltaVoxels &&
        sdkTumorDiff.netDeltaVoxels === webDeltaNetParsed &&
        webDeltaNetParsed !== 0,
      `Tumor_1 netDeltaVoxels mismatch across 3 entrypoints!`,
    )

    // 3. Net volume delta == netDeltaVoxels * voxelVolumeMm3 (independently cross-checked against locked regularGrid)
    const voxelVolumeMm3 = sdkMeas2Seg.voxelVolumeMm3
    assert(
      Math.abs(voxelVolumeMm3 - cliMeas2Seg.voxelVolumeMm3) <= 1e-9 &&
        Math.abs(voxelVolumeMm3 - packManifest.regularGrid.voxelVolumeMm3) <= 1e-6,
      `voxelVolumeMm3 mismatch: sdk=${voxelVolumeMm3}, cli=${cliMeas2Seg.voxelVolumeMm3}, pack=${packManifest.regularGrid.voxelVolumeMm3}`,
    )
    const exactFormulaDeltaMm3 = sdkTumorDiff.netDeltaVoxels * voxelVolumeMm3
    assert(
      Number.isFinite(exactFormulaDeltaMm3) &&
        Math.abs(cliTumorDiff.volumeDeltaMm3 - exactFormulaDeltaMm3) <= 1e-4 &&
        Math.abs(sdkTumorDiff.volumeDeltaMm3 - exactFormulaDeltaMm3) <= 1e-4 &&
        Math.abs(webDeltaMm3Parsed - exactFormulaDeltaMm3) <= 0.01 &&
        webStudioState.deltaParityOk === "true",
      `Volume delta formula parity mismatch: exact=${exactFormulaDeltaMm3}, cli=${cliTumorDiff.volumeDeltaMm3}, sdk=${sdkTumorDiff.volumeDeltaMm3}, web=${webDeltaMm3Parsed}`,
    )

    // 4. Saved LPS landmark coordinates
    const cliLps = cliLandmark.data.payload.pointLPS
    const sdkLps = sdkLandmark.payload.pointLPS
    for (let i = 0; i < 3; i++) {
      assert(
        Math.abs(cliLps[i] - tumorLandmarkSpec.lpsMm[i]) <= 1e-6 &&
          Math.abs(sdkLps[i] - tumorLandmarkSpec.lpsMm[i]) <= 1e-6 &&
          Math.abs(webLandmarkLps[i] - tumorLandmarkSpec.lpsMm[i]) <= 1e-6,
        `LPS landmark axis ${i} mismatch across 3 entrypoints!`,
      )
    }

    // 5. Formal 3D surface provenance (meshId@1, sourceSegmentation@2, triangleCount, sourceMaskVolumeMm3, meshRole="formal")
    assert(
      preRestartMesh2.mesh.id === cliMesh2.data.mesh.id &&
        cliMesh2.data.mesh.id === sdkMesh2.mesh.id &&
        `${sdkMesh2.mesh.id}@${sdkMesh2.mesh.revision}` === webStudioState.meshRef &&
        cliMesh2.data.sourceSegmentation.revision === 2 &&
        sdkMesh2.sourceSegmentation.revision === 2 &&
        webStudioState.meshSourceRef === `${segOut.segmentation.id}@2` &&
        cliMesh2.data.meshRole === "formal" &&
        sdkMesh2.meshRole === "formal" &&
        webStudioState.meshRole === "formal" &&
        preRestartMesh2.triangleCount === cliMesh2.data.triangleCount &&
        cliMesh2.data.triangleCount === sdkMesh2.triangleCount &&
        sdkMesh2.triangleCount === webStudioState.meshTriangles &&
        Math.abs(cliMesh2.data.sourceMaskVolumeMm3 - sdkMesh2.sourceMaskVolumeMm3) <= 1e-6 &&
        Math.abs(sdkMesh2.sourceMaskVolumeMm3 - webStudioState.meshSourceMaskVolumeMm3) <= 1e-6,
      `Formal 3D surface provenance mismatch across 3 entrypoints!`,
    )

    // 6. Saved scenes medicalDigestUnchanged === true across CLI, SDK, Web Studio
    assert(
      cliScene1.data.medicalDigestUnchanged === true &&
        sdkScene1.medicalDigestUnchanged === true &&
        webScene1Restored.digestUnchanged === "true" &&
        cliScene2.data.medicalDigestUnchanged === true &&
        sdkScene2.medicalDigestUnchanged === true &&
        webScene2Restored.digestUnchanged === "true" &&
        webScene1Restored.layout === "mpr" &&
        webScene2Restored.layout === "refine" &&
        webScene1Restored.liverVisible === "true" &&
        webScene2Restored.liverVisible === "false",
      `Saved scenes parity check failed after restart!`,
    )

    // 7. Original volume & seg@1 digests still 100% immutable after full workflow + restart
    const volRev1Final = await projAfter.artifacts.getRevision(studyOut.volume.id, 1)
    const segRev1Final = await projAfter.artifacts.getRevision(segOut.segmentation.id, 1)
    assert(volRev1Final.contentSha256 === volRev1Before.contentSha256, "Original CT volume digest mutated!")
    assert(segRev1Final.contentSha256 === segRev1Before.contentSha256, "Reference seg@1 digest mutated!")

    // 8. Strict offline + cleanliness assertions
    assert(
      externalRequests.length === 0,
      `Chromium attempted external outbound network requests: ${JSON.stringify(externalRequests)}`,
    )
    assert(consoleErrors.length === 0, `Browser console errors: ${consoleErrors.join(" | ")}`)
    assert(pageErrors.length === 0, `Browser page errors: ${pageErrors.join(" | ")}`)

    const parityMatrix = {
      pinnedSegmentationRef: `${segOut.segmentation.id}@2`,
      segmentationLogicalDigestSha256: {
        preRestart: preRestartSeg2.segmentationLogicalDigestSha256,
        cli: cliSeg2.data.segmentationLogicalDigestSha256,
        sdk: sdkSeg2.segmentationLogicalDigestSha256,
        webStudio: webStudioState.segLogicalDigest,
        exactMatch: true,
      },
      tumorLogicalMaskSha256: {
        preRestart: preRestartTumor2.logicalMaskSha256,
        cli: cliTumor2.logicalMaskSha256,
        sdk: sdkTumor2.logicalMaskSha256,
        webStudio: webStudioState.tumorMaskDigest,
        exactMatch: true,
      },
      voxelCounts: {
        baselineR1: preRestartTumorDiff.voxelCountBefore,
        editedR2: {
          cli: cliTumor2.voxelCount,
          sdk: sdkTumor2.voxelCount,
          webStudio: webVoxelsParsed,
        },
        addedVoxels: sdkTumorDiff.addedVoxels,
        removedVoxels: sdkTumorDiff.removedVoxels,
        netDeltaVoxels: {
          cli: cliTumorDiff.netDeltaVoxels,
          sdk: sdkTumorDiff.netDeltaVoxels,
          webStudio: webDeltaNetParsed,
        },
        exactMatch: true,
      },
      volumeAndDeltaMm3: {
        voxelVolumeMm3,
        exactFormulaNetDeltaTimesVoxelVolMm3: exactFormulaDeltaMm3,
        cliDeltaMm3: cliTumorDiff.volumeDeltaMm3,
        sdkDeltaMm3: sdkTumorDiff.volumeDeltaMm3,
        webStudioDeltaMm3: webDeltaMm3Parsed,
        r2VolumeMm3: sdkMeas2Seg.volumeMm3,
        r2VolumeMl: sdkMeas2Seg.volumeMl,
        residualMm3: Math.abs(sdkTumorDiff.volumeDeltaMm3 - exactFormulaDeltaMm3),
        exactMatch: true,
      },
      savedLpsLandmark: {
        ref: landmarkRefStr,
        label: "Tumor_1_Interior_LPS",
        frameId: sdkLandmark.payload.frameId,
        cliPointLPS: cliLps,
        sdkPointLPS: sdkLps,
        webStudioPointLPS: webLandmarkLps,
        exactMatch: true,
      },
      formal3DSurface: {
        meshRef: {
          cli: `${cliMesh2.data.mesh.id}@${cliMesh2.data.mesh.revision}`,
          sdk: `${sdkMesh2.mesh.id}@${sdkMesh2.mesh.revision}`,
          webStudio: webStudioState.meshRef,
        },
        sourceSegmentation: {
          cli: `${cliMesh2.data.sourceSegmentation.id}@${cliMesh2.data.sourceSegmentation.revision}`,
          sdk: `${sdkMesh2.sourceSegmentation.id}@${sdkMesh2.sourceSegmentation.revision}`,
          webStudio: webStudioState.meshSourceRef,
        },
        meshRole: {
          cli: cliMesh2.data.meshRole,
          sdk: sdkMesh2.meshRole,
          webStudio: webStudioState.meshRole,
        },
        triangleCount: {
          cli: cliMesh2.data.triangleCount,
          sdk: sdkMesh2.triangleCount,
          webStudio: webStudioState.meshTriangles,
        },
        sourceMaskVolumeMm3: {
          cli: cliMesh2.data.sourceMaskVolumeMm3,
          sdk: sdkMesh2.sourceMaskVolumeMm3,
          webStudio: webStudioState.meshSourceMaskVolumeMm3,
        },
        postRestartWebglNonBgPixels: postRestartWebglPixels.nonBgCount,
        exactMatch: true,
      },
      savedScenes: {
        scene1: {
          ref: scene1RefStr,
          cliMedicalDigestUnchanged: cliScene1.data.medicalDigestUnchanged,
          sdkMedicalDigestUnchanged: sdkScene1.medicalDigestUnchanged,
          webRestored: webScene1Restored,
        },
        scene2: {
          ref: scene2RefStr,
          cliMedicalDigestUnchanged: cliScene2.data.medicalDigestUnchanged,
          sdkMedicalDigestUnchanged: sdkScene2.medicalDigestUnchanged,
          webRestored: webScene2Restored,
        },
        exactMatch: true,
      },
    }

    record("step5_three_entry_offline_restart_parity_verified", parityMatrix)

    const report = {
      ok: true,
      ticket: "MS-32",
      issueRef: "#34 (UI-01.b)",
      dataset: "TCIA CRLM-CT-1005 (CC BY 4.0, DOI 10.7937/QXK2-QG03)",
      offlineGuarantees: {
        clearedEnvKeys: FORBIDDEN_OFFLINE_ENV_KEYS,
        externalBrowserRequests: externalRequests.length,
        modelApiCalls: 0,
      },
      parityMatrix,
      trace,
      screenshots: Object.keys(shots),
      consoleErrors,
      pageErrors,
    }
    assert(!hasLeakedPathInJson(report), "MS-32 final JSON report leaked a local host filesystem path!")
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log("[ms32-offline] ALL CHECKS PASSED! Report written to .scratch/ms-32/ms32-alpha1-offline-report.json")
  } finally {
    if (prevStepDelay === undefined) {
      delete process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS
    } else {
      process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS = prevStepDelay
    }
    restoreEnv()
    if (browser) await browser.close().catch(() => {})
    if (coreService) await coreService.stop().catch(() => {})
    if (studioServer) await studioServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms32-offline] FAILED:", err)
  process.exitCode = 1
})
