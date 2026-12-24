import type { RegularGrid, Vec3 } from "@medical-spatial/contracts"

export type MprPlane = "axial" | "coronal" | "sagittal"

export interface WindowLevelPreset {
  id: string
  label: string
  width: number
  level: number
}

export const DEFAULT_WINDOW_LEVEL_PRESETS: readonly WindowLevelPreset[] = [
  { id: "liver", label: "Liver (W:150 L:30)", width: 150, level: 30 },
  { id: "soft-tissue", label: "Soft Tissue (W:400 L:40)", width: 400, level: 40 },
  { id: "abdomen", label: "Abdomen (W:350 L:50)", width: 350, level: 50 },
  { id: "bone", label: "Bone (W:2000 L:300)", width: 2000, level: 300 },
] as const

export interface SliceRescaleEntry {
  rescaleSlope: number
  rescaleIntercept: number
}

export interface SegmentOverlayInput {
  segmentNumber: number
  label: string
  colorRgb: [number, number, number]
  maskData: Uint8Array
  voxelCount: number
  volumeMm3: number
  volumeMl: number
  boundingBoxXYZHalfOpen?: {
    minXYZ: [number, number, number]
    maxXYZ: [number, number, number]
  } | null
  visible?: boolean
  opacity?: number
}

export interface SurfaceMeshInput {
  segmentNumber: number
  label: string
  colorRgb: [number, number, number]
  vertices: Float32Array
  normals: Float32Array
  indices: Uint32Array
  boundsLPS: { minLPS: Vec3; maxLPS: Vec3 } | null
  surfaceEnclosedVolumeMm3: number
  maskVolumeMm3: number
  visible?: boolean
  opacity?: number
}

export type ViewerScalarArray =
  | Int16Array
  | Uint16Array
  | Uint8Array
  | Float32Array

export interface ViewerDisplayWindowInput {
  width: number
  level: number
  presetId?: string
}

export function resolveModalityAndIntensityUnit(
  modality?: string,
  intensityUnit?: string | null,
): { readonly modality: string; readonly intensityUnit: string | null } {
  const resolvedModality =
    modality ?? (intensityUnit && intensityUnit !== "HU" ? "OT" : "CT")
  const resolvedIntensityUnit =
    intensityUnit !== undefined
      ? intensityUnit
      : resolvedModality.toUpperCase() === "CT"
        ? "HU"
        : "arbitrary"
  return {
    modality: resolvedModality,
    intensityUnit: resolvedIntensityUnit,
  }
}

export interface ViewerDatasetInput {
  caseId: string
  grid: RegularGrid
  ctRawData: ViewerScalarArray
  sliceRescale: readonly SliceRescaleEntry[]
  segments: readonly SegmentOverlayInput[]
  surfaces?: readonly SurfaceMeshInput[]
  initialCrosshairVoxel?: [number, number, number]
  modality?: string
  intensityUnit?: string | null
  displayWindow?: ViewerDisplayWindowInput | null
}

export type QuantitativeBlockReason =
  | "QUANTITATIVE_BLOCKED_MISSING_INPUT"
  | "QUANTITATIVE_BLOCKED_INVALID_GEOMETRY"

export interface QuantitativeStatus {
  ready: boolean
  reasonCode: QuantitativeBlockReason | null
  message: string | null
  missingInputs: string[]
}

export interface CrosshairReadout {
  voxelXYZ: [number, number, number]
  worldLPS: Vec3
  rawValue: number | null
  calibratedValue: number | null
  intensityUnit: string | null
  hu: number | null
  hitSegments: Array<{ segmentNumber: number; label: string }>
}

export interface SegmentQuantitativeMetric {
  segmentNumber: number
  label: string
  visible: boolean
  opacity: number
  colorRgb: [number, number, number]
  voxelCount: number | null
  volumeMm3: number | null
  volumeMl: number | null
}

export interface SurfaceLayerStatus {
  segmentNumber: number
  label: string
  visible: boolean
  opacity: number
  colorRgb: [number, number, number]
  vertexCount: number
  triangleCount: number
  boundsLPS: { minLPS: Vec3; maxLPS: Vec3 } | null
  surfaceEnclosedVolumeMm3: number
  maskVolumeMm3: number
}

export interface WebGL2DriverLimits {
  webgl2Available: boolean
  renderer: string
  vendor: string
  max3DTextureSize: number
  maxTextureSize: number
  extTextureNorm16: boolean
  textureFloatLinear: boolean
  bytesPerVoxelEstimate: 2 | 4
}

export interface ResourceTelemetrySnapshot {
  cornerstoneCacheBytes: number
  cornerstoneCachedVolumeCount: number
  cornerstoneGpuMemoryBytes: number
  estimatedCtTextureBytes: number
  maskBufferBytes: number
  surfaceGpuBytes: number
  activeViewportCount: number
  jsHeapUsedBytes: number | null
  driverLimits: WebGL2DriverLimits
}

export interface PlaneOrientationLabels {
  top: string
  bottom: string
  left: string
  right: string
}

export interface M0ViewerState {
  mounted: boolean
  disposed: boolean
  caseId: string | null
  modality: string | null
  intensityUnit: string | null
  renderMode: "cornerstone-webgl2" | "canvas2d-fallback" | "empty"
  windowLevel: {
    presetId: string
    width: number
    level: number
  }
  crosshair: CrosshairReadout | null
  quantitativeStatus: QuantitativeStatus
  orientationLabels: Record<MprPlane, PlaneOrientationLabels>
  segments: SegmentQuantitativeMetric[]
  surfaces: SurfaceLayerStatus[]
  telemetry: ResourceTelemetrySnapshot
}

export interface M0ViewportElements {
  axial: HTMLElement
  coronal: HTMLElement
  sagittal: HTMLElement
  surface3d: HTMLElement
}
