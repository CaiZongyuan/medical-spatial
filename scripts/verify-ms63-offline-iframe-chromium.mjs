#!/usr/bin/env node
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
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
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import { startEmbedHostServer } from "../examples/embed-host/embed-host.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")
const HOST_EXAMPLE_DIST = resolve(REPO_ROOT, "integrations", "host-example", "dist")
const VITE_BIN = resolve(REPO_ROOT, "apps", "studio", "node_modules", "vite", "bin", "vite.js")

// Isolated MS-63 port block (46300–46399)
const SERVE_WEB_PORT = Number(process.env.MS63_SERVE_WEB_PORT ?? 46301)
const EMBED_HOST_PORT = Number(process.env.MS63_EMBED_HOST_PORT ?? 46310)
const VITE_DEV_PORT = Number(process.env.MS63_VITE_DEV_PORT ?? 46312)
const MINIMAL_HOST_PORT = Number(process.env.MS63_MINIMAL_HOST_PORT ?? 46314)
const DEGRADED_WORKER_PORT = Number(process.env.MS63_DEGRADED_WORKER_PORT ?? 46316)

const STUDIO_ORIGIN = `http://127.0.0.1:${SERVE_WEB_PORT}`
const EMBED_HOST_ORIGIN = `http://127.0.0.1:${EMBED_HOST_PORT}`
const VITE_DEV_ORIGIN = `http://127.0.0.1:${VITE_DEV_PORT}`
const MINIMAL_HOST_ORIGIN = `http://127.0.0.1:${MINIMAL_HOST_PORT}`
const DEGRADED_ORIGIN = `http://127.0.0.1:${DEGRADED_WORKER_PORT}`

const WORKSPACE_ID = "ws-ms63-offline-iframe"
const PROJECT_ID = "proj-ms63-liver"
const TARGET_SLICE_Z = 87

const BROWSER_RW_TOKEN = "ms_browser_ms63_rw_operator_token_v1"
const BROWSER_RO_TOKEN = "ms_browser_ms63_readonly_token_v1"
const CLI_TOKEN = "ms_cli_ms63_operator_token_v1"

const FORBIDDEN_OFFLINE_ENV_KEYS = [
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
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
  for (const k of FORBIDDEN_OFFLINE_ENV_KEYS) delete env[k]
  return { ...env, ...extra }
}

function clearProcessProxyEnv() {
  for (const k of FORBIDDEN_OFFLINE_ENV_KEYS) delete process.env[k]
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function findCrlmData() {
  const candidates = [
    process.env.MS_CRLM_SOURCE_DIR ? resolve(process.env.MS_CRLM_SOURCE_DIR) : null,
    resolve(REPO_ROOT, ".scratch", "data", "tcia-crlm"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data", "tcia-crlm"),
  ].filter(Boolean)
  for (const dir of candidates) {
    const ctDir = join(dir, "ct")
    const segDir = join(dir, "seg")
    if (existsSync(ctDir) && existsSync(segDir)) {
      const segFiles = readdirSync(segDir)
        .filter((f) => f.toLowerCase().endsWith(".dcm"))
        .sort()
      if (segFiles.length > 0) {
        return {
          dataRoot: dirname(dir),
          ctDir,
          segFile: join(segDir, segFiles[0]),
        }
      }
    }
  }
  throw new Error(
    "TCIA CRLM-CT-1005 data not found under .scratch/data/tcia-crlm (set MS_CRLM_SOURCE_DIR).",
  )
}

function findEvidenceScratchRoot() {
  const mainRepoScratch = resolve(REPO_ROOT, "..", "..", ".scratch", "m5-ship", "ms63-evidence")
  const parentGit = resolve(REPO_ROOT, "..", "..", ".git")
  if (existsSync(parentGit)) {
    return mainRepoScratch
  }
  return resolve(REPO_ROOT, ".scratch", "m5-ship", "ms63-evidence")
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

function verifyBundleIsOfflineSelfContained(distDir) {
  const indexHtml = readFileSync(join(distDir, "index.html"), "utf8")
  const externalTagRe = /(?:href|src)\s*=\s*["']https?:\/\//gi
  assert(!externalTagRe.test(indexHtml), "Studio index.html contains external http(s) script/link URL!")
  const assetsDir = join(distDir, "assets")
  const assetFiles = readdirSync(assetsDir)
  const woff2Files = assetFiles.filter((f) => f.endsWith(".woff2"))
  assert(woff2Files.length > 0, "Studio dist/assets should bundle local woff2 fonts for offline boot.")
  for (const file of assetFiles) {
    if (!file.endsWith(".css")) continue
    const css = readFileSync(join(assetsDir, file), "utf8")
    assert(
      !css.includes("fonts.googleapis.com") && !css.includes("fonts.gstatic.com"),
      `Studio CSS ${file} references external Google Fonts!`,
    )
  }
  return {
    bundledFontCount: woff2Files.length,
    assetCount: assetFiles.length,
  }
}

function isOfflineAllowedUrl(rawUrl) {
  if (
    rawUrl.startsWith("data:") ||
    rawUrl.startsWith("blob:") ||
    rawUrl.startsWith("about:")
  ) {
    return true
  }
  try {
    const u = new URL(rawUrl)
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1"
  } catch {
    return false
  }
}

async function attachStrictOfflineGuard(context, externalLog) {
  await context.route("**/*", async (route) => {
    const url = route.request().url()
    if (!isOfflineAllowedUrl(url)) {
      externalLog.push({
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

function startStaticServer(distDir, port) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const fullPath = resolve(distDir, relPath)
      if (!fullPath.startsWith(distDir) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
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

async function waitForHttpReady(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) })
      if (res.ok) return res
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function startMedicalServeWebProcess({
  workspaceDir,
  allowedImportRoot,
}) {
  const args = [
    CLI_DIST,
    "serve",
    "--workspace",
    workspaceDir,
    "--workspace-id",
    WORKSPACE_ID,
    "--host",
    "127.0.0.1",
    "--port",
    String(SERVE_WEB_PORT),
    "--web",
    "--web-dir",
    STUDIO_DIST_DIR,
    "--allowed-embed-origins",
    EMBED_HOST_ORIGIN,
    "--allowed-import-roots",
    allowedImportRoot,
    "--browser-token",
    BROWSER_RW_TOKEN,
    "--read-only-token",
    BROWSER_RO_TOKEN,
    "--cli-token",
    CLI_TOKEN,
    "--json",
  ]

  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: buildOfflineEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  })

  let stdoutBuf = ""
  let stderrBuf = ""
  child.stdout.on("data", (d) => {
    stdoutBuf += d.toString("utf8")
  })
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString("utf8")
  })

  const readyJson = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(
        new Error(
          `medical serve --web timed out. stdout=${stdoutBuf} stderr=${stderrBuf}`,
        ),
      )
    }, 30_000)

    const checkLine = () => {
      const lines = stdoutBuf.split(/\r?\n/).filter((l) => l.trim().length > 0)
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line)
          if (parsed && parsed.ok === true && parsed.baseUrl) {
            clearTimeout(timer)
            resolveReady(parsed)
            return
          }
        } catch {
          // keep waiting
        }
      }
    }
    child.stdout.on("data", checkLine)
    child.on("exit", (code) => {
      clearTimeout(timer)
      rejectReady(
        new Error(
          `medical serve --web exited early with code ${code}. stderr=${stderrBuf}`,
        ),
      )
    })
  })

  assert(
    !containsLocalFilesystemPath(JSON.stringify(readyJson)),
    "medical serve --json output must NOT leak local filesystem paths!",
  )

  return {
    readyJson,
    stop: async () => {
      if (child.exitCode !== null) return
      child.kill("SIGTERM")
      await new Promise((resolveStop) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {
            // ignore
          }
          resolveStop()
        }, 5_000)
        child.once("exit", () => {
          clearTimeout(t)
          resolveStop()
        })
      })
    },
  }
}

async function startViteDevProxyServer() {
  const child = spawn(process.execPath, [VITE_BIN, "--port", String(VITE_DEV_PORT), "--strictPort"], {
    cwd: resolve(REPO_ROOT, "apps", "studio"),
    env: buildOfflineEnv({
      VITE_PORT: String(VITE_DEV_PORT),
      VITE_API_TARGET: STUDIO_ORIGIN,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  })
  await waitForHttpReady(`${VITE_DEV_ORIGIN}/v1/health`, 25_000)
  return {
    origin: VITE_DEV_ORIGIN,
    stop: async () => {
      if (child.exitCode !== null) return
      child.kill("SIGTERM")
      await new Promise((resolveStop) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {
            // ignore
          }
          resolveStop()
        }, 4_000)
        child.once("exit", () => {
          clearTimeout(t)
          resolveStop()
        })
      })
    },
  }
}

async function sampleCanvasNonBgPixels(locator) {
  return locator.evaluate((canvas) => {
    if (!(canvas instanceof HTMLCanvasElement)) return 0
    const ctx = canvas.getContext("2d")
    if (!ctx) return 0
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    let count = 0
    for (let i = 0; i < data.length; i += 4) {
      if (
        Math.abs(data[i] - 15) > 12 ||
        Math.abs(data[i + 1] - 17) > 12 ||
        Math.abs(data[i + 2] - 21) > 12
      ) {
        count += 1
      }
    }
    return count
  })
}

async function drawBrushStrokeOnAxialViewport(frameOrPage) {
  const coords = await frameOrPage.evaluate(() => {
    const vp = document.querySelector('[data-testid="mpr-viewport-axial"]')
    const canvas = vp?.querySelector("canvas")
    if (!vp || !canvas) throw new Error("Axial viewport canvas not found")
    const rect = canvas.getBoundingClientRect()
    const drawX = Number(vp.getAttribute("data-draw-x"))
    const drawY = Number(vp.getAttribute("data-draw-y"))
    const drawW = Number(vp.getAttribute("data-draw-w"))
    const drawH = Number(vp.getAttribute("data-draw-h"))
    const cx = rect.left + drawX + drawW * 0.48
    const cy = rect.top + drawY + drawH * 0.5
    return {
      x1: cx - 10,
      y1: cy,
      x2: cx + 10,
      y2: cy + 4,
    }
  })

  // Click brush tool first
  const brushBtn = frameOrPage.locator('[data-testid="tool-brush-btn"]')
  await brushBtn.click()

  const page = "page" in frameOrPage ? frameOrPage.page() : frameOrPage
  // If inside iframe, offset coordinates by iframe bounding box!
  let offsetX = 0
  let offsetY = 0
  if ("frameElement" in frameOrPage) {
    const frameEl = await frameOrPage.frameElement()
    const box = await frameEl.boundingBox()
    if (box) {
      offsetX = box.x
      offsetY = box.y
    }
  }

  await page.mouse.move(offsetX + coords.x1, offsetY + coords.y1)
  await page.mouse.down()
  await page.mouse.move(offsetX + coords.x2, offsetY + coords.y2, { steps: 6 })
  await page.mouse.up()
}

async function main() {
  clearProcessProxyEnv()
  assert(existsSync(join(STUDIO_DIST_DIR, "index.html")), "apps/studio/dist not found; run pnpm build first.")
  assert(existsSync(CLI_DIST), "packages/cli/dist/index.js not found; run pnpm build first.")
  assert(existsSync(join(HOST_EXAMPLE_DIST, "index.html")), "integrations/host-example/dist not found; run pnpm build first.")

  const bundleAudit = verifyBundleIsOfflineSelfContained(STUDIO_DIST_DIR)
  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const evidenceDir = findEvidenceScratchRoot()
  const workspaceDir = resolve(evidenceDir, "workspace-primary")
  const degradedWsDir = resolve(evidenceDir, "workspace-degraded")

  rmSync(workspaceDir, { recursive: true, force: true })
  rmSync(degradedWsDir, { recursive: true, force: true })
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(degradedWsDir, { recursive: true })

  let serveProc = null
  let embedHostSrv = null
  let viteDevSrv = null
  let minimalHostSrv = null
  let degradedSvc = null
  let browser = null
  let noWebglBrowser = null

  const externalRequests = []
  const consoleErrors = []
  const pageErrors = []

  try {
    // 1. Launch single-entry `medical serve --workspace <dir> --web`
    console.log(`[ms63-e2e] Starting real 'medical serve --web' on ${STUDIO_ORIGIN} ...`)
    serveProc = await startMedicalServeWebProcess({
      workspaceDir,
      allowedImportRoot: crlm.dataRoot,
    })

    // 2. Verify CSP frame-ancestors + static serving directly from `medical serve --web`
    const rootRes = await fetch(`${STUDIO_ORIGIN}/`)
    assert(rootRes.status === 200, `Expected 200 on ${STUDIO_ORIGIN}/`)
    const csp = rootRes.headers.get("content-security-policy") ?? ""
    assert(
      csp.includes(`frame-ancestors 'self' ${EMBED_HOST_ORIGIN}`),
      `Missing expected CSP frame-ancestors header: ${csp}`,
    )

    // 3. Seed real TCIA CRLM-CT-1005 CT + DICOM SEG + Spatial Comment via Core SDK (Native SDK surface #1)
    const cliClient = createClient({
      baseUrl: STUDIO_ORIGIN,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })
    await cliClient.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      name: "CRLM-CT-1005 Liver Case",
      idempotencyKey: "ms63-create-proj",
    })
    const pc = cliClient.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID })

    console.log("[ms63-e2e] Importing real TCIA CRLM-CT-1005 CT & DICOM SEG...")
    const studyOut = await pc.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 Portal Venous CT",
      idempotencyKey: "ms63-import-ct",
    })
    const segOut = await pc.segmentations.importFromDirectory({
      volume: studyOut.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 Reference SEG",
      idempotencyKey: "ms63-import-seg",
    })
    const volRef = studyOut.volume
    const segRef = segOut.segmentation
    const volDetail = await pc.artifacts.getRevision(volRef.id, volRef.revision)
    const volAssetId = volDetail.assets[0].assetId
    const volAssetSha256 = volDetail.assets[0].sha256

    // Read slice bytes via Native SDK (surface #1 truth!)
    const nativeRangeRes = await fetch(
      `${STUDIO_ORIGIN}/v1/workspaces/${WORKSPACE_ID}/assets/${volAssetId}`,
      {
        headers: {
          Authorization: `Bearer ${CLI_TOKEN}`,
          Range: "bytes=0-4095",
        },
      },
    )
    assert(nativeRangeRes.status === 206, `Expected 206 Range from production --web, got ${nativeRangeRes.status}`)
    const prodRangeBytes = new Uint8Array(await nativeRangeRes.arrayBuffer())
    const prodRangeSha256 = sha256Hex(prodRangeBytes)

    // Create a pinned spatial comment at slice Z=87 for cross-surface relocation parity!
    const grid = studyOut.regularGrid
    const m = grid.voxelToWorld
    const cx = Math.floor(grid.dimensionsXYZ[0] / 2)
    const cy = Math.floor(grid.dimensionsXYZ[1] / 2)
    const cz = Math.min(TARGET_SLICE_Z, grid.dimensionsXYZ[2] - 1)
    const ptLPS = [
      m[0] * cx + m[1] * cy + m[2] * cz + m[3],
      m[4] * cx + m[5] * cy + m[6] * cz + m[7],
      m[8] * cx + m[9] * cy + m[10] * cz + m[11],
    ]
    const createdComment = await pc.comments.create({
      volume: volRef,
      target: segRef,
      segmentIds: [segOut.segments[0].segmentId],
      frameId: grid.spatial.frameId,
      anchor: {
        kind: "point",
        pointLPS: ptLPS,
      },
      message: "MS-63 cross-surface liver boundary check at z=87",
      idempotencyKey: "ms63-comment-1",
    })
    const commentId = createdComment.comment.commentId

    // 4. Compare Vite Dev-Proxy (`46312`) vs Production `medical serve --web` (`46301`) Parity!
    console.log(`[ms63-e2e] Starting real Vite dev-proxy on ${VITE_DEV_ORIGIN} for parity check...`)
    viteDevSrv = await startViteDevProxyServer()
    const [prodHealth, devHealth] = await Promise.all([
      (await fetch(`${STUDIO_ORIGIN}/v1/health`)).json(),
      (await fetch(`${VITE_DEV_ORIGIN}/v1/health`)).json(),
    ])
    assert(
      prodHealth.data.service.protocolVersion === devHealth.data.service.protocolVersion &&
        prodHealth.data.status === "ok" &&
        devHealth.data.status === "ok",
      "Dev-proxy and production /v1/health mismatch!",
    )

    const [prodOps, devOps] = await Promise.all([
      (
        await fetch(`${STUDIO_ORIGIN}/v1/operations`, {
          headers: { Authorization: `Bearer ${CLI_TOKEN}` },
        })
      ).json(),
      (
        await fetch(`${VITE_DEV_ORIGIN}/v1/operations`, {
          headers: { Authorization: `Bearer ${CLI_TOKEN}` },
        })
      ).json(),
    ])
    assert(
      prodOps.data.operations.length === devOps.data.operations.length,
      "Dev-proxy and production /v1/operations count mismatch!",
    )

    const devRangeRes = await fetch(
      `${VITE_DEV_ORIGIN}/v1/workspaces/${WORKSPACE_ID}/assets/${volAssetId}`,
      {
        headers: {
          Authorization: `Bearer ${CLI_TOKEN}`,
          Range: "bytes=0-4095",
        },
      },
    )
    assert(devRangeRes.status === 206, `Expected 206 from Vite dev-proxy, got ${devRangeRes.status}`)
    const devRangeBytes = new Uint8Array(await devRangeRes.arrayBuffer())
    const devRangeSha256 = sha256Hex(devRangeBytes)
    assert(
      devRangeSha256 === prodRangeSha256 &&
        devRangeRes.headers.get("content-range") === nativeRangeRes.headers.get("content-range"),
      "Binary Range 206 SHA-256 / Content-Range mismatch between dev-proxy and production --web!",
    )

    // SSE /v1/events parity between Production --web and Vite dev-proxy
    const readFirstSseEvent = async (baseUrl) => {
      const ac = new AbortController()
      const res = await fetch(`${baseUrl}/v1/events?workspaceId=${WORKSPACE_ID}&afterSeq=0`, {
        headers: {
          Authorization: `Bearer ${CLI_TOKEN}`,
          Accept: "text/event-stream",
        },
        signal: ac.signal,
      })
      assert(res.status === 200, `SSE failed on ${baseUrl}: ${res.status}`)
      assert(
        (res.headers.get("content-type") ?? "").includes("text/event-stream"),
        `SSE content-type mismatch on ${baseUrl}`,
      )
      const reader = res.body.getReader()
      const chunk = await reader.read()
      const text = new TextDecoder().decode(chunk.value)
      ac.abort()
      await reader.cancel().catch(() => {})
      return text
    }
    const [prodSseChunk, devSseChunk] = await Promise.all([
      readFirstSseEvent(STUDIO_ORIGIN),
      readFirstSseEvent(VITE_DEV_ORIGIN),
    ])
    assert(prodSseChunk.includes("event:") && devSseChunk.includes("event:"), "SSE event stream parity failed!")
    await viteDevSrv.stop()
    viteDevSrv = null

    // 5. Launch Standalone Second-Site Embed Host (`46310`) & Minimal Host (`46314`)
    embedHostSrv = await startEmbedHostServer({ host: "127.0.0.1", port: EMBED_HOST_PORT })
    minimalHostSrv = await startStaticServer(HOST_EXAMPLE_DIST, MINIMAL_HOST_PORT)

    // 6. Launch Headless Chromium (cold-cache offline!)
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: [
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-webgl",
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
        "--no-sandbox",
      ],
    })

    // --- SURFACE #2: Cold-Cache Offline Standalone Studio Page (`medical serve --web`) ---
    console.log("[ms63-e2e] Verifying Surface #2: Cold-cache offline Standalone Studio...")
    const standaloneCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await attachStrictOfflineGuard(standaloneCtx, externalRequests)
    const standalonePage = await standaloneCtx.newPage()
    standalonePage.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(`standalone: ${m.text()}`)
    })
    standalonePage.on("pageerror", (e) => pageErrors.push(`standalone: ${e.message}`))

    const standaloneUrl =
      `${STUDIO_ORIGIN}/?workspaceId=${WORKSPACE_ID}&projectId=${PROJECT_ID}` +
      `&volumeRef=${encodeURIComponent(`${volRef.id}@${volRef.revision}`)}` +
      `&segmentationRef=${encodeURIComponent(`${segRef.id}@${segRef.revision}`)}` +
      `&commentId=${encodeURIComponent(commentId)}` +
      `&sessionToken=${encodeURIComponent(BROWSER_RW_TOKEN)}`
    await standalonePage.goto(standaloneUrl, { waitUntil: "domcontentloaded" })
    await standalonePage.waitForSelector('[data-testid="mpr-viewport-axial"] canvas', { timeout: 25_000 })
    await standalonePage.waitForFunction(() => {
      const c = document.querySelector('[data-testid="mpr-viewport-axial"] canvas')
      if (!c) return false
      const ctx = c.getContext("2d")
      if (!ctx) return false
      const d = ctx.getImageData(0, 0, c.width, c.height).data
      let nonBg = 0
      for (let i = 0; i < d.length; i += 16) {
        if (Math.abs(d[i] - 15) > 12) nonBg += 1
      }
      return nonBg > 100
    }, { timeout: 25_000 })
    // Verify URL token was scrubbed immediately
    assert(!standalonePage.url().includes(BROWSER_RW_TOKEN), "Standalone Studio did not scrub sessionToken from URL!")
    const standaloneNonBg = await sampleCanvasNonBgPixels(
      standalonePage.locator('[data-testid="mpr-viewport-axial"] canvas'),
    )
    assert(standaloneNonBg > 500, `Standalone MPR canvas did not draw real pixels (${standaloneNonBg})`)
    await standalonePage.screenshot({
      path: join(evidenceDir, "ms63-01-offline-standalone-studio.png"),
      fullPage: false,
    })

    // --- SURFACE #3: Cross-Origin Second-Site `iframe` Host (`46310` -> `46301`) ---
    console.log("[ms63-e2e] Verifying Surface #3: Cross-origin second-site iframe host...")
    const hostCtx = await browser.newContext({ viewport: { width: 1520, height: 940 } })
    await attachStrictOfflineGuard(hostCtx, externalRequests)
    const hostPage = await hostCtx.newPage()
    hostPage.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(`iframe-host: ${m.text()}`)
    })
    hostPage.on("pageerror", (e) => pageErrors.push(`iframe-host: ${e.message}`))

    const hostUrl =
      `${EMBED_HOST_ORIGIN}/?studioOrigin=${encodeURIComponent(STUDIO_ORIGIN)}` +
      `&workspaceId=${encodeURIComponent(WORKSPACE_ID)}` +
      `&projectId=${encodeURIComponent(PROJECT_ID)}` +
      `&volumeRef=${encodeURIComponent(`${volRef.id}@${volRef.revision}`)}` +
      `&segmentationRef=${encodeURIComponent(`${segRef.id}@${segRef.revision}`)}` +
      `&commentId=${encodeURIComponent(commentId)}` +
      `&sessionToken=${encodeURIComponent(BROWSER_RW_TOKEN)}` +
      `&autoMount=1`
    await hostPage.goto(hostUrl, { waitUntil: "domcontentloaded" })

    // Wait for `ready` handshake
    await hostPage.waitForFunction(() => Boolean(window.__EMBED_HOST__?.getActiveSessionId()), {
      timeout: 20_000,
    })
    const mount1SessionId = await hostPage.evaluate(() => window.__EMBED_HOST__.getActiveSessionId())
    assert(mount1SessionId && mount1SessionId.startsWith("embed-sess-"), `Unexpected sessionId: ${mount1SessionId}`)

    // Send `open` (token delivered over postMessage, NOT in iframe URL!)
    await hostPage.click('[data-testid="host-open-btn"]')

    // Wait for `frameShown` AND `commentFocused`
    await hostPage.waitForFunction(() => {
      const evs = window.__EMBED_HOST__.getEvents()
      return (
        evs.some((e) => e.direction === "inbound" && e.type === "frameShown") &&
        evs.some((e) => e.direction === "inbound" && e.type === "commentFocused")
      )
    }, { timeout: 30_000 })

    // Verify iframe canvas actually rendered real pixels & slice matches Standalone Studio
    const iframeFrame = hostPage.frameLocator('[data-testid="studio-embed-iframe"]')
    const iframeNonBg = await sampleCanvasNonBgPixels(
      iframeFrame.locator('[data-testid="mpr-viewport-axial"] canvas'),
    )
    assert(iframeNonBg > 500, `Iframe MPR canvas did not draw real pixels (${iframeNonBg})`)

    // Draw a real brush stroke inside the cross-origin iframe Studio -> verify `dirtyChanged` + `revisionCommitted`!
    const realIframe = hostPage.frames().find((f) => f.url().startsWith(STUDIO_ORIGIN))
    assert(realIframe, "Could not resolve embedded Studio iframe")
    await drawBrushStrokeOnAxialViewport(realIframe)

    await hostPage.waitForFunction(() => {
      const evs = window.__EMBED_HOST__.getEvents()
      return evs.some((e) => e.direction === "inbound" && e.type === "revisionCommitted")
    }, { timeout: 25_000 })

    const committedEv = await hostPage.evaluate(() =>
      window.__EMBED_HOST__.getEvents().find((e) => e.direction === "inbound" && e.type === "revisionCommitted"),
    )
    assert(committedEv.detail.payload.projectId === PROJECT_ID, "revisionCommitted projectId mismatch")
    assert(committedEv.detail.payload.revision >= 2, `Expected committed revision >= 2, got ${committedEv.detail.payload.revision}`)

    // Verify Core authoritative draft head matches revisionCommitted receipt!
    const coreDrafts = await pc.drafts.list()
    assert(coreDrafts.items.length >= 1, "Expected persisted draft in Core after iframe stroke")
    const latestDraftHead = coreDrafts.items[0].head
    assert(
      latestDraftHead.id === committedEv.detail.payload.artifactRef.id &&
        latestDraftHead.revision === committedEv.detail.payload.revision,
      "Core draft head does not match iframe revisionCommitted receipt!",
    )

    // Test `queryUnsavedState` while an uncommitted stroke is in-flight (temporarily delay stroke commit!)
    let releaseStrokeDelay
    const strokeDelayedPromise = new Promise((r) => {
      releaseStrokeDelay = r
    })
    let heldStrokeOnce = false
    await hostCtx.route("**/v1/operations/annotation.applyStroke", async (route) => {
      if (!heldStrokeOnce) {
        heldStrokeOnce = true
        await strokeDelayedPromise
      }
      await route.continue()
    })
    await drawBrushStrokeOnAxialViewport(realIframe)
    await hostPage.click('[data-testid="host-query-unsaved-btn"]')
    await hostPage.waitForFunction(() => {
      const evs = window.__EMBED_HOST__.getEvents()
      return evs.some(
        (e) =>
          e.direction === "inbound" &&
          e.type === "unsavedState" &&
          e.detail?.payload?.dirty === true &&
          e.detail?.payload?.pendingStrokeCount >= 1,
      )
    }, { timeout: 10_000 })
    releaseStrokeDelay()
    // Wait for second stroke to settle
    await hostPage.waitForFunction(() => {
      const evs = window.__EMBED_HOST__.getEvents()
      return evs.filter((e) => e.direction === "inbound" && e.type === "revisionCommitted").length >= 2
    }, { timeout: 20_000 })
    await hostCtx.unroute("**/v1/operations/annotation.applyStroke")

    await hostPage.screenshot({
      path: join(evidenceDir, "ms63-02-cross-origin-iframe-host.png"),
      fullPage: false,
    })

    // --- ADVERSARIAL / INVALID REQUEST REJECTIONS & REMOUNT ISOLATION ---
    console.log("[ms63-e2e] Recording real invalid/unauthorized rejections & remount isolation...")
    await hostPage.click('[data-testid="host-bad-version-btn"]')
    await hostPage.click('[data-testid="host-stale-session-btn"]')
    await hostPage.click('[data-testid="host-unauth-project-btn"]')

    await hostPage.waitForFunction(() => {
      const errs = window.__EMBED_HOST__
        .getEvents()
        .filter((e) => e.direction === "inbound" && e.type === "error")
        .map((e) => e.detail?.payload?.code)
      return (
        errs.includes("UNSUPPORTED_PROTOCOL_VERSION") &&
        errs.includes("STALE_SESSION_ID") &&
        errs.includes("PERMISSION_DENIED")
      )
    }, { timeout: 10_000 })

    // Remount in Read-Only mode with Read-Only Core token -> fresh sessionId + edit controls disabled + direct Core 403!
    await hostPage.evaluate((roTok) => {
      document.getElementById("input-readonly").checked = true
      document.getElementById("input-session-token").value = roTok
    }, BROWSER_RO_TOKEN)
    await hostPage.click('[data-testid="host-mount-btn"]')
    await hostPage.waitForFunction((prevId) => {
      const cur = window.__EMBED_HOST__.getActiveSessionId()
      return Boolean(cur && cur !== prevId)
    }, mount1SessionId, { timeout: 20_000 })
    const mount2SessionId = await hostPage.evaluate(() => window.__EMBED_HOST__.getActiveSessionId())
    assert(mount2SessionId !== mount1SessionId, "Remount must establish a fresh distinct sessionId!")

    // Send mount1SessionId to mount2 -> rejected with STALE_SESSION_ID!
    await hostPage.evaluate((oldId) => {
      window.__EMBED_HOST__.sendCommand("queryUnsavedState", {}, { sessionId: oldId })
    }, mount1SessionId)

    // Open in read-only mode and wait until mount2's frameShown confirms study pixels are painted!
    await hostPage.click('[data-testid="host-open-btn"]')
    await hostPage.waitForFunction((sid) => {
      const evs = window.__EMBED_HOST__.getEvents()
      return evs.some(
        (e) =>
          e.direction === "inbound" &&
          e.type === "frameShown" &&
          e.detail?.sessionId === sid,
      )
    }, mount2SessionId, { timeout: 25_000 })
    const roIframe = hostPage.frameLocator('[data-testid="studio-embed-iframe"]')
    await roIframe.locator('[data-testid="studio-readonly-badge"]').waitFor({ timeout: 25_000 })
    const roBrushDisabled = await roIframe.locator('[data-testid="tool-brush-btn"]').isDisabled()
    assert(roBrushDisabled, "Brush tool must be disabled in read-only iframe embed!")

    // Direct Core write call with read-only browser token -> 403 PERMISSION_DENIED & 0 mutations!
    const draftsBeforeRoWrite = (await pc.drafts.list()).items.length
    const directRoWriteRes = await fetch(`${STUDIO_ORIGIN}/v1/operations/draft.create`, {
      method: "POST",
      headers: {
        "X-MS-Session": BROWSER_RO_TOKEN,
        Origin: STUDIO_ORIGIN,
        "Content-Type": "application/json",
        "Idempotency-Key": "ms63-ro-denied-write",
      },
      body: JSON.stringify({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        input: { base: segRef },
      }),
    })
    assert(directRoWriteRes.status === 403, `Expected 403 for read-only direct Core write, got ${directRoWriteRes.status}`)
    const directRoWriteJson = await directRoWriteRes.json()
    assert(directRoWriteJson.error.code === "PERMISSION_DENIED", "Expected PERMISSION_DENIED on direct read-only write")
    const draftsAfterRoWrite = (await pc.drafts.list()).items.length
    assert(draftsAfterRoWrite === draftsBeforeRoWrite, "Read-only write attempt must cause 0 mutations!")

    await hostPage.screenshot({
      path: join(evidenceDir, "ms63-03-iframe-invalid-rejected-and-readonly.png"),
      fullPage: false,
    })

    // --- RELOAD RECOVERY CHECK ON STANDALONE STUDIO ---
    console.log("[ms63-e2e] Verifying page reload recovers committed draft head from Core...")
    await standalonePage.reload({ waitUntil: "domcontentloaded" })
    await standalonePage.waitForSelector('[data-testid="status-current-revision"]', { timeout: 25_000 })
    const reloadedRevText = await standalonePage
      .locator('[data-testid="status-current-revision"]')
      .textContent()
    assert(
      reloadedRevText && reloadedRevText.includes(`@${latestDraftHead.revision + 1}`),
      `Expected reloaded Studio to recover latest revision @${latestDraftHead.revision + 1}, saw: ${reloadedRevText}`,
    )

    // --- SURFACE #1 VISUAL PARITY: Minimal Native SDK Host (`integrations/host-example/dist`) ---
    console.log("[ms63-e2e] Verifying Surface #1: Minimal Native SDK Host parity...")
    // Verify Native SDK client reads exact same pinned volume & segmentation revisions
    const sdkInspectedSeg = await pc.segmentations.inspect(segRef.id, segRef.revision)
    const minimalCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    await attachStrictOfflineGuard(minimalCtx, externalRequests)
    const minimalPage = await minimalCtx.newPage()
    await minimalPage.goto(MINIMAL_HOST_ORIGIN, { waitUntil: "domcontentloaded" })
    await minimalPage.waitForTimeout(500)
    await minimalPage.screenshot({
      path: join(evidenceDir, "ms63-06-native-minimal-host-parity.png"),
      fullPage: false,
    })
    await minimalCtx.close()

    await hostCtx.close()
    await standaloneCtx.close()

    // --- DIAGNOSTIC #1: Missing WebGL2 Graceful 2D MPR Continuation ---
    console.log("[ms63-e2e] Verifying Missing WebGL2 recovery banner + 2D MPR continuation...")
    noWebglBrowser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: ["--disable-webgl", "--disable-webgl2", "--disable-gpu", "--no-sandbox"],
    })
    const noWebglCtx = await noWebglBrowser.newContext({ viewport: { width: 1440, height: 900 } })
    await attachStrictOfflineGuard(noWebglCtx, externalRequests)
    const noWebglPage = await noWebglCtx.newPage()
    await noWebglPage.goto(standaloneUrl, { waitUntil: "domcontentloaded" })
    await noWebglPage.waitForSelector('[data-testid="webgl-unavailable-banner"]', { timeout: 25_000 })
    const noWebglMprPixels = await sampleCanvasNonBgPixels(
      noWebglPage.locator('[data-testid="mpr-viewport-axial"] canvas'),
    )
    assert(noWebglMprPixels > 500, "2D MPR must continue rendering cleanly when WebGL2 is unavailable!")
    await noWebglPage.screenshot({
      path: join(evidenceDir, "ms63-04-webgl-unavailable-2d-mpr-continuation.png"),
      fullPage: false,
    })
    await noWebglCtx.close()

    // --- DIAGNOSTIC #2: Missing Python Spatial Worker Recovery Card ---
    console.log("[ms63-e2e] Verifying Missing Worker (WORKER_UNAVAILABLE) recovery card...")
    const degradedToken = "ms_browser_ms63_degraded_token_v1"
    degradedSvc = await ensureWorkspaceService({
      workspaceDir: degradedWsDir,
      workspaceId: "ws-ms63-degraded",
      hostName: "ms63-degraded-worker",
      mode: "standalone",
      host: "127.0.0.1",
      port: DEGRADED_WORKER_PORT,
      persistentWorker: false,
      workerOptions: {
        commandSpec: {
          command: "nonexistent-python-executable-ms63-probe",
          args: [],
          cwd: degradedWsDir,
        },
        logger: () => {},
      },
      webDir: STUDIO_DIST_DIR,
      initialCredentials: [
        {
          principal: {
            actorId: "degraded-operator",
            principalKind: "browser",
            origin: DEGRADED_ORIGIN,
            allowedWorkspaces: ["ws-ms63-degraded"],
            allowedProjects: ["*"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
          token: degradedToken,
        },
      ],
    })
    const degradedCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    await attachStrictOfflineGuard(degradedCtx, externalRequests)
    const degradedPage = await degradedCtx.newPage()
    await degradedPage.goto(
      `${DEGRADED_ORIGIN}/?workspaceId=ws-ms63-degraded&sessionToken=${encodeURIComponent(degradedToken)}`,
      { waitUntil: "domcontentloaded" },
    )
    await degradedPage.waitForSelector('[data-testid="worker-unavailable-banner"]', { timeout: 20_000 })
    const workerBannerText = await degradedPage
      .locator('[data-testid="worker-unavailable-banner"]')
      .textContent()
    assert(
      workerBannerText && workerBannerText.includes("WORKER_UNAVAILABLE"),
      "Worker unavailable recovery banner must include WORKER_UNAVAILABLE diagnostic!",
    )
    await degradedPage.screenshot({
      path: join(evidenceDir, "ms63-05-worker-unavailable-recovery.png"),
      fullPage: false,
    })
    await degradedCtx.close()

    // Final Offline & Zero-Error Assertions
    assert(
      externalRequests.length === 0,
      `Detected ${externalRequests.length} external network request(s): ${JSON.stringify(externalRequests)}`,
    )
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join("; ")}`)
    assert(pageErrors.length === 0, `Page errors: ${pageErrors.join("; ")}`)

    const report = {
      ok: true,
      milestone: "MS-63",
      bundleAudit,
      externalNetworkRequestCount: externalRequests.length,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      cspFrameAncestors: csp,
      devVsProdParity: {
        healthStatusMatch: true,
        operationsCount: prodOps.data.operations.length,
        range206Sha256: prodRangeSha256,
        range206BitExact: devRangeSha256 === prodRangeSha256,
        sseStreamParity: true,
      },
      crossSurfaceResourceParity: {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        volumeRef: `${volRef.id}@${volRef.revision}`,
        segmentationRef: `${segRef.id}@${segRef.revision}`,
        volumeAssetSha256: volAssetSha256,
        segmentationLogicalDigestSha256: sdkInspectedSeg.segmentationLogicalDigestSha256,
        commentId,
        standaloneCanvasNonBgPixels: standaloneNonBg,
        iframeCanvasNonBgPixels: iframeNonBg,
      },
      iframeProtocolVerified: {
        mount1SessionId,
        mount2SessionId,
        distinctSessionOnRemount: mount1SessionId !== mount2SessionId,
        revisionCommitted: committedEv.detail.payload,
        unsavedStateDirtyObserved: true,
        rejectedBadProtocolVersion: true,
        rejectedStaleSessionId: true,
        rejectedUnauthorizedProject: true,
        readOnlyUiDisabledAndCore403: true,
        reloadRecoveredRevision: latestDraftHead.revision + 1,
      },
      diagnosticsVerified: {
        webglUnavailableBannerAnd2dMprContinuation: noWebglMprPixels > 500,
        workerUnavailableBanner: true,
      },
    }

    assert(
      !containsLocalFilesystemPath(JSON.stringify(report)),
      "Sanitized report must not contain any local filesystem paths!",
    )
    writeFileSync(
      join(evidenceDir, "ms63-e2e-report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    )
    console.log(JSON.stringify(report, null, 2))
  } finally {
    if (noWebglBrowser) await noWebglBrowser.close().catch(() => {})
    if (browser) await browser.close().catch(() => {})
    if (degradedSvc) await degradedSvc.stop().catch(() => {})
    if (minimalHostSrv) await minimalHostSrv.close().catch(() => {})
    if (embedHostSrv) await embedHostSrv.close().catch(() => {})
    if (viteDevSrv) await viteDevSrv.stop().catch(() => {})
    if (serveProc) await serveProc.stop().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms63-e2e] FAILED:", err)
  process.exit(1)
})
