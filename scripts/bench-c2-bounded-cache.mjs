import { execFileSync } from "node:child_process"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
  mountViewer,
} from "../packages/imaging/dist/index.js"

const MIB = 1024 * 1024
const MEASURED_RUNS = 5
const SWITCH_CYCLES = 20
const SWITCH_SCROLL_SLICES = 80 // > 64-slice 32 MiB cap and > 32-slice 16 MiB cap

const WORKLOADS = [
  {
    id: "synth-512x512x385",
    label: "512x512x385 int16 (192.5 MiB)",
    dims: [512, 512, 385],
    initZ: 192,
  },
  {
    id: "crlm-shaped-512x512x141",
    label: "CRLM-CT-1005-shaped 512x512x141 int16 (70.5 MiB)",
    dims: [512, 512, 141],
    initZ: 87,
  },
]

const VARIANT_CONFIGS = [
  {
    id: "eager-shared-axial",
    label: "eager-shared (axial->MPR)",
    layout: "axial",
    autoHydrateMpr: false,
    openHydrateMpr: false,
    waitForMprOnOpen: false,
    volumeBackingMode: "eager-shared",
    axialSliceCacheBudgetBytes: DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
  },
  {
    id: "eager-shared-mpr",
    label: "eager-shared (full MPR)",
    layout: "mpr-3plane",
    autoHydrateMpr: true,
    openHydrateMpr: true,
    waitForMprOnOpen: true,
    volumeBackingMode: "eager-shared",
    axialSliceCacheBudgetBytes: DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
  },
  {
    id: "bounded-lazy-16m",
    label: "bounded-lazy-mpr @ 16 MiB",
    layout: "axial",
    autoHydrateMpr: false,
    openHydrateMpr: false,
    waitForMprOnOpen: false,
    volumeBackingMode: "bounded-lazy-mpr",
    axialSliceCacheBudgetBytes: 16 * MIB,
  },
  {
    id: "bounded-lazy-32m",
    label: "bounded-lazy-mpr @ 32 MiB",
    layout: "axial",
    autoHydrateMpr: false,
    openHydrateMpr: false,
    waitForMprOnOpen: false,
    volumeBackingMode: "bounded-lazy-mpr",
    axialSliceCacheBudgetBytes: 32 * MIB,
  },
]

const SCOPE_DISCLOSURE = {
  canvas2dRasterization: "noop-dom-shim",
  webgl2Available: false,
  io: "in-memory-synthetic",
  browserGpuUnmeasured: true,
}

// 16 deterministic sample points across 512x512 for multi-pixel RGBA verification
const SAMPLE_POINTS = [
  [0, 0],
  [511, 0],
  [0, 511],
  [511, 511],
  [64, 64],
  [128, 192],
  [192, 128],
  [256, 256],
  [255, 256],
  [256, 255],
  [320, 160],
  [160, 320],
  [384, 384],
  [448, 96],
  [96, 448],
  [300, 412],
]

// --- Minimal zero-dependency DOM shim with real ImageData buffer support ---
class MinimalEvent {
  constructor(type, init = {}) {
    this.type = type
    this.cancelable = Boolean(init.cancelable)
    this.defaultPrevented = false
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true
  }
}

class MinimalElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase()
    this.className = ""
    this.style = {}
    this.children = []
    this.attributes = new Map()
    this.listeners = new Map()
    this.width = 512
    this.height = 512
    this.clientWidth = 512
    this.clientHeight = 512
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v))
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null
  }
  append(...nodes) {
    this.children.push(...nodes)
  }
  replaceChildren(...nodes) {
    this.children = [...nodes]
  }
  querySelectorAll() {
    return []
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }
  }
  addEventListener(type, fn, opts) {
    const signal = typeof opts === "object" && opts ? opts.signal : undefined
    if (signal?.aborted) return
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(fn)
    if (signal) {
      signal.addEventListener("abort", () => set.delete(fn), { once: true })
    }
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn)
  }
  dispatchEvent(ev) {
    const set = this.listeners.get(ev.type)
    if (set) {
      for (const fn of [...set]) fn(ev)
    }
    return !ev.defaultPrevented
  }
  getContext(kind) {
    if (this.tagName !== "CANVAS" || kind !== "2d") return null
    if (!this._ctx2d) {
      this._ctx2d = {
        imageSmoothingEnabled: true,
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        font: "",
        textAlign: "left",
        clearRect() {},
        fillRect() {},
        save() {},
        restore() {},
        translate() {},
        scale() {},
        setTransform() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        fillText() {},
        createImageData(w, h) {
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
        },
        putImageData() {},
        drawImage() {},
      }
    }
    return this._ctx2d
  }
}

function installMinimalDom() {
  if (typeof globalThis.Event === "undefined") {
    globalThis.Event = MinimalEvent
  }
  globalThis.HTMLCanvasElement = MinimalElement
  globalThis.document = {
    visibilityState: "visible",
    _listeners: new Map(),
    createElement(tag) {
      return new MinimalElement(tag)
    },
    addEventListener(type, fn, opts) {
      const signal = typeof opts === "object" && opts ? opts.signal : undefined
      if (signal?.aborted) return
      let set = this._listeners.get(type)
      if (!set) {
        set = new Set()
        this._listeners.set(type, set)
      }
      set.add(fn)
      if (signal) {
        signal.addEventListener("abort", () => set.delete(fn), { once: true })
      }
    },
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn)
    },
  }
}

// --- Deterministic 512x512 procedural template (0.5 MiB in harness) ---
const BASE_SLICE_TEMPLATE = new Int16Array(512 * 512)
for (let y = 0; y < 512; y += 1) {
  const row = y * 512
  for (let x = 0; x < 512; x += 1) {
    // Window W=400 L=40 covers HU [-160, +240] -> raw [864, 1264]
    BASE_SLICE_TEMPLATE[row + x] = 880 + ((x * 5 + y * 11) % 360)
  }
}

function expectedRawAt(x, y, z, studySeed) {
  if (x === 256 && y === 256) {
    return 1024 + 40 + ((z + studySeed * 7) % 180)
  }
  if (x === 0 && y === 0) {
    return 900 + ((z + studySeed * 3) % 300)
  }
  if (x === 511 && y === 511) {
    return 920 + ((z * 2 + studySeed * 5) % 300)
  }
  return BASE_SLICE_TEMPLATE[y * 512 + x]
}

function expectedHuAt(x, y, z, studySeed) {
  return expectedRawAt(x, y, z, studySeed) - 1024
}

function expectedGrayscale(hu, width = 400, level = 40) {
  const low = level - width / 2
  const norm = Math.max(0, Math.min(1, (hu - low) / Math.max(1, width)))
  return Math.round(norm * 255)
}

function computeExpectedAxialRgbaChecksum(z, studySeed) {
  let hash = 2166136261 >>> 0
  for (const [x, y] of SAMPLE_POINTS) {
    const g = expectedGrayscale(expectedHuAt(x, y, z, studySeed))
    hash ^= g
    hash = Math.imul(hash, 16777619) >>> 0
    hash ^= 255
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

function computeActualAxialRgbaChecksum(viewer) {
  let hash = 2166136261 >>> 0
  for (const [x, y] of SAMPLE_POINTS) {
    const px = viewer.getCanvasPixelRgba("axial", x, y)
    assert(px !== null, `Missing axial canvas pixel at (${x},${y})`)
    assert(px[0] === px[1] && px[1] === px[2], `Non-grayscale pixel at (${x},${y})`)
    hash ^= px[0]
    hash = Math.imul(hash, 16777619) >>> 0
    hash ^= px[3]
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

function createSyntheticSource(workload, volumeId, studySeed = 0) {
  const [nx, ny, nz] = workload.dims
  const slicePixels = nx * ny
  const singleSliceBytes = slicePixels * 2
  const fullVolumeBytes = slicePixels * nz * 2
  const volumeRef = { id: volumeId, revision: 1 }
  const grid = {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId: `bench-frame-${volumeId}`,
      dicomFrameOfReferenceUID: `1.2.826.0.1.3680043.bench.${studySeed}`,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [nx, ny, nz],
    voxelToWorld: [
      0.7, 0, 0, -179.2,
      0, 0.7, 0, -179.2,
      0, 0, 1.0, -300,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }

  let singleFetchCount = 0
  let batchFetchCount = 0

  const buildSlice = (z) => {
    const rawValues = new Int16Array(BASE_SLICE_TEMPLATE)
    rawValues[256 * nx + 256] = expectedRawAt(256, 256, z, studySeed)
    rawValues[0] = expectedRawAt(0, 0, z, studySeed)
    rawValues[slicePixels - 1] = expectedRawAt(511, 511, z, studySeed)
    return {
      sliceIndex: z,
      width: nx,
      height: ny,
      dtype: "int16",
      rawValues,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      byteLength: singleSliceBytes,
      httpStatus: 206,
    }
  }

  const dataSource = {
    id: `bench-src-${volumeId}`,
    async getVolumeMetadata() {
      return {
        volumeRef,
        name: `Bench CT ${nx}x${ny}x${nz} (${volumeId})`,
        grid,
        geometryCapability: "3d-regular-grid",
        defaultRescaleSlope: 1,
        defaultRescaleIntercept: -1024,
        initialCrosshairVoxel: [256, 256, workload.initZ],
      }
    },
    async readAxialSlice(_vol, z) {
      singleFetchCount += 1
      return buildSlice(z)
    },
    async readAxialSliceBatch(_vol, indices) {
      batchFetchCount += indices.length
      return indices.map((z) => buildSlice(z))
    },
  }

  return {
    volumeRef,
    dataSource,
    singleSliceBytes,
    fullVolumeBytes,
    getCounts: () => ({
      singleFetchCount,
      batchFetchCount,
      totalSlicesFetched: singleFetchCount + batchFetchCount,
    }),
  }
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Benchmark verification failed: ${msg}`)
  }
}

/** Nearest-rank quantile (for N=5, q=0.95 selects index 4 = true p95/max; q=0.5 selects index 2 = exact median). */
function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * q) - 1),
  )
  return sorted[idx]
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    median: round2(quantile(sorted, 0.5)),
    p95: round2(quantile(sorted, 0.95)),
    min: round2(sorted[0] ?? 0),
    max: round2(sorted[sorted.length - 1] ?? 0),
  }
}

function round2(n) {
  return Math.round(n * 100) / 100
}

function toMiB(bytes) {
  return round2(bytes / MIB)
}

function sampleMemory() {
  const m = process.memoryUsage()
  return {
    rssBytes: m.rss,
    heapUsedBytes: m.heapUsed,
    arrayBuffersBytes: m.arrayBuffers,
  }
}

async function settleGc() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc()
    await new Promise((r) => setTimeout(r, 5))
    globalThis.gc()
  }
}

function verifyAxialFrame(viewer, z, studySeed, label) {
  const st = viewer.snapshot()
  assert(
    st.crosshair?.hu === expectedHuAt(256, 256, z, studySeed),
    `${label}: z=${z} HU mismatch`,
  )
  const expectedChecksum = computeExpectedAxialRgbaChecksum(z, studySeed)
  const actualChecksum = computeActualAxialRgbaChecksum(viewer)
  assert(
    actualChecksum === expectedChecksum,
    `${label}: z=${z} multi-pixel RGBA checksum mismatch (${actualChecksum} !== ${expectedChecksum})`,
  )
  return st
}

/**
 * Phase A (clean axial-only process): NEVER runs MPR promotion in bounded-lazy-* so OS RSS
 * reflects pure axial-only memory without any 192.5 MiB / 70.5 MiB MPR warm-up contamination.
 */
async function runAxialPhaseOnce(workload, config, studySeed) {
  await settleGc()
  const container = document.createElement("div")
  const src = createSyntheticSource(workload, `axial-${config.id}-${studySeed}`, studySeed)
  const memBefore = sampleMemory()

  let firstFrameCallbackMs = null
  let firstFrameStartMs = 0
  let firstFrameTel = null

  const viewer = mountViewer({
    container,
    dataSource: src.dataSource,
    layout: config.layout,
    autoHydrateMpr: config.autoHydrateMpr,
    volumeBackingMode: config.volumeBackingMode,
    axialSliceCacheBudgetBytes: config.axialSliceCacheBudgetBytes,
    prefetchRadius: 0,
    windowWidth: 400,
    windowLevel: 40,
    onFirstFrame: () => {
      firstFrameCallbackMs = performance.now() - firstFrameStartMs
      const snap = viewer.snapshot()
      firstFrameTel = {
        volumeBackingStage: snap.telemetry.volumeBackingStage,
        sharedVolumeBytes: snap.telemetry.sharedVolumeBytes,
        imageCacheBytes: snap.telemetry.imageCacheBytes,
        totalCpuBufferBytes: snap.telemetry.totalCpuBufferBytes,
        gpuTextureBytes: snap.telemetry.gpuTextureBytes,
      }
    },
  })

  firstFrameStartMs = performance.now()
  const openState = await viewer.open(src.volumeRef, {
    initialCrosshairVoxel: [256, 256, workload.initZ],
    hydrateMpr: config.openHydrateMpr,
  })
  assert(firstFrameCallbackMs !== null && firstFrameTel !== null, `${config.id}: onFirstFrame did not fire`)
  assert(openState.firstFrameCount === 1, `${config.id}: firstFrameCount !== 1`)
  verifyAxialFrame(viewer, workload.initZ, studySeed, `${config.id}:firstFrame`)
  const memAfterFirstFrame = sampleMemory()

  if (config.volumeBackingMode === "bounded-lazy-mpr") {
    assert(firstFrameTel.sharedVolumeBytes === 0, `${config.id}: firstFrame sharedVolumeBytes !== 0`)
    assert(firstFrameTel.imageCacheBytes === src.singleSliceBytes, `${config.id}: firstFrame imageCacheBytes !== 1 slice`)
    assert(firstFrameTel.gpuTextureBytes === 0, `${config.id}: bounded firstFrame gpuTextureBytes !== 0`)
  } else {
    assert(firstFrameTel.sharedVolumeBytes === src.fullVolumeBytes, `${config.id}: eager firstFrame sharedVolumeBytes mismatch`)
    assert(firstFrameTel.imageCacheBytes === 0, `${config.id}: eager firstFrame imageCacheBytes !== 0`)
  }

  if (config.waitForMprOnOpen) {
    await viewer.whenMprReady()
  }

  // Scroll 100 distinct axial slices (z = 0..99)
  let peakScrollImageCacheBytes = 0
  let peakScrollTotalCpuBytes = 0
  for (let z = 0; z < 100; z += 1) {
    await viewer.setSlice("axial", z)
    const st = verifyAxialFrame(viewer, z, studySeed, `${config.id}:scroll`)
    if (st.telemetry.imageCacheBytes > peakScrollImageCacheBytes) {
      peakScrollImageCacheBytes = st.telemetry.imageCacheBytes
    }
    if (st.telemetry.totalCpuBufferBytes > peakScrollTotalCpuBytes) {
      peakScrollTotalCpuBytes = st.telemetry.totalCpuBufferBytes
    }
    if (config.volumeBackingMode === "bounded-lazy-mpr") {
      assert(st.telemetry.sharedVolumeBytes === 0, `${config.id}: scroll sharedVolumeBytes !== 0`)
      assert(
        st.telemetry.imageCacheBytes <= config.axialSliceCacheBudgetBytes,
        `${config.id}: scroll exceeded cache budget at z=${z}`,
      )
    }
  }
  const memAfterScroll = sampleMemory()

  // Hit pass: 32 hot slices (z = 99..68)
  const fetchesBeforeHits = src.getCounts().totalSlicesFetched
  const hitLatenciesMs = []
  for (let i = 0; i < 32; i += 1) {
    const z = 99 - i
    const t0 = performance.now()
    await viewer.setSlice("axial", z)
    hitLatenciesMs.push(performance.now() - t0)
    verifyAxialFrame(viewer, z, studySeed, `${config.id}:hit`)
  }
  assert(
    src.getCounts().totalSlicesFetched === fetchesBeforeHits,
    `${config.id}: hit pass triggered fetches`,
  )

  // Miss pass: 32 evicted slices (z = 0..31)
  const fetchesBeforeMisses = src.getCounts().totalSlicesFetched
  const missLatenciesMs = []
  for (let z = 0; z < 32; z += 1) {
    const t0 = performance.now()
    await viewer.setSlice("axial", z)
    missLatenciesMs.push(performance.now() - t0)
    verifyAxialFrame(viewer, z, studySeed, `${config.id}:miss`)
  }
  const missFetches = src.getCounts().totalSlicesFetched - fetchesBeforeMisses
  if (config.volumeBackingMode === "bounded-lazy-mpr") {
    assert(missFetches === 32, `${config.id}: expected 32 miss fetches, got ${missFetches}`)
  } else {
    assert(missFetches === 0, `${config.id}: expected 0 miss fetches in eager mode, got ${missFetches}`)
  }

  viewer.dispose()
  const afterDispose = viewer.snapshot().telemetry
  assert(
    afterDispose.sharedVolumeBytes === 0 &&
      afterDispose.imageCacheBytes === 0 &&
      afterDispose.totalCpuBufferBytes === 0 &&
      afterDispose.activeListenerCount === 0,
    `${config.id}: axial phase dispose leaked resources`,
  )

  return {
    firstFrameMs: firstFrameCallbackMs,
    firstFrameTel,
    peakScrollImageCacheBytes,
    peakScrollTotalCpuBytes,
    hitLatenciesMs,
    missLatenciesMs,
    missFetches,
    rssFirstFrameMiB: toMiB(memAfterFirstFrame.rssBytes),
    rssDeltaFirstFrameMiB: toMiB(memAfterFirstFrame.rssBytes - memBefore.rssBytes),
    rssScrollMiB: toMiB(memAfterScroll.rssBytes),
    rssDeltaScrollMiB: toMiB(memAfterScroll.rssBytes - memBefore.rssBytes),
    heapUsedFirstFrameMiB: toMiB(memAfterFirstFrame.heapUsedBytes),
    heapUsedScrollMiB: toMiB(memAfterScroll.heapUsedBytes),
    arrayBufFirstFrameMiB: toMiB(memAfterFirstFrame.arrayBuffersBytes),
    arrayBufScrollMiB: toMiB(memAfterScroll.arrayBuffersBytes),
  }
}

/**
 * Phase B (MPR promotion & full-volume checksum parity): measures Stage 2 hydration/promotion
 * from consistent boundary (Stage 1 completion -> whenMprReady) and reports real reused/fetched counts.
 */
async function runMprPhaseOnce(workload, config, studySeed) {
  await settleGc()
  const container = document.createElement("div")
  const src = createSyntheticSource(workload, `mpr-${config.id}-${studySeed}`, studySeed)
  const memBefore = sampleMemory()
  const [, , nz] = workload.dims

  let openStartMs = 0
  let stage1CompleteMs = 0
  let fetchesAtStage1 = 0

  const viewer = mountViewer({
    container,
    dataSource: src.dataSource,
    layout: config.layout,
    autoHydrateMpr: config.autoHydrateMpr,
    volumeBackingMode: config.volumeBackingMode,
    axialSliceCacheBudgetBytes: config.axialSliceCacheBudgetBytes,
    prefetchRadius: 0,
    windowWidth: 400,
    windowLevel: 40,
    onFirstFrame: () => {
      stage1CompleteMs = performance.now()
      fetchesAtStage1 = src.getCounts().totalSlicesFetched
    },
  })

  openStartMs = performance.now()
  await viewer.open(src.volumeRef, {
    initialCrosshairVoxel: [256, 256, workload.initZ],
    hydrateMpr: config.openHydrateMpr,
  })

  let mprPromotionMs = 0
  let reusedOnPromotion = 0
  let fetchedOnPromotion = 0

  if (config.waitForMprOnOpen) {
    const mprEv = await viewer.whenMprReady()
    mprPromotionMs = performance.now() - stage1CompleteMs
    reusedOnPromotion = mprEv.reusedSliceCount
    fetchedOnPromotion = src.getCounts().totalSlicesFetched - fetchesAtStage1
  } else {
    // Scroll 100 axial slices so bounded caches are realistically full before promotion
    for (let z = 0; z < 100; z += 1) {
      await viewer.setSlice("axial", z)
    }
    const beforePromoFetches = src.getCounts().totalSlicesFetched
    const tPromo = performance.now()
    viewer.setLayout("mpr-3plane")
    const mprEv = await viewer.hydrateMpr()
    mprPromotionMs = performance.now() - tPromo
    fetchedOnPromotion = src.getCounts().totalSlicesFetched - beforePromoFetches
    reusedOnPromotion =
      config.volumeBackingMode === "bounded-lazy-mpr"
        ? viewer.snapshot().telemetry.reusedCachedSlicesOnPromotion
        : mprEv.reusedSliceCount

    if (config.volumeBackingMode === "bounded-lazy-mpr") {
      const expectedCached = Math.floor(
        config.axialSliceCacheBudgetBytes / src.singleSliceBytes,
      )
      assert(
        reusedOnPromotion === expectedCached &&
          fetchedOnPromotion === nz - expectedCached,
        `${config.id}: promotion reused/fetched mismatch (${reusedOnPromotion}/${fetchedOnPromotion})`,
      )
    }
  }
  const totalToMprReadyMs = performance.now() - openStartMs
  assert(
    reusedOnPromotion + fetchedOnPromotion === nz,
    `${config.id}: reused (${reusedOnPromotion}) + fetched (${fetchedOnPromotion}) !== nz (${nz})`,
  )

  const mprState = viewer.snapshot()
  const memAfterMpr = sampleMemory()
  assert(mprState.stage === "mpr-ready", `${config.id}: expected mpr-ready`)
  assert(mprState.telemetry.sharedVolumeBytes === src.fullVolumeBytes, `${config.id}: steady sharedVolumeBytes mismatch`)
  assert(mprState.telemetry.imageCacheBytes === 0, `${config.id}: steady imageCacheBytes MUST be 0 (no 2x duplication)`)
  assert(
    mprState.telemetry.totalCpuBufferBytes <= Math.round(src.fullVolumeBytes * 1.05),
    `${config.id}: steady totalCpuBufferBytes exceeded 1.05x single volume`,
  )

  await viewer.setSlice("axial", workload.initZ)
  const probes = viewer.probePlaneLandmarks()
  for (const plane of ["axial", "coronal", "sagittal"]) {
    assert(probes[plane].active, `${config.id}: plane ${plane} inactive`)
    assert(
      probes[plane].hu === expectedHuAt(256, 256, workload.initZ, studySeed),
      `${config.id}: plane ${plane} HU mismatch`,
    )
    assert(probes[plane].roundtripErrorMm === 0, `${config.id}: plane ${plane} roundtrip != 0`)
  }
  const digest = viewer.getDataIntegrityDigest()

  viewer.dispose()
  const afterDispose = viewer.snapshot().telemetry
  assert(
    afterDispose.sharedVolumeBytes === 0 &&
      afterDispose.imageCacheBytes === 0 &&
      afterDispose.totalCpuBufferBytes === 0 &&
      afterDispose.activeListenerCount === 0,
    `${config.id}: mpr phase dispose leaked resources`,
  )

  return {
    studySeed,
    digest,
    mprPromotionMs,
    totalToMprReadyMs,
    reusedOnPromotion,
    fetchedOnPromotion,
    mprSteadyTel: {
      sharedVolumeBytes: mprState.telemetry.sharedVolumeBytes,
      imageCacheBytes: mprState.telemetry.imageCacheBytes,
      totalCpuBufferBytes: mprState.telemetry.totalCpuBufferBytes,
      gpuTextureBytes: mprState.telemetry.gpuTextureBytes,
      ratioVsSingleVolume: round2(
        mprState.telemetry.totalCpuBufferBytes / src.fullVolumeBytes,
      ),
    },
    rssMprMiB: toMiB(memAfterMpr.rssBytes),
    rssDeltaMprMiB: toMiB(memAfterMpr.rssBytes - memBefore.rssBytes),
    heapUsedMprMiB: toMiB(memAfterMpr.heapUsedBytes),
    arrayBufMprMiB: toMiB(memAfterMpr.arrayBuffersBytes),
  }
}

/**
 * Phase C (clean 20-cycle study switch drift): scrolls 80 distinct slices per cycle
 * (exceeding both 16 MiB and 32 MiB caps so LRU eviction exercises every cycle),
 * and enforces <= 10% CPU buffer and RSS drift assertions.
 */
async function run20CycleSwitchDrift(workload, config) {
  await settleGc()
  const container = document.createElement("div")
  const firstSrc = createSyntheticSource(workload, `switch-${config.id}-warm`, 99)
  const viewer = mountViewer({
    container,
    dataSource: firstSrc.dataSource,
    layout: config.layout,
    autoHydrateMpr: config.autoHydrateMpr,
    volumeBackingMode: config.volumeBackingMode,
    axialSliceCacheBudgetBytes: config.axialSliceCacheBudgetBytes,
    prefetchRadius: 0,
  })

  // 1 untimed warm-up cycle so V8 JIT and allocator pools reach steady state
  await viewer.open(firstSrc.volumeRef, {
    dataSource: firstSrc.dataSource,
    initialCrosshairVoxel: [256, 256, workload.initZ],
    hydrateMpr: config.openHydrateMpr,
    waitForMpr: config.waitForMprOnOpen,
  })
  for (let z = 0; z < SWITCH_SCROLL_SLICES; z += 1) {
    await viewer.setSlice("axial", z)
  }
  await settleGc()

  const cycleCpuBytes = []
  const cycleRssBytes = []
  const cycleHeapBytes = []
  const cycleArrayBufBytes = []
  let totalEvictionsAcrossCycles = 0

  for (let i = 0; i < SWITCH_CYCLES; i += 1) {
    const src = createSyntheticSource(workload, `switch-${config.id}-${i}`, i)
    await viewer.open(src.volumeRef, {
      dataSource: src.dataSource,
      initialCrosshairVoxel: [256, 256, workload.initZ],
      hydrateMpr: config.openHydrateMpr,
      waitForMpr: config.waitForMprOnOpen,
    })
    for (let z = 0; z < SWITCH_SCROLL_SLICES; z += 1) {
      await viewer.setSlice("axial", z)
    }
    const st = verifyAxialFrame(viewer, SWITCH_SCROLL_SLICES - 1, i, `${config.id}:switch${i}`)
    if (config.volumeBackingMode === "bounded-lazy-mpr") {
      assert(st.telemetry.sharedVolumeBytes === 0, `${config.id} cycle ${i}: sharedVolumeBytes != 0`)
      assert(
        st.telemetry.imageCacheBytes <= config.axialSliceCacheBudgetBytes,
        `${config.id} cycle ${i}: exceeded cache budget`,
      )
      assert(
        st.telemetry.fetchMetrics.evictedSliceCount > 0,
        `${config.id} cycle ${i}: expected LRU evictions > 0 when scrolling ${SWITCH_SCROLL_SLICES} slices`,
      )
      totalEvictionsAcrossCycles += st.telemetry.fetchMetrics.evictedSliceCount
    } else {
      assert(st.telemetry.imageCacheBytes === 0, `${config.id} cycle ${i}: imageCacheBytes != 0`)
      assert(st.telemetry.sharedVolumeBytes === src.fullVolumeBytes, `${config.id} cycle ${i}: sharedVolumeBytes mismatch`)
    }
    await settleGc()
    const mem = sampleMemory()
    cycleCpuBytes.push(st.telemetry.totalCpuBufferBytes)
    cycleRssBytes.push(mem.rssBytes)
    cycleHeapBytes.push(mem.heapUsedBytes)
    cycleArrayBufBytes.push(mem.arrayBuffersBytes)
  }

  viewer.dispose()
  const disposed = viewer.snapshot().telemetry
  assert(
    disposed.sharedVolumeBytes === 0 &&
      disposed.imageCacheBytes === 0 &&
      disposed.totalCpuBufferBytes === 0 &&
      disposed.activeListenerCount === 0,
    `${config.id} 20-cycle dispose leaked resources`,
  )

  const earlyRss = quantile(cycleRssBytes.slice(0, 5), 0.5)
  const lateRss = quantile(cycleRssBytes.slice(-5), 0.5)
  const rssDriftPct = earlyRss > 0 ? round2(((lateRss - earlyRss) / earlyRss) * 100) : 0

  const earlyCpu = quantile(cycleCpuBytes.slice(0, 5), 0.5)
  const lateCpu = quantile(cycleCpuBytes.slice(-5), 0.5)
  const cpuBufferDriftPct =
    earlyCpu > 0 ? round2(((lateCpu - earlyCpu) / earlyCpu) * 100) : 0

  assert(
    cpuBufferDriftPct <= 10,
    `${config.id}: 20-cycle CPU buffer drift ${cpuBufferDriftPct}% exceeded 10% threshold`,
  )
  assert(
    rssDriftPct <= 10,
    `${config.id}: 20-cycle RSS drift ${rssDriftPct}% exceeded 10% threshold`,
  )

  return {
    cycles: SWITCH_CYCLES,
    slicesScrolledPerCycle: SWITCH_SCROLL_SLICES,
    totalEvictionsAcrossCycles,
    earlyMedianCpuMiB: toMiB(earlyCpu),
    lateMedianCpuMiB: toMiB(lateCpu),
    cpuBufferDriftPct,
    earlyMedianRssMiB: toMiB(earlyRss),
    lateMedianRssMiB: toMiB(lateRss),
    rssDriftPct,
    lateMedianHeapMiB: toMiB(quantile(cycleHeapBytes.slice(-5), 0.5)),
    lateMedianArrayBuffersMiB: toMiB(quantile(cycleArrayBufBytes.slice(-5), 0.5)),
    afterDisposeClean: true,
  }
}

async function runWorkerPhase(workloadId, variantId, phase) {
  installMinimalDom()
  const workload = WORKLOADS.find((w) => w.id === workloadId)
  const cfg = VARIANT_CONFIGS.find((c) => c.id === variantId)
  if (!workload) throw new Error(`Unknown workload: ${workloadId}`)
  if (!cfg) throw new Error(`Unknown variant: ${variantId}`)

  if (phase === "axial") {
    // 1 untimed warm-up run (axial-only, zero MPR allocation in bounded modes)
    await runAxialPhaseOnce(workload, cfg, 99)
    const runs = []
    for (let r = 0; r < MEASURED_RUNS; r += 1) {
      runs.push(await runAxialPhaseOnce(workload, cfg, r))
    }
    console.log(
      JSON.stringify({
        gcExposed: typeof globalThis.gc === "function",
        firstFrameMs: summarize(runs.map((r) => r.firstFrameMs)),
        firstFrameSharedMiB: toMiB(runs[0].firstFrameTel.sharedVolumeBytes),
        firstFrameCacheMiB: toMiB(runs[0].firstFrameTel.imageCacheBytes),
        firstFrameTotalCpuMiB: toMiB(runs[0].firstFrameTel.totalCpuBufferBytes),
        firstFrameGpuTexMiB: toMiB(runs[0].firstFrameTel.gpuTextureBytes),
        scroll100PeakCacheMiB: toMiB(
          Math.max(...runs.map((r) => r.peakScrollImageCacheBytes)),
        ),
        scroll100PeakCpuMiB: toMiB(
          Math.max(...runs.map((r) => r.peakScrollTotalCpuBytes)),
        ),
        scrollHitMs: summarize(runs.flatMap((r) => r.hitLatenciesMs)),
        scrollMissMs: summarize(runs.flatMap((r) => r.missLatenciesMs)),
        missFetches: runs[0].missFetches,
        rssFirstFrameMiB: summarize(runs.map((r) => r.rssFirstFrameMiB)),
        rssDeltaFirstFrameMiB: summarize(runs.map((r) => r.rssDeltaFirstFrameMiB)),
        rssScrollMiB: summarize(runs.map((r) => r.rssScrollMiB)),
        rssDeltaScrollMiB: summarize(runs.map((r) => r.rssDeltaScrollMiB)),
        heapUsedFirstFrameMiB: summarize(runs.map((r) => r.heapUsedFirstFrameMiB)),
        heapUsedScrollMiB: summarize(runs.map((r) => r.heapUsedScrollMiB)),
        arrayBufFirstFrameMiB: summarize(runs.map((r) => r.arrayBufFirstFrameMiB)),
        arrayBufScrollMiB: summarize(runs.map((r) => r.arrayBufScrollMiB)),
      }),
    )
    return
  }

  if (phase === "mpr") {
    await runMprPhaseOnce(workload, cfg, 99)
    const runs = []
    for (let r = 0; r < MEASURED_RUNS; r += 1) {
      runs.push(await runMprPhaseOnce(workload, cfg, r))
    }
    console.log(
      JSON.stringify({
        digestsBySeed: runs.map((r) => ({
          seed: r.studySeed,
          ctLength: r.digest.ctLength,
          ctSampleChecksum: r.digest.ctSampleChecksum,
        })),
        mprPromotionMs: summarize(runs.map((r) => r.mprPromotionMs)),
        totalToMprReadyMs: summarize(runs.map((r) => r.totalToMprReadyMs)),
        reusedOnPromotion: runs[0].reusedOnPromotion,
        fetchedOnPromotion: runs[0].fetchedOnPromotion,
        mprSteadySharedMiB: toMiB(runs[0].mprSteadyTel.sharedVolumeBytes),
        mprSteadyCacheMiB: toMiB(runs[0].mprSteadyTel.imageCacheBytes),
        mprSteadyTotalCpuMiB: toMiB(runs[0].mprSteadyTel.totalCpuBufferBytes),
        mprSteadyGpuTexMiB: toMiB(runs[0].mprSteadyTel.gpuTextureBytes),
        mprSteadyRatioVsSingleVolume: runs[0].mprSteadyTel.ratioVsSingleVolume,
        rssMprMiB: summarize(runs.map((r) => r.rssMprMiB)),
        rssDeltaMprMiB: summarize(runs.map((r) => r.rssDeltaMprMiB)),
        heapUsedMprMiB: summarize(runs.map((r) => r.heapUsedMprMiB)),
        arrayBufMprMiB: summarize(runs.map((r) => r.arrayBufMprMiB)),
      }),
    )
    return
  }

  if (phase === "switch20") {
    const switch20 = await run20CycleSwitchDrift(workload, cfg)
    console.log(JSON.stringify(switch20))
    return
  }

  throw new Error(`Unknown phase: ${phase}`)
}

function runIsolatedWorker(workloadId, variantId, phase) {
  const scriptPath = fileURLToPath(import.meta.url)
  const raw = execFileSync(
    process.execPath,
    ["--expose-gc", scriptPath, "--worker", workloadId, variantId, phase],
    { encoding: "utf8", maxBuffer: 16 * MIB },
  )
  return JSON.parse(raw.trim())
}

async function main() {
  const workerIdx = process.argv.indexOf("--worker")
  if (workerIdx !== -1) {
    const workloadId = process.argv[workerIdx + 1]
    const variantId = process.argv[workerIdx + 2]
    const phase = process.argv[workerIdx + 3]
    await runWorkerPhase(workloadId, variantId, phase)
    return
  }

  const jsonOnly = process.argv.includes("--json")
  const workloadReports = []

  for (const wl of WORKLOADS) {
    const results = []
    for (const cfg of VARIANT_CONFIGS) {
      const axial = runIsolatedWorker(wl.id, cfg.id, "axial")
      const mpr = runIsolatedWorker(wl.id, cfg.id, "mpr")
      const switch20 = runIsolatedWorker(wl.id, cfg.id, "switch20")
      results.push({
        id: cfg.id,
        label: cfg.label,
        volumeBackingMode: cfg.volumeBackingMode,
        axialBudgetMiB: toMiB(cfg.axialSliceCacheBudgetBytes),
        runs: MEASURED_RUNS,
        ...axial,
        ...mpr,
        switch20,
      })
    }

    // Cross-verify bit-exact full-volume checksum parity across ALL 4 isolated variants & all 5 seeds
    const baselineDigests = results[0].digestsBySeed
    for (const r of results.slice(1)) {
      assert(
        r.digestsBySeed.length === baselineDigests.length,
        `${wl.id}/${r.id}: digest seed count mismatch`,
      )
      for (let i = 0; i < baselineDigests.length; i += 1) {
        assert(
          r.digestsBySeed[i].ctLength === baselineDigests[i].ctLength &&
            r.digestsBySeed[i].ctSampleChecksum ===
              baselineDigests[i].ctSampleChecksum,
          `${wl.id}/${r.id} seed ${i}: volume checksum mismatch vs eager-shared baseline!`,
        )
      }
    }

    const [nx, ny, nz] = wl.dims
    workloadReports.push({
      id: wl.id,
      label: wl.label,
      dimensionsXYZ: wl.dims,
      dtype: "int16",
      singleSliceBytes: nx * ny * 2,
      fullVolumeBytes: nx * ny * nz * 2,
      fullVolumeMiB: toMiB(nx * ny * nz * 2),
      parityVerified: true,
      results,
    })
  }

  const report = {
    benchmark: "c2-bounded-frame-cache-ab",
    nodeVersion: process.version,
    isolatedWorkerProcessesPerPhase: true,
    scope: SCOPE_DISCLOSURE,
    measuredRunsPerVariant: MEASURED_RUNS,
    switchCycles: SWITCH_CYCLES,
    switchScrollSlicesPerCycle: SWITCH_SCROLL_SLICES,
    workloads: workloadReports,
  }

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log(
    `# C2 Bounded-Lazy-MPR A/B Benchmark (N=${MEASURED_RUNS} runs + ${SWITCH_CYCLES}-cycle switch @ ${SWITCH_SCROLL_SLICES} slices/cycle, isolated per-phase processes)`,
  )
  console.log(
    `Node ${process.version} · scope=${JSON.stringify(SCOPE_DISCLOSURE)}\n`,
  )

  for (const wl of workloadReports) {
    console.log(`## Workload: ${wl.label} (crossVariantDigestParity=${wl.parityVerified})\n`)
    console.log(
      "| Mode | 1st-Frame CPU (shared/cache/total MiB) | 1st-Frame RSS / dRSS / Heap / ABuf / GPU (med MiB) | 1st-Frame ms (med / p95) | Scroll-100 Peak CPU (MiB) | Hit ms (med / p95) | Miss ms (med / p95 · fetches) | MPR Promo ms (med / p95) | Reused / Fetched | MPR Steady CPU (shared/cache/total MiB) | 20-Cycle Drift (CPU% / RSS% · evicts) |",
    )
    console.log(
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    )
    for (const r of wl.results) {
      console.log(
        `| ${r.label} | ${r.firstFrameSharedMiB}/${r.firstFrameCacheMiB}/${r.firstFrameTotalCpuMiB} | ${r.rssFirstFrameMiB.median} / ${r.rssDeltaFirstFrameMiB.median} / ${r.heapUsedFirstFrameMiB.median} / ${r.arrayBufFirstFrameMiB.median} / ${r.firstFrameGpuTexMiB} | ${r.firstFrameMs.median} / ${r.firstFrameMs.p95} | ${r.scroll100PeakCpuMiB} (cache ${r.scroll100PeakCacheMiB}) | ${r.scrollHitMs.median} / ${r.scrollHitMs.p95} | ${r.scrollMissMs.median} / ${r.scrollMissMs.p95} (${r.missFetches}) | ${r.mprPromotionMs.median} / ${r.mprPromotionMs.p95} | ${r.reusedOnPromotion} / ${r.fetchedOnPromotion} | ${r.mprSteadySharedMiB}/${r.mprSteadyCacheMiB}/${r.mprSteadyTotalCpuMiB} (${r.mprSteadyRatioVsSingleVolume}x) | ${r.switch20.cpuBufferDriftPct}% / ${r.switch20.rssDriftPct}% (${r.switch20.totalEvictionsAcrossCycles}) |`,
      )
    }
    console.log("")
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
