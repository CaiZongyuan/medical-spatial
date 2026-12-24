import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  FORBIDDEN_DIR4_AGENT_PATTERNS,
  FORBIDDEN_TIER2_PATTERNS,
  FORBIDDEN_TIER3_HOST_PATTERNS,
  auditExternalDirectory,
  scanInstalledNodeModulesForWorkspaceProtocol,
} from "./verify-c3-external-install.mjs"

test("scanInstalledNodeModulesForWorkspaceProtocol detects unresolved workspace:* leaks", () => {
  const tmp = mkdtempSync(join(tmpdir(), "c3-ext-unit-ws-"))
  try {
    mkdirSync(join(tmp, "node_modules", "@medical-spatial", "host"), { recursive: true })
    writeFileSync(
      join(tmp, "node_modules", "@medical-spatial", "host", "package.json"),
      JSON.stringify({ name: "@medical-spatial/host", version: "0.1.0", dependencies: {} }),
    )
    const clean = scanInstalledNodeModulesForWorkspaceProtocol(tmp)
    assert.equal(clean.ok, true)
    assert.equal(clean.violations.length, 0)

    mkdirSync(join(tmp, "node_modules", "@medical-spatial", "broken"), { recursive: true })
    writeFileSync(
      join(tmp, "node_modules", "@medical-spatial", "broken", "package.json"),
      JSON.stringify({
        name: "@medical-spatial/broken",
        version: "0.1.0",
        dependencies: { "@medical-spatial/contracts": "workspace:*" },
      }),
    )
    const dirty = scanInstalledNodeModulesForWorkspaceProtocol(tmp)
    assert.equal(dirty.ok, false)
    assert.equal(dirty.violations.length, 1)
    assert.equal(dirty.violations[0].specifier, "workspace:*")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("auditExternalDirectory enforces Tier 2, Tier 3 host, and Dir 4 forbidden dependency sets", () => {
  const tmp = mkdtempSync(join(tmpdir(), "c3-ext-unit-deps-"))
  try {
    // Tier 2 forbids react and @medical-spatial/server
    const tier2 = join(tmp, "tier2")
    mkdirSync(join(tier2, "node_modules", "react"), { recursive: true })
    writeFileSync(
      join(tier2, "node_modules", "react", "package.json"),
      JSON.stringify({ name: "react", version: "19.3.1" }),
    )
    assert.equal(auditExternalDirectory(tier2, FORBIDDEN_TIER2_PATTERNS).ok, false)

    // Tier 3 host forbids hono and @medical-spatial/server
    const tier3 = join(tmp, "tier3")
    mkdirSync(join(tier3, "node_modules", "hono"), { recursive: true })
    writeFileSync(
      join(tier3, "node_modules", "hono", "package.json"),
      JSON.stringify({ name: "hono", version: "5.0.3" }),
    )
    assert.equal(auditExternalDirectory(tier3, FORBIDDEN_TIER3_HOST_PATTERNS).ok, false)

    // Dir 4 agent-sdk forbids openai and @medical-spatial/core
    const dir4 = join(tmp, "dir4")
    mkdirSync(join(dir4, "node_modules", "openai"), { recursive: true })
    writeFileSync(
      join(dir4, "node_modules", "openai", "package.json"),
      JSON.stringify({ name: "openai", version: "5.0.0" }),
    )
    assert.equal(auditExternalDirectory(dir4, FORBIDDEN_DIR4_AGENT_PATTERNS).ok, false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
