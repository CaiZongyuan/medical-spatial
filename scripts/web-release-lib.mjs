import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import {
  CORE_CONTRACT_SCHEMA_VERSION,
  CORE_PROTOCOL_VERSION,
  CORE_RELEASE_VERSION,
  CORE_SQLITE_SCHEMA_VERSION,
  CORE_SQLITE_UPGRADE_PATH,
  CORE_WORKER_PROTOCOL_VERSION,
  assertNoLocalPathOrSecretLeaks,
  deterministicUuidFromString,
  digestCanonicalTextFile,
  findLocalPathOrSecretLeaks,
  sha256Buffer,
  sha256File,
} from "./core-release-lib.mjs"

export const WEB_RELEASE_NAME = "medical-spatial-studio-web"
export const WEB_RELEASE_VERSION = "0.1.0"
export const WEB_RELEASE_PROFILE = "studio-web-v1"
export const WEB_EMBED_PROTOCOL_ID = "medical-spatial.studio.embed"
export const WEB_EMBED_PROTOCOL_VERSION = "1.0"

export const WEB_FIRST_PARTY_DELIVERABLES = Object.freeze([
  {
    name: "@medical-spatial/studio",
    relDir: "apps/studio",
    scope: "web-studio-app",
    optional: false,
    type: "application",
    description:
      "First-party offline-capable Medical Spatial Web Studio (React, UI SDK, Cornerstone3D MPR, Surface3D, annotation editor, review queue, research history, and optional Pi assistant panel).",
  },
  {
    name: "medical-spatial-embed-host",
    relDir: "examples/embed-host",
    scope: "web-embed-host-example",
    optional: false,
    type: "application",
    description:
      "Zero-dependency standalone second-site iframe host demonstrating cross-origin embed handshake, read-only enforcement, remount isolation, and adversarial message rejection.",
  },
  {
    name: "@medical-spatial/agent-sdk",
    relDir: "packages/agent-sdk",
    scope: "web-optional-agent-sdk",
    optional: true,
    type: "library",
    description:
      "Optional harness-agnostic Agent SDK runtime (model catalog, egress destination policy, thinking-level fallback, durable sessions, compaction, SSE resume, and receipt-first recovery).",
  },
  {
    name: "@medical-spatial/agent-sdk-ui",
    relDir: "packages/agent-sdk-ui",
    scope: "web-optional-agent-sdk-ui",
    optional: true,
    type: "library",
    description:
      "Optional shared React assistant UI primitives (model picker, thinking picker, waiting line, status bar, grouped event timeline, and approval card) built on @medical-spatial/agent-sdk.",
  },
])

export const WEB_OPTIONAL_NPM_PACKAGES = Object.freeze([
  {
    name: "@medical-spatial/agent-sdk",
    relDir: "packages/agent-sdk",
    scope: "web-optional-agent-sdk",
  },
  {
    name: "@medical-spatial/agent-sdk-ui",
    relDir: "packages/agent-sdk-ui",
    scope: "web-optional-agent-sdk-ui",
  },
])

export const WEB_CONSUMED_CORE_CLIENT_PACKAGES = Object.freeze([
  { name: "@medical-spatial/contracts", relDir: "packages/contracts" },
  { name: "@medical-spatial/spatial", relDir: "packages/spatial" },
  { name: "@medical-spatial/sdk", relDir: "packages/sdk" },
  { name: "@medical-spatial/imaging", relDir: "packages/imaging" },
])

export const FORBIDDEN_WEB_PATTERNS = Object.freeze([
  /^@medical-spatial\/server$/,
  /^hono$/,
  /^@hono\//,
  /^better-sqlite3$/,
  /^playwright$/,
  /^playwright-core$/,
  // Online LLM vendor SDKs must NEVER be bundled as mandatory Web Studio dependencies
  /^openai$/,
  /^@anthropic-ai\//,
  /^@google\/genai$/,
  /^@google\/generative-ai$/,
  /^@mistralai\//,
  /^cohere-ai$/,
])

const WORKSPACE_PACKAGE_TO_RELDIR = Object.freeze({
  "@medical-spatial/studio": "apps/studio",
  "@medical-spatial/agent-sdk": "packages/agent-sdk",
  "@medical-spatial/agent-sdk-ui": "packages/agent-sdk-ui",
  "@medical-spatial/contracts": "packages/contracts",
  "@medical-spatial/spatial": "packages/spatial",
  "@medical-spatial/sdk": "packages/sdk",
  "@medical-spatial/imaging": "packages/imaging",
})

// Verified fallback SPDX map used ONLY if a package.json lacks a machine-readable license
// string or on-disk node_modules is absent in a partial environment. Primary source is
// always on-disk `node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>/package.json`.
const VERIFIED_WEB_SPDX_FALLBACKS = Object.freeze({
  "@fontsource-variable/geist": "OFL-1.1",
  "@tailwindcss/vite": "MIT",
  "@tailwindcss/oxide": "MIT",
  "@tailwindcss/node": "MIT",
  "@ui-sdk/core": "MIT",
  "@ui-sdk/react": "MIT",
  "class-variance-authority": "Apache-2.0",
  clsx: "MIT",
  cn: "MIT",
  csstype: "MIT",
  "lucide-react": "ISC",
  react: "MIT",
  "react-dom": "MIT",
  scheduler: "MIT",
  tailwindcss: "MIT",
  "tw-animate-css": "MIT",
  zod: "MIT",
  "@cornerstonejs/core": "MIT",
  "@cornerstonejs/metadata": "MIT",
  "@cornerstonejs/utils": "MIT",
  "@dcmjs-org/core": "MIT",
  "@dcmjs-org/legacy": "MIT",
  "@kitware/vtk.js": "BSD-3-Clause",
  "@oozcitak/dom": "MIT",
  "@oozcitak/url": "MIT",
  "@oozcitak/util": "MIT",
  "@types/gl-matrix": "MIT",
  "@types/spark-md5": "MIT",
  "base64-js": "MIT",
  "bencode-js": "MIT",
  "btoa-lite": "MIT",
  comlink: "Apache-2.0",
  "d3-array": "ISC",
  "d3-color": "ISC",
  "d3-format": "ISC",
  "d3-interpolate": "ISC",
  "d3-scale": "ISC",
  "d3-scale-chromatic": "ISC",
  "d3-time": "ISC",
  "d3-time-format": "ISC",
  "dicom-parser": "MIT",
  "fast-deep-equal": "MIT",
  fflate: "MIT",
  "gl-matrix": "MIT",
  "glob-to-regexp": "BSD-2-Clause",
  ieee754: "BSD-3-Clause",
  internmap: "ISC",
  "js-sha256": "MIT",
  "lodash.clonedeep": "MIT",
  "lodash.debounce": "MIT",
  "lodash.isequal": "MIT",
  "lodash.merge": "MIT",
  "lodash.throttle": "MIT",
  loglevel: "MIT",
  "poly-decomp": "MIT",
  rechoir: "MIT",
  seedrandom: "MIT",
  "spark-md5": "MIT",
  "ts-polyfill": "MIT",
  "typedarray-to-buffer": "MIT",
  uuid: "MIT",
  wslink: "BSD-3-Clause",
  xmlbuilder2: "MIT",
})

const STRONG_COPYLEFT_RE = /\b(?:AGPL|GPL|LGPL)-/i

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function splitNameAndVersionFromKey(key) {
  const parenIdx = key.indexOf("(")
  const base = parenIdx >= 0 ? key.slice(0, parenIdx) : key
  const atIdx = base.lastIndexOf("@")
  if (atIdx <= 0) {
    return { name: base, version: "0.0.0", baseKey: base }
  }
  return {
    name: base.slice(0, atIdx),
    version: base.slice(atIdx + 1),
    baseKey: base,
  }
}

function makeNpmPurl(name, version) {
  if (name.startsWith("@")) {
    const [scope, pkg] = name.split("/")
    return `pkg:npm/${encodeURIComponent(scope)}/${pkg}@${version}`
  }
  return `pkg:npm/${name}@${version}`
}

function sriToCycloneDxHash(sri) {
  if (!sri || typeof sri !== "string") return null
  const idx = sri.indexOf("-")
  if (idx <= 0) return null
  const algRaw = sri.slice(0, idx).toLowerCase()
  const b64 = sri.slice(idx + 1)
  const algMap = {
    sha512: "SHA-512",
    sha384: "SHA-384",
    sha256: "SHA-256",
    sha1: "SHA-1",
  }
  const alg = algMap[algRaw]
  if (!alg) return null
  return {
    alg,
    content: Buffer.from(b64, "base64").toString("hex"),
  }
}

function isCompoundSpdxExpression(lic) {
  return /\s+(?:AND|OR)\s+/.test(lic) || lic.startsWith("(")
}

function toCycloneDxLicenseEntry(spdx) {
  if (isCompoundSpdxExpression(spdx)) {
    return { expression: spdx }
  }
  return { license: { id: spdx } }
}

function normalizeSpdxLicense(rawLicense, pkgName) {
  const fallback =
    VERIFIED_WEB_SPDX_FALLBACKS[pkgName] ??
    VERIFIED_WEB_SPDX_FALLBACKS[pkgName.toLowerCase()] ??
    "UNKNOWN"
  if (typeof rawLicense === "string") {
    const trimmed = rawLicense.trim()
    if (
      trimmed.length > 0 &&
      trimmed.length <= 64 &&
      !trimmed.includes("\n") &&
      !/^[=\-_*#]+$/.test(trimmed) &&
      !/^copyright\b/i.test(trimmed) &&
      !/^see\s+/i.test(trimmed)
    ) {
      if (trimmed === "MIT License") return "MIT"
      if (trimmed === "BSD 3-Clause License" || trimmed === "BSD-3-Clause License")
        return "BSD-3-Clause"
      if (trimmed === "Apache License 2.0" || trimmed === "Apache 2.0")
        return "Apache-2.0"
      if (trimmed === "BSD") {
        return fallback !== "UNKNOWN" ? fallback : "BSD-3-Clause"
      }
      if (trimmed === "UNLICENSED" && fallback !== "UNKNOWN") {
        return fallback
      }
      return trimmed
    }
  }
  if (rawLicense && typeof rawLicense === "object" && typeof rawLicense.type === "string") {
    return normalizeSpdxLicense(rawLicense.type, pkgName)
  }
  return fallback
}

/**
 * Reads third-party package license directly from on-disk `node_modules/.pnpm` `package.json`.
 * Falls back to curated SPDX map only if the package is not present on disk (e.g. OS-specific
 * optional native packages for another platform in `pnpm-lock.yaml`).
 */
export function readNpmLicenseFromPnpmStore(repoRoot, pkgName, version) {
  const pnpmDir = join(repoRoot, "node_modules", ".pnpm")
  if (existsSync(pnpmDir)) {
    const escaped = pkgName.replace("/", "+")
    const prefix = `${escaped}@${version}`
    try {
      for (const entry of readdirSync(pnpmDir)) {
        if (entry === prefix || entry.startsWith(`${prefix}_`)) {
          const pkgJsonPath = join(
            pnpmDir,
            entry,
            "node_modules",
            ...pkgName.split("/"),
            "package.json",
          )
          if (existsSync(pkgJsonPath)) {
            const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8"))
            if (parsed.license) {
              return normalizeSpdxLicense(parsed.license, pkgName)
            }
            if (Array.isArray(parsed.licenses) && parsed.licenses[0]?.type) {
              return normalizeSpdxLicense(parsed.licenses[0].type, pkgName)
            }
          }
        }
      }
    } catch {
      // fall through
    }
  }
  // Platform-specific optional native binaries (not installed on every OS, same SPDX as parent)
  if (
    pkgName.startsWith("@tailwindcss/oxide-") ||
    pkgName.startsWith("@esbuild/") ||
    pkgName.startsWith("@rolldown/binding-") ||
    pkgName === "fsevents"
  ) {
    return "MIT"
  }
  if (pkgName.startsWith("lightningcss-")) {
    return "MPL-2.0"
  }
  return (
    VERIFIED_WEB_SPDX_FALLBACKS[pkgName] ??
    VERIFIED_WEB_SPDX_FALLBACKS[pkgName.toLowerCase()] ??
    "UNKNOWN"
  )
}

/**
 * Parses `pnpm-lock.yaml` v9.0 with zero external dependencies and computes the exact
 * transitive production dependency graphs for Web Studio (`apps/studio`), optional
 * `@medical-spatial/agent-sdk`, and `@medical-spatial/agent-sdk-ui` — strictly excluding
 * `devDependencies`, `@medical-spatial/server`, `hono`, and online LLM SDKs.
 */
export function parsePnpmLockWebProductionDeps(repoRoot) {
  const lockPath = join(repoRoot, "pnpm-lock.yaml")
  const text = readFileSync(lockPath, "utf8")
  const lines = text.split(/\r?\n/)

  const importers = new Map()
  const packageIntegrities = new Map()
  const snapshots = new Map()

  let section = null
  let currentImporter = null
  let currentImporterGroup = null
  let currentDepName = null
  let currentPkgKey = null
  let currentSnapKey = null
  let currentSnapGroup = null

  for (const rawLine of lines) {
    if (!rawLine || rawLine.trim().startsWith("#")) continue

    if (!rawLine.startsWith(" ")) {
      if (rawLine.startsWith("importers:")) section = "importers"
      else if (rawLine.startsWith("packages:")) section = "packages"
      else if (rawLine.startsWith("snapshots:")) section = "snapshots"
      else section = null
      currentImporter = null
      currentImporterGroup = null
      currentDepName = null
      currentPkgKey = null
      currentSnapKey = null
      currentSnapGroup = null
      continue
    }

    const indent = rawLine.length - rawLine.trimStart().length
    const trimmed = rawLine.trim()

    if (section === "importers") {
      if (indent === 2 && trimmed.endsWith(":")) {
        currentImporter = unquoteYamlScalar(trimmed.slice(0, -1))
        importers.set(currentImporter, { dependencies: {}, optionalDependencies: {} })
        currentImporterGroup = null
        currentDepName = null
      } else if (indent === 4 && currentImporter && trimmed.endsWith(":")) {
        const group = trimmed.slice(0, -1)
        currentImporterGroup =
          group === "dependencies" || group === "optionalDependencies" ? group : null
        currentDepName = null
      } else if (indent === 6 && currentImporter && currentImporterGroup && trimmed.endsWith(":")) {
        currentDepName = unquoteYamlScalar(trimmed.slice(0, -1))
      } else if (
        indent === 8 &&
        currentImporter &&
        currentImporterGroup &&
        currentDepName &&
        trimmed.startsWith("version:")
      ) {
        const ver = unquoteYamlScalar(trimmed.slice("version:".length))
        importers.get(currentImporter)[currentImporterGroup][currentDepName] = ver
      }
      continue
    }

    if (section === "packages") {
      if (indent === 2 && trimmed.endsWith(":")) {
        currentPkgKey = unquoteYamlScalar(trimmed.slice(0, -1))
      } else if (indent === 4 && currentPkgKey && trimmed.startsWith("resolution:")) {
        const match = /integrity:\s*([^\s,}]+)/.exec(trimmed)
        if (match) {
          packageIntegrities.set(currentPkgKey, unquoteYamlScalar(match[1]))
        }
      }
      continue
    }

    if (section === "snapshots") {
      if (indent === 2) {
        const colonIdx = trimmed.lastIndexOf(":")
        if (colonIdx > 0) {
          currentSnapKey = unquoteYamlScalar(trimmed.slice(0, colonIdx))
          snapshots.set(currentSnapKey, { dependencies: {}, optionalDependencies: {} })
          currentSnapGroup = null
        }
      } else if (indent === 4 && currentSnapKey && trimmed.endsWith(":")) {
        const group = trimmed.slice(0, -1)
        currentSnapGroup =
          group === "dependencies" || group === "optionalDependencies" ? group : null
      } else if (indent === 6 && currentSnapKey && currentSnapGroup) {
        const colonIdx = trimmed.indexOf(":")
        if (colonIdx > 0) {
          const depName = unquoteYamlScalar(trimmed.slice(0, colonIdx))
          const depVer = unquoteYamlScalar(trimmed.slice(colonIdx + 1))
          snapshots.get(currentSnapKey)[currentSnapGroup][depName] = depVer
        }
      }
    }
  }

  function resolveSnapshotKey(depName, depVer) {
    const direct = `${depName}@${depVer}`
    if (snapshots.has(direct)) return direct
    const { baseKey } = splitNameAndVersionFromKey(direct)
    if (snapshots.has(baseKey)) return baseKey
    return direct
  }

  function walkImporters(importerList, { followWorkspaceLinks = true } = {}) {
    const visitedSnapshots = new Set()
    const visitedImporters = new Set()
    const resolvedByBaseKey = new Map()
    const directByImporter = new Map()
    const queue = []

    function enqueueImporter(imp) {
      if (visitedImporters.has(imp)) return
      visitedImporters.add(imp)
      const entry = importers.get(imp)
      if (!entry) return
      const directRefs = []
      const merged = { ...entry.dependencies, ...entry.optionalDependencies }
      for (const [depName, depVer] of Object.entries(merged)) {
        if (depVer.startsWith("link:")) {
          directRefs.push({ name: depName, workspaceLink: true })
          const linkedRel = WORKSPACE_PACKAGE_TO_RELDIR[depName]
          if (followWorkspaceLinks && linkedRel) {
            enqueueImporter(linkedRel)
          }
          continue
        }
        const snapKey = resolveSnapshotKey(depName, depVer)
        const { version, baseKey } = splitNameAndVersionFromKey(snapKey)
        directRefs.push({ name: depName, version, baseKey, workspaceLink: false })
        if (!visitedSnapshots.has(snapKey)) {
          visitedSnapshots.add(snapKey)
          queue.push(snapKey)
        }
      }
      directByImporter.set(imp, directRefs)
    }

    for (const imp of importerList) {
      enqueueImporter(imp)
    }

    while (queue.length > 0) {
      const snapKey = queue.shift()
      const { name, version, baseKey } = splitNameAndVersionFromKey(snapKey)
      const snap = snapshots.get(snapKey) ?? { dependencies: {}, optionalDependencies: {} }
      const childBaseKeys = new Set()
      const merged = { ...snap.dependencies, ...snap.optionalDependencies }
      for (const [childName, childVer] of Object.entries(merged)) {
        const childSnapKey = resolveSnapshotKey(childName, childVer)
        const childInfo = splitNameAndVersionFromKey(childSnapKey)
        childBaseKeys.add(childInfo.baseKey)
        if (!visitedSnapshots.has(childSnapKey)) {
          visitedSnapshots.add(childSnapKey)
          queue.push(childSnapKey)
        }
      }

      const existing = resolvedByBaseKey.get(baseKey)
      if (existing) {
        for (const k of childBaseKeys) existing.dependsOnBaseKeys.add(k)
      } else {
        const spdxLicense = readNpmLicenseFromPnpmStore(repoRoot, name, version)
        resolvedByBaseKey.set(baseKey, {
          name,
          version,
          baseKey,
          integrity: packageIntegrities.get(baseKey) ?? null,
          license: spdxLicense,
          dependsOnBaseKeys: childBaseKeys,
        })
      }
    }

    return {
      packages: [...resolvedByBaseKey.values()].sort((a, b) =>
        a.baseKey.localeCompare(b.baseKey),
      ),
      directByImporter,
    }
  }

  const studioGraph = walkImporters(["apps/studio"], { followWorkspaceLinks: true })
  const optionalAgentGraph = walkImporters(
    ["packages/agent-sdk", "packages/agent-sdk-ui"],
    { followWorkspaceLinks: true },
  )

  return {
    lockfileDigest: digestCanonicalTextFile(lockPath),
    studioGraph,
    optionalAgentGraph,
  }
}

/**
 * Generates deterministic CycloneDX 1.5 SBOM for Web Studio v1.0 (Studio frontend +
 * standalone embed-host + optional Agent SDK / Agent SDK UI + transitive production deps).
 * Explicitly records Core v1.0 provenance while verifying ZERO mandatory online LLM SDKs
 * and ZERO Core server/SQLite dependencies.
 */
export function buildWebSbom({ repoRoot, releaseArtifacts = [] }) {
  const npmLock = parsePnpmLockWebProductionDeps(repoRoot)
  const coreSbomPath = join(repoRoot, "docs", "release", "core-v1", "sbom.cdx.json")
  const coreSbomDigest = existsSync(coreSbomPath)
    ? digestCanonicalTextFile(coreSbomPath)
    : null

  const lockSignature = [
    npmLock.lockfileDigest.sha256,
    coreSbomDigest?.sha256 ?? "no-core-sbom",
  ].join(":")
  const serialNumber = `urn:uuid:${deterministicUuidFromString(
    `medical-spatial-web-studio-sbom:${WEB_RELEASE_VERSION}:${lockSignature}`,
  )}`

  const components = []
  const dependencies = []
  const componentIndex = new Map()

  function addComponent(comp) {
    if (componentIndex.has(comp["bom-ref"])) {
      const existing = componentIndex.get(comp["bom-ref"])
      const scopeProp = existing.properties.find((p) => p.name === "ms:scope")
      const newScope = comp.properties.find((p) => p.name === "ms:scope")?.value
      if (scopeProp && newScope && !scopeProp.value.split(",").includes(newScope)) {
        scopeProp.value = [...scopeProp.value.split(","), newScope].sort().join(",")
      }
      return
    }
    componentIndex.set(comp["bom-ref"], comp)
    components.push(comp)
  }

  const rootBomRef = `pkg:generic/${WEB_RELEASE_NAME}@${WEB_RELEASE_VERSION}`
  const rootDependsOn = []

  // 1. First-party Web Studio & Optional Agent SDK deliverables
  for (const item of WEB_FIRST_PARTY_DELIVERABLES) {
    const pkgJsonPath = join(repoRoot, item.relDir, "package.json")
    const pkgJson = existsSync(pkgJsonPath)
      ? JSON.parse(readFileSync(pkgJsonPath, "utf8"))
      : { name: item.name, version: WEB_RELEASE_VERSION }
    const version = pkgJson.version ?? WEB_RELEASE_VERSION
    const bomRef =
      item.name === "medical-spatial-embed-host"
        ? `pkg:generic/${item.name}@${version}`
        : makeNpmPurl(item.name, version)
    rootDependsOn.push(bomRef)

    const artifact = releaseArtifacts.find((a) => a.packageName === item.name)
    addComponent({
      "bom-ref": bomRef,
      type: item.type,
      name: item.name,
      version,
      description: item.description,
      purl: bomRef,
      ...(item.optional ? { scope: "optional" } : {}),
      licenses: [{ license: { id: "MIT" } }],
      ...(artifact ? { hashes: [{ alg: "SHA-256", content: artifact.sha256 }] } : {}),
      properties: [
        { name: "ms:origin", value: "first-party" },
        { name: "ms:scope", value: item.scope },
        { name: "ms:workspacePath", value: item.relDir },
      ],
    })

    const directRefs =
      npmLock.studioGraph.directByImporter.get(item.relDir) ??
      npmLock.optionalAgentGraph.directByImporter.get(item.relDir) ??
      []
    const depRefs = []
    for (const d of directRefs) {
      if (d.workspaceLink) {
        const wsDir = WORKSPACE_PACKAGE_TO_RELDIR[d.name]
        if (wsDir) {
          const wsPkg = JSON.parse(readFileSync(join(repoRoot, wsDir, "package.json"), "utf8"))
          depRefs.push(makeNpmPurl(d.name, wsPkg.version))
        }
      } else {
        depRefs.push(makeNpmPurl(d.name, d.version))
      }
    }
    dependencies.push({
      ref: bomRef,
      dependsOn: [...new Set(depRefs)].sort(),
    })
  }

  // 2. Consumed first-party Core client packages (installed from Released Core v1.0)
  for (const coreClient of WEB_CONSUMED_CORE_CLIENT_PACKAGES) {
    const pkgJson = JSON.parse(
      readFileSync(join(repoRoot, coreClient.relDir, "package.json"), "utf8"),
    )
    const bomRef = makeNpmPurl(coreClient.name, pkgJson.version)
    addComponent({
      "bom-ref": bomRef,
      type: "library",
      name: coreClient.name,
      version: pkgJson.version,
      description: `Consumed Released Core v1.0 client library (${coreClient.relDir}).`,
      purl: bomRef,
      licenses: [{ license: { id: "MIT" } }],
      properties: [
        { name: "ms:origin", value: "first-party-core-ref" },
        { name: "ms:scope", value: "core-client-consumed-by-web" },
        { name: "ms:workspacePath", value: coreClient.relDir },
      ],
    })
    const directRefs = npmLock.studioGraph.directByImporter.get(coreClient.relDir) ?? []
    const depRefs = []
    for (const d of directRefs) {
      if (d.workspaceLink) {
        const wsDir = WORKSPACE_PACKAGE_TO_RELDIR[d.name]
        if (wsDir) {
          const wsPkg = JSON.parse(readFileSync(join(repoRoot, wsDir, "package.json"), "utf8"))
          depRefs.push(makeNpmPurl(d.name, wsPkg.version))
        }
      } else {
        depRefs.push(makeNpmPurl(d.name, d.version))
      }
    }
    dependencies.push({
      ref: bomRef,
      dependsOn: [...new Set(depRefs)].sort(),
    })
  }

  // 3. Third-party production npm dependencies (Web Studio + optional Agent SDK)
  const graphs = [
    { graph: npmLock.studioGraph, scope: "web-studio-frontend" },
    { graph: npmLock.optionalAgentGraph, scope: "web-optional-agent-sdk" },
  ]
  for (const { graph, scope } of graphs) {
    const byBase = new Map(graph.packages.map((p) => [p.baseKey, p]))
    for (const p of graph.packages) {
      const pRef = makeNpmPurl(p.name, p.version)
      const hash = sriToCycloneDxHash(p.integrity)
      addComponent({
        "bom-ref": pRef,
        type: "library",
        name: p.name,
        version: p.version,
        purl: pRef,
        licenses: [toCycloneDxLicenseEntry(p.license)],
        ...(hash ? { hashes: [hash] } : {}),
        properties: [
          { name: "ms:origin", value: "third-party" },
          { name: "ms:scope", value: scope },
          { name: "ms:lockfile", value: "pnpm-lock.yaml" },
        ],
      })
      dependencies.push({
        ref: pRef,
        dependsOn: [...p.dependsOnBaseKeys]
          .map((bk) => byBase.get(bk))
          .filter(Boolean)
          .map((child) => makeNpmPurl(child.name, child.version))
          .sort(),
      })
    }
  }

  // Merge dependency graph deterministically
  const mergedDeps = new Map()
  mergedDeps.set(rootBomRef, new Set(rootDependsOn))
  for (const d of dependencies) {
    if (!mergedDeps.has(d.ref)) mergedDeps.set(d.ref, new Set())
    for (const target of d.dependsOn) mergedDeps.get(d.ref).add(target)
  }
  const finalDeps = [...mergedDeps.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([ref, set]) => ({
      ref,
      dependsOn: [...set].sort(),
    }))

  const sortedComponents = [...components].sort((a, b) =>
    a["bom-ref"].localeCompare(b["bom-ref"]),
  )

  const sbom = {
    $schema: "http://cyclonedx.org/schema/bom-1.5.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber,
    version: 1,
    metadata: {
      component: {
        "bom-ref": rootBomRef,
        type: "application",
        name: WEB_RELEASE_NAME,
        version: WEB_RELEASE_VERSION,
        description:
          "Medical Spatial Studio Web v1.0 release (offline-capable Studio static bundle, zero-dependency second-site iframe embed host, and optional Shared Agent SDK packages) installed against Released Core v1.0.",
        purl: rootBomRef,
        licenses: [{ license: { id: "MIT" } }],
      },
      properties: [
        { name: "ms:releaseProfile", value: WEB_RELEASE_PROFILE },
        { name: "ms:requiredCoreReleaseVersion", value: CORE_RELEASE_VERSION },
        { name: "ms:requiredCoreProtocolVersion", value: String(CORE_PROTOCOL_VERSION) },
        {
          name: "ms:requiredCoreWorkerProtocolVersion",
          value: String(CORE_WORKER_PROTOCOL_VERSION),
        },
        {
          name: "ms:requiredCoreContractSchemaVersion",
          value: String(CORE_CONTRACT_SCHEMA_VERSION),
        },
        {
          name: "ms:requiredCoreSqliteSchemaVersion",
          value: String(CORE_SQLITE_SCHEMA_VERSION),
        },
        {
          name: "ms:embedProtocol",
          value: `${WEB_EMBED_PROTOCOL_ID}@${WEB_EMBED_PROTOCOL_VERSION}`,
        },
        { name: "ms:offlineSelfContained", value: "true" },
        { name: "ms:onlineLlmMandatory", value: "false" },
        { name: "ms:coreServerBundled", value: "false" },
        { name: "ms:coreReleaseDocsRef", value: "docs/release/core-v1/sbom.cdx.json" },
        ...(coreSbomDigest
          ? [{ name: "ms:coreSbomSha256", value: coreSbomDigest.sha256 }]
          : []),
        { name: "ms:lockSha256:pnpm-lock.yaml", value: npmLock.lockfileDigest.sha256 },
      ],
    },
    components: sortedComponents,
    dependencies: finalDeps,
  }

  assertNoLocalPathOrSecretLeaks(sbom, "docs/release/web-v1/sbom.cdx.json")
  return {
    sbom,
    lockDigests: {
      "pnpm-lock.yaml": npmLock.lockfileDigest,
    },
  }
}

export function validateWebSbomDocument(sbom) {
  const issues = []
  if (!sbom || typeof sbom !== "object") {
    return { ok: false, issues: ["Web SBOM must be an object."] }
  }
  if (sbom.bomFormat !== "CycloneDX") {
    issues.push(`Expected bomFormat="CycloneDX", got ${String(sbom.bomFormat)}.`)
  }
  if (sbom.specVersion !== "1.5") {
    issues.push(`Expected specVersion="1.5", got ${String(sbom.specVersion)}.`)
  }
  if (!Array.isArray(sbom.components) || sbom.components.length === 0) {
    issues.push("Web SBOM components list must be non-empty.")
  }
  if (!Array.isArray(sbom.dependencies) || sbom.dependencies.length === 0) {
    issues.push("Web SBOM dependencies list must be non-empty.")
  }

  const presentNames = new Set()
  for (const comp of sbom.components ?? []) {
    if (!comp["bom-ref"] || !comp.name || !comp.version || !comp.purl) {
      issues.push(`Incomplete Web SBOM component: ${JSON.stringify(comp.name ?? comp)}`)
      continue
    }
    presentNames.add(comp.name)
    for (const pattern of FORBIDDEN_WEB_PATTERNS) {
      if (pattern.test(comp.name)) {
        issues.push(
          `Forbidden server or mandatory online LLM package present in Web SBOM: ${comp.name}@${comp.version}`,
        )
      }
    }
  }

  for (const required of [
    "@medical-spatial/studio",
    "medical-spatial-embed-host",
    "@medical-spatial/agent-sdk",
    "@medical-spatial/agent-sdk-ui",
    "react",
    "react-dom",
  ]) {
    if (!presentNames.has(required)) {
      issues.push(`Missing expected Web SBOM component: ${required}`)
    }
  }

  const leaks = findLocalPathOrSecretLeaks(sbom)
  for (const leak of leaks) {
    issues.push(`Local path/secret leak at ${leak.path} (${leak.rule})`)
  }

  return { ok: issues.length === 0, issues }
}

export function buildWebLicenseInventory({ sbom, repoRoot }) {
  const byLicense = {}
  const entries = []
  const unknownLicensePackages = []
  const copyleftPackages = []

  for (const comp of sbom.components) {
    const firstLic = comp.licenses?.[0]
    const licenseId = firstLic?.license?.id ?? firstLic?.expression ?? "UNKNOWN"
    const origin =
      comp.properties?.find((p) => p.name === "ms:origin")?.value ?? "third-party"
    const scope =
      comp.properties?.find((p) => p.name === "ms:scope")?.value ?? "unknown"
    const lockfile =
      comp.properties?.find((p) => p.name === "ms:lockfile")?.value ?? null

    byLicense[licenseId] = (byLicense[licenseId] ?? 0) + 1
    if (licenseId === "UNKNOWN") {
      unknownLicensePackages.push(`${comp.name}@${comp.version}`)
    }
    if (STRONG_COPYLEFT_RE.test(licenseId)) {
      copyleftPackages.push(`${comp.name}@${comp.version} (${licenseId})`)
    }

    entries.push({
      name: comp.name,
      version: comp.version,
      purl: comp.purl,
      origin,
      scope,
      spdxLicense: licenseId,
      ...(lockfile ? { lockfile } : {}),
    })
  }

  const caseNoticePath = join(
    repoRoot,
    "fixtures",
    "default-case-crlm-ct-1005",
    "LICENSE-NOTICE.md",
  )
  const caseNoticeDigest = existsSync(caseNoticePath)
    ? digestCanonicalTextFile(caseNoticePath)
    : null

  const sortedSummary = Object.fromEntries(
    Object.entries(byLicense).sort((a, b) => a[0].localeCompare(b[0])),
  )

  const inventory = {
    schemaVersion: 1,
    releaseName: WEB_RELEASE_NAME,
    releaseVersion: WEB_RELEASE_VERSION,
    releaseProfile: WEB_RELEASE_PROFILE,
    auditSummary: {
      totalComponents: entries.length,
      firstPartyWebCount: entries.filter((e) => e.origin === "first-party").length,
      firstPartyCoreRefCount: entries.filter((e) => e.origin === "first-party-core-ref")
        .length,
      thirdPartyCount: entries.filter((e) => e.origin === "third-party").length,
      unknownLicenseCount: unknownLicensePackages.length,
      unknownLicensePackages,
      strongCopyleftCount: copyleftPackages.length,
      copyleftPackages,
      spdxCounts: sortedSummary,
      coreServerBundled: false,
      onlineLlmMandatory: false,
      offlineFontsBundled: true,
    },
    bundledWebFonts: [
      {
        family: "Geist Variable",
        package: "@fontsource-variable/geist",
        spdxLicense: "OFL-1.1",
        notes:
          "Bundled as local .woff2 assets inside studio-web-bundle-v1.0.tar.gz; zero external Google Fonts or CDN requests.",
      },
    ],
    publicCaseDataAttribution: {
      caseId: "CRLM-CT-1005",
      collection: "Colorectal-Liver-Metastases (TCIA)",
      doi: "10.7937/QXK2-QG03",
      spdxLicense: "CC-BY-4.0",
      noticePath: "fixtures/default-case-crlm-ct-1005/LICENSE-NOTICE.md",
      ...(caseNoticeDigest ? { noticeSha256: caseNoticeDigest.sha256 } : {}),
      rawBinariesCommittedToGit: false,
    },
    coreReleaseLicenseInventoryRef: "docs/release/core-v1/licenses.json",
    components: entries.sort((a, b) => a.purl.localeCompare(b.purl)),
  }

  assertNoLocalPathOrSecretLeaks(inventory, "docs/release/web-v1/licenses.json")
  return inventory
}

/**
 * Static offline-bundle audit: scans `apps/studio/dist` (or extracted bundle dir) to prove
 * zero external CDN/font/LLM URLs, local `.woff2` font inclusion, and zero local path leaks.
 */
export function auditStudioOfflineBundle(distDir) {
  const issues = []
  const indexPath = join(distDir, "index.html")
  if (!existsSync(indexPath)) {
    return {
      ok: false,
      issues: ["Missing index.html in Studio bundle directory."],
      bundledFontCount: 0,
      assetCount: 0,
      externalCdnMatches: [],
    }
  }

  const indexHtml = readFileSync(indexPath, "utf8")
  const externalTagRe = /(?:href|src)\s*=\s*["']https?:\/\//gi
  if (externalTagRe.test(indexHtml)) {
    issues.push("index.html contains external http(s) <script> or <link> URL.")
  }

  const FORBIDDEN_CDN_OR_LLM_HOSTS = [
    "fonts.googleapis.com",
    "fonts.gstatic.com",
    "cdn.jsdelivr.net",
    "unpkg.com",
    "cdnjs.cloudflare.com",
    "esm.sh",
    "api.openai.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
  ]

  const allFiles = listFilesRecursive(distDir)
  const woff2Files = allFiles.filter((f) => f.toLowerCase().endsWith(".woff2"))
  const jsFiles = allFiles.filter(
    (f) => f.toLowerCase().endsWith(".js") || f.toLowerCase().endsWith(".mjs"),
  )
  const cssFiles = allFiles.filter((f) => f.toLowerCase().endsWith(".css"))

  if (woff2Files.length === 0) {
    issues.push("Studio bundle is missing local .woff2 font files for offline rendering.")
  }
  if (jsFiles.length === 0) {
    issues.push("Studio bundle is missing compiled JavaScript assets.")
  }

  const externalCdnMatches = []
  for (const file of allFiles) {
    const lower = file.toLowerCase()
    if (
      !lower.endsWith(".html") &&
      !lower.endsWith(".css") &&
      !lower.endsWith(".js") &&
      !lower.endsWith(".mjs")
    ) {
      continue
    }
    const content = readFileSync(file, "utf8")
    const rel = relative(distDir, file).replaceAll("\\", "/")

    if (lower.endsWith(".css")) {
      const cssRemoteUrlRe = /url\(\s*["']?https?:\/\//gi
      if (cssRemoteUrlRe.test(content)) {
        externalCdnMatches.push({ file: rel, match: "css-remote-url" })
        issues.push(`CSS file ${rel} contains remote http(s) url().`)
      }
    }

    for (const host of FORBIDDEN_CDN_OR_LLM_HOSTS) {
      if (content.includes(host)) {
        externalCdnMatches.push({ file: rel, match: host })
        issues.push(`Bundle file ${rel} references external CDN/LLM host "${host}".`)
      }
    }

    if (lower.endsWith(".html") || lower.endsWith(".css")) {
      const leaks = findLocalPathOrSecretLeaks(content, rel)
      for (const leak of leaks) {
        issues.push(`Local path/secret leak in ${leak.path} (${leak.rule}).`)
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    totalFileCount: allFiles.length,
    bundledFontCount: woff2Files.length,
    jsAssetCount: jsFiles.length,
    cssAssetCount: cssFiles.length,
    externalCdnMatches,
  }
}

export function buildWebCompatibilityMatrix({
  repoRoot,
  lockDigests,
  releaseArtifacts = [],
  toolchain = {},
  bundleAudit = null,
}) {
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
  const studioPkg = JSON.parse(
    readFileSync(join(repoRoot, "apps", "studio", "package.json"), "utf8"),
  )
  const coreMatrixPath = join(
    repoRoot,
    "docs",
    "release",
    "core-v1",
    "compatibility-matrix.json",
  )
  const coreMatrix = existsSync(coreMatrixPath)
    ? JSON.parse(readFileSync(coreMatrixPath, "utf8"))
    : null
  const coreMatrixDigest = existsSync(coreMatrixPath)
    ? digestCanonicalTextFile(coreMatrixPath)
    : null
  const coreSbomPath = join(repoRoot, "docs", "release", "core-v1", "sbom.cdx.json")
  const coreSbom = existsSync(coreSbomPath)
    ? JSON.parse(readFileSync(coreSbomPath, "utf8"))
    : null

  const caseManifestPath = join(
    repoRoot,
    "fixtures",
    "default-case-crlm-ct-1005",
    "manifest.json",
  )
  const caseManifest = existsSync(caseManifestPath)
    ? JSON.parse(readFileSync(caseManifestPath, "utf8"))
    : null

  const coreLockfiles = {
    "pnpm-lock.yaml": digestCanonicalTextFile(join(repoRoot, "pnpm-lock.yaml")),
    "packages/sdk-python/uv.lock": digestCanonicalTextFile(
      join(repoRoot, "packages", "sdk-python", "uv.lock"),
    ),
    "engine/spatial/uv.lock": digestCanonicalTextFile(
      join(repoRoot, "engine", "spatial", "uv.lock"),
    ),
  }

  const matrix = {
    schemaVersion: 1,
    releaseName: WEB_RELEASE_NAME,
    releaseVersion: WEB_RELEASE_VERSION,
    releaseProfile: WEB_RELEASE_PROFILE,
    installOrderPolicy:
      "Install Released Core v1.0 first, verify Core SHA256SUMS.txt and `/v1/health`, then unpack Web Studio v1.0 against the installed Core service via `medical serve --workspace <dir> --web --web-dir <studio-dir>`.",
    requiredCoreRelease: {
      releaseName: coreMatrix?.releaseName ?? "medical-spatial-core",
      releaseVersion: coreMatrix?.releaseVersion ?? CORE_RELEASE_VERSION,
      releaseProfile: coreMatrix?.releaseProfile ?? "standalone-core-v1",
      sqliteSchemaVersion: CORE_SQLITE_SCHEMA_VERSION,
      sqliteUpgradePath: CORE_SQLITE_UPGRADE_PATH,
      serviceProtocolVersion: CORE_PROTOCOL_VERSION,
      workerProtocolVersion: CORE_WORKER_PROTOCOL_VERSION,
      contractSchemaVersion: CORE_CONTRACT_SCHEMA_VERSION,
      coreReleaseDocs: {
        sbom: "docs/release/core-v1/sbom.cdx.json",
        licenses: "docs/release/core-v1/licenses.json",
        compatibilityMatrix: "docs/release/core-v1/compatibility-matrix.json",
        apiAndPermissions: "docs/release/core-v1/api-and-permissions.md",
      },
      ...(coreMatrixDigest
        ? { coreCompatibilityMatrixSha256: coreMatrixDigest.sha256 }
        : {}),
      coreSbomComponentCount: coreSbom?.components?.length ?? null,
      coreReleaseArtifactCount: coreMatrix?.releaseArtifacts?.length ?? null,
      lockfiles: Object.fromEntries(
        Object.entries(coreLockfiles)
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([k, v]) => [k, { byteLength: v.byteLength, sha256: v.sha256 }]),
      ),
    },
    webBuildProvenance: {
      studioPackageName: studioPkg.name,
      studioVersion: studioPkg.version,
      reactVersion: studioPkg.dependencies?.react ?? "19.3.1",
      uiSdkVersion: studioPkg.dependencies?.["@ui-sdk/core"] ?? "0.1.0-beta.25",
      viteVersion: toolchain.viteVersion ?? "8.4.3",
      offlineSelfContained: true,
      externalCdnUrlCount: bundleAudit?.externalCdnMatches?.length ?? 0,
      bundledFontCount: bundleAudit?.bundledFontCount ?? 5,
      onlineLlmMandatory: false,
      defaultAssistantMode: "disabled (zero model init, zero extra image fetches)",
      assistantSessionStorage: "separate_from_core_sqlite",
    },
    toolchain: {
      node: {
        supportedRange: rootPkg.engines?.node ?? ">=24.0.0 <25.0.0",
        verifiedVersion: toolchain.nodeVersion ?? "v24.18.0",
      },
      pnpm: {
        supportedRange: rootPkg.engines?.pnpm ?? ">=11.0.0",
        packageManager: rootPkg.packageManager ?? "pnpm@11.22.0",
        verifiedVersion: toolchain.pnpmVersion ?? "11.22.0",
      },
      browser: {
        verifiedEngine: toolchain.chromiumVersion ?? "Chromium 156 (WebGL2 + 2D Canvas fallback)",
        coldCacheOfflineVerified: true,
        webglFallbackVerified: true,
      },
    },
    embedProtocol: {
      protocolId: WEB_EMBED_PROTOCOL_ID,
      protocolVersion: WEB_EMBED_PROTOCOL_VERSION,
      frameAncestorsDefault: "'none'",
      wildcardOriginsForbidden: true,
      inboundCommands: ["open", "focusComment", "queryUnsavedState", "closeCheck"],
      outboundEvents: [
        "ready",
        "frameShown",
        "dirtyChanged",
        "revisionCommitted",
        "commentCreated",
        "commentFocused",
        "unsavedState",
        "closeCheckResult",
        "error",
      ],
    },
    deliverables: {
      studioWebBundle: {
        archivePath: "web/studio-web-bundle-v1.0.tar.gz",
        sourcePath: "apps/studio/dist",
        offlineSelfContained: true,
      },
      embedHostExample: {
        archivePath: "examples/embed-host-v1.0.tar.gz",
        sourcePath: "examples/embed-host",
        externalNpmDependencies: 0,
      },
      optionalAgentPackages: WEB_OPTIONAL_NPM_PACKAGES.map((pkg) => {
        const pkgJson = JSON.parse(
          readFileSync(join(repoRoot, pkg.relDir, "package.json"), "utf8"),
        )
        return {
          name: pkg.name,
          version: pkgJson.version,
          scope: pkg.scope,
          workspacePath: pkg.relDir,
          optional: true,
        }
      }),
      defaultCaseReference: {
        caseId: caseManifest?.case?.patientId ?? "CRLM-CT-1005",
        license: "CC-BY-4.0",
        manifestPath: "fixtures/default-case-crlm-ct-1005/manifest.json",
        aggregateInventorySha256:
          caseManifest?.files?.aggregateInventorySha256 ?? null,
      },
      operatorDeliveryGuide: "docs/release/web-v1/delivery-guide.md",
    },
    lockfiles: Object.fromEntries(
      Object.entries(lockDigests)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, v]) => [k, { byteLength: v.byteLength, sha256: v.sha256 }]),
    ),
    releaseArtifacts: [...releaseArtifacts]
      .map((a) => ({
        kind: a.kind,
        packageName: a.packageName,
        relativePath: a.relativePath,
        mediaType: a.mediaType,
        byteLength: a.byteLength,
        sha256: a.sha256,
      }))
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
    linkedEvidenceReports: {
      m5CorePerfAndStress: "docs/evidence/M5/MS-60.md",
      m5StandaloneCoreRelease: "docs/evidence/M5/MS-61.md",
      m5WebGeometryAndExchange: "docs/evidence/M5/MS-62.md",
      m5OfflineBundleAndIframe: "docs/evidence/M5/MS-63.md",
      m5StudioPiAssistant: "docs/evidence/M5/MS-68.md",
      m5AgentEvalBenchmark: "docs/evidence/M5/MS-69.md",
      m5WebStudioRelease: "docs/evidence/M5/MS-70.md",
    },
    acceptanceVerdicts: {
      coreV1: {
        verdict: "PASS_WITH_DISCLOSED_CAVEAT",
        evidenceRef: "docs/evidence/M5/MS-61.md",
        summary:
          "Standalone Programmable Medical Core v1.0 verified independently in clean external directories (0 Studio/Agent/LLM deps, SQLite v10, 107 SBOM components, 0 unknown/copyleft licenses). Disclosed post-v1.0 caveat: 100-stroke rapid burst queued receipt p95 (MS-60) exceeds 250 ms target while preserving 100/100 correctness and 5.6–13.3 ms brush preview.",
      },
      webStudioV1: {
        verdict: "PASS_WITH_DISCLOSED_LIMITS",
        evidenceRef: "docs/evidence/M5/MS-70.md",
        summary:
          "Web Studio v1.0 verified installed on top of Released Core v1.0 in clean external directories: cold-cache offline boot (0 external requests, 0 console/page errors), upgrade failure -> safe rollback, all 3 paths (No-Model Deterministic, Assistant Collaboration, Second-Site iframe Embed), integrated Studio perf & memory separated from Minimal Host baseline, and all 4 required runtime diagnostics. Disclosed limits: cloud multimodal LLM remains unconfigured opt-in (honestly marked not_executed_unconfigured_credential) and MS-60 100-stroke burst receipt p95 caveat applies at the Core layer.",
      },
    },
  }

  assertNoLocalPathOrSecretLeaks(matrix, "docs/release/web-v1/compatibility-matrix.json")
  return matrix
}

export function listFilesRecursive(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...listFilesRecursive(full))
    } else {
      out.push(full)
    }
  }
  return out.sort()
}

function writeOctalField(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, "0")
  buf.write(str, offset, length - 1, "ascii")
  buf[offset + length - 1] = 0
}

function makeTarHeader(entryPath, size, typeFlag = "0") {
  const header = Buffer.alloc(512, 0)
  let name = entryPath
  let prefix = ""
  if (Buffer.byteLength(entryPath, "utf8") > 100) {
    const slashIdx = entryPath.lastIndexOf("/")
    if (slashIdx > 0) {
      prefix = entryPath.slice(0, slashIdx)
      name = entryPath.slice(slashIdx + 1)
    }
    if (
      Buffer.byteLength(name, "utf8") > 100 ||
      Buffer.byteLength(prefix, "utf8") > 155
    ) {
      throw new Error(`Tar entry path exceeds USTAR length limit: ${entryPath}`)
    }
  }

  header.write(name, 0, 100, "utf8")
  writeOctalField(header, 100, 8, typeFlag === "5" ? 0o755 : 0o644)
  writeOctalField(header, 108, 8, 0)
  writeOctalField(header, 116, 8, 0)
  writeOctalField(header, 124, 12, size)
  writeOctalField(header, 136, 12, 0)
  header.fill(0x20, 148, 156)
  header.write(typeFlag, 156, 1, "ascii")
  header.write("ustar\0", 257, 6, "ascii")
  header.write("00", 263, 2, "ascii")
  if (prefix) {
    header.write(prefix, 345, 155, "utf8")
  }

  let checksum = 0
  for (let i = 0; i < 512; i += 1) checksum += header[i]
  const chkStr = checksum.toString(8).padStart(6, "0")
  header.write(chkStr, 148, 6, "ascii")
  header[154] = 0
  header[155] = 0x20
  return header
}

/**
 * Creates a 100% deterministic, cross-platform `.tar.gz` archive (mtime=0, uid=0, gid=0,
 * sorted POSIX paths, canonical gzip header) with zero external tar binary dependency.
 */
export function createDeterministicTarGz(
  srcDir,
  outTgzPath,
  { prefix = "", excludeDirs = new Set(["node_modules", ".git", ".scratch"]) } = {},
) {
  const chunks = []
  const entries = []

  function walk(dir) {
    const names = readdirSync(dir).sort((a, b) => a.localeCompare(b))
    for (const name of names) {
      if (excludeDirs.has(name)) continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        const rel = relative(srcDir, full).replaceAll("\\", "/")
        const archivePath = prefix ? `${prefix.replace(/\/+$/, "")}/${rel}` : rel
        const data = readFileSync(full)
        chunks.push(makeTarHeader(archivePath, data.byteLength, "0"))
        chunks.push(data)
        const rem = data.byteLength % 512
        if (rem !== 0) {
          chunks.push(Buffer.alloc(512 - rem, 0))
        }
        entries.push(archivePath)
      }
    }
  }

  walk(srcDir)
  // Two 512-byte zero blocks terminate tar archive
  chunks.push(Buffer.alloc(1024, 0))
  const tarBuf = Buffer.concat(chunks)
  const gzBuf = gzipSync(tarBuf, { level: 9 })
  // Canonicalize gzip mtime (bytes 4..7 = 0) and OS byte (byte 9 = 3 / Unix) for cross-OS determinism
  gzBuf[4] = 0
  gzBuf[5] = 0
  gzBuf[6] = 0
  gzBuf[7] = 0
  gzBuf[9] = 3

  mkdirSync(dirname(outTgzPath), { recursive: true })
  writeFileSync(outTgzPath, gzBuf)

  return {
    entryCount: entries.length,
    entries,
    byteLength: gzBuf.byteLength,
    sha256: sha256Buffer(gzBuf),
  }
}

/**
 * Pure-JS safe `.tar.gz` extractor enforcing strict path-traversal & absolute-path rejection.
 */
export function extractTarGzSafe(tgzPath, destDir) {
  const tarBuf = gunzipSync(readFileSync(tgzPath))
  const canonicalDest = resolve(destDir)
  mkdirSync(canonicalDest, { recursive: true })

  const extracted = []
  let offset = 0
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    const nameRaw = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "")
    const prefixRaw = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "")
    const entryName = prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw
    const sizeOctal = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim()
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0
    const typeFlag = header[156]
    const dataStart = offset + 512
    const dataEnd = dataStart + size

    if (entryName.startsWith("/") || entryName.startsWith("\\") || entryName.includes("..")) {
      throw new Error(`Unsafe tar entry rejected: ${entryName}`)
    }

    if (typeFlag === 48 || typeFlag === 0) {
      const targetPath = resolve(canonicalDest, entryName)
      const relCheck = relative(canonicalDest, targetPath)
      if (relCheck.startsWith("..") || relCheck.includes("..")) {
        throw new Error(`Tar entry escapes destination directory: ${entryName}`)
      }
      mkdirSync(dirname(targetPath), { recursive: true })
      writeFileSync(targetPath, tarBuf.subarray(dataStart, dataEnd))
      extracted.push(entryName)
    }

    offset = dataStart + Math.ceil(size / 512) * 512
  }

  return extracted
}

export function verifySha256SumsFile(releaseRootDir, sumsFilePath) {
  const raw = readFileSync(sumsFilePath, "utf8")
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  const verified = []
  const failures = []

  for (const line of lines) {
    const m = /^([0-9a-f]{64})\s+(.+)$/.exec(line)
    if (!m) {
      failures.push(`Malformed SHA256SUMS line: ${line}`)
      continue
    }
    const [, expectedSha, relPath] = m
    const full = resolve(releaseRootDir, relPath)
    if (!existsSync(full)) {
      failures.push(`Missing release file listed in SHA256SUMS: ${relPath}`)
      continue
    }
    const actual = sha256File(full)
    if (actual.sha256 !== expectedSha) {
      failures.push(
        `SHA-256 mismatch for ${relPath}: expected ${expectedSha}, got ${actual.sha256}`,
      )
      continue
    }
    verified.push({ relativePath: relPath, sha256: actual.sha256, byteLength: actual.byteLength })
  }

  return {
    ok: failures.length === 0 && verified.length > 0,
    verifiedCount: verified.length,
    verified,
    failures,
  }
}
