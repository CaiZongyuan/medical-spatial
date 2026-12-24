// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import type { ArtifactRef, RegularGrid } from "@medical-spatial/contracts"
import {
  M0ViewerController,
  mountViewer,
  type ViewerAxialSliceData,
  type ViewerDataSource,
  type ViewerVolumeDescriptor,
} from "../src/index.js"

const MRI_VOL_REF: ArtifactRef = { id: "vol-t1-mri", revision: 1 }
const CT_VOL_REF: ArtifactRef = { id: "vol-ct-compat", revision: 1 }

function makeGrid(dtype: RegularGrid["dtype"], frameId: string): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [8, 8, 4],
    voxelToWorld: [
      1.0, 0, 0, -4.0,
      0, 1.0, 0, -4.0,
      0, 0, 2.0, -4.0,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype,
  }
}

describe("Ticket D4 Stage 1 — Non-HU MRI Generalization in @medical-spatial/imaging", () => {
  it("ViewerController supports float32 MR volumes with non-HU intensityUnit, fractional displayWindow, and hu=null", async () => {
    const grid = makeGrid("float32", "frame-mri-t1")
    const [nx, ny, nz] = grid.dimensionsXYZ
    const total = nx * ny * nz
    const voxels = new Float32Array(total)
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          voxels[x + nx * (y + ny * z)] = x < 4 ? 0.15 : 0.85
        }
      }
    }
    // Set crosshair center (4, 4, 2) to a distinct fractional signal
    voxels[4 + nx * (4 + ny * 2)] = 0.725

    const dataSource: ViewerDataSource = {
      async getVolumeMetadata(): Promise<ViewerVolumeDescriptor> {
        return {
          volumeRef: MRI_VOL_REF,
          name: "T1 Structural MRI",
          modality: "MR",
          intensityUnit: "signal",
          displayWindow: {
            calMin: null,
            calMax: null,
            robustMin: 0.1,
            robustMax: 0.9,
            recommendedWindowWidth: 0.8,
            recommendedWindowLevel: 0.5,
            source: "robust_center50_p2_p98",
          },
          grid,
          defaultRescaleSlope: 1.0,
          defaultRescaleIntercept: 0.0,
          initialCrosshairVoxel: [4, 4, 2],
        }
      },
      async readAxialSlice(_vol, z): Promise<ViewerAxialSliceData> {
        const start = z * nx * ny
        const slice = voxels.slice(start, start + nx * ny)
        return {
          sliceIndex: z,
          width: nx,
          height: ny,
          dtype: "float32",
          rawValues: slice,
          rescaleSlope: 1.0,
          rescaleIntercept: 0.0,
          byteLength: slice.byteLength,
        }
      },
    }

    const container = document.createElement("div")
    document.body.append(container)
    const viewer = mountViewer({ container, dataSource })
    try {
      const state = await viewer.open(MRI_VOL_REF, { waitForMpr: true })
      expect(state.modality).toBe("MR")
      expect(state.intensityUnit).toBe("signal")
      // Auto-applied displayWindow from NIfTI robust center-50% p2-p98
      expect(state.windowLevel.width).toBeCloseTo(0.8, 5)
      expect(state.windowLevel.level).toBeCloseTo(0.5, 5)
      expect(state.windowLevel.presetId).toBe("robust-auto")

      // MRI intensities MUST NEVER be falsely labeled as HU
      expect(state.crosshair).not.toBeNull()
      expect(state.crosshair?.hu).toBeNull()
      expect(state.crosshair?.calibratedValue).toBeCloseTo(0.725, 5)
      expect(state.crosshair?.intensityUnit).toBe("signal")

      const probe = viewer.probePlaneLandmarks()
      expect(probe.axial.hu).toBeNull()
      expect(probe.axial.calibratedValue).toBeCloseTo(0.725, 5)
      expect(probe.axial.intensityUnit).toBe("signal")

      // Fractional float32 window width (0.8 < 1.0) MUST render distinct grayscale pixels!
      const darkPx = viewer.getCanvasPixelRgba("axial", 1, 4)
      const brightPx = viewer.getCanvasPixelRgba("axial", 6, 4)
      expect(darkPx).not.toBeNull()
      expect(brightPx).not.toBeNull()
      expect((brightPx?.[0] ?? 0) - (darkPx?.[0] ?? 0)).toBeGreaterThan(150)
    } finally {
      viewer.dispose()
      container.remove()
    }
  })

  it("ViewerController preserves full CT/HU backward compatibility when modality & intensityUnit are omitted", async () => {
    const grid = makeGrid("int16", "frame-ct-compat")
    const [nx, ny, nz] = grid.dimensionsXYZ
    const voxels = new Int16Array(nx * ny * nz)
    voxels.fill(1074) // 1074 * 1 + (-1024) = +50 HU

    const dataSource: ViewerDataSource = {
      async getVolumeMetadata(): Promise<ViewerVolumeDescriptor> {
        return {
          volumeRef: CT_VOL_REF,
          grid,
          defaultRescaleSlope: 1.0,
          defaultRescaleIntercept: -1024.0,
          initialCrosshairVoxel: [3, 3, 2],
        }
      },
      async readAxialSlice(_vol, z): Promise<ViewerAxialSliceData> {
        const start = z * nx * ny
        const slice = voxels.slice(start, start + nx * ny)
        return {
          sliceIndex: z,
          width: nx,
          height: ny,
          dtype: "int16",
          rawValues: slice,
          rescaleSlope: 1.0,
          rescaleIntercept: -1024.0,
          byteLength: slice.byteLength,
        }
      },
    }

    const container = document.createElement("div")
    document.body.append(container)
    const viewer = mountViewer({ container, dataSource })
    try {
      const state = await viewer.open(CT_VOL_REF, { waitForMpr: true })
      expect(state.modality).toBe("CT")
      expect(state.intensityUnit).toBe("HU")
      expect(state.crosshair?.hu).toBe(50)
      expect(state.crosshair?.calibratedValue).toBe(50)
      expect(state.crosshair?.intensityUnit).toBe("HU")
    } finally {
      viewer.dispose()
      container.remove()
    }
  })

  it("M0ViewerController supports MR non-HU dataset without mislabeling hu", async () => {
    const grid = makeGrid("float32", "frame-m0-mri")
    const [nx, ny, nz] = grid.dimensionsXYZ
    const total = nx * ny * nz
    const mriData = new Float32Array(total).fill(312.5)
    const brainMask = new Uint8Array(total).fill(1)

    const mkHost = () => {
      const el = document.createElement("div")
      document.body.append(el)
      return el
    }
    const elements = {
      axial: mkHost(),
      coronal: mkHost(),
      sagittal: mkHost(),
      surface3d: mkHost(),
    }

    const ctrl = new M0ViewerController(elements)
    try {
      await ctrl.openDataset({
        caseId: "case-mri-t1",
        grid,
        ctRawData: mriData,
        modality: "MR",
        intensityUnit: "signal",
        displayWindow: { width: 500, level: 250, presetId: "mri-robust" },
        sliceRescale: Array.from({ length: nz }, () => ({
          rescaleSlope: 1,
          rescaleIntercept: 0,
        })),
        segments: [
          {
            segmentNumber: 1,
            label: "Brain",
            colorRgb: [60, 180, 255],
            maskData: brainMask,
            voxelCount: total,
            volumeMm3: total * 2,
            volumeMl: (total * 2) / 1000,
          },
        ],
        initialCrosshairVoxel: [2, 2, 1],
      })

      const snap = ctrl.snapshot()
      expect(snap.modality).toBe("MR")
      expect(snap.intensityUnit).toBe("signal")
      expect(snap.windowLevel).toEqual({
        presetId: "mri-robust",
        width: 500,
        level: 250,
      })
      expect(snap.crosshair?.hu).toBeNull()
      expect(snap.crosshair?.calibratedValue).toBeCloseTo(312.5, 4)
      expect(snap.crosshair?.intensityUnit).toBe("signal")

      // Switching from MRI (custom displayWindow) to CT without displayWindow MUST reset W/L to CT defaults
      await ctrl.openDataset({
        caseId: "case-ct-after-mri",
        grid: makeGrid("int16", "frame-m0-ct"),
        ctRawData: new Int16Array(total).fill(50),
        sliceRescale: Array.from({ length: nz }, () => ({
          rescaleSlope: 1,
          rescaleIntercept: 0,
        })),
        segments: [
          {
            segmentNumber: 1,
            label: "Liver",
            colorRgb: [200, 100, 80],
            maskData: brainMask,
            voxelCount: total,
            volumeMm3: total * 2,
            volumeMl: (total * 2) / 1000,
          },
        ],
      })
      const ctSnap = ctrl.snapshot()
      expect(ctSnap.modality).toBe("CT")
      expect(ctSnap.intensityUnit).toBe("HU")
      expect(ctSnap.windowLevel.width).toBe(150)
      expect(ctSnap.windowLevel.level).toBe(30)
      expect(ctSnap.crosshair?.hu).toBe(50)
    } finally {
      ctrl.dispose()
      Object.values(elements).forEach((el) => el.remove())
    }
  })

  it("ViewerController resets W/L to CT defaults when opening CT without displayWindow after MRI", async () => {
    const mriGrid = makeGrid("float32", "frame-mri-seq")
    const ctGrid = makeGrid("int16", "frame-ct-seq")
    const [nx, ny, nz] = mriGrid.dimensionsXYZ
    const mriVoxels = new Float32Array(nx * ny * nz).fill(0.5)
    const ctVoxels = new Int16Array(nx * ny * nz).fill(40)

    const dataSource: ViewerDataSource = {
      async getVolumeMetadata(vol): Promise<ViewerVolumeDescriptor> {
        if (vol.id === MRI_VOL_REF.id) {
          return {
            volumeRef: MRI_VOL_REF,
            modality: "MR",
            intensityUnit: "signal",
            displayWindow: {
              recommendedWindowWidth: 0.8,
              recommendedWindowLevel: 0.5,
              source: "robust_center50_p2_p98",
            },
            grid: mriGrid,
          }
        }
        return {
          volumeRef: CT_VOL_REF,
          grid: ctGrid,
        }
      },
      async readAxialSlice(vol, z): Promise<ViewerAxialSliceData> {
        const start = z * nx * ny
        if (vol.id === MRI_VOL_REF.id) {
          const sl = mriVoxels.slice(start, start + nx * ny)
          return {
            sliceIndex: z,
            width: nx,
            height: ny,
            dtype: "float32",
            rawValues: sl,
            rescaleSlope: 1,
            rescaleIntercept: 0,
            byteLength: sl.byteLength,
          }
        }
        const sl = ctVoxels.slice(start, start + nx * ny)
        return {
          sliceIndex: z,
          width: nx,
          height: ny,
          dtype: "int16",
          rawValues: sl,
          rescaleSlope: 1,
          rescaleIntercept: 0,
          byteLength: sl.byteLength,
        }
      },
    }

    const container = document.createElement("div")
    document.body.append(container)
    const viewer = mountViewer({ container, dataSource })
    try {
      const mriState = await viewer.open(MRI_VOL_REF, { waitForMpr: true })
      expect(mriState.windowLevel.width).toBeCloseTo(0.8, 5)
      expect(mriState.windowLevel.level).toBeCloseTo(0.5, 5)

      const ctState = await viewer.open(CT_VOL_REF, { waitForMpr: true })
      expect(ctState.modality).toBe("CT")
      expect(ctState.intensityUnit).toBe("HU")
      expect(ctState.windowLevel.width).toBe(400)
      expect(ctState.windowLevel.level).toBe(40)
      expect(ctState.windowLevel.presetId).toBe("soft-tissue")
    } finally {
      viewer.dispose()
      container.remove()
    }
  })
})
