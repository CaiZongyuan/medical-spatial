// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it } from "vitest"
import type { RegularGrid } from "@medical-spatial/contracts"
import { MedicalMprViewport } from "../src/components/MedicalMprViewport"
import {
  STUDIO_WINDOW_PRESETS,
  formatIntensityReadout,
  getWindowPresetsForStudy,
} from "../src/lib/studio-mpr-geometry"
import type { StudioVolumeStore } from "../src/lib/studio-volume-store"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

function makeMriGrid(): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      schemaVersion: 1,
      kind: "patient",
      frameId: "frame-studio-mri-t1",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [8, 8, 4],
    voxelToWorld: [
      1.0, 0, 0, -4,
      0, 1.0, 0, -4,
      0, 0, 2.0, -4,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "float32",
  }
}

describe("Ticket D4 Stage 1 — Studio Non-HU MRI Windowing & Intensity Readout", () => {
  it("selects MRI 鲁棒窗 presets for MR/non-HU studies and preserves CT presets for CT/HU studies", () => {
    const ctPresets = getWindowPresetsForStudy({
      modality: "CT",
      intensityUnit: "HU",
    })
    expect(ctPresets).toEqual(STUDIO_WINDOW_PRESETS)

    const mriRobustPresets = getWindowPresetsForStudy({
      modality: "MR",
      intensityUnit: "signal",
      displayWindow: {
        recommendedWindowWidth: 640,
        recommendedWindowLevel: 320,
        robustMin: 0,
        robustMax: 640,
        source: "robust_center50_p2_p98",
      },
    })
    expect(mriRobustPresets[0]?.id).toBe("mri-robust")
    expect(mriRobustPresets[0]?.label).toBe("MRI 鲁棒窗")
    expect(mriRobustPresets[0]?.width).toBe(640)
    expect(mriRobustPresets[0]?.level).toBe(320)

    const mriCalPresets = getWindowPresetsForStudy({
      modality: "MR",
      intensityUnit: "arbitrary",
      displayWindow: {
        calMin: 0.1,
        calMax: 0.9,
        recommendedWindowWidth: 0.8,
        recommendedWindowLevel: 0.5,
        source: "cal_minmax",
      },
    })
    expect(mriCalPresets[0]?.label).toBe("MRI 校准窗")
    expect(mriCalPresets[0]?.width).toBeCloseTo(0.8, 3)
    expect(mriCalPresets[0]?.level).toBeCloseTo(0.5, 3)

    // Small-dynamic-range DWI ADC (e.g. 0..0.0004 mm^2/s) MUST NEVER round width to 0!
    const adcPresets = getWindowPresetsForStudy({
      modality: "MR",
      intensityUnit: "mm^2/s",
      displayWindow: {
        recommendedWindowWidth: 0.0004,
        recommendedWindowLevel: 0.0002,
        source: "robust_center50_p2_p98",
      },
    })
    expect(adcPresets[0]?.width).toBeGreaterThan(0)
    expect(adcPresets[0]?.width).toBeCloseTo(0.0004, 6)
    expect(adcPresets[1]?.width).toBeGreaterThan(0)
    expect(adcPresets[2]?.width).toBeGreaterThan(0)
  })

  it("formats CT intensities as HU and never labels MRI/non-HU intensities as HU", () => {
    expect(formatIntensityReadout(42.4, "HU", "CT")).toBe("42 HU")
    expect(formatIntensityReadout(42.4, undefined, "CT")).toBe("42 HU")
    expect(formatIntensityReadout(512.3, "signal", "MR")).toBe("512 signal")
    expect(formatIntensityReadout(0.742, "arbitrary", "MR")).toBe("0.74 a.u.")
    expect(formatIntensityReadout(0.00042, "mm^2/s", "MR")).toBe("0.00042 mm^2/s")
    expect(formatIntensityReadout(180, null, "MR")).toBe("180 a.u.")
    expect(formatIntensityReadout(512.3, "signal", "MR")).not.toContain("HU")
  })

  it("renders non-HU MRI hover telemetry with signal unit (never HU) and fractional W/L", () => {
    const grid = makeMriGrid()
    const sliceValues = new Float32Array(64).fill(0.75)
    const mockStore = {
      grid,
      ensureAxialSlice: async () => undefined,
      ensureAxialMaskSlice: async () => undefined,
      extractPlaneHu: () => sliceValues,
      extractPlaneMask: () => null,
      isVolumeReady: () => true,
    } as unknown as StudioVolumeStore

    const host = document.createElement("div")
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() => {
        root.render(
          React.createElement(MedicalMprViewport, {
            store: mockStore,
            plane: "axial",
            isPrimary: true,
            activeTool: "crosshair",
            crosshairVoxel: [4, 4, 2],
            zoom: 1,
            pan: [0, 0],
            windowWidth: 0.8,
            windowLevel: 0.5,
            modality: "MR",
            intensityUnit: "signal",
            brushRadiusMm: 5,
            segmentationRef: null,
            selectedSegmentId: null,
            segmentLayers: [],
            showOverlay: false,
            canEdit: false,
            unconfirmedPreviews: [],
            pendingContour: null,
            activeContourPoints: [],
            storeRevision: 1,
            viewportRevision: 1,
            onCrosshairChange: () => undefined,
            onSliceStep: () => undefined,
            onZoomChange: () => undefined,
            onPanChange: () => undefined,
            onWindowLevelChange: () => undefined,
          }),
        )
      })

      const topRightHud = host.querySelector('[data-testid="hud-topright-axial"]')
      expect(topRightHud?.textContent).toContain("0.80/0.50")

      const canvas = host.querySelector(
        '[data-testid="axial-slice-canvas"]',
      ) as HTMLCanvasElement
      expect(canvas).not.toBeNull()
      // Mock bounding box so pointerMove resolves cleanly onto image pixels
      canvas.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        width: 400,
        height: 400,
        right: 400,
        bottom: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })

      act(() => {
        canvas.dispatchEvent(
          new PointerEvent("pointermove", {
            clientX: 200,
            clientY: 200,
            bubbles: true,
          }),
        )
      })

      const hoverHud = host.querySelector('[data-testid="hud-hover-hu-axial"]')
      expect(hoverHud?.textContent).toContain("0.75 signal")
      expect(hoverHud?.textContent).not.toContain("HU")
    } finally {
      act(() => {
        root.unmount()
      })
      host.remove()
    }
  })
})
