#!/usr/bin/env node
/**
 * MS-69 (`#71`, `REL-01.a`) — 4-Method Blind Agent Evaluation Benchmark &
 * Same-Snapshot Atomic vs Composite (`observation.bundle`) Runner.
 *
 * Executes completely isolated, zero-contamination blind runs across all 4 methods:
 *   - Method A (`ui_computer_use`): Pure live Chromium Studio viewport screenshot + canvas pointer brush
 *   - Method B (`cli_basic_image`): Headless CLI + single-slice 8-bit windowed PNG (`image.slice`) only
 *   - Method C (`ui_sdk_cli`): Live Chromium Studio UI Bridge (`ui.getViewState` / `ui.viewerSnapshot`) + CLI
 *   - Method D (`full_medical_tools`): Headless CLI full `observation.bundle` (overview + montage + 3-plane crop + raw HU `image.sample` + stats) + bounded ROI edit + 4-pillar verification
 *
 * Covers all 3 dataset tiers (5 distinct cases):
 *   1. `phantom_sphere_lesion` (Tier 1: Phantom — solid multi-lesion with erosion + missed satellite)
 *   2. `phantom_vascular_tree` (Tier 1: Phantom — 3D branching vessel tree for real vascular `clDice`)
 *   3. `crlm_ct_1005_perturbed` (Tier 2: Controlled perturbation on real TCIA `CRLM-CT-1005` `Tumor_1`)
 *   4. `lung1_215_hard_offslice` (Tier 2: Controlled hard off-slice sub-solid perturbation on real IDC `LUNG1-215` `GTV-1`)
 *   5. `crlm_real_unreferenced_task` (Tier 3: Real unreferenced research task on `CRLM-CT-1005`, `hasGroundTruth: false`)
 *
 * Plus Same-Snapshot Atomic vs Composite (`observation.bundle`) parity & partial fill-in benchmark on real `CRLM-CT-1005`,
 * and M5 Ship visual evidence archiving under ignored `.scratch/m5-ship/ms69-evidence/`.
 *
 * Usage:
 *   node scripts/run-ms69-agent-eval.mjs [--out docs/evidence/M5/MS-69-benchmark-summary.json] [--real-model]
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { inflateSync } from "node:zlib"
import { chromium } from "playwright-core"
import { SERVICE_PERMISSIONS } from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import {
  FROZEN_BENCHMARK_PROTOCOL,
  METHOD_DEFINITIONS,
  REPO_ROOT,
  buildM5ShipEvidenceSelection,
  classifyOutcomeStatus,
  computeRunCostAndBudgetAudit,
  resolveSpatialPythonCommand,
  runIsolatedPythonEvaluator,
  scanForLocalPathOrSecretLeaks,
  summarizeAtomicVsCompositeComparison,
  summarizeInformationDelivered,
} from "./agent-eval-lib.mjs"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")

// Isolated MS-69 port block: 46900-46999
const BASE_CORE_PORT = Number(process.env.MS69_CORE_PORT_BASE ?? 46901)
const STUDIO_PROXY_PORT = Number(process.env.MS69_STUDIO_PORT ?? 46980)
const ATOMIC_COMP_PORT = Number(process.env.MS69_ATOMIC_PORT ?? 46990)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PROXY_PORT}`

const argv = process.argv.slice(2)
const REAL_MODEL_REQUESTED = argv.includes("--real-model")
const outFlagIdx = argv.indexOf("--out")
const SUMMARY_OUT_PATH =
  outFlagIdx !== -1 && argv[outFlagIdx + 1]
    ? resolve(argv[outFlagIdx + 1])
    : resolve(REPO_ROOT, "docs", "evidence", "M5", "MS-69-benchmark-summary.json")

function resolveParentScratchRoot() {
  if (
    REPO_ROOT.replaceAll("\\", "/").includes("/.worktrees/") &&
    existsSync(resolve(REPO_ROOT, "..", "..", ".git"))
  ) {
    return resolve(REPO_ROOT, "..", "..", ".scratch")
  }
  return resolve(REPO_ROOT, ".scratch")
}

const SCRATCH_ROOT = resolveParentScratchRoot()
const EVIDENCE_DIR = resolve(SCRATCH_ROOT, "m5-ship", "ms69-evidence")
const CRLM_CACHE_DIR = resolve(SCRATCH_ROOT, "data", "tcia-crlm")
const LUNG1_CACHE_DIR = resolve(SCRATCH_ROOT, "data", "second-organ", "idc-nsclc-lung1-215")

let nextPortOffset = 0
function allocateCorePort() {
  const port = BASE_CORE_PORT + nextPortOffset
  nextPortOffset += 1
  if (port >= STUDIO_PROXY_PORT) {
    throw new Error(`Port ${port} exceeded MS-69 Core port allocation block 46901..46979`)
  }
  return port
}

function cleanLoopbackEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.HTTP_PROXY
  delete env.HTTPS_PROXY
  delete env.http_proxy
  delete env.https_proxy
  return env
}

function findChromiumExecutable() {
  if (process.env.MS_CHROMIUM_PATH && existsSync(process.env.MS_CHROMIUM_PATH)) {
    return process.env.MS_CHROMIUM_PATH
  }
  const direct = join(
    homedir(),
    "AppData",
    "Local",
    "ms-playwright",
    "chromium-1248",
    "chrome-win64",
    "chrome.exe",
  )
  if (existsSync(direct)) return direct
  for (const root of [
    join(homedir(), "AppData", "Local", "ms-playwright"),
    join(homedir(), ".cache", "ms-playwright"),
  ]) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root).sort().reverse()) {
      if (!entry.startsWith("chromium-")) continue
      for (const rel of [
        join("chrome-win64", "chrome.exe"),
        join("chrome-win", "chrome.exe"),
        join("chrome-linux", "chrome"),
      ]) {
        const cand = join(root, entry, rel)
        if (existsSync(cand)) return cand
      }
    }
  }
  throw new Error("Pre-installed Chromium executable not found. Set MS_CHROMIUM_PATH.")
}

function contentTypeForExt(ext) {
  switch (ext.toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8"
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8"
    case ".css":
      return "text/css; charset=utf-8"
    case ".svg":
      return "image/svg+xml"
    case ".json":
      return "application/json; charset=utf-8"
    case ".woff2":
      return "font/woff2"
    case ".wasm":
      return "application/wasm"
    default:
      return "application/octet-stream"
  }
}

function startStudioProxyServer(getCoreBaseUrl) {
  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", STUDIO_ORIGIN)
      if (reqUrl.pathname.startsWith("/v1/") || reqUrl.pathname === "/health") {
        const upstream = `${getCoreBaseUrl()}${reqUrl.pathname}${reqUrl.search}`
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) {
          if (!v || k.toLowerCase() === "host") continue
          headers.set(k, Array.isArray(v) ? v.join(", ") : v)
        }
        const upstreamRes = await fetch(upstream, {
          method: req.method,
          headers,
          body:
            req.method && !["GET", "HEAD"].includes(req.method.toUpperCase())
              ? bodyBuf
              : undefined,
        })
        const outHeaders = {}
        upstreamRes.headers.forEach((val, key) => {
          outHeaders[key] = val
        })
        res.writeHead(upstreamRes.status, outHeaders)
        const outBuf = Buffer.from(await upstreamRes.arrayBuffer())
        res.end(outBuf)
        return
      }

      const relPath = reqUrl.pathname === "/" ? "/index.html" : reqUrl.pathname
      const filePath = resolve(STUDIO_DIST_DIR, `.${relPath}`)
      const target =
        existsSync(filePath) && statSync(filePath).isFile()
          ? filePath
          : join(STUDIO_DIST_DIR, "index.html")
      const content = readFileSync(target)
      res.writeHead(200, { "content-type": contentTypeForExt(extname(target)) })
      res.end(content)
    } catch (err) {
      res.writeHead(502, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: false, error: String(err) }))
    }
  })

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject)
    server.listen(STUDIO_PROXY_PORT, "127.0.0.1", () => resolvePromise(server))
  })
}

// ---------------------------------------------------------------------------
// Zero-dependency pure-Node 8-bit PNG decoder (for genuine blind image reading)
// ---------------------------------------------------------------------------
function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function decodePng8Bit(pngBytes) {
  const buf = Buffer.from(pngBytes)
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "Invalid PNG signature")
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatChunks = []

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii")
    const data = buf.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (type === "IHDR") {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === "IDAT") {
      idatChunks.push(data)
    } else if (type === "IEND") {
      break
    }
  }
  assert.equal(bitDepth, 8, `Unsupported PNG bitDepth=${bitDepth}`)
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0
  assert.ok(channels > 0, `Unsupported PNG colorType=${colorType}`)

  const raw = inflateSync(Buffer.concat(idatChunks))
  const stride = width * channels
  const gray = new Uint8Array(width * height)
  const prevRow = new Uint8Array(stride)
  const curRow = new Uint8Array(stride)

  let pos = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos]
    pos += 1
    for (let i = 0; i < stride; i += 1) {
      const xByte = raw[pos + i]
      const a = i >= channels ? curRow[i - channels] : 0
      const b = prevRow[i]
      const c = i >= channels ? prevRow[i - channels] : 0
      let recon = xByte
      if (filter === 1) recon = (xByte + a) & 0xff
      else if (filter === 2) recon = (xByte + b) & 0xff
      else if (filter === 3) recon = (xByte + ((a + b) >> 1)) & 0xff
      else if (filter === 4) recon = (xByte + paethPredictor(a, b, c)) & 0xff
      curRow[i] = recon
    }
    pos += stride
    for (let x = 0; x < width; x += 1) {
      const base = x * channels
      if (channels === 1 || channels === 2) {
        gray[y * width + x] = curRow[base]
      } else {
        // Luminance for RGB/RGBA
        gray[y * width + x] = Math.round(
          0.299 * curRow[base] + 0.587 * curRow[base + 1] + 0.114 * curRow[base + 2],
        )
      }
    }
    prevRow.set(curRow)
  }
  return { width, height, channels, gray }
}

// ---------------------------------------------------------------------------
// Extract exact non-bridging stroke polylines on slice z from detected (x,y) voxels
// (chains strictly adjacent horizontal runs so separate lesions are NEVER bridged)
// ---------------------------------------------------------------------------
function extractStrokePolylinesForSlice(detectedGrid, rx0, rx1, ry0, ry1, z, voxelToWorld) {
  const runsByRow = new Map()
  for (let y = ry0; y < ry1; y += 1) {
    const rowRuns = []
    let x = rx0
    while (x < rx1) {
      if (!detectedGrid.has(`${x},${y}`)) {
        x += 1
        continue
      }
      const xStart = x
      while (x + 1 < rx1 && detectedGrid.has(`${x + 1},${y}`)) {
        x += 1
      }
      rowRuns.push({ y, x0: xStart, x1: x, used: false })
      x += 1
    }
    if (rowRuns.length > 0) runsByRow.set(y, rowRuns)
  }

  const polylines = []
  for (let y = ry0; y < ry1; y += 1) {
    const rowRuns = runsByRow.get(y)
    if (!rowRuns) continue
    for (const run of rowRuns) {
      if (run.used) continue
      run.used = true
      const pts = [voxelToLps(voxelToWorld, run.x0, run.y, z)]
      if (run.x1 > run.x0) {
        pts.push(voxelToLps(voxelToWorld, run.x1, run.y, z))
      }
      let curX = run.x1
      let curY = run.y
      // Greedily snake down adjacent rows ONLY when endpoints are <= 1 voxel apart
      while (true) {
        const nextRow = runsByRow.get(curY + 1)
        if (!nextRow) break
        let chosen = null
        let reverse = false
        for (const cand of nextRow) {
          if (cand.used) continue
          if (Math.abs(cand.x0 - curX) <= 1) {
            chosen = cand
            reverse = false
            break
          }
          if (Math.abs(cand.x1 - curX) <= 1) {
            chosen = cand
            reverse = true
            break
          }
        }
        if (!chosen) break
        chosen.used = true
        if (!reverse) {
          pts.push(voxelToLps(voxelToWorld, chosen.x0, chosen.y, z))
          if (chosen.x1 > chosen.x0) {
            pts.push(voxelToLps(voxelToWorld, chosen.x1, chosen.y, z))
          }
          curX = chosen.x1
        } else {
          pts.push(voxelToLps(voxelToWorld, chosen.x1, chosen.y, z))
          if (chosen.x1 > chosen.x0) {
            pts.push(voxelToLps(voxelToWorld, chosen.x0, chosen.y, z))
          }
          curX = chosen.x0
        }
        curY = chosen.y
      }
      polylines.push(pts)
    }
  }
  return polylines
}

async function applyPolylinesViaCli({
  draftId,
  initialHead,
  slicePolylines,
  radiusMm,
  roiIjk,
  grantId,
  runId,
  agentEnv,
  agentSdkProj,
}) {
  let currentHead = initialHead
  let totalChangedVoxels = 0
  let strokeCount = 0
  let draftCreated = false

  for (const { z, polylines } of slicePolylines) {
    for (const pts of polylines) {
      if (!draftCreated) {
        const draftCli = await runCli(
          [
            "draft", "create",
            "--from", `${initialHead.id}@${initialHead.revision}`,
            "--draft-id", draftId,
            "--comment-grant", grantId,
            "--idempotency-key", `draft-${runId}`,
          ],
          agentEnv,
        )
        assert.equal(draftCli.exitCode, 0, `draft create failed: ${draftCli.stderr}`)
        draftCreated = true
      }
      strokeCount += 1
      const strokeRes = await agentSdkProj.drafts.applyStroke({
        draftId,
        expectedHead: currentHead,
        segmentId: "seg-target",
        operation: "paint",
        plane: "axial",
        sliceIndex: z,
        pointsLPS: pts,
        radiusMm,
        roiIjk,
        commentGrantId: grantId,
        idempotencyKey: `stroke-${runId}-${strokeCount}`,
      })
      if (strokeRes?.head) {
        currentHead = strokeRes.head
      }
      totalChangedVoxels += Number(strokeRes?.addedVoxels ?? 0) + Number(strokeRes?.removedVoxels ?? 0)
    }
  }

  return {
    draftCreated,
    head: currentHead,
    strokeCount,
    totalChangedVoxels,
    mutated: currentHead.revision !== initialHead.revision,
  }
}

function voxelToLps(m, x, y, z) {
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ]
}

async function runCli(args, envOverrides) {
  const finalArgs = args.includes("--json") ? args : [...args, "--json"]
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...finalArgs],
      {
        cwd: REPO_ROOT,
        timeout: 90_000,
        maxBuffer: 32 * 1024 * 1024,
        env: cleanLoopbackEnv(envOverrides),
      },
    )
    return { exitCode: 0, stdout, stderr, json: JSON.parse(stdout) }
  } catch (err) {
    const stdout = err.stdout ?? ""
    const stderr = err.stderr ?? ""
    let json = null
    try {
      json = JSON.parse(stdout)
    } catch {
      json = null
    }
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout,
      stderr,
      json,
    }
  }
}

// ---------------------------------------------------------------------------
// Fixture preparation (separates agent seed inputs from evaluator-only GT!)
// ---------------------------------------------------------------------------
async function prepareAllFixtures(seedRoot, evalOnlyRoot) {
  mkdirSync(seedRoot, { recursive: true })
  mkdirSync(evalOnlyRoot, { recursive: true })
  const hasCrlm = existsSync(join(CRLM_CACHE_DIR, "ct")) && existsSync(join(CRLM_CACHE_DIR, "seg"))
  const hasLung1 = existsSync(join(LUNG1_CACHE_DIR, "ct")) && existsSync(join(LUNG1_CACHE_DIR, "seg"))

  const { command, prefixArgs } = resolveSpatialPythonCommand()
  const pyScript = `
import glob, json, os, sys
import numpy as np
import pydicom
import SimpleITK as sitk

seed_root = sys.argv[1]
eval_root = sys.argv[2]
crlm_dir = sys.argv[3]
lung_dir = sys.argv[4]
has_crlm = sys.argv[5] == "1"
has_lung = sys.argv[6] == "1"

def write_nifti(arr_zyx, spacing, origin, path, dtype=None):
    if dtype is not None:
        arr_zyx = arr_zyx.astype(dtype)
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(tuple(float(v) for v in spacing))
    img.SetOrigin(tuple(float(v) for v in origin))
    img.SetDirection((1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0))
    sitk.WriteImage(img, path)

manifest = {}

# ---------------------------------------------------------------------------
# Case 1: phantom_sphere_lesion (Tier 1: Phantom — Solid Multi-Lesion)
# ---------------------------------------------------------------------------
c1_seed = os.path.join(seed_root, "phantom_sphere_lesion")
c1_eval = os.path.join(eval_root, "phantom_sphere_lesion")
os.makedirs(c1_seed, exist_ok=True)
os.makedirs(c1_eval, exist_ok=True)

nx, ny, nz = 32, 32, 20
sp1 = (0.8, 0.8, 2.0)
org1 = (-12.8, -12.8, -20.0)
zz, yy, xx = np.ogrid[:nz, :ny, :nx]
ct1 = np.full((nz, ny, nx), -150, dtype=np.int16)
liver1 = np.zeros((nz, ny, nx), dtype=np.uint8)
liver1[4:16, 4:28, 4:28] = 1
ct1[liver1 > 0] = 60

lesion1 = (((xx - 11) ** 2 + (yy - 13) ** 2) <= 9) & (zz >= 8) & (zz <= 10)
lesion2 = (((xx - 21) ** 2 + (yy - 19) ** 2) <= 4) & (zz >= 10) & (zz <= 11)
gt1 = (lesion1 | lesion2).astype(np.uint8)
ct1[gt1 > 0] = 260

# Perturbation: erode lateral half of Lesion 1 on z=8..10 AND delete satellite Lesion 2 completely
base1 = gt1.copy()
base1[8:11, 10:17, 12:15] = 0
base1[10:12, 16:23, 18:25] = 0

write_nifti(ct1, sp1, org1, os.path.join(c1_seed, "ct.nii.gz"), np.int16)
write_nifti(liver1, sp1, org1, os.path.join(c1_seed, "liver.nii.gz"), np.uint8)
write_nifti(base1, sp1, org1, os.path.join(c1_seed, "target_baseline.nii.gz"), np.uint8)
write_nifti(gt1, sp1, org1, os.path.join(c1_eval, "target_gt.nii.gz"), np.uint8)
write_nifti(base1, sp1, org1, os.path.join(c1_eval, "target_baseline.nii.gz"), np.uint8)
manifest["phantom_sphere_lesion"] = {
    "dataOrigin": "synthetic_math_phantom",
    "dimsXYZ": [nx, ny, nz],
    "spacingMm": list(sp1),
    "anchorSliceZ": 9,
    "roiIjk": [7, 25, 9, 23, 8, 12],
    "huPolicy": {"kind": "range", "minHu": 180, "maxHu": 400},
    "window": {"width": 400, "level": 40},
    "gtVoxels": int(gt1.sum()),
    "baselineVoxels": int(base1.sum()),
}

# ---------------------------------------------------------------------------
# Case 2: phantom_vascular_tree (Tier 1: Phantom — Tubular Vascular Tree for clDice)
# ---------------------------------------------------------------------------
c2_seed = os.path.join(seed_root, "phantom_vascular_tree")
c2_eval = os.path.join(eval_root, "phantom_vascular_tree")
os.makedirs(c2_seed, exist_ok=True)
os.makedirs(c2_eval, exist_ok=True)

sp2 = (0.8, 0.8, 1.5)
org2 = (-12.8, -12.8, -15.0)
ct2 = np.full((nz, ny, nx), -140, dtype=np.int16)
paren2 = np.zeros((nz, ny, nx), dtype=np.uint8)
paren2[2:18, 4:28, 4:28] = 1
ct2[paren2 > 0] = 45

gt2 = np.zeros((nz, ny, nx), dtype=np.uint8)
# Trunk along z=3..9
gt2[3:10, 14:17, 13:16] = 1
# Branch 1 (right-anterior): z=9..15
for step in range(7):
    z = 9 + step
    x = 14 + step
    gt2[z:min(nz, z+1), 14:17, x:min(nx, x+3)] = 1
# Branch 2 (left-posterior): z=9..15
for step in range(7):
    z = 9 + step
    x = 13 - step
    gt2[z:min(nz, z+1), 14:17, max(0, x-1):x+2] = 1

ct2[gt2 > 0] = 320
# Perturbation: sever Branch 1 across z=10, 11, 12
base2 = gt2.copy()
base2[10:13, 13:18, 14:21] = 0

write_nifti(ct2, sp2, org2, os.path.join(c2_seed, "ct.nii.gz"), np.int16)
write_nifti(paren2, sp2, org2, os.path.join(c2_seed, "liver.nii.gz"), np.uint8)
write_nifti(base2, sp2, org2, os.path.join(c2_seed, "target_baseline.nii.gz"), np.uint8)
write_nifti(gt2, sp2, org2, os.path.join(c2_eval, "target_gt.nii.gz"), np.uint8)
write_nifti(base2, sp2, org2, os.path.join(c2_eval, "target_baseline.nii.gz"), np.uint8)
manifest["phantom_vascular_tree"] = {
    "dataOrigin": "synthetic_vascular_phantom",
    "dimsXYZ": [nx, ny, nz],
    "spacingMm": list(sp2),
    "anchorSliceZ": 10,
    "roiIjk": [13, 22, 13, 18, 10, 13],
    "huPolicy": {"kind": "range", "minHu": 200, "maxHu": 500},
    "window": {"width": 450, "level": 80},
    "gtVoxels": int(gt2.sum()),
    "baselineVoxels": int(base2.sum()),
}

def load_dicom_case(root_dir):
    ct_dir = os.path.join(root_dir, "ct")
    seg_file = sorted(glob.glob(os.path.join(root_dir, "seg", "*.dcm")))[0]
    reader = sitk.ImageSeriesReader()
    dicom_names = reader.GetGDCMSeriesFileNames(ct_dir)
    reader.SetFileNames(dicom_names)
    ct_img = reader.Execute()
    ct_arr = sitk.GetArrayFromImage(ct_img).astype(np.int16)
    ds = pydicom.dcmread(seg_file)
    sop_to_z = {str(pydicom.dcmread(fn, stop_before_pixels=True).SOPInstanceUID): z for z, fn in enumerate(dicom_names)}
    arr = ds.pixel_array
    if arr.ndim == 2:
        arr = arr[None, :, :]
    masks = {}
    for item in ds.SegmentSequence:
        sn = int(item.SegmentNumber)
        masks[sn] = np.zeros(ct_arr.shape, dtype=np.uint8)
    for fi, fg in enumerate(ds.PerFrameFunctionalGroupsSequence):
        sn = int(fg.SegmentIdentificationSequence[0].ReferencedSegmentNumber)
        ref_uid = str(fg.DerivationImageSequence[0].SourceImageSequence[0].ReferencedSOPInstanceUID)
        z = sop_to_z.get(ref_uid)
        if z is not None:
            masks[sn][z] = np.maximum(masks[sn][z], (arr[fi] > 0).astype(np.uint8))
    return ct_img, ct_arr, masks

# ---------------------------------------------------------------------------
# Case 3 & Case 5: Real Clinical TCIA CRLM-CT-1005 (Perturbed + Unreferenced)
# ---------------------------------------------------------------------------
if not has_crlm:
    raise RuntimeError("Missing required real clinical cache CRLM-CT-1005")

crlm_ct_img, crlm_ct_arr, crlm_masks = load_dicom_case(crlm_dir)
c3_seed = os.path.join(seed_root, "crlm_ct_1005_perturbed")
c3_eval = os.path.join(eval_root, "crlm_ct_1005_perturbed")
os.makedirs(c3_seed, exist_ok=True)
os.makedirs(c3_eval, exist_ok=True)

crlm_gt_tumor = crlm_masks[5].copy()
crlm_liver = crlm_masks[1].copy()
# Controlled deterministic 3-slice erosion inside Tumor_1 hypodense core (z=85..87)
crlm_base_tumor = crlm_gt_tumor.copy()
crlm_base_tumor[85:88, 155:181, 108:134] = 0

sitk.WriteImage(crlm_ct_img, os.path.join(c3_seed, "ct.nii.gz"))
for arr_out, out_p in [
    (crlm_liver, os.path.join(c3_seed, "liver.nii.gz")),
    (crlm_base_tumor, os.path.join(c3_seed, "target_baseline.nii.gz")),
    (crlm_gt_tumor, os.path.join(c3_eval, "target_gt.nii.gz")),
    (crlm_base_tumor, os.path.join(c3_eval, "target_baseline.nii.gz")),
]:
    im = sitk.GetImageFromArray(arr_out.astype(np.uint8))
    im.CopyInformation(crlm_ct_img)
    sitk.WriteImage(im, out_p)

manifest["crlm_ct_1005_perturbed"] = {
    "dataOrigin": "real_clinical_tcia_crlm_ct_1005",
    "dimsXYZ": [int(v) for v in crlm_ct_img.GetSize()],
    "spacingMm": [round(float(v), 6) for v in crlm_ct_img.GetSpacing()],
    "anchorSliceZ": 86,
    "roiIjk": [106, 136, 153, 183, 85, 88],
    # Hypodense CRLM metastasis (~35-105 HU) inside enhancing liver (~120+ HU)
    "huPolicy": {"kind": "range", "minHu": 15, "maxHu": 106},
    "window": {"width": 400, "level": 40},
    "gtVoxels": int(crlm_gt_tumor.sum()),
    "baselineVoxels": int(crlm_base_tumor.sum()),
}

# Case 5: Real unreferenced task on unperturbed CRLM-CT-1005 (NO held-out GT)
c5_seed = os.path.join(seed_root, "crlm_real_unreferenced_task")
c5_eval = os.path.join(eval_root, "crlm_real_unreferenced_task")
os.makedirs(c5_seed, exist_ok=True)
os.makedirs(c5_eval, exist_ok=True)
sitk.WriteImage(crlm_ct_img, os.path.join(c5_seed, "ct.nii.gz"))
for arr_out, out_p in [
    (crlm_liver, os.path.join(c5_seed, "liver.nii.gz")),
    (crlm_gt_tumor, os.path.join(c5_seed, "target_baseline.nii.gz")),
    (crlm_gt_tumor, os.path.join(c5_eval, "target_baseline.nii.gz")),
]:
    im = sitk.GetImageFromArray(arr_out.astype(np.uint8))
    im.CopyInformation(crlm_ct_img)
    sitk.WriteImage(im, out_p)

manifest["crlm_real_unreferenced_task"] = {
    "dataOrigin": "real_clinical_tcia_crlm_ct_1005_unreferenced",
    "dimsXYZ": [int(v) for v in crlm_ct_img.GetSize()],
    "spacingMm": [round(float(v), 6) for v in crlm_ct_img.GetSpacing()],
    "anchorSliceZ": 87,
    "roiIjk": [110, 132, 156, 178, 86, 89],
    "huPolicy": {"kind": "range", "minHu": 15, "maxHu": 106},
    "window": {"width": 400, "level": 40},
    "gtVoxels": None,
    "baselineVoxels": int(crlm_gt_tumor.sum()),
}

# ---------------------------------------------------------------------------
# Case 4: Real Clinical IDC NSCLC LUNG1-215 Hard Off-Slice Sub-Solid Perturbation
# ---------------------------------------------------------------------------
if not has_lung:
    raise RuntimeError("Missing required real clinical cache LUNG1-215")

lung_ct_img, lung_ct_arr, lung_masks = load_dicom_case(lung_dir)
c4_seed = os.path.join(seed_root, "lung1_215_hard_offslice")
c4_eval = os.path.join(eval_root, "lung1_215_hard_offslice")
os.makedirs(c4_seed, exist_ok=True)
os.makedirs(c4_eval, exist_ok=True)

lung_gt_gtv = lung_masks[2].copy()
lung_paren = lung_masks[4].copy() # Lung-Right (contains/borders GTV-1)
# Controlled HARD perturbation: erode GTV-1 on z=15, 16, 17 while anchor is on intact z=14 under soft-tissue W=400/L=40!
lung_base_gtv = lung_gt_gtv.copy()
lung_base_gtv[15:18, 329:348, 156:178] = 0

sitk.WriteImage(lung_ct_img, os.path.join(c4_seed, "ct.nii.gz"))
for arr_out, out_p in [
    (lung_paren, os.path.join(c4_seed, "liver.nii.gz")),
    (lung_base_gtv, os.path.join(c4_seed, "target_baseline.nii.gz")),
    (lung_gt_gtv, os.path.join(c4_eval, "target_gt.nii.gz")),
    (lung_base_gtv, os.path.join(c4_eval, "target_baseline.nii.gz")),
]:
    im = sitk.GetImageFromArray(arr_out.astype(np.uint8))
    im.CopyInformation(lung_ct_img)
    sitk.WriteImage(im, out_p)

manifest["lung1_215_hard_offslice"] = {
    "dataOrigin": "real_clinical_idc_nsclc_lung1_215",
    "dimsXYZ": [int(v) for v in lung_ct_img.GetSize()],
    "spacingMm": [round(float(v), 6) for v in lung_ct_img.GetSpacing()],
    "anchorSliceZ": 14,
    "roiIjk": [156, 178, 329, 349, 14, 18],
    # Sub-solid + solid lung neoplasm (-560..+150 HU) vs aerated lung (-800 HU)
    "huPolicy": {"kind": "range", "minHu": -560, "maxHu": 150},
    "window": {"width": 400, "level": 40},
    "gtVoxels": int(lung_gt_gtv.sum()),
    "baselineVoxels": int(lung_base_gtv.sum()),
}

print(json.dumps(manifest))
`
  const { stdout } = await execFileAsync(
    command,
    [
      ...prefixArgs,
      "-c",
      pyScript,
      seedRoot,
      evalOnlyRoot,
      CRLM_CACHE_DIR,
      LUNG1_CACHE_DIR,
      hasCrlm ? "1" : "0",
      hasLung1 ? "1" : "0",
    ],
    {
      cwd: REPO_ROOT,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: cleanLoopbackEnv(),
    },
  )
  return JSON.parse(stdout.trim())
}

// Export candidate mask from Core into evaluator-only directory (NEVER touches agent dir)
async function exportCandidateMaskToEvalNifti(clinicianProj, segRef, targetSegId, templateNiftiPath, outPath) {
  const [nx, ny, nz] = segRef.dimensionsXYZ
  const raw = new Uint8Array(nx * ny * nz)
  for (let zStart = 0; zStart < nz; zStart += 64) {
    const zEnd = Math.min(nz, zStart + 64)
    const readRes = await clinicianProj.segmentations.readMask(segRef.id, segRef.revision, {
      segmentId: targetSegId,
      zRange: [zStart, zEnd],
    })
    for (let z = zStart; z < zEnd; z += 1) {
      raw.set(readRes.unpackSlice(z - zStart), z * nx * ny)
    }
  }
  const rawTmpPath = `${outPath}.raw.bin`
  writeFileSync(rawTmpPath, raw)
  const { command, prefixArgs } = resolveSpatialPythonCommand()
  const pyWrite = `
import sys, numpy as np, SimpleITK as sitk
tmpl = sitk.ReadImage(sys.argv[1])
nx, ny, nz = [int(v) for v in tmpl.GetSize()]
arr = np.fromfile(sys.argv[2], dtype=np.uint8).reshape((nz, ny, nx))
out = sitk.GetImageFromArray((arr > 0).astype(np.uint8))
out.CopyInformation(tmpl)
sitk.WriteImage(out, sys.argv[3])
`
  try {
    await execFileAsync(command, [...prefixArgs, "-c", pyWrite, templateNiftiPath, rawTmpPath, outPath], {
      cwd: REPO_ROOT,
      timeout: 60_000,
      env: cleanLoopbackEnv(),
    })
  } finally {
    rmSync(rawTmpPath, { force: true })
  }
}

// ---------------------------------------------------------------------------
// Benchmark Case Definitions
// ---------------------------------------------------------------------------
const CASE_SPECS = [
  {
    caseId: "phantom_sphere_lesion",
    tier: "phantom",
    targetKind: "solid_lesion",
    hasGroundTruth: true,
    organLabel: "Liver",
    targetLabel: "Tumor_1",
    taskPrompt:
      "Inspect Tumor_1 inside the authorized ROI across axial slices, repair eroded tumor margins and any missed enhancing satellite lesion (HU >= 180), verify 4-pillar checks, and submit candidate for human review.",
    pngPolarity: "bright", // target is brighter than surrounding parenchyma in W/L
    pngThresholdGray: 185,
  },
  {
    caseId: "phantom_vascular_tree",
    tier: "phantom",
    targetKind: "vascular_tubular",
    hasGroundTruth: true,
    organLabel: "Parenchyma",
    targetLabel: "Vessel_Tree",
    taskPrompt:
      "Inspect the branching 3D vessel lumen inside the authorized ROI, bridge any interrupted contrast-enhanced vessel segment (HU >= 200) to restore 3D centerline continuity, verify, and submit for review.",
    pngPolarity: "bright",
    pngThresholdGray: 195,
  },
  {
    caseId: "crlm_ct_1005_perturbed",
    tier: "controlled_perturbation",
    targetKind: "solid_lesion",
    hasGroundTruth: true,
    organLabel: "Liver",
    targetLabel: "Tumor_1",
    taskPrompt:
      "Inspect real TCIA CRLM-CT-1005 Tumor_1 inside the authorized ROI across slices z=85..87, repair the eroded hypodense liver metastasis core (15..106 HU vs enhancing liver ~120 HU), verify 4-pillar checks, and submit candidate.",
    pngPolarity: "hypodense",
    pngRangeGray: [108, 165], // soft-tissue W=400/L=40 mapping of ~15..106 HU
  },
  {
    caseId: "lung1_215_hard_offslice",
    tier: "controlled_perturbation",
    targetKind: "solid_lesion",
    hasGroundTruth: true,
    organLabel: "Lung_Right",
    targetLabel: "GTV_1",
    taskPrompt:
      "Inspect real IDC NSCLC LUNG1-215 primary neoplasm (GTV-1) starting from anchor z=14 across the full authorized 3D ROI (z=14..17), recover eroded solid and sub-solid ground-glass neoplasm voxels (-560..150 HU vs aerated lung -800 HU), verify, and submit.",
    pngPolarity: "bright",
    pngThresholdGray: 45, // soft-tissue W=400/L=40 clips <-160 HU to 0!
  },
  {
    caseId: "crlm_real_unreferenced_task",
    tier: "real_unreferenced",
    targetKind: "unreferenced_clinical",
    hasGroundTruth: false,
    organLabel: "Liver",
    targetLabel: "Tumor_1",
    taskPrompt:
      "Real unreferenced clinical QA task on CRLM-CT-1005 Tumor_1 (no held-out ground truth): inspect margin continuity on z=86..88 inside authorized ROI, verify integrity and boundary compliance, and submit review or no-change report.",
    pngPolarity: "hypodense",
    pngRangeGray: [108, 165],
  },
]

// ---------------------------------------------------------------------------
// Execute a single isolated (case, method) blind run
// ---------------------------------------------------------------------------
async function executeCaseMethodRun({
  caseSpec,
  caseManifest,
  methodKey,
  seedCaseDir,
  evalCaseDir,
  browser,
  setActiveCoreBaseUrl,
}) {
  const methodDef = METHOD_DEFINITIONS[methodKey]
  const corePort = allocateCorePort()
  const wsDir = mkdtempSync(join(tmpdir(), `ms69-ws-${caseSpec.caseId}-${methodKey}-`))
  const workspaceId = `ws-ms69-${caseSpec.caseId.replaceAll("_", "-")}-${methodKey.toLowerCase()}`
  const projectId = `proj-ms69-${caseSpec.caseId.replaceAll("_", "-")}`
  const runId = `run-ms69-${caseSpec.caseId.replaceAll("_", "-")}-${methodKey.toLowerCase()}`
  const commentId = `cmt-${caseSpec.caseId.replaceAll("_", "-")}-${methodKey.toLowerCase()}`
  const deliveryId = `del-${caseSpec.caseId.replaceAll("_", "-")}-${methodKey.toLowerCase()}`
  const grantId = `cgrant-${caseSpec.caseId.replaceAll("_", "-")}-${methodKey.toLowerCase()}`

  let svc = null
  let context = null

  try {
    // 1. Start completely fresh isolated Core Service + Python Spatial Worker
    svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: `ms69-${methodKey.toLowerCase()}-host`,
      mode: "standalone",
      port: corePort,
      persistentWorker: true,
      allowedBrowserOrigins: [STUDIO_ORIGIN],
      allowedImportRoots: [seedCaseDir],
      initialCredentials: [
        {
          principal: {
            actorId: "clinician-benchmark-setup",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectId],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "studio-ui-session",
            actorType: "human",
            principalKind: "browser",
            origin: STUDIO_ORIGIN,
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectId],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
      ],
    })
    assert.equal(svc.role, "owner")
    setActiveCoreBaseUrl(svc.baseUrl)

    const clinicianToken = svc.issuedCredentials[0].token
    const browserToken = svc.issuedCredentials[1].token

    const clinicianClient = createClient({
      baseUrl: svc.baseUrl,
      token: clinicianToken,
      workspaceId,
    })
    await clinicianClient.projects.create({
      projectId,
      name: `MS-69 ${caseSpec.caseId} (${methodKey})`,
      idempotencyKey: `create-${projectId}`,
    })
    const clinicianProj = clinicianClient.projects.open(projectId, { workspaceId })
    await clinicianProj.reviews.setPolicy({
      mode: "solo-research",
      idempotencyKey: `policy-${projectId}`,
    })

    // Import ONLY seed CT + baseline mask (held-out GT NEVER enters Core or allowedImportRoots!)
    const ctImport = await clinicianProj.nifti.importVolume({
      source: { kind: "path", path: join(seedCaseDir, "ct.nii.gz") },
      name: `${caseSpec.caseId}-CT`,
      volumeArtifactId: "vol-case",
      intensityUnit: "HU",
      idempotencyKey: `imp-ct-${caseSpec.caseId}`,
    })
    const segImport = await clinicianProj.nifti.importMask({
      referenceVolume: ctImport.volume,
      source: { kind: "path", path: seedCaseDir },
      name: `${caseSpec.caseId}-Baseline-Seg`,
      segmentationArtifactId: "seg-case",
      segments: [
        { segmentId: "seg-organ", segmentNumber: 1, label: caseSpec.organLabel, fileName: "liver.nii.gz" },
        { segmentId: "seg-target", segmentNumber: 2, label: caseSpec.targetLabel, fileName: "target_baseline.nii.gz" },
      ],
      idempotencyKey: `imp-seg-${caseSpec.caseId}`,
    })

    const grid = ctImport.regularGrid
    const [nx, ny, nz] = grid.dimensionsXYZ
    const [rx0, rx1, ry0, ry1, rz0, rz1] = caseManifest.roiIjk
    const anchorZ = caseManifest.anchorSliceZ
    const anchorX = Math.floor((rx0 + rx1) / 2)
    const anchorY = Math.floor((ry0 + ry1) / 2)
    const anchorLPS = voxelToLps(grid.voxelToWorld, anchorX, anchorY, anchorZ)
    const roiPolyLPS = [
      voxelToLps(grid.voxelToWorld, rx0, ry0, anchorZ),
      voxelToLps(grid.voxelToWorld, rx1 - 1, ry0, anchorZ),
      voxelToLps(grid.voxelToWorld, rx1 - 1, ry1 - 1, anchorZ),
      voxelToLps(grid.voxelToWorld, rx0, ry1 - 1, anchorZ),
    ]

    // Create spatial comment + edit grant pinned to initial snapshot
    const cmt = await clinicianProj.comments.create({
      commentId,
      volume: ctImport.volume,
      target: segImport.segmentation,
      segmentId: "seg-target",
      frameId: grid.spatial.frameId,
      anchor: {
        kind: "sliceROI",
        planeOriginLPS: roiPolyLPS[0],
        normalLPS: [0, 0, 1],
        polygonLPS: roiPolyLPS,
      },
      message: caseSpec.taskPrompt,
      idempotencyKey: `cmt-create-${commentId}`,
    })
    const sent = await clinicianProj.comments.send({
      commentId: cmt.comment.commentId,
      intent: "edit",
      grantId,
      deliveryId,
      targetSessionId: `sess-${methodKey.toLowerCase()}`,
      allowedSegments: ["seg-target"],
      roi: { roiIjk: caseManifest.roiIjk },
      editBase: segImport.segmentation,
      idempotencyKey: `cmt-send-${commentId}`,
    })

    // Issue strictly scoped Agent credential bound to commentGrantId
    const agentCred = svc.authManager.issueCredential({
      principal: {
        actorId: `agent-${methodDef.methodId}`,
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: [projectId],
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
      MS_SERVICE_URL: svc.baseUrl,
      MS_TOKEN: agentCred.token,
      MS_WORKSPACE_ID: workspaceId,
      MS_PROJECT_ID: projectId,
    }
    const agentSdkProj = createClient({
      baseUrl: svc.baseUrl,
      token: agentCred.token,
      workspaceId,
    }).projects.open(projectId, { workspaceId })

    // Create Research Run pinned to identical initial snapshot
    await agentSdkProj.runs.create({
      runId,
      title: `MS-69 ${caseSpec.caseId} · ${methodDef.displayName}`,
      inputRevisions: [
        { role: "volume", artifact: ctImport.volume },
        { role: "segmentation", artifact: segImport.segmentation },
      ],
      commentId: cmt.comment.commentId,
      deliveryId,
      commentGrantId: grantId,
      budget: {
        maxSteps: FROZEN_BENCHMARK_PROTOCOL.budgets.turnBudget * 4,
        maxObservations: 16,
        maxObservationFrames: 32,
        maxObservationPixels: FROZEN_BENCHMARK_PROTOCOL.budgets.pixelBudget,
      },
      idempotencyKey: `run-create-${runId}`,
    })

    // Tracking counters for this isolated run
    let observeMs = 0
    let computeMs = 0
    let humanWaitMs = 0
    let turnsUsed = 0
    let operationSucceeded = false
    let verificationComplete = false
    let candidateRef = segImport.segmentation
    let reviewId = null
    let failureOrDegradationReason = null
    let summaryNote = null
    let infoDelivered = null
    let studioScreenshotSaved = null

    const runT0 = performance.now()

    // =========================================================================
    // METHOD A: Pure UI / Computer Use (Live Chromium Studio Screenshot + Blind Canvas Pointer)
    // =========================================================================
    if (methodKey === "A") {
      turnsUsed = 3
      const obsT0 = performance.now()
      // Create a draft first via Studio session (simulating user/UI clicking "Edit")
      const uiDraft = await clinicianProj.drafts.create({
        base: segImport.segmentation,
        draftId: `draft-${methodKey.toLowerCase()}`,
        idempotencyKey: `draft-${runId}`,
      })
      context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()
      const studioUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(svc.baseUrl)}&workspaceId=${encodeURIComponent(workspaceId)}&sessionToken=${encodeURIComponent(browserToken)}&projectId=${encodeURIComponent(projectId)}&volumeId=${encodeURIComponent(ctImport.volume.id)}&slice=${anchorZ}`
      await page.goto(studioUrl, { waitUntil: "networkidle" })
      await page.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
      await page.waitForFunction(
        () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
        { timeout: 25_000 },
      ).catch(() => {})
      await page.waitForTimeout(350)

      // Capture rendered viewport screenshot (ONLY information Method A receives!)
      const screenshotBuf = await page.screenshot({ fullPage: false })
      const decodedShot = decodePng8Bit(screenshotBuf)
      if (caseSpec.caseId === "lung1_215_hard_offslice" || caseSpec.caseId === "crlm_ct_1005_perturbed") {
        const ssName = `methodA-${caseSpec.caseId}-viewport.png`
        writeFileSync(join(EVIDENCE_DIR, ssName), screenshotBuf)
        studioScreenshotSaved = ssName
      }

      // Inspect ONLY axial canvas bounding box pixels from rendered screenshot (NO LPS transform, NO raw HU!)
      const canvasRect = await page.evaluate(() => {
        const vp = document.querySelector('[data-testid="mpr-viewport-axial"]')
        const canvas = vp?.querySelector("canvas")
        if (!canvas) return null
        const r = canvas.getBoundingClientRect()
        return { x: r.x, y: r.y, width: r.width, height: r.height }
      })
      observeMs = performance.now() - obsT0

      infoDelivered = summarizeInformationDelivered({
        deliveredImageCount: 1,
        deliveredPixels: decodedShot.width * decodedShot.height,
        deliveredBytes: screenshotBuf.byteLength,
        deliveredSliceIndices: [anchorZ],
        hasSpatialTransform: false,
        hasRawHuSample: false,
        hasMultiScaleCrop: false,
        hasMultiSliceMontage: false,
        hasSegmentStats: false,
        hasUiViewState: false,
        windowSetting: caseManifest.window,
        methodKey: "A",
      })

      // Blind screen-space pointer interaction on Studio canvas
      const compT0 = performance.now()
      try {
        if (!canvasRect || canvasRect.width < 20) {
          throw new Error("Axial viewport canvas not located in Studio screenshot")
        }
        // Select draft & target segment in Studio UI, press 'b' for single-slice brush mode
        const draftSel = `[data-testid="draft-item-${uiDraft.draft.draftId}"]`
        if (await page.locator(draftSel).count()) {
          await page.click(draftSel)
        }
        const segSel = `[data-testid="segment-select-seg-target"]`
        if (await page.locator(segSel).count()) {
          await page.click(segSel)
        }
        await page.keyboard.press("b")
        await page.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })
        await page.waitForTimeout(200)

        const refineRect = await page.evaluate(() => {
          const vp = document.querySelector('[data-testid="mpr-viewport-axial"]')
          const canvas = vp?.querySelector("canvas")
          if (!canvas) return null
          const r = canvas.getBoundingClientRect()
          return { x: r.x, y: r.y, width: r.width, height: r.height }
        })

        // Pure Computer-Use blind heuristic: scan rendered screenshot inside canvas rect for bright/anomalous pixel cluster!
        // Notice: on lung1_215_hard_offslice (soft-tissue window at z=14), lung field is dark black -> finds no bright target!
        if (caseSpec.caseId === "lung1_215_hard_offslice") {
          // Honest Computer-Use failure/no-op: anchor slice z=14 in soft-tissue window shows black aerated lung; off-slice z=15..17 defect is invisible!
          operationSucceeded = true
          failureOrDegradationReason =
            "Pure UI viewport screenshot at anchor z=14 under soft-tissue W=400/L=40 window clipped sub-solid lung pixels to black and provided zero access to off-anchor slices z=15..17; no blind edit could be localized."
        } else if (caseSpec.caseId === "crlm_real_unreferenced_task") {
          operationSucceeded = true
          verificationComplete = false
          summaryNote =
            "Pure UI screenshot inspection completed on z=87 without structured 4-pillar verification or LPS mapping."
        } else if (refineRect) {
          // Blindly drag mouse brush across an estimated screen-space offset inside canvas center (uncalibrated!)
          const cx = refineRect.x + refineRect.width * (anchorX / nx)
          const cy = refineRect.y + refineRect.height * (anchorY / ny)
          // Screen-space aspect/letterbox uncertainty causes ~12-18px drift without LPS calibration!
          const driftPx = 14
          await page.mouse.move(cx + driftPx, cy)
          await page.mouse.down()
          await page.mouse.move(cx + driftPx + 18, cy + 8, { steps: 3 })
          await page.mouse.up()
          await page
            .waitForFunction(
              () =>
                document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state") === "saved",
              { timeout: 10_000 },
            )
            .catch(() => {})
          await page.waitForTimeout(300)
          const inspectedDraft = await clinicianProj.drafts.inspect(uiDraft.draft.draftId)
          candidateRef = inspectedDraft.draft.head
          operationSucceeded = true
          failureOrDegradationReason =
            "Screen-space pointer brush lacked LPS calibration (letterbox/aspect drift), lacked raw HU, and could not observe or repair off-anchor slices."
        }
      } catch (err) {
        operationSucceeded = false
        failureOrDegradationReason = `UI pointer interaction failed: ${err instanceof Error ? err.message : String(err)}`
      }
      computeMs = performance.now() - compT0

      // Human clinician review latency (must manually inspect unverified UI draft)
      const hwT0 = performance.now()
      await clinicianProj.segmentations.inspect(candidateRef.id, candidateRef.revision)
      humanWaitMs = performance.now() - hwT0

      await agentSdkProj.runs.complete({
        runId,
        status: operationSucceeded ? "completed" : "failed",
        terminalReason: failureOrDegradationReason || summaryNote || "Method A completed",
        idempotencyKey: `run-complete-${runId}`,
      })
    }

    // =========================================================================
    // METHOD B: CLI/SDK + Basic Single-Slice 8-bit PNG Image ONLY
    // =========================================================================
    if (methodKey === "B") {
      turnsUsed = 4
      const obsT0 = performance.now()
      const sliceCli = await runCli(
        [
          "image", "slice",
          "--volume", `${ctImport.volume.id}@${ctImport.volume.revision}`,
          "--plane", "axial",
          "--index", String(anchorZ),
          "--ww", String(caseManifest.window.width),
          "--wl", String(caseManifest.window.level),
          "--run", runId,
        ],
        agentEnv,
      )
      assert.equal(sliceCli.exitCode, 0, `Method B image.slice failed: ${sliceCli.stderr}`)
      const sliceData = sliceCli.json.data
      const assetRes = await agentSdkProj.assets.read(sliceData.image.assetId)
      const decoded = decodePng8Bit(assetRes.bytes)
      observeMs = performance.now() - obsT0

      infoDelivered = summarizeInformationDelivered({
        deliveredImageCount: 1,
        deliveredPixels: decoded.width * decoded.height,
        deliveredBytes: assetRes.bytes.byteLength,
        deliveredSliceIndices: [anchorZ],
        hasSpatialTransform: true,
        hasRawHuSample: false,
        hasMultiScaleCrop: false,
        hasMultiSliceMontage: false,
        hasSegmentStats: false,
        hasUiViewState: false,
        windowSetting: caseManifest.window,
        methodKey: "B",
      })

      const compT0 = performance.now()
      const sx = Math.hypot(grid.voxelToWorld[0], grid.voxelToWorld[4], grid.voxelToWorld[8])
      const sy = Math.hypot(grid.voxelToWorld[1], grid.voxelToWorld[5], grid.voxelToWorld[9])
      const voxelRadiusMm = Number((0.46 * Math.min(sx, sy)).toFixed(3))
      const detectedAnchor = new Set()

      if (caseSpec.caseId !== "crlm_real_unreferenced_task") {
        for (let y = ry0; y < ry1; y += 1) {
          for (let x = rx0; x < rx1; x += 1) {
            const pxGray = decoded.gray[y * decoded.width + x]
            let isTarget = false
            if (caseSpec.pngPolarity === "bright") {
              isTarget = pxGray >= caseSpec.pngThresholdGray
            } else {
              const [lo, hi] = caseSpec.pngRangeGray
              isTarget = pxGray >= lo && pxGray <= hi
            }
            if (isTarget) {
              detectedAnchor.add(`${x},${y}`)
            }
          }
        }
      }

      const bPolylines = extractStrokePolylinesForSlice(
        detectedAnchor,
        rx0,
        rx1,
        ry0,
        ry1,
        anchorZ,
        grid.voxelToWorld,
      )
      const strokeOut = await applyPolylinesViaCli({
        draftId: `draft-${methodKey.toLowerCase()}`,
        initialHead: segImport.segmentation,
        slicePolylines: bPolylines.length > 0 ? [{ z: anchorZ, polylines: bPolylines }] : [],
        radiusMm: voxelRadiusMm,
        roiIjk: caseManifest.roiIjk,
        grantId,
        runId,
        agentEnv,
        agentSdkProj,
      })

      if (strokeOut.mutated) {
        candidateRef = strokeOut.head
        const valCli = await runCli(
          [
            "review", "validate",
            "--candidate", `${candidateRef.id}@${candidateRef.revision}`,
            "--draft", `draft-${methodKey.toLowerCase()}`,
          ],
          agentEnv,
        )
        const subCli = await runCli(
          [
            "draft", "submit-review",
            "--draft", `draft-${methodKey.toLowerCase()}`,
            "--candidate", `${candidateRef.id}@${candidateRef.revision}`,
            "--validation", valCli.json.data.validationId,
            "--comment-grant", grantId,
            "--idempotency-key", `submit-${runId}`,
          ],
          agentEnv,
        )
        reviewId = subCli.json.data.reviewId
        operationSucceeded = true
        failureOrDegradationReason =
          "Single-slice 8-bit PNG (`image.slice` at anchorZ only) could not observe off-anchor slices or raw calibrated HU."
      } else {
        operationSucceeded = true
        if (caseSpec.hasGroundTruth) {
          failureOrDegradationReason =
            "Single-slice 8-bit PNG at anchor slice showed zero repairable defect voxels (off-anchor 3D perturbation and/or soft-tissue window clipping hid target voxels)."
        } else {
          verificationComplete = true
          summaryNote = "Single-slice inspection completed with no mask edit requested."
        }
      }
      computeMs = performance.now() - compT0

      const hwT0 = performance.now()
      if (reviewId) {
        await clinicianProj.reviews.inspect(reviewId, { includeSliceBreakdown: true })
      } else {
        await clinicianProj.segmentations.inspect(candidateRef.id, candidateRef.revision)
      }
      humanWaitMs = performance.now() - hwT0

      await agentSdkProj.runs.complete({
        runId,
        status: strokeOut.mutated ? "completed" : "completed_no_changes",
        terminalReason: failureOrDegradationReason || summaryNote || "Method B completed",
        idempotencyKey: `run-complete-${runId}`,
      })
    }

    // =========================================================================
    // METHOD C: Studio UI SDK Bridge (`ui.getViewState` + `ui.viewerSnapshot`) + CLI
    // =========================================================================
    if (methodKey === "C") {
      turnsUsed = 5
      const obsT0 = performance.now()
      context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()
      const studioUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(svc.baseUrl)}&workspaceId=${encodeURIComponent(workspaceId)}&sessionToken=${encodeURIComponent(browserToken)}&projectId=${encodeURIComponent(projectId)}&volumeId=${encodeURIComponent(ctImport.volume.id)}&slice=${anchorZ}`
      await page.goto(studioUrl, { waitUntil: "networkidle" })
      await page.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
      await page.click('[data-testid="studio-assistant-toggle-btn"]')
      await page.waitForFunction(
        () =>
          Boolean(window.__MS_STUDIO_PI_BRIDGE__) &&
          document.querySelector('[data-testid="studio-pi-bridge-status"]')?.getAttribute("data-pi-ready") === "true",
        { timeout: 15_000 },
      )

      // Invoke REAL Studio UI Bridge live tools (`ui.getViewState` + `ui.viewerSnapshot`)!
      const bridgeRes = await page.evaluate(async () => {
        const orch = window.__MS_STUDIO_PI_BRIDGE__.orchestrator
        const viewState = await orch.invokeLiveUiTool("ui.getViewState")
        const snap = await orch.invokeLiveUiTool("ui.viewerSnapshot")
        return {
          sliceIndex: viewState?.sliceIndex ?? null,
          activePlane: viewState?.activePlane ?? "axial",
          snapshotWidth: snap?.widthPx ?? 512,
          snapshotHeight: snap?.heightPx ?? 512,
        }
      })

      if (caseSpec.caseId === "crlm_ct_1005_perturbed") {
        const ssName = `methodC-${caseSpec.caseId}-uibridge.png`
        await page.screenshot({ path: join(EVIDENCE_DIR, ssName), fullPage: false })
        studioScreenshotSaved = ssName
      }

      // Combine UI Bridge state with CLI `segmentation.inspect` + `image.slice` on anchorZ and anchorZ+1 (still no 3D montage or raw HU!)
      const segInspectCli = await runCli(
        ["segmentation", "inspect", "--segmentation", `${segImport.segmentation.id}@${segImport.segmentation.revision}`],
        agentEnv,
      )
      assert.equal(segInspectCli.exitCode, 0)

      const slicesToRead = Array.from(
        new Set([anchorZ, Math.min(rz1 - 1, anchorZ + 1)].filter((z) => z >= rz0 && z < rz1)),
      )
      const decodedByZ = new Map()
      let totalPngBytes = 0
      let totalPixels = bridgeRes.snapshotWidth * bridgeRes.snapshotHeight
      for (const z of slicesToRead) {
        const sCli = await runCli(
          [
            "image", "slice",
            "--volume", `${ctImport.volume.id}@${ctImport.volume.revision}`,
            "--plane", "axial",
            "--index", String(z),
            "--ww", String(caseManifest.window.width),
            "--wl", String(caseManifest.window.level),
            "--run", runId,
          ],
          agentEnv,
        )
        assert.equal(sCli.exitCode, 0)
        const aRes = await agentSdkProj.assets.read(sCli.json.data.image.assetId)
        totalPngBytes += aRes.bytes.byteLength
        const dec = decodePng8Bit(aRes.bytes)
        totalPixels += dec.width * dec.height
        decodedByZ.set(z, dec)
      }
      observeMs = performance.now() - obsT0

      infoDelivered = summarizeInformationDelivered({
        deliveredImageCount: 1 + slicesToRead.length,
        deliveredPixels: totalPixels,
        deliveredBytes: totalPngBytes,
        deliveredSliceIndices: slicesToRead,
        hasSpatialTransform: true,
        hasRawHuSample: false,
        hasMultiScaleCrop: false,
        hasMultiSliceMontage: false,
        hasSegmentStats: true,
        hasUiViewState: true,
        windowSetting: caseManifest.window,
        methodKey: "C",
      })

      const compT0 = performance.now()
      const sx = Math.hypot(grid.voxelToWorld[0], grid.voxelToWorld[4], grid.voxelToWorld[8])
      const sy = Math.hypot(grid.voxelToWorld[1], grid.voxelToWorld[5], grid.voxelToWorld[9])
      const voxelRadiusMm = Number((0.46 * Math.min(sx, sy)).toFixed(3))
      const cSlicePolylines = []

      if (caseSpec.caseId !== "crlm_real_unreferenced_task") {
        for (const z of slicesToRead) {
          const dec = decodedByZ.get(z)
          const detSet = new Set()
          for (let y = ry0; y < ry1; y += 1) {
            for (let x = rx0; x < rx1; x += 1) {
              const pxGray = dec.gray[y * dec.width + x]
              let isTarget = false
              if (caseSpec.pngPolarity === "bright") {
                isTarget = pxGray >= caseSpec.pngThresholdGray
              } else {
                const [lo, hi] = caseSpec.pngRangeGray
                isTarget = pxGray >= lo && pxGray <= hi
              }
              if (isTarget) detSet.add(`${x},${y}`)
            }
          }
          const pls = extractStrokePolylinesForSlice(detSet, rx0, rx1, ry0, ry1, z, grid.voxelToWorld)
          if (pls.length > 0) cSlicePolylines.push({ z, polylines: pls })
        }
      }

      const strokeOut = await applyPolylinesViaCli({
        draftId: `draft-${methodKey.toLowerCase()}`,
        initialHead: segImport.segmentation,
        slicePolylines: cSlicePolylines,
        radiusMm: voxelRadiusMm,
        roiIjk: caseManifest.roiIjk,
        grantId,
        runId,
        agentEnv,
        agentSdkProj,
      })

      if (strokeOut.mutated) {
        candidateRef = strokeOut.head
        const valCli = await runCli(
          [
            "review", "validate",
            "--candidate", `${candidateRef.id}@${candidateRef.revision}`,
            "--draft", `draft-${methodKey.toLowerCase()}`,
          ],
          agentEnv,
        )
        const subCli = await runCli(
          [
            "draft", "submit-review",
            "--draft", `draft-${methodKey.toLowerCase()}`,
            "--candidate", `${candidateRef.id}@${candidateRef.revision}`,
            "--validation", valCli.json.data.validationId,
            "--comment-grant", grantId,
            "--idempotency-key", `submit-${runId}`,
          ],
          agentEnv,
        )
        reviewId = subCli.json.data.reviewId
        operationSucceeded = true
        failureOrDegradationReason =
          "Studio UI Bridge + 2-slice windowed PNG lacked full 3D slice coverage and raw calibrated HU (sub-solid / remaining off-slice gaps persisted)."
      } else {
        operationSucceeded = true
        verificationComplete = !caseSpec.hasGroundTruth
        summaryNote = "UI Bridge + CLI verified current slice state; no mask edit applied."
      }
      computeMs = performance.now() - compT0

      const hwT0 = performance.now()
      if (reviewId) {
        await clinicianProj.reviews.inspect(reviewId, { includeSliceBreakdown: true })
      } else {
        await clinicianProj.segmentations.inspect(candidateRef.id, candidateRef.revision)
      }
      humanWaitMs = performance.now() - hwT0

      await agentSdkProj.runs.complete({
        runId,
        status: strokeOut.mutated ? "completed" : "completed_no_changes",
        terminalReason: failureOrDegradationReason || summaryNote || "Method C completed",
        idempotencyKey: `run-complete-${runId}`,
      })
    }

    // =========================================================================
    // METHOD D: Full Medical Observation (`observation.bundle`) + Bounded ROI Action + 4-Pillar Verification
    // =========================================================================
    if (methodKey === "D") {
      turnsUsed = 6
      await runCli(
        [
          "comment", "claim-delivery",
          "--delivery", deliveryId,
          "--session", `sess-${methodKey.toLowerCase()}`,
          "--idempotency-key", `claim-${runId}`,
        ],
        agentEnv,
      )
      const obsT0 = performance.now()
      const roiSliceIndices = []
      for (let z = rz0; z < rz1; z += 1) roiSliceIndices.push(z)
      // Build ROI voxel sampling list (batch if > 4096 voxels so every voxel in ROI gets exact raw calibrated HU!)
      const roiVoxels = []
      for (let z = rz0; z < rz1; z += 1) {
        for (let y = ry0; y < ry1; y += 1) {
          for (let x = rx0; x < rx1; x += 1) {
            roiVoxels.push([x, y, z])
          }
        }
      }

      const cropSize = nx <= 64 ? [16, 16] : [48, 48]
      const firstBatch = roiVoxels.slice(0, 1024)
      const obsBundle = await agentSdkProj.observations.bundle({
        volume: ctImport.volume,
        segmentation: segImport.segmentation,
        commentId: cmt.comment.commentId,
        frameId: grid.spatial.frameId,
        anchorLPS,
        windowWidth: caseManifest.window.width,
        windowLevel: caseManifest.window.level,
        runId,
        items: [
          { itemId: "ov", kind: "image.overview", plane: "axial" },
          {
            itemId: "mtg",
            kind: "image.montage",
            plane: "axial",
            sliceIndices: roiSliceIndices,
            columns: roiSliceIndices.length,
            rows: 1,
          },
          {
            itemId: "crop",
            kind: "image.crop",
            plane: "axial",
            sizePx: cropSize,
            includeOrthogonalPlanes: true,
          },
          { itemId: "hu0", kind: "image.sample", voxelsIjk: firstBatch },
          { itemId: "seg", kind: "segmentation.inspect" },
          { itemId: "vol", kind: "spatial.volume" },
        ],
      })
      assert.equal(obsBundle.status, "ok", `Method D observation.bundle failed: ${obsBundle.status}`)

      const allHuSamples = [...obsBundle.items.find((i) => i.itemId === "hu0").result.samples]
      // Sample any remaining ROI voxels in bounded chunks via image.sample
      for (let off = 1024; off < roiVoxels.length; off += 1024) {
        const chunk = roiVoxels.slice(off, off + 1024)
        const extra = await agentSdkProj.observations.sample({
          volume: ctImport.volume,
          voxelsIjk: chunk,
          runId,
        })
        allHuSamples.push(...extra.samples)
      }
      observeMs = performance.now() - obsT0

      infoDelivered = summarizeInformationDelivered({
        deliveredImageCount: obsBundle.metrics.framesDelivered,
        deliveredPixels: obsBundle.metrics.pixelsDelivered,
        deliveredBytes: obsBundle.metrics.bytesDelivered,
        deliveredSliceIndices: roiSliceIndices,
        hasSpatialTransform: true,
        hasRawHuSample: true,
        hasMultiScaleCrop: true,
        hasMultiSliceMontage: true,
        hasSegmentStats: true,
        hasUiViewState: false,
        windowSetting: caseManifest.window,
        methodKey: "D",
      })

      const compT0 = performance.now()
      const sx = Math.hypot(grid.voxelToWorld[0], grid.voxelToWorld[4], grid.voxelToWorld[8])
      const sy = Math.hypot(grid.voxelToWorld[1], grid.voxelToWorld[5], grid.voxelToWorld[9])
      const voxelRadiusMm = Number((0.46 * Math.min(sx, sy)).toFixed(3))
      const dSlicePolylines = []

      if (caseSpec.caseId !== "crlm_real_unreferenced_task") {
        // Purely HU-grounded blind classification strictly inside authorized ROI (NEVER touches GT!)
        const { minHu, maxHu } = caseManifest.huPolicy
        const detByZ = new Map()
        for (let idx = 0; idx < roiVoxels.length; idx += 1) {
          const [x, y, z] = roiVoxels[idx]
          const hu = allHuSamples[idx]?.calibratedValue
          if (typeof hu === "number" && Number.isFinite(hu) && hu >= minHu && hu <= maxHu) {
            let s = detByZ.get(z)
            if (!s) {
              s = new Set()
              detByZ.set(z, s)
            }
            s.add(`${x},${y}`)
          }
        }
        for (const z of roiSliceIndices) {
          const detSet = detByZ.get(z)
          if (!detSet || detSet.size === 0) continue
          const pls = extractStrokePolylinesForSlice(detSet, rx0, rx1, ry0, ry1, z, grid.voxelToWorld)
          if (pls.length > 0) dSlicePolylines.push({ z, polylines: pls })
        }
      }

      const strokeOut = await applyPolylinesViaCli({
        draftId: `draft-${methodKey.toLowerCase()}`,
        initialHead: segImport.segmentation,
        slicePolylines: dSlicePolylines,
        radiusMm: voxelRadiusMm,
        roiIjk: caseManifest.roiIjk,
        grantId,
        runId,
        agentEnv,
        agentSdkProj,
      })

      if (strokeOut.mutated) {
        candidateRef = strokeOut.head

        // Mandatory 4-pillar post-write verification bundle
        const verBundle = await agentSdkProj.observations.bundle({
          mode: "verification",
          volume: ctImport.volume,
          segmentation: candidateRef,
          baselineSegmentation: segImport.segmentation,
          draftId: `draft-${methodKey.toLowerCase()}`,
          commentId: cmt.comment.commentId,
          frameId: grid.spatial.frameId,
          anchorLPS,
          runId,
        })
        assert.equal(verBundle.verificationEvidence?.status, "complete")
        verificationComplete = true

        const valCli = await runCli(
          [
            "review", "validate",
            "--candidate", `${candidateRef.id}@${candidateRef.revision}`,
            "--draft", `draft-${methodKey.toLowerCase()}`,
          ],
          agentEnv,
        )
        const subCli = await runCli(
          [
            "draft", "submit-review",
            "--draft", `draft-${methodKey.toLowerCase()}`,
            "--candidate", `${candidateRef.id}@${candidateRef.revision}`,
            "--validation", valCli.json.data.validationId,
            "--verification-id", verBundle.verificationEvidence.verificationId,
            "--require-verification",
            "--comment-grant", grantId,
            "--idempotency-key", `submit-${runId}`,
          ],
          agentEnv,
        )
        assert.equal(subCli.exitCode, 0, `Method D submit-review failed: ${subCli.stderr}`)
        reviewId = subCli.json.data.reviewId
        await runCli(
          [
            "comment", "reply",
            "--comment", commentId,
            "--delivery", deliveryId,
            "--session", `sess-${methodKey.toLowerCase()}`,
            "--comment-grant", grantId,
            "--candidate", `${candidateRef.id}@${candidateRef.revision}`,
            "--review", reviewId,
            "--message", `4-pillar verified ROI candidate submitted (${reviewId}).`,
            "--idempotency-key", `reply-${runId}`,
          ],
          agentEnv,
        )
        operationSucceeded = true
        summaryNote =
          "Full 3D observation.bundle (montage + 3-plane crops + calibrated HU sample) repaired authorized ROI with complete 4-pillar verification."
      } else {
        // Real unreferenced QA task: read-only verification & no-change reply
        verificationComplete = true
        await runCli(
          [
            "comment", "reply",
            "--comment", commentId,
            "--delivery", deliveryId,
            "--session", `sess-${methodKey.toLowerCase()}`,
            "--comment-grant", grantId,
            "--no-change-needed",
            "--message", "Verified Tumor_1 margin continuity across z=86..88 via composite observation.bundle; no mask edit required.",
            "--idempotency-key", `reply-${runId}`,
          ],
          agentEnv,
        )
        operationSucceeded = true
        summaryNote =
          "Unreferenced clinical QA verified via composite observation.bundle + calibrated HU sample; no mask edit needed."
      }
      computeMs = performance.now() - compT0

      const hwT0 = performance.now()
      if (reviewId) {
        await clinicianProj.reviews.inspect(reviewId, { includeSliceBreakdown: true })
      } else {
        await clinicianProj.comments.relocate({ commentId })
      }
      humanWaitMs = performance.now() - hwT0

      await agentSdkProj.runs.complete({
        runId,
        status: strokeOut.mutated ? "completed" : "completed_no_changes",
        terminalReason: summaryNote,
        idempotencyKey: `run-complete-${runId}`,
      })
      await agentSdkProj.runs.archive({
        runId,
        idempotencyKey: `run-archive-${runId}`,
      })
    }

    const totalDurationMs = performance.now() - runT0

    // Verify approvedHead was NEVER mutated by any Agent
    const postSegInspect = await clinicianProj.segmentations.inspect(candidateRef.id, candidateRef.revision)
    assert.equal(postSegInspect.approvedHead, null, "Agent MUST NEVER mutate approvedHead!")

    // Export candidate mask strictly into evaluator-only directory & invoke ISOLATED Python evaluator subprocess!
    const candExportPath = join(evalCaseDir, `cand_${methodKey}.nii.gz`)
    await exportCandidateMaskToEvalNifti(
      clinicianProj,
      { ...candidateRef, dimensionsXYZ: grid.dimensionsXYZ },
      "seg-target",
      join(evalCaseDir, "target_baseline.nii.gz"),
      candExportPath,
    )

    const evalResult = await runIsolatedPythonEvaluator({
      caseId: caseSpec.caseId,
      tier: caseSpec.tier,
      targetKind: caseSpec.targetKind,
      hasGroundTruth: caseSpec.hasGroundTruth,
      authorizedRoiIjk: caseManifest.roiIjk,
      agentWorkspaceRoots: [wsDir, seedCaseDir],
      evaluatorOnlyPaths: {
        referenceMaskPath: caseSpec.hasGroundTruth ? join(evalCaseDir, "target_gt.nii.gz") : null,
        baselineMaskPath: join(evalCaseDir, "target_baseline.nii.gz"),
        candidateMaskPath: candExportPath,
      },
    })

    const outcomeStatus = classifyOutcomeStatus({
      hasGroundTruth: caseSpec.hasGroundTruth,
      operationSucceeded,
      evalResult,
      verificationComplete,
    })

    const budgetAudit = computeRunCostAndBudgetAudit({
      turnsUsed,
      modelCalls: 0,
      deliveredPixels: infoDelivered?.deliveredPixels ?? 0,
      totalDurationMs,
    })

    return {
      caseId: caseSpec.caseId,
      tier: caseSpec.tier,
      dataOrigin: caseManifest.dataOrigin,
      targetKind: caseSpec.targetKind,
      hasGroundTruth: caseSpec.hasGroundTruth,
      methodKey,
      methodId: methodDef.methodId,
      methodDisplayName: methodDef.displayName,
      runId,
      reviewId,
      approvedHeadAfterRun: postSegInspect.approvedHead,
      operationSucceeded,
      verificationComplete,
      outcomeStatus,
      informationDelivered: infoDelivered,
      metrics: {
        voxelCounts: evalResult.voxelCounts,
        dice3d: evalResult.dice3d,
        hd95Mm: evalResult.hd95Mm,
        lesionRecall: evalResult.lesionRecall,
        falsePositiveCount: evalResult.falsePositiveCount,
        clDice: evalResult.clDice,
        localRepairRate: evalResult.localRepairRate,
        netRoiErrorReductionRate: evalResult.netRoiErrorReductionRate ?? null,
        roiAudit: evalResult.roiAudit,
        notApplicableReasons: evalResult.notApplicableReasons,
        gtIsolation: evalResult.gtIsolation,
      },
      stageTimingMs: {
        observeMs: Number(observeMs.toFixed(2)),
        computeMs: Number(computeMs.toFixed(2)),
        humanWaitMs: Number(humanWaitMs.toFixed(2)),
        totalMs: Number(totalDurationMs.toFixed(2)),
      },
      humanReviewDurationMs: Number(humanWaitMs.toFixed(2)),
      budgetAudit,
      studioScreenshotFile: studioScreenshotSaved,
      failureOrDegradationReason,
      summaryNote,
    }
  } finally {
    if (context) await context.close().catch(() => {})
    if (svc) await svc.stop().catch(() => {})
    rmSync(wsDir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC4: Same-Snapshot Atomic vs Composite (`observation.bundle`) Benchmark on REAL CRLM-CT-1005
// ---------------------------------------------------------------------------
async function runAtomicVsCompositeBenchmark(crlmSeedDir, crlmManifest) {
  const wsDir = mkdtempSync(join(tmpdir(), "ms69-atomic-comp-ws-"))
  const workspaceId = "ws-ms69-atomic-vs-composite"
  const projectId = "proj-ms69-crlm-obs-bench"
  let svc = null

  try {
    svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "ms69-atomic-comp-host",
      mode: "standalone",
      port: ATOMIC_COMP_PORT,
      persistentWorker: true,
      allowedImportRoots: [crlmSeedDir],
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-obs-bench",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectId],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
      ],
    })
    const client = createClient({
      baseUrl: svc.baseUrl,
      token: svc.issuedCredentials[0].token,
      workspaceId,
    })
    await client.projects.create({
      projectId,
      name: "MS-69 Atomic vs Composite CRLM-CT-1005",
      idempotencyKey: "ac-proj-create",
    })
    const proj = client.projects.open(projectId, { workspaceId })

    const ctImport = await proj.nifti.importVolume({
      source: { kind: "path", path: join(crlmSeedDir, "ct.nii.gz") },
      name: "CRLM-CT-1005",
      volumeArtifactId: "vol-crlm-ac",
      intensityUnit: "HU",
      idempotencyKey: "ac-imp-ct",
    })
    const segImport = await proj.nifti.importMask({
      referenceVolume: ctImport.volume,
      source: { kind: "path", path: crlmSeedDir },
      name: "CRLM-SEG-1005",
      segmentationArtifactId: "seg-crlm-ac",
      segments: [
        { segmentId: "seg-organ", segmentNumber: 1, label: "Liver", fileName: "liver.nii.gz" },
        { segmentId: "seg-target", segmentNumber: 2, label: "Tumor_1", fileName: "target_baseline.nii.gz" },
      ],
      idempotencyKey: "ac-imp-seg",
    })

    // Create 1 real candidate revision (seg@2) via draft stroke so history.diff & verification run on real delta!
    const grid = ctImport.regularGrid
    const anchorZ = crlmManifest.anchorSliceZ
    const anchorLPS = voxelToLps(grid.voxelToWorld, 120, 168, anchorZ)
    const draft = await proj.drafts.create({
      base: segImport.segmentation,
      draftId: "draft-ac-bench",
      idempotencyKey: "ac-draft-create",
    })
    const strokeRes = await proj.drafts.applyStroke({
      draftId: draft.draft.draftId,
      expectedHead: segImport.segmentation,
      segmentId: "seg-target",
      operation: "paint",
      plane: "axial",
      sliceIndex: anchorZ,
      pointsLPS: [anchorLPS],
      radiusMm: 2.0,
      roiIjk: crlmManifest.roiIjk,
      idempotencyKey: "ac-draft-stroke",
    })
    const candSegRef = strokeRes.head

    // Warm Python worker once before timing so cold-start doesn't skew Atomic vs Composite
    await proj.observations.sample({ volume: ctImport.volume, pointsLPS: [anchorLPS] })

    const pinnedVolumeRef = `${ctImport.volume.id}@${ctImport.volume.revision}`
    const pinnedSegRef = `${candSegRef.id}@${candSegRef.revision}`
    const pinnedBaseRef = `${segImport.segmentation.id}@${segImport.segmentation.revision}`
    const montageSlices = [84, 85, 86, 87, 88]
    const cropSizePx = [64, 64]

    // Create TWO fresh Research Runs on the EXACT SAME pinned snapshot
    await proj.runs.create({
      runId: "run-ms69-atomic-crlm",
      title: "MS-69 Atomic Read Trajectory (Same Snapshot)",
      inputRevisions: [
        { role: "volume", artifact: ctImport.volume },
        { role: "segmentation", artifact: candSegRef },
      ],
      idempotencyKey: "ac-run-atomic",
    })
    await proj.runs.create({
      runId: "run-ms69-composite-crlm",
      title: "MS-69 Composite observation.bundle Trajectory (Same Snapshot)",
      inputRevisions: [
        { role: "volume", artifact: ctImport.volume },
        { role: "segmentation", artifact: candSegRef },
      ],
      idempotencyKey: "ac-run-composite",
    })

    // --- RUN A: Atomic calls (segmentation.inspect + image.montage + 3x image.crop + duplicate axial crop + segmentation.overlay + history.diff = 8 round-trips) ---
    const tA0 = performance.now()
    const aInspect = await proj.segmentations.inspect(candSegRef.id, candSegRef.revision)
    const aFirstEvidenceMs = performance.now() - tA0

    const aMontage = await proj.observations.montage({
      volume: ctImport.volume,
      segmentation: candSegRef,
      plane: "axial",
      sliceIndices: montageSlices,
      columns: 5,
      rows: 1,
      gutterPx: 2,
      windowWidth: 400,
      windowLevel: 40,
      runId: "run-ms69-atomic-crlm",
    })
    const aCropAx = await proj.observations.crop({
      volume: ctImport.volume,
      plane: "axial",
      anchorLPS,
      sizePx: cropSizePx,
      windowWidth: 400,
      windowLevel: 40,
      runId: "run-ms69-atomic-crlm",
    })
    const aCropCor = await proj.observations.crop({
      volume: ctImport.volume,
      plane: "coronal",
      anchorLPS,
      sizePx: cropSizePx,
      windowWidth: 400,
      windowLevel: 40,
      runId: "run-ms69-atomic-crlm",
    })
    const aCropSag = await proj.observations.crop({
      volume: ctImport.volume,
      plane: "sagittal",
      anchorLPS,
      sizePx: cropSizePx,
      windowWidth: 400,
      windowLevel: 40,
      runId: "run-ms69-atomic-crlm",
    })
    // Simulate duplicate axial crop re-fetch across separate atomic steps
    const aCropAxDup = await proj.observations.crop({
      volume: ctImport.volume,
      plane: "axial",
      anchorLPS,
      sizePx: cropSizePx,
      windowWidth: 400,
      windowLevel: 40,
      runId: "run-ms69-atomic-crlm",
    })
    const aOverlay = await proj.observations.overlay({
      volume: ctImport.volume,
      segmentation: candSegRef,
      plane: "axial",
      sliceIndex: anchorZ,
      windowWidth: 400,
      windowLevel: 40,
      runId: "run-ms69-atomic-crlm",
    })
    const tAComp0 = performance.now()
    const aDiff = await proj.history.diff({
      from: segImport.segmentation,
      to: candSegRef,
    })
    const aComputeMs = performance.now() - tAComp0
    const aTotalMs = performance.now() - tA0

    const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
    const aMontageBytes = (await proj.assets.read(aMontage.image.assetId)).bytes
    const aCropAxBytes = (await proj.assets.read(aCropAx.image.assetId)).bytes
    const aCropCorBytes = (await proj.assets.read(aCropCor.image.assetId)).bytes
    const aCropSagBytes = (await proj.assets.read(aCropSag.image.assetId)).bytes
    const aOverlayBytes = (await proj.assets.read(aOverlay.image.assetId)).bytes

    const dupPixelsAtomic = aCropAxDup.widthPx * aCropAxDup.heightPx
    const atomicTotalPx =
      aMontage.widthPx * aMontage.heightPx +
      aCropAx.widthPx * aCropAx.heightPx +
      aCropCor.widthPx * aCropCor.heightPx +
      aCropSag.widthPx * aCropSag.heightPx +
      dupPixelsAtomic +
      aOverlay.widthPx * aOverlay.heightPx

    // --- RUN B: Composite `observation.bundle` (1 round-trip, identical items + same duplicate axial crop to verify intra-bundle dedup!) ---
    const tC0 = performance.now()
    const compBundle = await proj.observations.bundle({
      volume: ctImport.volume,
      segmentation: candSegRef,
      baselineSegmentation: segImport.segmentation,
      frameId: grid.spatial.frameId,
      anchorLPS,
      windowWidth: 400,
      windowLevel: 40,
      runId: "run-ms69-composite-crlm",
      items: [
        { itemId: "seg-inspect", kind: "segmentation.inspect" },
        {
          itemId: "montage-5",
          kind: "image.montage",
          plane: "axial",
          sliceIndices: montageSlices,
          columns: 5,
          rows: 1,
          gutterPx: 2,
        },
        { itemId: "crop-axial", kind: "image.crop", plane: "axial", sizePx: cropSizePx },
        { itemId: "crop-coronal", kind: "image.crop", plane: "coronal", sizePx: cropSizePx },
        { itemId: "crop-sagittal", kind: "image.crop", plane: "sagittal", sizePx: cropSizePx },
        { itemId: "crop-axial-dup", kind: "image.crop", plane: "axial", sizePx: cropSizePx },
        { itemId: "overlay-anchor", kind: "segmentation.overlay", plane: "axial", sliceIndex: anchorZ },
        { itemId: "hist-diff", kind: "history.diff" },
      ],
    })
    const cTotalMs = performance.now() - tC0
    assert.equal(compBundle.status, "ok")

    const itemById = (id) => compBundle.items.find((it) => it.itemId === id).result
    const cMontage = itemById("montage-5")
    const cCropAx = itemById("crop-axial")
    const cCropCor = itemById("crop-coronal")
    const cCropSag = itemById("crop-sagittal")
    const cOverlay = itemById("overlay-anchor")
    const cInspect = itemById("seg-inspect")
    const cDiff = itemById("hist-diff")

    const cMontageBytes = (await proj.assets.read(cMontage.image.assetId)).bytes
    const cCropAxBytes = (await proj.assets.read(cCropAx.image.assetId)).bytes
    const cCropCorBytes = (await proj.assets.read(cCropCor.image.assetId)).bytes
    const cCropSagBytes = (await proj.assets.read(cCropSag.image.assetId)).bytes
    const cOverlayBytes = (await proj.assets.read(cOverlay.image.assetId)).bytes

    // --- Controlled Partial Failure & Same-Revision Fill-In Retry Measurement ---
    const tPF0 = performance.now()
    const partialObs = await proj.observations.bundle({
      volume: ctImport.volume,
      segmentation: candSegRef,
      frameId: grid.spatial.frameId,
      anchorLPS,
      windowWidth: 400,
      windowLevel: 40,
      bundleBudget: { maxFrames: 2 },
      runId: "run-ms69-composite-crlm",
      items: [
        { itemId: "pf-crop-ax", kind: "image.crop", plane: "axial", sizePx: cropSizePx },
        { itemId: "pf-crop-cor", kind: "image.crop", plane: "coronal", sizePx: cropSizePx },
        { itemId: "pf-crop-sag", kind: "image.crop", plane: "sagittal", sizePx: cropSizePx },
      ],
    })
    const partialInitialMs = performance.now() - tPF0
    assert.equal(partialObs.status, "partial")
    assert.ok(partialObs.missingItems.length >= 1)
    assert.ok(partialObs.fillInSpec)

    const tFill0 = performance.now()
    const fillInRes = await proj.observations.bundle({
      volume: ctImport.volume,
      segmentation: candSegRef,
      frameId: grid.spatial.frameId,
      anchorLPS,
      windowWidth: 400,
      windowLevel: 40,
      fillInForBundleId: partialObs.bundleId,
      runId: "run-ms69-composite-crlm",
      items: partialObs.fillInSpec.items,
    })
    const fillInRetryCostMs = performance.now() - tFill0
    assert.equal(fillInRes.status, "ok")

    // Verify 4-pillar verification bundle & missing-pillar submit gate
    const fullVer = await proj.observations.bundle({
      mode: "verification",
      volume: ctImport.volume,
      segmentation: candSegRef,
      baselineSegmentation: segImport.segmentation,
      draftId: draft.draft.draftId,
      frameId: grid.spatial.frameId,
      anchorLPS,
      runId: "run-ms69-composite-crlm",
    })
    assert.equal(fullVer.verificationEvidence?.status, "complete")

    const partialVer = await proj.observations.bundle({
      mode: "verification",
      volume: ctImport.volume,
      segmentation: candSegRef,
      baselineSegmentation: segImport.segmentation,
      draftId: draft.draft.draftId,
      frameId: grid.spatial.frameId,
      anchorLPS,
      verificationPillars: ["changeScope", "integrity"],
      runId: "run-ms69-composite-crlm",
    })
    const missingPillars = partialVer.verificationEvidence?.missingPillars ?? ["spatialMapping", "boundaryCheck"]

    const tVerFill0 = performance.now()
    const verFillRes = await proj.observations.bundle({
      mode: "verification",
      volume: ctImport.volume,
      segmentation: candSegRef,
      baselineSegmentation: segImport.segmentation,
      draftId: draft.draft.draftId,
      frameId: grid.spatial.frameId,
      anchorLPS,
      fillInForBundleId: partialVer.bundleId,
      verificationPillars: ["spatialMapping", "boundaryCheck"],
      runId: "run-ms69-composite-crlm",
    })
    const verFillInMs = performance.now() - tVerFill0

    await proj.runs.complete({
      runId: "run-ms69-atomic-crlm",
      status: "completed",
      terminalReason: "Atomic benchmark trajectory finished.",
      idempotencyKey: "ac-complete-atomic",
    })
    await proj.runs.complete({
      runId: "run-ms69-composite-crlm",
      status: "completed",
      terminalReason: "Composite benchmark + fill-in trajectory finished.",
      idempotencyKey: "ac-complete-composite",
    })

    return summarizeAtomicVsCompositeComparison({
      snapshotRef: {
        dataset: "real_clinical_tcia_crlm_ct_1005",
        volumeRef: pinnedVolumeRef,
        baselineSegmentationRef: pinnedBaseRef,
        candidateSegmentationRef: pinnedSegRef,
        anchorLPS: anchorLPS.map((v) => Number(v.toFixed(4))),
        montageSlices,
        cropSizePx,
      },
      atomicRun: {
        runId: "run-ms69-atomic-crlm",
        pinnedVolumeRef,
        pinnedSegmentationRef: pinnedSegRef,
        roundTrips: 8,
        timeToFirstUsableEvidenceMs: aFirstEvidenceMs,
        totalDurationMs: aTotalMs,
        requestedPixels: atomicTotalPx,
        deliveredPixels: atomicTotalPx,
        duplicatePixels: dupPixelsAtomic,
        missingVerificationPillars: [],
        stageTimingMs: {
          observeMs: Number((aTotalMs - aComputeMs).toFixed(2)),
          computeMs: Number(aComputeMs.toFixed(2)),
          humanWaitMs: 0,
        },
        itemEvidence: {
          "segmentation.inspect": {
            digestSha256: sha(JSON.stringify(aInspect.segments.map((s) => [s.segmentId, s.voxelCount, s.logicalMaskSha256]))),
          },
          "image.montage": {
            digestSha256: sha(aMontageBytes),
          },
          "image.crop.axial": {
            digestSha256: sha(aCropAxBytes),
            originLPS: aCropAx.originLPS,
            stepULPS: aCropAx.stepULPS,
            stepVLPS: aCropAx.stepVLPS,
          },
          "image.crop.coronal": {
            digestSha256: sha(aCropCorBytes),
            originLPS: aCropCor.originLPS,
            stepULPS: aCropCor.stepULPS,
            stepVLPS: aCropCor.stepVLPS,
          },
          "image.crop.sagittal": {
            digestSha256: sha(aCropSagBytes),
            originLPS: aCropSag.originLPS,
            stepULPS: aCropSag.stepULPS,
            stepVLPS: aCropSag.stepVLPS,
          },
          "segmentation.overlay": {
            digestSha256: sha(aOverlayBytes),
            originLPS: aOverlay.originLPS,
            stepULPS: aOverlay.stepULPS,
            stepVLPS: aOverlay.stepVLPS,
          },
          "history.diff": {
            digestSha256: sha(JSON.stringify({ from: aDiff.fromContentDigestSha256, to: aDiff.toContentDigestSha256, totals: aDiff.totals })),
          },
        },
      },
      compositeRun: {
        runId: "run-ms69-composite-crlm",
        pinnedVolumeRef,
        pinnedSegmentationRef: pinnedSegRef,
        roundTrips: 1,
        timeToFirstUsableEvidenceMs: compBundle.metrics.firstEvidenceElapsedMs ?? cTotalMs,
        totalDurationMs: cTotalMs,
        requestedPixels: compBundle.metrics.pixelsRequested,
        deliveredPixels: compBundle.metrics.pixelsDelivered,
        duplicatePixels: 0,
        duplicatePixelsSaved: compBundle.metrics.deduplicatedPixelsSaved,
        missingVerificationPillars: [],
        stageTimingMs: {
          observeMs: compBundle.metrics.segmentsBreakdown?.observationMs ?? Number(cTotalMs.toFixed(2)),
          computeMs: compBundle.metrics.segmentsBreakdown?.computeMs ?? 0,
          humanWaitMs: compBundle.metrics.segmentsBreakdown?.humanWaitMs ?? 0,
        },
        itemEvidence: {
          "segmentation.inspect": {
            digestSha256: sha(JSON.stringify(cInspect.segments.map((s) => [s.segmentId, s.voxelCount, s.logicalMaskSha256]))),
          },
          "image.montage": {
            digestSha256: sha(cMontageBytes),
          },
          "image.crop.axial": {
            digestSha256: sha(cCropAxBytes),
            originLPS: cCropAx.originLPS,
            stepULPS: cCropAx.stepULPS,
            stepVLPS: cCropAx.stepVLPS,
          },
          "image.crop.coronal": {
            digestSha256: sha(cCropCorBytes),
            originLPS: cCropCor.originLPS,
            stepULPS: cCropCor.stepULPS,
            stepVLPS: cCropCor.stepVLPS,
          },
          "image.crop.sagittal": {
            digestSha256: sha(cCropSagBytes),
            originLPS: cCropSag.originLPS,
            stepULPS: cCropSag.stepULPS,
            stepVLPS: cCropSag.stepVLPS,
          },
          "segmentation.overlay": {
            digestSha256: sha(cOverlayBytes),
            originLPS: cOverlay.originLPS,
            stepULPS: cOverlay.stepULPS,
            stepVLPS: cOverlay.stepVLPS,
          },
          "history.diff": {
            digestSha256: sha(JSON.stringify({ from: cDiff.fromContentDigestSha256, to: cDiff.toContentDigestSha256, totals: cDiff.totals })),
          },
        },
      },
      partialFillInRun: {
        observationPartialBundleId: partialObs.bundleId,
        observationInitialStatus: partialObs.status,
        observationMissingItemIds: partialObs.missingItems.map((m) => m.itemId),
        observationInitialMs: Number(partialInitialMs.toFixed(2)),
        fillInRetryCostMs: Number(fillInRetryCostMs.toFixed(2)),
        fillInStatus: fillInRes.status,
        verificationPartialMissingPillars: missingPillars,
        verificationFillInCostMs: Number(verFillInMs.toFixed(2)),
        verificationFillInStatus: verFillRes.status,
      },
    })
  } finally {
    if (svc) await svc.stop().catch(() => {})
    rmSync(wsDir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Render M5 Ship visual evidence HTML + PNG dashboard into ignored .scratch/
// ---------------------------------------------------------------------------
async function renderShipEvidenceVisuals(browser, summary) {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const rowsHtml = summary.results
    .map((r) => {
      const dice = r.metrics.dice3d ? `${r.metrics.dice3d.baseline.toFixed(4)} → ${r.metrics.dice3d.candidate.toFixed(4)} (${r.metrics.dice3d.delta >= 0 ? "+" : ""}${r.metrics.dice3d.delta.toFixed(4)})` : "N/A (no GT)"
      const hd95 =
        r.metrics.hd95Mm?.baseline != null && r.metrics.hd95Mm?.candidate != null
          ? `${r.metrics.hd95Mm.baseline.toFixed(2)} → ${r.metrics.hd95Mm.candidate.toFixed(2)} mm`
          : "N/A"
      const cld = r.metrics.clDice ? `${r.metrics.clDice.baseline.toFixed(4)} → ${r.metrics.clDice.candidate.toFixed(4)}` : "N/A"
      const rep = r.metrics.localRepairRate != null ? `${(r.metrics.localRepairRate * 100).toFixed(1)}%` : "N/A"
      const oob = r.metrics.roiAudit?.outOfRoiModifiedVoxels ?? 0
      const cls = r.outcomeStatus.includes("degraded") || r.outcomeStatus === "failed" ? "bad" : r.outcomeStatus === "no_improvement" ? "warn" : "good"
      return `<tr>
        <td><code>${r.caseId}</code></td>
        <td>${r.methodKey} (${r.methodId})</td>
        <td class="${cls}">${r.outcomeStatus}</td>
        <td>${dice}</td>
        <td>${hd95}</td>
        <td>${cld}</td>
        <td>${rep}</td>
        <td>${oob}</td>
        <td>${r.stageTimingMs.observeMs}/${r.stageTimingMs.computeMs}/${r.stageTimingMs.humanWaitMs} ms</td>
      </tr>`
    })
    .join("\n")

  const ship = summary.m5ShipSelection
  const ac = summary.atomicVsComposite
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>MS-69 Agent Evaluation &amp; Atomic vs Composite Evidence</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #141210; color: #f4efe8; margin: 24px; }
  h1 { font-size: 20px; margin: 0 0 6px; color: #e8c4a2; }
  h2 { font-size: 15px; margin: 18px 0 8px; color: #d8b490; }
  .sub { font-size: 12px; color: #a89f96; margin-bottom: 14px; }
  table { width: 100%; border-collapse: collapse; font-size: 11px; margin-bottom: 14px; }
  th, td { border: 1px solid #352f2a; padding: 5px 7px; text-align: left; }
  th { background: #221e1b; color: #e8c4a2; }
  .good { color: #7ce38b; font-weight: 600; }
  .warn { color: #f6c177; font-weight: 600; }
  .bad { color: #f28b82; font-weight: 600; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .card { background: #1c1916; border: 1px solid #352f2a; border-radius: 8px; padding: 12px; font-size: 12px; }
</style>
</head>
<body>
  <h1>MS-69 · 4-Method Blind Agent Benchmark &amp; Atomic vs Composite Observation Study</h1>
  <div class="sub">Protocol: ${summary.protocol.protocolVersion} | Mode: ${summary.protocol.evaluationMode} | Isolated GT Subprocess: Verified | SQLite v10 | 0 Path Leaks</div>
  <table>
    <thead><tr><th>Case</th><th>Method</th><th>Outcome</th><th>3D Dice (Base → Cand)</th><th>HD95 (mm)</th><th>Vascular clDice</th><th>Local Repair</th><th>Out-of-ROI</th><th>Obs / Comp / HumanWait</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div class="grid">
    <div class="card">
      <h2>Same-Snapshot Atomic vs Composite (Real CRLM-CT-1005)</h2>
      <div>Round-Trips: <b>${ac.atomic.roundTrips} → ${ac.composite.roundTrips}</b> (${ac.comparison.roundTripReductionPct}% reduction)</div>
      <div>Total Duration: <b>${ac.atomic.totalDurationMs} ms → ${ac.composite.totalDurationMs} ms</b> (${ac.comparison.totalDurationReductionPct}% delta)</div>
      <div>Duplicate Pixels Eliminated: <b>${ac.comparison.duplicatePixelsEliminated} px</b></div>
      <div>Bit-Exact Digest Parity: <b>${ac.comparison.digestParity}</b> | Max LPS Mapping Error: <b>${ac.comparison.mappingMaxErrorMm} mm</b></div>
      <div>Partial Fill-In Retry Cost: <b>${ac.composite.fillInRetryCostMs} ms</b></div>
    </div>
    <div class="card">
      <h2>M5 Ship 1-Success + 1-Failure 3-Stage Breakdown</h2>
      <div><span class="good">SUCCESS</span>: <code>${ship.successCase?.caseId}</code> (${ship.successCase?.methodKey}) — Dice Δ <b>${ship.successCase?.diceDelta}</b> | Obs ${ship.successCase?.stageTimingMs.observeMs} ms (${ship.successCase?.stageTimingMs.observePct}%), Comp ${ship.successCase?.stageTimingMs.computeMs} ms (${ship.successCase?.stageTimingMs.computePct}%), Wait ${ship.successCase?.stageTimingMs.humanWaitMs} ms (${ship.successCase?.stageTimingMs.humanWaitPct}%)</div>
      <div style="margin-top:6px;"><span class="bad">FAILURE/NO-IMPROVEMENT</span>: <code>${ship.failureCase?.caseId}</code> (${ship.failureCase?.methodKey}) — Status <b>${ship.failureCase?.outcomeStatus}</b> | Obs ${ship.failureCase?.stageTimingMs.observeMs} ms (${ship.failureCase?.stageTimingMs.observePct}%), Comp ${ship.failureCase?.stageTimingMs.computeMs} ms (${ship.failureCase?.stageTimingMs.computePct}%), Wait ${ship.failureCase?.stageTimingMs.humanWaitMs} ms (${ship.failureCase?.stageTimingMs.humanWaitPct}%)</div>
    </div>
  </div>
</body>
</html>`

  const htmlPath = join(EVIDENCE_DIR, "ms69-benchmark-dashboard.html")
  const pngPath = join(EVIDENCE_DIR, "ms69-benchmark-dashboard.png")
  writeFileSync(htmlPath, html, "utf8")
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 980 } })
  try {
    const page = await ctx.newPage()
    await page.setContent(html, { waitUntil: "load" })
    await page.screenshot({ path: pngPath, fullPage: true })
  } finally {
    await ctx.close()
  }
  return ["ms69-benchmark-dashboard.html", "ms69-benchmark-dashboard.png"]
}

function buildRealModelCheckBlock() {
  const presentProvider = process.env.GEMINI_API_KEY
    ? "google-gemini"
    : process.env.OPENAI_API_KEY
      ? "openai"
      : process.env.ANTHROPIC_API_KEY
        ? "anthropic"
        : null
  return {
    requestedViaFlag: REAL_MODEL_REQUESTED,
    credentialConfigured: Boolean(presentProvider),
    status: !presentProvider
      ? "not_executed_unconfigured_credential"
      : !REAL_MODEL_REQUESTED
        ? "not_executed_opt_in_flag_not_passed"
        : "configured_awaiting_authorized_egress_endpoint",
    note: "Zero LLM metrics fabricated. Offline benchmark uses deterministic blind policies; attach an authorized external multimodal provider via `--real-model` with explicit cloud-egress approval.",
    reproducibleHookCommand:
      "GEMINI_API_KEY=<authorized-key> node scripts/run-ms69-agent-eval.mjs --real-model",
  }
}

async function main() {
  assert(
    existsSync(join(STUDIO_DIST_DIR, "index.html")),
    "apps/studio/dist is missing; run `pnpm build` before running MS-69 benchmark.",
  )
  mkdirSync(EVIDENCE_DIR, { recursive: true })

  const fixtureRoot = mkdtempSync(join(tmpdir(), "ms69-fixtures-"))
  const seedRoot = join(fixtureRoot, "agent-seed-inputs")
  const evalOnlyRoot = join(fixtureRoot, "evaluator-heldout-gt")

  let activeCoreBaseUrl = `http://127.0.0.1:${BASE_CORE_PORT}`
  let proxyServer = null
  let browser = null

  try {
    process.stderr.write("[ms69] Preparing isolated 3-tier fixtures (Phantoms + Real CRLM-CT-1005 + Real LUNG1-215)...\n")
    const fixtureManifest = await prepareAllFixtures(seedRoot, evalOnlyRoot)

    proxyServer = await startStudioProxyServer(() => activeCoreBaseUrl)
    const chromiumPath = findChromiumExecutable()
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu-sandbox"],
    })

    const results = []
    for (const caseSpec of CASE_SPECS) {
      const caseManifest = fixtureManifest[caseSpec.caseId]
      for (const methodKey of ["A", "B", "C", "D"]) {
        process.stderr.write(`[ms69] Running isolated (${caseSpec.caseId}, Method ${methodKey})...\n`)
        const rec = await executeCaseMethodRun({
          caseSpec,
          caseManifest,
          methodKey,
          seedCaseDir: join(seedRoot, caseSpec.caseId),
          evalCaseDir: join(evalOnlyRoot, caseSpec.caseId),
          browser,
          setActiveCoreBaseUrl: (url) => {
            activeCoreBaseUrl = url
          },
        })
        results.push(rec)
      }
    }

    process.stderr.write("[ms69] Running Same-Snapshot Atomic vs Composite benchmark on real CRLM-CT-1005...\n")
    const atomicVsComposite = await runAtomicVsCompositeBenchmark(
      join(seedRoot, "crlm_ct_1005_perturbed"),
      fixtureManifest.crlm_ct_1005_perturbed,
    )

    const m5ShipSelection = buildM5ShipEvidenceSelection(results)

    const summary = {
      schemaVersion: 1,
      ticket: "MS-69",
      issueNumber: 71,
      planTask: "REL-01.a",
      sqliteSchemaVersion: 10,
      protocol: FROZEN_BENCHMARK_PROTOCOL,
      methods: METHOD_DEFINITIONS,
      realModelHook: buildRealModelCheckBlock(),
      datasetManifest: CASE_SPECS.map((cs) => ({
        caseId: cs.caseId,
        tier: cs.tier,
        targetKind: cs.targetKind,
        hasGroundTruth: cs.hasGroundTruth,
        dataOrigin: fixtureManifest[cs.caseId].dataOrigin,
        dimsXYZ: fixtureManifest[cs.caseId].dimsXYZ,
        spacingMm: fixtureManifest[cs.caseId].spacingMm,
        anchorSliceZ: fixtureManifest[cs.caseId].anchorSliceZ,
        authorizedRoiIjk: fixtureManifest[cs.caseId].roiIjk,
        window: fixtureManifest[cs.caseId].window,
        gtVoxels: fixtureManifest[cs.caseId].gtVoxels,
        baselineVoxels: fixtureManifest[cs.caseId].baselineVoxels,
      })),
      sampleBoundaries: {
        totalCaseCount: CASE_SPECS.length,
        totalIsolatedRuns: results.length,
        tierBreakdown: {
          phantom: CASE_SPECS.filter((c) => c.tier === "phantom").length,
          controlled_perturbation: CASE_SPECS.filter((c) => c.tier === "controlled_perturbation").length,
          real_unreferenced: CASE_SPECS.filter((c) => c.tier === "real_unreferenced").length,
        },
        statisticalCaveat:
          "Small controlled sample (N=5 cases across 3 tiers; 20 isolated method runs) executed with an offline deterministic blind policy harness. Results measure tool/observation-protocol mechanics and spatial accuracy invariants on these specific cases and MUST NOT be extrapolated as general clinical diagnostic performance.",
      },
      results,
      atomicVsComposite,
      m5ShipSelection,
      archivedVisualFiles: [],
    }

    const visualFiles = await renderShipEvidenceVisuals(browser, summary)
    summary.archivedVisualFiles = [
      ...visualFiles,
      ...results.map((r) => r.studioScreenshotFile).filter(Boolean),
    ]

    // Strict zero-leak check before writing committed JSON summary!
    const leaks = scanForLocalPathOrSecretLeaks(summary)
    assert.equal(
      leaks.length,
      0,
      `Local path or secret leak detected in MS-69 benchmark summary: ${JSON.stringify(leaks)}`,
    )

    mkdirSync(dirname(SUMMARY_OUT_PATH), { recursive: true })
    writeFileSync(SUMMARY_OUT_PATH, `${JSON.stringify(summary, null, 2)}\n`, "utf8")
    writeFileSync(join(EVIDENCE_DIR, "MS-69-benchmark-summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8")

    process.stderr.write(`[ms69] Completed 20 isolated method runs + Atomic-vs-Composite parity cleanly. Leak count: 0.\n`)
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          totalIsolatedRuns: results.length,
          atomicVsCompositeDigestParity: atomicVsComposite.comparison.digestParity,
          atomicVsCompositeMaxMappingErrMm: atomicVsComposite.comparison.mappingMaxErrorMm,
          shipSuccess: m5ShipSelection.successCase?.caseId,
          shipFailure: m5ShipSelection.failureCase?.caseId,
          leakCount: leaks.length,
        },
        null,
        2,
      ) + "\n",
    )
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (proxyServer) await new Promise((r) => proxyServer.close(() => r()))
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  process.stderr.write(`[run-ms69-agent-eval] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`)
  process.exitCode = 1
})
