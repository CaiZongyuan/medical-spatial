import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"

export const CORE_RELEASE_VERSION = "0.1.0"
export const CORE_PROTOCOL_VERSION = 1
export const CORE_WORKER_PROTOCOL_VERSION = 1
export const CORE_CONTRACT_SCHEMA_VERSION = 1
export const CORE_SQLITE_SCHEMA_VERSION = 12
export const CORE_SQLITE_UPGRADE_PATH = "v1 -> v12"

export const CORE_NODE_PACKAGES = Object.freeze([
  {
    name: "@medical-spatial/contracts",
    relDir: "packages/contracts",
    scope: "core-server-node",
    description:
      "Shared runtime Zod schemas, spatial primitives, version negotiation, and offline archive verifiers.",
  },
  {
    name: "@medical-spatial/spatial",
    relDir: "packages/spatial",
    scope: "core-server-node",
    description:
      "Spatial geometry math, LPS regular-grid validation, and cross-runtime parity helpers.",
  },
  {
    name: "@medical-spatial/core",
    relDir: "packages/core",
    scope: "core-server-node",
    description:
      "Authoritative SQLite v12 + CAS Artifact/Revision Store, Operation Registry, drafts, reviews, comments, research runs, project bundles, and workspace backup/restore.",
    bins: ["medical-core"],
  },
  {
    name: "@medical-spatial/sdk",
    relDir: "packages/sdk",
    scope: "core-server-node",
    description:
      "First-party TypeScript client SDK for Medical Spatial Core HTTP/SSE operations.",
  },
  {
    name: "@medical-spatial/study-modules",
    relDir: "packages/study-modules",
    scope: "core-server-node",
    description:
      "Pure headless on-demand specialty study modules SDK (StudyModuleManifest, staleness tracking, flagship liver.remnant-ab workflow) composed strictly over public Core SDK operations.",
  },
  {
    name: "@medical-spatial/cli",
    relDir: "packages/cli",
    scope: "core-server-node",
    description:
      "First-party Medical Spatial CLI (`medical`) with structured JSON outputs, offline verifiers, and loopback-only egress guard.",
    bins: ["medical"],
  },
  {
    name: "@medical-spatial/server",
    relDir: "apps/server",
    scope: "core-server-node",
    description:
      "Standalone Core HTTP service (Hono 5 + Node 24) with workspace lock discovery, D03 authorization, and dual-pool Python Spatial Worker management.",
  },
  {
    name: "@medical-spatial/imaging",
    relDir: "packages/imaging",
    scope: "core-browser-embed-node",
    description:
      "Embeddable browser 3-plane MPR viewer, on-demand annotation editor, resource budget manager, and WebGL2 3D surface viewport.",
  },
])

export const CORE_PYTHON_PACKAGES = Object.freeze([
  {
    name: "medical-spatial",
    distPrefix: "medical_spatial",
    relDir: "packages/sdk-python",
    lockFile: "packages/sdk-python/uv.lock",
    scope: "core-python-sdk",
    description:
      "Lightweight pure-Python client SDK for Medical Spatial Core with optional [numpy] local ROI exchange extra.",
  },
  {
    name: "medical-spatial-engine",
    distPrefix: "medical_spatial_engine",
    relDir: "engine/spatial",
    lockFile: "engine/spatial/uv.lock",
    scope: "core-python-worker",
    description:
      "Managed Python spatial computation worker (NumPy, SimpleITK, VTK, pydicom, Zstandard).",
  },
])

export const FORBIDDEN_CORE_SERVER_PATTERNS = Object.freeze([
  /^react$/,
  /^react-dom$/,
  /^vite$/,
  /^@vitejs\//,
  /^@cornerstonejs\//,
  /^@kitware\/vtk\.js$/,
  /^@ui-sdk\//,
  /^shadcn$/,
  /^tailwindcss$/,
  /^@tailwindcss\//,
  /^lucide-react$/,
  /^tw-animate-css$/,
  /^@medical-spatial\/studio$/,
  /^@medical-spatial\/imaging$/,
  /^@medical-spatial\/agent-sdk$/,
  /^@medical-spatial\/agent-sdk-ui$/,
  /^@earendil-works\//,
  /^playwright$/,
  /^playwright-core$/,
  /^openai$/,
  /^@anthropic-ai\//,
  /^@google\/genai$/,
])

export const FORBIDDEN_PYTHON_SDK_BASE_MODULES = Object.freeze([
  "vtk",
  "vtkmodules",
  "SimpleITK",
  "simpleitk",
  "numpy",
  "scipy",
  "pydicom",
  "zstandard",
])

export const FORBIDDEN_PYTHON_SDK_NUMPY_MODULES = Object.freeze([
  "vtk",
  "vtkmodules",
  "SimpleITK",
  "simpleitk",
  "scipy",
  "pydicom",
  "zstandard",
])

const LOCAL_PATH_AND_SECRET_PATTERNS = [
  { label: "windows-drive-path", re: /(?:^|[\s"'(=:])[A-Za-z]:\\/ },
  {
    label: "windows-posix-drive-path",
    re: /(?:^|[\s"'(=:])[A-Za-z]:\/(?:Users|Windows|Projects|Program Files|DevStorage|tmp|var|home)/i,
  },
  { label: "unc-path", re: /\\\\[A-Za-z0-9._-]+\\/ },
  {
    label: "posix-host-path",
    re: /(?:^|[\s"'(=:])\/(?:Users|home|private\/var|root)\/[^\s"'<>]+/,
  },
  { label: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/ },
  { label: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
]

// Curated verified SPDX fallback map for deterministic CI/offline SBOM generation
// when package metadata is normalized or not yet extracted on disk.
const VERIFIED_SPDX_LICENSES = Object.freeze({
  // Node / npm Core production dependencies
  zod: "MIT",
  hono: "MIT",
  "@hono/node-server": "MIT",
  "@cornerstonejs/core": "MIT",
  "@cornerstonejs/metadata": "MIT",
  "@cornerstonejs/tools": "MIT",
  "@cornerstonejs/utils": "MIT",
  "@dcmjs-org/core": "MIT",
  "@dcmjs-org/legacy": "MIT",
  "@kitware/vtk.js": "BSD-3-Clause",
  "@oozcitak/dom": "MIT",
  "@oozcitak/util": "MIT",
  "@types/gl-matrix": "MIT",
  "@types/spark-md5": "MIT",
  "base64-js": "MIT",
  "bencode-js": "MIT",
  "btoa-lite": "MIT",
  comlink: "Apache-2.0",
  "d3-array": "ISC",
  "d3-color": "ISC",
  "d3-interpolate": "ISC",
  "d3-scale": "ISC",
  "d3-scale-chromatic": "ISC",
  "d3-format": "ISC",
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
  "lodash.get": "MIT",
  "lodash.isequal": "MIT",
  "lodash.merge": "MIT",
  "lodash.throttle": "MIT",
  loglevel: "MIT",
  "poly-decomp": "MIT",
  rechoir: "MIT",
  "seedrandom": "MIT",
  "spark-md5": "MIT",
  "ts-polyfill": "MIT",
  "typedarray-to-buffer": "MIT",
  "uuid": "MIT",
  wslink: "BSD-3-Clause",
  xmlbuilder2: "MIT",
  // Python Core production dependencies
  httpx: "BSD-3-Clause",
  httpcore: "BSD-3-Clause",
  anyio: "MIT",
  certifi: "MPL-2.0",
  h11: "MIT",
  idna: "BSD-3-Clause",
  "typing-extensions": "PSF-2.0",
  numpy: "BSD-3-Clause",
  pydicom: "MIT",
  simpleitk: "Apache-2.0",
  vtk: "BSD-3-Clause",
  zstandard: "BSD-3-Clause",
  matplotlib: "PSF-2.0",
  contourpy: "BSD-3-Clause",
  cycler: "BSD-3-Clause",
  fonttools: "MIT",
  kiwisolver: "BSD-3-Clause",
  packaging: "Apache-2.0 OR BSD-2-Clause",
  pillow: "MIT-CMU",
  pyparsing: "MIT",
  "python-dateutil": "Apache-2.0 OR BSD-3-Clause",
  six: "MIT",
  tzdata: "Apache-2.0",
})

export function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex")
}

export function sha256File(filePath) {
  const buf = readFileSync(filePath)
  return {
    byteLength: buf.byteLength,
    sha256: sha256Buffer(buf),
  }
}

/**
 * Computes canonical LF-normalized UTF-8 byte length and SHA-256 for tracked text files
 * (such as lockfiles and notices) so digests match identically across Windows CRLF and
 * POSIX LF Git checkouts. Binary archives (.tgz, .whl, .tar.gz) must use `sha256File`.
 */
export function digestCanonicalTextFile(filePath) {
  const canonicalText = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n")
  const buf = Buffer.from(canonicalText, "utf8")
  return {
    byteLength: buf.byteLength,
    sha256: sha256Buffer(buf),
  }
}

export function deterministicUuidFromString(input) {
  const hex = createHash("sha256").update(input, "utf8").digest("hex").slice(0, 32)
  const chars = hex.split("")
  chars[12] = "5"
  chars[16] = ["8", "9", "a", "b"][parseInt(chars[16], 16) % 4]
  const h = chars.join("")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

export function findLocalPathOrSecretLeaks(value, currentPath = "$") {
  const leaks = []
  if (typeof value === "string") {
    for (const rule of LOCAL_PATH_AND_SECRET_PATTERNS) {
      if (rule.re.test(value)) {
        leaks.push({ path: currentPath, rule: rule.label })
      }
    }
    return leaks
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      leaks.push(...findLocalPathOrSecretLeaks(value[i], `${currentPath}[${i}]`))
    }
    return leaks
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      leaks.push(...findLocalPathOrSecretLeaks(v, `${currentPath}.${k}`))
    }
  }
  return leaks
}

export function assertNoLocalPathOrSecretLeaks(value, label = "document") {
  const leaks = findLocalPathOrSecretLeaks(value)
  if (leaks.length > 0) {
    const sample = leaks
      .slice(0, 5)
      .map((l) => `${l.path} (${l.rule})`)
      .join(", ")
    throw new Error(
      `Local filesystem path or secret leak detected in ${label}: ${sample}`,
    )
  }
}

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
  // Handles "@scope/pkg@1.2.3(peer@1.0.0)" and "pkg@1.2.3"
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
    VERIFIED_SPDX_LICENSES[pkgName] ??
    VERIFIED_SPDX_LICENSES[pkgName.toLowerCase()] ??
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
      return trimmed
    }
  }
  if (rawLicense && typeof rawLicense === "object" && typeof rawLicense.type === "string") {
    return normalizeSpdxLicense(rawLicense.type, pkgName)
  }
  return fallback
}

function readNpmLicenseFromNodeModules(repoRoot, pkgName, version) {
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
      // fall back to curated map
    }
  }
  return VERIFIED_SPDX_LICENSES[pkgName] ?? "UNKNOWN"
}

/**
 * Parses pnpm-lock.yaml v9.0 (importers, packages, snapshots) with zero external dependencies
 * and resolves the exact transitive production dependency graph for Core importers ONLY
 * (strictly excluding apps/studio and all devDependencies).
 */
export function parsePnpmLockCoreProductionDeps(repoRoot) {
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

  function walkImporters(importerList) {
    const visitedSnapshots = new Set()
    const resolvedByBaseKey = new Map()
    const directByImporter = new Map()
    const queue = []

    for (const imp of importerList) {
      const entry = importers.get(imp)
      if (!entry) continue
      const directRefs = []
      const merged = { ...entry.dependencies, ...entry.optionalDependencies }
      for (const [depName, depVer] of Object.entries(merged)) {
        if (depVer.startsWith("link:")) {
          directRefs.push({ name: depName, workspaceLink: true })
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
        resolvedByBaseKey.set(baseKey, {
          name,
          version,
          baseKey,
          integrity: packageIntegrities.get(baseKey) ?? null,
          license: readNpmLicenseFromNodeModules(repoRoot, name, version),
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

  const serverImporters = CORE_NODE_PACKAGES.filter(
    (p) => p.scope === "core-server-node",
  ).map((p) => p.relDir)
  const browserImporters = CORE_NODE_PACKAGES.filter(
    (p) => p.scope === "core-browser-embed-node",
  ).map((p) => p.relDir)

  const serverGraph = walkImporters(serverImporters)
  const browserGraph = walkImporters(browserImporters)

  return {
    lockfileDigest: digestCanonicalTextFile(lockPath),
    serverGraph,
    browserGraph,
  }
}

function readPythonLicenseFromVenv(projectDir, distName) {
  const normalized = distName.toLowerCase().replaceAll("-", "_")
  const candidates = [
    join(projectDir, ".venv", "Lib", "site-packages"),
    join(projectDir, ".venv", "lib", "python3.12", "site-packages"),
  ]
  for (const sp of candidates) {
    if (!existsSync(sp)) continue
    try {
      for (const entry of readdirSync(sp)) {
        if (
          entry.toLowerCase().startsWith(`${normalized}-`) &&
          entry.endsWith(".dist-info")
        ) {
          const metaPath = join(sp, entry, "METADATA")
          if (!existsSync(metaPath)) continue
          const meta = readFileSync(metaPath, "utf8")
          const spdxMatch = /^License-Expression:\s*(.+)$/m.exec(meta)
          if (spdxMatch && spdxMatch[1].trim()) {
            return normalizeSpdxLicense(spdxMatch[1].trim(), distName)
          }
          const licMatch = /^License:\s*(.+)$/m.exec(meta)
          if (licMatch && licMatch[1].trim() && licMatch[1].trim().length <= 40) {
            return normalizeSpdxLicense(licMatch[1].trim(), distName)
          }
        }
      }
    } catch {
      // fall back
    }
  }
  return VERIFIED_SPDX_LICENSES[distName.toLowerCase()] ?? "UNKNOWN"
}

/**
 * Parses a uv.lock file (TOML subset used by uv v1 lockfiles) and walks ONLY production
 * dependencies (plus optional extras when requested), strictly excluding dev-dependencies.
 */
export function parseUvLockProductionDeps(repoRoot, relProjectDir, rootPkgName) {
  const projectDir = join(repoRoot, relProjectDir)
  const lockPath = join(projectDir, "uv.lock")
  const text = readFileSync(lockPath, "utf8")
  const blocks = text.split(/^\[\[package\]\]\s*$/m).slice(1)

  const byName = new Map()

  for (const block of blocks) {
    const nameMatch = /^name\s*=\s*"([^"]+)"/m.exec(block)
    const versionMatch = /^version\s*=\s*"([^"]+)"/m.exec(block)
    if (!nameMatch || !versionMatch) continue
    const name = nameMatch[1]
    const version = versionMatch[1]

    // Parse runtime dependencies = [ ... ]
    const deps = []
    const depsBlock = /^dependencies\s*=\s*\[([\s\S]*?)^\]/m.exec(block)
    if (depsBlock) {
      const re = /name\s*=\s*"([^"]+)"/g
      let m
      while ((m = re.exec(depsBlock[1])) !== null) {
        deps.push(m[1])
      }
    }

    // Parse optional-dependencies (e.g. [package.optional-dependencies]\nnumpy = [...])
    const optionalDeps = {}
    const optSection = /^\[package\.optional-dependencies\]\s*([\s\S]*?)(?=^\[|$(?![\r\n]))/m.exec(block)
    if (optSection) {
      const extraRe = /^([A-Za-z0-9_-]+)\s*=\s*\[([\s\S]*?)^\]/gm
      let em
      while ((em = extraRe.exec(optSection[1])) !== null) {
        const extraName = em[1]
        const extraPkgs = []
        const nr = /name\s*=\s*"([^"]+)"/g
        let nm
        while ((nm = nr.exec(em[2])) !== null) {
          extraPkgs.push(nm[1])
        }
        optionalDeps[extraName] = extraPkgs
      }
    }

    // Extract deterministic hash (prefer sdist sha256, fallback to first wheel sha256)
    let sha256 = null
    const sdistHash = /^sdist\s*=\s*\{[^}]*hash\s*=\s*"sha256:([0-9a-f]{64})"/m.exec(block)
    if (sdistHash) {
      sha256 = sdistHash[1]
    } else {
      const wheelHash = /hash\s*=\s*"sha256:([0-9a-f]{64})"/m.exec(block)
      if (wheelHash) sha256 = wheelHash[1]
    }

    byName.set(name.toLowerCase(), {
      name,
      version,
      dependencies: [...new Set(deps)].sort(),
      optionalDependencies: optionalDeps,
      sha256,
      license: readPythonLicenseFromVenv(projectDir, name),
    })
  }

  const root = byName.get(rootPkgName.toLowerCase())
  if (!root) {
    throw new Error(`Root package "${rootPkgName}" not found in ${relProjectDir}/uv.lock`)
  }

  function walkFrom(seedNames) {
    const visited = new Set()
    const queue = [...seedNames]
    const out = []
    while (queue.length > 0) {
      const cur = queue.shift().toLowerCase()
      if (visited.has(cur)) continue
      visited.add(cur)
      const pkg = byName.get(cur)
      if (!pkg) continue
      out.push(pkg)
      for (const dep of pkg.dependencies) {
        if (!visited.has(dep.toLowerCase())) {
          queue.push(dep)
        }
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  const basePackages = walkFrom(root.dependencies)
  const baseNames = new Set(basePackages.map((p) => p.name.toLowerCase()))

  const extras = {}
  for (const [extraName, extraSeeds] of Object.entries(root.optionalDependencies)) {
    extras[extraName] = walkFrom(extraSeeds).filter(
      (p) => !baseNames.has(p.name.toLowerCase()),
    )
  }

  return {
    lockfileDigest: digestCanonicalTextFile(lockPath),
    root,
    basePackages,
    extras,
  }
}

function makeNpmPurl(name, version) {
  if (name.startsWith("@")) {
    const [scope, pkg] = name.split("/")
    return `pkg:npm/${encodeURIComponent(scope)}/${pkg}@${version}`
  }
  return `pkg:npm/${name}@${version}`
}

function makePypiPurl(name, version) {
  return `pkg:pypi/${name.toLowerCase()}@${version}`
}

/**
 * Generates a deterministic CycloneDX 1.5 SBOM covering ONLY Standalone Programmable Medical Core
 * (excluding apps/studio, shared Agent SDK, and online LLM SDKs).
 */
export function buildCoreSbom({ repoRoot, releaseArtifacts = [] }) {
  const npmLock = parsePnpmLockCoreProductionDeps(repoRoot)
  const pySdkLock = parseUvLockProductionDeps(
    repoRoot,
    "packages/sdk-python",
    "medical-spatial",
  )
  const pyWorkerLock = parseUvLockProductionDeps(
    repoRoot,
    "engine/spatial",
    "medical-spatial-engine",
  )

  const lockSignature = [
    npmLock.lockfileDigest.sha256,
    pySdkLock.lockfileDigest.sha256,
    pyWorkerLock.lockfileDigest.sha256,
  ].join(":")
  const serialNumber = `urn:uuid:${deterministicUuidFromString(`medical-spatial-core-sbom:${CORE_RELEASE_VERSION}:${lockSignature}`)}`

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

  const rootBomRef = `pkg:generic/medical-spatial-core@${CORE_RELEASE_VERSION}`
  const rootDependsOn = []

  // 1. First-party Node/TS Core deliverables
  for (const pkg of CORE_NODE_PACKAGES) {
    const pkgJson = JSON.parse(
      readFileSync(join(repoRoot, pkg.relDir, "package.json"), "utf8"),
    )
    const bomRef = makeNpmPurl(pkg.name, pkgJson.version)
    rootDependsOn.push(bomRef)

    const artifact = releaseArtifacts.find(
      (a) => a.packageName === pkg.name && a.kind === "npm-tarball",
    )
    addComponent({
      "bom-ref": bomRef,
      type: "library",
      name: pkg.name,
      version: pkgJson.version,
      description: pkg.description,
      purl: bomRef,
      licenses: [{ license: { id: "MIT" } }],
      ...(artifact
        ? { hashes: [{ alg: "SHA-256", content: artifact.sha256 }] }
        : {}),
      properties: [
        { name: "ms:origin", value: "first-party" },
        { name: "ms:scope", value: pkg.scope },
        { name: "ms:workspacePath", value: pkg.relDir },
      ],
    })

    const graphSource =
      pkg.scope === "core-server-node"
        ? npmLock.serverGraph.directByImporter.get(pkg.relDir) ?? []
        : npmLock.browserGraph.directByImporter.get(pkg.relDir) ?? []

    const depRefs = []
    for (const d of graphSource) {
      if (d.workspaceLink) {
        const wsTarget = CORE_NODE_PACKAGES.find((p) => p.name === d.name)
        if (wsTarget) {
          const wsPkgJson = JSON.parse(
            readFileSync(join(repoRoot, wsTarget.relDir, "package.json"), "utf8"),
          )
          depRefs.push(makeNpmPurl(d.name, wsPkgJson.version))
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

  // 2. First-party Python Core deliverables
  const pyConfigs = [
    {
      meta: CORE_PYTHON_PACKAGES[0],
      parsed: pySdkLock,
      baseScope: "core-python-sdk-base",
      extraScopePrefix: "core-python-sdk-",
    },
    {
      meta: CORE_PYTHON_PACKAGES[1],
      parsed: pyWorkerLock,
      baseScope: "core-python-worker",
      extraScopePrefix: "core-python-worker-",
    },
  ]

  for (const cfg of pyConfigs) {
    const bomRef = makePypiPurl(cfg.meta.name, cfg.parsed.root.version)
    rootDependsOn.push(bomRef)
    const wheelArt = releaseArtifacts.find(
      (a) => a.packageName === cfg.meta.name && a.kind === "python-wheel",
    )
    addComponent({
      "bom-ref": bomRef,
      type: "library",
      name: cfg.meta.name,
      version: cfg.parsed.root.version,
      description: cfg.meta.description,
      purl: bomRef,
      licenses: [{ license: { id: "MIT" } }],
      ...(wheelArt
        ? { hashes: [{ alg: "SHA-256", content: wheelArt.sha256 }] }
        : {}),
      properties: [
        { name: "ms:origin", value: "first-party" },
        { name: "ms:scope", value: cfg.meta.scope },
        { name: "ms:workspacePath", value: cfg.meta.relDir },
        { name: "ms:lockfile", value: cfg.meta.lockFile },
      ],
    })

    const directPyDeps = [
      ...cfg.parsed.root.dependencies,
      ...Object.values(cfg.parsed.root.optionalDependencies).flat(),
    ]
    const allResolvedPy = new Map()
    for (const p of cfg.parsed.basePackages) allResolvedPy.set(p.name.toLowerCase(), p)
    for (const list of Object.values(cfg.parsed.extras)) {
      for (const p of list) allResolvedPy.set(p.name.toLowerCase(), p)
    }

    dependencies.push({
      ref: bomRef,
      dependsOn: [
        ...new Set(
          directPyDeps
            .map((dn) => allResolvedPy.get(dn.toLowerCase()))
            .filter(Boolean)
            .map((p) => makePypiPurl(p.name, p.version)),
        ),
      ].sort(),
    })

    for (const p of cfg.parsed.basePackages) {
      const pRef = makePypiPurl(p.name, p.version)
      addComponent({
        "bom-ref": pRef,
        type: "library",
        name: p.name,
        version: p.version,
        purl: pRef,
        licenses: [toCycloneDxLicenseEntry(p.license)],
        ...(p.sha256 ? { hashes: [{ alg: "SHA-256", content: p.sha256 }] } : {}),
        properties: [
          { name: "ms:origin", value: "third-party" },
          { name: "ms:scope", value: cfg.baseScope },
          { name: "ms:lockfile", value: cfg.meta.lockFile },
        ],
      })
      dependencies.push({
        ref: pRef,
        dependsOn: p.dependencies
          .map((dn) => allResolvedPy.get(dn.toLowerCase()))
          .filter(Boolean)
          .map((child) => makePypiPurl(child.name, child.version))
          .sort(),
      })
    }

    for (const [extraName, list] of Object.entries(cfg.parsed.extras)) {
      for (const p of list) {
        const pRef = makePypiPurl(p.name, p.version)
        addComponent({
          "bom-ref": pRef,
          type: "library",
          name: p.name,
          version: p.version,
          purl: pRef,
          scope: "optional",
          licenses: [toCycloneDxLicenseEntry(p.license)],
          ...(p.sha256 ? { hashes: [{ alg: "SHA-256", content: p.sha256 }] } : {}),
          properties: [
            { name: "ms:origin", value: "third-party" },
            { name: "ms:scope", value: `${cfg.extraScopePrefix}${extraName}` },
            { name: "ms:extra", value: extraName },
            { name: "ms:lockfile", value: cfg.meta.lockFile },
          ],
        })
        dependencies.push({
          ref: pRef,
          dependsOn: p.dependencies
            .map((dn) => allResolvedPy.get(dn.toLowerCase()))
            .filter(Boolean)
            .map((child) => makePypiPurl(child.name, child.version))
            .sort(),
        })
      }
    }
  }

  // 3. First-party Skill Pack & Case Tools
  const skillBomRef = `pkg:generic/medical-spatial-skill@${CORE_RELEASE_VERSION}`
  rootDependsOn.push(skillBomRef)
  addComponent({
    "bom-ref": skillBomRef,
    type: "data",
    name: "medical-spatial-skill",
    version: CORE_RELEASE_VERSION,
    description:
      "Model-invoked headless agent skill pack (skills/medical-spatial/SKILL.md + command & error-recovery references).",
    purl: skillBomRef,
    licenses: [{ license: { id: "MIT" } }],
    properties: [
      { name: "ms:origin", value: "first-party" },
      { name: "ms:scope", value: "core-skill-pack" },
      { name: "ms:workspacePath", value: "skills/medical-spatial" },
    ],
  })
  dependencies.push({ ref: skillBomRef, dependsOn: [] })

  // 4. Third-party Node/TS Core production dependencies (server + browser embed, strictly NO Studio)
  const npmGraphs = [
    { graph: npmLock.serverGraph, scope: "core-server-node" },
    { graph: npmLock.browserGraph, scope: "core-browser-embed-node" },
  ]
  for (const { graph, scope } of npmGraphs) {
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

  // Deduplicate dependency entries by ref (merging dependsOn deterministically)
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
        name: "medical-spatial-core",
        version: CORE_RELEASE_VERSION,
        description:
          "Standalone Programmable Medical Spatial Core release (Node/TS Core Service, Dual-Language SDKs, CLI, Skill Pack, Embeddable Imaging Engine, and Python Spatial Worker; zero Studio, zero Shared Agent SDK, zero online LLM models).",
        purl: rootBomRef,
        licenses: [{ license: { id: "MIT" } }],
      },
      properties: [
        { name: "ms:releaseProfile", value: "standalone-core-v1" },
        { name: "ms:serviceProtocolVersion", value: String(CORE_PROTOCOL_VERSION) },
        { name: "ms:workerProtocolVersion", value: String(CORE_WORKER_PROTOCOL_VERSION) },
        { name: "ms:contractSchemaVersion", value: String(CORE_CONTRACT_SCHEMA_VERSION) },
        { name: "ms:sqliteSchemaVersion", value: String(CORE_SQLITE_SCHEMA_VERSION) },
        { name: "ms:studioExcluded", value: "true" },
        { name: "ms:sharedAgentSdkExcluded", value: "true" },
        { name: "ms:onlineLlmExcluded", value: "true" },
        { name: "ms:lockSha256:pnpm-lock.yaml", value: npmLock.lockfileDigest.sha256 },
        {
          name: "ms:lockSha256:packages/sdk-python/uv.lock",
          value: pySdkLock.lockfileDigest.sha256,
        },
        {
          name: "ms:lockSha256:engine/spatial/uv.lock",
          value: pyWorkerLock.lockfileDigest.sha256,
        },
      ],
    },
    components: sortedComponents,
    dependencies: finalDeps,
  }

  assertNoLocalPathOrSecretLeaks(sbom, "sbom.cdx.json")
  return {
    sbom,
    lockDigests: {
      "pnpm-lock.yaml": npmLock.lockfileDigest,
      "packages/sdk-python/uv.lock": pySdkLock.lockfileDigest,
      "engine/spatial/uv.lock": pyWorkerLock.lockfileDigest,
    },
  }
}

const STRONG_COPYLEFT_RE = /\b(?:AGPL|GPL|LGPL)-/i

export function buildLicenseInventory({ sbom, repoRoot }) {
  const byLicense = {}
  const entries = []
  const unknownLicensePackages = []
  const copyleftPackages = []

  for (const comp of sbom.components) {
    const firstLic = comp.licenses?.[0]
    const licenseId =
      firstLic?.license?.id ?? firstLic?.expression ?? "UNKNOWN"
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
    releaseName: "medical-spatial-core",
    releaseVersion: CORE_RELEASE_VERSION,
    auditSummary: {
      totalComponents: entries.length,
      firstPartyCount: entries.filter((e) => e.origin === "first-party").length,
      thirdPartyCount: entries.filter((e) => e.origin === "third-party").length,
      unknownLicenseCount: unknownLicensePackages.length,
      unknownLicensePackages,
      strongCopyleftCount: copyleftPackages.length,
      copyleftPackages,
      spdxCounts: sortedSummary,
      studioExcluded: true,
      sharedAgentSdkExcluded: true,
      onlineLlmExcluded: true,
    },
    runtimeBuiltins: [
      {
        name: "node:sqlite (SQLite)",
        license: "Public-Domain / MIT (Node.js)",
        notes: "Bundled inside Node.js 24 LTS; zero native ABI addon compilation required.",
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
    components: entries.sort((a, b) => a.purl.localeCompare(b.purl)),
  }

  assertNoLocalPathOrSecretLeaks(inventory, "licenses.json")
  return inventory
}

export function buildCompatibilityMatrix({
  repoRoot,
  lockDigests,
  releaseArtifacts = [],
  toolchain = {},
}) {
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
  const pySdkToml = readFileSync(
    join(repoRoot, "packages", "sdk-python", "pyproject.toml"),
    "utf8",
  )
  const pyWorkerToml = readFileSync(
    join(repoRoot, "engine", "spatial", "pyproject.toml"),
    "utf8",
  )
  const pySdkReq = /requires-python\s*=\s*"([^"]+)"/.exec(pySdkToml)?.[1] ?? ">=3.12"
  const pyWorkerReq =
    /requires-python\s*=\s*"([^"]+)"/.exec(pyWorkerToml)?.[1] ?? ">=3.12,<3.13"

  const caseManifestPath = join(
    repoRoot,
    "fixtures",
    "default-case-crlm-ct-1005",
    "manifest.json",
  )
  const caseManifest = existsSync(caseManifestPath)
    ? JSON.parse(readFileSync(caseManifestPath, "utf8"))
    : null

  const nodePackages = CORE_NODE_PACKAGES.map((pkg) => {
    const pkgJson = JSON.parse(
      readFileSync(join(repoRoot, pkg.relDir, "package.json"), "utf8"),
    )
    return {
      name: pkg.name,
      version: pkgJson.version,
      scope: pkg.scope,
      workspacePath: pkg.relDir,
      ...(pkg.bins ? { bins: [...pkg.bins] } : {}),
    }
  })

  const pythonPackages = [
    {
      name: "medical-spatial",
      version: CORE_RELEASE_VERSION,
      scope: "core-python-sdk",
      workspacePath: "packages/sdk-python",
      requiresPython: pySdkReq,
      extras: ["numpy"],
      baseInstallHeavyDeps: [],
      numpyExtraHeavyDeps: ["numpy"],
    },
    {
      name: "medical-spatial-engine",
      version: CORE_RELEASE_VERSION,
      scope: "core-python-worker",
      workspacePath: "engine/spatial",
      requiresPython: pyWorkerReq,
      consoleScripts: ["medical-spatial-worker"],
    },
  ]

  const matrix = {
    schemaVersion: 1,
    releaseName: "medical-spatial-core",
    releaseVersion: CORE_RELEASE_VERSION,
    releaseProfile: "standalone-core-v1",
    exclusions: {
      studioWeb: true,
      sharedAgentSdk: true,
      onlineLlmModels: true,
    },
    toolchain: {
      node: {
        supportedRange: rootPkg.engines?.node ?? ">=24.0.0 <25.0.0",
        verifiedVersion: toolchain.nodeVersion ?? "v24.18.0",
        sqliteDriver: "node:sqlite",
      },
      pnpm: {
        supportedRange: rootPkg.engines?.pnpm ?? ">=11.0.0",
        packageManager: rootPkg.packageManager ?? "pnpm@11.22.0",
        verifiedVersion: toolchain.pnpmVersion ?? "11.22.0",
      },
      python: {
        workerSupportedRange: pyWorkerReq,
        sdkSupportedRange: pySdkReq,
        verifiedVersion: toolchain.pythonVersion ?? "3.12.13",
      },
      uv: {
        verifiedVersion: toolchain.uvVersion ?? "0.11.28",
      },
    },
    protocolsAndSchemas: {
      httpApiPrefix: "/v1",
      serviceProtocolVersion: CORE_PROTOCOL_VERSION,
      workerProtocolVersion: CORE_WORKER_PROTOCOL_VERSION,
      contractSchemaVersion: CORE_CONTRACT_SCHEMA_VERSION,
      sqliteSchemaVersion: CORE_SQLITE_SCHEMA_VERSION,
      sqliteUpgradePath: CORE_SQLITE_UPGRADE_PATH,
      projectPackageFormat: {
        formatId: "msproj-pax-tar-v1",
        formatVersion: "1.0.0",
        mediaType: "application/x-msproj+tar",
      },
      workspaceBackupFormat: {
        formatId: "msbackup-pax-tar-v1",
        formatVersion: "1.0.0",
        mediaType: "application/x-msbackup+tar",
        minCompatibleSqliteSchemaVersion: 10,
      },
      versionMismatchDiagnostics: {
        protocolHeader: "X-MS-Protocol-Version",
        protocolErrorCode: "SERVICE_PROTOCOL_INCOMPATIBLE",
        protocolHttpStatus: 426,
        schemaHeader: "X-MS-Schema-Version",
        schemaErrorCode: "UNSUPPORTED_SCHEMA_VERSION",
        schemaHttpStatus: 426,
        futureSqliteSchemaErrorCode: "UNSUPPORTED_SCHEMA_VERSION",
        missingWorkerErrorCode: "WORKER_UNAVAILABLE",
      },
    },
    deliverables: {
      nodePackages,
      pythonPackages,
      skillPack: {
        name: "medical-spatial",
        path: "skills/medical-spatial",
        files: [
          "skills/medical-spatial/SKILL.md",
          "skills/medical-spatial/references/commands.md",
          "skills/medical-spatial/references/error-recovery.md",
        ],
      },
      caseTools: {
        toolScript: "scripts/default-case-pack.mjs",
        defaultCaseId: caseManifest?.case?.patientId ?? "CRLM-CT-1005",
        manifestPath: "fixtures/default-case-crlm-ct-1005/manifest.json",
        licenseNoticePath: "fixtures/default-case-crlm-ct-1005/LICENSE-NOTICE.md",
        aggregateInventorySha256:
          caseManifest?.files?.aggregateInventorySha256 ?? null,
      },
      minimalHostExample: {
        path: "integrations/host-example",
        publicPackagesOnly: [
          "@medical-spatial/contracts",
          "@medical-spatial/spatial",
          "@medical-spatial/sdk",
          "@medical-spatial/imaging",
        ],
      },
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
    verificationAndPerformanceReports: {
      m3PerfBaseline: "docs/evidence/M3/MS-30.md",
      m5ThreeTierPerfAndStress: "docs/evidence/M5/MS-60.md",
      m4HeadlessAgentE2E: "docs/evidence/M4/MS-42.md",
      m5WorkspaceBackupRestore: "docs/evidence/M5/MS-56.md",
      m5PythonSdkBase: "docs/evidence/M5/MS-58.md",
      m5PythonSdkNumpy: "docs/evidence/M5/MS-59.md",
      m5StandaloneCoreRelease: "docs/evidence/M5/MS-61.md",
    },
  }

  assertNoLocalPathOrSecretLeaks(matrix, "compatibility-matrix.json")
  return matrix
}

export function validateSbomDocument(sbom) {
  const issues = []
  if (!sbom || typeof sbom !== "object") {
    return { ok: false, issues: ["SBOM must be an object."] }
  }
  if (sbom.bomFormat !== "CycloneDX") {
    issues.push(`Expected bomFormat="CycloneDX", got ${String(sbom.bomFormat)}.`)
  }
  if (sbom.specVersion !== "1.5") {
    issues.push(`Expected specVersion="1.5", got ${String(sbom.specVersion)}.`)
  }
  if (!Array.isArray(sbom.components) || sbom.components.length === 0) {
    issues.push("SBOM components list must be a non-empty array.")
  }
  if (!Array.isArray(sbom.dependencies) || sbom.dependencies.length === 0) {
    issues.push("SBOM dependencies list must be a non-empty array.")
  }

  const byRef = new Map()
  for (const comp of sbom.components ?? []) {
    if (!comp["bom-ref"] || !comp.name || !comp.version || !comp.purl) {
      issues.push(`Incomplete SBOM component: ${JSON.stringify(comp.name ?? comp)}`)
      continue
    }
    byRef.set(comp["bom-ref"], comp)
    const scopes = (
      comp.properties?.find((p) => p.name === "ms:scope")?.value ?? ""
    ).split(",")
    // Studio, Shared Agent SDK, and online LLM SDKs must NEVER appear anywhere in Core SBOM
    if (
      /^@medical-spatial\/studio$/.test(comp.name) ||
      /^@medical-spatial\/agent-sdk$/.test(comp.name) ||
      /^@medical-spatial\/agent-sdk-ui$/.test(comp.name) ||
      /^@earendil-works\//.test(comp.name) ||
      /^react$/.test(comp.name) ||
      /^react-dom$/.test(comp.name) ||
      /^@ui-sdk\//.test(comp.name) ||
      /^tailwindcss$/.test(comp.name) ||
      /^openai$/.test(comp.name) ||
      /^@anthropic-ai\//.test(comp.name) ||
      /^@google\/genai$/.test(comp.name)
    ) {
      issues.push(
        `Forbidden non-Core component present in Core SBOM: ${comp.name}@${comp.version}`,
      )
    }
    // Server-scoped components must never include browser/UI dependencies
    if (scopes.includes("core-server-node")) {
      for (const pattern of FORBIDDEN_CORE_SERVER_PATTERNS) {
        if (pattern.test(comp.name)) {
          issues.push(
            `Forbidden browser/UI dependency in core-server-node scope: ${comp.name}@${comp.version}`,
          )
        }
      }
    }
  }

  // Graph reachability check: walk from @medical-spatial/server and ensure ZERO forbidden packages are reachable
  const depMap = new Map(
    (sbom.dependencies ?? []).map((d) => [d.ref, d.dependsOn ?? []]),
  )
  const serverComp = (sbom.components ?? []).find(
    (c) => c.name === "@medical-spatial/server",
  )
  if (!serverComp) {
    issues.push("Missing @medical-spatial/server component in SBOM.")
  } else {
    const visited = new Set()
    const queue = [serverComp["bom-ref"]]
    while (queue.length > 0) {
      const ref = queue.shift()
      if (visited.has(ref)) continue
      visited.add(ref)
      const comp = byRef.get(ref)
      if (comp) {
        for (const pattern of FORBIDDEN_CORE_SERVER_PATTERNS) {
          if (pattern.test(comp.name)) {
            issues.push(
              `Reachable forbidden dependency from @medical-spatial/server: ${comp.name}@${comp.version}`,
            )
          }
        }
      }
      for (const next of depMap.get(ref) ?? []) {
        if (!visited.has(next)) queue.push(next)
      }
    }
  }

  const leaks = findLocalPathOrSecretLeaks(sbom)
  for (const leak of leaks) {
    issues.push(`Local path/secret leak at ${leak.path} (${leak.rule})`)
  }

  return { ok: issues.length === 0, issues }
}

/**
 * Inspects an installed node_modules tree (supports both npm flat and pnpm virtual store layouts)
 * and verifies zero forbidden packages are installed anywhere in the tree.
 */
export function auditInstalledNodeModulesTree(
  installDir,
  forbiddenPatterns = FORBIDDEN_CORE_SERVER_PATTERNS,
) {
  const nodeModulesDir = join(installDir, "node_modules")
  const discovered = new Map()
  const violations = []

  function scanNodeModules(dir, depth = 0) {
    if (!existsSync(dir) || depth > 6) return
    let entries
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry === ".bin" || entry === ".cache" || entry === ".modules.yaml") {
        continue
      }
      const full = join(dir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue

      if (entry === ".pnpm") {
        // Walk pnpm virtual store packages
        for (const storeEntry of readdirSync(full)) {
          const innerNm = join(full, storeEntry, "node_modules")
          if (existsSync(innerNm)) {
            scanNodeModules(innerNm, depth + 1)
          }
        }
        continue
      }

      if (entry.startsWith("@")) {
        for (const scoped of readdirSync(full)) {
          const pkgDir = join(full, scoped)
          const pkgJsonPath = join(pkgDir, "package.json")
          if (existsSync(pkgJsonPath)) {
            const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"))
            const name = pkgJson.name ?? `${entry}/${scoped}`
            const version = pkgJson.version ?? "unknown"
            const rel = relative(installDir, pkgDir).replaceAll("\\", "/")
            recordPkg(name, version, rel)
            const nested = join(pkgDir, "node_modules")
            if (existsSync(nested)) scanNodeModules(nested, depth + 1)
          }
        }
        continue
      }

      const pkgJsonPath = join(full, "package.json")
      if (existsSync(pkgJsonPath)) {
        const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"))
        const name = pkgJson.name ?? entry
        const version = pkgJson.version ?? "unknown"
        const rel = relative(installDir, full).replaceAll("\\", "/")
        recordPkg(name, version, rel)
        const nested = join(full, "node_modules")
        if (existsSync(nested)) scanNodeModules(nested, depth + 1)
      }
    }
  }

  function recordPkg(name, version, relPath) {
    const key = `${name}@${version}`
    if (!discovered.has(key)) {
      discovered.set(key, { name, version })
    }
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(name)) {
        violations.push({
          package: name,
          version,
          location: relPath,
          reason: `Forbidden package "${name}" matched ${pattern}`,
        })
      }
    }
  }

  scanNodeModules(nodeModulesDir, 0)

  return {
    ok: violations.length === 0,
    packageCount: discovered.size,
    packages: [...discovered.values()].sort((a, b) =>
      `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
    ),
    violations,
  }
}
