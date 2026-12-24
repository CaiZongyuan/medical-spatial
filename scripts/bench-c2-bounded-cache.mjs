import { execFileSync } from "node:child_process"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
  mountViewer,
} from "../packages/imaging/dist/index.js"

const MIB = 1024 * 1024
const DIMS = [512, 512, 385]
const [NX, NY, NZ] = DIMS
const SLICE_PIXELS = NX * NY
const SINGLE_SLICE_BYTES = SLICE_PIXELS * 2 // 524,288 B (0.5 MiB)
const FULL_VOLUME_BYTES = NX * NY * NZ * 2 // 201,850,880 B (192.5 MiB)
const CX = 256
const CY = 256
const INIT_Z = 192
const MEASURED_RUNS = 5
const SWITCH_CYCLES = 20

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

// --- Deterministic 512x512x385 int16 procedural fixture (0.5 MiB template in harness) ---
const BASE_SLICE_TEMPLATE = new Int16Array(SLICE_PIXELS)
for (let y = 0; y < NY; y += 1) {
  const row = y * NX
  for (let x = 0; x < NX; x += 1) {
    BASE_SLICE_TEMPLATE[row + x] = 24 + ((x * 5 + y * 11) % 900)
  }
}

function expectedRawAtLandmark(z, studySeed) {
  return 1024 + 40 + ((z + studySeed * 7) % 180)
}

function expectedHuAtLandmark(z, studySeed) {
  return expectedRawAtLandmark(z, studySeed) - 1024
}

function expectedGrayscale(hu, width = 400, level = 40) {
  const low = level - width / 2
  const norm = Math.max(0, Math.min(1, (hu - low) / Math.max(1, width)))
  return Math.round(norm * 255)
}

function createSynthetic512Source(volumeId, studySeed = 0) {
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
    dimensionsXYZ: [NX, NY, NZ],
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
    rawValues[CY * NX + CX] = expectedRawAtLandmark(z, studySeed)
    rawValues[0] = 100 + z + studySeed
    rawValues[SLICE_PIXELS - 1] = 200 + z + studySeed
    return {
      sliceIndex: z,
      width: NX,
      height: NY,
      dtype: "int16",
      rawValues,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      byteLength: SINGLE_SLICE_BYTES,
      httpStatus: 206,
    }
  }

  const dataSource = {
    id: `bench-src-${volumeId}`,
    async getVolumeMetadata() {
      return {
        volumeRef,
        name: `Bench CT 512x512x385 (${volumeId})`,
        grid,
        geometryCapability: "3d-regular-grid",
        defaultRescaleSlope: 1,
        defaultRescaleIntercept: -1024,
        initialCrosshairVoxel: [CX, CY, INIT_Z],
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

function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))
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

function maybeGc() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc()
  }
}

async function runSingleScenario(config, studySeed) {
  maybeGc()
  const container = document.createElement("div")
  const src = createSynthetic512Source(`vol-${config.id}-${studySeed}`, studySeed)
  const memBefore = sampleMemory()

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
  })

  // 1. Stage 1 First Frame
  const tOpenStart = performance.now()
  const openState = await viewer.open(src.volumeRef, {
    initialCrosshairVoxel: [CX, CY, INIT_Z],
    hydrateMpr: config.openHydrateMpr,
  })
  const firstFrameMs = performance.now() - tOpenStart
  const memAfterFirstFrame = sampleMemory()

  assert(openState.firstFrameCount === 1, `${config.id}: firstFrameCount !== 1`)
  assert(
    openState.crosshair?.hu === expectedHuAtLandmark(INIT_Z, studySeed),
    `${config.id}: first-frame HU mismatch`,
  )
  const pxInit = viewer.getCanvasPixelRgba("axial", CX, CY)
  const expGrayInit = expectedGrayscale(expectedHuAtLandmark(INIT_Z, studySeed))
  assert(
    pxInit && pxInit[0] === expGrayInit && pxInit[3] === 255,
    `${config.id}: first-frame painted pixel mismatch`,
  )

  const firstFrameTel = {
    volumeBackingStage: openState.telemetry.volumeBackingStage,
    sharedVolumeBytes: openState.telemetry.sharedVolumeBytes,
    imageCacheBytes: openState.telemetry.imageCacheBytes,
    totalCpuBufferBytes: openState.telemetry.totalCpuBufferBytes,
    gpuTextureBytes: openState.telemetry.gpuTextureBytes,
  }

  if (config.volumeBackingMode === "bounded-lazy-mpr") {
    assert(firstFrameTel.sharedVolumeBytes === 0, `${config.id}: sharedVolumeBytes must be 0 on first frame`)
    assert(firstFrameTel.imageCacheBytes === SINGLE_SLICE_BYTES, `${config.id}: imageCacheBytes must equal 1 slice`)
  } else {
    assert(firstFrameTel.sharedVolumeBytes === FULL_VOLUME_BYTES, `${config.id}: eager sharedVolumeBytes mismatch`)
    assert(firstFrameTel.imageCacheBytes === 0, `${config.id}: eager imageCacheBytes must be 0`)
  }

  let eagerInitialMprMs = null
  if (config.waitForMprOnOpen) {
    const tMprStart = performance.now()
    await viewer.whenMprReady()
    eagerInitialMprMs = performance.now() - tMprStart
  }

  // 2. Axial Scroll across 100 distinct slices (z = 0..99)
  let peakScrollImageCacheBytes = 0
  let peakScrollTotalCpuBytes = 0
  for (let z = 0; z < 100; z += 1) {
    await viewer.setSlice("axial", z)
    const st = viewer.snapshot()
    assert(
      st.crosshair?.hu === expectedHuAtLandmark(z, studySeed),
      `${config.id}: scroll z=${z} HU mismatch`,
    )
    const px = viewer.getCanvasPixelRgba("axial", CX, CY)
    const expG = expectedGrayscale(expectedHuAtLandmark(z, studySeed))
    assert(px && px[0] === expG, `${config.id}: scroll z=${z} pixel mismatch`)
    if (st.telemetry.imageCacheBytes > peakScrollImageCacheBytes) {
      peakScrollImageCacheBytes = st.telemetry.imageCacheBytes
    }
    if (st.telemetry.totalCpuBufferBytes > peakScrollTotalCpuBytes) {
      peakScrollTotalCpuBytes = st.telemetry.totalCpuBufferBytes
    }
    if (config.volumeBackingMode === "bounded-lazy-mpr") {
      assert(
        st.telemetry.sharedVolumeBytes === 0,
        `${config.id}: sharedVolumeBytes must stay 0 during axial scroll`,
      )
      assert(
        st.telemetry.imageCacheBytes <= config.axialSliceCacheBudgetBytes,
        `${config.id}: imageCacheBytes exceeded cap at z=${z}`,
      )
    }
  }
  const memAfterScroll = sampleMemory()

  // 3. Scroll HIT pass: 32 recent hot slices (z = 99 down to 68)
  const fetchesBeforeHits = src.getCounts().totalSlicesFetched
  const hitLatenciesMs = []
  for (let i = 0; i < 32; i += 1) {
    const z = 99 - i
    const t0 = performance.now()
    await viewer.setSlice("axial", z)
    hitLatenciesMs.push(performance.now() - t0)
    const st = viewer.snapshot()
    assert(st.crosshair?.hu === expectedHuAtLandmark(z, studySeed), `${config.id}: hit z=${z} HU mismatch`)
  }
  assert(
    src.getCounts().totalSlicesFetched === fetchesBeforeHits,
    `${config.id}: hit pass triggered unexpected fetches`,
  )

  // 4. Scroll MISS pass: 32 slices evicted under bounded caps (z = 0..31)
  const fetchesBeforeMisses = src.getCounts().totalSlicesFetched
  const missLatenciesMs = []
  for (let z = 0; z < 32; z += 1) {
    const t0 = performance.now()
    await viewer.setSlice("axial", z)
    missLatenciesMs.push(performance.now() - t0)
    const st = viewer.snapshot()
    assert(st.crosshair?.hu === expectedHuAtLandmark(z, studySeed), `${config.id}: miss z=${z} HU mismatch`)
    const px = viewer.getCanvasPixelRgba("axial", CX, CY)
    assert(
      px && px[0] === expectedGrayscale(expectedHuAtLandmark(z, studySeed)),
      `${config.id}: miss z=${z} pixel mismatch`,
    )
  }
  const missFetches = src.getCounts().totalSlicesFetched - fetchesBeforeMisses
  if (config.volumeBackingMode === "bounded-lazy-mpr") {
    assert(
      missFetches === 32,
      `${config.id}: miss pass expected 32 real re-fetches, got ${missFetches}`,
    )
  } else {
    assert(
      missFetches === 0,
      `${config.id}: eager-shared expected 0 re-fetches on already-hydrated slices, got ${missFetches}`,
    )
  }

  // 5. MPR Promotion & steady-state verification
  let mprPromotionMs = eagerInitialMprMs
  let reusedOnPromotion = 0
  let fetchedOnPromotion = 0
  if (!config.waitForMprOnOpen) {
    const beforePromoFetches = src.getCounts().totalSlicesFetched
    const tPromo = performance.now()
    viewer.setLayout("mpr-3plane")
    const mprEv = await viewer.hydrateMpr()
    mprPromotionMs = performance.now() - tPromo
    fetchedOnPromotion = src.getCounts().totalSlicesFetched - beforePromoFetches

    if (config.volumeBackingMode === "bounded-lazy-mpr") {
      const expectedCached = Math.floor(
        config.axialSliceCacheBudgetBytes / SINGLE_SLICE_BYTES,
      )
      reusedOnPromotion = viewer.snapshot().telemetry.reusedCachedSlicesOnPromotion
      assert(
        reusedOnPromotion === expectedCached,
        `${config.id}: expected ${expectedCached} reused slices on promotion, got ${reusedOnPromotion}`,
      )
      assert(
        fetchedOnPromotion === NZ - expectedCached,
        `${config.id}: expected ${NZ - expectedCached} fetched slices on promotion, got ${fetchedOnPromotion}`,
      )
      assert(mprEv.reusedSliceCount === expectedCached, `${config.id}: mprEv.reusedSliceCount mismatch`)
    } else {
      // eager-shared axial->MPR already had INIT_Z (192) + slices 0..99 = 101 slices hydrated
      reusedOnPromotion = mprEv.reusedSliceCount
      assert(reusedOnPromotion === 101, `${config.id}: expected 101 reused slices, got ${reusedOnPromotion}`)
      assert(fetchedOnPromotion === NZ - 101, `${config.id}: expected ${NZ - 101} fetched slices, got ${fetchedOnPromotion}`)
    }
  } else {
    reusedOnPromotion = 1
    fetchedOnPromotion = NZ - 1
  }

  const mprState = viewer.snapshot()
  const memAfterMpr = sampleMemory()
  assert(mprState.stage === "mpr-ready", `${config.id}: expected mpr-ready`)
  assert(mprState.telemetry.sharedVolumeBytes === FULL_VOLUME_BYTES, `${config.id}: steady sharedVolumeBytes mismatch`)
  assert(mprState.telemetry.imageCacheBytes === 0, `${config.id}: steady imageCacheBytes MUST be 0 (no 2x duplication!)`)
  assert(
    mprState.telemetry.totalCpuBufferBytes <= Math.round(FULL_VOLUME_BYTES * 1.05),
    `${config.id}: steady totalCpuBufferBytes exceeded 1.05x single volume`,
  )

  // Verify 3-plane landmark parity & integrity digest
  await viewer.setSlice("axial", INIT_Z)
  const probes = viewer.probePlaneLandmarks()
  for (const plane of ["axial", "coronal", "sagittal"]) {
    assert(probes[plane].active, `${config.id}: plane ${plane} inactive`)
    assert(
      probes[plane].hu === expectedHuAtLandmark(INIT_Z, studySeed),
      `${config.id}: plane ${plane} HU mismatch`,
    )
    assert(probes[plane].roundtripErrorMm === 0, `${config.id}: plane ${plane} roundtrip error != 0`)
  }
  const digest = viewer.getDataIntegrityDigest()

  viewer.dispose()
  const afterDispose = viewer.snapshot()
  assert(afterDispose.telemetry.sharedVolumeBytes === 0, `${config.id}: dispose leaked sharedVolumeBytes`)
  assert(afterDispose.telemetry.imageCacheBytes === 0, `${config.id}: dispose leaked imageCacheBytes`)
  assert(afterDispose.telemetry.totalCpuBufferBytes === 0, `${config.id}: dispose leaked totalCpuBufferBytes`)
  assert(afterDispose.telemetry.activeListenerCount === 0, `${config.id}: dispose leaked listeners`)

  maybeGc()
  const memAfterDispose = sampleMemory()

  return {
    studySeed,
    digest,
    firstFrameMs,
    firstFrameTel,
    peakScrollImageCacheBytes,
    peakScrollTotalCpuBytes,
    hitLatenciesMs,
    missLatenciesMs,
    mprPromotionMs,
    reusedOnPromotion,
    fetchedOnPromotion,
    mprSteadyTel: {
      sharedVolumeBytes: mprState.telemetry.sharedVolumeBytes,
      imageCacheBytes: mprState.telemetry.imageCacheBytes,
      totalCpuBufferBytes: mprState.telemetry.totalCpuBufferBytes,
      ratioVsSingleVolume: round2(
        mprState.telemetry.totalCpuBufferBytes / FULL_VOLUME_BYTES,
      ),
    },
    rssFirstFrameMiB: toMiB(memAfterFirstFrame.rssBytes),
    rssScrollMiB: toMiB(memAfterScroll.rssBytes),
    rssMprMiB: toMiB(memAfterMpr.rssBytes),
    rssDeltaFirstFrameMiB: toMiB(memAfterFirstFrame.rssBytes - memBefore.rssBytes),
    rssDeltaScrollMiB: toMiB(memAfterScroll.rssBytes - memBefore.rssBytes),
    rssDeltaMprMiB: toMiB(memAfterMpr.rssBytes - memBefore.rssBytes),
    rssAfterDisposeMiB: toMiB(memAfterDispose.rssBytes),
    arrayBufFirstFrameMiB: toMiB(memAfterFirstFrame.arrayBuffersBytes),
    arrayBufScrollMiB: toMiB(memAfterScroll.arrayBuffersBytes),
    arrayBufMprMiB: toMiB(memAfterMpr.arrayBuffersBytes),
  }
}

async function run20CycleSwitchDrift(config) {
  maybeGc()
  const container = document.createElement("div")
  const firstSrc = createSynthetic512Source(`switch-${config.id}-0`, 0)
  const viewer = mountViewer({
    container,
    dataSource: firstSrc.dataSource,
    layout: config.layout,
    autoHydrateMpr: config.autoHydrateMpr,
    volumeBackingMode: config.volumeBackingMode,
    axialSliceCacheBudgetBytes: config.axialSliceCacheBudgetBytes,
    prefetchRadius: 0,
  })

  const cycleCpuBytes = []
  const cycleRssBytes = []
  const cycleArrayBufBytes = []

  for (let i = 0; i < SWITCH_CYCLES; i += 1) {
    const src = createSynthetic512Source(`switch-${config.id}-${i}`, i)
    await viewer.open(src.volumeRef, {
      dataSource: src.dataSource,
      initialCrosshairVoxel: [CX, CY, INIT_Z],
      hydrateMpr: config.openHydrateMpr,
      waitForMpr: config.waitForMprOnOpen,
    })
    for (let z = 10; z < 20; z += 1) {
      await viewer.setSlice("axial", z)
    }
    const st = viewer.snapshot()
    assert(
      st.crosshair?.hu === expectedHuAtLandmark(19, i),
      `${config.id} cycle ${i}: HU mismatch`,
    )
    if (config.volumeBackingMode === "bounded-lazy-mpr") {
      assert(st.telemetry.sharedVolumeBytes === 0, `${config.id} cycle ${i}: sharedVolumeBytes != 0`)
      assert(
        st.telemetry.imageCacheBytes <= config.axialSliceCacheBudgetBytes,
        `${config.id} cycle ${i}: exceeded cache budget`,
      )
    } else {
      assert(st.telemetry.imageCacheBytes === 0, `${config.id} cycle ${i}: imageCacheBytes != 0`)
      assert(st.telemetry.sharedVolumeBytes === FULL_VOLUME_BYTES, `${config.id} cycle ${i}: sharedVolumeBytes mismatch`)
    }
    maybeGc()
    const mem = sampleMemory()
    cycleCpuBytes.push(st.telemetry.totalCpuBufferBytes)
    cycleRssBytes.push(mem.rssBytes)
    cycleArrayBufBytes.push(mem.arrayBuffersBytes)
  }

  viewer.dispose()
  const disposed = viewer.snapshot().telemetry
  assert(disposed.sharedVolumeBytes === 0, `${config.id} 20-cycle dispose sharedVolumeBytes != 0`)
  assert(disposed.imageCacheBytes === 0, `${config.id} 20-cycle dispose imageCacheBytes != 0`)
  assert(disposed.totalCpuBufferBytes === 0, `${config.id} 20-cycle dispose totalCpuBufferBytes != 0`)
  assert(disposed.activeListenerCount === 0, `${config.id} 20-cycle dispose listeners != 0`)

  const earlyRss = quantile(cycleRssBytes.slice(0, 5), 0.5)
  const lateRss = quantile(cycleRssBytes.slice(-5), 0.5)
  const rssDriftPct = earlyRss > 0 ? round2(((lateRss - earlyRss) / earlyRss) * 100) : 0

  const earlyCpu = quantile(cycleCpuBytes.slice(0, 5), 0.5)
  const lateCpu = quantile(cycleCpuBytes.slice(-5), 0.5)
  const cpuBufferDriftPct =
    earlyCpu > 0 ? round2(((lateCpu - earlyCpu) / earlyCpu) * 100) : 0

  return {
    cycles: SWITCH_CYCLES,
    earlyMedianCpuMiB: toMiB(earlyCpu),
    lateMedianCpuMiB: toMiB(lateCpu),
    cpuBufferDriftPct,
    earlyMedianRssMiB: toMiB(earlyRss),
    lateMedianRssMiB: toMiB(lateRss),
    rssDriftPct,
    lateMedianArrayBuffersMiB: toMiB(quantile(cycleArrayBufBytes.slice(-5), 0.5)),
    afterDisposeClean: true,
  }
}

async function runWorkerVariant(variantId) {
  installMinimalDom()
  const cfg = VARIANT_CONFIGS.find((c) => c.id === variantId)
  if (!cfg) {
    throw new Error(`Unknown variant: ${variantId}`)
  }

  // 1 untimed warm-up run for JIT comparability
  await runSingleScenario(cfg, 99)

  const runs = []
  for (let r = 0; r < MEASURED_RUNS; r += 1) {
    runs.push(await runSingleScenario(cfg, r))
  }

  // Run 20-cycle switch drift in the same isolated variant process after GC
  const switch20 = await run20CycleSwitchDrift(cfg)

  const summary = {
    id: cfg.id,
    label: cfg.label,
    volumeBackingMode: cfg.volumeBackingMode,
    axialBudgetMiB: toMiB(cfg.axialSliceCacheBudgetBytes),
    gcExposed: typeof globalThis.gc === "function",
    runs: MEASURED_RUNS,
    digestsBySeed: runs.map((r) => ({
      seed: r.studySeed,
      ctLength: r.digest.ctLength,
      ctSampleChecksum: r.digest.ctSampleChecksum,
    })),
    firstFrameMs: summarize(runs.map((r) => r.firstFrameMs)),
    firstFrameSharedMiB: toMiB(runs[0].firstFrameTel.sharedVolumeBytes),
    firstFrameCacheMiB: toMiB(runs[0].firstFrameTel.imageCacheBytes),
    firstFrameTotalCpuMiB: toMiB(runs[0].firstFrameTel.totalCpuBufferBytes),
    scroll100PeakCacheMiB: toMiB(
      Math.max(...runs.map((r) => r.peakScrollImageCacheBytes)),
    ),
    scroll100PeakCpuMiB: toMiB(
      Math.max(...runs.map((r) => r.peakScrollTotalCpuBytes)),
    ),
    scrollHitMs: summarize(runs.flatMap((r) => r.hitLatenciesMs)),
    scrollMissMs: summarize(runs.flatMap((r) => r.missLatenciesMs)),
    mprPromotionMs: summarize(runs.map((r) => r.mprPromotionMs)),
    reusedOnPromotion: runs[0].reusedOnPromotion,
    fetchedOnPromotion: runs[0].fetchedOnPromotion,
    mprSteadySharedMiB: toMiB(runs[0].mprSteadyTel.sharedVolumeBytes),
    mprSteadyCacheMiB: toMiB(runs[0].mprSteadyTel.imageCacheBytes),
    mprSteadyTotalCpuMiB: toMiB(runs[0].mprSteadyTel.totalCpuBufferBytes),
    mprSteadyRatioVsSingleVolume: runs[0].mprSteadyTel.ratioVsSingleVolume,
    rssFirstFrameMiB: summarize(runs.map((r) => r.rssFirstFrameMiB)),
    rssScrollMiB: summarize(runs.map((r) => r.rssScrollMiB)),
    rssMprMiB: summarize(runs.map((r) => r.rssMprMiB)),
    arrayBufFirstFrameMiB: summarize(runs.map((r) => r.arrayBufFirstFrameMiB)),
    arrayBufScrollMiB: summarize(runs.map((r) => r.arrayBufScrollMiB)),
    arrayBufMprMiB: summarize(runs.map((r) => r.arrayBufMprMiB)),
    switch20,
  }
  console.log(JSON.stringify(summary))
}

function runIsolatedWorker(variantId) {
  const scriptPath = fileURLToPath(import.meta.url)
  const raw = execFileSync(
    process.execPath,
    ["--expose-gc", scriptPath, "--worker", variantId],
    { encoding: "utf8", maxBuffer: 16 * MIB },
  )
  return JSON.parse(raw.trim())
}

async function main() {
  const workerIdx = process.argv.indexOf("--worker")
  if (workerIdx !== -1) {
    const variantId = process.argv[workerIdx + 1]
    await runWorkerVariant(variantId)
    return
  }

  const jsonOnly = process.argv.includes("--json")
  const results = VARIANT_CONFIGS.map((cfg) => runIsolatedWorker(cfg.id))

  // Cross-verify bit-exact full-volume checksum parity across ALL 4 isolated variants & all 5 seeds!
  const baselineDigests = results[0].digestsBySeed
  for (const r of results.slice(1)) {
    assert(
      r.digestsBySeed.length === baselineDigests.length,
      `${r.id}: digest seed count mismatch`,
    )
    for (let i = 0; i < baselineDigests.length; i += 1) {
      assert(
        r.digestsBySeed[i].ctLength === baselineDigests[i].ctLength &&
          r.digestsBySeed[i].ctSampleChecksum ===
            baselineDigests[i].ctSampleChecksum,
        `${r.id} seed ${i}: volume checksum mismatch vs eager-shared baseline!`,
      )
    }
  }

  const report = {
    benchmark: "c2-bounded-frame-cache-ab",
    nodeVersion: process.version,
    isolatedWorkerProcesses: true,
    gcExposedInWorkers: results.every((r) => r.gcExposed),
    volume: {
      dimensionsXYZ: DIMS,
      dtype: "int16",
      singleSliceBytes: SINGLE_SLICE_BYTES,
      fullVolumeBytes: FULL_VOLUME_BYTES,
      fullVolumeMiB: toMiB(FULL_VOLUME_BYTES),
    },
    measuredRunsPerVariant: MEASURED_RUNS,
    switchCycles: SWITCH_CYCLES,
    parityVerified: true,
    results,
  }

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log(
    `# C2 Bounded-Lazy-MPR A/B Benchmark (${NX}x${NY}x${NZ} int16 = ${toMiB(FULL_VOLUME_BYTES)} MiB, N=${MEASURED_RUNS} runs + ${SWITCH_CYCLES}-cycle switch, isolated per-variant processes)`,
  )
  console.log(
    `Node ${process.version} · gcExposed=${report.gcExposedInWorkers} · crossVariantDigestParity=${report.parityVerified}\n`,
  )
  console.log(
    "| Mode | 1st-Frame CPU (shared / cache / total MiB) | 1st-Frame RSS / ABuf (med MiB) | 1st-Frame ms (med / p95) | Scroll-100 Peak CPU (MiB) | Hit ms (med / p95) | Miss ms (med / p95) | MPR Promo ms (med / p95) | Reused / Fetched | MPR Steady CPU (shared / cache / total MiB) | 20-Cycle Drift (CPU% / RSS%) |",
  )
  console.log(
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  )
  for (const r of results) {
    console.log(
      `| ${r.label} | ${r.firstFrameSharedMiB} / ${r.firstFrameCacheMiB} / ${r.firstFrameTotalCpuMiB} | ${r.rssFirstFrameMiB.median} / ${r.arrayBufFirstFrameMiB.median} | ${r.firstFrameMs.median} / ${r.firstFrameMs.p95} | ${r.scroll100PeakCpuMiB} (cache ${r.scroll100PeakCacheMiB}) | ${r.scrollHitMs.median} / ${r.scrollHitMs.p95} | ${r.scrollMissMs.median} / ${r.scrollMissMs.p95} | ${r.mprPromotionMs.median} / ${r.mprPromotionMs.p95} | ${r.reusedOnPromotion} / ${r.fetchedOnPromotion} | ${r.mprSteadySharedMiB} / ${r.mprSteadyCacheMiB} / ${r.mprSteadyTotalCpuMiB} (${r.mprSteadyRatioVsSingleVolume}x) | ${r.switch20.cpuBufferDriftPct}% / ${r.switch20.rssDriftPct}% |`,
    )
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
