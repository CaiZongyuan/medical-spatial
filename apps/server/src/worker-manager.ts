import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import {
  type ApiError,
  type GeometryProbeRequest,
  type GeometryProbeRuntimeResult,
  SCHEMA_VERSION,
  WORKER_PROTOCOL_VERSION,
  WorkerAlgorithmApplyMaskRequestSchema,
  WorkerAlgorithmApplyMaskResponseSchema,
  WorkerAlgorithmApplyMaskSetRequestSchema,
  WorkerAlgorithmApplyMaskSetResponseSchema,
  WorkerAlgorithmReadRoiRequestSchema,
  WorkerAlgorithmReadRoiResponseSchema,
  WorkerAnnotationApplyContourRequestSchema,
  WorkerAnnotationApplyContourResponseSchema,
  WorkerAnnotationApplyStrokeRequestSchema,
  WorkerAnnotationApplyStrokeResponseSchema,
  WorkerDicomDecodeCtRequestSchema,
  WorkerDicomDecodeCtResponseSchema,
  type WorkerExportMeshPayload,
  WorkerExportMeshRequestSchema,
  WorkerExportMeshResponseSchema,
  type WorkerExportNiftiPayload,
  WorkerExportNiftiRequestSchema,
  WorkerExportNiftiResponseSchema,
  type WorkerExportSegPayload,
  WorkerExportSegRequestSchema,
  WorkerExportSegResponseSchema,
  type WorkerExportVolumeNiftiPayload,
  WorkerExportVolumeNiftiRequestSchema,
  WorkerExportVolumeNiftiResponseSchema,
  WorkerErrorResponseSchema,
  WorkerGeometryProbeResponseSchema,
  WorkerHistoryApplyPatchRequestSchema,
  WorkerHistoryApplyPatchResponseSchema,
  WorkerHistoryCompactRequestSchema,
  WorkerHistoryCompactResponseSchema,
  WorkerHistoryDiffRequestSchema,
  WorkerHistoryDiffResponseSchema,
  type WorkerImageCropPayload,
  WorkerImageCropRequestSchema,
  WorkerImageCropResponseSchema,
  type WorkerImageMontagePayload,
  WorkerImageMontageRequestSchema,
  WorkerImageMontageResponseSchema,
  type WorkerImageOverviewPayload,
  WorkerImageOverviewRequestSchema,
  WorkerImageOverviewResponseSchema,
  type WorkerImageSamplePayload,
  WorkerImageSampleRequestSchema,
  WorkerImageSampleResponseSchema,
  type WorkerImageSlicePayload,
  WorkerImageSliceRequestSchema,
  WorkerImageSliceResponseSchema,
  WorkerNiftiDecodeMaskSetRequestSchema,
  WorkerNiftiDecodeMaskSetResponseSchema,
  WorkerNiftiDecodeVolumeRequestSchema,
  WorkerNiftiDecodeVolumeResponseSchema,
  WorkerNiftiInspectHeaderRequestSchema,
  WorkerNiftiInspectHeaderResponseSchema,
  WorkerOperationRequestSchema,
  type WorkerProbeComputeData,
  WorkerProbeComputeRequestSchema,
  WorkerProbeComputeResponseSchema,
  WorkerProbeRequestSchema,
  WorkerProbeResponseSchema,
  type WorkerProgressMessage,
  WorkerProgressMessageSchema,
  WorkerSegImportRequestSchema,
  WorkerSegImportResponseSchema,
  WorkerSegReadMaskRequestSchema,
  WorkerSegReadMaskResponseSchema,
  WorkerSegmentationApplyPatchRequestSchema,
  WorkerSegmentationApplyPatchResponseSchema,
  WorkerSegmentationBooleanRequestSchema,
  WorkerSegmentationBooleanResponseSchema,
  WorkerSegmentationComponentsRequestSchema,
  WorkerSegmentationComponentsResponseSchema,
  type WorkerSegmentationFilterIslandsData,
  type WorkerSegmentationFilterIslandsPayload,
  WorkerSegmentationFilterIslandsRequestSchema,
  WorkerSegmentationFilterIslandsResponseSchema,
  type WorkerSegmentationInterpolateData,
  type WorkerSegmentationInterpolatePayload,
  WorkerSegmentationInterpolateRequestSchema,
  WorkerSegmentationInterpolateResponseSchema,
  type WorkerSegmentationMorphologyData,
  type WorkerSegmentationMorphologyPayload,
  WorkerSegmentationMorphologyRequestSchema,
  WorkerSegmentationMorphologyResponseSchema,
  type WorkerSegmentationOverlayPayload,
  WorkerSegmentationOverlayRequestSchema,
  WorkerSegmentationOverlayResponseSchema,
  type WorkerSegmentationRegionGrowData,
  type WorkerSegmentationRegionGrowPayload,
  WorkerSegmentationRegionGrowRequestSchema,
  WorkerSegmentationRegionGrowResponseSchema,
  type WorkerSpatialDistancePointPayload,
  WorkerSpatialDistancePointRequestSchema,
  WorkerSpatialDistancePointResponseSchema,
  type WorkerSpatialDistanceSurfacePayload,
  WorkerSpatialDistanceSurfaceRequestSchema,
  WorkerSpatialDistanceSurfaceResponseSchema,
  type WorkerSpatialImportFlirtData,
  type WorkerSpatialImportFlirtPayload,
  WorkerSpatialImportFlirtRequestSchema,
  WorkerSpatialImportFlirtResponseSchema,
  WorkerSpatialReconstructRequestSchema,
  WorkerSpatialReconstructResponseSchema,
  type WorkerSpatialRegisterData,
  type WorkerSpatialRegisterPayload,
  WorkerSpatialRegisterRequestSchema,
  WorkerSpatialRegisterResponseSchema,
  type WorkerSpatialResamplePayload,
  WorkerSpatialResampleRequestSchema,
  WorkerSpatialResampleResponseSchema,
  WorkerSpatialSplitByPlaneRequestSchema,
  WorkerSpatialSplitByPlaneResponseSchema,
  type WorkerSpatialTransformPointPayload,
  WorkerSpatialTransformPointRequestSchema,
  WorkerSpatialTransformPointResponseSchema,
  WorkerSpatialVolumeRequestSchema,
  WorkerSpatialVolumeResponseSchema,
  type WorkerVascularTerritoryData,
  type WorkerVascularTerritoryPayload,
  WorkerVascularTerritoryRequestSchema,
  WorkerVascularTerritoryResponseSchema,
  type HealthData,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import type {
  AlgorithmApplyMaskSetWorkerRequest,
  AlgorithmApplyMaskSetWorkerResult,
  AlgorithmApplyMaskWorkerRequest,
  AlgorithmApplyMaskWorkerResult,
  AlgorithmGatewayWorkerAdapter,
  AlgorithmReadRoiWorkerRequest,
  AlgorithmReadRoiWorkerResult,
  AnnotationApplyStrokeWorkerRequest,
  AnnotationApplyStrokeWorkerResult,
  AnnotationWorkerAdapter,
  DicomCtDecodeWorkerAdapter,
  DicomCtDecodeWorkerRequest,
  DicomCtDecodeWorkerResult,
  ExportMeshWorkerResult,
  ExportNiftiWorkerResult,
  ExportSegWorkerResult,
  ExportVolumeNiftiWorkerResult,
  ExportWorkerAdapter,
  HistoryApplyPatchWorkerRequest,
  HistoryApplyPatchWorkerResult,
  HistoryCompactCheckpointWorkerRequest,
  HistoryCompactCheckpointWorkerResult,
  HistoryDiffWorkerRequest,
  HistoryDiffWorkerResult,
  HistoryWorkerAdapter,
  NiftiDecodeMaskSetWorkerRequest,
  NiftiDecodeMaskSetWorkerResult,
  NiftiDecodeVolumeWorkerRequest,
  NiftiDecodeVolumeWorkerResult,
  NiftiInspectHeaderWorkerRequest,
  NiftiInspectHeaderWorkerResult,
  NiftiWorkerAdapter,
  ObservationMontageWorkerResult,
  ObservationOverlayWorkerResult,
  ObservationOverviewWorkerResult,
  ObservationRenderWorkerResult,
  ObservationSampleWorkerResult,
  ObservationWorkerAdapter,
  P1SpatialWorkerAdapter,
  ProbeComputeWorkerAdapter,
  ProbeComputeWorkerRequest,
  ProbeComputeWorkerResult,
  SegImportWorkerAdapter,
  SegImportWorkerRequest,
  SegImportWorkerResult,
  SegReadMaskWorkerAdapter,
  SegReadMaskWorkerRequest,
  SegReadMaskWorkerResult,
  SegmentOpsApplyContourWorkerRequest,
  SegmentOpsApplyContourWorkerResult,
  SegmentOpsApplyPatchWorkerRequest,
  SegmentOpsApplyPatchWorkerResult,
  SegmentOpsWorkerAdapter,
  SegmentationBooleanWorkerRequest,
  SegmentationBooleanWorkerResult,
  SegmentationComponentsWorkerRequest,
  SegmentationComponentsWorkerResult,
  SpatialBooleanWorkerAdapter,
  SpatialDistancePointWorkerResult,
  SpatialDistanceSurfaceWorkerResult,
  SpatialDistanceWorkerAdapter,
  SpatialReconstructWorkerAdapter,
  SpatialReconstructWorkerRequest,
  SpatialReconstructWorkerResult,
  SpatialResampleWorkerResult,
  SpatialSplitByPlaneWorkerRequest,
  SpatialSplitByPlaneWorkerResult,
  SpatialSplitWorkerAdapter,
  SpatialTransformPointWorkerResult,
  SpatialTransformWorkerAdapter,
  SpatialVolumeWorkerAdapter,
  SpatialVolumeWorkerRequest,
  SpatialVolumeWorkerResult,
  WorkerP1CallOptions,
  WorkerP1Result,
} from "@medical-spatial/core"
import {
  type WorkerPoolTelemetrySnapshot,
  type WorkerScheduler,
  buildThreadLimitEnv,
  computeNativeThreadBudget,
} from "./worker-scheduler.js"

export type WorkerPoolKind = "interactive" | "background"

export type WorkerHealth = HealthData["worker"]

export type WorkerGeometryProbeCallResult =
  | { ok: true; result: GeometryProbeRuntimeResult }
  | { ok: false; error: ApiError }

export interface WorkerCommandSpec {
  command: string
  args: string[]
  cwd?: string
}

export interface WorkerManagerOptions {
  persistent?: boolean
  commandSpec?: WorkerCommandSpec
  envOverrides?: Record<string, string | undefined>
  probeTimeoutMs?: number
  logger?: (line: string) => void
  onWorkerSpawn?: (pid: number, pool?: WorkerPoolKind) => void
  scheduler?: WorkerScheduler
  maxNativeThreads?: number
}

interface PendingRequest {
  resolve: (line: string) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  onProgress?: (msg: WorkerProgressMessage) => void
}

interface WorkerProcessHandle {
  readonly child: ChildProcessWithoutNullStreams
  readonly pid: number
  readonly pool: WorkerPoolKind
  readonly exited: Promise<void>
  sendRequest(
    payload: Record<string, unknown>,
    timeoutMs: number,
    options?: { onProgress?: (msg: WorkerProgressMessage) => void },
  ): Promise<string>
  terminate(options?: { force?: boolean }): Promise<void>
}

function findRepoRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(resolve(current, "pnpm-workspace.yaml"))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return process.cwd()
}

export function resolveDefaultWorkerCommand(): WorkerCommandSpec {
  const custom = process.env.MS_WORKER_COMMAND?.trim()
  if (custom) {
    if (custom.startsWith("[")) {
      const parsed = JSON.parse(custom) as unknown
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((part) => typeof part === "string")
      ) {
        return { command: parsed[0], args: parsed.slice(1) }
      }
    }
    const parts = custom.split(/\s+/).filter(Boolean)
    return { command: parts[0], args: parts.slice(1) }
  }

  const repoRoot = findRepoRoot()
  const engineDir = resolve(repoRoot, "engine", "spatial")
  const winPython = resolve(engineDir, ".venv", "Scripts", "python.exe")
  const posixPython = resolve(engineDir, ".venv", "bin", "python")

  if (existsSync(winPython)) {
    return {
      command: winPython,
      args: ["-m", "medical_spatial_engine.worker"],
      cwd: engineDir,
    }
  }
  if (existsSync(posixPython)) {
    return {
      command: posixPython,
      args: ["-m", "medical_spatial_engine.worker"],
      cwd: engineDir,
    }
  }

  return {
    command: "uv",
    args: [
      "run",
      "--directory",
      engineDir,
      "--locked",
      "--no-sync",
      "python",
      "-m",
      "medical_spatial_engine.worker",
    ],
    cwd: repoRoot,
  }
}

function degradedWorker(
  code: NonNullable<WorkerHealth["degradedReason"]>["code"],
  message: string,
  protocolVersion: number | null = null,
): WorkerHealth {
  return {
    status: "degraded",
    protocolVersion,
    expectedProtocolVersion: WORKER_PROTOCOL_VERSION,
    degradedReason: {
      code,
      message: sanitizePublicMessage(
        message,
        "Spatial worker is degraded; check server logs for diagnostics.",
      ),
    },
  }
}

function parseWorkerProbeLine(rawLine: string): WorkerHealth {
  let decoded: unknown
  try {
    decoded = JSON.parse(rawLine)
  } catch {
    return degradedWorker(
      "WORKER_INVALID_RESPONSE",
      "Spatial worker returned malformed JSON.",
    )
  }

  const parsedOk = WorkerProbeResponseSchema.safeParse(decoded)
  if (parsedOk.success) {
    const data = parsedOk.data
    if (data.protocolVersion !== WORKER_PROTOCOL_VERSION) {
      return degradedWorker(
        "WORKER_PROTOCOL_MISMATCH",
        `Spatial worker protocol version ${data.protocolVersion} is incompatible with Core protocol version ${WORKER_PROTOCOL_VERSION}.`,
        data.protocolVersion,
      )
    }

    return {
      status: "ok",
      protocolVersion: data.protocolVersion,
      expectedProtocolVersion: WORKER_PROTOCOL_VERSION,
      engineVersion: data.engineVersion,
      pythonVersion: data.pythonVersion,
      libraries: data.libraries,
      ...(data.loadedHeavyModules
        ? { loadedHeavyModules: data.loadedHeavyModules }
        : {}),
      ...(data.threadBudget ? { threadBudget: data.threadBudget } : {}),
      ...(data.workerPool ? { workerPool: data.workerPool } : {}),
    }
  }

  const parsedErr = WorkerErrorResponseSchema.safeParse(decoded)
  if (parsedErr.success) {
    return degradedWorker(
      "WORKER_UNAVAILABLE",
      sanitizePublicMessage(
        parsedErr.data.error.message,
        "Spatial worker reported an internal probe error.",
      ),
    )
  }

  return degradedWorker(
    "WORKER_INVALID_RESPONSE",
    "Spatial worker probe payload did not match expected schema.",
  )
}

export class WorkerManager
  implements
    ProbeComputeWorkerAdapter,
    DicomCtDecodeWorkerAdapter,
    SegImportWorkerAdapter,
    SegReadMaskWorkerAdapter,
    NiftiWorkerAdapter,
    AnnotationWorkerAdapter,
    HistoryWorkerAdapter,
    SegmentOpsWorkerAdapter,
    ObservationWorkerAdapter,
    SpatialVolumeWorkerAdapter,
    SpatialReconstructWorkerAdapter,
    SpatialBooleanWorkerAdapter,
    SpatialSplitWorkerAdapter,
    SpatialDistanceWorkerAdapter,
    SpatialTransformWorkerAdapter,
    P1SpatialWorkerAdapter,
    AlgorithmGatewayWorkerAdapter,
    ExportWorkerAdapter
{
  private readonly persistent: boolean
  private readonly commandSpec?: WorkerCommandSpec
  private readonly envOverrides: Record<string, string | undefined>
  private readonly probeTimeoutMs: number
  private readonly logger: (line: string) => void
  private readonly onWorkerSpawn?: (pid: number, pool?: WorkerPoolKind) => void
  private readonly scheduler?: WorkerScheduler
  private readonly maxNativeThreads: number

  private interactiveProcess: WorkerProcessHandle | null = null
  private interactiveSpawnPromise: Promise<WorkerProcessHandle> | null = null
  private interactiveUnexpectedExit = false
  private interactiveLoadedHeavyModules: string[] = []

  private backgroundProcess: WorkerProcessHandle | null = null
  private backgroundSpawnPromise: Promise<WorkerProcessHandle> | null = null
  private backgroundUnexpectedExit = false
  private activeBackgroundHandle: WorkerProcessHandle | null = null

  private recoverPromise: Promise<WorkerHealth> | null = null
  private closePromise: Promise<void> | null = null
  private ephemeralProcesses = new Set<WorkerProcessHandle>()

  private sequence = 0
  private closed = false

  constructor(options: WorkerManagerOptions = {}) {
    this.persistent = options.persistent ?? true
    this.commandSpec = options.commandSpec
    this.envOverrides = options.envOverrides ?? {}
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5000
    this.logger =
      options.logger ?? ((line: string) => process.stderr.write(`${line}\n`))
    this.onWorkerSpawn = options.onWorkerSpawn
    this.scheduler = options.scheduler
    this.maxNativeThreads =
      options.maxNativeThreads ??
      options.scheduler?.threadBudget.maxNativeThreads ??
      computeNativeThreadBudget().maxNativeThreads

    this.scheduler?.bindWorkerManager({
      onCancelActiveBackgroundJob: () => {
        void this.forceStopActiveBackgroundWorker()
      },
      getWorkerPoolSnapshot: () => this.getPoolSnapshot(),
    })
  }

  getInteractiveWorkerPid(): number | null {
    return this.interactiveProcess?.pid ?? null
  }

  getBackgroundWorkerPid(): number | null {
    return (
      this.activeBackgroundHandle?.pid ?? this.backgroundProcess?.pid ?? null
    )
  }

  getWorkerPid(): number | null {
    return this.getBackgroundWorkerPid() ?? this.getInteractiveWorkerPid()
  }

  getMaxNativeThreads(): number {
    return this.maxNativeThreads
  }

  getPoolSnapshot(): WorkerPoolTelemetrySnapshot {
    return {
      interactiveWorkerPid: this.getInteractiveWorkerPid(),
      backgroundWorkerPid: this.getBackgroundWorkerPid(),
      interactivePoolLazyModulesLoaded: [...this.interactiveLoadedHeavyModules],
    }
  }

  private getEffectiveCommand(): WorkerCommandSpec {
    return this.commandSpec ?? resolveDefaultWorkerCommand()
  }

  private buildEnv(pool: WorkerPoolKind): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...buildThreadLimitEnv(this.maxNativeThreads),
      MS_WORKER_POOL: pool,
    }
    for (const [key, value] of Object.entries(this.envOverrides)) {
      if (value === undefined) {
        delete env[key]
      } else {
        env[key] = value
      }
    }
    return env
  }

  private spawnWorkerProcess(
    pool: WorkerPoolKind,
    onUnexpectedExit?: (
      handle: WorkerProcessHandle,
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => void,
  ): Promise<WorkerProcessHandle> {
    const spec = this.getEffectiveCommand()

    return new Promise((resolveSpawn, rejectSpawn) => {
      let settled = false
      let intentionalClose = false
      const pending = new Map<string, PendingRequest>()

      const rejectAll = (reason: string) => {
        for (const [id, entry] of pending.entries()) {
          clearTimeout(entry.timer)
          entry.reject(new Error(reason))
          pending.delete(id)
        }
      }

      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: this.buildEnv(pool),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })

      let resolveExited!: () => void
      const exited = new Promise<void>((res) => {
        resolveExited = res
      })

      const rl = createInterface({ input: child.stdout })
      rl.on("line", (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let id: string | null = null
        let parsedObj: { id?: unknown; type?: unknown } | null = null
        try {
          parsedObj = JSON.parse(trimmed) as { id?: unknown; type?: unknown }
          if (typeof parsedObj.id === "string") {
            id = parsedObj.id
          }
        } catch {
          // handled by caller
        }
        if (id && pending.has(id)) {
          const req = pending.get(id)!
          if (parsedObj?.type === "progress") {
            const progressParsed = WorkerProgressMessageSchema.safeParse(parsedObj)
            if (progressParsed.success) {
              try {
                req.onProgress?.(progressParsed.data)
              } catch {
                // isolate progress callback errors
              }
            }
            return
          }
          pending.delete(id)
          clearTimeout(req.timer)
          req.resolve(trimmed)
        }
      })

      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim()
        if (text) {
          this.logger(`[spatial-worker:${pool}:stderr] ${text}`)
        }
      })

      let terminatePromise: Promise<void> | null = null
      let handle!: WorkerProcessHandle

      child.once("error", (err) => {
        rl.close()
        rejectAll("Worker process error")
        resolveExited()
        if (!settled) {
          settled = true
          rejectSpawn(err)
        }
      })

      child.once("spawn", () => {
        const pid = child.pid!
        const forceKillTree = () => {
          if (
            process.platform === "win32" &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            try {
              const killer = spawn(
                "taskkill",
                ["/F", "/T", "/PID", String(pid)],
                {
                  stdio: "ignore",
                  windowsHide: true,
                },
              )
              killer.unref()
              return
            } catch {
              // fallback to child.kill below
            }
          }
          try {
            child.kill("SIGKILL")
          } catch {
            // ignore
          }
        }

        handle = {
          child,
          pid,
          pool,
          exited,
          sendRequest: (payload, timeoutMs, sendOptions) => {
            const id = String(payload.id)
            return new Promise((resolveReq, rejectReq) => {
              const timer = setTimeout(() => {
                pending.delete(id)
                rejectReq(new Error("WORKER_TIMEOUT"))
              }, timeoutMs)

              pending.set(id, {
                resolve: resolveReq,
                reject: rejectReq,
                timer,
                onProgress: sendOptions?.onProgress,
              })

              try {
                child.stdin.write(`${JSON.stringify(payload)}\n`)
              } catch (err) {
                clearTimeout(timer)
                pending.delete(id)
                rejectReq(err instanceof Error ? err : new Error("Write failed"))
              }
            })
          },
          terminate: (termOpts?: { force?: boolean }) => {
            if (termOpts?.force) {
              intentionalClose = true
              rejectAll("Worker forcefully terminated")
              forceKillTree()
            }
            if (terminatePromise) return terminatePromise
            intentionalClose = true
            rejectAll(
              termOpts?.force
                ? "Worker forcefully terminated"
                : "Worker shutting down",
            )
            terminatePromise = (async () => {
              if (child.exitCode !== null || child.signalCode !== null) {
                await exited
                return
              }
              if (termOpts?.force) {
                forceKillTree()
                await exited
                return
              }
              const killTimer = setTimeout(() => {
                forceKillTree()
              }, 1500)
              try {
                const shutdownId = `shutdown-${++this.sequence}`
                child.stdin.write(
                  `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, id: shutdownId, type: "shutdown" })}\n`,
                )
                child.stdin.end()
              } catch {
                try {
                  child.kill("SIGTERM")
                } catch {
                  // ignore
                }
              }
              await exited
              clearTimeout(killTimer)
            })()
            return terminatePromise
          },
        }

        if (!settled) {
          settled = true
          this.onWorkerSpawn?.(pid, pool)
          this.logger(`[core-server] spatial ${pool} worker started (pid=${pid})`)
          resolveSpawn(handle)
        }
      })

      child.once("exit", (code, signal) => {
        rl.close()
        rejectAll("Worker exited before responding")
        if (!intentionalClose && handle) {
          onUnexpectedExit?.(handle, code, signal)
        }
        resolveExited()
      })
    })
  }

  private async ensureInteractiveProcess(): Promise<WorkerProcessHandle> {
    if (this.interactiveProcess) {
      return this.interactiveProcess
    }
    if (this.interactiveSpawnPromise) {
      return this.interactiveSpawnPromise
    }

    const pendingSpawn = this.spawnWorkerProcess(
      "interactive",
      (handle, code, signal) => {
        if (this.interactiveProcess === handle) {
          this.interactiveProcess = null
          this.interactiveLoadedHeavyModules = []
          if (!this.closed) {
            this.interactiveUnexpectedExit = true
            this.logger(
              `[core-server] spatial interactive worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
            )
          }
        }
      },
    )
      .then(async (handle) => {
        if (this.closed) {
          await handle.terminate()
          throw new Error("WorkerManager closed during interactive spawn")
        }
        this.interactiveProcess = handle
        this.interactiveUnexpectedExit = false
        this.interactiveLoadedHeavyModules = []
        return handle
      })
      .finally(() => {
        if (this.interactiveSpawnPromise === pendingSpawn) {
          this.interactiveSpawnPromise = null
        }
      })

    this.interactiveSpawnPromise = pendingSpawn
    return pendingSpawn
  }

  private async ensureBackgroundProcess(): Promise<WorkerProcessHandle> {
    if (this.backgroundProcess) {
      return this.backgroundProcess
    }
    if (this.backgroundSpawnPromise) {
      return this.backgroundSpawnPromise
    }

    const pendingSpawn = this.spawnWorkerProcess(
      "background",
      (handle, code, signal) => {
        if (this.backgroundProcess === handle) {
          this.backgroundProcess = null
        }
        if (this.activeBackgroundHandle === handle) {
          this.activeBackgroundHandle = null
        }
        if (!this.closed) {
          this.backgroundUnexpectedExit = true
          this.logger(
            `[core-server] spatial background worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          )
        }
      },
    )
      .then(async (handle) => {
        if (this.closed) {
          await handle.terminate()
          throw new Error("WorkerManager closed during background spawn")
        }
        this.backgroundProcess = handle
        this.backgroundUnexpectedExit = false
        return handle
      })
      .finally(() => {
        if (this.backgroundSpawnPromise === pendingSpawn) {
          this.backgroundSpawnPromise = null
        }
      })

    this.backgroundSpawnPromise = pendingSpawn
    return pendingSpawn
  }

  async forceStopActiveBackgroundWorker(): Promise<void> {
    const target = this.activeBackgroundHandle ?? this.backgroundProcess
    if (!target) return
    if (this.backgroundProcess === target) {
      this.backgroundProcess = null
    }
    if (this.activeBackgroundHandle === target) {
      this.activeBackgroundHandle = null
    }
    this.backgroundUnexpectedExit = false
    await target.terminate({ force: true })
  }

  private async probeProcess(
    proc: WorkerProcessHandle,
    verifyImports: boolean,
  ): Promise<WorkerHealth> {
    const requestId = `probe-${++this.sequence}`
    const request = WorkerProbeRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: requestId,
      type: "probe",
      verifyImports,
    })

    try {
      const rawLine = await proc.sendRequest(request, this.probeTimeoutMs)
      return parseWorkerProbeLine(rawLine)
    } catch (err) {
      const isTimeout = err instanceof Error && err.message === "WORKER_TIMEOUT"
      if (isTimeout) {
        return degradedWorker(
          "WORKER_TIMEOUT",
          "Spatial worker probe timed out before responding.",
        )
      }
      return degradedWorker(
        "WORKER_CRASHED",
        "Spatial worker exited unexpectedly during health probe.",
      )
    }
  }

  private async probeOneShot(verifyImports: boolean): Promise<WorkerHealth> {
    let proc: WorkerProcessHandle
    try {
      proc = await this.spawnWorkerProcess(
        verifyImports ? "background" : "interactive",
      )
    } catch {
      return degradedWorker(
        "WORKER_UNAVAILABLE",
        "Spatial worker process could not be started. Verify the Python environment is synced.",
      )
    }

    this.ephemeralProcesses.add(proc)
    try {
      if (this.closed) {
        return degradedWorker(
          "WORKER_UNAVAILABLE",
          "Spatial worker manager is shutting down.",
        )
      }
      return await this.probeProcess(proc, verifyImports)
    } finally {
      try {
        await proc.terminate()
      } finally {
        this.ephemeralProcesses.delete(proc)
      }
    }
  }

  private async probePersistent(verifyImports: boolean): Promise<WorkerHealth> {
    if (
      (this.interactiveUnexpectedExit &&
        !this.interactiveProcess &&
        !this.interactiveSpawnPromise) ||
      (this.backgroundUnexpectedExit &&
        !this.backgroundProcess &&
        !this.backgroundSpawnPromise)
    ) {
      return degradedWorker(
        "WORKER_CRASHED",
        "Spatial worker exited unexpectedly. Recover the worker to restore availability.",
      )
    }

    // Keep verifyImports=true isolated in an ephemeral process so the persistent interactive
    // worker NEVER eagerly imports VTK or SimpleITK!
    if (verifyImports) {
      return this.probeOneShot(true)
    }

    let proc: WorkerProcessHandle
    try {
      proc = await this.ensureInteractiveProcess()
    } catch {
      return degradedWorker(
        "WORKER_UNAVAILABLE",
        "Spatial worker process could not be started. Verify the Python environment is synced.",
      )
    }

    const health = await this.probeProcess(proc, false)
    if (health.status === "ok" && health.loadedHeavyModules) {
      this.interactiveLoadedHeavyModules = [...health.loadedHeavyModules]
    }
    return health
  }

  async probe(options?: { verifyImports?: boolean }): Promise<WorkerHealth> {
    const verifyImports = options?.verifyImports ?? false
    if (!this.persistent) {
      return this.probeOneShot(verifyImports)
    }
    if (this.recoverPromise) {
      return this.recoverPromise
    }
    return this.probePersistent(verifyImports)
  }

  private parseGeometryProbeLine(
    rawLine: string,
  ): WorkerGeometryProbeCallResult {
    let decoded: unknown
    try {
      decoded = JSON.parse(rawLine)
    } catch {
      return {
        ok: false,
        error: {
          code: "WORKER_FAILED",
          message: "Spatial worker returned malformed JSON for geometry.probe.",
          retryable: true,
        },
      }
    }

    const parsedOk = WorkerGeometryProbeResponseSchema.safeParse(decoded)
    if (parsedOk.success) {
      return { ok: true, result: parsedOk.data.result }
    }

    const parsedErr = WorkerErrorResponseSchema.safeParse(decoded)
    if (parsedErr.success) {
      return {
        ok: false,
        error: {
          ...parsedErr.data.error,
          message: sanitizePublicMessage(
            parsedErr.data.error.message,
            "Spatial worker rejected geometry.probe request.",
          ),
        },
      }
    }

    return {
      ok: false,
      error: {
        code: "WORKER_FAILED",
        message:
          "Spatial worker returned an invalid geometry.probe response schema.",
        retryable: true,
      },
    }
  }

  private async runGeometryProbeOnProcess(
    proc: WorkerProcessHandle,
    payload: GeometryProbeRequest,
  ): Promise<WorkerGeometryProbeCallResult> {
    const requestId = `geo-${++this.sequence}`
    const request = WorkerOperationRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: requestId,
      type: "operation",
      operation: "geometry.probe",
      payload,
    })

    const timeoutMs = Math.max(this.probeTimeoutMs, 15_000)
    try {
      const rawLine = await proc.sendRequest(request, timeoutMs)
      return this.parseGeometryProbeLine(rawLine)
    } catch (err) {
      const isTimeout = err instanceof Error && err.message === "WORKER_TIMEOUT"
      return {
        ok: false,
        error: {
          code: isTimeout ? "WORKER_FAILED" : "WORKER_UNAVAILABLE",
          message: isTimeout
            ? "Spatial worker timed out while executing geometry.probe."
            : "Spatial worker exited unexpectedly during geometry.probe.",
          retryable: true,
        },
      }
    }
  }

  private async withWorkerProcess<
    T extends { ok: true } | { ok: false; error: ApiError },
  >(
    operationLabel: string,
    pool: WorkerPoolKind,
    fn: (proc: WorkerProcessHandle) => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T> {
    if (options?.signal?.aborted) {
      return {
        ok: false,
        error: {
          code: "CANCELLED",
          message: `${operationLabel} was cancelled before worker dispatch.`,
          retryable: false,
        },
      } as T
    }

    const executeOnPool = async (): Promise<T> => {
      if (!this.persistent) {
        let proc: WorkerProcessHandle
        try {
          proc = await this.spawnWorkerProcess(pool)
        } catch {
          return {
            ok: false,
            error: {
              code: "WORKER_UNAVAILABLE",
              message: `Spatial worker process could not be started for ${operationLabel}.`,
              retryable: true,
            },
          } as T
        }

        this.ephemeralProcesses.add(proc)
        if (pool === "background") {
          this.activeBackgroundHandle = proc
        }
        let cancelTerminatePromise: Promise<void> | null = null
        const onAbort = () => {
          if (pool === "background") {
            cancelTerminatePromise = proc.terminate({ force: true })
          }
        }
        options?.signal?.addEventListener("abort", onAbort, { once: true })
        try {
          if (this.closed) {
            return {
              ok: false,
              error: {
                code: "WORKER_UNAVAILABLE",
                message: "Spatial worker manager is shutting down.",
                retryable: true,
              },
            } as T
          }
          if (options?.signal?.aborted) {
            onAbort()
            return {
              ok: false,
              error: {
                code: "CANCELLED",
                message: `${operationLabel} was cancelled before worker execution.`,
                retryable: false,
              },
            } as T
          }
          return await fn(proc)
        } finally {
          options?.signal?.removeEventListener("abort", onAbort)
          try {
            if (cancelTerminatePromise) {
              await cancelTerminatePromise
            } else {
              await proc.terminate()
            }
          } finally {
            if (this.activeBackgroundHandle === proc) {
              this.activeBackgroundHandle = null
            }
            this.ephemeralProcesses.delete(proc)
          }
        }
      }

      if (
        pool === "interactive" &&
        this.interactiveUnexpectedExit &&
        !this.interactiveProcess &&
        !this.interactiveSpawnPromise
      ) {
        return {
          ok: false,
          error: {
            code: "WORKER_UNAVAILABLE",
            message: `Spatial interactive worker exited unexpectedly. Recover the worker before running ${operationLabel}.`,
            retryable: true,
            suggestions: ["Call POST /v1/worker/recover to restart the worker."],
          },
        } as T
      }

      if (
        pool === "background" &&
        this.backgroundUnexpectedExit &&
        !this.backgroundProcess &&
        !this.backgroundSpawnPromise
      ) {
        return {
          ok: false,
          error: {
            code: "WORKER_UNAVAILABLE",
            message: `Spatial background worker exited unexpectedly. Recover the worker before running ${operationLabel}.`,
            retryable: true,
            suggestions: ["Call POST /v1/worker/recover to restart the worker."],
          },
        } as T
      }

      let proc: WorkerProcessHandle
      try {
        proc =
          pool === "interactive"
            ? await this.ensureInteractiveProcess()
            : await this.ensureBackgroundProcess()
      } catch {
        return {
          ok: false,
          error: {
            code: "WORKER_UNAVAILABLE",
            message: `Spatial ${pool} worker process could not be started for ${operationLabel}.`,
            retryable: true,
          },
        } as T
      }

      if (pool === "background") {
        this.activeBackgroundHandle = proc
      }
      let cancelTerminatePromise: Promise<void> | null = null
      const onAbort = () => {
        if (pool === "background") {
          if (this.backgroundProcess === proc) {
            this.backgroundProcess = null
          }
          if (this.activeBackgroundHandle === proc) {
            this.activeBackgroundHandle = null
          }
          this.backgroundUnexpectedExit = false
          cancelTerminatePromise = proc.terminate({ force: true })
        }
      }
      options?.signal?.addEventListener("abort", onAbort, { once: true })

      try {
        if (options?.signal?.aborted) {
          onAbort()
          return {
            ok: false,
            error: {
              code: "CANCELLED",
              message: `${operationLabel} was cancelled; background worker terminated cleanly.`,
              retryable: false,
            },
          } as T
        }
        return await fn(proc)
      } finally {
        options?.signal?.removeEventListener("abort", onAbort)
        if (cancelTerminatePromise) {
          await cancelTerminatePromise
        }
        if (this.activeBackgroundHandle === proc) {
          this.activeBackgroundHandle = null
        }
      }
    }

    if (pool === "interactive" && this.scheduler) {
      return this.scheduler.trackInteractive(executeOnPool)
    }
    return executeOnPool()
  }

  async executeGeometryProbe(
    payload: GeometryProbeRequest,
  ): Promise<WorkerGeometryProbeCallResult> {
    return this.withWorkerProcess("geometry.probe", "background", (proc) =>
      this.runGeometryProbeOnProcess(proc, payload),
    )
  }

  private parseProbeComputeLine(rawLine: string): ProbeComputeWorkerResult {
    let decoded: unknown
    try {
      decoded = JSON.parse(rawLine)
    } catch {
      return {
        ok: false,
        error: {
          code: "WORKER_FAILED",
          message: "Spatial worker returned malformed JSON for probe.compute.",
          retryable: true,
        },
      }
    }

    const parsedOk = WorkerProbeComputeResponseSchema.safeParse(decoded)
    if (parsedOk.success) {
      return { ok: true, data: parsedOk.data.data as WorkerProbeComputeData }
    }

    const parsedErr = WorkerErrorResponseSchema.safeParse(decoded)
    if (parsedErr.success) {
      return {
        ok: false,
        error: {
          ...parsedErr.data.error,
          message: sanitizePublicMessage(
            parsedErr.data.error.message,
            "Spatial worker rejected probe.compute request.",
          ),
        },
      }
    }

    return {
      ok: false,
      error: {
        code: "WORKER_FAILED",
        message: "Spatial worker returned an invalid probe.compute response schema.",
        retryable: true,
      },
    }
  }

  private async runProbeComputeOnProcess(
    proc: WorkerProcessHandle,
    payload: ProbeComputeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ProbeComputeWorkerResult> {
    if (options?.signal?.aborted) {
      return {
        ok: false,
        error: {
          code: "CANCELLED",
          message: "probe.compute was cancelled before worker dispatch.",
          retryable: false,
        },
      }
    }

    const requestId = `probe-compute-${++this.sequence}`
    const request = WorkerProbeComputeRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: requestId,
      type: "operation",
      operation: "probe.compute",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })

    const timeoutMs = Math.max(this.probeTimeoutMs, 15_000)
    try {
      const rawLine = await proc.sendRequest(request, timeoutMs, {
        onProgress: options?.onProgress,
      })
      return this.parseProbeComputeLine(rawLine)
    } catch (err) {
      if (options?.signal?.aborted) {
        return {
          ok: false,
          error: {
            code: "CANCELLED",
            message: "probe.compute was cancelled; background worker stopped.",
            retryable: false,
          },
        }
      }
      const isTimeout = err instanceof Error && err.message === "WORKER_TIMEOUT"
      return {
        ok: false,
        error: {
          code: isTimeout ? "WORKER_FAILED" : "WORKER_UNAVAILABLE",
          message: isTimeout
            ? "Spatial worker timed out while executing probe.compute."
            : "Spatial worker exited unexpectedly during probe.compute.",
          retryable: true,
        },
      }
    }
  }

  async executeProbeCompute(
    payload: ProbeComputeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ProbeComputeWorkerResult> {
    return this.withWorkerProcess(
      "probe.compute",
      "background",
      (proc) => this.runProbeComputeOnProcess(proc, payload, options),
      { signal: options?.signal },
    )
  }

  private parseDicomDecodeCtLine(rawLine: string): DicomCtDecodeWorkerResult {
    let decoded: unknown
    try {
      decoded = JSON.parse(rawLine)
    } catch {
      return {
        ok: false,
        error: {
          code: "WORKER_FAILED",
          message:
            "Spatial worker returned malformed JSON for dicom.decodeCtSeries.",
          retryable: true,
        },
      }
    }

    const parsedOk = WorkerDicomDecodeCtResponseSchema.safeParse(decoded)
    if (parsedOk.success) {
      return { ok: true, result: parsedOk.data.result }
    }

    const parsedErr = WorkerErrorResponseSchema.safeParse(decoded)
    if (parsedErr.success) {
      return {
        ok: false,
        error: {
          ...parsedErr.data.error,
          message: sanitizePublicMessage(
            parsedErr.data.error.message,
            "Spatial worker rejected dicom.decodeCtSeries request.",
          ),
        },
      }
    }

    return {
      ok: false,
      error: {
        code: "WORKER_FAILED",
        message:
          "Spatial worker returned an invalid dicom.decodeCtSeries response schema.",
        retryable: true,
      },
    }
  }

  private async runDicomDecodeCtOnProcess(
    proc: WorkerProcessHandle,
    payload: DicomCtDecodeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<DicomCtDecodeWorkerResult> {
    if (options?.signal?.aborted) {
      return {
        ok: false,
        error: {
          code: "CANCELLED",
          message: "dicom.decodeCtSeries was cancelled before worker dispatch.",
          retryable: false,
        },
      }
    }

    const requestId = `dicom-ct-${++this.sequence}`
    const request = WorkerDicomDecodeCtRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: requestId,
      type: "operation",
      operation: "dicom.decodeCtSeries",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })

    const timeoutMs = Math.max(this.probeTimeoutMs, 120_000)
    try {
      const rawLine = await proc.sendRequest(request, timeoutMs, {
        onProgress: options?.onProgress,
      })
      return this.parseDicomDecodeCtLine(rawLine)
    } catch (err) {
      if (options?.signal?.aborted) {
        return {
          ok: false,
          error: {
            code: "CANCELLED",
            message:
              "dicom.decodeCtSeries was cancelled; background worker stopped.",
            retryable: false,
          },
        }
      }
      const isTimeout = err instanceof Error && err.message === "WORKER_TIMEOUT"
      return {
        ok: false,
        error: {
          code: isTimeout ? "WORKER_FAILED" : "WORKER_UNAVAILABLE",
          message: isTimeout
            ? "Spatial worker timed out while executing dicom.decodeCtSeries."
            : "Spatial worker exited unexpectedly during dicom.decodeCtSeries.",
          retryable: true,
        },
      }
    }
  }

  async executeDicomDecodeCt(
    payload: DicomCtDecodeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<DicomCtDecodeWorkerResult> {
    return this.withWorkerProcess(
      "dicom.decodeCtSeries",
      "background",
      (proc) => this.runDicomDecodeCtOnProcess(proc, payload, options),
      { signal: options?.signal },
    )
  }

  private async runStructuredWorkerOperation<TResult>(params: {
    operation: string
    pool: WorkerPoolKind
    request: Record<string, unknown>
    responseSchema: {
      safeParse(data: unknown):
        | { success: true; data: { result: TResult } }
        | { success: false }
    }
    timeoutMs: number
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    }
  }): Promise<
    { ok: true; result: TResult } | { ok: false; error: ApiError }
  > {
    if (params.options?.signal?.aborted) {
      return {
        ok: false,
        error: {
          code: "CANCELLED",
          message: `${params.operation} was cancelled before worker dispatch.`,
          retryable: false,
        },
      }
    }

    return this.withWorkerProcess(
      params.operation,
      params.pool,
      async (proc) => {
        try {
          const rawLine = await proc.sendRequest(
            params.request,
            params.timeoutMs,
            {
              onProgress: params.options?.onProgress,
            },
          )
          let decoded: unknown
          try {
            decoded = JSON.parse(rawLine)
          } catch {
            return {
              ok: false,
              error: {
                code: "WORKER_FAILED",
                message: `Spatial worker returned malformed JSON for ${params.operation}.`,
                retryable: true,
              },
            }
          }

          const parsedOk = params.responseSchema.safeParse(decoded)
          if (parsedOk.success) {
            return { ok: true, result: parsedOk.data.result }
          }

          const parsedErr = WorkerErrorResponseSchema.safeParse(decoded)
          if (parsedErr.success) {
            return {
              ok: false,
              error: {
                ...parsedErr.data.error,
                message: sanitizePublicMessage(
                  parsedErr.data.error.message,
                  `Spatial worker rejected ${params.operation} request.`,
                ),
              },
            }
          }

          return {
            ok: false,
            error: {
              code: "WORKER_FAILED",
              message: `Spatial worker returned an invalid ${params.operation} response schema.`,
              retryable: true,
            },
          }
        } catch (err) {
          if (params.options?.signal?.aborted) {
            return {
              ok: false,
              error: {
                code: "CANCELLED",
                message: `${params.operation} was cancelled; background worker terminated cleanly.`,
                retryable: false,
              },
            }
          }
          const isTimeout =
            err instanceof Error && err.message === "WORKER_TIMEOUT"
          return {
            ok: false,
            error: {
              code: isTimeout ? "WORKER_FAILED" : "WORKER_UNAVAILABLE",
              message: isTimeout
                ? `Spatial worker timed out while executing ${params.operation}.`
                : `Spatial worker exited unexpectedly during ${params.operation}.`,
              retryable: true,
            },
          }
        }
      },
      { signal: params.options?.signal },
    )
  }

  async executeSegImport(
    payload: SegImportWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SegImportWorkerResult> {
    const request = WorkerSegImportRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `seg-import-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.import",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.import",
      pool: "background",
      request,
      responseSchema: WorkerSegImportResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 120_000),
      options,
    })
  }

  async executeSegReadMask(
    payload: SegReadMaskWorkerRequest,
    options?: {
      signal?: AbortSignal
    },
  ): Promise<SegReadMaskWorkerResult> {
    const request = WorkerSegReadMaskRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `seg-read-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.readMask",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.readMask",
      pool: "interactive",
      request,
      responseSchema: WorkerSegReadMaskResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeNiftiInspectHeader(
    payload: NiftiInspectHeaderWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<NiftiInspectHeaderWorkerResult> {
    const request = WorkerNiftiInspectHeaderRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `nifti-inspect-${++this.sequence}`,
      type: "operation",
      operation: "nifti.inspectHeader",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "nifti.inspectHeader",
      pool: "interactive",
      request,
      responseSchema: WorkerNiftiInspectHeaderResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeNiftiDecodeVolume(
    payload: NiftiDecodeVolumeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<NiftiDecodeVolumeWorkerResult> {
    const request = WorkerNiftiDecodeVolumeRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `nifti-vol-${++this.sequence}`,
      type: "operation",
      operation: "nifti.decodeVolume",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "nifti.decodeVolume",
      pool: "background",
      request,
      responseSchema: WorkerNiftiDecodeVolumeResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 120_000),
      options,
    })
  }

  async executeNiftiDecodeMaskSet(
    payload: NiftiDecodeMaskSetWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<NiftiDecodeMaskSetWorkerResult> {
    const request = WorkerNiftiDecodeMaskSetRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `nifti-mask-${++this.sequence}`,
      type: "operation",
      operation: "nifti.decodeMaskSet",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "nifti.decodeMaskSet",
      pool: "background",
      request,
      responseSchema: WorkerNiftiDecodeMaskSetResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 120_000),
      options,
    })
  }

  async executeAnnotationApplyStroke(
    payload: AnnotationApplyStrokeWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<AnnotationApplyStrokeWorkerResult> {
    const request = WorkerAnnotationApplyStrokeRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `ann-stroke-${++this.sequence}`,
      type: "operation",
      operation: "annotation.applyStroke",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "annotation.applyStroke",
      pool: "interactive",
      request,
      responseSchema: WorkerAnnotationApplyStrokeResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeHistoryApplyPatch(
    payload: HistoryApplyPatchWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<HistoryApplyPatchWorkerResult> {
    const request = WorkerHistoryApplyPatchRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `hist-patch-${++this.sequence}`,
      type: "operation",
      operation: "history.applyPatch",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "history.applyPatch",
      pool: "interactive",
      request,
      responseSchema: WorkerHistoryApplyPatchResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeHistoryDiff(
    payload: HistoryDiffWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<HistoryDiffWorkerResult> {
    const request = WorkerHistoryDiffRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `hist-diff-${++this.sequence}`,
      type: "operation",
      operation: "history.diff",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "history.diff",
      pool: "interactive",
      request,
      responseSchema: WorkerHistoryDiffResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeHistoryCompactCheckpoint(
    payload: HistoryCompactCheckpointWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<HistoryCompactCheckpointWorkerResult> {
    const request = WorkerHistoryCompactRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `hist-compact-${++this.sequence}`,
      type: "operation",
      operation: "history.compactCheckpoint",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "history.compactCheckpoint",
      pool: "background",
      request,
      responseSchema: WorkerHistoryCompactResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 120_000),
      options,
    })
  }

  async executeAnnotationApplyContour(
    payload: SegmentOpsApplyContourWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SegmentOpsApplyContourWorkerResult> {
    const request = WorkerAnnotationApplyContourRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `ann-contour-${++this.sequence}`,
      type: "operation",
      operation: "annotation.applyContour",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "annotation.applyContour",
      pool: "interactive",
      request,
      responseSchema: WorkerAnnotationApplyContourResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeSegmentationApplyPatch(
    payload: SegmentOpsApplyPatchWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SegmentOpsApplyPatchWorkerResult> {
    const request = WorkerSegmentationApplyPatchRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `seg-patch-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.applyPatch",
      payload: {
        schemaVersion: SCHEMA_VERSION,
        ...payload,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.applyPatch",
      pool: "interactive",
      request,
      responseSchema: WorkerSegmentationApplyPatchResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }
  async executeImageOverview(
    payload: WorkerImageOverviewPayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationOverviewWorkerResult> {
    const request = WorkerImageOverviewRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `obs-overview-${++this.sequence}`,
      type: "operation",
      operation: "image.overview",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "image.overview",
      pool: "interactive",
      request,
      responseSchema: WorkerImageOverviewResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeImageMontage(
    payload: WorkerImageMontagePayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationMontageWorkerResult> {
    const request = WorkerImageMontageRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `obs-montage-${++this.sequence}`,
      type: "operation",
      operation: "image.montage",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "image.montage",
      pool: "interactive",
      request,
      responseSchema: WorkerImageMontageResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeImageSlice(
    payload: WorkerImageSlicePayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationRenderWorkerResult> {
    const request = WorkerImageSliceRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `obs-slice-${++this.sequence}`,
      type: "operation",
      operation: "image.slice",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "image.slice",
      pool: "interactive",
      request,
      responseSchema: WorkerImageSliceResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeImageCrop(
    payload: WorkerImageCropPayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationRenderWorkerResult> {
    const request = WorkerImageCropRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `obs-crop-${++this.sequence}`,
      type: "operation",
      operation: "image.crop",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "image.crop",
      pool: "interactive",
      request,
      responseSchema: WorkerImageCropResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeImageSample(
    payload: WorkerImageSamplePayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationSampleWorkerResult> {
    const request = WorkerImageSampleRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `obs-sample-${++this.sequence}`,
      type: "operation",
      operation: "image.sample",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "image.sample",
      pool: "interactive",
      request,
      responseSchema: WorkerImageSampleResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeSegmentationOverlay(
    payload: WorkerSegmentationOverlayPayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationOverlayWorkerResult> {
    const request = WorkerSegmentationOverlayRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `obs-overlay-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.overlay",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.overlay",
      pool: "interactive",
      request,
      responseSchema: WorkerSegmentationOverlayResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeSpatialVolume(
    payload: SpatialVolumeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialVolumeWorkerResult> {
    const request = WorkerSpatialVolumeRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `spatial-vol-${++this.sequence}`,
      type: "operation",
      operation: "spatial.volume",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.volume",
      pool: "background",
      request,
      responseSchema: WorkerSpatialVolumeResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 120_000),
      options,
    })
  }

  async executeSpatialReconstruct(
    payload: SpatialReconstructWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialReconstructWorkerResult> {
    const request = WorkerSpatialReconstructRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `spatial-rec-${++this.sequence}`,
      type: "operation",
      operation: "spatial.reconstruct",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.reconstruct",
      pool: "background",
      request,
      responseSchema: WorkerSpatialReconstructResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSegmentationBoolean(
    payload: SegmentationBooleanWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SegmentationBooleanWorkerResult> {
    const request = WorkerSegmentationBooleanRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `seg-bool-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.boolean",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.boolean",
      pool: "background",
      request,
      responseSchema: WorkerSegmentationBooleanResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSegmentationComponents(
    payload: SegmentationComponentsWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SegmentationComponentsWorkerResult> {
    const request = WorkerSegmentationComponentsRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `seg-cc-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.components",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.components",
      pool: "background",
      request,
      responseSchema: WorkerSegmentationComponentsResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSpatialTransformPoint(
    payload: WorkerSpatialTransformPointPayload,
    options?: { signal?: AbortSignal },
  ): Promise<SpatialTransformPointWorkerResult> {
    const request = WorkerSpatialTransformPointRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `spatial-tx-${++this.sequence}`,
      type: "operation",
      operation: "spatial.transformPoint",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.transformPoint",
      pool: "interactive",
      request,
      responseSchema: WorkerSpatialTransformPointResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeSpatialResample(
    payload: WorkerSpatialResamplePayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialResampleWorkerResult> {
    const request = WorkerSpatialResampleRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `spatial-res-${++this.sequence}`,
      type: "operation",
      operation: "spatial.resample",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.resample",
      pool: "background",
      request,
      responseSchema: WorkerSpatialResampleResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSpatialSplitByPlane(
    payload: SpatialSplitByPlaneWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialSplitByPlaneWorkerResult> {
    const request = WorkerSpatialSplitByPlaneRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `spatial-split-${++this.sequence}`,
      type: "operation",
      operation: "spatial.splitByPlane",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.splitByPlane",
      pool: "background",
      request,
      responseSchema: WorkerSpatialSplitByPlaneResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSpatialDistancePoint(
    payload: WorkerSpatialDistancePointPayload,
    options?: { signal?: AbortSignal },
  ): Promise<SpatialDistancePointWorkerResult> {
    const request = WorkerSpatialDistancePointRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `spatial-dpt-${++this.sequence}`,
      type: "operation",
      operation: "spatial.distancePoint",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.distancePoint",
      pool: "interactive",
      request,
      responseSchema: WorkerSpatialDistancePointResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeSpatialDistanceSurface(
    payload: WorkerSpatialDistanceSurfacePayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialDistanceSurfaceWorkerResult> {
    const request = WorkerSpatialDistanceSurfaceRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `spatial-dsurf-${++this.sequence}`,
      type: "operation",
      operation: "spatial.distanceSurface",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.distanceSurface",
      pool: "background",
      request,
      responseSchema: WorkerSpatialDistanceSurfaceResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeAlgorithmReadRoi(
    payload: AlgorithmReadRoiWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<AlgorithmReadRoiWorkerResult> {
    const request = WorkerAlgorithmReadRoiRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `alg-read-roi-${++this.sequence}`,
      type: "operation",
      operation: "algorithm.readRoi",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "algorithm.readRoi",
      pool: "interactive",
      request,
      responseSchema: WorkerAlgorithmReadRoiResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 60_000),
      options,
    })
  }

  async executeAlgorithmApplyMask(
    payload: AlgorithmApplyMaskWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<AlgorithmApplyMaskWorkerResult> {
    const request = WorkerAlgorithmApplyMaskRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `alg-apply-mask-${++this.sequence}`,
      type: "operation",
      operation: "algorithm.applyMask",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "algorithm.applyMask",
      pool: "background",
      request,
      responseSchema: WorkerAlgorithmApplyMaskResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeAlgorithmApplyMaskSet(
    payload: AlgorithmApplyMaskSetWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<AlgorithmApplyMaskSetWorkerResult> {
    const request = WorkerAlgorithmApplyMaskSetRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `alg-apply-mask-set-${++this.sequence}`,
      type: "operation",
      operation: "algorithm.applyMaskSet",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "algorithm.applyMaskSet",
      pool: "background",
      request,
      responseSchema: WorkerAlgorithmApplyMaskSetResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 300_000),
      options,
    })
  }

  async executeExportNifti(
    payload: WorkerExportNiftiPayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ExportNiftiWorkerResult> {
    const request = WorkerExportNiftiRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `export-nifti-${++this.sequence}`,
      type: "operation",
      operation: "export.nifti",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "export.nifti",
      pool: "background",
      request,
      responseSchema: WorkerExportNiftiResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeExportSeg(
    payload: WorkerExportSegPayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ExportSegWorkerResult> {
    const request = WorkerExportSegRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `export-seg-${++this.sequence}`,
      type: "operation",
      operation: "export.seg",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "export.seg",
      pool: "background",
      request,
      responseSchema: WorkerExportSegResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeExportMesh(
    payload: WorkerExportMeshPayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ExportMeshWorkerResult> {
    const request = WorkerExportMeshRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `export-mesh-${++this.sequence}`,
      type: "operation",
      operation: "export.mesh",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "export.mesh",
      pool: "background",
      request,
      responseSchema: WorkerExportMeshResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSegmentationMorphology(
    payload: Omit<WorkerSegmentationMorphologyPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSegmentationMorphologyData>> {
    const request = WorkerSegmentationMorphologyRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `p1-morph-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.morphology",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.morphology",
      pool: "background",
      request,
      responseSchema: WorkerSegmentationMorphologyResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSegmentationFilterIslands(
    payload: Omit<WorkerSegmentationFilterIslandsPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSegmentationFilterIslandsData>> {
    const request = WorkerSegmentationFilterIslandsRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `p1-islands-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.filterIslands",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.filterIslands",
      pool: "background",
      request,
      responseSchema: WorkerSegmentationFilterIslandsResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSegmentationInterpolate(
    payload: Omit<WorkerSegmentationInterpolatePayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSegmentationInterpolateData>> {
    const request = WorkerSegmentationInterpolateRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `p1-interp-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.interpolate",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.interpolate",
      pool: "background",
      request,
      responseSchema: WorkerSegmentationInterpolateResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSegmentationRegionGrow(
    payload: Omit<WorkerSegmentationRegionGrowPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSegmentationRegionGrowData>> {
    const request = WorkerSegmentationRegionGrowRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `p1-rgrow-${++this.sequence}`,
      type: "operation",
      operation: "segmentation.regionGrow",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "segmentation.regionGrow",
      pool: "background",
      request,
      responseSchema: WorkerSegmentationRegionGrowResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeSpatialRegister(
    payload: Omit<WorkerSpatialRegisterPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSpatialRegisterData>> {
    const request = WorkerSpatialRegisterRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `p1-reg-${++this.sequence}`,
      type: "operation",
      operation: "spatial.register",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.register",
      pool: "background",
      request,
      responseSchema: WorkerSpatialRegisterResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 300_000),
      options,
    })
  }

  async executeSpatialImportFlirt(
    payload: Omit<WorkerSpatialImportFlirtPayload, "schemaVersion">,
    options?: { readonly signal?: AbortSignal },
  ): Promise<WorkerP1Result<WorkerSpatialImportFlirtData>> {
    const request = WorkerSpatialImportFlirtRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `flirt-import-${++this.sequence}`,
      type: "operation",
      operation: "spatial.importFlirtRegistration",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "spatial.importFlirtRegistration",
      pool: "interactive",
      request,
      responseSchema: WorkerSpatialImportFlirtResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 30_000),
      options,
    })
  }

  async executeExportVolumeNifti(
    payload: WorkerExportVolumeNiftiPayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ExportVolumeNiftiWorkerResult> {
    const request = WorkerExportVolumeNiftiRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `exp-vol-nii-${++this.sequence}`,
      type: "operation",
      operation: "export.volumeNifti",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "export.volumeNifti",
      pool: "background",
      request,
      responseSchema: WorkerExportVolumeNiftiResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async executeVascularTerritory(
    payload: Omit<WorkerVascularTerritoryPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerVascularTerritoryData>> {
    const request = WorkerVascularTerritoryRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `p1-vasc-${++this.sequence}`,
      type: "operation",
      operation: "vascular.territory",
      payload: {
        ...payload,
        schemaVersion: SCHEMA_VERSION,
      },
    })
    return this.runStructuredWorkerOperation({
      operation: "vascular.territory",
      pool: "background",
      request,
      responseSchema: WorkerVascularTerritoryResponseSchema,
      timeoutMs: Math.max(this.probeTimeoutMs, 180_000),
      options,
    })
  }

  async recover(): Promise<WorkerHealth> {
    if (!this.persistent) {
      return this.probeOneShot(false)
    }
    if (this.recoverPromise) {
      return this.recoverPromise
    }

    const pendingRecover = (async () => {
      if (this.interactiveSpawnPromise) {
        try {
          await this.interactiveSpawnPromise
        } catch {
          // ignore failed spawn before clean recovery
        }
      }
      if (this.backgroundSpawnPromise) {
        try {
          await this.backgroundSpawnPromise
        } catch {
          // ignore failed spawn before clean recovery
        }
      }

      const targets: WorkerProcessHandle[] = []
      if (this.interactiveProcess) {
        targets.push(this.interactiveProcess)
        this.interactiveProcess = null
      }
      if (this.backgroundProcess) {
        targets.push(this.backgroundProcess)
        this.backgroundProcess = null
      }
      this.activeBackgroundHandle = null
      await Promise.all(targets.map((proc) => proc.terminate()))

      this.closed = false
      this.interactiveUnexpectedExit = false
      this.backgroundUnexpectedExit = false
      this.interactiveLoadedHeavyModules = []
      return this.probePersistent(false)
    })().finally(() => {
      if (this.recoverPromise === pendingRecover) {
        this.recoverPromise = null
      }
    })

    this.recoverPromise = pendingRecover
    return pendingRecover
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise
    }

    this.closed = true
    const pendingClose = (async () => {
      if (this.recoverPromise) {
        try {
          await this.recoverPromise
        } catch {
          // ignore
        }
      }
      if (this.interactiveSpawnPromise) {
        try {
          await this.interactiveSpawnPromise
        } catch {
          // ignore
        }
      }
      if (this.backgroundSpawnPromise) {
        try {
          await this.backgroundSpawnPromise
        } catch {
          // ignore
        }
      }

      const targets: WorkerProcessHandle[] = []
      if (this.interactiveProcess) {
        targets.push(this.interactiveProcess)
        this.interactiveProcess = null
      }
      if (this.backgroundProcess) {
        targets.push(this.backgroundProcess)
        this.backgroundProcess = null
      }
      this.activeBackgroundHandle = null
      for (const proc of this.ephemeralProcesses) {
        targets.push(proc)
      }
      this.ephemeralProcesses.clear()

      await Promise.all(targets.map((proc) => proc.terminate()))
    })().finally(() => {
      if (this.closePromise === pendingClose) {
        this.closePromise = null
      }
    })

    this.closePromise = pendingClose
    return pendingClose
  }
}
