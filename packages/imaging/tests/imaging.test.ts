// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import type { RegularGrid } from "@medical-spatial/contracts"
import {
  M0ViewerController,
  decomposeGridForCornerstone,
  lpsDirectionToAnatomicalLabel,
  type ViewerDatasetInput,
} from "../src/index.js"

function createViewportHostElements() {
  const root = document.createElement("div")
  const axial = document.createElement("div")
  const coronal = document.createElement("div")
  const sagittal = document.createElement("div")
  const surface3d = document.createElement("div")
  root.append(axial, coronal, sagittal, surface3d)
  document.body.append(root)
  return { root, elements: { axial, coronal, sagittal, surface3d } }
}

function makeSyntheticOverlappingDataset(): ViewerDatasetInput {
  const nx = 16
  const ny = 14
  const nz = 12
  const grid: RegularGrid = {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId: "synthetic-m0-frame",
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
  const ctRawData = new Int16Array(total)
  const liverMask = new Uint8Array(total)
  const tumorMask = new Uint8Array(total)

  let liverCount = 0
  let tumorCount = 0
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z)
        // Background air = 24 -> HU = -1000
        let raw = 24
        if (x >= 2 && x < 14 && y >= 2 && y < 12 && z >= 2 && z < 10) {
          liverMask[idx] = 1
          liverCount += 1
          raw = 1174 // +150 HU
        }
        // Overlapping Tumor completely inside Liver
        if (x >= 6 && x < 10 && y >= 5 && y < 9 && z >= 4 && z < 8) {
          tumorMask[idx] = 1
          tumorCount += 1
          raw = 1101 // +77 HU
        }
        ctRawData[idx] = raw
      }
    }
  }

  const voxelVol = 0.5 * 0.75 * 2.0
  const sliceRescale = Array.from({ length: nz }, () => ({
    rescaleSlope: 1.0,
    rescaleIntercept: -1024.0,
  }))

  return {
    caseId: "SYNTH-OVERLAP-01",
    grid,
    ctRawData,
    sliceRescale,
    initialCrosshairVoxel: [7, 6, 5],
    segments: [
      {
        segmentNumber: 1,
        label: "Liver",
        colorRgb: [66, 185, 131],
        maskData: liverMask,
        voxelCount: liverCount,
        volumeMm3: liverCount * voxelVol,
        volumeMl: (liverCount * voxelVol) / 1000,
        visible: true,
        opacity: 0.35,
      },
      {
        segmentNumber: 5,
        label: "Tumor_1",
        colorRgb: [239, 92, 92],
        maskData: tumorMask,
        voxelCount: tumorCount,
        volumeMm3: tumorCount * voxelVol,
        volumeMl: (tumorCount * voxelVol) / 1000,
        visible: true,
        opacity: 0.85,
      },
    ],
    surfaces: [
      {
        segmentNumber: 5,
        label: "Tumor_1",
        colorRgb: [239, 92, 92],
        vertices: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
        boundsLPS: { minLPS: [-97, -76.25, -292], maxLPS: [-95, -73.25, -284] },
        surfaceEnclosedVolumeMm3: 46.5,
        maskVolumeMm3: tumorCount * voxelVol,
      },
    ],
  }
}

describe("@medical-spatial/imaging", () => {
  it("decomposes RegularGrid into column-major Cornerstone/vtkImageData geometry", () => {
    const geom = decomposeGridForCornerstone({
      schemaVersion: 1,
      spatial: {
        kind: "patient",
        frameId: "frame-rot",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [10, 8, 6],
      voxelToWorld: [
        0, -0.75, 0, 12,
        0.5, 0, 0, -20,
        0, 0, 2.0, -40,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest",
      dtype: "int16",
    })
    expect(geom.dimensions).toEqual([10, 8, 6])
    expect(geom.origin).toEqual([12, -20, -40])
    expect(geom.spacing).toEqual([0.5, 0.75, 2.0])
    // col0 = (0, 1, 0), col1 = (-1, 0, 0), col2 = (0, 0, 1)
    expect(geom.direction).toEqual([0, 1, 0, -1, 0, 0, 0, 0, 1])
    expect(lpsDirectionToAnatomicalLabel([1, 0, 0])).toBe("L")
    expect(lpsDirectionToAnatomicalLabel([-1, 0, 0])).toBe("R")
    expect(lpsDirectionToAnatomicalLabel([0, -1, 0])).toBe("A")
    expect(lpsDirectionToAnatomicalLabel([0, 0, 1])).toBe("S")
  })

  it("preserves Tumor_1 voxel count and raw HU across W/L switch and hiding overlapping Liver", async () => {
    const { root, elements } = createViewportHostElements()
    const controller = new M0ViewerController(elements)
    const dataset = makeSyntheticOverlappingDataset()

    await controller.openDataset(dataset)
    const initial = controller.snapshot()
    expect(initial.quantitativeStatus.ready).toBe(true)
    expect(initial.crosshair?.voxelXYZ).toEqual([7, 6, 5])
    expect(initial.crosshair?.worldLPS).toEqual([-96.5, -75.5, -290])
    expect(initial.crosshair?.rawValue).toBe(1101)
    expect(initial.crosshair?.hu).toBe(77)
    expect(initial.crosshair?.hitSegments.map((s) => s.segmentNumber)).toEqual([
      1, 5,
    ])

    const initialTumor = initial.segments.find((s) => s.segmentNumber === 5)
    expect(initialTumor?.voxelCount).toBe(64)

    // Switch Window/Level preset AND hide overlapping Liver (#1)
    controller.setWindowPreset("bone")
    controller.setSegmentVisibility(1, false)

    const afterToggle = controller.snapshot()
    expect(afterToggle.windowLevel.presetId).toBe("bone")
    expect(
      afterToggle.segments.find((s) => s.segmentNumber === 1)?.visible,
    ).toBe(false)
    // Authoritative HU, hit membership, and Tumor_1 voxel count MUST remain 100% invariant
    expect(afterToggle.crosshair?.hu).toBe(77)
    expect(afterToggle.crosshair?.rawValue).toBe(1101)
    expect(
      afterToggle.crosshair?.hitSegments.map((s) => s.segmentNumber),
    ).toEqual([1, 5])
    expect(
      afterToggle.segments.find((s) => s.segmentNumber === 5)?.voxelCount,
    ).toBe(64)

    controller.dispose()
    const afterDispose = controller.getResourceSnapshot()
    expect(afterDispose.cornerstoneCachedVolumeCount).toBe(0)
    expect(afterDispose.cornerstoneCacheBytes).toBe(0)
    expect(afterDispose.surfaceGpuBytes).toBe(0)
    expect(afterDispose.maskBufferBytes).toBe(0)
    root.remove()
  })

  it("blocks quantitative readouts explicitly when required inputs are missing", async () => {
    const { root, elements } = createViewportHostElements()
    const controller = new M0ViewerController(elements)

    controller.openMissingInput(["ctVolume", "segmentMasks"])
    const blocked = controller.snapshot()
    expect(blocked.quantitativeStatus.ready).toBe(false)
    expect(blocked.quantitativeStatus.reasonCode).toBe(
      "QUANTITATIVE_BLOCKED_MISSING_INPUT",
    )
    expect(blocked.crosshair).toBeNull()
    expect(blocked.segments).toEqual([])

    // Also verify incomplete dataset triggers quantitative block instead of displaying 0
    const badDataset = makeSyntheticOverlappingDataset()
    await controller.openDataset({
      ...badDataset,
      ctRawData: new Int16Array(10), // truncated!
    })
    const truncatedState = controller.snapshot()
    expect(truncatedState.quantitativeStatus.ready).toBe(false)
    expect(truncatedState.quantitativeStatus.reasonCode).toBe(
      "QUANTITATIVE_BLOCKED_MISSING_INPUT",
    )
    expect(truncatedState.crosshair).toBeNull()

    controller.dispose()
    root.remove()
  })
})
