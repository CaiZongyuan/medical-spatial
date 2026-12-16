import { createHash } from "node:crypto"

export const MS30_SCHEMA_VERSION = 1

const MIB = 1024 * 1024
const GIB = 1024 * MIB

/**
 * Plan §16.3 / T4 performance & resource targets (v0.9 baseline).
 */
export const PLAN_16_3_TARGETS = Object.freeze({
  startupColdFirstFrameP95Ms: 3000,
  scrollRotateTargetFps: 60,
  scrollRotateFrameP95Ms: 33,
  longFrameThresholdMs: 16.67,
  droppedFrameThresholdMs: 33.33,
  brushPreviewP95Ms: 50,
  strokeReceiptP95Ms: 250,
  studySwitchGrowthMaxPct: 10,
  workbenchCpuBudgetBytes: Math.round(1.5 * GIB),
  workbenchSliceCacheBudgetBytes: 768 * MIB,
  workbenchGpuBudgetBytes: Math.round(1.5 * GIB),
  coreAndWorkerBudgetBytes: 4 * GIB,
  coreInteractiveReserveBytes: 512 * MIB,
  systemFreeMemoryFloorBytes: 2 * GIB,
})

export function roundNum(value, decimals = 2) {
  if (!Number.isFinite(value)) return null
  const factor = 10 ** decimals
  const rounded = Math.round(value * factor) / factor
  return rounded === 0 ? 0 : rounded
}

/**
 * Linear-interpolation quantile (matching NumPy percentile method="linear").
 * Input array does NOT need to be pre-sorted.
 */
export function computeQuantile(values, q) {
  if (!Array.isArray(values) || values.length === 0) return null
  const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v))
  if (finite.length === 0) return null
  const sorted = [...finite].sort((a, b) => a - b)
  if (sorted.length === 1) return roundNum(sorted[0], 3)
  const clampedQ = Math.max(0, Math.min(1, q))
  const pos = clampedQ * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  const frac = pos - lo
  const interpolated = sorted[lo] + frac * (sorted[hi] - sorted[lo])
  return roundNum(interpolated, 3)
}

export function summarizeSeries(values) {
  const finite = Array.isArray(values)
    ? values.filter((v) => typeof v === "number" && Number.isFinite(v))
    : []
  if (finite.length === 0) {
    return {
      count: 0,
      min: null,
      p50: null,
      p95: null,
      max: null,
      mean: null,
    }
  }
  const sorted = [...finite].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    count: sorted.length,
    min: roundNum(sorted[0], 3),
    p50: computeQuantile(sorted, 0.5),
    p95: computeQuantile(sorted, 0.95),
    max: roundNum(sorted[sorted.length - 1], 3),
    mean: roundNum(sum / sorted.length, 3),
  }
}

export function compareTargetLowerIsBetter(actual, target, unit) {
  if (actual === null || actual === undefined || !Number.isFinite(actual)) {
    return {
      actual: null,
      target,
      delta: null,
      ratio: null,
      unit,
      status: "UNTESTED",
    }
  }
  const delta = roundNum(actual - target, 3)
  const ratio = target > 0 ? roundNum(actual / target, 4) : null
  return {
    actual: roundNum(actual, 3),
    target,
    delta,
    ratio,
    unit,
    status: actual <= target ? "PASS" : "EXCEEDS_TARGET",
  }
}

export function compareTargetHigherIsBetter(actual, target, unit) {
  if (actual === null || actual === undefined || !Number.isFinite(actual)) {
    return {
      actual: null,
      target,
      delta: null,
      ratio: null,
      unit,
      status: "UNTESTED",
    }
  }
  const delta = roundNum(actual - target, 3)
  const ratio = target > 0 ? roundNum(actual / target, 4) : null
  return {
    actual: roundNum(actual, 3),
    target,
    delta,
    ratio,
    unit,
    status: actual >= target ? "PASS" : "EXCEEDS_TARGET",
  }
}

/**
 * Deterministic PRNG (Mulberry32) for fixed reproducible trajectories.
 */
export function createSeededRng(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Generates deterministic consecutive brush/erase strokes strictly inside
 * a 64x64 pixel region [originX, originX + 63] x [originY, originY + 63].
 *
 * Uses paired paint -> erase strokes across a non-overlapping sub-band inside
 * the 64x64 ROI so every stroke produces genuine non-zero voxel mutations
 * (never collapsing to a no-op receipt).
 */
export function generateStrokeTrajectory64x64({
  originX = 200,
  originY = 200,
  regionSize = 64,
  count = 100,
  seed = 20261216,
  radiusMm = 2.5,
} = {}) {
  const rng = createSeededRng(seed)
  const strokes = []
  const clampX = (x) =>
    Math.max(originX + 2, Math.min(originX + regionSize - 3, Math.round(x)))
  const clampY = (y) =>
    Math.max(originY + 2, Math.min(originY + regionSize - 3, Math.round(y)))

  // Place paired brush/erase trajectories across the clean background band on the right
  // of the 64x64 ROI ([originX+50..originX+60, originY+4..originY+58]), ensuring every
  // odd stroke paints fresh voxels and every even stroke erases those exact voxels.
  const bandXMin = originX + Math.min(regionSize - 14, 50)
  const bandXSpan = Math.max(2, originX + regionSize - 8 - bandXMin)
  const bandYMin = originY + 4
  const bandYSpan = Math.max(8, regionSize - 10)

  let lastPairPoints = null
  for (let i = 0; i < count; i += 1) {
    const isErase = i % 2 === 1
    let pointsPixel
    if (!isErase || !lastPairPoints) {
      const pairIdx = Math.floor(i / 2)
      const rowY = bandYMin + ((pairIdx * 7) % bandYSpan)
      const colX = bandXMin + Math.floor(rng() * Math.max(1, bandXSpan))
      const p0 = [clampX(colX), clampY(rowY)]
      const p1 = [clampX(colX + 2), clampY(rowY + 2)]
      const p2 = [clampX(colX + 4), clampY(rowY + 1)]
      pointsPixel = [p0, p1, p2]
      lastPairPoints = pointsPixel
    } else {
      // Exact matching polyline erased immediately after paint
      pointsPixel = lastPairPoints.map(([x, y]) => [x, y])
    }

    strokes.push({
      index: i + 1,
      tool: isErase ? "erase" : "brush",
      radiusMm: isErase ? roundNum(radiusMm * 1.15, 2) : radiusMm,
      pointsPixel,
    })
  }

  const canonicalDigestSha256 = createHash("sha256")
    .update(JSON.stringify({ originX, originY, regionSize, count, seed, radiusMm, strokes }))
    .digest("hex")

  return {
    originX,
    originY,
    regionSize,
    count,
    seed,
    radiusMm,
    canonicalDigestSha256,
    strokes,
  }
}

/**
 * Evaluates 20-round Study A <-> Study B steady-state memory growth:
 * compares median of last 5 rounds against median of first 5 steady-state rounds.
 * Plan §16.3 requirement: growthPercent <= 10%.
 */
export function evaluateStudySwitchLeak(rounds, metricExtractor, options = {}) {
  const windowSize = options.windowSize ?? 5
  const maxGrowthPct = options.maxGrowthPct ?? PLAN_16_3_TARGETS.studySwitchGrowthMaxPct
  const values = rounds
    .map((r) => metricExtractor(r))
    .filter((v) => typeof v === "number" && Number.isFinite(v))

  if (values.length < windowSize * 2) {
    return {
      sampleCount: values.length,
      windowSize,
      firstWindowMedian: null,
      lastWindowMedian: null,
      deltaBytes: null,
      growthPct: null,
      maxAllowedPct: maxGrowthPct,
      status: "INSUFFICIENT_ROUNDS",
    }
  }

  const firstWindow = values.slice(0, windowSize)
  const lastWindow = values.slice(values.length - windowSize)
  const firstMedian = computeQuantile(firstWindow, 0.5)
  const lastMedian = computeQuantile(lastWindow, 0.5)
  const deltaBytes = roundNum(lastMedian - firstMedian, 2)
  let growthPct = 0
  if (firstMedian > 0) {
    growthPct = roundNum(((lastMedian - firstMedian) / firstMedian) * 100, 3)
  } else if (lastMedian > 0) {
    growthPct = 100
  }

  return {
    sampleCount: values.length,
    windowSize,
    firstWindowMedian: firstMedian,
    lastWindowMedian: lastMedian,
    deltaBytes,
    growthPct,
    maxAllowedPct: maxGrowthPct,
    status: growthPct <= maxGrowthPct ? "PASS" : "EXCEEDS_TARGET",
  }
}

/**
 * Summarizes a single 30-second scroll & rotation round from raw frame deltas.
 */
export function summarizeScrollRotateRound(round) {
  const frameDeltas = Array.isArray(round.frameDeltasMs) ? round.frameDeltasMs : []
  const workTimes = Array.isArray(round.frameWorkMs) ? round.frameWorkMs : []
  const sliceFetches = Array.isArray(round.sliceFetchLatenciesMs)
    ? round.sliceFetchLatenciesMs
    : []

  const frameStats = summarizeSeries(frameDeltas)
  const workStats = summarizeSeries(workTimes)
  const sliceFetchStats = summarizeSeries(sliceFetches)
  const longFramesOver16_7ms = frameDeltas.filter(
    (d) => d > PLAN_16_3_TARGETS.longFrameThresholdMs,
  ).length
  const droppedFramesOver33_3ms = frameDeltas.filter(
    (d) => d > PLAN_16_3_TARGETS.droppedFrameThresholdMs,
  ).length
  const elapsedSec =
    typeof round.durationMs === "number" && round.durationMs > 0
      ? round.durationMs / 1000
      : frameDeltas.reduce((a, b) => a + b, 0) / 1000
  const effectiveFps =
    elapsedSec > 0 && frameDeltas.length > 0
      ? roundNum(frameDeltas.length / elapsedSec, 2)
      : null

  return {
    roundIndex: round.roundIndex,
    durationMs: roundNum(round.durationMs ?? 0, 2),
    frameCount: frameStats.count,
    effectiveFps,
    frameTimeMs: frameStats,
    frameWorkMs: workStats,
    longFramesOver16_7ms,
    droppedFramesOver33_3ms,
    droppedFrameRatioPct:
      frameStats.count > 0
        ? roundNum((droppedFramesOver33_3ms / frameStats.count) * 100, 3)
        : 0,
    sliceFetchLatencyMs: sliceFetchStats,
    maxInFlightFetches: round.maxInFlightFetches ?? 0,
    abortedFetches: round.abortedFetches ?? 0,
    surfaceOrbitRenderCount: round.surfaceOrbitRenderCount ?? 0,
    backgroundJobsCompletedDuringRound:
      round.backgroundJobsCompletedDuringRound ?? 0,
  }
}

/**
 * Summarizes 100-stroke drawing & durable commit trace.
 */
export function summarizeStrokeTrace(strokeRun) {
  const strokes = Array.isArray(strokeRun.strokes) ? strokeRun.strokes : []
  const previewLatencies = strokes.map((s) => s.previewLatencyMs)
  const receiptLatencies = strokes.map((s) => s.receiptLatencyMs)
  const serverExecLatencies = strokes.map((s) => s.serverCommitExecMs)
  const queueDepths = strokes
    .map((s) => s.unconfirmedAtEnqueue)
    .filter((v) => typeof v === "number" && Number.isFinite(v))

  const conflictCount = strokes.filter((s) => s.conflict === true).length
  const failedCount = strokes.filter((s) => s.ok === false).length
  const totalAddedVoxels = strokes.reduce(
    (acc, s) => acc + (typeof s.addedVoxels === "number" ? s.addedVoxels : 0),
    0,
  )
  const totalRemovedVoxels = strokes.reduce(
    (acc, s) => acc + (typeof s.removedVoxels === "number" ? s.removedVoxels : 0),
    0,
  )

  return {
    strokeCount: strokes.length,
    succeededCount: strokes.filter((s) => s.ok !== false).length,
    failedCount,
    conflictCount,
    conflictRatePct:
      strokes.length > 0 ? roundNum((conflictCount / strokes.length) * 100, 3) : 0,
    previewLatencyMs: summarizeSeries(previewLatencies),
    receiptLatencyMs: summarizeSeries(receiptLatencies),
    serverCommitExecMs: summarizeSeries(serverExecLatencies),
    maxUnconfirmedBacklog: queueDepths.length > 0 ? Math.max(...queueDepths) : 0,
    backpressurePauseCount: strokeRun.backpressurePauseCount ?? 0,
    totalBacklogWaitMs: roundNum(strokeRun.totalBacklogWaitMs ?? 0, 2),
    totalElapsedMs: roundNum(strokeRun.totalElapsedMs ?? 0, 2),
    totalAddedVoxels,
    totalRemovedVoxels,
    verifiedDraftEditCount: strokeRun.verifiedDraftEditCount ?? null,
    finalDraftHeadRevision: strokeRun.finalDraftHeadRevision ?? null,
    finalDigestSha256: strokeRun.finalDigestSha256 ?? null,
    backgroundJobsCompletedDuringStrokes:
      strokeRun.backgroundJobsCompletedDuringStrokes ?? 0,
  }
}

function summarizeStartupBlock(block) {
  const runs = Array.isArray(block?.runs) ? block.runs : []
  return {
    runCount: runs.length,
    cacheState: block?.cacheState ?? "unknown",
    osPageCacheState: block?.osPageCacheState ?? "unknown",
    firstFrameMs: summarizeSeries(runs.map((r) => r.firstFrameMs)),
    mprReadyMs: summarizeSeries(runs.map((r) => r.mprReadyMs)),
    totalPageLoadMs: summarizeSeries(runs.map((r) => r.totalPageLoadMs)),
  }
}

function summarizeScrollRotateCondition(rounds) {
  const perRound = (Array.isArray(rounds) ? rounds : []).map(
    summarizeScrollRotateRound,
  )
  const allFrameDeltas = (Array.isArray(rounds) ? rounds : []).flatMap(
    (r) => r.frameDeltasMs ?? [],
  )
  const allWorkTimes = (Array.isArray(rounds) ? rounds : []).flatMap(
    (r) => r.frameWorkMs ?? [],
  )
  const allSliceFetches = (Array.isArray(rounds) ? rounds : []).flatMap(
    (r) => r.sliceFetchLatenciesMs ?? [],
  )
  const totalDurationMs = perRound.reduce((acc, r) => acc + (r.durationMs ?? 0), 0)
  const totalLongFrames = perRound.reduce(
    (acc, r) => acc + r.longFramesOver16_7ms,
    0,
  )
  const totalDroppedFrames = perRound.reduce(
    (acc, r) => acc + r.droppedFramesOver33_3ms,
    0,
  )
  const combinedFrames = summarizeSeries(allFrameDeltas)

  return {
    roundCount: perRound.length,
    totalDurationMs: roundNum(totalDurationMs, 2),
    combinedEffectiveFps:
      totalDurationMs > 0 && combinedFrames.count > 0
        ? roundNum(combinedFrames.count / (totalDurationMs / 1000), 2)
        : null,
    combinedFrameTimeMs: combinedFrames,
    combinedFrameWorkMs: summarizeSeries(allWorkTimes),
    combinedSliceFetchLatencyMs: summarizeSeries(allSliceFetches),
    totalLongFramesOver16_7ms: totalLongFrames,
    totalDroppedFramesOver33_3ms: totalDroppedFrames,
    maxInFlightFetches:
      perRound.length > 0
        ? Math.max(...perRound.map((r) => r.maxInFlightFetches))
        : 0,
    totalBackgroundJobsCompleted: perRound.reduce(
      (acc, r) => acc + r.backgroundJobsCompletedDuringRound,
      0,
    ),
    rounds: perRound,
  }
}

function summarizeBudgetBreakdown(samples) {
  const list = Array.isArray(samples) ? samples : []
  const maxOf = (fn) => {
    const vals = list.map(fn).filter((v) => typeof v === "number" && Number.isFinite(v))
    return vals.length > 0 ? Math.max(...vals) : null
  }
  const minOf = (fn) => {
    const vals = list.map(fn).filter((v) => typeof v === "number" && Number.isFinite(v))
    return vals.length > 0 ? Math.min(...vals) : null
  }

  const peakCoreDerivedCacheBytes = maxOf((s) => s.coreDerivedCacheBytes)
  const peakImageCacheBytes = maxOf((s) => s.viewer?.imageCacheBytes)
  const peakSharedVolumeBytes = maxOf((s) => s.viewer?.sharedVolumeBytes)
  const peakMaskBufferBytes = maxOf((s) => s.viewer?.maskBufferBytes)
  const peakStagingArrayBytes = maxOf((s) => s.viewer?.stagingArrayBytes)
  const peakCoreStagingDiskBytes = maxOf((s) => s.coreStagingDiskBytes)
  const peakJsHeapUsedBytes = maxOf((s) => s.viewer?.jsHeapUsedBytes)
  const peakViewerCpuTotalBytes = maxOf((s) => s.viewer?.cpuTotalBytes)
  const peakGpuTextureBytes = maxOf((s) => s.viewer?.gpuTextureBytes)
  const peakPreviewMeshBytes = maxOf((s) => s.viewer?.previewMeshBytes)
  const peakSurfaceGpuBytes = maxOf((s) => s.surfaceGpuBytes)
  const peakGpuTotalEstimatedBytes = maxOf(
    (s) =>
      (s.viewer?.gpuTextureBytes ?? 0) +
      (s.viewer?.previewMeshBytes ?? 0) +
      (s.surfaceGpuBytes ?? 0),
  )
  const peakContextLossCount = maxOf((s) => s.viewer?.contextLossCount) ?? 0
  const peakNodeRssBytes = maxOf((s) => s.os?.nodeRssBytes)
  const peakInteractiveWorkerWsBytes = maxOf(
    (s) => s.os?.interactiveWorkerWorkingSetBytes,
  )
  const peakBackgroundWorkerWsBytes = maxOf(
    (s) => s.os?.backgroundWorkerWorkingSetBytes,
  )
  const peakBackgroundWorkerPrivateBytes = maxOf(
    (s) => s.os?.backgroundWorkerPrivateBytes,
  )
  const peakBackgroundMmapVolumeBytes = maxOf(
    (s) => s.backgroundMmapVolumeBytes,
  )
  const peakChromiumWsBytes = maxOf((s) => s.os?.chromiumTreeWorkingSetBytes)
  const peakChromiumPrivateBytes = maxOf((s) => s.os?.chromiumTreePrivateBytes)
  const peakCoreAndWorkersCombinedBytes = maxOf((s) => {
    const node = s.os?.nodeRssBytes ?? 0
    const inter = s.os?.interactiveWorkerWorkingSetBytes ?? 0
    const bg = s.os?.backgroundWorkerWorkingSetBytes ?? 0
    return node + inter + bg
  })
  const minSystemFreeMemBytes = minOf((s) => s.os?.systemFreeMemoryBytes)

  return {
    sampleCount: list.length,
    coreHotCache: {
      peakDerivedCacheDiskBytes: peakCoreDerivedCacheBytes,
      peakNodeRssBytes,
    },
    jsTypedArraysAndHeap: {
      peakImageCacheBytes,
      peakSharedVolumeBytes,
      peakMaskBufferBytes,
      peakViewerCpuTotalBytes,
      peakJsHeapUsedBytes,
    },
    webglGpuAndVramEstimate: {
      peakGpuTextureBytes,
      peakPreviewMeshBytes,
      peakSurfaceGpuBytes,
      peakGpuTotalEstimatedBytes,
      contextLossCount: peakContextLossCount,
    },
    transientAndStagingScratch: {
      peakBrowserStagingArrayBytes: peakStagingArrayBytes,
      peakCoreStagingDiskBytes,
    },
    pythonWorkerMmapAndRss: {
      peakInteractiveWorkerWorkingSetBytes: peakInteractiveWorkerWsBytes,
      peakBackgroundWorkerWorkingSetBytes: peakBackgroundWorkerWsBytes,
      peakBackgroundWorkerPrivateBytes,
      peakMappedVolumeBytes: peakBackgroundMmapVolumeBytes,
    },
    realOsProcessPeaks: {
      peakNodeCoreRssBytes: peakNodeRssBytes,
      peakInteractiveWorkerWorkingSetBytes: peakInteractiveWorkerWsBytes,
      peakBackgroundWorkerWorkingSetBytes: peakBackgroundWorkerWsBytes,
      peakCoreAndWorkersCombinedBytes,
      peakChromiumTreeWorkingSetBytes: peakChromiumWsBytes,
      peakChromiumTreePrivateBytes: peakChromiumPrivateBytes,
      minSystemFreeMemoryBytes: minSystemFreeMemBytes,
    },
  }
}

function summarizeReconstructJobs(jobs) {
  const list = Array.isArray(jobs) ? jobs : []
  const succeeded = list.filter((j) => j.status === "succeeded")
  const failed = list.filter((j) => j.status === "failed")
  return {
    totalJobs: list.length,
    succeededCount: succeeded.length,
    failedCount: failed.length,
    failureRatePct:
      list.length > 0 ? roundNum((failed.length / list.length) * 100, 3) : 0,
    durationMs: summarizeSeries(succeeded.map((j) => j.durationMs)),
    vertexCount: succeeded[0]?.vertexCount ?? null,
    triangleCount: succeeded[0]?.triangleCount ?? null,
    sourceMaskVoxelCount: succeeded[0]?.sourceMaskVoxelCount ?? null,
    distinctWorkerPidsVerified: list.every(
      (j) =>
        j.backgroundWorkerPid !== null &&
        j.interactiveWorkerPid !== null &&
        j.backgroundWorkerPid !== j.interactiveWorkerPid,
    ),
  }
}

/**
 * Independently recomputes the complete MS-30 summary report from a raw trace object.
 * Pure deterministic function: identical rawTrace always yields bit-identical summary JSON.
 */
export function aggregateRawTrace(rawTrace) {
  const basicStartupCold = summarizeStartupBlock(rawTrace.basic?.startupCold)
  const basicStartupWarm = summarizeStartupBlock(rawTrace.basic?.startupWarm)
  const standardStartupCold = summarizeStartupBlock(rawTrace.standard?.startupCold)
  const standardStartupWarm = summarizeStartupBlock(rawTrace.standard?.startupWarm)

  const basicScrollIdle = summarizeScrollRotateCondition(
    rawTrace.basic?.scrollRotateIdle?.rounds,
  )
  const standardScrollIdle = summarizeScrollRotateCondition(
    rawTrace.standard?.scrollRotateIdle?.rounds,
  )
  const standardScrollConcurrent = summarizeScrollRotateCondition(
    rawTrace.standard?.scrollRotateConcurrentReconstruct?.rounds,
  )

  const basicStrokesIdle = summarizeStrokeTrace(rawTrace.basic?.strokesIdle ?? {})
  const standardStrokesIdle = summarizeStrokeTrace(
    rawTrace.standard?.strokesIdle ?? {},
  )
  const standardStrokesConcurrent = summarizeStrokeTrace(
    rawTrace.standard?.strokesConcurrentReconstruct ?? {},
  )

  const budgetBreakdown = summarizeBudgetBreakdown(rawTrace.resourceSamples ?? [])
  const switchRounds = Array.isArray(rawTrace.studySwitch20Rounds?.rounds)
    ? rawTrace.studySwitch20Rounds.rounds
    : []

  const studySwitchLeak = {
    roundCount: switchRounds.length,
    studyALabel: rawTrace.studySwitch20Rounds?.studyALabel ?? "basic-300x5",
    studyBLabel: rawTrace.studySwitch20Rounds?.studyBLabel ?? "standard-600x20",
    finalUnmountZeroVerified: Boolean(
      rawTrace.studySwitch20Rounds?.finalUnmountZeroVerified,
    ),
    viewerCpuTotalGrowth: evaluateStudySwitchLeak(
      switchRounds,
      (r) => r.viewer?.cpuTotalBytes,
    ),
    jsHeapGrowth: evaluateStudySwitchLeak(
      switchRounds,
      (r) => r.viewer?.jsHeapUsedBytes,
    ),
    gpuTextureGrowth: evaluateStudySwitchLeak(
      switchRounds,
      (r) => r.viewer?.gpuTextureBytes,
    ),
    chromiumWorkingSetGrowth: evaluateStudySwitchLeak(
      switchRounds,
      (r) => r.os?.chromiumTreeWorkingSetBytes,
    ),
    nodeRssGrowth: evaluateStudySwitchLeak(
      switchRounds,
      (r) => r.os?.nodeRssBytes,
    ),
    interactiveWorkerGrowth: evaluateStudySwitchLeak(
      switchRounds,
      (r) => r.os?.interactiveWorkerWorkingSetBytes,
    ),
  }

  const reconstructSummary = {
    basicBaseline: summarizeReconstructJobs(rawTrace.reconstructJobs?.basicBaseline),
    standardBaseline: summarizeReconstructJobs(
      rawTrace.reconstructJobs?.standardBaseline,
    ),
    standardConcurrent: summarizeReconstructJobs(
      rawTrace.reconstructJobs?.standardConcurrent,
    ),
    cancelProbe: rawTrace.reconstructJobs?.cancelProbe ?? null,
  }

  const targetComparison = {
    basicColdFirstFrameP95Ms: compareTargetLowerIsBetter(
      basicStartupCold.firstFrameMs.p95,
      PLAN_16_3_TARGETS.startupColdFirstFrameP95Ms,
      "ms",
    ),
    standardColdFirstFrameP95Ms: compareTargetLowerIsBetter(
      standardStartupCold.firstFrameMs.p95,
      PLAN_16_3_TARGETS.startupColdFirstFrameP95Ms,
      "ms",
    ),
    basicScrollIdleFrameP95Ms: compareTargetLowerIsBetter(
      basicScrollIdle.combinedFrameTimeMs.p95,
      PLAN_16_3_TARGETS.scrollRotateFrameP95Ms,
      "ms",
    ),
    standardScrollIdleFrameP95Ms: compareTargetLowerIsBetter(
      standardScrollIdle.combinedFrameTimeMs.p95,
      PLAN_16_3_TARGETS.scrollRotateFrameP95Ms,
      "ms",
    ),
    standardScrollConcurrentFrameP95Ms: compareTargetLowerIsBetter(
      standardScrollConcurrent.combinedFrameTimeMs.p95,
      PLAN_16_3_TARGETS.scrollRotateFrameP95Ms,
      "ms",
    ),
    basicBrushPreviewP95Ms: compareTargetLowerIsBetter(
      basicStrokesIdle.previewLatencyMs.p95,
      PLAN_16_3_TARGETS.brushPreviewP95Ms,
      "ms",
    ),
    standardBrushPreviewIdleP95Ms: compareTargetLowerIsBetter(
      standardStrokesIdle.previewLatencyMs.p95,
      PLAN_16_3_TARGETS.brushPreviewP95Ms,
      "ms",
    ),
    standardBrushPreviewConcurrentP95Ms: compareTargetLowerIsBetter(
      standardStrokesConcurrent.previewLatencyMs.p95,
      PLAN_16_3_TARGETS.brushPreviewP95Ms,
      "ms",
    ),
    basicStrokeReceiptP95Ms: compareTargetLowerIsBetter(
      basicStrokesIdle.receiptLatencyMs.p95,
      PLAN_16_3_TARGETS.strokeReceiptP95Ms,
      "ms",
    ),
    standardStrokeReceiptIdleP95Ms: compareTargetLowerIsBetter(
      standardStrokesIdle.receiptLatencyMs.p95,
      PLAN_16_3_TARGETS.strokeReceiptP95Ms,
      "ms",
    ),
    standardStrokeReceiptConcurrentP95Ms: compareTargetLowerIsBetter(
      standardStrokesConcurrent.receiptLatencyMs.p95,
      PLAN_16_3_TARGETS.strokeReceiptP95Ms,
      "ms",
    ),
    studySwitchViewerCpuGrowthPct: compareTargetLowerIsBetter(
      studySwitchLeak.viewerCpuTotalGrowth.growthPct,
      PLAN_16_3_TARGETS.studySwitchGrowthMaxPct,
      "%",
    ),
    studySwitchJsHeapGrowthPct: compareTargetLowerIsBetter(
      studySwitchLeak.jsHeapGrowth.growthPct,
      PLAN_16_3_TARGETS.studySwitchGrowthMaxPct,
      "%",
    ),
    studySwitchChromiumWsGrowthPct: compareTargetLowerIsBetter(
      studySwitchLeak.chromiumWorkingSetGrowth.growthPct,
      PLAN_16_3_TARGETS.studySwitchGrowthMaxPct,
      "%",
    ),
    workbenchCpuBudgetBytes: compareTargetLowerIsBetter(
      budgetBreakdown.jsTypedArraysAndHeap.peakViewerCpuTotalBytes,
      PLAN_16_3_TARGETS.workbenchCpuBudgetBytes,
      "bytes",
    ),
    workbenchSliceCacheBudgetBytes: compareTargetLowerIsBetter(
      budgetBreakdown.jsTypedArraysAndHeap.peakImageCacheBytes,
      PLAN_16_3_TARGETS.workbenchSliceCacheBudgetBytes,
      "bytes",
    ),
    workbenchGpuBudgetBytes: compareTargetLowerIsBetter(
      budgetBreakdown.webglGpuAndVramEstimate.peakGpuTotalEstimatedBytes,
      PLAN_16_3_TARGETS.workbenchGpuBudgetBytes,
      "bytes",
    ),
    coreAndWorkerBudgetBytes: compareTargetLowerIsBetter(
      budgetBreakdown.realOsProcessPeaks.peakCoreAndWorkersCombinedBytes,
      PLAN_16_3_TARGETS.coreAndWorkerBudgetBytes,
      "bytes",
    ),
    systemFreeMemoryFloorBytes: compareTargetHigherIsBetter(
      budgetBreakdown.realOsProcessPeaks.minSystemFreeMemoryBytes,
      PLAN_16_3_TARGETS.systemFreeMemoryFloorBytes,
      "bytes",
    ),
  }

  return {
    schemaVersion: MS30_SCHEMA_VERSION,
    ticket: "MS-30",
    taskId: "PERF-02",
    recordingActive: Boolean(rawTrace.recordingActive),
    environment: rawTrace.environment ?? {},
    datasets: rawTrace.datasets ?? {},
    trajectories: rawTrace.trajectories ?? {},
    basic: {
      startupCold: basicStartupCold,
      startupWarm: basicStartupWarm,
      scrollRotateIdle: basicScrollIdle,
      strokesIdle: basicStrokesIdle,
    },
    standard: {
      startupCold: standardStartupCold,
      startupWarm: standardStartupWarm,
      scrollRotateIdle: standardScrollIdle,
      scrollRotateConcurrentReconstruct: standardScrollConcurrent,
      strokesIdle: standardStrokesIdle,
      strokesConcurrentReconstruct: standardStrokesConcurrent,
    },
    reconstruct: reconstructSummary,
    budgetBreakdown,
    studySwitch20Rounds: studySwitchLeak,
    targets: PLAN_16_3_TARGETS,
    targetComparison,
  }
}

export function verifySummaryMatchesRawTrace(rawTrace, summary) {
  const recomputed = aggregateRawTrace(rawTrace)
  const expectedJson = JSON.stringify(recomputed)
  const actualJson = JSON.stringify(summary)
  return {
    matches: expectedJson === actualJson,
    recomputed,
  }
}

const LOCAL_PATH_OR_SECRET_PATTERNS = [
  { name: "windows_drive_path", re: /\b[A-Za-z]:\\[^\s"'`]+/g },
  { name: "windows_drive_fwd", re: /\b[A-Za-z]:\/(?:Users|Projects|Program Files|Windows|DevStorage)\b/gi },
  { name: "macos_users_path", re: /\/Users\/[^\s"'`]+/g },
  { name: "linux_home_path", re: /\/home\/[^\s"'`]+/g },
  { name: "file_uri_path", re: /file:\/\/\/[^\s"'`]+/gi },
  { name: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._-]{8,}/g },
  { name: "ms_token", re: /\bms_(?:tok|sess|cli)_[A-Za-z0-9._-]{6,}/g },
]

/**
 * Scans serialized JSON or text for local host paths, usernames, or bearer tokens.
 */
export function scanForLocalPathsOrSecrets(textOrObject, extraForbiddenTerms = []) {
  const text =
    typeof textOrObject === "string"
      ? textOrObject
      : JSON.stringify(textOrObject)
  const findings = []
  for (const { name, re } of LOCAL_PATH_OR_SECRET_PATTERNS) {
    re.lastIndex = 0
    const m = re.exec(text)
    if (m) {
      findings.push({ kind: name, sample: m[0].slice(0, 80) })
    }
  }
  for (const term of extraForbiddenTerms) {
    if (typeof term === "string" && term.length >= 3) {
      const idx = text.toLowerCase().indexOf(term.toLowerCase())
      if (idx !== -1) {
        findings.push({ kind: "forbidden_term", sample: term })
      }
    }
  }
  return {
    clean: findings.length === 0,
    findings,
  }
}
