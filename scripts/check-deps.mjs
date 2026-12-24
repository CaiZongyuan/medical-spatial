import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { builtinModules } from "node:module"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const BARE_NODE_BUILTINS = new Set([
  "sqlite",
  ...builtinModules.map((mod) => mod.replace(/^node:/, "")),
])

const WORKSPACE_ROOT_DIRS = ["packages", "apps", "integrations"]
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs"])
const SKIP_DIRS = new Set(["node_modules", "dist", ".venv", ".git", "coverage"])

const CORE_NODE_PACKAGES = new Set([
  "@medical-spatial/server",
])

const FORBIDDEN_RULES = {
  contracts: [
    /^@medical-spatial\//,
    /^hono(\/|$)/,
    /^@hono\//,
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^node:/,
  ],
  spatial: [
    /^@medical-spatial\/(?!contracts$)/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^node:/,
  ],
  imaging: [
    /^@medical-spatial\/(?!(?:contracts|spatial)$)/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^node:/,
    /^better-sqlite3$/,
  ],
  core: [
    /^@medical-spatial\/(?!(?:contracts|spatial)$)/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^better-sqlite3$/,
  ],
  sdk: [
    /^@medical-spatial\/(?!contracts$)/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^node:/,
    /^better-sqlite3$/,
  ],
  studyModules: [
    /^@medical-spatial\/(?!(?:contracts|spatial|sdk)$)/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^node:/,
    /^better-sqlite3$/,
  ],
  cli: [
    /^@medical-spatial\/(?!(?:contracts|sdk|study-modules(?:\/manifests)?)$)/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^node:sqlite$/,
    /^better-sqlite3$/,
  ],
  coreNode: [
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^@medical-spatial\/agent-sdk(\/|$)/,
    /^@medical-spatial\/agent-sdk-ui(\/|$)/,
    /^@medical-spatial\/studio$/,
    /^@medical-spatial\/imaging$/,
    /^@medical-spatial\/annotation$/,
  ],
  agentSdk: [
    /^@medical-spatial\//,
    /^hono(\/|$)/,
    /^@hono\//,
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@cornerstonejs\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^better-sqlite3$/,
    /^node:/,
  ],
  agentSdkUi: [
    /^@medical-spatial\/(?!agent-sdk(?:\/|$))/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^better-sqlite3$/,
    /^node:/,
  ],
  host: [
    /^@medical-spatial\/(?!contracts(\/|$))/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^node:sqlite$/,
    /^sqlite$/,
    /^better-sqlite3$/,
    /^@cornerstonejs\//,
    /^@earendil-works\//,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^react-dom(\/|$)/,
  ],
  hostExample: [
    /^react(\/|$)/,
    /^react-dom(\/|$)/,
    /^@ui-sdk\//,
    /^shadcn(\/|$)/,
    /^@medical-spatial\/agent-sdk(\/|$)/,
    /^@medical-spatial\/agent-sdk-ui(\/|$)/,
    /^@medical-spatial\/studio$/,
    /^@medical-spatial\/server$/,
    /^hono(\/|$)/,
    /^node:sqlite$/,
  ],
  studio: [
    /^@medical-spatial\/server$/,
    /^hono(\/|$)/,
    /^@hono\//,
    /^node:sqlite$/,
    /^better-sqlite3$/,
  ],
}

const HOST_NODE_SOURCE_FILES = new Set(["runtime.ts", "runtime-worker.ts"])
const HOST_NODE_RELATIVE_TARGETS = new Set(["runtime", "runtime-worker"])

const IMPORT_RE =
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g

function getForbiddenPatterns(pkgName) {
  if (pkgName === "@medical-spatial/contracts") return FORBIDDEN_RULES.contracts
  if (pkgName === "@medical-spatial/spatial") return FORBIDDEN_RULES.spatial
  if (pkgName === "@medical-spatial/imaging") return FORBIDDEN_RULES.imaging
  if (pkgName === "@medical-spatial/core") return FORBIDDEN_RULES.core
  if (pkgName === "@medical-spatial/sdk") return FORBIDDEN_RULES.sdk
  if (pkgName === "@medical-spatial/study-modules") return FORBIDDEN_RULES.studyModules
  if (pkgName === "@medical-spatial/cli") return FORBIDDEN_RULES.cli
  if (pkgName === "@medical-spatial/agent-sdk") return FORBIDDEN_RULES.agentSdk
  if (pkgName === "@medical-spatial/agent-sdk-ui") return FORBIDDEN_RULES.agentSdkUi
  if (pkgName === "@medical-spatial/host") return FORBIDDEN_RULES.host
  if (CORE_NODE_PACKAGES.has(pkgName)) return FORBIDDEN_RULES.coreNode
  if (pkgName === "@medical-spatial/host-example") return FORBIDDEN_RULES.hostExample
  if (pkgName === "@medical-spatial/studio") return FORBIDDEN_RULES.studio
  return []
}

function listSourceFiles(dir) {
  const results = []
  if (!existsSync(dir)) return results
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      results.push(...listSourceFiles(full))
    } else {
      const ext = entry.slice(entry.lastIndexOf("."))
      if (SOURCE_EXTENSIONS.has(ext)) {
        results.push(full)
      }
    }
  }
  return results
}

function extractImports(sourceText) {
  const specifiers = []
  let match
  IMPORT_RE.lastIndex = 0
  while ((match = IMPORT_RE.exec(sourceText)) !== null) {
    const spec = match[1] ?? match[2] ?? match[3]
    if (spec) specifiers.push(spec)
  }
  return specifiers
}

function discoverWorkspacePackages(rootDir) {
  const packages = []
  for (const group of WORKSPACE_ROOT_DIRS) {
    const groupDir = join(rootDir, group)
    if (!existsSync(groupDir)) continue
    for (const entry of readdirSync(groupDir)) {
      const pkgDir = join(groupDir, entry)
      const pkgJsonPath = join(pkgDir, "package.json")
      if (!existsSync(pkgJsonPath)) continue
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"))
      packages.push({
        name: pkgJson.name,
        dir: pkgDir,
        relDir: relative(rootDir, pkgDir).replaceAll("\\", "/"),
        pkgJson,
      })
    }
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name))
}

export function checkWorkspaceDependencies(rootDir) {
  const packages = discoverWorkspacePackages(rootDir)
  const violations = []
  const graph = {}

  for (const pkg of packages) {
    const forbidden = getForbiddenPatterns(pkg.name)
    const allDeclaredDeps = [
      ...Object.keys(pkg.pkgJson.dependencies ?? {}),
      ...Object.keys(pkg.pkgJson.peerDependencies ?? {}),
      ...Object.keys(pkg.pkgJson.optionalDependencies ?? {}),
    ].sort()

    const workspaceDeps = allDeclaredDeps.filter((dep) =>
      dep.startsWith("@medical-spatial/"),
    )

    graph[pkg.name] = {
      path: pkg.relDir,
      workspaceDependencies: workspaceDeps,
      externalDependencies: allDeclaredDeps.filter(
        (dep) => !dep.startsWith("@medical-spatial/"),
      ),
    }

    for (const dep of allDeclaredDeps) {
      for (const pattern of forbidden) {
        if (pattern.test(dep)) {
          violations.push({
            package: pkg.name,
            location: `${pkg.relDir}/package.json`,
            specifier: dep,
            reason: `Forbidden dependency "${dep}" for ${pkg.name} (matches ${pattern})`,
          })
        }
      }
    }

    const srcDir = join(pkg.dir, "src")
    const files = listSourceFiles(srcDir)
    for (const file of files) {
      const text = readFileSync(file, "utf8")
      const relFile = relative(rootDir, file).replaceAll("\\", "/")
      const relFromSrc = relative(srcDir, file).replaceAll("\\", "/")
      const isHostBrowserEntry =
        pkg.name === "@medical-spatial/host" && !HOST_NODE_SOURCE_FILES.has(relFromSrc)
      const forbidBareNodeBuiltins =
        isHostBrowserEntry || pkg.name === "@medical-spatial/study-modules"
      const fileForbidden = isHostBrowserEntry
        ? [...forbidden, /^node:/]
        : forbidden
      for (const spec of extractImports(text)) {
        if (spec.startsWith(".")) {
          const target = resolve(dirname(file), spec)
          const relToPkg = relative(pkg.dir, target)
          if (relToPkg.startsWith("..")) {
            violations.push({
              package: pkg.name,
              location: relFile,
              specifier: spec,
              reason: `Relative import "${spec}" escapes workspace package boundary`,
            })
          } else if (isHostBrowserEntry) {
            const relTargetFromSrc = relative(srcDir, target)
              .replaceAll("\\", "/")
              .replace(/\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/, "")
            if (HOST_NODE_RELATIVE_TARGETS.has(relTargetFromSrc)) {
              violations.push({
                package: pkg.name,
                location: relFile,
                specifier: spec,
                reason: `Browser entry "${relFile}" in ${pkg.name} must not import Node runtime module "${spec}"`,
              })
            }
          }
          continue
        }

        if (forbidBareNodeBuiltins && BARE_NODE_BUILTINS.has(spec.split("/")[0])) {
          violations.push({
            package: pkg.name,
            location: relFile,
            specifier: spec,
            reason: `Forbidden bare Node built-in import "${spec}" in ${pkg.name} (${relFile})`,
          })
          continue
        }

        for (const pattern of fileForbidden) {
          if (pattern.test(spec)) {
            violations.push({
              package: pkg.name,
              location: relFile,
              specifier: spec,
              reason: `Forbidden source import "${spec}" in ${pkg.name} (matches ${pattern})`,
            })
          }
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    packageCount: packages.length,
    graph,
    violations,
  }
}

function runCli() {
  const args = process.argv.slice(2)
  const jsonOutput = args.includes("--json")
  const rootFlagIndex = args.indexOf("--root")
  const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const rootDir =
    rootFlagIndex !== -1 && args[rootFlagIndex + 1]
      ? resolve(args[rootFlagIndex + 1])
      : defaultRoot

  const result = checkWorkspaceDependencies(rootDir)

  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    process.stdout.write(
      `Dependency direction check (${result.packageCount} workspace packages):\n`,
    )
    for (const [name, info] of Object.entries(result.graph)) {
      const ws =
        info.workspaceDependencies.length > 0
          ? info.workspaceDependencies.join(", ")
          : "(none)"
      process.stdout.write(`  - ${name} [${info.path}] -> workspace: ${ws}\n`)
    }
    if (result.ok) {
      process.stdout.write("OK: 0 dependency boundary violations.\n")
    } else {
      process.stderr.write(
        `FAIL: ${result.violations.length} dependency boundary violation(s):\n`,
      )
      for (const v of result.violations) {
        process.stderr.write(`  - [${v.location}] ${v.reason}\n`)
      }
    }
  }

  process.exit(result.ok ? 0 : 1)
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  runCli()
}
