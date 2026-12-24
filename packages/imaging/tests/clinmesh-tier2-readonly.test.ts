// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import {
  containsLocalFilesystemPath,
  containsNestedLocalFilesystemPath,
  type ArtifactRef,
  type RegularGrid,
} from "@medical-spatial/contracts"
import {
  CLINMESH_CHEST_WINDOW_PRESETS,
  ClinMeshReadOnlyError,
  ViewerCapabilityError,
  createClinMeshTier2Viewer,
  getGlobalCornerstoneAnnotationCount,
  getGlobalCornerstoneToolGroupCount,
  type ClinMeshFrameShownEvent,
  type ClinMeshFrameStackInput,
  type ClinMeshIsolatedLateEvent,
  type ViewerAxialSliceData,
  type ViewerDataSource,
} from "../src/index.js"

interface Deferred<T = void> {
  readonly promise: Promise<T>
  readonly resolve: (value: T | PromiseLike<T>) => void
  readonly reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeChestCtGrid(frameId: string, dims: [number, number, number] = [16, 16, 12]): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId,
      dicomFrameOfReferenceUID: `1.2.826.0.1.3680043.${frameId}`,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: dims,
    voxelToWorld: [
      0.7, 0, 0, -180,
      0, 0.7, 0, -160,
      0, 0, 1.5, -260,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function createChestCtSource(opts: {
  readonly volumeRef: ArtifactRef
  readonly name?: string
  readonly dims?: [number, number, number]
  readonly noduleHu?: number
  readonly lungHu?: number
  readonly sliceSignals?: Map<number, AbortSignal>
  readonly delayBySlice?: ReadonlyMap<number, Promise<void>>
  readonly ignoreAbortSlices?: ReadonlySet<number>
  readonly failSlice?: number
  readonly failSliceAfterDelay?: { readonly z: number; readonly delay: Promise<void>; readonly message: string }
  readonly frameQuality?: "verified-lossless" | "lossy-placeholder" | "incomplete-frames" | "stale-mapping"
  readonly qualityReason?: string
  readonly onSliceReadStart?: (z: number, signal?: AbortSignal) => void
}) {
  const [nx, ny, nz] = opts.dims ?? [16, 16, 12]
  const grid = makeChestCtGrid(opts.volumeRef.id, [nx, ny, nz])
  const lungHu = opts.lungHu ?? -700
  const noduleHu = opts.noduleHu ?? -120
  const slicePixels = nx * ny

  const buildSlice = (z: number): ViewerAxialSliceData => {
    const rawValues = new Int16Array(slicePixels)
    const cx = Math.floor(nx / 2)
    const cy = Math.floor(ny / 2)
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        let hu = -1000
        const dx = x - cx
        const dy = y - cy
        const r2 = dx * dx + dy * dy
        if (r2 <= 25) {
          hu = lungHu + z
        }
        if (r2 <= 4) {
          hu = noduleHu
        }
        rawValues[y * nx + x] = hu + 1024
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
      ...(opts.frameQuality ? { frameQuality: opts.frameQuality } : {}),
    }
  }

  const fetchedSlices: number[] = []

  const dataSource: ViewerDataSource = {
    id: `chest-ct-${opts.volumeRef.id}`,
    permissions: ["workspace.read", "project.read", "artifact.read", "asset.read"],
    async getVolumeMetadata(_vol, reqOpts) {
      if (reqOpts?.signal?.aborted) {
        const e = new Error("Aborted")
        e.name = "AbortError"
        throw e
      }
      return {
        volumeRef: opts.volumeRef,
        name: opts.name ?? `Chest CT ${opts.volumeRef.id}`,
        grid,
        geometryCapability: "3d-regular-grid",
        ...(opts.frameQuality ? { frameQuality: opts.frameQuality } : {}),
        ...(opts.qualityReason ? { qualityReason: opts.qualityReason } : {}),
        defaultRescaleSlope: 1,
        defaultRescaleIntercept: -1024,
        initialCrosshairVoxel: [Math.floor(nx / 2), Math.floor(ny / 2), Math.floor(nz / 2)],
      }
    },
    async readAxialSlice(_vol, z, reqOpts) {
      fetchedSlices.push(z)
      if (reqOpts?.signal && opts.sliceSignals) {
        opts.sliceSignals.set(z, reqOpts.signal)
      }
      opts.onSliceReadStart?.(z, reqOpts?.signal)

      if (opts.failSliceAfterDelay && opts.failSliceAfterDelay.z === z) {
        await opts.failSliceAfterDelay.delay
        throw new Error(opts.failSliceAfterDelay.message)
      }

      const delay = opts.delayBySlice?.get(z)
      const ignoreAbort = opts.ignoreAbortSlices?.has(z) ?? false
      if (delay) {
        if (ignoreAbort) {
          await delay
          return buildSlice(z)
        }
        await new Promise<void>((resolve, reject) => {
          if (reqOpts?.signal?.aborted) {
            const e = new Error("Aborted")
            e.name = "AbortError"
            reject(e)
            return
          }
          const onAbort = () => {
            const e = new Error("Aborted")
            e.name = "AbortError"
            reject(e)
          }
          reqOpts?.signal?.addEventListener("abort", onAbort, { once: true })
          delay.then(() => {
            reqOpts?.signal?.removeEventListener("abort", onAbort)
            resolve()
          })
        })
      }

      if (reqOpts?.signal?.aborted && !ignoreAbort) {
        const e = new Error("Aborted")
        e.name = "AbortError"
        throw e
      }
      if (opts.failSlice === z) {
        throw new Error(`Upstream chest slice read failed at C:\\private\\patient\\slice_${z}.dcm`)
      }
      return buildSlice(z)
    },
  }

  return { dataSource, grid, fetchedSlices }
}

function createTwoDChestFrameStack(opts?: {
  readonly studyId?: string
  readonly width?: number
  readonly height?: number
  readonly frameCount?: number
}): ClinMeshFrameStackInput {
  const width = opts?.width ?? 16
  const height = opts?.height ?? 16
  const frameCount = opts?.frameCount ?? 10
  return {
    studyId: opts?.studyId ?? "study-2d-frame-stack",
    name: "ClinMesh Chest 2D Frame Stack (No 3D Grid)",
    width,
    height,
    frameCount,
    dtype: "int16",
    grid: null,
    has3DGeometry: false,
    missingGeometryFields: [
      "voxelToWorld",
      "pixelSpacing",
      "dicomFrameOfReferenceUID",
    ],
    defaultRescaleSlope: 1,
    defaultRescaleIntercept: -1024,
    initialSliceIndex: 4,
    async readFrame(sliceIndex, reqOpts) {
      if (reqOpts?.signal?.aborted) {
        const e = new Error("Aborted")
        e.name = "AbortError"
        throw e
      }
      const rawValues = new Int16Array(width * height)
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const isCenter = Math.abs(x - width / 2) <= 2 && Math.abs(y - height / 2) <= 2
          rawValues[y * width + x] = (isCenter ? -600 + sliceIndex * 10 : -950) + 1024
        }
      }
      return {
        sliceIndex,
        width,
        height,
        dtype: "int16",
        rawValues,
        rescaleSlope: 1,
        rescaleIntercept: -1024,
        byteLength: width * height * 2,
        httpStatus: 200,
      }
    },
  }
}

describe("@medical-spatial/imaging ClinMesh Tier-2 Chest CT Read-Only Adapter (D2)", () => {
  it("applies default Lung window W1500 / L-600, bounded-lazy-mpr backing, chest presets, and enforces READ_ONLY_MODE on mutating operations", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volRef: ArtifactRef = { id: "vol-chest-lung", revision: 1 }
    const fixture = createChestCtSource({ volumeRef: volRef, noduleHu: -120 })
    const frameShownEvents: ClinMeshFrameShownEvent[] = []

    const adapter = createClinMeshTier2Viewer({
      container,
      onFrameShown: (ev) => frameShownEvents.push(ev),
    })

    const snap = await adapter.openEncounter({
      encounterId: "enc-chest-01",
      authorizationEpoch: 1,
      studyId: "study-chest-01",
      volumeRef: volRef,
      dataSource: fixture.dataSource,
    })

    expect(adapter.readOnly).toBe(true)
    expect(snap.readOnly).toBe(true)
    expect(snap.status).toBe("ready")
    expect(snap.windowLevel).toEqual({
      presetId: "lung",
      width: 1500,
      level: -600,
    })
    expect(CLINMESH_CHEST_WINDOW_PRESETS.lung).toMatchObject({ width: 1500, level: -600 })
    expect(CLINMESH_CHEST_WINDOW_PRESETS.mediastinum).toMatchObject({ width: 350, level: 40 })
    expect(CLINMESH_CHEST_WINDOW_PRESETS.bone).toMatchObject({ width: 2000, level: 400 })

    // Bounded-lazy-mpr preserves lightweight bounded CPU memory and zero GPU texture waste on 2D chest CT scrolling
    expect(snap.telemetry.volumeBackingMode).toBe("bounded-lazy-mpr")
    expect(snap.telemetry.volumeBackingStage).toBe("axial-bounded")
    expect(snap.telemetry.sharedVolumeBytes).toBe(0)
    expect(snap.telemetry.gpuTextureBytes).toBe(0)
    expect(snap.capabilities.canEdit).toBe(false)

    // Presentation-only chest presets update W/L cleanly without refiring onFrameShown
    const lungPixel = adapter.getCanvasPixelRgba("axial", 8, 8)
    expect(lungPixel).not.toBeNull()

    adapter.applyWindowPreset("mediastinum")
    const medSnap = adapter.getSnapshot()
    expect(medSnap.windowLevel).toEqual({ presetId: "mediastinum", width: 350, level: 40 })
    const medPixel = adapter.getCanvasPixelRgba("axial", 8, 8)
    expect(medPixel).not.toEqual(lungPixel)

    adapter.applyWindowPreset("bone")
    expect(adapter.getSnapshot().windowLevel).toEqual({ presetId: "bone", width: 2000, level: 400 })

    adapter.applyWindowPreset("lung")
    expect(adapter.getSnapshot().windowLevel).toEqual({ presetId: "lung", width: 1500, level: -600 })
    expect(frameShownEvents).toHaveLength(1)

    // Strict read-only mutation refusal with structured READ_ONLY_MODE error
    const mutatingAttempts: Array<() => unknown> = [
      () => adapter.editMask({ segmentId: "seg-1", sliceIndex: 6 }),
      () => adapter.mutateMask({ segmentId: "seg-1" }),
      () => adapter.createDraft({ base: volRef }),
      () => adapter.persistMeasurement({ pointALps: [0, 0, 0], pointBLps: [5, 0, 0] }),
      () => adapter.saveScene({ name: "forbidden" }),
      () => adapter.assertWritable("custom.write"),
    ]
    for (const attempt of mutatingAttempts) {
      let caught: unknown = null
      try {
        attempt()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ClinMeshReadOnlyError)
      expect((caught as ClinMeshReadOnlyError).code).toBe("READ_ONLY_MODE")
    }
    expect(adapter.tryQuantitativeAction("edit")).toMatchObject({
      ok: false,
      code: "READ_ONLY_MODE",
    })

    adapter.dispose()
    container.remove()
  })

  it("auto-degrades frame-stack without 3D RegularGrid into 2d-only mode with 2D-T/B/L/R labels and blocks MPR/3D ops with MISSING_3D_GEOMETRY", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const frameStack = createTwoDChestFrameStack({ studyId: "study-chest-2d-stack" })
    const frameShownEvents: ClinMeshFrameShownEvent[] = []
    const adapter = createClinMeshTier2Viewer({
      container,
      onFrameShown: (ev) => frameShownEvents.push(ev),
    })

    const snap = await adapter.openEncounter({
      encounterId: "enc-2d-01",
      authorizationEpoch: "epoch-2d-1",
      studyId: frameStack.studyId,
      frameStack,
    })

    expect(snap.status).toBe("ready")
    expect(snap.geometryMode).toBe("2d-only")
    expect(snap.is2DOnly).toBe(true)
    expect(snap.windowLevel).toEqual({ presetId: "lung", width: 1500, level: -600 })

    // Strict 2D-T / 2D-B / 2D-L / 2D-R orientation labels — NEVER synthetic A/P/L/R/S/I!
    expect(snap.orientationLabels).toEqual({
      top: "2D-T",
      bottom: "2D-B",
      left: "2D-L",
      right: "2D-R",
    })
    const labelValues = Object.values(snap.orientationLabels)
    for (const forbidden of ["A", "P", "L", "R", "S", "I"]) {
      expect(labelValues).not.toContain(forbidden)
    }

    expect(snap.capabilities.canView2D).toBe(true)
    expect(snap.capabilities.canViewMpr3D).toBe(false)
    expect(snap.capabilities.canMeasure3D).toBe(false)
    expect(snap.capabilities.canObserveQuantitative).toBe(false)
    expect(snap.capabilities.blockReasonCode).toBe("MISSING_3D_GEOMETRY")

    // Block MPR plane switches (coronal / sagittal), layout 3-plane, 3D hydration, and 3D distance/quant fail-closed
    await expect(adapter.setPlane("coronal")).rejects.toMatchObject({
      name: "ViewerCapabilityError",
      code: "MISSING_3D_GEOMETRY",
    })
    await expect(adapter.setPlane("sagittal")).rejects.toMatchObject({
      name: "ViewerCapabilityError",
      code: "MISSING_3D_GEOMETRY",
    })
    await expect(adapter.setSlice("coronal", 2)).rejects.toMatchObject({
      name: "ViewerCapabilityError",
      code: "MISSING_3D_GEOMETRY",
    })
    await expect(adapter.setSlice("sagittal", 2)).rejects.toMatchObject({
      name: "ViewerCapabilityError",
      code: "MISSING_3D_GEOMETRY",
    })
    expect(() => adapter.setLayout("mpr-3plane")).toThrow(ViewerCapabilityError)
    try {
      adapter.setLayout("mpr-3plane")
    } catch (err) {
      expect((err as ViewerCapabilityError).code).toBe("MISSING_3D_GEOMETRY")
    }
    await expect(adapter.hydrateMpr()).rejects.toMatchObject({
      name: "ViewerCapabilityError",
      code: "MISSING_3D_GEOMETRY",
    })
    expect(() => adapter.measureDistance3D([0, 0, 0], [5, 0, 0])).toThrow(ViewerCapabilityError)
    try {
      adapter.measureDistance3D([0, 0, 0], [5, 0, 0])
    } catch (err) {
      expect((err as ViewerCapabilityError).code).toBe("MISSING_3D_GEOMETRY")
    }
    expect(() => adapter.setInteractionMode("length")).toThrow(ViewerCapabilityError)
    expect(adapter.tryQuantitativeAction("measure-3d")).toMatchObject({
      ok: false,
      code: "MISSING_3D_GEOMETRY",
    })

    // 2D axial scrolling & W/L still work cleanly without refiring onFrameShown
    await adapter.setAxialSlice(6)
    expect(adapter.getSnapshot().sliceIndex).toBe(6)
    expect(frameShownEvents).toHaveLength(1)
    expect(frameShownEvents[0]?.orientationLabels).toEqual({
      top: "2D-T",
      bottom: "2D-B",
      left: "2D-L",
      right: "2D-R",
    })

    // Explicit has3DGeometry: false override on a 3D dataSource also auto-degrades to 2d-only
    const vol3D: ArtifactRef = { id: "vol-coerced-2d", revision: 1 }
    const fixture3D = createChestCtSource({ volumeRef: vol3D })
    const coercedSnap = await adapter.switchEncounter({
      encounterId: "enc-2d-override",
      authorizationEpoch: "epoch-2d-2",
      studyId: "study-coerced-2d",
      volumeRef: vol3D,
      dataSource: fixture3D.dataSource,
      has3DGeometry: false,
    })
    expect(coercedSnap.geometryMode).toBe("2d-only")
    expect(coercedSnap.orientationLabels).toEqual({
      top: "2D-T",
      bottom: "2D-B",
      left: "2D-L",
      right: "2D-R",
    })
    await expect(adapter.setPlane("coronal")).rejects.toMatchObject({
      code: "MISSING_3D_GEOMETRY",
    })

    adapter.dispose()
    container.remove()
  })

  it("gates onFrameShown strictly: 0 while pending/error/aborted/placeholder, strictly 1 after calibrated paint, stays 1 across 5+ scrolls and W/L changes", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const frameShownEvents: ClinMeshFrameShownEvent[] = []
    const reportedErrors: Array<{ code: string; message: string }> = []
    const adapter = createClinMeshTier2Viewer({
      container,
      onFrameShown: (ev) => frameShownEvents.push(ev),
      onError: (err) => reportedErrors.push({ code: err.code, message: err.message }),
    })

    // Case 1: Pending load -> 0 fires until resolved, aborted before paint -> stays 0
    const pendingGate = createDeferred<void>()
    const sliceStarted = createDeferred<void>()
    const volPending: ArtifactRef = { id: "vol-pending", revision: 1 }
    const pendingFixture = createChestCtSource({
      volumeRef: volPending,
      delayBySlice: new Map([[6, pendingGate.promise]]),
      onSliceReadStart: (z) => {
        if (z === 6) sliceStarted.resolve()
      },
    })

    const openPending = adapter.openEncounter({
      encounterId: "enc-pending",
      authorizationEpoch: 1,
      studyId: "study-pending",
      volumeRef: volPending,
      dataSource: pendingFixture.dataSource,
    })
    openPending.catch(() => {})
    await sliceStarted.promise
    expect(frameShownEvents).toHaveLength(0)

    // Abort before paint via revokeEpoch -> still 0 fires
    adapter.revokeEpoch("aborted-before-paint")
    await expect(openPending).rejects.toThrow()
    expect(frameShownEvents).toHaveLength(0)

    // Case 2: Fetch failure -> 0 fires and error message strips local filesystem paths
    const volFail: ArtifactRef = { id: "vol-fail", revision: 1 }
    const failFixture = createChestCtSource({
      volumeRef: volFail,
      failSlice: 6,
    })
    await expect(
      adapter.openEncounter({
        encounterId: "enc-fail",
        authorizationEpoch: 2,
        studyId: "study-fail",
        volumeRef: volFail,
        dataSource: failFixture.dataSource,
      }),
    ).rejects.toThrow()
    expect(frameShownEvents).toHaveLength(0)
    const errSnap = adapter.getSnapshot()
    expect(errSnap.lastError).not.toBeNull()
    expect(containsLocalFilesystemPath(errSnap.lastError!.message)).toBe(false)
    expect(reportedErrors).toHaveLength(1)
    expect(containsLocalFilesystemPath(reportedErrors[0]!.message)).toBe(false)

    // Case 3: Lossy placeholder frame -> 0 fires (must only fire for calibrated non-placeholder pixels)
    const volPlaceholder: ArtifactRef = { id: "vol-placeholder", revision: 1 }
    const placeholderFixture = createChestCtSource({
      volumeRef: volPlaceholder,
      frameQuality: "lossy-placeholder",
    })
    await adapter.openEncounter({
      encounterId: "enc-placeholder",
      authorizationEpoch: 3,
      studyId: "study-placeholder",
      volumeRef: volPlaceholder,
      dataSource: placeholderFixture.dataSource,
    })
    expect(frameShownEvents).toHaveLength(0)

    // Case 4: Valid calibrated chest CT -> strictly 1 fire after paint, stays 1 across 5+ slice scrolls, W/L, zoom/pan
    const volCalibrated: ArtifactRef = { id: "vol-calibrated", revision: 1 }
    const calibratedFixture = createChestCtSource({
      volumeRef: volCalibrated,
      dims: [16, 16, 12],
      noduleHu: -180,
    })
    const readySnap = await adapter.openEncounter({
      encounterId: "enc-cal",
      authorizationEpoch: 4,
      studyId: "study-cal",
      volumeRef: volCalibrated,
      dataSource: calibratedFixture.dataSource,
    })
    expect(readySnap.frameShownCount).toBe(1)
    expect(readySnap.frameShownForActiveTuple).toBe(true)
    expect(frameShownEvents).toHaveLength(1)
    expect(frameShownEvents[0]).toMatchObject({
      encounterId: "enc-cal",
      authorizationEpoch: 4,
      studyId: "study-cal",
      calibrated: true,
      sliceIndex: 6,
      windowLevel: { presetId: "lung", width: 1500, level: -600 },
    })
    expect(adapter.getCanvasPixelRgba("axial", 8, 8)).not.toBeNull()

    // Scroll 6 distinct slices + W/L changes + zoom/pan -> onFrameShown stays strictly 1
    for (const targetZ of [1, 2, 4, 7, 9, 10]) {
      await adapter.setAxialSlice(targetZ)
    }
    adapter.applyWindowPreset("mediastinum")
    adapter.applyWindowPreset("bone")
    adapter.setWindowLevel(1200, -500)
    adapter.setZoom(1.8)
    adapter.setPan(12, -8)
    adapter.resetView()

    expect(frameShownEvents).toHaveLength(1)
    expect(adapter.getSnapshot().frameShownCount).toBe(1)

    adapter.dispose()
    container.remove()
  })

  it("synchronously aborts superseded encounter/epoch fetches, isolates late responses into sanitized isolatedLateEvents, and never contaminates active canvas", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volA: ArtifactRef = { id: "vol-enc-a", revision: 1 }
    const volB: ArtifactRef = { id: "vol-enc-b", revision: 1 }
    const volC: ArtifactRef = { id: "vol-enc-b-epoch3", revision: 1 }

    const sliceADeferred = createDeferred<void>()
    const sliceAStarted = createDeferred<void>()
    const signalsA = new Map<number, AbortSignal>()
    const fixtureA = createChestCtSource({
      volumeRef: volA,
      noduleHu: 600, // bright bone-like value to make any bleed obvious
      sliceSignals: signalsA,
      delayBySlice: new Map([[6, sliceADeferred.promise]]),
      ignoreAbortSlices: new Set([6]), // simulates an upstream request that resolves late after abort
      onSliceReadStart: (z) => {
        if (z === 6) sliceAStarted.resolve()
      },
    })

    const fixtureB = createChestCtSource({
      volumeRef: volB,
      noduleHu: -500,
    })

    const frameShownEvents: ClinMeshFrameShownEvent[] = []
    const lateEvents: ClinMeshIsolatedLateEvent[] = []
    const adapter = createClinMeshTier2Viewer({
      container,
      onFrameShown: (ev) => frameShownEvents.push(ev),
      onIsolatedLateEvent: (ev) => lateEvents.push(ev),
    })

    // Start Encounter A (Epoch 1)
    const openA = adapter.openEncounter({
      encounterId: "enc-a",
      authorizationEpoch: 1,
      studyId: "study-a",
      volumeRef: volA,
      dataSource: fixtureA.dataSource,
    })
    openA.catch(() => {})

    await sliceAStarted.promise
    const signalA = signalsA.get(6)
    expect(signalA).toBeDefined()
    expect(signalA!.aborted).toBe(false)

    // Switch to Encounter B (Epoch 2) — MUST synchronously abort Encounter A's in-flight AbortSignal!
    const switchBPromise = adapter.switchEncounter({
      encounterId: "enc-b",
      authorizationEpoch: 2,
      studyId: "study-b",
      volumeRef: volB,
      dataSource: fixtureB.dataSource,
    })
    expect(signalA!.aborted).toBe(true)

    const snapB = await switchBPromise
    expect(snapB.encounterId).toBe("enc-b")
    expect(snapB.authorizationEpoch).toBe(2)
    expect(snapB.studyId).toBe("study-b")
    expect(snapB.crosshair?.hu).toBe(-500)
    expect(frameShownEvents).toHaveLength(1)
    expect(frameShownEvents[0]).toMatchObject({
      encounterId: "enc-b",
      authorizationEpoch: 2,
      studyId: "study-b",
    })
    const pixelBBeforeLate = adapter.getCanvasPixelRgba("axial", 8, 8)
    expect(pixelBBeforeLate).not.toBeNull()

    // Force Encounter A's late response to resolve AFTER Encounter B has painted
    sliceADeferred.resolve()
    await new Promise((r) => setTimeout(r, 25))

    const snapAfterLate = adapter.getSnapshot()
    expect(snapAfterLate.encounterId).toBe("enc-b")
    expect(snapAfterLate.authorizationEpoch).toBe(2)
    expect(snapAfterLate.crosshair?.hu).toBe(-500)
    expect(adapter.getCanvasPixelRgba("axial", 8, 8)).toEqual(pixelBBeforeLate)

    // Encounter A NEVER triggered onFrameShown; late response is recorded in sanitized isolatedLateEvents
    expect(frameShownEvents).toHaveLength(1)
    expect(lateEvents.length).toBeGreaterThanOrEqual(1)
    expect(snapAfterLate.isolatedLateEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          encounterId: "enc-a",
          authorizationEpoch: 1,
          studyId: "study-a",
          sliceIndex: 6,
          reason: "stale-encounter",
        }),
      ]),
    )
    expect(containsNestedLocalFilesystemPath(snapAfterLate.isolatedLateEvents)).toBe(false)
    for (const evt of snapAfterLate.isolatedLateEvents) {
      expect(Number.isNaN(Date.parse(evt.timestampIso))).toBe(false)
    }

    // Same-encounter stale-epoch switch (enc-b Epoch 2 -> enc-b Epoch 3) records "stale-epoch"
    const lateEpoch2Deferred = createDeferred<void>()
    const epoch2ScrollStarted = createDeferred<void>()
    const signalsEpoch2 = new Map<number, AbortSignal>()
    const fixtureBEpoch2 = createChestCtSource({
      volumeRef: volB,
      noduleHu: -420,
      sliceSignals: signalsEpoch2,
      delayBySlice: new Map([[9, lateEpoch2Deferred.promise]]),
      ignoreAbortSlices: new Set([9]),
      onSliceReadStart: (z) => {
        if (z === 9) epoch2ScrollStarted.resolve()
      },
    })
    await adapter.switchEncounter({
      encounterId: "enc-same",
      authorizationEpoch: 10,
      studyId: "study-same",
      volumeRef: volB,
      dataSource: fixtureBEpoch2.dataSource,
    })
    const scrollP = adapter.setAxialSlice(9)
    scrollP.catch(() => {})
    await epoch2ScrollStarted.promise
    expect(signalsEpoch2.get(9)?.aborted).toBe(false)

    const fixtureEpoch3 = createChestCtSource({ volumeRef: volC, noduleHu: -300 })
    const switchEpoch3 = adapter.switchEncounter({
      encounterId: "enc-same",
      authorizationEpoch: 11,
      studyId: "study-same",
      volumeRef: volC,
      dataSource: fixtureEpoch3.dataSource,
    })
    expect(signalsEpoch2.get(9)?.aborted).toBe(true)
    await switchEpoch3

    lateEpoch2Deferred.resolve()
    await new Promise((r) => setTimeout(r, 25))

    expect(adapter.getSnapshot().isolatedLateEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          encounterId: "enc-same",
          authorizationEpoch: 10,
          studyId: "study-same",
          sliceIndex: 9,
          reason: "stale-epoch",
        }),
      ]),
    )

    // Late non-abort error from a superseded encounter is also isolated without contaminating active lastError
    const lateErrDeferred = createDeferred<void>()
    const lateErrStarted = createDeferred<void>()
    const volErrLate: ArtifactRef = { id: "vol-late-err", revision: 1 }
    const lateErrFixture = createChestCtSource({
      volumeRef: volErrLate,
      failSliceAfterDelay: {
        z: 6,
        delay: lateErrDeferred.promise,
        message: "Late upstream 500 at C:\\Users\\secret\\study.dcm",
      },
      onSliceReadStart: (z) => {
        if (z === 6) lateErrStarted.resolve()
      },
    })
    const openLateErr = adapter.switchEncounter({
      encounterId: "enc-late-err",
      authorizationEpoch: 20,
      studyId: "study-late-err",
      volumeRef: volErrLate,
      dataSource: lateErrFixture.dataSource,
    })
    openLateErr.catch(() => {})
    await lateErrStarted.promise

    await adapter.switchEncounter({
      encounterId: "enc-clean-after-err",
      authorizationEpoch: 21,
      studyId: "study-clean",
      volumeRef: volC,
      dataSource: fixtureEpoch3.dataSource,
    })
    lateErrDeferred.resolve()
    await new Promise((r) => setTimeout(r, 25))

    const cleanSnap = adapter.getSnapshot()
    expect(cleanSnap.encounterId).toBe("enc-clean-after-err")
    expect(cleanSnap.lastError).toBeNull()
    expect(cleanSnap.isolatedLateEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          encounterId: "enc-late-err",
          authorizationEpoch: 20,
          studyId: "study-late-err",
          sliceIndex: 6,
          reason: "stale-encounter",
        }),
      ]),
    )
    expect(containsNestedLocalFilesystemPath(cleanSnap.isolatedLateEvents)).toBe(false)

    adapter.dispose()
    container.remove()
  })

  it("blanks pixels & isolates late responses on revokeEpoch(), and drops all telemetry counters to 0 on dispose()", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volRef: ArtifactRef = { id: "vol-revoke", revision: 1 }
    const lateScrollDeferred = createDeferred<void>()
    const scrollStarted = createDeferred<void>()
    const signals = new Map<number, AbortSignal>()
    const fixture = createChestCtSource({
      volumeRef: volRef,
      noduleHu: -250,
      sliceSignals: signals,
      delayBySlice: new Map([[8, lateScrollDeferred.promise]]),
      ignoreAbortSlices: new Set([8]),
      onSliceReadStart: (z) => {
        if (z === 8) scrollStarted.resolve()
      },
    })

    const frameShownEvents: ClinMeshFrameShownEvent[] = []
    const adapter = createClinMeshTier2Viewer({
      container,
      onFrameShown: (ev) => frameShownEvents.push(ev),
    })
    const unsub = adapter.subscribe(() => {})

    await adapter.openEncounter({
      encounterId: "enc-revoke",
      authorizationEpoch: "ep-7",
      studyId: "study-revoke",
      volumeRef: volRef,
      dataSource: fixture.dataSource,
    })
    expect(adapter.getCanvasPixelRgba("axial", 8, 8)).not.toBeNull()
    expect(frameShownEvents).toHaveLength(1)

    // Kick off a slow scroll then revoke the epoch
    const slowScroll = adapter.setAxialSlice(8)
    slowScroll.catch(() => {})
    await scrollStarted.promise

    const revokedSnap = adapter.revokeEpoch("Session revoked from C:\\Users\\clinician\\secret.log")
    expect(signals.get(8)?.aborted).toBe(true)
    expect(revokedSnap.status).toBe("revoked")
    expect(revokedSnap.revoked).toBe(true)
    expect(revokedSnap.revocationReason).not.toBeNull()
    expect(containsLocalFilesystemPath(revokedSnap.revocationReason!)).toBe(false)
    expect(adapter.getCanvasPixelRgba("axial", 8, 8)).toBeNull()
    expect(revokedSnap.telemetry.cachedBytes).toBe(0)

    // Late response after revoke is isolated with reason "revoked" and never repaints
    lateScrollDeferred.resolve()
    await new Promise((r) => setTimeout(r, 25))
    expect(adapter.getCanvasPixelRgba("axial", 8, 8)).toBeNull()
    expect(frameShownEvents).toHaveLength(1)
    expect(adapter.getSnapshot().isolatedLateEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          encounterId: "enc-revoke",
          authorizationEpoch: "ep-7",
          studyId: "study-revoke",
          sliceIndex: 8,
          reason: "revoked",
        }),
      ]),
    )

    // Deterministic teardown via dispose() drops listeners, annotations, toolGroups, and cached bytes to 0
    // Also verify a pending fetch resolving AFTER dispose() is isolated with reason "disposed"
    const postDisposeDeferred = createDeferred<void>()
    const postDisposeStarted = createDeferred<void>()
    const volDispose: ArtifactRef = { id: "vol-post-dispose", revision: 1 }
    const postDisposeFixture = createChestCtSource({
      volumeRef: volDispose,
      delayBySlice: new Map([[6, postDisposeDeferred.promise]]),
      ignoreAbortSlices: new Set([6]),
      onSliceReadStart: (z) => {
        if (z === 6) postDisposeStarted.resolve()
      },
    })
    const openBeforeDispose = adapter.openEncounter({
      encounterId: "enc-dispose",
      authorizationEpoch: "ep-8",
      studyId: "study-dispose",
      volumeRef: volDispose,
      dataSource: postDisposeFixture.dataSource,
    })
    openBeforeDispose.catch(() => {})
    await postDisposeStarted.promise

    adapter.dispose()
    unsub()

    postDisposeDeferred.resolve()
    await new Promise((r) => setTimeout(r, 25))

    const disposedSnap = adapter.getSnapshot()
    expect(disposedSnap.disposed).toBe(true)
    expect(disposedSnap.status).toBe("disposed")
    expect(disposedSnap.isolatedLateEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          encounterId: "enc-dispose",
          authorizationEpoch: "ep-8",
          studyId: "study-dispose",
          sliceIndex: 6,
          reason: "disposed",
        }),
      ]),
    )
    expect(disposedSnap.telemetry.activeListenerCount).toBe(0)
    expect(disposedSnap.telemetry.activeToolAnnotationCount).toBe(0)
    expect(disposedSnap.telemetry.activeToolGroupCount).toBe(0)
    expect(disposedSnap.telemetry.cachedBytes).toBe(0)
    expect(disposedSnap.telemetry.cachedVolumeCount).toBe(0)
    expect(disposedSnap.telemetry.gpuTextureBytes).toBe(0)
    expect(getGlobalCornerstoneAnnotationCount()).toBe(0)
    expect(getGlobalCornerstoneToolGroupCount()).toBe(0)

    container.remove()
  })

  it("preserves active study on pre-aborted/invalid open, resets & isolates caller-signal abort, redacts paths, clears labels on revoke, enforces strict verified-lossless onFrameShown, and syncs interactive W/L drags", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volA: ArtifactRef = { id: "vol-reg-a", revision: 1 }
    const fixtureA = createChestCtSource({
      volumeRef: volA,
      name: "D:\\PHI\\hospital\\chest_a.nii.gz",
      noduleHu: -150,
    })

    const frameShownEvents: ClinMeshFrameShownEvent[] = []
    let statusDuringOnFrameShown: string | null = null
    const adapter = createClinMeshTier2Viewer({
      container,
      onFrameShown: (ev) => {
        frameShownEvents.push(ev)
        statusDuringOnFrameShown = adapter.getSnapshot().status
      },
    })

    // Idle state must NOT emit synthetic A/P/R/L orientation labels
    const idleLabels = Object.values(adapter.getSnapshot().orientationLabels)
    for (const synthetic of ["A", "P", "L", "R", "S", "I"]) {
      expect(idleLabels).not.toContain(synthetic)
    }

    // 1. Open Study A -> volumeName redacted, onFrameShown sees status === "ready"
    const snapA = await adapter.openEncounter({
      encounterId: "enc-reg-a",
      authorizationEpoch: 1,
      studyId: "study-reg-a",
      volumeRef: volA,
      dataSource: fixtureA.dataSource,
    })
    expect(statusDuringOnFrameShown).toBe("ready")
    expect(snapA.volumeName).not.toBeNull()
    expect(containsLocalFilesystemPath(snapA.volumeName!)).toBe(false)
    expect(frameShownEvents).toHaveLength(1)

    // 2. Pre-aborted params.signal or missing dataSource MUST NOT destroy active Study A
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      adapter.openEncounter({
        encounterId: "enc-preaborted",
        authorizationEpoch: 2,
        studyId: "study-preaborted",
        volumeRef: { id: "vol-preaborted", revision: 1 },
        dataSource: fixtureA.dataSource,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow()
    expect(adapter.getSnapshot().encounterId).toBe("enc-reg-a")
    expect(adapter.getSnapshot().status).toBe("ready")
    expect(adapter.getCanvasPixelRgba("axial", 8, 8)).not.toBeNull()

    await expect(
      adapter.openEncounter({
        encounterId: "enc-missing-src",
        authorizationEpoch: 3,
        studyId: "study-missing-src",
      }),
    ).rejects.toThrow()
    expect(adapter.getSnapshot().encounterId).toBe("enc-reg-a")
    expect(adapter.getSnapshot().status).toBe("ready")

    // 3. Interactive right-click W/L drag on viewport canvas stays synchronized with snapshot().windowLevel
    const axialHost = container.querySelector('[data-testid="ms-viewer-plane-axial"]') as HTMLElement
    expect(axialHost).not.toBeNull()
    axialHost.dispatchEvent(new MouseEvent("pointerdown", { button: 2, clientX: 100, clientY: 100, bubbles: true }))
    axialHost.dispatchEvent(new MouseEvent("pointermove", { button: 2, clientX: 150, clientY: 140, bubbles: true }))
    axialHost.dispatchEvent(new MouseEvent("pointerup", { button: 2, clientX: 150, clientY: 140, bubbles: true }))
    const draggedWl = adapter.getSnapshot().windowLevel
    expect(draggedWl.width).toBe(1600)
    expect(draggedWl.level).toBe(-560)
    expect(draggedWl.presetId).toBe("custom")

    // 4. stepSlice error containing a local filesystem path is sanitized
    const volStepFail: ArtifactRef = { id: "vol-step-fail", revision: 1 }
    const stepFailFixture = createChestCtSource({
      volumeRef: volStepFail,
      failSlice: 7,
    })
    await adapter.switchEncounter({
      encounterId: "enc-step-fail",
      authorizationEpoch: 4,
      studyId: "study-step-fail",
      volumeRef: volStepFail,
      dataSource: stepFailFixture.dataSource,
      initialSliceIndex: 6,
    })
    let stepErr: unknown = null
    try {
      await adapter.stepSlice(1)
    } catch (err) {
      stepErr = err
    }
    expect(stepErr).toBeInstanceOf(Error)
    expect(containsLocalFilesystemPath((stepErr as Error).message)).toBe(false)

    // 5. revokeEpoch clears orientationLabels (never leaks prior study's A/P/R/L)
    const revSnap = adapter.revokeEpoch("revoked-check")
    const revLabels = Object.values(revSnap.orientationLabels)
    for (const synthetic of ["A", "P", "L", "R", "S", "I"]) {
      expect(revLabels).not.toContain(synthetic)
    }

    // 6. incomplete-frames and stale-mapping block onFrameShown AND redact qualityReason paths
    for (const [idx, quality] of (["incomplete-frames", "stale-mapping"] as const).entries()) {
      const volQual: ArtifactRef = { id: `vol-qual-${idx}`, revision: 1 }
      const qualFixture = createChestCtSource({
        volumeRef: volQual,
        frameQuality: quality,
        qualityReason: `Quality degraded from /Users/alice/private/${quality}.dcm`,
      })
      const beforeCount = frameShownEvents.length
      const qSnap = await adapter.openEncounter({
        encounterId: `enc-qual-${idx}`,
        authorizationEpoch: 10 + idx,
        studyId: `study-qual-${idx}`,
        volumeRef: volQual,
        dataSource: qualFixture.dataSource,
      })
      expect(frameShownEvents).toHaveLength(beforeCount)
      expect(qSnap.capabilities.blockReasonMessage).not.toBeNull()
      expect(containsLocalFilesystemPath(qSnap.capabilities.blockReasonMessage!)).toBe(false)
      const quantRes = adapter.tryQuantitativeAction("measure-3d")
      expect(quantRes.ok).toBe(false)
      expect(containsLocalFilesystemPath(quantRes.message ?? "")).toBe(false)
    }

    // 7. Caller params.signal abort mid-open resets status to idle and isolates late responses
    const callerAbort = new AbortController()
    const lateCallerDeferred = createDeferred<void>()
    const lateCallerStarted = createDeferred<void>()
    const volCallerAbort: ArtifactRef = { id: "vol-caller-abort", revision: 1 }
    const callerAbortFixture = createChestCtSource({
      volumeRef: volCallerAbort,
      delayBySlice: new Map([[6, lateCallerDeferred.promise]]),
      ignoreAbortSlices: new Set([6]),
      onSliceReadStart: (z) => {
        if (z === 6) lateCallerStarted.resolve()
      },
    })
    const openCallerAbort = adapter.openEncounter({
      encounterId: "enc-caller-abort",
      authorizationEpoch: 30,
      studyId: "study-caller-abort",
      volumeRef: volCallerAbort,
      dataSource: callerAbortFixture.dataSource,
      signal: callerAbort.signal,
    })
    await lateCallerStarted.promise
    callerAbort.abort()
    await expect(openCallerAbort).rejects.toThrow()
    expect(adapter.getSnapshot().status).toBe("idle")
    expect(adapter.getCanvasPixelRgba("axial", 8, 8)).toBeNull()

    lateCallerDeferred.resolve()
    await new Promise((r) => setTimeout(r, 25))
    expect(adapter.getSnapshot().isolatedLateEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          encounterId: "enc-caller-abort",
          authorizationEpoch: 30,
          studyId: "study-caller-abort",
          sliceIndex: 6,
          reason: "stale-epoch",
        }),
      ]),
    )

    // 8. frameStack with omitted grid (grid === undefined) auto-degrades to 2d-only even while loading
    const stackLoadDeferred = createDeferred<void>()
    const stackLoadStarted = createDeferred<void>()
    const openUndefGrid = adapter.openEncounter({
      encounterId: "enc-undef-grid",
      authorizationEpoch: 40,
      studyId: "study-undef-grid",
      frameStack: {
        studyId: "study-undef-grid",
        width: 16,
        height: 16,
        frameCount: 4,
        // grid intentionally omitted (undefined)
        async readFrame(sliceIndex) {
          stackLoadStarted.resolve()
          await stackLoadDeferred.promise
          return {
            sliceIndex,
            width: 16,
            height: 16,
            dtype: "int16",
            rawValues: new Int16Array(16 * 16).fill(324),
            rescaleSlope: 1,
            rescaleIntercept: -1024,
            byteLength: 16 * 16 * 2,
            httpStatus: 200,
          }
        },
      },
    })
    await stackLoadStarted.promise
    expect(adapter.getSnapshot().is2DOnly).toBe(true)
    expect(adapter.getSnapshot().orientationLabels).toEqual({
      top: "2D-T",
      bottom: "2D-B",
      left: "2D-L",
      right: "2D-R",
    })
    stackLoadDeferred.resolve()
    const undefSnap = await openUndefGrid
    expect(undefSnap.geometryMode).toBe("2d-only")

    adapter.dispose()
    container.remove()
  })
})
