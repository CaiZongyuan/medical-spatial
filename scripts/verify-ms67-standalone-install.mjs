#!/usr/bin/env node
/**
 * MS-67 (`SDK-01.b`) Independent Clean-Directory Install Proof (AC3).
 *
 * Packs real `.tgz` tarballs for `@medical-spatial/agent-sdk` and
 * `@medical-spatial/agent-sdk-ui`, then installs them into TWO isolated
 * temporary directories OUTSIDE the monorepo (zero workspace hoisting):
 *   1. `runtime-only`: installs ONLY `@medical-spatial/agent-sdk`
 *      -> proves `react`, `react-dom`, and `@medical-spatial/agent-sdk-ui` are
 *         100% ABSENT from `node_modules` and pure runtime flows succeed.
 *   2. `runtime-plus-ui`: installs `@medical-spatial/agent-sdk` +
 *      `@medical-spatial/agent-sdk-ui` + `react` + `react-dom`
 *      -> proves ZERO Core/Imaging/Cornerstone/Hono/SQLite packages are pulled
 *         and all shared UI components import and render cleanly across BOTH
 *         Studio (`warm-atelier`) and ClinMesh (`clinmesh-clinical`) themes.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  assertNoLocalPathOrSecretLeaks,
  auditInstalledNodeModulesTree,
} from "./core-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.HTTP_PROXY
  delete env.HTTPS_PROXY
  delete env.http_proxy
  delete env.https_proxy
  return env
}

function runCmd(cmd, args, options = {}) {
  const isWinCmd =
    process.platform === "win32" && (cmd === "pnpm" || cmd === "npm")
  const actualCmd = isWinCmd ? "cmd.exe" : cmd
  const actualArgs = isWinCmd ? ["/d", "/s", "/c", cmd, ...args] : args
  const res = spawnSync(actualCmd, actualArgs, {
    cwd: options.cwd ?? REPO_ROOT,
    env: cleanEnv(options.env),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (res.error) {
    throw new Error(`Failed to spawn "${cmd}": ${res.error.message}`)
  }
  if (res.status !== 0) {
    throw new Error(
      `Command "${cmd} ${args.join(" ")}" failed (${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    )
  }
  return res.stdout.trim()
}

function toFileSpec(absPath) {
  return `file:${absPath.replaceAll("\\", "/")}`
}

const RUNTIME_ONLY_FORBIDDEN = [
  /^react$/,
  /^react-dom$/,
  /^@medical-spatial\/agent-sdk-ui$/,
  /^@medical-spatial\/core$/,
  /^@medical-spatial\/contracts$/,
  /^@medical-spatial\/spatial$/,
  /^@medical-spatial\/imaging$/,
  /^@medical-spatial\/sdk$/,
  /^@medical-spatial\/cli$/,
  /^@medical-spatial\/server$/,
  /^@medical-spatial\/studio$/,
  /^hono$/,
  /^@hono\//,
  /^@cornerstonejs\//,
  /^better-sqlite3$/,
]

const RUNTIME_PLUS_UI_FORBIDDEN = [
  /^@medical-spatial\/core$/,
  /^@medical-spatial\/contracts$/,
  /^@medical-spatial\/spatial$/,
  /^@medical-spatial\/imaging$/,
  /^@medical-spatial\/sdk$/,
  /^@medical-spatial\/cli$/,
  /^@medical-spatial\/server$/,
  /^@medical-spatial\/studio$/,
  /^hono$/,
  /^@hono\//,
  /^@cornerstonejs\//,
  /^@ui-sdk\//,
  /^shadcn$/,
  /^tailwindcss$/,
  /^better-sqlite3$/,
]

const workRoot = mkdtempSync(join(tmpdir(), "ms67-standalone-install-"))
const packDir = join(workRoot, "tarballs")
const runtimeOnlyDir = join(workRoot, "runtime-only")
const runtimePlusUiDir = join(workRoot, "runtime-plus-ui")
mkdirSync(packDir, { recursive: true })
mkdirSync(runtimeOnlyDir, { recursive: true })
mkdirSync(runtimePlusUiDir, { recursive: true })

try {
  // 1. Pack both workspace packages into real .tgz tarballs
  runCmd("pnpm", ["pack", "--pack-destination", packDir], {
    cwd: join(REPO_ROOT, "packages", "agent-sdk"),
  })
  runCmd("pnpm", ["pack", "--pack-destination", packDir], {
    cwd: join(REPO_ROOT, "packages", "agent-sdk-ui"),
  })

  const tarballs = readdirSync(packDir)
  const sdkTgzName = tarballs.find(
    (f) => f.startsWith("medical-spatial-agent-sdk-0.") && f.endsWith(".tgz"),
  )
  const uiTgzName = tarballs.find(
    (f) =>
      f.startsWith("medical-spatial-agent-sdk-ui-0.") && f.endsWith(".tgz"),
  )
  assert.ok(sdkTgzName, `Missing agent-sdk tarball in ${tarballs.join(", ")}`)
  assert.ok(uiTgzName, `Missing agent-sdk-ui tarball in ${tarballs.join(", ")}`)

  const sdkSpec = toFileSpec(join(packDir, sdkTgzName))
  const uiSpec = toFileSpec(join(packDir, uiTgzName))

  // 2. Consumer A: Runtime-Only clean directory install (NO react, NO agent-sdk-ui!)
  writeFileSync(
    join(runtimeOnlyDir, "package.json"),
    `${JSON.stringify(
      {
        name: "ms67-clean-runtime-only-consumer",
        private: true,
        type: "module",
        dependencies: {
          "@medical-spatial/agent-sdk": sdkSpec,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  )
  writeFileSync(
    join(runtimeOnlyDir, "pnpm-workspace.yaml"),
    `overrides:\n  '@medical-spatial/agent-sdk': '${sdkSpec}'\n  'zod': '4.6.7'\n`,
    "utf8",
  )
  runCmd("pnpm", ["install", "--offline", "--ignore-scripts"], {
    cwd: runtimeOnlyDir,
  })

  const runtimeOnlyAudit = auditInstalledNodeModulesTree(
    runtimeOnlyDir,
    RUNTIME_ONLY_FORBIDDEN,
  )
  assert.equal(
    runtimeOnlyAudit.ok,
    true,
    `Runtime-only consumer installed forbidden packages: ${JSON.stringify(runtimeOnlyAudit.violations)}`,
  )
  const runtimeOnlyNames = runtimeOnlyAudit.packages.map((p) => p.name)
  assert.equal(runtimeOnlyNames.includes("react"), false)
  assert.equal(runtimeOnlyNames.includes("react-dom"), false)
  assert.equal(
    runtimeOnlyNames.includes("@medical-spatial/agent-sdk-ui"),
    false,
  )

  writeFileSync(
    join(runtimeOnlyDir, "probe-runtime.mjs"),
    `
import assert from "node:assert/strict"
import {
  AgentSessionRuntime,
  MockModelDriver,
  ModelCatalogService,
  resolveThinkingLevelFallback,
} from "@medical-spatial/agent-sdk"
import { InMemoryHostStorage } from "@medical-spatial/agent-sdk/testing"

const catalog = new ModelCatalogService({
  serverConfigModels: [
    {
      providerId: "local-vllm",
      modelId: "low-cap",
      displayName: "Local Low",
      api: "openai-completions",
      destinationClass: "local_loopback",
      endpointUrl: "http://127.0.0.1:8080/v1",
      supportsImages: true,
      supportsTools: true,
      reasoning: true,
      supportedThinkingLevels: ["off", "low"],
      defaultThinkingLevel: "low",
      isDefault: true,
    },
  ],
})
const model = catalog.resolveDefaultModel()
const fallback = resolveThinkingLevelFallback("high", model)
assert.equal(fallback.submittedThinkingLevel, "low")
assert.equal(fallback.fallbackApplied, true)

const storage = new InMemoryHostStorage()
const driver = new MockModelDriver()
const runtime = new AgentSessionRuntime({
  identity: {
    async resolveInitialScope(req) {
      return {
        workspaceId: req.workspaceId,
        principalId: "headless-user",
        actorRole: "operator",
        authorizationEpoch: "ep-1",
        pinnedRevisions: { case: "case-1@1" },
        domainAttributes: {},
      }
    },
    async refreshScope(session) {
      return { status: "active", scope: session.scope }
    },
    async validateRebindScope(session) {
      return { status: "active", scope: session.scope }
    },
  },
  storage,
  tools: {
    async listTools() { return [] },
    async getTool() { return null },
  },
  modelCatalog: catalog,
  driver,
  egressPolicy: {
    allowedDestinations: ["local_loopback"],
    allowCloudText: false,
    allowCloudImages: false,
    requireExplicitMockOptIn: true,
  },
})

const sess = await runtime.createSession({
  workspaceId: "ws-clean-rt",
  title: "Runtime-Only Clean Verification",
  requestedThinkingLevel: "high",
})
const turn = await runtime.submitTurn(sess.sessionId, { message: "Check pure runtime." })
assert.equal(turn.submittedThinkingLevel, "low")
assert.equal(turn.fallbackApplied, true)
console.log(JSON.stringify({ ok: true, sessionId: sess.sessionId, submittedThinkingLevel: turn.submittedThinkingLevel }))
`,
    "utf8",
  )
  const runtimeProbeOut = JSON.parse(
    runCmd(process.execPath, ["probe-runtime.mjs"], { cwd: runtimeOnlyDir }),
  )
  assert.equal(runtimeProbeOut.ok, true)
  assert.equal(runtimeProbeOut.submittedThinkingLevel, "low")

  // 3. Consumer B: Runtime + Optional Shared UI clean directory install
  writeFileSync(
    join(runtimePlusUiDir, "package.json"),
    `${JSON.stringify(
      {
        name: "ms67-clean-runtime-plus-ui-consumer",
        private: true,
        type: "module",
        dependencies: {
          "@medical-spatial/agent-sdk": sdkSpec,
          "@medical-spatial/agent-sdk-ui": uiSpec,
          react: "19.3.1",
          "react-dom": "19.3.1",
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  )
  writeFileSync(
    join(runtimePlusUiDir, "pnpm-workspace.yaml"),
    `overrides:\n  '@medical-spatial/agent-sdk': '${sdkSpec}'\n  '@medical-spatial/agent-sdk-ui': '${uiSpec}'\n  'zod': '4.6.7'\n  'react': '19.3.1'\n  'react-dom': '19.3.1'\n`,
    "utf8",
  )
  runCmd("pnpm", ["install", "--offline", "--ignore-scripts"], {
    cwd: runtimePlusUiDir,
  })

  const runtimePlusUiAudit = auditInstalledNodeModulesTree(
    runtimePlusUiDir,
    RUNTIME_PLUS_UI_FORBIDDEN,
  )
  assert.equal(
    runtimePlusUiAudit.ok,
    true,
    `Runtime+UI consumer installed forbidden packages: ${JSON.stringify(runtimePlusUiAudit.violations)}`,
  )

  writeFileSync(
    join(runtimePlusUiDir, "probe-ui.mjs"),
    `
import assert from "node:assert/strict"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  CLINMESH_CLINICAL_THEME,
  STUDIO_WARM_ATELIER_THEME,
  hasSensitiveLeak,
  sanitizeDiagnosticText,
} from "@medical-spatial/agent-sdk-ui"
import {
  SharedHostAssistantView,
  createReferenceHostRuntimeBundle,
} from "@medical-spatial/agent-sdk-ui/testing"

const renders = {}
for (const hostKind of ["studio", "clinmesh"]) {
  const bundle = await createReferenceHostRuntimeBundle(hostKind)
  const vpcModel = bundle.initialModels.find((m) => m.destinationClass === "private_lan")
  await bundle.runtime.selectModel(bundle.sessionId, {
    providerId: vpcModel.providerId,
    modelId: vpcModel.modelId,
    requestedThinkingLevel: "high",
  })
  const session = await bundle.runtime.getSession(bundle.sessionId)
  const listed = await bundle.storage.listEventsSince(bundle.sessionId, 0)
  const html = renderToStaticMarkup(
    React.createElement(SharedHostAssistantView, {
      hostId: hostKind,
      hostLabel: bundle.hostLabel,
      theme: hostKind === "studio" ? STUDIO_WARM_ATELIER_THEME : CLINMESH_CLINICAL_THEME,
      models: bundle.initialModels,
      session,
      egressPolicy: bundle.egressPolicy,
      events: listed.events,
      compactions: [],
      domainApprovals: [bundle.createDomainApprovalSample()],
      connectionState: "connected",
      testIdPrefix: hostKind,
      onSelectModel: () => {},
      onSelectThinking: () => {},
      onApproveTool: () => {},
      onDenyTool: () => {},
      onStop: () => {},
      onResync: () => {},
    }),
  )
  assert.ok(html.includes('data-submitted-thinking="low"'))
  assert.ok(html.includes('data-fallback-applied="true"'))
  assert.ok(html.includes('data-approval-domain-kind="host_domain_approval"'))
  assert.equal(hasSensitiveLeak(html), false)
  renders[hostKind] = {
    themeId: bundle.theme.id,
    htmlLength: html.length,
    submittedThinkingLevel: session.modelSelection.submittedThinkingLevel,
    fallbackApplied: session.modelSelection.fallbackApplied,
  }
}

const scrubbed = sanitizeDiagnosticText("C:\\\\Users\\\\alice\\\\secret.dcm Bearer tok_1234567890abcdef")
assert.equal(hasSensitiveLeak(scrubbed), false)
console.log(JSON.stringify({ ok: true, renders, scrubbedOk: true }))
`,
    "utf8",
  )
  const uiProbeOut = JSON.parse(
    runCmd(process.execPath, ["probe-ui.mjs"], { cwd: runtimePlusUiDir }),
  )
  assert.equal(uiProbeOut.ok, true)

  const report = {
    ok: true,
    tarballs: {
      agentSdk: sdkTgzName,
      agentSdkUi: uiTgzName,
    },
    runtimeOnlyConsumer: {
      installedPackages: runtimeOnlyNames,
      reactAbsent: !runtimeOnlyNames.includes("react"),
      reactDomAbsent: !runtimeOnlyNames.includes("react-dom"),
      agentSdkUiAbsent: !runtimeOnlyNames.includes(
        "@medical-spatial/agent-sdk-ui",
      ),
      forbiddenViolations: runtimeOnlyAudit.violations.length,
      probe: runtimeProbeOut,
    },
    runtimePlusUiConsumer: {
      installedPackages: runtimePlusUiAudit.packages.map((p) => p.name),
      forbiddenViolations: runtimePlusUiAudit.violations.length,
      probe: uiProbeOut,
    },
  }

  assertNoLocalPathOrSecretLeaks(report, "ms67-standalone-install-report")
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
} finally {
  try {
    rmSync(workRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })
  } catch {
    // ignore transient Windows handle cleanup delay
  }
}
