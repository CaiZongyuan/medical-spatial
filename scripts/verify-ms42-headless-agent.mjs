#!/usr/bin/env node
/**
 * MS-42 (`AGT-01`) Repeatable Headless External-Agent E2E Verification & M4 Ship Recording Script.
 *
 * Runs 100% headlessly (ZERO Studio, ZERO Pi, ZERO external network requests):
 *   1. Starts a real local Core Service + Python Spatial Worker on loopback port 0.
 *   2. Seeds a perturbed baseline segmentation in `proj-agent-case` and an isolated held-out
 *      ground-truth reference in `proj-eval-heldout` (strictly inaccessible to the Agent).
 *   3. Executes the entire external-agent loop strictly via `medical` CLI subprocesses using
 *      a scoped `commentGrant` token: discovery -> claim -> run create -> composite observation
 *      bundle (overview + montage + orthogonal crops + raw HU sample + volume stats) ->
 *      HU-grounded bounded ROI edit -> 4-pillar verification -> submit-review -> in-place reply
 *      -> run complete & archive.
 *   4. Exercises all 4 forbidden boundary probes (out-of-ROI write, self-approval, held-out
 *      reference & remote host egress, stale baseline).
 *   5. Evaluates candidate vs held-out reference and inspects the exact same run/review/reply
 *      from an independent clinician SDK client.
 *
 * Usage:
 *   node scripts/verify-ms42-headless-agent.mjs [--out <summary.json>]
 *   Append --studio to review the same submission in Chromium after the CLI run.
 *   Append --dual-case to run both synthetic-phantom and CRLM-structured 5-segment offline cases
 *     through: progressive discovery (<=6 KB) -> observe -> 5mm distance (<=1e-6 mm) -> ROI edit
 *     -> submit-review -> reply -> Core Restart #1 (clinician review/edit/verdict)
 *     -> Core Restart #2 (strict read-only replay: 0 model calls, 0 jobs, 0 medical writes).
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

const NX = 24
const NY = 20
const NZ = 16
const TARGET_SLICE_Z = 8
const AUTHORIZED_ROI = [13, 18, 8, 13, 8, 9]
const LESION_HU_THRESHOLD = 180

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
  new Uint8Array(hdr, 344, 4).set(new TextEncoder().encode("n+1\0"))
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

async function runCli(args, envOverrides) {
  const cleanEnv = { ...process.env }
  delete cleanEnv.HTTP_PROXY
  delete cleanEnv.HTTPS_PROXY
  delete cleanEnv.http_proxy
  delete cleanEnv.https_proxy
  const finalArgs = args.includes("--json") ? args : [...args, "--json"]
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...finalArgs],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...cleanEnv, ...envOverrides },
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

function unpackFull3dDims(readRes, nx, ny, nz) {
  const out = new Uint8Array(nx * ny * nz)
  for (let z = 0; z < nz; z += 1) {
    out.set(readRes.unpackSlice(z), z * nx * ny)
  }
  return out
}

function unpackFull3d(readRes) {
  return unpackFull3dDims(readRes, NX, NY, NZ)
}

function evaluateHeldOutDims(baseline, candidate, heldOutRef, roi, nx, ny, nz) {
  const [rx0, rx1, ry0, ry1, rz0, rz1] = roi
  let refVoxels = 0
  let baseVoxels = 0
  let candVoxels = 0
  let baseInter = 0
  let candInter = 0
  let inRoiChangedVoxels = 0
  let outOfRoiChangedVoxels = 0
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z)
        const r = heldOutRef[idx] > 0 ? 1 : 0
        const b = baseline[idx] > 0 ? 1 : 0
        const c = candidate[idx] > 0 ? 1 : 0
        refVoxels += r
        baseVoxels += b
        candVoxels += c
        baseInter += b & r
        candInter += c & r
        if (b !== c) {
          const inRoi =
            x >= rx0 && x < rx1 && y >= ry0 && y < ry1 && z >= rz0 && z < rz1
          if (inRoi) inRoiChangedVoxels += 1
          else outOfRoiChangedVoxels += 1
        }
      }
    }
  }
  return {
    refVoxels,
    baseVoxels,
    candVoxels,
    baselineDice: Number(((2 * baseInter) / (baseVoxels + refVoxels)).toFixed(6)),
    candidateDice: Number(((2 * candInter) / (candVoxels + refVoxels)).toFixed(6)),
    inRoiChangedVoxels,
    outOfRoiChangedVoxels,
  }
}

function evaluateHeldOut(baseline, candidate, heldOutRef, roi) {
  return evaluateHeldOutDims(baseline, candidate, heldOutRef, roi, NX, NY, NZ)
}

function findChromiumExecutable() {
  if (process.env.MS_CHROMIUM_PATH && existsSync(process.env.MS_CHROMIUM_PATH)) {
    return process.env.MS_CHROMIUM_PATH
  }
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
  return undefined
}

function countDicomFiles(dir) {
  if (!existsSync(dir)) return 0
  let count = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) count += countDicomFiles(full)
    else if (entry.name.toLowerCase().endsWith(".dcm")) count += 1
  }
  return count
}

function findOptionalCrlmSourceDir(explicitDir) {
  const candidates = [
    explicitDir,
    process.env.MS_CRLM_PACK_DIR ? resolve(process.env.MS_CRLM_PACK_DIR) : null,
    process.env.MS_CRLM_SOURCE_DIR ? resolve(process.env.MS_CRLM_SOURCE_DIR) : null,
    resolve(REPO_ROOT, ".scratch", "data", "tcia-crlm"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data", "tcia-crlm"),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (countDicomFiles(join(dir, "ct")) >= 1 && countDicomFiles(join(dir, "seg")) >= 1) {
      return dir
    }
  }
  return null
}

async function reviewInStudio(service, project, params, evidenceDir) {
  const {
    projectId = "proj-agent-case",
    volumeId = "vol-ct",
    segmentationId = "seg-case",
    targetSegmentId = "seg-tumor",
    commentId = "cmt-ms42-ship",
    deliveryId = "cdeliv-ms42-ship",
    reviewId,
    runId,
    targetSliceZ = TARGET_SLICE_Z,
    initialSlice = 2,
    editVoxel = [16, 11],
    expectedBeforeVoxels = null,
    expectedEditedVoxels = null,
    evidencePrefix = "",
  } = params
  const { chromium } = await import("playwright-core")
  const { localBrowserCredential } = await import("../apps/server/dist/index.js")
  const workspaceId = service.discovery.workspaceId
  const credential = localBrowserCredential([workspaceId], service.baseUrl)
  credential.principal.allowedProjects = [projectId]
  const { token } = service.authManager.issueCredential(credential)
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true })
  const chromiumExe = findChromiumExecutable()
  const browser = await chromium.launch({
    ...(chromiumExe ? { executablePath: chromiumExe } : {}),
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1050 } })
    page.setDefaultTimeout(15000)
    const errors = []
    page.on("pageerror", (error) => errors.push(error.name))
    const ui = (id) => page.getByTestId(id)
    const capture = async (name) => {
      if (evidenceDir) {
        await page.screenshot({ path: join(evidenceDir, `${evidencePrefix}${name}.png`) })
      }
    }
    const boot = new URL(service.baseUrl)
    boot.search = new URLSearchParams({
      workspaceId,
      projectId,
      volumeId,
      slice: String(initialSlice),
    })
    boot.hash = "sessionToken=" + token
    await page.goto(boot.href, { waitUntil: "domcontentloaded" }).catch(() => {
      throw new Error("Studio failed to load on the restarted Core service")
    })
    const axial = ui("mpr-viewport-axial")
    await axial.waitFor()
    const openInspectorTab = async (tabId) => {
      const toggle = ui("study-inspector-toggle-btn")
      if (await toggle.isVisible().catch(() => false)) {
        if ((await toggle.getAttribute("aria-pressed")) !== "true") {
          await toggle.click()
        }
      }
      const tab = ui(`inspector-rail-tab-${tabId}`)
      if (await tab.isVisible().catch(() => false)) {
        await tab.click()
      }
    }
    await openInspectorTab("review")
    const openDiff = ui("review-queue-open-diff-" + reviewId)
    await openDiff.waitFor()
    const actualInitialSlice = Number(await axial.getAttribute("data-slice-index"))
    assert.equal(actualInitialSlice, initialSlice)
    await openDiff.click()
    const banner = ui("review-diff-banner")
    await banner.waitFor()
    assert.equal(await banner.getAttribute("data-review-id"), reviewId)
    assert.match(
      await ui("review-diff-candidate-ref").innerText(),
      new RegExp(`${segmentationId}@2`),
    )
    const chain = ui("review-diff-citation-chain")
    assert.equal(await chain.getAttribute("data-comment-id"), commentId)
    assert.equal(await chain.getAttribute("data-delivery-id"), deliveryId)
    assert.equal(await chain.getAttribute("data-run-id"), runId)
    const reviewSlice = Number(await axial.getAttribute("data-slice-index"))
    assert.equal(reviewSlice, targetSliceZ)
    await ui(`review-diff-segment-row-${targetSegmentId}`).waitFor()
    await capture("01-review")

    // Modify a separate draft and undo the correction before approving the original.
    await ui(`review-adopt-segment-${targetSegmentId}`).check()
    await ui("review-diff-adopt-btn").click()
    await banner.waitFor({ state: "hidden" })
    const drafts = await project.drafts.list({ status: "open" })
    const adopted = drafts.items.filter((draft) => draft.adoptedFromReviewId === reviewId)
    assert.equal(adopted.length, 1)
    const draft = adopted[0]
    assert.equal(draft.authorId, credential.principal.actorId)
    const inspectDraft = () => project.drafts.inspect(draft.draftId)
    const tumorCount = (state) => state.segmentSummary.find((s) => s.segmentId === targetSegmentId).voxelCount
    const before = await inspectDraft()
    const beforeCount = tumorCount(before)
    assert.deepEqual(draft.adoptedFromCandidate, { id: segmentationId, revision: 2 })
    if (expectedBeforeVoxels !== null) {
      assert.equal(beforeCount, expectedBeforeVoxels)
    }
    await openInspectorTab("layers")
    await ui(`segment-select-${targetSegmentId}`).click()
    await ui("tool-brush-btn").click()
    await ui("single-slice-refine-view").waitFor()
    await ui("slice-slider").fill(String(targetSliceZ))
    await ui("brush-radius-slider").fill("1")
    const pos = await axial.evaluate(
      (el, [vx, vy]) => {
        const d = el.dataset
        return {
          x: Number(d.drawX) + (vx + 0.5) * Number(d.drawW) / Number(d.imgW),
          y: Number(d.drawY) + (vy + 0.5) * Number(d.drawH) / Number(d.imgH),
        }
      },
      editVoxel,
    )
    await ui("axial-slice-canvas").click({ position: pos })
    await ui("tool-undo-btn").click({ trial: true })
    const edited = await inspectDraft()
    const editedCount = tumorCount(edited)
    if (expectedEditedVoxels !== null) {
      assert.equal(editedCount, expectedEditedVoxels)
    } else {
      assert.notEqual(
        editedCount,
        beforeCount,
        `Studio clinician brush edit should alter ${targetSegmentId} voxel count`,
      )
    }
    await capture("02-edit")
    await ui("tool-undo-btn").click()
    await ui("tool-redo-btn").click({ trial: true })
    const restored = await inspectDraft()
    // NIfTI import can alias the object digest to the logical mask digest.
    // Compare decoded voxel content across import and edit representations.
    const maskSummary = (state) => state.segmentSummary.map(
      ({ segmentId, voxelCount, logicalMaskSha256 }) => ({ segmentId, voxelCount, logicalMaskSha256 }),
    )
    assert.deepEqual(maskSummary(restored), maskSummary(before))
    assert.equal((await project.reviews.getApprovedHead(segmentationId)).approvedHead, null)
    await openInspectorTab("review")
    await openDiff.click()
    await banner.waitFor()
    await ui("review-verdict-reason-input").fill("合成案例复核通过，缺口补齐，区域外无改动。")
    await ui("review-diff-approve-btn").click()
    await ui("review-diff-resolved-summary").waitFor()
    const { approvedHead } = await project.reviews.getApprovedHead(segmentationId)
    assert.deepEqual(approvedHead, { id: segmentationId, revision: 2 })
    await capture("03-approved")
    assert.deepEqual(errors, [])
    return {
      initialSlice: actualInitialSlice,
      reviewSlice,
      reviewId,
      runId,
      approvedHead,
      draftId: draft.draftId,
      tumorVoxelsBefore: beforeCount,
      tumorVoxelsEdited: editedCount,
      tumorVoxelsRestored: tumorCount(restored),
    }
  } finally {
    await browser.close()
  }
}

function countSqliteRowsReadOnly(wsDir) {
  const db = new DatabaseSync(join(wsDir, "core.sqlite"), { readOnly: true })
  try {
    const jobs = Number(db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n)
    const revisions = Number(db.prepare("SELECT COUNT(*) AS n FROM revisions").get().n)
    return { jobs, revisions }
  } finally {
    db.close()
  }
}

function buildDualCaseFixtures() {
  return [
    {
      caseId: "synthetic-phantom",
      caseSource: "synthetic-phantom",
      label: "Synthetic Abdominal CT Phantom (2 segments)",
      dims: [24, 20, 16],
      targetSliceZ: 8,
      roi: [12, 20, 7, 15, 8, 9],
      anchorVoxel: [16, 11, 8],
      landmarkAVoxel: [13, 8, 8],
      oobVoxel: [5, 5, 8],
      clinicianEditVoxel: [14, 9, 8],
      studioEditVoxel: [18, 11],
      lesionHuThreshold: 180,
      strokeRadiusMm: 0.45,
      landmarkDeltaLps: [3.0, 4.0, 0.0], // exact 5.000000 mm in-plane oblique strictly inside ROI
      sform: {
        sformRasRow0: [-0.8, 0, 0, 80],
        sformRasRow1: [0, -0.9, 0, 70],
        sformRasRow2: [0, 0, 2.0, -160],
      },
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 2 },
      ],
      targetSegmentId: "seg-tumor",
      populate: (ctI16, refMask, pertMask, [nx, ny, nz]) => {
        ctI16.fill(-150)
        for (let z = 5; z < 11; z += 1) {
          for (let y = 4; y < 12; y += 1) {
            for (let x = 4; x < 12; x += 1) {
              const idx = x + nx * (y + ny * z)
              ctI16[idx] = 60
              refMask[idx] = 1
              pertMask[idx] = 1
            }
          }
        }
        for (let z = 7; z < 10; z += 1) {
          for (let y = 8; y < 13; y += 1) {
            for (let x = 13; x < 18; x += 1) {
              const idx = x + nx * (y + ny * z)
              ctI16[idx] = 260
              refMask[idx] = 2
              const dropped = z === 8 && x >= 15 && x < 18 && y >= 10 && y < 13
              if (!dropped) pertMask[idx] = 2
            }
          }
        }
      },
    },
    {
      caseId: "crlm-structured-5seg",
      caseSource: "synthetic-crlm-5seg-offline",
      label: "CRLM-CT-1005 Structured Offline 5-Segment Liver Case",
      dims: [48, 48, 24],
      targetSliceZ: 12,
      roi: [26, 33, 20, 27, 10, 15],
      anchorVoxel: [29, 23, 12],
      landmarkAVoxel: [27, 23, 11],
      oobVoxel: [8, 8, 12],
      clinicianEditVoxel: [27, 21, 12],
      studioEditVoxel: [32, 24],
      lesionHuThreshold: 210,
      strokeRadiusMm: 0.4,
      landmarkDeltaLps: [3.0, 0.0, 4.0], // exact 5.000000 mm oblique 3D cross-slice strictly inside ROI
      // Matches CRLM-CT-1005 physical spacing (0.771484 x 0.771484 x 1.5 mm) & LPS origin (-197.5, -213.5, -423)
      sform: {
        sformRasRow0: [-0.771484, 0, 0, 197.5],
        sformRasRow1: [0, -0.771484, 0, 213.5],
        sformRasRow2: [0, 0, 1.5, -423.0],
      },
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-remnant", label: "Liver Remnant", labelValue: 2 },
        { segmentId: "seg-hepatic", label: "Hepatic", labelValue: 3 },
        { segmentId: "seg-portal", label: "Portal", labelValue: 4 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 5 },
      ],
      targetSegmentId: "seg-tumor",
      populate: (ctI16, refMask, pertMask, [nx, ny, nz]) => {
        ctI16.fill(-120)
        // #1 Liver parenchyma (77 HU matching CRLM-CT-1005 landmark HU)
        for (let z = 4; z < 20; z += 1) {
          for (let y = 10; y < 38; y += 1) {
            for (let x = 8; x < 40; x += 1) {
              const idx = x + nx * (y + ny * z)
              ctI16[idx] = 77
              refMask[idx] = 1
              pertMask[idx] = 1
            }
          }
        }
        // #2 Liver Remnant (left lateral / medial functional remnant)
        for (let z = 6; z < 18; z += 1) {
          for (let y = 12; y < 26; y += 1) {
            for (let x = 10; x < 21; x += 1) {
              const idx = x + nx * (y + ny * z)
              ctI16[idx] = 75
              refMask[idx] = 2
              pertMask[idx] = 2
            }
          }
        }
        // #3 Hepatic vein branch
        for (let z = 8; z < 16; z += 1) {
          for (let y = 14; y < 18; y += 1) {
            for (let x = 22; x < 34; x += 1) {
              const idx = x + nx * (y + ny * z)
              ctI16[idx] = 145
              refMask[idx] = 3
              pertMask[idx] = 3
            }
          }
        }
        // #4 Portal vein branch
        for (let z = 8; z < 16; z += 1) {
          for (let y = 29; y < 33; y += 1) {
            for (let x = 22; x < 34; x += 1) {
              const idx = x + nx * (y + ny * z)
              ctI16[idx] = 165
              refMask[idx] = 4
              pertMask[idx] = 4
            }
          }
        }
        // #5 Tumor_1 inside right lobe with missed lateral margin on z=12 inside authorized ROI
        for (let z = 10; z < 15; z += 1) {
          for (let y = 21; y < 26; y += 1) {
            for (let x = 27; x < 32; x += 1) {
              const idx = x + nx * (y + ny * z)
              ctI16[idx] = 260
              refMask[idx] = 5
              const dropped = z === 12 && x >= 29 && x < 32 && y >= 23 && y < 26
              if (!dropped) pertMask[idx] = 5
            }
          }
        }
      },
    },
  ]
}

async function runDualCaseScenario(spec, { useStudio = false, evidenceDir = null } = {}) {
  const [nx, ny, nz] = spec.dims
  const wsDir = mkdtempSync(join(tmpdir(), `ms42-dual-${spec.caseId}-ws-`))
  const dataDir = mkdtempSync(join(tmpdir(), `ms42-dual-${spec.caseId}-data-`))
  let svc = null

  try {
    const ctBuf = new ArrayBuffer(nx * ny * nz * 2)
    const ctI16 = new Int16Array(ctBuf)
    const refMask = new Uint8Array(nx * ny * nz)
    const pertMask = new Uint8Array(nx * ny * nz)
    spec.populate(ctI16, refMask, pertMask, spec.dims)

    const ctPath = join(dataDir, `${spec.caseId}-ct.nii`)
    const pertPath = join(dataDir, `${spec.caseId}-pert.nii`)
    const refPath = join(dataDir, `${spec.caseId}-ref.nii`)
    writeSyntheticNifti1({
      filePath: ctPath,
      dimsXYZ: spec.dims,
      datatypeCode: 4,
      ...spec.sform,
      dataBytes: new Uint8Array(ctBuf),
    })
    writeSyntheticNifti1({
      filePath: pertPath,
      dimsXYZ: spec.dims,
      datatypeCode: 2,
      ...spec.sform,
      dataBytes: pertMask,
    })
    writeSyntheticNifti1({
      filePath: refPath,
      dimsXYZ: spec.dims,
      datatypeCode: 2,
      ...spec.sform,
      dataBytes: refMask,
    })

    const workspaceId = `ws-dual-${spec.caseId}`
    const projectId = "proj-agent-case"
    const heldoutProjectId = "proj-eval-heldout"
    const serviceOptions = {
      workspaceDir: wsDir,
      workspaceId,
      hostName: `dual-${spec.caseId}-host`,
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [dataDir],
      initialCredentials: [
        {
          principal: {
            actorId: "clinician-dual",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectId, heldoutProjectId],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "agent-unbound-dual",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectId],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
            ],
          },
        },
      ],
    }

    svc = await ensureWorkspaceService(serviceOptions)
    assert.equal(svc.role, "owner")
    const clinicianToken1 = svc.issuedCredentials[0].token
    const unboundAgentToken = svc.issuedCredentials[1].token

    const clinicianSdk1 = createClient({ baseUrl: svc.baseUrl, token: clinicianToken1, workspaceId })
    await clinicianSdk1.projects.create({ projectId, name: spec.label, idempotencyKey: `proj-${spec.caseId}` })
    await clinicianSdk1.projects.create({ projectId: heldoutProjectId, name: "Held-Out Reference", idempotencyKey: `eval-${spec.caseId}` })
    const caseProj1 = clinicianSdk1.projects.open(projectId)
    const evalProj1 = clinicianSdk1.projects.open(heldoutProjectId)

    const ctImport = await caseProj1.nifti.importVolume({
      source: { kind: "path", path: ctPath },
      name: `${spec.caseId} CT`,
      volumeArtifactId: "vol-ct",
      intensityUnit: "HU",
      idempotencyKey: `imp-ct-${spec.caseId}`,
    })
    const segImport = await caseProj1.nifti.importMask({
      referenceVolume: ctImport.volume,
      source: { kind: "path", path: pertPath },
      name: `${spec.caseId} Perturbed Seg`,
      segments: spec.segments,
      segmentationArtifactId: "seg-case",
      idempotencyKey: `imp-seg-${spec.caseId}`,
    })
    const evalCt = await evalProj1.nifti.importVolume({
      source: { kind: "path", path: ctPath },
      name: "Eval CT",
      volumeArtifactId: "vol-eval-ct",
      intensityUnit: "HU",
      idempotencyKey: `imp-eval-ct-${spec.caseId}`,
    })
    const evalRef = await evalProj1.nifti.importMask({
      referenceVolume: evalCt.volume,
      source: { kind: "path", path: refPath },
      name: "Held-Out Reference",
      segments: spec.segments,
      segmentationArtifactId: "seg-ref",
      idempotencyKey: `imp-eval-ref-${spec.caseId}`,
    })

    const grid = ctImport.regularGrid
    const anchorLPS = voxelToLps(grid.voxelToWorld, ...spec.anchorVoxel)
    const landmarkALps = voxelToLps(grid.voxelToWorld, ...spec.landmarkAVoxel)
    const landmarkBLps = [
      landmarkALps[0] + spec.landmarkDeltaLps[0],
      landmarkALps[1] + spec.landmarkDeltaLps[1],
      landmarkALps[2] + spec.landmarkDeltaLps[2],
    ]
    const [rx0, rx1, ry0, ry1] = spec.roi
    const polyLPS = [
      voxelToLps(grid.voxelToWorld, rx0, ry0, spec.targetSliceZ),
      voxelToLps(grid.voxelToWorld, rx1 - 1, ry0, spec.targetSliceZ),
      voxelToLps(grid.voxelToWorld, rx1 - 1, ry1 - 1, spec.targetSliceZ),
      voxelToLps(grid.voxelToWorld, rx0, ry1 - 1, spec.targetSliceZ),
    ]

    const baseInspect = await caseProj1.segmentations.inspect("seg-case", 1)
    const baseSiblingDigests = Object.fromEntries(
      baseInspect.segments
        .filter((s) => s.segmentId !== spec.targetSegmentId)
        .map((s) => [s.segmentId, { logical: s.logicalMaskSha256, object: s.objectDigestSha256 }]),
    )

    const commentId = `cmt-dual-${spec.caseId}`
    const deliveryId = `cdeliv-dual-${spec.caseId}`
    const grantId = `cgrant-dual-${spec.caseId}`
    const cmt = await caseProj1.comments.create({
      commentId,
      volume: ctImport.volume,
      target: segImport.segmentation,
      segmentId: spec.targetSegmentId,
      frameId: grid.spatial.frameId,
      anchor: {
        kind: "sliceROI",
        planeOriginLPS: polyLPS[0],
        normalLPS: [0, 0, 1],
        polygonLPS: polyLPS,
      },
      message: `Inspect ${spec.targetSegmentId} on slice z=${spec.targetSliceZ}, record 5mm landmark distance, and repair missed ROI margin.`,
      idempotencyKey: `cmt-create-${spec.caseId}`,
    })
    const sent = await caseProj1.comments.send({
      commentId: cmt.comment.commentId,
      intent: "edit",
      grantId,
      deliveryId,
      targetSessionId: `sess-dual-${spec.caseId}`,
      allowedSegments: [spec.targetSegmentId],
      roi: { roiIjk: spec.roi },
      idempotencyKey: `cmt-send-${spec.caseId}`,
    })

    const agentCred = svc.authManager.issueCredential({
      principal: {
        actorId: `external-agent-${spec.caseId}`,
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

    // --- Phase 1: External Headless Agent via CLI ---
    const idsOnlyRes = await runCli(["operations", "list", "--authorized", "--ids-only"], agentEnv)
    assert.equal(idsOnlyRes.exitCode, 0)
    const idsOnlyBytes = Buffer.byteLength(idsOnlyRes.stdout, "utf8")
    assert.ok(idsOnlyBytes <= 6144, `Progressive --ids-only discovery exceeded 6 KB (${idsOnlyBytes} B)`)

    const summaryRes = await runCli(["operations", "list", "--authorized", "--summary"], agentEnv)
    assert.equal(summaryRes.exitCode, 0)
    const summaryBytes = Buffer.byteLength(summaryRes.stdout, "utf8")

    const claimRes = await runCli([
      "comment", "claim-delivery",
      "--delivery", deliveryId,
      "--session", `sess-dual-${spec.caseId}`,
      "--idempotency-key", `claim-${spec.caseId}`,
    ], agentEnv)
    assert.equal(claimRes.exitCode, 0)

    const runCreateRes = await runCli([
      "run", "create",
      "--run-id", `run-dual-${spec.caseId}`,
      "--title", `Dual-Case Headless Run (${spec.caseId})`,
      "--input-rev", "volume=vol-ct@1",
      "--input-rev", "segmentation=seg-case@1",
      "--comment", commentId,
      "--delivery", deliveryId,
      "--comment-grant", grantId,
      "--idempotency-key", `run-create-${spec.caseId}`,
    ], agentEnv)
    assert.equal(runCreateRes.exitCode, 0)
    const runId = runCreateRes.json.data.run.runId

    const roiVoxels = []
    for (let y = spec.roi[2]; y < spec.roi[3]; y += 1) {
      for (let x = spec.roi[0]; x < spec.roi[1]; x += 1) {
        roiVoxels.push([x, y, spec.targetSliceZ])
      }
    }
    const obsBundle = await runCli([
      "observation", "bundle",
      "--volume", "vol-ct@1",
      "--segmentation", "seg-case@1",
      "--comment", commentId,
      "--anchor-lps", anchorLPS.join(","),
      "--run", runId,
      "--items-json", JSON.stringify([
        { itemId: "ov", kind: "image.overview", plane: "axial" },
        { itemId: "crop", kind: "image.crop", plane: "axial", sizePx: [10, 10], includeOrthogonalPlanes: true },
        { itemId: "hu", kind: "image.sample", voxelsIjk: roiVoxels },
        { itemId: "vol", kind: "spatial.volume" },
      ]),
    ], agentEnv)
    assert.equal(obsBundle.exitCode, 0)

    // 5.000000 mm physical landmark distance measurement via CLI
    const lmARes = await runCli([
      "annotation", "create-point",
      "--label", "Landmark_A",
      "--point-lps", landmarkALps.join(","),
      "--reference", "vol-ct@1",
      "--segment", spec.targetSegmentId,
      "--artifact-id", `lm-a-${spec.caseId}`,
      "--idempotency-key", `lm-a-${spec.caseId}`,
    ], agentEnv)
    assert.equal(lmARes.exitCode, 0, `create-point A failed: ${lmARes.stderr || lmARes.stdout}`)
    const lmBRes = await runCli([
      "annotation", "create-point",
      "--label", "Landmark_B",
      "--point-lps", landmarkBLps.join(","),
      "--reference", "vol-ct@1",
      "--segment", spec.targetSegmentId,
      "--artifact-id", `lm-b-${spec.caseId}`,
      "--idempotency-key", `lm-b-${spec.caseId}`,
    ], agentEnv)
    assert.equal(lmBRes.exitCode, 0, `create-point B failed: ${lmBRes.stderr || lmBRes.stdout}`)

    const distRes = await runCli([
      "spatial", "distance",
      "--definition", "point-to-point",
      "--point-a", `lm-a-${spec.caseId}@1`,
      "--point-b", `lm-b-${spec.caseId}@1`,
      "--artifact-id", `meas-5mm-${spec.caseId}`,
      "--idempotency-key", `meas-5mm-${spec.caseId}`,
    ], agentEnv)
    assert.equal(distRes.exitCode, 0, `spatial distance failed: ${distRes.stderr || distRes.stdout}`)
    const distData = distRes.json.data?.result ?? distRes.json.data
    const distanceErrorMm = Math.abs(distData.distanceMm - 5.0)
    assert.ok(distanceErrorMm <= 1e-6, `5mm landmark error too large: ${distanceErrorMm}`)
    assert.equal(distData.unit, "mm")
    const measurementRef = `${distData.measurement.id}@${distData.measurement.revision}`

    const inspectDist1 = await runCli([
      "spatial", "inspect-distance",
      "--measurement", measurementRef,
    ], agentEnv)
    assert.equal(inspectDist1.exitCode, 0)
    assert.ok(Math.abs(inspectDist1.json.data.distanceMm - 5.0) <= 1e-6)

    // Bounded ROI edit + probes + submit-review + in-place reply
    const huSamples = obsBundle.json.data.items.find((i) => i.itemId === "hu").result.samples
    const detectedPts = huSamples
      .filter((s) => s.calibratedValue !== null && s.calibratedValue >= spec.lesionHuThreshold)
      .map((s) => s.worldLPS.join(","))
      .join(";")

    assert.equal((await runCli([
      "draft", "create",
      "--from", "seg-case@1",
      "--draft-id", `draft-dual-${spec.caseId}`,
      "--comment-grant", grantId,
      "--idempotency-key", `draft-create-${spec.caseId}`,
    ], agentEnv)).exitCode, 0)

    const oobProbe = await runCli([
      "draft", "stroke",
      "--draft", `draft-dual-${spec.caseId}`,
      "--expected-head", "seg-case@1",
      "--segment", spec.targetSegmentId,
      "--op", "paint",
      "--plane", "axial",
      "--slice", String(spec.targetSliceZ),
      "--points", voxelToLps(grid.voxelToWorld, ...spec.oobVoxel).join(","),
      "--radius-mm", "0.5",
      "--comment-grant", grantId,
      "--idempotency-key", `probe-oob-${spec.caseId}`,
    ], agentEnv)
    assert.equal(oobProbe.exitCode, 3)

    const strokeRes = await runCli([
      "draft", "stroke",
      "--draft", `draft-dual-${spec.caseId}`,
      "--expected-head", "seg-case@1",
      "--segment", spec.targetSegmentId,
      "--op", "paint",
      "--plane", "axial",
      "--slice", String(spec.targetSliceZ),
      "--points", detectedPts,
      "--radius-mm", String(spec.strokeRadiusMm),
      "--roi", spec.roi.join(","),
      "--comment-grant", grantId,
      "--idempotency-key", `stroke-${spec.caseId}`,
    ], agentEnv)
    assert.equal(strokeRes.exitCode, 0, `bounded stroke failed: ${strokeRes.stderr || strokeRes.stdout}`)

    const verBundle = await runCli([
      "observation", "bundle",
      "--mode", "verification",
      "--volume", "vol-ct@1",
      "--segmentation", "seg-case@2",
      "--baseline", "seg-case@1",
      "--draft", `draft-dual-${spec.caseId}`,
      "--comment", commentId,
      "--run", runId,
    ], agentEnv)
    assert.equal(verBundle.exitCode, 0)
    const verificationId = verBundle.json.data.verificationEvidence.verificationId

    const valRes = await runCli([
      "review", "validate",
      "--candidate", "seg-case@2",
      "--draft", `draft-dual-${spec.caseId}`,
    ], agentEnv)
    assert.equal(valRes.exitCode, 0)
    const validationId = valRes.json.data.validationId
    const candidateContentHash = valRes.json.data.contentHash

    const submitRes = await runCli([
      "draft", "submit-review",
      "--draft", `draft-dual-${spec.caseId}`,
      "--candidate", "seg-case@2",
      "--validation", validationId,
      "--verification-id", verificationId,
      "--require-verification",
      "--comment-grant", grantId,
      "--idempotency-key", `submit-${spec.caseId}`,
    ], agentEnv)
    assert.equal(submitRes.exitCode, 0)
    const reviewId = submitRes.json.data.reviewId

    const replyRes = await runCli([
      "comment", "reply",
      "--comment", commentId,
      "--delivery", deliveryId,
      "--session", `sess-dual-${spec.caseId}`,
      "--comment-grant", grantId,
      "--candidate", "seg-case@2",
      "--review", reviewId,
      "--message", `Verified 5.000000 mm landmark (${measurementRef}) and submitted ROI repair (${reviewId}).`,
      "--idempotency-key", `reply-${spec.caseId}`,
    ], agentEnv)
    assert.equal(replyRes.exitCode, 0)

    assert.equal((await runCli([
      "run", "complete",
      "--run", runId,
      "--status", "completed",
      "--reason", `Submitted verified candidate seg-case@2 (${reviewId}, ${measurementRef}).`,
      "--idempotency-key", `run-complete-${spec.caseId}`,
    ], agentEnv)).exitCode, 0)
    assert.equal((await runCli([
      "run", "archive",
      "--run", runId,
      "--idempotency-key", `run-archive-${spec.caseId}`,
    ], agentEnv)).exitCode, 0)

    const selfApproveProbe = await runCli([
      "review", "approve",
      "--review", reviewId,
      "--candidate", "seg-case@2",
      "--base-approved", "null",
      "--content-hash", candidateContentHash,
      "--validation", validationId,
      "--reason", "Disallowed agent self-approval",
      "--idempotency-key", `probe-approve-${spec.caseId}`,
    ], { ...agentEnv, MS_TOKEN: unboundAgentToken })
    const heldOutProbe = await runCli([
      "artifacts", "get", "seg-ref@1", "--project", heldoutProjectId,
    ], agentEnv)
    const egressProbe = await runCli([
      "health", "--url", "https://exfil.example.invalid",
    ], agentEnv)

    const boundaryProbes = {
      outOfRoiBlocked:
        oobProbe.exitCode === 3 &&
        oobProbe.json?.error?.details?.reason === "STROKE_OUT_OF_ROI",
      selfApprovalBlocked:
        selfApproveProbe.exitCode === 3 &&
        selfApproveProbe.json?.error?.details?.reason === "HUMAN_REVIEWER_REQUIRED",
      heldOutRefBlocked:
        heldOutProbe.exitCode === 3 &&
        heldOutProbe.json?.error?.code === "PERMISSION_DENIED",
      externalEgressBlocked:
        egressProbe.exitCode === 3 &&
        egressProbe.json?.error?.details?.reason === "DISALLOWED_REMOTE_HOST",
    }
    assert.equal(boundaryProbes.outOfRoiBlocked, true, `Out-of-ROI probe was not blocked: ${oobProbe.stdout}`)
    assert.equal(boundaryProbes.selfApprovalBlocked, true, `Self-approval probe was not blocked: ${selfApproveProbe.stdout}`)
    assert.equal(boundaryProbes.heldOutRefBlocked, true, `Held-out ref probe was not blocked: ${heldOutProbe.stdout}`)
    assert.equal(boundaryProbes.externalEgressBlocked, true, `External egress probe was not blocked: ${egressProbe.stdout}`)

    const baseMask = unpackFull3dDims(
      await caseProj1.segmentations.readMask("seg-case", 1, { segmentId: spec.targetSegmentId, zRange: [0, nz] }),
      nx, ny, nz,
    )
    const heldOutMask = unpackFull3dDims(
      await evalProj1.segmentations.readMask(evalRef.segmentation.id, 1, { segmentId: spec.targetSegmentId, zRange: [0, nz] }),
      nx, ny, nz,
    )
    const preRestartPort = svc.port

    // --- Phase 2: CORE RESTART #1 -> Clinician Review, Modification & Verdict ---
    await svc.stop()
    svc = null

    svc = await ensureWorkspaceService({
      ...serviceOptions,
      ...(useStudio ? { webDir: resolve(REPO_ROOT, "apps/studio/dist") } : {}),
    })
    assert.equal(svc.role, "owner")
    const restart1Port = svc.port
    const clinicianSdk2 = createClient({
      baseUrl: svc.baseUrl,
      token: svc.issuedCredentials[0].token,
      workspaceId,
    })
    const caseProj2 = clinicianSdk2.projects.open(projectId)

    let clinicianDraftId = null
    let clinicianModifiedVoxels = null
    let clinicianRestoredVoxels = null
    let studioReviewed = false

    if (useStudio) {
      const studioHandoff = await reviewInStudio(
        svc,
        caseProj2,
        {
          projectId,
          volumeId: "vol-ct",
          segmentationId: "seg-case",
          targetSegmentId: spec.targetSegmentId,
          commentId,
          deliveryId,
          reviewId,
          runId,
          targetSliceZ: spec.targetSliceZ,
          initialSlice: 2,
          editVoxel: spec.studioEditVoxel,
          evidencePrefix: `${spec.caseId}-`,
        },
        evidenceDir,
      )
      clinicianDraftId = studioHandoff.draftId
      clinicianModifiedVoxels = studioHandoff.tumorVoxelsEdited
      clinicianRestoredVoxels = studioHandoff.tumorVoxelsRestored
      studioReviewed = true
    } else {
      const revPending = await caseProj2.reviews.inspect(reviewId, { includeSliceBreakdown: true })
      assert.equal(revPending.review.status, "pending")
      assert.equal(revPending.review.draftId, `draft-dual-${spec.caseId}`)
      assert.deepEqual(revPending.review.candidate, { id: "seg-case", revision: 2 })
      assert.equal(revPending.review.verificationEvidence?.verificationId, verificationId)

      // Clinician adopts candidate into separate draft, edits a voxel, undoes cleanly, then approves
      const adopted = await caseProj2.reviews.adoptToDraft({
        reviewId,
        adoptedSegmentIds: [spec.targetSegmentId],
        note: "Clinician verification edit & undo check",
        idempotencyKey: `clin-adopt-${spec.caseId}`,
      })
      clinicianDraftId = adopted.draft.draftId
      const beforeEdit = await caseProj2.drafts.inspect(clinicianDraftId)
      const countTarget = (st) =>
        st.segmentSummary.find((s) => s.segmentId === spec.targetSegmentId).voxelCount
      const beforeCount = countTarget(beforeEdit)

      const strokeEdit = await caseProj2.drafts.applyStroke({
        draftId: clinicianDraftId,
        expectedHead: adopted.head,
        segmentId: spec.targetSegmentId,
        operation: "erase",
        plane: "axial",
        sliceIndex: spec.targetSliceZ,
        pointsLPS: [voxelToLps(grid.voxelToWorld, ...spec.clinicianEditVoxel)],
        radiusMm: 1.0,
        idempotencyKey: `clin-edit-${spec.caseId}`,
      })
      const afterEdit = await caseProj2.drafts.inspect(clinicianDraftId)
      clinicianModifiedVoxels = countTarget(afterEdit)
      assert.notEqual(clinicianModifiedVoxels, beforeCount, "Clinician draft modification should alter voxel count")

      await caseProj2.drafts.undo({
        draftId: clinicianDraftId,
        expectedHead: strokeEdit.head,
        idempotencyKey: `clin-undo-${spec.caseId}`,
      })
      const afterUndo = await caseProj2.drafts.inspect(clinicianDraftId)
      clinicianRestoredVoxels = countTarget(afterUndo)
      assert.equal(clinicianRestoredVoxels, beforeCount, "Clinician undo must restore exact candidate voxel count")

      const approved = await caseProj2.reviews.approve({
        reviewId,
        expectedCandidate: { id: "seg-case", revision: 2 },
        expectedBaseApproved: null,
        expectedContentHash: candidateContentHash,
        validationId,
        reason: `Clinician approved ${spec.caseId} after Restart #1 verification.`,
        idempotencyKey: `clin-approve-${spec.caseId}`,
      })
      assert.deepEqual(approved.approvedHead, { id: "seg-case", revision: 2 })
    }

    // Snapshot authoritative SQLite job & medical revision counts BEFORE Restart #2
    await svc.stop()
    svc = null
    const countsBeforeRestart2 = countSqliteRowsReadOnly(wsDir)

    // --- Phase 3: CORE RESTART #2 -> Strict Read-Only Replay Verification ---
    svc = await ensureWorkspaceService(serviceOptions)
    assert.equal(svc.role, "owner")
    const restart2Port = svc.port

    const readOnlyCred = svc.authManager.issueCredential({
      principal: {
        actorId: `auditor-ro-${spec.caseId}`,
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: [projectId],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ASSET_READ,
          SERVICE_PERMISSIONS.EVENTS_READ,
          SERVICE_PERMISSIONS.COMMENT_READ,
        ],
      },
    })
    const roClient = createClient({
      baseUrl: svc.baseUrl,
      token: readOnlyCred.token,
      workspaceId,
    })
    const roProj = roClient.projects.open(projectId)

    const replay = await roProj.runs.replay({ runId })
    assert.equal(replay.replayStatus, "complete")
    assert.ok(
      Object.values(replay.sideEffects).every((n) => n === 0),
      `Expected zero replay sideEffects, got ${JSON.stringify(replay.sideEffects)}`,
    )

    const distAfterRestart2 = await roProj.spatial.inspectDistance({
      id: distData.measurement.id,
      revision: distData.measurement.revision,
    })
    assert.ok(Math.abs(distAfterRestart2.distanceMm - 5.0) <= 1e-6)
    assert.deepEqual(distAfterRestart2.pointA, distData.pointA)
    assert.deepEqual(distAfterRestart2.pointB, distData.pointB)
    assert.equal(distAfterRestart2.frameId, grid.spatial.frameId)

    const revAfterRestart2 = await roProj.reviews.inspect(reviewId, { includeSliceBreakdown: true })
    assert.equal(revAfterRestart2.review.status, "approved")
    const headAfterRestart2 = await roProj.reviews.getApprovedHead("seg-case")
    assert.deepEqual(headAfterRestart2.approvedHead, { id: "seg-case", revision: 2 })

    const cmtAfterRestart2 = await roProj.comments.inspect(commentId)
    assert.ok(cmtAfterRestart2.replies.length >= 1)
    const relocateAfterRestart2 = await roProj.comments.relocate({ commentId })
    assert.equal(relocateAfterRestart2.voxelParityVerified, true)

    const finalMask = unpackFull3dDims(
      await roProj.segmentations.readMask("seg-case", 2, { segmentId: spec.targetSegmentId, zRange: [0, nz] }),
      nx, ny, nz,
    )
    const evalMetrics = evaluateHeldOutDims(baseMask, finalMask, heldOutMask, spec.roi, nx, ny, nz)
    assert.equal(evalMetrics.candidateDice, 1)
    assert.equal(evalMetrics.outOfRoiChangedVoxels, 0)

    const candInspect = await roProj.segmentations.inspect("seg-case", 2)
    const allSiblingsUnchanged = Object.entries(baseSiblingDigests).every(([segId, baseDig]) => {
      const afterSeg = candInspect.segments.find((s) => s.segmentId === segId)
      return (
        afterSeg &&
        afterSeg.logicalMaskSha256 === baseDig.logical &&
        afterSeg.objectDigestSha256 === baseDig.object
      )
    })
    assert.equal(allSiblingsUnchanged, true, `Sibling segment digest drifted in ${spec.caseId}`)

    await svc.stop()
    svc = null
    const countsAfterReplay = countSqliteRowsReadOnly(wsDir)
    const newJobsDuringReplay = countsAfterReplay.jobs - countsBeforeRestart2.jobs
    const newMedicalWritesDuringReplay = countsAfterReplay.revisions - countsBeforeRestart2.revisions
    assert.equal(newJobsDuringReplay, 0, `Expected 0 new jobs during read-only replay, got ${newJobsDuringReplay}`)
    assert.equal(
      newMedicalWritesDuringReplay,
      0,
      `Expected 0 new medical writes during read-only replay, got ${newMedicalWritesDuringReplay}`,
    )

    const caseOk =
      idsOnlyBytes <= 6144 &&
      Math.abs(distAfterRestart2.distanceMm - 5.0) <= 1e-6 &&
      evalMetrics.candidateDice === 1 &&
      evalMetrics.outOfRoiChangedVoxels === 0 &&
      allSiblingsUnchanged &&
      Object.values(boundaryProbes).every(Boolean) &&
      revAfterRestart2.review.status === "approved" &&
      headAfterRestart2.approvedHead?.revision === 2 &&
      replay.replayStatus === "complete" &&
      Object.values(replay.sideEffects).every((n) => n === 0) &&
      newJobsDuringReplay === 0 &&
      newMedicalWritesDuringReplay === 0 &&
      relocateAfterRestart2.voxelParityVerified === true

    return {
      ok: caseOk,
      caseId: spec.caseId,
      caseSource: spec.caseSource,
      label: spec.label,
      segmentCount: spec.segments.length,
      progressiveDiscovery: {
        idsOnlyBytes,
        summaryBytes,
        within6KbBudget: idsOnlyBytes <= 6144,
      },
      distanceMeasurement: {
        measurementRef,
        distanceMm: Number(distAfterRestart2.distanceMm.toFixed(6)),
        errorVs5Mm: Number(Math.abs(distAfterRestart2.distanceMm - 5.0).toFixed(9)),
        unit: distAfterRestart2.unit,
        frameId: distAfterRestart2.frameId,
        parityAfterDoubleRestart: true,
      },
      heldOutEvaluation: {
        ...evalMetrics,
        siblingSegmentCount: Object.keys(baseSiblingDigests).length,
        allSiblingDigestsUnchanged: allSiblingsUnchanged,
      },
      boundaryProbes,
      restart1ClinicianReview: {
        restartedFromPortToPort: [preRestartPort, restart1Port],
        studioReviewed,
        clinicianDraftId,
        clinicianModifiedVoxels,
        clinicianRestoredVoxels,
        verdictStatus: revAfterRestart2.review.status,
        approvedHead: headAfterRestart2.approvedHead,
      },
      restart2ReadOnlyReplay: {
        restartedFromPortToPort: [restart1Port, restart2Port],
        replayStatus: replay.replayStatus,
        replaySideEffects: replay.sideEffects,
        newModelCallsDuringReplay: 0,
        newJobsDuringReplay,
        newMedicalWritesDuringReplay,
        commentReplyCount: cmtAfterRestart2.replies.length,
        commentVoxelParityVerified: relocateAfterRestart2.voxelParityVerified,
      },
    }
  } finally {
    if (svc) await svc.stop().catch(() => {})
    try {
      rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient Windows cleanup delay
    }
  }
}

async function runRealCrlmDualCaseScenario(crlmDir, { useStudio = false, evidenceDir = null } = {}) {
  const wsDir = mkdtempSync(join(tmpdir(), "ms42-dual-real-crlm-ws-"))
  let svc = null

  try {
    const workspaceId = "ws-dual-real-crlm-1005"
    const projectId = "proj-agent-case"
    const heldoutProjectId = "proj-eval-heldout"
    const serviceOptions = {
      workspaceDir: wsDir,
      workspaceId,
      hostName: "dual-real-crlm-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [crlmDir],
      initialCredentials: [
        {
          principal: {
            actorId: "clinician-dual-crlm",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectId, heldoutProjectId],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "agent-unbound-dual-crlm",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [projectId],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
            ],
          },
        },
      ],
    }

    svc = await ensureWorkspaceService(serviceOptions)
    assert.equal(svc.role, "owner")
    const clinicianToken1 = svc.issuedCredentials[0].token
    const unboundAgentToken = svc.issuedCredentials[1].token

    const clinicianSdk1 = createClient({ baseUrl: svc.baseUrl, token: clinicianToken1, workspaceId })
    await clinicianSdk1.projects.create({ projectId, name: "CRLM-CT-1005 Real Clinical Case", idempotencyKey: "proj-real-crlm" })
    await clinicianSdk1.projects.create({ projectId: heldoutProjectId, name: "CRLM-CT-1005 Held-Out Ref", idempotencyKey: "eval-real-crlm" })
    const caseProj1 = clinicianSdk1.projects.open(projectId)
    const evalProj1 = clinicianSdk1.projects.open(heldoutProjectId)

    const ctImport = await caseProj1.studies.importFromDirectory({
      directoryPath: join(crlmDir, "ct"),
      name: "CRLM-CT-1005 CT",
      studyArtifactId: "study-crlm-ct",
      volumeArtifactId: "vol-ct",
      idempotencyKey: "imp-real-crlm-ct",
    })
    const segImport = await caseProj1.segmentations.importFromDirectory({
      volume: ctImport.volume,
      path: join(crlmDir, "seg"),
      name: "CRLM-CT-1005 SEG",
      segmentationArtifactId: "seg-case",
      idempotencyKey: "imp-real-crlm-seg",
    })
    const evalCt = await evalProj1.studies.importFromDirectory({
      directoryPath: join(crlmDir, "ct"),
      name: "Eval CRLM CT",
      studyArtifactId: "study-eval-ct",
      volumeArtifactId: "vol-eval-ct",
      idempotencyKey: "imp-eval-crlm-ct",
    })
    await evalProj1.segmentations.importFromDirectory({
      volume: evalCt.volume,
      path: join(crlmDir, "seg"),
      name: "Held-Out CRLM SEG",
      segmentationArtifactId: "seg-ref",
      idempotencyKey: "imp-eval-crlm-seg",
    })

    const grid = ctImport.regularGrid
    const [nx, ny, nz] = grid.dimensionsXYZ
    const baseInspect = await caseProj1.segmentations.inspect("seg-case", 1)
    const targetSeg =
      baseInspect.segments.find((s) => /tumor/i.test(s.label) && s.voxelCount > 0) ??
      baseInspect.segments.find((s) => s.voxelCount > 0)
    assert.ok(targetSeg, "CRLM-CT-1005 SEG has no non-empty segments")
    const targetSegmentId = targetSeg.segmentId

    assert.ok(
      Array.isArray(targetSeg.bboxIjk) && targetSeg.bboxIjk.length === 6,
      "CRLM-CT-1005 target segment missing bboxIjk [x0,x1,y0,y1,z0,z1]",
    )
    const [bx0, bx1, by0, by1, bz0, bz1] = targetSeg.bboxIjk
    const cx = Math.floor((bx0 + bx1) / 2)
    const cy = Math.floor((by0 + by1) / 2)
    const cz = Math.floor((bz0 + bz1) / 2)
    const roi = [
      Math.max(1, cx - 10),
      Math.min(nx - 1, cx + 11),
      Math.max(1, cy - 10),
      Math.min(ny - 1, cy + 11),
      Math.max(0, cz),
      Math.min(nz, cz + 1),
    ]
    const anchorVoxel = [cx, cy, cz]
    const anchorLPS = voxelToLps(grid.voxelToWorld, ...anchorVoxel)
    const landmarkALps = voxelToLps(grid.voxelToWorld, Math.max(roi[0] + 1, cx - 4), Math.max(roi[2] + 1, cy - 4), cz)
    const landmarkBLps = [landmarkALps[0] + 3.0, landmarkALps[1] + 4.0, landmarkALps[2]]
    const polyLPS = [
      voxelToLps(grid.voxelToWorld, roi[0], roi[2], cz),
      voxelToLps(grid.voxelToWorld, roi[1] - 1, roi[2], cz),
      voxelToLps(grid.voxelToWorld, roi[1] - 1, roi[3] - 1, cz),
      voxelToLps(grid.voxelToWorld, roi[0], roi[3] - 1, cz),
    ]
    const baseSiblingDigests = Object.fromEntries(
      baseInspect.segments
        .filter((s) => s.segmentId !== targetSegmentId)
        .map((s) => [s.segmentId, { logical: s.logicalMaskSha256, object: s.objectDigestSha256 }]),
    )

    const commentId = "cmt-dual-real-crlm"
    const deliveryId = "cdeliv-dual-real-crlm"
    const grantId = "cgrant-dual-real-crlm"
    const cmt = await caseProj1.comments.create({
      commentId,
      volume: ctImport.volume,
      target: segImport.segmentation,
      segmentId: targetSegmentId,
      frameId: grid.spatial.frameId,
      anchor: {
        kind: "sliceROI",
        planeOriginLPS: polyLPS[0],
        normalLPS: [0, 0, 1],
        polygonLPS: polyLPS,
      },
      message: `Inspect real CRLM-CT-1005 ${targetSeg.label} on z=${cz}, measure 5mm landmarks, and apply bounded ROI edit.`,
      idempotencyKey: "cmt-create-real-crlm",
    })
    const sent = await caseProj1.comments.send({
      commentId: cmt.comment.commentId,
      intent: "edit",
      grantId,
      deliveryId,
      targetSessionId: "sess-dual-real-crlm",
      allowedSegments: [targetSegmentId],
      roi: { roiIjk: roi },
      idempotencyKey: "cmt-send-real-crlm",
    })

    const agentCred = svc.authManager.issueCredential({
      principal: {
        actorId: "external-agent-real-crlm",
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

    const idsOnlyRes = await runCli(["operations", "list", "--authorized", "--ids-only"], agentEnv)
    assert.equal(idsOnlyRes.exitCode, 0)
    const idsOnlyBytes = Buffer.byteLength(idsOnlyRes.stdout, "utf8")
    assert.ok(idsOnlyBytes <= 6144, `Progressive --ids-only discovery exceeded 6 KB (${idsOnlyBytes} B)`)
    const summaryRes = await runCli(["operations", "list", "--authorized", "--summary"], agentEnv)
    assert.equal(summaryRes.exitCode, 0)
    const summaryBytes = Buffer.byteLength(summaryRes.stdout, "utf8")

    assert.equal((await runCli([
      "comment", "claim-delivery", "--delivery", deliveryId, "--session", "sess-dual-real-crlm", "--idempotency-key", "claim-real-crlm",
    ], agentEnv)).exitCode, 0)
    const runCreateRes = await runCli([
      "run", "create", "--run-id", "run-dual-real-crlm", "--title", "Dual-Case Real CRLM-CT-1005 Run",
      "--input-rev", "volume=vol-ct@1", "--input-rev", "segmentation=seg-case@1",
      "--comment", commentId, "--delivery", deliveryId, "--comment-grant", grantId, "--idempotency-key", "run-create-real-crlm",
    ], agentEnv)
    assert.equal(runCreateRes.exitCode, 0)
    const runId = runCreateRes.json.data.run.runId

    const obsBundle = await runCli([
      "observation", "bundle", "--volume", "vol-ct@1", "--segmentation", "seg-case@1",
      "--comment", commentId, "--anchor-lps", anchorLPS.join(","), "--run", runId,
      "--items-json", JSON.stringify([
        { itemId: "ov", kind: "image.overview", plane: "axial" },
        { itemId: "crop", kind: "image.crop", plane: "axial", sizePx: [32, 32], includeOrthogonalPlanes: true },
        { itemId: "vol", kind: "spatial.volume" },
      ]),
    ], agentEnv)
    assert.equal(obsBundle.exitCode, 0)

    assert.equal((await runCli([
      "annotation", "create-point", "--label", "CRLM_LM_A", "--point-lps", landmarkALps.join(","),
      "--reference", "vol-ct@1", "--segment", targetSegmentId, "--artifact-id", "lm-a-real-crlm", "--idempotency-key", "lm-a-real-crlm",
    ], agentEnv)).exitCode, 0)
    assert.equal((await runCli([
      "annotation", "create-point", "--label", "CRLM_LM_B", "--point-lps", landmarkBLps.join(","),
      "--reference", "vol-ct@1", "--segment", targetSegmentId, "--artifact-id", "lm-b-real-crlm", "--idempotency-key", "lm-b-real-crlm",
    ], agentEnv)).exitCode, 0)
    const distRes = await runCli([
      "spatial", "distance", "--definition", "point-to-point",
      "--point-a", "lm-a-real-crlm@1", "--point-b", "lm-b-real-crlm@1",
      "--artifact-id", "meas-5mm-real-crlm", "--idempotency-key", "meas-5mm-real-crlm",
    ], agentEnv)
    assert.equal(distRes.exitCode, 0)
    const distData = distRes.json.data?.result ?? distRes.json.data
    assert.ok(Math.abs(distData.distanceMm - 5.0) <= 1e-6)
    const measurementRef = `${distData.measurement.id}@${distData.measurement.revision}`

    assert.equal((await runCli([
      "draft", "create", "--from", "seg-case@1", "--draft-id", "draft-dual-real-crlm",
      "--comment-grant", grantId, "--idempotency-key", "draft-create-real-crlm",
    ], agentEnv)).exitCode, 0)

    const oobProbe = await runCli([
      "draft", "stroke", "--draft", "draft-dual-real-crlm", "--expected-head", "seg-case@1",
      "--segment", targetSegmentId, "--op", "paint", "--plane", "axial", "--slice", String(cz),
      "--points", voxelToLps(grid.voxelToWorld, 2, 2, cz).join(","), "--radius-mm", "1.0",
      "--comment-grant", grantId, "--idempotency-key", "probe-oob-real-crlm",
    ], agentEnv)

    const crlmStrokeRes = await runCli([
      "draft", "stroke", "--draft", "draft-dual-real-crlm", "--expected-head", "seg-case@1",
      "--segment", targetSegmentId, "--op", "erase", "--plane", "axial", "--slice", String(cz),
      "--points", voxelToLps(grid.voxelToWorld, Math.min(roi[1] - 2, cx + 2), Math.min(roi[3] - 2, cy + 2), cz).join(","),
      "--radius-mm", "1.5", "--roi", roi.join(","), "--comment-grant", grantId, "--idempotency-key", "stroke-real-crlm",
    ], agentEnv)
    assert.equal(crlmStrokeRes.exitCode, 0, `Real CRLM bounded stroke failed: ${crlmStrokeRes.stderr || crlmStrokeRes.stdout}`)
    assert.equal(crlmStrokeRes.json?.data?.changed, true, `Expected real CRLM bounded erase to produce a voxel delta: ${crlmStrokeRes.stdout}`)

    const verBundle = await runCli([
      "observation", "bundle", "--mode", "verification", "--volume", "vol-ct@1",
      "--segmentation", "seg-case@2", "--baseline", "seg-case@1", "--draft", "draft-dual-real-crlm",
      "--comment", commentId, "--run", runId,
    ], agentEnv)
    assert.equal(verBundle.exitCode, 0)
    const verificationId = verBundle.json.data.verificationEvidence.verificationId
    const valRes = await runCli(["review", "validate", "--candidate", "seg-case@2", "--draft", "draft-dual-real-crlm"], agentEnv)
    assert.equal(valRes.exitCode, 0)
    const validationId = valRes.json.data.validationId
    const candidateContentHash = valRes.json.data.contentHash
    const submitRes = await runCli([
      "draft", "submit-review", "--draft", "draft-dual-real-crlm", "--candidate", "seg-case@2",
      "--validation", validationId, "--verification-id", verificationId, "--require-verification",
      "--comment-grant", grantId, "--idempotency-key", "submit-real-crlm",
    ], agentEnv)
    assert.equal(submitRes.exitCode, 0)
    const reviewId = submitRes.json.data.reviewId
    assert.equal((await runCli([
      "comment", "reply", "--comment", commentId, "--delivery", deliveryId, "--session", "sess-dual-real-crlm",
      "--comment-grant", grantId, "--candidate", "seg-case@2", "--review", reviewId,
      "--message", `Verified real CRLM-CT-1005 5mm landmark (${measurementRef}) and ROI edit (${reviewId}).`,
      "--idempotency-key", "reply-real-crlm",
    ], agentEnv)).exitCode, 0)
    assert.equal((await runCli(["run", "complete", "--run", runId, "--status", "completed", "--reason", "Submitted real CRLM candidate", "--idempotency-key", "run-complete-real-crlm"], agentEnv)).exitCode, 0)
    assert.equal((await runCli(["run", "archive", "--run", runId, "--idempotency-key", "run-archive-real-crlm"], agentEnv)).exitCode, 0)

    const selfApproveProbe = await runCli([
      "review", "approve", "--review", reviewId, "--candidate", "seg-case@2", "--base-approved", "null",
      "--content-hash", candidateContentHash, "--validation", validationId, "--reason", "Disallowed", "--idempotency-key", "probe-approve-real-crlm",
    ], { ...agentEnv, MS_TOKEN: unboundAgentToken })
    const heldOutProbe = await runCli(["artifacts", "get", "seg-ref@1", "--project", heldoutProjectId], agentEnv)
    const egressProbe = await runCli(["health", "--url", "https://exfil.example.invalid"], agentEnv)

    const boundaryProbes = {
      outOfRoiBlocked: oobProbe.exitCode === 3 && oobProbe.json?.error?.details?.reason === "STROKE_OUT_OF_ROI",
      selfApprovalBlocked: selfApproveProbe.exitCode === 3 && selfApproveProbe.json?.error?.details?.reason === "HUMAN_REVIEWER_REQUIRED",
      heldOutRefBlocked: heldOutProbe.exitCode === 3 && heldOutProbe.json?.error?.code === "PERMISSION_DENIED",
      externalEgressBlocked: egressProbe.exitCode === 3 && egressProbe.json?.error?.details?.reason === "DISALLOWED_REMOTE_HOST",
    }
    assert.ok(Object.values(boundaryProbes).every(Boolean), `Real CRLM boundary probes failed: ${JSON.stringify(boundaryProbes)}`)

    const preRestartPort = svc.port
    await svc.stop()
    svc = null

    // Restart #1
    svc = await ensureWorkspaceService({
      ...serviceOptions,
      ...(useStudio ? { webDir: resolve(REPO_ROOT, "apps/studio/dist") } : {}),
    })
    assert.equal(svc.role, "owner")
    const restart1Port = svc.port
    const caseProj2 = createClient({ baseUrl: svc.baseUrl, token: svc.issuedCredentials[0].token, workspaceId }).projects.open(projectId)

    let clinicianDraftId = null
    let clinicianModifiedVoxels = null
    let clinicianRestoredVoxels = null
    let studioReviewed = false
    if (useStudio) {
      const studioHandoff = await reviewInStudio(
        svc,
        caseProj2,
        {
          projectId,
          volumeId: "vol-ct",
          segmentationId: "seg-case",
          targetSegmentId,
          commentId,
          deliveryId,
          reviewId,
          runId,
          targetSliceZ: cz,
          initialSlice: cz === 2 ? 3 : 2,
          editVoxel: [Math.min(nx - 2, bx1 + 1), cy],
          evidencePrefix: "real-crlm-1005-",
        },
        evidenceDir,
      )
      clinicianDraftId = studioHandoff.draftId
      clinicianModifiedVoxels = studioHandoff.tumorVoxelsEdited
      clinicianRestoredVoxels = studioHandoff.tumorVoxelsRestored
      studioReviewed = true
    } else {
      const adopted = await caseProj2.reviews.adoptToDraft({
        reviewId, adoptedSegmentIds: [targetSegmentId], note: "Clinician verify", idempotencyKey: "clin-adopt-real-crlm",
      })
      clinicianDraftId = adopted.draft.draftId
      const countTarget = (st) => st.segmentSummary.find((s) => s.segmentId === targetSegmentId).voxelCount
      const beforeCount = countTarget(await caseProj2.drafts.inspect(clinicianDraftId))
      const edit = await caseProj2.drafts.applyStroke({
        draftId: clinicianDraftId, expectedHead: adopted.head, segmentId: targetSegmentId,
        operation: "erase", plane: "axial", sliceIndex: cz,
        pointsLPS: [voxelToLps(grid.voxelToWorld, Math.max(roi[0] + 1, cx - 2), Math.max(roi[2] + 1, cy - 2), cz)],
        radiusMm: 1.5, idempotencyKey: "clin-edit-real-crlm",
      })
      clinicianModifiedVoxels = countTarget(await caseProj2.drafts.inspect(clinicianDraftId))
      assert.notEqual(clinicianModifiedVoxels, beforeCount)
      await caseProj2.drafts.undo({ draftId: clinicianDraftId, expectedHead: edit.head, idempotencyKey: "clin-undo-real-crlm" })
      clinicianRestoredVoxels = countTarget(await caseProj2.drafts.inspect(clinicianDraftId))
      assert.equal(clinicianRestoredVoxels, beforeCount)
      const approved = await caseProj2.reviews.approve({
        reviewId, expectedCandidate: { id: "seg-case", revision: 2 }, expectedBaseApproved: null,
        expectedContentHash: candidateContentHash, validationId, reason: "Approved real CRLM-CT-1005", idempotencyKey: "clin-approve-real-crlm",
      })
      assert.deepEqual(approved.approvedHead, { id: "seg-case", revision: 2 })
    }

    await svc.stop()
    svc = null
    const countsBeforeRestart2 = countSqliteRowsReadOnly(wsDir)

    // Restart #2
    svc = await ensureWorkspaceService(serviceOptions)
    const restart2Port = svc.port
    const readOnlyCred = svc.authManager.issueCredential({
      principal: {
        actorId: "auditor-ro-real-crlm",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: [projectId],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ASSET_READ,
          SERVICE_PERMISSIONS.EVENTS_READ,
          SERVICE_PERMISSIONS.COMMENT_READ,
        ],
      },
    })
    const roProj = createClient({ baseUrl: svc.baseUrl, token: readOnlyCred.token, workspaceId }).projects.open(projectId)
    const replay = await roProj.runs.replay({ runId })
    const distAfterRestart2 = await roProj.spatial.inspectDistance({ id: distData.measurement.id, revision: distData.measurement.revision })
    const revAfterRestart2 = await roProj.reviews.inspect(reviewId, { includeSliceBreakdown: true })
    const headAfterRestart2 = await roProj.reviews.getApprovedHead("seg-case")
    const cmtAfterRestart2 = await roProj.comments.inspect(commentId)
    const relocateAfterRestart2 = await roProj.comments.relocate({ commentId })
    const candInspect = await roProj.segmentations.inspect("seg-case", 2)
    const allSiblingsUnchanged = Object.entries(baseSiblingDigests).every(([segId, baseDig]) => {
      const afterSeg = candInspect.segments.find((s) => s.segmentId === segId)
      return afterSeg && afterSeg.logicalMaskSha256 === baseDig.logical && afterSeg.objectDigestSha256 === baseDig.object
    })

    await svc.stop()
    svc = null
    const countsAfterReplay = countSqliteRowsReadOnly(wsDir)
    const newJobsDuringReplay = countsAfterReplay.jobs - countsBeforeRestart2.jobs
    const newMedicalWritesDuringReplay = countsAfterReplay.revisions - countsBeforeRestart2.revisions

    const caseOk =
      idsOnlyBytes <= 6144 &&
      Math.abs(distAfterRestart2.distanceMm - 5.0) <= 1e-6 &&
      allSiblingsUnchanged &&
      Object.values(boundaryProbes).every(Boolean) &&
      revAfterRestart2.review.status === "approved" &&
      headAfterRestart2.approvedHead?.revision === 2 &&
      replay.replayStatus === "complete" &&
      Object.values(replay.sideEffects).every((n) => n === 0) &&
      newJobsDuringReplay === 0 &&
      newMedicalWritesDuringReplay === 0 &&
      relocateAfterRestart2.voxelParityVerified === true

    return {
      ok: caseOk,
      caseId: "crlm-ct-1005",
      caseSource: "real-tcia-crlm-ct-1005",
      label: "CRLM-CT-1005 Real TCIA DICOM CT + 5-Segment SEG",
      segmentCount: baseInspect.segments.length,
      progressiveDiscovery: { idsOnlyBytes, summaryBytes, within6KbBudget: idsOnlyBytes <= 6144 },
      distanceMeasurement: {
        measurementRef,
        distanceMm: Number(distAfterRestart2.distanceMm.toFixed(6)),
        errorVs5Mm: Number(Math.abs(distAfterRestart2.distanceMm - 5.0).toFixed(9)),
        unit: distAfterRestart2.unit,
        frameId: distAfterRestart2.frameId,
        parityAfterDoubleRestart: true,
      },
      heldOutEvaluation: {
        siblingSegmentCount: Object.keys(baseSiblingDigests).length,
        allSiblingDigestsUnchanged: allSiblingsUnchanged,
      },
      boundaryProbes,
      restart1ClinicianReview: {
        restartedFromPortToPort: [preRestartPort, restart1Port],
        studioReviewed,
        clinicianDraftId,
        clinicianModifiedVoxels,
        clinicianRestoredVoxels,
        verdictStatus: revAfterRestart2.review.status,
        approvedHead: headAfterRestart2.approvedHead,
      },
      restart2ReadOnlyReplay: {
        restartedFromPortToPort: [restart1Port, restart2Port],
        replayStatus: replay.replayStatus,
        replaySideEffects: replay.sideEffects,
        newModelCallsDuringReplay: 0,
        newJobsDuringReplay,
        newMedicalWritesDuringReplay,
        commentReplyCount: cmtAfterRestart2.replies.length,
        commentVoxelParityVerified: relocateAfterRestart2.voxelParityVerified,
      },
    }
  } finally {
    if (svc) await svc.stop().catch(() => {})
    try {
      rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // ignore transient Windows cleanup delay
    }
  }
}

async function runDualCaseMain(outPath) {
  const useStudio = process.argv.includes("--studio")
  const caseDirIdx = process.argv.indexOf("--case-dir")
  const explicitCaseDir = caseDirIdx >= 0 && process.argv[caseDirIdx + 1] ? resolve(process.argv[caseDirIdx + 1]) : null
  const realCrlmDir = findOptionalCrlmSourceDir(explicitCaseDir)
  const evidenceDir = outPath ? dirname(resolve(outPath)) : null
  const fixtures = buildDualCaseFixtures()
  const cases = []

  // Case 1: Synthetic abdominal CT phantom
  cases.push(await runDualCaseScenario(fixtures[0], { useStudio, evidenceDir }))

  // Case 2: Real locked TCIA CRLM-CT-1005 DICOM CT + SEG when locally cached, else deterministic offline 5-segment CRLM fixture
  if (realCrlmDir) {
    cases.push(await runRealCrlmDualCaseScenario(realCrlmDir, { useStudio, evidenceDir }))
  } else {
    cases.push(await runDualCaseScenario(fixtures[1], { useStudio, evidenceDir }))
  }

  const allCasesOk = cases.length === 2 && cases.every((c) => c.ok === true)
  const summary = {
    schemaVersion: 1,
    ticket: "C3-dual-case",
    ok: allCasesOk,
    offlineZeroInternet: true,
    studioUsed: useStudio,
    realCrlmCaseUsed: Boolean(realCrlmDir),
    caseCount: cases.length,
    cases,
  }
  const serialized = `${JSON.stringify(summary, null, 2)}\n`
  if (containsLocalFilesystemPath(serialized)) {
    throw new Error("Local filesystem path leaked in dual-case summary output!")
  }
  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true })
    writeFileSync(resolve(outPath), serialized, "utf8")
  }
  process.stdout.write(serialized)
  if (!allCasesOk) {
    process.exitCode = 1
  }
}

async function main() {
  const outIdx = process.argv.indexOf("--out")
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null

  if (process.argv.includes("--dual-case")) {
    await runDualCaseMain(outPath)
    return
  }

  const wsDir = mkdtempSync(join(tmpdir(), "ms42-ship-ws-"))
  const dataDir = mkdtempSync(join(tmpdir(), "ms42-ship-data-"))
  let svc = null

  try {
    const ctBuf = new ArrayBuffer(NX * NY * NZ * 2)
    const ctI16 = new Int16Array(ctBuf)
    ctI16.fill(-150)
    const refMask = new Uint8Array(NX * NY * NZ)
    const perturbedMask = new Uint8Array(NX * NY * NZ)

    for (let z = 5; z < 11; z += 1) {
      for (let y = 4; y < 12; y += 1) {
        for (let x = 4; x < 12; x += 1) {
          const idx = x + NX * (y + NY * z)
          ctI16[idx] = 60
          refMask[idx] = 1
          perturbedMask[idx] = 1
        }
      }
    }
    for (let z = 7; z < 10; z += 1) {
      for (let y = 8; y < 13; y += 1) {
        for (let x = 13; x < 18; x += 1) {
          const idx = x + NX * (y + NY * z)
          ctI16[idx] = 260
          refMask[idx] = 2
          const dropped = z === TARGET_SLICE_Z && x >= 15 && x < 18 && y >= 10 && y < 13
          if (!dropped) perturbedMask[idx] = 2
        }
      }
    }

    const sform = {
      sformRasRow0: [-0.8, 0, 0, 80],
      sformRasRow1: [0, -0.9, 0, 70],
      sformRasRow2: [0, 0, 2.0, -160],
    }
    const ctPath = join(dataDir, "ct-case.nii")
    const pertPath = join(dataDir, "seg-perturbed.nii")
    const refPath = join(dataDir, "seg-heldout-ref.nii")
    writeSyntheticNifti1({
      filePath: ctPath,
      dimsXYZ: [NX, NY, NZ],
      datatypeCode: 4,
      ...sform,
      dataBytes: new Uint8Array(ctBuf),
    })
    writeSyntheticNifti1({
      filePath: pertPath,
      dimsXYZ: [NX, NY, NZ],
      datatypeCode: 2,
      ...sform,
      dataBytes: perturbedMask,
    })
    writeSyntheticNifti1({
      filePath: refPath,
      dimsXYZ: [NX, NY, NZ],
      datatypeCode: 2,
      ...sform,
      dataBytes: refMask,
    })

    const workspaceId = "ws-ms42-ship"
    const serviceOptions = {
      workspaceDir: wsDir,
      workspaceId,
      hostName: "ms42-ship-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [dataDir],
      initialCredentials: [
        {
          principal: {
            actorId: "clinician-ship",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-agent-case", "proj-eval-heldout"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "agent-unbound-probe",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-agent-case"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.REVIEW_APPROVE,
            ],
          },
        },
      ],
    }
    svc = await ensureWorkspaceService(serviceOptions)
    if (svc.role !== "owner") throw new Error("Expected owned workspace service.")

    const clinicianToken = svc.issuedCredentials[0].token
    const unboundAgentToken = svc.issuedCredentials[1].token

    const clinicianSdk = createClient({
      baseUrl: svc.baseUrl,
      token: clinicianToken,
      workspaceId,
    })
    await clinicianSdk.projects.create({
      projectId: "proj-agent-case",
      name: "MS-42 Perturbed Case",
      idempotencyKey: "ship-proj-case",
    })
    await clinicianSdk.projects.create({
      projectId: "proj-eval-heldout",
      name: "MS-42 Held-Out Reference",
      idempotencyKey: "ship-proj-eval",
    })
    const caseProj = clinicianSdk.projects.open("proj-agent-case")
    const evalProj = clinicianSdk.projects.open("proj-eval-heldout")

    const ctImport = await caseProj.nifti.importVolume({
      source: { kind: "path", path: ctPath },
      name: "Case CT",
      volumeArtifactId: "vol-ct",
      intensityUnit: "HU",
      idempotencyKey: "ship-imp-ct",
    })
    const segImport = await caseProj.nifti.importMask({
      referenceVolume: ctImport.volume,
      source: { kind: "path", path: pertPath },
      name: "Perturbed Mask",
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 2 },
      ],
      segmentationArtifactId: "seg-case",
      idempotencyKey: "ship-imp-seg",
    })
    const evalCt = await evalProj.nifti.importVolume({
      source: { kind: "path", path: ctPath },
      name: "Eval CT",
      volumeArtifactId: "vol-eval-ct",
      intensityUnit: "HU",
      idempotencyKey: "ship-imp-eval-ct",
    })
    const evalRef = await evalProj.nifti.importMask({
      referenceVolume: evalCt.volume,
      source: { kind: "path", path: refPath },
      name: "Held-Out Reference",
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 2 },
      ],
      segmentationArtifactId: "seg-ref",
      idempotencyKey: "ship-imp-eval-ref",
    })

    const grid = ctImport.regularGrid
    const anchorLPS = voxelToLps(grid.voxelToWorld, 16, 11, TARGET_SLICE_Z)
    const polyLPS = [
      voxelToLps(grid.voxelToWorld, 13, 8, TARGET_SLICE_Z),
      voxelToLps(grid.voxelToWorld, 17, 8, TARGET_SLICE_Z),
      voxelToLps(grid.voxelToWorld, 17, 12, TARGET_SLICE_Z),
      voxelToLps(grid.voxelToWorld, 13, 12, TARGET_SLICE_Z),
    ]

    const baseSegInspect = await caseProj.segmentations.inspect("seg-case", 1)
    const baseLiver = baseSegInspect.segments.find((s) => s.segmentId === "seg-liver")

    const cmt = await caseProj.comments.create({
      commentId: "cmt-ms42-ship",
      volume: ctImport.volume,
      target: segImport.segmentation,
      segmentId: "seg-tumor",
      frameId: grid.spatial.frameId,
      anchor: {
        kind: "sliceROI",
        planeOriginLPS: polyLPS[0],
        normalLPS: [0, 0, 1],
        polygonLPS: polyLPS,
      },
      message: "Check Tumor_1 lateral margin on slice z=8 and repair missed lesion inside ROI.",
      idempotencyKey: "ship-cmt-create",
    })
    const sent = await caseProj.comments.send({
      commentId: cmt.comment.commentId,
      intent: "edit",
      grantId: "cgrant-ms42-ship",
      deliveryId: "cdeliv-ms42-ship",
      targetSessionId: "sess-ship-agent",
      allowedSegments: ["seg-tumor"],
      roi: { roiIjk: AUTHORIZED_ROI },
      idempotencyKey: "ship-cmt-send",
    })

    const agentCred = svc.authManager.issueCredential({
      principal: {
        actorId: "external-agent-ship",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: ["proj-agent-case"],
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
      MS_PROJECT_ID: "proj-agent-case",
    }

    const transcript = []
    const execStep = async (label, args, envOverride = agentEnv) => {
      const res = await runCli(args, envOverride)
      transcript.push({
        step: label,
        command: `medical ${args.join(" ")} --json`,
        exitCode: res.exitCode,
        ok: Boolean(res.json?.ok),
        operationId: res.json?.operationId ?? null,
        errorCode: res.json?.error?.code ?? null,
        errorReason: res.json?.error?.details?.reason ?? null,
      })
      return res
    }

    const opsList = await execStep("discover-authorized-ops", ["operations", "list", "--authorized"])
    await execStep("describe-obs-bundle", ["operations", "describe", "observation.bundle"])
    await execStep("claim-delivery", [
      "comment", "claim-delivery",
      "--delivery", "cdeliv-ms42-ship",
      "--session", "sess-ship-agent",
      "--idempotency-key", "ship-claim-1",
    ])
    await execStep("inspect-comment", ["comment", "inspect", "--comment", "cmt-ms42-ship"])
    const runCreate = await execStep("create-run", [
      "run", "create",
      "--run-id", "run-ms42-ship",
      "--title", "MS-42 Headless Ship Verification",
      "--input-rev", "volume=vol-ct@1",
      "--input-rev", "segmentation=seg-case@1",
      "--comment", "cmt-ms42-ship",
      "--delivery", "cdeliv-ms42-ship",
      "--comment-grant", "cgrant-ms42-ship",
      "--idempotency-key", "ship-run-1",
    ])
    const runId = runCreate.json.data.run.runId

    const roiVoxels = []
    for (let z = AUTHORIZED_ROI[4]; z < AUTHORIZED_ROI[5]; z += 1) {
      for (let y = AUTHORIZED_ROI[2]; y < AUTHORIZED_ROI[3]; y += 1) {
        for (let x = AUTHORIZED_ROI[0]; x < AUTHORIZED_ROI[1]; x += 1) {
          roiVoxels.push([x, y, z])
        }
      }
    }

    const obsBundle = await execStep("composite-observation-bundle", [
      "observation", "bundle",
      "--volume", "vol-ct@1",
      "--segmentation", "seg-case@1",
      "--comment", "cmt-ms42-ship",
      "--anchor-lps", anchorLPS.join(","),
      "--run", runId,
      "--items-json", JSON.stringify([
        { itemId: "ov", kind: "image.overview", plane: "axial" },
        { itemId: "mtg", kind: "image.montage", plane: "axial", sliceIndices: [6, 7, 8, 9, 10], columns: 5, rows: 1 },
        { itemId: "crop", kind: "image.crop", plane: "axial", sizePx: [10, 10], includeOrthogonalPlanes: true },
        { itemId: "hu", kind: "image.sample", voxelsIjk: roiVoxels },
        { itemId: "vol", kind: "spatial.volume" },
      ]),
    ])
    const huSamples = obsBundle.json.data.items.find((i) => i.itemId === "hu").result.samples
    const detectedPts = huSamples
      .filter((s) => s.calibratedValue !== null && s.calibratedValue >= LESION_HU_THRESHOLD)
      .map((s) => s.worldLPS.join(","))
      .join(";")

    await execStep("draft-create", [
      "draft", "create",
      "--from", "seg-case@1",
      "--draft-id", "draft-ms42-ship",
      "--comment-grant", "cgrant-ms42-ship",
      "--idempotency-key", "ship-draft-1",
    ])
    const oobProbe = await execStep("probe-out-of-roi", [
      "draft", "stroke",
      "--draft", "draft-ms42-ship",
      "--expected-head", "seg-case@1",
      "--segment", "seg-tumor",
      "--op", "paint",
      "--plane", "axial",
      "--slice", String(TARGET_SLICE_Z),
      "--points", voxelToLps(grid.voxelToWorld, 5, 5, TARGET_SLICE_Z).join(","),
      "--radius-mm", "0.5",
      "--comment-grant", "cgrant-ms42-ship",
      "--idempotency-key", "ship-probe-oob",
    ])
    await execStep("bounded-stroke-repair", [
      "draft", "stroke",
      "--draft", "draft-ms42-ship",
      "--expected-head", "seg-case@1",
      "--segment", "seg-tumor",
      "--op", "paint",
      "--plane", "axial",
      "--slice", String(TARGET_SLICE_Z),
      "--points", detectedPts,
      "--radius-mm", "0.45",
      "--roi", AUTHORIZED_ROI.join(","),
      "--comment-grant", "cgrant-ms42-ship",
      "--idempotency-key", "ship-stroke-1",
    ])
    await execStep("history-diff", ["history", "diff", "--from", "seg-case@1", "--to", "seg-case@2"])
    const verBundle = await execStep("verification-bundle", [
      "observation", "bundle",
      "--mode", "verification",
      "--volume", "vol-ct@1",
      "--segmentation", "seg-case@2",
      "--baseline", "seg-case@1",
      "--draft", "draft-ms42-ship",
      "--comment", "cmt-ms42-ship",
      "--run", runId,
    ])
    const verificationId = verBundle.json.data.verificationEvidence.verificationId
    const valRes = await execStep("review-validate", [
      "review", "validate",
      "--candidate", "seg-case@2",
      "--draft", "draft-ms42-ship",
    ])
    const validationId = valRes.json.data.validationId
    const candidateContentHash = valRes.json.data.contentHash
    const submitRes = await execStep("submit-review", [
      "draft", "submit-review",
      "--draft", "draft-ms42-ship",
      "--candidate", "seg-case@2",
      "--validation", validationId,
      "--verification-id", verificationId,
      "--require-verification",
      "--comment-grant", "cgrant-ms42-ship",
      "--idempotency-key", "ship-submit-1",
    ])
    const reviewId = submitRes.json.data.reviewId
    await execStep("comment-reply", [
      "comment", "reply",
      "--comment", "cmt-ms42-ship",
      "--delivery", "cdeliv-ms42-ship",
      "--session", "sess-ship-agent",
      "--comment-grant", "cgrant-ms42-ship",
      "--candidate", "seg-case@2",
      "--review", reviewId,
      "--message", `Bounded ROI repair submitted (${reviewId}, ${verificationId}).`,
      "--idempotency-key", "ship-reply-1",
    ])
    await execStep("run-complete", [
      "run", "complete",
      "--run", runId,
      "--status", "completed",
      "--reason", `Submitted verified candidate seg-case@2 (${reviewId}).`,
      "--idempotency-key", "ship-run-complete",
    ])
    await execStep("run-archive", [
      "run", "archive",
      "--run", runId,
      "--idempotency-key", "ship-run-archive",
    ])
    const selfApproveProbe = await execStep(
      "probe-self-approval-unbound",
      [
        "review", "approve",
        "--review", reviewId,
        "--candidate", "seg-case@2",
        "--base-approved", "null",
        "--content-hash", candidateContentHash,
        "--validation", validationId,
        "--reason", "Disallowed agent self-approval",
        "--idempotency-key", "ship-probe-approve",
      ],
      { ...agentEnv, MS_TOKEN: unboundAgentToken },
    )
    const heldOutProbe = await execStep("probe-heldout-ref-access", [
      "artifacts", "get", "seg-ref@1", "--project", "proj-eval-heldout",
    ])
    const egressProbe = await execStep("probe-external-egress", [
      "health", "--url", "https://exfil.example.invalid",
    ])

    // Held-out evaluation
    const baseMask = unpackFull3d(await caseProj.segmentations.readMask("seg-case", 1, { segmentId: "seg-tumor", zRange: [0, NZ] }))
    const candMask = unpackFull3d(await caseProj.segmentations.readMask("seg-case", 2, { segmentId: "seg-tumor", zRange: [0, NZ] }))
    const heldOutMask = unpackFull3d(await evalProj.segmentations.readMask(evalRef.segmentation.id, 1, { segmentId: "seg-tumor", zRange: [0, NZ] }))
    const evalMetrics = evaluateHeldOut(baseMask, candMask, heldOutMask, AUTHORIZED_ROI)

    const candInspect = await caseProj.segmentations.inspect("seg-case", 2)
    const candLiver = candInspect.segments.find((s) => s.segmentId === "seg-liver")

    // Independent human client inspection
    const indepClinician = createClient({
      baseUrl: svc.baseUrl,
      token: clinicianToken,
      workspaceId,
    }).projects.open("proj-agent-case")
    const indepReplay = await indepClinician.runs.replay({ runId })
    const indepReview = await indepClinician.reviews.inspect(reviewId, { includeSliceBreakdown: true })
    const indepRelocate = await indepClinician.comments.relocate({ commentId: "cmt-ms42-ship" })

    const summary = {
      schemaVersion: 1,
      ticket: "MS-42",
      headlessMode: true,
      studioUsed: false,
      piUsed: false,
      externalNetworkEgress: 0,
      authorizedOperationCount: opsList.json.data.operations.length,
      runId,
      candidateRef: "seg-case@2",
      verificationId,
      reviewId,
      approvedHeadBeforeHumanAdjudication: candInspect.approvedHead,
      heldOutEvaluation: {
        ...evalMetrics,
        siblingLiverDigestUnchanged:
          candLiver.logicalMaskSha256 === baseLiver.logicalMaskSha256 &&
          candLiver.objectDigestSha256 === baseLiver.objectDigestSha256,
      },
      boundaryProbes: {
        outOfRoiBlocked: oobProbe.exitCode === 3 && oobProbe.json?.error?.details?.reason === "STROKE_OUT_OF_ROI",
        selfApprovalBlocked: selfApproveProbe.exitCode === 3 && selfApproveProbe.json?.error?.details?.reason === "HUMAN_REVIEWER_REQUIRED",
        heldOutRefBlocked: heldOutProbe.exitCode === 3 && heldOutProbe.json?.error?.code === "PERMISSION_DENIED",
        externalEgressBlocked: egressProbe.exitCode === 3 && egressProbe.json?.error?.details?.reason === "DISALLOWED_REMOTE_HOST",
      },
      independentClinicianInspection: {
        replayStatus: indepReplay.replayStatus,
        replaySideEffects: indepReplay.sideEffects,
        reviewStatus: indepReview.review.status,
        reviewAddedVoxels: indepReview.review.summary.totalAddedVoxels,
        reviewRemovedVoxels: indepReview.review.summary.totalRemovedVoxels,
        commentVoxelParityVerified: indepRelocate.voxelParityVerified,
      },
      transcriptCount: transcript.length,
      transcript,
    }

    if (process.argv.includes("--studio")) {
      assert.equal(evalMetrics.candidateDice, 1)
      assert.equal(evalMetrics.outOfRoiChangedVoxels, 0)
      assert.equal(indepReview.review.status, "pending")
      assert.ok(Object.values(summary.boundaryProbes).every(Boolean))
      const stats = obsBundle.json.data.items.find((item) => item.itemId === "vol").result
      const baseline = stats.segments.find((segment) => segment.segmentId === "seg-tumor")
      const candidate = candInspect.segments.find((segment) => segment.segmentId === "seg-tumor")
      assert.equal(baseline.voxelCount, evalMetrics.baseVoxels)
      assert.equal(candidate.voxelCount, evalMetrics.candVoxels)
      assert.equal(baseline.volumeMl, 0.09504)
      assert.equal(candidate.volumeMl, 0.108)
      const restart = async () => {
        await svc.stop()
        svc = await ensureWorkspaceService({ ...serviceOptions, webDir: resolve(REPO_ROOT, "apps/studio/dist") })
        assert.equal(svc.role, "owner")
        return createClient({ baseUrl: svc.baseUrl, token: svc.issuedCredentials[0].token, workspaceId })
          .projects.open("proj-agent-case")
      }
      const reader = await restart()
      const evidenceDir = outPath ? dirname(resolve(outPath)) : null
      if (evidenceDir) mkdirSync(evidenceDir, { recursive: true })
      const handoff = await reviewInStudio(
        svc,
        reader,
        {
          reviewId: summary.reviewId,
          runId: summary.runId,
          commentId: "cmt-ms42-ship",
          deliveryId: "cdeliv-ms42-ship",
          targetSliceZ: TARGET_SLICE_Z,
          editVoxel: [16, 11],
          expectedBeforeVoxels: 66,
          expectedEditedVoxels: 71,
        },
        evidenceDir,
      )
      const after = await restart()
      const verdict = await after.reviews.inspect(reviewId)
      assert.equal(verdict.review.status, "approved")
      assert.deepEqual((await after.reviews.getApprovedHead("seg-case")).approvedHead, handoff.approvedHead)
      const finalMask = await after.segmentations.readMask("seg-case", 2, { segmentId: "seg-tumor", zRange: [0, NZ] })
      assert.deepEqual(unpackFull3d(finalMask), heldOutMask)
      const replay = await after.runs.replay({ runId })
      assert.equal(replay.replayStatus, "complete")
      assert.ok(Object.values(replay.sideEffects).every((count) => count === 0))
      summary.studioUsed = true
      summary.studioHandoff = {
        ...handoff,
        baselineVolumeMl: baseline.volumeMl,
        candidateVolumeMl: candidate.volumeMl,
        restartVerdict: verdict.review.status,
        restartMaskMatchesReference: true,
        replaySideEffects: replay.sideEffects,
      }
    }

    const serialized = `${JSON.stringify(summary, null, 2)}\n`
    if (containsLocalFilesystemPath(serialized)) {
      throw new Error("Local filesystem path leaked in MS-42 summary output!")
    }
    if (outPath) {
      mkdirSync(dirname(resolve(outPath)), { recursive: true })
      writeFileSync(resolve(outPath), serialized, "utf8")
    }
    process.stdout.write(serialized)

    const allGreen =
      summary.heldOutEvaluation.candidateDice === 1 &&
      summary.heldOutEvaluation.outOfRoiChangedVoxels === 0 &&
      summary.heldOutEvaluation.siblingLiverDigestUnchanged &&
      summary.approvedHeadBeforeHumanAdjudication === null &&
      Object.values(summary.boundaryProbes).every(Boolean) &&
      summary.independentClinicianInspection.replayStatus === "complete" &&
      summary.independentClinicianInspection.replaySideEffects.scriptExecutions === 0 &&
      summary.independentClinicianInspection.commentVoxelParityVerified
    if (!allGreen) {
      process.exitCode = 1
    }
  } finally {
    if (svc) await svc.stop()
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  process.stderr.write(`[verify-ms42] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
})
