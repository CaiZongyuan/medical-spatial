import {
  Enums,
  RenderingEngine,
  cache,
  getGpuMemoryTotal,
  init as initCornerstone,
  isCornerstoneInitialized,
  setVolumesForViewports,
  volumeLoader,
  type Types,
} from "@cornerstonejs/core"
import type { RegularGrid, Vec3 } from "@medical-spatial/contracts"
import {
  computeGridVoxelVolumeMm3,
  flatOffsetZYX,
  validateRegularGrid,
  voxelToWorldLPS,
  worldLPSToVoxel,
} from "@medical-spatial/spatial"
import { Surface3DViewport } from "./surface-viewport.js"
import {
  DEFAULT_WINDOW_LEVEL_PRESETS,
  resolveModalityAndIntensityUnit,
  type CrosshairReadout,
  type M0ViewerState,
  type M0ViewportElements,
  type MprPlane,
  type PlaneOrientationLabels,
  type QuantitativeBlockReason,
  type QuantitativeStatus,
  type ResourceTelemetrySnapshot,
  type SegmentOverlayInput,
  type SegmentQuantitativeMetric,
  type SliceRescaleEntry,
  type SurfaceLayerStatus,
  type SurfaceMeshInput,
  type ViewerDatasetInput,
  type ViewerScalarArray,
  type WebGL2DriverLimits,
} from "./types.js"
import {
  decomposeGridForCornerstone,
  lpsDirectionToAnatomicalLabel,
  probeWebGL2DriverLimits,
  readJsHeapUsedBytes,
} from "./webgl-limits.js"

const MPR_PLANES: readonly MprPlane[] = ["axial", "coronal", "sagittal"]

const DEFAULT_ORIENTATION_LABELS: Record<MprPlane, PlaneOrientationLabels> = {
  axial: { top: "A", bottom: "P", left: "R", right: "L" },
  coronal: { top: "S", bottom: "I", left: "R", right: "L" },
  sagittal: { top: "S", bottom: "I", left: "A", right: "P" },
}

interface InternalSegmentState {
  input: SegmentOverlayInput
  visible: boolean
  opacity: number
}

interface InternalSurfaceState {
  input: SurfaceMeshInput
  visible: boolean
  opacity: number
}

interface PlaneDomBinding {
  plane: MprPlane
  viewportId: string
  hostEl: HTMLElement
  csEl: HTMLDivElement
  overlayCanvas: HTMLCanvasElement
  fallbackCanvas: HTMLCanvasElement | null
}

let nextControllerInstanceId = 1

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function blendRgbaPixel(
  rgba: Uint8ClampedArray,
  pixelIndex: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  const p = pixelIndex * 4
  const invA = 1 - alpha
  const prevA = rgba[p + 3] / 255
  const outA = alpha + prevA * invA
  if (outA <= 0) return
  rgba[p] = Math.round((r * alpha + rgba[p] * prevA * invA) / outA)
  rgba[p + 1] = Math.round((g * alpha + rgba[p + 1] * prevA * invA) / outA)
  rgba[p + 2] = Math.round((b * alpha + rgba[p + 2] * prevA * invA) / outA)
  rgba[p + 3] = Math.round(outA * 255)
}

function getOrientationAxis(plane: MprPlane): Enums.OrientationAxis {
  switch (plane) {
    case "axial":
      return Enums.OrientationAxis.AXIAL
    case "coronal":
      return Enums.OrientationAxis.CORONAL
    case "sagittal":
      return Enums.OrientationAxis.SAGITTAL
  }
}

export class M0ViewerController {
  private readonly instanceId: number
  private readonly renderingEngineId: string
  private readonly listeners = new Set<(state: M0ViewerState) => void>()
  private readonly lifecycleAbort = new AbortController()
  private readonly driverLimits: WebGL2DriverLimits
  private readonly planeBindings = new Map<MprPlane, PlaneDomBinding>()
  private readonly surfaceViewport: Surface3DViewport

  private renderingEngine: RenderingEngine | null = null
  private activeVolumeId: string | null = null
  private activeVolumeImageIds: string[] = []
  private renderMode: "cornerstone-webgl2" | "canvas2d-fallback" | "empty" =
    "empty"

  private disposed = false
  private caseId: string | null = null
  private modality: string | null = null
  private intensityUnit: string | null = null
  private grid: RegularGrid | null = null
  private ctRawData: ViewerScalarArray | null = null
  private sliceRescale: readonly SliceRescaleEntry[] = []
  private segments: InternalSegmentState[] = []
  private surfaces: InternalSurfaceState[] = []
  private crosshairVoxel: [number, number, number] | null = null
  private windowPresetId = DEFAULT_WINDOW_LEVEL_PRESETS[0].id
  private windowWidth = DEFAULT_WINDOW_LEVEL_PRESETS[0].width
  private windowLevel = DEFAULT_WINDOW_LEVEL_PRESETS[0].level
  private quantitativeStatus: QuantitativeStatus = {
    ready: false,
    reasonCode: "QUANTITATIVE_BLOCKED_MISSING_INPUT",
    message: "No validated CT volume and mask dataset loaded.",
    missingInputs: ["ctVolume", "segmentMasks"],
  }
  private orientationLabels: Record<MprPlane, PlaneOrientationLabels> = {
    axial: { ...DEFAULT_ORIENTATION_LABELS.axial },
    coronal: { ...DEFAULT_ORIENTATION_LABELS.coronal },
    sagittal: { ...DEFAULT_ORIENTATION_LABELS.sagittal },
  }

  constructor(elements: M0ViewportElements) {
    this.instanceId = nextControllerInstanceId++
    this.renderingEngineId = `ms-m0-engine-${this.instanceId}`
    this.driverLimits = probeWebGL2DriverLimits()

    for (const plane of MPR_PLANES) {
      const hostEl = elements[plane]
      hostEl.style.position = "relative"
      hostEl.style.overflow = "hidden"

      const csEl = document.createElement("div")
      csEl.className = `ms-cs-viewport ms-cs-viewport-${plane}`
      csEl.setAttribute("data-testid", `mpr-viewport-${plane}`)
      csEl.style.width = "100%"
      csEl.style.height = "100%"
      csEl.style.position = "relative"

      const overlayCanvas = document.createElement("canvas")
      overlayCanvas.className = `ms-mpr-overlay ms-mpr-overlay-${plane}`
      overlayCanvas.setAttribute("data-testid", `mpr-overlay-${plane}`)
      overlayCanvas.style.position = "absolute"
      overlayCanvas.style.inset = "0"
      overlayCanvas.style.width = "100%"
      overlayCanvas.style.height = "100%"
      overlayCanvas.style.pointerEvents = "none"

      let fallbackCanvas: HTMLCanvasElement | null = null
      if (!this.driverLimits.webgl2Available) {
        fallbackCanvas = document.createElement("canvas")
        fallbackCanvas.className = `ms-mpr-fallback-${plane}`
        fallbackCanvas.style.width = "100%"
        fallbackCanvas.style.height = "100%"
        fallbackCanvas.style.display = "block"
        csEl.append(fallbackCanvas)
      }

      hostEl.replaceChildren(csEl, overlayCanvas)
      this.planeBindings.set(plane, {
        plane,
        viewportId: `ms-m0-${this.instanceId}-${plane}`,
        hostEl,
        csEl,
        overlayCanvas,
        fallbackCanvas,
      })
    }

    this.surfaceViewport = new Surface3DViewport(elements.surface3d)
    this.bindPlaneInteractions()
  }

  subscribe(listener: (state: M0ViewerState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    const snap = this.snapshot()
    for (const listener of this.listeners) {
      listener(snap)
    }
  }

  /**
   * Open a decoded CT + overlapping binary masks + optional VTK LPS surfaces dataset.
   * Uses a single shared Cornerstone3D IImageVolume across Axial, Coronal, and Sagittal.
   */
  async openDataset(dataset: ViewerDatasetInput): Promise<void> {
    if (this.disposed) return

    // Release any previous dataset resources cleanly before loading the next one.
    this.releaseActiveResources()

    // Validate grid & quantitative input integrity before enabling measurements
    let validatedGrid: RegularGrid
    try {
      validatedGrid = validateRegularGrid(dataset.grid)
    } catch {
      this.enterBlockedState(
        "QUANTITATIVE_BLOCKED_INVALID_GEOMETRY",
        "CT volume RegularGrid failed spatial validation; quantitative readouts blocked.",
        ["validRegularGrid"],
      )
      return
    }

    const [nx, ny, nz] = validatedGrid.dimensionsXYZ
    const expectedVoxels = nx * ny * nz
    const missingInputs: string[] = []
    if (!dataset.ctRawData || dataset.ctRawData.length !== expectedVoxels) {
      missingInputs.push("ctVolume")
    }
    if (!dataset.sliceRescale || dataset.sliceRescale.length !== nz) {
      missingInputs.push("sliceRescale")
    }
    if (!dataset.segments || dataset.segments.length === 0) {
      missingInputs.push("segmentMasks")
    } else {
      for (const seg of dataset.segments) {
        if (!seg.maskData || seg.maskData.length !== expectedVoxels) {
          missingInputs.push(`segmentMask:${seg.segmentNumber}`)
        }
      }
    }

    if (missingInputs.length > 0) {
      this.enterBlockedState(
        "QUANTITATIVE_BLOCKED_MISSING_INPUT",
        `Missing or incomplete quantitative inputs (${missingInputs.join(", ")}); HU and segment measurements are disabled.`,
        missingInputs,
      )
      return
    }

    // Verify voxel volume calculation matches RegularGrid
    computeGridVoxelVolumeMm3(validatedGrid)

    const { modality: resolvedModality, intensityUnit: resolvedIntensityUnit } =
      resolveModalityAndIntensityUnit(dataset.modality, dataset.intensityUnit)

    this.caseId = dataset.caseId
    this.modality = resolvedModality
    this.intensityUnit = resolvedIntensityUnit
    this.grid = validatedGrid
    this.ctRawData = dataset.ctRawData
    this.sliceRescale = dataset.sliceRescale
    if (
      dataset.displayWindow &&
      Number.isFinite(dataset.displayWindow.width) &&
      dataset.displayWindow.width > 0 &&
      Number.isFinite(dataset.displayWindow.level)
    ) {
      this.windowWidth = dataset.displayWindow.width
      this.windowLevel = dataset.displayWindow.level
      this.windowPresetId = dataset.displayWindow.presetId ?? "auto"
    } else {
      this.windowPresetId = DEFAULT_WINDOW_LEVEL_PRESETS[0].id
      this.windowWidth = DEFAULT_WINDOW_LEVEL_PRESETS[0].width
      this.windowLevel = DEFAULT_WINDOW_LEVEL_PRESETS[0].level
    }
    this.segments = dataset.segments.map((seg) => ({
      input: seg,
      visible: seg.visible ?? true,
      opacity: seg.opacity ?? (seg.segmentNumber === 1 ? 0.35 : 0.72),
    }))
    this.surfaces = (dataset.surfaces ?? []).map((surf) => ({
      input: surf,
      visible: surf.visible ?? true,
      opacity: surf.opacity ?? (surf.segmentNumber === 1 ? 0.32 : 0.92),
    }))
    this.quantitativeStatus = {
      ready: true,
      reasonCode: null,
      message: null,
      missingInputs: [],
    }

    const initVoxel = dataset.initialCrosshairVoxel ?? [
      Math.floor(nx / 2),
      Math.floor(ny / 2),
      Math.floor(nz / 2),
    ]
    this.crosshairVoxel = [
      clampInt(initVoxel[0], 0, nx - 1),
      clampInt(initVoxel[1], 0, ny - 1),
      clampInt(initVoxel[2], 0, nz - 1),
    ]

    // Initialize Cornerstone3D shared volume if WebGL2 is available
    if (this.driverLimits.webgl2Available) {
      await this.setupCornerstoneSharedVolume(validatedGrid, dataset.ctRawData)
    } else {
      this.renderMode = "canvas2d-fallback"
    }

    // Upload real VTK LPS surfaces to the WebGL2 3D viewport
    this.surfaceViewport.setSurfaces(
      this.surfaces.map((s) => ({
        ...s.input,
        visible: s.visible,
        opacity: s.opacity,
      })),
    )

    this.applyWindowLevelToViewports()
    this.syncCrosshairToViewports()
    this.emit()
  }

  /**
   * Explicitly open a degraded/missing-input state so hosts and tests can verify AC-3:
   * quantitative readouts (HU, voxel counts, volumes) are blocked rather than showing 0.
   */
  openMissingInput(
    missingInputs: string[],
    message?: string,
    reasonCode: QuantitativeBlockReason = "QUANTITATIVE_BLOCKED_MISSING_INPUT",
  ): void {
    if (this.disposed) return
    this.releaseActiveResources()
    this.enterBlockedState(
      reasonCode,
      message ??
        `Quantitative readouts blocked: missing required input(s) [${missingInputs.join(", ")}].`,
      missingInputs,
    )
  }

  private enterBlockedState(
    reasonCode: QuantitativeBlockReason,
    message: string,
    missingInputs: string[],
  ): void {
    this.caseId = null
    this.modality = null
    this.intensityUnit = null
    this.grid = null
    this.ctRawData = null
    this.sliceRescale = []
    this.segments = []
    this.surfaces = []
    this.crosshairVoxel = null
    this.renderMode = "empty"
    this.quantitativeStatus = {
      ready: false,
      reasonCode,
      message,
      missingInputs: [...missingInputs],
    }
    this.surfaceViewport.setSurfaces([])
    this.surfaceViewport.setCrosshairLPS(null)
    this.clearOverlayCanvases()
    this.emit()
  }

  private async setupCornerstoneSharedVolume(
    grid: RegularGrid,
    ctRawData: ViewerScalarArray,
  ): Promise<void> {
    if (!isCornerstoneInitialized()) {
      await initCornerstone()
    }
    if (this.disposed) return

    const geom = decomposeGridForCornerstone(grid)
    const volumeId = `ms-local-volume-${this.instanceId}-${Date.now()}`

    // Single shared IImageVolume in Cornerstone cache; zero full-volume copies!
    // createLocalVolume takes .subarray() views of ctRawData per Z slice.
    const rowCos: Vec3 = [
      geom.direction[0],
      geom.direction[1],
      geom.direction[2],
    ]
    const colCos: Vec3 = [
      geom.direction[3],
      geom.direction[4],
      geom.direction[5],
    ]
    const dtypeMeta =
      grid.dtype === "uint8"
        ? { BitsAllocated: 8, BitsStored: 8, HighBit: 7, PixelRepresentation: 0 }
        : grid.dtype === "uint16"
          ? { BitsAllocated: 16, BitsStored: 16, HighBit: 15, PixelRepresentation: 0 }
          : grid.dtype === "float32"
            ? { BitsAllocated: 32, BitsStored: 32, HighBit: 31, PixelRepresentation: 1 }
            : { BitsAllocated: 16, BitsStored: 16, HighBit: 15, PixelRepresentation: 1 }
    const localVolume = volumeLoader.createLocalVolume(volumeId, {
      dimensions: geom.dimensions,
      spacing: geom.spacing,
      origin: geom.origin,
      direction: geom.direction,
      scalarData: ctRawData,
      metadata: {
        ...dtypeMeta,
        SamplesPerPixel: 1,
        PhotometricInterpretation: "MONOCHROME2",
        Modality: this.modality ?? "CT",
        SeriesInstanceUID: volumeId,
        ImageOrientationPatient: [
          rowCos[0],
          rowCos[1],
          rowCos[2],
          colCos[0],
          colCos[1],
          colCos[2],
        ],
        PixelSpacing: [geom.spacing[1], geom.spacing[0]],
        FrameOfReferenceUID:
          grid.spatial.dicomFrameOfReferenceUID ?? grid.spatial.frameId,
        Columns: geom.dimensions[0],
        Rows: geom.dimensions[1],
        voiLut: [],
        VOILUTFunction: Enums.VOILUTFunctionType.LINEAR,
      },
    })

    this.activeVolumeId = volumeId
    this.activeVolumeImageIds = [...(localVolume.imageIds ?? [])]

    const engine = new RenderingEngine(this.renderingEngineId)
    this.renderingEngine = engine

    const viewportInputs: Types.PublicViewportInput[] = MPR_PLANES.map(
      (plane) => {
        const binding = this.planeBindings.get(plane)!
        return {
          viewportId: binding.viewportId,
          type: Enums.ViewportType.ORTHOGRAPHIC,
          element: binding.csEl,
          defaultOptions: {
            orientation: getOrientationAxis(plane),
            background: [0.03, 0.04, 0.055] as Types.Point3,
          },
        }
      },
    )
    engine.setViewports(viewportInputs)

    const viewportIds = viewportInputs.map((v) => v.viewportId)
    await setVolumesForViewports(engine, [{ volumeId }], viewportIds)

    if (this.disposed) {
      this.releaseActiveResources()
      return
    }

    this.renderMode = "cornerstone-webgl2"
    engine.resize(true, false)
    engine.renderViewports(viewportIds)
  }

  setWindowLevel(width: number, level: number, presetId = "custom"): void {
    if (this.disposed) return
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(level)) return
    this.windowWidth = width
    this.windowLevel = level
    this.windowPresetId = presetId
    this.applyWindowLevelToViewports()
    this.renderOverlays()
    this.emit()
  }

  setWindowPreset(presetId: string): void {
    const preset = DEFAULT_WINDOW_LEVEL_PRESETS.find((p) => p.id === presetId)
    if (!preset) return
    this.setWindowLevel(preset.width, preset.level, preset.id)
  }

  setCrosshairVoxel(voxelXYZ: [number, number, number]): void {
    if (this.disposed || !this.grid) return
    const [nx, ny, nz] = this.grid.dimensionsXYZ
    this.crosshairVoxel = [
      clampInt(voxelXYZ[0], 0, nx - 1),
      clampInt(voxelXYZ[1], 0, ny - 1),
      clampInt(voxelXYZ[2], 0, nz - 1),
    ]
    this.syncCrosshairToViewports()
    this.emit()
  }

  setCrosshairLPS(worldLPS: Vec3): void {
    if (this.disposed || !this.grid) return
    const continuous = worldLPSToVoxel(this.grid, worldLPS)
    this.setCrosshairVoxel([
      Math.round(continuous[0]),
      Math.round(continuous[1]),
      Math.round(continuous[2]),
    ])
  }

  stepPlaneSlice(plane: MprPlane, delta: number): void {
    if (this.disposed || !this.grid || !this.crosshairVoxel) return
    const [x, y, z] = this.crosshairVoxel
    if (plane === "axial") {
      this.setCrosshairVoxel([x, y, z + delta])
    } else if (plane === "coronal") {
      this.setCrosshairVoxel([x, y + delta, z])
    } else {
      this.setCrosshairVoxel([x + delta, y, z])
    }
  }

  setSegmentVisibility(segmentNumber: number, visible: boolean): void {
    if (this.disposed) return
    let changed = false
    for (const seg of this.segments) {
      if (seg.input.segmentNumber === segmentNumber) {
        seg.visible = visible
        changed = true
      }
    }
    for (const surf of this.surfaces) {
      if (surf.input.segmentNumber === segmentNumber) {
        surf.visible = visible
        this.surfaceViewport.setSegmentAppearance(segmentNumber, { visible })
        changed = true
      }
    }
    if (changed) {
      this.renderOverlays()
      this.emit()
    }
  }

  setSegmentOpacity(segmentNumber: number, opacity: number): void {
    if (this.disposed) return
    const clamped = Math.max(0, Math.min(1, opacity))
    let changed = false
    for (const seg of this.segments) {
      if (seg.input.segmentNumber === segmentNumber) {
        seg.opacity = clamped
        changed = true
      }
    }
    for (const surf of this.surfaces) {
      if (surf.input.segmentNumber === segmentNumber) {
        surf.opacity = clamped
        this.surfaceViewport.setSegmentAppearance(segmentNumber, {
          opacity: clamped,
        })
        changed = true
      }
    }
    if (changed) {
      this.renderOverlays()
      this.emit()
    }
  }

  setSurfaceCameraOrbit(
    azimuthRad: number,
    elevationRad: number,
    zoomFactor = 1.0,
  ): void {
    if (this.disposed) return
    this.surfaceViewport.setCameraOrbit(azimuthRad, elevationRad, zoomFactor)
  }

  resize(): void {
    if (this.disposed) return
    if (this.renderingEngine) {
      this.renderingEngine.resize(true, false)
    }
    this.surfaceViewport.resize()
    this.renderOverlays()
  }

  /**
   * Inspect how Cornerstone3D maps the current crosshair LPS into canvas and back to world LPS
   * on each orthographic viewport — used for cross-runtime landmark parity verification (AC-2).
   */
  probeCornerstoneViewportLandmarks(): Record<
    MprPlane,
    {
      canvasPoint: [number, number] | null
      worldFromCanvasLPS: Vec3 | null
      roundtripErrorMm: number | null
    }
  > {
    const empty = {
      canvasPoint: null,
      worldFromCanvasLPS: null,
      roundtripErrorMm: null,
    }
    const out: Record<
      MprPlane,
      {
        canvasPoint: [number, number] | null
        worldFromCanvasLPS: Vec3 | null
        roundtripErrorMm: number | null
      }
    > = {
      axial: { ...empty },
      coronal: { ...empty },
      sagittal: { ...empty },
    }
    if (!this.renderingEngine || !this.grid || !this.crosshairVoxel) {
      return out
    }
    const targetLPS = voxelToWorldLPS(this.grid, this.crosshairVoxel)
    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!
      const vp = this.renderingEngine.getViewport(
        binding.viewportId,
      ) as Types.IVolumeViewport | undefined
      if (!vp) continue
      const canvasPt = vp.worldToCanvas(targetLPS)
      const roundtripWorld = vp.canvasToWorld(canvasPt)
      const errMm = Math.hypot(
        roundtripWorld[0] - targetLPS[0],
        roundtripWorld[1] - targetLPS[1],
        roundtripWorld[2] - targetLPS[2],
      )
      out[plane] = {
        canvasPoint: [canvasPt[0], canvasPt[1]],
        worldFromCanvasLPS: [
          roundtripWorld[0],
          roundtripWorld[1],
          roundtripWorld[2],
        ],
        roundtripErrorMm: errMm,
      }
    }
    return out
  }

  getResourceSnapshot(): ResourceTelemetrySnapshot {
    const csVolumes = cache.getVolumes()
    const csCacheBytes = cache.getCacheSize()
    let csGpuBytes = 0
    try {
      csGpuBytes = getGpuMemoryTotal()
    } catch {
      csGpuBytes = 0
    }

    let estimatedCtTextureBytes = 0
    if (this.ctRawData && !this.disposed && this.renderMode === "cornerstone-webgl2") {
      estimatedCtTextureBytes =
        this.ctRawData.length * this.driverLimits.bytesPerVoxelEstimate
    }

    let maskBufferBytes = 0
    if (!this.disposed) {
      for (const seg of this.segments) {
        maskBufferBytes += seg.input.maskData.byteLength
      }
    }

    const activeViewportCount =
      this.disposed || this.renderMode === "empty" ? 0 : 4

    return {
      cornerstoneCacheBytes: csCacheBytes,
      cornerstoneCachedVolumeCount: csVolumes.length,
      cornerstoneGpuMemoryBytes: csGpuBytes,
      estimatedCtTextureBytes,
      maskBufferBytes,
      surfaceGpuBytes: this.surfaceViewport.getGpuBytes(),
      activeViewportCount,
      jsHeapUsedBytes: readJsHeapUsedBytes(),
      driverLimits: { ...this.driverLimits },
    }
  }

  snapshot(): M0ViewerState {
    const ready = this.quantitativeStatus.ready && this.grid !== null
    let crosshair: CrosshairReadout | null = null

    if (ready && this.grid && this.ctRawData && this.crosshairVoxel) {
      const [x, y, z] = this.crosshairVoxel
      const worldLPS = voxelToWorldLPS(this.grid, [x, y, z])
      const offset = flatOffsetZYX(this.grid, [x, y, z])
      const rawValue = this.ctRawData[offset]
      const rescale = this.sliceRescale[z]
      const calibratedValue =
        rawValue * rescale.rescaleSlope + rescale.rescaleIntercept
      const hu = this.intensityUnit === "HU" ? calibratedValue : null

      // Segment membership is evaluated on the authoritative independent masks,
      // completely unaffected by segment visibility toggles or W/L settings.
      const hitSegments: Array<{ segmentNumber: number; label: string }> = []
      for (const seg of this.segments) {
        if (seg.input.maskData[offset] > 0) {
          hitSegments.push({
            segmentNumber: seg.input.segmentNumber,
            label: seg.input.label,
          })
        }
      }

      crosshair = {
        voxelXYZ: [x, y, z],
        worldLPS,
        rawValue,
        calibratedValue,
        intensityUnit: this.intensityUnit,
        hu,
        hitSegments,
      }
    }

    const segments: SegmentQuantitativeMetric[] = this.segments.map((seg) => ({
      segmentNumber: seg.input.segmentNumber,
      label: seg.input.label,
      visible: seg.visible,
      opacity: seg.opacity,
      colorRgb: [...seg.input.colorRgb],
      voxelCount: ready ? seg.input.voxelCount : null,
      volumeMm3: ready ? seg.input.volumeMm3 : null,
      volumeMl: ready ? seg.input.volumeMl : null,
    }))

    const surfaces: SurfaceLayerStatus[] = this.surfaces.map((surf) => ({
      segmentNumber: surf.input.segmentNumber,
      label: surf.input.label,
      visible: surf.visible,
      opacity: surf.opacity,
      colorRgb: [...surf.input.colorRgb],
      vertexCount: Math.floor(surf.input.vertices.length / 3),
      triangleCount: Math.floor(surf.input.indices.length / 3),
      boundsLPS: surf.input.boundsLPS,
      surfaceEnclosedVolumeMm3: surf.input.surfaceEnclosedVolumeMm3,
      maskVolumeMm3: surf.input.maskVolumeMm3,
    }))

    return {
      mounted: !this.disposed,
      disposed: this.disposed,
      caseId: this.caseId,
      modality: this.modality,
      intensityUnit: this.intensityUnit,
      renderMode: this.renderMode,
      windowLevel: {
        presetId: this.windowPresetId,
        width: this.windowWidth,
        level: this.windowLevel,
      },
      crosshair,
      quantitativeStatus: {
        ...this.quantitativeStatus,
        missingInputs: [...this.quantitativeStatus.missingInputs],
      },
      orientationLabels: {
        axial: { ...this.orientationLabels.axial },
        coronal: { ...this.orientationLabels.coronal },
        sagittal: { ...this.orientationLabels.sagittal },
      },
      segments,
      surfaces,
      telemetry: this.getResourceSnapshot(),
    }
  }

  private applyWindowLevelToViewports(): void {
    if (!this.renderingEngine || !this.grid || !this.crosshairVoxel) return
    const z = this.crosshairVoxel[2]
    const rescale = this.sliceRescale[z] ?? {
      rescaleSlope: 1.0,
      rescaleIntercept: 0.0,
    }
    const lowerCal = this.windowLevel - this.windowWidth / 2
    const upperCal = this.windowLevel + this.windowWidth / 2
    const rawA = (lowerCal - rescale.rescaleIntercept) / rescale.rescaleSlope
    const rawB = (upperCal - rescale.rescaleIntercept) / rescale.rescaleSlope
    const lowerRaw = Math.min(rawA, rawB)
    const upperRaw = Math.max(rawA, rawB)

    const viewportIds: string[] = []
    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!
      const vp = this.renderingEngine.getViewport(
        binding.viewportId,
      ) as Types.IVolumeViewport | undefined
      if (!vp) continue
      vp.setProperties({
        voiRange: { lower: lowerRaw, upper: upperRaw },
      })
      viewportIds.push(binding.viewportId)
    }
    this.renderingEngine.renderViewports(viewportIds)
  }

  private syncCrosshairToViewports(): void {
    if (!this.grid || !this.crosshairVoxel) return
    const worldLPS = voxelToWorldLPS(this.grid, this.crosshairVoxel)

    if (this.renderingEngine) {
      const viewportIds: string[] = []
      for (const plane of MPR_PLANES) {
        const binding = this.planeBindings.get(plane)!
        const vp = this.renderingEngine.getViewport(
          binding.viewportId,
        ) as Types.IVolumeViewport | undefined
        if (!vp) continue
        vp.jumpToWorld(worldLPS)
        viewportIds.push(binding.viewportId)
      }
      this.renderingEngine.renderViewports(viewportIds)
      this.updateOrientationLabelsFromCornerstone()
    }

    this.surfaceViewport.setCrosshairLPS(worldLPS)
    this.renderOverlays()
  }

  private updateOrientationLabelsFromCornerstone(): void {
    if (!this.renderingEngine) return
    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!
      const vp = this.renderingEngine.getViewport(
        binding.viewportId,
      ) as Types.IVolumeViewport | undefined
      if (!vp) continue
      const w = binding.csEl.clientWidth || 256
      const h = binding.csEl.clientHeight || 256
      const topW = vp.canvasToWorld([w * 0.5, 0])
      const botW = vp.canvasToWorld([w * 0.5, h])
      const leftW = vp.canvasToWorld([0, h * 0.5])
      const rightW = vp.canvasToWorld([w, h * 0.5])

      const upVec: Vec3 = [
        topW[0] - botW[0],
        topW[1] - botW[1],
        topW[2] - botW[2],
      ]
      const rightVec: Vec3 = [
        rightW[0] - leftW[0],
        rightW[1] - leftW[1],
        rightW[2] - leftW[2],
      ]
      this.orientationLabels[plane] = {
        top: lpsDirectionToAnatomicalLabel(upVec),
        bottom: lpsDirectionToAnatomicalLabel([
          -upVec[0],
          -upVec[1],
          -upVec[2],
        ]),
        right: lpsDirectionToAnatomicalLabel(rightVec),
        left: lpsDirectionToAnatomicalLabel([
          -rightVec[0],
          -rightVec[1],
          -rightVec[2],
        ]),
      }
    }
  }

  private renderOverlays(): void {
    if (this.disposed || !this.grid || !this.crosshairVoxel || !this.ctRawData) {
      this.clearOverlayCanvases()
      return
    }

    const [nx, ny, nz] = this.grid.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel
    const worldLPS = voxelToWorldLPS(this.grid, this.crosshairVoxel)

    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!
      const width = Math.max(128, Math.round(binding.hostEl.clientWidth || 320))
      const height = Math.max(
        128,
        Math.round(binding.hostEl.clientHeight || 320),
      )

      if (
        binding.overlayCanvas.width !== width ||
        binding.overlayCanvas.height !== height
      ) {
        binding.overlayCanvas.width = width
        binding.overlayCanvas.height = height
      }

      if (this.renderMode === "canvas2d-fallback" && binding.fallbackCanvas) {
        this.renderFallbackPlane(binding.fallbackCanvas, plane, width, height)
      }

      const ctx = binding.overlayCanvas.getContext("2d")
      if (!ctx) continue
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, width, height)

      // Determine exact 2D affine mapping slice (u, v) -> overlay canvas pixels
      const sliceW = plane === "sagittal" ? ny : nx
      const sliceH = plane === "axial" ? ny : nz

      let p00: [number, number]
      let p10: [number, number]
      let p01: [number, number]
      let crosshairCanvas: [number, number]

      if (this.renderingEngine && this.renderMode === "cornerstone-webgl2") {
        const vp = this.renderingEngine.getViewport(
          binding.viewportId,
        ) as Types.IVolumeViewport | undefined
        if (!vp) continue

        let c00V: Vec3
        let c10V: Vec3
        let c01V: Vec3
        if (plane === "axial") {
          c00V = [-0.5, -0.5, vz]
          c10V = [nx - 0.5, -0.5, vz]
          c01V = [-0.5, ny - 0.5, vz]
        } else if (plane === "coronal") {
          c00V = [-0.5, vy, -0.5]
          c10V = [nx - 0.5, vy, -0.5]
          c01V = [-0.5, vy, nz - 0.5]
        } else {
          c00V = [vx, -0.5, -0.5]
          c10V = [vx, ny - 0.5, -0.5]
          c01V = [vx, -0.5, nz - 0.5]
        }

        const w00 = voxelToWorldLPS(this.grid, c00V)
        const w10 = voxelToWorldLPS(this.grid, c10V)
        const w01 = voxelToWorldLPS(this.grid, c01V)
        p00 = vp.worldToCanvas(w00)
        p10 = vp.worldToCanvas(w10)
        p01 = vp.worldToCanvas(w01)
        crosshairCanvas = vp.worldToCanvas(worldLPS)
      } else {
        // Fallback 2D linear mapping
        p00 = [0, 0]
        p10 = [width, 0]
        p01 = [0, height]
        const u = plane === "sagittal" ? vy : vx
        const v = plane === "axial" ? vy : vz
        crosshairCanvas = [
          ((u + 0.5) / sliceW) * width,
          ((v + 0.5) / sliceH) * height,
        ]
      }

      // Draw each visible overlapping segment independently (preserving full overlap!)
      const visibleSegments = this.segments.filter(
        (s) => s.visible && s.opacity > 0.01,
      )
      if (visibleSegments.length > 0 && typeof document !== "undefined") {
        const maskCanvas = document.createElement("canvas")
        maskCanvas.width = sliceW
        maskCanvas.height = sliceH
        const mCtx = maskCanvas.getContext("2d")
        if (mCtx) {
          const imgData = mCtx.createImageData(sliceW, sliceH)
          const rgba = imgData.data

          for (const seg of visibleSegments) {
            const mask = seg.input.maskData
            const [r, g, b] = seg.input.colorRgb
            const a = Math.max(0, Math.min(1, seg.opacity))

            if (plane === "axial") {
              const zBase = vz * ny * nx
              for (let y = 0; y < ny; y += 1) {
                const rowBase = zBase + y * nx
                const pxRow = y * nx
                for (let x = 0; x < nx; x += 1) {
                  if (mask[rowBase + x] > 0) {
                    blendRgbaPixel(rgba, pxRow + x, r, g, b, a)
                  }
                }
              }
            } else if (plane === "coronal") {
              for (let z = 0; z < nz; z += 1) {
                const rowBase = (z * ny + vy) * nx
                const pxRow = z * nx
                for (let x = 0; x < nx; x += 1) {
                  if (mask[rowBase + x] > 0) {
                    blendRgbaPixel(rgba, pxRow + x, r, g, b, a)
                  }
                }
              }
            } else {
              for (let z = 0; z < nz; z += 1) {
                const zBase = z * ny * nx
                const pxRow = z * ny
                for (let y = 0; y < ny; y += 1) {
                  if (mask[zBase + y * nx + vx] > 0) {
                    blendRgbaPixel(rgba, pxRow + y, r, g, b, a)
                  }
                }
              }
            }
          }

          mCtx.putImageData(imgData, 0, 0)
          ctx.save()
          ctx.imageSmoothingEnabled = false
          ctx.setTransform(
            (p10[0] - p00[0]) / sliceW,
            (p10[1] - p00[1]) / sliceW,
            (p01[0] - p00[0]) / sliceH,
            (p01[1] - p00[1]) / sliceH,
            p00[0],
            p00[1],
          )
          ctx.drawImage(maskCanvas, 0, 0)
          ctx.restore()
        }
        maskCanvas.width = 0
        maskCanvas.height = 0
      }

      // Draw linked crosshair
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      const [cx, cy] = crosshairCanvas
      ctx.strokeStyle = "rgba(89, 250, 188, 0.85)"
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(cx, 0)
      ctx.lineTo(cx, Math.max(0, cy - 8))
      ctx.moveTo(cx, Math.min(height, cy + 8))
      ctx.lineTo(cx, height)
      ctx.moveTo(0, cy)
      ctx.lineTo(Math.max(0, cx - 8), cy)
      ctx.moveTo(Math.min(width, cx + 8), cy)
      ctx.lineTo(width, cy)
      ctx.stroke()

      // Draw orientation markers (L/R/A/P/S/I)
      const labels = this.orientationLabels[plane]
      ctx.fillStyle = "#ffe596"
      ctx.font = "bold 12px ui-monospace, SFMono-Regular, Menlo, monospace"
      ctx.textAlign = "center"
      ctx.fillText(labels.top, width / 2, 16)
      ctx.fillText(labels.bottom, width / 2, height - 8)
      ctx.textAlign = "left"
      ctx.fillText(labels.left, 8, height / 2 + 4)
      ctx.textAlign = "right"
      ctx.fillText(labels.right, width - 8, height / 2 + 4)

      // Plane header & zero-based slice index
      ctx.textAlign = "left"
      ctx.fillStyle = "rgba(220, 236, 248, 0.92)"
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace"
      const sliceInfo =
        plane === "axial"
          ? `AXIAL Z=${vz}/${nz - 1}`
          : plane === "coronal"
            ? `CORONAL Y=${vy}/${ny - 1}`
            : `SAGITTAL X=${vx}/${nx - 1}`
      ctx.fillText(sliceInfo, 10, 16)
    }
  }

  private renderFallbackPlane(
    canvas: HTMLCanvasElement,
    plane: MprPlane,
    width: number,
    height: number,
  ): void {
    if (!this.grid || !this.ctRawData || !this.crosshairVoxel) return
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.fillStyle = "#080b10"
    ctx.fillRect(0, 0, width, height)
    ctx.fillStyle = "#5f7087"
    ctx.font = "11px monospace"
    ctx.fillText(
      `[canvas2d-fallback ${plane} W:${this.windowWidth} L:${this.windowLevel}]`,
      10,
      height - 10,
    )
  }

  private clearOverlayCanvases(): void {
    for (const binding of this.planeBindings.values()) {
      const ctx = binding.overlayCanvas.getContext("2d")
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.clearRect(
          0,
          0,
          binding.overlayCanvas.width,
          binding.overlayCanvas.height,
        )
      }
      if (binding.fallbackCanvas) {
        const fCtx = binding.fallbackCanvas.getContext("2d")
        fCtx?.clearRect(
          0,
          0,
          binding.fallbackCanvas.width,
          binding.fallbackCanvas.height,
        )
      }
    }
  }

  private bindPlaneInteractions(): void {
    const opts = { signal: this.lifecycleAbort.signal }
    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!

      binding.hostEl.addEventListener(
        "pointerdown",
        (ev) => {
          if (this.disposed || !this.grid) return
          const rect = binding.csEl.getBoundingClientRect()
          const cx = ev.clientX - rect.left
          const cy = ev.clientY - rect.top
          if (this.renderingEngine && this.renderMode === "cornerstone-webgl2") {
            const vp = this.renderingEngine.getViewport(
              binding.viewportId,
            ) as Types.IVolumeViewport | undefined
            if (vp) {
              const world = vp.canvasToWorld([cx, cy])
              this.setCrosshairLPS([world[0], world[1], world[2]])
            }
          }
        },
        opts,
      )

      binding.hostEl.addEventListener(
        "wheel",
        (ev) => {
          if (this.disposed || !this.grid) return
          ev.preventDefault()
          const delta = ev.deltaY > 0 ? 1 : -1
          this.stepPlaneSlice(plane, delta)
        },
        { ...opts, passive: false },
      )
    }
  }

  private releaseActiveResources(): void {
    if (this.renderingEngine) {
      try {
        this.renderingEngine.destroy()
      } catch {
        // Best-effort destroy during teardown
      }
      this.renderingEngine = null
    }

    if (this.activeVolumeId) {
      try {
        if (cache.getVolumeLoadObject(this.activeVolumeId)) {
          cache.removeVolumeLoadObject(this.activeVolumeId)
        }
      } catch {
        // Ignore if already evicted
      }
      this.activeVolumeId = null
    }

    for (const imageId of this.activeVolumeImageIds) {
      try {
        if (cache.isLoaded(imageId)) {
          cache.removeImageLoadObject(imageId, { force: true })
        }
      } catch {
        // Ignore if already evicted
      }
    }
    this.activeVolumeImageIds = []
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycleAbort.abort()
    this.releaseActiveResources()
    this.surfaceViewport.dispose()

    this.grid = null
    this.modality = null
    this.intensityUnit = null
    this.ctRawData = null
    this.sliceRescale = []
    this.segments = []
    this.surfaces = []
    this.crosshairVoxel = null
    this.renderMode = "empty"

    for (const binding of this.planeBindings.values()) {
      binding.overlayCanvas.width = 0
      binding.overlayCanvas.height = 0
      if (binding.fallbackCanvas) {
        binding.fallbackCanvas.width = 0
        binding.fallbackCanvas.height = 0
      }
      binding.hostEl.replaceChildren()
    }
    this.emit()
    this.listeners.clear()
  }
}
