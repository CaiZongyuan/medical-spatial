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
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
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

  assertNoLocalPathOrSecretLeaks(readyJson, "dir1 headless medical serve --json")

  return {
    readyJson,
    stop: async () => {
      if (child.exitCode !== null) return
      try {
        await fetch(`${readyJson.baseUrl}/v1/admin/shutdown`, {
          method: "POST",
          headers: { Authorization: `Bearer ${cliToken}` },
          signal: AbortSignal.timeout(4_000),
        })
      } catch {
        // fall through to kill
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

    const tarballs = {
      contracts: findTgz(coreNpmDir, "medical-spatial-contracts-"),
      spatial: findTgz(coreNpmDir, "medical-spatial-spatial-"),
      core: findTgz(coreNpmDir, "medical-spatial-core-"),
      sdk: findTgz(coreNpmDir, "medical-spatial-sdk-"),
      cli: findTgz(coreNpmDir, "medical-spatial-cli-"),
      server: findTgz(coreNpmDir, "medical-spatial-server-"),
      imaging: findTgz(coreNpmDir, "medical-spatial-imaging-"),
      host: findTgz(webNpmDir, "medical-spatial-host-"),
      agentSdk: findTgz(webNpmDir, "medical-spatial-agent-sdk-0."),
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
    // DIR 2: Tier 2 — Native DOM Host (@medical-spatial/contracts, spatial, sdk, imaging)
    // =========================================================================
    // Pin single-version locked transitive deps from pnpm-lock.yaml so offline resolution matches lockfile 100%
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

    const dir2VerifyScript = `
import { SCHEMA_VERSION } from "@medical-spatial/contracts"
import { euclideanDistance3D, voxelToWorldLPS } from "@medical-spatial/spatial"
import { createClient } from "@medical-spatial/sdk"
import {
  computeEuclideanDistanceLPSMm,
  getGlobalCornerstoneAnnotationCount,
  getGlobalCornerstoneToolGroupCount,
  mountViewer,
} from "@medical-spatial/imaging"

// Minimal DOM shim for headless Node Tier-2 mount lifecycle check
class MinimalEl {
  constructor(tag) {
    this.tagName = tag.toUpperCase()
    this.style = {}
    this.children = []
    this.attrs = new Map()
    this.listeners = new Map()
    this.width = 32; this.height = 32; this.clientWidth = 32; this.clientHeight = 32
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)) }
  getAttribute(k) { return this.attrs.get(k) ?? null }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.children = [...nodes] }
  querySelectorAll() { return [] }
  getBoundingClientRect() { return { left: 0, top: 0, width: 32, height: 32 } }
  addEventListener(type, fn, opts) {
    const sig = typeof opts === "object" && opts ? opts.signal : undefined
    if (sig?.aborted) return
    let s = this.listeners.get(type); if (!s) { s = new Set(); this.listeners.set(type, s) }
    s.add(fn)
    if (sig) sig.addEventListener("abort", () => s.delete(fn), { once: true })
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
  getContext(kind) {
    if (this.tagName !== "CANVAS" || kind !== "2d") return null
    return {
      imageSmoothingEnabled: true,
      clearRect() {}, fillRect() {}, strokeRect() {}, save() {}, restore() {}, translate() {}, scale() {},
      setTransform() {}, setLineDash() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {},
      stroke() {}, fill() {}, fillText() {}, strokeText() {}, measureText(t) { return { width: String(t).length * 6 } },
      createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) } },
      putImageData() {}, drawImage() {},
    }
  }
}
globalThis.HTMLElement = MinimalEl
globalThis.HTMLDivElement = MinimalEl
globalThis.HTMLCanvasElement = MinimalEl
globalThis.document = {
  visibilityState: "visible",
  _listeners: new Map(),
  createElement(tag) { return new MinimalEl(tag) },
  addEventListener(type, fn, opts) {
    const sig = typeof opts === "object" && opts ? opts.signal : undefined
    if (sig?.aborted) return
    let s = this._listeners.get(type); if (!s) { s = new Set(); this._listeners.set(type, s) }
    s.add(fn)
    if (sig) sig.addEventListener("abort", () => s.delete(fn), { once: true })
  },
  removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn) },
}

// 1. 5.000000 mm physical distance parity (anisotropic grid + Slicer T2 oblique 3-4-5)
const gridA = {
  schemaVersion: SCHEMA_VERSION,
  spatial: { kind: "patient", frameId: "frame-c3-a", dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.c3.1", coordinateSystem: "LPS", unit: "mm" },
  dimensionsXYZ: [32, 32, 16],
  voxelToWorld: [0.5, 0, 0, -8, 0, 0.5, 0, -8, 0, 0, 1.0, -16, 0, 0, 0, 1],
  voxelConvention: "zero-based-voxel-center",
  storageOrder: "x-fastest",
  dtype: "int16",
}
const pA = voxelToWorldLPS(gridA, [10, 10, 8])
const pB = voxelToWorldLPS(gridA, [16, 18, 8]) // dx=3.0mm, dy=4.0mm, dz=0mm => 5.000000 mm
const distMmSpatial = euclideanDistance3D(pA, pB)
const distMm = computeEuclideanDistanceLPSMm(pA, pB)
const distErrorMm = Math.max(Math.abs(distMm - 5.0), Math.abs(distMmSpatial - 5.0))
if (distErrorMm > 1e-6) throw new Error("5mm parity error: " + distErrorMm)

function makeSource(volId, nz, centerHu, grid) {
  const ref = { id: volId, revision: 1 }
  return {
    ref,
    dataSource: {
      id: "src-" + volId,
      async getVolumeMetadata() {
        return {
          volumeRef: ref,
          name: volId,
          grid,
          geometryCapability: "3d-regular-grid",
          defaultRescaleSlope: 1,
          defaultRescaleIntercept: -1024,
          initialCrosshairVoxel: [16, 16, Math.floor(nz / 2)],
        }
      },
      async readAxialSlice(_v, z) {
        const raw = new Int16Array(32 * 32).fill(1024 + centerHu)
        return { sliceIndex: z, width: 32, height: 32, dtype: "int16", rawValues: raw, rescaleSlope: 1, rescaleIntercept: -1024, byteLength: raw.byteLength }
      },
      async readAxialSliceBatch(_v, zs) {
        return zs.map((z) => {
          const raw = new Int16Array(32 * 32).fill(1024 + centerHu)
          return { sliceIndex: z, width: 32, height: 32, dtype: "int16", rawValues: raw, rescaleSlope: 1, rescaleIntercept: -1024, byteLength: raw.byteLength }
        })
      },
    },
  }
}

const gridB = { ...gridA, spatial: { ...gridA.spatial, frameId: "frame-c3-b" }, dimensionsXYZ: [32, 32, 12] }
const srcA = makeSource("vol-tier2-a", 16, 77, gridA)
const srcB = makeSource("vol-tier2-b", 12, 120, gridB)

const viewer = mountViewer({
  container: document.createElement("div"),
  dataSource: srcA.dataSource,
  layout: "axial",
  autoHydrateMpr: false,
  volumeBackingMode: "bounded-lazy-mpr",
  prefetchRadius: 0,
})
const stA = await viewer.open(srcA.ref, { hydrateMpr: false })
if (stA.firstFrameCount !== 1 || stA.crosshair?.hu !== 77) {
  throw new Error("Study A first frame/HU mismatch")
}
const hydrated = viewer.hydrateCoreDistanceMeasurements([
  {
    measurementRef: { id: "meas-5mm", revision: 1 },
    pointALps: pA,
    pointBLps: pB,
    distanceMm: distMm,
    unit: "mm",
    frameId: gridA.spatial.frameId,
    labelA: "P1",
    labelB: "P2",
  },
])
if (hydrated.length !== 1 || Math.abs(hydrated[0].distanceMm - 5.0) > 1e-6) {
  throw new Error("Hydrated 5mm measurement mismatch")
}
const stB = await viewer.open(srcB.ref, { dataSource: srcB.dataSource, hydrateMpr: false })
if (stB.volumeRef?.id !== "vol-tier2-b" || stB.crosshair?.hu !== 120) {
  throw new Error("Study B switch mismatch")
}
viewer.dispose()
const post = viewer.snapshot().telemetry
const globalToolGroups = getGlobalCornerstoneToolGroupCount()
const globalAnnotations = getGlobalCornerstoneAnnotationCount()
if (
  post.activeListenerCount !== 0 ||
  post.cachedVolumeCount !== 0 ||
  post.cornerstoneCachedVolumeCount !== 0 ||
  post.activeToolGroupCount !== 0 ||
  post.activeToolAnnotationCount !== 0 ||
  post.sharedVolumeBytes !== 0 ||
  post.imageCacheBytes !== 0 ||
  post.totalCpuBufferBytes !== 0 ||
  globalToolGroups !== 0 ||
  globalAnnotations !== 0
) {
  throw new Error("Tier 2 post-dispose leak: " + JSON.stringify({ post, globalToolGroups, globalAnnotations }))
}
console.log(JSON.stringify({
  ok: true,
  sdkClientFactoryPresent: typeof createClient === "function",
  distanceMm: Number(distMm.toFixed(6)),
  distanceErrorMm: distErrorMm,
  studyAHu: stA.crosshair?.hu,
  studyBHu: stB.crosshair?.hu,
  postDispose: {
    activeListenerCount: post.activeListenerCount,
    cachedVolumeCount: post.cachedVolumeCount,
    cornerstoneCachedVolumeCount: post.cornerstoneCachedVolumeCount,
    activeToolGroupCount: post.activeToolGroupCount,
    activeToolAnnotationCount: post.activeToolAnnotationCount,
    globalToolGroups,
    globalAnnotations,
    totalCpuBufferBytes: post.totalCpuBufferBytes,
  },
}))
`
    writeFileSync(join(dir2Root, "verify-tier2.mjs"), dir2VerifyScript, "utf8")
    const dir2Result = JSON.parse(
      runCmd(process.execPath, [join(dir2Root, "verify-tier2.mjs")], {
        cwd: dir2Root,
      }).stdout.trim(),
    )
    assert(dir2Result.ok === true, `Dir 2 verification failed: ${JSON.stringify(dir2Result)}`)

    // =========================================================================
    // DIR 3: Tier 3 — Studio Web Bundle + @medical-spatial/host (Zero Monorepo Paths)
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

    mkdirSync(dir3Ws, { recursive: true })
    const dir3VerifyScript = `
import { createStudioRuntime } from "@medical-spatial/host/runtime"
import { createMedicalTools } from "@medical-spatial/host/agent"
import { mountStudio, StudioEmbedError } from "@medical-spatial/host/viewer"

const [serverEntry, webDir, workerPython, wsDir] = process.argv.slice(2)
const parentOrigin = "http://127.0.0.1:43888"

const runtime = createStudioRuntime({
  serverEntry,
  webDir,
  workerCommand: workerPython,
  workerArgs: ["-m", "medical_spatial_engine.worker"],
  projectId: "ext-tier3-study",
  leaseTtlMs: 30_000,
  idleGraceMs: 100,
})

try {
  // 1. Default empty launch: zero silent phantom data, Studio index.html served offline
  const emptySession = await runtime.open({
    workspaceDir: wsDir,
    parentOrigin,
    readOnly: false,
    headless: false,
  })
  if (emptySession.volumeRef !== undefined || emptySession.segmentationRef !== undefined) {
    throw new Error("Unexpected silent phantom creation on empty workspace")
  }
  const indexResp = await fetch(emptySession.origin + "/")
  const indexHtml = await indexResp.text()
  if (indexResp.status !== 200 || !indexHtml.includes("<!doctype html>")) {
    throw new Error("Studio index.html not served cleanly from unpacked bundle")
  }
  const listResp = await fetch(emptySession.origin + "/v1/operations/project.list", {
    method: "POST",
    headers: { Origin: emptySession.origin, "X-MS-Session": emptySession.sessionToken, "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: emptySession.workspaceId, input: { limit: 10 } }),
  })
  const listJson = await listResp.json()
  if (listJson.data?.totalCount !== 0) {
    throw new Error("Expected 0 projects on empty workspace, got " + listJson.data?.totalCount)
  }
  await runtime.close(wsDir)

  // 2. Explicit opt-in seedFixture creates phantom study
  const rwSession = await runtime.open({
    workspaceDir: wsDir,
    parentOrigin,
    readOnly: false,
    headless: false,
    seedFixture: "synthetic-phantom",
  })
  if (rwSession.volumeRef !== "phantom-ct@1" || rwSession.segmentationRef !== "phantom-masks@1") {
    throw new Error("Expected seeded phantom study refs")
  }
  const healthResp = await fetch(rwSession.origin + "/v1/health")
  const healthJson = await healthResp.json()
  if (healthResp.status !== 200 || healthJson.data?.worker?.status !== "ok") {
    throw new Error("Expected healthy worker in Tier 3 Core launch")
  }
  await runtime.close(wsDir)

  // 3. Reopen readOnly: true -> read succeeds (200), direct Core writes return HTTP 403 PERMISSION_DENIED
  const roLease = await runtime.acquire({
    workspaceDir: wsDir,
    parentOrigin,
    readOnly: true,
    headless: false,
  })
  const renewed = runtime.renewLease(wsDir, roLease.leaseId)
  if (!renewed) throw new Error("renewLease returned false for active lease")

  const [segId, segRev] = roLease.segmentationRef.split("@")
  const roDraftResp = await fetch(roLease.origin + "/v1/operations/draft.create", {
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
  if (roDraftResp.status !== 403 || roDraftJson.error?.code !== "PERMISSION_DENIED") {
    throw new Error("Expected HTTP 403 PERMISSION_DENIED on readOnly draft.create, got " + roDraftResp.status)
  }

  const roUploadResp = await fetch(roLease.origin + "/v1/uploads", {
    method: "POST",
    headers: { Origin: roLease.origin, "X-MS-Session": roLease.sessionToken, "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: roLease.workspaceId, projectId: roLease.projectId }),
  })
  if (roUploadResp.status !== 403) {
    throw new Error("Expected HTTP 403 on readOnly upload session, got " + roUploadResp.status)
  }

  runtime.release(wsDir, roLease.leaseId)

  console.log(JSON.stringify({
    ok: true,
    exportsVerified: {
      createStudioRuntime: typeof createStudioRuntime === "function",
      createMedicalTools: typeof createMedicalTools === "function",
      mountStudio: typeof mountStudio === "function",
      StudioEmbedError: typeof StudioEmbedError === "function",
    },
    emptyWorkspaceProjectCount: listJson.data.totalCount,
    studioIndexServedOffline: true,
    workerStatus: healthJson.data.worker.status,
    readOnlyDraftHttpStatus: roDraftResp.status,
    readOnlyUploadHttpStatus: roUploadResp.status,
    leaseRenewed: renewed,
  }))
} finally {
  await runtime.shutdown()
}
`
    writeFileSync(join(dir3Root, "verify-tier3.mjs"), dir3VerifyScript, "utf8")
    const dir3Result = JSON.parse(
      runCmd(
        process.execPath,
        [
          join(dir3Root, "verify-tier3.mjs"),
          dir1ServerManagerEntry,
          dir3StudioWebDir,
          dir1WorkerPython,
          dir3Ws,
        ],
        { cwd: dir3Root },
      ).stdout.trim(),
    )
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
