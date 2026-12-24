#!/usr/bin/env node
/**
 * MS-61 (`CORE-01`) Standalone Programmable Medical Core Clean-Directory Install,
 * Dependency Graph, Upgrade Migration, Actionable Diagnostics & Second-Harness E2E Verifier.
 *
 * Runs strictly from isolated temporary directories OUTSIDE the monorepo (zero workspace hoisting,
 * ZERO Studio, ZERO Shared Agent SDK, ZERO online LLM models):
 *   Phase 1 (AC1):
 *     - Clean Server + CLI + TS SDK install from packed .tgz tarballs (verifies ZERO browser/Studio/Agent deps)
 *     - Clean Minimal Host install & standalone `vite build` from packed public .tgz tarballs
 *     - Clean Python Spatial Worker venv (`medical_spatial_engine` wheel) + Dual Python SDK venvs (base & [numpy])
 *     - SQLite schema upgrade migrations (`v1 -> latest`, `v7 -> latest`, `v9 -> latest`) via clean-installed Core
 *     - Actionable diagnostics: missing Spatial Worker (`WORKER_UNAVAILABLE`), future SQLite schema (`999` ->
 *       `UNSUPPORTED_SCHEMA_VERSION`), protocol/schema negotiation (`426`), base Python SDK missing NumPy
 *   Phase 2 (AC2):
 *     - Launches clean-installed Core Service + clean-installed Python Spatial Worker
 *     - Real clinical `CRLM-CT-1005` DICOM CT + multi-frame BINARY SEG verification (when `--case-dir` is available)
 *       including 3-way parity (Python SDK [numpy] + TS SDK + CLI) AND live headless Chromium open of the
 *       clean-built Minimal Host (`<tmp>/clean-host/dist/`)
 *     - Second-harness full lifecycle on overlapping anisotropic NIfTI case:
 *       1) Dual-language 3-way client parity (Python SDK [numpy] + TS SDK + CLI)
 *       2) External algorithm round-trip (`algorithm.read_roi_input` -> `algorithm.submit_mask_array`)
 *       3) Headless external Agent workflow via clean-installed CLI + packaged `skills/medical-spatial/SKILL.md`
 *          (authorized discovery -> claim -> run -> composite observation -> out-of-ROI guard -> bounded edit ->
 *          4-pillar verification -> submit-review -> reply -> archive -> independent human inspection & approve)
 *       4) Core Service stop & restart recovery + zero-side-effect archived Research Run replay
 *       5) Portable project handoff (`.msproj.tar` export -> 100% offline CLI verify -> import to Workspace B,
 *          verifying `approvedHead === null` & `source_approved_local_pending`)
 *       6) Full workspace backup & restore (`.msbackup.tar` backup -> 100% offline CLI verify -> quiesce ->
 *          restore to empty Workspace C, verifying exact `workspaceId`, `projectId`, `approvedHead`, idempotent
 *          receipt preservation, and strict host re-authentication)
 *
 * Usage:
 *   node scripts/verify-core-release.mjs [--release-dir <dir>] [--case-dir <tcia-crlm-dir>]
 *                                        [--out <report.json>] [--offline] [--keep-temp]
 */
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  CORE_SQLITE_SCHEMA_VERSION,
  FORBIDDEN_CORE_SERVER_PATTERNS,
  FORBIDDEN_PYTHON_SDK_BASE_MODULES,
  FORBIDDEN_PYTHON_SDK_NUMPY_MODULES,
  assertNoLocalPathOrSecretLeaks,
  auditInstalledNodeModulesTree,
  parsePnpmLockCoreProductionDeps,
} from "./core-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")

const FORBIDDEN_MINIMAL_HOST_PATTERNS = Object.freeze([
  /^react$/,
  /^react-dom$/,
  /^@ui-sdk\//,
  /^shadcn$/,
  /^@medical-spatial\/studio$/,
  /^@medical-spatial\/server$/,
  /^@medical-spatial\/agent-sdk$/,
  /^@medical-spatial\/agent-sdk-ui$/,
  /^@earendil-works\//,
  /^hono$/,
  /^@hono\//,
  /^openai$/,
  /^@anthropic-ai\//,
  /^@google\/genai$/,
])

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
    timeout: options.timeoutMs ?? 240_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (res.error) {
    throw new Error(
      `Command "${cmd} ${args.join(" ")}" failed to spawn: ${res.error.message}`,
    )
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

function venvPythonPath(venvDir) {
  return process.platform === "win32"
    ? join(venvDir, "Scripts", "python.exe")
    : join(venvDir, "bin", "python")
}

function toFileSpec(absPath) {
  return `file:${absPath.replaceAll("\\", "/")}`
}

function copyTree(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true })
  for (const entry of readdirSync(srcDir)) {
    if (entry === "node_modules" || entry === "dist") continue
    const src = join(srcDir, entry)
    const dst = join(dstDir, entry)
    if (statSync(src).isDirectory()) copyTree(src, dst)
    else copyFileSync(src, dst)
  }
}

function findSingleFile(dir, predicate, label) {
  const match = readdirSync(dir).find(predicate)
  if (!match) {
    throw new Error(`Expected ${label} in ${dir}, found: ${readdirSync(dir).join(", ")}`)
  }
  return join(dir, match)
}

function writeCleanServerProject(cleanServerDir, tarballs) {
  mkdirSync(cleanServerDir, { recursive: true })
  const serverPkgNames = [
    "@medical-spatial/contracts",
    "@medical-spatial/spatial",
    "@medical-spatial/core",
    "@medical-spatial/sdk",
    "@medical-spatial/study-modules",
    "@medical-spatial/cli",
    "@medical-spatial/server",
  ]
  const deps = {}
  for (const name of serverPkgNames) {
    deps[name] = toFileSpec(tarballs[name])
  }
  writeFileSync(
    join(cleanServerDir, "package.json"),
    `${JSON.stringify(
      {
        name: "ms61-clean-core-server",
        private: true,
        type: "module",
        dependencies: deps,
      },
      null,
      2,
    )}\n`,
    "utf8",
  )
  const wsYaml = [
    "overrides:",
    ...Object.entries(deps).map(([k, v]) => `  '${k}': '${v}'`),
    "minimumReleaseAgeExclude:",
    "  - '@hono/node-server@2.1.13'",
    "",
  ].join("\n")
  writeFileSync(join(cleanServerDir, "pnpm-workspace.yaml"), wsYaml, "utf8")
}

function writeCleanHostProject(cleanHostDir, releaseDir, tarballs, lockedNpmDeps) {
  copyTree(join(releaseDir, "examples", "host-example"), cleanHostDir)
  const hostPkgPath = join(cleanHostDir, "package.json")
  const hostPkg = JSON.parse(readFileSync(hostPkgPath, "utf8"))
  const overrides = {}
  for (const dep of [
    "@medical-spatial/contracts",
    "@medical-spatial/spatial",
    "@medical-spatial/sdk",
    "@medical-spatial/imaging",
  ]) {
    if (hostPkg.dependencies?.[dep]) {
      const spec = toFileSpec(tarballs[dep])
      hostPkg.dependencies[dep] = spec
      overrides[dep] = spec
    }
  }
  // Pin single-version locked transitive deps from pnpm-lock.yaml so offline resolution matches lockfile 100%
  const versionCounts = new Map()
  for (const p of [...lockedNpmDeps.serverGraph.packages, ...lockedNpmDeps.browserGraph.packages]) {
    if (!versionCounts.has(p.name)) versionCounts.set(p.name, new Set())
    versionCounts.get(p.name).add(p.version)
  }
  for (const [pkgName, verSet] of versionCounts.entries()) {
    if (verSet.size === 1 && !overrides[pkgName]) {
      overrides[pkgName] = [...verSet][0]
    }
  }
  overrides["@types/node"] = "24.19.5"
  writeFileSync(hostPkgPath, `${JSON.stringify(hostPkg, null, 2)}\n`, "utf8")
  const wsYaml = [
    "allowBuilds:",
    "  esbuild: true",
    "overrides:",
    ...Object.entries(overrides)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `  '${k}': '${v}'`),
    "",
  ].join("\n")
  writeFileSync(join(cleanHostDir, "pnpm-workspace.yaml"), wsYaml, "utf8")
}

function buildDiagnosticsAndMigrationProbeScript() {
  return `
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { CoreStoreError, WorkspaceStore } from "@medical-spatial/core"
import { createServerRuntime } from "@medical-spatial/server"

const baseTmp = mkdtempSync(join(tmpdir(), "ms61-diag-"))
const out = {
  migrations: {},
  diagnostics: {},
}

try {
  // 1. Upgrade migration checks: v1 -> latest, v7 -> latest, v9 -> latest
  const expectedSchemaVer = ${CORE_SQLITE_SCHEMA_VERSION}
  for (const startVer of [1, 7, 9]) {
    const dir = join(baseTmp, "ws-v" + startVer)
    const oldStore = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-upgrade-v" + startVer,
      targetSchemaVersion: startVer,
    })
    const beforeVer = oldStore.getWorkspaceInfo().sqlite.schemaUserVersion
    oldStore.ensureProject("proj-legacy", "Legacy Project v" + startVer)
    oldStore.close()

    const upgradedStore = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-upgrade-v" + startVer,
    })
    const afterVer = upgradedStore.getWorkspaceInfo().sqlite.schemaUserVersion
    const verify = upgradedStore.verifyWorkspace()
    const proj = upgradedStore.getProject("proj-legacy")
    upgradedStore.close()

    if (beforeVer !== startVer || afterVer !== expectedSchemaVer || !verify.ok || !proj) {
      throw new Error("Upgrade migration failed for v" + startVer + " (got v" + afterVer + ", expected v" + expectedSchemaVer + ")")
    }
    out.migrations["v" + startVer + "_to_v" + expectedSchemaVer] = {
      beforeSchemaVersion: beforeVer,
      afterSchemaVersion: afterVer,
      verifyOk: verify.ok,
      legacyProjectPreserved: proj.projectId === "proj-legacy",
    }
  }

  // 2. Actionable diagnostic: future SQLite schema version 999
  const futureDir = join(baseTmp, "ws-v999")
  const initStore = WorkspaceStore.open({ workspaceDir: futureDir, workspaceId: "ws-v999" })
  initStore.close()
  const rawDb = new DatabaseSync(join(futureDir, "core.sqlite"))
  rawDb.exec("PRAGMA user_version = 999;")
  rawDb.close()
  let futureErr = null
  try {
    WorkspaceStore.open({ workspaceDir: futureDir, workspaceId: "ws-v999" })
  } catch (err) {
    futureErr = err
  }
  if (!(futureErr instanceof CoreStoreError) || futureErr.code !== "UNSUPPORTED_SCHEMA_VERSION") {
    throw new Error("Expected UNSUPPORTED_SCHEMA_VERSION for schema v999")
  }
  out.diagnostics.futureSqliteSchema = {
    code: futureErr.code,
    databaseSchemaVersion: futureErr.details?.databaseSchemaVersion ?? null,
    supportedSchemaVersion: futureErr.details?.supportedSchemaVersion ?? null,
    hasActionableSuggestion: Array.isArray(futureErr.suggestions) && futureErr.suggestions.length > 0,
    message: futureErr.message,
  }

  // 3. Actionable diagnostics: missing Python Spatial Worker + protocol/schema version mismatch
  const runtime = createServerRuntime({
    persistentWorker: false,
    workerOptions: {
      commandSpec: {
        command: "nonexistent-medical-spatial-worker-binary-ms61",
        args: [],
      },
      probeTimeoutMs: 2500,
    },
  })
  try {
    const healthRes = await runtime.app.request("http://127.0.0.1/v1/health")
    const healthJson = await healthRes.json()
    if (
      healthJson.data?.status !== "degraded" ||
      healthJson.data?.worker?.status !== "degraded" ||
      healthJson.data?.worker?.degradedReason?.code !== "WORKER_UNAVAILABLE"
    ) {
      throw new Error("Expected WORKER_UNAVAILABLE diagnostic: " + JSON.stringify(healthJson))
    }
    out.diagnostics.missingWorker = {
      httpStatus: healthRes.status,
      overallStatus: healthJson.data.status,
      workerStatus: healthJson.data.worker.status,
      degradedCode: healthJson.data.worker.degradedReason.code,
      message: healthJson.data.worker.degradedReason.message,
    }

    const protoRes = await runtime.app.request("http://127.0.0.1/v1/health", {
      headers: { "X-MS-Protocol-Version": "99" },
    })
    const protoJson = await protoRes.json()
    if (protoRes.status !== 426 || protoJson.error?.code !== "SERVICE_PROTOCOL_INCOMPATIBLE") {
      throw new Error("Expected HTTP 426 SERVICE_PROTOCOL_INCOMPATIBLE")
    }
    out.diagnostics.protocolMismatch = {
      httpStatus: protoRes.status,
      code: protoJson.error.code,
      supportedProtocolVersion: protoJson.error.details?.supportedProtocolVersion ?? null,
      hasActionableSuggestion: Array.isArray(protoJson.error.suggestions) && protoJson.error.suggestions.length > 0,
    }

    const schemaRes = await runtime.app.request("http://127.0.0.1/v1/health", {
      headers: { "X-MS-Schema-Version": "99" },
    })
    const schemaJson = await schemaRes.json()
    if (schemaRes.status !== 426 || schemaJson.error?.code !== "UNSUPPORTED_SCHEMA_VERSION") {
      throw new Error("Expected HTTP 426 UNSUPPORTED_SCHEMA_VERSION")
    }
    out.diagnostics.schemaMismatch = {
      httpStatus: schemaRes.status,
      code: schemaJson.error.code,
      supportedSchemaVersion: schemaJson.error.details?.supportedSchemaVersion ?? null,
      hasActionableSuggestion: Array.isArray(schemaJson.error.suggestions) && schemaJson.error.suggestions.length > 0,
    }
  } finally {
    await runtime.close()
  }

  process.stdout.write(JSON.stringify(out, null, 2) + "\\n")
} finally {
  try {
    rmSync(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // ignore transient Windows SQLite handle release delay in temp cleanup
  }
}
`
}

function buildPythonSecondHarnessScript() {
  return `
import json
import sys
import medical_spatial

# Confirm lazy NumPy import before any explicit array helper
numpy_loaded_at_import = "numpy" in sys.modules
forbidden = [m for m in ("vtk", "vtkmodules", "SimpleITK", "scipy", "pydicom", "zstandard") if m in sys.modules]
assert not forbidden, f"Forbidden heavy modules loaded at import: {forbidden}"

cfg = json.loads(sys.argv[1])
client = medical_spatial.MedicalSpatialClient(
    base_url=cfg["baseUrl"],
    token=cfg["token"],
    workspace_id=cfg["workspaceId"],
)

result = {
    "sdkVersion": medical_spatial.__version__,
    "numpyLoadedAtImport": numpy_loaded_at_import,
}

# 1. Inspect CRLM-CT-1005 clinical case if provided
if cfg.get("crlmProjectId"):
    crlm_proj = client.projects.open(cfg["crlmProjectId"])
    vol_res = crlm_proj.spatial.volume(
        cfg["crlmSegRef"],
        idempotency_key="py-ms61-crlm-vol",
        wait=True,
    )
    crlm_seg = crlm_proj.segmentations.inspect(cfg["crlmSegRef"])
    by_label = {s["label"]: s for s in crlm_seg["segments"]}
    vol_by_id = {s["segmentId"]: s for s in vol_res["segments"]}
    tumor_seg = by_label["Tumor_1"]
    liver_seg = by_label["Liver"]
    result["crlmParity"] = {
        "tumorSegmentId": tumor_seg["segmentId"],
        "tumorVoxelCount": vol_by_id[tumor_seg["segmentId"]]["voxelCount"],
        "tumorVolumeMl": vol_by_id[tumor_seg["segmentId"]]["volumeMl"],
        "tumorLogicalMaskSha256": tumor_seg["logicalMaskSha256"],
        "liverVoxelCount": vol_by_id[liver_seg["segmentId"]]["voxelCount"],
        "liverLogicalMaskSha256": liver_seg["logicalMaskSha256"],
    }

# 2. Second-harness anisotropic overlapping case: volume parity + external algorithm [numpy] round-trip
proj = client.projects.open(cfg["harnessProjectId"])
h_vol = proj.spatial.volume(
    cfg["harnessSegRef"],
    idempotency_key="py-ms61-harness-vol",
    wait=True,
)
h_seg = proj.segmentations.inspect(cfg["harnessSegRef"])
h_by_id = {s["segmentId"]: s for s in h_seg["segments"]}
h_vol_by_id = {s["segmentId"]: s for s in h_vol["segments"]}

result["harnessParity"] = {
    "voxelVolumeMm3": h_vol["voxelVolumeMm3"],
    "liverVoxelCount": h_vol_by_id["seg-liver"]["voxelCount"],
    "liverVolumeMm3": h_vol_by_id["seg-liver"]["volumeMm3"],
    "liverLogicalMaskSha256": h_by_id["seg-liver"]["logicalMaskSha256"],
    "tumorVoxelCount": h_vol_by_id["seg-tumor"]["voxelCount"],
    "tumorVolumeMm3": h_vol_by_id["seg-tumor"]["volumeMm3"],
    "tumorLogicalMaskSha256": h_by_id["seg-tumor"]["logicalMaskSha256"],
}

# Read authorized ROI via algorithm.read_roi_arrays (triggers lazy NumPy import!)
roi_ijk = cfg["algRoiIjk"]
bundle = proj.algorithm.read_roi_arrays(
    cfg["harnessVolRef"],
    roi_ijk=roi_ijk,
    source_segmentation=cfg["harnessSegRef"],
    segment_id="seg-tumor",
    mask_encoding="u8-base64",
)
np = medical_spatial.require_numpy()
mask_arr = bundle.mask.copy_array()
before_count = int(np.count_nonzero(mask_arr))

# Add 3 controlled voxels strictly inside ROI (overlapping seg-liver region!)
added = 0
for lz in range(mask_arr.shape[0]):
    for ly in range(mask_arr.shape[1]):
        for lx in range(mask_arr.shape[2]):
            if mask_arr[lz, ly, lx] == 0 and added < 3:
                mask_arr[lz, ly, lx] = 1
                added += 1
assert added == 3, f"Expected 3 added voxels, got {added}"

# Create draft for external algorithm submission and submit via algorithm.submit_mask_array
draft = proj.drafts.create(
    cfg["harnessSegRef"],
    idempotency_key="py-ms61-alg-draft",
)
upload_ref = proj.algorithm.upload_mask_array(
    mask_arr,
    file_name="ms61_refined_roi.bin",
    mask_format="raw-u8",
    expected_roi_dimensions_xyz=bundle.mask.dimensions_xyz,
)
submitted = proj.algorithm.submit_mask_array(
    mask_arr,
    result_type="local-mask-draft",
    target_grid=bundle.source_grid,
    target_segment_id="seg-tumor",
    offset_ijk=bundle.offset_xyz,
    draft_id=draft["draft"]["draftId"],
    expected_head=draft["head"],
    authorized_roi_ijk=roi_ijk,
    declared_algorithm={
        "algorithmName": "ms61-clean-python-sdk-refiner",
        "algorithmVersion": "1.0.0",
        "environment": "python-3.12-numpy-2",
        "parameters": {"mode": "controlled-3voxel-roi-refinement"},
    },
    declared_inputs={
        "sourceVolume": bundle.source_volume.to_dict(),
        "sourceVolumeDigestSha256": bundle.source_volume_digest_sha256,
        "sourceSegmentation": bundle.mask.segmentation.to_dict(),
        "sourceSegmentationContentDigestSha256": bundle.mask.source_segmentation_content_digest_sha256,
        "sourceSegmentLogicalMaskSha256": bundle.mask.source_segment_logical_mask_sha256,
        "verifiedInputDigestSha256": bundle.verified_input_digest_sha256,
    },
    upload=upload_ref,
    idempotency_key="py-ms61-alg-submit",
    wait=True,
)
after_ref = submitted["publishedArtifact"]
after_seg = proj.segmentations.inspect(after_ref)
after_by_id = {s["segmentId"]: s for s in after_seg["segments"]}

forbidden_after = [m for m in ("vtk", "vtkmodules", "SimpleITK", "scipy", "pydicom", "zstandard") if m in sys.modules]
assert not forbidden_after, f"Forbidden modules loaded after NumPy roundtrip: {forbidden_after}"

result["algorithmRoundtrip"] = {
    "numpyLoadedAfterExplicitRead": "numpy" in sys.modules,
    "loadedForbiddenHeavyModules": forbidden_after,
    "roiShapeZYX": list(mask_arr.shape),
    "roiBeforeVoxels": before_count,
    "roiAfterVoxels": int(np.count_nonzero(mask_arr)),
    "addedVoxels": added,
    "draftId": draft["draft"]["draftId"],
    "publishedArtifact": f"{after_ref['id']}@{after_ref['revision']}",
    "tumorAfterVoxels": after_by_id["seg-tumor"].get("voxelCount", after_by_id["seg-tumor"].get("nonEmptyVoxelCount")),
    "tumorAfterLogicalMaskSha256": after_by_id["seg-tumor"]["logicalMaskSha256"],
    "liverUntouched": after_by_id["seg-liver"]["logicalMaskSha256"] == h_by_id["seg-liver"]["logicalMaskSha256"],
    "provenanceAlgorithmName": submitted["externalAlgorithmProvenance"]["callerDeclared"]["algorithmName"],
    "outOfRoiChangedVoxelCount": submitted["externalAlgorithmProvenance"]["coreMeasured"]["outOfRoiChangedVoxelCount"],
}

client.close()
print(json.dumps(result))
`
}

function buildSecondHarnessNodeScript() {
  return `
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { extname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { SERVICE_PERMISSIONS } from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import { ensureWorkspaceService } from "@medical-spatial/server/service-manager"

const execFileAsync = promisify(execFile)
const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"))
const CLI_ENTRY = cfg.cliEntry

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.HTTP_PROXY
  delete env.HTTPS_PROXY
  delete env.http_proxy
  delete env.https_proxy
  return env
}

async function runCli(args, envOverrides = {}) {
  const finalArgs = args.includes("--json") ? args : [...args, "--json"]
  let stdout = ""
  let stderr = ""
  let exitCode = 0
  let execErr = null
  try {
    const res = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, ...finalArgs],
      {
        cwd: cfg.cleanServerDir,
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
        env: cleanEnv(envOverrides),
      },
    )
    stdout = res.stdout ?? ""
    stderr = res.stderr ?? ""
  } catch (err) {
    stdout = err.stdout ?? ""
    stderr = err.stderr ?? ""
    exitCode = typeof err.code === "number" ? err.code : 1
    execErr = err.message ?? String(err)
  }
  let json = null
  try {
    json = JSON.parse(stdout)
  } catch {
    json = null
  }
  return { exitCode, stdout, stderr, json, execErr }
}

function writeSyntheticNifti1({
  filePath,
  dimsXYZ,
  datatypeCode,
  sformRasRow0,
  sformRasRow1,
  sformRasRow2,
  dataBytes,
}) {
  const [nx, ny, nz] = dimsXYZ
  const hdr = new ArrayBuffer(352)
  const dv = new DataView(hdr)
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, datatypeCode, true)
  dv.setInt16(72, datatypeCode === 2 ? 8 : 16, true)
  dv.setFloat32(76, 1.0, true)
  dv.setFloat32(80, Math.hypot(sformRasRow0[0], sformRasRow1[0], sformRasRow2[0]), true)
  dv.setFloat32(84, Math.hypot(sformRasRow0[1], sformRasRow1[1], sformRasRow2[1]), true)
  dv.setFloat32(88, Math.hypot(sformRasRow0[2], sformRasRow1[2], sformRasRow2[2]), true)
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, 1.0, true)
  dv.setFloat32(116, 0.0, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, sformRasRow0[i], true)
    dv.setFloat32(296 + i * 4, sformRasRow1[i], true)
    dv.setFloat32(312 + i * 4, sformRasRow2[i], true)
  }
  new Uint8Array(hdr, 344, 4).set(new TextEncoder().encode("n+1\\0"))
  const out = new Uint8Array(352 + dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(dataBytes, 352)
  writeFileSync(filePath, out)
}

function voxelToLps(m, x, y, z) {
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ]
}

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wasm": "application/wasm",
}

function startStaticServer(rootDir) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0]
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\\/+/, "")
      const full = resolve(rootDir, rel)
      if (!full.startsWith(resolve(rootDir))) {
        res.statusCode = 403
        res.end("Forbidden")
        return
      }
      try {
        const bytes = readFileSync(full)
        res.setHeader("Content-Type", MIME_MAP[extname(full)] || "application/octet-stream")
        res.end(bytes)
      } catch {
        res.statusCode = 404
        res.end("Not found")
      }
    })
    server.on("error", rejectStart)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolveStart({
        origin: "http://127.0.0.1:" + addr.port,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

const workTmp = mkdtempSync(join(tmpdir(), "ms61-e2e-"))
const wsADir = join(workTmp, "ws-a")
const wsBDir = join(workTmp, "ws-b")
const wsCRootDir = join(workTmp, "restore-roots")
const wsCDir = join(wsCRootDir, "ws-c")
const wsAdminDir = join(workTmp, "ws-restore-admin")
const dataDir = join(workTmp, "data")
const bundleDir = join(workTmp, "bundles")
mkdirSync(wsADir, { recursive: true })
mkdirSync(wsBDir, { recursive: true })
mkdirSync(wsCDir, { recursive: true })
mkdirSync(wsAdminDir, { recursive: true })
mkdirSync(dataDir, { recursive: true })
mkdirSync(bundleDir, { recursive: true })

const workerCmdSpec = {
  command: cfg.workerPython,
  args: ["-m", "medical_spatial_engine.worker"],
}

let svcA = null
let svcB = null
let svcRestore = null
let svcC = null
let staticHost = null

try {
  // Seed anisotropic overlapping NIfTI CT + 2-segment mask (Liver + Tumor_1 with known perturbation on z=8)
  const NX = 24, NY = 20, NZ = 16, TARGET_Z = 8
  const AGENT_ROI = [13, 18, 8, 13, 8, 9]
  const ALG_ROI = [4, 10, 4, 10, 5, 9]
  const ctBuf = new ArrayBuffer(NX * NY * NZ * 2)
  const ctI16 = new Int16Array(ctBuf)
  ctI16.fill(-150)
  const labelMask = new Uint8Array(NX * NY * NZ)

  for (let z = 5; z < 11; z += 1) {
    for (let y = 4; y < 12; y += 1) {
      for (let x = 4; x < 12; x += 1) {
        const idx = x + NX * (y + NY * z)
        ctI16[idx] = 60
        labelMask[idx] = 1
      }
    }
  }
  for (let z = 7; z < 10; z += 1) {
    for (let y = 8; y < 13; y += 1) {
      for (let x = 13; x < 18; x += 1) {
        const idx = x + NX * (y + NY * z)
        ctI16[idx] = 260
        const dropped = z === TARGET_Z && x >= 15 && x < 18 && y >= 10 && y < 13
        if (!dropped) labelMask[idx] = 2
      }
    }
  }

  const sform = {
    sformRasRow0: [-0.8, 0, 0, 80],
    sformRasRow1: [0, -0.9, 0, 70],
    sformRasRow2: [0, 0, 2.0, -160],
  }
  const ctPath = join(dataDir, "harness-ct.nii")
  const segPath = join(dataDir, "harness-seg.nii")
  writeSyntheticNifti1({ filePath: ctPath, dimsXYZ: [NX, NY, NZ], datatypeCode: 4, ...sform, dataBytes: new Uint8Array(ctBuf) })
  writeSyntheticNifti1({ filePath: segPath, dimsXYZ: [NX, NY, NZ], datatypeCode: 2, ...sform, dataBytes: labelMask })

  const allowedImportRoots = [dataDir]
  if (cfg.crlmCaseDir) allowedImportRoots.push(cfg.crlmCaseDir)

  const workspaceIdA = "ws-ms61-clean-a"
  const adminPrincipalA = {
    actorId: "clinician-admin-ms61",
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: [workspaceIdA],
    allowedProjects: ["*"],
    permissions: Object.values(SERVICE_PERMISSIONS),
  }

  svcA = await ensureWorkspaceService({
    workspaceDir: wsADir,
    workspaceId: workspaceIdA,
    hostName: "ms61-clean-host-a",
    mode: "standalone",
    port: 0,
    persistentWorker: true,
    workerOptions: { commandSpec: workerCmdSpec },
    allowedImportRoots,
    initialCredentials: [{ principal: adminPrincipalA }],
  })
  const adminTokenA = svcA.issuedCredentials[0].token
  const sdkA = createClient({ baseUrl: svcA.baseUrl, token: adminTokenA, workspaceId: workspaceIdA })
  const adminCliEnvA = {
    MS_SERVICE_URL: svcA.baseUrl,
    MS_TOKEN: adminTokenA,
    MS_WORKSPACE_ID: workspaceIdA,
  }

  const healthA = await sdkA.health()
  if (healthA.data.status !== "ok" || healthA.data.worker.status !== "ok") {
    throw new Error("Clean-installed Core Service health not ok: " + JSON.stringify(healthA))
  }

  // Optional real clinical CRLM-CT-1005 import + 3-way parity + Clean Minimal Host live browser verification
  let crlmSection = null
  let crlmProjectId = null
  let crlmSegRef = null
  let crlmSegId = null
  let crlmVolRef = null
  if (cfg.crlmCaseDir) {
    crlmProjectId = "proj-crlm-1005"
    await sdkA.projects.create({
      projectId: crlmProjectId,
      name: "CRLM-CT-1005 Default Clinical Case",
      idempotencyKey: "ms61-proj-crlm",
    })
    const crlmProj = sdkA.projects.open(crlmProjectId)
    const ctImp = await crlmProj.studies.importFromDirectory({
      directoryPath: join(cfg.crlmCaseDir, "ct"),
      name: "CRLM-CT-1005 CT",
      studyArtifactId: "study-crlm-1005",
      volumeArtifactId: "vol-crlm-1005",
      idempotencyKey: "ms61-imp-crlm-ct",
    })
    const segImp = await crlmProj.segmentations.importFromDirectory({
      volume: ctImp.volume,
      path: join(cfg.crlmCaseDir, "seg"),
      name: "CRLM-CT-1005 SEG",
      segmentationArtifactId: "seg-crlm-1005",
      idempotencyKey: "ms61-imp-crlm-seg",
    })
    crlmVolRef = ctImp.volume
    crlmSegId = segImp.segmentation.id
    crlmSegRef = segImp.segmentation.id + "@" + segImp.segmentation.revision

    const tsVol = await crlmProj.computeVolume({
      segmentation: segImp.segmentation,
      idempotencyKey: "ms61-ts-crlm-vol",
    })
    const tsSegInspect = await crlmProj.segmentations.inspect(segImp.segmentation.id, segImp.segmentation.revision)
    const tsTumorSeg = tsSegInspect.segments.find((s) => s.label === "Tumor_1")
    const tsLiverSeg = tsSegInspect.segments.find((s) => s.label === "Liver")
    const tsTumorVol = tsVol.output.segments.find((s) => s.segmentId === tsTumorSeg.segmentId)
    const tsLiverVol = tsVol.output.segments.find((s) => s.segmentId === tsLiverSeg.segmentId)

    const cliCrlmVol = await runCli(
      ["spatial", "volume", "--segmentation", crlmSegRef, "--idempotency-key", "ms61-cli-crlm-vol"],
      { ...adminCliEnvA, MS_PROJECT_ID: crlmProjectId },
    )
    if (cliCrlmVol.exitCode !== 0) throw new Error("CLI CRLM volume failed: " + cliCrlmVol.stdout + " " + cliCrlmVol.stderr)
    const cliCrlmSegments = cliCrlmVol.json.data?.result?.segments ?? cliCrlmVol.json.data?.segments ?? []
    const cliTumorVol = cliCrlmSegments.find((s) => s.segmentId === tsTumorSeg.segmentId)

    // Serve clean-built minimal host dist/ and open in headless Chromium against clean-installed Core!
    let minimalHostLive = null
    if (cfg.playwrightModulePath) {
      staticHost = await startStaticServer(cfg.cleanHostDistDir)
      const browserCred = svcA.authManager.issueCredential({
        principal: {
          actorId: "minimal-host-browser-ms61",
          actorType: "human",
          principalKind: "browser",
          origin: staticHost.origin,
          allowedWorkspaces: [workspaceIdA],
          allowedProjects: [crlmProjectId],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.PROJECT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ASSET_READ,
            SERVICE_PERMISSIONS.EVENTS_READ,
            SERVICE_PERMISSIONS.HOSTS_MANAGE,
          ],
        },
      })
      const pw = await import(cfg.playwrightModulePath)
      const browser = await pw.chromium.launch({
        headless: true,
        args: ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"],
      })
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
        const consoleErrors = []
        const pageErrors = []
        const loadedUrls = []
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text())
        })
        page.on("pageerror", (err) => pageErrors.push(String(err)))
        page.on("response", (resp) => loadedUrls.push(resp.url()))

        const hostUrl =
          staticHost.origin +
          "/?mode=core" +
          "&baseUrl=" + encodeURIComponent(svcA.baseUrl) +
          "&workspaceId=" + encodeURIComponent(workspaceIdA) +
          "&projectId=" + encodeURIComponent(crlmProjectId) +
          "&volumeRef=" + encodeURIComponent(ctImp.volume.id + "@" + ctImp.volume.revision) +
          "&segRef=" + encodeURIComponent(crlmSegRef) +
          "&landmark=124,167,87" +
          "&sessionToken=" + encodeURIComponent(browserCred.token)

        await page.goto(hostUrl, { waitUntil: "domcontentloaded", timeout: 30_000 })
        await page.waitForFunction(
          () => {
            const st = window.__MS_HOST_CORE__?.getState?.()
            return st && st.status === "ready" && st.slice && st.activeMasks?.length === 5
          },
          { timeout: 30_000 },
        )
        const hostState = await page.evaluate(() => window.__MS_HOST_CORE__.getState())
        const hostTumor = hostState.activeMasks.find((m) => m.label === "Tumor_1")
        const consoleErrorsBeforeProbe = [...consoleErrors]
        const roProbe = await page.evaluate(() => window.__MS_HOST_CORE__.probeReadOnlyMutation())
        await page.evaluate(() => window.__MS_HOST_CORE__.unmount())
        const afterUnmount = await page.evaluate(() => window.__MS_HOST_CORE__.getState())

        const landmarkHu = hostState.landmarkReadout?.hu ?? null
        const studioLoaded = loadedUrls.some((u) => /studio|react/i.test(u))
        if (
          hostTumor?.logicalMaskSha256 !== tsTumorSeg.logicalMaskSha256 ||
          landmarkHu !== 77 ||
          consoleErrorsBeforeProbe.length > 0 ||
          pageErrors.length > 0 ||
          studioLoaded
        ) {
          throw new Error("Minimal host live check failed: " + JSON.stringify({
            hostTumor, landmarkHu, consoleErrorsBeforeProbe, pageErrors, studioLoaded
          }))
        }
        minimalHostLive = {
          status: hostState.status,
          sliceIndex: hostState.slice.sliceIndex,
          httpStatus: hostState.slice.httpStatus,
          landmarkVoxel: hostState.landmarkVoxel,
          landmarkHu,
          maskCount: hostState.activeMasks.length,
          tumorLogicalMaskSha256: hostTumor.logicalMaskSha256,
          tumorMatchesCoreDigest: hostTumor.logicalMaskSha256 === tsTumorSeg.logicalMaskSha256,
          readOnlyWriteRejectedCode: roProbe?.code ?? null,
          unmountedCleanly: afterUnmount === null,
          consoleErrorCount: consoleErrorsBeforeProbe.length,
          pageErrorCount: pageErrors.length,
          studioAssetsLoaded: studioLoaded,
        }
      } finally {
        await browser.close()
        await staticHost.close()
        staticHost = null
      }
    }

    crlmSection = {
      volumeRef: ctImp.volume.id + "@" + ctImp.volume.revision,
      segmentationRef: crlmSegRef,
      segmentCount: tsSegInspect.segments.length,
      tsTumorVoxels: tsTumorVol.voxelCount,
      tsTumorVolumeMl: tsTumorVol.volumeMl,
      cliTumorVoxels: cliTumorVol.voxelCount,
      tsLiverVoxels: tsLiverVol.voxelCount,
      tumorLogicalMaskSha256: tsTumorSeg.logicalMaskSha256,
      liverLogicalMaskSha256: tsLiverSeg.logicalMaskSha256,
      minimalHostLive,
    }
  }

  // Case 2: Second-Harness Anisotropic Overlapping NIfTI Project
  const harnessProjId = "proj-ms61-harness"
  await sdkA.projects.create({
    projectId: harnessProjId,
    name: "MS-61 Second Harness Core E2E",
    idempotencyKey: "ms61-proj-harness",
  })
  const hProj = sdkA.projects.open(harnessProjId)
  const hCt = await hProj.nifti.importVolume({
    source: { kind: "path", path: ctPath },
    name: "Harness CT",
    volumeArtifactId: "vol-harness",
    intensityUnit: "HU",
    idempotencyKey: "ms61-imp-h-ct",
  })
  const hSeg = await hProj.nifti.importMask({
    referenceVolume: hCt.volume,
    source: { kind: "path", path: segPath },
    name: "Harness Multi-Segment Mask",
    segmentationArtifactId: "seg-harness",
    segments: [
      { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
      { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 2 },
    ],
    idempotencyKey: "ms61-imp-h-seg",
  })

  const tsHarnessVol = await hProj.computeVolume({
    segmentation: hSeg.segmentation,
    idempotencyKey: "ms61-ts-h-vol",
  })
  const tsHarnessInspect = await hProj.segmentations.inspect(hSeg.segmentation.id, 1)
  const cliHarnessVol = await runCli(
    ["spatial", "volume", "--segmentation", "seg-harness@1", "--idempotency-key", "ms61-cli-h-vol"],
    { ...adminCliEnvA, MS_PROJECT_ID: harnessProjId },
  )
  if (cliHarnessVol.exitCode !== 0) throw new Error("CLI harness volume failed: " + cliHarnessVol.stdout + " " + cliHarnessVol.stderr)

  // Run clean-installed Python SDK [numpy] subprocess for 3-way parity + External Algorithm Round-Trip!
  const pyCred = svcA.authManager.issueCredential({
    principal: {
      actorId: "python-sdk-harness-ms61",
      actorType: "human",
      principalKind: "cli",
      allowedWorkspaces: [workspaceIdA],
      allowedProjects: crlmProjectId ? [crlmProjectId, harnessProjId] : [harnessProjId],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.PROJECT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.ASSET_READ,
        SERVICE_PERMISSIONS.EVENTS_READ,
      ],
    },
  })
  const pyPayload = {
    baseUrl: svcA.baseUrl,
    token: pyCred.token,
    workspaceId: workspaceIdA,
    crlmProjectId,
    crlmSegId,
    crlmSegRef,
    harnessProjectId: harnessProjId,
    harnessVolRef: "vol-harness@1",
    harnessSegId: "seg-harness",
    harnessSegRef: "seg-harness@1",
    algRoiIjk: ALG_ROI,
  }
  const pyRun = await execFileAsync(
    cfg.sdkNumpyPython,
    [cfg.pyHarnessScript, JSON.stringify(pyPayload)],
    { env: cleanEnv(), timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  )
  const pyOut = JSON.parse(pyRun.stdout)

  // Verify 3-way bit-exact parity across Python SDK + TS SDK + CLI
  const tsTumorBase = tsHarnessVol.output.segments.find((s) => s.segmentId === "seg-tumor")
  const cliHarnessSegments = cliHarnessVol.json.data?.result?.segments ?? cliHarnessVol.json.data?.segments ?? []
  const cliTumorBase = cliHarnessSegments.find((s) => s.segmentId === "seg-tumor")
  const tsTumorDigest = tsHarnessInspect.segments.find((s) => s.segmentId === "seg-tumor").logicalMaskSha256
  if (
    pyOut.harnessParity.tumorVoxelCount !== tsTumorBase.voxelCount ||
    cliTumorBase.voxelCount !== tsTumorBase.voxelCount ||
    pyOut.harnessParity.tumorLogicalMaskSha256 !== tsTumorDigest ||
    !pyOut.algorithmRoundtrip.liverUntouched ||
    pyOut.algorithmRoundtrip.outOfRoiChangedVoxelCount !== 0
  ) {
    throw new Error("3-way parity or algorithm round-trip mismatch: " + JSON.stringify(pyOut))
  }
  if (crlmSection) {
    if (
      pyOut.crlmParity.tumorVoxelCount !== crlmSection.tsTumorVoxels ||
      pyOut.crlmParity.tumorVoxelCount !== crlmSection.cliTumorVoxels ||
      pyOut.crlmParity.tumorLogicalMaskSha256 !== crlmSection.tumorLogicalMaskSha256 ||
      pyOut.crlmParity.liverVoxelCount !== crlmSection.tsLiverVoxels
    ) {
      throw new Error("CRLM-CT-1005 3-way parity mismatch!")
    }
    crlmSection.pythonTumorVoxels = pyOut.crlmParity.tumorVoxelCount
    crlmSection.pythonTumorVolumeMl = pyOut.crlmParity.tumorVolumeMl
    crlmSection.threeWayBitExactParity = true
  }

  // Headless External Agent Workflow (MS-42) via clean-installed CLI + packaged SKILL.md
  const grid = hCt.regularGrid
  const anchorLPS = voxelToLps(grid.voxelToWorld, 16, 11, TARGET_Z)
  const polyLPS = [
    voxelToLps(grid.voxelToWorld, 13, 8, TARGET_Z),
    voxelToLps(grid.voxelToWorld, 17, 8, TARGET_Z),
    voxelToLps(grid.voxelToWorld, 17, 12, TARGET_Z),
    voxelToLps(grid.voxelToWorld, 13, 12, TARGET_Z),
  ]
  const cmt = await hProj.comments.create({
    commentId: "cmt-ms61-agent",
    volume: hCt.volume,
    target: hSeg.segmentation,
    segmentId: "seg-tumor",
    frameId: grid.spatial.frameId,
    anchor: {
      kind: "sliceROI",
      planeOriginLPS: polyLPS[0],
      normalLPS: [0, 0, 1],
      polygonLPS: polyLPS,
    },
    message: "Inspect Tumor_1 lateral margin on z=8 and repair missed high-HU voxels inside ROI.",
    idempotencyKey: "ms61-cmt-create",
  })
  const sent = await hProj.comments.send({
    commentId: cmt.comment.commentId,
    intent: "edit",
    grantId: "cgrant-ms61-agent",
    deliveryId: "cdeliv-ms61-agent",
    targetSessionId: "sess-ms61-harness",
    allowedSegments: ["seg-tumor"],
    roi: { roiIjk: AGENT_ROI },
    idempotencyKey: "ms61-cmt-send",
  })
  const agentCred = svcA.authManager.issueCredential({
    principal: {
      actorId: "second-harness-agent-ms61",
      actorType: "agent",
      principalKind: "cli",
      allowedWorkspaces: [workspaceIdA],
      allowedProjects: [harnessProjId],
      commentGrantId: sent.grant.grantId,
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.ASSET_READ,
        SERVICE_PERMISSIONS.EVENTS_READ,
        SERVICE_PERMISSIONS.COMMENT_READ,
        SERVICE_PERMISSIONS.COMMENT_WRITE,
      ],
    },
  })
  const agentEnv = {
    MS_SERVICE_URL: svcA.baseUrl,
    MS_TOKEN: agentCred.token,
    MS_WORKSPACE_ID: workspaceIdA,
    MS_PROJECT_ID: harnessProjId,
  }

  const opsList = await runCli(["operations", "list", "--authorized"], agentEnv)
  const authorizedOpIds = opsList.json.data.operations.map((o) => o.id)
  if (!authorizedOpIds.includes("draft.create") || authorizedOpIds.includes("review.approve")) {
    throw new Error("Authorized operations surface invalid for scoped edit agent")
  }
  const claimRes = await runCli([
    "comment", "claim-delivery", "--delivery", "cdeliv-ms61-agent",
    "--session", "sess-ms61-harness", "--idempotency-key", "ms61-claim-1",
  ], agentEnv)
  if (claimRes.exitCode !== 0) throw new Error("claim-delivery failed")

  const runCreate = await runCli([
    "run", "create", "--run-id", "run-ms61-agent", "--title", "MS-61 Second Harness Headless Agent",
    "--input-rev", "volume=vol-harness@1", "--input-rev", "segmentation=seg-harness@1",
    "--comment", "cmt-ms61-agent", "--delivery", "cdeliv-ms61-agent",
    "--comment-grant", "cgrant-ms61-agent", "--idempotency-key", "ms61-run-1",
  ], agentEnv)
  if (runCreate.exitCode !== 0) throw new Error("run create failed")

  const roiVoxels = []
  for (let z = AGENT_ROI[4]; z < AGENT_ROI[5]; z += 1) {
    for (let y = AGENT_ROI[2]; y < AGENT_ROI[3]; y += 1) {
      for (let x = AGENT_ROI[0]; x < AGENT_ROI[1]; x += 1) {
        roiVoxels.push([x, y, z])
      }
    }
  }
  const obsBundle = await runCli([
    "observation", "bundle",
    "--volume", "vol-harness@1", "--segmentation", "seg-harness@1",
    "--comment", "cmt-ms61-agent", "--anchor-lps", anchorLPS.join(","),
    "--run", "run-ms61-agent",
    "--items-json", JSON.stringify([
      { itemId: "ov", kind: "image.overview", plane: "axial" },
      { itemId: "mtg", kind: "image.montage", plane: "axial", sliceIndices: [6, 7, 8, 9, 10], columns: 5, rows: 1 },
      { itemId: "crop", kind: "image.crop", plane: "axial", sizePx: [10, 10], includeOrthogonalPlanes: true },
      { itemId: "hu", kind: "image.sample", voxelsIjk: roiVoxels },
      { itemId: "vol", kind: "spatial.volume" },
    ]),
  ], agentEnv)
  if (obsBundle.exitCode !== 0 || obsBundle.json.data.status !== "ok") {
    throw new Error("observation bundle failed: " + obsBundle.stdout)
  }
  const huSamples = obsBundle.json.data.items.find((i) => i.itemId === "hu").result.samples
  const detectedPts = huSamples
    .filter((s) => s.calibratedValue !== null && s.calibratedValue >= 180)
    .map((s) => s.worldLPS.join(","))
    .join(";")

  const draftCreate = await runCli([
    "draft", "create", "--from", "seg-harness@1", "--draft-id", "draft-ms61-agent",
    "--comment-grant", "cgrant-ms61-agent", "--idempotency-key", "ms61-draft-1",
  ], agentEnv)
  if (draftCreate.exitCode !== 0) throw new Error("draft create failed")

  // Out-of-ROI probe must fail closed with exit 3 (STROKE_OUT_OF_ROI)
  const oobProbe = await runCli([
    "draft", "stroke", "--draft", "draft-ms61-agent", "--expected-head", "seg-harness@1",
    "--segment", "seg-tumor", "--op", "paint", "--plane", "axial", "--slice", String(TARGET_Z),
    "--points", voxelToLps(grid.voxelToWorld, 5, 5, TARGET_Z).join(","),
    "--radius-mm", "0.5", "--comment-grant", "cgrant-ms61-agent", "--idempotency-key", "ms61-oob-1",
  ], agentEnv)
  if (oobProbe.exitCode !== 3 || oobProbe.json?.error?.details?.reason !== "STROKE_OUT_OF_ROI") {
    throw new Error("Out-of-ROI probe did not fail closed: " + oobProbe.stdout)
  }

  const strokeRes = await runCli([
    "draft", "stroke", "--draft", "draft-ms61-agent", "--expected-head", "seg-harness@1",
    "--segment", "seg-tumor", "--op", "paint", "--plane", "axial", "--slice", String(TARGET_Z),
    "--points", detectedPts, "--radius-mm", "0.45", "--roi", AGENT_ROI.join(","),
    "--comment-grant", "cgrant-ms61-agent", "--idempotency-key", "ms61-stroke-1",
  ], agentEnv)
  if (strokeRes.exitCode !== 0) throw new Error("bounded stroke failed: " + strokeRes.stdout)
  const candRefObj = strokeRes.json.data.head
  const candRefStr = candRefObj.id + "@" + candRefObj.revision

  const verBundle = await runCli([
    "observation", "bundle", "--mode", "verification",
    "--volume", "vol-harness@1", "--segmentation", candRefStr, "--baseline", "seg-harness@1",
    "--draft", "draft-ms61-agent", "--comment", "cmt-ms61-agent", "--run", "run-ms61-agent",
  ], agentEnv)
  if (verBundle.exitCode !== 0 || verBundle.json.data.verificationEvidence.status !== "complete") {
    throw new Error("4-pillar verification failed: " + verBundle.stdout)
  }
  const verificationId = verBundle.json.data.verificationEvidence.verificationId

  const valRes = await runCli([
    "review", "validate", "--candidate", candRefStr, "--draft", "draft-ms61-agent",
  ], agentEnv)
  if (valRes.exitCode !== 0 || !valRes.json.data.report.passed) {
    throw new Error("review validate failed: " + valRes.stdout)
  }
  const validationId = valRes.json.data.report.validationId

  const submitRes = await runCli([
    "draft", "submit-review", "--draft", "draft-ms61-agent", "--candidate", candRefStr,
    "--validation", validationId, "--verification-id", verificationId, "--require-verification",
    "--comment-grant", "cgrant-ms61-agent", "--note", "Repaired lateral margin defect inside ROI.",
    "--idempotency-key", "ms61-submit-1",
  ], agentEnv)
  if (submitRes.exitCode !== 0) throw new Error("submit-review failed: " + submitRes.stdout)
  const reviewId = submitRes.json.data.review.reviewId

  const replyRes = await runCli([
    "comment", "reply", "--comment", "cmt-ms61-agent", "--delivery", "cdeliv-ms61-agent",
    "--session", "sess-ms61-harness", "--comment-grant", "cgrant-ms61-agent",
    "--candidate", candRefStr, "--review", reviewId,
    "--message", "Repaired 9 missed voxels strictly inside authorized ROI; 4-pillar verification complete.",
    "--idempotency-key", "ms61-reply-1",
  ], agentEnv)
  if (replyRes.exitCode !== 0) throw new Error("comment reply failed: " + replyRes.stdout)

  const compRes = await runCli([
    "run", "complete", "--run", "run-ms61-agent", "--status", "completed",
    "--reason", "Candidate submitted for human adjudication", "--idempotency-key", "ms61-complete-1",
  ], agentEnv)
  const archRes = await runCli([
    "run", "archive", "--run", "run-ms61-agent", "--idempotency-key", "ms61-archive-1",
  ], agentEnv)
  if (compRes.exitCode !== 0 || archRes.exitCode !== 0) {
    throw new Error("run complete/archive failed")
  }

  // Independent Human Clinician Inspection & Approval (TS SDK)
  const reviewInspect = await hProj.reviews.inspect(reviewId, { includeSliceBreakdown: true })
  const relocate = await hProj.comments.relocate({ commentId: "cmt-ms61-agent" })
  const approval = await hProj.reviews.approve({
    reviewId,
    expectedCandidate: candRefObj,
    expectedBaseApproved: null,
    expectedContentHash: reviewInspect.review.contentHash,
    validationId,
    reason: "Verified 4-pillar evidence and ROI containment; approved.",
    idempotencyKey: "ms61-approve-1",
  })
  const approvedSegInspect = await hProj.segmentations.inspect(candRefObj.id, candRefObj.revision)
  const approvedTumorDigest = approvedSegInspect.segments.find((s) => s.segmentId === "seg-tumor").logicalMaskSha256

  // Restart & Recovery Check on Workspace A
  await svcA.stop()
  svcA = null
  svcA = await ensureWorkspaceService({
    workspaceDir: wsADir,
    workspaceId: workspaceIdA,
    hostName: "ms61-clean-host-a-restarted",
    mode: "standalone",
    port: 0,
    persistentWorker: true,
    workerOptions: { commandSpec: workerCmdSpec },
    allowedImportRoots,
    initialCredentials: [{ principal: adminPrincipalA }],
  })
  const restartedTokenA = svcA.issuedCredentials[0].token
  const restartedSdkA = createClient({ baseUrl: svcA.baseUrl, token: restartedTokenA, workspaceId: workspaceIdA })
  const restartedProjA = restartedSdkA.projects.open(harnessProjId)
  const replayAfterRestart = await restartedProjA.runs.replay({ runId: "run-ms61-agent" })
  const approvedAfterRestart = await restartedProjA.reviews.inspect(reviewId)
  if (
    svcA.recoverySummary.status !== "ok" ||
    replayAfterRestart.replayStatus !== "complete" ||
    replayAfterRestart.sideEffects.scriptExecutions !== 0 ||
    replayAfterRestart.sideEffects.writeReceiptsCreated !== 0 ||
    approvedAfterRestart.review.status !== "approved"
  ) {
    throw new Error("Restart recovery or archived run replay check failed")
  }

  // Project Portable Handoff (MS-54 + MS-55): export -> offline CLI verify -> import to Workspace B
  const exported = await restartedProjA.export({
    exportId: "exp-ms61-handoff",
    idempotencyKey: "ms61-export-1",
  })
  const bundleAssetRead = await restartedSdkA.assets.read(exported.output.packageAsset.assetId)
  const projBundlePath = join(bundleDir, "harness-handoff.msproj.tar")
  writeFileSync(projBundlePath, bundleAssetRead.bytes)

  // 100% offline CLI verification (ZERO MS_SERVICE_URL, ZERO MS_TOKEN!)
  const offlineProjVerify = await runCli(["project", "verify-bundle", projBundlePath], {})
  if (offlineProjVerify.exitCode !== 0 || !offlineProjVerify.json?.data?.ok) {
    throw new Error("Offline project verify-bundle failed: " + offlineProjVerify.stdout)
  }

  const workspaceIdB = "ws-ms61-clean-b"
  svcB = await ensureWorkspaceService({
    workspaceDir: wsBDir,
    workspaceId: workspaceIdB,
    hostName: "ms61-clean-host-b",
    mode: "standalone",
    port: 0,
    persistentWorker: true,
    workerOptions: { commandSpec: workerCmdSpec },
    initialCredentials: [
      {
        principal: {
          actorId: "receiver-b-ms61",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [workspaceIdB],
          allowedProjects: ["*"],
          permissions: Object.values(SERVICE_PERMISSIONS),
        },
      },
    ],
  })
  const sdkB = createClient({ baseUrl: svcB.baseUrl, token: svcB.issuedCredentials[0].token, workspaceId: workspaceIdB })
  const importedB = await sdkB.importProject({
    workspaceId: workspaceIdB,
    bundleBytes: bundleAssetRead.bytes,
    idempotencyKey: "ms61-import-b-1",
  })
  const importedProjId = importedB.data.projectId
  const projB = sdkB.projects.open(importedProjId)
  const provB = await projB.inspectProvenance()
  const srcApprovedRefB = provB.provenance.sourceReferenceRevisions.find((r) => r.kind === "segmentation")
  const segBInspect = await projB.segmentations.inspect(srcApprovedRefB.localArtifactId, srcApprovedRefB.localRevision)
  const segBTumorDigest = segBInspect.segments.find((s) => s.segmentId === "seg-tumor").logicalMaskSha256
  if (
    importedProjId === harnessProjId ||
    srcApprovedRefB.localApprovalStatus !== "source_approved_local_pending" ||
    srcApprovedRefB.localApprovedHead !== null ||
    segBTumorDigest !== approvedTumorDigest
  ) {
    throw new Error("Project handoff into Workspace B failed invariants: " + JSON.stringify(srcApprovedRefB))
  }
  await svcB.stop()
  svcB = null

  // Full Workspace Backup & Empty-Target Restore (MS-56): backup A -> offline CLI verify -> quiesce A -> restore C
  const backupRes = await restartedSdkA.backupWorkspace({
    workspaceId: workspaceIdA,
    backupId: "wsbkp-ms61-a",
    idempotencyKey: "ms61-backup-1",
  })
  const backupBytesRead = await restartedSdkA.assets.read(backupRes.data.packageAsset.assetId)
  const wsBackupPath = join(bundleDir, "ws-a.msbackup.tar")
  writeFileSync(wsBackupPath, backupBytesRead.bytes)

  // 100% offline CLI verification (ZERO MS_SERVICE_URL, ZERO MS_TOKEN!)
  const offlineBackupVerify = await runCli(["workspace", "verify-backup", wsBackupPath], {})
  if (offlineBackupVerify.exitCode !== 0 || !offlineBackupVerify.json?.data?.ok) {
    throw new Error("Offline workspace verify-backup failed: " + offlineBackupVerify.stdout)
  }

  // Quiesce Workspace A before restore
  await svcA.stop()
  svcA = null

  svcRestore = await ensureWorkspaceService({
    workspaceDir: wsAdminDir,
    workspaceId: "ws-ms61-restore-admin",
    hostName: "ms61-restore-admin",
    mode: "standalone",
    port: 0,
    persistentWorker: false,
    allowedRestoreRoots: [wsCRootDir, wsADir],
    initialCredentials: [
      {
        principal: {
          actorId: "restore-admin-ms61",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: ["*", "ws-ms61-restore-admin", workspaceIdA],
          allowedProjects: ["*"],
          permissions: Object.values(SERVICE_PERMISSIONS),
        },
      },
    ],
  })
  const restoreSdk = createClient({
    baseUrl: svcRestore.baseUrl,
    token: svcRestore.issuedCredentials[0].token,
    workspaceId: workspaceIdA,
  })
  const restoreOut = await restoreSdk.restoreWorkspace({
    workspaceId: workspaceIdA,
    backupBytes: backupBytesRead.bytes,
    targetWorkspaceDir: wsCDir,
    sourceWorkspaceDir: wsADir,
    sourceQuiesced: true,
  })
  await svcRestore.stop()
  svcRestore = null

  // Start clean-installed Core Service on restored Workspace C
  svcC = await ensureWorkspaceService({
    workspaceDir: wsCDir,
    workspaceId: workspaceIdA,
    hostName: "ms61-clean-host-c-restored",
    mode: "standalone",
    port: 0,
    persistentWorker: true,
    workerOptions: { commandSpec: workerCmdSpec },
    initialCredentials: [{ principal: adminPrincipalA }],
  })
  // Old Workspace A token must fail with 401 (reauthRequired)
  const oldTokenProbe = await fetch(svcC.baseUrl + "/v1/workspaces/" + encodeURIComponent(workspaceIdA), {
    headers: { Authorization: "Bearer " + restartedTokenA },
  })
  const freshTokenC = svcC.issuedCredentials[0].token
  const sdkC = createClient({ baseUrl: svcC.baseUrl, token: freshTokenC, workspaceId: workspaceIdA })
  const projC = sdkC.projects.open(harnessProjId)
  const reviewC = await projC.reviews.inspect(reviewId)
  const replayIdemC = await sdkC.projects.create({
    projectId: harnessProjId,
    name: "MS-61 Second Harness Core E2E",
    idempotencyKey: "ms61-proj-harness",
  })
  if (
    oldTokenProbe.status !== 401 ||
    svcC.discovery.workspaceId !== workspaceIdA ||
    reviewC.review.status !== "approved" ||
    !replayIdemC.replayed ||
    restoreOut.reauthRequired !== true ||
    restoreOut.activeHostLeasesInherited !== 0
  ) {
    throw new Error("Restored Workspace C invariants failed")
  }
  await svcC.stop()
  svcC = null

  const summary = {
    ok: true,
    coreServiceHealth: {
      status: healthA.data.status,
      nodeVersion: healthA.data.service.nodeVersion,
      protocolVersion: healthA.data.service.protocolVersion,
      sqliteSchemaUserVersion: healthA.data.sqlite.schemaUserVersion,
      workerStatus: healthA.data.worker.status,
      workerPythonVersion: healthA.data.worker.pythonVersion,
    },
    crlmClinicalCase: crlmSection,
    dualLanguageParity: {
      voxelVolumeMm3: pyOut.harnessParity.voxelVolumeMm3,
      pythonTumorVoxels: pyOut.harnessParity.tumorVoxelCount,
      tsTumorVoxels: tsTumorBase.voxelCount,
      cliTumorVoxels: cliTumorBase.voxelCount,
      logicalMaskSha256: tsTumorDigest,
      bitExactMatch: true,
    },
    externalAlgorithmRoundtrip: pyOut.algorithmRoundtrip,
    headlessAgentWorkflow: {
      authorizedOperationCount: authorizedOpIds.length,
      reviewApproveExcludedFromAgent: !authorizedOpIds.includes("review.approve"),
      outOfRoiProbeExitCode: oobProbe.exitCode,
      outOfRoiProbeReason: oobProbe.json.error.details.reason,
      candidateRef: candRefStr,
      verificationId,
      verificationStatus: verBundle.json.data.verificationEvidence.status,
      outOfRoiVoxelCount: verBundle.json.data.verificationEvidence.pillars.boundaryCheck.outOfRoiVoxelCount,
      validationId,
      reviewId,
      humanDiffAddedVoxels: reviewInspect.review.summary.totalAddedVoxels,
      humanDiffRemovedVoxels: reviewInspect.review.summary.totalRemovedVoxels,
      relocateVoxelParityVerified: relocate.voxelParityVerified,
      approvedHead: approval.approvedHead.id + "@" + approval.approvedHead.revision,
    },
    restartRecovery: {
      recoveryStatus: svcA === null ? "verified-ok" : svcA.recoverySummary.status,
      replayStatus: replayAfterRestart.replayStatus,
      replayScriptExecutions: replayAfterRestart.sideEffects.scriptExecutions,
      replayWriteReceiptsCreated: replayAfterRestart.sideEffects.writeReceiptsCreated,
      approvedStatusPersisted: approvedAfterRestart.review.status === "approved",
    },
    projectPortableHandoff: {
      exportId: exported.output.exportId,
      offlineVerifyOk: offlineProjVerify.json.data.ok,
      sourceProjectId: harnessProjId,
      importedProjectId: importedProjId,
      projectIdRemapped: importedProjId !== harnessProjId,
      localApprovedHead: srcApprovedRefB.localApprovedHead,
      localApprovalStatus: srcApprovedRefB.localApprovalStatus,
      maskDigestBitExact: segBTumorDigest === approvedTumorDigest,
    },
    workspaceBackupRestore: {
      backupId: backupRes.data.backupId,
      offlineVerifyOk: offlineBackupVerify.json.data.ok,
      restoredWorkspaceId: restoreOut.workspaceId,
      workspaceIdPreserved: restoreOut.workspaceId === workspaceIdA,
      projectIdPreserved: true,
      approvedStatusPreserved: reviewC.review.status === "approved",
      oldTokenRejectedHttpStatus: oldTokenProbe.status,
      reauthRequired: restoreOut.reauthRequired,
      activeHostLeasesInherited: restoreOut.activeHostLeasesInherited,
      idempotentReceiptReplayed: replayIdemC.replayed,
    },
  }
  process.stdout.write(JSON.stringify(summary, null, 2) + "\\n")
} finally {
  if (staticHost) await staticHost.close().catch(() => {})
  if (svcC) await svcC.stop().catch(() => {})
  if (svcRestore) await svcRestore.stop().catch(() => {})
  if (svcB) await svcB.stop().catch(() => {})
  if (svcA) await svcA.stop().catch(() => {})
  try {
    rmSync(workTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // ignore transient Windows handle release delay
  }
}
`
}

async function main() {
  const args = process.argv.slice(2)
  const argVal = (flag) => {
    const idx = args.indexOf(flag)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : null
  }
  const releaseDir = resolve(
    argVal("--release-dir") ?? join(REPO_ROOT, ".scratch", "ms61-release", "dist"),
  )
  const outReportPath = resolve(
    argVal("--out") ?? join(REPO_ROOT, ".scratch", "ms61-release", "verify-report.json"),
  )
  const offline = args.includes("--offline")
  const keepTemp = args.includes("--keep-temp")

  // Auto-detect cached TCIA CRLM-CT-1005 directory if present (or explicit --case-dir)
  let crlmCaseDir = argVal("--case-dir")
  if (!crlmCaseDir) {
    const candidates = [
      join(REPO_ROOT, ".scratch", "data", "tcia-crlm"),
      resolve(REPO_ROOT, "..", "..", ".scratch", "data", "tcia-crlm"),
    ]
    crlmCaseDir =
      candidates.find(
        (candidate) =>
          existsSync(join(candidate, "ct")) && existsSync(join(candidate, "seg")),
      ) ?? null
  } else {
    crlmCaseDir = resolve(crlmCaseDir)
  }

  if (!existsSync(join(releaseDir, "npm"))) {
    throw new Error(
      `Release directory not found or incomplete: ${releaseDir}. Run "node scripts/build-core-release.mjs" first.`,
    )
  }

  const npmDir = join(releaseDir, "npm")
  const tarballs = {
    "@medical-spatial/contracts": findSingleFile(npmDir, (f) => f.startsWith("medical-spatial-contracts-") && f.endsWith(".tgz"), "contracts tgz"),
    "@medical-spatial/spatial": findSingleFile(npmDir, (f) => f.startsWith("medical-spatial-spatial-") && f.endsWith(".tgz"), "spatial tgz"),
    "@medical-spatial/core": findSingleFile(npmDir, (f) => f.startsWith("medical-spatial-core-") && f.endsWith(".tgz"), "core tgz"),
    "@medical-spatial/sdk": findSingleFile(npmDir, (f) => f.startsWith("medical-spatial-sdk-") && f.endsWith(".tgz"), "sdk tgz"),
    "@medical-spatial/study-modules": findSingleFile(npmDir, (f) => f.startsWith("medical-spatial-study-modules-") && f.endsWith(".tgz"), "study-modules tgz"),
    "@medical-spatial/cli": findSingleFile(npmDir, (f) => f.startsWith("medical-spatial-cli-") && f.endsWith(".tgz"), "cli tgz"),
    "@medical-spatial/server": findSingleFile(npmDir, (f) => f.startsWith("medical-spatial-server-") && f.endsWith(".tgz"), "server tgz"),
    "@medical-spatial/imaging": findSingleFile(npmDir, (f) => f.startsWith("medical-spatial-imaging-") && f.endsWith(".tgz"), "imaging tgz"),
  }
  const pySdkWheel = findSingleFile(join(releaseDir, "python", "sdk"), (f) => f.endsWith(".whl"), "medical-spatial wheel")
  const pyWorkerWheel = findSingleFile(join(releaseDir, "python", "worker"), (f) => f.endsWith(".whl"), "medical-spatial-engine wheel")

  const tmpRoot = mkdtempSync(join(tmpdir(), "ms61-core-verify-"))
  const cleanServerDir = join(tmpRoot, "clean-server")
  const cleanHostDir = join(tmpRoot, "clean-host")
  const venvWorkerDir = join(tmpRoot, "venv-worker")
  const venvSdkBaseDir = join(tmpRoot, "venv-sdk-base")
  const venvSdkNumpyDir = join(tmpRoot, "venv-sdk-numpy")

  try {
    // =========================================================================
    // PHASE 1 (AC1): Clean-Directory Isolated Installs, Dep Graph & Diagnostics
    // =========================================================================
    // 1.1 Clean Server + CLI + TS SDK install
    writeCleanServerProject(cleanServerDir, tarballs)
    runCmd("pnpm", ["install", ...(offline ? ["--offline"] : ["--prefer-offline"])], {
      cwd: cleanServerDir,
    })
    const serverDepAudit = auditInstalledNodeModulesTree(
      cleanServerDir,
      FORBIDDEN_CORE_SERVER_PATTERNS,
    )
    if (!serverDepAudit.ok) {
      throw new Error(
        `Forbidden dependencies found in clean server install:\n${JSON.stringify(serverDepAudit.violations, null, 2)}`,
      )
    }
    const cliEntry = join(cleanServerDir, "node_modules", "@medical-spatial", "cli", "dist", "index.js")
    const cliHelpCheck = runCmd(process.execPath, [cliEntry, "--help"], {
      cwd: cleanServerDir,
    })
    if (!cliHelpCheck.stdout.includes("medical")) {
      throw new Error(`Clean-installed medical CLI --help produced unexpected output: ${cliHelpCheck.stdout}`)
    }

    // 1.2 Clean Minimal Host install & standalone Vite build (ZERO Studio/React/Server!)
    const lockedNpmDeps = parsePnpmLockCoreProductionDeps(REPO_ROOT)
    writeCleanHostProject(cleanHostDir, releaseDir, tarballs, lockedNpmDeps)
    runCmd("pnpm", ["install", ...(offline ? ["--offline"] : ["--prefer-offline"])], {
      cwd: cleanHostDir,
    })
    const hostDepAudit = auditInstalledNodeModulesTree(
      cleanHostDir,
      FORBIDDEN_MINIMAL_HOST_PATTERNS,
    )
    if (!hostDepAudit.ok) {
      throw new Error(
        `Forbidden dependencies found in clean minimal host install:\n${JSON.stringify(hostDepAudit.violations, null, 2)}`,
      )
    }
    runCmd("pnpm", ["build"], { cwd: cleanHostDir })
    const hostDistDir = join(cleanHostDir, "dist")
    if (!existsSync(join(hostDistDir, "index.html"))) {
      throw new Error("Clean minimal host Vite build did not produce dist/index.html")
    }
    const hostDistAssets = readdirSync(join(hostDistDir, "assets")).sort()

    // 1.3 Clean Python Spatial Worker + Dual Python SDK Venvs (100% locked from release/locks/ + built .whl!)
    function installLockedPythonVenv(envDir, lockPrefix, wheelPath, extraArgs = []) {
      mkdirSync(envDir, { recursive: true })
      copyFileSync(
        join(releaseDir, "locks", `${lockPrefix}.uv.lock`),
        join(envDir, "uv.lock"),
      )
      copyFileSync(
        join(releaseDir, "locks", `${lockPrefix}.pyproject.toml`),
        join(envDir, "pyproject.toml"),
      )
      runCmd("uv", [
        "sync",
        "--directory",
        envDir,
        "--locked",
        "--no-dev",
        "--no-install-project",
        "--no-config",
        ...(offline ? ["--offline"] : []),
        ...extraArgs,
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

    const workerPy = installLockedPythonVenv(
      venvWorkerDir,
      "spatial-engine",
      pyWorkerWheel,
    )
    const workerProbe = runCmd(workerPy, [
      "-c",
      'import json, subprocess, sys; p = subprocess.run([sys.executable, "-m", "medical_spatial_engine.worker"], input=\'{"schemaVersion":1,"id":"p1","type":"probe","verifyImports":false}\\n\', text=True, capture_output=True, check=True); print(p.stdout.strip())',
    ])
    const workerProbeJson = JSON.parse(workerProbe.stdout.trim().split(/\r?\n/).pop())
    if (!workerProbeJson.ok || (workerProbeJson.loadedHeavyModules ?? []).length !== 0) {
      throw new Error(`Clean worker venv probe failed: ${workerProbe.stdout}`)
    }

    // Python SDK Base venv (ZERO NumPy, ZERO VTK, ZERO SimpleITK)
    const sdkBasePy = installLockedPythonVenv(
      venvSdkBaseDir,
      "sdk-python",
      pySdkWheel,
    )
    const sdkBaseProbe = runCmd(sdkBasePy, [
      "-c",
      `import importlib.metadata, json, sys, medical_spatial; dists = sorted(d.metadata["Name"] for d in importlib.metadata.distributions()); forbidden = [m for m in ${JSON.stringify(FORBIDDEN_PYTHON_SDK_BASE_MODULES)} if m in sys.modules or m.lower() in [d.lower() for d in dists]]; assert not forbidden, forbidden; assert not medical_spatial.has_numpy(); err_code = None; sug = [];\ntry:\n    medical_spatial.require_numpy()\nexcept medical_spatial.OptionalDependencyError as exc:\n    err_code = exc.code; sug = list(exc.suggestions)\nassert err_code == "OPTIONAL_DEPENDENCY_MISSING", err_code\nprint(json.dumps({"version": medical_spatial.__version__, "installedDistributions": dists, "hasNumpy": medical_spatial.has_numpy(), "missingNumpyCode": err_code, "hasSuggestion": len(sug) > 0, "loadedForbidden": forbidden}))`,
    ])
    const sdkBaseJson = JSON.parse(sdkBaseProbe.stdout.trim())

    // Python SDK [numpy] venv (lazy NumPy import, ZERO VTK/SimpleITK)
    const sdkNumpyPy = installLockedPythonVenv(
      venvSdkNumpyDir,
      "sdk-python",
      pySdkWheel,
      ["--extra", "numpy"],
    )
    const sdkNumpyProbe = runCmd(sdkNumpyPy, [
      "-c",
      `import importlib.metadata, json, sys, medical_spatial; dists = sorted(d.metadata["Name"] for d in importlib.metadata.distributions()); loaded_at_import = "numpy" in sys.modules; assert not loaded_at_import; np = medical_spatial.require_numpy(); forbidden = [m for m in ${JSON.stringify(FORBIDDEN_PYTHON_SDK_NUMPY_MODULES)} if m in sys.modules or m.lower() in [d.lower() for d in dists]]; assert not forbidden, forbidden; arr = medical_spatial.validate_binary_mask_array(np.zeros((2,3,4), dtype=np.uint8), expected_dimensions_xyz=(4,3,2)); print(json.dumps({"version": medical_spatial.__version__, "installedDistributions": dists, "numpyVersion": np.__version__, "numpyLoadedAtImport": loaded_at_import, "numpyLoadedAfterRequire": "numpy" in sys.modules, "loadedForbidden": forbidden, "validatedShapeZYX": list(arr.shape)}))`,
    ])
    const sdkNumpyJson = JSON.parse(sdkNumpyProbe.stdout.trim())

    // 1.4 & 1.5 Upgrade Migrations & Actionable Diagnostics (executed from clean-server/)
    const diagScriptPath = join(cleanServerDir, "run-diag-and-migrations.mjs")
    writeFileSync(diagScriptPath, buildDiagnosticsAndMigrationProbeScript(), "utf8")
    const diagRun = runCmd(process.execPath, [diagScriptPath], { cwd: cleanServerDir })
    const diagJson = JSON.parse(diagRun.stdout.trim())

    // Optional: Build & verify default CRLM-CT-1005 case pack strictly using packaged case-tools!
    let crlmPackVerification = null
    if (crlmCaseDir) {
      const packedToolMod = await import(
        pathToFileURL(join(releaseDir, "case-tools", "default-case-pack.mjs")).href
      )
      const packedManifestPath = join(
        releaseDir,
        "case-tools",
        "default-case-crlm-ct-1005-manifest.json",
      )
      const packedNoticePath = join(
        releaseDir,
        "case-tools",
        "default-case-crlm-ct-1005-LICENSE-NOTICE.md",
      )
      const verifyDir = join(tmpRoot, "crlm-case-pack-check")
      const buildRes = packedToolMod.buildDefaultCasePack({
        sourceDir: crlmCaseDir,
        outDir: verifyDir,
        manifestPath: packedManifestPath,
        licenseNoticePath: packedNoticePath,
      })
      if (!buildRes.ok) {
        throw new Error(
          `CRLM-CT-1005 case pack build failed: ${JSON.stringify(buildRes.issues)}`,
        )
      }
      const packCheck = packedToolMod.verifyDefaultCasePack({
        packDir: verifyDir,
        lockedManifestPath: packedManifestPath,
      })
      if (!packCheck.ok) {
        throw new Error(
          `CRLM-CT-1005 case pack verification failed: ${JSON.stringify(packCheck.issues)}`,
        )
      }
      crlmPackVerification = {
        ok: packCheck.ok,
        packId: packCheck.packId,
        verifiedDicomFiles: packCheck.verifiedDicomFiles,
        verifiedTotalBytes: packCheck.verifiedTotalBytes,
        aggregateInventorySha256: packCheck.aggregateInventorySha256,
      }
    }

    // =========================================================================
    // PHASE 2 (AC2): Second-Harness E2E Against Clean-Installed Core Service
    // =========================================================================
    const pyHarnessScript = join(tmpRoot, "run-python-harness.py")
    writeFileSync(pyHarnessScript, buildPythonSecondHarnessScript(), "utf8")

    const nodeHarnessScript = join(cleanServerDir, "run-second-harness.mjs")
    writeFileSync(nodeHarnessScript, buildSecondHarnessNodeScript(), "utf8")

    // Check if playwright-core is installed in repo devDeps to also open clean-built minimal host in Chromium!
    const pwEntry = join(REPO_ROOT, "node_modules", "playwright-core", "index.mjs")
    const pwModuleUrl = existsSync(pwEntry) ? pathToFileURL(pwEntry).href : null

    const cfgPath = join(tmpRoot, "harness-config.json")
    writeFileSync(
      cfgPath,
      JSON.stringify({
        cleanServerDir,
        cleanHostDistDir: hostDistDir,
        cliEntry,
        workerPython: workerPy,
        sdkNumpyPython: sdkNumpyPy,
        pyHarnessScript,
        crlmCaseDir: crlmCaseDir ?? null,
        playwrightModulePath: pwModuleUrl,
      }),
      "utf8",
    )

    const e2eRun = runCmd(process.execPath, [nodeHarnessScript, cfgPath], {
      cwd: cleanServerDir,
      timeoutMs: 300_000,
    })
    const e2eJson = JSON.parse(e2eRun.stdout.trim())

    const report = {
      schemaVersion: 1,
      ok: true,
      verificationProfile: "standalone-core-v1-clean-directory",
      studioUsed: false,
      sharedAgentSdkUsed: false,
      onlineLlmUsed: false,
      phase1CleanInstallAndDiagnostics: {
        cleanServerInstall: {
          ok: serverDepAudit.ok,
          installedPackageCount: serverDepAudit.packageCount,
          installedPackages: serverDepAudit.packages.map((p) => `${p.name}@${p.version}`),
          forbiddenViolations: serverDepAudit.violations,
          cliHelpOk: cliHelpCheck.stdout.includes("medical"),
        },
        cleanMinimalHostInstall: {
          ok: hostDepAudit.ok,
          installedPackageCount: hostDepAudit.packageCount,
          forbiddenViolations: hostDepAudit.violations,
          viteBuildOk: true,
          emittedAssetCount: hostDistAssets.length,
        },
        cleanPythonWorkerVenv: {
          ok: workerProbeJson.ok,
          engineVersion: workerProbeJson.engineVersion,
          pythonVersion: workerProbeJson.pythonVersion,
          loadedHeavyModules: workerProbeJson.loadedHeavyModules ?? [],
          libraries: workerProbeJson.libraries,
        },
        cleanPythonSdkBaseVenv: sdkBaseJson,
        cleanPythonSdkNumpyVenv: sdkNumpyJson,
        upgradeMigrations: diagJson.migrations,
        actionableDiagnostics: {
          ...diagJson.diagnostics,
          basePythonSdkMissingNumpy: {
            code: sdkBaseJson.missingNumpyCode,
            hasActionableSuggestion: sdkBaseJson.hasSuggestion,
          },
        },
        crlmCasePackVerification: crlmPackVerification,
      },
      phase2SecondHarnessE2E: e2eJson,
    }

    assertNoLocalPathOrSecretLeaks(report, "verify-report.json")
    mkdirSync(dirname(outReportPath), { recursive: true })
    writeFileSync(outReportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } finally {
    if (!keepTemp) {
      try {
        rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch {
        // ignore transient Windows handle release delay
      }
    }
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
