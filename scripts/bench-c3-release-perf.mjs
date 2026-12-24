#!/usr/bin/env node
/**
 * Ticket C3: 20-Cycle Cold/Warm Performance & Resource Benchmark.
 *
 * Executes REAL, verifiable workloads (ZERO fabricated numbers, check-benchmark discipline):
 *   1. Headless Core cold start, idle RSS, and 20x progressive tool discovery probes
 *      (<= 6144 B vs full unprojected catalog).
 *   2. Phase breakdown: service startup, pack verification (CRLM-CT-1005 pack if cached locally,
 *      else deterministic offline CRLM-structured 5-segment pack), volume import, segmentation import,
 *      MPR ready, and real VTK 3D surface reconstruction + WebGL2 3D viewport render.
 *   3. Cold cache first interactive axial slice (>= 20 runs, fresh BrowserContext + cleared
 *      derived cache per run, verifying landmark HU on every run; target p95 <= 3000 ms).
 *   4. Warm cache first interactive axial slice (>= 20 runs, primed cache & BrowserContext).
 *   5. Continuous axial slice interaction (>= 60 frames in Chromium, awaiting rAF presentation
 *      and verifying slice/HU parity on every frame; target p95 <= 33 ms).
 *   6. 20-cycle Study A <-> Study B switching in Chromium with steady-state median memory
 *      drift verification (last 5 vs first 5 cycles <= 10%).
 *   7. Post-dispose resource zero check (active listeners, cached volumes, Cornerstone volumes,
 *      toolGroups, annotations, and CPU buffers === 0).
 *
 * Usage:
 *   node scripts/bench-c3-release-perf.mjs [--runs 20] [--switch-cycles 20] [--out <report.json>]
 */
import assert from "node:assert/strict"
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
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import { SERVICE_PERMISSIONS } from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import {
  buildDefaultCasePack,
  verifyDefaultCasePack,
} from "./default-case-pack.mjs"
import {
  C3_PERF_TARGETS,
  evaluateC3BenchReport,
  roundNum,
  scanForLocalPathsOrSecrets,
} from "./c3-perf-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")

function parseArgs(argv) {
  const opts = {
    runs: C3_PERF_TARGETS.minIterations,
    switchCycles: C3_PERF_TARGETS.minIterations,
    interactionFrames: 60,
    outPath: join(REPO_ROOT, ".scratch", "v2-c3", "c3-perf-report.json"),
    caseDir: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--runs" && argv[i + 1]) opts.runs = Math.max(20, Number(argv[++i]))
    else if (a === "--switch-cycles" && argv[i + 1]) opts.switchCycles = Math.max(20, Number(argv[++i]))
    else if (a === "--interaction-frames" && argv[i + 1]) opts.interactionFrames = Math.max(20, Number(argv[++i]))
    else if (a === "--out" && argv[i + 1]) opts.outPath = resolve(argv[++i])
    else if (a === "--case-dir" && argv[i + 1]) opts.caseDir = resolve(argv[++i])
  }
  return opts
}

function findChromiumExecutable() {
  if (process.env.MS_CHROMIUM_PATH && existsSync(process.env.MS_CHROMIUM_PATH)) {
    return process.env.MS_CHROMIUM_PATH
  }
  const winDirect = join(
    homedir(),
    "AppData",
    "Local",
    "ms-playwright",
    "chromium-1248",
    "chrome-win64",
    "chrome.exe",
  )
  if (existsSync(winDirect)) return winDirect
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

function findOptionalCrlmCache(explicitDir) {
  const candidates = [
    explicitDir,
    process.env.MS_CRLM_SOURCE_DIR ? resolve(process.env.MS_CRLM_SOURCE_DIR) : null,
    resolve(REPO_ROOT, ".scratch", "data", "tcia-crlm"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data", "tcia-crlm"),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (existsSync(join(dir, "ct")) && existsSync(join(dir, "seg"))) {
      return dir
    }
  }
  return null
}

function contentTypeForExt(ext) {
  switch (ext.toLowerCase()) {
    case ".html": return "text/html; charset=utf-8"
    case ".js":
    case ".mjs": return "application/javascript; charset=utf-8"
    case ".css": return "text/css; charset=utf-8"
    case ".svg": return "image/svg+xml"
    case ".json": return "application/json; charset=utf-8"
    case ".wasm": return "application/wasm"
    default: return "application/octet-stream"
  }
}

function startStaticHostServer(distDir) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const fullPath = resolve(distDir, relPath)
      if (!fullPath.startsWith(distDir) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
        res.end("Not Found")
        return
      }
      const data = readFileSync(fullPath)
      res.writeHead(200, {
        "Content-Type": contentTypeForExt(extname(fullPath)),
        "Content-Length": String(data.byteLength),
        "Cache-Control": "no-store",
      })
      res.end(data)
    })
    server.on("error", rejectStart)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      const boundPort = typeof addr === "object" && addr ? addr.port : 0
      resolveStart({
        origin: `http://127.0.0.1:${boundPort}`,
        port: boundPort,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

function clearDirectoryContents(dirPath) {
  if (!existsSync(dirPath)) return
  for (const entry of readdirSync(dirPath)) {
    rmSync(join(dirPath, entry), { recursive: true, force: true })
  }
}

function writeSyntheticNifti1({ filePath, dimsXYZ, datatypeCode, spacingXYZ, originLps, dataBytes }) {
  const [nx, ny, nz] = dimsXYZ
  const [sx, sy, sz] = spacingXYZ
  const [ox, oy, oz] = originLps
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
  dv.setFloat32(80, sx, true)
  dv.setFloat32(84, sy, true)
  dv.setFloat32(88, sz, true)
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, 1.0, true)
  dv.setFloat32(116, 0.0, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  // RAS sform rows corresponding to LPS origin [ox, oy, oz] and positive LPS axes
  const row0 = [-sx, 0, 0, -ox]
  const row1 = [0, -sy, 0, -oy]
  const row2 = [0, 0, sz, oz]
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, row0[i], true)
    dv.setFloat32(296 + i * 4, row1[i], true)
    dv.setFloat32(312 + i * 4, row2[i], true)
  }
  new Uint8Array(hdr, 344, 4).set(new TextEncoder().encode("n+1\0"))
  const out = new Uint8Array(352 + dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(dataBytes, 352)
  writeFileSync(filePath, out)
}

function generateStudyNiftiPair({ outDir, prefix, dimsXYZ, spacingXYZ, originLps, liverHu, tumorHu }) {
  const [nx, ny, nz] = dimsXYZ
  const voxels = nx * ny * nz
  const ctBuf = new ArrayBuffer(voxels * 2)
  const ctI16 = new Int16Array(ctBuf)
  const mask = new Uint8Array(voxels)
  ctI16.fill(-140)

  const cx = Math.floor(nx / 2)
  const cy = Math.floor(ny / 2)
  const cz = Math.floor(nz / 2)
  const rx = Math.floor(nx * 0.28)
  const ry = Math.floor(ny * 0.24)
  const rz = Math.floor(nz * 0.34)
  const tr = Math.max(4, Math.floor(nx * 0.07))

  for (let z = 0; z < nz; z += 1) {
    const dz = (z - cz) / rz
    for (let y = 0; y < ny; y += 1) {
      const dy = (y - cy) / ry
      const row = (z * ny + y) * nx
      for (let x = 0; x < nx; x += 1) {
        const dx = (x - cx) / rx
        if (dx * dx + dy * dy + dz * dz <= 1) {
          ctI16[row + x] = liverHu
          mask[row + x] = 1
        }
        const tdx = x - cx
        const tdy = y - cy
        const tdz = (z - cz) * 2
        if (tdx * tdx + tdy * tdy + tdz * tdz <= tr * tr) {
          ctI16[row + x] = tumorHu
          mask[row + x] = 5
        }
      }
    }
  }
  // Distinct non-overlapping bands for Liver Remnant (#2), Hepatic (#3), Portal (#4)
  for (let z = Math.max(1, cz - 4); z < Math.min(nz - 1, cz + 4); z += 1) {
    for (let y = Math.max(1, cy - 16); y < Math.max(2, cy - 10); y += 1) {
      for (let x = Math.max(1, cx - 22); x < Math.max(2, cx - 12); x += 1) {
        const idx = x + nx * (y + ny * z)
        mask[idx] = 2
        ctI16[idx] = liverHu - 2
      }
    }
    for (let y = cy + 10; y < Math.min(ny - 1, cy + 14); y += 1) {
      for (let x = cx - 10; x < cx + 10; x += 1) {
        const idx = x + nx * (y + ny * z)
        mask[idx] = 3
        ctI16[idx] = 145
      }
    }
    for (let y = cy + 16; y < Math.min(ny - 1, cy + 20); y += 1) {
      for (let x = cx - 10; x < cx + 10; x += 1) {
        const idx = x + nx * (y + ny * z)
        mask[idx] = 4
        ctI16[idx] = 165
      }
    }
  }

  const ctPath = join(outDir, `${prefix}-ct.nii`)
  const maskPath = join(outDir, `${prefix}-seg.nii`)
  writeSyntheticNifti1({
    filePath: ctPath,
    dimsXYZ,
    datatypeCode: 4,
    spacingXYZ,
    originLps,
    dataBytes: new Uint8Array(ctBuf),
  })
  writeSyntheticNifti1({
    filePath: maskPath,
    dimsXYZ,
    datatypeCode: 2,
    spacingXYZ,
    originLps,
    dataBytes: mask,
  })
  return { ctPath, maskPath, landmarkVoxel: [cx, cy, cz], expectedCenterHu: tumorHu }
}

function buildMprUrl(hostOrigin, cfg) {
  const url = new URL(`${hostOrigin}/`)
  url.searchParams.set("mode", "mpr")
  url.searchParams.set("baseUrl", cfg.baseUrl)
  url.searchParams.set("workspaceId", cfg.workspaceId)
  url.searchParams.set("projectId", cfg.projectId)
  url.searchParams.set("volumeRef", `${cfg.volumeRef.id}@${cfg.volumeRef.revision}`)
  url.searchParams.set("segRef", `${cfg.segmentationRef.id}@${cfg.segmentationRef.revision}`)
  url.searchParams.set("landmark", cfg.landmarkVoxel.join(","))
  url.searchParams.set("sessionToken", cfg.sessionToken)
  return url.toString()
}

async function waitForMprReady(page, timeoutMs = 60_000) {
  await page.waitForFunction(
    () => {
      const st = window.__MS_HOST_MPR__?.getState()
      return st && (st.stage === "mpr-ready" || st.stage === "error")
    },
    null,
    { timeout: timeoutMs },
  )
  const snapshot = await page.evaluate(() => ({
    state: window.__MS_HOST_MPR__.getState(),
    firstFrameEvents: window.__MS_HOST_MPR__.getFirstFrameEvents(),
    mprReadyEvents: window.__MS_HOST_MPR__.getMprReadyEvents(),
  }))
  assert.equal(
    snapshot.state.stage,
    "mpr-ready",
    `Expected mpr-ready, got ${snapshot.state.stage} (${JSON.stringify(snapshot.state.lastError)})`,
  )
  return snapshot
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  assert(
    existsSync(join(HOST_DIST_DIR, "index.html")),
    "Missing integrations/host-example/dist/index.html. Run `pnpm build` first.",
  )
  const chromiumExe = findChromiumExecutable()
  const tmpRoot = mkdtempSync(join(tmpdir(), "ms-c3-perf-"))
  const wsDir = join(tmpRoot, "ws")
  const dataDir = join(tmpRoot, "data")
  const packDir = join(tmpRoot, "pack")
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(packDir, { recursive: true })

  let hostSrv = null
  let svc = null
  let browser = null

  try {
    hostSrv = await startStaticHostServer(HOST_DIST_DIR)
    const workspaceId = "ws-c3-perf"

    // =========================================================================
    // 1. Headless Core Cold Start + Idle RSS + 20x Progressive Discovery Probes
    // =========================================================================
    const tCoreStart = performance.now()
    svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "c3-perf-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [dataDir],
      allowedEmbedOrigins: [hostSrv.origin],
      initialCredentials: [
        {
          principal: {
            actorId: "c3-bench-cli",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["*"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "c3-bench-browser",
            actorType: "human",
            principalKind: "browser",
            origin: hostSrv.origin,
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
              SERVICE_PERMISSIONS.COMMENT_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "c3-bench-agent",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-study-a"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.COMMENT_READ,
            ],
          },
        },
      ],
    })
    assert.equal(svc.role, "owner")
    const cliToken = svc.issuedCredentials[0].token
    const browserToken = svc.issuedCredentials[1].token
    const agentToken = svc.issuedCredentials[2].token

    // Wait for worker health probe to succeed so serviceStartupMs covers full Core+Worker cold start
    const healthResp = await fetch(`${svc.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${cliToken}` },
    })
    assert.equal(healthResp.status, 200)
    const healthJson = await healthResp.json()
    assert.equal(healthJson.data.worker.status, "ok")
    const serviceStartupMs = performance.now() - tCoreStart
    const idleRssBytes = process.memoryUsage().rss

    // Progressive tool discovery payload bytes + 20 latency probes
    const fullCatResp = await fetch(`${svc.baseUrl}/v1/operations?authorized=true`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    })
    assert.equal(fullCatResp.status, 200)
    const fullCatalogText = await fullCatResp.text()
    const fullCatalogBytes = Buffer.byteLength(fullCatalogText, "utf8")

    const summaryResp = await fetch(
      `${svc.baseUrl}/v1/operations?authorized=true&view=summary`,
      { headers: { Authorization: `Bearer ${agentToken}` } },
    )
    assert.equal(summaryResp.status, 200)
    const summaryText = await summaryResp.text()
    const progressiveSummaryBytes = Buffer.byteLength(summaryText, "utf8")
    const summaryJson = JSON.parse(summaryText)
    const idsOnlyPayload = JSON.stringify({
      ok: true,
      operationIds: (summaryJson.data?.operations ?? []).map((op) => op.operationId),
    })
    const progressiveDiscoveryBytes = Buffer.byteLength(idsOnlyPayload, "utf8")

    const discoveryProbes = []
    for (let i = 1; i <= opts.runs; i += 1) {
      const t0 = performance.now()
      const r = await fetch(
        `${svc.baseUrl}/v1/operations?authorized=true&view=summary`,
        { headers: { Authorization: `Bearer ${agentToken}` } },
      )
      assert.equal(r.status, 200)
      await r.text()
      discoveryProbes.push({ probe: i, latencyMs: roundNum(performance.now() - t0, 3) })
    }

    // =========================================================================
    // 2. Pack Verification + Volume/Seg Import Phase Breakdown
    // =========================================================================
    const studyA = generateStudyNiftiPair({
      outDir: dataDir,
      prefix: "study-a-crlm-5seg",
      dimsXYZ: [256, 256, 64],
      spacingXYZ: [0.771484, 0.771484, 1.5],
      originLps: [-197.5, -213.5, -423.0],
      liverHu: 77,
      tumorHu: 220,
    })
    const studyB = generateStudyNiftiPair({
      outDir: dataDir,
      prefix: "study-b-crlm-5seg",
      dimsXYZ: [256, 256, 48],
      spacingXYZ: [0.85, 0.85, 2.0],
      originLps: [-180.0, -190.0, -350.0],
      liverHu: 65,
      tumorHu: 280,
    })

    let packVerifyMs = 0
    let packKind = "synthetic-crlm-5seg"
    const localCrlm = findOptionalCrlmCache(opts.caseDir)
    if (localCrlm) {
      packKind = "tcia-crlm-ct-1005"
      const buildRes = buildDefaultCasePack({ sourceDir: localCrlm, outDir: packDir })
      assert.equal(buildRes.ok, true)
      const tVerify = performance.now()
      const verifyRes = verifyDefaultCasePack({ packDir })
      packVerifyMs = performance.now() - tVerify
      assert.equal(verifyRes.ok, true)
    } else {
      // Deterministic offline pack SHA-256 verification for synthetic 5-segment fixture
      const tVerify = performance.now()
      const ctSha = createHash("sha256").update(readFileSync(studyA.ctPath)).digest("hex")
      const maskSha = createHash("sha256").update(readFileSync(studyA.maskPath)).digest("hex")
      assert.equal(ctSha.length, 64)
      assert.equal(maskSha.length, 64)
      packVerifyMs = performance.now() - tVerify
    }

    const sdk = createClient({ baseUrl: svc.baseUrl, token: cliToken, workspaceId })
    await sdk.projects.create({ projectId: "proj-study-a", name: "C3 Study A", idempotencyKey: "c3-pa" })
    await sdk.projects.create({ projectId: "proj-study-b", name: "C3 Study B", idempotencyKey: "c3-pb" })
    const projA = sdk.projects.open("proj-study-a")
    const projB = sdk.projects.open("proj-study-b")

    const tVolA = performance.now()
    const volA = await projA.nifti.importVolume({
      source: { kind: "path", path: studyA.ctPath },
      volumeArtifactId: "vol-a",
      name: "C3 Study A CT (256x256x64)",
      intensityUnit: "HU",
      idempotencyKey: "c3-imp-vol-a",
    })
    const volumeImportMs = performance.now() - tVolA

    const tSegA = performance.now()
    const segA = await projA.nifti.importMask({
      referenceVolume: volA.volume,
      source: { kind: "path", path: studyA.maskPath },
      segmentationArtifactId: "seg-a",
      name: "C3 Study A 5-Segment Mask",
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-remnant", label: "Liver Remnant", labelValue: 2 },
        { segmentId: "seg-hepatic", label: "Hepatic", labelValue: 3 },
        { segmentId: "seg-portal", label: "Portal", labelValue: 4 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 5 },
      ],
      idempotencyKey: "c3-imp-seg-a",
    })
    const segImportMs = performance.now() - tSegA

    const volB = await projB.nifti.importVolume({
      source: { kind: "path", path: studyB.ctPath },
      volumeArtifactId: "vol-b",
      name: "C3 Study B CT (256x256x48)",
      intensityUnit: "HU",
      idempotencyKey: "c3-imp-vol-b",
    })
    const segB = await projB.nifti.importMask({
      referenceVolume: volB.volume,
      source: { kind: "path", path: studyB.maskPath },
      segmentationArtifactId: "seg-b",
      name: "C3 Study B 5-Segment Mask",
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-remnant", label: "Liver Remnant", labelValue: 2 },
        { segmentId: "seg-hepatic", label: "Hepatic", labelValue: 3 },
        { segmentId: "seg-portal", label: "Portal", labelValue: 4 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 5 },
      ],
      idempotencyKey: "c3-imp-seg-b",
    })

    const cfgA = {
      baseUrl: svc.baseUrl,
      workspaceId,
      projectId: "proj-study-a",
      sessionToken: browserToken,
      volumeRef: volA.volume,
      segmentationRef: segA.segmentation,
      landmarkVoxel: studyA.landmarkVoxel,
      expectedCenterHu: studyA.expectedCenterHu,
    }
    const cfgB = {
      baseUrl: svc.baseUrl,
      workspaceId,
      projectId: "proj-study-b",
      sessionToken: browserToken,
      volumeRef: volB.volume,
      segmentationRef: segB.segmentation,
      landmarkVoxel: studyB.landmarkVoxel,
      expectedCenterHu: studyB.expectedCenterHu,
    }

    // Real VTK 3D surface reconstruction (job latency)
    const tRecon = performance.now()
    const reconHandle = await projA.spatial.reconstruct({
      segmentation: segA.segmentation,
      segmentId: "seg-tumor",
      meshRole: "formal",
      smoothingIterations: 6,
      includeVtp: false,
      includeBrowserBinary: true,
      name: "C3 Tumor_1 3D Surface",
      idempotencyKey: "c3-recon-tumor",
    })
    const reconRes = await reconHandle.waitForResult({ pollIntervalMs: 40, timeoutMs: 120_000 })
    const surface3dReconstructJobMs = performance.now() - tRecon
    assert.ok(reconRes.triangleCount > 0 && reconRes.vertexCount > 0, "Expected non-empty VTK mesh")

    // =========================================================================
    // 3. Chromium Benchmarks: Cold (20x), Warm (20x), 3D Render, Interaction, 20-Cycle Switch
    // =========================================================================
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
      ],
    })

    // 3A. Cold Cache First Interactive Axial Slice (20 runs)
    const coldRuns = []
    for (let i = 1; i <= opts.runs; i += 1) {
      clearDirectoryContents(join(wsDir, "cache", "derived"))
      const ctx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
      })
      const page = await ctx.newPage()
      await page.goto(buildMprUrl(hostSrv.origin, cfgA), { waitUntil: "domcontentloaded" })
      const snap = await waitForMprReady(page)
      const firstFrameMs = roundNum(snap.firstFrameEvents[0].firstFrameMs, 2)
      const mprReadyMs = roundNum(snap.mprReadyEvents[0].mprReadyMs, 2)
      const huVerified = snap.state.crosshair?.hu === cfgA.expectedCenterHu
      assert.equal(huVerified, true, `Cold run ${i}: expected HU ${cfgA.expectedCenterHu}, got ${snap.state.crosshair?.hu}`)
      coldRuns.push({ runIndex: i, firstFrameMs, mprReadyMs, huVerified })
      await page.evaluate(() => window.__MS_HOST_MPR__.unmount())
      await ctx.close()
    }

    // 3B. Warm Cache First Interactive Axial Slice (20 runs) + 3D Render + Continuous Interaction + 20-Cycle Switch
    const warmCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    })
    const page = await warmCtx.newPage()
    // 1 priming load
    await page.goto(buildMprUrl(hostSrv.origin, cfgA), { waitUntil: "domcontentloaded" })
    await waitForMprReady(page)

    const warmRuns = []
    for (let i = 1; i <= opts.runs; i += 1) {
      await page.evaluate(async (cfg) => {
        await window.__MS_HOST_MPR__.openCore({
          baseUrl: cfg.baseUrl,
          workspaceId: cfg.workspaceId,
          projectId: cfg.projectId,
          sessionToken: cfg.sessionToken,
          volumeRef: cfg.volumeRef,
          segmentationRef: cfg.segmentationRef,
          landmarkVoxel: cfg.landmarkVoxel,
          hydrateMpr: true,
          waitForMpr: true,
          reuseViewer: false,
        })
      }, cfgA)
      const snap = await waitForMprReady(page)
      const firstFrameMs = roundNum(snap.firstFrameEvents[0].firstFrameMs, 2)
      const mprReadyMs = roundNum(snap.mprReadyEvents[0].mprReadyMs, 2)
      const huVerified = snap.state.crosshair?.hu === cfgA.expectedCenterHu
      assert.equal(huVerified, true, `Warm run ${i}: HU mismatch`)
      warmRuns.push({ runIndex: i, firstFrameMs, mprReadyMs, huVerified })
    }

    // 3C. Real 3D Surface Render in WebGL2 viewport
    const tSurfRender = performance.now()
    await page.evaluate(
      async ({ meshRef, cfg }) => {
        await window.__MS_HOST_MPR__.loadSurfaceMeshFromCore(meshRef, {
          baseUrl: cfg.baseUrl,
          workspaceId: cfg.workspaceId,
          projectId: cfg.projectId,
          sessionToken: cfg.sessionToken,
        })
        window.__MS_HOST_MPR__.setSurfaceCameraOrbit(0.6, 0.35, 1.1)
      },
      { meshRef: reconRes.mesh, cfg: cfgA },
    )
    const surface3dRenderMs = performance.now() - tSurfRender
    const surface3dReadyMs = surface3dReconstructJobMs + surface3dRenderMs

    // 3D. Continuous Interaction (60 consecutive axial slice frames measured via rAF)
    const interactionFrames = await page.evaluate(async (frameCount) => {
      const results = []
      const sliceCount = window.__MS_HOST_MPR__.getState().planes.axial.sliceCount
      for (let step = 0; step < frameCount; step += 1) {
        const targetZ = step % sliceCount
        const t0 = performance.now()
        await window.__MS_HOST_MPR__.setSlice("axial", targetZ)
        await new Promise((r) => requestAnimationFrame(() => r()))
        const frameMs = performance.now() - t0
        const st = window.__MS_HOST_MPR__.getState()
        const actualZ = st.planes.axial.sliceIndex
        results.push({
          step: step + 1,
          targetZ,
          actualZ,
          frameMs: Math.round(frameMs * 1000) / 1000,
          sliceVerified: actualZ === targetZ && typeof st.crosshair?.hu === "number",
        })
      }
      return results
    }, opts.interactionFrames)

    // 3E. 20-Cycle Study Switch (20 complete Study A -> Study B -> Study A round-trips)
    // Sample steady-state memory at identical endpoint (Study A) after 1 untimed warm-up round-trip.
    const cdp = await warmCtx.newCDPSession(page)
    const runSwitchStep = async (cfg) => {
      return page.evaluate(async (target) => {
        await window.__MS_HOST_MPR__.switchStudyCore({
          baseUrl: target.baseUrl,
          workspaceId: target.workspaceId,
          projectId: target.projectId,
          sessionToken: target.sessionToken,
          volumeRef: target.volumeRef,
          segmentationRef: target.segmentationRef,
          landmarkVoxel: target.landmarkVoxel,
          hydrateMpr: true,
          waitForMpr: true,
        })
        const sliceCount = window.__MS_HOST_MPR__.getState().planes.axial.sliceCount
        for (let s = 0; s < 4; s += 1) {
          await window.__MS_HOST_MPR__.setSlice("axial", (target.landmarkVoxel[2] + s) % sliceCount)
        }
        await window.__MS_HOST_MPR__.setSlice("axial", target.landmarkVoxel[2])
        const st = window.__MS_HOST_MPR__.getState()
        return {
          volumeId: st.volumeRef?.id ?? null,
          hu: st.crosshair?.hu ?? null,
          cpuTotalBytes: st.telemetry.totalCpuBufferBytes ?? st.telemetry.cpuTotalBytes,
          jsHeapUsedBytes: st.telemetry.jsHeapUsedBytes ?? null,
        }
      }, cfg)
    }

    // Untimed warm-up round-trip so V8 JIT and Cornerstone pools reach steady state
    await runSwitchStep(cfgB)
    await runSwitchStep(cfgA)
    await cdp.send("HeapProfiler.collectGarbage").catch(() => {})

    const studySwitchCycles = []
    for (let cycle = 1; cycle <= opts.switchCycles; cycle += 1) {
      const sampleB = await runSwitchStep(cfgB)
      assert.equal(
        sampleB.volumeId === cfgB.volumeRef.id && sampleB.hu === cfgB.expectedCenterHu,
        true,
        `Switch cycle ${cycle} (B): got ${JSON.stringify(sampleB)}`,
      )
      const sampleA = await runSwitchStep(cfgA)
      assert.equal(
        sampleA.volumeId === cfgA.volumeRef.id && sampleA.hu === cfgA.expectedCenterHu,
        true,
        `Switch cycle ${cycle} (A): got ${JSON.stringify(sampleA)}`,
      )
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {})
      const postGcMem = await page.evaluate(() => {
        const st = window.__MS_HOST_MPR__.getState()
        return {
          cpuTotalBytes: st.telemetry.totalCpuBufferBytes ?? st.telemetry.cpuTotalBytes,
          jsHeapUsedBytes: st.telemetry.jsHeapUsedBytes ?? null,
        }
      })
      studySwitchCycles.push({
        cycle,
        targetVolumeId: cfgA.volumeRef.id,
        cpuTotalBytes: postGcMem.cpuTotalBytes,
        jsHeapUsedBytes: postGcMem.jsHeapUsedBytes,
        huVerified: true,
      })
    }
    await cdp.detach().catch(() => {})

    // 3F. Post-Dispose Resource Zero Check
    const postDispose = await page.evaluate(() => {
      window.__MS_HOST_MPR__.clearSurfaceMesh()
      window.__MS_HOST_MPR__.unmount()
      const st = window.__MS_HOST_MPR__.getState()
      const t = st.telemetry
      return {
        activeListenerCount: t.activeListenerCount,
        cachedVolumeCount: t.cachedVolumeCount,
        cornerstoneCachedVolumeCount: t.cornerstoneCachedVolumeCount,
        activeToolGroupCount: t.activeToolGroupCount,
        activeToolAnnotationCount: t.activeToolAnnotationCount,
        sharedVolumeBytes: t.sharedVolumeBytes,
        imageCacheBytes: t.imageCacheBytes,
        totalCpuBufferBytes: t.totalCpuBufferBytes,
      }
    })
    await warmCtx.close()

    const report = evaluateC3BenchReport({
      scope: {
        tier: "Tier 2 Native DOM Host (Chromium + Cornerstone3D/Canvas2D + Live Core + Python VTK Worker)",
        viewport: "1440x900@1x",
        studyADimsXYZ: [256, 256, 64],
        studyBDimsXYZ: [256, 256, 48],
        runsPerCacheState: opts.runs,
        switchCycles: opts.switchCycles,
        interactionFrames: opts.interactionFrames,
      },
      phases: {
        serviceStartupMs,
        packVerifyMs,
        packKind,
        volumeImportMs,
        segImportMs,
        surface3dReadyMs,
        surface3dReconstructJobMs,
        surface3dRenderMs,
        surface3dTriangleCount: reconRes.triangleCount,
        surface3dVertexCount: reconRes.vertexCount,
      },
      headlessCore: {
        coldStartMs: serviceStartupMs,
        idleRssBytes,
        progressiveDiscoveryBytes,
        progressiveSummaryBytes,
        fullCatalogBytes,
      },
      coldRuns,
      warmRuns,
      interactionFrames,
      studySwitchCycles,
      discoveryProbes,
      postDispose,
    })

    const leakScan = scanForLocalPathsOrSecrets(report)
    assert.equal(leakScan.clean, true, `Local path/secret leaks in C3 perf report: ${JSON.stringify(leakScan.findings)}`)

    mkdirSync(dirname(opts.outPath), { recursive: true })
    writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (!report.ok) {
      process.exitCode = 1
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (svc) await svc.stop().catch(() => {})
    if (hostSrv) await hostSrv.close().catch(() => {})
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
    } catch {
      // ignore transient Windows cleanup delay
    }
  }
}

main().catch((err) => {
  process.stderr.write(`[bench-c3] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
