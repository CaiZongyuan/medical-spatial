import type {
  DegradationLevel,
  PreviewMeshLod,
  RenderStrategy,
  ResourceBudgetLimits,
  ResourceBudgetSnapshot,
} from "./viewer-types.js"

const MIB = 1024 * 1024
const GIB = 1024 * MIB

export const DEFAULT_RESOURCE_BUDGET_LIMITS: ResourceBudgetLimits = {
  cpuDataBudgetBytes: Math.round(1.5 * GIB),
  imageCacheBudgetBytes: 768 * MIB,
  gpuBudgetBytes: Math.round(1.5 * GIB),
  watermarkHighRatio: 0.8,
  watermarkCriticalRatio: 1.0,
}

export interface ResourceUsageInput {
  readonly imageCacheBytes: number
  readonly extraArrayBytes: number
  readonly gpu3DVolumeTextureBytes: number
  readonly gpu2DSliceTextureBytes: number
  readonly previewMeshBaseBytes: number
  readonly pinnedResourceCount: number
  readonly unpinnedResourceCount: number
  readonly webgl2Available: boolean
  readonly exceedsMax3DTextureDim?: boolean
  readonly visibilityPaused?: boolean
  readonly forceLocalReslice?: boolean
}

export interface DegradationActionCallbacks {
  /** Step 1: Evict unpinned cached objects (slices, non-active masks). Returns evicted count & freed bytes. */
  readonly evictUnpinned: (targetImageCacheBytes: number) => {
    readonly evictedCount: number
    readonly freedBytes: number
  }
  /** Step 2: Cancel background prefetch tasks. Returns number of cancelled background requests. */
  readonly cancelPrefetch: () => number
  /** Step 3: Notify preview mesh LOD change. */
  readonly onPreviewMeshLodChange?: (lod: PreviewMeshLod) => void
  /** Step 4: Switch from full 3D GPU shared-volume texture to local full-resolution slice reslice. */
  readonly onFallbackLocalReslice?: () => void
  /** Re-compute current usage after an eviction step. */
  readonly measureUsage: () => ResourceUsageInput
}

function clampPositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function clampRatio(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 && value <= 2 ? value : fallback
}

function meshBytesForLod(baseBytes: number, lod: PreviewMeshLod): number {
  if (baseBytes <= 0 || lod === "disabled") return 0
  if (lod === "reduced") return Math.max(1, Math.round(baseBytes * 0.25))
  return baseBytes
}

/**
 * Explicit CPU/VRAM resource budget tracker and 4-step staged degradation manager (plan §6.2 & §16.3):
 *   Step 1: Evict unpinned cached objects (preserving pinned active study & visible slice)
 *   Step 2: Cancel & pause background prefetching
 *   Step 3: Lower preview 3D mesh detail ("full" -> "reduced" -> "disabled")
 *   Step 4: Fallback from full 3D GPU shared-volume texture to full-resolution local slice reslice
 */
export class ResourceBudgetManager {
  private limits: ResourceBudgetLimits
  private imageCacheBytes = 0
  private extraArrayBytes = 0
  private gpuTextureBytes = 0
  private previewMeshBytes = 0
  private previewMeshLod: PreviewMeshLod = "full"
  private pinnedResourceCount = 0
  private unpinnedResourceCount = 0
  private evictedUnpinnedCount = 0
  private degradationLevel: DegradationLevel = 0
  private degradationReasons: string[] = []
  private prefetchPaused = false
  private renderStrategy: RenderStrategy = "shared-volume-mpr"

  constructor(overrides?: Partial<ResourceBudgetLimits>) {
    this.limits = this.normalizeLimits(overrides)
  }

  private normalizeLimits(
    overrides?: Partial<ResourceBudgetLimits>,
    base: ResourceBudgetLimits = DEFAULT_RESOURCE_BUDGET_LIMITS,
  ): ResourceBudgetLimits {
    const cpuDataBudgetBytes = clampPositive(
      overrides?.cpuDataBudgetBytes ?? base.cpuDataBudgetBytes,
      base.cpuDataBudgetBytes,
    )
    const rawCache = clampPositive(
      overrides?.imageCacheBudgetBytes ?? base.imageCacheBudgetBytes,
      base.imageCacheBudgetBytes,
    )
    const imageCacheBudgetBytes = Math.min(rawCache, cpuDataBudgetBytes)
    const gpuBudgetBytes = clampPositive(
      overrides?.gpuBudgetBytes ?? base.gpuBudgetBytes,
      base.gpuBudgetBytes,
    )
    const watermarkHighRatio = clampRatio(
      overrides?.watermarkHighRatio ?? base.watermarkHighRatio,
      base.watermarkHighRatio,
    )
    const watermarkCriticalRatio = Math.max(
      watermarkHighRatio,
      clampRatio(
        overrides?.watermarkCriticalRatio ?? base.watermarkCriticalRatio,
        base.watermarkCriticalRatio,
      ),
    )
    return {
      cpuDataBudgetBytes,
      imageCacheBudgetBytes,
      gpuBudgetBytes,
      watermarkHighRatio,
      watermarkCriticalRatio,
    }
  }

  getLimits(): ResourceBudgetLimits {
    return { ...this.limits }
  }

  setLimits(overrides: Partial<ResourceBudgetLimits>): ResourceBudgetLimits {
    this.limits = this.normalizeLimits(overrides, this.limits)
    return this.getLimits()
  }

  resetLimits(): ResourceBudgetLimits {
    this.limits = { ...DEFAULT_RESOURCE_BUDGET_LIMITS }
    return this.getLimits()
  }

  getRenderStrategy(): RenderStrategy {
    return this.renderStrategy
  }

  getPreviewMeshLod(): PreviewMeshLod {
    return this.previewMeshLod
  }

  isPrefetchPaused(): boolean {
    return this.prefetchPaused
  }

  getDegradationLevel(): DegradationLevel {
    return this.degradationLevel
  }

  getDegradationReasons(): readonly string[] {
    return [...this.degradationReasons]
  }

  /**
   * Evaluate current CPU & GPU usage against configured watermarks and execute
   * the 4-step staged degradation ladder deterministically.
   */
  evaluate(callbacks: DegradationActionCallbacks): ResourceBudgetSnapshot {
    let usage = callbacks.measureUsage()
    const reasons: string[] = []
    let level: DegradationLevel = 0
    let lod: PreviewMeshLod = "full"
    let prefetchPaused = Boolean(usage.visibilityPaused)
    let strategy: RenderStrategy = usage.forceLocalReslice
      ? "local-fullres-reslice"
      : "shared-volume-mpr"

    if (usage.visibilityPaused) {
      reasons.push("TAB_HIDDEN_PAUSED")
    }

    const computeRatios = (
      u: ResourceUsageInput,
      curLod: PreviewMeshLod,
      curStrategy: RenderStrategy,
    ) => {
      const meshBytes = meshBytesForLod(u.previewMeshBaseBytes, curLod)
      const cpuTotal = u.imageCacheBytes + u.extraArrayBytes + meshBytes
      const gpuTex =
        curStrategy === "shared-volume-mpr" && u.webgl2Available
          ? u.gpu3DVolumeTextureBytes
          : u.gpu2DSliceTextureBytes
      const gpuTotal = gpuTex + meshBytes
      const cacheRatio =
        this.limits.imageCacheBudgetBytes > 0
          ? u.imageCacheBytes / this.limits.imageCacheBudgetBytes
          : 0
      const cpuRatio =
        this.limits.cpuDataBudgetBytes > 0
          ? cpuTotal / this.limits.cpuDataBudgetBytes
          : 0
      const gpuRatio =
        this.limits.gpuBudgetBytes > 0
          ? gpuTotal / this.limits.gpuBudgetBytes
          : 0
      return { meshBytes, cpuTotal, gpuTex, gpuTotal, cacheRatio, cpuRatio, gpuRatio }
    }

    let ratios = computeRatios(usage, lod, strategy)
    const high = this.limits.watermarkHighRatio
    const critical = this.limits.watermarkCriticalRatio

    const overHigh = () =>
      ratios.cacheRatio >= high ||
      ratios.cpuRatio >= high ||
      ratios.gpuRatio >= high ||
      Boolean(usage.exceedsMax3DTextureDim)

    const overCritical = () =>
      ratios.cpuRatio >= critical ||
      ratios.gpuRatio >= critical ||
      Boolean(usage.exceedsMax3DTextureDim)

    // Step 1: Evict unpinned cached objects first (keeping pinned active slice/study intact)
    if (overHigh()) {
      const targetCacheBytes = Math.floor(
        this.limits.imageCacheBudgetBytes * Math.max(0.1, high * 0.5),
      )
      const evicted = callbacks.evictUnpinned(targetCacheBytes)
      this.evictedUnpinnedCount += evicted.evictedCount
      level = 1
      reasons.push(
        evicted.evictedCount > 0
          ? `EVICT_UNPINNED_CACHE(evicted=${evicted.evictedCount},freed=${evicted.freedBytes}B)`
          : "EVICT_UNPINNED_CACHE(0_unpinned_remaining)",
      )
      usage = callbacks.measureUsage()
      ratios = computeRatios(usage, lod, strategy)
    }

    // Step 2: Cancel & pause prefetching if still at/above watermark
    if (overHigh()) {
      const cancelled = callbacks.cancelPrefetch()
      prefetchPaused = true
      level = 2
      reasons.push(
        `CANCEL_AND_PAUSE_PREFETCH(cancelled=${cancelled})`,
      )
      usage = callbacks.measureUsage()
      ratios = computeRatios(usage, lod, strategy)
    }

    // Step 3: Lower preview 3D mesh detail ("full" -> "reduced" -> "disabled")
    if (overHigh()) {
      lod = "reduced"
      level = 3
      reasons.push("REDUCE_PREVIEW_MESH_LOD(reduced)")
      ratios = computeRatios(usage, lod, strategy)

      if (overCritical()) {
        lod = "disabled"
        reasons.push("DISABLE_PREVIEW_MESH(disabled)")
        ratios = computeRatios(usage, lod, strategy)
      }
      if (lod !== this.previewMeshLod) {
        callbacks.onPreviewMeshLodChange?.(lod)
      }
    } else if (this.previewMeshLod !== "full") {
      callbacks.onPreviewMeshLodChange?.("full")
    }

    // Step 4: Fallback from full 3D GPU shared-volume texture to local full-resolution slice reslice
    if (overCritical()) {
      strategy = "local-fullres-reslice"
      level = 4
      if (usage.exceedsMax3DTextureDim) {
        reasons.push("WEBGL2_MAX_3D_TEXTURE_EXCEEDED")
      }
      reasons.push("FALLBACK_LOCAL_FULLRES_RESLICE")
      callbacks.onFallbackLocalReslice?.()
      usage = callbacks.measureUsage()
      ratios = computeRatios(usage, lod, strategy)
    } else if (usage.forceLocalReslice) {
      strategy = "local-fullres-reslice"
      callbacks.onFallbackLocalReslice?.()
      usage = callbacks.measureUsage()
      ratios = computeRatios(usage, lod, strategy)
    }

    this.imageCacheBytes = usage.imageCacheBytes
    this.extraArrayBytes = usage.extraArrayBytes
    this.previewMeshLod = lod
    this.previewMeshBytes = ratios.meshBytes
    this.gpuTextureBytes = ratios.gpuTex
    this.pinnedResourceCount = usage.pinnedResourceCount
    this.unpinnedResourceCount = usage.unpinnedResourceCount
    this.degradationLevel = level
    this.degradationReasons = reasons
    this.prefetchPaused = prefetchPaused
    this.renderStrategy = strategy

    return this.snapshot()
  }

  /**
   * Update telemetry readings directly without triggering new degradation steps
   * (e.g., on idle/disposed snapshot or lightweight passive telemetry read).
   */
  syncPassiveUsage(usage: ResourceUsageInput): ResourceBudgetSnapshot {
    this.imageCacheBytes = usage.imageCacheBytes
    this.extraArrayBytes = usage.extraArrayBytes
    this.previewMeshBytes = meshBytesForLod(
      usage.previewMeshBaseBytes,
      this.previewMeshLod,
    )
    this.gpuTextureBytes =
      this.renderStrategy === "shared-volume-mpr" && usage.webgl2Available
        ? usage.gpu3DVolumeTextureBytes
        : usage.gpu2DSliceTextureBytes
    this.pinnedResourceCount = usage.pinnedResourceCount
    this.unpinnedResourceCount = usage.unpinnedResourceCount
    return this.snapshot()
  }

  resetForRelease(): void {
    this.imageCacheBytes = 0
    this.extraArrayBytes = 0
    this.gpuTextureBytes = 0
    this.previewMeshBytes = 0
    this.previewMeshLod = "full"
    this.pinnedResourceCount = 0
    this.unpinnedResourceCount = 0
    this.degradationLevel = 0
    this.degradationReasons = []
    this.prefetchPaused = false
    this.renderStrategy = "shared-volume-mpr"
  }

  snapshot(): ResourceBudgetSnapshot {
    const cpuTotalBytes =
      this.imageCacheBytes + this.extraArrayBytes + this.previewMeshBytes
    const cpuUtilizationRatio =
      this.limits.cpuDataBudgetBytes > 0
        ? Math.round((cpuTotalBytes / this.limits.cpuDataBudgetBytes) * 10000) /
          10000
        : 0
    const gpuTotal = this.gpuTextureBytes + this.previewMeshBytes
    const gpuUtilizationRatio =
      this.limits.gpuBudgetBytes > 0
        ? Math.round((gpuTotal / this.limits.gpuBudgetBytes) * 10000) / 10000
        : 0

    return {
      imageCacheBytes: this.imageCacheBytes,
      extraArrayBytes: this.extraArrayBytes,
      gpuTextureBytes: this.gpuTextureBytes,
      previewMeshBytes: this.previewMeshBytes,
      previewMeshLod: this.previewMeshLod,
      cpuTotalBytes,
      cpuUtilizationRatio,
      gpuUtilizationRatio,
      pinnedResourceCount: this.pinnedResourceCount,
      unpinnedResourceCount: this.unpinnedResourceCount,
      evictedUnpinnedCount: this.evictedUnpinnedCount,
      degradationLevel: this.degradationLevel,
      degradationReasons: [...this.degradationReasons],
      prefetchPaused: this.prefetchPaused,
      renderStrategy: this.renderStrategy,
      budgetLimits: { ...this.limits },
    }
  }
}
