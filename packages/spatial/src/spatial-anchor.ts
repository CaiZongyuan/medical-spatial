import {
  COMMENT_COPLANARITY_TOLERANCE_MM,
  COMMENT_MAX_POLYGON_VERTICES,
  COMMENT_MIN_POLYGON_AREA_MM2,
  COMMENT_NORMAL_UNIT_TOLERANCE,
  type MaskBboxXYZHalfOpen,
  type ObservationPlane,
  type PhysicalBoundsLPS,
  type RegularGrid,
  type Vec3,
  type VoxelIndex3D,
} from "@medical-spatial/contracts"
import {
  SpatialValidationError,
  validateRegularGrid,
  voxelToWorldLPS,
  worldLPSToVoxel,
} from "./geometry.js"

const NORMAL_ALIGNMENT_DOT_MIN = 1.0 - 1e-4
const EDGE_INCLUSION_EPSILON_MM = 1e-9
const ZERO_NORM_EPSILON = 1e-12
const ORTHOGONAL_SLICE_INDEX_TOLERANCE = 1e-3
const MAX_RASTER_CANDIDATE_VOXELS = 4_000_000

function normZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    normZero(a[1] * b[2] - a[2] * b[1]),
    normZero(a[2] * b[0] - a[0] * b[2]),
    normZero(a[0] * b[1] - a[1] * b[0]),
  ]
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [normZero(a[0] - b[0]), normZero(a[1] - b[1]), normZero(a[2] - b[2])]
}

function vecNorm3(v: Vec3): number {
  return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
}

function normalizeVec3(v: Vec3): Vec3 {
  const n = vecNorm3(v)
  if (!Number.isFinite(n) || n <= ZERO_NORM_EPSILON) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "Vector has zero or non-finite magnitude and cannot be normalized.",
      { details: { reason: "ZERO_NORMAL" } },
    )
  }
  return [normZero(v[0] / n), normZero(v[1] / n), normZero(v[2] / n)]
}

function assertFiniteVec3(point: readonly number[], label: string): Vec3 {
  if (
    !Array.isArray(point) ||
    point.length !== 3 ||
    !point.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `${label} must contain 3 finite numeric coordinates in mm.`,
      { details: { field: label, reason: "INVALID_COORDINATE" } },
    )
  }
  return [normZero(point[0]), normZero(point[1]), normZero(point[2])]
}

/**
 * Computes the unit plane normal from observation basis steps (stepULPS x stepVLPS).
 */
export function computeUnitNormalFromObservationSteps(
  stepULPS: Vec3,
  stepVLPS: Vec3,
): Vec3 {
  const u = assertFiniteVec3(stepULPS, "stepULPS")
  const v = assertFiniteVec3(stepVLPS, "stepVLPS")
  const cross = cross3(u, v)
  const norm = vecNorm3(cross)
  if (!Number.isFinite(norm) || norm <= ZERO_NORM_EPSILON) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "Observation plane step vectors (stepULPS, stepVLPS) are collinear or zero.",
      { details: { reason: "DEGENERATE_OBSERVATION_PLANE" } },
    )
  }
  return [normZero(cross[0] / norm), normZero(cross[1] / norm), normZero(cross[2] / norm)]
}

/**
 * Exact even-odd ray-casting point-in-polygon with deterministic edge inclusion
 * (<= 1e-9 mm), matching engine/spatial/src/medical_spatial_engine/segment_ops.py.
 */
function pointInPolygon2D(
  px: number,
  py: number,
  polyX: readonly number[],
  polyY: readonly number[],
): boolean {
  const n = polyX.length
  let inside = false
  const epsSq = EDGE_INCLUSION_EPSILON_MM * EDGE_INCLUSION_EPSILON_MM

  for (let i = 0; i < n; i += 1) {
    const j = (i + 1) % n
    const x1 = polyX[i]
    const y1 = polyY[i]
    const x2 = polyX[j]
    const y2 = polyY[j]

    const dx = x2 - x1
    const dy = y2 - y1
    const segLenSq = dx * dx + dy * dy
    if (segLenSq > 1e-24) {
      let t = ((px - x1) * dx + (py - y1) * dy) / segLenSq
      if (t < 0) t = 0
      else if (t > 1) t = 1
      const cx = x1 + t * dx
      const cy = y1 + t * dy
      const distSq = (px - cx) * (px - cx) + (py - cy) * (py - cy)
      if (distSq <= epsSq) {
        return true
      }
    } else {
      const distSq = (px - x1) * (px - x1) + (py - y1) * (py - y1)
      if (distSq <= epsSq) {
        return true
      }
    }

    const cond = (y1 > py) !== (y2 > py)
    if (cond) {
      const xIntersect = x1 + ((py - y1) * (x2 - x1)) / (Math.abs(dy) > 1e-24 ? dy : 1.0)
      if (px < xIntersect) {
        inside = !inside
      }
    }
  }

  return inside
}

function buildPlaneOrthonormalBasis(
  unitNormal: Vec3,
  preferredTangent?: Vec3,
): { b1: Vec3; b2: Vec3 } {
  let candidate: Vec3
  if (preferredTangent) {
    const proj = dot3(preferredTangent, unitNormal)
    const tang: Vec3 = [
      preferredTangent[0] - proj * unitNormal[0],
      preferredTangent[1] - proj * unitNormal[1],
      preferredTangent[2] - proj * unitNormal[2],
    ]
    if (vecNorm3(tang) > 1e-9) {
      candidate = tang
    } else {
      candidate = Math.abs(unitNormal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
    }
  } else {
    candidate = Math.abs(unitNormal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
  }
  const proj = dot3(candidate, unitNormal)
  const b1Raw: Vec3 = [
    candidate[0] - proj * unitNormal[0],
    candidate[1] - proj * unitNormal[1],
    candidate[2] - proj * unitNormal[2],
  ]
  const b1 = normalizeVec3(b1Raw)
  const b2 = normalizeVec3(cross3(unitNormal, b1))
  return { b1, b2 }
}

function sortVoxelsCanonical(voxels: VoxelIndex3D[]): VoxelIndex3D[] {
  return voxels.sort((a, b) => a[2] - b[2] || a[1] - b[1] || a[0] - b[0])
}

export interface ResolvedPointAnchorGeometry {
  readonly pointLPS: Vec3
  readonly voxelIjk: VoxelIndex3D
  readonly continuousVoxelIjk: Vec3
  readonly matchedVoxels: readonly VoxelIndex3D[]
}

/**
 * Validates a 3D physical LPS point anchor against a RegularGrid and resolves
 * its exact zero-based integer voxel index.
 */
export function validateAndResolvePointAnchor(
  grid: RegularGrid,
  pointLPS: Vec3,
): ResolvedPointAnchorGeometry {
  const validGrid = validateRegularGrid(grid)
  const pt = assertFiniteVec3(pointLPS, "pointLPS")
  const [nx, ny, nz] = validGrid.dimensionsXYZ
  const dims: readonly [number, number, number] = [nx, ny, nz]

  const continuous = worldLPSToVoxel(validGrid, pt)
  for (let axis = 0; axis < 3; axis += 1) {
    if (continuous[axis] < -0.5 || continuous[axis] > dims[axis] - 0.5) {
      throw new SpatialValidationError(
        "INVALID_ARGUMENT",
        `Point anchor falls outside target volume bounds along axis ${axis} (continuous voxel=${continuous[axis].toFixed(4)}, valid [-0.5, ${dims[axis] - 0.5}]).`,
        {
          details: {
            reason: "ANCHOR_OUT_OF_VOLUME_BOUNDS",
            axis,
            continuousVoxelIjk: continuous,
            dimensionsXYZ: [nx, ny, nz],
          },
          suggestions: [
            "Place the spatial comment point anchor strictly inside the pinned volume bounds.",
          ],
        },
      )
    }
  }

  const vx = Math.min(nx - 1, Math.max(0, Math.round(continuous[0])))
  const vy = Math.min(ny - 1, Math.max(0, Math.round(continuous[1])))
  const vz = Math.min(nz - 1, Math.max(0, Math.round(continuous[2])))
  const voxelIjk: VoxelIndex3D = [vx, vy, vz]

  return {
    pointLPS: pt,
    voxelIjk,
    continuousVoxelIjk: [
      normZero(continuous[0]),
      normZero(continuous[1]),
      normZero(continuous[2]),
    ],
    matchedVoxels: [voxelIjk],
  }
}

export interface ValidateSlicePolygonAnchorParams {
  readonly polygonLPS: readonly Vec3[]
  readonly normalLPS: Vec3
  readonly planeOriginLPS?: Vec3
  readonly coplanarityToleranceMm?: number
  readonly normalUnitTolerance?: number
  readonly minAreaMm2?: number
}

export interface ResolvedSlicePolygonAnchorGeometry {
  readonly planeOriginLPS: Vec3
  readonly normalLPS: Vec3
  readonly polygonLPS: readonly Vec3[]
  readonly areaMm2: number
  readonly perimeterMm: number
  readonly plane?: ObservationPlane
  readonly sliceIndex?: number
  readonly bboxIjk: MaskBboxXYZHalfOpen
  readonly matchedVoxels: readonly VoxelIndex3D[]
}

/**
 * Strictly validates a coplanar 3D slice polygon anchor against a RegularGrid
 * and rasterizes its exact canonical voxel set.
 *
 * Rejects:
 * - Zero or non-unit plane normals (|norm - 1| > tolerance)
 * - < 3 distinct vertices
 * - Non-coplanar vertices (perpendicular distance > coplanarityToleranceMm)
 * - Degenerate, collinear, or zero-area polygons (areaMm2 <= minAreaMm2)
 * - Any vertex or rasterized voxel outside volume bounds
 */
export function validateAndResolveSlicePolygonAnchor(
  grid: RegularGrid,
  params: ValidateSlicePolygonAnchorParams,
): ResolvedSlicePolygonAnchorGeometry {
  const validGrid = validateRegularGrid(grid)
  const [nx, ny, nz] = validGrid.dimensionsXYZ
  const dims: readonly [number, number, number] = [nx, ny, nz]

  const coplanarityTol =
    params.coplanarityToleranceMm ?? COMMENT_COPLANARITY_TOLERANCE_MM
  const normalUnitTol =
    params.normalUnitTolerance ?? COMMENT_NORMAL_UNIT_TOLERANCE
  const minAreaMm2 = params.minAreaMm2 ?? COMMENT_MIN_POLYGON_AREA_MM2

  // 1. Validate normalLPS (non-zero, finite, unit-length)
  const rawNormal = assertFiniteVec3(params.normalLPS, "normalLPS")
  const normalMag = vecNorm3(rawNormal)
  if (!Number.isFinite(normalMag) || normalMag <= ZERO_NORM_EPSILON) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "normalLPS must be a non-zero unit vector (received zero normal).",
      {
        details: {
          reason: "ZERO_NORMAL",
          normalNorm: 0,
        },
        suggestions: ["Provide a unit-length 3D LPS plane normal vector."],
      },
    )
  }
  if (Math.abs(normalMag - 1.0) > normalUnitTol) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `normalLPS must be a unit vector (norm=${normalMag.toFixed(6)}, tolerance=${normalUnitTol}).`,
      {
        details: {
          reason: "NON_UNIT_NORMAL",
          normalNorm: Number(normalMag.toFixed(6)),
          tolerance: normalUnitTol,
        },
        suggestions: ["Normalize normalLPS so ||normalLPS|| == 1 within 1e-3."],
      },
    )
  }
  const unitNormal: Vec3 = [
    normZero(rawNormal[0] / normalMag),
    normZero(rawNormal[1] / normalMag),
    normZero(rawNormal[2] / normalMag),
  ]

  // 2. Validate vertex count & clean duplicate closing vertex
  if (
    !Array.isArray(params.polygonLPS) ||
    params.polygonLPS.length > COMMENT_MAX_POLYGON_VERTICES
  ) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `polygonLPS must contain between 3 and ${COMMENT_MAX_POLYGON_VERTICES} 3D LPS vertices.`,
      { details: { reason: "DEGENERATE_POLYGON" } },
    )
  }

  const pts: Vec3[] = params.polygonLPS.map((pt, idx) =>
    assertFiniteVec3(pt, `polygonLPS[${idx}]`),
  )
  if (pts.length >= 2) {
    const first = pts[0]
    const last = pts[pts.length - 1]
    if (vecNorm3(sub3(first, last)) <= 1e-9) {
      pts.pop()
    }
  }
  if (pts.length < 3) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `Coplanar slice polygon requires at least 3 distinct vertices (received ${pts.length}).`,
      {
        details: {
          reason: "TOO_FEW_VERTICES",
          vertexCount: pts.length,
        },
        suggestions: ["Supply at least 3 distinct non-collinear LPS polygon vertices."],
      },
    )
  }

  // 3. Validate planeOriginLPS & strict coplanarity of every vertex
  const planeOrigin = params.planeOriginLPS
    ? assertFiniteVec3(params.planeOriginLPS, "planeOriginLPS")
    : pts[0]

  let maxPlaneDistMm = 0
  let worstVertexIndex = 0
  for (let i = 0; i < pts.length; i += 1) {
    const rel = sub3(pts[i], planeOrigin)
    const dist = Math.abs(dot3(rel, unitNormal))
    if (dist > maxPlaneDistMm) {
      maxPlaneDistMm = dist
      worstVertexIndex = i
    }
  }
  if (maxPlaneDistMm > coplanarityTol) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `Polygon vertex [${worstVertexIndex}] deviates from anchor plane by ${maxPlaneDistMm.toFixed(6)} mm (tolerance ${coplanarityTol} mm).`,
      {
        details: {
          reason: "NON_COPLANAR_POLYGON",
          vertexIndex: worstVertexIndex,
          maxPlaneDistanceMm: Number(maxPlaneDistMm.toFixed(6)),
          toleranceMm: coplanarityTol,
        },
        suggestions: [
          "Ensure all polygonLPS vertices lie on the slice plane defined by (planeOriginLPS, normalLPS) within 1e-3 mm.",
        ],
      },
    )
  }

  // 4. Detect alignment with an orthogonal grid plane (axial / coronal / sagittal)
  const m = validGrid.voxelToWorld
  const colVec = (axis: 0 | 1 | 2): Vec3 => [
    m[axis],
    m[4 + axis],
    m[8 + axis],
  ]
  const planeCandidates: ReadonlyArray<{
    readonly plane: ObservationPlane
    readonly sliceAxis: 0 | 1 | 2
    readonly uAxis: 0 | 1 | 2
    readonly vAxis: 0 | 1 | 2
  }> = [
    { plane: "axial", sliceAxis: 2, uAxis: 0, vAxis: 1 },
    { plane: "coronal", sliceAxis: 1, uAxis: 0, vAxis: 2 },
    { plane: "sagittal", sliceAxis: 0, uAxis: 1, vAxis: 2 },
  ]

  // Map all polygon vertices to continuous voxel coordinates and check volume bounds
  const qPts: Vec3[] = pts.map((pt) => worldLPSToVoxel(validGrid, pt))
  for (let axis = 0; axis < 3; axis += 1) {
    let minQ = Infinity
    let maxQ = -Infinity
    for (const q of qPts) {
      if (q[axis] < minQ) minQ = q[axis]
      if (q[axis] > maxQ) maxQ = q[axis]
    }
    if (minQ < -0.5 || maxQ > dims[axis] - 0.5) {
      throw new SpatialValidationError(
        "INVALID_ARGUMENT",
        `Polygon anchor vertex falls outside target volume bounds along axis ${axis}.`,
        {
          details: {
            reason: "ANCHOR_OUT_OF_VOLUME_BOUNDS",
            axis,
            minVoxelCoord: Number(minQ.toFixed(4)),
            maxVoxelCoord: Number(maxQ.toFixed(4)),
            dimensionsXYZ: [nx, ny, nz],
          },
          suggestions: [
            "Keep all polygon vertices strictly inside the target volume bounds.",
          ],
        },
      )
    }
  }

  let matchedOrthogonal:
    | {
        readonly plane: ObservationPlane
        readonly sliceAxis: 0 | 1 | 2
        readonly uAxis: 0 | 1 | 2
        readonly vAxis: 0 | 1 | 2
        readonly sliceIndex: number
        readonly stepU: Vec3
        readonly stepV: Vec3
      }
    | undefined

  for (const cand of planeCandidates) {
    const stepU = colVec(cand.uAxis)
    const stepV = colVec(cand.vAxis)
    const gridPlaneNormal = normalizeVec3(cross3(stepU, stepV))
    if (Math.abs(dot3(unitNormal, gridPlaneNormal)) >= NORMAL_ALIGNMENT_DOT_MIN) {
      const avgSliceCoord =
        qPts.reduce((acc, q) => acc + q[cand.sliceAxis], 0) / qPts.length
      const roundedSlice = Math.round(avgSliceCoord)
      if (
        Math.abs(avgSliceCoord - roundedSlice) <= ORTHOGONAL_SLICE_INDEX_TOLERANCE &&
        roundedSlice >= 0 &&
        roundedSlice < dims[cand.sliceAxis]
      ) {
        matchedOrthogonal = {
          ...cand,
          sliceIndex: roundedSlice,
          stepU,
          stepV,
        }
        break
      }
    }
  }

  // 5. Project onto 2D orthonormal in-plane basis and verify positive area (non-degenerate)
  const { b1, b2 } = buildPlaneOrthonormalBasis(
    unitNormal,
    matchedOrthogonal?.stepU,
  )
  const polyX: number[] = []
  const polyY: number[] = []
  for (const pt of pts) {
    const rel = sub3(pt, planeOrigin)
    polyX.push(dot3(rel, b1))
    polyY.push(dot3(rel, b2))
  }

  let signedArea2 = 0
  let perimeterMm = 0
  for (let i = 0; i < pts.length; i += 1) {
    const j = (i + 1) % pts.length
    signedArea2 += polyX[i] * polyY[j] - polyX[j] * polyY[i]
    perimeterMm += Math.hypot(polyX[j] - polyX[i], polyY[j] - polyY[i])
  }
  const areaMm2 = Math.abs(0.5 * signedArea2)
  if (!Number.isFinite(areaMm2) || areaMm2 <= minAreaMm2) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `Slice polygon is degenerate, collinear, or zero-area (area=${areaMm2.toFixed(9)} mm^2 <= ${minAreaMm2} mm^2).`,
      {
        details: {
          reason: "DEGENERATE_POLYGON",
          areaMm2: Number(areaMm2.toFixed(9)),
          minAreaMm2,
        },
        suggestions: [
          "Provide a non-degenerate polygon with at least 3 non-collinear vertices and positive area.",
        ],
      },
    )
  }

  // 6. Deterministic voxel rasterization in target RegularGrid
  const matchedVoxels: VoxelIndex3D[] = []

  if (matchedOrthogonal) {
    const { sliceAxis, uAxis, vAxis, sliceIndex } = matchedOrthogonal
    let minU = Infinity
    let maxU = -Infinity
    let minV = Infinity
    let maxV = -Infinity
    for (const q of qPts) {
      if (q[uAxis] < minU) minU = q[uAxis]
      if (q[uAxis] > maxU) maxU = q[uAxis]
      if (q[vAxis] < minV) minV = q[vAxis]
      if (q[vAxis] > maxV) maxV = q[vAxis]
    }
    const uStart = Math.max(0, Math.floor(minU) - 1)
    const uEnd = Math.min(dims[uAxis] - 1, Math.ceil(maxU) + 1)
    const vStart = Math.max(0, Math.floor(minV) - 1)
    const vEnd = Math.min(dims[vAxis] - 1, Math.ceil(maxV) + 1)

    const candidateCount = (uEnd - uStart + 1) * (vEnd - vStart + 1)
    if (candidateCount > MAX_RASTER_CANDIDATE_VOXELS) {
      throw new SpatialValidationError(
        "LIMIT_EXCEEDED",
        `Slice polygon anchor covers ${candidateCount} candidate voxels, exceeding limit ${MAX_RASTER_CANDIDATE_VOXELS}.`,
        {
          details: {
            reason: "ANCHOR_FOOTPRINT_LIMIT_EXCEEDED",
            candidateVoxels: candidateCount,
            maxCandidateVoxels: MAX_RASTER_CANDIDATE_VOXELS,
          },
        },
      )
    }

    for (let vv = vStart; vv <= vEnd; vv += 1) {
      for (let uu = uStart; uu <= uEnd; uu += 1) {
        const ijk: [number, number, number] = [0, 0, 0]
        ijk[uAxis] = uu
        ijk[vAxis] = vv
        ijk[sliceAxis] = sliceIndex
        const worldPt = voxelToWorldLPS(validGrid, ijk)
        const rel = sub3(worldPt, planeOrigin)
        const px = dot3(rel, b1)
        const py = dot3(rel, b2)
        if (pointInPolygon2D(px, py, polyX, polyY)) {
          matchedVoxels.push([ijk[0], ijk[1], ijk[2]])
        }
      }
    }
  } else {
    // General coplanar oblique slice polygon inside volume bounds
    let xMin = Infinity
    let xMax = -Infinity
    let yMin = Infinity
    let yMax = -Infinity
    let zMin = Infinity
    let zMax = -Infinity
    for (const q of qPts) {
      if (q[0] < xMin) xMin = q[0]
      if (q[0] > xMax) xMax = q[0]
      if (q[1] < yMin) yMin = q[1]
      if (q[1] > yMax) yMax = q[1]
      if (q[2] < zMin) zMin = q[2]
      if (q[2] > zMax) zMax = q[2]
    }
    const xs0 = Math.max(0, Math.floor(xMin))
    const xs1 = Math.min(nx - 1, Math.ceil(xMax))
    const ys0 = Math.max(0, Math.floor(yMin))
    const ys1 = Math.min(ny - 1, Math.ceil(yMax))
    const zs0 = Math.max(0, Math.floor(zMin))
    const zs1 = Math.min(nz - 1, Math.ceil(zMax))

    const candidateCount =
      (xs1 - xs0 + 1) * (ys1 - ys0 + 1) * (zs1 - zs0 + 1)
    if (candidateCount > MAX_RASTER_CANDIDATE_VOXELS) {
      throw new SpatialValidationError(
        "LIMIT_EXCEEDED",
        `Oblique polygon anchor covers ${candidateCount} candidate voxels, exceeding limit ${MAX_RASTER_CANDIDATE_VOXELS}.`,
        {
          details: {
            reason: "ANCHOR_FOOTPRINT_LIMIT_EXCEEDED",
            candidateVoxels: candidateCount,
            maxCandidateVoxels: MAX_RASTER_CANDIDATE_VOXELS,
          },
        },
      )
    }

    // Half-voxel slab thickness along unitNormal
    const halfSlabMm =
      0.5 *
      (Math.abs(dot3(colVec(0), unitNormal)) +
        Math.abs(dot3(colVec(1), unitNormal)) +
        Math.abs(dot3(colVec(2), unitNormal))) +
      1e-6

    for (let zz = zs0; zz <= zs1; zz += 1) {
      for (let yy = ys0; yy <= ys1; yy += 1) {
        for (let xx = xs0; xx <= xs1; xx += 1) {
          const worldPt = voxelToWorldLPS(validGrid, [xx, yy, zz])
          const rel = sub3(worldPt, planeOrigin)
          if (Math.abs(dot3(rel, unitNormal)) <= halfSlabMm) {
            const px = dot3(rel, b1)
            const py = dot3(rel, b2)
            if (pointInPolygon2D(px, py, polyX, polyY)) {
              matchedVoxels.push([xx, yy, zz])
            }
          }
        }
      }
    }
  }

  sortVoxelsCanonical(matchedVoxels)

  // Compute tight half-open bboxIjk (from matched voxels if non-empty, else from vertex voxel range)
  let bboxIjk: MaskBboxXYZHalfOpen
  if (matchedVoxels.length > 0) {
    let bx0 = Infinity
    let bx1 = -Infinity
    let by0 = Infinity
    let by1 = -Infinity
    let bz0 = Infinity
    let bz1 = -Infinity
    for (const [vx, vy, vz] of matchedVoxels) {
      if (vx < bx0) bx0 = vx
      if (vx + 1 > bx1) bx1 = vx + 1
      if (vy < by0) by0 = vy
      if (vy + 1 > by1) by1 = vy + 1
      if (vz < bz0) bz0 = vz
      if (vz + 1 > bz1) bz1 = vz + 1
    }
    bboxIjk = [bx0, bx1, by0, by1, bz0, bz1]
  } else {
    let bx0 = nx - 1
    let bx1 = 1
    let by0 = ny - 1
    let by1 = 1
    let bz0 = nz - 1
    let bz1 = 1
    for (const q of qPts) {
      const ix = Math.min(nx - 1, Math.max(0, Math.round(q[0])))
      const iy = Math.min(ny - 1, Math.max(0, Math.round(q[1])))
      const iz = Math.min(nz - 1, Math.max(0, Math.round(q[2])))
      if (ix < bx0) bx0 = ix
      if (ix + 1 > bx1) bx1 = ix + 1
      if (iy < by0) by0 = iy
      if (iy + 1 > by1) by1 = iy + 1
      if (iz < bz0) bz0 = iz
      if (iz + 1 > bz1) bz1 = iz + 1
    }
    bboxIjk = [bx0, Math.max(bx0 + 1, bx1), by0, Math.max(by0 + 1, by1), bz0, Math.max(bz0 + 1, bz1)]
  }

  return {
    planeOriginLPS: planeOrigin,
    normalLPS: unitNormal,
    polygonLPS: pts,
    areaMm2: normZero(Number(areaMm2.toFixed(6))),
    perimeterMm: normZero(Number(perimeterMm.toFixed(6))),
    ...(matchedOrthogonal
      ? {
          plane: matchedOrthogonal.plane,
          sliceIndex: matchedOrthogonal.sliceIndex,
        }
      : {}),
    bboxIjk,
    matchedVoxels,
  }
}

/**
 * Computes physical LPS min/max bounds enclosing all 8 corner voxel centers of a half-open roiIjk.
 */
export function computePhysicalBoundsLPSForRoiIjk(
  grid: RegularGrid,
  roiIjk: MaskBboxXYZHalfOpen,
): PhysicalBoundsLPS {
  const validGrid = validateRegularGrid(grid)
  const [x0, x1, y0, y1, z0, z1] = roiIjk
  const xs = [x0, x1 - 1]
  const ys = [y0, y1 - 1]
  const zs = [z0, z1 - 1]

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const p = voxelToWorldLPS(validGrid, [x, y, z])
        if (p[0] < minX) minX = p[0]
        if (p[1] < minY) minY = p[1]
        if (p[2] < minZ) minZ = p[2]
        if (p[0] > maxX) maxX = p[0]
        if (p[1] > maxY) maxY = p[1]
        if (p[2] > maxZ) maxZ = p[2]
      }
    }
  }

  return {
    minLPS: [normZero(minX), normZero(minY), normZero(minZ)],
    maxLPS: [normZero(maxX), normZero(maxY), normZero(maxZ)],
  }
}

/**
 * Converts physical LPS bounding box { minLPS, maxLPS } into exact half-open integer roiIjk,
 * strictly rejecting any bounds extending outside volume dimensions.
 */
export function computeRoiIjkFromPhysicalBoundsLPS(
  grid: RegularGrid,
  bounds: PhysicalBoundsLPS,
): MaskBboxXYZHalfOpen {
  const validGrid = validateRegularGrid(grid)
  const [nx, ny, nz] = validGrid.dimensionsXYZ
  const dims: readonly [number, number, number] = [nx, ny, nz]

  const xs = [bounds.minLPS[0], bounds.maxLPS[0]]
  const ys = [bounds.minLPS[1], bounds.maxLPS[1]]
  const zs = [bounds.minLPS[2], bounds.maxLPS[2]]

  let minQ = [Infinity, Infinity, Infinity]
  let maxQ = [-Infinity, -Infinity, -Infinity]

  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const q = worldLPSToVoxel(validGrid, [x, y, z])
        for (let axis = 0; axis < 3; axis += 1) {
          if (q[axis] < minQ[axis]) minQ[axis] = q[axis]
          if (q[axis] > maxQ[axis]) maxQ[axis] = q[axis]
        }
      }
    }
  }

  for (let axis = 0; axis < 3; axis += 1) {
    if (minQ[axis] < -0.5 || maxQ[axis] > dims[axis] - 0.5) {
      throw new SpatialValidationError(
        "INVALID_ARGUMENT",
        `roiBoundsLPS extends outside target volume bounds along axis ${axis}.`,
        {
          details: {
            reason: "INVALID_ROI_BOUNDS",
            axis,
            dimensionsXYZ: [nx, ny, nz],
          },
        },
      )
    }
  }

  const x0 = Math.max(0, Math.floor(minQ[0] + 0.5 - 1e-6))
  const x1 = Math.min(nx, Math.ceil(maxQ[0] + 0.5 + 1e-6))
  const y0 = Math.max(0, Math.floor(minQ[1] + 0.5 - 1e-6))
  const y1 = Math.min(ny, Math.ceil(maxQ[1] + 0.5 + 1e-6))
  const z0 = Math.max(0, Math.floor(minQ[2] + 0.5 - 1e-6))
  const z1 = Math.min(nz, Math.ceil(maxQ[2] + 0.5 + 1e-6))

  if (!(0 <= x0 && x0 < x1 && x1 <= nx && 0 <= y0 && y0 < y1 && y1 <= ny && 0 <= z0 && z0 < z1 && z1 <= nz)) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "roiBoundsLPS resolves to an empty or out-of-bounds voxel ROI.",
      { details: { reason: "INVALID_ROI_BOUNDS", dimensionsXYZ: [nx, ny, nz] } },
    )
  }

  return [x0, x1, y0, y1, z0, z1]
}

/**
 * Computes the half-open intersection of two 3D voxel bounding boxes, or null if disjoint.
 */
export function intersectRoiIjk(
  a: MaskBboxXYZHalfOpen,
  b: MaskBboxXYZHalfOpen,
): MaskBboxXYZHalfOpen | null {
  const x0 = Math.max(a[0], b[0])
  const x1 = Math.min(a[1], b[1])
  const y0 = Math.max(a[2], b[2])
  const y1 = Math.min(a[3], b[3])
  const z0 = Math.max(a[4], b[4])
  const z1 = Math.min(a[5], b[5])
  if (x0 >= x1 || y0 >= y1 || z0 >= z1) {
    return null
  }
  return [x0, x1, y0, y1, z0, z1]
}
