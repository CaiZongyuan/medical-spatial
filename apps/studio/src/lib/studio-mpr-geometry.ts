import type {
  AnnotationPlane,
  ArtifactRef,
  PhysicalBoundsLPS,
  RegularGrid,
  StrokeObservationMapping,
  Vec2,
  Vec3,
} from "@medical-spatial/contracts"
import { voxelToWorldLPS, worldLPSToVoxel } from "@medical-spatial/spatial"

export type MprPlane = AnnotationPlane

export type StudioViewMode = "mpr" | "refine"

export type StudioToolId =
  | "crosshair"
  | "pan"
  | "zoom"
  | "window-level"
  | "measure-distance"
  | "brush"
  | "erase"
  | "contour-fill"
  | "scissors-cut"
  | "scissors-keep"
  | "comment-point"
  | "comment-roi"

export interface WindowLevelPreset {
  readonly id: string
  readonly label: string
  readonly width: number
  readonly level: number
}

export const STUDIO_WINDOW_PRESETS: readonly WindowLevelPreset[] = [
  { id: "abdomen", label: "腹部 / 肝脏", width: 400, level: 40 },
  { id: "liver-narrow", label: "肝脏精细", width: 150, level: 30 },
  { id: "lung", label: "肺窗", width: 1500, level: -600 },
  { id: "bone", label: "骨窗", width: 1800, level: 400 },
] as const

export interface StudyDisplayWindowSummary {
  readonly calMin?: number | null
  readonly calMax?: number | null
  readonly robustMin?: number
  readonly robustMax?: number
  readonly recommendedWindowWidth: number
  readonly recommendedWindowLevel: number
  readonly source?: string
}

export function isHuIntensityStudy(
  intensityUnit?: string | null,
  modality?: string | null,
): boolean {
  if (intensityUnit !== undefined && intensityUnit !== null) {
    return intensityUnit.trim().toUpperCase() === "HU"
  }
  return (modality ?? "CT").trim().toUpperCase() === "CT"
}

export function getWindowPresetsForStudy(study: {
  readonly modality?: string | null
  readonly intensityUnit?: string | null
  readonly displayWindow?: StudyDisplayWindowSummary | null
}): readonly WindowLevelPreset[] {
  if (isHuIntensityStudy(study.intensityUnit, study.modality)) {
    return STUDIO_WINDOW_PRESETS
  }
  const dw = study.displayWindow
  const baseWidth =
    dw && Number.isFinite(dw.recommendedWindowWidth) && dw.recommendedWindowWidth > 0
      ? dw.recommendedWindowWidth
      : 1000
  const baseLevel =
    dw && Number.isFinite(dw.recommendedWindowLevel)
      ? dw.recommendedWindowLevel
      : 500
  const roundVal = (v: number, isWidth = false): number => {
    const mag = Math.abs(baseWidth)
    let out: number
    if (mag >= 10) {
      out = Math.round(v)
    } else if (mag >= 0.1) {
      out = Math.round(v * 1000) / 1000
    } else {
      out = Number(v.toPrecision(4))
    }
    return isWidth ? Math.max(1e-6, out) : out
  }
  const w = roundVal(baseWidth, true)
  const l = roundVal(baseLevel, false)
  const mod = (study.modality ?? "MR").trim().toUpperCase()
  const modPrefix = mod === "MR" || mod === "NIFTI" ? "MRI" : mod
  const primaryLabel =
    dw?.source === "cal_minmax" ? `${modPrefix} 校准窗` : `${modPrefix} 鲁棒窗`
  return [
    { id: "mri-robust", label: primaryLabel, width: w, level: l },
    {
      id: "mri-high-contrast",
      label: "高对比",
      width: roundVal(Math.max(1e-6, baseWidth * 0.65), true),
      level: l,
    },
    {
      id: "mri-wide",
      label: "宽动态",
      width: roundVal(baseWidth * 1.6, true),
      level: l,
    },
  ]
}

export function formatIntensityReadout(
  value: number,
  intensityUnit?: string | null,
  modality?: string | null,
): string {
  if (isHuIntensityStudy(intensityUnit, modality)) {
    return `${Math.round(value)} HU`
  }
  const unit = (intensityUnit ?? "").trim()
  const unitLabel =
    unit.length > 0 && unit.toLowerCase() !== "arbitrary" ? unit : "a.u."
  const absV = Math.abs(value)
  const formatted =
    absV > 0 && absV < 0.01
      ? Number(value.toPrecision(3)).toString()
      : absV > 0 && absV < 10
        ? value.toFixed(2)
        : String(Math.round(value))
  return `${formatted} ${unitLabel}`
}

export const SEGMENT_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [217, 119, 87], // clay terracotta (Liver)
  [255, 203, 90], // amber gold (Tumor / Lesion)
  [44, 248, 204], // cyan teal (Vessels)
  [124, 179, 255], // sky blue
  [226, 134, 255], // violet
  [248, 113, 113], // coral red
] as const

export const PLANE_ACCENT_HEX: Readonly<Record<MprPlane, string>> = {
  axial: "#d97757",
  coronal: "#38bdf8",
  sagittal: "#34d399",
}

export const PLANE_LABEL_ZH: Readonly<Record<MprPlane, string>> = {
  axial: "AXIAL · 轴位",
  coronal: "CORONAL · 冠状位",
  sagittal: "SAGITTAL · 矢状位",
}

export interface PlaneOrientationLabels {
  readonly top: string
  readonly bottom: string
  readonly left: string
  readonly right: string
}

export interface PlaneGeometryDescriptor {
  readonly plane: MprPlane
  readonly width: number
  readonly height: number
  readonly sliceCount: number
  readonly spacingUMm: number
  readonly spacingVMm: number
  readonly flipZ: boolean
  readonly normalLPS: Vec3
  readonly stepULPS: Vec3
  readonly stepVLPS: Vec3
  readonly orientationLabels: PlaneOrientationLabels
}

export interface ViewportDrawRect {
  readonly drawX: number
  readonly drawY: number
  readonly drawW: number
  readonly drawH: number
  readonly pxPerMmU: number
  readonly pxPerMmV: number
}

export interface ScaleBarSpec {
  readonly lengthMm: number
  readonly lengthPx: number
  readonly label: string
}

export function isEditingTool(tool: StudioToolId): boolean {
  return (
    tool === "brush" ||
    tool === "erase" ||
    tool === "contour-fill" ||
    tool === "scissors-cut" ||
    tool === "scissors-keep"
  )
}

export function isContourTool(tool: StudioToolId): boolean {
  return (
    tool === "contour-fill" ||
    tool === "scissors-cut" ||
    tool === "scissors-keep"
  )
}

export function isCommentAnchorTool(tool: StudioToolId): boolean {
  return tool === "comment-point" || tool === "comment-roi"
}

export function isDistanceTool(tool: StudioToolId): boolean {
  return tool === "measure-distance"
}

export interface PickedPlanePointLPS {
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly pixel: Vec2
  readonly voxelIjk: [number, number, number]
  readonly pointLPS: Vec3
}

export interface ProjectedDistanceSegment {
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly voxelA: Vec3
  readonly voxelB: Vec3
  readonly pixelA: Vec2
  readonly pixelB: Vec2
  readonly sliceA: number
  readonly sliceB: number
  readonly endpointAOnCurrentSlice: boolean
  readonly endpointBOnCurrentSlice: boolean
  readonly intersectsCurrentSlice: boolean
  readonly isOblique3D: boolean
  readonly distanceMm: number
}

export function computeDistance3DLPSMm(pointA: Vec3, pointB: Vec3): number {
  return Math.hypot(
    pointB[0] - pointA[0],
    pointB[1] - pointA[1],
    pointB[2] - pointA[2],
  )
}

export function pickPointLPSOnPlane(
  grid: RegularGrid,
  plane: MprPlane,
  sliceIndex: number,
  pixel: Vec2,
): PickedPlanePointLPS {
  const desc = describePlaneGeometry(grid, plane)
  const clampedSlice = Math.max(
    0,
    Math.min(desc.sliceCount - 1, Math.round(sliceIndex)),
  )
  const clampedU = Math.max(0, Math.min(desc.width - 1, pixel[0]))
  const clampedV = Math.max(0, Math.min(desc.height - 1, pixel[1]))
  const rawVoxel = planePixelToVoxel(grid, plane, clampedSlice, clampedU, clampedV)
  const voxelIjk = clampVoxel(grid, rawVoxel)
  const pointLPS = planePixelToWorldLPS(grid, plane, clampedSlice, clampedU, clampedV)
  return {
    plane,
    sliceIndex: clampedSlice,
    pixel: [roundCoord(clampedU), roundCoord(clampedV)],
    voxelIjk,
    pointLPS,
  }
}

export function projectDistanceSegmentToPlane(
  grid: RegularGrid,
  plane: MprPlane,
  sliceIndex: number,
  pointALps: Vec3,
  pointBLps: Vec3,
): ProjectedDistanceSegment {
  const voxelA = worldLPSToVoxel(grid, pointALps)
  const voxelB = worldLPSToVoxel(grid, pointBLps)
  const pixelA = voxelToPlanePixel(grid, plane, voxelA)
  const pixelB = voxelToPlanePixel(grid, plane, voxelB)
  const sliceA = getSliceIndexForPlane(voxelA, plane)
  const sliceB = getSliceIndexForPlane(voxelB, plane)
  const endpointAOnCurrentSlice = Math.abs(sliceA - sliceIndex) <= 0.5
  const endpointBOnCurrentSlice = Math.abs(sliceB - sliceIndex) <= 0.5
  const minSlice = Math.min(sliceA, sliceB)
  const maxSlice = Math.max(sliceA, sliceB)
  const intersectsCurrentSlice =
    sliceIndex >= minSlice - 0.5 && sliceIndex <= maxSlice + 0.5
  const isOblique3D = Math.abs(sliceA - sliceB) > 0.5
  return {
    plane,
    sliceIndex,
    voxelA,
    voxelB,
    pixelA,
    pixelB,
    sliceA,
    sliceB,
    endpointAOnCurrentSlice,
    endpointBOnCurrentSlice,
    intersectsCurrentSlice,
    isOblique3D,
    distanceMm: computeDistance3DLPSMm(pointALps, pointBLps),
  }
}

export function createDistanceIdempotencyKey(
  projectId: string,
  volumeRef: ArtifactRef,
  pointA: Vec3,
  pointB: Vec3,
  sequence = 1,
): string {
  const fmt = (v: Vec3) => v.map((n) => roundCoord(n).toFixed(6)).join("_")
  return `studio-dist:${projectId}:${volumeRef.id}@${volumeRef.revision}:${fmt(pointA)}:${fmt(pointB)}:s${sequence}`
}

export function computePolygonArea2D(points: readonly Vec2[]): number {
  if (points.length < 3) return 0
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[(i + 1) % points.length]
    sum += x1 * y2 - x2 * y1
  }
  return Math.abs(sum) * 0.5
}

export function validateSliceRoiPolygonPixels(
  points: readonly Vec2[],
): { readonly ok: true; readonly areaPx2: number } | { readonly ok: false; readonly message: string } {
  if (points.length < 3) {
    return {
      ok: false,
      message: "ROI 多边形至少需要 3 个不共线的顶点，请继续在切片上点选。",
    }
  }
  const areaPx2 = computePolygonArea2D(points)
  if (!Number.isFinite(areaPx2) || areaPx2 < 1e-4) {
    return {
      ok: false,
      message:
        "所选 ROI 顶点共线或面积为零，无法形成有效平面区域；请重新圈选至少 3 个不共线顶点。",
    }
  }
  return { ok: true, areaPx2 }
}

export function validateSliceRoiPolygonLPS(
  polygonLPS: readonly Vec3[],
): { readonly ok: true; readonly areaMm2: number } | { readonly ok: false; readonly message: string } {
  if (polygonLPS.length < 3) {
    return {
      ok: false,
      message: "ROI 多边形至少需要 3 个不共线的物理顶点。",
    }
  }
  const origin = polygonLPS[0]
  let cx = 0
  let cy = 0
  let cz = 0
  for (let i = 1; i < polygonLPS.length - 1; i += 1) {
    const ax = polygonLPS[i][0] - origin[0]
    const ay = polygonLPS[i][1] - origin[1]
    const az = polygonLPS[i][2] - origin[2]
    const bx = polygonLPS[i + 1][0] - origin[0]
    const by = polygonLPS[i + 1][1] - origin[1]
    const bz = polygonLPS[i + 1][2] - origin[2]
    cx += ay * bz - az * by
    cy += az * bx - ax * bz
    cz += ax * by - ay * bx
  }
  const areaMm2 = 0.5 * Math.hypot(cx, cy, cz)
  if (!Number.isFinite(areaMm2) || areaMm2 < 1e-4) {
    return {
      ok: false,
      message:
        "ROI 多边形顶点共线或物理面积为零，请重新圈选至少 3 个不共线顶点后再提交。",
    }
  }
  return { ok: true, areaMm2 }
}

export function computePhysicalBoundsFromPolygonLPS(
  polygonLPS: readonly Vec3[],
): PhysicalBoundsLPS | null {
  if (polygonLPS.length < 3) return null
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const pt of polygonLPS) {
    if (pt[0] < minX) minX = pt[0]
    if (pt[1] < minY) minY = pt[1]
    if (pt[2] < minZ) minZ = pt[2]
    if (pt[0] > maxX) maxX = pt[0]
    if (pt[1] > maxY) maxY = pt[1]
    if (pt[2] > maxZ) maxZ = pt[2]
  }
  return {
    minLPS: [roundCoord(minX), roundCoord(minY), roundCoord(minZ)],
    maxLPS: [roundCoord(maxX), roundCoord(maxY), roundCoord(maxZ)],
  }
}

export function computePointRoiBoundsLPS(
  grid: RegularGrid,
  voxel: readonly [number, number, number],
  radiusVoxels = 2,
): PhysicalBoundsLPS {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const r = Math.max(0, Math.trunc(radiusVoxels))
  const x0 = Math.max(0, Math.min(nx - 1, Math.round(voxel[0]) - r))
  const x1 = Math.max(0, Math.min(nx - 1, Math.round(voxel[0]) + r))
  const y0 = Math.max(0, Math.min(ny - 1, Math.round(voxel[1]) - r))
  const y1 = Math.max(0, Math.min(ny - 1, Math.round(voxel[1]) + r))
  const z0 = Math.max(0, Math.min(nz - 1, Math.round(voxel[2])))
  const z1 = z0

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const vx of [x0, x1]) {
    for (const vy of [y0, y1]) {
      for (const vz of [z0, z1]) {
        const lps = voxelToWorldLPS(grid, [vx, vy, vz])
        if (lps[0] < minX) minX = lps[0]
        if (lps[1] < minY) minY = lps[1]
        if (lps[2] < minZ) minZ = lps[2]
        if (lps[0] > maxX) maxX = lps[0]
        if (lps[1] > maxY) maxY = lps[1]
        if (lps[2] > maxZ) maxZ = lps[2]
      }
    }
  }
  return {
    minLPS: [roundCoord(minX), roundCoord(minY), roundCoord(minZ)],
    maxLPS: [roundCoord(maxX), roundCoord(maxY), roundCoord(maxZ)],
  }
}

export function roundCoord(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6
  return rounded === 0 ? 0 : rounded
}

function vec3Norm(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2])
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = vec3Norm(v)
  if (len <= 1e-12) return [0, 0, 1]
  return [roundCoord(v[0] / len), roundCoord(v[1] / len), roundCoord(v[2] / len)]
}

export function lpsDirectionToAnatomicalLabel(vectorLPS: Vec3): string {
  const [l, p, s] = vectorLPS
  const ax = Math.abs(l)
  const ay = Math.abs(p)
  const az = Math.abs(s)
  if (ax >= ay && ax >= az) {
    return l >= 0 ? "L" : "R"
  }
  if (ay >= ax && ay >= az) {
    return p >= 0 ? "P" : "A"
  }
  return s >= 0 ? "S" : "I"
}

export function clampVoxel(
  grid: RegularGrid,
  voxel: readonly [number, number, number],
): [number, number, number] {
  const [nx, ny, nz] = grid.dimensionsXYZ
  return [
    Math.max(0, Math.min(nx - 1, Math.round(voxel[0]))),
    Math.max(0, Math.min(ny - 1, Math.round(voxel[1]))),
    Math.max(0, Math.min(nz - 1, Math.round(voxel[2]))),
  ]
}

export function getSliceIndexForPlane(
  voxel: readonly [number, number, number],
  plane: MprPlane,
): number {
  if (plane === "axial") return voxel[2]
  if (plane === "coronal") return voxel[1]
  return voxel[0]
}

export function withSliceIndexForPlane(
  grid: RegularGrid,
  voxel: readonly [number, number, number],
  plane: MprPlane,
  sliceIndex: number,
): [number, number, number] {
  const next: [number, number, number] = [voxel[0], voxel[1], voxel[2]]
  if (plane === "axial") next[2] = sliceIndex
  else if (plane === "coronal") next[1] = sliceIndex
  else next[0] = sliceIndex
  return clampVoxel(grid, next)
}

export function describePlaneGeometry(
  grid: RegularGrid,
  plane: MprPlane,
): PlaneGeometryDescriptor {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const m = grid.voxelToWorld
  const col0: Vec3 = [m[0], m[4], m[8]]
  const col1: Vec3 = [m[1], m[5], m[9]]
  const col2: Vec3 = [m[2], m[6], m[10]]
  const flipZ = col2[2] >= 0

  if (plane === "axial") {
    const stepULPS: Vec3 = [roundCoord(col0[0]), roundCoord(col0[1]), roundCoord(col0[2])]
    const stepVLPS: Vec3 = [roundCoord(col1[0]), roundCoord(col1[1]), roundCoord(col1[2])]
    return {
      plane,
      width: nx,
      height: ny,
      sliceCount: nz,
      spacingUMm: Math.max(1e-6, vec3Norm(col0)),
      spacingVMm: Math.max(1e-6, vec3Norm(col1)),
      flipZ,
      normalLPS: normalizeVec3(col2),
      stepULPS,
      stepVLPS,
      orientationLabels: {
        left: lpsDirectionToAnatomicalLabel([-col0[0], -col0[1], -col0[2]]),
        right: lpsDirectionToAnatomicalLabel(col0),
        top: lpsDirectionToAnatomicalLabel([-col1[0], -col1[1], -col1[2]]),
        bottom: lpsDirectionToAnatomicalLabel(col1),
      },
    }
  }

  if (plane === "coronal") {
    const vVec: Vec3 = flipZ ? [-col2[0], -col2[1], -col2[2]] : col2
    const stepULPS: Vec3 = [roundCoord(col0[0]), roundCoord(col0[1]), roundCoord(col0[2])]
    const stepVLPS: Vec3 = [roundCoord(vVec[0]), roundCoord(vVec[1]), roundCoord(vVec[2])]
    return {
      plane,
      width: nx,
      height: nz,
      sliceCount: ny,
      spacingUMm: Math.max(1e-6, vec3Norm(col0)),
      spacingVMm: Math.max(1e-6, vec3Norm(col2)),
      flipZ,
      normalLPS: normalizeVec3(col1),
      stepULPS,
      stepVLPS,
      orientationLabels: {
        left: lpsDirectionToAnatomicalLabel([-col0[0], -col0[1], -col0[2]]),
        right: lpsDirectionToAnatomicalLabel(col0),
        top: lpsDirectionToAnatomicalLabel([-vVec[0], -vVec[1], -vVec[2]]),
        bottom: lpsDirectionToAnatomicalLabel(vVec),
      },
    }
  }

  // Sagittal: u = y (0..ny-1), v = z (superior at top), sliceIndex = x (0..nx-1)
  const vVec: Vec3 = flipZ ? [-col2[0], -col2[1], -col2[2]] : col2
  const stepULPS: Vec3 = [roundCoord(col1[0]), roundCoord(col1[1]), roundCoord(col1[2])]
  const stepVLPS: Vec3 = [roundCoord(vVec[0]), roundCoord(vVec[1]), roundCoord(vVec[2])]
  return {
    plane: "sagittal",
    width: ny,
    height: nz,
    sliceCount: nx,
    spacingUMm: Math.max(1e-6, vec3Norm(col1)),
    spacingVMm: Math.max(1e-6, vec3Norm(col2)),
    flipZ,
    normalLPS: normalizeVec3(col0),
    stepULPS,
    stepVLPS,
    orientationLabels: {
      left: lpsDirectionToAnatomicalLabel([-col1[0], -col1[1], -col1[2]]),
      right: lpsDirectionToAnatomicalLabel(col1),
      top: lpsDirectionToAnatomicalLabel([-vVec[0], -vVec[1], -vVec[2]]),
      bottom: lpsDirectionToAnatomicalLabel(vVec),
    },
  }
}

export function planePixelToVoxel(
  grid: RegularGrid,
  plane: MprPlane,
  sliceIndex: number,
  u: number,
  v: number,
): [number, number, number] {
  const [, , nz] = grid.dimensionsXYZ
  const flipZ = grid.voxelToWorld[10] >= 0
  if (plane === "axial") {
    return [u, v, sliceIndex]
  }
  const z = flipZ ? nz - 1 - v : v
  if (plane === "coronal") {
    return [u, sliceIndex, z]
  }
  return [sliceIndex, u, z]
}

export function voxelToPlanePixel(
  grid: RegularGrid,
  plane: MprPlane,
  voxel: readonly [number, number, number],
): Vec2 {
  const [, , nz] = grid.dimensionsXYZ
  const flipZ = grid.voxelToWorld[10] >= 0
  if (plane === "axial") {
    return [voxel[0], voxel[1]]
  }
  const v = flipZ ? nz - 1 - voxel[2] : voxel[2]
  if (plane === "coronal") {
    return [voxel[0], v]
  }
  return [voxel[1], v]
}

export function planePixelToWorldLPS(
  grid: RegularGrid,
  plane: MprPlane,
  sliceIndex: number,
  u: number,
  v: number,
): Vec3 {
  const [vx, vy, vz] = planePixelToVoxel(grid, plane, sliceIndex, u, v)
  const lps = voxelToWorldLPS(grid, [vx, vy, vz])
  return [roundCoord(lps[0]), roundCoord(lps[1]), roundCoord(lps[2])]
}

export function computePlaneObservationMapping(
  grid: RegularGrid,
  plane: MprPlane,
  sliceIndex: number,
  viewportRevision: number,
  sourceRevision: ArtifactRef | null,
): StrokeObservationMapping {
  const desc = describePlaneGeometry(grid, plane)
  const originLPS = planePixelToWorldLPS(grid, plane, sliceIndex, 0, 0)
  return {
    observationId: `obs-${plane.slice(0, 2)}-s${sliceIndex}-v${viewportRevision}`,
    viewportRevision,
    expectedViewportRevision: viewportRevision,
    ...(sourceRevision ? { sourceRevision: { ...sourceRevision } } : {}),
    plane,
    sliceIndex,
    frameId: grid.spatial.frameId,
    originLPS,
    stepULPS: desc.stepULPS,
    stepVLPS: desc.stepVLPS,
    widthPx: desc.width,
    heightPx: desc.height,
    pixelConvention: "zero-based pixel center",
  }
}

export function computeViewportDrawRect(
  containerWidth: number,
  containerHeight: number,
  planeDesc: PlaneGeometryDescriptor,
  zoom: number,
  pan: readonly [number, number],
  paddingPx = 30,
): ViewportDrawRect {
  const availW = Math.max(40, containerWidth - paddingPx * 2)
  const availH = Math.max(40, containerHeight - paddingPx * 2)
  const physW = planeDesc.width * planeDesc.spacingUMm
  const physH = planeDesc.height * planeDesc.spacingVMm
  const baseScale = Math.min(availW / Math.max(1e-6, physW), availH / Math.max(1e-6, physH))
  const effectiveScale = baseScale * Math.max(0.25, Math.min(16, zoom))
  const drawW = physW * effectiveScale
  const drawH = physH * effectiveScale
  const drawX = (containerWidth - drawW) / 2 + pan[0]
  const drawY = (containerHeight - drawH) / 2 + pan[1]

  return {
    drawX,
    drawY,
    drawW,
    drawH,
    pxPerMmU: drawW / Math.max(1e-6, physW),
    pxPerMmV: drawH / Math.max(1e-6, physH),
  }
}

export function mapLocalPointToImagePixel(
  localX: number,
  localY: number,
  drawRect: ViewportDrawRect,
  planeDesc: PlaneGeometryDescriptor,
): Vec2 {
  const normU = (localX - drawRect.drawX) / Math.max(1e-6, drawRect.drawW)
  const normV = (localY - drawRect.drawY) / Math.max(1e-6, drawRect.drawH)
  const rawU = normU * planeDesc.width - 0.5
  const rawV = normV * planeDesc.height - 0.5
  const u = Math.max(0, Math.min(planeDesc.width - 1, rawU))
  const v = Math.max(0, Math.min(planeDesc.height - 1, rawV))
  return [roundCoord(u), roundCoord(v)]
}

export function mapImagePixelToLocalPoint(
  u: number,
  v: number,
  drawRect: ViewportDrawRect,
  planeDesc: PlaneGeometryDescriptor,
): Vec2 {
  const x = drawRect.drawX + ((u + 0.5) / planeDesc.width) * drawRect.drawW
  const y = drawRect.drawY + ((v + 0.5) / planeDesc.height) * drawRect.drawH
  return [x, y]
}

const NICE_SCALE_MM = [2, 5, 10, 20, 25, 50, 100, 200] as const

export function computePhysicalScaleBar(
  pxPerMm: number,
  targetMinPx = 42,
  targetMaxPx = 112,
): ScaleBarSpec {
  const safePxPerMm = Number.isFinite(pxPerMm) && pxPerMm > 0 ? pxPerMm : 1
  for (const mm of NICE_SCALE_MM) {
    const px = mm * safePxPerMm
    if (px >= targetMinPx && px <= targetMaxPx) {
      return {
        lengthMm: mm,
        lengthPx: Math.round(px),
        label: `${mm} mm`,
      }
    }
  }
  // Pick closest nice value
  let bestMm: number = NICE_SCALE_MM[2]
  let bestDiff = Number.POSITIVE_INFINITY
  const midTarget = (targetMinPx + targetMaxPx) / 2
  for (const mm of NICE_SCALE_MM) {
    const diff = Math.abs(mm * safePxPerMm - midTarget)
    if (diff < bestDiff) {
      bestDiff = diff
      bestMm = mm
    }
  }
  return {
    lengthMm: bestMm,
    lengthPx: Math.max(24, Math.min(140, Math.round(bestMm * safePxPerMm))),
    label: `${bestMm} mm`,
  }
}

/**
 * Local physical-mm stroke preview rasterization (zero HTTP calls during drag).
 */
export function rasterizeStrokeSegmentPreviewMm(
  mask: Uint8Array,
  planeDesc: PlaneGeometryDescriptor,
  obs: StrokeObservationMapping,
  p0: Vec2,
  p1: Vec2,
  radiusMm: number,
): void {
  const { width, height, spacingUMm, spacingVMm } = planeDesc
  const padU = Math.ceil(radiusMm / spacingUMm) + 1
  const padV = Math.ceil(radiusMm / spacingVMm) + 1

  const minU = Math.max(0, Math.floor(Math.min(p0[0], p1[0])) - padU)
  const maxU = Math.min(width - 1, Math.ceil(Math.max(p0[0], p1[0])) + padU)
  const minV = Math.max(0, Math.floor(Math.min(p0[1], p1[1])) - padV)
  const maxV = Math.min(height - 1, Math.ceil(Math.max(p0[1], p1[1])) + padV)

  const ax = obs.originLPS[0] + p0[0] * obs.stepULPS[0] + p0[1] * obs.stepVLPS[0]
  const ay = obs.originLPS[1] + p0[0] * obs.stepULPS[1] + p0[1] * obs.stepVLPS[1]
  const az = obs.originLPS[2] + p0[0] * obs.stepULPS[2] + p0[1] * obs.stepVLPS[2]

  const bx = obs.originLPS[0] + p1[0] * obs.stepULPS[0] + p1[1] * obs.stepVLPS[0]
  const by = obs.originLPS[1] + p1[0] * obs.stepULPS[1] + p1[1] * obs.stepVLPS[1]
  const bz = obs.originLPS[2] + p1[0] * obs.stepULPS[2] + p1[1] * obs.stepVLPS[2]

  const abx = bx - ax
  const aby = by - ay
  const abz = bz - az
  const abLenSq = abx * abx + aby * aby + abz * abz
  const rSq = radiusMm * radiusMm

  for (let v = minV; v <= maxV; v += 1) {
    const rowOff = v * width
    for (let u = minU; u <= maxU; u += 1) {
      if (mask[rowOff + u] === 1) continue
      const wx = obs.originLPS[0] + u * obs.stepULPS[0] + v * obs.stepVLPS[0]
      const wy = obs.originLPS[1] + u * obs.stepULPS[1] + v * obs.stepVLPS[1]
      const wz = obs.originLPS[2] + u * obs.stepULPS[2] + v * obs.stepVLPS[2]

      let t = 0
      if (abLenSq > 1e-12) {
        t = ((wx - ax) * abx + (wy - ay) * aby + (wz - az) * abz) / abLenSq
        if (t < 0) t = 0
        else if (t > 1) t = 1
      }
      const dx = wx - (ax + t * abx)
      const dy = wy - (ay + t * aby)
      const dz = wz - (az + t * abz)
      if (dx * dx + dy * dy + dz * dz <= rSq) {
        mask[rowOff + u] = 1
      }
    }
  }
}

const HEX_COLOR_RE = /^#([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})$/

export function parseHexColorRgb(
  hex: string | undefined | null,
): readonly [number, number, number] | null {
  if (!hex) return null
  const match = HEX_COLOR_RE.exec(hex.trim())
  if (!match) return null
  return [
    Number.parseInt(match[1], 16),
    Number.parseInt(match[2], 16),
    Number.parseInt(match[3], 16),
  ]
}

export function getSegmentColorRgb(
  segmentNumber: number,
  indexFallback = 0,
): readonly [number, number, number] {
  if (segmentNumber >= 1) {
    return SEGMENT_PALETTE[(segmentNumber - 1) % SEGMENT_PALETTE.length]
  }
  return SEGMENT_PALETTE[indexFallback % SEGMENT_PALETTE.length]
}

export function computeContinuousStripIndices(
  centerSlice: number,
  sliceCount: number,
  radius = 2,
): Array<number | null> {
  const out: Array<number | null> = []
  for (let offset = -radius; offset <= radius; offset += 1) {
    const idx = centerSlice + offset
    if (idx >= 0 && idx < sliceCount) {
      out.push(idx)
    } else {
      out.push(null)
    }
  }
  return out
}
