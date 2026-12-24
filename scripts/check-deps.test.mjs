import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { checkWorkspaceDependencies } from "./check-deps.mjs"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

test("passes on the real Medical Spatial workspace", () => {
  const result = checkWorkspaceDependencies(REPO_ROOT)
  assert.equal(result.ok, true, JSON.stringify(result.violations, null, 2))
  assert.ok(result.packageCount >= 4)
  assert.deepEqual(
    result.graph["@medical-spatial/contracts"].workspaceDependencies,
    [],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/spatial"].workspaceDependencies,
    ["@medical-spatial/contracts"],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/imaging"].workspaceDependencies,
    ["@medical-spatial/contracts", "@medical-spatial/spatial"],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/core"].workspaceDependencies,
    ["@medical-spatial/contracts", "@medical-spatial/spatial"],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/core"].externalDependencies,
    [],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/sdk"].workspaceDependencies,
    ["@medical-spatial/contracts"],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/sdk"].externalDependencies,
    [],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/study-modules"].workspaceDependencies,
    [
      "@medical-spatial/contracts",
      "@medical-spatial/sdk",
      "@medical-spatial/spatial",
    ],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/study-modules"].externalDependencies,
    ["zod"],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/cli"].workspaceDependencies,
    [
      "@medical-spatial/contracts",
      "@medical-spatial/sdk",
      "@medical-spatial/study-modules",
    ],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/cli"].externalDependencies,
    [],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/agent-sdk"].workspaceDependencies,
    [],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/agent-sdk"].externalDependencies,
    ["zod"],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/agent-sdk-ui"].workspaceDependencies,
    ["@medical-spatial/agent-sdk"],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/agent-sdk-ui"].externalDependencies,
    ["react", "react-dom"],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/host"].workspaceDependencies,
    [],
  )
  assert.deepEqual(
    result.graph["@medical-spatial/host-example"].workspaceDependencies,
    [
      "@medical-spatial/contracts",
      "@medical-spatial/imaging",
      "@medical-spatial/sdk",
      "@medical-spatial/spatial",
    ],
  )
})

test("catches dependency direction and boundary escape violations", () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ms-check-deps-fixture-"))
  try {
    const write = (relPath, content) => {
      const full = join(fixtureRoot, relPath)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }

    // 1. contracts importing react + node:fs
    write(
      "packages/contracts/package.json",
      JSON.stringify({
        name: "@medical-spatial/contracts",
        dependencies: { react: "^19.0.0" },
      }),
    )
    write(
      "packages/contracts/src/index.ts",
      'import { readFileSync } from "node:fs"\nexport const x = readFileSync\n',
    )

    // 2. host-example importing studio and react
    write(
      "integrations/host-example/package.json",
      JSON.stringify({
        name: "@medical-spatial/host-example",
        dependencies: { "@medical-spatial/studio": "workspace:*" },
      }),
    )
    write(
      "integrations/host-example/src/main.ts",
      'import React from "react"\nexport const y = React\n',
    )

    // 3. studio reaching into server internals via relative path
    write(
      "apps/studio/package.json",
      JSON.stringify({
        name: "@medical-spatial/studio",
        dependencies: {},
      }),
    )
    write(
      "apps/studio/src/App.tsx",
      'import { createServerRuntime } from "../../server/src/app.js"\nexport const z = createServerRuntime\n',
    )

    // 4. server importing cornerstone, agent-sdk, and agent-sdk-ui
    write(
      "apps/server/package.json",
      JSON.stringify({
        name: "@medical-spatial/server",
        dependencies: {
          "@cornerstonejs/core": "^2.0.0",
          "@medical-spatial/agent-sdk": "workspace:*",
          "@medical-spatial/agent-sdk-ui": "workspace:*",
        },
      }),
    )
    write(
      "apps/server/src/index.ts",
      'import { InMemoryHostStorage } from "@medical-spatial/agent-sdk/testing"\nexport const ok = InMemoryHostStorage\n',
    )

    // 5. spatial importing hono, server, and node:fs
    write(
      "packages/spatial/package.json",
      JSON.stringify({
        name: "@medical-spatial/spatial",
        dependencies: {
          "@medical-spatial/contracts": "workspace:*",
          "@medical-spatial/server": "workspace:*",
          hono: "5.0.3",
        },
      }),
    )
    write(
      "packages/spatial/src/index.ts",
      'import { readFileSync } from "node:fs"\nexport const bad = readFileSync\n',
    )

    // 6. imaging importing react, studio, hono, and node:path
    write(
      "packages/imaging/package.json",
      JSON.stringify({
        name: "@medical-spatial/imaging",
        dependencies: {
          "@medical-spatial/contracts": "workspace:*",
          "@medical-spatial/spatial": "workspace:*",
          "@medical-spatial/studio": "workspace:*",
          react: "^19.0.0",
        },
      }),
    )
    write(
      "packages/imaging/src/index.ts",
      'import { join } from "node:path"\nimport { Hono } from "hono"\nexport const badImg = [join, Hono]\n',
    )

    // 7. core importing hono, react, cornerstone, ui-sdk, pi, server, agent-sdk, and escaping into apps/server
    write(
      "packages/core/package.json",
      JSON.stringify({
        name: "@medical-spatial/core",
        dependencies: {
          "@medical-spatial/contracts": "workspace:*",
          "@medical-spatial/spatial": "workspace:*",
          "@medical-spatial/server": "workspace:*",
          "@medical-spatial/agent-sdk": "workspace:*",
          hono: "5.0.3",
          "@cornerstonejs/core": "5.29.5",
          "@earendil-works/pi-durable": "1.7.0",
          "@ui-sdk/core": "0.1.0-beta.25",
        },
      }),
    )
    write(
      "packages/core/src/index.ts",
      'import React from "react"\nimport { createServerRuntime } from "../../../apps/server/src/app.js"\nexport const badCore = [React, createServerRuntime]\n',
    )

    // 8. sdk importing core, hono, node:sqlite, react
    write(
      "packages/sdk/package.json",
      JSON.stringify({
        name: "@medical-spatial/sdk",
        dependencies: {
          "@medical-spatial/contracts": "workspace:*",
          "@medical-spatial/core": "workspace:*",
          hono: "5.0.3",
        },
      }),
    )
    write(
      "packages/sdk/src/index.ts",
      'import { DatabaseSync } from "node:sqlite"\nimport React from "react"\nexport const badSdk = [DatabaseSync, React]\n',
    )

    // 9. cli importing core, hono, node:sqlite, react
    write(
      "packages/cli/package.json",
      JSON.stringify({
        name: "@medical-spatial/cli",
        dependencies: {
          "@medical-spatial/contracts": "workspace:*",
          "@medical-spatial/sdk": "workspace:*",
          "@medical-spatial/core": "workspace:*",
          "@medical-spatial/agent-sdk": "workspace:*",
          hono: "5.0.3",
        },
      }),
    )
    write(
      "packages/cli/src/index.ts",
      'import { DatabaseSync } from "node:sqlite"\nimport React from "react"\nexport const badCli = [DatabaseSync, React]\n',
    )

    // 10. agent-sdk importing hono, react, core, imaging, agent-sdk-ui, node:sqlite, better-sqlite3
    write(
      "packages/agent-sdk/package.json",
      JSON.stringify({
        name: "@medical-spatial/agent-sdk",
        dependencies: {
          zod: "4.6.7",
          hono: "5.0.3",
          react: "^19.0.0",
          "@medical-spatial/core": "workspace:*",
          "@medical-spatial/imaging": "workspace:*",
          "@medical-spatial/agent-sdk-ui": "workspace:*",
          "better-sqlite3": "^11.0.0",
        },
      }),
    )
    write(
      "packages/agent-sdk/src/index.ts",
      'import { DatabaseSync } from "node:sqlite"\nexport const badAgentSdk = DatabaseSync\n',
    )

    // 11. agent-sdk-ui importing core, imaging, studio, hono, cornerstone, node:fs
    write(
      "packages/agent-sdk-ui/package.json",
      JSON.stringify({
        name: "@medical-spatial/agent-sdk-ui",
        dependencies: {
          "@medical-spatial/agent-sdk": "workspace:*",
          "@medical-spatial/core": "workspace:*",
          "@medical-spatial/imaging": "workspace:*",
          "@medical-spatial/studio": "workspace:*",
          hono: "5.0.3",
          "@cornerstonejs/core": "5.29.5",
        },
      }),
    )
    write(
      "packages/agent-sdk-ui/src/index.ts",
      'import { readFileSync } from "node:fs"\nexport const badAgentSdkUi = readFileSync\n',
    )

    // 12. host importing forbidden packages, subpaths, node:sqlite/bare sqlite in runtime, and node:* / bare builtins / ./runtime in browser entries
    write(
      "packages/host/package.json",
      JSON.stringify({
        name: "@medical-spatial/host",
        dependencies: {
          "@medical-spatial/studio": "workspace:*",
          "@medical-spatial/server": "workspace:*",
          "@medical-spatial/core": "workspace:*",
          "@medical-spatial/cli": "workspace:*",
          "@medical-spatial/imaging": "workspace:*",
          hono: "5.0.3",
          "@hono/node-server": "2.1.13",
          "better-sqlite3": "^11.0.0",
          "@cornerstonejs/core": "5.29.5",
          "@earendil-works/pi-durable": "1.7.0",
          "@ui-sdk/core": "0.1.0-beta.25",
          "react-dom": "^19.0.0",
        },
      }),
    )
    write(
      "packages/host/src/runtime.ts",
      'import { fork } from "node:child_process"\nimport { DatabaseSync } from "node:sqlite"\nimport sqliteBare from "sqlite"\nimport { ensureWorkspaceService } from "@medical-spatial/server/service-manager"\nexport const badHostRuntime = [fork, DatabaseSync, sqliteBare, ensureWorkspaceService]\n',
    )
    write(
      "packages/host/src/runtime-worker.ts",
      'import { pathToFileURL } from "node:url"\nimport { DatabaseSync } from "node:sqlite"\nexport const badHostWorker = [pathToFileURL, DatabaseSync]\n',
    )
    write(
      "packages/host/src/viewer.ts",
      'import { createStudioRuntime } from "./runtime.js"\nimport "./runtime-worker.js"\nexport const badHostViewer = async () => [createStudioRuntime, await import("node:fs")]\n',
    )
    write(
      "packages/host/src/react.ts",
      'import { join } from "node:path"\nexport const badHostReact = join\n',
    )
    write(
      "packages/host/src/agent.ts",
      'import fs from "fs"\nimport { randomUUID } from "node:crypto"\nexport const badHostAgent = [fs, randomUUID]\n',
    )
    write(
      "packages/host/src/session.ts",
      'import { fileURLToPath } from "node:url"\nexport const badHostSession = fileURLToPath\n',
    )

    // 13. study-modules importing react, hono, core, server, imaging, cornerstone, ui-sdk, and node:fs
    write(
      "packages/study-modules/package.json",
      JSON.stringify({
        name: "@medical-spatial/study-modules",
        dependencies: {
          "@medical-spatial/contracts": "workspace:*",
          "@medical-spatial/spatial": "workspace:*",
          "@medical-spatial/sdk": "workspace:*",
          "@medical-spatial/core": "workspace:*",
          "@medical-spatial/server": "workspace:*",
          "@medical-spatial/imaging": "workspace:*",
          react: "^19.0.0",
          hono: "5.0.3",
          "@cornerstonejs/core": "5.29.5",
          "@ui-sdk/core": "0.1.0-beta.25",
        },
      }),
    )
    write(
      "packages/study-modules/src/index.ts",
      'import { readFileSync } from "node:fs"\nimport fs from "fs"\nexport const badStudyModules = [readFileSync, fs]\n',
    )

    const result = checkWorkspaceDependencies(fixtureRoot)
    assert.equal(result.ok, false)

    const reasons = result.violations.map((v) => `${v.package}:${v.specifier}`)
    assert.ok(reasons.includes("@medical-spatial/contracts:react"))
    assert.ok(reasons.includes("@medical-spatial/contracts:node:fs"))
    assert.ok(reasons.includes("@medical-spatial/host-example:@medical-spatial/studio"))
    assert.ok(reasons.includes("@medical-spatial/host-example:react"))
    assert.ok(reasons.includes("@medical-spatial/studio:../../server/src/app.js"))
    assert.ok(reasons.includes("@medical-spatial/server:@cornerstonejs/core"))
    assert.ok(reasons.includes("@medical-spatial/server:@medical-spatial/agent-sdk"))
    assert.ok(reasons.includes("@medical-spatial/server:@medical-spatial/agent-sdk-ui"))
    assert.ok(
      reasons.includes("@medical-spatial/server:@medical-spatial/agent-sdk/testing"),
    )
    assert.ok(reasons.includes("@medical-spatial/spatial:@medical-spatial/server"))
    assert.ok(reasons.includes("@medical-spatial/spatial:hono"))
    assert.ok(reasons.includes("@medical-spatial/spatial:node:fs"))
    assert.ok(reasons.includes("@medical-spatial/imaging:@medical-spatial/studio"))
    assert.ok(reasons.includes("@medical-spatial/imaging:react"))
    assert.ok(reasons.includes("@medical-spatial/imaging:node:path"))
    assert.ok(reasons.includes("@medical-spatial/imaging:hono"))
    assert.ok(reasons.includes("@medical-spatial/core:@medical-spatial/server"))
    assert.ok(reasons.includes("@medical-spatial/core:@medical-spatial/agent-sdk"))
    assert.ok(reasons.includes("@medical-spatial/core:hono"))
    assert.ok(reasons.includes("@medical-spatial/core:@cornerstonejs/core"))
    assert.ok(reasons.includes("@medical-spatial/core:@earendil-works/pi-durable"))
    assert.ok(reasons.includes("@medical-spatial/core:@ui-sdk/core"))
    assert.ok(reasons.includes("@medical-spatial/core:react"))
    assert.ok(
      reasons.includes(
        "@medical-spatial/core:../../../apps/server/src/app.js",
      ),
    )
    assert.ok(reasons.includes("@medical-spatial/sdk:@medical-spatial/core"))
    assert.ok(reasons.includes("@medical-spatial/sdk:hono"))
    assert.ok(reasons.includes("@medical-spatial/sdk:node:sqlite"))
    assert.ok(reasons.includes("@medical-spatial/sdk:react"))
    assert.ok(reasons.includes("@medical-spatial/cli:@medical-spatial/core"))
    assert.ok(reasons.includes("@medical-spatial/cli:@medical-spatial/agent-sdk"))
    assert.ok(reasons.includes("@medical-spatial/cli:hono"))
    assert.ok(reasons.includes("@medical-spatial/cli:node:sqlite"))
    assert.ok(reasons.includes("@medical-spatial/cli:react"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk:hono"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk:react"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk:@medical-spatial/core"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk:@medical-spatial/imaging"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk:@medical-spatial/agent-sdk-ui"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk:better-sqlite3"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk:node:sqlite"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk-ui:@medical-spatial/core"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk-ui:@medical-spatial/imaging"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk-ui:@medical-spatial/studio"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk-ui:hono"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk-ui:@cornerstonejs/core"))
    assert.ok(reasons.includes("@medical-spatial/agent-sdk-ui:node:fs"))
    assert.ok(reasons.includes("@medical-spatial/host:@medical-spatial/studio"))
    assert.ok(reasons.includes("@medical-spatial/host:@medical-spatial/server"))
    assert.ok(reasons.includes("@medical-spatial/host:@medical-spatial/server/service-manager"))
    assert.ok(reasons.includes("@medical-spatial/host:@medical-spatial/core"))
    assert.ok(reasons.includes("@medical-spatial/host:@medical-spatial/cli"))
    assert.ok(reasons.includes("@medical-spatial/host:@medical-spatial/imaging"))
    assert.ok(reasons.includes("@medical-spatial/host:hono"))
    assert.ok(reasons.includes("@medical-spatial/host:@hono/node-server"))
    assert.ok(reasons.includes("@medical-spatial/host:better-sqlite3"))
    assert.ok(reasons.includes("@medical-spatial/host:@cornerstonejs/core"))
    assert.ok(reasons.includes("@medical-spatial/host:@earendil-works/pi-durable"))
    assert.ok(reasons.includes("@medical-spatial/host:@ui-sdk/core"))
    assert.ok(reasons.includes("@medical-spatial/host:react-dom"))
    assert.ok(reasons.includes("@medical-spatial/host:node:sqlite"))
    assert.ok(reasons.includes("@medical-spatial/host:sqlite"))
    assert.ok(reasons.includes("@medical-spatial/host:./runtime.js"))
    assert.ok(reasons.includes("@medical-spatial/host:./runtime-worker.js"))
    assert.ok(reasons.includes("@medical-spatial/host:node:fs"))
    assert.ok(reasons.includes("@medical-spatial/host:fs"))
    assert.ok(reasons.includes("@medical-spatial/host:node:path"))
    assert.ok(reasons.includes("@medical-spatial/host:node:crypto"))
    assert.ok(reasons.includes("@medical-spatial/host:node:url"))
    assert.equal(
      reasons.includes("@medical-spatial/host:node:child_process"),
      false,
      "packages/host/src/runtime.ts should be permitted to import node:child_process",
    )
    assert.ok(reasons.includes("@medical-spatial/study-modules:@medical-spatial/core"))
    assert.ok(reasons.includes("@medical-spatial/study-modules:@medical-spatial/server"))
    assert.ok(reasons.includes("@medical-spatial/study-modules:@medical-spatial/imaging"))
    assert.ok(reasons.includes("@medical-spatial/study-modules:react"))
    assert.ok(reasons.includes("@medical-spatial/study-modules:hono"))
    assert.ok(reasons.includes("@medical-spatial/study-modules:@cornerstonejs/core"))
    assert.ok(reasons.includes("@medical-spatial/study-modules:@ui-sdk/core"))
    assert.ok(reasons.includes("@medical-spatial/study-modules:node:fs"))
    assert.ok(reasons.includes("@medical-spatial/study-modules:fs"))
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})
