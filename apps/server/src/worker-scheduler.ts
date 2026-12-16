import { cpus } from "node:os"
import {
  SCHEMA_VERSION,
  type WorkerSchedulerTelemetry,
  WorkerSchedulerTelemetrySchema,
} from "@medical-spatial/contracts"
import {
  type CoreResourceBudget,
  type JobScheduler,
  type ResolvedCoreResourceBudget,
  type ScheduledJobDescriptor,
  resolveCoreResourceBudget,
} from "@medical-spatial/core"

export const RESERVED_INTERACTIVE_CORES = 2 as const

export const NATIVE_THREAD_ENV_VARS = [
  "OMP_NUM_THREADS",
  "OPENBLAS_NUM_THREADS",
  "MKL_NUM_THREADS",
  "ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS",
  "VTK_SMP_MAX_THREADS",
  "NUMEXPR_NUM_THREADS",
] as const

export interface NativeThreadBudget {
  readonly totalLogicalCores: number
  readonly reservedInteractiveCores: number
  readonly maxNativeThreads: number
}

export function computeNativeThreadBudget(
  totalLogicalCoresOverride?: number,
): NativeThreadBudget {
  const detected =
    totalLogicalCoresOverride !== undefined &&
    Number.isInteger(totalLogicalCoresOverride) &&
    totalLogicalCoresOverride >= 1
      ? totalLogicalCoresOverride
      : Math.max(1, cpus().length)
  return {
    totalLogicalCores: detected,
    reservedInteractiveCores: RESERVED_INTERACTIVE_CORES,
    maxNativeThreads: Math.max(1, detected - RESERVED_INTERACTIVE_CORES),
  }
}

export function buildThreadLimitEnv(
  maxNativeThreads: number,
): Record<string, string> {
  const value = String(Math.max(1, Math.trunc(maxNativeThreads)))
  const env: Record<string, string> = {}
  for (const key of NATIVE_THREAD_ENV_VARS) {
    env[key] = value
  }
  return env
}

export interface WorkerPoolTelemetrySnapshot {
  readonly interactiveWorkerPid: number | null
  readonly backgroundWorkerPid: number | null
  readonly interactivePoolLazyModulesLoaded: readonly string[]
}

export interface WorkerSchedulerOptions {
  readonly totalLogicalCores?: number
  readonly resourceBudget?: Partial<CoreResourceBudget>
  readonly onCancelActiveBackgroundJob?: (jobId: string) => void
  readonly getWorkerPoolSnapshot?: () => WorkerPoolTelemetrySnapshot
}

interface QueuedEntry {
  readonly task: ScheduledJobDescriptor
  readonly resolve: () => void
  readonly promise: Promise<void>
}

/**
 * Dual-pool priority scheduler for Medical Spatial Core (MS-29 / SP-01.c).
 *
 * - Tracks interactive foreground work (`image.slice`, `segmentation.readMask`,
 *   `annotation.*`) on a persistent lightweight worker pool without ever being
 *   blocked by heavy background jobs.
 * - Runs at most 1 heavy background job at a time (`maxBackgroundConcurrency = 1`)
 *   in an isolated on-demand background Python worker process.
 * - Pauses dispatching new low-priority prefetch/preview background jobs while
 *   interactive backlog is active (`prefetchPaused = true`).
 * - Coalesces superseded queued `preview` reconstructions for the same
 *   `(workspaceId, projectId, segmentId)` while never coalescing `formal` jobs.
 */
export class WorkerScheduler implements JobScheduler {
  readonly threadBudget: NativeThreadBudget
  readonly resourceBudget: ResolvedCoreResourceBudget

  private onCancelActiveBackgroundJob?: (jobId: string) => void
  private getWorkerPoolSnapshot?: () => WorkerPoolTelemetrySnapshot

  private readonly queue: QueuedEntry[] = []
  private activeEntry: QueuedEntry | null = null
  private activeRunPromise: Promise<void> | null = null
  private interactiveInFlightCount = 0
  private coalescedPreviewCount = 0
  private closed = false

  constructor(options: WorkerSchedulerOptions = {}) {
    this.threadBudget = computeNativeThreadBudget(options.totalLogicalCores)
    this.resourceBudget = resolveCoreResourceBudget(options.resourceBudget)
    this.onCancelActiveBackgroundJob = options.onCancelActiveBackgroundJob
    this.getWorkerPoolSnapshot = options.getWorkerPoolSnapshot
  }

  bindWorkerManager(hooks: {
    readonly onCancelActiveBackgroundJob: (jobId: string) => void
    readonly getWorkerPoolSnapshot: () => WorkerPoolTelemetrySnapshot
  }): void {
    this.onCancelActiveBackgroundJob = hooks.onCancelActiveBackgroundJob
    this.getWorkerPoolSnapshot = hooks.getWorkerPoolSnapshot
  }

  isInteractiveBacklogActive(): boolean {
    return this.interactiveInFlightCount > 0
  }

  isSystemFreeMemoryLow(): boolean {
    if (this.resourceBudget.minSystemFreeMemoryBytes <= 0) {
      return false
    }
    const freeBytes = this.resourceBudget.getSystemFreeMemoryBytes()
    return (
      Number.isFinite(freeBytes) &&
      freeBytes < this.resourceBudget.minSystemFreeMemoryBytes
    )
  }

  isPrefetchPaused(): boolean {
    return this.interactiveInFlightCount > 0 || this.isSystemFreeMemoryLow()
  }

  async trackInteractive<T>(fn: () => Promise<T>): Promise<T> {
    this.interactiveInFlightCount += 1
    try {
      return await fn()
    } finally {
      this.interactiveInFlightCount = Math.max(
        0,
        this.interactiveInFlightCount - 1,
      )
      if (this.interactiveInFlightCount === 0) {
        this.pump()
      }
    }
  }

  enqueue(task: ScheduledJobDescriptor): Promise<void> {
    if (this.closed) {
      task.onDequeuedCancel()
      return Promise.resolve()
    }

    // Coalesce superseded queued preview reconstructions for the same (workspace, project, segmentId).
    // Formal jobs (priority === "normal" or without coalesceKey) are NEVER coalesced.
    if (task.priority === "low" && task.coalesceKey) {
      for (let i = this.queue.length - 1; i >= 0; i -= 1) {
        const existing = this.queue[i]
        if (
          existing.task.priority === "low" &&
          existing.task.coalesceKey === task.coalesceKey &&
          existing.task.jobId !== task.jobId
        ) {
          this.queue.splice(i, 1)
          this.coalescedPreviewCount += 1
          existing.task.onSuperseded(task.jobId)
          existing.resolve()
        }
      }
    }

    let resolveEntry!: () => void
    const promise = new Promise<void>((res) => {
      resolveEntry = res
    })
    const entry: QueuedEntry = {
      task,
      resolve: resolveEntry,
      promise,
    }
    this.queue.push(entry)
    // Defer dispatch to a microtask so callers submitting a rapid burst of preview jobs
    // on the same tick can coalesce cleanly before the background worker grabs an obsolete one,
    // while still starting promptly when idle.
    queueMicrotask(() => this.pump())
    return promise
  }

  private pickNextEligibleIndex(): number {
    // Priority 2: normal (formal) background jobs always run ahead of low-priority previews
    const normalIndex = this.queue.findIndex(
      (entry) => entry.task.priority === "normal",
    )
    if (normalIndex !== -1) {
      return normalIndex
    }
    // Priority 3: low-priority preview/prefetch jobs pause while interactive backlog is active
    if (this.isPrefetchPaused()) {
      return -1
    }
    return this.queue.length > 0 ? 0 : -1
  }

  private pump(): void {
    if (this.closed || this.activeEntry !== null) {
      return
    }
    const nextIdx = this.pickNextEligibleIndex()
    if (nextIdx === -1) {
      return
    }
    const [next] = this.queue.splice(nextIdx, 1)
    this.activeEntry = next
    const runPromise = (async () => {
      try {
        await next.task.run()
      } finally {
        if (this.activeEntry === next) {
          this.activeEntry = null
        }
        next.resolve()
        this.pump()
      }
    })()
    this.activeRunPromise = runPromise
  }

  cancelJob(jobId: string): boolean {
    const queuedIdx = this.queue.findIndex(
      (entry) => entry.task.jobId === jobId,
    )
    if (queuedIdx !== -1) {
      const [removed] = this.queue.splice(queuedIdx, 1)
      removed.task.onDequeuedCancel()
      removed.resolve()
      return true
    }
    if (this.activeEntry?.task.jobId === jobId) {
      this.onCancelActiveBackgroundJob?.(jobId)
      return true
    }
    return false
  }

  async waitForAll(): Promise<void> {
    while (this.activeRunPromise || this.queue.length > 0) {
      const pendingPromises = [
        ...(this.activeRunPromise ? [this.activeRunPromise] : []),
        ...this.queue.map((q) => q.promise),
      ]
      if (pendingPromises.length === 0) break
      await Promise.allSettled(pendingPromises)
      if (!this.activeEntry && this.queue.length > 0 && !this.closed) {
        this.pump()
      } else {
        break
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    while (this.queue.length > 0) {
      const removed = this.queue.shift()!
      removed.task.onDequeuedCancel()
      removed.resolve()
    }
    if (this.activeEntry) {
      this.onCancelActiveBackgroundJob?.(this.activeEntry.task.jobId)
    }
    if (this.activeRunPromise) {
      await this.activeRunPromise.catch(() => {})
    }
  }

  getTelemetry(): WorkerSchedulerTelemetry {
    const pool = this.getWorkerPoolSnapshot?.() ?? {
      interactiveWorkerPid: null,
      backgroundWorkerPid: null,
      interactivePoolLazyModulesLoaded: [],
    }
    return WorkerSchedulerTelemetrySchema.parse({
      schemaVersion: SCHEMA_VERSION,
      interactiveWorkerPid: pool.interactiveWorkerPid,
      backgroundWorkerPid: pool.backgroundWorkerPid,
      activeHeavyJobId: this.activeEntry?.task.jobId ?? null,
      queuedHeavyCount: this.queue.length,
      interactiveInFlightCount: this.interactiveInFlightCount,
      interactiveBacklogActive: this.isInteractiveBacklogActive(),
      coalescedPreviewCount: this.coalescedPreviewCount,
      prefetchPaused: this.isPrefetchPaused(),
      maxNativeThreads: this.threadBudget.maxNativeThreads,
      reservedInteractiveCores: this.threadBudget.reservedInteractiveCores,
      totalLogicalCores: this.threadBudget.totalLogicalCores,
      maxBackgroundConcurrency: 1,
      interactivePoolLazyModulesLoaded: [
        ...pool.interactivePoolLazyModulesLoaded,
      ],
      resourceBudget: {
        maxWorkerBytes: this.resourceBudget.maxWorkerBytes,
        reservedInteractiveBytes: this.resourceBudget.reservedInteractiveBytes,
        availableHeavyBytes: this.resourceBudget.availableHeavyBytes,
      },
    })
  }
}
