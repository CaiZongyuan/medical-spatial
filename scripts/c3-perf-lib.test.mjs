import assert from "node:assert/strict"
import test from "node:test"
import {
  C3_PERF_TARGETS,
  evaluateC3BenchReport,
  evaluatePostDisposeResources,
  scanForLocalPathsOrSecrets,
} from "./c3-perf-lib.mjs"

function makePassingRaw() {
  const coldRuns = Array.from({ length: 20 }, (_, i) => ({
    runIndex: i + 1,
    firstFrameMs: 120 + (i % 5) * 15,
    mprReadyMs: 320 + (i % 5) * 20,
    huVerified: true,
  }))
  const warmRuns = Array.from({ length: 20 }, (_, i) => ({
    runIndex: i + 1,
    firstFrameMs: 35 + (i % 4) * 5,
    mprReadyMs: 110 + (i % 4) * 10,
    huVerified: true,
  }))
  const interactionFrames = Array.from({ length: 60 }, (_, i) => ({
    step: i + 1,
    frameMs: 4 + (i % 6) * 2,
    sliceVerified: true,
  }))
  const studySwitchCycles = Array.from({ length: 20 }, (_, i) => ({
    cycle: i + 1,
    cpuTotalBytes: 10_000_000 + (i % 2) * 250_000,
    jsHeapUsedBytes: 50_000_000 + (i % 3) * 500_000,
    huVerified: true,
  }))
  const discoveryProbes = Array.from({ length: 20 }, (_, i) => ({
    probe: i + 1,
    latencyMs: 3 + (i % 4),
  }))

  return {
    scope: { engine: "chromium-host-example", workload: "unit-test" },
    benchmarkWorkload: {
      source: "synthetic-256x256x64-crlm-5seg",
      studyADimsXYZ: [256, 256, 64],
      studyBDimsXYZ: [256, 256, 48],
      voxelCountA: 256 * 256 * 64,
      voxelCountB: 256 * 256 * 48,
    },
    phases: {
      serviceStartupMs: 450,
      downloadPhaseMs: null,
      cachedOffline: true,
      packVerifyMs: 120,
      packKind: "synthetic-crlm-5seg-offline",
      volumeImportMs: 300,
      segImportMs: 220,
      surface3dReadyMs: 900,
      surface3dReconstructJobMs: 820,
      surface3dRenderMs: 80,
      surface3dWebgl2Active: true,
      surface3dRenderCount: 2,
      surface3dGpuBytes: 49152,
      surface3dTriangleCount: 1024,
      surface3dVertexCount: 514,
    },
    headlessCore: {
      coldStartMs: 450,
      coreProcessRssBytes: 64 * 1024 * 1024,
      workerProcessRssBytes: 32 * 1024 * 1024,
      idleRssBytes: 96 * 1024 * 1024,
      progressiveDiscoveryBytes: 2400,
      progressiveDiscoveryOperationCount: 42,
      progressiveSummaryBytes: 4100,
      fullCatalogBytes: 1_140_000,
      observationBundleBytes: 18500,
      observationBundleLatencyMs: 95,
      imageSliceBytes: 131072,
      imageSliceLatencyMs: 18,
    },
    coldRuns,
    warmRuns,
    interactionFrames,
    studySwitchCycles,
    discoveryProbes,
    postDispose: {
      activeListenerCount: 0,
      cachedVolumeCount: 0,
      cornerstoneCachedVolumeCount: 0,
      activeToolGroupCount: 0,
      activeToolAnnotationCount: 0,
      sharedVolumeBytes: 0,
      imageCacheBytes: 0,
      totalCpuBufferBytes: 0,
    },
  }
}

test("evaluateC3BenchReport passes when all >=20-iteration metrics and post-dispose invariants meet targets", () => {
  const report = evaluateC3BenchReport(makePassingRaw())
  assert.equal(report.ok, true)
  assert.equal(report.thresholds.coldFirstFrameP95.status, "PASS")
  assert.equal(report.thresholds.continuousInteractionP95.status, "PASS")
  assert.equal(report.thresholds.progressiveDiscoveryBytes.status, "PASS")
  assert.equal(report.thresholds.studySwitchCpuDrift.status, "PASS")
  assert.equal(report.thresholds.studySwitchHeapDrift.status, "PASS")
  assert.equal(report.thresholds.postDisposeAllZero.status, "PASS")
  const leakScan = scanForLocalPathsOrSecrets(report)
  assert.equal(leakScan.clean, true)
  assert.deepEqual(leakScan.findings, [])
})

test("evaluateC3BenchReport fails closed on <20 iterations, slow p95, >10% memory drift, >6KB discovery, or non-zero post-dispose leaks", () => {
  // 1. Fewer than 20 cold runs
  const shortCold = makePassingRaw()
  shortCold.coldRuns = shortCold.coldRuns.slice(0, 10)
  assert.equal(evaluateC3BenchReport(shortCold).ok, false)

  // 2. Cold firstFrame p95 > 3000 ms
  const slowCold = makePassingRaw()
  slowCold.coldRuns[19].firstFrameMs = 3500
  slowCold.coldRuns[18].firstFrameMs = 3400
  const slowColdRep = evaluateC3BenchReport(slowCold)
  assert.equal(slowColdRep.ok, false)
  assert.equal(slowColdRep.thresholds.coldFirstFrameP95.status, "EXCEEDS_TARGET")

  // 3. Continuous interaction p95 > 33 ms
  const slowInt = makePassingRaw()
  for (let i = 55; i < 60; i += 1) slowInt.interactionFrames[i].frameMs = 45
  const slowIntRep = evaluateC3BenchReport(slowInt)
  assert.equal(slowIntRep.ok, false)
  assert.equal(slowIntRep.thresholds.continuousInteractionP95.status, "EXCEEDS_TARGET")

  // 4. Study-switch steady memory drift > 10%
  const leakySwitch = makePassingRaw()
  leakySwitch.studySwitchCycles = leakySwitch.studySwitchCycles.map((c, idx) => ({
    ...c,
    cpuTotalBytes: 10_000_000 + idx * 500_000,
  }))
  const leakyRep = evaluateC3BenchReport(leakySwitch)
  assert.equal(leakyRep.ok, false)
  assert.equal(leakyRep.thresholds.studySwitchCpuDrift.status, "EXCEEDS_TARGET")

  // 5. Progressive discovery > 6144 bytes
  const bigDisc = makePassingRaw()
  bigDisc.headlessCore.progressiveDiscoveryBytes = C3_PERF_TARGETS.progressiveDiscoveryMaxBytes + 1
  const bigDiscRep = evaluateC3BenchReport(bigDisc)
  assert.equal(bigDiscRep.ok, false)
  assert.equal(bigDiscRep.thresholds.progressiveDiscoveryBytes.status, "EXCEEDS_TARGET")

  // 6. Missing JS heap samples (INSUFFICIENT_ROUNDS) MUST fail closed
  const missingHeap = makePassingRaw()
  missingHeap.studySwitchCycles = missingHeap.studySwitchCycles.map((c) => ({
    ...c,
    jsHeapUsedBytes: null,
  }))
  const missingHeapRep = evaluateC3BenchReport(missingHeap)
  assert.equal(missingHeapRep.ok, false)
  assert.equal(missingHeapRep.thresholds.studySwitchHeapDrift.status, "INSUFFICIENT_ROUNDS")

  // 7. Missing WebGL2 3D render or too few operations in discovery MUST fail closed
  const noWebgl = makePassingRaw()
  noWebgl.phases.surface3dWebgl2Active = false
  assert.equal(evaluateC3BenchReport(noWebgl).ok, false)

  const emptyDisc = makePassingRaw()
  emptyDisc.headlessCore.progressiveDiscoveryOperationCount = 0
  assert.equal(evaluateC3BenchReport(emptyDisc).ok, false)

  // 8. Post-dispose active toolGroup / listener / annotation leak
  const leaked = evaluatePostDisposeResources({
    activeListenerCount: 0,
    cachedVolumeCount: 0,
    cornerstoneCachedVolumeCount: 0,
    activeToolGroupCount: 1,
    activeToolAnnotationCount: 2,
    sharedVolumeBytes: 0,
    imageCacheBytes: 0,
    totalCpuBufferBytes: 0,
  })
  assert.equal(leaked.ok, false)
  assert.equal(leaked.leaks.length, 2)
})
