import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  CORE_NODE_PACKAGES,
  CORE_SQLITE_SCHEMA_VERSION,
  CORE_SQLITE_UPGRADE_PATH,
  FORBIDDEN_CORE_SERVER_PATTERNS,
  auditInstalledNodeModulesTree,
  buildCompatibilityMatrix,
  buildCoreSbom,
  buildLicenseInventory,
  digestCanonicalTextFile,
  findLocalPathOrSecretLeaks,
  validateSbomDocument,
} from "./core-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const RELEASE_DOCS_DIR = join(REPO_ROOT, "docs", "release", "core-v1")

test("committed CycloneDX 1.5 SBOM matches live lockfiles and excludes Studio, Shared Agent SDK & online LLMs", () => {
  const sbomPath = join(RELEASE_DOCS_DIR, "sbom.cdx.json")
  assert.equal(existsSync(sbomPath), true, "docs/release/core-v1/sbom.cdx.json must exist")
  const committed = JSON.parse(readFileSync(sbomPath, "utf8"))

  const validation = validateSbomDocument(committed)
  assert.equal(
    validation.ok,
    true,
    `Committed SBOM failed validation: ${validation.issues.join("; ")}`,
  )

  const { sbom: live, lockDigests } = buildCoreSbom({ repoRoot: REPO_ROOT })
  assert.equal(committed.bomFormat, "CycloneDX")
  assert.equal(committed.specVersion, "1.5")
  assert.equal(committed.serialNumber, live.serialNumber)

  // Verify lockfile SHA-256 properties match live repo lockfiles
  const propMap = new Map(
    committed.metadata.properties.map((p) => [p.name, p.value]),
  )
  for (const [lockRel, digest] of Object.entries(lockDigests)) {
    assert.equal(
      propMap.get(`ms:lockSha256:${lockRel}`),
      digest.sha256,
      `SBOM lock digest mismatch for ${lockRel}`,
    )
  }

  // Exact component bom-ref parity with live lockfile graph
  const committedRefs = committed.components.map((c) => c["bom-ref"]).sort()
  const liveRefs = live.components.map((c) => c["bom-ref"]).sort()
  assert.deepEqual(committedRefs, liveRefs)
  assert.deepEqual(committed.dependencies, live.dependencies)
})

test("committed production license inventory is complete with zero unknown or strong copyleft licenses", () => {
  const sbom = JSON.parse(
    readFileSync(join(RELEASE_DOCS_DIR, "sbom.cdx.json"), "utf8"),
  )
  const committed = JSON.parse(
    readFileSync(join(RELEASE_DOCS_DIR, "licenses.json"), "utf8"),
  )
  const live = buildLicenseInventory({ sbom, repoRoot: REPO_ROOT })

  assert.deepEqual(committed, live)
  assert.equal(committed.auditSummary.unknownLicenseCount, 0)
  assert.equal(committed.auditSummary.strongCopyleftCount, 0)
  assert.equal(committed.auditSummary.studioExcluded, true)
  assert.equal(committed.auditSummary.sharedAgentSdkExcluded, true)
  assert.equal(committed.auditSummary.onlineLlmExcluded, true)
  assert.equal(committed.components.length, sbom.components.length)
  assert.equal(committed.publicCaseDataAttribution.spdxLicense, "CC-BY-4.0")
  assert.equal(committed.publicCaseDataAttribution.rawBinariesCommittedToGit, false)
  assert.deepEqual(findLocalPathOrSecretLeaks(committed), [])
})

test("committed compatibility matrix aligns with SQLite v11, lockfiles, and all Core packages", () => {
  const matrixPath = join(RELEASE_DOCS_DIR, "compatibility-matrix.json")
  assert.equal(existsSync(matrixPath), true)
  const committed = JSON.parse(readFileSync(matrixPath, "utf8"))
  const { lockDigests } = buildCoreSbom({ repoRoot: REPO_ROOT })
  const live = buildCompatibilityMatrix({ repoRoot: REPO_ROOT, lockDigests })

  assert.equal(committed.protocolsAndSchemas.sqliteSchemaVersion, CORE_SQLITE_SCHEMA_VERSION)
  assert.equal(committed.protocolsAndSchemas.sqliteUpgradePath, CORE_SQLITE_UPGRADE_PATH)
  assert.equal(committed.protocolsAndSchemas.serviceProtocolVersion, 1)
  assert.equal(committed.protocolsAndSchemas.contractSchemaVersion, 1)
  assert.deepEqual(committed.exclusions, {
    studioWeb: true,
    sharedAgentSdk: true,
    onlineLlmModels: true,
  })
  assert.deepEqual(committed.lockfiles, live.lockfiles)
  assert.deepEqual(committed.deliverables, live.deliverables)
  assert.ok(
    Array.isArray(committed.releaseArtifacts) && committed.releaseArtifacts.length >= 15,
    "compatibility-matrix.json must record packed release artifact SHA-256 digests",
  )

  for (const relPath of Object.values(
    committed.verificationAndPerformanceReports,
  )) {
    assert.equal(
      existsSync(join(REPO_ROOT, relPath)),
      true,
      `Referenced evidence report missing: ${relPath}`,
    )
  }
  assert.deepEqual(
    findLocalPathOrSecretLeaks(
      readFileSync(join(REPO_ROOT, "docs", "evidence", "M5", "MS-61.md"), "utf8"),
    ),
    [],
    "docs/evidence/M5/MS-61.md must contain zero local filesystem path or secret leaks",
  )
  assert.deepEqual(findLocalPathOrSecretLeaks(committed), [])
})

test("Core Node/TS packages declare clean packable metadata and server has zero forbidden deps", () => {
  for (const pkg of CORE_NODE_PACKAGES) {
    const pkgJson = JSON.parse(
      readFileSync(join(REPO_ROOT, pkg.relDir, "package.json"), "utf8"),
    )
    assert.equal(pkgJson.name, pkg.name)
    assert.ok(Array.isArray(pkgJson.files) && pkgJson.files.includes("dist"), `${pkg.name} must declare files: ["dist", ...]`)
    assert.ok(pkgJson.exports && typeof pkgJson.exports === "object", `${pkg.name} must declare exports`)
    assert.ok(pkgJson.main && pkgJson.types, `${pkg.name} must declare main and types`)
    if (pkg.scope === "core-server-node") {
      for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
        for (const pattern of FORBIDDEN_CORE_SERVER_PATTERNS) {
          assert.equal(
            pattern.test(dep),
            false,
            `${pkg.name} declares forbidden dependency ${dep}`,
          )
        }
      }
    }
  }
})

test("API and permissions guide covers all standard D03 permissions with zero path leaks", async () => {
  const guidePath = join(RELEASE_DOCS_DIR, "api-and-permissions.md")
  assert.equal(existsSync(guidePath), true)
  const text = readFileSync(guidePath, "utf8")
  assert.deepEqual(findLocalPathOrSecretLeaks(text), [])

  const { SERVICE_PERMISSIONS } = await import("../packages/contracts/dist/index.js")
  for (const perm of Object.values(SERVICE_PERMISSIONS)) {
    assert.equal(
      text.includes(perm),
      true,
      `api-and-permissions.md must document permission "${perm}"`,
    )
  }
})

test("canonical text digest normalizes CRLF and LF identically across Windows and POSIX", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ms61-crlf-unit-"))
  try {
    const lfPath = join(tmp, "lock-lf.yaml")
    const crlfPath = join(tmp, "lock-crlf.yaml")
    const sample = "lockfileVersion: '9.0'\nimporters:\n  packages/contracts:\n    dependencies:\n      zod: 4.6.7\n"
    writeFileSync(lfPath, sample, "utf8")
    writeFileSync(crlfPath, sample.replace(/\n/g, "\r\n"), "utf8")
    const dLf = digestCanonicalTextFile(lfPath)
    const dCrlf = digestCanonicalTextFile(crlfPath)
    assert.deepEqual(dCrlf, dLf)
    assert.equal(dCrlf.byteLength, Buffer.byteLength(sample, "utf8"))
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient Windows cleanup delay
    }
  }
})

test("leak scanner and installed node_modules auditor catch forbidden inputs reliably", () => {
  assert.ok(findLocalPathOrSecretLeaks("C:\\Users\\alice\\secret").length > 0)
  assert.ok(findLocalPathOrSecretLeaks("/home/alice/project").length > 0)
  assert.ok(findLocalPathOrSecretLeaks("Bearer abcdefghijklmnopqrstuvwxyz1234").length > 0)
  assert.equal(findLocalPathOrSecretLeaks({ ok: true, path: "docs/release/core-v1/sbom.cdx.json" }).length, 0)

  const tmp = mkdtempSync(join(tmpdir(), "ms61-audit-unit-"))
  try {
    mkdirSync(join(tmp, "node_modules", "hono"), { recursive: true })
    writeFileSync(
      join(tmp, "node_modules", "hono", "package.json"),
      JSON.stringify({ name: "hono", version: "5.0.3" }),
    )
    const cleanAudit = auditInstalledNodeModulesTree(tmp)
    assert.equal(cleanAudit.ok, true)
    assert.equal(cleanAudit.packageCount, 1)

    mkdirSync(join(tmp, "node_modules", "react"), { recursive: true })
    writeFileSync(
      join(tmp, "node_modules", "react", "package.json"),
      JSON.stringify({ name: "react", version: "19.3.1" }),
    )
    const dirtyAudit = auditInstalledNodeModulesTree(tmp)
    assert.equal(dirtyAudit.ok, false)
    assert.equal(dirtyAudit.violations.length, 1)
    assert.equal(dirtyAudit.violations[0].package, "react")
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient Windows SQLite handle release delay
    }
  }
})

test("live Core upgrade migration (v1 -> v11) and actionable diagnostics for missing worker and incompatible versions", async () => {
  const serverDist = join(REPO_ROOT, "apps", "server", "dist", "index.js")
  const coreDist = join(REPO_ROOT, "packages", "core", "dist", "index.js")
  if (!existsSync(serverDist) || !existsSync(coreDist)) {
    return
  }

  const { CoreStoreError, WorkspaceStore } = await import("../packages/core/dist/index.js")
  const { createServerRuntime } = await import("../apps/server/dist/index.js")

  const tmp = mkdtempSync(join(tmpdir(), "ms61-unit-diag-"))
  try {
    // 1. Upgrade migration v1 -> v10
    const migDir = join(tmp, "ws-v1")
    const v1Store = WorkspaceStore.open({
      workspaceDir: migDir,
      workspaceId: "ws-mig-unit",
      targetSchemaVersion: 1,
    })
    assert.equal(v1Store.getWorkspaceInfo().sqlite.schemaUserVersion, 1)
    v1Store.ensureProject("proj-v1", "Legacy v1 Project")
    v1Store.close()

    const v10Store = WorkspaceStore.open({
      workspaceDir: migDir,
      workspaceId: "ws-mig-unit",
    })
    assert.equal(v10Store.getWorkspaceInfo().sqlite.schemaUserVersion, CORE_SQLITE_SCHEMA_VERSION)
    assert.equal(v10Store.verifyWorkspace().ok, true)
    assert.equal(v10Store.getProject("proj-v1")?.projectId, "proj-v1")
    v10Store.close()

    // 2. Future SQLite schema v999 fails closed with UNSUPPORTED_SCHEMA_VERSION
    const futureDir = join(tmp, "ws-v999")
    const s = WorkspaceStore.open({ workspaceDir: futureDir, workspaceId: "ws-v999" })
    s.close()
    const rawDb = new DatabaseSync(join(futureDir, "core.sqlite"))
    rawDb.exec("PRAGMA user_version = 999;")
    rawDb.close()
    assert.throws(
      () => WorkspaceStore.open({ workspaceDir: futureDir, workspaceId: "ws-v999" }),
      (err) =>
        err instanceof CoreStoreError &&
        err.code === "UNSUPPORTED_SCHEMA_VERSION" &&
        err.details?.databaseSchemaVersion === 999 &&
        Array.isArray(err.suggestions) &&
        err.suggestions.length > 0,
    )

    // 3. Missing Spatial Worker + protocol/schema header mismatches
    const runtime = createServerRuntime({
      persistentWorker: false,
      workerOptions: {
        commandSpec: { command: "nonexistent-medical-spatial-worker-unit", args: [] },
        probeTimeoutMs: 2000,
      },
    })
    try {
      const hRes = await runtime.app.request("http://127.0.0.1/v1/health")
      const hJson = await hRes.json()
      assert.equal(hJson.data.status, "degraded")
      assert.equal(hJson.data.worker.status, "degraded")
      assert.equal(hJson.data.worker.degradedReason.code, "WORKER_UNAVAILABLE")
      assert.deepEqual(findLocalPathOrSecretLeaks(hJson), [])

      const pRes = await runtime.app.request("http://127.0.0.1/v1/health", {
        headers: { "X-MS-Protocol-Version": "99" },
      })
      assert.equal(pRes.status, 426)
      const pJson = await pRes.json()
      assert.equal(pJson.error.code, "SERVICE_PROTOCOL_INCOMPATIBLE")

      const sRes = await runtime.app.request("http://127.0.0.1/v1/health", {
        headers: { "X-MS-Schema-Version": "99" },
      })
      assert.equal(sRes.status, 426)
      const sJson = await sRes.json()
      assert.equal(sJson.error.code, "UNSUPPORTED_SCHEMA_VERSION")
    } finally {
      await runtime.close()
    }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient Windows SQLite handle release delay
    }
  }
})
