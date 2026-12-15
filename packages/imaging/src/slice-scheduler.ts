import type { SliceFetchMetrics } from "./viewer-types.js"

export type SliceReadPriority = "user" | "background"

interface InFlightEntry<T> {
  readonly sliceIndex: number
  priority: SliceReadPriority
  readonly controller: AbortController
  readonly promise: Promise<T>
  abortedByScheduler: boolean
}

function createAbortError(message = "Slice read aborted"): Error {
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

export function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const e = err as { name?: unknown; message?: unknown }
  if (e.name === "AbortError") return true
  if (
    typeof e.message === "string" &&
    e.message.toLowerCase().includes("aborted")
  ) {
    return true
  }
  return false
}

/**
 * Coalesces rapid slice requests, deduplicates concurrent reads for identical slice keys,
 * cancels stale superseded in-flight reads, and prioritizes the latest user target slice
 * ahead of background MPR hydration/prefetch work.
 */
export class SliceFetchScheduler<TSlice> {
  private readonly cache = new Map<number, TSlice>()
  private readonly inFlight = new Map<number, InFlightEntry<TSlice>>()
  private readonly lifecycleAbort = new AbortController()
  private disposed = false

  private requestedCount = 0
  private deduplicatedCount = 0
  private abortedCount = 0
  private completedCount = 0
  private failedCount = 0
  private cacheHitCount = 0
  private targetSlice: number | null = null
  private finalDisplayedSlice: number | null = null

  hasCachedSlice(sliceIndex: number): boolean {
    return this.cache.has(sliceIndex)
  }

  getCachedSlice(sliceIndex: number): TSlice | undefined {
    return this.cache.get(sliceIndex)
  }

  seedCachedSlice(sliceIndex: number, slice: TSlice): void {
    if (this.disposed) return
    this.cache.set(sliceIndex, slice)
  }

  markDisplayed(sliceIndex: number): void {
    this.finalDisplayedSlice = sliceIndex
  }

  /**
   * Called when a user jumps directly to an already-hydrated slice: updates target/displayed
   * slice markers and cancels any superseded in-flight user target reads for other slices.
   */
  cancelSupersededUserRequests(targetSliceIndex: number): void {
    this.targetSlice = targetSliceIndex
    this.finalDisplayedSlice = targetSliceIndex
    for (const [idx, entry] of this.inFlight.entries()) {
      if (idx === targetSliceIndex || entry.priority !== "user") continue
      if (!entry.controller.signal.aborted) {
        entry.abortedByScheduler = true
        this.abortedCount += 1
        entry.controller.abort()
      }
      this.inFlight.delete(idx)
    }
  }

  getTargetSlice(): number | null {
    return this.targetSlice
  }

  hasActiveUserRequest(): boolean {
    for (const entry of this.inFlight.values()) {
      if (entry.priority === "user") return true
    }
    return false
  }

  /**
   * Request a high-priority user target slice (e.g., initial first frame or rapid scroll jump).
   * Cancels stale superseded user requests and background prefetch reads for other slices,
   * while deduplicating concurrent requests for the same slice index.
   */
  requestTargetSlice(
    sliceIndex: number,
    fetcher: (signal: AbortSignal) => Promise<TSlice>,
    externalSignal?: AbortSignal,
  ): Promise<TSlice> {
    if (this.disposed || this.lifecycleAbort.signal.aborted) {
      return Promise.reject(createAbortError("Scheduler disposed"))
    }
    if (externalSignal?.aborted) {
      return Promise.reject(createAbortError("Caller signal aborted"))
    }

    this.requestedCount += 1
    this.targetSlice = sliceIndex

    // Cancel stale user reads and background reads for OTHER slices immediately
    this.abortStaleInFlightExcept(sliceIndex)

    const cached = this.cache.get(sliceIndex)
    if (cached !== undefined) {
      this.cacheHitCount += 1
      return Promise.resolve(cached)
    }

    const existing = this.inFlight.get(sliceIndex)
    if (existing) {
      this.deduplicatedCount += 1
      existing.priority = "user"
      return this.attachExternalSignal(existing.promise, externalSignal)
    }

    return this.startFetch(sliceIndex, "user", fetcher, externalSignal)
  }

  /**
   * Request a lower-priority background slice (for prefetch or Stage 2 shared-volume hydration).
   * Reuses cached or in-flight reads without duplicate fetches.
   */
  requestBackgroundSlice(
    sliceIndex: number,
    fetcher: (signal: AbortSignal) => Promise<TSlice>,
    externalSignal?: AbortSignal,
  ): Promise<TSlice> {
    if (this.disposed || this.lifecycleAbort.signal.aborted) {
      return Promise.reject(createAbortError("Scheduler disposed"))
    }
    if (externalSignal?.aborted) {
      return Promise.reject(createAbortError("Caller signal aborted"))
    }

    this.requestedCount += 1

    const cached = this.cache.get(sliceIndex)
    if (cached !== undefined) {
      this.cacheHitCount += 1
      return Promise.resolve(cached)
    }

    const existing = this.inFlight.get(sliceIndex)
    if (existing) {
      this.deduplicatedCount += 1
      return this.attachExternalSignal(existing.promise, externalSignal)
    }

    return this.startFetch(sliceIndex, "background", fetcher, externalSignal)
  }

  private startFetch(
    sliceIndex: number,
    priority: SliceReadPriority,
    fetcher: (signal: AbortSignal) => Promise<TSlice>,
    externalSignal?: AbortSignal,
  ): Promise<TSlice> {
    const controller = new AbortController()

    const onLifecycleAbort = () => {
      if (!controller.signal.aborted) {
        entry.abortedByScheduler = true
        this.abortedCount += 1
        controller.abort()
      }
    }
    this.lifecycleAbort.signal.addEventListener("abort", onLifecycleAbort, {
      once: true,
    })

    const onExternalAbort = () => {
      if (!controller.signal.aborted) {
        entry.abortedByScheduler = true
        this.abortedCount += 1
        controller.abort()
      }
    }
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true })

    let resolveOuter!: (val: TSlice) => void
    let rejectOuter!: (reason?: unknown) => void
    const promise = new Promise<TSlice>((resolve, reject) => {
      resolveOuter = resolve
      rejectOuter = reject
    })
    // Prevent unhandled rejection warnings when callers ignore superseded rapid jumps
    promise.catch(() => {})

    const entry: InFlightEntry<TSlice> = {
      sliceIndex,
      priority,
      controller,
      promise,
      abortedByScheduler: false,
    }
    this.inFlight.set(sliceIndex, entry)

    Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) {
          throw createAbortError(`Slice ${sliceIndex} aborted before dispatch`)
        }
        return fetcher(controller.signal)
      })
      .then(
        (result) => {
          this.cleanupListeners(onLifecycleAbort, externalSignal, onExternalAbort)
          if (this.inFlight.get(sliceIndex) === entry) {
            this.inFlight.delete(sliceIndex)
          }
          if (this.disposed || controller.signal.aborted) {
            rejectOuter(createAbortError(`Slice ${sliceIndex} aborted`))
            return
          }
          this.cache.set(sliceIndex, result)
          this.completedCount += 1
          resolveOuter(result)
        },
        (err) => {
          this.cleanupListeners(onLifecycleAbort, externalSignal, onExternalAbort)
          if (this.inFlight.get(sliceIndex) === entry) {
            this.inFlight.delete(sliceIndex)
          }
          if (
            controller.signal.aborted ||
            entry.abortedByScheduler ||
            isAbortLikeError(err)
          ) {
            if (!entry.abortedByScheduler) {
              this.abortedCount += 1
            }
            rejectOuter(err)
            return
          }
          this.failedCount += 1
          rejectOuter(err)
        },
      )

    return promise
  }

  private cleanupListeners(
    onLifecycleAbort: () => void,
    externalSignal: AbortSignal | undefined,
    onExternalAbort: () => void,
  ): void {
    this.lifecycleAbort.signal.removeEventListener("abort", onLifecycleAbort)
    externalSignal?.removeEventListener("abort", onExternalAbort)
  }

  private attachExternalSignal(
    basePromise: Promise<TSlice>,
    externalSignal?: AbortSignal,
  ): Promise<TSlice> {
    if (!externalSignal) return basePromise
    if (externalSignal.aborted) {
      return Promise.reject(createAbortError("Caller signal aborted"))
    }
    return new Promise<TSlice>((resolve, reject) => {
      const onAbort = () => reject(createAbortError("Caller signal aborted"))
      externalSignal.addEventListener("abort", onAbort, { once: true })
      basePromise.then(
        (val) => {
          externalSignal.removeEventListener("abort", onAbort)
          resolve(val)
        },
        (err) => {
          externalSignal.removeEventListener("abort", onAbort)
          reject(err)
        },
      )
    })
  }

  private abortStaleInFlightExcept(keepSliceIndex: number): void {
    for (const [idx, entry] of this.inFlight.entries()) {
      if (idx === keepSliceIndex) continue
      if (!entry.controller.signal.aborted) {
        entry.abortedByScheduler = true
        this.abortedCount += 1
        entry.controller.abort()
      }
      this.inFlight.delete(idx)
    }
  }

  cancelAll(): void {
    for (const [idx, entry] of this.inFlight.entries()) {
      if (!entry.controller.signal.aborted) {
        entry.abortedByScheduler = true
        this.abortedCount += 1
        entry.controller.abort()
      }
      this.inFlight.delete(idx)
    }
  }

  reset(options?: { readonly clearCache?: boolean }): void {
    this.cancelAll()
    if (options?.clearCache !== false) {
      this.cache.clear()
    }
    this.requestedCount = 0
    this.deduplicatedCount = 0
    this.abortedCount = 0
    this.completedCount = 0
    this.failedCount = 0
    this.cacheHitCount = 0
    this.targetSlice = null
    this.finalDisplayedSlice = null
  }

  getMetrics(): SliceFetchMetrics {
    return {
      requestedCount: this.requestedCount,
      deduplicatedCount: this.deduplicatedCount,
      abortedCount: this.abortedCount,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
      cacheHitCount: this.cacheHitCount,
      inFlightCount: this.inFlight.size,
      cachedSliceCount: this.cache.size,
      targetSlice: this.targetSlice,
      finalDisplayedSlice: this.finalDisplayedSlice,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelAll()
    this.lifecycleAbort.abort()
    this.cache.clear()
  }
}
