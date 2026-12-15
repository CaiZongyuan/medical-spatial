// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import type { ArtifactRef, RegularGrid } from "@medical-spatial/contracts"
import {
  SliceFetchScheduler,
  ViewerController,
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

const VOL_REF: ArtifactRef = { id: "vol-synth-ct", revision: 1 }
const SEG_REF: ArtifactRef = { id: "seg-synth-overlap", revision: 1 }

interface SyntheticFixtureOptions {
  readonly delayBySlice?: ReadonlyMap<number, Promise<void>>
  readonly failSlice?: number
  readonly truncateSlice?: number
  readonly ignoreAbortForSlice?: number
  readonly useBatchReader?: boolean
}

function createSyntheticFixture(opts: SyntheticFixtureOptions = {}) {
  const nx = 16
  const ny = 14
  const nz = 12
  const grid: RegularGrid = {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId: "synthetic-ms17-frame",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [nx, ny, nz],
    voxelToWorld: [
      0.5, 0, 0, -100,
      0, 0.75, 0, -80,
      0, 0, 2.0, -300,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }

  const total = nx * ny * nz
  const ctVolume = new Int16Array(total)
  const liverMask = new Uint8Array(total)
  const tumorMask = new Uint8Array(total)

  let liverCount = 0
  let tumorCount = 0
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z)
        // Air background: raw=24 -> HU=-1000; also encode z gradient for pixel verification
        let raw = 24 + z * 10
        if (x >= 2 && x < 14 && y >= 2 && y < 12 && z >= 2 && z < 10) {
          liverMask[idx] = 1
          liverCount += 1
          raw = 1174 // +150 HU
        }
        if (x >= 6 && x < 10 && y >= 5 && y < 9 && z >= 4 && z < 8) {
          tumorMask[idx] = 1
          tumorCount += 1
          raw = 1101 // +77 HU at [7, 6, 5]
        }
        ctVolume[idx] = raw
      }
    }
  }

  const voxelVolMm3 = 0.5 * 0.75 * 2.0
  const fetchedSlices: number[] = []
  const abortedSlices: number[] = []

  const buildSlice = (z: number): ViewerAxialSliceData => {
    const slicePixels = nx * ny
    const rawValues = ctVolume.slice(z * slicePixels, (z + 1) * slicePixels)
    if (opts.truncateSlice === z) {
      return {
        sliceIndex: z,
        width: nx,
        height: ny,
        dtype: "int16",
        rawValues: rawValues.subarray(0, 10),
        rescaleSlope: 1,
        rescaleIntercept: -1024,
        byteLength: 20,
      }
    }
    return {
      sliceIndex: z,
      width: nx,
      height: ny,
      dtype: "int16",
      rawValues,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      byteLength: slicePixels * 2,
      httpStatus: 206,
    }
  }

  const volDesc: ViewerVolumeDescriptor = {
    volumeRef: VOL_REF,
    name: "Synthetic CRLM Phantom",
    grid,
    defaultRescaleSlope: 1,
    defaultRescaleIntercept: -1024,
    initialCrosshairVoxel: [7, 6, 5],
  }

  const segDesc: ViewerSegmentationDescriptor = {
    segmentationRef: SEG_REF,
    name: "Synthetic Overlap SEG",
    targetVolume: VOL_REF,
    approvedHead: null,
    referenceLabel: "reference-segmentation",
    segments: [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        colorRgb: [54, 199, 134],
        voxelCount: liverCount,
        volumeMm3: liverCount * voxelVolMm3,
        volumeMl: (liverCount * voxelVolMm3) / 1000,
        bboxIjk: [2, 14, 2, 12, 2, 10],
        visible: true,
        opacity: 0.36,
      },
      {
        segmentId: "seg-5-tumor",
        segmentNumber: 5,
        label: "Tumor_1",
        colorRgb: [255, 86, 102],
        voxelCount: tumorCount,
        volumeMm3: tumorCount * voxelVolMm3,
        volumeMl: (tumorCount * voxelVolMm3) / 1000,
        bboxIjk: [6, 10, 5, 9, 4, 8],
        visible: true,
        opacity: 0.85,
      },
    ],
  }

  const waitWithSignal = async (
    z: number,
    delay: Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (opts.ignoreAbortForSlice === z) {
      await delay
      return
    }
    if (signal?.aborted) {
      abortedSlices.push(z)
      const err = new Error("Aborted")
      err.name = "AbortError"
      throw err
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        abortedSlices.push(z)
        const err = new Error("Aborted")
        err.name = "AbortError"
        reject(err)
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      delay.then(() => {
        signal?.removeEventListener("abort", onAbort)
        resolve()
      })
    })
  }

  const dataSource: ViewerDataSource = {
    id: "synthetic-test-source",
    async getVolumeMetadata(_vol, options) {
      if (options?.signal?.aborted) {
        const err = new Error("Aborted")
        err.name = "AbortError"
        throw err
      }
      return volDesc
    },
    async readAxialSlice(_vol, z, options) {
      fetchedSlices.push(z)
      const delay = opts.delayBySlice?.get(z)
      if (delay) {
        await waitWithSignal(z, delay, options?.signal)
      }
      if (options?.signal?.aborted && opts.ignoreAbortForSlice !== z) {
        abortedSlices.push(z)
        const err = new Error("Aborted")
        err.name = "AbortError"
        throw err
      }
      if (opts.failSlice === z) {
        throw new Error(`Simulated missing frame for z=${z}`)
      }
      return buildSlice(z)
    },
    ...(opts.useBatchReader
      ? {
          async readAxialSliceBatch(
            _vol: ArtifactRef,
            indices: readonly number[],
            options?: { readonly signal?: AbortSignal },
          ) {
            if (options?.signal?.aborted) {
              const err = new Error("Aborted")
              err.name = "AbortError"
              throw err
            }
            for (const z of indices) fetchedSlices.push(z)
            return indices.map((z) => buildSlice(z))
          },
        }
      : {}),
    async getSegmentationMetadata() {
      return segDesc
    },
    async readSegmentMaskSlice(_seg, segmentId, z): Promise<ViewerMaskSliceData> {
      const isLiver = segmentId === "seg-1-liver"
      const src = isLiver ? liverMask : tumorMask
      const start = z * nx * ny
      return {
        segmentId,
        segmentNumber: isLiver ? 1 : 5,
        sliceIndex: z,
        width: nx,
        height: ny,
        maskU8: src.slice(start, start + nx * ny),
      }
    },
    async readSegmentMaskVolume(_seg, segmentId): Promise<ViewerMaskVolumeData> {
      const isLiver = segmentId === "seg-1-liver"
      return {
        segmentId,
        segmentNumber: isLiver ? 1 : 5,
        originIjk: [0, 0, 0],
        dimensionsXYZ: [nx, ny, nz],
        maskData: (isLiver ? liverMask : tumorMask).slice(),
      }
    },
  }

  return {
    dataSource,
    grid,
    liverCount,
    tumorCount,
    fetchedSlices,
    abortedSlices,
  }
}

describe("@medical-spatial/imaging ViewerController (MS-17)", () => {
  it("loads reliable first axial frame FIRST firing onFirstFrame strictly once, then hydrates shared-volume 3-plane MPR with landmark parity", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const { dataSource, fetchedSlices, liverCount, tumorCount } =
      createSyntheticFixture()

    const firstFrames: FirstFrameEvent[] = []
    const mprEvents: MprReadyEvent[] = []

    const controller = mountViewer({
      container,
      dataSource,
      autoHydrateMpr: true,
      windowWidth: 400,
      windowLevel: 40,
      onFirstFrame: (ev) => firstFrames.push(ev),
      onMprReady: (ev) => mprEvents.push(ev),
    })

    // Stage 1: open() resolves as soon as real validated first axial frame is painted
    const stage1State = await controller.open(VOL_REF, {
      segmentation: SEG_REF,
      initialCrosshairVoxel: [7, 6, 5],
    })

    expect(firstFrames.length).toBe(1)
    expect(stage1State.firstFrameCount).toBe(1)
    expect(stage1State.interactive).toBe(true)
    expect(firstFrames[0].sliceIndex).toBe(5)
    expect(firstFrames[0].orientation).toBe("axial")
    expect(firstFrames[0].interactive).toBe(true)
    expect(firstFrames[0].worldLPS).toEqual([-96.5, -75.5, -290])
    expect(firstFrames[0].orientationLabels).toEqual({
      top: "A",
      bottom: "P",
      left: "R",
      right: "L",
    })
    expect(firstFrames[0].firstFrameMs).toBeGreaterThanOrEqual(0)

    // Verify real pixel was painted on axial stage canvas (at [7,6], HU=77 -> windowed with W=400 L=40: (77 - (-160))/400 * 255 = 151)
    const paintedPx = controller.getCanvasPixelRgba("axial", 7, 6)
    expect(paintedPx).not.toBeNull()
    expect(paintedPx![0]).toBe(151)
    expect(paintedPx![3]).toBe(255)

    // Stage 2: await full 3-plane shared-volume MPR hydration
    const mprEvent = await controller.whenMprReady()
    expect(mprEvents.length).toBe(1)
    expect(mprEvent.cachedVolumeCount).toBe(1)
    expect(mprEvent.sliceCount).toBe(12)
    expect(mprEvent.reusedSliceCount).toBeGreaterThanOrEqual(1)
    expect(mprEvent.mprReadyMs).toBeGreaterThanOrEqual(firstFrames[0].firstFrameMs)
    expect(mprEvent.activePlanes).toEqual(["axial", "coronal", "sagittal"])

    // Verify slice z=5 was NOT re-fetched during Stage 2 hydration!
    const z5Fetches = fetchedSlices.filter((z) => z === 5)
    expect(z5Fetches.length).toBe(1)

    // Verify 3-plane linked landmark parity at [7, 6, 5]
    const probes = controller.probePlaneLandmarks()
    for (const plane of ["axial", "coronal", "sagittal"] as const) {
      expect(probes[plane].active).toBe(true)
      expect(probes[plane].worldLPS).toEqual([-96.5, -75.5, -290])
      expect(probes[plane].voxelXYZ).toEqual([7, 6, 5])
      expect(probes[plane].hu).toBe(77)
      expect(probes[plane].rawValue).toBe(1101)
      expect(probes[plane].hitSegmentIds).toEqual(["seg-1-liver", "seg-5-tumor"])
      expect(probes[plane].roundtripErrorMm).toBe(0)
    }
    expect(probes.axial.sliceIndex).toBe(5)
    expect(probes.coronal.sliceIndex).toBe(6)
    expect(probes.sagittal.sliceIndex).toBe(7)
    expect(probes.coronal.orientationLabels).toEqual({
      top: "S",
      bottom: "I",
      left: "R",
      right: "L",
    })
    expect(probes.sagittal.orientationLabels).toEqual({
      top: "S",
      bottom: "I",
      left: "A",
      right: "P",
    })

    // Snapshot integrity digest before non-mutating view interactions
    const digestBefore = controller.getDataIntegrityDigest()

    // Non-mutating interactions: click/move crosshair, scroll, zoom, pan, W/L
    controller.setWindowLevel(2000, 300)
    controller.setZoom(2.0)
    controller.setPan(18, -12)
    await controller.setSlice("axial", 6)
    await controller.setSlice("coronal", 7)
    await controller.setSlice("sagittal", 8)
    // Jump back via world LPS
    controller.setCrosshair([-96.5, -75.5, -290])

    // onFirstFrame MUST STILL have fired strictly ONCE!
    expect(firstFrames.length).toBe(1)

    const afterState = controller.snapshot()
    expect(afterState.crosshair?.voxelXYZ).toEqual([7, 6, 5])
    expect(afterState.crosshair?.hu).toBe(77)
    expect(afterState.planes.axial.transform.zoom).toBe(2.0)
    expect(afterState.planes.axial.transform.pan).toEqual([18, -12])
    expect(afterState.windowLevel.width).toBe(2000)
    expect(afterState.windowLevel.level).toBe(300)

    // Independent overlapping segment controls: hide/re-show, color, opacity, selection
    controller.setSegmentVisibility("seg-1-liver", false)
    let segState = controller.snapshot()
    expect(segState.segments.find((s) => s.segmentId === "seg-1-liver")?.visible).toBe(false)
    expect(segState.segments.find((s) => s.segmentId === "seg-5-tumor")?.visible).toBe(true)
    expect(segState.segments.find((s) => s.segmentId === "seg-5-tumor")?.voxelCount).toBe(tumorCount)
    expect(segState.crosshair?.hitSegments.map((h) => h.segmentId)).toEqual([
      "seg-1-liver",
      "seg-5-tumor",
    ])

    controller.setSegmentColor("seg-5-tumor", [0, 210, 255])
    controller.setSegmentOpacity("seg-5-tumor", 0.92)
    controller.setSelectedSegment("seg-5-tumor")
    controller.setSegmentVisibility("seg-1-liver", true)

    segState = controller.snapshot()
    const liverSeg = segState.segments.find((s) => s.segmentId === "seg-1-liver")!
    const tumorSeg = segState.segments.find((s) => s.segmentId === "seg-5-tumor")!
    expect(liverSeg.visible).toBe(true)
    expect(liverSeg.colorRgb).toEqual([54, 199, 134]) // unchanged
    expect(liverSeg.opacity).toBeCloseTo(0.36, 4) // unchanged
    expect(liverSeg.selected).toBe(false)
    expect(liverSeg.voxelCount).toBe(liverCount)

    expect(tumorSeg.visible).toBe(true)
    expect(tumorSeg.colorRgb).toEqual([0, 210, 255])
    expect(tumorSeg.opacity).toBeCloseTo(0.92, 4)
    expect(tumorSeg.selected).toBe(true)
    expect(tumorSeg.voxelCount).toBe(tumorCount)
    expect(segState.selectedSegmentId).toBe("seg-5-tumor")

    // Underlying CT scalar data & masks MUST be 100% unmutated
    const digestAfter = controller.getDataIntegrityDigest()
    expect(digestAfter).toEqual(digestBefore)

    // Clean dispose() releases all caches & DOM children
    controller.dispose()
    const disposedState = controller.snapshot()
    expect(disposedState.disposed).toBe(true)
    expect(disposedState.interactive).toBe(false)
    expect(disposedState.telemetry.cachedVolumeCount).toBe(0)
    expect(disposedState.telemetry.sharedVolumeBytes).toBe(0)
    expect(disposedState.telemetry.maskBufferBytes).toBe(0)
    expect(container.children.length).toBe(0)

    container.remove()
  })

  it("NEVER fires onFirstFrame when the initial axial frame is missing, truncated, or fails", async () => {
    // Case A: Missing / throwing first frame
    const c1 = document.createElement("div")
    document.body.append(c1)
    let firstFrameCalls = 0
    const fixFail = createSyntheticFixture({ failSlice: 5 })
    const v1 = new ViewerController({
      container: c1,
      dataSource: fixFail.dataSource,
      onFirstFrame: () => {
        firstFrameCalls += 1
      },
    })
    await expect(
      v1.open(VOL_REF, { initialSliceIndex: 5, hydrateMpr: false }),
    ).rejects.toThrow(/Simulated missing frame/)
    expect(firstFrameCalls).toBe(0)
    expect(v1.snapshot().stage).toBe("error")
    expect(v1.snapshot().interactive).toBe(false)
    v1.dispose()
    c1.remove()

    // Case B: Truncated / invalid byteLength first frame
    const c2 = document.createElement("div")
    document.body.append(c2)
    let firstFrameCalls2 = 0
    const fixTrunc = createSyntheticFixture({ truncateSlice: 5 })
    const v2 = new ViewerController({
      container: c2,
      dataSource: fixTrunc.dataSource,
      onFirstFrame: () => {
        firstFrameCalls2 += 1
      },
    })
    await expect(
      v2.open(VOL_REF, { initialSliceIndex: 5, hydrateMpr: false }),
    ).rejects.toThrow(/mismatch|truncated/i)
    expect(firstFrameCalls2).toBe(0)
    expect(v2.snapshot().interactive).toBe(false)
    v2.dispose()
    c2.remove()
  })

  it("coalesces rapid slice jumps, cancels stale in-flight reads, deduplicates identical reads, and displays the final target slice", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const resolvers = new Map<number, () => void>()
    const delayBySlice = new Map<number, Promise<void>>()
    for (const z of [1, 3, 6, 8, 10]) {
      delayBySlice.set(
        z,
        new Promise<void>((resolve) => {
          resolvers.set(z, resolve)
        }),
      )
    }

    // Slice 1 ignores abort to also verify monotonic sequence guard prevents stale overwrite
    const { dataSource } = createSyntheticFixture({
      delayBySlice,
      ignoreAbortForSlice: 1,
    })

    const controller = mountViewer({
      container,
      dataSource,
      autoHydrateMpr: false,
      prefetchRadius: 0,
    })

    // First frame loads slice 5 immediately
    await controller.open(VOL_REF, {
      initialCrosshairVoxel: [7, 6, 5],
      hydrateMpr: false,
    })
    expect(controller.snapshot().crosshair?.voxelXYZ[2]).toBe(5)

    // Fire rapid jumps: z=1 -> 3 -> 6 -> 8 -> 10, plus duplicate concurrent jump to z=10
    const p1 = controller.setSlice("axial", 1)
    await Promise.resolve() // allow z=1 fetch to start
    const p3 = controller.setSlice("axial", 3)
    const p6 = controller.setSlice("axial", 6)
    const p8 = controller.setSlice("axial", 8)
    const p10a = controller.setSlice("axial", 10)
    const p10b = controller.setSlice("axial", 10) // duplicate concurrent target

    // Resolve final target z=10 first, then resolve stale z=1 late
    resolvers.get(10)!()
    await Promise.all([p10a, p10b])

    // Now release the stale non-aborted z=1 response — MUST NOT overwrite z=10!
    resolvers.get(1)!()
    await Promise.allSettled([p1, p3, p6, p8])

    const finalState = controller.snapshot()
    const metrics = finalState.telemetry.fetchMetrics
    expect(finalState.crosshair?.voxelXYZ[2]).toBe(10)
    expect(metrics.finalDisplayedSlice).toBe(10)
    expect(metrics.targetSlice).toBe(10)
    expect(metrics.abortedCount).toBeGreaterThanOrEqual(4)
    expect(metrics.deduplicatedCount).toBeGreaterThanOrEqual(1)

    controller.dispose()
    container.remove()
  })

  it("cancels in-flight reads and clears caches/DOM cleanly when host AbortSignal aborts", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    let releaseSlice5!: () => void
    const delay5 = new Promise<void>((resolve) => {
      releaseSlice5 = resolve
    })
    const { dataSource, abortedSlices } = createSyntheticFixture({
      delayBySlice: new Map([[5, delay5]]),
    })

    const hostAbort = new AbortController()
    let firstFrameCalls = 0
    const controller = mountViewer({
      container,
      dataSource,
      signal: hostAbort.signal,
      onFirstFrame: () => {
        firstFrameCalls += 1
      },
    })

    const openPromise = controller.open(VOL_REF, { initialSliceIndex: 5 })
    await Promise.resolve()
    await Promise.resolve()

    // Host aborts while first slice is still in-flight
    hostAbort.abort()
    releaseSlice5()

    await expect(openPromise).rejects.toThrow(/abort/i)
    expect(firstFrameCalls).toBe(0)
    expect(abortedSlices).toContain(5)

    const snap = controller.snapshot()
    expect(snap.disposed).toBe(true)
    expect(snap.telemetry.cachedVolumeCount).toBe(0)
    expect(container.children.length).toBe(0)

    container.remove()
  })

  it("SliceFetchScheduler deduplicates concurrent reads, coalesces synchronous bursts, and prioritizes latest target", async () => {
    const scheduler = new SliceFetchScheduler<number>()
    const dispatched: number[] = []
    let resolveTarget!: (n: number) => void
    const pSlow = scheduler.requestTargetSlice(2, () => {
      dispatched.push(2)
      return new Promise<number>(() => {})
    })
    const pA = scheduler.requestTargetSlice(9, () => {
      dispatched.push(9)
      return new Promise<number>((r) => {
        resolveTarget = r
      })
    })
    const pB = scheduler.requestTargetSlice(9, () => {
      dispatched.push(999)
      return Promise.resolve(999)
    })

    // Allow microtask dispatch of coalesced target slice 9 (slice 2 was cancelled before dispatch!)
    await Promise.resolve()
    resolveTarget(9)
    const [a, b] = await Promise.all([pA, pB])
    await expect(pSlow).rejects.toThrow(/abort/i)

    expect(a).toBe(9)
    expect(b).toBe(9)
    expect(dispatched).toEqual([9])
    const m = scheduler.getMetrics()
    expect(m.abortedCount).toBe(1)
    expect(m.deduplicatedCount).toBe(1)
    expect(m.completedCount).toBe(1)

    scheduler.dispose()
  })

  it("hydrates cleanly via batched Range reader while reusing the already-fetched first-frame slice and supports layout switching", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const { dataSource, fetchedSlices } = createSyntheticFixture({
      useBatchReader: true,
    })
    const controller = mountViewer({
      container,
      dataSource,
      layout: "axial",
      autoHydrateMpr: true,
    })

    await controller.open(VOL_REF, {
      segmentation: SEG_REF,
      initialCrosshairVoxel: [7, 6, 5],
      waitForMpr: true,
    })

    const snapAxial = controller.snapshot()
    expect(snapAxial.stage).toBe("mpr-ready")
    expect(snapAxial.layout).toBe("axial")
    expect(snapAxial.telemetry.cachedVolumeCount).toBe(1)
    expect(snapAxial.telemetry.reusedSliceCount).toBe(1)
    // Slice 5 was fetched once in Stage 1 and skipped in Stage 2 batch reads!
    expect(fetchedSlices.filter((z) => z === 5).length).toBe(1)
    expect(fetchedSlices.length).toBe(12)

    controller.setLayout("mpr-3plane")
    const snapMpr = controller.snapshot()
    expect(snapMpr.layout).toBe("mpr-3plane")
    expect(snapMpr.telemetry.activeViewportCount).toBe(3)

    controller.dispose()
    container.remove()
  })
})
