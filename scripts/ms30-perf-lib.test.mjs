import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  PLAN_16_3_TARGETS,
  aggregateRawTrace,
  computeQuantile,
  evaluateStudySwitchLeak,
  generateStrokeTrajectory64x64,
  scanForLocalPathsOrSecrets,
  summarizeSeries,
  verifySummaryMatchesRawTrace,
} from "./ms30-perf-lib.mjs"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

test("computeQuantile and summarizeSeries match exact linear interpolation", () => {
  const sample = [10, 40, 20, 50, 30]
  assert.equal(computeQuantile(sample, 0.5), 30)
  assert.equal(computeQuantile(sample, 0.95), 48)
  const summary = summarizeSeries(sample)
  assert.equal(summary.count, 5)
  assert.equal(summary.min, 10)
  assert.equal(summary.p50, 30)
  assert.equal(summary.p95, 48)
  assert.equal(summary.max, 50)
  assert.equal(summary.mean, 30)
  assert.equal(computeQuantile([], 0.5), null)
})

test("generateStrokeTrajectory64x64 produces 100 deterministic strokes strictly inside 64x64 ROI", () => {
  const t1 = generateStrokeTrajectory64x64({ originX: 200, originY: 200, count: 100 })
  const t2 = generateStrokeTrajectory64x64({ originX: 200, originY: 200, count: 100 })

  assert.equal(t1.strokes.length, 100)
  assert.equal(t1.canonicalDigestSha256, t2.canonicalDigestSha256)
  let brushCount = 0
  let eraseCount = 0
  for (const s of t1.strokes) {
    if (s.tool === "brush") brushCount += 1
    if (s.tool === "erase") eraseCount += 1
    assert.ok(s.pointsPixel.length >= 2)
    for (const [x, y] of s.pointsPixel) {
      assert.ok(x >= 200 && x <= 263, `x=${x} out of 64x64 ROI`)
      assert.ok(y >= 200 && y <= 263, `y=${y} out of 64x64 ROI`)
    }
  }
  assert.equal(brushCount, 50)
  assert.equal(eraseCount, 50)
})

test("evaluateStudySwitchLeak passes at <=10% growth and flags >10% growth", () => {
  const steadyRounds = Array.from({ length: 20 }, (_, idx) => ({
    roundIndex: idx + 1,
    mem: 100_000_000 + (idx >= 15 ? 8_000_000 : 0), // +8.0%
  }))
  const passEval = evaluateStudySwitchLeak(steadyRounds, (r) => r.mem)
  assert.equal(passEval.status, "PASS")
  assert.equal(passEval.growthPct, 8)

  const leakingRounds = Array.from({ length: 20 }, (_, idx) => ({
    roundIndex: idx + 1,
    mem: 100_000_000 + idx * 2_000_000, // first 5 median 104M, last 5 median 134M -> +28.846%
  }))
  const failEval = evaluateStudySwitchLeak(leakingRounds, (r) => r.mem)
  assert.equal(failEval.status, "EXCEEDS_TARGET")
  assert.ok(failEval.growthPct > 10)
})

test("aggregateRawTrace honestly reports target deltas and passes round-trip verification", () => {
  const mockTrace = {
    schemaVersion: 1,
    recordingActive: false,
    environment: { osPlatform: "win32", cpuCores: 20 },
    datasets: {
      basic: { syntheticData: true, dimensionsXYZ: [512, 512, 300], segmentCount: 5 },
      standard: { syntheticData: true, dimensionsXYZ: [512, 512, 600], segmentCount: 20, visibleSegmentCount: 10 },
    },
    trajectories: { strokeDigest: "abc" },
    basic: {
      startupCold: {
        cacheState: "cold-app-cache",
        osPageCacheState: "retained-unprivileged",
        runs: Array.from({ length: 20 }, (_, i) => ({
          runIndex: i + 1,
          firstFrameMs: 120 + i * 2,
          mprReadyMs: 900 + i * 10,
          totalPageLoadMs: 1100 + i * 10,
        })),
      },
      startupWarm: {
        cacheState: "warm-app-cache",
        osPageCacheState: "warm",
        runs: Array.from({ length: 20 }, (_, i) => ({
          runIndex: i + 1,
          firstFrameMs: 40 + i,
          mprReadyMs: 500 + i * 5,
          totalPageLoadMs: 550 + i * 5,
        })),
      },
      scrollRotateIdle: {
        rounds: [1, 2, 3].map((roundIndex) => ({
          roundIndex,
          durationMs: 30_000,
          frameDeltasMs: [16.5, 16.7, 16.8, 22.0, 41.0],
          frameWorkMs: [5.0, 6.0, 5.5, 8.0, 12.0],
          sliceFetchLatenciesMs: [8.0, 9.5, 11.0],
          maxInFlightFetches: 2,
          abortedFetches: 1,
          surfaceOrbitRenderCount: 5,
          backgroundJobsCompletedDuringRound: 0,
        })),
      },
      strokesIdle: {
        strokes: Array.from({ length: 100 }, (_, i) => ({
          index: i + 1,
          ok: true,
          conflict: false,
          previewLatencyMs: 3.5 + (i % 5),
          receiptLatencyMs: 45 + (i % 20),
          unconfirmedAtEnqueue: 1,
          addedVoxels: 20,
          removedVoxels: 0,
        })),
        backpressurePauseCount: 0,
        totalBacklogWaitMs: 0,
        totalElapsedMs: 6000,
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
          firstFrameMs: 150 + i * 3,
          mprReadyMs: 1800 + i * 20,
          totalPageLoadMs: 2100 + i * 20,
        })),
      },
      startupWarm: {
        cacheState: "warm-app-cache",
        osPageCacheState: "warm",
        runs: Array.from({ length: 20 }, (_, i) => ({
          runIndex: i + 1,
          firstFrameMs: 55 + i,
          mprReadyMs: 1100 + i * 10,
          totalPageLoadMs: 1200 + i * 10,
        })),
      },
      scrollRotateIdle: {
        rounds: [1, 2, 3].map((roundIndex) => ({
          roundIndex,
          durationMs: 30_000,
          frameDeltasMs: [16.6, 17.0, 18.0, 20.0, 28.0],
          frameWorkMs: [7.0, 8.0, 9.0, 10.0, 12.0],
          sliceFetchLatenciesMs: [10.0, 12.0],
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
          frameDeltasMs: [16.7, 18.0, 24.0, 38.0, 44.0], // p95 > 33 -> EXCEEDS_TARGET honestly
          frameWorkMs: [8.0, 10.0, 14.0, 18.0, 22.0],
          sliceFetchLatenciesMs: [15.0, 28.0],
          maxInFlightFetches: 3,
          abortedFetches: 1,
          surfaceOrbitRenderCount: 5,
          backgroundJobsCompletedDuringRound: 2,
        })),
      },
      strokesIdle: {
        strokes: Array.from({ length: 100 }, (_, i) => ({
          index: i + 1,
          ok: true,
          conflict: false,
          previewLatencyMs: 4 + (i % 4),
          receiptLatencyMs: 60 + (i % 30),
          unconfirmedAtEnqueue: 1,
          addedVoxels: 18,
          removedVoxels: 0,
        })),
        backpressurePauseCount: 0,
        totalBacklogWaitMs: 0,
        totalElapsedMs: 7500,
        verifiedDraftEditCount: 100,
        finalDraftHeadRevision: 101,
      },
      strokesConcurrentReconstruct: {
        strokes: Array.from({ length: 100 }, (_, i) => ({
          index: i + 1,
          ok: true,
          conflict: false,
          previewLatencyMs: 5 + (i % 5),
          receiptLatencyMs: 90 + (i % 40),
          unconfirmedAtEnqueue: 2,
          addedVoxels: 18,
          removedVoxels: 0,
        })),
        backpressurePauseCount: 1,
        totalBacklogWaitMs: 42,
        totalElapsedMs: 11200,
        verifiedDraftEditCount: 100,
        finalDraftHeadRevision: 101,
        backgroundJobsCompletedDuringStrokes: 2,
      },
    },
    reconstructJobs: {
      basicBaseline: [{ status: "succeeded", durationMs: 2500, vertexCount: 100000, triangleCount: 200000, sourceMaskVoxelCount: 1000000, interactiveWorkerPid: 101, backgroundWorkerPid: 202 }],
      standardBaseline: [{ status: "succeeded", durationMs: 4200, vertexCount: 220000, triangleCount: 440000, sourceMaskVoxelCount: 2000000, interactiveWorkerPid: 101, backgroundWorkerPid: 202 }],
      standardConcurrent: [{ status: "succeeded", durationMs: 4600, vertexCount: 220000, triangleCount: 440000, sourceMaskVoxelCount: 2000000, interactiveWorkerPid: 101, backgroundWorkerPid: 202 }],
      cancelProbe: { cancelToConfirmedMs: 280, staleStagingCount: 0, publishedMeshCountAfterCancel: 0 },
    },
    resourceSamples: [
      {
        label: "standard-concurrent-peak",
        coreDerivedCacheBytes: 12_000_000,
        coreStagingDiskBytes: 4_000_000,
        backgroundMmapVolumeBytes: 314_572_800,
        surfaceGpuBytes: 15_000_000,
        viewer: {
          imageCacheBytes: 314_572_800,
          sharedVolumeBytes: 314_572_800,
          maskBufferBytes: 32_000_000,
          stagingArrayBytes: 1_048_576,
          cpuTotalBytes: 661_194_752,
          gpuTextureBytes: 629_145_600,
          previewMeshBytes: 8_000_000,
          jsHeapUsedBytes: 95_000_000,
          contextLossCount: 0,
        },
        os: {
          nodeRssBytes: 210_000_000,
          interactiveWorkerWorkingSetBytes: 65_000_000,
          backgroundWorkerWorkingSetBytes: 260_000_000,
          backgroundWorkerPrivateBytes: 220_000_000,
          chromiumTreeWorkingSetBytes: 1_100_000_000,
          chromiumTreePrivateBytes: 980_000_000,
          systemFreeMemoryBytes: 14_000_000_000,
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
          jsHeapUsedBytes: 85_000_000 + (i % 3) * 1_000_000,
          gpuTextureBytes: 629_145_600,
        },
        os: {
          chromiumTreeWorkingSetBytes: 950_000_000 + (i % 4) * 5_000_000,
          nodeRssBytes: 200_000_000,
          interactiveWorkerWorkingSetBytes: 60_000_000,
        },
      })),
    },
  }

  const summary = aggregateRawTrace(mockTrace)
  assert.equal(summary.targetComparison.basicColdFirstFrameP95Ms.status, "PASS")
  assert.equal(
    summary.targetComparison.standardScrollConcurrentFrameP95Ms.status,
    "EXCEEDS_TARGET",
  )
  assert.equal(
    summary.targetComparison.standardScrollConcurrentFrameP95Ms.target,
    PLAN_16_3_TARGETS.scrollRotateFrameP95Ms,
  )
  assert.equal(summary.studySwitch20Rounds.viewerCpuTotalGrowth.status, "PASS")
  assert.equal(summary.budgetBreakdown.realOsProcessPeaks.peakCoreAndWorkersCombinedBytes, 535_000_000)

  const roundTrip = verifySummaryMatchesRawTrace(mockTrace, summary)
  assert.equal(roundTrip.matches, true)
})

test("scanForLocalPathsOrSecrets catches Windows paths, POSIX paths, and tokens", () => {
  assert.equal(scanForLocalPathsOrSecrets({ ok: true, msg: "clean" }).clean, true)
  assert.equal(
    scanForLocalPathsOrSecrets({ bad: "D:\\Projects\\secret\\file.dcm" }).clean,
    false,
  )
  assert.equal(
    scanForLocalPathsOrSecrets({ bad: "/Users/alice/workspace" }).clean,
    false,
  )
  assert.equal(
    scanForLocalPathsOrSecrets({ bad: "Bearer eyJhbGciOiJIUzI1NiJ9" }).clean,
    false,
  )
  assert.equal(
    scanForLocalPathsOrSecrets({ bad: "owned by testuser" }, ["testuser"]).clean,
    false,
  )
})

test("committed MS-30 raw trace and summary (when present) recompute identically with zero path leaks", () => {
  const tracePath = resolve(REPO_ROOT, "benchmarks", "results", "ms30-perf-trace.json")
  const summaryPath = resolve(REPO_ROOT, "benchmarks", "results", "ms30-perf-summary.json")
  if (!existsSync(tracePath) || !existsSync(summaryPath)) {
    return
  }
  const trace = JSON.parse(readFileSync(tracePath, "utf8"))
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"))
  const check = verifySummaryMatchesRawTrace(trace, summary)
  assert.equal(check.matches, true, "Committed ms30-perf-summary.json does not match recomputed ms30-perf-trace.json!")
  assert.equal(scanForLocalPathsOrSecrets(trace).clean, true, "Path/secret leak in committed trace!")
  assert.equal(scanForLocalPathsOrSecrets(summary).clean, true, "Path/secret leak in committed summary!")
  assert.equal(summary.recordingActive, false, "Committed benchmark trace must run with recordingActive=false!")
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
  assert.equal(summary.studySwitch20Rounds.roundCount, 20)
})
