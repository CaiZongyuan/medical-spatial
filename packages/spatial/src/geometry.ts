import {
  AFFINE_SINGULARITY_EPSILON,
  type AffineMatrix4x4,
  AffineMatrix4x4Schema,
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  type DimensionsXYZ,
  type ErrorCode,
  type GridComparisonResult,
  type LandmarkTransformResult,
  type RegularGrid,
  RegularGridSchema,
  SPATIAL_SCHEMA_VERSION,
  type SolidBlockVolumeResult,
  type Vec3,
  type VolumeArrayDescriptor,
  VolumeArrayDescriptorSchema,
  type VoxelDtype,
  checkSchemaVersion,
  linear3x3Determinant,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"

export const DEFAULT_MAX_ALLOCATION_BYTES = 256 * 1024 * 1024 // 256 MiB

export const DTYPE_BYTE_SIZES: Record<VoxelDtype, number> = {
  uint8: 1,
  int16: 2,
  uint16: 2,
  float32: 4,
}

export type VoxelTypedArray =
  | Int16Array
  | Uint16Array
  | Float32Array
  | Uint8Array

export class SpatialValidationError extends Error {
  readonly code: ErrorCode
  readonly details?: Record<string, unknown>
  readonly retryable: boolean
  readonly suggestions?: string[]

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      details?: Record<string, unknown>
      retryable?: boolean
      suggestions?: string[]
    },
  ) {
    super(sanitizePublicMessage(message, "Spatial geometry validation failed."))
    this.name = "SpatialValidationError"
    this.code = code
    this.details = options?.details
    this.retryable = options?.retryable ?? false
    this.suggestions = options?.suggestions
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value
}

function assertValidVec3(point: readonly number[], label: string): Vec3 {
  if (
    !Array.isArray(point) ||
    point.length !== 3 ||
    !point.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `${label} must be a 3-element tuple of finite numbers.`,
    )
  }
  return [
    normalizeZero(point[0]),
    normalizeZero(point[1]),
    normalizeZero(point[2]),
  ]
}

export function validateAffine4x4(
  matrix: unknown,
  label = "voxelToWorld",
): AffineMatrix4x4 {
  const parsed = AffineMatrix4x4Schema.safeParse(matrix)
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "Invalid 4x4 affine."
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `Invalid ${label}: ${firstIssue}`,
      {
        details: { field: label, issue: firstIssue },
        suggestions: [
          "Provide 16 finite row-major numbers with bottom row [0, 0, 0, 1] and invertible 3x3 linear block (|det| > 1e-12).",
        ],
      },
    )
  }
  return parsed.data
}

export function validateRegularGrid(input: unknown): RegularGrid {
  const versionCheck = checkSchemaVersion(input, SPATIAL_SCHEMA_VERSION)
  if (!versionCheck.ok) {
    throw new SpatialValidationError(versionCheck.code, versionCheck.message, {
      details: versionCheck.details,
      suggestions: versionCheck.suggestions,
    })
  }

  const parsed = RegularGridSchema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const issuePath = issue?.path.join(".") || "grid"
    const issueMessage = issue?.message ?? "Invalid RegularGrid."
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `Invalid RegularGrid at "${issuePath}": ${issueMessage}`,
      {
        details: {
          field: issuePath,
          issueCount: parsed.error.issues.length,
        },
        suggestions: [
          "Ensure RegularGrid uses patient LPS mm coordinates, positive integer dimensionsXYZ, and a finite invertible 4x4 row-major affine matrix.",
        ],
      },
    )
  }

  return parsed.data
}

export function computeLinear3x3Determinant(matrix: readonly number[]): number {
  validateAffine4x4(matrix, "matrix")
  return normalizeZero(linear3x3Determinant(matrix))
}

export function computeGridVoxelVolumeMm3(grid: RegularGrid): number {
  const validGrid = validateRegularGrid(grid)
  const det = linear3x3Determinant(validGrid.voxelToWorld)
  return Math.abs(det)
}

export function invertAffine4x4(matrix: readonly number[]): AffineMatrix4x4 {
  const m = validateAffine4x4(matrix, "matrix")

  const a00 = m[0]
  const a01 = m[1]
  const a02 = m[2]
  const tx = m[3]
  const a10 = m[4]
  const a11 = m[5]
  const a12 = m[6]
  const ty = m[7]
  const a20 = m[8]
  const a21 = m[9]
  const a22 = m[10]
  const tz = m[11]

  const c00 = a11 * a22 - a12 * a21
  const c01 = -(a10 * a22 - a12 * a20)
  const c02 = a10 * a21 - a11 * a20

  const c10 = -(a01 * a22 - a02 * a21)
  const c11 = a00 * a22 - a02 * a20
  const c12 = -(a00 * a21 - a01 * a20)

  const c20 = a01 * a12 - a02 * a11
  const c21 = -(a00 * a12 - a02 * a10)
  const c22 = a00 * a11 - a01 * a10

  const det = a00 * c00 + a01 * c01 + a02 * c02
  if (!Number.isFinite(det) || Math.abs(det) <= AFFINE_SINGULARITY_EPSILON) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "Affine 4x4 matrix is singular and cannot be inverted.",
    )
  }

  const invDet = 1 / det
  const r00 = c00 * invDet
  const r01 = c10 * invDet
  const r02 = c20 * invDet
  const r10 = c01 * invDet
  const r11 = c11 * invDet
  const r12 = c21 * invDet
  const r20 = c02 * invDet
  const r21 = c12 * invDet
  const r22 = c22 * invDet

  const itx = -(r00 * tx + r01 * ty + r02 * tz)
  const ity = -(r10 * tx + r11 * ty + r12 * tz)
  const itz = -(r20 * tx + r21 * ty + r22 * tz)

  return [
    normalizeZero(r00),
    normalizeZero(r01),
    normalizeZero(r02),
    normalizeZero(itx),
    normalizeZero(r10),
    normalizeZero(r11),
    normalizeZero(r12),
    normalizeZero(ity),
    normalizeZero(r20),
    normalizeZero(r21),
    normalizeZero(r22),
    normalizeZero(itz),
    0,
    0,
    0,
    1,
  ]
}

/**
 * Row-major 4x4 matrix multiplication `second * first`.
 * Applying the composed matrix to a point applies `first`, then `second`.
 */
export function composeAffine4x4(
  second: readonly number[],
  first: readonly number[],
): AffineMatrix4x4 {
  const b = validateAffine4x4(second, "second")
  const a = validateAffine4x4(first, "first")
  const out = new Array<number>(16).fill(0)
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      let sum = 0
      for (let k = 0; k < 4; k += 1) {
        sum += b[row * 4 + k] * a[k * 4 + col]
      }
      out[row * 4 + col] = normalizeZero(sum)
    }
  }
  return validateAffine4x4(out, "composed")
}

/**
 * Compose transforms listed in application order: `[T1, T2, ..., Tn]`
 * returns `Tn * ... * T2 * T1` (applying T1 first, then T2, ..., then Tn).
 */
export function composeTransformChain(
  transformsInApplicationOrder: readonly AffineMatrix4x4[],
): AffineMatrix4x4 {
  if (transformsInApplicationOrder.length === 0) {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  }
  let acc = validateAffine4x4(transformsInApplicationOrder[0], "transforms[0]")
  for (let i = 1; i < transformsInApplicationOrder.length; i += 1) {
    acc = composeAffine4x4(transformsInApplicationOrder[i], acc)
  }
  return acc
}

export function applyAffine4x4(
  matrix: readonly number[],
  point: Vec3,
): Vec3 {
  const m = validateAffine4x4(matrix, "matrix")
  const [x, y, z] = assertValidVec3(point, "point")
  return [
    normalizeZero(m[0] * x + m[1] * y + m[2] * z + m[3]),
    normalizeZero(m[4] * x + m[5] * y + m[6] * z + m[7]),
    normalizeZero(m[8] * x + m[9] * y + m[10] * z + m[11]),
  ]
}

export function voxelToWorldLPS(grid: RegularGrid, indexXYZ: Vec3): Vec3 {
  const validGrid = validateRegularGrid(grid)
  return applyAffine4x4(validGrid.voxelToWorld, indexXYZ)
}

export function worldLPSToVoxel(grid: RegularGrid, pointLPS: Vec3): Vec3 {
  const validGrid = validateRegularGrid(grid)
  const worldToVoxel = invertAffine4x4(validGrid.voxelToWorld)
  return applyAffine4x4(worldToVoxel, pointLPS)
}

export function rasToLps(pointRAS: Vec3): Vec3 {
  const [r, a, s] = assertValidVec3(pointRAS, "pointRAS")
  return [normalizeZero(-r), normalizeZero(-a), normalizeZero(s)]
}

export function lpsToRas(pointLPS: Vec3): Vec3 {
  const [l, p, s] = assertValidVec3(pointLPS, "pointLPS")
  return [normalizeZero(-l), normalizeZero(-p), normalizeZero(s)]
}

export function euclideanDistance3D(a: Vec3, b: Vec3): number {
  const [ax, ay, az] = assertValidVec3(a, "a")
  const [bx, by, bz] = assertValidVec3(b, "b")
  const dx = bx - ax
  const dy = by - ay
  const dz = bz - az
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

/**
 * Slicer RAS -> LPS parent-transform rule (plan §5.3 / T2):
 * Apply parent transforms in RAS first (in application order), then negate X & Y to LPS.
 */
export function transformRasPointsToWorldLPS(
  name: string,
  pointsRAS: readonly Vec3[],
  transformsInApplicationOrder: readonly AffineMatrix4x4[],
): LandmarkTransformResult {
  if (pointsRAS.length < 2) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "At least two RAS points are required for landmark transform verification.",
    )
  }
  const compositeRAS = composeTransformChain(transformsInApplicationOrder)
  const transformedRAS = pointsRAS.map((pt) => applyAffine4x4(compositeRAS, pt))
  const worldLPS = transformedRAS.map((pt) => rasToLps(pt))
  const pairwiseDistanceMm = euclideanDistance3D(worldLPS[0], worldLPS[1])

  return {
    name,
    transformedRAS,
    worldLPS,
    pairwiseDistanceMm,
  }
}

export function createSubgrid(
  grid: RegularGrid,
  offsetXYZ: readonly [number, number, number],
  subDimensionsXYZ: DimensionsXYZ,
): RegularGrid {
  const validGrid = validateRegularGrid(grid)

  for (let axis = 0; axis < 3; axis += 1) {
    const off = offsetXYZ[axis]
    const sub = subDimensionsXYZ[axis]
    const parentDim = validGrid.dimensionsXYZ[axis]

    if (!Number.isSafeInteger(off) || off < 0) {
      throw new SpatialValidationError(
        "INVALID_ARGUMENT",
        `Subgrid offsetXYZ[${axis}] must be a non-negative integer.`,
      )
    }
    if (!Number.isSafeInteger(sub) || sub < 1) {
      throw new SpatialValidationError(
        "INVALID_ARGUMENT",
        `Subgrid dimensionsXYZ[${axis}] must be a positive integer.`,
      )
    }
    if (off + sub > parentDim) {
      throw new SpatialValidationError(
        "INVALID_ARGUMENT",
        `Subgrid exceeds parent grid bounds on axis ${axis} (${off} + ${sub} > ${parentDim}).`,
        {
          details: { axis, offset: off, subDimension: sub, parentDimension: parentDim },
        },
      )
    }
  }

  const subOriginLPS = voxelToWorldLPS(validGrid, [
    offsetXYZ[0],
    offsetXYZ[1],
    offsetXYZ[2],
  ])
  const subAffine = [...validGrid.voxelToWorld]
  subAffine[3] = subOriginLPS[0]
  subAffine[7] = subOriginLPS[1]
  subAffine[11] = subOriginLPS[2]

  return RegularGridSchema.parse({
    schemaVersion: SPATIAL_SCHEMA_VERSION,
    spatial: { ...validGrid.spatial },
    dimensionsXYZ: [
      subDimensionsXYZ[0],
      subDimensionsXYZ[1],
      subDimensionsXYZ[2],
    ],
    voxelToWorld: subAffine,
    voxelConvention: validGrid.voxelConvention ?? "zero-based-voxel-center",
    storageOrder: validGrid.storageOrder,
    dtype: validGrid.dtype,
  })
}

export function compareGrids(
  gridA: RegularGrid,
  gridB: RegularGrid,
  toleranceMm: number = DEFAULT_GEOMETRY_TOLERANCE_MM,
): GridComparisonResult {
  const a = validateRegularGrid(gridA)
  const b = validateRegularGrid(gridB)

  if (!Number.isFinite(toleranceMm) || toleranceMm < 0) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "toleranceMm must be a non-negative finite number.",
    )
  }

  const differences: string[] = []
  const sameFrameId = a.spatial.frameId === b.spatial.frameId
  const sameDicomUid =
    a.spatial.dicomFrameOfReferenceUID === undefined ||
    b.spatial.dicomFrameOfReferenceUID === undefined ||
    a.spatial.dicomFrameOfReferenceUID === b.spatial.dicomFrameOfReferenceUID
  const sameFrame = sameFrameId && sameDicomUid

  if (!sameFrameId) {
    differences.push(
      `frameId differs (${a.spatial.frameId} vs ${b.spatial.frameId})`,
    )
  }
  if (!sameDicomUid) {
    differences.push("dicomFrameOfReferenceUID differs")
  }

  const sameDimensions =
    a.dimensionsXYZ[0] === b.dimensionsXYZ[0] &&
    a.dimensionsXYZ[1] === b.dimensionsXYZ[1] &&
    a.dimensionsXYZ[2] === b.dimensionsXYZ[2]
  if (!sameDimensions) {
    differences.push(
      `dimensionsXYZ differs (${a.dimensionsXYZ.join("x")} vs ${b.dimensionsXYZ.join("x")})`,
    )
  }

  const sameDtype = a.dtype === b.dtype
  if (!sameDtype) {
    differences.push(`dtype differs (${a.dtype} vs ${b.dtype})`)
  }

  let maxMatrixDiff = 0
  for (let i = 0; i < 16; i += 1) {
    const diff = Math.abs(a.voxelToWorld[i] - b.voxelToWorld[i])
    if (diff > maxMatrixDiff) {
      maxMatrixDiff = diff
    }
  }

  // Also compare physical LPS positions of shared bounding corners so subtle
  // spacing/orientation shifts across large grids are captured in millimeters.
  const cornerMaxX = Math.min(a.dimensionsXYZ[0], b.dimensionsXYZ[0]) - 1
  const cornerMaxY = Math.min(a.dimensionsXYZ[1], b.dimensionsXYZ[1]) - 1
  const cornerMaxZ = Math.min(a.dimensionsXYZ[2], b.dimensionsXYZ[2]) - 1
  let maxCornerDiffMm = 0
  for (const cx of [0, cornerMaxX]) {
    for (const cy of [0, cornerMaxY]) {
      for (const cz of [0, cornerMaxZ]) {
        const ptA = applyAffine4x4(a.voxelToWorld, [cx, cy, cz])
        const ptB = applyAffine4x4(b.voxelToWorld, [cx, cy, cz])
        const dist = euclideanDistance3D(ptA, ptB)
        if (dist > maxCornerDiffMm) {
          maxCornerDiffMm = dist
        }
      }
    }
  }

  const maxAffineDiffMm = Math.max(maxMatrixDiff, maxCornerDiffMm)
  if (maxAffineDiffMm > toleranceMm) {
    differences.push(
      `voxelToWorld differs (max delta ${maxAffineDiffMm.toExponential(3)} mm > tolerance ${toleranceMm} mm)`,
    )
  }

  let relation: GridComparisonResult["relation"]
  if (!sameFrame) {
    relation = "different-frame"
  } else if (differences.length === 0) {
    relation = "same-grid"
  } else {
    relation = "same-frame-different-grid"
  }

  return {
    relation,
    sameFrame,
    sameDimensions,
    sameDtype,
    maxAffineDiffMm,
    differences,
  }
}

/**
 * Validate `RegularGrid` and compute its memory buffer layout (`VolumeArrayDescriptor`)
 * while enforcing an allocation ceiling BEFORE allocating any TypedArray.
 */
export function describeVolumeArray(
  grid: RegularGrid,
  maxAllocationBytes: number = DEFAULT_MAX_ALLOCATION_BYTES,
): VolumeArrayDescriptor {
  const validGrid = validateRegularGrid(grid)
  const [nx, ny, nz] = validGrid.dimensionsXYZ
  const bytesPerVoxel = DTYPE_BYTE_SIZES[validGrid.dtype]

  const voxelCount = nx * ny * nz
  const byteLength = voxelCount * bytesPerVoxel

  if (
    !Number.isSafeInteger(voxelCount) ||
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0 ||
    byteLength > maxAllocationBytes
  ) {
    throw new SpatialValidationError(
      "LIMIT_EXCEEDED",
      `Requested volume buffer (${byteLength} bytes) exceeds pre-allocation limit (${maxAllocationBytes} bytes).`,
      {
        details: {
          dimensionsXYZ: validGrid.dimensionsXYZ,
          dtype: validGrid.dtype,
          requestedBytes: byteLength,
          maxAllocationBytes,
        },
        suggestions: [
          "Validate dimensionsXYZ or crop to a smaller ROI subgrid before allocating in memory.",
        ],
      },
    )
  }

  return VolumeArrayDescriptorSchema.parse({
    schemaVersion: SPATIAL_SCHEMA_VERSION,
    memoryOrder: "zyx",
    storageOrder: validGrid.storageOrder,
    endianness: "little",
    shapeZYX: [nz, ny, nx],
    dtype: validGrid.dtype,
    byteLength,
  })
}

export function flatOffsetZYX(
  grid: RegularGrid,
  indexXYZ: readonly [number, number, number],
): number {
  const validGrid = validateRegularGrid(grid)
  const [nx, ny, nz] = validGrid.dimensionsXYZ
  const [x, y, z] = indexXYZ

  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(z)
  ) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "Voxel index for flatOffsetZYX must consist of integer coordinates.",
    )
  }
  if (x < 0 || x >= nx || y < 0 || y >= ny || z < 0 || z >= nz) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `Voxel index [${x}, ${y}, ${z}] is out of bounds for dimensionsXYZ [${nx}, ${ny}, ${nz}].`,
    )
  }

  return x + nx * (y + ny * z)
}

/**
 * Deterministic asymmetric phantom intensity formula.
 * Uses distinct prime multipliers on X, Y, Z so any axis swap or flip immediately alters the value.
 */
export function computeDeterministicPhantomValue(
  x: number,
  y: number,
  z: number,
  dtype: VoxelDtype = "int16",
): number {
  const raw = -1000 + 3 * x + 53 * y + 733 * z
  switch (dtype) {
    case "int16":
      return ((raw + 32768) % 65536 + 65536) % 65536 - 32768
    case "uint16":
      return (((raw + 1000) % 65536) + 65536) % 65536
    case "uint8":
      return (((7 + 3 * x + 19 * y + 47 * z) % 256) + 256) % 256
    case "float32":
      return Math.fround(raw)
  }
}

function allocateTypedArray(
  dtype: VoxelDtype,
  voxelCount: number,
): VoxelTypedArray {
  switch (dtype) {
    case "int16":
      return new Int16Array(voxelCount)
    case "uint16":
      return new Uint16Array(voxelCount)
    case "uint8":
      return new Uint8Array(voxelCount)
    case "float32":
      return new Float32Array(voxelCount)
  }
}

export function generateAnisotropicPhantomBuffer(
  grid: RegularGrid,
  options?: {
    maxAllocationBytes?: number
    sourceOffsetXYZ?: readonly [number, number, number]
  },
): { descriptor: VolumeArrayDescriptor; data: VoxelTypedArray } {
  const maxAllocationBytes =
    options?.maxAllocationBytes ?? DEFAULT_MAX_ALLOCATION_BYTES
  // Pre-allocation validation & memory-cap enforcement happen BEFORE TypedArray creation.
  const descriptor = describeVolumeArray(grid, maxAllocationBytes)
  const [nz, ny, nx] = descriptor.shapeZYX
  const [ox, oy, oz] = options?.sourceOffsetXYZ ?? [0, 0, 0]

  const data = allocateTypedArray(descriptor.dtype, nx * ny * nz)
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      const rowBase = nx * (y + ny * z)
      for (let x = 0; x < nx; x += 1) {
        data[rowBase + x] = computeDeterministicPhantomValue(
          x + ox,
          y + oy,
          z + oz,
          descriptor.dtype,
        )
      }
    }
  }

  return { descriptor, data }
}

export function sampleAnisotropicPhantom(
  grid: RegularGrid,
  indexXYZ: readonly [number, number, number],
  options?: {
    maxAllocationBytes?: number
    sourceOffsetXYZ?: readonly [number, number, number]
  },
): { flatOffsetZYX: number; value: number; descriptor: VolumeArrayDescriptor } {
  const offset = flatOffsetZYX(grid, indexXYZ)
  const { descriptor, data } = generateAnisotropicPhantomBuffer(grid, options)
  return {
    flatOffsetZYX: offset,
    value: data[offset],
    descriptor,
  }
}

export function computeSolidBlockVolume(
  dimensionsXYZ: DimensionsXYZ,
  spacingMm: readonly [number, number, number],
  maxAllocationBytes: number = DEFAULT_MAX_ALLOCATION_BYTES,
): SolidBlockVolumeResult {
  const [nx, ny, nz] = dimensionsXYZ
  const [sx, sy, sz] = spacingMm

  for (const [label, dim] of [
    ["nx", nx],
    ["ny", ny],
    ["nz", nz],
  ] as const) {
    if (!Number.isSafeInteger(dim) || dim < 1) {
      throw new SpatialValidationError(
        "INVALID_ARGUMENT",
        `Solid block dimension ${label} must be a positive integer.`,
      )
    }
  }
  for (const [label, sp] of [
    ["sx", sx],
    ["sy", sy],
    ["sz", sz],
  ] as const) {
    if (typeof sp !== "number" || !Number.isFinite(sp) || sp <= 0) {
      throw new SpatialValidationError(
        "INVALID_ARGUMENT",
        `Solid block spacing ${label} must be a positive finite number.`,
      )
    }
  }

  // Solid block verification materializes a uint8 mask (1 byte/voxel) in SimpleITK;
  // enforce safe-integer & memory cap BEFORE any computation or allocation.
  const voxelCount = nx * ny * nz
  if (
    !Number.isSafeInteger(voxelCount) ||
    voxelCount <= 0 ||
    voxelCount > maxAllocationBytes
  ) {
    throw new SpatialValidationError(
      "LIMIT_EXCEEDED",
      `Requested solid block (${voxelCount} uint8 bytes) exceeds pre-allocation limit (${maxAllocationBytes} bytes).`,
      {
        details: {
          dimensionsXYZ: [nx, ny, nz],
          dtype: "uint8",
          requestedBytes: Number.isFinite(voxelCount) ? voxelCount : null,
          maxAllocationBytes,
        },
        suggestions: [
          "Reduce solidBlock.dimensionsXYZ so the uint8 verification mask stays within the pre-allocation memory budget.",
        ],
      },
    )
  }

  const voxelVolumeMm3 = sx * sy * sz
  const volumeMm3 = voxelCount * voxelVolumeMm3
  const volumeMl = volumeMm3 / 1000

  if (
    !Number.isFinite(voxelVolumeMm3) ||
    !Number.isFinite(volumeMm3) ||
    !Number.isFinite(volumeMl)
  ) {
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      "Solid block volume calculation overflowed finite floating-point range.",
    )
  }

  return {
    voxelCount,
    voxelVolumeMm3,
    volumeMm3,
    volumeMl,
  }
}
