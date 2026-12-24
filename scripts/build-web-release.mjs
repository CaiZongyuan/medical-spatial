#!/usr/bin/env node
/**
 * MS-70 (`REL-01.b`) Deterministic Web Studio v1.0 Release Packager.
 *
 * Packs Web Studio v1.0 deliverables installed against Released Core v1.0:
 *   1. `web/studio-web-bundle-v1.0.tar.gz` — Pre-built offline `apps/studio/dist`
 *      verified to contain zero external CDN/font/LLM URLs and local Geist `.woff2` fonts
 *   2. `examples/embed-host-v1.0.tar.gz` — Standalone zero-dependency second-site iframe host
 *   3. Optional Shared Agent SDK tarballs (`pnpm pack`):
 *      - `npm/medical-spatial-agent-sdk-0.1.0.tgz`
 *      - `npm/medical-spatial-agent-sdk-ui-0.1.0.tgz`
 *   4. Deterministic manifests under `manifests/`:
 *      - `SHA256SUMS.txt`
 *      - `sbom.cdx.json` (CycloneDX 1.5)
 *      - `licenses.json` (0 unknown, 0 strong copyleft)
 *      - `compatibility-matrix.json` (Core v1.0 + Web Studio v1.0 provenance & separate verdicts)
 *      - `release-manifest.json`
 *
 * Usage:
 *   node scripts/build-web-release.mjs [--out <dir>] [--write-docs] [--offline] [--build]
 */
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import {
  CORE_RELEASE_VERSION,
  assertNoLocalPathOrSecretLeaks,
  sha256File,
} from "./core-release-lib.mjs"
import {
  WEB_HOST_NPM_PACKAGES,
  WEB_OPTIONAL_NPM_PACKAGES,
  WEB_RELEASE_NAME,
  WEB_RELEASE_PROFILE,
  WEB_RELEASE_VERSION,
  auditStudioOfflineBundle,
  buildWebCompatibilityMatrix,
  buildWebLicenseInventory,
  buildWebSbom,
  createDeterministicTarGz,
  validateWebSbomDocument,
} from "./web-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.HTTP_PROXY
  delete env.HTTPS_PROXY
  delete env.http_proxy
  delete env.https_proxy
  delete env.ALL_PROXY
  delete env.all_proxy
  return env
}

function runCmd(cmd, args, options = {}) {
  const isWinCmd = process.platform === "win32" && (cmd === "pnpm" || cmd === "npm")
  const actualCmd = isWinCmd ? "cmd.exe" : cmd
  const actualArgs = isWinCmd ? ["/d", "/s", "/c", cmd, ...args] : args
  const res = spawnSync(actualCmd, actualArgs, {
    cwd: options.cwd ?? REPO_ROOT,
    env: cleanEnv(options.env),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  if (res.error) {
    throw new Error(`Command "${cmd} ${args.join(" ")}" failed to spawn: ${res.error.message}`)
  }
  if (res.status !== 0) {
    throw new Error(
      `Command "${cmd} ${args.join(" ")}" exited with code ${res.status}:\n${res.stderr || res.stdout}`,
    )
  }
  return res.stdout.trim()
}

function inspectNpmTarball(tgzPath) {
  const tarBuf = gunzipSync(readFileSync(tgzPath))
  const entries = []
  let packageJson = null
  const textFiles = new Map()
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

    if (typeFlag === 48 || typeFlag === 0) {
      entries.push(entryName)
      if (entryName === "package/package.json") {
        packageJson = JSON.parse(tarBuf.subarray(dataStart, dataEnd).toString("utf8"))
      } else if (entryName.startsWith("package/dist/") && entryName.endsWith(".js")) {
        textFiles.set(entryName, tarBuf.subarray(dataStart, dataEnd).toString("utf8"))
      }
    }

    offset = dataStart + Math.ceil(size / 512) * 512
  }

  return { entries, packageJson, textFiles }
}

function verifyPackedWebNpmTarball(pkgMeta, tgzPath) {
  const { entries, packageJson, textFiles } = inspectNpmTarball(tgzPath)
  if (!packageJson) {
    throw new Error(`Packed tarball ${tgzPath} is missing package/package.json`)
  }
  if (packageJson.name !== pkgMeta.name) {
    throw new Error(`Tarball name mismatch: expected ${pkgMeta.name}, got ${packageJson.name}`)
  }
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const map = packageJson[field] ?? {}
    for (const [dep, ver] of Object.entries(map)) {
      if (typeof ver === "string" && ver.startsWith("workspace:")) {
        throw new Error(
          `Tarball ${pkgMeta.name} still contains unresolved workspace specifier: ${dep}@${ver}`,
        )
      }
    }
  }
  const hasDistJs = entries.some((e) => e.startsWith("package/dist/") && e.endsWith(".js"))
  const hasDistDts = entries.some((e) => e.startsWith("package/dist/") && e.endsWith(".d.ts"))
  if (!hasDistJs || !hasDistDts) {
    throw new Error(`Tarball ${pkgMeta.name} is missing compiled dist/*.js or dist/*.d.ts`)
  }
  for (const reqEntry of pkgMeta.requiredDistEntries ?? []) {
    if (!entries.includes(reqEntry)) {
      throw new Error(`Tarball ${pkgMeta.name} is missing required compiled entry: ${reqEntry}`)
    }
  }
  if (pkgMeta.name === "@medical-spatial/host") {
    const runtimeJs = textFiles.get("package/dist/runtime.js") ?? ""
    if (runtimeJs.includes("studio-worker.mjs")) {
      throw new Error(
        `Tarball ${pkgMeta.name} dist/runtime.js must not reference monorepo scripts/studio-worker.mjs`,
      )
    }
  }
  const leakedSource = entries.filter(
    (e) => e.startsWith("package/src/") || e.startsWith("package/tests/"),
  )
  if (leakedSource.length > 0) {
    throw new Error(
      `Tarball ${pkgMeta.name} unexpectedly includes raw src/ or tests/: ${leakedSource.slice(0, 3).join(", ")}`,
    )
  }
  return {
    entryCount: entries.length,
    version: packageJson.version,
  }
}

function detectToolchain() {
  const nodeVersion = process.version
  let pnpmVersion = "11.22.0"
  let viteVersion = "8.4.3"
  try {
    pnpmVersion = runCmd("pnpm", ["--version"])
  } catch {
    // fallback
  }
  try {
    const vitePkgPath = join(
      REPO_ROOT,
      "apps",
      "studio",
      "node_modules",
      "vite",
      "package.json",
    )
    if (existsSync(vitePkgPath)) {
      viteVersion = JSON.parse(readFileSync(vitePkgPath, "utf8")).version ?? viteVersion
    }
  } catch {
    // fallback
  }
  return { nodeVersion, pnpmVersion, viteVersion }
}

export async function buildWebRelease(options = {}) {
  const outDir = resolve(
    options.outDir ?? join(REPO_ROOT, ".scratch", "ms70-release", "web-dist"),
  )
  const writeDocs = Boolean(options.writeDocs)
  const shouldBuild = Boolean(options.build)

  if (shouldBuild) {
    runCmd("pnpm", [
      "--filter",
      "@medical-spatial/host",
      "--filter",
      "@medical-spatial/agent-sdk",
      "--filter",
      "@medical-spatial/agent-sdk-ui",
      "--filter",
      "@medical-spatial/studio",
      "build",
    ])
  }

  const studioDistDir = join(REPO_ROOT, "apps", "studio", "dist")
  if (!existsSync(join(studioDistDir, "index.html"))) {
    throw new Error(
      `Missing compiled Studio offline bundle (${studioDistDir}). Run "pnpm build" first or pass --build.`,
    )
  }
  const embedHostDir = join(REPO_ROOT, "examples", "embed-host")
  if (!existsSync(join(embedHostDir, "embed-host.mjs"))) {
    throw new Error(`Missing standalone embed-host example (${embedHostDir}).`)
  }
  for (const pkg of [...WEB_HOST_NPM_PACKAGES, ...WEB_OPTIONAL_NPM_PACKAGES]) {
    const distDir = join(REPO_ROOT, pkg.relDir, "dist")
    if (!existsSync(distDir)) {
      throw new Error(
        `Missing compiled dist/ for ${pkg.name} (${pkg.relDir}/dist). Run "pnpm build" first or pass --build.`,
      )
    }
  }

  // Static offline audit BEFORE packing Studio bundle
  const bundleAudit = auditStudioOfflineBundle(studioDistDir)
  if (!bundleAudit.ok) {
    throw new Error(
      `Studio offline bundle failed static audit:\n- ${bundleAudit.issues.join("\n- ")}`,
    )
  }

  rmSync(outDir, { recursive: true, force: true })
  const webOutDir = join(outDir, "web")
  const examplesOutDir = join(outDir, "examples")
  const npmOutDir = join(outDir, "npm")
  const manifestsOutDir = join(outDir, "manifests")
  for (const dir of [webOutDir, examplesOutDir, npmOutDir, manifestsOutDir]) {
    mkdirSync(dir, { recursive: true })
  }

  const releaseArtifacts = []

  // 1. Pack deterministic offline Studio static bundle (`web/studio-web-bundle-v1.0.tar.gz`)
  const studioArchivePath = join(webOutDir, "studio-web-bundle-v1.0.tar.gz")
  const studioTarInfo = createDeterministicTarGz(studioDistDir, studioArchivePath, {
    prefix: "studio-web-v1.0",
  })
  releaseArtifacts.push({
    kind: "studio-web-bundle",
    packageName: "@medical-spatial/studio",
    version: WEB_RELEASE_VERSION,
    scope: "web-studio-app",
    relativePath: relative(outDir, studioArchivePath).replaceAll("\\", "/"),
    mediaType: "application/gzip",
    byteLength: studioTarInfo.byteLength,
    sha256: studioTarInfo.sha256,
    entryCount: studioTarInfo.entryCount,
  })

  // 2. Pack standalone runnable second-site iframe host (`examples/embed-host-v1.0.tar.gz`)
  const embedArchivePath = join(examplesOutDir, "embed-host-v1.0.tar.gz")
  const embedTarInfo = createDeterministicTarGz(embedHostDir, embedArchivePath, {
    prefix: "embed-host-v1.0",
  })
  releaseArtifacts.push({
    kind: "embed-host-bundle",
    packageName: "medical-spatial-embed-host",
    version: WEB_RELEASE_VERSION,
    scope: "web-embed-host-example",
    relativePath: relative(outDir, embedArchivePath).replaceAll("\\", "/"),
    mediaType: "application/gzip",
    byteLength: embedTarInfo.byteLength,
    sha256: embedTarInfo.sha256,
    entryCount: embedTarInfo.entryCount,
  })

  // 3. Pack Host SDK + optional Shared Agent SDK packages (`pnpm pack`)
  const npmDeliverables = [
    ...WEB_HOST_NPM_PACKAGES.map((pkg) => ({ ...pkg, kind: "host-npm-tarball" })),
    ...WEB_OPTIONAL_NPM_PACKAGES.map((pkg) => ({ ...pkg, kind: "optional-npm-tarball" })),
  ]
  for (const pkg of npmDeliverables) {
    const pkgDir = join(REPO_ROOT, pkg.relDir)
    const beforeFiles = new Set(readdirSync(npmOutDir))
    runCmd("pnpm", ["pack", "--pack-destination", npmOutDir], { cwd: pkgDir })
    const afterFiles = readdirSync(npmOutDir).filter((f) => !beforeFiles.has(f))
    const tgzName = afterFiles.find((f) => f.endsWith(".tgz"))
    if (!tgzName) {
      throw new Error(`pnpm pack did not emit a .tgz for ${pkg.name}`)
    }
    const tgzPath = join(npmOutDir, tgzName)
    const verified = verifyPackedWebNpmTarball(pkg, tgzPath)
    const digest = sha256File(tgzPath)
    releaseArtifacts.push({
      kind: pkg.kind,
      packageName: pkg.name,
      version: verified.version,
      scope: pkg.scope,
      relativePath: relative(outDir, tgzPath).replaceAll("\\", "/"),
      mediaType: "application/gzip",
      byteLength: digest.byteLength,
      sha256: digest.sha256,
      entryCount: verified.entryCount,
    })
  }

  // 4. Generate CycloneDX 1.5 SBOM, License Inventory & Compatibility Matrix
  const toolchain = detectToolchain()
  const { sbom, lockDigests } = buildWebSbom({
    repoRoot: REPO_ROOT,
    releaseArtifacts,
  })
  const sbomCheck = validateWebSbomDocument(sbom)
  if (!sbomCheck.ok) {
    throw new Error(`Generated Web SBOM failed validation:\n- ${sbomCheck.issues.join("\n- ")}`)
  }

  const licenses = buildWebLicenseInventory({ sbom, repoRoot: REPO_ROOT })
  if (licenses.auditSummary.unknownLicenseCount > 0) {
    throw new Error(
      `Web license inventory has unresolved licenses: ${licenses.auditSummary.unknownLicensePackages.join(", ")}`,
    )
  }
  if (licenses.auditSummary.strongCopyleftCount > 0) {
    throw new Error(
      `Web license inventory contains strong copyleft packages: ${licenses.auditSummary.copyleftPackages.join(", ")}`,
    )
  }

  const matrix = buildWebCompatibilityMatrix({
    repoRoot: REPO_ROOT,
    lockDigests,
    releaseArtifacts,
    toolchain,
    bundleAudit,
  })

  writeFileSync(
    join(manifestsOutDir, "sbom.cdx.json"),
    `${JSON.stringify(sbom, null, 2)}\n`,
    "utf8",
  )
  writeFileSync(
    join(manifestsOutDir, "licenses.json"),
    `${JSON.stringify(licenses, null, 2)}\n`,
    "utf8",
  )
  writeFileSync(
    join(manifestsOutDir, "compatibility-matrix.json"),
    `${JSON.stringify(matrix, null, 2)}\n`,
    "utf8",
  )

  const sortedArtifacts = [...releaseArtifacts].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath),
  )
  const releaseManifest = {
    schemaVersion: 1,
    releaseName: WEB_RELEASE_NAME,
    releaseVersion: WEB_RELEASE_VERSION,
    releaseProfile: WEB_RELEASE_PROFILE,
    requiredCoreReleaseVersion: CORE_RELEASE_VERSION,
    offlineBundleAudit: {
      ok: bundleAudit.ok,
      totalFileCount: bundleAudit.totalFileCount,
      bundledFontCount: bundleAudit.bundledFontCount,
      jsAssetCount: bundleAudit.jsAssetCount,
      cssAssetCount: bundleAudit.cssAssetCount,
      externalCdnUrlCount: bundleAudit.externalCdnMatches.length,
    },
    sbomComponentCount: sbom.components.length,
    unknownLicenseCount: licenses.auditSummary.unknownLicenseCount,
    strongCopyleftCount: licenses.auditSummary.strongCopyleftCount,
    artifactCount: sortedArtifacts.length,
    artifacts: sortedArtifacts,
  }
  assertNoLocalPathOrSecretLeaks(releaseManifest, "manifests/release-manifest.json")
  writeFileSync(
    join(manifestsOutDir, "release-manifest.json"),
    `${JSON.stringify(releaseManifest, null, 2)}\n`,
    "utf8",
  )

  const shaLines = sortedArtifacts.map((a) => `${a.sha256}  ${a.relativePath}`)
  writeFileSync(
    join(manifestsOutDir, "SHA256SUMS.txt"),
    `${shaLines.join("\n")}\n`,
    "utf8",
  )

  if (writeDocs) {
    const docsWebDir = join(REPO_ROOT, "docs", "release", "web-v1")
    mkdirSync(docsWebDir, { recursive: true })
    writeFileSync(
      join(docsWebDir, "sbom.cdx.json"),
      `${JSON.stringify(sbom, null, 2)}\n`,
      "utf8",
    )
    writeFileSync(
      join(docsWebDir, "licenses.json"),
      `${JSON.stringify(licenses, null, 2)}\n`,
      "utf8",
    )
    writeFileSync(
      join(docsWebDir, "compatibility-matrix.json"),
      `${JSON.stringify(matrix, null, 2)}\n`,
      "utf8",
    )
  }

  return {
    outDir,
    toolchain,
    bundleAudit,
    artifactCount: sortedArtifacts.length,
    sbomComponentCount: sbom.components.length,
    unknownLicenseCount: licenses.auditSummary.unknownLicenseCount,
    strongCopyleftCount: licenses.auditSummary.strongCopyleftCount,
    artifacts: sortedArtifacts,
  }
}

async function runCli() {
  const args = process.argv.slice(2)
  const outIdx = args.indexOf("--out")
  const outDir = outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : undefined
  const writeDocs = args.includes("--write-docs")
  const build = args.includes("--build")

  const result = await buildWebRelease({ outDir, writeDocs, build })
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        releaseName: WEB_RELEASE_NAME,
        releaseVersion: WEB_RELEASE_VERSION,
        artifactCount: result.artifactCount,
        sbomComponentCount: result.sbomComponentCount,
        unknownLicenseCount: result.unknownLicenseCount,
        strongCopyleftCount: result.strongCopyleftCount,
        offlineBundleAudit: {
          ok: result.bundleAudit.ok,
          bundledFontCount: result.bundleAudit.bundledFontCount,
          externalCdnUrlCount: result.bundleAudit.externalCdnMatches.length,
        },
        toolchain: result.toolchain,
        artifacts: result.artifacts.map((a) => ({
          kind: a.kind,
          packageName: a.packageName,
          relativePath: a.relativePath,
          byteLength: a.byteLength,
          sha256: a.sha256,
        })),
      },
      null,
      2,
    )}\n`,
  )
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
    process.exit(1)
  })
}
