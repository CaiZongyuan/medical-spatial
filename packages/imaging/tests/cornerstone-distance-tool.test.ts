// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest"
import { eventTarget } from "@cornerstonejs/core"
import {
  Enums as ToolsEnums,
  LengthTool,
  ToolGroupManager,
  annotation,
} from "@cornerstonejs/tools"
import type { ArtifactRef, RegularGrid, Vec3 } from "@medical-spatial/contracts"
import {
  CornerstoneDistanceToolManager,
  ViewerCapabilityError,
  ViewerController,
  formatDistanceToolTextLines,
  mountViewer,
  type CoreDistanceMeasurementInput,
  type DistanceCommitRequest,
  type ViewerAxialSliceData,
  type ViewerDataSource,
  type ViewerVolumeDescriptor,
} from "../src/index.js"

const VOL_REF: ArtifactRef = { id: "vol-c1-ct", revision: 1 }
const FRAME_ID = "frame-slicer-world"

// Slicer T2 exact 5.000000 mm landmark pair:
// pointA = [3, -12, 4], pointB = [7, -15, 4] -> delta = [4, -3, 0], dist = 5.000000 mm
const SLICER_POINT_A: Vec3 = [3, -12, 4]
const SLICER_POINT_B: Vec3 = [7, -15, 4]

function make3DGrid(): RegularGrid {
  // Maps voxel [0,0,0] -> [0, -20, 0] with 1 mm isotropic spacing so
  // voxel [3, 8, 4] -> [3, -12, 4] and voxel [7, 5, 4] -> [7, -15, 4]
  return {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId: FRAME_ID,
      dicomFrameOfReferenceUID: FRAME_ID,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [16, 16, 10],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, -20,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function create3DFixture(volumeRef: ArtifactRef = VOL_REF): ViewerDataSource {
  const grid = make3DGrid()
  const [nx, ny, nz] = grid.dimensionsXYZ
  const vol = new Int16Array(nx * ny * nz)
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        vol[x + nx * (y + ny * z)] = 1024 + z * 10 + x
      }
    }
  }

  const desc: ViewerVolumeDescriptor = {
    volumeRef,
    name: "C1 5mm Landmark CT",
    grid,
    defaultRescaleSlope: 1,
    defaultRescaleIntercept: -1024,
    initialCrosshairVoxel: [8, 8, 4],
  }

  return {
    id: `source-${volumeRef.id}`,
    async getVolumeMetadata() {
      return desc
    },
    async readAxialSlice(_ref, z): Promise<ViewerAxialSliceData> {
      const slicePixels = nx * ny
      const rawValues = vol.slice(z * slicePixels, (z + 1) * slicePixels)
      return {
        sliceIndex: z,
        width: nx,
        height: ny,
        dtype: "int16",
        rawValues,
        rescaleSlope: 1,
        rescaleIntercept: -1024,
        byteLength: slicePixels * 2,
      }
    },
  }
}

function create2DOnlyFixture(): ViewerDataSource {
  const nx = 16
  const ny = 16
  const nz = 4
  const sliceData = new Int16Array(nx * ny).fill(1024)
  return {
    id: "source-2d-only",
    async getVolumeMetadata() {
      return {
        volumeRef: { id: "vol-2d-only", revision: 1 },
        name: "2D-Only Series (No RegularGrid)",
        grid: null,
        geometryCapability: "2d-only",
        twoDDescriptor: {
          width: nx,
          height: ny,
          frameCount: nz,
          dtype: "int16",
          missingGeometryFields: ["voxelToWorld", "FrameOfReferenceUID"],
        },
        defaultRescaleSlope: 1,
        defaultRescaleIntercept: -1024,
      }
    },
    async readAxialSlice(_ref, z) {
      return {
        sliceIndex: z,
        width: nx,
        height: ny,
        dtype: "int16",
        rawValues: new Int16Array(sliceData),
        rescaleSlope: 1,
        rescaleIntercept: -1024,
        byteLength: sliceData.byteLength,
      }
    },
  }
}

function mockElementRect(el: HTMLElement, width = 256, height = 256): void {
  Object.defineProperty(el, "clientWidth", { value: width, configurable: true })
  Object.defineProperty(el, "clientHeight", { value: height, configurable: true })
  el.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect
}

describe("C1: @cornerstonejs/tools@5.29.5 Distance Measurement & 5-Step Teardown", () => {
  it("formats Preview vs Core [meas@rev] text lines distinctly", () => {
    const previewLines = formatDistanceToolTextLines(
      {
        handles: { points: [SLICER_POINT_A, SLICER_POINT_B] },
        cachedStats: { target: { length: 5.0, unit: "mm" } },
      },
      "target",
    )
    expect(previewLines[0]).toBe("Preview")
    expect(previewLines[1]).toContain("5.00 mm")

    const committedLines = formatDistanceToolTextLines(
      {
        handles: { points: [SLICER_POINT_A, SLICER_POINT_B] },
        coreMeasurement: {
          status: "committed",
          measurementRef: { id: "meas-slicer-t2", revision: 1 },
          distanceMm: 5.0,
          unit: "mm",
          frameId: FRAME_ID,
        },
      },
      "target",
    )
    expect(committedLines[0]).toBe("Core [meas-slicer-t2@1]")
    expect(committedLines[1]).toBe("5.00 mm")
  })

  it("gates hostEl left-click crosshair jump in length mode and commits exact 5.000000 mm distance via Core hook", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const commitRequests: DistanceCommitRequest[] = []
    const onCommitDistance = vi.fn(async (req: DistanceCommitRequest) => {
      commitRequests.push(req)
      return {
        measurementRef: { id: "meas-native-1", revision: 1 },
        distanceMm: Math.hypot(
          req.pointBLps[0] - req.pointALps[0],
          req.pointBLps[1] - req.pointALps[1],
          req.pointBLps[2] - req.pointALps[2],
        ),
        pointALps: req.pointALps,
        pointBLps: req.pointBLps,
        frameId: req.frameId,
        unit: "mm" as const,
        labelA: "Native_A",
        labelB: "Native_B",
      }
    })

    const viewer = mountViewer({
      container,
      dataSource: create3DFixture(),
      onCommitDistance,
    })

    try {
      await viewer.open(VOL_REF, { waitForMpr: true })
      const axialHost = container.querySelector(
        '[data-testid="ms-viewer-plane-axial"]',
      ) as HTMLElement
      mockElementRect(axialHost, 256, 256)

      // Default mode is "crosshair"
      expect(viewer.getInteractionMode()).toBe("crosshair")
      expect(viewer.snapshot().interactionMode).toBe("crosshair")

      // Crosshair mode left-click moves crosshair voxel
      const beforeCrosshair = viewer.snapshot().crosshair?.voxelXYZ
      expect(beforeCrosshair).toEqual([8, 8, 4])
      // Click at voxel (3, 8) -> canvas x = (3.5/16)*256 = 56, y = (8.5/16)*256 = 136
      axialHost.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          clientX: 56,
          clientY: 136,
          bubbles: true,
        }),
      )
      expect(viewer.snapshot().crosshair?.voxelXYZ).toEqual([3, 8, 4])

      // Switch to "length" mode -> left-click MUST NOT jump crosshair!
      viewer.setInteractionMode("length")
      expect(viewer.getInteractionMode()).toBe("length")
      expect(viewer.snapshot().interactionMode).toBe("length")
      expect(viewer.snapshot().telemetry.activeToolGroupCount).toBe(1)

      // Click Point A at voxel (3, 8, 4) -> LPS [3, -12, 4]
      axialHost.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          clientX: 56,
          clientY: 136,
          bubbles: true,
        }),
      )
      // Click Point B at voxel (7, 5, 4) -> canvas x = (7.5/16)*256 = 120, y = (5.5/16)*256 = 88 -> LPS [7, -15, 4]
      axialHost.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          clientX: 120,
          clientY: 88,
          bubbles: true,
        }),
      )

      // Crosshair stayed pinned at [3, 8, 4] (NOT jumped to [7, 5, 4]!)
      expect(viewer.snapshot().crosshair?.voxelXYZ).toEqual([3, 8, 4])

      // Wait for async commit hook resolution
      await vi.waitFor(() => {
        expect(onCommitDistance).toHaveBeenCalledTimes(1)
        expect(viewer.snapshot().distanceMeasurements.length).toBe(1)
        expect(viewer.snapshot().distanceMeasurements[0]?.status).toBe("committed")
      })

      expect(commitRequests[0]?.pointALps).toEqual(SLICER_POINT_A)
      expect(commitRequests[0]?.pointBLps).toEqual(SLICER_POINT_B)
      expect(Math.abs(commitRequests[0]!.previewDistanceMm - 5.0)).toBeLessThanOrEqual(
        1e-6,
      )

      const committed = viewer.snapshot().distanceMeasurements[0]!
      expect(committed.measurementRef).toEqual({ id: "meas-native-1", revision: 1 })
      expect(committed.unit).toBe("mm")
      expect(committed.frameId).toBe(FRAME_ID)
      expect(Math.abs(committed.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(committed.pointALps).toEqual(SLICER_POINT_A)
      expect(committed.pointBLps).toEqual(SLICER_POINT_B)
      expect(viewer.snapshot().telemetry.activeToolAnnotationCount).toBe(1)

      // Annotation exists in real @cornerstonejs/tools annotation.state with Core [meas@rev] text lines
      const csAnn = annotation.state.getAnnotation(committed.uid)
      expect(csAnn).toBeTruthy()
      expect(
        formatDistanceToolTextLines(
          csAnn.data as unknown as Record<string, unknown>,
        )[0],
      ).toBe("Core [meas-native-1@1]")
    } finally {
      viewer.destroy()
      container.remove()
    }
  })

  it("hydrates pre-existing 5.000000 mm Core measurement, stays invariant across W/L, zoom, pan, and layout switch", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const viewer = mountViewer({
      container,
      dataSource: create3DFixture(),
    })

    try {
      await viewer.open(VOL_REF, { waitForMpr: true })

      const coreMeas: CoreDistanceMeasurementInput = {
        measurementRef: { id: "meas-from-cli", revision: 1 },
        pointALps: SLICER_POINT_A,
        pointBLps: SLICER_POINT_B,
        distanceMm: 5.0,
        unit: "mm",
        frameId: FRAME_ID,
        labelA: "Slicer_F1",
        labelB: "Slicer_F2",
      }
      const hydrated = viewer.hydrateCoreDistanceMeasurements([coreMeas])
      expect(hydrated).toHaveLength(1)
      expect(Math.abs(hydrated[0]!.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(hydrated[0]!.pointALps).toEqual(SLICER_POINT_A)
      expect(hydrated[0]!.pointBLps).toEqual(SLICER_POINT_B)
      expect(hydrated[0]!.measurementRef).toEqual({ id: "meas-from-cli", revision: 1 })
      expect(viewer.snapshot().telemetry.activeToolAnnotationCount).toBe(1)

      // Verify W/L, zoom, pan, and viewport layout switching preserve exact LPS & 5.000000 mm!
      viewer.setWindowLevel(150, 30)
      viewer.setWindowPreset("lung")
      viewer.setZoom(2.5, "axial")
      viewer.setPan(24, -18, "axial")
      viewer.setLayout("axial")
      viewer.setLayout("mpr-3plane")

      const after = viewer.snapshot().distanceMeasurements[0]!
      expect(after.pointALps).toEqual(SLICER_POINT_A)
      expect(after.pointBLps).toEqual(SLICER_POINT_B)
      expect(Math.abs(after.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
      expect(after.unit).toBe("mm")
      expect(after.measurementRef).toEqual({ id: "meas-from-cli", revision: 1 })

      // Also verify Cornerstone annotation state holds exact same handles
      const csAnn = annotation.state.getAnnotation(after.uid)
      expect(csAnn).toBeTruthy()
      const pts = (csAnn.data.handles as { points: Vec3[] }).points
      expect(pts[0]).toEqual(SLICER_POINT_A)
      expect(pts[1]).toEqual(SLICER_POINT_B)
    } finally {
      viewer.destroy()
      container.remove()
    }
  })

  it("handles real @cornerstonejs/tools ANNOTATION_COMPLETED event and extracts exact LPS endpoints", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const onCommitDistance = vi.fn(async (req: DistanceCommitRequest) => ({
      measurementRef: { id: "meas-cs-evt", revision: 2 },
      distanceMm: 5.0,
      pointALps: req.pointALps,
      pointBLps: req.pointBLps,
      frameId: req.frameId,
      unit: "mm" as const,
    }))

    const viewer = mountViewer({
      container,
      dataSource: create3DFixture(),
      onCommitDistance,
    })

    try {
      await viewer.open(VOL_REF, { waitForMpr: true })
      viewer.setInteractionMode("length")

      const axialCsEl = container.querySelector(
        '[data-testid="ms-viewer-cs-axial"]',
      ) as HTMLElement
      const uid = "cs-tools-sim-length-uid-1"
      const simAnnotation = {
        annotationUID: uid,
        highlighted: false,
        invalidated: false,
        isLocked: false,
        isVisible: true,
        metadata: {
          toolName: LengthTool.toolName,
          FrameOfReferenceUID: FRAME_ID,
        },
        data: {
          handles: {
            points: [[...SLICER_POINT_A], [...SLICER_POINT_B]],
          },
          cachedStats: {},
        },
      }
      annotation.state.addAnnotation(simAnnotation as never, FRAME_ID)

      // Dispatch Cornerstone ANNOTATION_COMPLETED event on eventTarget
      eventTarget.dispatchEvent(
        new CustomEvent(ToolsEnums.Events.ANNOTATION_COMPLETED, {
          detail: {
            annotation: simAnnotation,
            element: axialCsEl,
          },
        }),
      )

      await vi.waitFor(() => {
        expect(onCommitDistance).toHaveBeenCalledTimes(1)
        const rec = viewer.snapshot().distanceMeasurements.find((r) => r.uid === uid)
        expect(rec?.status).toBe("committed")
      })

      const committed = viewer.snapshot().distanceMeasurements.find((r) => r.uid === uid)!
      expect(committed.measurementRef).toEqual({ id: "meas-cs-evt", revision: 2 })
      expect(Math.abs(committed.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
    } finally {
      viewer.destroy()
      container.remove()
    }
  })

  it("blocks distance measurement & hydration fail-closed with MISSING_3D_GEOMETRY on 2d-only volume", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const onCommitDistance = vi.fn()
    const viewer = mountViewer({
      container,
      dataSource: create2DOnlyFixture(),
      onCommitDistance,
    })

    try {
      await viewer.open({ id: "vol-2d-only", revision: 1 }, { hydrateMpr: false })
      expect(viewer.snapshot().geometryCapability).toBe("2d-only")
      expect(viewer.snapshot().capabilities.canMeasure3D).toBe(false)
      expect(viewer.snapshot().capabilities.blockReasonCode).toBe(
        "MISSING_3D_GEOMETRY",
      )

      // Trying to hydrate Core 3D measurement on 2d-only fails closed with MISSING_3D_GEOMETRY
      expect(() =>
        viewer.hydrateCoreDistanceMeasurements([
          {
            measurementRef: { id: "meas-blocked", revision: 1 },
            pointALps: SLICER_POINT_A,
            pointBLps: SLICER_POINT_B,
            distanceMm: 5.0,
            frameId: FRAME_ID,
          },
        ]),
      ).toThrowError(ViewerCapabilityError)

      try {
        viewer.hydrateCoreDistanceMeasurements([
          {
            measurementRef: { id: "meas-blocked", revision: 1 },
            pointALps: SLICER_POINT_A,
            pointBLps: SLICER_POINT_B,
            distanceMm: 5.0,
            frameId: FRAME_ID,
          },
        ])
      } catch (err) {
        expect(err).toBeInstanceOf(ViewerCapabilityError)
        expect((err as ViewerCapabilityError).code).toBe("MISSING_3D_GEOMETRY")
      }

      // Clicking in length mode on 2d-only produces 0 fake mm measurements and 0 commit hook calls
      viewer.setInteractionMode("length")
      const axialHost = container.querySelector(
        '[data-testid="ms-viewer-plane-axial"]',
      ) as HTMLElement
      mockElementRect(axialHost, 256, 256)
      axialHost.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, clientX: 56, clientY: 136 }),
      )
      axialHost.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, clientX: 120, clientY: 88 }),
      )
      expect(onCommitDistance).not.toHaveBeenCalled()
      expect(viewer.snapshot().distanceMeasurements).toHaveLength(0)
      expect(viewer.snapshot().telemetry.activeToolAnnotationCount).toBe(0)
    } finally {
      viewer.destroy()
      container.remove()
    }
  })

  it("enforces multi-instance ToolGroup isolation and strict 5-step teardown (0 listeners, 0 annotations, 0 toolGroups)", async () => {
    const containerA = document.createElement("div")
    const containerB = document.createElement("div")
    document.body.append(containerA, containerB)

    const viewerA = new ViewerController({
      container: containerA,
      dataSource: create3DFixture({ id: "vol-inst-a", revision: 1 }),
    })
    const viewerB = new ViewerController({
      container: containerB,
      dataSource: create3DFixture({ id: "vol-inst-b", revision: 1 }),
    })

    try {
      await viewerA.open({ id: "vol-inst-a", revision: 1 }, { waitForMpr: true })
      await viewerB.open({ id: "vol-inst-b", revision: 1 }, { waitForMpr: true })

      viewerA.setInteractionMode("length")
      viewerB.setInteractionMode("length")

      const hydA = viewerA.hydrateCoreDistanceMeasurements([
        {
          measurementRef: { id: "meas-inst-a", revision: 1 },
          pointALps: SLICER_POINT_A,
          pointBLps: SLICER_POINT_B,
          distanceMm: 5.0,
          frameId: FRAME_ID,
        },
      ])
      const hydB = viewerB.hydrateCoreDistanceMeasurements([
        {
          measurementRef: { id: "meas-inst-b", revision: 1 },
          pointALps: [0, 0, 0],
          pointBLps: [3, 4, 0],
          distanceMm: 5.0,
          frameId: FRAME_ID,
        },
      ])

      expect(hydA[0]!.uid).not.toBe(hydB[0]!.uid)
      expect(viewerA.snapshot().telemetry.activeToolGroupCount).toBe(1)
      expect(viewerB.snapshot().telemetry.activeToolGroupCount).toBe(1)
      expect(viewerA.snapshot().telemetry.activeToolAnnotationCount).toBe(1)
      expect(viewerB.snapshot().telemetry.activeToolAnnotationCount).toBe(1)

      // Destroy instance A -> A's resources drop strictly to 0, while instance B remains untouched!
      viewerA.destroy()

      const telA = viewerA.snapshot().telemetry
      expect(telA.activeListenerCount).toBe(0)
      expect(telA.activeToolAnnotationCount).toBe(0)
      expect(telA.activeToolGroupCount).toBe(0)
      expect(annotation.state.getAnnotation(hydA[0]!.uid)).toBeUndefined()

      // Instance B is completely unaffected!
      const telB = viewerB.snapshot().telemetry
      expect(telB.activeToolGroupCount).toBe(1)
      expect(telB.activeToolAnnotationCount).toBe(1)
      expect(annotation.state.getAnnotation(hydB[0]!.uid)).toBeTruthy()
      expect(viewerB.snapshot().distanceMeasurements).toHaveLength(1)

      // Now destroy instance B -> B's resources also drop strictly to 0!
      viewerB.destroy()
      const telBAfter = viewerB.snapshot().telemetry
      expect(telBAfter.activeListenerCount).toBe(0)
      expect(telBAfter.activeToolAnnotationCount).toBe(0)
      expect(telBAfter.activeToolGroupCount).toBe(0)
      expect(annotation.state.getAnnotation(hydB[0]!.uid)).toBeUndefined()
    } finally {
      viewerA.destroy()
      viewerB.destroy()
      containerA.remove()
      containerB.remove()
    }
  })

  it("executes strict 5-step teardown order before renderingEngine.destroy()", () => {
    const order: string[] = []
    const mgr = new CornerstoneDistanceToolManager({
      ownerId: "order-test",
      getFrameId: () => FRAME_ID,
      getVolumeRef: () => VOL_REF,
      getViewportElements: () => [],
      getViewportIds: () => ["vp-axial"],
      getRenderingEngineId: () => "eng-order-test",
      assertCanMeasure3D: () => {},
      onStateChange: () => {},
    })

    mgr.ensureToolGroup()
    const tgId = mgr.toolGroupId
    expect(ToolGroupManager.getToolGroup(tgId)).toBeTruthy()
    expect(mgr.getActiveToolGroupCount()).toBe(1)
    expect(mgr.getActiveListenerCount()).toBe(1)

    mgr.hydrateCoreMeasurements([
      {
        measurementRef: { id: "meas-order", revision: 1 },
        pointALps: SLICER_POINT_A,
        pointBLps: SLICER_POINT_B,
        distanceMm: 5.0,
        frameId: FRAME_ID,
      },
    ])
    expect(mgr.getActiveAnnotationCount()).toBe(1)

    const steps = mgr.teardown({
      onStep: (stepName) => order.push(stepName),
    })
    order.push("renderingEngine.destroy")

    expect(steps).toEqual([
      "1:cancel-active",
      "2:remove-annotations",
      "3:remove-listeners",
      "4:remove-viewports",
      "5:destroy-tool-group",
    ])
    expect(order).toEqual([
      "1:cancel-active",
      "2:remove-annotations",
      "3:remove-listeners",
      "4:remove-viewports",
      "5:destroy-tool-group",
      "renderingEngine.destroy",
    ])
    expect(ToolGroupManager.getToolGroup(tgId)).toBeUndefined()
    expect(mgr.getActiveListenerCount()).toBe(0)
    expect(mgr.getActiveAnnotationCount()).toBe(0)
    expect(mgr.getActiveToolGroupCount()).toBe(0)
  })
})
