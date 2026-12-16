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

  it("produces ZERO unhandled rejections on Stage-2 per-slice abort, Stage-2 batch abort, and hydrateMpr:false seg-load abort/error", async () => {
    const nodeProcess = (
      globalThis as unknown as {
        process?: {
          on(event: "unhandledRejection", fn: (reason: unknown) => void): void
          off(event: "unhandledRejection", fn: (reason: unknown) => void): void
        }
      }
    ).process
    expect(nodeProcess).toBeDefined()

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    nodeProcess!.on("unhandledRejection", onUnhandled)

    const flushEventLoop = async () => {
      await new Promise((r) => setTimeout(r, 25))
    }

    try {
      // Scenario A & B: Stage-2 per-slice abort AND Stage-2 batch abort while seg load rejects on abort
      for (const useBatchReader of [false, true]) {
        const container = document.createElement("div")
        document.body.append(container)

        let releaseGate!: () => void
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve
        })

        const base = createSyntheticFixture({
          useBatchReader,
          delayBySlice: new Map([[0, gate]]),
        })
        const dataSource: ViewerDataSource = {
          ...base.dataSource,
          ...(useBatchReader
            ? {
                async readAxialSliceBatch(vol, indices, opts) {
                  await new Promise<void>((resolve, reject) => {
                    const onAbort = () => {
                      const err = new Error("Batch aborted")
                      err.name = "AbortError"
                      reject(err)
                    }
                    if (opts?.signal?.aborted) {
                      onAbort()
                      return
                    }
                    opts?.signal?.addEventListener("abort", onAbort, { once: true })
                    gate.then(() => {
                      opts?.signal?.removeEventListener("abort", onAbort)
                      resolve()
                    })
                  })
                  return base.dataSource.readAxialSliceBatch!(vol, indices, opts)
                },
              }
            : {}),
          async getSegmentationMetadata(seg, opts) {
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => {
                const err = new Error("Seg metadata aborted")
                err.name = "AbortError"
                reject(err)
              }
              if (opts?.signal?.aborted) {
                onAbort()
                return
              }
              opts?.signal?.addEventListener("abort", onAbort, { once: true })
              gate.then(() => {
                opts?.signal?.removeEventListener("abort", onAbort)
                resolve()
              })
            })
            return base.dataSource.getSegmentationMetadata!(seg, opts)
          },
        }

        const hostAbort = new AbortController()
        const controller = mountViewer({
          container,
          dataSource,
          signal: hostAbort.signal,
          autoHydrateMpr: true,
        })

        await controller.open(VOL_REF, {
          segmentation: SEG_REF,
          initialCrosshairVoxel: [7, 6, 5],
        })
        // Allow Stage 2 hydration + segPromise to start in parallel
        await Promise.resolve()
        await Promise.resolve()

        // Abort mid-hydration while both CT and segPromise are in-flight
        hostAbort.abort()
        releaseGate()
        await flushEventLoop()

        expect(controller.snapshot().disposed).toBe(true)
        container.remove()
      }

      // Scenario C: hydrateMpr: false seg-load abort AND non-abort failure
      {
        const container = document.createElement("div")
        document.body.append(container)
        let releaseSeg!: () => void
        const segGate = new Promise<void>((resolve) => {
          releaseSeg = resolve
        })
        const base = createSyntheticFixture()
        const dataSource: ViewerDataSource = {
          ...base.dataSource,
          async getSegmentationMetadata(_seg, opts) {
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => {
                const err = new Error("Seg aborted")
                err.name = "AbortError"
                reject(err)
              }
              if (opts?.signal?.aborted) {
                onAbort()
                return
              }
              opts?.signal?.addEventListener("abort", onAbort, { once: true })
              segGate.then(() => {
                opts?.signal?.removeEventListener("abort", onAbort)
                resolve()
              })
            })
            throw new Error("Simulated seg metadata failure")
          },
        }

        const hostAbort = new AbortController()
        const cAbort = mountViewer({
          container,
          dataSource,
          signal: hostAbort.signal,
          autoHydrateMpr: false,
        })
        await cAbort.open(VOL_REF, {
          segmentation: SEG_REF,
          initialSliceIndex: 5,
          hydrateMpr: false,
        })
        await Promise.resolve()
        hostAbort.abort()
        releaseSeg()
        await flushEventLoop()

        // Non-abort seg error with hydrateMpr: false -> routed to onError without unhandled rejection
        const errors: string[] = []
        const cErr = mountViewer({
          container,
          dataSource: {
            ...base.dataSource,
            async getSegmentationMetadata() {
              throw new Error("Simulated seg failure")
            },
          },
          autoHydrateMpr: false,
          onError: (ev) => errors.push(`${ev.code}:${ev.message}`),
        })
        await cErr.open(VOL_REF, {
          segmentation: SEG_REF,
          initialSliceIndex: 5,
          hydrateMpr: false,
        })
        await flushEventLoop()
        expect(errors).toEqual(["SEGMENTATION_LOAD_FAILED:Simulated seg failure"])
        cErr.dispose()
        container.remove()
      }

      expect(unhandled).toEqual([])
    } finally {
      nodeProcess!.off("unhandledRejection", onUnhandled)
    }
  })

  it("superseding open(volB) during Stage 1 or Stage 2 resolves volB whenMprReady cleanly and never leaks stale volA events", async () => {
    const VOL_A: ArtifactRef = { id: "vol-A", revision: 1 }
    const VOL_B: ArtifactRef = { id: "vol-B", revision: 1 }

    // Case 1: Supersede during Stage 1 (volA first slice still pending)
    {
      const container = document.createElement("div")
      document.body.append(container)

      let releaseA!: () => void
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve
      })
      const base = createSyntheticFixture()
      const dataSource: ViewerDataSource = {
        ...base.dataSource,
        async getVolumeMetadata(vol, opts) {
          const meta = await base.dataSource.getVolumeMetadata(vol, opts)
          return { ...meta, volumeRef: vol }
        },
        async readAxialSlice(vol, z, opts) {
          if (vol.id === "vol-A") {
            await gateA
            if (opts?.signal?.aborted) {
              const err = new Error("Aborted")
              err.name = "AbortError"
              throw err
            }
          }
          return base.dataSource.readAxialSlice(vol, z, opts)
        },
      }

      const firstFrames: FirstFrameEvent[] = []
      const controller = mountViewer({
        container,
        dataSource,
        autoHydrateMpr: true,
        onFirstFrame: (ev) => firstFrames.push(ev),
      })

      const openA = controller.open(VOL_A, { initialSliceIndex: 5 })
      await Promise.resolve()
      await Promise.resolve()

      const openB = controller.open(VOL_B, { initialSliceIndex: 5 })
      const mprBPromise = controller.whenMprReady()
      releaseA()

      await expect(openA).rejects.toThrow(/abort/i)
      await openB
      const mprB = await mprBPromise

      expect(firstFrames.map((f) => f.volume.id)).toEqual(["vol-B"])
      expect(mprB.volume.id).toBe("vol-B")
      expect(controller.snapshot().volumeRef?.id).toBe("vol-B")
      expect(controller.snapshot().stage).toBe("mpr-ready")

      controller.dispose()
      container.remove()
    }

    // Case 2: Supersede during Stage 2 (volA hydrating MPR)
    {
      const container = document.createElement("div")
      document.body.append(container)

      let releaseAStage2!: () => void
      const gateAStage2 = new Promise<void>((resolve) => {
        releaseAStage2 = resolve
      })
      const base = createSyntheticFixture()
      const dataSource: ViewerDataSource = {
        ...base.dataSource,
        async getVolumeMetadata(vol, opts) {
          const meta = await base.dataSource.getVolumeMetadata(vol, opts)
          return { ...meta, volumeRef: vol }
        },
        async readAxialSlice(vol, z, opts) {
          if (vol.id === "vol-A" && z !== 5) {
            await gateAStage2
            if (opts?.signal?.aborted) {
              const err = new Error("Aborted")
              err.name = "AbortError"
              throw err
            }
          }
          return base.dataSource.readAxialSlice(vol, z, opts)
        },
      }

      const controller = mountViewer({
        container,
        dataSource,
        autoHydrateMpr: true,
      })

      await controller.open(VOL_A, { initialSliceIndex: 5 })
      const mprAPromise = controller.whenMprReady()
      await Promise.resolve()

      // Supersede volA with volB while volA is in Stage 2 hydration
      await controller.open(VOL_B, { initialSliceIndex: 5 })
      const mprBPromise = controller.whenMprReady()

      // Release stale volA Stage 2 after volB has already started
      releaseAStage2()

      await expect(mprAPromise).rejects.toThrow(/abort|superseded|cancelled/i)
      const mprB = await mprBPromise
      expect(mprB.volume.id).toBe("vol-B")
      expect(controller.snapshot().stage).toBe("mpr-ready")
      expect(controller.snapshot().volumeRef?.id).toBe("vol-B")

      controller.dispose()
      container.remove()
    }
  })

  it("rejects mismatched dtype / Uint8Array spoofed byteLength on an int16 grid without firing onFirstFrame", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const base = createSyntheticFixture()
    const nx = 16
    const ny = 14

    // Case A: Uint8Array rawValues with spoofed byteLength = nx*ny*2 and slice.dtype = "int16"
    let firstFrameCalls = 0
    const v1 = mountViewer({
      container,
      dataSource: {
        ...base.dataSource,
        async readAxialSlice(_vol, z) {
          return {
            sliceIndex: z,
            width: nx,
            height: ny,
            dtype: "int16",
            rawValues: new Uint8Array(nx * ny),
            rescaleSlope: 1,
            rescaleIntercept: -1024,
            byteLength: nx * ny * 2,
          }
        },
      },
      onFirstFrame: () => {
        firstFrameCalls += 1
      },
    })
    await expect(
      v1.open(VOL_REF, { initialSliceIndex: 5, hydrateMpr: false }),
    ).rejects.toThrow(/typed-array byte mismatch/i)
    expect(firstFrameCalls).toBe(0)
    v1.dispose()

    // Case B: Mismatched slice.dtype ("uint8") for an "int16" grid
    const v2 = mountViewer({
      container,
      dataSource: {
        ...base.dataSource,
        async readAxialSlice(_vol, z) {
          return {
            sliceIndex: z,
            width: nx,
            height: ny,
            dtype: "uint8",
            rawValues: new Int16Array(nx * ny),
            rescaleSlope: 1,
            rescaleIntercept: -1024,
            byteLength: nx * ny * 2,
          }
        },
      },
      onFirstFrame: () => {
        firstFrameCalls += 1
      },
    })
    await expect(
      v2.open(VOL_REF, { initialSliceIndex: 5, hydrateMpr: false }),
    ).rejects.toThrow(/dtype mismatch/i)
    expect(firstFrameCalls).toBe(0)
    v2.dispose()
    container.remove()
  })

  it("cancels superseded in-flight user slice read when jumping back to an already-hydrated slice", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    let releaseSlice9!: () => void
    const delay9 = new Promise<void>((resolve) => {
      releaseSlice9 = resolve
    })
    const { dataSource } = createSyntheticFixture({
      delayBySlice: new Map([[9, delay9]]),
    })

    const controller = mountViewer({
      container,
      dataSource,
      autoHydrateMpr: false,
      prefetchRadius: 0,
    })

    await controller.open(VOL_REF, { initialSliceIndex: 5, hydrateMpr: false })

    // Jump to unhydrated slice 9, then jump back to already-hydrated slice 5 before 9 completes
    const p9 = controller.setSlice("axial", 9)
    await Promise.resolve()
    await controller.setSlice("axial", 5)
    releaseSlice9()
    await Promise.allSettled([p9])

    const snap = controller.snapshot()
    expect(snap.crosshair?.voxelXYZ[2]).toBe(5)
    expect(snap.telemetry.fetchMetrics.finalDisplayedSlice).toBe(5)
    expect(snap.telemetry.fetchMetrics.abortedCount).toBeGreaterThanOrEqual(1)

    controller.dispose()
    container.remove()
  })

  it("invalidates cached overlay mask immediately when hydrateMpr=false segmentation slice finishes after an in-flight render", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const canvasLastImageData = new WeakMap<HTMLCanvasElement, Uint8ClampedArray>()
    const overlayLastDrawnSource = new WeakMap<HTMLCanvasElement, HTMLCanvasElement>()
    const origGetContext = HTMLCanvasElement.prototype.getContext

    HTMLCanvasElement.prototype.getContext = function patchedGetContext(
      this: HTMLCanvasElement,
      contextId: string,
    ): unknown {
      if (contextId !== "2d") {
        return null
      }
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
        fillText() {},
        createImageData(w: number, h: number) {
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
        },
        putImageData(imgData: { data: Uint8ClampedArray }) {
          canvasLastImageData.set(canvas, new Uint8ClampedArray(imgData.data))
        },
        drawImage(source: HTMLCanvasElement) {
          if (source && canvas.dataset?.testid?.includes("overlay")) {
            overlayLastDrawnSource.set(canvas, source)
          }
        },
      }
    } as typeof HTMLCanvasElement.prototype.getContext

    const countNonZeroAlphaPixels = (rgba: Uint8ClampedArray | undefined): number => {
      if (!rgba) return 0
      let count = 0
      for (let i = 3; i < rgba.length; i += 4) {
        if (rgba[i]! > 0) count += 1
      }
      return count
    }

    try {
      let releaseMaskSlice!: () => void
      const maskGate = new Promise<void>((resolve) => {
        releaseMaskSlice = resolve
      })
      let maskRequestsStarted = 0
      const base = createSyntheticFixture()
      const dataSource: ViewerDataSource = {
        ...base.dataSource,
        async readSegmentMaskSlice(segRef, segmentId, z, opts) {
          maskRequestsStarted += 1
          await maskGate
          return base.dataSource.readSegmentMaskSlice!(segRef, segmentId, z, opts)
        },
      }

      const controller = mountViewer({
        container,
        dataSource,
        autoHydrateMpr: false,
        prefetchRadius: 0,
      })

      await controller.open(VOL_REF, {
        initialSliceIndex: 5,
        hydrateMpr: false,
        segmentation: SEG_REF,
      })

      // Wait until getSegmentationMetadata has run and readSegmentMaskSlice is in flight
      for (let i = 0; i < 10 && maskRequestsStarted === 0; i += 1) {
        await Promise.resolve()
      }
      expect(maskRequestsStarted).toBeGreaterThanOrEqual(1)

      // Trigger an in-flight render (e.g. window/level adjustment) before mask slices resolve.
      // This primes the axial overlay maskCanvas cache with empty pixels.
      controller.setWindowLevel(350, 50)

      const axialOverlay = container.querySelector(
        '[data-testid="ms-viewer-overlay-axial"]',
      ) as HTMLCanvasElement | null
      expect(axialOverlay).not.toBeNull()
      const maskCanvasBefore = axialOverlay
        ? overlayLastDrawnSource.get(axialOverlay)
        : undefined
      expect(
        countNonZeroAlphaPixels(
          maskCanvasBefore ? canvasLastImageData.get(maskCanvasBefore) : undefined,
        ),
      ).toBe(0)

      // Now let readSegmentMaskSlice resolve and wait for loadSegmentationMetadataAndSlice to finish
      releaseMaskSlice()
      await new Promise((resolve) => setTimeout(resolve, 20))

      const maskCanvasAfter = axialOverlay
        ? overlayLastDrawnSource.get(axialOverlay)
        : undefined
      const nonZeroOverlayPixelsAfterLoad = countNonZeroAlphaPixels(
        maskCanvasAfter ? canvasLastImageData.get(maskCanvasAfter) : undefined,
      )
      // On synthetic slice z=5, Liver covers [2..13]x[2..11] = 12*10 = 120 pixels (Tumor is inside Liver)
      expect(nonZeroOverlayPixelsAfterLoad).toBe(120)

      controller.dispose()
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
      container.remove()
    }
  })
})
