// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import type { ArtifactRef, RegularGrid } from "@medical-spatial/contracts"
import {
  DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
  ViewerCapabilityError,
  mountViewer,
  type FirstFrameEvent,
  type MprReadyEvent,
  type ViewerAxialSliceData,
  type ViewerDataSource,
  type ViewerMaskSliceData,
  type ViewerMaskVolumeData,
  type ViewerSegmentationDescriptor,
  type ViewerVolumeDescriptor,
} from "../src/index.js"

const VOL_REF: ArtifactRef = { id: "vol-c2-test", revision: 1 }
const VOL_REF_B: ArtifactRef = { id: "vol-c2-test-b", revision: 2 }
const SEG_REF: ArtifactRef = { id: "seg-c2-test", revision: 1 }

interface ProceduralVolumeOptions {
  readonly volumeRef?: ArtifactRef
  readonly dims?: readonly [number, number, number]
  readonly useBatchReader?: boolean
  readonly geometryCapability?: "3d-regular-grid" | "2d-only"
  readonly sliceQualityByZ?: ReadonlyMap<number, "verified-lossless" | "lossy-placeholder">
  readonly includeSegmentation?: boolean
  readonly failSlicePredicate?: (z: number) => boolean
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitForCondition timed out after ${timeoutMs}ms`)
    }
    await new Promise((r) => setTimeout(r, 2))
  }
}

/**
 * Procedural deterministic CT fixture that generates slices on demand without
 * pre-allocating a full backing volume in the test harness itself (important for
 * 512x512x385 allocation tests where we want exact memory accounting on ViewerController).
 */
function createProceduralFixture(opts: ProceduralVolumeOptions = {}) {
  const volumeRef = opts.volumeRef ?? VOL_REF
  const [nx, ny, nz] = opts.dims ?? [16, 14, 12]
  const slicePixels = nx * ny
  const singleSliceBytes = slicePixels * 2

  const grid: RegularGrid = {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId: `frame-${volumeRef.id}`,
      dicomFrameOfReferenceUID: `1.2.826.0.1.3680043.${volumeRef.id}`,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [nx, ny, nz],
    voxelToWorld: [
      0.75, 0, 0, -180,
      0, 0.75, 0, -180,
      0, 0, 1.0, -200,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }

  // Deterministic formula for raw value at (x, y, z):
  //   - Landmark center (floor(nx/2), floor(ny/2), z) encodes raw = 1024 + 50 + z (so HU = 50 + z)
  //   - Rest of slice encodes deterministic gradient from (x, y, z)
  const cx = Math.floor(nx / 2)
  const cy = Math.floor(ny / 2)
  const expectedRawAt = (x: number, y: number, z: number): number => {
    if (x === cx && y === cy) {
      return 1024 + 50 + z
    }
    return 24 + ((x * 7 + y * 13 + z * 17) % 1200)
  }
  const expectedHuAt = (x: number, y: number, z: number): number =>
    expectedRawAt(x, y, z) - 1024

  const buildSlice = (z: number): ViewerAxialSliceData => {
    const rawValues = new Int16Array(slicePixels)
    for (let y = 0; y < ny; y += 1) {
      const row = y * nx
      for (let x = 0; x < nx; x += 1) {
        rawValues[row + x] = expectedRawAt(x, y, z)
      }
    }
    const q = opts.sliceQualityByZ?.get(z)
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
      ...(q ? { frameQuality: q } : {}),
    }
  }

  const fetchedSlices: number[] = []
  const batchFetchedSlices: number[] = []

  const volDesc: ViewerVolumeDescriptor =
    opts.geometryCapability === "2d-only"
      ? {
          volumeRef,
          name: `Procedural 2D ${nx}x${ny}x${nz}`,
          geometryCapability: "2d-only",
          grid: null,
          twoDDescriptor: {
            width: nx,
            height: ny,
            frameCount: nz,
            dtype: "int16",
            missingGeometryFields: [
              "voxelToWorld",
              "pixelSpacing",
              "dicomFrameOfReferenceUID",
            ],
          },
          defaultRescaleSlope: 1,
          defaultRescaleIntercept: -1024,
          initialCrosshairVoxel: [cx, cy, Math.floor(nz / 2)],
        }
      : {
          volumeRef,
          name: `Procedural CT ${nx}x${ny}x${nz}`,
          grid,
          geometryCapability: "3d-regular-grid",
          defaultRescaleSlope: 1,
          defaultRescaleIntercept: -1024,
          initialCrosshairVoxel: [cx, cy, Math.floor(nz / 2)],
        }

  const segDesc: ViewerSegmentationDescriptor | null = opts.includeSegmentation
    ? {
        segmentationRef: SEG_REF,
        name: "Procedural Tumor SEG",
        targetVolume: volumeRef,
        approvedHead: null,
        referenceLabel: "reference-segmentation",
        segments: [
          {
            segmentId: "seg-center",
            segmentNumber: 1,
            label: "CenterROI",
            colorRgb: [255, 86, 102],
            voxelCount: nz,
            volumeMm3: nz * 0.75 * 0.75 * 1.0,
            volumeMl: (nz * 0.75 * 0.75 * 1.0) / 1000,
            bboxIjk: [cx, cx + 1, cy, cy + 1, 0, nz],
            visible: true,
            opacity: 0.8,
          },
        ],
      }
    : null

  const dataSource: ViewerDataSource = {
    id: `procedural-${volumeRef.id}`,
    async getVolumeMetadata() {
      return volDesc
    },
    async readAxialSlice(_vol, z) {
      fetchedSlices.push(z)
      if (opts.failSlicePredicate?.(z)) {
        throw new Error(`Simulated transient failure at z=${z}`)
      }
      return buildSlice(z)
    },
    ...(opts.useBatchReader
      ? {
          async readAxialSliceBatch(_vol, indices) {
            for (const z of indices) {
              fetchedSlices.push(z)
              batchFetchedSlices.push(z)
              if (opts.failSlicePredicate?.(z)) {
                throw new Error(`Simulated transient batch failure at z=${z}`)
              }
            }
            return indices.map((z) => buildSlice(z))
          },
        }
      : {}),
    ...(segDesc
      ? {
          async getSegmentationMetadata() {
            return segDesc
          },
          async readSegmentMaskSlice(_seg, segmentId, z): Promise<ViewerMaskSliceData> {
            const maskU8 = new Uint8Array(slicePixels)
            maskU8[cy * nx + cx] = 1
            return {
              segmentId,
              segmentNumber: 1,
              sliceIndex: z,
              width: nx,
              height: ny,
              maskU8,
            }
          },
          async readSegmentMaskVolume(_seg, segmentId): Promise<ViewerMaskVolumeData> {
            const maskData = new Uint8Array(nz)
            maskData.fill(1)
            return {
              segmentId,
              segmentNumber: 1,
              originIjk: [cx, cy, 0],
              dimensionsXYZ: [1, 1, nz],
              maskData,
            }
          },
        }
      : {}),
  }

  return {
    dataSource,
    grid,
    cx,
    cy,
    nx,
    ny,
    nz,
    singleSliceBytes,
    fullVolumeBytes: nx * ny * nz * 2,
    fetchedSlices,
    batchFetchedSlices,
    expectedRawAt,
    expectedHuAt,
  }
}

describe("@medical-spatial/imaging C2 zero-2x duplication & bounded-lazy-mpr", () => {
  it("eliminates 2x SliceFetchScheduler memory duplication unconditionally in eager-shared MPR mode (per-slice and batch reader)", async () => {
    for (const useBatchReader of [false, true]) {
      const container = document.createElement("div")
      document.body.append(container)

      // 64x64x128 int16 = 1,048,576 B (1.0 MiB single volume)
      const fix = createProceduralFixture({
        dims: [64, 64, 128],
        useBatchReader,
      })

      const viewer = mountViewer({
        container,
        dataSource: fix.dataSource,
        autoHydrateMpr: true,
      })

      const state = await viewer.open(VOL_REF, { waitForMpr: true })
      const tel = state.telemetry

      expect(state.stage).toBe("mpr-ready")
      expect(tel.volumeBackingMode).toBe("eager-shared")
      expect(tel.volumeBackingStage).toBe("shared-volume")
      expect(tel.sharedVolumeBytes).toBe(fix.fullVolumeBytes)
      // ZERO duplicate slice buffers retained inside SliceFetchScheduler!
      expect(tel.imageCacheBytes).toBe(0)
      expect(tel.fetchMetrics.cachedSliceCount).toBe(0)
      expect(tel.fetchMetrics.cachedSliceBytes).toBe(0)
      // Total CPU buffer bytes must be close to 1x single volume (<= 1.10x even with 3 small stage canvases), NOT 2x!
      expect(tel.totalCpuBufferBytes).toBeLessThanOrEqual(
        Math.round(fix.fullVolumeBytes * 1.1),
      )
      expect(tel.totalCpuBufferBytes).toBeGreaterThanOrEqual(fix.fullVolumeBytes)
      // First-frame slice must be reused once, not duplicated
      expect(fix.fetchedSlices.length).toBe(fix.nz)

      // Crosshair & HU remain exact reading straight from sharedVolumeData
      const z0 = Math.floor(fix.nz / 2)
      expect(state.crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, z0))

      // Subsequent axial jumps hit sharedVolumeData directly with zero extra cache bytes
      await viewer.setSlice("axial", 10)
      expect(viewer.snapshot().crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 10))
      expect(viewer.snapshot().telemetry.imageCacheBytes).toBe(0)
      expect(fix.fetchedSlices.length).toBe(fix.nz)

      viewer.dispose()
      expect(viewer.snapshot().telemetry.volumeBackingStage).toBe("unloaded")
      expect(viewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)
      expect(viewer.snapshot().telemetry.imageCacheBytes).toBe(0)
      expect(viewer.snapshot().telemetry.totalCpuBufferBytes).toBe(0)
      container.remove()
    }
  })

  it("reuses the stage RGBA buffer across repeated Canvas2D paints without stale pixel artifacts", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const fix = createProceduralFixture({ dims: [32, 32, 8] })
    const viewer = mountViewer({
      container,
      dataSource: fix.dataSource,
      layout: "axial",
      volumeBackingMode: "bounded-lazy-mpr",
      prefetchRadius: 0,
    })

    await viewer.open(VOL_REF, { initialSliceIndex: 0, hydrateMpr: false })
    const pxBefore = viewer.getCanvasPixelRgba("axial", fix.cx, fix.cy)
    expect(pxBefore).not.toBeNull()

    // Inspect stagingArrayBytes stability and pixel truthfulness across W/L and slice changes
    const stagingBytesInitial = viewer.snapshot().telemetry.stagingArrayBytes
    expect(stagingBytesInitial).toBe(32 * 32 * 4)

    // Spy on Uint8ClampedArray allocations via changing window/level 20 times on the same plane
    let newClampedAllocations = 0
    const OrigUint8ClampedArray = globalThis.Uint8ClampedArray
    globalThis.Uint8ClampedArray = new Proxy(OrigUint8ClampedArray, {
      construct(target, args, newTarget) {
        newClampedAllocations += 1
        return Reflect.construct(target, args, newTarget)
      },
    })

    try {
      for (let i = 0; i < 20; i += 1) {
        viewer.setWindowLevel(400 + i * 10, 40 + i)
      }
      await viewer.setSlice("axial", 5)
    } finally {
      globalThis.Uint8ClampedArray = OrigUint8ClampedArray
    }

    // Zero new Uint8ClampedArray allocations across 20 repaints + slice jump!
    expect(newClampedAllocations).toBe(0)
    expect(viewer.snapshot().telemetry.stagingArrayBytes).toBe(32 * 32 * 4)

    // Verify painted pixels truthfully updated for slice 5 and latest W/L (W=590, L=59)
    const hu5 = fix.expectedHuAt(fix.cx, fix.cy, 5)
    const lowHu = 59 - 590 / 2
    const expectedGray = Math.round(
      Math.max(0, Math.min(1, (hu5 - lowHu) / 590)) * 255,
    )
    const pxAfter = viewer.getCanvasPixelRgba("axial", fix.cx, fix.cy)
    expect(pxAfter).toEqual([expectedGray, expectedGray, expectedGray, 255])

    viewer.dispose()
    container.remove()
  })

  it("bounded-lazy-mpr on exact 512x512x385 int16 volume allocates 0 sharedVolumeBytes on first frame (-99.7%) and strictly caps axial scroll cache at 32 MiB", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const fix = createProceduralFixture({ dims: [512, 512, 385] })
    expect(fix.singleSliceBytes).toBe(524_288) // 0.5 MiB
    expect(fix.fullVolumeBytes).toBe(201_850_880) // 192.5 MiB
    expect(DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES).toBe(32 * 1024 * 1024)

    const firstFrames: FirstFrameEvent[] = []
    const viewer = mountViewer({
      container,
      dataSource: fix.dataSource,
      layout: "axial",
      volumeBackingMode: "bounded-lazy-mpr",
      prefetchRadius: 0,
      onFirstFrame: (ev) => firstFrames.push(ev),
    })

    const st1 = await viewer.open(VOL_REF, { initialSliceIndex: 192 })
    expect(firstFrames.length).toBe(1)
    expect(st1.stage).toBe("first-frame-ready")
    expect(st1.telemetry.volumeBackingMode).toBe("bounded-lazy-mpr")
    expect(st1.telemetry.volumeBackingStage).toBe("axial-bounded")
    expect(st1.telemetry.sharedVolumeBytes).toBe(0)
    expect(st1.telemetry.imageCacheBytes).toBe(524_288)
    expect(st1.telemetry.gpuTextureBytes).toBe(0)
    expect(st1.crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 192))
    expect(st1.capabilities.canObserveQuantitative).toBe(true)

    // Scroll across 80 distinct slices (> 64-slice 32 MiB cap!)
    for (let z = 0; z < 80; z += 1) {
      await viewer.setSlice("axial", z)
      const s = viewer.snapshot()
      expect(s.telemetry.sharedVolumeBytes).toBe(0)
      expect(s.telemetry.imageCacheBytes).toBeLessThanOrEqual(
        DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
      )
      expect(s.crosshair?.voxelXYZ[2]).toBe(z)
      expect(s.crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, z))
    }

    const afterScroll = viewer.snapshot()
    expect(afterScroll.telemetry.volumeBackingStage).toBe("axial-bounded")
    expect(afterScroll.telemetry.sharedVolumeBytes).toBe(0)
    expect(afterScroll.telemetry.imageCacheBytes).toBe(
      DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
    )
    expect(afterScroll.telemetry.fetchMetrics.cachedSliceCount).toBe(64)
    expect(afterScroll.telemetry.fetchMetrics.evictedSliceCount).toBeGreaterThanOrEqual(17)
    expect(afterScroll.telemetry.pinnedResourceCount).toBe(1)

    // Cache HIT: slice 79 is still cached -> zero new fetch
    const fetchesBeforeHit = fix.fetchedSlices.length
    await viewer.setSlice("axial", 75)
    expect(fix.fetchedSlices.length).toBe(fetchesBeforeHit)
    expect(viewer.snapshot().crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 75))

    // Cache MISS: slice 0 was evicted -> re-fetches cleanly, stays <= 32 MiB, exact pixel & HU
    const fetchesBeforeMiss = fix.fetchedSlices.length
    await viewer.setSlice("axial", 0)
    expect(fix.fetchedSlices.length).toBe(fetchesBeforeMiss + 1)
    const afterMiss = viewer.snapshot()
    expect(afterMiss.telemetry.imageCacheBytes).toBeLessThanOrEqual(
      DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
    )
    expect(afterMiss.crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 0))
    const px0 = viewer.getCanvasPixelRgba("axial", fix.cx, fix.cy)
    expect(px0).not.toBeNull()
    expect(px0![3]).toBe(255)

    // Probe landmark in axial-bounded mode returns exact LPS & HU
    const probes = viewer.probePlaneLandmarks()
    expect(probes.axial.active).toBe(true)
    expect(probes.axial.sliceIndex).toBe(0)
    expect(probes.axial.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 0))
    expect(probes.axial.roundtripErrorMm).toBe(0)
    expect(probes.coronal.active).toBe(false)
    expect(probes.sagittal.active).toBe(false)

    viewer.dispose()
    expect(viewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)
    expect(viewer.snapshot().telemetry.imageCacheBytes).toBe(0)
    expect(viewer.snapshot().telemetry.activeListenerCount).toBe(0)
    container.remove()
  })

  it("promotes bounded-lazy-mpr to single shared-volume on hydrateMpr() and setLayout('mpr-3plane'), reusing cached slices with zero 2x duplication and exact parity vs eager-shared", async () => {
    const dims: readonly [number, number, number] = [32, 28, 24]
    const sliceBytes = 32 * 28 * 2 // 1,792 B
    const budgetFor8Slices = sliceBytes * 8 // cap at 8 cached slices

    // 1. Reference eager-shared viewer
    const cEager = document.createElement("div")
    document.body.append(cEager)
    const fixEager = createProceduralFixture({
      dims,
      includeSegmentation: true,
    })
    const eagerViewer = mountViewer({
      container: cEager,
      dataSource: fixEager.dataSource,
      volumeBackingMode: "eager-shared",
      autoHydrateMpr: true,
    })
    await eagerViewer.open(VOL_REF, {
      segmentation: SEG_REF,
      initialCrosshairVoxel: [fixEager.cx, fixEager.cy, 12],
      waitForMpr: true,
    })
    const eagerProbes = eagerViewer.probePlaneLandmarks()
    const eagerDigest = eagerViewer.getDataIntegrityDigest()
    const eagerAxialPx = eagerViewer.getCanvasPixelRgba("axial", fixEager.cx, fixEager.cy)
    const eagerCoronalPx = eagerViewer.getCanvasPixelRgba("coronal", fixEager.cx, 24 - 1 - 12)

    // 2. Bounded-lazy-mpr viewer promoted via setLayout("mpr-3plane")
    const cLazy = document.createElement("div")
    document.body.append(cLazy)
    const fixLazy = createProceduralFixture({
      dims,
      includeSegmentation: true,
      useBatchReader: true,
    })
    const mprEvents: MprReadyEvent[] = []
    const lazyViewer = mountViewer({
      container: cLazy,
      dataSource: fixLazy.dataSource,
      layout: "axial",
      volumeBackingMode: "bounded-lazy-mpr",
      axialSliceCacheBudgetBytes: budgetFor8Slices,
      prefetchRadius: 0,
      onMprReady: (ev) => mprEvents.push(ev),
    })

    await lazyViewer.open(VOL_REF, {
      segmentation: SEG_REF,
      initialCrosshairVoxel: [fixLazy.cx, fixLazy.cy, 12],
    })
    expect(lazyViewer.snapshot().telemetry.volumeBackingStage).toBe("axial-bounded")
    expect(lazyViewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)

    // Scroll 10 slices so cache caps at 8 slices (evicting oldest 2)
    for (let z = 5; z < 15; z += 1) {
      await lazyViewer.setSlice("axial", z)
    }
    await lazyViewer.setSlice("axial", 12)
    expect(lazyViewer.snapshot().telemetry.imageCacheBytes).toBe(budgetFor8Slices)
    expect(lazyViewer.snapshot().telemetry.fetchMetrics.cachedSliceCount).toBe(8)
    expect(lazyViewer.snapshot().telemetry.promotedFromBoundedCount).toBe(0)

    const fetchesBeforePromotion = fixLazy.fetchedSlices.length

    // Promote via setLayout("mpr-3plane")
    lazyViewer.setLayout("mpr-3plane")
    const mprEv = await lazyViewer.whenMprReady()

    expect(mprEvents.length).toBe(1)
    expect(mprEv.cachedVolumeCount).toBe(1)
    expect(mprEv.reusedSliceCount).toBe(8)

    const promotedState = lazyViewer.snapshot()
    const tel = promotedState.telemetry
    expect(promotedState.stage).toBe("mpr-ready")
    expect(tel.volumeBackingStage).toBe("shared-volume")
    expect(tel.promotedFromBoundedCount).toBe(1)
    expect(tel.reusedCachedSlicesOnPromotion).toBe(8)
    expect(tel.sharedVolumeBytes).toBe(fixLazy.fullVolumeBytes)
    // Scheduler cache MUST be completely cleared on promotion -> zero 2x duplication!
    expect(tel.imageCacheBytes).toBe(0)
    expect(tel.fetchMetrics.cachedSliceCount).toBe(0)
    // Only the 24 - 8 = 16 missing slices were fetched during promotion!
    expect(fixLazy.fetchedSlices.length - fetchesBeforePromotion).toBe(24 - 8)

    // Exact pixel, HU, landmark, maskBufferBytes, and integrity digest parity vs eager-shared!
    const lazyProbes = lazyViewer.probePlaneLandmarks()
    const lazyDigest = lazyViewer.getDataIntegrityDigest()
    expect(lazyDigest).toEqual(eagerDigest)
    // Dead 2D axialSliceMasks MUST be cleared once 3D volumeMask is loaded!
    expect(tel.maskBufferBytes).toBe(eagerViewer.snapshot().telemetry.maskBufferBytes)
    // Cumulative fetchMetrics (hits, evictions, completions) survive promotion without reset
    expect(tel.fetchMetrics.evictedSliceCount).toBeGreaterThanOrEqual(2)
    expect(tel.fetchMetrics.completedCount).toBeGreaterThanOrEqual(10)
    for (const plane of ["axial", "coronal", "sagittal"] as const) {
      expect(lazyProbes[plane].active).toBe(true)
      expect(lazyProbes[plane].worldLPS).toEqual(eagerProbes[plane].worldLPS)
      expect(lazyProbes[plane].voxelXYZ).toEqual(eagerProbes[plane].voxelXYZ)
      expect(lazyProbes[plane].rawValue).toBe(eagerProbes[plane].rawValue)
      expect(lazyProbes[plane].hu).toBe(eagerProbes[plane].hu)
      expect(lazyProbes[plane].hitSegmentIds).toEqual(eagerProbes[plane].hitSegmentIds)
    }
    expect(lazyViewer.getCanvasPixelRgba("axial", fixLazy.cx, fixLazy.cy)).toEqual(
      eagerAxialPx,
    )
    expect(lazyViewer.getCanvasPixelRgba("coronal", fixLazy.cx, 24 - 1 - 12)).toEqual(
      eagerCoronalPx,
    )

    // 3. Also test explicit hydrateMpr() promotion + study switch reset
    const fixB = createProceduralFixture({ volumeRef: VOL_REF_B, dims })
    await lazyViewer.open(VOL_REF_B, {
      dataSource: fixB.dataSource,
      hydrateMpr: false,
      initialCrosshairVoxel: [fixB.cx, fixB.cy, 4],
    })
    expect(lazyViewer.snapshot().telemetry.volumeBackingStage).toBe("axial-bounded")
    expect(lazyViewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)
    expect(lazyViewer.snapshot().telemetry.reusedCachedSlicesOnPromotion).toBe(0)
    expect(lazyViewer.snapshot().telemetry.imageCacheBytes).toBe(sliceBytes)

    await lazyViewer.hydrateMpr()
    expect(lazyViewer.snapshot().telemetry.volumeBackingStage).toBe("shared-volume")
    expect(lazyViewer.snapshot().telemetry.promotedFromBoundedCount).toBe(2)
    expect(lazyViewer.snapshot().telemetry.reusedCachedSlicesOnPromotion).toBe(1)
    expect(lazyViewer.snapshot().telemetry.imageCacheBytes).toBe(0)
    expect(lazyViewer.snapshot().telemetry.sharedVolumeBytes).toBe(fixB.fullVolumeBytes)

    eagerViewer.dispose()
    lazyViewer.dispose()
    cEager.remove()
    cLazy.remove()
  })

  it("never allocates sharedVolumeData in 2d-only geometry mode (even under default eager-shared mode) and blocks hydrateMpr with MISSING_3D_GEOMETRY", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const fix2D = createProceduralFixture({
      dims: [64, 64, 40],
      geometryCapability: "2d-only",
    })
    const viewer = mountViewer({
      container,
      dataSource: fix2D.dataSource,
      // Default eager-shared mode must STILL avoid full-volume allocation in 2d-only!
      axialSliceCacheBudgetBytes: fix2D.singleSliceBytes * 8,
      prefetchRadius: 0,
    })

    const st = await viewer.open(VOL_REF, { initialSliceIndex: 10 })
    expect(st.geometryCapability).toBe("2d-only")
    expect(st.telemetry.volumeBackingStage).toBe("axial-bounded")
    expect(st.telemetry.sharedVolumeBytes).toBe(0)
    expect(st.telemetry.imageCacheBytes).toBe(fix2D.singleSliceBytes)
    expect(st.crosshair?.hu).toBe(fix2D.expectedHuAt(fix2D.cx, fix2D.cy, 10))
    expect(st.capabilities.blockReasonCode).toBe("MISSING_3D_GEOMETRY")

    // setLayout("mpr-3plane") does not promote or allocate sharedVolumeData in 2d-only
    viewer.setLayout("mpr-3plane")
    expect(viewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)
    expect(viewer.snapshot().telemetry.volumeBackingStage).toBe("axial-bounded")

    // hydrateMpr() explicitly rejects with MISSING_3D_GEOMETRY
    await expect(viewer.hydrateMpr()).rejects.toThrowError(ViewerCapabilityError)
    await expect(viewer.hydrateMpr()).rejects.toMatchObject({
      code: "MISSING_3D_GEOMETRY",
    })

    // Scrolling > 8 slices in 2d-only stays bounded at 8 slices with 0 sharedVolumeBytes
    for (let z = 0; z < 15; z += 1) {
      await viewer.setSlice("axial", z)
      expect(viewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)
      expect(viewer.snapshot().telemetry.imageCacheBytes).toBeLessThanOrEqual(
        fix2D.singleSliceBytes * 8,
      )
      expect(viewer.snapshot().crosshair?.hu).toBe(
        fix2D.expectedHuAt(fix2D.cx, fix2D.cy, z),
      )
    }

    viewer.dispose()
    expect(viewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)
    expect(viewer.snapshot().telemetry.imageCacheBytes).toBe(0)
    expect(viewer.snapshot().telemetry.activeListenerCount).toBe(0)
    container.remove()
  })

  it("preserves frame-quality quantitative guards (lossy-placeholder) in bounded-lazy-mpr axial mode", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const fix = createProceduralFixture({
      dims: [16, 16, 10],
      sliceQualityByZ: new Map([[3, "lossy-placeholder"]]),
    })
    const viewer = mountViewer({
      container,
      dataSource: fix.dataSource,
      layout: "axial",
      volumeBackingMode: "bounded-lazy-mpr",
      prefetchRadius: 0,
    })

    await viewer.open(VOL_REF, { initialSliceIndex: 0 })
    expect(viewer.snapshot().frameQuality).toBe("verified-lossless")
    expect(viewer.tryQuantitativeAction("observe-quantitative", () => 1).ok).toBe(true)

    await viewer.setSlice("axial", 3)
    const st = viewer.snapshot()
    expect(st.frameQuality).toBe("lossy-placeholder")
    expect(st.capabilities.blockReasonCode).toBe("FRAME_QUALITY_BLOCKED")
    expect(viewer.tryQuantitativeAction("observe-quantitative", () => 1).code).toBe(
      "FRAME_QUALITY_BLOCKED",
    )

    viewer.dispose()
    container.remove()
  })

  it("supports setCrosshair(worldLPS) across evicted slices, prefetchRadius bounding, and context-loss recovery in bounded-lazy-mpr mode", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const fix = createProceduralFixture({ dims: [16, 16, 20] })
    const budgetFor4Slices = fix.singleSliceBytes * 4
    const viewer = mountViewer({
      container,
      dataSource: fix.dataSource,
      layout: "axial",
      volumeBackingMode: "bounded-lazy-mpr",
      axialSliceCacheBudgetBytes: budgetFor4Slices,
      prefetchRadius: 2,
    })

    await viewer.open(VOL_REF, { initialSliceIndex: 0 })
    // Scroll through slices 0..9 with prefetchRadius=2 -> budget strictly caps at 4 slices
    for (let z = 1; z <= 9; z += 1) {
      await viewer.setSlice("axial", z)
    }
    await waitForCondition(() => viewer.snapshot().telemetry.fetchMetrics.inFlightCount === 0)
    expect(viewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)
    expect(viewer.snapshot().telemetry.imageCacheBytes).toBeLessThanOrEqual(
      budgetFor4Slices,
    )
    expect(viewer.snapshot().crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 9))

    // Move crosshair via worldLPS to evicted slice z=0 (world z = -200 + 0 * 1.0 = -200)
    const worldZ0: [number, number, number] = [
      -180 + fix.cx * 0.75,
      -180 + fix.cy * 0.75,
      -200,
    ]
    viewer.setCrosshair(worldZ0)
    await waitForCondition(
      () =>
        viewer.snapshot().crosshair?.voxelXYZ[2] === 0 &&
        viewer.snapshot().crosshair?.hu === fix.expectedHuAt(fix.cx, fix.cy, 0) &&
        viewer.snapshot().telemetry.fetchMetrics.inFlightCount === 0,
    )
    expect(viewer.snapshot().crosshair?.voxelXYZ).toEqual([fix.cx, fix.cy, 0])
    expect(viewer.snapshot().crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 0))
    expect(viewer.snapshot().telemetry.sharedVolumeBytes).toBe(0)
    expect(viewer.snapshot().telemetry.imageCacheBytes).toBeLessThanOrEqual(
      budgetFor4Slices,
    )

    // Extreme tiny budget (< 1 slice): active displayed slice is NEVER evicted
    await viewer.setBudgetLimits({ imageCacheBudgetBytes: 64 })
    expect(viewer.snapshot().telemetry.pinnedResourceCount).toBe(1)
    expect(viewer.snapshot().telemetry.unpinnedResourceCount).toBe(0)
    expect(viewer.snapshot().crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 0))

    viewer.dispose()
    container.remove()
  })

  it("reuses Canvas2D binding.stageImgData.data directly with zero extra ImageData or Uint8ClampedArray allocations and paints exact axial-bounded overlay text", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    let createImageDataCalls = 0
    const putImageDataByCanvas = new WeakMap<HTMLCanvasElement, ImageData>()
    const overlayTexts: string[] = []
    const origGetContext = HTMLCanvasElement.prototype.getContext

    HTMLCanvasElement.prototype.getContext = function patchedGetContext(
      this: HTMLCanvasElement,
      contextId: string,
    ): unknown {
      if (contextId !== "2d") return null
      const canvas = this
      return {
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
        fillText(text: string) {
          overlayTexts.push(text)
        },
        createImageData(w: number, h: number) {
          createImageDataCalls += 1
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
        },
        putImageData(imgData: ImageData) {
          putImageDataByCanvas.set(canvas, imgData)
        },
        drawImage() {},
      }
    } as typeof HTMLCanvasElement.prototype.getContext

    try {
      const fix = createProceduralFixture({ dims: [32, 32, 8] })
      const viewer = mountViewer({
        container,
        dataSource: fix.dataSource,
        layout: "axial",
        volumeBackingMode: "bounded-lazy-mpr",
        prefetchRadius: 0,
      })

      await viewer.open(VOL_REF, { initialSliceIndex: 0 })
      expect(createImageDataCalls).toBe(1)
      expect(
        overlayTexts.some((t) => t.includes("MPR paused (axial-bounded)")),
      ).toBe(true)

      let extraClampedAllocations = 0
      const OrigUint8ClampedArray = globalThis.Uint8ClampedArray
      globalThis.Uint8ClampedArray = new Proxy(OrigUint8ClampedArray, {
        construct(target, args, newTarget) {
          extraClampedAllocations += 1
          return Reflect.construct(target, args, newTarget)
        },
      })

      try {
        for (let i = 0; i < 20; i += 1) {
          viewer.setWindowLevel(400 + i * 10, 40 + i)
        }
        await viewer.setSlice("axial", 4)
      } finally {
        globalThis.Uint8ClampedArray = OrigUint8ClampedArray
      }

      expect(createImageDataCalls).toBe(1)
      expect(extraClampedAllocations).toBe(0)

      const hu4 = fix.expectedHuAt(fix.cx, fix.cy, 4)
      const lowHu = 59 - 590 / 2
      const expectedGray = Math.round(
        Math.max(0, Math.min(1, (hu4 - lowHu) / 590)) * 255,
      )
      expect(viewer.getCanvasPixelRgba("axial", fix.cx, fix.cy)).toEqual([
        expectedGray,
        expectedGray,
        expectedGray,
        255,
      ])

      viewer.dispose()
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
      container.remove()
    }
  })

  it("preserves frame-quality quantitative guards on prefetched lossy-placeholder slices across setCrosshairVoxel and hydrateMpr promotion", async () => {
    // Case A: bounded-lazy-mpr with prefetchRadius=2 -> setCrosshairVoxel activates prefetched lossy slice
    {
      const container = document.createElement("div")
      document.body.append(container)
      const fix = createProceduralFixture({
        dims: [16, 16, 12],
        sliceQualityByZ: new Map([[4, "lossy-placeholder"]]),
      })
      const viewer = mountViewer({
        container,
        dataSource: fix.dataSource,
        layout: "axial",
        volumeBackingMode: "bounded-lazy-mpr",
        prefetchRadius: 2,
      })
      await viewer.open(VOL_REF, { initialSliceIndex: 0 })
      expect(viewer.snapshot().frameQuality).toBe("verified-lossless")

      // Move to z=2 -> triggers background prefetch of z=3 and z=4 (lossy!)
      await viewer.setSlice("axial", 2)
      await waitForCondition(
        () =>
          fix.fetchedSlices.includes(4) &&
          viewer.snapshot().telemetry.fetchMetrics.inFlightCount === 0,
      )

      // Activating cached slice z=4 via setCrosshairVoxel MUST keep quantitative ops blocked
      viewer.setCrosshairVoxel([fix.cx, fix.cy, 4])
      expect(viewer.snapshot().frameQuality).toBe("lossy-placeholder")
      expect(
        viewer.tryQuantitativeAction("measure-3d", () => 1).code,
      ).toBe("FRAME_QUALITY_BLOCKED")

      viewer.dispose()
      container.remove()
    }

    // Case B: bounded-lazy-mpr with prefetchRadius=2 -> hydrateMpr() promotes prefetched lossy slice into sharedVolumeData
    {
      const container = document.createElement("div")
      document.body.append(container)
      const fix = createProceduralFixture({
        dims: [16, 16, 12],
        sliceQualityByZ: new Map([[4, "lossy-placeholder"]]),
      })
      const viewer = mountViewer({
        container,
        dataSource: fix.dataSource,
        layout: "axial",
        volumeBackingMode: "bounded-lazy-mpr",
        prefetchRadius: 2,
      })
      await viewer.open(VOL_REF, { initialSliceIndex: 0 })
      await viewer.setSlice("axial", 2)
      await waitForCondition(
        () =>
          fix.fetchedSlices.includes(4) &&
          viewer.snapshot().telemetry.fetchMetrics.inFlightCount === 0,
      )

      // Promote to MPR while staying on z=2 (z=4 is promoted from scheduler cache into sharedVolumeData)
      await viewer.hydrateMpr()
      expect(viewer.snapshot().stage).toBe("mpr-ready")
      expect(viewer.snapshot().frameQuality).toBe("lossy-placeholder")
      expect(
        viewer.tryQuantitativeAction("measure-3d", () => 1).code,
      ).toBe("FRAME_QUALITY_BLOCKED")

      viewer.dispose()
      container.remove()
    }
  })

  it("fast-path restoreContext() in axial-bounded and 2d-only preserves segment overrides, openGeneration, firstFrameCount===1, and performs 0 extra fetches", async () => {
    for (const geometryCapability of ["3d-regular-grid", "2d-only"] as const) {
      const container = document.createElement("div")
      document.body.append(container)

      const hasSeg = geometryCapability === "3d-regular-grid"
      const fix = createProceduralFixture({
        dims: [16, 16, 10],
        geometryCapability,
        includeSegmentation: hasSeg,
      })
      let firstFrameCallbacks = 0
      const viewer = mountViewer({
        container,
        dataSource: fix.dataSource,
        layout: "axial",
        volumeBackingMode: "bounded-lazy-mpr",
        prefetchRadius: 0,
        onFirstFrame: () => {
          firstFrameCallbacks += 1
        },
      })

      await viewer.open(VOL_REF, {
        segmentation: hasSeg ? SEG_REF : null,
        initialCrosshairVoxel: [fix.cx, fix.cy, 3],
      })
      if (hasSeg) {
        await waitForCondition(() => viewer.snapshot().segments.length === 1)
        viewer.setSegmentVisibility("seg-center", false)
        viewer.setSegmentOpacity("seg-center", 0.42)
        viewer.setSegmentColor("seg-center", [12, 220, 180])
        viewer.setSelectedSegment("seg-center")
      }
      viewer.setWindowLevel(320, 45)

      const genBefore = viewer.snapshot().openGeneration
      const fetchesBefore = fix.fetchedSlices.length

      viewer.simulateContextLoss()
      expect(viewer.snapshot().stage).toBe("context-lost")

      const recovered = await viewer.restoreContext()
      expect(recovered.stage).toBe("first-frame-ready")
      expect(recovered.geometryCapability).toBe(geometryCapability)
      expect(recovered.telemetry.volumeBackingStage).toBe("axial-bounded")
      expect(recovered.telemetry.sharedVolumeBytes).toBe(0)
      expect(recovered.openGeneration).toBe(genBefore)
      expect(recovered.firstFrameCount).toBe(1)
      expect(firstFrameCallbacks).toBe(1)
      expect(fix.fetchedSlices.length).toBe(fetchesBefore)
      expect(recovered.windowLevel).toEqual({
        presetId: "custom",
        width: 320,
        level: 45,
      })
      expect(recovered.crosshair?.voxelXYZ).toEqual([fix.cx, fix.cy, 3])
      expect(recovered.crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 3))
      if (hasSeg) {
        expect(recovered.selectedSegmentId).toBe("seg-center")
        const seg = recovered.segments.find((s) => s.segmentId === "seg-center")
        expect(seg?.visible).toBe(false)
        expect(seg?.opacity).toBeCloseTo(0.42, 4)
        expect(seg?.colorRgb).toEqual([12, 220, 180])
      } else {
        expect(recovered.capabilities.blockReasonCode).toBe("MISSING_3D_GEOMETRY")
      }

      viewer.dispose()
      container.remove()
    }
  })

  it("retries hydrateMpr() cleanly after a transient slice failure and resolves mpr-ready", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    let failSlice7 = true
    const fix = createProceduralFixture({
      dims: [16, 16, 12],
      failSlicePredicate: (z) => failSlice7 && z === 7,
    })

    const viewer = mountViewer({
      container,
      dataSource: fix.dataSource,
      layout: "axial",
      volumeBackingMode: "bounded-lazy-mpr",
      prefetchRadius: 0,
    })

    await viewer.open(VOL_REF, { initialSliceIndex: 2 })
    expect(viewer.snapshot().telemetry.volumeBackingStage).toBe("axial-bounded")

    // First hydrateMpr() fails transiently at z=7
    await expect(viewer.hydrateMpr()).rejects.toThrow(/Simulated transient failure/)
    expect(viewer.snapshot().stage).toBe("error")
    expect(viewer.snapshot().lastError?.code).toBe("MPR_HYDRATION_FAILED")

    // Clear transient fault and retry hydrateMpr() -> must reset stale rejected promise and succeed!
    failSlice7 = false
    const mprEv = await viewer.hydrateMpr()
    const st = viewer.snapshot()
    expect(mprEv.sliceCount).toBe(12)
    expect(st.stage).toBe("mpr-ready")
    expect(st.lastError).toBeNull()
    expect(st.telemetry.volumeBackingStage).toBe("shared-volume")
    expect(st.telemetry.sharedVolumeBytes).toBe(fix.fullVolumeBytes)
    expect(st.telemetry.imageCacheBytes).toBe(0)
    expect(st.crosshair?.hu).toBe(fix.expectedHuAt(fix.cx, fix.cy, 2))

    viewer.dispose()
    container.remove()
  })
})
