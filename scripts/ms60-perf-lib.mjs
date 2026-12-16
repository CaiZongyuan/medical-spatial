import {
  PLAN_16_3_TARGETS,
  aggregateRawTrace as aggregateMs30Base,
  compareTargetHigherIsBetter,
  compareTargetLowerIsBetter,
  computeQuantile,
  evaluateStudySwitchLeak,
  generateStrokeTrajectory64x64,
  roundNum,
  scanForLocalPathsOrSecrets,
  summarizeScrollRotateRound,
  summarizeSeries,
  summarizeStrokeTrace,
} from "./ms30-perf-lib.mjs"

export const MS60_SCHEMA_VERSION = 1

export {
  PLAN_16_3_TARGETS,
  compareTargetHigherIsBetter,
  compareTargetLowerIsBetter,
  computeQuantile,
  evaluateStudySwitchLeak,
  generateStrokeTrajectory64x64,
  roundNum,
  scanForLocalPathsOrSecrets,
  summarizeScrollRotateRound,
  summarizeSeries,
  summarizeStrokeTrace,
}

function summarizeStressTier(stressRaw) {
  if (!stressRaw || typeof stressRaw !== "object") {
    return null
  }
  const startupColdRuns = Array.isArray(stressRaw.startupCold?.runs)
    ? stressRaw.startupCold.runs
    : []
  const rotations = Array.isArray(stressRaw.segmentGroupRotations)
    ? stressRaw.segmentGroupRotations
    : []
  const jumps = Array.isArray(stressRaw.crossSliceJumps)
    ? stressRaw.crossSliceJumps
    : []
  const batchJobs = Array.isArray(stressRaw.batchReconstruct?.jobs)
    ? stressRaw.batchReconstruct.jobs
    : []
  const showAll = stressRaw.showAllObjects ?? null
  const degradedEdit = stressRaw.degradedLocalEdit ?? null

  const succeededBatch = batchJobs.filter((j) => j.status === "succeeded")
  const cancelledBatch = batchJobs.filter((j) => j.status === "cancelled")
  const failedBatch = batchJobs.filter((j) => j.status === "failed")

  return {
    startupCold: {
      runCount: startupColdRuns.length,
      cacheState: stressRaw.startupCold?.cacheState ?? "unknown",
      firstFrameMs: summarizeSeries(startupColdRuns.map((r) => r.firstFrameMs)),
      mprReadyMs: summarizeSeries(startupColdRuns.map((r) => r.mprReadyMs)),
      totalPageLoadMs: summarizeSeries(startupColdRuns.map((r) => r.totalPageLoadMs)),
    },
    segmentGroupRotation: {
      groupCount: rotations.length,
      maxVisibleSegments:
        rotations.length > 0
          ? Math.max(...rotations.map((r) => r.visibleCount ?? 0))
          : 0,
      applyLatencyMs: summarizeSeries(rotations.map((r) => r.applyLatencyMs)),
      groups: rotations.map((r) => ({
        groupId: r.groupId,
        visibleCount: r.visibleCount,
        applyLatencyMs: roundNum(r.applyLatencyMs, 2),
      })),
    },
    showAllObjects: showAll
      ? {
          requestedVisibleCount: showAll.requestedVisibleCount ?? 0,
          actualVisibleCount: showAll.actualVisibleCount ?? 0,
          renderLatencyMs: roundNum(showAll.renderLatencyMs, 2),
          contextLossCount: showAll.contextLossCount ?? 0,
          crashed: Boolean(showAll.crashed),
          degradationLevel: showAll.degradationLevel ?? 0,
          renderStrategy: showAll.renderStrategy ?? "shared-volume-mpr",
        }
      : null,
    crossSliceJumps: {
      jumpCount: jumps.length,
      sequence: jumps.map((j) => j.targetZ),
      jumpLatencyMs: summarizeSeries(jumps.map((j) => j.jumpLatencyMs)),
      allSlicesExactVerified:
        jumps.length > 0 &&
        jumps.every(
          (j) =>
            j.actualZ === j.targetZ &&
            j.huVerified === true &&
            j.zeroDroppedSlice === true,
        ),
      zeroSilentDroppedSlices:
        jumps.length > 0 && jumps.every((j) => j.zeroDroppedSlice === true),
    },
    batchReconstruct: {
      submittedCount: batchJobs.length,
      succeededCount: succeededBatch.length,
      cancelledCount: cancelledBatch.length,
      failedCount: failedBatch.length,
      succeededDurationMs: summarizeSeries(
        succeededBatch.map((j) => j.durationMs),
      ),
      cancelToConfirmedMs: roundNum(
        stressRaw.batchReconstruct?.cancelToConfirmedMs,
        2,
      ),
      staleStagingCount: stressRaw.batchReconstruct?.staleStagingCount ?? 0,
      progressObservedCount:
        stressRaw.batchReconstruct?.progressObservedCount ?? 0,
    },
    degradedLocalEdit: degradedEdit
      ? {
          strokeSummary: summarizeStrokeTrace(degradedEdit),
          degradationActiveDuringEdit: Boolean(
            degradedEdit.degradationActiveDuringEdit,
          ),
          degradationLevel: degradedEdit.degradationLevel ?? null,
          renderStrategy: degradedEdit.renderStrategy ?? null,
          preEditDigestSha256: degradedEdit.preEditDigestSha256 ?? null,
          postEditDigestSha256: degradedEdit.finalDigestSha256 ?? null,
          digestChangedAfterEdit:
            Boolean(degradedEdit.preEditDigestSha256) &&
            Boolean(degradedEdit.finalDigestSha256) &&
            degradedEdit.preEditDigestSha256 !== degradedEdit.finalDigestSha256,
          zeroOutOfBoundsEdits: Boolean(degradedEdit.zeroOutOfBoundsEdits),
          losslessReadbackVerified: Boolean(
            degradedEdit.losslessReadbackVerified,
          ),
        }
      : null,
    zeroCrashes: Boolean(stressRaw.zeroCrashes),
    zeroSilentDroppedSlices: Boolean(stressRaw.zeroSilentDroppedSlices),
    zeroOutOfBoundsEdits: Boolean(stressRaw.zeroOutOfBoundsEdits),
  }
}

function summarizePressureControls(controls) {
  if (!controls || typeof controls !== "object") {
    return null
  }
  const evict = controls.cacheEviction80Pct ?? null
  const reserve = controls.foregroundInteractiveReserve ?? null
  const freeFloor = controls.systemFreeMemory2GiBWatermark ?? null
  const vram = controls.vramFallbackDegradation ?? null

  return {
    cacheEviction80Pct: evict
      ? {
          passed: Boolean(evict.passed),
          watermarkHighRatio: evict.watermarkHighRatio ?? 0.8,
          imageCacheBeforeBytes: evict.imageCacheBeforeBytes ?? null,
          imageCacheAfterBytes: evict.imageCacheAfterBytes ?? null,
          evictedUnpinnedCount: evict.evictedUnpinnedCount ?? 0,
          degradationLevelReached: evict.degradationLevelReached ?? 0,
          pinnedActiveSlicePreserved: Boolean(evict.pinnedActiveSlicePreserved),
        }
      : null,
    foregroundInteractiveReserve: reserve
      ? {
          passed: Boolean(reserve.passed),
          configuredMaxWorkerBytes: reserve.configuredMaxWorkerBytes ?? null,
          configuredReservedInteractiveBytes:
            reserve.configuredReservedInteractiveBytes ?? null,
          availableHeavyBytes: reserve.availableHeavyBytes ?? null,
          heavyRejectedWithLimitExceeded: Boolean(
            reserve.heavyRejectedWithLimitExceeded,
          ),
          heavyErrorCode: reserve.heavyErrorCode ?? null,
          heavyErrorReason: reserve.heavyErrorReason ?? null,
          foregroundSliceReadSucceededDuringPressure: Boolean(
            reserve.foregroundSliceReadSucceededDuringPressure,
          ),
          foregroundSliceReadLatencyMs: roundNum(
            reserve.foregroundSliceReadLatencyMs,
            2,
          ),
        }
      : null,
    systemFreeMemory2GiBWatermark: freeFloor
      ? {
          passed: Boolean(freeFloor.passed),
          watermarkBytes:
            freeFloor.watermarkBytes ??
            PLAN_16_3_TARGETS.systemFreeMemoryFloorBytes,
          simulatedFreeMemoryBytes: freeFloor.simulatedFreeMemoryBytes ?? null,
          actualHostFreeMemoryBytes: freeFloor.actualHostFreeMemoryBytes ?? null,
          prefetchPausedWhenBelowFloor: Boolean(
            freeFloor.prefetchPausedWhenBelowFloor,
          ),
          heavyJobRejectedBelowFloor: Boolean(
            freeFloor.heavyJobRejectedBelowFloor,
          ),
          heavyErrorCode: freeFloor.heavyErrorCode ?? null,
          heavyErrorReason: freeFloor.heavyErrorReason ?? null,
          foregroundReadSucceededBelowFloor: Boolean(
            freeFloor.foregroundReadSucceededBelowFloor,
          ),
          recoveredAboveFloor: Boolean(freeFloor.recoveredAboveFloor),
        }
      : null,
    vramFallbackDegradation: vram
      ? {
          passed: Boolean(vram.passed),
          degradedLevel: vram.degradedLevel ?? null,
          degradedRenderStrategy: vram.degradedRenderStrategy ?? null,
          degradedPreviewMeshLod: vram.degradedPreviewMeshLod ?? null,
          gpuBytesBeforeDegradation: vram.gpuBytesBeforeDegradation ?? null,
          gpuBytesDuringDegradation: vram.gpuBytesDuringDegradation ?? null,
          degradationReasons: Array.isArray(vram.degradationReasons)
            ? vram.degradationReasons
            : [],
          uiDegradationBannerVisible: Boolean(vram.uiDegradationBannerVisible),
          maxLpsDeltaMm: roundNum(vram.maxLpsDeltaMm, 6),
          huDelta: roundNum(vram.huDelta, 4),
          recoveredRenderStrategy: vram.recoveredRenderStrategy ?? null,
          recoveredDegradationLevel: vram.recoveredDegradationLevel ?? null,
        }
      : null,
    allFourPassed: Boolean(
      evict?.passed &&
        reserve?.passed &&
        freeFloor?.passed &&
        vram?.passed,
    ),
  }
}

function summarizeDualHostConcurrency(dual) {
  if (!dual || typeof dual !== "object") {
    return null
  }
  return {
    passed: Boolean(dual.passed),
    sharedCoreServiceId: dual.sharedCoreServiceId ?? null,
    sharedJobId: dual.sharedJobId ?? null,
    host1Kind: dual.host1Kind ?? "minimal-host-browser",
    host2Kind: dual.host2Kind ?? "python-sdk-notebook",
    host1ActorId: dual.host1ActorId ?? null,
    host2ActorId: dual.host2ActorId ?? null,
    activeLeaseCountDuringDualAttach:
      dual.activeLeaseCountDuringDualAttach ?? 0,
    activeLeaseCountAfterHost2Exit: dual.activeLeaseCountAfterHost2Exit ?? 0,
    host2ReadSameJobOk: Boolean(dual.host2ReadSameJobOk),
    host2ReadVolumeAndNumpyRoiOk: Boolean(dual.host2ReadVolumeAndNumpyRoiOk),
    host2NumpyRoiShape: dual.host2NumpyRoiShape ?? null,
    host2NumpyRoiForegroundVoxels: dual.host2NumpyRoiForegroundVoxels ?? null,
    host2NumpyRoiSha256: dual.host2NumpyRoiSha256 ?? null,
    host2CrossProjectDenied403: Boolean(dual.host2CrossProjectDenied403),
    host2UnauthorizedWriteDenied403: Boolean(
      dual.host2UnauthorizedWriteDenied403,
    ),
    host1UnaffectedDuringHost2Errors: Boolean(
      dual.host1UnaffectedDuringHost2Errors,
    ),
    host2WorkingSetBytesWhileActive:
      dual.host2WorkingSetBytesWhileActive ?? null,
    host2PidAliveAfterExit: Boolean(dual.host2PidAliveAfterExit),
    host1ContinuedAfterHost2Exit: Boolean(dual.host1ContinuedAfterHost2Exit),
    host1PostExitScrollLatencyMs: roundNum(
      dual.host1PostExitScrollLatencyMs,
      2,
    ),
  }
}

function compareBeforeAfter(metricName, ms30Before, ms60After, unit) {
  if (
    typeof ms30Before !== "number" ||
    !Number.isFinite(ms30Before) ||
    typeof ms60After !== "number" ||
    !Number.isFinite(ms60After)
  ) {
    return {
      metric: metricName,
      ms30Before: ms30Before ?? null,
      ms60After: ms60After ?? null,
      delta: null,
      pctChange: null,
      speedupFactor: null,
      unit,
    }
  }
  const delta = roundNum(ms60After - ms30Before, 3)
  const pctChange =
    ms30Before !== 0
      ? roundNum(((ms60After - ms30Before) / Math.abs(ms30Before)) * 100, 2)
      : null
  const speedupFactor =
    ms60After > 0 && ms30Before > 0
      ? roundNum(ms30Before / ms60After, 2)
      : null
  return {
    metric: metricName,
    ms30Before: roundNum(ms30Before, 3),
    ms60After: roundNum(ms60After, 3),
    delta,
    pctChange,
    speedupFactor,
    unit,
  }
}

/**
 * Independently recomputes the complete MS-60 (PERF-03) 3-tier + pressure + dual-host
 * summary from a raw trace object. Deterministic: identical rawTrace yields bit-identical JSON.
 */
export function aggregateMs60RawTrace(rawTrace) {
  const base = aggregateMs30Base(rawTrace)
  const stress = summarizeStressTier(rawTrace.stress)
  const pressureControls = summarizePressureControls(rawTrace.pressureControls)
  const dualHostConcurrency = summarizeDualHostConcurrency(
    rawTrace.dualHostConcurrency,
  )

  const b = rawTrace.ms30Baseline ?? null
  const ms30Comparison = b
    ? {
        ms30BaselineCapturedAt: b.capturedAt ?? null,
        ms30BaselineCommitSha: b.commitSha ?? null,
        metrics: {
          basicColdFirstFrameP95Ms: compareBeforeAfter(
            "basicColdFirstFrameP95Ms",
            b.basicColdFirstFrameP95Ms,
            base.basic.startupCold.firstFrameMs.p95,
            "ms",
          ),
          standardColdFirstFrameP95Ms: compareBeforeAfter(
            "standardColdFirstFrameP95Ms",
            b.standardColdFirstFrameP95Ms,
            base.standard.startupCold.firstFrameMs.p95,
            "ms",
          ),
          basicScrollIdleFrameP95Ms: compareBeforeAfter(
            "basicScrollIdleFrameP95Ms",
            b.basicScrollIdleFrameP95Ms,
            base.basic.scrollRotateIdle.combinedFrameTimeMs.p95,
            "ms",
          ),
          standardScrollIdleFrameP95Ms: compareBeforeAfter(
            "standardScrollIdleFrameP95Ms",
            b.standardScrollIdleFrameP95Ms,
            base.standard.scrollRotateIdle.combinedFrameTimeMs.p95,
            "ms",
          ),
          standardScrollConcurrentFrameP95Ms: compareBeforeAfter(
            "standardScrollConcurrentFrameP95Ms",
            b.standardScrollConcurrentFrameP95Ms,
            base.standard.scrollRotateConcurrentReconstruct.combinedFrameTimeMs.p95,
            "ms",
          ),
          basicBrushPreviewP95Ms: compareBeforeAfter(
            "basicBrushPreviewP95Ms",
            b.basicBrushPreviewP95Ms,
            base.basic.strokesIdle.previewLatencyMs.p95,
            "ms",
          ),
          standardBrushPreviewIdleP95Ms: compareBeforeAfter(
            "standardBrushPreviewIdleP95Ms",
            b.standardBrushPreviewIdleP95Ms,
            base.standard.strokesIdle.previewLatencyMs.p95,
            "ms",
          ),
          standardBrushPreviewConcurrentP95Ms: compareBeforeAfter(
            "standardBrushPreviewConcurrentP95Ms",
            b.standardBrushPreviewConcurrentP95Ms,
            base.standard.strokesConcurrentReconstruct.previewLatencyMs.p95,
            "ms",
          ),
          basicStrokeReceiptP95Ms: compareBeforeAfter(
            "basicStrokeReceiptP95Ms",
            b.basicStrokeReceiptP95Ms,
            base.basic.strokesIdle.receiptLatencyMs.p95,
            "ms",
          ),
          standardStrokeReceiptIdleP95Ms: compareBeforeAfter(
            "standardStrokeReceiptIdleP95Ms",
            b.standardStrokeReceiptIdleP95Ms,
            base.standard.strokesIdle.receiptLatencyMs.p95,
            "ms",
          ),
          standardStrokeReceiptConcurrentP95Ms: compareBeforeAfter(
            "standardStrokeReceiptConcurrentP95Ms",
            b.standardStrokeReceiptConcurrentP95Ms,
            base.standard.strokesConcurrentReconstruct.receiptLatencyMs.p95,
            "ms",
          ),
          standardImportDurationMs: compareBeforeAfter(
            "standardImportDurationMs",
            b.standardImportDurationMs,
            rawTrace.datasets?.standard?.importDurationMs ?? null,
            "ms",
          ),
        },
      }
    : null

  return {
    schemaVersion: MS60_SCHEMA_VERSION,
    ticket: "MS-60",
    taskId: "PERF-03",
    recordingActive: Boolean(rawTrace.recordingActive),
    environment: rawTrace.environment ?? {},
    datasets: rawTrace.datasets ?? {},
    trajectories: rawTrace.trajectories ?? {},
    basic: base.basic,
    standard: base.standard,
    stress,
    reconstruct: base.reconstruct,
    budgetBreakdown: base.budgetBreakdown,
    pressureControls,
    dualHostConcurrency,
    studySwitch20Rounds: base.studySwitch20Rounds,
    targets: PLAN_16_3_TARGETS,
    targetComparison: base.targetComparison,
    ms30Comparison,
  }
}

export function verifyMs60SummaryMatchesRawTrace(rawTrace, summary) {
  const recomputed = aggregateMs60RawTrace(rawTrace)
  const expectedJson = JSON.stringify(recomputed)
  const actualJson = JSON.stringify(summary)
  return {
    matches: expectedJson === actualJson,
    recomputed,
  }
}
