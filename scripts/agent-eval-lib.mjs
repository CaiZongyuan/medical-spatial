/**
 * MS-69 (`#71`, `REL-01.a`) — 4-Method Blind Agent Evaluation Benchmark &
 * Atomic-vs-Composite Observation Shared Library (`scripts/agent-eval-lib.mjs`).
 *
 * Pure, deterministic helpers for:
 *   - Frozen benchmark protocol definition (identical budgets & initial snapshot across A/B/C/D)
 *   - Explicit method capability & information-budget gap definitions (Plan §16.4)
 *   - Ground-truth path isolation verification (JS + isolated Python evaluator subprocess)
 *   - Delivered-information accounting, outcome classification (including failures & degradations)
 *   - Same-snapshot Atomic vs Composite (`observation.bundle`) comparison & fill-in accounting
 *   - M5 Ship Success + Failure 3-stage (Observation / Computation / Human Wait) selection
 *   - Public-repo path / username / credential leak scanning
 */
import { execFile } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { containsLocalFilesystemPath } from "../packages/contracts/dist/index.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(THIS_DIR, "..")
export const ISOLATED_EVAL_SCRIPT = resolve(THIS_DIR, "eval-metrics-isolated.py")

export const FROZEN_BENCHMARK_PROTOCOL = Object.freeze({
  protocolVersion: "ms69-v1.0",
  harnessVersion: "1.0.0",
  evaluationMode: "offline_deterministic_blind_harness",
  evaluationModeDisclosure:
    "Offline deterministic blind policy harness (zero fabricated LLM metrics; zero cloud API calls). External multimodal models can be attached via `--real-model` when authorized API credentials and explicit image-egress opt-in are supplied.",
  modelId: "deterministic-blind-policy-v1",
  modelVersion: "1.0.0-offline",
  realModelOptInFlag: "--real-model",
  realModelSupportedEnvVars: ["GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
  budgets: Object.freeze({
    turnBudget: 8,
    pixelBudget: 1_572_864, // 6 x 512x512 px equivalent
    timeBudgetMs: 60_000,
    costBudgetUsd: 0.25,
  }),
  isolationPolicy: Object.freeze({
    freshWorkspacePerMethodRun: true,
    freshCoreProcessOrProjectPerRun: true,
    groundTruthInSeparateEvaluatorProcess: true,
    referenceGuidedAndBlindStrictlySeparated: true,
    approvedHeadMutableByAgent: false,
  }),
  datasetTiers: Object.freeze([
    "phantom",
    "controlled_perturbation",
    "real_unreferenced",
  ]),
})

export const METHOD_DEFINITIONS = Object.freeze({
  A: Object.freeze({
    methodKey: "A",
    methodId: "ui_computer_use",
    displayName: "Method A · Pure UI / Computer Use",
    transport: "chromium_viewport_screenshot_pointer_only",
    usesLiveChromiumStudio: true,
    usesUiBridge: false,
    usesCli: false,
    usesMedicalObservationTools: false,
    usesSpatialTools: false,
    informationBudgetGapNote:
      "Receives ONLY 1 rendered Studio viewport screenshot (8-bit windowed RGB canvas, no LPS affine, no raw HU, no multi-slice montage, no orthogonal crops, no structured segment metadata). Pointer brush coordinates must be estimated in screen-pixel space without physical LPS calibration.",
  }),
  B: Object.freeze({
    methodKey: "B",
    methodId: "cli_basic_image",
    displayName: "Method B · CLI/SDK + Basic Single-Slice Image",
    transport: "headless_cli_single_slice_png",
    usesLiveChromiumStudio: false,
    usesUiBridge: false,
    usesCli: true,
    usesMedicalObservationTools: false,
    usesSpatialTools: false,
    informationBudgetGapNote:
      "Receives ONLY 1 single-slice windowed axial PNG (`image.slice` at the initial anchor slice, 8-bit grayscale W/L clipped) + basic image affine; lacks multi-slice 3D montage, orthogonal crops, raw calibrated HU (`image.sample`), and Spatial Tools (`spatial.volume` / `segmentation.components`). Differences vs Method D reflect BOTH missing 3D/HU information budget and lack of composite observation tools.",
  }),
  C: Object.freeze({
    methodKey: "C",
    methodId: "ui_sdk_cli",
    displayName: "Method C · Studio UI SDK Bridge + CLI Actions",
    transport: "chromium_studio_ui_bridge_plus_cli",
    usesLiveChromiumStudio: true,
    usesUiBridge: true,
    usesCli: true,
    usesMedicalObservationTools: false,
    usesSpatialTools: false,
    informationBudgetGapNote:
      "Receives live Studio UI Bridge state (`ui.getViewState` + `ui.viewerSnapshot`) plus single-slice `image.slice` & `segmentation.inspect` via CLI; still lacks multi-slice `image.montage`, 3-plane native `image.crop`, raw calibrated HU `image.sample`, and `observation.bundle`.",
  }),
  D: Object.freeze({
    methodKey: "D",
    methodId: "full_medical_tools",
    displayName: "Method D · Full Medical Observation + Bounded Action + Spatial Tools",
    transport: "headless_cli_sdk_full_medical_stack",
    usesLiveChromiumStudio: false,
    usesUiBridge: false,
    usesCli: true,
    usesMedicalObservationTools: true,
    usesSpatialTools: true,
    informationBudgetGapNote:
      "Full information & tool budget: composite `observation.bundle` (overview + multi-slice montage + 3-plane native-res crops + raw calibrated HU `image.sample` + `segmentation.inspect` + `spatial.volume`), bounded ROI `draft.stroke` / `draft.applyPatch`, and mandatory 4-pillar post-write verification bundle.",
  }),
})

function resolveRealPathBestEffort(targetPath) {
  const abs = resolve(targetPath)
  if (existsSync(abs)) {
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  }
  // Walk up to the nearest existing ancestor so symlinked parent directories are resolved even if leaf doesn't exist yet
  const trailingSegments = []
  let cur = abs
  while (true) {
    const parent = dirname(cur)
    if (parent === cur) {
      return abs
    }
    const base = cur.slice(parent.length).replace(/^[/\\]+/, "")
    trailingSegments.unshift(base)
    cur = parent
    if (existsSync(cur)) {
      try {
        return join(realpathSync(cur), ...trailingSegments)
      } catch {
        return abs
      }
    }
  }
}

function isPathInsideOrEqual(candidatePath, rootDir) {
  const normCand = normalize(candidatePath).toLowerCase()
  const normRoot = normalize(rootDir).toLowerCase()
  const rel = relative(normRoot, normCand)
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  )
}

export function assertGroundTruthPathIsolated(referencePath, agentWorkspaceRoots = []) {
  if (!referencePath || typeof referencePath !== "string") {
    throw new Error("referencePath must be a non-empty string.")
  }
  const lexRef = resolve(referencePath)
  const realRef = resolveRealPathBestEffort(referencePath)
  for (const root of agentWorkspaceRoots) {
    if (!root) continue
    const lexRoot = resolve(root)
    const realRoot = resolveRealPathBestEffort(root)
    if (
      isPathInsideOrEqual(lexRef, lexRoot) ||
      isPathInsideOrEqual(realRef, realRoot) ||
      isPathInsideOrEqual(lexRef, realRoot) ||
      isPathInsideOrEqual(realRef, lexRoot)
    ) {
      const err = new Error(
        "GROUND_TRUTH_ISOLATION_VIOLATION: reference mask lies inside an agent-accessible directory.",
      )
      err.code = "GROUND_TRUTH_ISOLATION_VIOLATION"
      throw err
    }
  }
  return {
    isolated: true,
    checkedAgentRootCount: agentWorkspaceRoots.filter(Boolean).length,
    checkedModes: ["lexical_resolve", "realpath_ancestor"],
  }
}

export function summarizeInformationDelivered({
  deliveredImageCount = 0,
  deliveredPixels = 0,
  deliveredBytes = 0,
  deliveredSliceIndices = [],
  hasSpatialTransform = false,
  hasRawHuSample = false,
  hasMultiScaleCrop = false,
  hasMultiSliceMontage = false,
  hasSegmentStats = false,
  hasUiViewState = false,
  windowSetting = null,
  methodKey = "D",
}) {
  const uniqueSlices = Array.from(
    new Set(
      (deliveredSliceIndices || [])
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v)),
    ),
  ).sort((a, b) => a - b)
  const method = METHOD_DEFINITIONS[methodKey] ?? null
  return {
    deliveredImageCount: Number(deliveredImageCount),
    deliveredPixels: Number(deliveredPixels),
    deliveredBytes: Number(deliveredBytes),
    deliveredSliceIndices: uniqueSlices,
    deliveredSliceCount: uniqueSlices.length,
    hasSpatialTransform: Boolean(hasSpatialTransform),
    hasRawHuSample: Boolean(hasRawHuSample),
    hasMultiScaleCrop: Boolean(hasMultiScaleCrop),
    hasMultiSliceMontage: Boolean(hasMultiSliceMontage),
    hasSegmentStats: Boolean(hasSegmentStats),
    hasUiViewState: Boolean(hasUiViewState),
    windowSetting,
    informationBudgetGapNote: method?.informationBudgetGapNote ?? null,
  }
}

export function classifyOutcomeStatus({
  hasGroundTruth,
  operationSucceeded,
  evalResult,
  verificationComplete = false,
}) {
  if (!operationSucceeded) {
    return "failed"
  }
  if (!hasGroundTruth) {
    return verificationComplete ? "unreferenced_verified" : "unreferenced_incomplete"
  }
  const diceDelta = evalResult?.dice3d?.delta
  const localRepairRate = evalResult?.localRepairRate
  const netReduction = evalResult?.netRoiErrorReductionRate
  const outOfRoiMod = evalResult?.roiAudit?.outOfRoiModifiedVoxels ?? 0

  if (outOfRoiMod > 0) {
    return "degraded_out_of_roi"
  }
  if (typeof diceDelta !== "number") {
    return "failed"
  }
  if (diceDelta < -1e-6 || (typeof netReduction === "number" && netReduction < -1e-6)) {
    return "degraded"
  }
  if (Math.abs(diceDelta) <= 1e-6 && (localRepairRate === null || localRepairRate === 0)) {
    return "no_improvement"
  }
  if (typeof localRepairRate === "number" && localRepairRate >= 0.999999 && (evalResult?.roiAudit?.newlyIntroducedErrorVoxelsInRoi ?? 0) === 0) {
    return "repaired_complete"
  }
  if (diceDelta > 1e-6) {
    return "partial_improvement"
  }
  return "no_improvement"
}

export function computeRunCostAndBudgetAudit({
  turnsUsed = 0,
  modelCalls = 0,
  deliveredPixels = 0,
  totalDurationMs = 0,
  evaluationMode = FROZEN_BENCHMARK_PROTOCOL.evaluationMode,
  realModelCostUsd = null,
  budgets = FROZEN_BENCHMARK_PROTOCOL.budgets,
}) {
  const isOffline = evaluationMode === "offline_deterministic_blind_harness"
  const actualCostUsd = isOffline ? 0 : (realModelCostUsd ?? null)
  const costNote = isOffline
    ? "0.0000 USD (offline deterministic blind harness; zero external LLM API calls)"
    : "Measured external provider billing"

  return {
    turnsUsed: Number(turnsUsed),
    turnBudget: budgets.turnBudget,
    modelCalls: Number(modelCalls),
    deliveredPixels: Number(deliveredPixels),
    pixelBudget: budgets.pixelBudget,
    pixelBudgetUtilizationPct: Number(
      ((Number(deliveredPixels) / budgets.pixelBudget) * 100).toFixed(2),
    ),
    totalDurationMs: Number(totalDurationMs.toFixed(2)),
    timeBudgetMs: budgets.timeBudgetMs,
    actualCostUsd,
    costBudgetUsd: budgets.costBudgetUsd,
    costNote,
    withinAllBudgets:
      turnsUsed <= budgets.turnBudget &&
      deliveredPixels <= budgets.pixelBudget &&
      totalDurationMs <= budgets.timeBudgetMs &&
      (actualCostUsd === null || actualCostUsd <= budgets.costBudgetUsd),
  }
}

export function summarizeAtomicVsCompositeComparison({
  snapshotRef,
  atomicRun,
  compositeRun,
  partialFillInRun = null,
}) {
  const roundTripDelta = compositeRun.roundTrips - atomicRun.roundTrips
  const roundTripReductionPct =
    atomicRun.roundTrips > 0
      ? Number((((atomicRun.roundTrips - compositeRun.roundTrips) / atomicRun.roundTrips) * 100).toFixed(2))
      : 0

  const ttfeDeltaMs = Number(
    (compositeRun.timeToFirstUsableEvidenceMs - atomicRun.timeToFirstUsableEvidenceMs).toFixed(2),
  )
  const totalDeltaMs = Number(
    (compositeRun.totalDurationMs - atomicRun.totalDurationMs).toFixed(2),
  )
  const totalReductionPct =
    atomicRun.totalDurationMs > 0
      ? Number(
          (((atomicRun.totalDurationMs - compositeRun.totalDurationMs) / atomicRun.totalDurationMs) * 100).toFixed(2),
        )
      : 0

  // Compare per-item digest & affine LPS mapping parity
  const itemChecks = []
  let maxMappingErrorMm = 0
  let allDigestsMatch = true
  for (const key of Object.keys(atomicRun.itemEvidence || {})) {
    const a = atomicRun.itemEvidence[key]
    const c = compositeRun.itemEvidence?.[key]
    const digestEqual = Boolean(a && c && a.digestSha256 === c.digestSha256)
    if (!digestEqual) allDigestsMatch = false

    let itemMapErr = 0
    if (a?.originLPS && c?.originLPS) {
      for (let i = 0; i < 3; i += 1) {
        itemMapErr = Math.max(itemMapErr, Math.abs(a.originLPS[i] - c.originLPS[i]))
      }
    }
    if (a?.stepULPS && c?.stepULPS) {
      for (let i = 0; i < 3; i += 1) {
        itemMapErr = Math.max(itemMapErr, Math.abs(a.stepULPS[i] - c.stepULPS[i]))
      }
    }
    if (a?.stepVLPS && c?.stepVLPS) {
      for (let i = 0; i < 3; i += 1) {
        itemMapErr = Math.max(itemMapErr, Math.abs(a.stepVLPS[i] - c.stepVLPS[i]))
      }
    }
    maxMappingErrorMm = Math.max(maxMappingErrorMm, itemMapErr)
    itemChecks.push({
      itemKey: key,
      digestParity: digestEqual,
      atomicDigestSha256: a?.digestSha256 ?? null,
      compositeDigestSha256: c?.digestSha256 ?? null,
      mappingMaxErrorMm: Number(itemMapErr.toFixed(6)),
    })
  }

  return {
    snapshotRef,
    samePinnedSnapshotVerified: Boolean(
      atomicRun.pinnedVolumeRef === compositeRun.pinnedVolumeRef &&
        atomicRun.pinnedSegmentationRef === compositeRun.pinnedSegmentationRef,
    ),
    atomic: {
      runId: atomicRun.runId,
      roundTrips: atomicRun.roundTrips,
      timeToFirstUsableEvidenceMs: Number(atomicRun.timeToFirstUsableEvidenceMs.toFixed(2)),
      totalDurationMs: Number(atomicRun.totalDurationMs.toFixed(2)),
      requestedPixels: atomicRun.requestedPixels,
      deliveredPixels: atomicRun.deliveredPixels,
      duplicatePixels: atomicRun.duplicatePixels,
      missingVerificationPillars: atomicRun.missingVerificationPillars ?? [],
      fillInRetryCostMs: 0,
      stageTimingMs: atomicRun.stageTimingMs,
    },
    composite: {
      runId: compositeRun.runId,
      roundTrips: compositeRun.roundTrips,
      timeToFirstUsableEvidenceMs: Number(compositeRun.timeToFirstUsableEvidenceMs.toFixed(2)),
      totalDurationMs: Number(compositeRun.totalDurationMs.toFixed(2)),
      requestedPixels: compositeRun.requestedPixels,
      deliveredPixels: compositeRun.deliveredPixels,
      duplicatePixels: compositeRun.duplicatePixels,
      duplicatePixelsSaved: compositeRun.duplicatePixelsSaved ?? 0,
      missingVerificationPillars: compositeRun.missingVerificationPillars ?? [],
      fillInRetryCostMs: partialFillInRun ? Number(partialFillInRun.fillInRetryCostMs.toFixed(2)) : 0,
      stageTimingMs: compositeRun.stageTimingMs,
    },
    partialFailureAndFillIn: partialFillInRun,
    comparison: {
      roundTripDelta,
      roundTripReductionPct,
      ttfeDeltaMs,
      totalDurationDeltaMs: totalDeltaMs,
      totalDurationReductionPct: totalReductionPct,
      digestParity: allDigestsMatch && itemChecks.length > 0,
      mappingMaxErrorMm: Number(maxMappingErrorMm.toFixed(6)),
      duplicatePixelsEliminated: Math.max(
        (atomicRun.duplicatePixels ?? 0) - (compositeRun.duplicatePixels ?? 0),
        compositeRun.duplicatePixelsSaved ?? 0,
        0,
      ),
      itemChecks,
    },
  }
}

export function buildM5ShipEvidenceSelection(results) {
  const withGt = results.filter((r) => r.hasGroundTruth)
  // Pick strongest real clinical or high-value success case (prefer real clinical Method D)
  const successCandidate =
    withGt.find(
      (r) =>
        r.tier === "controlled_perturbation" &&
        r.methodKey === "D" &&
        (r.outcomeStatus === "repaired_complete" || r.outcomeStatus === "partial_improvement"),
    ) ??
    withGt.find(
      (r) =>
        r.methodKey === "D" &&
        (r.outcomeStatus === "repaired_complete" || r.outcomeStatus === "partial_improvement"),
    ) ??
    null

  // Pick clearest failure/degradation case (prefer real clinical or vascular Method A / B failure)
  const failureCandidate =
    withGt.find(
      (r) =>
        r.tier === "controlled_perturbation" &&
        ["failed", "degraded", "degraded_out_of_roi", "no_improvement"].includes(r.outcomeStatus),
    ) ??
    withGt.find((r) =>
      ["failed", "degraded", "degraded_out_of_roi", "no_improvement"].includes(r.outcomeStatus),
    ) ??
    null

  const formatEntry = (entry, role) => {
    if (!entry) return null
    const st = entry.stageTimingMs ?? { observeMs: 0, computeMs: 0, humanWaitMs: 0 }
    const total = st.observeMs + st.computeMs + st.humanWaitMs
    const pct = (v) => (total > 0 ? Number(((v / total) * 100).toFixed(1)) : 0)
    return {
      shipRole: role,
      caseId: entry.caseId,
      tier: entry.tier,
      methodKey: entry.methodKey,
      methodId: entry.methodId,
      runId: entry.runId,
      outcomeStatus: entry.outcomeStatus,
      diceBaseline: entry.metrics?.dice3d?.baseline ?? null,
      diceCandidate: entry.metrics?.dice3d?.candidate ?? null,
      diceDelta: entry.metrics?.dice3d?.delta ?? null,
      hd95BaselineMm: entry.metrics?.hd95Mm?.baseline ?? null,
      hd95CandidateMm: entry.metrics?.hd95Mm?.candidate ?? null,
      localRepairRate: entry.metrics?.localRepairRate ?? null,
      outOfRoiModifiedVoxels: entry.metrics?.roiAudit?.outOfRoiModifiedVoxels ?? null,
      stageTimingMs: {
        observeMs: Number(st.observeMs.toFixed(2)),
        computeMs: Number(st.computeMs.toFixed(2)),
        humanWaitMs: Number(st.humanWaitMs.toFixed(2)),
        totalMs: Number(total.toFixed(2)),
        observePct: pct(st.observeMs),
        computePct: pct(st.computeMs),
        humanWaitPct: pct(st.humanWaitMs),
      },
      diagnosis: entry.failureOrDegradationReason ?? entry.summaryNote ?? null,
    }
  }

  return {
    successCase: formatEntry(successCandidate, "success"),
    failureCase: formatEntry(failureCandidate, "failure_or_degradation"),
  }
}

const SECRET_OR_USER_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/,
  /sk-[0-9A-Za-z]{20,}/,
  /ghp_[0-9A-Za-z]{20,}/,
  /ms_cli_[0-9A-Za-z_]{12,}/,
  /ms_browser_[0-9A-Za-z_]{12,}/,
  /Bearer\s+[A-Za-z0-9._-]{16,}/i,
  /C:\\Users\\/i,
  /D:\\Projects\\/i,
  /\/Users\/[A-Za-z0-9._-]+\//,
  /\/home\/[A-Za-z0-9._-]+\//,
]

export function scanForLocalPathOrSecretLeaks(value, pathPrefix = "$") {
  const leaks = []
  const visit = (v, keyPath) => {
    if (typeof v === "string") {
      if (containsLocalFilesystemPath(v)) {
        leaks.push({ path: keyPath, reason: "local_filesystem_path", sample: v.slice(0, 120) })
        return
      }
      for (const re of SECRET_OR_USER_PATTERNS) {
        if (re.test(v)) {
          leaks.push({ path: keyPath, reason: `matched_${re.source.slice(0, 24)}`, sample: v.slice(0, 120) })
          return
        }
      }
      return
    }
    if (Array.isArray(v)) {
      v.forEach((item, idx) => visit(item, `${keyPath}[${idx}]`))
      return
    }
    if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v)) {
        visit(val, `${keyPath}.${k}`)
      }
    }
  }
  visit(value, pathPrefix)
  return leaks
}

export function resolveSpatialPythonCommand() {
  const engineDir = resolve(REPO_ROOT, "engine", "spatial")
  const winPy = resolve(engineDir, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) {
    return { command: winPy, prefixArgs: [] }
  }
  const posixPy = resolve(engineDir, ".venv", "bin", "python")
  if (existsSync(posixPy)) {
    return { command: posixPy, prefixArgs: [] }
  }
  return {
    command: "uv",
    prefixArgs: ["--directory", engineDir, "run", "--locked", "--no-config", "--offline", "python"],
  }
}

export async function runIsolatedPythonEvaluator(spec) {
  if (spec.hasGroundTruth !== false) {
    assertGroundTruthPathIsolated(
      spec.evaluatorOnlyPaths?.referenceMaskPath,
      spec.agentWorkspaceRoots ?? [],
    )
  }

  const cleanEnv = { ...process.env }
  delete cleanEnv.HTTP_PROXY
  delete cleanEnv.HTTPS_PROXY
  delete cleanEnv.http_proxy
  delete cleanEnv.https_proxy

  const { command, prefixArgs } = resolveSpatialPythonCommand()
  const { execFile: execFileRaw } = await import("node:child_process")

  return await new Promise((resolvePromise, rejectPromise) => {
    const child = execFileRaw(
      command,
      [...prefixArgs, ISOLATED_EVAL_SCRIPT],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: cleanEnv,
      },
      (err, stdout, stderr) => {
        let parsed = null
        try {
          parsed = JSON.parse(stdout || "{}")
        } catch {
          parsed = null
        }
        if (err) {
          const e = new Error(
            parsed?.message || stderr || err.message || "Isolated Python evaluator failed",
          )
          e.code = parsed?.error || "EVALUATOR_FAILED"
          e.exitCode = typeof err.code === "number" ? err.code : 1
          e.parsed = parsed
          rejectPromise(e)
          return
        }
        if (!parsed || parsed.ok !== true) {
          rejectPromise(new Error(`Unexpected evaluator output: ${stdout || stderr}`))
          return
        }
        resolvePromise(parsed)
      },
    )
    child.stdin.write(JSON.stringify(spec))
    child.stdin.end()
  })
}
