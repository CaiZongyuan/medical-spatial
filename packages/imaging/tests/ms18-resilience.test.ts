// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import type { ArtifactRef, RegularGrid } from "@medical-spatial/contracts"
import {
  ResourceBudgetManager,
  SliceFetchScheduler,
  ViewerCapabilityError,
  mountViewer,
  type FirstFrameEvent,
  type FrameQuality,
  type IsolatedLateEvent,
  type MprReadyEvent,
  type ViewerAxialSliceData,
  type ViewerDataSource,
  type ViewerErrorEvent,
  type ViewerProgressEvent,
  type ViewerSegmentationDescriptor,
  type ViewerVolumeDescriptor,
} from "../src/index.js"

function makeGrid(frameId: string): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId,
      dicomFrameOfReferenceUID: `1.2.826.0.1.3680043.${frameId}`,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [16, 14, 12],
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
}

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

function createStudyFixture(opts: {
  readonly volumeRef: ArtifactRef
  readonly segRef?: ArtifactRef
  readonly name: string
  readonly projectId: string
  readonly workspaceId: string
  readonly authSessionId: string
  readonly permissions: readonly string[]
  readonly tumorHu: number
  readonly backgroundHu?: number
  readonly delayBySlice?: ReadonlyMap<number, Promise<void>>
  readonly ignoreAbortSlices?: ReadonlySet<number>
  readonly failSlice?: number
  readonly failSliceAfterDelay?: { readonly z: number; readonly delay: Promise<void> }
  readonly frameQuality?: FrameQuality
  readonly sliceQualityByZ?: ReadonlyMap<number, FrameQuality>
  readonly missingSliceIndices?: readonly number[]
  readonly geometryCapability?: "3d-regular-grid" | "2d-only"
}) {
  const nx = 16
  const ny = 14
  const nz = 12
  const grid = makeGrid(opts.volumeRef.id)
  const total = nx * ny * nz
  const ct = new Int16Array(total)
  const liver = new Uint8Array(total)
  const tumor = new Uint8Array(total)
  const bgRaw = (opts.backgroundHu ?? -1000) + 1024
  const tumorRaw = opts.tumorHu + 1024
  let liverCount = 0
  let tumorCount = 0

  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z)
        let raw = bgRaw
        if (x >= 2 && x < 14 && y >= 2 && y < 12 && z >= 2 && z < 10) {
          liver[idx] = 1
          liverCount += 1
          raw = 1174 // +150 HU
        }
        if (x >= 6 && x < 10 && y >= 5 && y < 9 && z >= 4 && z < 8) {
          tumor[idx] = 1
          tumorCount += 1
          raw = tumorRaw
        }
        ct[idx] = raw
      }
    }
  }

  const abortedSlices: number[] = []
  const fetchedSlices: number[] = []
  const authSessionsUsed: string[] = []

  const buildSlice = (z: number): ViewerAxialSliceData => {
    const plane = nx * ny
    return {
      sliceIndex: z,
      width: nx,
      height: ny,
      dtype: "int16",
      rawValues: ct.slice(z * plane, (z + 1) * plane),
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      byteLength: plane * 2,
      httpStatus: 206,
      ...(opts.sliceQualityByZ?.has(z)
        ? { frameQuality: opts.sliceQualityByZ.get(z) }
        : {}),
    }
  }

  const volDesc: ViewerVolumeDescriptor =
    opts.geometryCapability === "2d-only"
      ? {
          volumeRef: opts.volumeRef,
          name: opts.name,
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
          initialCrosshairVoxel: [7, 6, 5],
        }
      : {
          volumeRef: opts.volumeRef,
          name: opts.name,
          grid,
          geometryCapability: "3d-regular-grid",
          ...(opts.frameQuality ? { frameQuality: opts.frameQuality } : {}),
          ...(opts.missingSliceIndices
            ? { missingSliceIndices: opts.missingSliceIndices }
            : {}),
          defaultRescaleSlope: 1,
          defaultRescaleIntercept: -1024,
          initialCrosshairVoxel: [7, 6, 5],
        }

  const segDesc: ViewerSegmentationDescriptor | null = opts.segRef
    ? {
        segmentationRef: opts.segRef,
        name: `${opts.name} SEG`,
        targetVolume: opts.volumeRef,
        approvedHead: null,
        referenceLabel: "reference-segmentation",
        segments: [
          {
            segmentId: "seg-1-liver",
            segmentNumber: 1,
            label: "Liver",
            colorRgb: [54, 199, 134],
            voxelCount: liverCount,
            volumeMm3: liverCount * 0.75,
            volumeMl: (liverCount * 0.75) / 1000,
            bboxIjk: [2, 14, 2, 12, 2, 10],
            visible: true,
            opacity: 0.36,
            previewMeshBytes: 400_000,
          },
          {
            segmentId: "seg-5-tumor",
            segmentNumber: 5,
            label: "Tumor_1",
            colorRgb: [255, 86, 102],
            voxelCount: tumorCount,
            volumeMm3: tumorCount * 0.75,
            volumeMl: (tumorCount * 0.75) / 1000,
            bboxIjk: [6, 10, 5, 9, 4, 8],
            visible: true,
            opacity: 0.85,
            previewMeshBytes: 200_000,
          },
        ],
      }
    : null

  const dataSource: ViewerDataSource = {
    id: `ds-${opts.volumeRef.id}`,
    projectId: opts.projectId,
    workspaceId: opts.workspaceId,
    authSessionId: opts.authSessionId,
    permissions: opts.permissions,
    async getVolumeMetadata(_vol, reqOpts) {
      authSessionsUsed.push(opts.authSessionId)
      if (reqOpts?.signal?.aborted) {
        const e = new Error("Aborted")
        e.name = "AbortError"
        throw e
      }
      return volDesc
    },
    async readAxialSlice(_vol, z, reqOpts) {
      authSessionsUsed.push(opts.authSessionId)
      fetchedSlices.push(z)
      if (opts.failSliceAfterDelay && opts.failSliceAfterDelay.z === z) {
        await opts.failSliceAfterDelay.delay
        throw new Error(`Late upstream 500 error for ${opts.volumeRef.id} z=${z}`)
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
            abortedSlices.push(z)
            const e = new Error("Aborted")
            e.name = "AbortError"
            reject(e)
            return
          }
          const onAbort = () => {
            abortedSlices.push(z)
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
        abortedSlices.push(z)
        const e = new Error("Aborted")
        e.name = "AbortError"
        throw e
      }
      if (opts.failSlice === z) {
        throw new Error(`Missing slice frame z=${z}`)
      }
      return buildSlice(z)
    },
    ...(segDesc
      ? {
          async getSegmentationMetadata() {
            return segDesc
          },
          async readSegmentMaskSlice(_seg: ArtifactRef, segmentId: string, z: number) {
            const isLiver = segmentId === "seg-1-liver"
            const src = isLiver ? liver : tumor
            const plane = nx * ny
            return {
              segmentId,
              segmentNumber: isLiver ? 1 : 5,
              sliceIndex: z,
              width: nx,
              height: ny,
              maskU8: src.slice(z * plane, (z + 1) * plane),
            }
          },
          async readSegmentMaskVolume(_seg: ArtifactRef, segmentId: string) {
            const isLiver = segmentId === "seg-1-liver"
            return {
              segmentId,
              segmentNumber: isLiver ? 1 : 5,
              originIjk: [0, 0, 0] as const,
              dimensionsXYZ: [nx, ny, nz] as const,
              maskData: (isLiver ? liver : tumor).slice(),
            }
          },
        }
      : {}),
  }

  return {
    dataSource,
    abortedSlices,
    fetchedSlices,
    authSessionsUsed,
  }
}

describe("@medical-spatial/imaging MS-18 Resilience, Frame Quality & Degradation", () => {
  it("isolates late frames, progress, errors, and permissions strictly to Study A when switching rapidly A -> B", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volA: ArtifactRef = { id: "vol-study-a", revision: 1 }
    const volB: ArtifactRef = { id: "vol-study-b", revision: 2 }
    const segB: ArtifactRef = { id: "seg-study-b", revision: 2 }

    const studyALateFirstFrame = createDeferred<void>()
    const studyA = createStudyFixture({
      volumeRef: volA,
      name: "Study A Slow",
      projectId: "proj-a",
      workspaceId: "ws-ms18",
      authSessionId: "auth-token-study-a",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 350,
      delayBySlice: new Map([[5, studyALateFirstFrame.promise]]),
      ignoreAbortSlices: new Set([5]),
    })

    const studyB = createStudyFixture({
      volumeRef: volB,
      segRef: segB,
      name: "Study B Fast",
      projectId: "proj-b",
      workspaceId: "ws-ms18",
      authSessionId: "auth-token-study-b",
      permissions: ["artifact:read", "observation:read"],
      tumorHu: 77,
    })

    const firstFrames: FirstFrameEvent[] = []
    const progressEvents: ViewerProgressEvent[] = []
    const mprEvents: MprReadyEvent[] = []
    const errors: ViewerErrorEvent[] = []
    const lateEvents: IsolatedLateEvent[] = []

    const viewer = mountViewer({
      container,
      dataSource: studyA.dataSource,
      autoHydrateMpr: true,
      onFirstFrame: (ev) => firstFrames.push(ev),
      onProgress: (ev) => progressEvents.push(ev),
      onMprReady: (ev) => mprEvents.push(ev),
      onError: (ev) => errors.push(ev),
      onIsolatedLateEvent: (ev) => lateEvents.push(ev),
    })

    // Start slow Study A (stalled before first frame)
    const openAPromise = viewer.open(volA, {
      dataSource: studyA.dataSource,
      studySessionId: "session-study-a",
      projectId: "proj-a",
      workspaceId: "ws-ms18",
      authSessionId: "auth-token-study-a",
      permissions: ["artifact:read", "artifact:write"],
      initialCrosshairVoxel: [7, 6, 5],
    })
    openAPromise.catch(() => {})

    await Promise.resolve()
    await Promise.resolve()

    // Immediately switch to fast Study B with Study B's own dataSource, authSessionId, and read-only permissions
    const stateB = await viewer.open(volB, {
      dataSource: studyB.dataSource,
      studySessionId: "session-study-b",
      projectId: "proj-b",
      workspaceId: "ws-ms18",
      authSessionId: "auth-token-study-b",
      permissions: ["artifact:read", "observation:read"],
      segmentation: segB,
      initialCrosshairVoxel: [7, 6, 5],
      waitForMpr: true,
    })

    expect(stateB.stage).toBe("mpr-ready")
    expect(stateB.studySessionId).toBe("session-study-b")
    expect(stateB.projectId).toBe("proj-b")
    expect(stateB.authSessionId).toBe("auth-token-study-b")
    expect(stateB.activeStudyPermissions).toEqual(["artifact:read", "observation:read"])
    expect(stateB.crosshair?.hu).toBe(77)

    // Now Study A's stalled first-frame slice resolves LATE (ignoring AbortSignal)!
    studyALateFirstFrame.resolve()
    await new Promise((r) => setTimeout(r, 20))

    const afterLate = viewer.snapshot()

    // Study A's late response MUST be strictly attributed to Study A and NEVER leak into Study B!
    expect(afterLate.isolatedLateEventCount).toBeGreaterThanOrEqual(1)
    expect(lateEvents.length).toBeGreaterThanOrEqual(1)
    expect(lateEvents[0].studySessionId).toBe("session-study-a")
    expect(lateEvents[0].volumeRefKey).toBe("vol-study-a@1")
    expect(lateEvents[0].projectId).toBe("proj-a")
    expect(lateEvents[0].permissions).toEqual(["artifact:read", "artifact:write"])
    expect(lateEvents[0].activeStudySessionId).toBe("session-study-b")

    // Study B's state, pixels, permissions, firstFrameCount, and callbacks remain 100% Study B
    expect(afterLate.volumeRef).toEqual(volB)
    expect(afterLate.studySessionId).toBe("session-study-b")
    expect(afterLate.projectId).toBe("proj-b")
    expect(afterLate.authSessionId).toBe("auth-token-study-b")
    expect(afterLate.activeStudyPermissions).toEqual(["artifact:read", "observation:read"])
    expect(afterLate.crosshair?.hu).toBe(77)
    expect(firstFrames.length).toBe(1)
    expect(firstFrames[0].studySessionId).toBe("session-study-b")
    expect(firstFrames[0].volume).toEqual(volB)
    expect(firstFrames[0].projectId).toBe("proj-b")
    expect(mprEvents.length).toBe(1)
    expect(mprEvents[0].studySessionId).toBe("session-study-b")
    expect(progressEvents.every((p) => p.studySessionId === "session-study-b")).toBe(true)
    expect(errors.length).toBe(0)

    // Study B is read-only -> edit is denied while 3D measure/observe remain allowed
    expect(afterLate.capabilities.canEdit).toBe(false)
    expect(afterLate.capabilities.canMeasure3D).toBe(true)
    expect(afterLate.capabilities.canObserveQuantitative).toBe(true)
    const editRes = viewer.tryQuantitativeAction("edit", () => "mutated")
    expect(editRes.ok).toBe(false)
    expect(editRes.code).toBe("PERMISSION_DENIED")

    // Study B never reused Study A's auth session
    expect(studyB.authSessionsUsed.every((s) => s === "auth-token-study-b")).toBe(true)

    viewer.dispose()
    container.remove()
  })

  it("displays 2D-only image source cleanly while disabling all 3D quantitative ops with MISSING_3D_GEOMETRY", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const vol2D: ArtifactRef = { id: "vol-2d-stack", revision: 1 }
    const fixture2D = createStudyFixture({
      volumeRef: vol2D,
      name: "2D Frame Stack Only",
      projectId: "proj-2d",
      workspaceId: "ws-ms18",
      authSessionId: "auth-2d",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 77,
      geometryCapability: "2d-only",
    })

    const firstFrames: FirstFrameEvent[] = []
    const viewer = mountViewer({
      container,
      dataSource: fixture2D.dataSource,
      autoHydrateMpr: true,
      onFirstFrame: (ev) => firstFrames.push(ev),
    })

    const st = await viewer.open(vol2D, { initialCrosshairVoxel: [7, 6, 5] })

    expect(st.interactive).toBe(true)
    expect(st.stage).toBe("first-frame-ready")
    expect(st.geometryCapability).toBe("2d-only")
    expect(st.grid).toBeNull()
    expect(st.missingGeometryFields).toEqual([
      "voxelToWorld",
      "pixelSpacing",
      "dicomFrameOfReferenceUID",
    ])
    expect(st.crosshair?.worldLPS).toBeNull()
    expect(st.crosshair?.hu).toBe(77)
    expect(st.planes.axial.active).toBe(true)
    expect(st.planes.coronal.active).toBe(false)
    expect(st.planes.sagittal.active).toBe(false)

    // Real pixels painted in 2D mode
    const px = viewer.getCanvasPixelRgba("axial", 7, 6)
    expect(px).not.toBeNull()
    expect(px![3]).toBe(255)

    // Capabilities strictly disable 3D & quantitative ops with explicit MISSING_3D_GEOMETRY
    expect(st.capabilities).toMatchObject({
      canView2D: true,
      canViewMpr3D: false,
      canEdit: false,
      canMeasure3D: false,
      canObserveQuantitative: false,
      blockReasonCode: "MISSING_3D_GEOMETRY",
    })
    expect(firstFrames.length).toBe(1)
    expect(firstFrames[0].geometryCapability).toBe("2d-only")
    expect(firstFrames[0].worldLPS).toBeNull()

    for (const action of ["edit", "measure-3d", "observe-quantitative"] as const) {
      const res = viewer.tryQuantitativeAction(action, () => 42)
      expect(res.ok).toBe(false)
      expect(res.code).toBe("MISSING_3D_GEOMETRY")
      expect(() => viewer.assertQuantitativeActionAllowed(action)).toThrowError(
        ViewerCapabilityError,
      )
    }

    await expect(viewer.hydrateMpr()).rejects.toThrow(/MISSING_3D_GEOMETRY|2D-only/)

    viewer.dispose()
    container.remove()
  })

  it("explicitly labels and guards incomplete-frames, lossy-placeholder, and stale-mapping frames", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volRef: ArtifactRef = { id: "vol-quality", revision: 1 }
    const segRef: ArtifactRef = { id: "seg-quality", revision: 1 }

    // 1. Incomplete series (missing slice z=9 with allowPartialFrames=true)
    const incompleteFix = createStudyFixture({
      volumeRef: volRef,
      segRef,
      name: "Incomplete CT",
      projectId: "proj-q",
      workspaceId: "ws-ms18",
      authSessionId: "auth-q",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 77,
      failSlice: 9,
    })

    const viewer = mountViewer({
      container,
      dataSource: incompleteFix.dataSource,
      autoHydrateMpr: true,
    })

    const stIncomplete = await viewer.open(volRef, {
      segmentation: segRef,
      allowPartialFrames: true,
      waitForMpr: true,
    })
    expect(stIncomplete.frameQuality).toBe("incomplete-frames")
    expect(stIncomplete.capabilities.canEdit).toBe(false)
    expect(stIncomplete.capabilities.canMeasure3D).toBe(false)
    expect(stIncomplete.capabilities.canObserveQuantitative).toBe(false)
    expect(stIncomplete.capabilities.blockReasonCode).toBe("FRAME_QUALITY_BLOCKED")
    expect(
      viewer.tryQuantitativeAction("measure-3d", () => 1).code,
    ).toBe("FRAME_QUALITY_BLOCKED")

    // 2. Lossy placeholder frame
    const lossyFix = createStudyFixture({
      volumeRef: { id: "vol-lossy", revision: 1 },
      name: "Lossy Preview CT",
      projectId: "proj-q",
      workspaceId: "ws-ms18",
      authSessionId: "auth-q",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 77,
      sliceQualityByZ: new Map([[5, "lossy-placeholder"]]),
    })
    const stLossy = await viewer.open(
      { id: "vol-lossy", revision: 1 },
      { dataSource: lossyFix.dataSource, hydrateMpr: false },
    )
    expect(stLossy.frameQuality).toBe("lossy-placeholder")
    expect(stLossy.capabilities.blockReasonCode).toBe("FRAME_QUALITY_BLOCKED")
    expect(
      viewer.tryQuantitativeAction("observe-quantitative", () => 1).code,
    ).toBe("FRAME_QUALITY_BLOCKED")

    // 3. Verified-lossless -> stale-mapping -> revalidated recovery
    const verifiedFix = createStudyFixture({
      volumeRef: { id: "vol-verified", revision: 1 },
      segRef,
      name: "Verified Lossless CT",
      projectId: "proj-q",
      workspaceId: "ws-ms18",
      authSessionId: "auth-q",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 77,
    })
    const stVerified = await viewer.open(
      { id: "vol-verified", revision: 1 },
      { dataSource: verifiedFix.dataSource, segmentation: segRef, waitForMpr: true },
    )
    expect(stVerified.frameQuality).toBe("verified-lossless")
    expect(stVerified.capabilities).toMatchObject({
      canView2D: true,
      canViewMpr3D: true,
      canEdit: true,
      canMeasure3D: true,
      canObserveQuantitative: true,
      blockReasonCode: null,
    })
    expect(viewer.tryQuantitativeAction("edit", () => "ok")).toEqual({
      ok: true,
      value: "ok",
    })

    viewer.invalidateSpatialMapping("Transform revision mismatch")
    const stStale = viewer.snapshot()
    expect(stStale.frameQuality).toBe("stale-mapping")
    expect(stStale.capabilities.blockReasonCode).toBe("FRAME_QUALITY_BLOCKED")
    expect(viewer.tryQuantitativeAction("edit", () => "nope").ok).toBe(false)
    expect(viewer.tryQuantitativeAction("measure-3d", () => "nope").ok).toBe(false)
    expect(
      viewer.tryQuantitativeAction("observe-quantitative", () => "nope").ok,
    ).toBe(false)

    viewer.revalidateSpatialMapping()
    expect(viewer.snapshot().frameQuality).toBe("verified-lossless")
    expect(viewer.tryQuantitativeAction("measure-3d", () => 123)).toEqual({
      ok: true,
      value: 123,
    })

    viewer.dispose()
    container.remove()
  })

  it("executes 4-step watermark staged degradation and preserves exact landmark LPS + HU + segment parity in local-fullres-reslice", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volRef: ArtifactRef = { id: "vol-vram", revision: 1 }
    const segRef: ArtifactRef = { id: "seg-vram", revision: 1 }
    const fix = createStudyFixture({
      volumeRef: volRef,
      segRef,
      name: "VRAM Budget CT",
      projectId: "proj-vram",
      workspaceId: "ws-ms18",
      authSessionId: "auth-vram",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 77,
    })

    const viewer = mountViewer({
      container,
      dataSource: fix.dataSource,
      autoHydrateMpr: true,
    })

    await viewer.open(volRef, {
      segmentation: segRef,
      initialCrosshairVoxel: [7, 6, 5],
      waitForMpr: true,
    })

    const beforeProbes = viewer.probePlaneLandmarks()
    const beforeTel = viewer.snapshot().telemetry
    expect(beforeTel.degradationLevel).toBe(0)
    expect(beforeTel.renderStrategy).toBe("shared-volume-mpr")
    expect(beforeTel.previewMeshLod).toBe("full")
    expect(beforeTel.previewMeshBytes).toBe(600_000)
    // C2: shared-volume MPR owns slices directly without duplicating them in SliceFetchScheduler
    expect(beforeTel.imageCacheBytes).toBe(0)
    expect(beforeTel.sharedVolumeBytes).toBeGreaterThan(0)
    expect(beforeTel.extraArrayBytes).toBeGreaterThan(0)
    expect(beforeTel.pinnedResourceCount).toBeGreaterThanOrEqual(2)
    expect(beforeTel.unpinnedResourceCount).toBe(0)

    // Trigger full 4-step degradation via tight CPU + VRAM budget
    const degradedSnap = await viewer.setBudgetLimits({
      cpuDataBudgetBytes: 8_000,
      imageCacheBudgetBytes: 1_000,
      gpuBudgetBytes: 2_000,
      watermarkHighRatio: 0.8,
      watermarkCriticalRatio: 1.0,
    })

    expect(degradedSnap.degradationLevel).toBe(4)
    expect(degradedSnap.unpinnedResourceCount).toBe(0)
    expect(degradedSnap.pinnedResourceCount).toBeGreaterThanOrEqual(2)
    expect(degradedSnap.prefetchPaused).toBe(true)
    expect(degradedSnap.previewMeshLod).toBe("disabled")
    expect(degradedSnap.previewMeshBytes).toBe(0)
    expect(degradedSnap.renderStrategy).toBe("local-fullres-reslice")
    expect(
      degradedSnap.degradationReasons.some((r) =>
        r.includes("EVICT_UNPINNED_CACHE"),
      ),
    ).toBe(true)
    expect(
      degradedSnap.degradationReasons.some((r) =>
        r.includes("CANCEL_AND_PAUSE_PREFETCH"),
      ),
    ).toBe(true)
    expect(
      degradedSnap.degradationReasons.some((r) =>
        r.includes("REDUCE_PREVIEW_MESH_LOD"),
      ),
    ).toBe(true)
    expect(
      degradedSnap.degradationReasons.some((r) =>
        r.includes("FALLBACK_LOCAL_FULLRES_RESLICE"),
      ),
    ).toBe(true)

    // Verify EXACT LPS world coordinates, raw value, HU, and overlapping segments parity after degradation!
    const afterProbes = viewer.probePlaneLandmarks()
    for (const plane of ["axial", "coronal", "sagittal"] as const) {
      expect(afterProbes[plane].active).toBe(true)
      expect(afterProbes[plane].renderStrategy).toBe("local-fullres-reslice")
      expect(afterProbes[plane].voxelXYZ).toEqual(beforeProbes[plane].voxelXYZ)
      expect(afterProbes[plane].worldLPS).toEqual(beforeProbes[plane].worldLPS)
      expect(afterProbes[plane].rawValue).toBe(beforeProbes[plane].rawValue)
      expect(afterProbes[plane].hu).toBe(77)
      expect(afterProbes[plane].hitSegmentIds).toEqual(["seg-1-liver", "seg-5-tumor"])
    }

    // Recover budget -> returns cleanly to level 0, full preview mesh, shared-volume-mpr
    const recovered = await viewer.recoverFromDegradation()
    expect(recovered.degradationLevel).toBe(0)
    expect(recovered.previewMeshLod).toBe("full")
    expect(recovered.previewMeshBytes).toBe(600_000)
    expect(recovered.prefetchPaused).toBe(false)
    expect(recovered.renderStrategy).toBe("shared-volume-mpr")

    // Verify Step-1 unpinned slice-cache eviction in bounded-lazy-mpr axial mode
    const boundedContainer = document.createElement("div")
    document.body.append(boundedContainer)
    const boundedViewer = mountViewer({
      container: boundedContainer,
      dataSource: fix.dataSource,
      layout: "axial",
      volumeBackingMode: "bounded-lazy-mpr",
      prefetchRadius: 0,
    })
    await boundedViewer.open(volRef, { initialCrosshairVoxel: [7, 6, 5] })
    for (let z = 0; z < 12; z += 1) {
      await boundedViewer.setSlice("axial", z)
    }
    await boundedViewer.setSlice("axial", 5)
    const boundedBefore = boundedViewer.snapshot().telemetry
    expect(boundedBefore.sharedVolumeBytes).toBe(0)
    expect(boundedBefore.imageCacheBytes).toBeGreaterThan(0)
    expect(boundedBefore.unpinnedResourceCount).toBe(11)
    expect(boundedBefore.pinnedResourceCount).toBe(1)

    const boundedEvicted = await boundedViewer.setBudgetLimits({
      imageCacheBudgetBytes: 500,
      watermarkHighRatio: 0.8,
      watermarkCriticalRatio: 1.0,
    })
    expect(boundedEvicted.evictedUnpinnedCount).toBe(11)
    expect(boundedEvicted.unpinnedResourceCount).toBe(0)
    expect(boundedEvicted.pinnedResourceCount).toBe(1)
    expect(boundedViewer.snapshot().crosshair?.hu).toBe(77)

    boundedViewer.dispose()
    boundedContainer.remove()

    viewer.dispose()
    container.remove()
  })

  it("verifies intermediate ResourceBudgetManager levels (Step 1 evict, Step 2 pause prefetch, Step 3 mesh LOD)", () => {
    // Step 1 only: evicting unpinned cache drops CPU below 80% so Step 2-4 do not trigger
    const mgr = new ResourceBudgetManager({
      cpuDataBudgetBytes: 1000,
      imageCacheBudgetBytes: 500,
      gpuBudgetBytes: 1000,
      watermarkHighRatio: 0.8,
      watermarkCriticalRatio: 1.0,
    })

    let cacheBytes = 450
    let unpinned = 5
    const step1 = mgr.evaluate({
      evictUnpinned: () => {
        cacheBytes = 100
        unpinned = 0
        return { evictedCount: 5, freedBytes: 350 }
      },
      cancelPrefetch: () => 0,
      measureUsage: () => ({
        imageCacheBytes: cacheBytes,
        extraArrayBytes: 400,
        gpu3DVolumeTextureBytes: 300,
        gpu2DSliceTextureBytes: 50,
        previewMeshBaseBytes: 100,
        pinnedResourceCount: 2,
        unpinnedResourceCount: unpinned,
        webgl2Available: true,
      }),
    })
    expect(step1.degradationLevel).toBe(1)
    expect(step1.evictedUnpinnedCount).toBe(5)
    expect(step1.prefetchPaused).toBe(false)
    expect(step1.previewMeshLod).toBe("full")
    expect(step1.renderStrategy).toBe("shared-volume-mpr")

    // Step 3 (reduced mesh LOD without hitting Step 4 critical 100%)
    const step3 = mgr.evaluate({
      evictUnpinned: () => ({ evictedCount: 0, freedBytes: 0 }),
      cancelPrefetch: () => 2,
      measureUsage: () => ({
        imageCacheBytes: 100,
        extraArrayBytes: 600,
        gpu3DVolumeTextureBytes: 750,
        gpu2DSliceTextureBytes: 50,
        previewMeshBaseBytes: 200, // 750 + 200 = 950 (95% >= 80% high, < 100% critical)
        pinnedResourceCount: 2,
        unpinnedResourceCount: 0,
        webgl2Available: true,
      }),
    })
    expect(step3.degradationLevel).toBe(3)
    expect(step3.prefetchPaused).toBe(true)
    expect(step3.previewMeshLod).toBe("reduced")
    expect(step3.previewMeshBytes).toBe(50)
    expect(step3.renderStrategy).toBe("shared-volume-mpr")
  })

  it("handles tab visibility pause, WebGL context-loss recovery from pinned revision, and zero-leak dispose()", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volRef: ArtifactRef = { id: "vol-lifecycle", revision: 3 }
    const segRef: ArtifactRef = { id: "seg-lifecycle", revision: 4 }
    const fix = createStudyFixture({
      volumeRef: volRef,
      segRef,
      name: "Lifecycle CT",
      projectId: "proj-life",
      workspaceId: "ws-ms18",
      authSessionId: "auth-life",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 77,
    })

    const viewer = mountViewer({
      container,
      dataSource: fix.dataSource,
      autoHydrateMpr: true,
    })

    await viewer.open(volRef, {
      segmentation: segRef,
      initialCrosshairVoxel: [7, 6, 5],
      waitForMpr: true,
    })

    viewer.setWindowPreset("liver")
    viewer.setSegmentVisibility("seg-1-liver", false)
    viewer.setSegmentColor("seg-5-tumor", [0, 210, 255])
    viewer.setSelectedSegment("seg-5-tumor")

    const preLossState = viewer.snapshot()
    const preLossProbes = viewer.probePlaneLandmarks()

    // 1. Tab hidden pauses prefetch & rendering cleanly; visible resumes
    viewer.setDocumentHidden(true)
    expect(viewer.snapshot().visibilityPaused).toBe(true)
    expect(viewer.snapshot().telemetry.prefetchPaused).toBe(true)
    viewer.setDocumentHidden(false)
    expect(viewer.snapshot().visibilityPaused).toBe(false)
    expect(viewer.snapshot().telemetry.prefetchPaused).toBe(false)

    // 2. Simulate WebGL context loss -> stage="context-lost", blocks quantitative ops, zero crash
    viewer.simulateContextLoss()
    const lostState = viewer.snapshot()
    expect(lostState.stage).toBe("context-lost")
    expect(lostState.contextLost).toBe(true)
    expect(lostState.interactive).toBe(false)
    expect(lostState.telemetry.contextLossCount).toBe(1)
    expect(lostState.capabilities.blockReasonCode).toBe("CONTEXT_LOST")
    expect(
      viewer.tryQuantitativeAction("measure-3d", () => 1).code,
    ).toBe("CONTEXT_LOST")

    // 3. Restore context -> automatically recovers from exact pinned volume@3 & seg@4
    const recoveredState = await viewer.restoreContext()
    const recoveredProbes = viewer.probePlaneLandmarks()
    expect(recoveredState.stage).toBe("mpr-ready")
    expect(recoveredState.contextLost).toBe(false)
    expect(recoveredState.interactive).toBe(true)
    expect(recoveredState.telemetry.contextRecoveryCount).toBe(1)
    expect(recoveredState.volumeRef).toEqual(volRef)
    expect(recoveredState.segmentationRef).toEqual(segRef)
    expect(recoveredState.windowLevel).toEqual(preLossState.windowLevel)
    expect(recoveredState.selectedSegmentId).toBe("seg-5-tumor")
    expect(
      recoveredState.segments.find((s) => s.segmentId === "seg-1-liver")?.visible,
    ).toBe(false)
    expect(
      recoveredState.segments.find((s) => s.segmentId === "seg-5-tumor")?.colorRgb,
    ).toEqual([0, 210, 255])
    expect(recoveredProbes.axial.worldLPS).toEqual(preLossProbes.axial.worldLPS)
    expect(recoveredProbes.axial.hu).toBe(77)
    expect(recoveredProbes.axial.hitSegmentIds).toEqual([
      "seg-1-liver",
      "seg-5-tumor",
    ])
    expect(recoveredState.capabilities.canMeasure3D).toBe(true)

    // 4. Last-view release (dispose) drops every cache, array, texture, mesh, listener, and DOM node to 0
    viewer.dispose()
    const disposedState = viewer.snapshot()
    expect(disposedState.disposed).toBe(true)
    expect(disposedState.stage).toBe("disposed")
    expect(disposedState.telemetry.imageCacheBytes).toBe(0)
    expect(disposedState.telemetry.extraArrayBytes).toBe(0)
    expect(disposedState.telemetry.gpuTextureBytes).toBe(0)
    expect(disposedState.telemetry.previewMeshBytes).toBe(0)
    expect(disposedState.telemetry.sharedVolumeBytes).toBe(0)
    expect(disposedState.telemetry.maskBufferBytes).toBe(0)
    expect(disposedState.telemetry.pinnedResourceCount).toBe(0)
    expect(disposedState.telemetry.unpinnedResourceCount).toBe(0)
    expect(disposedState.telemetry.cachedVolumeCount).toBe(0)
    expect(disposedState.telemetry.activeListenerCount).toBe(0)
    expect(container.children.length).toBe(0)
    container.remove()
  })

  it("evicts unpinned slices in SliceFetchScheduler while preserving the pinned displayed slice", () => {
    const scheduler = new SliceFetchScheduler<{ readonly byteLength: number }>({
      maxCacheBytes: 1000,
    })
    scheduler.seedCachedSlice(0, { byteLength: 300 })
    scheduler.seedCachedSlice(1, { byteLength: 300 })
    scheduler.seedCachedSlice(2, { byteLength: 300 })
    scheduler.markDisplayed(1) // pin slice 1

    const res = scheduler.evictUnpinned(300)
    expect(res.evictedCount).toBe(2)
    expect(res.freedBytes).toBe(600)
    expect(scheduler.hasCachedSlice(1)).toBe(true)
    expect(scheduler.hasCachedSlice(0)).toBe(false)
    expect(scheduler.hasCachedSlice(2)).toBe(false)
    expect(scheduler.getPinnedCount()).toBe(1)
    expect(scheduler.getUnpinnedCount()).toBe(0)
    expect(scheduler.getCachedBytes()).toBe(300)
    scheduler.dispose()
  })

  it("Blocker 1 regression: real DOM webglcontextlost -> webglcontextrestored auto-recovers from pinned revision with zero leaked listeners or unhandled rejections", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volRef: ArtifactRef = { id: "vol-dom-ctx", revision: 5 }
    const segRef: ArtifactRef = { id: "seg-dom-ctx", revision: 6 }
    const fix = createStudyFixture({
      volumeRef: volRef,
      segRef,
      name: "DOM Context Loss CT",
      projectId: "proj-dom-ctx",
      workspaceId: "ws-ms18",
      authSessionId: "auth-dom-ctx",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 77,
    })

    const viewer = mountViewer({
      container,
      dataSource: fix.dataSource,
      autoHydrateMpr: true,
    })

    await viewer.open(volRef, {
      segmentation: segRef,
      initialCrosshairVoxel: [7, 6, 5],
      waitForMpr: true,
    })

    const preLossProbes = viewer.probePlaneLandmarks()
    const axialStageCanvas = container.querySelector(
      '[data-testid="ms-viewer-stage-axial"]',
    ) as HTMLCanvasElement
    expect(axialStageCanvas).not.toBeNull()

    // Dispatch REAL DOM webglcontextlost event on the canvas (do NOT call simulateContextLoss/restoreContext manually)
    const lostEv = new Event("webglcontextlost", { cancelable: true })
    axialStageCanvas.dispatchEvent(lostEv)
    expect(lostEv.defaultPrevented).toBe(true)

    const lostState = viewer.snapshot()
    expect(lostState.stage).toBe("context-lost")
    expect(lostState.contextLost).toBe(true)
    expect(lostState.telemetry.contextLossCount).toBe(1)
    expect(lostState.capabilities.blockReasonCode).toBe("CONTEXT_LOST")

    // Dispatch REAL DOM webglcontextrestored event -> MUST auto-recover from pinned volume@5 & seg@6
    axialStageCanvas.dispatchEvent(new Event("webglcontextrestored"))
    await new Promise((r) => setTimeout(r, 25))

    const recovered = viewer.snapshot()
    expect(recovered.stage).toBe("mpr-ready")
    expect(recovered.contextLost).toBe(false)
    expect(recovered.interactive).toBe(true)
    expect(recovered.telemetry.contextRecoveryCount).toBe(1)
    expect(recovered.volumeRef).toEqual(volRef)
    expect(recovered.segmentationRef).toEqual(segRef)
    expect(recovered.telemetry.cachedVolumeCount).toBe(1)

    const postProbes = viewer.probePlaneLandmarks()
    expect(postProbes.axial.worldLPS).toEqual(preLossProbes.axial.worldLPS)
    expect(postProbes.axial.hu).toBe(77)
    expect(postProbes.axial.roundtripErrorMm).toBe(0)

    // Dispatching a second stale webglcontextrestored on the old canvas must be a no-op
    axialStageCanvas.dispatchEvent(new Event("webglcontextrestored"))
    await new Promise((r) => setTimeout(r, 15))
    expect(viewer.snapshot().telemetry.contextRecoveryCount).toBe(1)

    // Mid-recovery dispose must not trigger unhandled rejection and must drop listeners to 0
    const unhandled: unknown[] = []
    const onUnhandled = (ev: PromiseRejectionEvent) => {
      unhandled.push(ev.reason)
    }
    window.addEventListener("unhandledrejection", onUnhandled)
    try {
      axialStageCanvas.dispatchEvent(
        new Event("webglcontextlost", { cancelable: true }),
      )
      expect(viewer.snapshot().stage).toBe("context-lost")
      axialStageCanvas.dispatchEvent(new Event("webglcontextrestored"))
      viewer.dispose()
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled.length).toBe(0)
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled)
    }

    expect(viewer.snapshot().telemetry.activeListenerCount).toBe(0)
    expect(viewer.snapshot().telemetry.cachedVolumeCount).toBe(0)
    container.remove()
  })

  it("Blocker 2 regression: revalidateSpatialMapping never promotes lossy-placeholder to verified-lossless", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const volLossy: ArtifactRef = { id: "vol-lossy-guard", revision: 1 }
    const lossyFix = createStudyFixture({
      volumeRef: volLossy,
      name: "Genuinely Lossy Preview CT",
      projectId: "proj-lossy-guard",
      workspaceId: "ws-ms18",
      authSessionId: "auth-lossy-guard",
      permissions: ["artifact:read", "artifact:write"],
      tumorHu: 77,
      sliceQualityByZ: new Map([[5, "lossy-placeholder"]]),
    })

    const viewer = mountViewer({
      container,
      dataSource: lossyFix.dataSource,
      autoHydrateMpr: false,
    })

    await viewer.open(volLossy, {
      initialCrosshairVoxel: [7, 6, 5],
      hydrateMpr: false,
    })
    expect(viewer.snapshot().frameQuality).toBe("lossy-placeholder")
    expect(viewer.snapshot().capabilities.blockReasonCode).toBe(
      "FRAME_QUALITY_BLOCKED",
    )

    // Invalidate spatial mapping -> stale-mapping
    viewer.invalidateSpatialMapping("Transform changed")
    expect(viewer.snapshot().frameQuality).toBe("stale-mapping")
    expect(viewer.snapshot().capabilities.blockReasonCode).toBe(
      "FRAME_QUALITY_BLOCKED",
    )

    // Revalidate spatial mapping -> MUST restore "lossy-placeholder", NOT "verified-lossless"!
    viewer.revalidateSpatialMapping()
    const afterRevalidate = viewer.snapshot()
    expect(afterRevalidate.frameQuality).toBe("lossy-placeholder")
    expect(afterRevalidate.capabilities.canEdit).toBe(false)
    expect(afterRevalidate.capabilities.canMeasure3D).toBe(false)
    expect(afterRevalidate.capabilities.canObserveQuantitative).toBe(false)
    expect(afterRevalidate.capabilities.blockReasonCode).toBe(
      "FRAME_QUALITY_BLOCKED",
    )
    for (const action of ["edit", "measure-3d", "observe-quantitative"] as const) {
      const res = viewer.tryQuantitativeAction(action, () => 99)
      expect(res.ok).toBe(false)
      expect(res.code).toBe("FRAME_QUALITY_BLOCKED")
    }

    // Even explicit setFrameQuality("verified-lossless") cannot spoof a genuinely lossy source
    viewer.setFrameQuality("verified-lossless")
    expect(viewer.snapshot().frameQuality).toBe("lossy-placeholder")
    expect(viewer.tryQuantitativeAction("measure-3d", () => 99).code).toBe(
      "FRAME_QUALITY_BLOCKED",
    )

    viewer.dispose()
    container.remove()
  })
})
