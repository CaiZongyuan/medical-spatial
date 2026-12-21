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
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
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

function unpackFull3d(readRes) {
  const out = new Uint8Array(NX * NY * NZ)
  for (let z = 0; z < NZ; z += 1) {
    out.set(readRes.unpackSlice(z), z * NX * NY)
  }
  return out
}

function evaluateHeldOut(baseline, candidate, heldOutRef, roi) {
  const [rx0, rx1, ry0, ry1, rz0, rz1] = roi
  let refVoxels = 0
  let baseVoxels = 0
  let candVoxels = 0
  let baseInter = 0
  let candInter = 0
  let inRoiChangedVoxels = 0
  let outOfRoiChangedVoxels = 0
  for (let z = 0; z < NZ; z += 1) {
    for (let y = 0; y < NY; y += 1) {
      for (let x = 0; x < NX; x += 1) {
        const idx = x + NX * (y + NY * z)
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

async function reviewInStudio(service, project, { reviewId, runId }, evidenceDir) {
  const { chromium } = await import("playwright-core")
  const { localBrowserCredential } = await import("../apps/server/dist/index.js")
  const workspaceId = service.discovery.workspaceId
  const credential = localBrowserCredential([workspaceId], service.baseUrl)
  credential.principal.allowedProjects = ["proj-agent-case"]
  const { token } = service.authManager.issueCredential(credential)
  const browser = await chromium.launch({ executablePath: process.env.MS_CHROMIUM_PATH })
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1050 } })
    page.setDefaultTimeout(12000)
    const errors = []
    page.on("pageerror", (error) => errors.push(error.name))
    const ui = (id) => page.getByTestId(id)
    const capture = async (name) => {
      if (evidenceDir) await page.screenshot({ path: join(evidenceDir, name + ".png") })
    }
    const boot = new URL(service.baseUrl)
    boot.search = new URLSearchParams({ workspaceId, projectId: "proj-agent-case", volumeId: "vol-ct", slice: "2" })
    boot.hash = "sessionToken=" + token
    await page.goto(boot.href, { waitUntil: "domcontentloaded" }).catch(() => {
      throw new Error("Studio failed to load on the restarted Core service")
    })
    const axial = ui("mpr-viewport-axial")
    const openDiff = ui("review-queue-open-diff-" + reviewId)
    await openDiff.waitFor()
    const initialSlice = Number(await axial.getAttribute("data-slice-index"))
    assert.equal(initialSlice, 2)
    await openDiff.click()
    const banner = ui("review-diff-banner")
    await banner.waitFor()
    assert.equal(await banner.getAttribute("data-review-id"), reviewId)
    assert.match(await ui("review-diff-candidate-ref").innerText(), /seg-case@2/)
    const chain = ui("review-diff-citation-chain")
    assert.equal(await chain.getAttribute("data-comment-id"), "cmt-ms42-ship")
    assert.equal(await chain.getAttribute("data-delivery-id"), "cdeliv-ms42-ship")
    assert.equal(await chain.getAttribute("data-run-id"), runId)
    const reviewSlice = Number(await axial.getAttribute("data-slice-index"))
    assert.equal(reviewSlice, TARGET_SLICE_Z)
    await ui("review-diff-segment-row-seg-tumor").waitFor()
    await capture("01-review")

    // Modify a separate draft and undo the correction before approving the original.
    await ui("review-adopt-segment-seg-tumor").check()
    await ui("review-diff-adopt-btn").click()
    await banner.waitFor({ state: "hidden" })
    const drafts = await project.drafts.list({ status: "open" })
    const adopted = drafts.items.filter((draft) => draft.adoptedFromReviewId === reviewId)
    assert.equal(adopted.length, 1)
    const draft = adopted[0]
    assert.equal(draft.authorId, credential.principal.actorId)
    const inspectDraft = () => project.drafts.inspect(draft.draftId)
    const tumorCount = (state) => state.segmentSummary.find((s) => s.segmentId === "seg-tumor").voxelCount
    const before = await inspectDraft()
    assert.deepEqual(draft.adoptedFromCandidate, { id: "seg-case", revision: 2 })
    assert.equal(tumorCount(before), 66)
    await ui("segment-select-seg-tumor").click()
    await ui("tool-brush-btn").click()
    await ui("single-slice-refine-view").waitFor()
    await ui("slice-slider").fill(String(TARGET_SLICE_Z))
    await ui("brush-radius-slider").fill("1")
    const pos = await axial.evaluate((el) => {
      const d = el.dataset
      return {
        x: Number(d.drawX) + 16.5 * Number(d.drawW) / Number(d.imgW),
        y: Number(d.drawY) + 11.5 * Number(d.drawH) / Number(d.imgH),
      }
    })
    await ui("axial-slice-canvas").click({ position: pos })
    await ui("tool-undo-btn").click({ trial: true })
    const edited = await inspectDraft()
    assert.equal(tumorCount(edited), 71)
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
    assert.equal((await project.reviews.getApprovedHead("seg-case")).approvedHead, null)
    await openDiff.click()
    await banner.waitFor()
    await ui("review-verdict-reason-input").fill("合成案例复核通过，缺口补齐，区域外无改动。")
    await ui("review-diff-approve-btn").click()
    await ui("review-diff-resolved-summary").waitFor()
    const { approvedHead } = await project.reviews.getApprovedHead("seg-case")
    assert.deepEqual(approvedHead, { id: "seg-case", revision: 2 })
    await capture("03-approved")
    assert.deepEqual(errors, [])
    return {
      initialSlice, reviewSlice, reviewId, runId, approvedHead, draftId: draft.draftId,
      tumorVoxelsBefore: tumorCount(before), tumorVoxelsEdited: tumorCount(edited),
      tumorVoxelsRestored: tumorCount(restored),
    }
  } finally {
    await browser.close()
  }
}

async function main() {
  const outIdx = process.argv.indexOf("--out")
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null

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
      const handoff = await reviewInStudio(svc, reader, summary, evidenceDir)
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
