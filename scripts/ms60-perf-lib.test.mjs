import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  PLAN_16_3_TARGETS,
  aggregateMs60RawTrace,
  scanForLocalPathsOrSecrets,
  verifyMs60SummaryMatchesRawTrace,
} from "./ms60-perf-lib.mjs"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

test("aggregateMs60RawTrace recomputes 3 tiers, 4 pressure controls, dual-host, and MS-30 deltas", () => {
  const mockTrace = {
    schemaVersion: 1,
    ticket: "MS-60",
    taskId: "PERF-03",
    recordingActive: false,
    environment: { osPlatform: "win32", logicalCores: 20 },
    datasets: {
      basic: { syntheticData: true, dimensionsXYZ: [512, 512, 300], segmentCount: 5, visibleSegmentCount: 5 },
      standard: { syntheticData: true, dimensionsXYZ: [512, 512, 600], segmentCount: 20, visibleSegmentCount: 10, importDurationMs: 6200 },
      stress: { syntheticData: true, dimensionsXYZ: [512, 512, 1000], segmentCount: 104, visibleSegmentCount: 10 },
    },
    ms30Baseline: {
      capturedAt: "2026-12-16T00:00:00.000Z",
      commitSha: "6240515",
      basicColdFirstFrameP95Ms: 173.23,
      standardColdFirstFrameP95Ms: 174.61,
      basicScrollIdleFrameP95Ms: 200.1,
      standardScrollIdleFrameP95Ms: 592.6,
      standardScrollConcurrentFrameP95Ms: 593.77,
      basicBrushPreviewP95Ms: 105.87,
      standardBrushPreviewIdleP95Ms: 89.39,
      standardBrushPreviewConcurrentP95Ms: 88.12,
      basicStrokeReceiptP95Ms: 9666.93,
      standardStrokeReceiptIdleP95Ms: 36252.17,
      standardStrokeReceiptConcurrentP95Ms: 22585.4,
      standardImportDurationMs: 62898.13,
    },
    basic: {
      startupCold: {
        cacheState: "cold-app-cache",
        osPageCacheState: "retained-unprivileged",
        runs: Array.from({ length: 20 }, (_, i) => ({
          runIndex: i + 1,
          firstFrameMs: 120 + i,
          mprReadyMs: 1500 + i * 10,
          totalPageLoadMs: 1600 + i * 10,
        })),
      },
      startupWarm: {
        cacheState: "warm-app-cache",
        osPageCacheState: "warm",
        runs: Array.from({ length: 20 }, (_, i) => ({
          runIndex: i + 1,
          firstFrameMs: 35 + i,
          mprReadyMs: 1100 + i * 5,
          totalPageLoadMs: 1150 + i * 5,
        })),
      },
      scrollRotateIdle: {
        rounds: [1, 2, 3].map((roundIndex) => ({
          roundIndex,
          durationMs: 30_000,
          frameDeltasMs: [16.6, 16.7, 18.0, 22.0, 25.0],
          frameWorkMs: [3.2, 4.1, 5.0, 6.2, 7.5],
          sliceFetchLatenciesMs: [18.0, 22.0],
          maxInFlightFetches: 2,
          abortedFetches: 0,
          surfaceOrbitRenderCount: 5,
          backgroundJobsCompletedDuringRound: 0,
        })),
      },
      strokesIdle: {
        strokes: Array.from({ length: 100 }, (_, i) => ({
          index: i + 1,
          ok: true,
          conflict: false,
          previewLatencyMs: 16.5 + (i % 4),
          receiptLatencyMs: 6200 + i * 10,
          serverCommitExecMs: 780,
          unconfirmedAtEnqueue: 8,
          addedVoxels: 35,
          removedVoxels: 0,
        })),
        backpressurePauseCount: 92,
        totalBacklogWaitMs: 65000,
        totalElapsedMs: 78000,
        verifiedDraftEditCount: 100,
        finalDraftHeadRevision: 101,
      },
    },
    standard: {
      startupCold: {
        cacheState: "cold-app-cache",
        osPageCacheState: "retained-unprivileged",
        runs: Array.from({ length: 20 }, (_, i) => ({
          runIndex: i + 1,
          firstFrameMs: 130 + i,
          mprReadyMs: 4200 + i * 20,
          totalPageLoadMs: 4400 + i * 20,
        })),
      },
      startupWarm: {
        cacheState: "warm-app-cache",
        osPageCacheState: "warm",
        runs: Array.from({ length: 20 }, (_, i) => ({
          runIndex: i + 1,
          firstFrameMs: 40 + i,
          mprReadyMs: 3600 + i * 10,
          totalPageLoadMs: 3700 + i * 10,
        })),
      },
      scrollRotateIdle: {
        rounds: [1, 2, 3].map((roundIndex) => ({
          roundIndex,
          durationMs: 30_000,
          frameDeltasMs: [16.7, 17.2, 20.0, 24.0, 28.0],
          frameWorkMs: [5.0, 6.0, 8.0, 9.0, 11.0],
          sliceFetchLatenciesMs: [20.0, 24.0],
          maxInFlightFetches: 2,
          abortedFetches: 0,
          surfaceOrbitRenderCount: 5,
          backgroundJobsCompletedDuringRound: 0,
        })),
      },
      scrollRotateConcurrentReconstruct: {
        rounds: [1, 2, 3].map((roundIndex) => ({
          roundIndex,
          durationMs: 30_000,
          frameDeltasMs: [16.8, 18.0, 21.0, 26.0, 31.0],
          frameWorkMs: [5.5, 6.8, 8.5, 10.0, 12.0],
          sliceFetchLatenciesMs: [21.0, 25.0],
          maxInFlightFetches: 2,
          abortedFetches: 0,
          surfaceOrbitRenderCount: 5,
          backgroundJobsCompletedDuringRound: 4,
        })),
      },
      strokesIdle: {
        strokes: Array.from({ length: 100 }, (_, i) => ({
          index: i + 1,
          ok: true,
          conflict: false,
          previewLatencyMs: 17.0 + (i % 5),
          receiptLatencyMs: 9500 + i * 20,
          serverCommitExecMs: 1200,
          unconfirmedAtEnqueue: 8,
          addedVoxels: 35,
          removedVoxels: 0,
        })),
        backpressurePauseCount: 92,
        totalBacklogWaitMs: 110000,
        totalElapsedMs: 125000,
        verifiedDraftEditCount: 100,
        finalDraftHeadRevision: 101,
      },
      strokesConcurrentReconstruct: {
        strokes: Array.from({ length: 100 }, (_, i) => ({
          index: i + 1,
          ok: true,
          conflict: false,
          previewLatencyMs: 17.2 + (i % 5),
          receiptLatencyMs: 9600 + i * 20,
          serverCommitExecMs: 1210,
          unconfirmedAtEnqueue: 8,
          addedVoxels: 35,
          removedVoxels: 0,
        })),
        backpressurePauseCount: 92,
        totalBacklogWaitMs: 112000,
        totalElapsedMs: 127000,
        verifiedDraftEditCount: 100,
        finalDraftHeadRevision: 101,
        backgroundJobsCompletedDuringStrokes: 10,
      },
    },
    stress: {
      startupCold: {
        cacheState: "cold-app-cache",
        runs: [{ runIndex: 1, firstFrameMs: 185, mprReadyMs: 11200, totalPageLoadMs: 11500 }],
      },
      segmentGroupRotations: [
        { groupId: "group-a", visibleCount: 10, applyLatencyMs: 12.5 },
        { groupId: "group-b", visibleCount: 16, applyLatencyMs: 18.2 },
        { groupId: "group-c", visibleCount: 16, applyLatencyMs: 15.8 },
        { groupId: "group-d", visibleCount: 20, applyLatencyMs: 21.4 },
      ],
      showAllObjects: {
        requestedVisibleCount: 104,
        actualVisibleCount: 104,
        renderLatencyMs: 86.4,
        contextLossCount: 0,
        crashed: false,
        degradationLevel: 0,
        renderStrategy: "shared-volume-mpr",
      },
      crossSliceJumps: [
        { targetZ: 0, actualZ: 0, jumpLatencyMs: 14.2, huVerified: true, zeroDroppedSlice: true },
        { targetZ: 500, actualZ: 500, jumpLatencyMs: 19.8, huVerified: true, zeroDroppedSlice: true },
        { targetZ: 999, actualZ: 999, jumpLatencyMs: 13.5, huVerified: true, zeroDroppedSlice: true },
        { targetZ: 250, actualZ: 250, jumpLatencyMs: 15.1, huVerified: true, zeroDroppedSlice: true },
      ],
      batchReconstruct: {
        jobs: [
          { segmentId: "seg-05-spleen", status: "succeeded", durationMs: 1950 },
          { segmentId: "seg-06-kidney-right", status: "succeeded", durationMs: 1420 },
          { segmentId: "seg-01-liver", status: "cancelled", durationMs: 320 },
        ],
        cancelToConfirmedMs: 320,
        staleStagingCount: 0,
        progressObservedCount: 4,
      },
      degradedLocalEdit: {
        degradationActiveDuringEdit: true,
        degradationLevel: 4,
        renderStrategy: "local-fullres-reslice",
        preEditDigestSha256: "aaaa1111",
        finalDigestSha256: "bbbb2222",
        zeroOutOfBoundsEdits: true,
        losslessReadbackVerified: true,
        strokes: [
          { index: 1, ok: true, conflict: false, previewLatencyMs: 16.8, receiptLatencyMs: 1120, serverCommitExecMs: 1100, unconfirmedAtEnqueue: 1, addedVoxels: 70, removedVoxels: 0 },
        ],
        backpressurePauseCount: 0,
        totalBacklogWaitMs: 0,
        totalElapsedMs: 1200,
        verifiedDraftEditCount: 1,
        finalDraftHeadRevision: 2,
      },
      zeroCrashes: true,
      zeroSilentDroppedSlices: true,
      zeroOutOfBoundsEdits: true,
    },
    pressureControls: {
      cacheEviction80Pct: {
        passed: true,
        watermarkHighRatio: 0.8,
        imageCacheBeforeBytes: 52_000_000,
        imageCacheAfterBytes: 12_000_000,
        evictedUnpinnedCount: 80,
        degradationLevelReached: 1,
        pinnedActiveSlicePreserved: true,
      },
      foregroundInteractiveReserve: {
        passed: true,
        configuredMaxWorkerBytes: 600_000_000,
        configuredReservedInteractiveBytes: 512_000_000,
        availableHeavyBytes: 88_000_000,
        heavyRejectedWithLimitExceeded: true,
        heavyErrorCode: "LIMIT_EXCEEDED",
        heavyErrorReason: "RESOURCE_BUDGET_EXCEEDED",
        foregroundSliceReadSucceededDuringPressure: true,
        foregroundSliceReadLatencyMs: 18.4,
      },
      systemFreeMemory2GiBWatermark: {
        passed: true,
        watermarkBytes: PLAN_16_3_TARGETS.systemFreeMemoryFloorBytes,
        simulatedFreeMemoryBytes: 1_073_741_824,
        actualHostFreeMemoryBytes: 12_000_000_000,
        prefetchPausedWhenBelowFloor: true,
        heavyJobRejectedBelowFloor: true,
        heavyErrorCode: "LIMIT_EXCEEDED",
        heavyErrorReason: "SYSTEM_FREE_MEMORY_LOW",
        foregroundReadSucceededBelowFloor: true,
        recoveredAboveFloor: true,
      },
      vramFallbackDegradation: {
        passed: true,
        degradedLevel: 4,
        degradedRenderStrategy: "local-fullres-reslice",
        degradedPreviewMeshLod: "disabled",
        gpuBytesBeforeDegradation: 525_000_000,
        gpuBytesDuringDegradation: 2_600_000,
        degradationReasons: ["FALLBACK_LOCAL_FULLRES_RESLICE"],
        uiDegradationBannerVisible: true,
        maxLpsDeltaMm: 0,
        huDelta: 0,
        recoveredRenderStrategy: "shared-volume-mpr",
        recoveredDegradationLevel: 0,
      },
    },
    dualHostConcurrency: {
      passed: true,
      sharedCoreServiceId: "svc-ms60-shared",
      sharedJobId: "job-ms60-1",
      host1Kind: "minimal-host-browser",
      host2Kind: "python-sdk-notebook",
      host1ActorId: "ms60-browser-host",
      host2ActorId: "ms60-notebook-reader",
      activeLeaseCountDuringDualAttach: 2,
      activeLeaseCountAfterHost2Exit: 1,
      host2ReadSameJobOk: true,
      host2ReadVolumeAndNumpyRoiOk: true,
      host2NumpyRoiShape: [1, 64, 64],
      host2NumpyRoiForegroundVoxels: 1480,
      host2NumpyRoiSha256: "cccc3333",
      host2CrossProjectDenied403: true,
      host2UnauthorizedWriteDenied403: true,
      host1UnaffectedDuringHost2Errors: true,
      host2WorkingSetBytesWhileActive: 48_000_000,
      host2PidAliveAfterExit: false,
      host1ContinuedAfterHost2Exit: true,
      host1PostExitScrollLatencyMs: 16.8,
    },
    reconstructJobs: {
      basicBaseline: [{ status: "succeeded", durationMs: 2500, vertexCount: 122000, triangleCount: 244000, sourceMaskVoxelCount: 2094097, interactiveWorkerPid: 101, backgroundWorkerPid: 202 }],
      standardBaseline: [{ status: "succeeded", durationMs: 2600, vertexCount: 195000, triangleCount: 390000, sourceMaskVoxelCount: 2923181, interactiveWorkerPid: 101, backgroundWorkerPid: 202 }],
      standardConcurrent: [{ status: "succeeded", durationMs: 3900, vertexCount: 195000, triangleCount: 390000, sourceMaskVoxelCount: 2923181, interactiveWorkerPid: 101, backgroundWorkerPid: 202 }],
      cancelProbe: { cancelToConfirmedMs: 310, staleStagingCount: 0, finalStatus: "cancelled" },
    },
    resourceSamples: [
      {
        label: "stress-1000x104-peak",
        coreDerivedCacheBytes: 0,
        coreStagingDiskBytes: 8_000_000,
        backgroundMmapVolumeBytes: 524_288_000,
        surfaceGpuBytes: 12_000_000,
        viewer: {
          imageCacheBytes: 524_288_000,
          sharedVolumeBytes: 524_288_000,
          maskBufferBytes: 42_000_000,
          stagingArrayBytes: 4_000_000,
          cpuTotalBytes: 1_094_576_000,
          gpuTextureBytes: 526_000_000,
          previewMeshBytes: 8_000_000,
          jsHeapUsedBytes: 760_000_000,
          contextLossCount: 0,
        },
        os: {
          nodeRssBytes: 450_000_000,
          interactiveWorkerWorkingSetBytes: 120_000_000,
          backgroundWorkerWorkingSetBytes: 340_000_000,
          backgroundWorkerPrivateBytes: 620_000_000,
          chromiumTreeWorkingSetBytes: 2_100_000_000,
          chromiumTreePrivateBytes: 2_150_000_000,
          systemFreeMemoryBytes: 11_000_000_000,
        },
      },
    ],
    studySwitch20Rounds: {
      studyALabel: "basic-300x5",
      studyBLabel: "standard-600x20",
      finalUnmountZeroVerified: true,
      rounds: Array.from({ length: 20 }, (_, i) => ({
        roundIndex: i + 1,
        viewer: {
          cpuTotalBytes: 650_000_000,
          jsHeapUsedBytes: 640_000_000 + (i % 3) * 1_000_000,
          gpuTextureBytes: 315_000_000,
        },
        os: {
          chromiumTreeWorkingSetBytes: 2_000_000_000 + (i % 4) * 5_000_000,
          nodeRssBytes: 500_000_000,
          interactiveWorkerWorkingSetBytes: 60_000_000,
        },
      })),
    },
  }

  const summary = aggregateMs60RawTrace(mockTrace)
  assert.equal(summary.ticket, "MS-60")
  assert.equal(summary.taskId, "PERF-03")
  assert.equal(summary.targetComparison.standardScrollIdleFrameP95Ms.status, "PASS")
  assert.equal(summary.targetComparison.standardBrushPreviewIdleP95Ms.status, "PASS")
  assert.equal(summary.targetComparison.standardStrokeReceiptIdleP95Ms.status, "EXCEEDS_TARGET")
  assert.equal(summary.stress.showAllObjects.actualVisibleCount, 104)
  assert.equal(summary.stress.crossSliceJumps.allSlicesExactVerified, true)
  assert.equal(summary.stress.degradedLocalEdit.digestChangedAfterEdit, true)
  assert.equal(summary.pressureControls.allFourPassed, true)
  assert.equal(summary.dualHostConcurrency.passed, true)
  assert.equal(summary.dualHostConcurrency.activeLeaseCountDuringDualAttach, 2)
  assert.equal(summary.dualHostConcurrency.activeLeaseCountAfterHost2Exit, 1)
  assert.ok(summary.ms30Comparison.metrics.standardScrollIdleFrameP95Ms.speedupFactor > 10)
  assert.ok(summary.ms30Comparison.metrics.standardImportDurationMs.speedupFactor > 5)

  const check = verifyMs60SummaryMatchesRawTrace(mockTrace, summary)
  assert.equal(check.matches, true)
  assert.equal(scanForLocalPathsOrSecrets(summary, ["testuser"]).clean, true)
})

test("scanForLocalPathsOrSecrets rejects synthetic local path and testuser leaks", () => {
  assert.equal(
    scanForLocalPathsOrSecrets({ path: "C:\\Users\\testuser\\trace.json" }, ["testuser"]).clean,
    false,
  )
  assert.equal(
    scanForLocalPathsOrSecrets({ path: "/home/testuser/work" }, ["testuser"]).clean,
    false,
  )
  assert.equal(
    scanForLocalPathsOrSecrets({ token: "ms_cli_abcdefghijklmnop" }).clean,
    false,
  )
})

test("committed MS-60 raw trace and summary (when present) recompute identically with zero path leaks", () => {
  const tracePath = resolve(REPO_ROOT, "benchmarks", "results", "ms60-perf-trace.json")
  const summaryPath = resolve(REPO_ROOT, "benchmarks", "results", "ms60-perf-summary.json")
  if (!existsSync(tracePath) || !existsSync(summaryPath)) {
    return
  }
  const trace = JSON.parse(readFileSync(tracePath, "utf8"))
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"))
  const check = verifyMs60SummaryMatchesRawTrace(trace, summary)
  assert.equal(
    check.matches,
    true,
    "Committed ms60-perf-summary.json does not match recomputed ms60-perf-trace.json!",
  )
  assert.equal(scanForLocalPathsOrSecrets(trace).clean, true, "Path/secret leak in MS-60 trace!")
  assert.equal(scanForLocalPathsOrSecrets(summary).clean, true, "Path/secret leak in MS-60 summary!")
  assert.equal(summary.recordingActive, false, "Committed MS-60 trace must have recordingActive=false!")
  assert.ok(summary.basic.startupCold.runCount >= 20, "Basic cold startup requires >=20 runs")
  assert.ok(summary.basic.startupWarm.runCount >= 20, "Basic warm startup requires >=20 runs")
  assert.ok(summary.standard.startupCold.runCount >= 20, "Standard cold startup requires >=20 runs")
  assert.ok(summary.standard.startupWarm.runCount >= 20, "Standard warm startup requires >=20 runs")
  assert.equal(summary.basic.scrollRotateIdle.roundCount, 3)
  assert.equal(summary.standard.scrollRotateIdle.roundCount, 3)
  assert.equal(summary.standard.scrollRotateConcurrentReconstruct.roundCount, 3)
  assert.equal(summary.basic.strokesIdle.strokeCount, 100)
  assert.equal(summary.standard.strokesIdle.strokeCount, 100)
  assert.equal(summary.standard.strokesConcurrentReconstruct.strokeCount, 100)
  assert.ok(summary.stress.showAllObjects.actualVisibleCount >= 100)
  assert.equal(summary.stress.crossSliceJumps.allSlicesExactVerified, true)
  assert.equal(summary.stress.degradedLocalEdit.digestChangedAfterEdit, true)
  assert.equal(summary.stress.zeroCrashes, true)
  assert.equal(summary.stress.zeroSilentDroppedSlices, true)
  assert.equal(summary.stress.zeroOutOfBoundsEdits, true)
  assert.equal(summary.pressureControls.allFourPassed, true)
  assert.equal(summary.dualHostConcurrency.passed, true)
  assert.equal(summary.studySwitch20Rounds.roundCount, 20)
})
