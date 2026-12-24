import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath } from "node:url"
import {
  type AiDatasetWeightCheck,
  type AiModelConfig,
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"
import {
  AI_MODEL_CATALOG,
  type AiDatasetRequirementSpec,
  type AiModelProviderAdapter,
  type AiProviderAvailability,
  type AiProviderPredictedMask,
  type AiProviderPrepareWeightsRequest,
  type AiProviderPrepareWeightsResult,
  type AiProviderSegmentationRequest,
  type AiProviderSegmentationResult,
  killProcessTree,
} from "./types.js"

const RESULT_PREFIX = "__AI_RESULT__:"
const WEIGHTS_RESULT_PREFIX = "__AI_WEIGHTS_RESULT__:"
const ERROR_PREFIX = "__AI_ERROR__:"

export interface GpuHardwareSnapshot {
  readonly gpuName: string | null
  readonly freeVramMb: number | null
  readonly totalVramMb: number | null
}

export interface UvPythonAiProviderOptions {
  readonly repoRoot?: string
  readonly weightsRootDir?: string
  readonly probeGpu?: () => GpuHardwareSnapshot
  /**
   * Optional deterministic test seam for running inference without requiring real CUDA GPUs
   * (e.g. simulating CUDA OOM -> LIMIT_EXCEEDED + fallbackToCpu, or verifying GPU mutex & cancel).
   */
  readonly runAdapterOverride?: (
    request: AiProviderSegmentationRequest,
    effectiveDevice: string,
  ) => Promise<AiProviderSegmentationResult>
  readonly prepareWeightsOverride?: (
    request: AiProviderPrepareWeightsRequest,
  ) => Promise<AiProviderPrepareWeightsResult>
}

function findRepoRoot(): string {
  let cur = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(resolve(cur, "pnpm-workspace.yaml"))) {
      return cur
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return process.cwd()
}

function resolveSpatialPythonExecutable(repoRoot: string): {
  command: string
  baseArgs: string[]
  cwd: string
} {
  const engineDir = resolve(repoRoot, "engine", "spatial")
  const winPy = resolve(engineDir, ".venv", "Scripts", "python.exe")
  const posixPy = resolve(engineDir, ".venv", "bin", "python")
  if (existsSync(winPy)) {
    return { command: winPy, baseArgs: ["-u"], cwd: engineDir }
  }
  if (existsSync(posixPy)) {
    return { command: posixPy, baseArgs: ["-u"], cwd: engineDir }
  }
  return {
    command: "uv",
    baseArgs: ["run", "--directory", engineDir, "--locked", "--no-sync", "python", "-u"],
    cwd: repoRoot,
  }
}

function resolveTotalSegPythonExecutable(repoRoot: string): {
  command: string
  baseArgs: string[]
  cwd: string
  sitePackages: string | null
} {
  const candidates = [
    resolve(repoRoot, "engine", "spatial"),
    resolve(repoRoot, "examples", "liver-ai-workbench"),
  ]
  for (const dir of candidates) {
    const sp = [
      join(dir, ".venv", "Lib", "site-packages"),
      join(dir, ".venv", "lib", "python3.12", "site-packages"),
    ].find((p) => existsSync(p))
    if (sp && existsSync(join(sp, "totalsegmentator"))) {
      const winPy = join(dir, ".venv", "Scripts", "python.exe")
      const posixPy = join(dir, ".venv", "bin", "python")
      if (existsSync(winPy)) {
        return { command: winPy, baseArgs: ["-u"], cwd: dir, sitePackages: sp }
      }
      if (existsSync(posixPy)) {
        return { command: posixPy, baseArgs: ["-u"], cwd: dir, sitePackages: sp }
      }
    }
  }
  const fallback = resolveSpatialPythonExecutable(repoRoot)
  const sp = [
    join(repoRoot, "engine", "spatial", ".venv", "Lib", "site-packages"),
    join(repoRoot, "engine", "spatial", ".venv", "lib", "python3.12", "site-packages"),
  ].find((p) => existsSync(p))
  return { ...fallback, sitePackages: sp ?? null }
}

function hasWeightMarkerInDir(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false
  try {
    for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith(".pth")) return true
      if (ent.isDirectory()) {
        if (ent.name === "fold_0") return true
        if (hasWeightMarkerInDir(join(dirPath, ent.name))) return true
      }
    }
  } catch {
    return false
  }
  return false
}

function computeDatasetWeightsSha256(dirPath: string): string | null {
  if (!hasWeightMarkerInDir(dirPath)) return null
  const files: string[] = []
  const walk = (cur: string) => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name)
      if (ent.isDirectory()) {
        walk(full)
      } else if (
        ent.isFile() &&
        (ent.name.endsWith(".pth") ||
          ent.name.endsWith(".pt") ||
          ent.name.endsWith(".onnx") ||
          ent.name.endsWith(".json"))
      ) {
        files.push(full)
      }
    }
  }
  try {
    walk(dirPath)
    files.sort()
    const hasher = createHash("sha256")
    for (const f of files) {
      const st = statSync(f)
      hasher.update(`${f.slice(dirPath.length).replaceAll("\\", "/")}\0${st.size}\0`)
      if (st.size <= 32 * 1024 * 1024) {
        hasher.update(readFileSync(f))
      }
    }
    return hasher.digest("hex")
  } catch {
    return null
  }
}

let cachedGpuSnapshot: { checkedAtMs: number; data: GpuHardwareSnapshot } | null =
  null

function defaultProbeGpuHardware(): GpuHardwareSnapshot {
  const now = Date.now()
  if (cachedGpuSnapshot && now - cachedGpuSnapshot.checkedAtMs < 30_000) {
    return cachedGpuSnapshot.data
  }
  try {
    const raw = execFileSync(
      "nvidia-smi",
      [
        "--query-gpu=name,memory.free,memory.total",
        "--format=csv,noheader,nounits",
      ],
      {
        timeout: 2000,
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    )
    const firstLine = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean)
    if (firstLine) {
      const parts = firstLine.split(",").map((p) => p.trim())
      const rawName = parts[0] ?? ""
      const gpuName =
        rawName && !containsLocalFilesystemPath(rawName) ? rawName : null
      const freeNum = Number(parts[1])
      const totalNum = Number(parts[2])
      const data: GpuHardwareSnapshot = {
        gpuName,
        freeVramMb:
          Number.isFinite(freeNum) && freeNum >= 0 ? Math.round(freeNum) : null,
        totalVramMb:
          Number.isFinite(totalNum) && totalNum >= 0
            ? Math.round(totalNum)
            : null,
      }
      cachedGpuSnapshot = { checkedAtMs: now, data }
      return data
    }
  } catch {
    // No NVIDIA GPU / nvidia-smi unavailable
  }
  const empty: GpuHardwareSnapshot = {
    gpuName: null,
    freeVramMb: null,
    totalVramMb: null,
  }
  cachedGpuSnapshot = { checkedAtMs: now, data: empty }
  return empty
}

export class UvPythonAiProviderAdapter implements AiModelProviderAdapter {
  readonly id = "uv-python"
  readonly kind = "uv-python" as const
  readonly displayName = "Managed uv Python AI Provider"
  readonly supportsPrompts = false
  readonly supportedBackends = ["totalsegmentator", "heuristic-smoke"] as const

  private readonly repoRoot: string
  private readonly weightsRootOverride?: string
  private readonly probeGpu: () => GpuHardwareSnapshot
  private readonly runAdapterOverride?: UvPythonAiProviderOptions["runAdapterOverride"]
  private readonly prepareWeightsOverride?: UvPythonAiProviderOptions["prepareWeightsOverride"]
  private readonly activeChildren = new Set<ChildProcess>()
  private readonly weightPrepMutex = new Map<
    string,
    Promise<AiProviderPrepareWeightsResult>
  >()

  constructor(options: UvPythonAiProviderOptions = {}) {
    this.repoRoot = resolve(options.repoRoot ?? findRepoRoot())
    this.weightsRootOverride = options.weightsRootDir
      ? resolve(options.weightsRootDir)
      : undefined
    this.probeGpu = options.probeGpu ?? defaultProbeGpuHardware
    this.runAdapterOverride = options.runAdapterOverride
    this.prepareWeightsOverride = options.prepareWeightsOverride
  }

  private getWeightsRoot(): string {
    if (this.weightsRootOverride) return this.weightsRootOverride
    const envWeights = process.env.TOTALSEG_WEIGHTS_PATH?.trim()
    if (envWeights) return resolve(envWeights)
    return join(homedir(), ".totalsegmentator", "nnunet", "results")
  }

  private checkDatasets(
    reqs: readonly AiDatasetRequirementSpec[],
    includeSha = false,
  ): AiDatasetWeightCheck[] {
    const weightsRoot = this.getWeightsRoot()
    return reqs.map((req) => {
      const dsDir = join(weightsRoot, req.datasetPrefix)
      const ready = hasWeightMarkerInDir(dsDir)
      return {
        datasetId: req.datasetId,
        datasetPrefix: req.datasetPrefix,
        taskId: req.taskId,
        ready,
        sha256: ready && includeSha ? computeDatasetWeightsSha256(dsDir) : null,
      }
    })
  }

  async inspectAvailability(
    _config: AiModelConfig,
  ): Promise<AiProviderAvailability> {
    const tsEnv = resolveTotalSegPythonExecutable(this.repoRoot)
    const torchInstalled = Boolean(
      tsEnv.sitePackages && existsSync(join(tsEnv.sitePackages, "torch")),
    )
    const totalsegmentatorInstalled = Boolean(
      tsEnv.sitePackages &&
        existsSync(join(tsEnv.sitePackages, "totalsegmentator")),
    )
    const gpu = this.probeGpu()
    const cudaAvailable = Boolean(torchInstalled && gpu.gpuName)

    const datasetChecksByModelId: Record<string, AiDatasetWeightCheck[]> = {}
    for (const spec of AI_MODEL_CATALOG) {
      datasetChecksByModelId[spec.id] = this.checkDatasets(spec.requiredDatasets)
    }

    return {
      descriptor: {
        id: this.id,
        kind: this.kind,
        displayName: this.displayName,
        available: true,
        supportsPrompts: false,
        bundled: false,
        licenseBoundary: "Apache-2.0 / Academic (Dataset 570)",
        supportedBackends: [...this.supportedBackends],
      },
      torchInstalled,
      totalsegmentatorInstalled,
      cudaAvailable,
      gpuName: gpu.gpuName,
      freeVramMb: gpu.freeVramMb,
      totalVramMb: gpu.totalVramMb,
      installAiHint: "uv sync --directory engine/spatial --extra ai",
      datasetChecksByModelId,
    }
  }

  async prepareWeights(
    request: AiProviderPrepareWeightsRequest,
  ): Promise<AiProviderPrepareWeightsResult> {
    const key = `${request.modelSpec.id}:${request.verifyOnly ? "verify" : "download"}`
    const existing = this.weightPrepMutex.get(key)
    if (existing) {
      request.reportProgress({
        percent: 15,
        phase: "weights",
        message: `Waiting for in-flight weight preparation for ${request.modelSpec.id}.`,
      })
      return existing
    }

    const work = this.executePrepareWeights(request).finally(() => {
      if (this.weightPrepMutex.get(key) === work) {
        this.weightPrepMutex.delete(key)
      }
    })
    this.weightPrepMutex.set(key, work)
    return work
  }

  private async executePrepareWeights(
    request: AiProviderPrepareWeightsRequest,
  ): Promise<AiProviderPrepareWeightsResult> {
    if (request.signal.aborted) {
      throw new CoreStoreError("CANCELLED", "Weight preparation cancelled before launch.")
    }
    if (this.prepareWeightsOverride) {
      return this.prepareWeightsOverride(request)
    }

    const weightsRoot = this.getWeightsRoot()
    if (request.verifyOnly) {
      request.reportProgress({
        percent: 40,
        phase: "verifying",
        message: `Verifying composite weights for ${request.modelSpec.id}.`,
      })
      const datasets = this.checkDatasets(request.modelSpec.requiredDatasets, true)
      const ready = datasets.length > 0 && datasets.every((d) => d.ready)
      const weightsSha256 = ready
        ? createHash("sha256")
            .update(
              JSON.stringify(
                datasets.map((d) => ({ id: d.datasetId, sha: d.sha256 })),
              ),
            )
            .digest("hex")
        : null
      request.reportProgress({
        percent: 100,
        phase: "verified",
        message: ready
          ? `All ${datasets.length} required dataset(s) verified for ${request.modelSpec.id}.`
          : `Missing pretrained weights for ${request.modelSpec.id}.`,
      })
      return {
        modelId: request.modelSpec.id,
        ready,
        weightsSha256,
        datasets,
      }
    }

    const adapterScript = resolve(
      this.repoRoot,
      "engine",
      "ai-adapters",
      "prepare_weights_adapter.py",
    )
    if (!existsSync(adapterScript)) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        "Managed AI weights adapter script is missing.",
      )
    }

    const tmpManifestDir = join(this.repoRoot, ".scratch", "ai-weight-prep")
    mkdirSync(tmpManifestDir, { recursive: true })
    const manifestPath = join(
      tmpManifestDir,
      `prep-${request.modelSpec.id}-${Date.now()}.json`,
    )
    writeFileSync(
      manifestPath,
      JSON.stringify({
        modelId: request.modelSpec.id,
        weightsRoot,
        verifyOnly: false,
        requiredDatasets: request.modelSpec.requiredDatasets,
      }),
      "utf8",
    )

    const py = resolveTotalSegPythonExecutable(this.repoRoot)
    const outcome = await this.spawnAdapterProcess({
      command: py.command,
      args: [...py.baseArgs, adapterScript, "--manifest", manifestPath],
      cwd: py.cwd,
      resultPrefix: WEIGHTS_RESULT_PREFIX,
      signal: request.signal,
      reportProgress: request.reportProgress,
    })

    if (!outcome.result) {
      throw new CoreStoreError(
        "WORKER_FAILED",
        "AI weights preparation completed without returning a structured result.",
      )
    }
    const raw = outcome.result
    return {
      modelId: String(raw.modelId ?? request.modelSpec.id),
      ready: Boolean(raw.ready),
      weightsSha256:
        typeof raw.weightsSha256 === "string" ? raw.weightsSha256 : null,
      datasets: Array.isArray(raw.datasets)
        ? (raw.datasets as AiDatasetWeightCheck[])
        : this.checkDatasets(request.modelSpec.requiredDatasets, true),
    }
  }

  async runSegmentation(
    request: AiProviderSegmentationRequest,
  ): Promise<AiProviderSegmentationResult> {
    if (request.signal.aborted) {
      throw new CoreStoreError("CANCELLED", "AI segmentation cancelled before launch.")
    }

    const effectiveDevice =
      request.backend === "heuristic-smoke" ? "cpu" : request.device

    try {
      return await this.runSingleAttempt(request, effectiveDevice, false)
    } catch (err) {
      if (
        err instanceof CoreStoreError &&
        err.code === "LIMIT_EXCEEDED" &&
        err.details?.reason === "CUDA_OOM" &&
        request.fallbackToCpu &&
        effectiveDevice !== "cpu"
      ) {
        request.reportProgress({
          percent: 32,
          phase: "inferring",
          message: "CUDA 显存不足，正在自动回退至 CPU 重新推理…",
        })
        const cpuRes = await this.runSingleAttempt(request, "cpu", true)
        return { ...cpuRes, fellBackToCpu: true }
      }
      throw err
    }
  }

  private async runSingleAttempt(
    request: AiProviderSegmentationRequest,
    effectiveDevice: string,
    isFallback: boolean,
  ): Promise<AiProviderSegmentationResult> {
    if (this.runAdapterOverride) {
      return this.runAdapterOverride(request, effectiveDevice)
    }

    const adapterScript = resolve(
      this.repoRoot,
      "engine",
      "ai-adapters",
      "run_segmentation_adapter.py",
    )
    if (!existsSync(adapterScript)) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        "Managed AI segmentation adapter script (engine/ai-adapters/run_segmentation_adapter.py) is missing.",
      )
    }

    const manifestPath = join(request.stagingDir, "ai-input-manifest.json")
    const outDir = join(request.stagingDir, isFallback ? "ai-out-cpu" : "ai-out")
    mkdirSync(outDir, { recursive: true })

    writeFileSync(
      manifestPath,
      JSON.stringify({
        modelId: request.modelSpec.id,
        backend: request.backend,
        device: effectiveDevice,
        volumePath: request.volumePath,
        dimensionsXYZ: request.regularGrid.dimensionsXYZ,
        voxelToWorld: request.regularGrid.voxelToWorld,
        dtype: request.volumeDtype,
        ...(request.rescaleSlope !== undefined
          ? { rescaleSlope: request.rescaleSlope }
          : {}),
        ...(request.rescaleIntercept !== undefined
          ? { rescaleIntercept: request.rescaleIntercept }
          : {}),
        ...(request.sliceRescale ? { sliceRescale: request.sliceRescale } : {}),
      }),
      "utf8",
    )

    const py =
      request.backend === "heuristic-smoke"
        ? resolveSpatialPythonExecutable(this.repoRoot)
        : resolveTotalSegPythonExecutable(this.repoRoot)

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: "1",
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8:replace",
      TOTALSEG_WEIGHTS_PATH: this.getWeightsRoot(),
    }

    const outcome = await this.spawnAdapterProcess({
      command: py.command,
      args: [
        ...py.baseArgs,
        adapterScript,
        "--manifest",
        manifestPath,
        "--output-dir",
        outDir,
      ],
      cwd: py.cwd,
      env,
      resultPrefix: RESULT_PREFIX,
      signal: request.signal,
      reportProgress: request.reportProgress,
    })

    if (!outcome.result) {
      throw new CoreStoreError(
        "WORKER_FAILED",
        "AI segmentation adapter exited cleanly without returning a result payload.",
      )
    }

    const raw = outcome.result
    const rawSegs = Array.isArray(raw.segments)
      ? (raw.segments as Array<Record<string, unknown>>)
      : []

    const segments: AiProviderPredictedMask[] = rawSegs.map((s, idx) => {
      const fileName = typeof s.fileName === "string" ? s.fileName : null
      const isEmpty = Boolean(s.empty) || Number(s.voxelCount ?? 0) === 0
      const dims = Array.isArray(s.dimensionsXYZ)
        ? ([
            Number(s.dimensionsXYZ[0]),
            Number(s.dimensionsXYZ[1]),
            Number(s.dimensionsXYZ[2]),
          ] as const)
        : request.regularGrid.dimensionsXYZ
      const off = Array.isArray(s.offsetIjk)
        ? ([
            Number(s.offsetIjk[0]),
            Number(s.offsetIjk[1]),
            Number(s.offsetIjk[2]),
          ] as const)
        : ([0, 0, 0] as const)
      return {
        segmentId: String(s.segmentId ?? `pred-seg-${idx + 1}`),
        segmentNumber: Number(s.segmentNumber ?? idx + 1),
        label: String(s.label ?? `Segment ${idx + 1}`),
        empty: isEmpty,
        voxelCount: Number(s.voxelCount ?? 0),
        maskFilePath: !isEmpty && fileName ? join(outDir, fileName) : null,
        fileName: !isEmpty ? fileName : null,
        sha256: !isEmpty && typeof s.sha256 === "string" ? s.sha256 : null,
        byteLength: !isEmpty ? Number(s.byteLength ?? 0) : 0,
        dimensionsXYZ: dims,
        offsetIjk: off,
      }
    })

    const nonEmptyCount = segments.filter((s) => !s.empty && s.voxelCount > 0).length
    const predictionStatus =
      nonEmptyCount === 0
        ? "empty"
        : nonEmptyCount < segments.length
          ? "partial-empty"
          : "ok"

    return {
      algorithmName: String(raw.algorithmName ?? "TotalSegmentator"),
      modelId: String(raw.modelId ?? request.modelSpec.id),
      modelVersion: String(raw.modelVersion ?? "1.0.0"),
      deviceUsed: String(raw.deviceUsed ?? effectiveDevice),
      fellBackToCpu: isFallback,
      durationMs: Number(raw.durationMs ?? 0),
      predictionStatus,
      segments,
      parameters: {
        backend: request.backend,
        device: effectiveDevice,
        requiredDatasets: request.modelSpec.requiredDatasets.map((d) => d.datasetId),
      },
    }
  }

  private spawnAdapterProcess(params: {
    readonly command: string
    readonly args: string[]
    readonly cwd: string
    readonly env?: NodeJS.ProcessEnv
    readonly resultPrefix: string
    readonly signal: AbortSignal
    readonly reportProgress: (progress: {
      percent: number
      phase: string
      message?: string
    }) => void
  }): Promise<{ result: Record<string, unknown> | null }> {
    return new Promise((resolvePromise, rejectPromise) => {
      if (params.signal.aborted) {
        rejectPromise(
          new CoreStoreError("CANCELLED", "AI adapter process cancelled before spawn."),
        )
        return
      }

      const child = spawn(params.command, params.args, {
        cwd: params.cwd,
        env: params.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      })
      this.activeChildren.add(child)

      let settled = false
      let cancelled = false
      let parsedResult: Record<string, unknown> | null = null
      let structuredError: {
        code: string
        message: string
        details?: Record<string, unknown>
      } | null = null
      let stderrSnippet = ""

      const onAbort = () => {
        cancelled = true
        killProcessTree(child)
      }
      params.signal.addEventListener("abort", onAbort, { once: true })

      const finish = (err: Error | null) => {
        if (settled) return
        settled = true
        params.signal.removeEventListener("abort", onAbort)
        this.activeChildren.delete(child)
        if (err) {
          rejectPromise(err)
        } else {
          resolvePromise({ result: parsedResult })
        }
      }

      const stdoutDecoder = new StringDecoder("utf8")
      const stderrDecoder = new StringDecoder("utf8")
      let stdoutBuf = ""
      let stderrBuf = ""

      const handleStdoutLine = (rawLine: string) => {
        const line = rawLine.trim()
        if (!line) return
        if (line.startsWith(params.resultPrefix)) {
          try {
            parsedResult = JSON.parse(
              line.slice(params.resultPrefix.length),
            ) as Record<string, unknown>
          } catch {
            // ignore malformed JSON
          }
          return
        }
        if (line.startsWith(ERROR_PREFIX)) {
          try {
            structuredError = JSON.parse(
              line.slice(ERROR_PREFIX.length),
            ) as {
              code: string
              message: string
              details?: Record<string, unknown>
            }
          } catch {
            // ignore
          }
          return
        }
        if (line.startsWith("{")) {
          try {
            const msg = JSON.parse(line) as {
              type?: unknown
              percent?: unknown
              phase?: unknown
              message?: unknown
            }
            if (msg.type === "progress" && typeof msg.percent === "number") {
              params.reportProgress({
                percent: Math.max(0, Math.min(99, Math.round(msg.percent))),
                phase: typeof msg.phase === "string" ? msg.phase : "inferring",
                ...(typeof msg.message === "string"
                  ? {
                      message: sanitizePublicMessage(
                        msg.message,
                        "Running AI adapter...",
                      ),
                    }
                  : {}),
              })
            }
          } catch {
            // ignore non-JSON stdout
          }
        }
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += stdoutDecoder.write(chunk)
        const parts = stdoutBuf.split(/\r\n|\n|\r/)
        stdoutBuf = parts.pop() ?? ""
        for (const p of parts) handleStdoutLine(p)
      })

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += stderrDecoder.write(chunk)
        if (stderrBuf.length > 4096) {
          stderrBuf = stderrBuf.slice(-4096)
        }
        stderrSnippet = stderrBuf
      })

      child.once("error", (err) => {
        finish(
          new CoreStoreError(
            "WORKER_UNAVAILABLE",
            sanitizePublicMessage(
              `Failed to launch AI adapter process: ${err.message}`,
              "Failed to launch AI adapter process.",
            ),
            { retryable: true },
          ),
        )
      })

      child.once("exit", (code) => {
        stdoutBuf += stdoutDecoder.end()
        stderrBuf += stderrDecoder.end()
        if (stdoutBuf.trim()) handleStdoutLine(stdoutBuf)
        if (stderrBuf.trim()) stderrSnippet = stderrBuf

        if (cancelled || params.signal.aborted) {
          finish(
            new CoreStoreError(
              "CANCELLED",
              "AI inference process tree terminated on cancellation.",
              { retryable: false },
            ),
          )
          return
        }

        if (code === 0) {
          finish(null)
          return
        }

        const combinedLower = `${structuredError?.message ?? ""} ${stderrSnippet}`.toLowerCase()
        if (
          structuredError?.code === "CUDA_OOM" ||
          (combinedLower.includes("out of memory") &&
            (combinedLower.includes("cuda") || combinedLower.includes("gpu")))
        ) {
          finish(
            new CoreStoreError(
              "LIMIT_EXCEEDED",
              "CUDA GPU ran out of memory during specialized AI inference.",
              {
                retryable: true,
                details: { reason: "CUDA_OOM" },
                suggestions: [
                  "Retry with fallbackToCpu: true or device: 'cpu', or free GPU memory before re-running.",
                ],
              },
            ),
          )
          return
        }

        const errCode =
          structuredError?.code === "WORKER_UNAVAILABLE"
            ? "WORKER_UNAVAILABLE"
            : structuredError?.code === "UNSUPPORTED_OPERATION"
              ? "UNSUPPORTED_OPERATION"
              : "WORKER_FAILED"
        finish(
          new CoreStoreError(
            errCode,
            sanitizePublicMessage(
              structuredError?.message ||
                stderrSnippet.split(/\r?\n/).find((l) => l.trim()) ||
                `AI adapter exited with code ${String(code)}.`,
              `AI adapter exited with code ${String(code)}.`,
            ),
            {
              retryable: false,
              ...(structuredError?.details ? { details: structuredError.details } : {}),
            },
          ),
        )
      })
    })
  }

  close(): void {
    for (const child of [...this.activeChildren]) {
      killProcessTree(child)
    }
    this.activeChildren.clear()
  }
}
