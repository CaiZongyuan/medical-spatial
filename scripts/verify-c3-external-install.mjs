#!/usr/bin/env node
/**
 * Ticket C3: 4-Directory Clean Out-of-Repo External Tarball & Wheel Install Verifier.
 *
 * Packs (or consumes) ONE shared batch of Core + Web release artifacts and installs
 * them into 4 completely isolated temporary directories outside the monorepo:
 *   - Dir 1 (Tier 1): Headless Core + CLI + Python SDK + Python Spatial Worker
 *   - Dir 2 (Tier 2): Native DOM Host (@medical-spatial/contracts, spatial, sdk, imaging)
 *   - Dir 3 (Tier 3): Studio Web Bundle + @medical-spatial/host (zero monorepo paths, readOnly 403)
 *   - Dir 4 (Optional): @medical-spatial/agent-sdk + @medical-spatial/agent-sdk-ui
 *
 * Enforces zero `workspace:*` specifiers, zero forbidden dependency leaks, zero local path leaks,
 * and cleans up all child processes and temporary directories on exit.
 *
 * Usage:
 *   node scripts/verify-c3-external-install.mjs [--out <report.json>] [--keep-temp]
 *     [--core-dir <existing-core-release>] [--web-dir <existing-web-release>]
 */
import { spawn, spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { chromium } from "playwright-core"
import { buildCoreRelease } from "./build-core-release.mjs"
import { buildWebRelease } from "./build-web-release.mjs"
import {
  FORBIDDEN_CORE_SERVER_PATTERNS,
  FORBIDDEN_PYTHON_SDK_BASE_MODULES,
  assertNoLocalPathOrSecretLeaks,
  auditInstalledNodeModulesTree,
  parsePnpmLockCoreProductionDeps,
} from "./core-release-lib.mjs"
import {
  auditStudioOfflineBundle,
  extractTarGzSafe,
  verifySha256SumsFile,
} from "./web-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")

export const FORBIDDEN_TIER2_PATTERNS = Object.freeze([
  /^@medical-spatial\/server$/,
  /^@medical-spatial\/core$/,
  /^@medical-spatial\/cli$/,
  /^@medical-spatial\/studio$/,
  /^@medical-spatial\/host$/,
  /^@medical-spatial\/agent-sdk$/,
  /^@medical-spatial\/agent-sdk-ui$/,
  /^hono$/,
  /^@hono\//,
  /^react$/,
  /^react-dom$/,
  /^@ui-sdk\//,
  /^shadcn$/,
  /^better-sqlite3$/,
  /^@earendil-works\//,
  /^openai$/,
  /^@anthropic-ai\//,
  /^@google\/genai$/,
])

export const FORBIDDEN_TIER3_HOST_PATTERNS = Object.freeze([
  /^@medical-spatial\/server$/,
  /^@medical-spatial\/core$/,
  /^@medical-spatial\/sdk$/,
  /^@medical-spatial\/cli$/,
  /^@medical-spatial\/studio$/,
  /^@medical-spatial\/imaging$/,
  /^@medical-spatial\/agent-sdk$/,
  /^@medical-spatial\/agent-sdk-ui$/,
  /^hono$/,
  /^@hono\//,
  /^better-sqlite3$/,
  /^@cornerstonejs\//,
  /^@kitware\/vtk\.js$/,
  /^@ui-sdk\//,
  /^shadcn$/,
  /^react-dom$/,
  /^@earendil-works\//,
  /^openai$/,
  /^@anthropic-ai\//,
  /^@google\/genai$/,
])

export const FORBIDDEN_DIR4_AGENT_PATTERNS = Object.freeze([
  /^@medical-spatial\/server$/,
  /^@medical-spatial\/core$/,
  /^@medical-spatial\/cli$/,
  /^@medical-spatial\/studio$/,
  /^@medical-spatial\/imaging$/,
  /^@medical-spatial\/host$/,
  /^hono$/,
  /^@hono\//,
  /^better-sqlite3$/,
  /^@cornerstonejs\//,
  /^@kitware\/vtk\.js$/,
  /^openai$/,
  /^@anthropic-ai\//,
  /^@google\/genai$/,
])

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
  if (!cond) throw new Error(`C3 EXTERNAL INSTALL ASSERTION FAILED: ${msg}`)
}

function cleanEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of FORBIDDEN_OFFLINE_ENV_KEYS) delete env[key]
  env.UV_DEFAULT_INDEX = env.UV_DEFAULT_INDEX ?? "https://pypi.org/simple"
  return { ...env, ...extra }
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

function toFileSpec(absPath) {
  return `file:${absPath.replaceAll("\\", "/")}`
}

function venvPythonPath(venvDir) {
  return process.platform === "win32"
    ? join(venvDir, "Scripts", "python.exe")
    : join(venvDir, "bin", "python")
}

function findSingleFile(dir, predicate, label) {
  const match = readdirSync(dir).find(predicate)
  if (!match) {
    throw new Error(`Expected ${label} in ${dir}, found: ${readdirSync(dir).join(", ")}`)
  }
  return join(dir, match)
}

/**
 * Walks an installed `node_modules` directory (including pnpm `.pnpm` store links)
 * and rejects any `package.json` containing an unresolved `workspace:*` protocol specifier.
 */
export function scanInstalledNodeModulesForWorkspaceProtocol(projectDir) {
  const nmDir = join(projectDir, "node_modules")
  const violations = []
  let inspectedPackageJsonCount = 0

  function walk(dir, depth) {
    if (!existsSync(dir) || depth > 8) return
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        if (entry === ".bin") continue
        walk(full, depth + 1)
      } else if (entry === "package.json") {
        inspectedPackageJsonCount += 1
        try {
          const pkg = JSON.parse(readFileSync(full, "utf8"))
          for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
            const deps = pkg[field] ?? {}
            for (const [dep, ver] of Object.entries(deps)) {
              if (typeof ver === "string" && ver.startsWith("workspace:")) {
                violations.push({
                  package: pkg.name ?? entry,
                  field,
                  dependency: dep,
                  specifier: ver,
                })
              }
            }
          }
        } catch {
          // ignore malformed non-package json
        }
      }
    }
  }

  walk(nmDir, 0)
  return {
    ok: violations.length === 0,
    inspectedPackageJsonCount,
    violations,
  }
}

export function auditExternalDirectory(projectDir, forbiddenPatterns) {
  const depAudit = auditInstalledNodeModulesTree(projectDir, forbiddenPatterns)
  const wsAudit = scanInstalledNodeModulesForWorkspaceProtocol(projectDir)
  return {
    ok: depAudit.ok && wsAudit.ok,
    packageCount: depAudit.packageCount,
    inspectedPackageJsonCount: wsAudit.inspectedPackageJsonCount,
    forbiddenViolations: depAudit.violations,
    workspaceProtocolViolations: wsAudit.violations,
  }
}

function writeStandalonePnpmProject(dir, name, deps, extraWorkspaceLines = [], extraOverrides = {}) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name, private: true, type: "module", dependencies: deps }, null, 2)}\n`,
    "utf8",
  )
  const mergedOverrides = { ...extraOverrides, ...deps }
  const overrides = Object.entries(mergedOverrides)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `  '${k}': '${v}'`)
  const wsYaml = [
    "overrides:",
    ...overrides,
    ...extraWorkspaceLines,
    "",
  ].join("\n")
  writeFileSync(join(dir, "pnpm-workspace.yaml"), wsYaml, "utf8")
}

function installLockedPythonVenv({ envDir, lockFile, pyprojectFile, wheelPath, offline = true }) {
  mkdirSync(envDir, { recursive: true })
  copyFileSync(lockFile, join(envDir, "uv.lock"))
  copyFileSync(pyprojectFile, join(envDir, "pyproject.toml"))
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
    wheelPath,
  ])
  return pyExe
}

function findChromiumExecutable() {
  if (process.env.MS_CHROMIUM_PATH && existsSync(process.env.MS_CHROMIUM_PATH)) {
    return process.env.MS_CHROMIUM_PATH
  }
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

function contentTypeForExt(ext) {
  switch (ext.toLowerCase()) {
    case ".html": return "text/html; charset=utf-8"
    case ".js":
    case ".mjs": return "application/javascript; charset=utf-8"
    case ".css": return "text/css; charset=utf-8"
    case ".json": return "application/json; charset=utf-8"
    case ".wasm": return "application/wasm"
    default: return "application/octet-stream"
  }
}

function makeSyntheticNiftiBuffer({ dimsXYZ, spacingXYZ, originLps, fillHu }) {
  const [nx, ny, nz] = dimsXYZ
  const [sx, sy, sz] = spacingXYZ
  const [ox, oy, oz] = originLps
  const voxels = nx * ny * nz
  const hdr = new ArrayBuffer(352)
  const dv = new DataView(hdr)
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, 4, true)
  dv.setInt16(72, 16, true)
  dv.setFloat32(76, 1.0, true)
  dv.setFloat32(80, sx, true)
  dv.setFloat32(84, sy, true)
  dv.setFloat32(88, sz, true)
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, 1.0, true)
  dv.setFloat32(116, 0.0, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  const row0 = [-sx, 0, 0, -ox]
  const row1 = [0, -sy, 0, -oy]
  const row2 = [0, 0, sz, oz]
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, row0[i], true)
    dv.setFloat32(296 + i * 4, row1[i], true)
    dv.setFloat32(312 + i * 4, row2[i], true)
  }
  new Uint8Array(hdr, 344, 4).set(new TextEncoder().encode("n+1\0"))
  const raw = new Int16Array(voxels)
  raw.fill(fillHu)
  const out = Buffer.alloc(352 + raw.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(new Uint8Array(raw.buffer), 352)
  return out
}

function startLoopbackServer(handler) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer(handler)
    server.on("error", rejectStart)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      resolveStart({
        origin: `http://127.0.0.1:${port}`,
        port,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

async function startCleanHeadlessCore({
  cliEntry,
  serverEntry,
  cwd,
  workspaceDir,
  workspaceId,
  cliToken,
  workerCommandEnv,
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
    "0",
    "--server-entry",
    serverEntry,
    "--cli-token",
    cliToken,
    "--json",
  ]
  const child = spawn(process.execPath, args, {
    cwd,
    env: cleanEnv({ MS_WORKER_COMMAND: workerCommandEnv }),
    stdio: ["ignore", "pipe", "pipe"],
  })

  let stdoutBuf = ""
  let stderrBuf = ""
  let readyBaseUrl = null
  child.stdout.on("data", (d) => {
    stdoutBuf += d.toString("utf8")
  })
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString("utf8")
  })

  const stop = async () => {
    if (child.exitCode !== null) return
    if (readyBaseUrl) {
      try {
        await fetch(`${readyBaseUrl}/v1/admin/shutdown`, {
          method: "POST",
          headers: { Authorization: `Bearer ${cliToken}` },
          signal: AbortSignal.timeout(4_000),
        })
      } catch {
        // fall through to kill
      }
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
  }

  try {
    const readyJson = await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(
          new Error(
            `Clean headless medical serve timed out.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`,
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
            // continue waiting
          }
        }
      }
      child.stdout.on("data", check)
      child.on("exit", (code) => {
        clearTimeout(timer)
        rejectReady(
          new Error(
            `Clean headless medical serve exited early (${code}).\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`,
          ),
        )
      })
    })
    readyBaseUrl = readyJson.baseUrl
    assertNoLocalPathOrSecretLeaks(readyJson, "dir1 headless medical serve --json")
    return { readyJson, stop }
  } catch (err) {
    await stop()
    throw err
  }
}

export async function runC3ExternalInstallVerification(options = {}) {
  const keepTemp = Boolean(options.keepTemp)
  const offline = options.offline !== false
  const tmpRoot = mkdtempSync(join(tmpdir(), "ms-c3-external-"))
  const batchRoot = join(tmpRoot, "release-batch")
  const coreReleaseDir = options.coreDir
    ? resolve(options.coreDir)
    : join(batchRoot, "core-dist")
  const webReleaseDir = options.webDir
    ? resolve(options.webDir)
    : join(batchRoot, "web-dist")

  const dir1Root = join(tmpRoot, "dir1-headless-core")
  const dir1WorkerVenv = join(tmpRoot, "dir1-worker-venv")
  const dir1PySdkVenv = join(tmpRoot, "dir1-pysdk-venv")
  const dir1Ws = join(tmpRoot, "dir1-workspace")
  const dir2Root = join(tmpRoot, "dir2-native-dom-host")
  const dir3Root = join(tmpRoot, "dir3-studio-host-tier3")
  const dir3StudioUnpack = join(dir3Root, "studio-web")
  const dir3Ws = join(tmpRoot, "dir3-workspace")
  const dir4Root = join(tmpRoot, "dir4-optional-agent-sdk")

  let dir1Srv = null
  let dir2CoreSvc = null
  let dir2HttpSrv = null
  let dir3HostSrv = null
  let browser = null

  try {
    // 0. Pack shared Core + Web release batch & verify SHA256SUMS.txt
    if (!options.coreDir) {
      await buildCoreRelease({ outDir: coreReleaseDir, offline, writeDocs: false })
    }
    if (!options.webDir) {
      await buildWebRelease({ outDir: webReleaseDir, offline, writeDocs: false })
    }

    const coreShaCheck = verifySha256SumsFile(
      coreReleaseDir,
      join(coreReleaseDir, "manifests", "SHA256SUMS.txt"),
    )
    assert(coreShaCheck.ok, `Core SHA256SUMS failed: ${coreShaCheck.failures.join("; ")}`)
    const webShaCheck = verifySha256SumsFile(
      webReleaseDir,
      join(webReleaseDir, "manifests", "SHA256SUMS.txt"),
    )
    assert(webShaCheck.ok, `Web SHA256SUMS failed: ${webShaCheck.failures.join("; ")}`)

    const coreNpmDir = join(coreReleaseDir, "npm")
    const webNpmDir = join(webReleaseDir, "npm")
    const findTgz = (dir, prefix) =>
      findSingleFile(dir, (f) => f.startsWith(prefix) && f.endsWith(".tgz"), `${prefix}*.tgz`)
    const findTgzRe = (dir, re, label) => findSingleFile(dir, (f) => re.test(f), label)

    const tarballs = {
      contracts: findTgz(coreNpmDir, "medical-spatial-contracts-"),
      spatial: findTgz(coreNpmDir, "medical-spatial-spatial-"),
      core: findTgz(coreNpmDir, "medical-spatial-core-"),
      sdk: findTgz(coreNpmDir, "medical-spatial-sdk-"),
      studyModules: findTgz(coreNpmDir, "medical-spatial-study-modules-"),
      cli: findTgz(coreNpmDir, "medical-spatial-cli-"),
      server: findTgz(coreNpmDir, "medical-spatial-server-"),
      imaging: findTgz(coreNpmDir, "medical-spatial-imaging-"),
      host: findTgz(webNpmDir, "medical-spatial-host-"),
      agentSdk: findTgzRe(webNpmDir, /^medical-spatial-agent-sdk-\d.*\.tgz$/, "medical-spatial-agent-sdk-<ver>.tgz"),
      agentSdkUi: findTgz(webNpmDir, "medical-spatial-agent-sdk-ui-"),
    }

    const pyWorkerWheel = findSingleFile(
      join(coreReleaseDir, "python", "worker"),
      (f) => f.endsWith(".whl"),
      "medical-spatial-engine wheel",
    )
    const pySdkWheel = findSingleFile(
      join(coreReleaseDir, "python", "sdk"),
      (f) => f.endsWith(".whl"),
      "medical-spatial sdk wheel",
    )

    // =========================================================================
    // DIR 1: Tier 1 — Headless Core + CLI + Python SDK
    // =========================================================================
    writeStandalonePnpmProject(
      dir1Root,
      "c3-dir1-headless-core",
      {
        "@medical-spatial/contracts": toFileSpec(tarballs.contracts),
        "@medical-spatial/spatial": toFileSpec(tarballs.spatial),
        "@medical-spatial/core": toFileSpec(tarballs.core),
        "@medical-spatial/sdk": toFileSpec(tarballs.sdk),
        "@medical-spatial/study-modules": toFileSpec(tarballs.studyModules),
        "@medical-spatial/cli": toFileSpec(tarballs.cli),
        "@medical-spatial/server": toFileSpec(tarballs.server),
      },
      ["minimumReleaseAgeExclude:", "  - '@hono/node-server@2.1.13'"],
    )
    runCmd("pnpm", ["install", ...(offline ? ["--offline"] : ["--prefer-offline"])], {
      cwd: dir1Root,
    })
    const dir1Audit = auditExternalDirectory(dir1Root, FORBIDDEN_CORE_SERVER_PATTERNS)
    assert(
      dir1Audit.ok,
      `Dir 1 audit failed: ${JSON.stringify(dir1Audit)}`,
    )

    const dir1WorkerPython = installLockedPythonVenv({
      envDir: dir1WorkerVenv,
      lockFile: join(coreReleaseDir, "locks", "spatial-engine.uv.lock"),
      pyprojectFile: join(coreReleaseDir, "locks", "spatial-engine.pyproject.toml"),
      wheelPath: pyWorkerWheel,
      offline,
    })
    const dir1PySdkPython = installLockedPythonVenv({
      envDir: dir1PySdkVenv,
      lockFile: join(coreReleaseDir, "locks", "sdk-python.uv.lock"),
      pyprojectFile: join(coreReleaseDir, "locks", "sdk-python.pyproject.toml"),
      wheelPath: pySdkWheel,
      offline,
    })

    // Verify base Python SDK venv has ZERO heavy worker modules
    const pyModCheck = runCmd(
      dir1PySdkPython,
      [
        "-c",
        `import importlib.util, json; mods = ${JSON.stringify([...FORBIDDEN_PYTHON_SDK_BASE_MODULES])}; found = [m for m in mods if importlib.util.find_spec(m) is not None]; print(json.dumps({"forbiddenFound": found}))`,
      ],
      { cwd: dir1Root },
    )
    const pyForbidden = JSON.parse(pyModCheck.stdout.trim()).forbiddenFound
    assert(
      pyForbidden.length === 0,
      `Base Python SDK venv unexpectedly has forbidden modules: ${pyForbidden.join(", ")}`,
    )

    mkdirSync(dir1Ws, { recursive: true })
    const dir1CliEntry = join(
      dir1Root,
      "node_modules",
      "@medical-spatial",
      "cli",
      "dist",
      "index.js",
    )
    const dir1ServerIndexEntry = join(
      dir1Root,
      "node_modules",
      "@medical-spatial",
      "server",
      "dist",
      "index.js",
    )
    const dir1ServerManagerEntry = join(
      dir1Root,
      "node_modules",
      "@medical-spatial",
      "server",
      "dist",
      "service-manager.js",
    )
    const dir1CliToken = "ms_cli_c3_external_dir1_token_v1"
    const dir1WsId = "ws-c3-dir1-headless"

    dir1Srv = await startCleanHeadlessCore({
      cliEntry: dir1CliEntry,
      serverEntry: dir1ServerIndexEntry,
      cwd: dir1Root,
      workspaceDir: dir1Ws,
      workspaceId: dir1WsId,
      cliToken: dir1CliToken,
      workerCommandEnv: JSON.stringify([
        dir1WorkerPython,
        "-m",
        "medical_spatial_engine.worker",
      ]),
    })

    const cliEnv = {
      MS_SERVICE_URL: dir1Srv.readyJson.baseUrl,
      MS_TOKEN: dir1CliToken,
      MS_WORKSPACE_ID: dir1WsId,
    }
    const cliHealth = JSON.parse(
      runCmd(process.execPath, [dir1CliEntry, "health", "--json"], {
        cwd: dir1Root,
        env: cliEnv,
      }).stdout,
    )
    assert(cliHealth.ok === true && cliHealth.data?.worker?.status === "ok", "Dir 1 CLI health failed")

    const idsOnlyOut = runCmd(
      process.execPath,
      [dir1CliEntry, "operations", "list", "--authorized", "--ids-only", "--json"],
      { cwd: dir1Root, env: cliEnv },
    ).stdout
    const idsOnlyBytes = Buffer.byteLength(idsOnlyOut, "utf8")
    const idsOnlyJson = JSON.parse(idsOnlyOut)
    assert(idsOnlyJson.ok === true && Array.isArray(idsOnlyJson.data?.operationIds), "Dir 1 --ids-only failed")
    assert(idsOnlyBytes <= 6144, `Dir 1 --ids-only payload exceeded 6 KB (${idsOnlyBytes} B)`)

    const summaryOut = runCmd(
      process.execPath,
      [dir1CliEntry, "operations", "list", "--authorized", "--summary", "--json"],
      { cwd: dir1Root, env: cliEnv },
    ).stdout
    const summaryBytes = Buffer.byteLength(summaryOut, "utf8")
    const summaryJson = JSON.parse(summaryOut)
    assert(summaryJson.ok === true && Array.isArray(summaryJson.data?.operations), "Dir 1 --summary failed")

    // Python SDK smoke test strictly from dir1PySdkVenv against Dir 1 live Core
    const pySmokeScript = `
import json, sys
from medical_spatial import MedicalSpatialClient, contains_local_filesystem_path
client = MedicalSpatialClient(base_url=sys.argv[1], token=sys.argv[2], workspace_id=sys.argv[3])
health = client.health()
health_data = health.get("data", health)
created = client.projects.create("C3 PySDK Smoke", project_id="proj-c3-pysdk", idempotency_key="c3-pysdk-proj-1")
listed = client.projects.list()
proj_ids = [p["projectId"] for p in listed.get("items", [])]
out = {
  "ok": health_data.get("status") == "ok" and "proj-c3-pysdk" in proj_ids,
  "workerStatus": health_data.get("worker", {}).get("status"),
  "projectCount": listed.get("totalCount", 0),
  "createdProjectId": created["projectId"],
  "pathLeak": contains_local_filesystem_path(json.dumps(health)),
}
print(json.dumps(out))
`
    const pySmokeRes = JSON.parse(
      runCmd(
        dir1PySdkPython,
        ["-c", pySmokeScript, dir1Srv.readyJson.baseUrl, dir1CliToken, dir1WsId],
        { cwd: dir1Root },
      ).stdout.trim(),
    )
    assert(pySmokeRes.ok === true && pySmokeRes.pathLeak === false, `Dir 1 Python SDK smoke failed: ${JSON.stringify(pySmokeRes)}`)

    await dir1Srv.stop()
    dir1Srv = null

    // =========================================================================
    // DIR 2: Tier 2 — Native DOM Host in REAL Chromium against Dir 1 Installed Core
    // =========================================================================
    const lockedCoreDeps = parsePnpmLockCoreProductionDeps(REPO_ROOT)
    const dir2VersionCounts = new Map()
    for (const p of [...lockedCoreDeps.serverGraph.packages, ...lockedCoreDeps.browserGraph.packages]) {
      if (!dir2VersionCounts.has(p.name)) dir2VersionCounts.set(p.name, new Set())
      dir2VersionCounts.get(p.name).add(p.version)
    }
    const dir2LockedOverrides = {}
    for (const [pkgName, verSet] of dir2VersionCounts.entries()) {
      if (verSet.size === 1) {
        dir2LockedOverrides[pkgName] = [...verSet][0]
      }
    }
    writeStandalonePnpmProject(
      dir2Root,
      "c3-dir2-native-dom-host",
      {
        "@medical-spatial/contracts": toFileSpec(tarballs.contracts),
        "@medical-spatial/spatial": toFileSpec(tarballs.spatial),
        "@medical-spatial/sdk": toFileSpec(tarballs.sdk),
        "@medical-spatial/imaging": toFileSpec(tarballs.imaging),
      },
      ["allowBuilds:", "  core-js-pure: false"],
      dir2LockedOverrides,
    )
    runCmd("pnpm", ["install", ...(offline ? ["--offline"] : ["--prefer-offline"])], {
      cwd: dir2Root,
    })
    const dir2Audit = auditExternalDirectory(dir2Root, FORBIDDEN_TIER2_PATTERNS)
    assert(dir2Audit.ok, `Dir 2 audit failed: ${JSON.stringify(dir2Audit)}`)

    // Build a minimal Tier 2 browser app strictly from Dir 2's installed tarballs
    const dir2AppDir = join(dir2Root, "app")
    mkdirSync(dir2AppDir, { recursive: true })
    writeFileSync(
      join(dir2AppDir, "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><title>C3 Tier 2 External Host</title></head><body style="margin:0;background:#111"><div id="viewer-root" style="width:960px;height:640px"></div><script type="module" src="/main.js"></script></body></html>\n`,
      "utf8",
    )
    const dir2MainSource = `
import { NiftiVolumePayloadSchema, VolumePayloadSchema } from "@medical-spatial/contracts"
import { euclideanDistance3D, voxelToWorldLPS } from "@medical-spatial/spatial"
import { createClient } from "@medical-spatial/sdk"
import {
  computeEuclideanDistanceLPSMm,
  getGlobalCornerstoneAnnotationCount,
  getGlobalCornerstoneToolGroupCount,
  mountViewer,
} from "@medical-spatial/imaging"

function makeRealCoreDataSource(project) {
  return {
    id: "ext-tier2-core:" + project.projectId,
    projectId: project.projectId,
    workspaceId: project.workspaceId,
    async getVolumeMetadata(volume, opts) {
      const detail = await project.artifacts.getRevision(volume.id, volume.revision, { signal: opts?.signal })
      const nifti = NiftiVolumePayloadSchema.safeParse(detail.revision.payload)
      const grid = nifti.success ? nifti.data.regularGrid : VolumePayloadSchema.parse(detail.revision.payload).grid
      const slope = nifti.success ? nifti.data.rescaleSlope : 1
      const intercept = nifti.success ? nifti.data.rescaleIntercept : 0
      return {
        volumeRef: { id: volume.id, revision: volume.revision },
        name: detail.artifact.name,
        grid,
        geometryCapability: "3d-regular-grid",
        defaultRescaleSlope: slope,
        defaultRescaleIntercept: intercept,
        initialCrosshairVoxel: [16, 16, Math.floor(grid.dimensionsXYZ[2] / 2)],
      }
    },
    async readAxialSlice(volume, sliceIndex, opts) {
      const res = await project.volumes.readAxialSlice(volume.id, volume.revision, sliceIndex, { signal: opts?.signal })
      return {
        sliceIndex: res.sliceIndex,
        width: res.width,
        height: res.height,
        dtype: res.dtype,
        rawValues: res.rawValues,
        rawInt16: res.rawInt16.length > 0 ? res.rawInt16 : undefined,
        huFloat32: res.huFloat32,
        rescaleSlope: res.rescaleSlope,
        rescaleIntercept: res.rescaleIntercept,
        byteLength: res.byteLength,
        httpStatus: res.httpStatus,
        contentRange: res.contentRange,
      }
    },
    async readAxialSliceBatch(volume, sliceIndices, opts) {
      return Promise.all(sliceIndices.map((z) => this.readAxialSlice(volume, z, opts)))
    },
  }
}

window.__RUN_TIER2_E2E__ = async ({ baseUrl, sessionToken, workspaceId, volARef, volBRef }) => {
  const client = createClient({ baseUrl, sessionToken, workspaceId })
  const projA = client.projects.open("proj-tier2-a")
  const projB = client.projects.open("proj-tier2-b")
  const dsA = makeRealCoreDataSource(projA)
  const dsB = makeRealCoreDataSource(projB)

  const container = document.getElementById("viewer-root")
  const viewer = mountViewer({
    container,
    dataSource: dsA,
    layout: "mpr-3plane",
    autoHydrateMpr: true,
    volumeBackingMode: "bounded-lazy-mpr",
  })

  const stA = await viewer.open(volARef, { hydrateMpr: true, waitForMpr: true })
  if (stA.stage !== "mpr-ready" || stA.firstFrameCount < 1 || stA.crosshair?.hu !== 77) {
    throw new Error("Study A failed real Core load: " + JSON.stringify({ stage: stA.stage, firstFrameCount: stA.firstFrameCount, hu: stA.crosshair?.hu }))
  }

  // Real Core 5.000000 mm distance measurement via installed @medical-spatial/sdk (annotation.createPoint x2 + spatial.distance)
  const gridA = stA.grid
  const pA = voxelToWorldLPS(gridA, [10, 10, 8])
  const pB = voxelToWorldLPS(gridA, [16, 18, 8]) // dx=3.0mm, dy=4.0mm, dz=0mm => 5.000000 mm
  const lmA = await projA.annotations.createPoint({
    label: "T2_LM_A",
    pointLPS: pA,
    frameId: gridA.spatial.frameId,
    referenceArtifact: volARef,
    idempotencyKey: "ext-t2-lm-a",
  })
  const lmB = await projA.annotations.createPoint({
    label: "T2_LM_B",
    pointLPS: pB,
    frameId: gridA.spatial.frameId,
    referenceArtifact: volARef,
    idempotencyKey: "ext-t2-lm-b",
  })
  const distHandle = await projA.spatial.distance({
    definition: "point-to-point",
    pointA: { kind: "landmark", annotation: lmA.annotation },
    pointB: { kind: "landmark", annotation: lmB.annotation },
    idempotencyKey: "ext-t2-dist-5mm",
  })
  const coreDist = await distHandle.waitForResult({ pollIntervalMs: 30, timeoutMs: 30_000 })
  const spatialDistMm = euclideanDistance3D(pA, pB)
  const imagingDistMm = computeEuclideanDistanceLPSMm(pA, pB)
  const coreDistErrorMm = Math.max(
    Math.abs(coreDist.distanceMm - 5.0),
    Math.abs(spatialDistMm - 5.0),
    Math.abs(imagingDistMm - 5.0),
  )
  if (coreDistErrorMm > 1e-6) {
    throw new Error("Core 5mm distance parity error: " + coreDistErrorMm)
  }

  // Activate @cornerstonejs/tools LengthTool & hydrate Core measurement so pre-dispose telemetry is genuinely > 0
  viewer.setInteractionMode("length")
  const hydrated = viewer.hydrateCoreDistanceMeasurements([
    {
      measurementRef: coreDist.measurement,
      pointALps: coreDist.pointA,
      pointBLps: coreDist.pointB,
      distanceMm: coreDist.distanceMm,
      unit: coreDist.output.unit,
      frameId: coreDist.output.frameId,
      labelA: "T2_LM_A",
      labelB: "T2_LM_B",
    },
  ])
  if (hydrated.length !== 1) throw new Error("Expected 1 hydrated Core distance measurement")

  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const preTel = viewer.snapshot().telemetry
  const preDispose = {
    activeListenerCount: preTel.activeListenerCount,
    cachedVolumeCount: preTel.cachedVolumeCount,
    activeToolGroupCount: preTel.activeToolGroupCount,
    activeToolAnnotationCount: preTel.activeToolAnnotationCount,
    globalToolGroups: getGlobalCornerstoneToolGroupCount(),
    globalAnnotations: getGlobalCornerstoneAnnotationCount(),
    renderMode: viewer.snapshot().renderMode,
  }
  if (
    preDispose.activeListenerCount < 1 ||
    preDispose.cachedVolumeCount < 1 ||
    preDispose.activeToolGroupCount < 1 ||
    preDispose.activeToolAnnotationCount < 1 ||
    preDispose.globalToolGroups < 1 ||
    preDispose.globalAnnotations < 1
  ) {
    throw new Error("Non-vacuous pre-dispose active resource check failed: " + JSON.stringify(preDispose))
  }

  // Switch Study A -> Study B against real Dir 1 Core
  const stB = await viewer.open(volBRef, { dataSource: dsB, hydrateMpr: true, waitForMpr: true })
  if (stB.stage !== "mpr-ready" || stB.volumeRef?.id !== "vol-tier2-b" || stB.crosshair?.hu !== 120) {
    throw new Error("Study B switch failed: " + JSON.stringify({ stage: stB.stage, vol: stB.volumeRef, hu: stB.crosshair?.hu }))
  }

  // Dispose and assert EVERY telemetry counter drops strictly to 0
  viewer.dispose()
  const postTel = viewer.snapshot().telemetry
  const globalToolGroups = getGlobalCornerstoneToolGroupCount()
  const globalAnnotations = getGlobalCornerstoneAnnotationCount()
  const postDispose = {
    activeListenerCount: postTel.activeListenerCount,
    cachedVolumeCount: postTel.cachedVolumeCount,
    cornerstoneCachedVolumeCount: postTel.cornerstoneCachedVolumeCount,
    activeToolGroupCount: postTel.activeToolGroupCount,
    activeToolAnnotationCount: postTel.activeToolAnnotationCount,
    globalToolGroups,
    globalAnnotations,
    sharedVolumeBytes: postTel.sharedVolumeBytes,
    imageCacheBytes: postTel.imageCacheBytes,
    totalCpuBufferBytes: postTel.totalCpuBufferBytes,
  }
  for (const [k, v] of Object.entries(postDispose)) {
    if (v !== 0) throw new Error("Tier 2 post-dispose leak (" + k + "=" + v + "): " + JSON.stringify(postDispose))
  }

  return {
    ok: true,
    executedInRealChromium: true,
    coreDistanceMm: Number(coreDist.distanceMm.toFixed(6)),
    coreDistanceErrorMm: coreDistErrorMm,
    coreMeasurementRef: coreDist.measurement.id + "@" + coreDist.measurement.revision,
    studyAHu: stA.crosshair?.hu,
    studyBHu: stB.crosshair?.hu,
    preDispose,
    postDispose,
  }
}
`
    writeFileSync(join(dir2AppDir, "main.js"), dir2MainSource, "utf8")

    // Bundle Dir 2's app using Vite ONLY as build tool, strictly verifying ZERO monorepo packages resolve
    const viteEntry = join(REPO_ROOT, "integrations", "host-example", "node_modules", "vite", "dist", "node", "index.js")
    const { build: viteBuild } = await import(pathToFileURL(viteEntry).href)
    const normalizedDir2Root = resolve(dir2Root).replaceAll("\\", "/").toLowerCase()
    const normalizedRepoRoot = resolve(REPO_ROOT).replaceAll("\\", "/").toLowerCase()
    const resolvedMedicalSpatialModules = new Set()
    const dir2EventsShim = join(
      dir2Root,
      "node_modules",
      "@medical-spatial",
      "imaging",
      "dist",
      "shims",
      "events.js",
    )
    assert(existsSync(dir2EventsShim), "Installed @medical-spatial/imaging tarball missing dist/shims/events.js")
    await viteBuild({
      root: dir2AppDir,
      configFile: false,
      logLevel: "silent",
      resolve: {
        alias: {
          events: dir2EventsShim,
        },
      },
      build: {
        outDir: "dist",
        emptyOutDir: true,
        target: "es2022",
      },
      plugins: [
        {
          name: "enforce-dir2-external-resolution",
          load(id) {
            const cleanId = id.split("?")[0].replaceAll("\\", "/").toLowerCase()
            if (cleanId.includes("@medical-spatial") || cleanId.startsWith(`${normalizedRepoRoot}/packages/`)) {
              if (!cleanId.startsWith(normalizedDir2Root)) {
                throw new Error(`Dir 2 Vite bundle unexpectedly resolved monorepo module: ${id}`)
              }
              resolvedMedicalSpatialModules.add(cleanId.slice(normalizedDir2Root.length + 1))
            }
            return null
          },
        },
      ],
    })
    assert(
      resolvedMedicalSpatialModules.size >= 4,
      `Expected >= 4 resolved @medical-spatial modules in Dir 2 bundle, got ${resolvedMedicalSpatialModules.size}`,
    )

    // Serve Dir 2's built Tier-2 bundle on its own loopback origin
    const dir2DistDir = join(dir2AppDir, "dist")
    dir2HttpSrv = await startLoopbackServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      if (urlPath === "/favicon.ico") {
        res.writeHead(204)
        res.end()
        return
      }
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const full = resolve(dir2DistDir, rel)
      if (!full.startsWith(dir2DistDir) || !existsSync(full) || !statSync(full).isFile()) {
        res.writeHead(404)
        res.end("Not Found")
        return
      }
      const data = readFileSync(full)
      res.writeHead(200, { "Content-Type": contentTypeForExt(extname(full)), "Content-Length": String(data.byteLength) })
      res.end(data)
    })

    // Launch Dir 1's installed Core with a real browser-bound session credential for dir2HttpSrv.origin
    const dir1ContractsMod = await import(
      pathToFileURL(join(dir1Root, "node_modules", "@medical-spatial", "contracts", "dist", "index.js")).href
    )
    const dir1ServerMgrMod = await import(pathToFileURL(dir1ServerManagerEntry).href)
    const dir1SdkMod = await import(
      pathToFileURL(join(dir1Root, "node_modules", "@medical-spatial", "sdk", "dist", "index.js")).href
    )
    dir2CoreSvc = await dir1ServerMgrMod.ensureWorkspaceService({
      workspaceDir: dir1Ws,
      workspaceId: dir1WsId,
      hostName: "c3-dir2-tier2-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      workerOptions: {
        commandSpec: { command: dir1WorkerPython, args: ["-m", "medical_spatial_engine.worker"] },
      },
      allowedEmbedOrigins: [dir2HttpSrv.origin],
      initialCredentials: [
        {
          principal: {
            actorId: "dir2-seed-cli",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [dir1WsId],
            allowedProjects: ["*"],
            permissions: Object.values(dir1ContractsMod.SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "dir2-tier2-browser",
            actorType: "human",
            principalKind: "browser",
            origin: dir2HttpSrv.origin,
            allowedWorkspaces: [dir1WsId],
            allowedProjects: ["proj-tier2-a", "proj-tier2-b"],
            permissions: [
              dir1ContractsMod.SERVICE_PERMISSIONS.WORKSPACE_READ,
              dir1ContractsMod.SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              dir1ContractsMod.SERVICE_PERMISSIONS.PROJECT_READ,
              dir1ContractsMod.SERVICE_PERMISSIONS.ARTIFACT_READ,
              dir1ContractsMod.SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              dir1ContractsMod.SERVICE_PERMISSIONS.ASSET_READ,
              dir1ContractsMod.SERVICE_PERMISSIONS.EVENTS_READ,
              dir1ContractsMod.SERVICE_PERMISSIONS.COMMENT_READ,
            ],
          },
        },
      ],
    })
    assert(dir2CoreSvc.role === "owner", "Expected owned Dir 1 Core service for Dir 2")
    const dir2SeedCliToken = dir2CoreSvc.issuedCredentials[0].token
    const dir2BrowserSessionToken = dir2CoreSvc.issuedCredentials[1].token

    // Seed two real NIfTI volumes (Study A: 77 HU, Study B: 120 HU) via Dir 1 installed SDK
    const dir1SdkClient = dir1SdkMod.createClient({
      baseUrl: dir2CoreSvc.baseUrl,
      token: dir2SeedCliToken,
      workspaceId: dir1WsId,
    })
    await dir1SdkClient.projects.create({
      projectId: "proj-tier2-a",
      name: "Tier 2 Study A",
      idempotencyKey: "c3-t2-proj-a",
    })
    await dir1SdkClient.projects.create({
      projectId: "proj-tier2-b",
      name: "Tier 2 Study B",
      idempotencyKey: "c3-t2-proj-b",
    })
    const uploadNifti = async (projectId, fileName, buf) => {
      const { uploadSessionId } = await dir1SdkClient.uploads.createSession({ projectId })
      await dir1SdkClient.uploads.uploadFile(uploadSessionId, {
        projectId,
        fileName,
        data: buf,
        mediaType: "application/octet-stream",
      })
      return { kind: "upload", uploadId: uploadSessionId, fileName }
    }
    const volABuf = makeSyntheticNiftiBuffer({
      dimsXYZ: [32, 32, 16],
      spacingXYZ: [0.5, 0.5, 1.0],
      originLps: [-8, -8, -16],
      fillHu: 77,
    })
    const volBBuf = makeSyntheticNiftiBuffer({
      dimsXYZ: [32, 32, 12],
      spacingXYZ: [0.5, 0.5, 1.0],
      originLps: [-8, -8, -12],
      fillHu: 120,
    })
    const tier2VolA = await dir1SdkClient.projects.open("proj-tier2-a").nifti.importVolume({
      source: await uploadNifti("proj-tier2-a", "tier2_study_a.nii", volABuf),
      volumeArtifactId: "vol-tier2-a",
      name: "Tier 2 Study A CT",
      intensityUnit: "HU",
      idempotencyKey: "c3-t2-vol-a",
    })
    const tier2VolB = await dir1SdkClient.projects.open("proj-tier2-b").nifti.importVolume({
      source: await uploadNifti("proj-tier2-b", "tier2_study_b.nii", volBBuf),
      volumeArtifactId: "vol-tier2-b",
      name: "Tier 2 Study B CT",
      intensityUnit: "HU",
      idempotencyKey: "c3-t2-vol-b",
    })

    const chromiumExe = findChromiumExecutable()
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: [
        "--no-sandbox",
        "--use-gl=angle",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
      ],
    })

    const dir2Ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const dir2Page = await dir2Ctx.newPage()
    const dir2PageErrors = []
    const dir2ConsoleErrors = []
    dir2Page.on("pageerror", (e) => dir2PageErrors.push(e.message))
    dir2Page.on("console", (msg) => {
      if (msg.type() === "error") dir2ConsoleErrors.push(msg.text())
    })
    await dir2Page.goto(`${dir2HttpSrv.origin}/`, { waitUntil: "load" })
    const hasRunner = await dir2Page.evaluate(() => typeof window.__RUN_TIER2_E2E__ === "function")
    assert(
      hasRunner,
      `Dir 2 browser entry failed to register __RUN_TIER2_E2E__. Errors: ${[...dir2PageErrors, ...dir2ConsoleErrors].join(" | ")}`,
    )
    const dir2Result = await dir2Page.evaluate(
      (cfg) => window.__RUN_TIER2_E2E__(cfg),
      {
        baseUrl: dir2CoreSvc.baseUrl,
        sessionToken: dir2BrowserSessionToken,
        workspaceId: dir1WsId,
        volARef: tier2VolA.volume,
        volBRef: tier2VolB.volume,
      },
    )
    await dir2Ctx.close()
    assert(dir2PageErrors.length === 0, `Dir 2 Chromium page errors: ${dir2PageErrors.join("; ")}`)
    assert(dir2Result.ok === true, `Dir 2 Chromium verification failed: ${JSON.stringify(dir2Result)}`)

    await dir2HttpSrv.close()
    dir2HttpSrv = null
    await dir2CoreSvc.stop()
    dir2CoreSvc = null

    // =========================================================================
    // DIR 3: Tier 3 — Studio Web Bundle + @medical-spatial/host in REAL Chromium iframe
    // =========================================================================
    writeStandalonePnpmProject(dir3Root, "c3-dir3-studio-host-tier3", {
      "@medical-spatial/host": toFileSpec(tarballs.host),
    })
    runCmd("pnpm", ["install", ...(offline ? ["--offline"] : ["--prefer-offline"])], {
      cwd: dir3Root,
    })
    const dir3Audit = auditExternalDirectory(dir3Root, FORBIDDEN_TIER3_HOST_PATTERNS)
    assert(dir3Audit.ok, `Dir 3 audit failed: ${JSON.stringify(dir3Audit)}`)

    const studioBundleTgz = join(webReleaseDir, "web", "studio-web-bundle-v1.0.tar.gz")
    extractTarGzSafe(studioBundleTgz, dir3StudioUnpack)
    const dir3StudioWebDir = join(dir3StudioUnpack, "studio-web-v1.0")
    const dir3BundleAudit = auditStudioOfflineBundle(dir3StudioWebDir)
    assert(dir3BundleAudit.ok, `Dir 3 Studio offline audit failed: ${dir3BundleAudit.issues.join("; ")}`)

    // Serve second-origin host page importing @medical-spatial/host/viewer strictly from Dir 3 node_modules
    const dir3HostDistDir = join(dir3Root, "node_modules", "@medical-spatial", "host", "dist")
    dir3HostSrv = await startLoopbackServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      if (urlPath === "/favicon.ico") {
        res.writeHead(204)
        res.end()
        return
      }
      if (urlPath === "/") {
        const html = `<!doctype html><html><head><meta charset="utf-8"><title>C3 Tier 3 Second-Origin Host</title></head><body style="margin:0"><div id="studio-root" style="width:1280px;height:800px"></div><script type="module">
import { mountStudio, StudioEmbedError } from "/host-dist/viewer.js";
window.__TIER3_HOST__ = { mountStudio, StudioEmbedError };
window.__TIER3_HOST_READY__ = true;
</script></body></html>`
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        res.end(html)
        return
      }
      if (urlPath.startsWith("/host-dist/")) {
        const rel = urlPath.slice("/host-dist/".length)
        const full = resolve(dir3HostDistDir, rel)
        if (full.startsWith(dir3HostDistDir) && existsSync(full) && statSync(full).isFile()) {
          const data = readFileSync(full)
          res.writeHead(200, { "Content-Type": contentTypeForExt(extname(full)) })
          res.end(data)
          return
        }
      }
      res.writeHead(404)
      res.end("Not Found")
    })

    mkdirSync(dir3Ws, { recursive: true })
    const dir3RuntimeMod = await import(pathToFileURL(join(dir3HostDistDir, "runtime.js")).href)
    const dir3AgentMod = await import(pathToFileURL(join(dir3HostDistDir, "agent.js")).href)
    const dir3Runtime = dir3RuntimeMod.createStudioRuntime({
      serverEntry: dir1ServerManagerEntry,
      webDir: dir3StudioWebDir,
      workerCommand: dir1WorkerPython,
      workerArgs: ["-m", "medical_spatial_engine.worker"],
      projectId: "ext-tier3-study",
      leaseTtlMs: 30_000,
      idleGraceMs: 100,
    })

    let dir3Result
    try {
      const parentOrigin = dir3HostSrv.origin

      // 3a. Empty workspace boots cleanly in real Studio Chromium iframe with 0 projects!
      const emptySession = await dir3Runtime.open({
        workspaceDir: dir3Ws,
        parentOrigin,
        readOnly: false,
        headless: false,
      })
      assert(emptySession.volumeRef === undefined && emptySession.segmentationRef === undefined, "Unexpected silent phantom on empty workspace")
      const indexResp = await fetch(`${emptySession.origin}/`)
      const indexHtml = await indexResp.text()
      assert(indexResp.status === 200 && indexHtml.includes("<!doctype html>"), "Studio index.html not served offline")
      const listResp = await fetch(`${emptySession.origin}/v1/operations/project.list`, {
        method: "POST",
        headers: { Origin: emptySession.origin, "X-MS-Session": emptySession.sessionToken, "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: emptySession.workspaceId, input: { limit: 10 } }),
      })
      const listJson = await listResp.json()
      assert(listJson.data?.totalCount === 0, `Expected 0 projects on empty workspace, got ${listJson.data?.totalCount}`)

      const emptyCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } })
      const emptyPage = await emptyCtx.newPage()
      await emptyPage.goto(`${parentOrigin}/`, { waitUntil: "load" })
      await emptyPage.waitForFunction(() => window.__TIER3_HOST_READY__ === true)
      const emptyIframeRes = await emptyPage.evaluate(async (session) => {
        const root = document.getElementById("studio-root")
        const statuses = []
        const errors = []
        return await new Promise((resolveDone, rejectDone) => {
          const timer = setTimeout(() => rejectDone(new Error("Empty-workspace iframe ready timed out: " + JSON.stringify({ statuses, errors }))), 25_000)
          const handle = window.__TIER3_HOST__.mountStudio(root, {
            connect: async () => session,
            onStatus(s) {
              statuses.push(s)
              if (s === "ready") {
                clearTimeout(timer)
                handle.dispose()
                resolveDone({ ok: true, statuses, errorCount: errors.length })
              } else if (s === "failed") {
                clearTimeout(timer)
                handle.dispose()
                rejectDone(new Error("Empty-workspace iframe errored: " + JSON.stringify(errors)))
              }
            },
            onError(e) {
              errors.push({ code: e.code, message: e.message })
            },
          })
        })
      }, emptySession)
      await emptyCtx.close()
      await dir3Runtime.close(dir3Ws)

      // 3b. Populated study boots in real Studio Chromium iframe & completes ready -> open -> frameShown -> view() -> closeCheck()
      const rwSession = await dir3Runtime.open({
        workspaceDir: dir3Ws,
        parentOrigin,
        readOnly: false,
        headless: false,
        seedFixture: "synthetic-phantom",
      })
      assert(rwSession.volumeRef === "phantom-ct@1" && rwSession.segmentationRef === "phantom-masks@1", "Expected seeded phantom refs")
      const healthResp = await fetch(`${rwSession.origin}/v1/health`)
      const healthJson = await healthResp.json()
      assert(healthResp.status === 200 && healthJson.data?.worker?.status === "ok", "Expected healthy worker in Tier 3 Core launch")

      const rwCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } })
      const rwPage = await rwCtx.newPage()
      await rwPage.goto(`${parentOrigin}/`, { waitUntil: "load" })
      await rwPage.waitForFunction(() => window.__TIER3_HOST_READY__ === true)
      const rwIframeRes = await rwPage.evaluate(async (session) => {
        const root = document.getElementById("studio-root")
        const statuses = []
        const errors = []
        let handle
        await new Promise((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error("Populated iframe ready timed out: " + JSON.stringify({ statuses, errors }))), 30_000)
          handle = window.__TIER3_HOST__.mountStudio(root, {
            connect: async () => session,
            permissions: ["read", "navigate", "compute"],
            onStatus(s) {
              statuses.push(s)
              if (s === "ready") {
                clearTimeout(timer)
                resolveReady()
              } else if (s === "failed") {
                clearTimeout(timer)
                rejectReady(new Error("Populated iframe errored: " + JSON.stringify(errors)))
              }
            },
            onError(e) {
              errors.push({ code: e.code, message: e.message })
            },
          })
        })
        const viewRes = await handle.view(2)
        const closeRes = await handle.closeCheck({ teardown: false })
        handle.dispose()
        return {
          ok: viewRes.sliceIndex === 2 && closeRes.canCloseImmediately === true,
          statuses,
          viewSliceIndex: viewRes.sliceIndex,
          viewSliceCount: viewRes.sliceCount,
          canCloseImmediately: closeRes.canCloseImmediately,
          errorCount: errors.length,
        }
      }, rwSession)
      await rwCtx.close()
      assert(rwIframeRes.ok === true, `Populated Tier 3 iframe handshake failed: ${JSON.stringify(rwIframeRes)}`)
      await dir3Runtime.close(dir3Ws)

      // 3c. Read-only mode: iframe boots read-only, rejects readOnly downgrade, AND Core rejects direct writes with HTTP 403
      const roLease = await dir3Runtime.acquire({
        workspaceDir: dir3Ws,
        parentOrigin,
        readOnly: true,
        headless: false,
      })
      const renewed = dir3Runtime.renewLease(dir3Ws, roLease.leaseId)
      assert(renewed === true, "renewLease returned false for active lease")

      const roCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } })
      const roPage = await roCtx.newPage()
      await roPage.goto(`${parentOrigin}/`, { waitUntil: "load" })
      await roPage.waitForFunction(() => window.__TIER3_HOST_READY__ === true)
      const roIframeRes = await roPage.evaluate(async (session) => {
        const root = document.getElementById("studio-root")
        const statuses = []
        let handle
        await new Promise((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error("ReadOnly iframe timed out")), 30_000)
          handle = window.__TIER3_HOST__.mountStudio(root, {
            connect: async () => session,
            readOnly: true,
            onStatus(s) {
              statuses.push(s)
              if (s === "ready") {
                clearTimeout(timer)
                resolveReady()
              } else if (s === "failed") {
                clearTimeout(timer)
                rejectReady(new Error("ReadOnly iframe errored"))
              }
            },
          })
        })
        let downgradeErrorCode = null
        try {
          await handle.open({ readOnly: false })
        } catch (err) {
          downgradeErrorCode = err?.code ?? "UNKNOWN"
        }
        handle.dispose()
        return { ok: downgradeErrorCode === "PERMISSION_DENIED", statuses, downgradeErrorCode }
      }, roLease)
      await roCtx.close()
      assert(roIframeRes.ok === true, `ReadOnly iframe check failed: ${JSON.stringify(roIframeRes)}`)

      const [segId, segRev] = roLease.segmentationRef.split("@")
      const roDraftResp = await fetch(`${roLease.origin}/v1/operations/draft.create`, {
        method: "POST",
        headers: { Origin: roLease.origin, "X-MS-Session": roLease.sessionToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: roLease.workspaceId,
          projectId: roLease.projectId,
          idempotencyKey: "ext-tier3-ro-draft",
          input: { base: { id: segId, revision: Number(segRev) } },
        }),
      })
      const roDraftJson = await roDraftResp.json()
      assert(
        roDraftResp.status === 403 && roDraftJson.error?.code === "PERMISSION_DENIED",
        `Expected HTTP 403 PERMISSION_DENIED on readOnly draft.create, got ${roDraftResp.status}`,
      )

      const roUploadResp = await fetch(`${roLease.origin}/v1/uploads`, {
        method: "POST",
        headers: { Origin: roLease.origin, "X-MS-Session": roLease.sessionToken, "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: roLease.workspaceId, projectId: roLease.projectId }),
      })
      assert(roUploadResp.status === 403, `Expected HTTP 403 on readOnly upload session, got ${roUploadResp.status}`)

      dir3Runtime.release(dir3Ws, roLease.leaseId)

      dir3Result = {
        ok: true,
        executedInRealChromium: true,
        exportsVerified: {
          createStudioRuntime: typeof dir3RuntimeMod.createStudioRuntime === "function",
          createMedicalTools: typeof dir3AgentMod.createMedicalTools === "function",
        },
        emptyWorkspaceProjectCount: listJson.data.totalCount,
        emptyWorkspaceIframeBoot: emptyIframeRes,
        populatedIframeHandshake: rwIframeRes,
        readOnlyIframeCheck: roIframeRes,
        studioIndexServedOffline: true,
        workerStatus: healthJson.data.worker.status,
        readOnlyDraftHttpStatus: roDraftResp.status,
        readOnlyUploadHttpStatus: roUploadResp.status,
        leaseRenewed: renewed,
      }
    } finally {
      await dir3Runtime.shutdown().catch(() => {})
      if (dir3HostSrv) {
        await dir3HostSrv.close().catch(() => {})
        dir3HostSrv = null
      }
    }
    assert(dir3Result.ok === true, `Dir 3 verification failed: ${JSON.stringify(dir3Result)}`)

    // =========================================================================
    // DIR 4: Optional Agent SDK (@medical-spatial/agent-sdk + agent-sdk-ui)
    // =========================================================================
    writeStandalonePnpmProject(dir4Root, "c3-dir4-optional-agent-sdk", {
      "@medical-spatial/agent-sdk": toFileSpec(tarballs.agentSdk),
      "@medical-spatial/agent-sdk-ui": toFileSpec(tarballs.agentSdkUi),
    })
    runCmd("pnpm", ["install", ...(offline ? ["--offline"] : ["--prefer-offline"])], {
      cwd: dir4Root,
    })
    const dir4Audit = auditExternalDirectory(dir4Root, FORBIDDEN_DIR4_AGENT_PATTERNS)
    assert(dir4Audit.ok, `Dir 4 audit failed: ${JSON.stringify(dir4Audit)}`)

    const dir4VerifyScript = `
import { existsSync } from "node:fs"
import { AgentSessionRuntime, classifyEndpointHost, evaluateEgressPolicy } from "@medical-spatial/agent-sdk"
import { InMemoryHostStorage } from "@medical-spatial/agent-sdk/testing"

const dtsChecks = [
  "node_modules/@medical-spatial/agent-sdk/dist/index.d.ts",
  "node_modules/@medical-spatial/agent-sdk/dist/testing.d.ts",
  "node_modules/@medical-spatial/agent-sdk-ui/dist/index.d.ts",
  "node_modules/@medical-spatial/agent-sdk-ui/dist/themes.d.ts",
]
const missingDts = dtsChecks.filter((p) => !existsSync(p))
if (missingDts.length > 0) {
  throw new Error("Missing type declarations: " + missingDts.join(", "))
}
const storage = new InMemoryHostStorage()
const localClass = classifyEndpointHost("http://127.0.0.1:43101/v1/chat")
console.log(JSON.stringify({
  ok: typeof AgentSessionRuntime === "function" && typeof evaluateEgressPolicy === "function" && typeof storage.loadSession === "function" && localClass === "local_loopback",
  dtsCheckedCount: dtsChecks.length,
  missingDtsCount: missingDts.length,
  localEndpointClass: localClass,
}))
`
    writeFileSync(join(dir4Root, "verify-dir4.mjs"), dir4VerifyScript, "utf8")
    const dir4Result = JSON.parse(
      runCmd(process.execPath, [join(dir4Root, "verify-dir4.mjs")], {
        cwd: dir4Root,
      }).stdout.trim(),
    )
    assert(dir4Result.ok === true, `Dir 4 verification failed: ${JSON.stringify(dir4Result)}`)

    const report = {
      schemaVersion: 1,
      ticket: "C3",
      ok: true,
      offline,
      releaseBatch: {
        coreSha256VerifiedCount: coreShaCheck.verified.length,
        webSha256VerifiedCount: webShaCheck.verified.length,
        hostTarballIncluded: true,
      },
      directories: {
        dir1HeadlessCore: {
          audit: dir1Audit,
          cliHealthOk: cliHealth.ok,
          cliWorkerStatus: cliHealth.data.worker.status,
          cliIdsOnlyBytes: idsOnlyBytes,
          cliSummaryBytes: summaryBytes,
          pythonSdkForbiddenModulesFound: pyForbidden.length,
          pythonSdkSmoke: pySmokeRes,
        },
        dir2NativeDomHost: {
          audit: dir2Audit,
          verification: dir2Result,
        },
        dir3StudioHostTier3: {
          audit: dir3Audit,
          offlineBundleAudit: {
            ok: dir3BundleAudit.ok,
            bundledFontCount: dir3BundleAudit.bundledFontCount,
            externalCdnUrlCount: dir3BundleAudit.externalCdnMatches.length,
          },
          verification: dir3Result,
        },
        dir4OptionalAgentSdk: {
          audit: dir4Audit,
          verification: dir4Result,
        },
      },
    }

    assertNoLocalPathOrSecretLeaks(report, "c3-external-install-report")
    if (options.outPath) {
      const resolvedOut = resolve(options.outPath)
      mkdirSync(dirname(resolvedOut), { recursive: true })
      writeFileSync(resolvedOut, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    }
    return report
  } finally {
    if (browser) {
      await browser.close().catch(() => {})
    }
    if (dir3HostSrv) {
      await dir3HostSrv.close().catch(() => {})
    }
    if (dir2HttpSrv) {
      await dir2HttpSrv.close().catch(() => {})
    }
    if (dir2CoreSvc) {
      await dir2CoreSvc.stop().catch(() => {})
    }
    if (dir1Srv) {
      await dir1Srv.stop().catch(() => {})
    }
    if (!keepTemp) {
      try {
        rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
      } catch {
        // Windows SQLite/venv handle release best-effort
      }
    }
  }
}

async function runCli() {
  const args = process.argv.slice(2)
  const getArg = (flag) => {
    const idx = args.indexOf(flag)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined
  }
  const report = await runC3ExternalInstallVerification({
    outPath: getArg("--out"),
    coreDir: getArg("--core-dir"),
    webDir: getArg("--web-dir"),
    keepTemp: args.includes("--keep-temp"),
    offline: !args.includes("--online"),
  })
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
    process.exit(1)
  })
}
