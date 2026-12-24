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

function defaultByteLengthOf(slice: unknown): number {
  if (!slice || typeof slice !== "object") return 0
  const s = slice as {
    byteLength?: unknown
    rawValues?: { byteLength?: unknown }
  }
  if (typeof s.byteLength === "number" && Number.isFinite(s.byteLength) && s.byteLength >= 0) {
    return s.byteLength
  }
  if (
    s.rawValues &&
    typeof s.rawValues.byteLength === "number" &&
    Number.isFinite(s.rawValues.byteLength)
  ) {
    return s.rawValues.byteLength
  }
  return 0
}

/**
 * Coalesces rapid slice requests, deduplicates concurrent reads for identical slice keys,
 * cancels stale superseded in-flight reads, tracks per-slice cache byte size with LRU eviction
 * of unpinned slices, and prioritizes the latest user target slice ahead of background work.
 */
export class SliceFetchScheduler<TSlice> {
  private readonly cache = new Map<number, TSlice>()
  private readonly sliceBytes = new Map<number, number>()
  private readonly inFlight = new Map<number, InFlightEntry<TSlice>>()
  private readonly lifecycleAbort = new AbortController()
  private readonly getByteLength: (slice: TSlice) => number
  private disposed = false

  private maxCacheBytes = Number.POSITIVE_INFINITY
  private cacheEnabled = true
  private cachedSliceBytes = 0
  private pinnedSlice: number | null = null

  private requestedCount = 0
  private deduplicatedCount = 0
  private abortedCount = 0
  private completedCount = 0
  private failedCount = 0
  private cacheHitCount = 0
  private evictedSliceCount = 0
  private targetSlice: number | null = null
  private finalDisplayedSlice: number | null = null

  constructor(options?: {
    readonly maxCacheBytes?: number
    readonly cacheEnabled?: boolean
    readonly getByteLength?: (slice: TSlice) => number
  }) {
    if (
      options?.maxCacheBytes !== undefined &&
      Number.isFinite(options.maxCacheBytes) &&
      options.maxCacheBytes > 0
    ) {
      this.maxCacheBytes = options.maxCacheBytes
    }
    if (options?.cacheEnabled !== undefined) {
      this.cacheEnabled = options.cacheEnabled
    }
    this.getByteLength = options?.getByteLength ?? defaultByteLengthOf
  }

  setCacheEnabled(enabled: boolean): void {
    this.cacheEnabled = enabled
  }

  isCacheEnabled(): boolean {
    return this.cacheEnabled
  }

  clearCache(): void {
    this.cache.clear()
    this.sliceBytes.clear()
    this.cachedSliceBytes = 0
    this.pinnedSlice = null
  }

  setByteBudget(maxCacheBytes: number): { evictedCount: number; freedBytes: number } {
    this.maxCacheBytes =
      Number.isFinite(maxCacheBytes) && maxCacheBytes > 0
        ? maxCacheBytes
        : Number.POSITIVE_INFINITY
    return this.evictUnpinned(this.maxCacheBytes)
  }

  setPinnedSlice(sliceIndex: number | null): void {
    this.pinnedSlice = sliceIndex
  }

  getPinnedSlice(): number | null {
    return this.pinnedSlice
  }

  getCachedBytes(): number {
    return this.cachedSliceBytes
  }

  private getProtectedSlice(): number | null {
    if (this.pinnedSlice !== null && this.cache.has(this.pinnedSlice)) {
      return this.pinnedSlice
    }
    if (
      this.finalDisplayedSlice !== null &&
      this.cache.has(this.finalDisplayedSlice)
    ) {
      return this.finalDisplayedSlice
    }
    return this.pinnedSlice ?? this.finalDisplayedSlice ?? this.targetSlice
  }

  getPinnedCount(): number {
    const protectedSlice = this.getProtectedSlice()
    if (protectedSlice === null) return 0
    return this.cache.has(protectedSlice) ? 1 : 0
  }

  getUnpinnedCount(): number {
    return Math.max(0, this.cache.size - this.getPinnedCount())
  }

  hasCachedSlice(sliceIndex: number): boolean {
    return this.cache.has(sliceIndex)
  }

  peekCachedSlice(sliceIndex: number): TSlice | undefined {
    return this.cache.get(sliceIndex)
  }

  getCachedEntries(): ReadonlyArray<readonly [number, TSlice]> {
    return [...this.cache.entries()]
  }

  getCachedSlice(sliceIndex: number): TSlice | undefined {
    const val = this.cache.get(sliceIndex)
    if (val !== undefined) {
      // Touch LRU position
      this.cache.delete(sliceIndex)
      this.cache.set(sliceIndex, val)
    }
    return val
  }

  /**
   * Synchronous fast path for an axial cache hit: cancels superseded in-flight reads,
   * updates target/pinned markers, touches LRU order, and returns the cached slice.
   * Callers should invoke `markDisplayed(sliceIndex)` once any async overlay work settles.
   */
  consumeCachedTarget(sliceIndex: number): TSlice | undefined {
    if (this.disposed || this.lifecycleAbort.signal.aborted) {
      return undefined
    }
    const cached = this.getCachedSlice(sliceIndex)
    if (cached === undefined) {
      return undefined
    }
    this.requestedCount += 1
    this.cacheHitCount += 1
    this.targetSlice = sliceIndex
    this.pinnedSlice = sliceIndex
    this.abortStaleInFlightExcept(sliceIndex)
    return cached
  }

  seedCachedSlice(sliceIndex: number, slice: TSlice): void {
    if (this.disposed || !this.cacheEnabled) return
    this.putCachedSlice(sliceIndex, slice)
  }

  private putCachedSlice(sliceIndex: number, slice: TSlice): void {
    if (!this.cacheEnabled) return
    const prevBytes = this.sliceBytes.get(sliceIndex) ?? 0
    const nextBytes = Math.max(0, this.getByteLength(slice))
    if (this.cache.has(sliceIndex)) {
      this.cache.delete(sliceIndex)
    }
    this.cache.set(sliceIndex, slice)
    this.sliceBytes.set(sliceIndex, nextBytes)
    this.cachedSliceBytes = Math.max(0, this.cachedSliceBytes - prevBytes + nextBytes)

    if (this.cachedSliceBytes > this.maxCacheBytes) {
      this.evictUnpinned(this.maxCacheBytes)
    }
  }

  /**
   * Evict oldest unpinned cached slices until `cachedSliceBytes <= targetMaxBytes`.
   * The currently pinned / displayed slice is NEVER evicted.
   */
  evictUnpinned(targetMaxBytes = 0): {
    readonly evictedCount: number
    readonly freedBytes: number
  } {
    let evictedCount = 0
    let freedBytes = 0
    const protectedSlice = this.getProtectedSlice()

    for (const sliceIndex of [...this.cache.keys()]) {
      if (this.cachedSliceBytes <= targetMaxBytes) break
      if (protectedSlice !== null && sliceIndex === protectedSlice) continue
      const bytes = this.sliceBytes.get(sliceIndex) ?? 0
      this.cache.delete(sliceIndex)
      this.sliceBytes.delete(sliceIndex)
      this.cachedSliceBytes = Math.max(0, this.cachedSliceBytes - bytes)
      this.evictedSliceCount += 1
      evictedCount += 1
      freedBytes += bytes
    }
    return { evictedCount, freedBytes }
  }

  markDisplayed(sliceIndex: number): void {
    this.finalDisplayedSlice = sliceIndex
    this.pinnedSlice = sliceIndex
  }

  /**
   * Called when a user jumps directly to an already-hydrated slice: updates target/displayed
   * slice markers and cancels any superseded in-flight user target reads for other slices.
   */
  cancelSupersededUserRequests(targetSliceIndex: number): void {
    this.targetSlice = targetSliceIndex
    this.finalDisplayedSlice = targetSliceIndex
    this.pinnedSlice = targetSliceIndex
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

  /**
   * Cancel only lower-priority background prefetch/hydration reads (e.g. under memory pressure
   * or when the browser tab becomes hidden), keeping active user target reads intact.
   */
  cancelBackgroundRequests(): number {
    let cancelled = 0
    for (const [idx, entry] of this.inFlight.entries()) {
      if (entry.priority !== "background") continue
      if (!entry.controller.signal.aborted) {
        entry.abortedByScheduler = true
        this.abortedCount += 1
        cancelled += 1
        entry.controller.abort()
      }
      this.inFlight.delete(idx)
    }
    return cancelled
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
    this.pinnedSlice = sliceIndex

    // Cancel stale user reads and background reads for OTHER slices immediately
    this.abortStaleInFlightExcept(sliceIndex)

    const cached = this.getCachedSlice(sliceIndex)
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

    const cached = this.getCachedSlice(sliceIndex)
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
          this.putCachedSlice(sliceIndex, result)
          this.completedCount += 1
          resolveOuter(result)
        },
        (err) => {
          this.cleanupListeners(onLifecycleAbort, externalSignal, onExternalAbort)
          if (this.inFlight.get(sliceIndex) === entry) {
            this.inFlight.delete(sliceIndex)
          }
          if (
            this.pinnedSlice === sliceIndex &&
            !this.cache.has(sliceIndex) &&
            this.finalDisplayedSlice !== null &&
            this.cache.has(this.finalDisplayedSlice)
          ) {
            this.pinnedSlice = this.finalDisplayedSlice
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
      this.clearCache()
    }
    this.requestedCount = 0
    this.deduplicatedCount = 0
    this.abortedCount = 0
    this.completedCount = 0
    this.failedCount = 0
    this.cacheHitCount = 0
    this.evictedSliceCount = 0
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
      cachedSliceBytes: this.cachedSliceBytes,
      evictedSliceCount: this.evictedSliceCount,
      targetSlice: this.targetSlice,
      finalDisplayedSlice: this.finalDisplayedSlice,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelAll()
    this.lifecycleAbort.abort()
    this.clearCache()
  }
}
