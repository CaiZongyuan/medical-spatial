import {
  compareTargetLowerIsBetter,
  computeQuantile,
  evaluateStudySwitchLeak,
  roundNum,
  scanForLocalPathsOrSecrets,
  summarizeSeries,
} from "./ms30-perf-lib.mjs"

export const C3_PERF_SCHEMA_VERSION = 1

export const C3_PERF_TARGETS = Object.freeze({
  minIterations: 20,
  coldFirstFrameP95Ms: 3000,
  continuousInteractionP95Ms: 33,
  studySwitchSteadyDriftMaxPct: 10,
  progressiveDiscoveryMaxBytes: 6144,
})

export function evaluatePostDisposeResources(snapshot) {
  const fields = [
    "activeListenerCount",
    "cachedVolumeCount",
    "cornerstoneCachedVolumeCount",
    "activeToolGroupCount",
    "activeToolAnnotationCount",
    "sharedVolumeBytes",
    "imageCacheBytes",
    "totalCpuBufferBytes",
  ]
  const leaks = []
  for (const field of fields) {
    const val = snapshot?.[field]
    if (typeof val !== "number" || !Number.isFinite(val) || val !== 0) {
      leaks.push({ field, actual: val ?? null, expected: 0 })
    }
  }
  return {
    ok: leaks.length === 0,
    snapshot: Object.fromEntries(fields.map((f) => [f, snapshot?.[f] ?? null])),
    leaks,
  }
}

export function evaluateC3BenchReport(raw) {
  const coldFirstFrame = summarizeSeries(
    (raw.coldRuns ?? []).map((r) => r.firstFrameMs),
  )
  const coldMprReady = summarizeSeries(
    (raw.coldRuns ?? []).map((r) => r.mprReadyMs),
  )
  const warmFirstFrame = summarizeSeries(
    (raw.warmRuns ?? []).map((r) => r.firstFrameMs),
  )
  const warmMprReady = summarizeSeries(
    (raw.warmRuns ?? []).map((r) => r.mprReadyMs),
  )
  const interactionFrame = summarizeSeries(
    (raw.interactionFrames ?? []).map((f) => f.frameMs),
  )
  const discoveryLatency = summarizeSeries(
    (raw.discoveryProbes ?? []).map((p) => p.latencyMs),
  )

  const cpuSwitchDrift = evaluateStudySwitchLeak(
    raw.studySwitchCycles ?? [],
    (c) => c.cpuTotalBytes,
    { windowSize: 5, maxGrowthPct: C3_PERF_TARGETS.studySwitchSteadyDriftMaxPct },
  )
  const heapSwitchDrift = evaluateStudySwitchLeak(
    raw.studySwitchCycles ?? [],
    (c) => c.jsHeapUsedBytes,
    { windowSize: 5, maxGrowthPct: C3_PERF_TARGETS.studySwitchSteadyDriftMaxPct },
  )
  const postDispose = evaluatePostDisposeResources(raw.postDispose ?? {})

  const coldTarget = compareTargetLowerIsBetter(
    coldFirstFrame.p95,
    C3_PERF_TARGETS.coldFirstFrameP95Ms,
    "ms",
  )
  const interactionTarget = compareTargetLowerIsBetter(
    interactionFrame.p95,
    C3_PERF_TARGETS.continuousInteractionP95Ms,
    "ms",
  )
  const discoveryBytes = raw.headlessCore?.progressiveDiscoveryBytes ?? null
  const discoveryTarget = compareTargetLowerIsBetter(
    discoveryBytes,
    C3_PERF_TARGETS.progressiveDiscoveryMaxBytes,
    "bytes",
  )

  const coldCountOk = (raw.coldRuns ?? []).length >= C3_PERF_TARGETS.minIterations
  const warmCountOk = (raw.warmRuns ?? []).length >= C3_PERF_TARGETS.minIterations
  const switchCountOk = (raw.studySwitchCycles ?? []).length >= C3_PERF_TARGETS.minIterations
  const allColdVerified =
    coldCountOk && (raw.coldRuns ?? []).every((r) => r.huVerified === true)
  const allWarmVerified =
    warmCountOk && (raw.warmRuns ?? []).every((r) => r.huVerified === true)
  const allInteractionVerified =
    (raw.interactionFrames ?? []).length >= C3_PERF_TARGETS.minIterations &&
    (raw.interactionFrames ?? []).every((f) => f.sliceVerified === true)
  const allSwitchVerified =
    switchCountOk && (raw.studySwitchCycles ?? []).every((c) => c.huVerified === true)

  const driftPassed =
    cpuSwitchDrift.status === "PASS" &&
    (heapSwitchDrift.status === "PASS" || heapSwitchDrift.status === "INSUFFICIENT_ROUNDS")

  const ok =
    coldCountOk &&
    warmCountOk &&
    switchCountOk &&
    allColdVerified &&
    allWarmVerified &&
    allInteractionVerified &&
    allSwitchVerified &&
    coldTarget.status === "PASS" &&
    interactionTarget.status === "PASS" &&
    discoveryTarget.status === "PASS" &&
    driftPassed &&
    postDispose.ok

  return {
    schemaVersion: C3_PERF_SCHEMA_VERSION,
    ticket: "C3",
    ok,
    scope: raw.scope ?? {},
    phaseBreakdown: {
      serviceStartupMs: roundNum(raw.phases?.serviceStartupMs, 2),
      packVerifyMs: roundNum(raw.phases?.packVerifyMs, 2),
      packKind: raw.phases?.packKind ?? "unknown",
      volumeImportMs: roundNum(raw.phases?.volumeImportMs, 2),
      segImportMs: roundNum(raw.phases?.segImportMs, 2),
      coldFirstFrameMs: coldFirstFrame,
      warmFirstFrameMs: warmFirstFrame,
      coldMprReadyMs: coldMprReady,
      warmMprReadyMs: warmMprReady,
      surface3dReadyMs: roundNum(raw.phases?.surface3dReadyMs, 2),
      surface3dReconstructJobMs: roundNum(raw.phases?.surface3dReconstructJobMs, 2),
      surface3dRenderMs: roundNum(raw.phases?.surface3dRenderMs, 2),
      surface3dTriangleCount: raw.phases?.surface3dTriangleCount ?? 0,
      surface3dVertexCount: raw.phases?.surface3dVertexCount ?? 0,
    },
    headlessCore: {
      coldStartMs: roundNum(raw.headlessCore?.coldStartMs, 2),
      idleRssBytes: raw.headlessCore?.idleRssBytes ?? null,
      idleRssMiB:
        typeof raw.headlessCore?.idleRssBytes === "number"
          ? roundNum(raw.headlessCore.idleRssBytes / (1024 * 1024), 2)
          : null,
      progressiveDiscoveryBytes: discoveryBytes,
      progressiveSummaryBytes: raw.headlessCore?.progressiveSummaryBytes ?? null,
      fullCatalogBytes: raw.headlessCore?.fullCatalogBytes ?? null,
      discoveryLatencyMs: discoveryLatency,
    },
    continuousInteraction: {
      frameCount: (raw.interactionFrames ?? []).length,
      allSlicesVerified: allInteractionVerified,
      frameMs: interactionFrame,
    },
    studySwitch20Cycles: {
      cycleCount: (raw.studySwitchCycles ?? []).length,
      allCyclesVerified: allSwitchVerified,
      cpuBufferDrift: cpuSwitchDrift,
      jsHeapDrift: heapSwitchDrift,
    },
    postDispose,
    thresholds: {
      coldFirstFrameP95: coldTarget,
      continuousInteractionP95: interactionTarget,
      progressiveDiscoveryBytes: discoveryTarget,
      studySwitchCpuDrift: {
        actual: cpuSwitchDrift.growthPct,
        target: C3_PERF_TARGETS.studySwitchSteadyDriftMaxPct,
        unit: "%",
        status: cpuSwitchDrift.status,
      },
      studySwitchHeapDrift: {
        actual: heapSwitchDrift.growthPct,
        target: C3_PERF_TARGETS.studySwitchSteadyDriftMaxPct,
        unit: "%",
        status: heapSwitchDrift.status,
      },
      postDisposeAllZero: {
        actual: postDispose.leaks.length,
        target: 0,
        unit: "leaks",
        status: postDispose.ok ? "PASS" : "FAIL",
      },
    },
  }
}

export { computeQuantile, roundNum, scanForLocalPathsOrSecrets, summarizeSeries }
