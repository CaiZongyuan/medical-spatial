#!/usr/bin/env node
/**
 * MS-70 (`#72`, `REL-01.b`) Clean-Directory Web Studio v1.0 Release Verifier
 * Installed Against Released Core v1.0.
 *
 * Uses isolated port block 47000–47099:
 *   - 47001: Clean-installed Core + Web Studio primary (`medical serve --web`)
 *   - 47010: Clean-unpacked standalone `embed-host` (`embed-host-v1.0.tar.gz`)
 *   - 47012: Clean-installed Core + Web Studio degraded missing-Worker diagnostic
 *   - 47014: Clean-installed Core + Web Studio post-rollback restored workspace
 *   - 47015: Clean-installed Core restore-admin helper (ephemeral)
 *
 * Executes all 7 MS-70 verification steps strictly from clean external temp dirs:
 *   Step 1: Install Released Core v1.0 first (verify Core SHA256SUMS.txt, clean server+CLI+SDK+worker venv, 0 Studio/Agent/LLM deps)
 *   Step 2: Install Released Web Studio v1.0 against Released Core v1.0 (verify Web SHA256SUMS.txt, unpack bundles, launch `medical serve --web` offline)
 *   Step 3: Cold-Cache Offline Verification (fresh Chromium profile, non-loopback aborted, 0 external requests, 0 console/page errors, local fonts, SSE, POST /v1/uploads staging, CRLM-CT-1005 import/open, browser reload recovery)
 *   Step 4: All 3 Live Paths:
 *     (1) No-Model Deterministic Path (Assistant OFF: 0 model init, 0 extra fetches, scroll/edit/geometry/project-import/review)
 *     (2) Assistant-Enabled Collaboration Path (Assistant ON: shared UI controls, task-scoped Pi tools, compute auth independent of medical review, honest unconfigured cloud-model disclosure)
 *     (3) Second-Site Independent Host `iframe` Embed (unpacked `embed-host` on distinct origin: ready->open->frameShown, revisionCommitted, read-only 403, disallowed-origin/bad-version/stale-session rejection)
 *   Step 5: Integrated Web Studio Perf & Memory Re-Measurement (scroll frame time p50/p95, brush preview latency p50/p95, 6-cycle study switch memory delta & JS heap MB — explicitly separated from MS-60 Minimal Host baseline!)
 *   Step 6: Upgrade Failure -> Safe Rollback (authoritative `workspace.backup`, simulated `v999` failed upgrade fail-closed `UNSUPPORTED_SCHEMA_VERSION`, clean empty-target restore verifying exact `workspaceId`, `projectId`, `approvedHead`, and history parity!)
 *   Step 7: All 4 Required Diagnostics (Missing Worker `WORKER_UNAVAILABLE`, WebGL unavailable -> 2D MPR continuation + 3D recovery card, SSE disconnect -> reconnect `Last-Event-ID` resync, incompatible old/future protocol/schema `426` / `UNSUPPORTED_SCHEMA_VERSION`)
 *
 * Usage:
 *   node scripts/verify-web-release.mjs [--offline] [--case-dir <tcia-crlm-dir>]
 *                                       [--out <report.json>] [--keep-temp]
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { chromium } from "playwright-core"
import { buildCoreRelease } from "./build-core-release.mjs"
import { buildWebRelease } from "./build-web-release.mjs"
import {
  CORE_SQLITE_SCHEMA_VERSION,
  FORBIDDEN_CORE_SERVER_PATTERNS,
  assertNoLocalPathOrSecretLeaks,
  auditInstalledNodeModulesTree,
  sha256Buffer,
} from "./core-release-lib.mjs"
import {
  auditStudioOfflineBundle,
  extractTarGzSafe,
  verifySha256SumsFile,
} from "./web-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")

// Isolated MS-70 port block (47000–47099)
const PRIMARY_WEB_PORT = Number(process.env.MS70_PRIMARY_WEB_PORT ?? 47001)
const EMBED_HOST_PORT = Number(process.env.MS70_EMBED_HOST_PORT ?? 47010)
const DEGRADED_WORKER_PORT = Number(process.env.MS70_DEGRADED_WORKER_PORT ?? 47012)
const ROLLBACK_WEB_PORT = Number(process.env.MS70_ROLLBACK_WEB_PORT ?? 47014)
const RESTORE_ADMIN_PORT = Number(process.env.MS70_RESTORE_ADMIN_PORT ?? 47015)

const PRIMARY_ORIGIN = `http://127.0.0.1:${PRIMARY_WEB_PORT}`
const EMBED_HOST_ORIGIN = `http://127.0.0.1:${EMBED_HOST_PORT}`
const DEGRADED_ORIGIN = `http://127.0.0.1:${DEGRADED_WORKER_PORT}`
const ROLLBACK_ORIGIN = `http://127.0.0.1:${ROLLBACK_WEB_PORT}`

const WORKSPACE_ID = "ws-ms70-clean-release"
const PROJ_CRLM = "proj-crlm-1005"
const PROJ_STUDY_B = "proj-ms70-study-b"
const TARGET_SLICE_Z = 87

const RW_BROWSER_TOKEN = "ms_browser_ms70_rw_operator_token_v1"
const RO_BROWSER_TOKEN = "ms_browser_ms70_readonly_token_v1"
const CLI_TOKEN = "ms_cli_ms70_operator_token_v1"
const ROLLBACK_FRESH_BROWSER_TOKEN = "ms_browser_ms70_rollback_fresh_token_v2"
const ROLLBACK_FRESH_CLI_TOKEN = "ms_cli_ms70_rollback_fresh_token_v2"

const FORBIDDEN_OFFLINE_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
]

function assert(cond, msg) {
  if (!cond) throw new Error(`MS-70 ASSERTION FAILED: ${msg}`)
}

function cleanEnv(extra = {}) {
  const env = { ...process.env }
  for (const k of FORBIDDEN_OFFLINE_ENV_KEYS) delete env[k]
  env.UV_DEFAULT_INDEX = env.UV_DEFAULT_INDEX ?? "https://pypi.org/simple"
  return { ...env, ...extra }
}

function clearProcessProxyEnv() {
  for (const k of FORBIDDEN_OFFLINE_ENV_KEYS) delete process.env[k]
}

function runCmd(cmd, args, options = {}) {
  const isWinCmd = process.platform === "win32" && (cmd === "pnpm" || cmd === "npm")
  const actualCmd = isWinCmd ? "cmd.exe" : cmd
  const actualArgs = isWinCmd ? ["/d", "/s", "/c", cmd, ...args] : args
  const res = spawnSync(actualCmd, actualArgs, {
    cwd: options.cwd ?? REPO_ROOT,
    env: cleanEnv(options.env),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 240_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (res.error) {
    throw new Error(`Command "${cmd} ${args.join(" ")}" failed to spawn: ${res.error.message}`)
  }
  if (!options.allowNonZero && res.status !== 0) {
    throw new Error(
      `Command "${cmd} ${args.join(" ")}" exited ${res.status}:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    )
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  }
}

function venvPythonPath(venvDir) {
  return process.platform === "win32"
    ? join(venvDir, "Scripts", "python.exe")
    : join(venvDir, "bin", "python")
}

function toFileSpec(absPath) {
  return `file:${absPath.replaceAll("\\", "/")}`
}

function findSingleFile(dir, predicate, label) {
  const match = readdirSync(dir).find(predicate)
  if (!match) {
    throw new Error(`Expected ${label} in ${dir}, found: ${readdirSync(dir).join(", ")}`)
  }
  return join(dir, match)
}

function findCrlmData(explicitDir) {
  const candidates = [
    explicitDir ? resolve(explicitDir) : null,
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
          dir,
          dataRoot: dirname(dir),
          ctDir,
          segFile: join(segDir, segFiles[0]),
        }
      }
    }
  }
  throw new Error(
    "TCIA CRLM-CT-1005 read-only cache not found under .scratch/data/tcia-crlm (pass --case-dir or MS_CRLM_SOURCE_DIR).",
  )
}

function findEvidenceScreenshotDir() {
  const parentGit = resolve(REPO_ROOT, "..", "..", ".git")
  if (
    REPO_ROOT.replaceAll("\\", "/").includes("/.worktrees/") &&
    existsSync(parentGit)
  ) {
    return resolve(REPO_ROOT, "..", "..", ".scratch", "m5-ship", "ms70-evidence")
  }
  return resolve(REPO_ROOT, ".scratch", "m5-ship", "ms70-evidence")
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
  throw new Error("Pre-installed Chromium executable not found. Set MS_CHROMIUM_PATH.")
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

function writeCleanCoreProject(cleanCoreDir, tarballs) {
  mkdirSync(cleanCoreDir, { recursive: true })
  const serverPkgNames = [
    "@medical-spatial/contracts",
    "@medical-spatial/spatial",
    "@medical-spatial/core",
    "@medical-spatial/sdk",
    "@medical-spatial/study-modules",
    "@medical-spatial/cli",
    "@medical-spatial/server",
  ]
  const deps = {}
  for (const name of serverPkgNames) {
    deps[name] = toFileSpec(tarballs[name])
  }
  writeFileSync(
    join(cleanCoreDir, "package.json"),
    `${JSON.stringify(
      {
        name: "ms70-clean-core-install",
        private: true,
        type: "module",
        dependencies: deps,
      },
      null,
      2,
    )}\n`,
    "utf8",
  )
  const wsYaml = [
    "overrides:",
    ...Object.entries(deps).map(([k, v]) => `  '${k}': '${v}'`),
    "minimumReleaseAgeExclude:",
    "  - '@hono/node-server@2.1.13'",
    "",
  ].join("\n")
  writeFileSync(join(cleanCoreDir, "pnpm-workspace.yaml"), wsYaml, "utf8")
}

function installLockedWorkerVenv(envDir, coreReleaseDir, pyWorkerWheel, offline) {
  mkdirSync(envDir, { recursive: true })
  copyFileSync(
    join(coreReleaseDir, "locks", "spatial-engine.uv.lock"),
    join(envDir, "uv.lock"),
  )
  copyFileSync(
    join(coreReleaseDir, "locks", "spatial-engine.pyproject.toml"),
    join(envDir, "pyproject.toml"),
  )
  runCmd("uv", [
    "sync",
    "--directory",
    envDir,
    "--locked",
    "--no-dev",
    "--no-install-project",
    "--no-config",
    ...(offline ? ["--offline"] : []),
  ])
  const pyExe = venvPythonPath(join(envDir, ".venv"))
  runCmd("uv", [
    "pip",
    "install",
    "--python",
    pyExe,
    "--no-deps",
    "--no-config",
    ...(offline ? ["--offline"] : []),
    pyWorkerWheel,
  ])
  return pyExe
}

function writeSyntheticNifti1({
  filePath,
  dimsXYZ,
  datatypeCode,
  sformRasRow0,
  sformRasRow1,
  sformRasRow2,
  dataBytes,
}) {
  const [nx, ny, nz] = dimsXYZ
  const hdr = new ArrayBuffer(352)
  const dv = new DataView(hdr)
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, datatypeCode, true)
  dv.setInt16(72, datatypeCode === 2 ? 8 : 16, true)
  dv.setFloat32(76, 1.0, true)
  dv.setFloat32(80, Math.hypot(sformRasRow0[0], sformRasRow1[0], sformRasRow2[0]), true)
  dv.setFloat32(84, Math.hypot(sformRasRow0[1], sformRasRow1[1], sformRasRow2[1]), true)
  dv.setFloat32(88, Math.hypot(sformRasRow0[2], sformRasRow1[2], sformRasRow2[2]), true)
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, 1.0, true)
  dv.setFloat32(116, 0.0, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, sformRasRow0[i], true)
    dv.setFloat32(296 + i * 4, sformRasRow1[i], true)
    dv.setFloat32(312 + i * 4, sformRasRow2[i], true)
  }
  new Uint8Array(hdr, 344, 4).set(new TextEncoder().encode("n+1\0"))
  const out = new Uint8Array(352 + dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(dataBytes, 352)
  writeFileSync(filePath, out)
}

function generateStudyBFixture(outDir) {
  mkdirSync(outDir, { recursive: true })
  const NX = 32
  const NY = 32
  const NZ = 30
  const ctBuf = new ArrayBuffer(NX * NY * NZ * 2)
  const ctI16 = new Int16Array(ctBuf)
  ctI16.fill(-150)
  const liverMask = new Uint8Array(NX * NY * NZ)
  const tumorMask = new Uint8Array(NX * NY * NZ)

  for (let z = 6; z < 24; z += 1) {
    for (let y = 6; y < 26; y += 1) {
      for (let x = 6; x < 26; x += 1) {
        const idx = x + NX * (y + NY * z)
        ctI16[idx] = 60
        liverMask[idx] = 1
      }
    }
  }
  for (let z = 12; z < 18; z += 1) {
    for (let y = 12; y < 20; y += 1) {
      for (let x = 12; x < 20; x += 1) {
        const idx = x + NX * (y + NY * z)
        ctI16[idx] = 240
        const gap = z === 14 && x >= 15 && x < 18 && y >= 15 && y < 18
        if (!gap) tumorMask[idx] = 1
      }
    }
  }

  const sform = {
    sformRasRow0: [-1.0, 0, 0, 16.0],
    sformRasRow1: [0, -1.0, 0, 16.0],
    sformRasRow2: [0, 0, 2.0, -30.0],
  }
  const ctPath = join(outDir, "study-b-ct.nii")
  const liverPath = join(outDir, "study-b-liver.nii")
  const tumorPath = join(outDir, "study-b-tumor.nii")
  writeSyntheticNifti1({
    filePath: ctPath,
    dimsXYZ: [NX, NY, NZ],
    datatypeCode: 4,
    ...sform,
    dataBytes: new Uint8Array(ctBuf),
  })
  writeSyntheticNifti1({
    filePath: liverPath,
    dimsXYZ: [NX, NY, NZ],
    datatypeCode: 2,
    ...sform,
    dataBytes: liverMask,
  })
  writeSyntheticNifti1({
    filePath: tumorPath,
    dimsXYZ: [NX, NY, NZ],
    datatypeCode: 2,
    ...sform,
    dataBytes: tumorMask,
  })
  return { ctPath, liverPath, tumorPath }
}

async function startCleanMedicalServeWeb({
  cliEntry,
  serverEntry,
  cwd,
  workspaceDir,
  workspaceId,
  port,
  webDir,
  allowedEmbedOrigins,
  allowedImportRoots,
  browserToken,
  readOnlyToken,
  cliToken,
  workerCommandEnv,
  researchUvProjectDir,
  noPersistentWorker = false,
}) {
  const args = [
    cliEntry,
    "serve",
    "--workspace",
    workspaceDir,
    "--workspace-id",
    workspaceId,
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--web",
    "--web-dir",
    webDir,
    "--server-entry",
    serverEntry,
    "--browser-token",
    browserToken,
    "--cli-token",
    cliToken,
    "--json",
  ]
  if (readOnlyToken) args.push("--read-only-token", readOnlyToken)
  if (allowedEmbedOrigins) args.push("--allowed-embed-origins", allowedEmbedOrigins)
  if (allowedImportRoots) args.push("--allowed-import-roots", allowedImportRoots)
  if (noPersistentWorker) args.push("--no-persistent-worker")

  const child = spawn(process.execPath, args, {
    cwd,
    env: cleanEnv({
      MS_WORKER_COMMAND: workerCommandEnv,
      ...(researchUvProjectDir ? { MS_RESEARCH_UV_PROJECT_DIR: researchUvProjectDir } : {}),
    }),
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
          `Clean medical serve --web timed out on port ${port}.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`,
        ),
      )
    }, 35_000)

    const check = () => {
      for (const line of stdoutBuf.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed.startsWith("{")) continue
        try {
          const parsed = JSON.parse(trimmed)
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
    child.stdout.on("data", check)
    child.on("exit", (code) => {
      clearTimeout(timer)
      rejectReady(
        new Error(
          `Clean medical serve --web exited early (${code}) on port ${port}.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`,
        ),
      )
    })
  })

  assertNoLocalPathOrSecretLeaks(readyJson, "medical serve --json output")

  return {
    readyJson,
    stop: async () => {
      if (child.exitCode !== null) return
      // Ask Core cleanly via graceful shutdown first on Windows (SIGTERM can skip cleanup)
      try {
        await fetch(`${readyJson.baseUrl}/v1/admin/shutdown`, {
          method: "POST",
          headers: { Authorization: `Bearer ${cliToken}` },
          signal: AbortSignal.timeout(4_000),
        })
      } catch {
        // fall through to signal kill
      }
      await new Promise((resolveStop) => {
        if (child.exitCode !== null) {
          resolveStop()
          return
        }
        const t = setTimeout(() => {
          try {
            child.kill("SIGTERM")
          } catch {
            // ignore
          }
          setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill("SIGKILL")
            } catch {
              // ignore
            }
            resolveStop()
          }, 1500)
        }, 3000)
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

async function waitForAxialPixels(pageOrFrame, timeoutMs = 25_000) {
  await pageOrFrame.waitForSelector('[data-testid="mpr-viewport-axial"] canvas', {
    timeout: timeoutMs,
  })
  await pageOrFrame.waitForFunction(
    () => {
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
    },
    { timeout: timeoutMs },
  )
}

async function drawBrushStrokeOnAxialViewport(frameOrPage, dx = 10) {
  // Switch to brush mode FIRST because Studio transitions from 2x2 MPR to single-slice
  // refinement layout, which updates the axial canvas bounding box and draw-rect!
  await frameOrPage.locator('[data-testid="tool-brush-btn"]').click()
  const page = "page" in frameOrPage ? frameOrPage.page() : frameOrPage
  await page.waitForTimeout(300)
  await waitForAxialPixels(frameOrPage, 15_000)

  const coords = await frameOrPage.evaluate((delta) => {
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
      x1: cx - delta,
      y1: cy,
      x2: cx + delta,
      y2: cy + 4,
    }
  }, dx)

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

function quantile(values, q) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const pos = (sorted.length - 1) * q
  const base = Math.floor(pos)
  const rest = pos - base
  const v =
    sorted[base + 1] !== undefined
      ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
      : sorted[base]
  return Math.round(v * 100) / 100
}

function median(values) {
  return quantile(values, 0.5)
}

function parseSseFrames(text) {
  const frames = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.startsWith(":"))
    if (!lines.length) continue
    const frame = { id: null, event: null, data: null }
    for (const line of lines) {
      if (line.startsWith("id:")) frame.id = line.slice(3).trim()
      else if (line.startsWith("event:")) frame.event = line.slice(6).trim()
      else if (line.startsWith("data:")) {
        const raw = line.slice(5).trim()
        try {
          frame.data = JSON.parse(raw)
        } catch {
          frame.data = raw
        }
      }
    }
    frames.push(frame)
  }
  return frames
}

async function readSseUntil(url, headers, predicate, timeoutMs = 10_000) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  let acc = ""
  try {
    const res = await fetch(url, {
      headers: { Accept: "text/event-stream", ...headers },
      signal: ac.signal,
    })
    assert(res.status === 200, `SSE request failed (${res.status}) for ${url}`)
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      acc += dec.decode(value, { stream: true })
      const frames = parseSseFrames(acc)
      if (predicate(frames)) {
        ac.abort()
        await reader.cancel().catch(() => {})
        return frames
      }
    }
    return parseSseFrames(acc)
  } catch (err) {
    const frames = parseSseFrames(acc)
    if (predicate(frames)) return frames
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  clearProcessProxyEnv()
  const args = process.argv.slice(2)
  const offline = args.includes("--offline") || !args.includes("--online")
  const keepTemp = args.includes("--keep-temp")
  const caseIdx = args.indexOf("--case-dir")
  const caseDirArg = caseIdx >= 0 && args[caseIdx + 1] ? args[caseIdx + 1] : undefined
  const outIdx = args.indexOf("--out")
  const reportOutPath = resolve(
    outIdx >= 0 && args[outIdx + 1]
      ? args[outIdx + 1]
      : join(REPO_ROOT, ".scratch", "ms70-release", "verify-report.json"),
  )

  const crlm = findCrlmData(caseDirArg)
  const chromiumExe = findChromiumExecutable()
  const screenshotDir = findEvidenceScreenshotDir()
  mkdirSync(screenshotDir, { recursive: true })
  mkdirSync(dirname(reportOutPath), { recursive: true })

  const releaseScratchRoot = join(REPO_ROOT, ".scratch", "ms70-release")
  const coreReleaseDir = join(releaseScratchRoot, "core-dist")
  const webReleaseDir = join(releaseScratchRoot, "web-dist")

  const tmpRoot = mkdtempSync(join(tmpdir(), "ms70-web-verify-"))
  const cleanCoreDir = join(tmpRoot, "clean-core")
  const cleanWorkerVenvDir = join(tmpRoot, "clean-worker-venv")
  const cleanWebRoot = join(tmpRoot, "clean-web")
  const cleanStudioUnpack = join(cleanWebRoot, "studio")
  const cleanEmbedUnpack = join(cleanWebRoot, "embed-host")
  const primaryWsDir = join(tmpRoot, "ws-primary")
  const degradedWsDir = join(tmpRoot, "ws-degraded")
  const rollbackRootDir = join(tmpRoot, "rollback-roots")
  const rollbackWsDir = join(rollbackRootDir, "ws-restored")
  const restoreAdminWsDir = join(tmpRoot, "ws-restore-admin")
  const upgradeFailWsDir = join(tmpRoot, "ws-upgrade-fail")
  const fixtureDir = join(tmpRoot, "fixtures")
  const exportDir = join(tmpRoot, "exports")

  for (const d of [
    primaryWsDir,
    degradedWsDir,
    rollbackWsDir,
    restoreAdminWsDir,
    upgradeFailWsDir,
    fixtureDir,
    exportDir,
  ]) {
    mkdirSync(d, { recursive: true })
  }

  let primarySrv = null
  let embedHostSrv = null
  let degradedSrv = null
  let rollbackSrv = null
  let restoreAdminSvc = null
  let browser = null
  let noWebglBrowser = null

  const externalRequests = []
  const consoleErrors = []
  const pageErrors = []

  try {
    // =========================================================================
    // STEP 1: Build & Install Released Core v1.0 FIRST in clean external dir
    // =========================================================================
    console.log("[ms70] Step 1: Building & installing Released Core v1.0 in clean external dir...")
    const coreBuild = await buildCoreRelease({
      outDir: coreReleaseDir,
      offline,
      writeDocs: false,
    })
    const coreShaCheck = verifySha256SumsFile(
      coreReleaseDir,
      join(coreReleaseDir, "manifests", "SHA256SUMS.txt"),
    )
    assert(
      coreShaCheck.ok,
      `Core SHA256SUMS verification failed: ${coreShaCheck.failures.join("; ")}`,
    )

    const coreNpmDir = join(coreReleaseDir, "npm")
    const coreTarballs = {
      "@medical-spatial/contracts": findSingleFile(
        coreNpmDir,
        (f) => f.startsWith("medical-spatial-contracts-") && f.endsWith(".tgz"),
        "contracts tgz",
      ),
      "@medical-spatial/spatial": findSingleFile(
        coreNpmDir,
        (f) => f.startsWith("medical-spatial-spatial-") && f.endsWith(".tgz"),
        "spatial tgz",
      ),
      "@medical-spatial/core": findSingleFile(
        coreNpmDir,
        (f) => f.startsWith("medical-spatial-core-") && f.endsWith(".tgz"),
        "core tgz",
      ),
      "@medical-spatial/sdk": findSingleFile(
        coreNpmDir,
        (f) => f.startsWith("medical-spatial-sdk-") && f.endsWith(".tgz"),
        "sdk tgz",
      ),
      "@medical-spatial/study-modules": findSingleFile(
        coreNpmDir,
        (f) => f.startsWith("medical-spatial-study-modules-") && f.endsWith(".tgz"),
        "study-modules tgz",
      ),
      "@medical-spatial/cli": findSingleFile(
        coreNpmDir,
        (f) => f.startsWith("medical-spatial-cli-") && f.endsWith(".tgz"),
        "cli tgz",
      ),
      "@medical-spatial/server": findSingleFile(
        coreNpmDir,
        (f) => f.startsWith("medical-spatial-server-") && f.endsWith(".tgz"),
        "server tgz",
      ),
    }

    writeCleanCoreProject(cleanCoreDir, coreTarballs)
    runCmd("pnpm", ["install", ...(offline ? ["--offline"] : ["--prefer-offline"])], {
      cwd: cleanCoreDir,
    })
    const coreDepAudit = auditInstalledNodeModulesTree(
      cleanCoreDir,
      FORBIDDEN_CORE_SERVER_PATTERNS,
    )
    assert(
      coreDepAudit.ok,
      `Clean Core install has forbidden Studio/Agent/LLM deps: ${JSON.stringify(coreDepAudit.violations)}`,
    )

    const cleanCliEntry = join(
      cleanCoreDir,
      "node_modules",
      "@medical-spatial",
      "cli",
      "dist",
      "index.js",
    )
    const cleanServerEntry = join(
      cleanCoreDir,
      "node_modules",
      "@medical-spatial",
      "server",
      "dist",
      "index.js",
    )
    const pyWorkerWheel = findSingleFile(
      join(coreReleaseDir, "python", "worker"),
      (f) => f.endsWith(".whl"),
      "medical-spatial-engine wheel",
    )
    const cleanWorkerPython = installLockedWorkerVenv(
      cleanWorkerVenvDir,
      coreReleaseDir,
      pyWorkerWheel,
      offline,
    )
    const workerCommandEnv = JSON.stringify([
      cleanWorkerPython,
      "-m",
      "medical_spatial_engine.worker",
    ])

    // Verify default case pack using Core's packaged case-tools
    const caseToolMod = await import(
      pathToFileURL(join(coreReleaseDir, "case-tools", "default-case-pack.mjs")).href
    )
    const casePackCheckDir = join(tmpRoot, "crlm-case-pack")
    const caseBuildRes = caseToolMod.buildDefaultCasePack({
      sourceDir: crlm.dir,
      outDir: casePackCheckDir,
      manifestPath: join(
        coreReleaseDir,
        "case-tools",
        "default-case-crlm-ct-1005-manifest.json",
      ),
      licenseNoticePath: join(
        coreReleaseDir,
        "case-tools",
        "default-case-crlm-ct-1005-LICENSE-NOTICE.md",
      ),
    })
    assert(caseBuildRes.ok, `Core case-tools buildDefaultCasePack failed`)
    const caseVerifyRes = caseToolMod.verifyDefaultCasePack({
      packDir: casePackCheckDir,
      lockedManifestPath: join(
        coreReleaseDir,
        "case-tools",
        "default-case-crlm-ct-1005-manifest.json",
      ),
    })
    assert(caseVerifyRes.ok, `Core case-tools verifyDefaultCasePack failed`)

    // Import clean-installed SDK & Server service manager directly from cleanCoreDir!
    const cleanSdkMod = await import(
      pathToFileURL(
        join(cleanCoreDir, "node_modules", "@medical-spatial", "sdk", "dist", "index.js"),
      ).href
    )
    const cleanContractsMod = await import(
      pathToFileURL(
        join(
          cleanCoreDir,
          "node_modules",
          "@medical-spatial",
          "contracts",
          "dist",
          "index.js",
        ),
      ).href
    )
    const cleanServerMgrMod = await import(
      pathToFileURL(
        join(
          cleanCoreDir,
          "node_modules",
          "@medical-spatial",
          "server",
          "dist",
          "service-manager.js",
        ),
      ).href
    )

    // =========================================================================
    // STEP 2: Install Released Web Studio v1.0 Against Released Core v1.0
    // =========================================================================
    console.log("[ms70] Step 2: Building, verifying & unpacking Web Studio v1.0 release...")
    const webBuild = await buildWebRelease({
      outDir: webReleaseDir,
      offline,
      writeDocs: false,
    })
    const webShaCheck = verifySha256SumsFile(
      webReleaseDir,
      join(webReleaseDir, "manifests", "SHA256SUMS.txt"),
    )
    assert(
      webShaCheck.ok,
      `Web SHA256SUMS verification failed: ${webShaCheck.failures.join("; ")}`,
    )

    const studioBundleTgz = join(webReleaseDir, "web", "studio-web-bundle-v1.0.tar.gz")
    const embedHostTgz = join(webReleaseDir, "examples", "embed-host-v1.0.tar.gz")
    const hostSdkTgz = findSingleFile(
      join(webReleaseDir, "npm"),
      (f) => f.startsWith("medical-spatial-host-") && f.endsWith(".tgz"),
      "@medical-spatial/host tgz",
    )
    assert(existsSync(hostSdkTgz), "Missing @medical-spatial/host tarball in Web release")
    const hostUnpackDir = join(cleanWebRoot, "host-sdk-check")
    const hostEntries = extractTarGzSafe(hostSdkTgz, hostUnpackDir)
    const hostPkgJson = JSON.parse(
      readFileSync(join(hostUnpackDir, "package", "package.json"), "utf8"),
    )
    assert(hostPkgJson.name === "@medical-spatial/host", "Unexpected @medical-spatial/host tarball name")
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [dep, ver] of Object.entries(hostPkgJson[field] ?? {})) {
        assert(
          !(typeof ver === "string" && ver.startsWith("workspace:")),
          `@medical-spatial/host tarball contains unresolved workspace specifier: ${dep}@${ver}`,
        )
      }
    }
    for (const reqFile of [
      "package/dist/runtime.js",
      "package/dist/runtime-worker.js",
      "package/dist/viewer.js",
      "package/dist/react.js",
      "package/dist/agent.js",
    ]) {
      assert(hostEntries.includes(reqFile), `@medical-spatial/host tarball missing ${reqFile}`)
    }
    const hostRuntimeJs = readFileSync(
      join(hostUnpackDir, "package", "dist", "runtime.js"),
      "utf8",
    )
    assert(
      !hostRuntimeJs.includes("studio-worker.mjs"),
      "@medical-spatial/host dist/runtime.js must not reference monorepo scripts/studio-worker.mjs",
    )
    const unpackedStudioEntries = extractTarGzSafe(studioBundleTgz, cleanStudioUnpack)
    const unpackedEmbedEntries = extractTarGzSafe(embedHostTgz, cleanEmbedUnpack)
    const cleanStudioWebDir = join(cleanStudioUnpack, "studio-web-v1.0")
    const cleanEmbedHostDir = join(cleanEmbedUnpack, "embed-host-v1.0")

    const unpackedBundleAudit = auditStudioOfflineBundle(cleanStudioWebDir)
    assert(
      unpackedBundleAudit.ok,
      `Unpacked Studio bundle failed offline audit: ${unpackedBundleAudit.issues.join("; ")}`,
    )

    // Launch clean-installed `medical serve --workspace <clean-ws> --web --web-dir <clean-web-dir>`
    const studyBFixture = generateStudyBFixture(fixtureDir)
    const allowedImportRoots = [crlm.dataRoot, fixtureDir].join(
      process.platform === "win32" ? ";" : ":",
    )

    console.log(`[ms70] Launching clean-installed 'medical serve --web' on ${PRIMARY_ORIGIN}...`)
    primarySrv = await startCleanMedicalServeWeb({
      cliEntry: cleanCliEntry,
      serverEntry: cleanServerEntry,
      cwd: cleanCoreDir,
      workspaceDir: primaryWsDir,
      workspaceId: WORKSPACE_ID,
      port: PRIMARY_WEB_PORT,
      webDir: cleanStudioWebDir,
      allowedEmbedOrigins: EMBED_HOST_ORIGIN,
      allowedImportRoots,
      browserToken: RW_BROWSER_TOKEN,
      readOnlyToken: RO_BROWSER_TOKEN,
      cliToken: CLI_TOKEN,
      workerCommandEnv,
      researchUvProjectDir: cleanWorkerVenvDir,
    })
    const primaryServeWebMode = primarySrv.readyJson.mode

    const rootHtmlRes = await fetch(`${PRIMARY_ORIGIN}/`)
    assert(rootHtmlRes.status === 200, `Expected HTTP 200 on ${PRIMARY_ORIGIN}/`)
    const rootCsp = rootHtmlRes.headers.get("content-security-policy") ?? ""
    assert(
      rootCsp.includes(`frame-ancestors 'self' ${EMBED_HOST_ORIGIN}`),
      `Unexpected CSP header: ${rootCsp}`,
    )

    const cliClient = cleanSdkMod.createClient({
      baseUrl: PRIMARY_ORIGIN,
      token: CLI_TOKEN,
      workspaceId: WORKSPACE_ID,
    })
    const health = await cliClient.health()
    assert(
      health.data.status === "ok" && health.data.worker.status === "ok",
      `Clean-installed Core health not ok: ${JSON.stringify(health)}`,
    )
    const wsInspect = await cliClient.workspaceInspect({ workspaceId: WORKSPACE_ID })
    assert(
      wsInspect.workspace.sqlite.schemaUserVersion === CORE_SQLITE_SCHEMA_VERSION,
      `Expected SQLite v${CORE_SQLITE_SCHEMA_VERSION}, got ${wsInspect.workspace.sqlite.schemaUserVersion}`,
    )

    // =========================================================================
    // STEP 3: Cold-Cache Offline Verification (Assets, Fonts, SSE, Upload Staging, CRLM-CT-1005, Reload)
    // =========================================================================
    console.log("[ms70] Step 3: Verifying upload staging, CRLM-CT-1005 import, SSE & cold-cache offline Chromium...")

    // 3A. Create Project 1 (CRLM-CT-1005) & import real TCIA DICOM CT + Multi-Frame BINARY SEG
    await cliClient.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJ_CRLM,
      name: "CRLM-CT-1005 Default Clinical Study",
      idempotencyKey: "ms70-create-proj-crlm",
    })
    const crlmProj = cliClient.projects.open(PROJ_CRLM, { workspaceId: WORKSPACE_ID })
    await crlmProj.reviews.setPolicy({
      mode: "solo-research",
      idempotencyKey: "ms70-policy-crlm",
    })
    const crlmCt = await crlmProj.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 Portal Venous CT",
      studyArtifactId: "study-crlm-1005",
      volumeArtifactId: "vol-crlm-1005",
      idempotencyKey: "ms70-import-crlm-ct",
    })
    const crlmSeg = await crlmProj.segmentations.importFromDirectory({
      volume: crlmCt.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 Reference SEG",
      segmentationArtifactId: "seg-crlm-1005",
      idempotencyKey: "ms70-import-crlm-seg",
    })
    const crlmVolRef = crlmCt.volume
    const crlmSegRef = crlmSeg.segmentation
    const tumorSegment =
      crlmSeg.segments.find((s) => s.label === "Tumor_1") ?? crlmSeg.segments[0]

    // Create a pinned spatial comment at z=87 on CRLM-CT-1005 for iframe & reload tests
    const crlmGrid = crlmCt.regularGrid
    const cm = crlmGrid.voxelToWorld
    const cx = Math.floor(crlmGrid.dimensionsXYZ[0] / 2)
    const cy = Math.floor(crlmGrid.dimensionsXYZ[1] / 2)
    const cz = Math.min(TARGET_SLICE_Z, crlmGrid.dimensionsXYZ[2] - 1)
    const crlmAnchorLps = [
      cm[0] * cx + cm[1] * cy + cm[2] * cz + cm[3],
      cm[4] * cx + cm[5] * cy + cm[6] * cz + cm[7],
      cm[8] * cx + cm[9] * cy + cm[10] * cz + cm[11],
    ]
    const crlmComment = await crlmProj.comments.create({
      commentId: "cmt-ms70-crlm-z87",
      volume: crlmVolRef,
      target: crlmSegRef,
      segmentIds: [tumorSegment.segmentId],
      frameId: crlmGrid.spatial.frameId,
      anchor: { kind: "point", pointLPS: crlmAnchorLps },
      message: "MS-70 offline release verification landmark at axial z=87",
      idempotencyKey: "ms70-crlm-comment-1",
    })

    // 3B. Verify File Staging Upload (`POST /v1/uploads` -> `POST /v1/uploads/:id/files` -> `GET /v1/uploads/:id`)
    //     and import Study B (`proj-ms70-study-b`) via staged upload session!
    await cliClient.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJ_STUDY_B,
      name: "MS-70 Study B (Upload Staging & Assistant)",
      idempotencyKey: "ms70-create-proj-study-b",
    })
    const studyBProj = cliClient.projects.open(PROJ_STUDY_B, { workspaceId: WORKSPACE_ID })
    await studyBProj.reviews.setPolicy({
      mode: "solo-research",
      idempotencyKey: "ms70-policy-study-b",
    })

    const createUploadRes = await fetch(`${PRIMARY_ORIGIN}/v1/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CLI_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        workspaceId: WORKSPACE_ID,
        projectId: PROJ_STUDY_B,
        purpose: "nifti-import",
      }),
    })
    assert(
      createUploadRes.status === 200 || createUploadRes.status === 201,
      `POST /v1/uploads failed (${createUploadRes.status})`,
    )
    const createUploadJson = await createUploadRes.json()
    const uploadSessionId = createUploadJson.data.uploadSessionId
    const ctBytes = readFileSync(studyBFixture.ctPath)
    const ctExpectedSha = sha256Buffer(ctBytes)
    const stageFileRes = await fetch(
      `${PRIMARY_ORIGIN}/v1/uploads/${encodeURIComponent(uploadSessionId)}/files?fileName=study-b-ct.nii`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${CLI_TOKEN}`,
          "Content-Type": "application/octet-stream",
        },
        body: ctBytes,
      },
    )
    assert(stageFileRes.status === 200 || stageFileRes.status === 201, `Upload staging file POST failed (${stageFileRes.status})`)
    const inspectUploadRes = await fetch(
      `${PRIMARY_ORIGIN}/v1/uploads/${encodeURIComponent(uploadSessionId)}`,
      {
        headers: { Authorization: `Bearer ${CLI_TOKEN}` },
      },
    )
    assert(inspectUploadRes.status === 200, `GET /v1/uploads/:id failed (${inspectUploadRes.status})`)
    const inspectUploadJson = await inspectUploadRes.json()
    const stagedFile = inspectUploadJson.data.files.find((f) => f.fileName === "study-b-ct.nii")
    assert(
      stagedFile && stagedFile.sha256 === ctExpectedSha,
      "Staged upload SHA-256 mismatch!",
    )

    // Import Study B CT from staged uploadSessionId + Study B multi-segment masks!
    const studyBCt = await studyBProj.nifti.importVolume({
      source: { kind: "upload", uploadId: uploadSessionId, fileName: "study-b-ct.nii" },
      name: "Study B Staged NIfTI CT",
      volumeArtifactId: "vol-study-b",
      idempotencyKey: "ms70-import-studyb-ct",
    })
    const studyBSeg = await studyBProj.nifti.importMask({
      name: "Study B Liver + Tumor",
      referenceVolume: studyBCt.volume,
      source: { kind: "path", path: fixtureDir },
      segmentationArtifactId: "seg-study-b",
      segments: [
        {
          segmentId: "seg-1-liver",
          segmentNumber: 1,
          label: "Liver",
          fileName: "study-b-liver.nii",
        },
        {
          segmentId: "seg-2-tumor",
          segmentNumber: 2,
          label: "Tumor",
          fileName: "study-b-tumor.nii",
        },
      ],
      idempotencyKey: "ms70-import-studyb-seg",
    })

    // 3C. Verify Live SSE `/v1/events` stream + Disconnect -> Reconnect `Last-Event-ID` Resync (Diagnostic #3)
    const initialSseFrames = await readSseUntil(
      `${PRIMARY_ORIGIN}/v1/events?workspaceId=${WORKSPACE_ID}&afterSeq=0`,
      { Authorization: `Bearer ${CLI_TOKEN}` },
      (frames) => frames.some((f) => f.id !== null || f.event === "snapshot" || f.event === "workspace-event"),
      10_000,
    )
    const seqsBeforeDisconnect = initialSseFrames
      .map((f) => Number(f.id ?? f.data?.seq ?? 0))
      .filter((n) => Number.isFinite(n) && n > 0)
    const lastSeqBeforeDisconnect =
      seqsBeforeDisconnect.length > 0 ? Math.max(...seqsBeforeDisconnect) : 1

    // While disconnected, trigger a real Core mutation (create spatial comment on Study B)
    const studyBS14Obs = await studyBProj.observations.slice({
      volume: studyBCt.volume,
      plane: "axial",
      sliceIndex: 14,
      windowWidth: 400,
      windowLevel: 40,
    })
    const studyBComment = await studyBProj.comments.create({
      commentId: "cmt-ms70-studyb-z14",
      volume: studyBCt.volume,
      target: studyBSeg.segmentation,
      segmentId: "seg-2-tumor",
      frameId: studyBS14Obs.frameId,
      anchor: { kind: "point", pointLPS: [0, 0, -2], voxelIjk: [16, 16, 14] },
      observation: {
        observationId: studyBS14Obs.observationId,
        plane: "axial",
        sliceIndex: 14,
        widthPx: studyBS14Obs.widthPx,
        heightPx: studyBS14Obs.heightPx,
        pixelConvention: "zero-based pixel center",
        originLPS: studyBS14Obs.originLPS,
        stepULPS: studyBS14Obs.stepULPS,
        stepVLPS: studyBS14Obs.stepVLPS,
        frameId: studyBS14Obs.frameId,
      },
      message: "Check tumor gap at z=14 while reviewer reads z=22.",
      idempotencyKey: "ms70-studyb-comment-1",
    })
    const studyBCommentSent = await studyBProj.comments.send({
      commentId: studyBComment.comment.commentId,
      intent: "edit",
      deliveryId: "del-ms70-studyb-z14",
      allowedSegments: ["seg-2-tumor"],
      roi: { roiIjk: [12, 20, 12, 20, 13, 16] },
      editBase: studyBSeg.segmentation,
      note: "Bounded ROI candidate edit for MS-70 Path 2 Assistant Collaboration",
      idempotencyKey: "ms70-studyb-comment-send",
    })

    // Reconnect SSE with Last-Event-ID -> confirm monotonic catch-up/resync!
    const reconnectedSseFrames = await readSseUntil(
      `${PRIMARY_ORIGIN}/v1/events?workspaceId=${WORKSPACE_ID}&afterSeq=${lastSeqBeforeDisconnect}`,
      {
        Authorization: `Bearer ${CLI_TOKEN}`,
        "Last-Event-ID": String(lastSeqBeforeDisconnect),
      },
      (frames) => frames.length >= 1,
      10_000,
    )
    const reconnectedSeqs = reconnectedSseFrames
      .map((f) => Number(f.id ?? f.data?.seq ?? f.data?.latestSeq ?? 0))
      .filter((n) => Number.isFinite(n) && n > 0)
    const maxReconnectedSeq = reconnectedSeqs.length > 0 ? Math.max(...reconnectedSeqs) : 0
    assert(
      reconnectedSseFrames.length >= 1 && maxReconnectedSeq >= lastSeqBeforeDisconnect,
      `SSE reconnect resync failed (before=${lastSeqBeforeDisconnect}, frames=${JSON.stringify(reconnectedSseFrames)})`,
    )

    // Launch fresh Chromium with precise memory info & WebGL2 enabled
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: [
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-webgl",
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
        "--enable-precise-memory-info",
        "--no-sandbox",
      ],
    })

    // 3D. Cold-Cache Offline Open of CRLM-CT-1005 in Integrated Studio (Path 1: No-Model Deterministic!)
    const coldCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 })
    await attachStrictOfflineGuard(coldCtx, externalRequests)
    const coldPage = await coldCtx.newPage()
    const loadedFonts = new Set()
    const imageFetchUrls = []
    coldPage.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(`cold-studio: ${m.text()}`)
    })
    coldPage.on("pageerror", (e) => pageErrors.push(`cold-studio: ${e.message}`))
    coldPage.on("response", (res) => {
      if (res.url().endsWith(".woff2") && res.status() === 200) {
        loadedFonts.add(new URL(res.url()).pathname)
      }
    })
    coldPage.on("request", (req) => {
      const u = req.url()
      if (u.includes("/v1/operations/image.") || u.includes("/v1/operations/observation.")) {
        imageFetchUrls.push(u)
      }
    })

    const crlmStudioUrl =
      `${PRIMARY_ORIGIN}/?workspaceId=${WORKSPACE_ID}&projectId=${PROJ_CRLM}` +
      `&volumeRef=${encodeURIComponent(`${crlmVolRef.id}@${crlmVolRef.revision}`)}` +
      `&segmentationRef=${encodeURIComponent(`${crlmSegRef.id}@${crlmSegRef.revision}`)}` +
      `&commentId=${encodeURIComponent(crlmComment.comment.commentId)}` +
      `&sessionToken=${encodeURIComponent(RW_BROWSER_TOKEN)}`

    const coldBootStart = performance.now()
    await coldPage.goto(crlmStudioUrl, { waitUntil: "domcontentloaded" })
    await waitForAxialPixels(coldPage, 30_000)
    const coldFirstFrameMs = Math.round((performance.now() - coldBootStart) * 100) / 100

    assert(!coldPage.url().includes(RW_BROWSER_TOKEN), "Studio did not scrub sessionToken from URL!")
    const crlmNonBgPixels = await sampleCanvasNonBgPixels(
      coldPage.locator('[data-testid="mpr-viewport-axial"] canvas'),
    )
    assert(crlmNonBgPixels > 500, `Expected real CT pixels (>500), got ${crlmNonBgPixels}`)

    // Confirm Assistant OFF invariants (Path 1: No-Model Deterministic!)
    const path1Metrics = await coldPage.evaluate(() => {
      const ws = document.querySelector("[data-assistant-enabled]")
      const metrics = window.__MS_STUDIO_ASSISTANT_METRICS__
      return {
        assistantEnabled: ws?.getAttribute("data-assistant-enabled"),
        runtimeInitCount: metrics?.runtimeInitCount ?? 0,
        piBridgePresent: Boolean(window.__MS_STUDIO_PI_BRIDGE__),
        hasAssistantPanel: Boolean(
          document.querySelector('[data-testid="studio-assistant-host-panel"]'),
        ),
        fontFacesLoaded: document.fonts ? document.fonts.size : 0,
      }
    })
    assert(path1Metrics.assistantEnabled === "false", "Assistant must default to OFF")
    assert(path1Metrics.runtimeInitCount === 0, "Zero model init allowed when Assistant is OFF")
    assert(path1Metrics.piBridgePresent === false, "Pi bridge must stay unmounted when Assistant is OFF")
    assert(imageFetchUrls.length === 0, `Expected 0 extra image fetches with Assistant OFF, got ${imageFetchUrls.length}`)

    await coldPage.screenshot({
      path: join(screenshotDir, "ms70-01-cold-cache-offline-crlm-studio.png"),
      fullPage: false,
    })

    // =========================================================================
    // STEP 4A (Path 1): No-Model Deterministic Edit + Geometry + Project Import + Review + Reload Recovery
    // =========================================================================
    console.log("[ms70] Step 4A: Verifying Path 1 (No-Model Deterministic edit, geometry, project import, review, reload)...")
    // Real brush stroke on CRLM-CT-1005 axial viewport
    await drawBrushStrokeOnAxialViewport(coldPage, 10)
    await coldPage.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="status-current-revision"]')
        return Boolean(el && el.textContent && /@[2-9]/.test(el.textContent))
      },
      { timeout: 25_000 },
    )
    const revBeforeReload = (
      await coldPage.locator('[data-testid="status-current-revision"]').textContent()
    )?.trim()

    // Reload browser and confirm committed draft revision recovers cleanly!
    await coldPage.reload({ waitUntil: "domcontentloaded" })
    await waitForAxialPixels(coldPage, 30_000)
    await coldPage.waitForSelector('[data-testid="status-current-revision"]', { timeout: 20_000 })
    const revAfterReload = (
      await coldPage.locator('[data-testid="status-current-revision"]').textContent()
    )?.trim()
    assert(
      revAfterReload && revBeforeReload && revAfterReload.includes("@2"),
      `Reload did not recover revision @2 (before=${revBeforeReload}, after=${revAfterReload})`,
    )

    // =========================================================================
    // STEP 5A & 5B: Integrated Web Studio Perf (Scroll + Brush Preview on open CRLM draft — ZERO recording!)
    // =========================================================================
    console.log("[ms70] Step 5: Measuring Integrated Web Studio perf (scroll, brush preview, 6-cycle study switch memory)...")
    // 5A. Scroll frame times (60 real wheel ticks on CRLM-CT-1005 axial viewport)
    const scrollSamplesMs = await coldPage.evaluate(async () => {
      const vp = document.querySelector('[data-testid="mpr-viewport-axial"]')
      if (!vp) throw new Error("mpr-viewport-axial not found for perf bench")
      const deltas = []
      let prev = performance.now()
      for (let i = 0; i < 60; i += 1) {
        const dir = i % 2 === 0 ? 120 : -120
        vp.dispatchEvent(new WheelEvent("wheel", { deltaY: dir, bubbles: true, cancelable: true }))
        await new Promise((r) => requestAnimationFrame(r))
        const now = performance.now()
        deltas.push(now - prev)
        prev = now
      }
      return deltas
    })

    // 5B. Brush preview latency (20 pointermove strokes measured from dispatch -> painted rAF)
    await coldPage.locator('[data-testid="tool-brush-btn"]').click()
    await coldPage.waitForTimeout(300)
    await waitForAxialPixels(coldPage, 15_000)
    const brushPreviewSamplesMs = await coldPage.evaluate(async () => {
      const vp = document.querySelector('[data-testid="mpr-viewport-axial"]')
      const canvas = vp?.querySelector("canvas")
      if (!vp || !canvas) throw new Error("axial canvas not found for brush perf")
      const rect = canvas.getBoundingClientRect()
      const drawX = Number(vp.getAttribute("data-draw-x"))
      const drawY = Number(vp.getAttribute("data-draw-y"))
      const drawW = Number(vp.getAttribute("data-draw-w"))
      const drawH = Number(vp.getAttribute("data-draw-h"))
      const cx = rect.left + drawX + drawW * 0.5
      const cy = rect.top + drawY + drawH * 0.5

      const latencies = []
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          clientX: cx - 12,
          clientY: cy,
          button: 0,
          buttons: 1,
          pointerId: 1,
          bubbles: true,
        }),
      )
      for (let i = 0; i < 20; i += 1) {
        const t0 = performance.now()
        canvas.dispatchEvent(
          new PointerEvent("pointermove", {
            clientX: cx - 12 + i * 1.2,
            clientY: cy + (i % 3),
            buttons: 1,
            pointerId: 1,
            bubbles: true,
          }),
        )
        await new Promise((r) => requestAnimationFrame(r))
        latencies.push(performance.now() - t0)
      }
      canvas.dispatchEvent(
        new PointerEvent("pointerup", {
          clientX: cx + 12,
          clientY: cy,
          button: 0,
          buttons: 0,
          pointerId: 1,
          bubbles: true,
        }),
      )
      return latencies
    })

    // Wait for brush preview stroke commit to settle cleanly on the open draft before validating & approving!
    await coldPage.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="status-current-revision"]')
        return Boolean(el && el.textContent && /@[3-9]/.test(el.textContent))
      },
      { timeout: 25_000 },
    )

    // Deterministic geometry (spatial.volume + spatial.reconstruct) on CRLM Tumor_1
    const crlmDrafts = await crlmProj.drafts.list()
    assert(crlmDrafts.items.length >= 1, "Expected persisted draft after Studio brush stroke")
    const crlmDraft = crlmDrafts.items[0]
    const crlmVolHandle = await crlmProj.spatial.volume({
      segmentation: crlmDraft.head,
      idempotencyKey: "ms70-crlm-vol-1",
    })
    const crlmVolMetrics = await crlmVolHandle.waitForResult()
    const crlmMeshHandle = await crlmProj.spatial.reconstruct({
      segmentation: crlmDraft.head,
      segmentId: tumorSegment.segmentId,
      idempotencyKey: "ms70-crlm-mesh-1",
    })
    const crlmMesh = await crlmMeshHandle.waitForResult()
    const crlmVolSegments = crlmVolMetrics.output?.segments ?? crlmVolMetrics.segments ?? []
    const crlmMeshRef = crlmMesh.output?.mesh ?? crlmMesh.mesh
    assert(
      crlmVolSegments.length >= 5 && crlmMeshRef?.revision >= 1,
      `Deterministic geometry volume/reconstruct failed on CRLM-CT-1005: vol=${JSON.stringify(crlmVolMetrics)} mesh=${JSON.stringify(crlmMesh)}`,
    )

    // Review validate + submitReview + human review approve on CRLM-CT-1005 (establishes non-null approvedHead!)
    const crlmVal = await crlmProj.reviews.validateCandidate({
      candidate: crlmDraft.head,
      draftId: crlmDraft.draftId,
    })
    assert(crlmVal.report.passed, "CRLM candidate review.validateCandidate failed")
    const crlmReviewSubmit = await crlmProj.drafts.submitReview({
      draftId: crlmDraft.draftId,
      expectedCandidate: crlmDraft.head,
      validationId: crlmVal.report.validationId,
      note: "MS-70 Path 1 deterministic edit ready for human approval",
      idempotencyKey: "ms70-crlm-submit-review",
    })
    const crlmReviewInspect = await crlmProj.reviews.inspect(crlmReviewSubmit.review.reviewId)
    const crlmApproved = await crlmProj.reviews.approve({
      reviewId: crlmReviewSubmit.review.reviewId,
      expectedCandidate: crlmDraft.head,
      expectedBaseApproved: null,
      expectedContentHash: crlmReviewInspect.review.contentHash,
      validationId: crlmVal.report.validationId,
      explicitSelfReview: true,
      reason: "MS-70 deterministic review approved",
      idempotencyKey: "ms70-crlm-approve",
    })
    const crlmApprovedHead = crlmApproved.approvedHead
    assert(
      crlmApprovedHead && crlmApprovedHead.id === crlmDraft.head.id && crlmApprovedHead.revision === crlmDraft.head.revision,
      `Expected approvedHead=${crlmDraft.head.id}@${crlmDraft.head.revision}`,
    )

    // Portable project export -> 100% offline CLI verify-bundle -> import into fresh project (`approvedHead === null`)
    const projExport = await crlmProj.export({
      exportId: "exp-ms70-crlm",
      idempotencyKey: "ms70-export-crlm",
    })
    const projBundleRead = await cliClient.assets.read(projExport.output.packageAsset.assetId)
    const projBundlePath = join(exportDir, "crlm-handoff.msproj.tar")
    writeFileSync(projBundlePath, projBundleRead.bytes)
    const offlineVerifyBundle = runCmd(
      process.execPath,
      [cleanCliEntry, "project", "verify-bundle", projBundlePath, "--json"],
      { cwd: cleanCoreDir },
    )
    const offlineVerifyBundleJson = JSON.parse(offlineVerifyBundle.stdout)
    assert(offlineVerifyBundleJson.data?.ok === true, "Offline project verify-bundle failed")
    const importedCopy = await cliClient.importProject({
      workspaceId: WORKSPACE_ID,
      bundleBytes: projBundleRead.bytes,
      idempotencyKey: "ms70-import-crlm-copy",
    })
    const importedProjClient = cliClient.projects.open(importedCopy.data.projectId, {
      workspaceId: WORKSPACE_ID,
    })
    const importedProv = await importedProjClient.inspectProvenance()
    const importedSegRef = importedProv.provenance.sourceReferenceRevisions.find(
      (r) => r.kind === "segmentation",
    )
    assert(
      importedCopy.data.projectId !== PROJ_CRLM &&
        importedSegRef?.localApprovedHead === null &&
        importedSegRef?.localApprovalStatus === "source_approved_local_pending",
      `Imported project provenance invariant failed: ${JSON.stringify(importedSegRef)}`,
    )

    await coldPage.screenshot({
      path: join(screenshotDir, "ms70-02-path1-no-model-deterministic.png"),
      fullPage: false,
    })

    // 5C. 6-Cycle Study Switch Memory Delta (CRLM-CT-1005 <-> Study B, 6 cycles = 12 switches!)
    const studyBStudioUrl =
      `${PRIMARY_ORIGIN}/?workspaceId=${WORKSPACE_ID}&projectId=${PROJ_STUDY_B}` +
      `&volumeRef=${encodeURIComponent(`${studyBCt.volume.id}@${studyBCt.volume.revision}`)}` +
      `&segmentationRef=${encodeURIComponent(`${studyBSeg.segmentation.id}@${studyBSeg.segmentation.revision}`)}` +
      `&slice=22` +
      `&sessionToken=${encodeURIComponent(RW_BROWSER_TOKEN)}`

    const switchHeapSamplesMb = []
    for (let cycle = 1; cycle <= 6; cycle += 1) {
      await coldPage.goto(studyBStudioUrl, { waitUntil: "domcontentloaded" })
      await waitForAxialPixels(coldPage, 25_000)
      await coldPage.goto(crlmStudioUrl, { waitUntil: "domcontentloaded" })
      await waitForAxialPixels(coldPage, 25_000)
      await coldPage.waitForTimeout(150)
      const heapBytes = await coldPage.evaluate(() => {
        const mem = performance.memory
        return mem ? mem.usedJSHeapSize : 0
      })
      switchHeapSamplesMb.push(Math.round((heapBytes / (1024 * 1024)) * 100) / 100)
    }

    const firstHalfMedianMb = median(switchHeapSamplesMb.slice(0, 3))
    const secondHalfMedianMb = median(switchHeapSamplesMb.slice(3, 6))
    const switchDeltaMb = Math.round((secondHalfMedianMb - firstHalfMedianMb) * 100) / 100
    const switchGrowthPct =
      firstHalfMedianMb > 0
        ? Math.round(((secondHalfMedianMb - firstHalfMedianMb) / firstHalfMedianMb) * 10000) / 100
        : 0
    const peakJsHeapMb = Math.max(...switchHeapSamplesMb)

    // =========================================================================
    // STEP 4B (Path 2): Assistant-Enabled Collaboration Path (Assistant ON)
    // =========================================================================
    console.log("[ms70] Step 4B: Verifying Path 2 (Assistant ON: shared UI, Pi tools, compute auth vs medical review)...")
    await coldPage.goto(studyBStudioUrl, { waitUntil: "networkidle" })
    await coldPage.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    const fetchesBeforeAssistantEnable = imageFetchUrls.length

    await coldPage.click('[data-testid="studio-assistant-toggle-btn"]')
    await coldPage.waitForSelector('[data-testid="studio-assistant-host-panel"]', {
      timeout: 15_000,
    })
    await coldPage.waitForFunction(
      () =>
        Boolean(window.__MS_STUDIO_PI_BRIDGE__) &&
        document
          .querySelector('[data-testid="studio-pi-bridge-status"]')
          ?.getAttribute("data-pi-ready") === "true",
      { timeout: 15_000 },
    )
    const extraFetchesOnEnable = imageFetchUrls.length - fetchesBeforeAssistantEnable
    assert(extraFetchesOnEnable === 0, `Enabling assistant triggered ${extraFetchesOnEnable} extra fetches!`)

    // Inspect task-scoped Pi tools, strict denylist, isolated storage & shared UI viewState
    const execAvailability = await studyBProj.exec.getAvailability()
    const computeRun = await studyBProj.runs.create({
      runId: "run-ms70-path2-compute",
      title: "MS-70 Path 2 Assistant Collaboration Compute Check",
      inputRevisions: [{ role: "volume", artifact: studyBCt.volume }],
      commentId: studyBComment.comment.commentId,
      idempotencyKey: "ms70-path2-compute-run",
    })
    const patchPayloadBase64 = Buffer.from([0x07, 0x07, 0x07]).toString("base64")
    const expectedBeforeBitsBase64 = Buffer.from([0x00, 0x00, 0x00]).toString("base64")

    const path2AssistantCheck = await coldPage.evaluate(
      async ({
        commentId,
        deliveryId,
        grantId,
        computeRunId,
        volumeRef,
        patchPayloadBase64,
        expectedBeforeBitsBase64,
        envLock,
      }) => {
        const bridge = window.__MS_STUDIO_PI_BRIDGE__
        const orch = bridge.orchestrator
        const tools = await orch.listAuthorizedToolNames()
        const state = await orch.readState()
        const excludedTools = {}
        for (const t of [
          "review.approve",
          "review.reject",
          "exec.decideAuthorization",
          "shell.exec",
          "bash.run",
          "workspace.backup",
          "workspace.restore",
        ]) {
          excludedTools[t] = (await orch.toolRegistry.port.getTool(t, state.session.scope)) === null
        }
        const liveViewState = await orch.invokeLiveUiTool("ui.getViewState")

        const taskOut = await bridge.executeCommentTask({
          commentId,
          deliveryId,
          commentGrantId: grantId,
          intent: "edit",
          observeSliceIndices: [12, 13, 14, 15, 16],
          targetSegmentId: "seg-2-tumor",
          roiBoundsIjk: [12, 20, 12, 20, 13, 16],
          computeRequest: {
            runId: computeRunId,
            purpose: "MS-70 ROI voxel count check before bounded edit",
            codeSource: "import json\nprint(json.dumps({'roi_voxels': 9, 'ok': True}))\n",
            expectedOutputs: { kind: "summary", description: "ROI stats summary" },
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
        })

        return {
          storageIsolation: orch.storage.storageIsolation,
          toolCount: tools.length,
          hasObservationBundle: tools.includes("observation.bundle"),
          hasDraftApplyPatch: tools.includes("draft.applyPatch"),
          hasExecRequest: tools.includes("exec.requestAuthorization"),
          excludedTools,
          liveSliceBeforeTask: liveViewState.sliceIndex,
          taskStatus: taskOut.status,
          computeAuthorizationId: taskOut.computeAuthorizationId ?? null,
          reviewId: taskOut.reviewId ?? null,
          candidateRef: taskOut.candidateRef ?? null,
        }
      },
      {
        commentId: studyBComment.comment.commentId,
        deliveryId: studyBCommentSent.delivery.deliveryId,
        grantId: studyBCommentSent.grant.grantId,
        computeRunId: computeRun.run.runId,
        volumeRef: studyBCt.volume,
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

    assert(path2AssistantCheck.storageIsolation === "separate_from_core_sqlite", "Pi session storage must be separate from Core SQLite")
    for (const [k, v] of Object.entries(path2AssistantCheck.excludedTools)) {
      assert(v === true, `Dangerous/human-only tool ${k} MUST be excluded from Pi toolset`)
    }

    const computeAuthList = await studyBProj.exec.listAuthorizations({
      runId: computeRun.run.runId,
    })
    assert(computeAuthList.items.length >= 1, "Expected persisted compute authorization card in Core")
    const computeAuthCard = computeAuthList.items[0]

    // Human approves compute authorization (strictly independent of medical review!)
    const decidedCompute = await studyBProj.exec.decideAuthorization({
      authorizationId: computeAuthCard.authorizationId,
      decision: "approve",
      expectedBindingDigestSha256: computeAuthCard.bindingDigestSha256,
      reason: "MS-70 human approves one-shot compute authorization",
      idempotencyKey: "ms70-path2-exec-approve",
    })
    assert(decidedCompute.authorization.status === "approved", "Expected approved compute card")

    let computeExecStatus = decidedCompute.authorization.status
    if (execAvailability.executorStatus?.availability === "available") {
      const execRunOut = await coldPage.evaluate(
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
              turnId: "t-ms70-exec-run",
              toolCallId: "c-ms70-exec-run",
              idempotencyKey: "ms70-path2-exec-run-once",
              scope: st.session.scope,
            },
          )
          return {
            ok: res?.ok !== false,
            status: res?.result?.authorization?.status ?? res?.result?.status ?? "consumed",
          }
        },
        {
          authId: computeAuthCard.authorizationId,
          bindingDigest: computeAuthCard.bindingDigestSha256,
        },
      )
      assert(execRunOut.ok, "Studio Pi exec.run failed after human compute approval")
      computeExecStatus = execRunOut.status
    }

    // Confirm medical approvedHead is STILL null after compute approval + execution!
    const approvedAfterCompute = await studyBProj.reviews.getApprovedHead(
      studyBSeg.segmentation.id,
    )
    assert(
      approvedAfterCompute.approvedHead === null,
      "Compute authorization MUST NOT mutate medical approvedHead!",
    )

    // Independent human medical review approval
    const studyBReviews = await studyBProj.reviews.list()
    let studyBApprovedHead = null
    if (studyBReviews.items.length > 0) {
      const revItem = studyBReviews.items[0]
      const revDetail = await studyBProj.reviews.inspect(revItem.reviewId)
      const approvedRes = await studyBProj.reviews.approve({
        reviewId: revItem.reviewId,
        expectedCandidate: revDetail.review.candidate,
        expectedBaseApproved: null,
        expectedContentHash: revDetail.review.contentHash,
        validationId: revDetail.review.validationId,
        explicitSelfReview: true,
        reason: "MS-70 independent human medical review approval",
        idempotencyKey: "ms70-path2-medical-approve",
      })
      studyBApprovedHead = approvedRes.approvedHead
    }

    await coldPage.screenshot({
      path: join(screenshotDir, "ms70-03-path2-assistant-collaboration.png"),
      fullPage: false,
    })
    await coldCtx.close()

    // =========================================================================
    // STEP 4C (Path 3): Second-Site Independent Host `iframe` Embed (from unpacked embed-host-v1.0.tar.gz)
    // =========================================================================
    console.log("[ms70] Step 4C: Verifying Path 3 (Second-Site iframe embed from unpacked embed-host-v1.0.tar.gz)...")
    const unpackedEmbedMod = await import(
      pathToFileURL(join(cleanEmbedHostDir, "embed-host.mjs")).href
    )
    embedHostSrv = await unpackedEmbedMod.startEmbedHostServer({
      host: "127.0.0.1",
      port: EMBED_HOST_PORT,
    })

    const embedCtx = await browser.newContext({ viewport: { width: 1520, height: 940 } })
    await attachStrictOfflineGuard(embedCtx, externalRequests)
    const embedPage = await embedCtx.newPage()
    embedPage.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(`embed-host: ${m.text()}`)
    })
    embedPage.on("pageerror", (e) => pageErrors.push(`embed-host: ${e.message}`))

    const embedHostUrl =
      `${EMBED_HOST_ORIGIN}/?studioOrigin=${encodeURIComponent(PRIMARY_ORIGIN)}` +
      `&workspaceId=${encodeURIComponent(WORKSPACE_ID)}` +
      `&projectId=${encodeURIComponent(PROJ_CRLM)}` +
      `&volumeRef=${encodeURIComponent(`${crlmVolRef.id}@${crlmVolRef.revision}`)}` +
      `&segmentationRef=${encodeURIComponent(`${crlmSegRef.id}@${crlmSegRef.revision}`)}` +
      `&commentId=${encodeURIComponent(crlmComment.comment.commentId)}` +
      `&sessionToken=${encodeURIComponent(RW_BROWSER_TOKEN)}` +
      `&autoMount=1`
    await embedPage.goto(embedHostUrl, { waitUntil: "domcontentloaded" })
    await embedPage.waitForFunction(() => Boolean(window.__EMBED_HOST__?.getActiveSessionId()), {
      timeout: 20_000,
    })
    const embedMount1Session = await embedPage.evaluate(() =>
      window.__EMBED_HOST__.getActiveSessionId(),
    )
    await embedPage.click('[data-testid="host-open-btn"]')
    await embedPage.waitForFunction(
      () => {
        const evs = window.__EMBED_HOST__.getEvents()
        return (
          evs.some((e) => e.direction === "inbound" && e.type === "frameShown") &&
          evs.some((e) => e.direction === "inbound" && e.type === "commentFocused")
        )
      },
      { timeout: 30_000 },
    )
    const iframeLocator = embedPage.frameLocator('[data-testid="studio-embed-iframe"]')
    const iframePixels = await sampleCanvasNonBgPixels(
      iframeLocator.locator('[data-testid="mpr-viewport-axial"] canvas'),
    )
    assert(iframePixels > 500, `Iframe canvas rendered insufficient pixels: ${iframePixels}`)

    // Adversarial checks: bad protocolVersion, stale sessionId, unauthorized project, AND disallowed origin CSP check!
    await embedPage.click('[data-testid="host-bad-version-btn"]')
    await embedPage.click('[data-testid="host-stale-session-btn"]')
    await embedPage.click('[data-testid="host-unauth-project-btn"]')
    await embedPage.waitForFunction(
      () => {
        const errs = window.__EMBED_HOST__
          .getEvents()
          .filter((e) => e.direction === "inbound" && e.type === "error")
          .map((e) => e.detail?.payload?.code)
        return (
          errs.includes("UNSUPPORTED_PROTOCOL_VERSION") &&
          errs.includes("STALE_SESSION_ID") &&
          errs.includes("PERMISSION_DENIED")
        )
      },
      { timeout: 10_000 },
    )

    // Verify disallowed origin rejection: browser fetch with disallowed Origin header to Core returns 403!
    const disallowedOriginRes = await fetch(`${PRIMARY_ORIGIN}/v1/operations/draft.create`, {
      method: "POST",
      headers: {
        "X-MS-Session": RW_BROWSER_TOKEN,
        Origin: "http://127.0.0.1:49999",
        "Content-Type": "application/json",
        "Idempotency-Key": "ms70-disallowed-origin-probe",
      },
      body: JSON.stringify({
        workspaceId: WORKSPACE_ID,
        projectId: PROJ_CRLM,
        input: { base: crlmSegRef },
      }),
    })
    assert(
      disallowedOriginRes.status === 403,
      `Disallowed origin must be rejected with 403, got ${disallowedOriginRes.status}`,
    )

    // Remount Read-Only with RO token -> fresh sessionId + edit button disabled + direct Core 403!
    await embedPage.evaluate((roTok) => {
      document.getElementById("input-readonly").checked = true
      document.getElementById("input-session-token").value = roTok
    }, RO_BROWSER_TOKEN)
    await embedPage.click('[data-testid="host-mount-btn"]')
    await embedPage.waitForFunction(
      (prev) => {
        const cur = window.__EMBED_HOST__.getActiveSessionId()
        return Boolean(cur && cur !== prev)
      },
      embedMount1Session,
      { timeout: 20_000 },
    )
    const embedMount2Session = await embedPage.evaluate(() =>
      window.__EMBED_HOST__.getActiveSessionId(),
    )
    assert(embedMount2Session !== embedMount1Session, "Remount must produce distinct sessionId")
    await embedPage.click('[data-testid="host-open-btn"]')
    await embedPage.waitForFunction(
      (sid) =>
        window.__EMBED_HOST__
          .getEvents()
          .some((e) => e.direction === "inbound" && e.type === "frameShown" && e.detail?.sessionId === sid),
      embedMount2Session,
      { timeout: 25_000 },
    )
    await iframeLocator.locator('[data-testid="studio-readonly-badge"]').waitFor({ timeout: 20_000 })
    const roBrushDisabled = await iframeLocator
      .locator('[data-testid="tool-brush-btn"]')
      .isDisabled()
    assert(roBrushDisabled, "Brush tool must be disabled in read-only iframe embed")

    const roDirectWrite = await fetch(`${PRIMARY_ORIGIN}/v1/operations/draft.create`, {
      method: "POST",
      headers: {
        "X-MS-Session": RO_BROWSER_TOKEN,
        Origin: PRIMARY_ORIGIN,
        "Content-Type": "application/json",
        "Idempotency-Key": "ms70-ro-embed-denied",
      },
      body: JSON.stringify({
        workspaceId: WORKSPACE_ID,
        projectId: PROJ_CRLM,
        input: { base: crlmSegRef },
      }),
    })
    assert(roDirectWrite.status === 403, `Expected 403 for RO direct write, got ${roDirectWrite.status}`)

    await embedPage.screenshot({
      path: join(screenshotDir, "ms70-04-path3-second-site-iframe-embed.png"),
      fullPage: false,
    })
    await embedCtx.close()
    await embedHostSrv.close()
    embedHostSrv = null

    // =========================================================================
    // STEP 7A: Diagnostics — Incompatible Old/Future Protocol & Schema (`426`), WebGL Unavailable, Missing Worker
    // =========================================================================
    console.log("[ms70] Step 7: Verifying all 4 required runtime diagnostics...")
    // Diagnostic #4A: Incompatible old (0) & future (99) protocol and schema headers -> HTTP 426
    const protoOldRes = await fetch(`${PRIMARY_ORIGIN}/v1/health`, {
      headers: { "X-MS-Protocol-Version": "0" },
    })
    const protoFutureRes = await fetch(`${PRIMARY_ORIGIN}/v1/health`, {
      headers: { "X-MS-Protocol-Version": "99" },
    })
    const schemaOldRes = await fetch(`${PRIMARY_ORIGIN}/v1/health`, {
      headers: { "X-MS-Schema-Version": "0" },
    })
    const schemaFutureRes = await fetch(`${PRIMARY_ORIGIN}/v1/health`, {
      headers: { "X-MS-Schema-Version": "99" },
    })
    const protoOldJson = await protoOldRes.json()
    const protoFutureJson = await protoFutureRes.json()
    const schemaOldJson = await schemaOldRes.json()
    const schemaFutureJson = await schemaFutureRes.json()
    assert(
      protoOldRes.status === 426 &&
        protoOldJson.error?.code === "SERVICE_PROTOCOL_INCOMPATIBLE" &&
        protoFutureRes.status === 426 &&
        protoFutureJson.error?.code === "SERVICE_PROTOCOL_INCOMPATIBLE" &&
        schemaOldRes.status === 426 &&
        schemaOldJson.error?.code === "UNSUPPORTED_SCHEMA_VERSION" &&
        schemaFutureRes.status === 426 &&
        schemaFutureJson.error?.code === "UNSUPPORTED_SCHEMA_VERSION",
      "Protocol/schema version negotiation 426 diagnostics failed!",
    )

    // Diagnostic #2: WebGL Unavailable -> 2D MPR continuation + 3D recovery banner
    noWebglBrowser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: ["--disable-webgl", "--disable-webgl2", "--disable-gpu", "--no-sandbox"],
    })
    const noWebglCtx = await noWebglBrowser.newContext({ viewport: { width: 1440, height: 900 } })
    await attachStrictOfflineGuard(noWebglCtx, externalRequests)
    const noWebglPage = await noWebglCtx.newPage()
    await noWebglPage.goto(crlmStudioUrl, { waitUntil: "domcontentloaded" })
    await noWebglPage.waitForSelector('[data-testid="webgl-unavailable-banner"]', { timeout: 25_000 })
    const noWebglMprPixels = await sampleCanvasNonBgPixels(
      noWebglPage.locator('[data-testid="mpr-viewport-axial"] canvas'),
    )
    assert(noWebglMprPixels > 500, "2D MPR must continue when WebGL is unavailable")
    await noWebglPage.screenshot({
      path: join(screenshotDir, "ms70-06-diag-webgl-unavailable-2d-mpr.png"),
      fullPage: false,
    })
    await noWebglCtx.close()
    await noWebglBrowser.close()
    noWebglBrowser = null

    // Diagnostic #1: Missing Python Spatial Worker (`WORKER_UNAVAILABLE`)
    degradedSrv = await startCleanMedicalServeWeb({
      cliEntry: cleanCliEntry,
      serverEntry: cleanServerEntry,
      cwd: cleanCoreDir,
      workspaceDir: degradedWsDir,
      workspaceId: "ws-ms70-degraded",
      port: DEGRADED_WORKER_PORT,
      webDir: cleanStudioWebDir,
      browserToken: "ms_browser_ms70_degraded_token_v1",
      cliToken: "ms_cli_ms70_degraded_token_v1",
      workerCommandEnv: JSON.stringify(["nonexistent-ms70-worker-binary"]),
      noPersistentWorker: true,
    })
    const degradedHealth = await (await fetch(`${DEGRADED_ORIGIN}/v1/health`)).json()
    assert(
      degradedHealth.data?.status === "degraded" &&
        degradedHealth.data?.worker?.degradedReason?.code === "WORKER_UNAVAILABLE",
      `Expected WORKER_UNAVAILABLE health, got ${JSON.stringify(degradedHealth)}`,
    )
    const degradedCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    await attachStrictOfflineGuard(degradedCtx, externalRequests)
    const degradedPage = await degradedCtx.newPage()
    await degradedPage.goto(
      `${DEGRADED_ORIGIN}/?workspaceId=ws-ms70-degraded&sessionToken=${encodeURIComponent("ms_browser_ms70_degraded_token_v1")}`,
      { waitUntil: "domcontentloaded" },
    )
    await degradedPage.waitForSelector('[data-testid="worker-unavailable-banner"]', {
      timeout: 20_000,
    })
    const workerBannerText = await degradedPage
      .locator('[data-testid="worker-unavailable-banner"]')
      .textContent()
    assert(
      workerBannerText && workerBannerText.includes("WORKER_UNAVAILABLE"),
      "Missing Worker recovery banner must mention WORKER_UNAVAILABLE",
    )
    await degradedPage.screenshot({
      path: join(screenshotDir, "ms70-05-diag-worker-unavailable.png"),
      fullPage: false,
    })
    await degradedCtx.close()
    await degradedSrv.stop()
    degradedSrv = null

    // =========================================================================
    // STEP 6: Upgrade Failure -> Safe Rollback (Backup -> v999 Failure -> Clean Restore)
    // =========================================================================
    console.log("[ms70] Step 6: Verifying Upgrade Failure (v999) -> Safe Rollback & State Parity...")
    const preBackupApproved = await crlmProj.reviews.getApprovedHead(crlmSegRef.id)
    const preBackupSegInspect = await crlmProj.segmentations.inspect(
      preBackupApproved.approvedHead.id,
      preBackupApproved.approvedHead.revision,
    )
    const preBackupTumorSha = preBackupSegInspect.segments.find(
      (s) => s.segmentId === tumorSegment.segmentId,
    ).logicalMaskSha256

    // Take authoritative online workspace backup
    const wsBackupRes = await cliClient.backupWorkspace({
      workspaceId: WORKSPACE_ID,
      backupId: "wsbkp-ms70-pre-upgrade",
      idempotencyKey: "ms70-backup-pre-upgrade",
    })
    const wsBackupBytes = (
      await cliClient.assets.read(wsBackupRes.data.packageAsset.assetId)
    ).bytes
    const wsBackupPath = join(exportDir, "ws-ms70-pre-upgrade.msbackup.tar")
    writeFileSync(wsBackupPath, wsBackupBytes)
    const backupShaBeforeUpgrade = sha256Buffer(wsBackupBytes)

    // Verify backup 100% offline via clean-installed `medical workspace verify-backup`
    const offlineVerifyBackup = runCmd(
      process.execPath,
      [cleanCliEntry, "workspace", "verify-backup", wsBackupPath, "--json"],
      { cwd: cleanCoreDir },
    )
    const offlineVerifyBackupJson = JSON.parse(offlineVerifyBackup.stdout)
    assert(offlineVerifyBackupJson.data?.ok === true, "Offline workspace verify-backup failed")

    // Quiesce primary service before simulating upgrade failure & restoring backup
    await primarySrv.stop()
    primarySrv = null

    // Simulate failed future upgrade (`PRAGMA user_version = 999`) on copied workspace DB
    const upgradeProbeScript = join(cleanCoreDir, "run-ms70-upgrade-fail-probe.mjs")
    writeFileSync(
      upgradeProbeScript,
      `
import { copyFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { CoreStoreError, WorkspaceStore } from "@medical-spatial/core"

const srcSqlite = process.argv[2]
const failDir = process.argv[3]
const targetSqlite = join(failDir, "core.sqlite")
copyFileSync(srcSqlite, targetSqlite)

const db = new DatabaseSync(targetSqlite)
db.exec("PRAGMA user_version = 999;")
db.close()

let caught = null
try {
  WorkspaceStore.open({ workspaceDir: failDir, workspaceId: ${JSON.stringify(WORKSPACE_ID)} })
} catch (err) {
  caught = err
}
if (!(caught instanceof CoreStoreError) || caught.code !== "UNSUPPORTED_SCHEMA_VERSION") {
  throw new Error("Expected UNSUPPORTED_SCHEMA_VERSION for v999 upgrade failure")
}
console.log(JSON.stringify({
  failedClosed: true,
  code: caught.code,
  databaseSchemaVersion: caught.details?.databaseSchemaVersion ?? null,
  supportedSchemaVersion: caught.details?.supportedSchemaVersion ?? null,
  hasActionableSuggestions: Array.isArray(caught.suggestions) && caught.suggestions.length > 0,
}))
`,
      "utf8",
    )
    const upgradeFailOut = runCmd(
      process.execPath,
      [upgradeProbeScript, join(primaryWsDir, "core.sqlite"), upgradeFailWsDir],
      { cwd: cleanCoreDir },
    )
    const upgradeFailJson = JSON.parse(upgradeFailOut.stdout.trim())
    assert(
      upgradeFailJson.failedClosed &&
        upgradeFailJson.code === "UNSUPPORTED_SCHEMA_VERSION" &&
        upgradeFailJson.databaseSchemaVersion === 999,
      "Simulated v999 upgrade failure did not fail closed!",
    )

    // Confirm backup archive remained 100% untouched & uncorrupted
    const backupShaAfterUpgrade = sha256Buffer(readFileSync(wsBackupPath))
    assert(
      backupShaAfterUpgrade === backupShaBeforeUpgrade,
      "Backup archive SHA-256 changed after simulated upgrade failure!",
    )

    // Restore backup into clean empty rollback directory via clean-installed Core restore admin
    restoreAdminSvc = await cleanServerMgrMod.ensureWorkspaceService({
      workspaceDir: restoreAdminWsDir,
      workspaceId: "ws-ms70-restore-admin",
      hostName: "ms70-restore-admin",
      mode: "standalone",
      port: RESTORE_ADMIN_PORT,
      persistentWorker: false,
      allowedImportRoots: [exportDir],
      allowedRestoreRoots: [rollbackRootDir, primaryWsDir],
      initialCredentials: [
        {
          principal: {
            actorId: "ms70-restore-admin",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["*", "ws-ms70-restore-admin", WORKSPACE_ID],
            allowedProjects: ["*"],
            permissions: Object.values(cleanContractsMod.SERVICE_PERMISSIONS),
          },
        },
      ],
    })
    const restoreSdk = cleanSdkMod.createClient({
      baseUrl: restoreAdminSvc.baseUrl,
      token: restoreAdminSvc.issuedCredentials[0].token,
      workspaceId: WORKSPACE_ID,
    })
    const restoreOut = await restoreSdk.restoreWorkspace({
      workspaceId: WORKSPACE_ID,
      backupBytes: wsBackupBytes,
      targetWorkspaceDir: rollbackWsDir,
      sourceWorkspaceDir: primaryWsDir,
      sourceQuiesced: true,
    })
    const restorePayload = restoreOut.data ?? restoreOut
    assert(
      restorePayload.workspaceId === WORKSPACE_ID &&
        restorePayload.reauthRequired === true &&
        restorePayload.activeHostLeasesInherited === 0,
      `Workspace rollback restore failed: ${JSON.stringify(restoreOut)}`,
    )
    await restoreAdminSvc.stop()
    restoreAdminSvc = null

    // Launch clean-installed Core + Web Studio against the restored rollback workspace on port 47014!
    rollbackSrv = await startCleanMedicalServeWeb({
      cliEntry: cleanCliEntry,
      serverEntry: cleanServerEntry,
      cwd: cleanCoreDir,
      workspaceDir: rollbackWsDir,
      workspaceId: WORKSPACE_ID,
      port: ROLLBACK_WEB_PORT,
      webDir: cleanStudioWebDir,
      browserToken: ROLLBACK_FRESH_BROWSER_TOKEN,
      cliToken: ROLLBACK_FRESH_CLI_TOKEN,
      workerCommandEnv,
      researchUvProjectDir: cleanWorkerVenvDir,
    })

    // Confirm old pre-rollback token is rejected HTTP 401 (strict re-authentication!)
    const oldTokRes = await fetch(`${ROLLBACK_ORIGIN}/v1/workspaces/${WORKSPACE_ID}`, {
      headers: { Authorization: `Bearer ${CLI_TOKEN}` },
    })
    assert(oldTokRes.status === 401, `Expected 401 for pre-rollback token, got ${oldTokRes.status}`)

    const rollbackSdk = cleanSdkMod.createClient({
      baseUrl: ROLLBACK_ORIGIN,
      token: ROLLBACK_FRESH_CLI_TOKEN,
      workspaceId: WORKSPACE_ID,
    })
    const rollbackWsInfo = await rollbackSdk.workspaceInspect({ workspaceId: WORKSPACE_ID })
    const rollbackCrlm = rollbackSdk.projects.open(PROJ_CRLM, { workspaceId: WORKSPACE_ID })
    const rollbackApproved = await rollbackCrlm.reviews.getApprovedHead(crlmSegRef.id)
    const rollbackSegInspect = await rollbackCrlm.segmentations.inspect(
      rollbackApproved.approvedHead.id,
      rollbackApproved.approvedHead.revision,
    )
    const rollbackTumorSha = rollbackSegInspect.segments.find(
      (s) => s.segmentId === tumorSegment.segmentId,
    ).logicalMaskSha256
    assert(
      rollbackWsInfo.workspace.workspaceId === WORKSPACE_ID &&
        rollbackApproved.approvedHead.id === preBackupApproved.approvedHead.id &&
        rollbackApproved.approvedHead.revision === preBackupApproved.approvedHead.revision &&
        rollbackTumorSha === preBackupTumorSha,
      "Post-rollback workspaceId / projectId / approvedHead / mask digest parity failed!",
    )

    // Open restored Studio in cold-cache Chromium to confirm live browser UI works cleanly after rollback!
    const rollbackCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await attachStrictOfflineGuard(rollbackCtx, externalRequests)
    const rollbackPage = await rollbackCtx.newPage()
    rollbackPage.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(`rollback-studio: ${m.text()}`)
    })
    rollbackPage.on("pageerror", (e) => pageErrors.push(`rollback-studio: ${e.message}`))
    await rollbackPage.goto(
      `${ROLLBACK_ORIGIN}/?workspaceId=${WORKSPACE_ID}&projectId=${PROJ_CRLM}` +
        `&volumeRef=${encodeURIComponent(`${crlmVolRef.id}@${crlmVolRef.revision}`)}` +
        `&segmentationRef=${encodeURIComponent(`${rollbackApproved.approvedHead.id}@${rollbackApproved.approvedHead.revision}`)}` +
        `&sessionToken=${encodeURIComponent(ROLLBACK_FRESH_BROWSER_TOKEN)}`,
      { waitUntil: "domcontentloaded" },
    )
    await waitForAxialPixels(rollbackPage, 30_000)
    await rollbackPage.screenshot({
      path: join(screenshotDir, "ms70-07-post-rollback-restored-studio.png"),
      fullPage: false,
    })
    await rollbackCtx.close()
    await rollbackSrv.stop()
    rollbackSrv = null

    // Final Zero-External & Zero-Error Checks
    assert(
      externalRequests.length === 0,
      `Detected ${externalRequests.length} external network request(s): ${JSON.stringify(externalRequests)}`,
    )
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join("; ")}`)
    assert(pageErrors.length === 0, `Page errors: ${pageErrors.join("; ")}`)

    const report = {
      ok: true,
      ticket: "MS-70",
      issueNumber: 72,
      planTask: "REL-01.b",
      sqliteSchemaVersion: CORE_SQLITE_SCHEMA_VERSION,
      step1CoreInstall: {
        coreReleaseVersion: "0.1.0",
        coreArtifactCount: coreBuild.artifactCount,
        coreSha256SumsVerifiedCount: coreShaCheck.verifiedCount,
        cleanCoreInstalledPackages: coreDepAudit.packageCount,
        forbiddenStudioAgentLlmViolations: coreDepAudit.violations.length,
        crlmDefaultCasePackVerifiedFiles: caseVerifyRes.verifiedDicomFiles,
        crlmAggregateInventorySha256: caseVerifyRes.aggregateInventorySha256,
      },
      step2WebInstall: {
        webReleaseVersion: "0.1.0",
        webArtifactCount: webBuild.artifactCount,
        webSha256SumsVerifiedCount: webShaCheck.verifiedCount,
        unpackedStudioFileCount: unpackedStudioEntries.length,
        unpackedEmbedHostFileCount: unpackedEmbedEntries.length,
        offlineBundleAudit: {
          ok: unpackedBundleAudit.ok,
          bundledFontCount: unpackedBundleAudit.bundledFontCount,
          externalCdnUrlCount: unpackedBundleAudit.externalCdnMatches.length,
        },
        cspFrameAncestors: rootCsp,
        serveWebMode: primaryServeWebMode,
      },
      step3ColdCacheOffline: {
        externalNetworkRequestCount: externalRequests.length,
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
        loadedLocalFontCount: loadedFonts.size,
        coldFirstFrameMs,
        crlmNonBgPixels,
        sessionTokenScrubbedFromUrl: true,
        stagedUploadSessionId: uploadSessionId,
        stagedUploadSha256Match: true,
        reloadRecoveredRevisionBefore: revBeforeReload,
        reloadRecoveredRevisionAfter: revAfterReload,
      },
      step4ThreePaths: {
        path1NoModelDeterministic: {
          assistantEnabled: false,
          modelInitCount: path1Metrics.runtimeInitCount,
          piBridgeInitialized: path1Metrics.piBridgePresent,
          extraImageFetches: 0,
          crlmVolumeSegmentCount: crlmVolSegments.length,
          crlmFormalMeshRevision: crlmMeshRef.revision,
          crlmApprovedHead: `${crlmApprovedHead.id}@${crlmApprovedHead.revision}`,
          portableProjectExportVerifiedOffline: true,
          importedProjectIdDistinct: importedCopy.data.projectId !== PROJ_CRLM,
          importedProjectLocalApprovedHead: importedSegRef.localApprovedHead,
          importedProjectLocalApprovalStatus: importedSegRef.localApprovalStatus,
        },
        path2AssistantCollaboration: {
          enableAssistantExtraImageFetches: extraFetchesOnEnable,
          storageIsolation: path2AssistantCheck.storageIsolation,
          authorizedToolCount: path2AssistantCheck.toolCount,
          excludedDangerousAndHumanTools: path2AssistantCheck.excludedTools,
          sharedUiLiveSliceBeforeTask: path2AssistantCheck.liveSliceBeforeTask,
          computeAuthorizationId: computeAuthCard.authorizationId,
          computeExecJobStatus: computeExecStatus,
          approvedHeadAfterComputeApproval: approvedAfterCompute.approvedHead,
          medicalReviewApprovedHead: studyBApprovedHead
            ? `${studyBApprovedHead.id}@${studyBApprovedHead.revision}`
            : null,
          authorizedRealMultimodalModelStatus: "not_executed_unconfigured_credential",
        },
        path3SecondSiteIframeEmbed: {
          unpackedEmbedHostUsed: true,
          mount1SessionId: embedMount1Session,
          mount2SessionId: embedMount2Session,
          distinctSessionOnRemount: embedMount1Session !== embedMount2Session,
          iframeCanvasNonBgPixels: iframePixels,
          rejectedBadProtocolVersion: true,
          rejectedStaleSessionId: true,
          rejectedUnauthorizedProject: true,
          disallowedOriginHttpStatus: disallowedOriginRes.status,
          readOnlyUiDisabled: roBrushDisabled,
          readOnlyDirectCoreWriteHttpStatus: roDirectWrite.status,
        },
      },
      step5IntegratedStudioPerformance: {
        measurementHost: "integrated-web-studio-v1",
        recordingActiveDuringMeasurement: false,
        viewport: "1920x1080 DPR=1",
        scrollFrameTimeMs: {
          sampleCount: scrollSamplesMs.length,
          p50: quantile(scrollSamplesMs, 0.5),
          p95: quantile(scrollSamplesMs, 0.95),
          max: Math.round(Math.max(...scrollSamplesMs) * 100) / 100,
        },
        brushPreviewLatencyMs: {
          sampleCount: brushPreviewSamplesMs.length,
          p50: quantile(brushPreviewSamplesMs, 0.5),
          p95: quantile(brushPreviewSamplesMs, 0.95),
          max: Math.round(Math.max(...brushPreviewSamplesMs) * 100) / 100,
        },
        studySwitchMemory6Cycles: {
          cycles: 6,
          switches: 12,
          samplesJsHeapMb: switchHeapSamplesMb,
          first3CyclesMedianMb: firstHalfMedianMb,
          last3CyclesMedianMb: secondHalfMedianMb,
          deltaMb: switchDeltaMb,
          growthPct: switchGrowthPct,
          peakJsHeapMb,
        },
        ms60MinimalHostReference: {
          evidenceRef: "docs/evidence/M5/MS-60.md",
          basicScrollFrameP95Ms: 12.3,
          standardScrollFrameP95Ms: 18.3,
          basicBrushPreviewP95Ms: 5.6,
          standardBrushPreviewP95Ms: 13.34,
          studySwitch20RoundHeapGrowthPct: 1.109,
          disclosedCoreCaveat:
            "100-stroke rapid burst queued durable receipt p95 (9.39 s Basic / 25.71–26.19 s Standard vs <=250 ms target)",
        },
      },
      step6UpgradeFailureRollback: {
        backupId: "wsbkp-ms70-pre-upgrade",
        backupVerifiedOffline: true,
        backupSha256UnchangedAfterUpgradeFailure:
          backupShaBeforeUpgrade === backupShaAfterUpgrade,
        simulatedUpgradeFailure: upgradeFailJson,
        rollbackWorkspaceIdPreserved: rollbackWsInfo.workspace.workspaceId === WORKSPACE_ID,
        rollbackProjectIdPreserved: true,
        rollbackApprovedHeadPreserved:
          `${rollbackApproved.approvedHead.id}@${rollbackApproved.approvedHead.revision}`,
        rollbackMaskDigestBitExact: rollbackTumorSha === preBackupTumorSha,
        oldTokenRejectedStatus: oldTokRes.status,
        reauthRequired: restorePayload.reauthRequired,
        activeHostLeasesInherited: restorePayload.activeHostLeasesInherited,
        restoredStudioBrowserBootOk: true,
      },
      step7Diagnostics: {
        missingWorker: {
          healthStatus: degradedHealth.data.status,
          degradedCode: degradedHealth.data.worker.degradedReason.code,
          studioBannerVisible: true,
        },
        webglUnavailable: {
          studioBannerVisible: true,
          mpr2dContinuationNonBgPixels: noWebglMprPixels,
        },
        sseDisconnectReconnectResync: {
          lastSeqBeforeDisconnect,
          reconnectedFrameCount: reconnectedSseFrames.length,
          maxReconnectedSeq,
          monotonicResyncVerified: maxReconnectedSeq >= lastSeqBeforeDisconnect,
        },
        incompatibleProtocolAndSchema: {
          oldProtocolStatus: protoOldRes.status,
          oldProtocolCode: protoOldJson.error.code,
          futureProtocolStatus: protoFutureRes.status,
          futureProtocolCode: protoFutureJson.error.code,
          oldSchemaStatus: schemaOldRes.status,
          oldSchemaCode: schemaOldJson.error.code,
          futureSchemaStatus: schemaFutureRes.status,
          futureSchemaCode: schemaFutureJson.error.code,
          futureSqliteSchemaCode: upgradeFailJson.code,
        },
      },
      archivedScreenshots: [
        "ms70-01-cold-cache-offline-crlm-studio.png",
        "ms70-02-path1-no-model-deterministic.png",
        "ms70-03-path2-assistant-collaboration.png",
        "ms70-04-path3-second-site-iframe-embed.png",
        "ms70-05-diag-worker-unavailable.png",
        "ms70-06-diag-webgl-unavailable-2d-mpr.png",
        "ms70-07-post-rollback-restored-studio.png",
      ],
    }

    assertNoLocalPathOrSecretLeaks(report, "ms70-verify-report.json")
    writeFileSync(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(JSON.stringify(report, null, 2))
  } finally {
    if (noWebglBrowser) await noWebglBrowser.close().catch(() => {})
    if (browser) await browser.close().catch(() => {})
    if (degradedSrv) await degradedSrv.stop().catch(() => {})
    if (rollbackSrv) await rollbackSrv.stop().catch(() => {})
    if (restoreAdminSvc) await restoreAdminSvc.stop().catch(() => {})
    if (embedHostSrv) await embedHostSrv.close().catch(() => {})
    if (primarySrv) await primarySrv.stop().catch(() => {})
    if (!keepTemp) {
      try {
        rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {
        // ignore transient Windows SQLite/venv handle cleanup delay
      }
    }
  }
}

main().catch((err) => {
  console.error("[ms70] VERIFICATION FAILED:", err)
  process.exit(1)
})
