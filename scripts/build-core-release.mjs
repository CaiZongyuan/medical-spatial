#!/usr/bin/env node
/**
 * MS-61 (`CORE-01`) Deterministic Standalone Medical Spatial Core Release Packager.
 *
 * Packs ONLY Standalone Programmable Medical Core deliverables (ZERO Studio, ZERO Shared Agent SDK,
 * ZERO online LLM models):
 *   1. Node/TS tarballs (`pnpm pack`) for all 7 Core packages
 *   2. Python sdist + wheel (`uv build`) for `medical-spatial` SDK & `medical-spatial-engine` worker
 *   3. Skill pack (`skills/medical-spatial/`), case tools (`scripts/default-case-pack.mjs` + manifest/notice),
 *      standalone minimal host example (`integrations/host-example/`), and Python notebook examples
 *   4. CycloneDX 1.5 SBOM (`sbom.cdx.json`), production license inventory (`licenses.json`),
 *      compatibility matrix (`compatibility-matrix.json`), and SHA-256 checksums (`SHA256SUMS.txt`).
 *
 * Usage:
 *   node scripts/build-core-release.mjs [--out <dir>] [--write-docs] [--offline] [--build]
 */
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import {
  CORE_NODE_PACKAGES,
  CORE_PYTHON_PACKAGES,
  CORE_RELEASE_VERSION,
  assertNoLocalPathOrSecretLeaks,
  buildCompatibilityMatrix,
  buildCoreSbom,
  buildLicenseInventory,
  sha256File,
  validateSbomDocument,
} from "./core-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.HTTP_PROXY
  delete env.HTTPS_PROXY
  delete env.http_proxy
  delete env.https_proxy
  env.UV_DEFAULT_INDEX = env.UV_DEFAULT_INDEX ?? "https://pypi.org/simple"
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

/**
 * Pure-JS tar.gz inspector (works identically across Windows/Linux/macOS with zero external tar binary).
 * Returns entry names and extracts `package/package.json` if present.
 */
function inspectNpmTarball(tgzPath) {
  const tarBuf = gunzipSync(readFileSync(tgzPath))
  const entries = []
  let packageJson = null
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

    // Regular file ('0' or 0)
    if (typeFlag === 48 || typeFlag === 0) {
      entries.push(entryName)
      if (entryName === "package/package.json") {
        packageJson = JSON.parse(tarBuf.subarray(dataStart, dataEnd).toString("utf8"))
      }
    }

    const paddedSize = Math.ceil(size / 512) * 512
    offset = dataStart + paddedSize
  }

  return { entries, packageJson }
}

function copyTreeFiltered(srcDir, dstDir, excludeDirs = new Set(["node_modules", "dist", ".venv", ".scratch"])) {
  mkdirSync(dstDir, { recursive: true })
  for (const entry of readdirSync(srcDir)) {
    if (excludeDirs.has(entry)) continue
    const src = join(srcDir, entry)
    const dst = join(dstDir, entry)
    const st = statSync(src)
    if (st.isDirectory()) {
      copyTreeFiltered(src, dst, excludeDirs)
    } else {
      copyFileSync(src, dst)
    }
  }
}

function listFilesRecursive(dir) {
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

function detectToolchain() {
  const nodeVersion = process.version
  let pnpmVersion = "11.22.0"
  let uvVersion = "0.11.28"
  let pythonVersion = "3.12.13"
  try {
    pnpmVersion = runCmd("pnpm", ["--version"])
  } catch {
    // fallback
  }
  try {
    const uvOut = runCmd("uv", ["--version"])
    const m = /^uv\s+([0-9.]+)/.exec(uvOut)
    if (m) uvVersion = m[1]
  } catch {
    // fallback
  }
  try {
    const pyOut = runCmd("uv", [
      "run",
      "--directory",
      "packages/sdk-python",
      "--locked",
      "--no-config",
      "--offline",
      "python",
      "-c",
      "import platform; print(platform.python_version())",
    ])
    if (pyOut) pythonVersion = pyOut.split(/\r?\n/).pop().trim()
  } catch {
    // fallback
  }
  return { nodeVersion, pnpmVersion, uvVersion, pythonVersion }
}

function verifyPackedNpmTarball(pkgMeta, tgzPath) {
  const { entries, packageJson } = inspectNpmTarball(tgzPath)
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
  if (!packageJson.main || !packageJson.types || !packageJson.exports) {
    throw new Error(
      `Tarball ${pkgMeta.name} must declare main, types, and exports in package.json`,
    )
  }
  const hasDistJs = entries.some((e) => e.startsWith("package/dist/") && e.endsWith(".js"))
  const hasDistDts = entries.some((e) => e.startsWith("package/dist/") && e.endsWith(".d.ts"))
  if (!hasDistJs || !hasDistDts) {
    throw new Error(`Tarball ${pkgMeta.name} is missing compiled dist/*.js or dist/*.d.ts files`)
  }
  const leakedSource = entries.filter(
    (e) => e.startsWith("package/src/") || e.startsWith("package/tests/"),
  )
  if (leakedSource.length > 0) {
    throw new Error(
      `Tarball ${pkgMeta.name} unexpectedly includes raw src/ or tests/: ${leakedSource.slice(0, 3).join(", ")}`,
    )
  }
  for (const binName of pkgMeta.bins ?? []) {
    const binRel = packageJson.bin?.[binName]
    if (!binRel) {
      throw new Error(`Tarball ${pkgMeta.name} is missing declared bin "${binName}"`)
    }
    const normalizedBin = `package/${binRel.replace(/^\.\//, "")}`
    if (!entries.includes(normalizedBin)) {
      throw new Error(
        `Tarball ${pkgMeta.name} bin target "${normalizedBin}" not found in archive`,
      )
    }
  }
  return {
    entryCount: entries.length,
    version: packageJson.version,
    dependencies: packageJson.dependencies ?? {},
  }
}

export async function buildCoreRelease(options = {}) {
  const outDir = resolve(
    options.outDir ?? join(REPO_ROOT, ".scratch", "ms61-release", "dist"),
  )
  const offline = Boolean(options.offline)
  const writeDocs = Boolean(options.writeDocs)
  const shouldBuild = Boolean(options.build)

  if (shouldBuild) {
    runCmd("pnpm", [
      "--filter",
      "./packages/*",
      "--filter",
      "@medical-spatial/server",
      "build",
    ])
  }

  // Ensure every Core TS package has compiled dist/
  for (const pkg of CORE_NODE_PACKAGES) {
    const distDir = join(REPO_ROOT, pkg.relDir, "dist")
    if (!existsSync(distDir)) {
      throw new Error(
        `Missing compiled dist/ for ${pkg.name} (${pkg.relDir}/dist). Run "pnpm build" first or pass --build.`,
      )
    }
  }

  rmSync(outDir, { recursive: true, force: true })
  const npmOutDir = join(outDir, "npm")
  const pySdkOutDir = join(outDir, "python", "sdk")
  const pyWorkerOutDir = join(outDir, "python", "worker")
  const skillOutDir = join(outDir, "skill", "medical-spatial")
  const caseOutDir = join(outDir, "case-tools")
  const hostOutDir = join(outDir, "examples", "host-example")
  const notebookOutDir = join(outDir, "examples", "python-notebook")
  const locksOutDir = join(outDir, "locks")
  const manifestsOutDir = join(outDir, "manifests")

  for (const dir of [
    npmOutDir,
    pySdkOutDir,
    pyWorkerOutDir,
    skillOutDir,
    caseOutDir,
    hostOutDir,
    notebookOutDir,
    locksOutDir,
    manifestsOutDir,
  ]) {
    mkdirSync(dir, { recursive: true })
  }

  const releaseArtifacts = []

  // 1. Pack all 7 Core Node/TS packages via `pnpm pack`
  for (const pkg of CORE_NODE_PACKAGES) {
    const pkgDir = join(REPO_ROOT, pkg.relDir)
    const beforeFiles = new Set(readdirSync(npmOutDir))
    runCmd("pnpm", ["pack", "--pack-destination", npmOutDir], { cwd: pkgDir })
    const afterFiles = readdirSync(npmOutDir).filter((f) => !beforeFiles.has(f))
    const tgzName = afterFiles.find((f) => f.endsWith(".tgz"))
    if (!tgzName) {
      throw new Error(`pnpm pack did not emit a .tgz for ${pkg.name}`)
    }
    const tgzPath = join(npmOutDir, tgzName)
    const verified = verifyPackedNpmTarball(pkg, tgzPath)
    const digest = sha256File(tgzPath)
    releaseArtifacts.push({
      kind: "npm-tarball",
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

  // 2. Build Python SDK & Spatial Worker wheels + sdists via `uv build`
  const pyBuilds = [
    { meta: CORE_PYTHON_PACKAGES[0], dest: pySdkOutDir },
    { meta: CORE_PYTHON_PACKAGES[1], dest: pyWorkerOutDir },
  ]
  for (const pb of pyBuilds) {
    const uvArgs = [
      "build",
      "--directory",
      pb.meta.relDir,
      "--sdist",
      "--wheel",
      "--out-dir",
      pb.dest,
      "--no-config",
      ...(offline ? ["--offline"] : []),
    ]
    runCmd("uv", uvArgs)
    for (const file of readdirSync(pb.dest).sort()) {
      const fullPath = join(pb.dest, file)
      const digest = sha256File(fullPath)
      const isWheel = file.endsWith(".whl")
      const isSdist = file.endsWith(".tar.gz")
      if (!isWheel && !isSdist) continue
      releaseArtifacts.push({
        kind: isWheel ? "python-wheel" : "python-sdist",
        packageName: pb.meta.name,
        version: CORE_RELEASE_VERSION,
        scope: pb.meta.scope,
        relativePath: relative(outDir, fullPath).replaceAll("\\", "/"),
        mediaType: isWheel ? "application/zip" : "application/gzip",
        byteLength: digest.byteLength,
        sha256: digest.sha256,
      })
    }
  }

  // 3. Copy Skill Pack
  copyTreeFiltered(join(REPO_ROOT, "skills", "medical-spatial"), skillOutDir)
  for (const file of listFilesRecursive(skillOutDir)) {
    const digest = sha256File(file)
    releaseArtifacts.push({
      kind: "skill-file",
      packageName: "medical-spatial-skill",
      version: CORE_RELEASE_VERSION,
      scope: "core-skill-pack",
      relativePath: relative(outDir, file).replaceAll("\\", "/"),
      mediaType: "text/markdown",
      byteLength: digest.byteLength,
      sha256: digest.sha256,
    })
  }

  // 4. Copy Default Case Tools & Manifests (ZERO raw DICOM binaries!)
  const caseCopies = [
    {
      src: join(REPO_ROOT, "scripts", "default-case-pack.mjs"),
      dst: join(caseOutDir, "default-case-pack.mjs"),
      mediaType: "text/javascript",
    },
    {
      src: join(REPO_ROOT, "fixtures", "default-case-crlm-ct-1005", "manifest.json"),
      dst: join(caseOutDir, "default-case-crlm-ct-1005-manifest.json"),
      mediaType: "application/json",
    },
    {
      src: join(REPO_ROOT, "fixtures", "default-case-crlm-ct-1005", "LICENSE-NOTICE.md"),
      dst: join(caseOutDir, "default-case-crlm-ct-1005-LICENSE-NOTICE.md"),
      mediaType: "text/markdown",
    },
  ]
  for (const item of caseCopies) {
    copyFileSync(item.src, item.dst)
    const digest = sha256File(item.dst)
    releaseArtifacts.push({
      kind: "case-tool",
      packageName: "default-case-crlm-ct-1005",
      version: "1.0.0",
      scope: "core-case-tools",
      relativePath: relative(outDir, item.dst).replaceAll("\\", "/"),
      mediaType: item.mediaType,
      byteLength: digest.byteLength,
      sha256: digest.sha256,
    })
  }

  // 5. Copy Minimal Host Example (rewrite workspace:* to packed relative tarballs for clean standalone use)
  copyTreeFiltered(
    join(REPO_ROOT, "integrations", "host-example"),
    hostOutDir,
    new Set(["node_modules", "dist", "tests"]),
  )
  const hostPkgPath = join(hostOutDir, "package.json")
  const hostPkg = JSON.parse(readFileSync(hostPkgPath, "utf8"))
  const hostOverrides = {}
  for (const [dep, ver] of Object.entries(hostPkg.dependencies ?? {})) {
    if (ver === "workspace:*") {
      const tarball = releaseArtifacts.find(
        (a) => a.kind === "npm-tarball" && a.packageName === dep,
      )
      if (tarball) {
        const relTarball = `file:../../${tarball.relativePath}`
        hostPkg.dependencies[dep] = relTarball
        hostOverrides[dep] = relTarball
      }
    }
  }
  // Standalone host example ships src/ (not monorepo tests/); pin locked build devDependencies
  // so offline clean-directory installs resolve strictly from locked versions.
  hostPkg.devDependencies = {
    "@types/node": "24.19.5",
    typescript: "6.0.3",
    vite: "8.4.3",
  }
  writeFileSync(hostPkgPath, `${JSON.stringify(hostPkg, null, 2)}\n`, "utf8")
  const hostWorkspaceYaml = [
    "allowBuilds:",
    "  esbuild: true",
    "overrides:",
    ...Object.entries(hostOverrides)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `  '${k}': '${v}'`),
    "  '@types/node': '24.19.5'",
    "",
  ].join("\n")
  writeFileSync(join(hostOutDir, "pnpm-workspace.yaml"), hostWorkspaceYaml, "utf8")
  // Inline tsconfig.base.json into standalone host-example/tsconfig.json so `tsc --noEmit` works outside the monorepo
  const baseTsconfig = JSON.parse(
    readFileSync(join(REPO_ROOT, "tsconfig.base.json"), "utf8"),
  )
  const hostTsconfigPath = join(hostOutDir, "tsconfig.json")
  const hostTsconfig = JSON.parse(readFileSync(hostTsconfigPath, "utf8"))
  const standaloneTsconfig = {
    compilerOptions: {
      ...(baseTsconfig.compilerOptions ?? {}),
      ...(hostTsconfig.compilerOptions ?? {}),
    },
    include: ["src", "vite.config.ts"],
  }
  writeFileSync(
    hostTsconfigPath,
    `${JSON.stringify(standaloneTsconfig, null, 2)}\n`,
    "utf8",
  )

  // Copy Python Notebook Quickstart & NumPy Roundtrip examples
  const pyExampleDir = join(REPO_ROOT, "examples", "python-notebook")
  if (existsSync(pyExampleDir)) {
    copyTreeFiltered(pyExampleDir, notebookOutDir)
  }

  // 6. Copy Lockfiles & Python Project Lock Metadata (for 100% offline locked clean-dir provisioning)
  const lockCopies = [
    { src: "pnpm-lock.yaml", dst: "pnpm-lock.yaml" },
    { src: "packages/sdk-python/uv.lock", dst: "sdk-python.uv.lock" },
    { src: "packages/sdk-python/pyproject.toml", dst: "sdk-python.pyproject.toml" },
    { src: "engine/spatial/uv.lock", dst: "spatial-engine.uv.lock" },
    { src: "engine/spatial/pyproject.toml", dst: "spatial-engine.pyproject.toml" },
  ]
  for (const lc of lockCopies) {
    copyFileSync(join(REPO_ROOT, lc.src), join(locksOutDir, lc.dst))
  }

  // 7. Generate CycloneDX 1.5 SBOM, License Inventory & Compatibility Matrix
  const toolchain = detectToolchain()
  const { sbom, lockDigests } = buildCoreSbom({
    repoRoot: REPO_ROOT,
    releaseArtifacts,
  })
  const sbomCheck = validateSbomDocument(sbom)
  if (!sbomCheck.ok) {
    throw new Error(`Generated SBOM failed validation:\n- ${sbomCheck.issues.join("\n- ")}`)
  }

  const licenses = buildLicenseInventory({ sbom, repoRoot: REPO_ROOT })
  const matrix = buildCompatibilityMatrix({
    repoRoot: REPO_ROOT,
    lockDigests,
    releaseArtifacts,
    toolchain,
  })

  // Write manifests to <out>/manifests/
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

  const checksums = {
    schemaVersion: 1,
    releaseName: "medical-spatial-core",
    releaseVersion: CORE_RELEASE_VERSION,
    artifactCount: releaseArtifacts.length,
    artifacts: [...releaseArtifacts].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    ),
  }
  assertNoLocalPathOrSecretLeaks(checksums, "release-checksums.json")
  writeFileSync(
    join(manifestsOutDir, "release-checksums.json"),
    `${JSON.stringify(checksums, null, 2)}\n`,
    "utf8",
  )

  const shaLines = checksums.artifacts.map(
    (a) => `${a.sha256}  ${a.relativePath}`,
  )
  writeFileSync(
    join(manifestsOutDir, "SHA256SUMS.txt"),
    `${shaLines.join("\n")}\n`,
    "utf8",
  )

  if (writeDocs) {
    const docsReleaseDir = join(REPO_ROOT, "docs", "release", "core-v1")
    mkdirSync(docsReleaseDir, { recursive: true })
    writeFileSync(
      join(docsReleaseDir, "sbom.cdx.json"),
      `${JSON.stringify(sbom, null, 2)}\n`,
      "utf8",
    )
    writeFileSync(
      join(docsReleaseDir, "licenses.json"),
      `${JSON.stringify(licenses, null, 2)}\n`,
      "utf8",
    )
    writeFileSync(
      join(docsReleaseDir, "compatibility-matrix.json"),
      `${JSON.stringify(matrix, null, 2)}\n`,
      "utf8",
    )
  }

  return {
    outDir,
    toolchain,
    artifactCount: releaseArtifacts.length,
    sbomComponentCount: sbom.components.length,
    unknownLicenseCount: licenses.auditSummary.unknownLicenseCount,
    strongCopyleftCount: licenses.auditSummary.strongCopyleftCount,
    artifacts: checksums.artifacts,
  }
}

async function runCli() {
  const args = process.argv.slice(2)
  const outIdx = args.indexOf("--out")
  const outDir = outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : undefined
  const writeDocs = args.includes("--write-docs")
  const offline = args.includes("--offline")
  const build = args.includes("--build")

  const result = await buildCoreRelease({ outDir, writeDocs, offline, build })
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        releaseVersion: CORE_RELEASE_VERSION,
        artifactCount: result.artifactCount,
        sbomComponentCount: result.sbomComponentCount,
        unknownLicenseCount: result.unknownLicenseCount,
        strongCopyleftCount: result.strongCopyleftCount,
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
