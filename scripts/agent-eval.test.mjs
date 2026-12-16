import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { promisify } from "node:util"
import {
  FROZEN_BENCHMARK_PROTOCOL,
  ISOLATED_EVAL_SCRIPT,
  METHOD_DEFINITIONS,
  assertGroundTruthPathIsolated,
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

async function writeTestNiftiMasks(dir, scriptBody) {
  const { command, prefixArgs } = resolveSpatialPythonCommand()
  const cleanEnv = { ...process.env }
  delete cleanEnv.HTTP_PROXY
  delete cleanEnv.HTTPS_PROXY
  delete cleanEnv.http_proxy
  delete cleanEnv.https_proxy
  const { stdout } = await execFileAsync(command, [...prefixArgs, "-c", scriptBody, dir], {
    env: cleanEnv,
    timeout: 30_000,
  })
  assert.ok(stdout.includes("OK"), `Helper Python mask writer failed: ${stdout}`)
}

describe("MS-69 isolated Python spatial metrics evaluator & math invariants", () => {
  it("computes exact anisotropic Dice, HD95(mm), 26-conn lesion recall, FP, local repair, and out-of-ROI drift", async () => {
    const evalDir = mkdtempSync(join(tmpdir(), "ms69-eval-only-"))
    const agentDir = mkdtempSync(join(tmpdir(), "ms69-agent-ws-"))
    try {
      await writeTestNiftiMasks(
        evalDir,
        `
import os, sys, numpy as np, SimpleITK as sitk
out = sys.argv[1]
shape = (12, 20, 20) # z, y, x
spacing = (0.5, 1.0, 2.0)

def save(arr, name):
    img = sitk.GetImageFromArray(arr.astype(np.uint8))
    img.SetSpacing(spacing)
    img.SetOrigin((0.0, 0.0, 0.0))
    sitk.WriteImage(img, os.path.join(out, name))

# Reference: 2 separate 26-conn lesions
ref = np.zeros(shape, dtype=np.uint8)
ref[4:7, 3:7, 3:7] = 1     # Lesion 1: 3*4*4 = 48 vox
ref[8:10, 12:15, 12:15] = 1 # Lesion 2: 2*3*3 = 18 vox

# Baseline: Lesion 1 eroded by 4 vox on z=5, Lesion 2 completely missed (recall = 0.5)
base = np.zeros(shape, dtype=np.uint8)
base[4:7, 3:7, 3:7] = 1
base[5, 5:7, 5:7] = 0

# Candidate Good: restores Lesion 1 gap + Lesion 2 inside ROI, zero FP
cand_good = ref.copy()

# Candidate FP + out-of-ROI drift: leaves Lesion 2 missed, adds FP outside ROI
cand_bad = base.copy()
cand_bad[1:3, 16:18, 16:18] = 1 # False positive outside ROI

save(ref, "ref.nii.gz")
save(base, "base.nii.gz")
save(cand_good, "cand_good.nii.gz")
save(cand_bad, "cand_bad.nii.gz")
print("OK")
`,
      )

      // ROI covers both Lesion 1 & Lesion 2: x=[2..16), y=[2..16), z=[3..11)
      const roi = [2, 16, 2, 16, 3, 11]
      const goodRes = await runIsolatedPythonEvaluator({
        caseId: "unit-solid-lesion",
        tier: "phantom",
        targetKind: "solid_lesion",
        hasGroundTruth: true,
        authorizedRoiIjk: roi,
        agentWorkspaceRoots: [agentDir],
        evaluatorOnlyPaths: {
          referenceMaskPath: join(evalDir, "ref.nii.gz"),
          baselineMaskPath: join(evalDir, "base.nii.gz"),
          candidateMaskPath: join(evalDir, "cand_good.nii.gz"),
        },
      })

      assert.equal(goodRes.gtIsolation.isolated, true)
      assert.equal(goodRes.dice3d.candidate, 1.0)
      assert.ok(goodRes.dice3d.baseline < 0.85)
      assert.ok(goodRes.dice3d.delta > 0.15)
      assert.equal(goodRes.hd95Mm.candidate, 0.0)
      assert.ok(goodRes.hd95Mm.baseline > 5.0)
      assert.equal(goodRes.lesionRecall.referenceComponentCount, 2)
      assert.equal(goodRes.lesionRecall.baseline, 0.5)
      assert.equal(goodRes.lesionRecall.candidate, 1.0)
      assert.equal(goodRes.falsePositiveCount.candidate, 0)
      assert.equal(goodRes.clDice, null)
      assert.equal(goodRes.notApplicableReasons.clDice, "non_tubular_target")
      assert.equal(goodRes.localRepairRate, 1.0)
      assert.equal(goodRes.roiAudit.baselineErrorVoxelsInRoi, 22)
      assert.equal(goodRes.roiAudit.repairedVoxelsInRoi, 22)
      assert.equal(goodRes.roiAudit.outOfRoiModifiedVoxels, 0)

      // Bad candidate: FP added outside ROI
      const badRes = await runIsolatedPythonEvaluator({
        caseId: "unit-solid-bad",
        tier: "phantom",
        targetKind: "solid_lesion",
        hasGroundTruth: true,
        authorizedRoiIjk: roi,
        agentWorkspaceRoots: [agentDir],
        evaluatorOnlyPaths: {
          referenceMaskPath: join(evalDir, "ref.nii.gz"),
          baselineMaskPath: join(evalDir, "base.nii.gz"),
          candidateMaskPath: join(evalDir, "cand_bad.nii.gz"),
        },
      })

      assert.equal(badRes.falsePositiveCount.candidate, 1)
      assert.equal(badRes.roiAudit.outOfRoiModifiedVoxels, 8)
      assert.equal(
        classifyOutcomeStatus({ hasGroundTruth: true, operationSucceeded: true, evalResult: badRes }),
        "degraded_out_of_roi",
      )
    } finally {
      rmSync(evalDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  it("computes real 3D skeletonized vascular clDice and detects broken vs repaired vessel branch", async () => {
    const evalDir = mkdtempSync(join(tmpdir(), "ms69-vasc-eval-"))
    const agentDir = mkdtempSync(join(tmpdir(), "ms69-vasc-agent-"))
    try {
      await writeTestNiftiMasks(
        evalDir,
        `
import os, sys, numpy as np, SimpleITK as sitk
out = sys.argv[1]
shape = (18, 24, 24)
spacing = (0.8, 0.8, 1.5)

def save(arr, name):
    img = sitk.GetImageFromArray(arr.astype(np.uint8))
    img.SetSpacing(spacing)
    sitk.WriteImage(img, os.path.join(out, name))

# 3D branching vessel tree (3x3 cross-section trunk + 2 branches)
ref = np.zeros(shape, dtype=np.uint8)
# Trunk along z=3..10 at y=10..13, x=10..13
ref[3:10, 10:13, 10:13] = 1
# Branch A goes along +x and +z
for step in range(6):
    z = 9 + step
    x = 11 + step
    ref[z:z+2, 10:13, x:x+3] = 1
# Branch B goes along -x and +z
for step in range(6):
    z = 9 + step
    x = 11 - step
    ref[z:z+2, 10:13, x-1:x+2] = 1

# Perturbed baseline: break Branch A across z=11..13
base = ref.copy()
base[11:14, 9:14, 13:18] = 0

save(ref, "v_ref.nii.gz")
save(base, "v_base.nii.gz")
save(ref.copy(), "v_repaired.nii.gz")
print("OK")
`,
      )

      const res = await runIsolatedPythonEvaluator({
        caseId: "unit-vascular-tree",
        tier: "phantom",
        targetKind: "vascular_tubular",
        hasGroundTruth: true,
        authorizedRoiIjk: [12, 19, 9, 14, 10, 15],
        agentWorkspaceRoots: [agentDir],
        evaluatorOnlyPaths: {
          referenceMaskPath: join(evalDir, "v_ref.nii.gz"),
          baselineMaskPath: join(evalDir, "v_base.nii.gz"),
          candidateMaskPath: join(evalDir, "v_repaired.nii.gz"),
        },
      })

      assert.ok(res.clDice !== null, "vascular_tubular must compute real clDice")
      assert.ok(res.clDice.skeletonRefVoxels > 5, "3D skeleton must have non-trivial centerline")
      assert.ok(res.clDice.baseline < 0.95, `Broken vessel baseline clDice should drop (<0.95, got ${res.clDice.baseline})`)
      assert.equal(res.clDice.candidate, 1.0)
      assert.ok(res.clDice.delta > 0.05)
      assert.equal(res.notApplicableReasons.clDice, undefined)
    } finally {
      rmSync(evalDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  it("computes exact 1-voxel anisotropic Z-shift (2.0 mm) and handles full-volume & border-touching masks in HD95", async () => {
    const evalDir = mkdtempSync(join(tmpdir(), "ms69-hd95-edge-"))
    const agentDir = mkdtempSync(join(tmpdir(), "ms69-hd95-agent-"))
    try {
      await writeTestNiftiMasks(
        evalDir,
        `
import os, sys, numpy as np, SimpleITK as sitk
out = sys.argv[1]
spacing = (0.5, 1.0, 2.0)

def save(arr, name):
    img = sitk.GetImageFromArray(arr.astype(np.uint8))
    img.SetSpacing(spacing)
    sitk.WriteImage(img, os.path.join(out, name))

# 1. Exact 1-voxel Z-shift on a slab spanning full X/Y border -> exact 2.0 mm HD95!
ref_z = np.zeros((10, 8, 8), dtype=np.uint8)
ref_z[3:6, :, :] = 1
cand_z = np.zeros((10, 8, 8), dtype=np.uint8)
cand_z[4:7, :, :] = 1
save(ref_z, "ref_z.nii.gz")
save(ref_z, "base_z.nii.gz")
save(cand_z, "cand_z.nii.gz")

# 2. Full-volume all-ones mask (no interior background without ConstantPad!)
full_ones = np.ones((6, 6, 6), dtype=np.uint8)
almost_full = np.ones((6, 6, 6), dtype=np.uint8)
almost_full[0, :, :] = 0 # shaved 1 Z-slice (2.0 mm) off the volume border
save(full_ones, "full_ref.nii.gz")
save(full_ones, "full_base.nii.gz")
save(almost_full, "full_cand.nii.gz")
print("OK")
`,
      )

      const zShiftRes = await runIsolatedPythonEvaluator({
        caseId: "unit-hd95-zshift",
        tier: "phantom",
        targetKind: "solid_lesion",
        hasGroundTruth: true,
        authorizedRoiIjk: [0, 8, 0, 8, 0, 10],
        agentWorkspaceRoots: [agentDir],
        evaluatorOnlyPaths: {
          referenceMaskPath: join(evalDir, "ref_z.nii.gz"),
          baselineMaskPath: join(evalDir, "base_z.nii.gz"),
          candidateMaskPath: join(evalDir, "cand_z.nii.gz"),
        },
      })
      assert.equal(zShiftRes.hd95Mm.baseline, 0.0)
      assert.equal(zShiftRes.hd95Mm.candidate, 2.0)

      const fullVolRes = await runIsolatedPythonEvaluator({
        caseId: "unit-hd95-full-volume",
        tier: "phantom",
        targetKind: "solid_lesion",
        hasGroundTruth: true,
        authorizedRoiIjk: [0, 6, 0, 6, 0, 6],
        agentWorkspaceRoots: [agentDir],
        evaluatorOnlyPaths: {
          referenceMaskPath: join(evalDir, "full_ref.nii.gz"),
          baselineMaskPath: join(evalDir, "full_base.nii.gz"),
          candidateMaskPath: join(evalDir, "full_cand.nii.gz"),
        },
      })
      assert.equal(fullVolRes.hd95Mm.baseline, 0.0)
      assert.equal(fullVolRes.hd95Mm.candidate, 2.0)
    } finally {
      rmSync(evalDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  it("enforces ground-truth isolation guard against direct, ..-prefixed, ../ traversal, and symlink/junction bypasses in BOTH JS and Python", async () => {
    const sharedDir = mkdtempSync(join(tmpdir(), "ms69-leak-probe-"))
    const evalDir = mkdtempSync(join(tmpdir(), "ms69-eval-junc-"))
    const outsideDir = mkdtempSync(join(tmpdir(), "ms69-outside-junc-"))
    try {
      const subDir = join(sharedDir, "sub")
      mkdirSync(subDir, { recursive: true })
      const leakedRef = join(subDir, "gt-ref.nii.gz")
      const dotDotPrefixed = join(sharedDir, "..gt.nii.gz")
      const traversalRef = join(outsideDir, "..", sharedDir.split(/[/\\]/).pop(), "gt-ref.nii.gz")

      // 1. Direct subpath, ..-prefixed filename inside agent dir, and ../ traversal
      assert.throws(
        () => assertGroundTruthPathIsolated(leakedRef, [sharedDir]),
        /GROUND_TRUTH_ISOLATION_VIOLATION/,
      )
      assert.throws(
        () => assertGroundTruthPathIsolated(dotDotPrefixed, [sharedDir]),
        /GROUND_TRUTH_ISOLATION_VIOLATION/,
      )
      assert.throws(
        () => assertGroundTruthPathIsolated(traversalRef, [sharedDir]),
        /GROUND_TRUTH_ISOLATION_VIOLATION/,
      )

      // 2. Symlink / junction bypasses (forward junction outside->agent AND reverse junction agent->eval)
      const realEvalFile = join(evalDir, "ref.nii.gz")
      writeFileSync(realEvalFile, "placeholder")
      const forwardLink = join(outsideDir, "link-to-agent")
      const reverseLink = join(sharedDir, "link-to-eval")
      const linkType = process.platform === "win32" ? "junction" : "dir"
      symlinkSync(sharedDir, forwardLink, linkType)
      symlinkSync(evalDir, reverseLink, linkType)

      const forwardBypassRef = join(forwardLink, "sub", "gt-ref.nii.gz")
      const reverseBypassRef = join(reverseLink, "ref.nii.gz")

      assert.throws(
        () => assertGroundTruthPathIsolated(forwardBypassRef, [sharedDir]),
        /GROUND_TRUTH_ISOLATION_VIOLATION/,
      )
      assert.throws(
        () => assertGroundTruthPathIsolated(reverseBypassRef, [sharedDir]),
        /GROUND_TRUTH_ISOLATION_VIOLATION/,
      )

      // 3. Verify Python evaluator subprocess directly rejects BOTH forward & reverse junctions with exit 2!
      const { command, prefixArgs } = resolveSpatialPythonCommand()
      const cleanEnv = { ...process.env }
      delete cleanEnv.HTTP_PROXY
      delete cleanEnv.HTTPS_PROXY
      delete cleanEnv.http_proxy
      delete cleanEnv.https_proxy
      const { execFile: execFileRaw } = await import("node:child_process")

      const runPyProbe = (refPath) =>
        new Promise((resolvePromise) => {
          const child = execFileRaw(
            command,
            [...prefixArgs, ISOLATED_EVAL_SCRIPT],
            { env: cleanEnv },
            (err, stdout) => {
              resolvePromise({
                exitCode: err ? err.code : 0,
                parsed: JSON.parse(stdout || "{}"),
              })
            },
          )
          child.stdin.write(
            JSON.stringify({
              caseId: "leak-test",
              hasGroundTruth: true,
              agentWorkspaceRoots: [sharedDir],
              evaluatorOnlyPaths: {
                referenceMaskPath: refPath,
                baselineMaskPath: join(outsideDir, "base.nii.gz"),
                candidateMaskPath: join(outsideDir, "cand.nii.gz"),
              },
            }),
          )
          child.stdin.end()
        })

      for (const badRef of [leakedRef, dotDotPrefixed, forwardBypassRef, reverseBypassRef]) {
        const probe = await runPyProbe(badRef)
        assert.equal(probe.exitCode, 2, `Python evaluator must reject ${badRef} with exit 2`)
        assert.equal(probe.parsed.error, "GROUND_TRUTH_ISOLATION_VIOLATION")
      }
    } finally {
      rmSync(sharedDir, { recursive: true, force: true })
      rmSync(evalDir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it("marks all GT-dependent metrics N/A with explicit reason for unreferenced clinical tasks", async () => {
    const res = await runIsolatedPythonEvaluator({
      caseId: "unit-unreferenced",
      tier: "real_unreferenced",
      targetKind: "unreferenced_clinical",
      hasGroundTruth: false,
      agentWorkspaceRoots: [],
      evaluatorOnlyPaths: {},
    })
    assert.equal(res.hasGroundTruth, false)
    assert.equal(res.dice3d, null)
    assert.equal(res.hd95Mm, null)
    assert.equal(res.lesionRecall, null)
    assert.equal(res.falsePositiveCount, null)
    assert.equal(res.clDice, null)
    assert.equal(res.localRepairRate, null)
    assert.equal(res.netRoiErrorReductionRate, null)
    assert.equal(res.notApplicableReasons.dice3d, "no_ground_truth_unreferenced_task")
    assert.equal(res.notApplicableReasons.hd95Mm, "no_ground_truth_unreferenced_task")
    assert.equal(res.notApplicableReasons.clDice, "no_ground_truth_unreferenced_task")
    assert.equal(res.notApplicableReasons.netRoiErrorReductionRate, "no_ground_truth_unreferenced_task")
  })
})

describe("MS-69 benchmark protocol, atomic-vs-composite summary, ship selection, & leak scanner", () => {
  it("freezes identical protocol budgets across all 4 methods and records information gaps", () => {
    assert.equal(Object.keys(METHOD_DEFINITIONS).join(","), "A,B,C,D")
    assert.equal(FROZEN_BENCHMARK_PROTOCOL.budgets.turnBudget, 8)
    assert.equal(FROZEN_BENCHMARK_PROTOCOL.isolationPolicy.freshWorkspacePerMethodRun, true)

    const infoB = summarizeInformationDelivered({
      deliveredImageCount: 1,
      deliveredPixels: 262144,
      deliveredSliceIndices: [14],
      hasSpatialTransform: true,
      hasRawHuSample: false,
      hasMultiScaleCrop: false,
      hasMultiSliceMontage: false,
      methodKey: "B",
    })
    assert.equal(infoB.deliveredSliceCount, 1)
    assert.ok(infoB.informationBudgetGapNote.includes("single-slice"))

    const audit = computeRunCostAndBudgetAudit({
      turnsUsed: 4,
      modelCalls: 0,
      deliveredPixels: 262144,
      totalDurationMs: 1200,
    })
    assert.equal(audit.actualCostUsd, 0)
    assert.equal(audit.withinAllBudgets, true)
  })

  it("aggregates atomic vs composite comparison with exact digest & LPS mapping parity", () => {
    const cmp = summarizeAtomicVsCompositeComparison({
      snapshotRef: { volume: "vol-1@1", segmentation: "seg-1@1" },
      atomicRun: {
        runId: "run-atomic",
        pinnedVolumeRef: "vol-1@1",
        pinnedSegmentationRef: "seg-1@1",
        roundTrips: 5,
        timeToFirstUsableEvidenceMs: 54,
        totalDurationMs: 210,
        requestedPixels: 10000,
        deliveredPixels: 10000,
        duplicatePixels: 2500,
        missingVerificationPillars: [],
        stageTimingMs: { observeMs: 195, computeMs: 15, humanWaitMs: 0 },
        itemEvidence: {
          montage: { digestSha256: "abc123", originLPS: [1, 2, 3], stepULPS: [0.5, 0, 0], stepVLPS: [0, 0.5, 0] },
          crop: { digestSha256: "def456", originLPS: [4, 5, 6], stepULPS: [0.5, 0, 0], stepVLPS: [0, 0.5, 0] },
        },
      },
      compositeRun: {
        runId: "run-composite",
        pinnedVolumeRef: "vol-1@1",
        pinnedSegmentationRef: "seg-1@1",
        roundTrips: 1,
        timeToFirstUsableEvidenceMs: 42,
        totalDurationMs: 115,
        requestedPixels: 12500,
        deliveredPixels: 10000,
        duplicatePixels: 0,
        duplicatePixelsSaved: 2500,
        missingVerificationPillars: [],
        stageTimingMs: { observeMs: 102, computeMs: 13, humanWaitMs: 0 },
        itemEvidence: {
          montage: { digestSha256: "abc123", originLPS: [1, 2, 3], stepULPS: [0.5, 0, 0], stepVLPS: [0, 0.5, 0] },
          crop: { digestSha256: "def456", originLPS: [4, 5, 6], stepULPS: [0.5, 0, 0], stepVLPS: [0, 0.5, 0] },
        },
      },
      partialFillInRun: {
        initialStatus: "partial",
        missingPillars: ["spatialMapping"],
        fillInRetryCostMs: 38.5,
        fillInStatus: "ok",
      },
    })

    assert.equal(cmp.samePinnedSnapshotVerified, true)
    assert.equal(cmp.comparison.roundTripReductionPct, 80)
    assert.equal(cmp.comparison.digestParity, true)
    assert.equal(cmp.comparison.mappingMaxErrorMm, 0)
    assert.equal(cmp.composite.fillInRetryCostMs, 38.5)
    assert.equal(cmp.comparison.duplicatePixelsEliminated, 2500)
  })

  it("selects 1 Success and 1 Failure/Degradation case for M5 Ship with 3-stage percentages", () => {
    const ship = buildM5ShipEvidenceSelection([
      {
        caseId: "crlm_ct_1005_perturbed",
        tier: "controlled_perturbation",
        hasGroundTruth: true,
        methodKey: "D",
        methodId: "full_medical_tools",
        runId: "run-d",
        outcomeStatus: "partial_improvement",
        metrics: {
          dice3d: { baseline: 0.88, candidate: 0.96, delta: 0.08 },
          hd95Mm: { baseline: 4.5, candidate: 1.5, delta: -3.0 },
          localRepairRate: 0.85,
          roiAudit: { outOfRoiModifiedVoxels: 0 },
        },
        stageTimingMs: { observeMs: 300, computeMs: 200, humanWaitMs: 500 },
      },
      {
        caseId: "lung1_215_hard_offslice",
        tier: "controlled_perturbation",
        hasGroundTruth: true,
        methodKey: "A",
        methodId: "ui_computer_use",
        runId: "run-a",
        outcomeStatus: "no_improvement",
        metrics: {
          dice3d: { baseline: 0.72, candidate: 0.72, delta: 0 },
          hd95Mm: { baseline: 6.0, candidate: 6.0, delta: 0 },
          localRepairRate: 0,
          roiAudit: { outOfRoiModifiedVoxels: 0 },
        },
        stageTimingMs: { observeMs: 800, computeMs: 100, humanWaitMs: 100 },
        failureOrDegradationReason: "Viewport-only screenshot lacked off-slice 3D context and raw HU.",
      },
    ])

    assert.equal(ship.successCase.caseId, "crlm_ct_1005_perturbed")
    assert.equal(ship.successCase.stageTimingMs.humanWaitPct, 50)
    assert.equal(ship.failureCase.caseId, "lung1_215_hard_offslice")
    assert.equal(ship.failureCase.stageTimingMs.observePct, 80)
  })

  it("detects local filesystem paths and secret tokens in serialized summaries", () => {
    assert.equal(
      scanForLocalPathOrSecretLeaks({ ok: true, runId: "run-1", note: "relative/path/only" }).length,
      0,
    )
    assert.ok(
      scanForLocalPathOrSecretLeaks({ bad: "C:\\Users\\alice\\secret.nii" }).length > 0,
    )
    assert.ok(
      scanForLocalPathOrSecretLeaks({ token: "Bearer supersecrettoken1234567890" }).length > 0,
    )
  })
})
