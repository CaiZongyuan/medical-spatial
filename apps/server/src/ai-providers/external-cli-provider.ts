import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import {
  type AiModelConfig,
  type RegularGrid,
  SafeIdSchema,
  type Vec3,
  type VoxelDtype,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"
import { applyAffine4x4, euclideanDistance3D } from "@medical-spatial/spatial"
import {
  type AiModelProviderAdapter,
  type AiProviderAvailability,
  type AiProviderSegmentationRequest,
  type AiProviderSegmentationResult,
  killProcessTree,
} from "./types.js"

export const FSL_NON_COMMERCIAL_LICENSE_NOTICE =
  "FSL BET is an external user-installed non-commercial academic binary (Oxford FMRIB). It is NEVER bundled with Medical Spatial Core or Worker. Verify your FSL license compliance before use." as const

const GRID_CORNER_TOLERANCE_MM = 1e-3
const MAX_DECOMPRESSED_MASK_BYTES = 512 * 1024 * 1024

const SPATIAL_UNIT_SCALE_TO_MM: Readonly<Record<number, number>> = {
  1: 1000.0, // meters
  2: 1.0, // millimeters
  3: 0.001, // micrometers
}

/**
 * Isolated External CLI Provider Adapter for Phase 4 FSL (`BET` / `FLIRT`).
 *
 * Enforces strict non-bundled license boundary: FSL executables are NEVER bundled with
 * Medical Spatial Core/Worker and are invoked only when an operator explicitly configures
 * an external user-installed runtime (Linux/macOS or Windows WSL2), with zero local paths
 * leaked into Core public payloads.
 */
export interface ExternalCliToolHandler {
  readonly toolId: string
  readonly licenseNotice: string
  execute(
    request: AiProviderSegmentationRequest,
  ): Promise<AiProviderSegmentationResult>
}

export interface ExternalCliAiProviderOptions {
  readonly tools?: Readonly<Record<string, ExternalCliToolHandler>>
}

export interface FslBetExternalCliOptions {
  /** Execution environment: native POSIX `bet` or Windows WSL2 (`wsl`). */
  readonly runtime: "native" | "wsl"
  /** Explicit binary path or command name (defaults to "bet" for native, "wsl" for wsl). Never passed to a shell. */
  readonly executable?: string
  /** Optional leading arguments prepended before `<input> <outputBase> -m -n -f <val>` (e.g. `["--", "bet"]` for WSL or `[scriptPath]` for test stubs). */
  readonly prefixArgs?: readonly string[]
  /** Fractional intensity threshold `-f` in (0, 1), default 0.5. */
  readonly fractionalIntensity?: number
  /** Optional additional vetted FSL BET flags (e.g. `["-R"]` or `["-B"]`). */
  readonly extraArgs?: readonly string[]
  /** Hard execution timeout in ms (default 180_000). */
  readonly timeoutMs?: number
  /** Optional segment metadata overrides (default segmentId "brain", label "Brain (FSL BET)"). */
  readonly segmentId?: string
  readonly segmentLabel?: string
  /** Optional host-to-WSL path mapper (defaults to `windowsPathToWslPath` when `runtime === "wsl"`). */
  readonly mapHostPathToGuest?: (hostPath: string) => string
}

/** Convert a Windows drive path (`<drive>:/dir/file`) to a WSL2 `/mnt/<drive>/dir/file` path. */
export function windowsPathToWslPath(hostPath: string): string {
  const driveMatch = /^([A-Za-z]):[\\/](.*)$/.exec(hostPath)
  if (!driveMatch) {
    return hostPath.replaceAll("\\", "/")
  }
  const drive = driveMatch[1]!.toLowerCase()
  const rest = driveMatch[2]!.replaceAll("\\", "/")
  return `/mnt/${drive}/${rest}`
}

function lpsToRas4x4(mLps: readonly number[]): number[] {
  // diag(-1, -1, 1, 1) @ M_lps negates rows 0 and 1
  return [
    -mLps[0]!, -mLps[1]!, -mLps[2]!, -mLps[3]!,
    -mLps[4]!, -mLps[5]!, -mLps[6]!, -mLps[7]!,
    mLps[8]!, mLps[9]!, mLps[10]!, mLps[11]!,
    0, 0, 0, 1,
  ]
}

function rotationToNiftiQuaternion(r: readonly number[]): [number, number, number] {
  const r00 = r[0]!, r01 = r[1]!, r02 = r[2]!
  const r10 = r[3]!, r11 = r[4]!, r12 = r[5]!
  const r20 = r[6]!, r21 = r[7]!, r22 = r[8]!
  const trace = r00 + r11 + r22
  let a: number, b: number, c: number, d: number
  if (trace > 0) {
    const s = 2 * Math.sqrt(trace + 1)
    a = 0.25 * s
    b = (r21 - r12) / s
    c = (r02 - r20) / s
    d = (r10 - r01) / s
  } else if (r00 >= r11 && r00 >= r22) {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r00 - r11 - r22))
    a = (r21 - r12) / s
    b = 0.25 * s
    c = (r01 + r10) / s
    d = (r02 + r20) / s
  } else if (r11 >= r22) {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r11 - r00 - r22))
    a = (r02 - r20) / s
    b = (r01 + r10) / s
    c = 0.25 * s
    d = (r12 + r21) / s
  } else {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r22 - r00 - r11))
    a = (r10 - r01) / s
    b = (r02 + r20) / s
    c = (r12 + r21) / s
    d = 0.25 * s
  }
  const norm = Math.hypot(a, b, c, d)
  if (norm > 0) {
    a /= norm
    b /= norm
    c /= norm
    d /= norm
  }
  if (a < 0) {
    b = -b
    c = -c
    d = -d
  }
  return [b, c, d]
}

function writeLosslessNifti1Gz(params: {
  readonly outPath: string
  readonly regularGrid: RegularGrid
  readonly dtype: VoxelDtype
  readonly rawVolumeBytes: Buffer
  readonly rescaleSlope?: number
  readonly rescaleIntercept?: number
  readonly sliceRescale?: ReadonlyArray<{
    readonly zIndex: number
    readonly slope: number
    readonly intercept: number
  }>
}): void {
  const [nx, ny, nz] = params.regularGrid.dimensionsXYZ
  const dtypeMap: Record<VoxelDtype, readonly [number, number, number]> = {
    uint8: [2, 8, 1],
    int16: [4, 16, 2],
    uint16: [512, 16, 2],
    float32: [16, 32, 4],
  }
  const [srcDtCode, srcBitpix, srcBpp] = dtypeMap[params.dtype]
  const expectedBytes = nx * ny * nz * srcBpp
  if (params.rawVolumeBytes.byteLength !== expectedBytes) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume binary byte length (${params.rawVolumeBytes.byteLength}) does not match expected ${expectedBytes}.`,
    )
  }

  const baseSlope =
    params.rescaleSlope !== undefined &&
    Number.isFinite(params.rescaleSlope) &&
    params.rescaleSlope !== 0
      ? params.rescaleSlope
      : 1.0
  const baseIntercept =
    params.rescaleIntercept !== undefined &&
    Number.isFinite(params.rescaleIntercept)
      ? params.rescaleIntercept
      : 0.0

  // Detect per-slice varying DICOM rescale slope/intercept and bake into float32
  // so external tools receive physically calibrated intensities without distortion.
  let hasVaryingSliceRescale = false
  const sliceSlopes = new Float64Array(nz).fill(baseSlope)
  const sliceIntercepts = new Float64Array(nz).fill(baseIntercept)
  if (params.sliceRescale && params.sliceRescale.length > 0) {
    for (const entry of params.sliceRescale) {
      if (
        Number.isInteger(entry.zIndex) &&
        entry.zIndex >= 0 &&
        entry.zIndex < nz &&
        Number.isFinite(entry.slope) &&
        entry.slope !== 0 &&
        Number.isFinite(entry.intercept)
      ) {
        sliceSlopes[entry.zIndex] = entry.slope
        sliceIntercepts[entry.zIndex] = entry.intercept
      }
    }
    const refSlope = sliceSlopes[0]!
    const refIntercept = sliceIntercepts[0]!
    for (let z = 1; z < nz; z += 1) {
      if (
        Math.abs(sliceSlopes[z]! - refSlope) > 1e-9 ||
        Math.abs(sliceIntercepts[z]! - refIntercept) > 1e-9
      ) {
        hasVaryingSliceRescale = true
        break
      }
    }
  }

  let outDtCode = srcDtCode
  let outBitpix = srcBitpix
  let outSclSlope = sliceSlopes[0]!
  let outSclInter = sliceIntercepts[0]!
  let outPayloadBytes: Buffer = params.rawVolumeBytes

  if (hasVaryingSliceRescale) {
    const sliceLen = nx * ny
    const calibrated = new Float32Array(sliceLen * nz)
    const srcDv = new DataView(
      params.rawVolumeBytes.buffer,
      params.rawVolumeBytes.byteOffset,
      params.rawVolumeBytes.byteLength,
    )
    for (let z = 0; z < nz; z += 1) {
      const slope = sliceSlopes[z]!
      const inter = sliceIntercepts[z]!
      const zVoxelBase = z * sliceLen
      for (let i = 0; i < sliceLen; i += 1) {
        const idx = zVoxelBase + i
        const off = idx * srcBpp
        let rawVal: number
        switch (params.dtype) {
          case "uint8":
            rawVal = srcDv.getUint8(off)
            break
          case "int16":
            rawVal = srcDv.getInt16(off, true)
            break
          case "uint16":
            rawVal = srcDv.getUint16(off, true)
            break
          case "float32":
            rawVal = srcDv.getFloat32(off, true)
            break
        }
        calibrated[idx] = rawVal * slope + inter
      }
    }
    outDtCode = 16
    outBitpix = 32
    outSclSlope = 1.0
    outSclInter = 0.0
    outPayloadBytes = Buffer.from(
      calibrated.buffer,
      calibrated.byteOffset,
      calibrated.byteLength,
    )
  }

  const mRas = lpsToRas4x4(params.regularGrid.voxelToWorld)
  const sx = Math.hypot(mRas[0]!, mRas[4]!, mRas[8]!)
  const sy = Math.hypot(mRas[1]!, mRas[5]!, mRas[9]!)
  const sz = Math.hypot(mRas[2]!, mRas[6]!, mRas[10]!)
  const u0 = [mRas[0]! / sx, mRas[4]! / sx, mRas[8]! / sx]
  const u1 = [mRas[1]! / sy, mRas[5]! / sy, mRas[9]! / sy]
  const u2 = [mRas[2]! / sz, mRas[6]! / sz, mRas[10]! / sz]
  const maxDot = Math.max(
    Math.abs(u0[0]! * u1[0]! + u0[1]! * u1[1]! + u0[2]! * u1[2]!),
    Math.abs(u0[0]! * u2[0]! + u0[1]! * u2[1]! + u0[2]! * u2[2]!),
    Math.abs(u1[0]! * u2[0]! + u1[1]! * u2[1]! + u1[2]! * u2[2]!),
  )
  const hasShear = maxDot > 1e-4

  let qfac = 1.0
  let qformCode = 0
  let qb = 0, qc = 0, qd = 0
  if (!hasShear) {
    const det =
      u0[0]! * (u1[1]! * u2[2]! - u1[2]! * u2[1]!) -
      u1[0]! * (u0[1]! * u2[2]! - u0[2]! * u2[1]!) +
      u2[0]! * (u0[1]! * u1[2]! - u0[2]! * u1[1]!)
    const col2 = det < 0 ? [-u2[0]!, -u2[1]!, -u2[2]!] : u2
    if (det < 0) qfac = -1.0
    const rot = [
      u0[0]!, u1[0]!, col2[0]!,
      u0[1]!, u1[1]!, col2[1]!,
      u0[2]!, u1[2]!, col2[2]!,
    ]
    ;[qb, qc, qd] = rotationToNiftiQuaternion(rot)
    qformCode = 1
  }

  const hdr = Buffer.alloc(352)
  const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength)
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(48, 1, true)
  dv.setInt16(50, 1, true)
  dv.setInt16(52, 1, true)
  dv.setInt16(54, 1, true)
  dv.setInt16(70, outDtCode, true)
  dv.setInt16(72, outBitpix, true)
  dv.setFloat32(76, qfac, true)
  dv.setFloat32(80, sx, true)
  dv.setFloat32(84, sy, true)
  dv.setFloat32(88, sz, true)
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, outSclSlope, true)
  dv.setFloat32(116, outSclInter, true)
  dv.setUint8(123, 2) // NIFTI_UNITS_MM
  dv.setInt16(252, qformCode, true)
  dv.setInt16(254, 1, true) // sform_code = 1
  dv.setFloat32(256, qb, true)
  dv.setFloat32(260, qc, true)
  dv.setFloat32(264, qd, true)
  dv.setFloat32(268, mRas[3]!, true)
  dv.setFloat32(272, mRas[7]!, true)
  dv.setFloat32(276, mRas[11]!, true)
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, mRas[i]!, true)
    dv.setFloat32(296 + i * 4, mRas[4 + i]!, true)
    dv.setFloat32(312 + i * 4, mRas[8 + i]!, true)
  }
  hdr.write("n+1\0", 344, "ascii")

  const combined = Buffer.concat([hdr, outPayloadBytes])
  writeFileSync(params.outPath, gzipSync(combined, { level: 6 }))
}

function linearDet3x3(m: readonly number[]): number {
  return (
    m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) -
    m[1]! * (m[4]! * m[10]! - m[6]! * m[8]!) +
    m[2]! * (m[4]! * m[9]! - m[5]! * m[8]!)
  )
}

function assertFiniteInvertibleAffine(mat: readonly number[], label: string): void {
  if (mat.length !== 16 || !mat.every((v) => Number.isFinite(v))) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `FSL BET output mask ${label} contains non-finite affine entries.`,
      { details: { reason: "NON_FINITE_MASK_AFFINE", transform: label } },
    )
  }
  const det = linearDet3x3(mat)
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `FSL BET output mask ${label} affine is singular or degenerate.`,
      { details: { reason: "SINGULAR_MASK_AFFINE", transform: label } },
    )
  }
}

function buildQformRas(
  pixdim: readonly number[],
  qb: number,
  qc: number,
  qd: number,
  qx: number,
  qy: number,
  qz: number,
  unitScale: number,
): number[] {
  if (
    !pixdim.every((v) => Number.isFinite(v)) ||
    pixdim[1]! <= 0 ||
    pixdim[2]! <= 0 ||
    pixdim[3]! <= 0 ||
    !Number.isFinite(qb) ||
    !Number.isFinite(qc) ||
    !Number.isFinite(qd) ||
    !Number.isFinite(qx) ||
    !Number.isFinite(qy) ||
    !Number.isFinite(qz)
  ) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      "FSL BET output mask has non-finite or non-positive qform/pixdim spatial calibration.",
      { details: { reason: "INVALID_QFORM_CALIBRATION" } },
    )
  }
  const normSq = qb * qb + qc * qc + qd * qd
  if (!Number.isFinite(normSq) || normSq > 1 + 1e-6) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      "FSL BET output mask has an invalid qform quaternion.",
      { details: { reason: "INVALID_QUATERNION" } },
    )
  }
  const a = Math.sqrt(Math.max(0, 1 - normSq))
  const r00 = a * a + qb * qb - qc * qc - qd * qd
  const r01 = 2 * (qb * qc - a * qd)
  const r02 = 2 * (qb * qd + a * qc)
  const r10 = 2 * (qb * qc + a * qd)
  const r11 = a * a + qc * qc - qb * qb - qd * qd
  const r12 = 2 * (qc * qd - a * qb)
  const r20 = 2 * (qb * qd - a * qc)
  const r21 = 2 * (qc * qd + a * qb)
  const r22 = a * a + qd * qd - qb * qb - qc * qc
  const qfac = pixdim[0]! < 0 ? -1 : 1
  const sx = pixdim[1]! * unitScale
  const sy = pixdim[2]! * unitScale
  const sz = qfac * pixdim[3]! * unitScale
  return [
    r00 * sx, r01 * sy, r02 * sz, qx * unitScale,
    r10 * sx, r11 * sy, r12 * sz, qy * unitScale,
    r20 * sx, r21 * sy, r22 * sz, qz * unitScale,
    0, 0, 0, 1,
  ]
}

function maxCornerDeltaMm(
  matA: readonly number[],
  matB: readonly number[],
  dims: readonly [number, number, number],
): number {
  const maxCx = Math.max(1, dims[0] - 1)
  const maxCy = Math.max(1, dims[1] - 1)
  const maxCz = Math.max(1, dims[2] - 1)
  let maxDelta = 0
  for (const cx of [0, maxCx]) {
    for (const cy of [0, maxCy]) {
      for (const cz of [0, maxCz]) {
        const pa = applyAffine4x4(matA, [cx, cy, cz] as Vec3)
        const pb = applyAffine4x4(matB, [cx, cy, cz] as Vec3)
        const dist = euclideanDistance3D(pa, pb)
        if (!Number.isFinite(dist)) {
          return Number.NaN
        }
        maxDelta = Math.max(maxDelta, dist)
      }
    }
  }
  return maxDelta
}

const NIFTI2_MAGIC = Buffer.from([0x6e, 0x2b, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a])

export function validateExternalNiftiBinaryMask(params: {
  readonly maskPath: string
  readonly expectedGrid: RegularGrid
}): { readonly maskU8: Uint8Array; readonly voxelCount: number } {
  const rawDisk = readFileSync(params.maskPath)
  const isGzip = rawDisk.length >= 2 && rawDisk[0] === 0x1f && rawDisk[1] === 0x8b
  let buf: Buffer
  try {
    buf = isGzip
      ? gunzipSync(rawDisk, { maxOutputLength: MAX_DECOMPRESSED_MASK_BYTES })
      : rawDisk
  } catch {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      "FSL BET output mask NIfTI stream is corrupt or exceeds size limits.",
      { details: { reason: "CORRUPT_EXTERNAL_MASK_NIFTI" } },
    )
  }

  if (buf.byteLength < 348) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      "FSL BET output mask NIfTI header is truncated.",
      { details: { reason: "TRUNCATED_EXTERNAL_MASK_NIFTI" } },
    )
  }

  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const leSize = dv.getInt32(0, true)
  const beSize = dv.getInt32(0, false)
  let littleEndian: boolean
  let isNifti2: boolean
  if (leSize === 348) {
    littleEndian = true
    isNifti2 = false
  } else if (beSize === 348) {
    littleEndian = false
    isNifti2 = false
  } else if (leSize === 540) {
    littleEndian = true
    isNifti2 = true
  } else if (beSize === 540) {
    littleEndian = false
    isNifti2 = true
  } else {
    throw new CoreStoreError(
      "UNSUPPORTED_FORMAT",
      "FSL BET output mask is not a valid single-file NIfTI-1 or NIfTI-2 image.",
      { details: { reason: "INVALID_EXTERNAL_MASK_HEADER" } },
    )
  }

  let ndim: number
  let nx: number, ny: number, nz: number
  let dtCode: number
  let rawVoxOffset: number
  let sclSlope: number, sclInter: number
  let xyztUnits: number
  let qformCode: number, sformCode: number
  let pixdim: number[]
  let qb: number, qc: number, qd: number, qx: number, qy: number, qz: number
  let srowX: number[], srowY: number[], srowZ: number[]

  if (!isNifti2) {
    const magic = buf.subarray(344, 348).toString("ascii")
    if (magic !== "n+1\0") {
      throw new CoreStoreError(
        "UNSUPPORTED_FORMAT",
        "FSL BET output mask has invalid NIfTI-1 magic bytes.",
        { details: { reason: "INVALID_NIFTI_MAGIC" } },
      )
    }
    ndim = dv.getInt16(40, littleEndian)
    nx = dv.getInt16(42, littleEndian)
    ny = dv.getInt16(44, littleEndian)
    nz = dv.getInt16(46, littleEndian)
    for (let k = 4; k <= Math.min(ndim, 7); k += 1) {
      if (dv.getInt16(40 + k * 2, littleEndian) > 1) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          "FSL BET output mask must be a 3D scalar mask volume.",
          { details: { reason: "MASK_NDIM_MISMATCH", ndim } },
        )
      }
    }
    dtCode = dv.getInt16(70, littleEndian)
    pixdim = Array.from({ length: 4 }, (_, i) => dv.getFloat32(76 + i * 4, littleEndian))
    rawVoxOffset = dv.getFloat32(108, littleEndian)
    sclSlope = dv.getFloat32(112, littleEndian)
    sclInter = dv.getFloat32(116, littleEndian)
    xyztUnits = dv.getUint8(123)
    qformCode = dv.getInt16(252, littleEndian)
    sformCode = dv.getInt16(254, littleEndian)
    qb = dv.getFloat32(256, littleEndian)
    qc = dv.getFloat32(260, littleEndian)
    qd = dv.getFloat32(264, littleEndian)
    qx = dv.getFloat32(268, littleEndian)
    qy = dv.getFloat32(272, littleEndian)
    qz = dv.getFloat32(276, littleEndian)
    srowX = Array.from({ length: 4 }, (_, i) => dv.getFloat32(280 + i * 4, littleEndian))
    srowY = Array.from({ length: 4 }, (_, i) => dv.getFloat32(296 + i * 4, littleEndian))
    srowZ = Array.from({ length: 4 }, (_, i) => dv.getFloat32(312 + i * 4, littleEndian))
  } else {
    if (buf.byteLength < 540) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "FSL BET output mask NIfTI-2 header is truncated.",
      )
    }
    if (!buf.subarray(4, 12).equals(NIFTI2_MAGIC)) {
      throw new CoreStoreError(
        "UNSUPPORTED_FORMAT",
        "FSL BET output mask has invalid NIfTI-2 magic bytes.",
        { details: { reason: "INVALID_NIFTI_MAGIC" } },
      )
    }
    dtCode = dv.getInt16(12, littleEndian)
    ndim = Number(dv.getBigInt64(16, littleEndian))
    nx = Number(dv.getBigInt64(24, littleEndian))
    ny = Number(dv.getBigInt64(32, littleEndian))
    nz = Number(dv.getBigInt64(40, littleEndian))
    for (let k = 4; k <= Math.min(ndim, 7); k += 1) {
      if (Number(dv.getBigInt64(16 + k * 8, littleEndian)) > 1) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          "FSL BET output mask must be a 3D scalar mask volume.",
          { details: { reason: "MASK_NDIM_MISMATCH", ndim } },
        )
      }
    }
    pixdim = Array.from({ length: 4 }, (_, i) => dv.getFloat64(104 + i * 8, littleEndian))
    rawVoxOffset = Number(dv.getBigInt64(168, littleEndian))
    sclSlope = dv.getFloat64(176, littleEndian)
    sclInter = dv.getFloat64(184, littleEndian)
    qformCode = dv.getInt32(344, littleEndian)
    sformCode = dv.getInt32(348, littleEndian)
    qb = dv.getFloat64(352, littleEndian)
    qc = dv.getFloat64(360, littleEndian)
    qd = dv.getFloat64(368, littleEndian)
    qx = dv.getFloat64(376, littleEndian)
    qy = dv.getFloat64(384, littleEndian)
    qz = dv.getFloat64(392, littleEndian)
    srowX = Array.from({ length: 4 }, (_, i) => dv.getFloat64(400 + i * 8, littleEndian))
    srowY = Array.from({ length: 4 }, (_, i) => dv.getFloat64(432 + i * 8, littleEndian))
    srowZ = Array.from({ length: 4 }, (_, i) => dv.getFloat64(464 + i * 8, littleEndian))
    xyztUnits = dv.getInt32(500, littleEndian)
  }

  const minHeaderBytes = isNifti2 ? 540 : 348
  if (!Number.isFinite(rawVoxOffset)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      "FSL BET output mask has non-finite vox_offset.",
      { details: { reason: "NON_FINITE_VOX_OFFSET" } },
    )
  }
  const voxOffset = Math.trunc(rawVoxOffset)

  const [ex, ey, ez] = params.expectedGrid.dimensionsXYZ
  if (ndim < 3 || ndim > 7 || nx !== ex || ny !== ey || nz !== ez) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `FSL BET output mask dimensions [${nx}, ${ny}, ${nz}] do not match input volume RegularGrid [${ex}, ${ey}, ${ez}]. Medical Spatial never silently resamples external masks.`,
      {
        details: {
          reason: "MASK_GRID_MISMATCH",
          expectedDimensionsXYZ: [ex, ey, ez],
          maskDimensionsXYZ: [nx, ny, nz],
          bundled: false,
        },
      },
    )
  }

  const unitScale = SPATIAL_UNIT_SCALE_TO_MM[xyztUnits & 0x07]
  if (unitScale === undefined) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      "FSL BET output mask is missing valid NIfTI spatial units (mm/m/um).",
      { details: { reason: "UNKNOWN_SPATIAL_UNIT" } },
    )
  }
  if (qformCode <= 0 && sformCode <= 0) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      "FSL BET output mask lacks qform/sform spatial calibration; matching array dimensions alone does not imply alignment.",
      { details: { reason: "MASK_MISSING_SPATIAL_CALIBRATION" } },
    )
  }

  const qformLps =
    qformCode > 0
      ? lpsToRas4x4(buildQformRas(pixdim, qb, qc, qd, qx, qy, qz, unitScale))
      : null
  const sformLps =
    sformCode > 0
      ? lpsToRas4x4([
          srowX[0]! * unitScale, srowX[1]! * unitScale, srowX[2]! * unitScale, srowX[3]! * unitScale,
          srowY[0]! * unitScale, srowY[1]! * unitScale, srowY[2]! * unitScale, srowY[3]! * unitScale,
          srowZ[0]! * unitScale, srowZ[1]! * unitScale, srowZ[2]! * unitScale, srowZ[3]! * unitScale,
          0, 0, 0, 1,
        ])
      : null

  if (qformLps) assertFiniteInvertibleAffine(qformLps, "qform")
  if (sformLps) assertFiniteInvertibleAffine(sformLps, "sform")

  if (qformLps && sformLps) {
    const qsDelta = maxCornerDeltaMm(qformLps, sformLps, [ex, ey, ez])
    if (!Number.isFinite(qsDelta) || qsDelta > GRID_CORNER_TOLERANCE_MM) {
      throw new CoreStoreError(
        "SPATIAL_MISMATCH",
        `FSL BET output mask has conflicting qform/sform transforms (max corner delta ${Number.isFinite(qsDelta) ? qsDelta.toFixed(6) : "NaN"} mm).`,
        { details: { reason: "QFORM_SFORM_CONFLICT", maxCornerDeltaMm: Number.isFinite(qsDelta) ? qsDelta : null } },
      )
    }
  }

  const selectedLps = sformLps ?? qformLps!
  const refDelta = maxCornerDeltaMm(
    selectedLps,
    params.expectedGrid.voxelToWorld,
    [ex, ey, ez],
  )
  if (!Number.isFinite(refDelta) || refDelta > GRID_CORNER_TOLERANCE_MM) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `FSL BET output mask LPS grid disagrees with input volume RegularGrid (max corner delta ${Number.isFinite(refDelta) ? refDelta.toFixed(6) : "NaN"} mm > ${GRID_CORNER_TOLERANCE_MM} mm). Medical Spatial refuses to silently resample external outputs.`,
      {
        details: {
          reason: "SAME_SHAPE_SPATIAL_MISMATCH",
          maxCornerDeltaMm: Number.isFinite(refDelta) ? refDelta : null,
          toleranceMm: GRID_CORNER_TOLERANCE_MM,
          bundled: false,
        },
      },
    )
  }

  const voxelTotal = ex * ey * ez
  const bppMap: Readonly<Record<number, number>> = {
    2: 1, // uint8
    256: 1, // int8
    4: 2, // int16
    512: 2, // uint16
    8: 4, // int32
    768: 4, // uint32
    16: 4, // float32
    64: 8, // float64
  }
  const bpp = bppMap[dtCode]
  if (!bpp) {
    throw new CoreStoreError(
      "UNSUPPORTED_FORMAT",
      `FSL BET output mask has unsupported NIfTI datatype code ${dtCode}.`,
      { details: { reason: "UNSUPPORTED_NIFTI_DATATYPE", datatypeCode: dtCode } },
    )
  }
  const dataBytes = voxelTotal * bpp
  if (voxOffset < minHeaderBytes || voxOffset + dataBytes > buf.byteLength) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      "FSL BET output mask voxel payload is truncated.",
      { details: { reason: "TRUNCATED_NIFTI_DATA" } },
    )
  }

  const scalingActive = Number.isFinite(sclSlope) && sclSlope !== 0
  if (scalingActive && !Number.isFinite(sclInter)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "FSL BET output mask has non-finite scl_inter with active scl_slope.",
      { details: { reason: "NON_FINITE_SCL_INTER" } },
    )
  }
  const effSlope = scalingActive ? sclSlope : 1.0
  const effInter = scalingActive ? sclInter : 0.0
  const maskU8 = new Uint8Array(voxelTotal)
  let voxelCount = 0

  for (let i = 0; i < voxelTotal; i += 1) {
    const off = voxOffset + i * bpp
    let raw: number
    switch (dtCode) {
      case 2:
        raw = dv.getUint8(off)
        break
      case 256:
        raw = dv.getInt8(off)
        break
      case 4:
        raw = dv.getInt16(off, littleEndian)
        break
      case 512:
        raw = dv.getUint16(off, littleEndian)
        break
      case 8:
        raw = dv.getInt32(off, littleEndian)
        break
      case 768:
        raw = dv.getUint32(off, littleEndian)
        break
      case 16:
        raw = dv.getFloat32(off, littleEndian)
        break
      case 64:
        raw = dv.getFloat64(off, littleEndian)
        break
      default:
        raw = 0
    }
    if (!Number.isFinite(raw)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "FSL BET output mask contains non-finite voxel values.",
        { details: { reason: "NON_FINITE_MASK_VOXELS" } },
      )
    }
    const val = raw * effSlope + effInter
    if (val > 0.5) {
      maskU8[i] = 1
      voxelCount += 1
    }
  }

  return { maskU8, voxelCount }
}

/**
 * Creates an opt-in external FSL `BET` brain extraction CLI handler enforcing strict
 * non-commercial license isolation:
 * 1. Exports input volume to lossless NIfTI inside an isolated temp dir (cleaned up in `finally`);
 * 2. Spawns the explicitly configured external `bet` / `wsl bet` process with `shell: false` (zero shell injection),
 *    strict process-tree cancellation (`killProcessTree`), timeout, and path redaction;
 * 3. Strictly validates the returned binary mask NIfTI against the EXACT input `RegularGrid`
 *    (failing closed with `SPATIAL_MISMATCH` on mismatch — never silently resampling);
 * 4. Stages the validated binary mask for Core `algorithm.submitResult` as an unapproved candidate (`approvedHead: null`).
 */
export function resolveFslBetSpawnSpec(
  options: FslBetExternalCliOptions,
  inputHostPath: string,
  outputBaseHostPath: string,
): { readonly executable: string; readonly args: readonly string[] } {
  const runtime = options.runtime
  const executable =
    options.executable?.trim() || (runtime === "wsl" ? "wsl" : "bet")
  const prefixArgs =
    options.prefixArgs !== undefined
      ? [...options.prefixArgs]
      : runtime === "wsl"
        ? ["--", "bet"]
        : []
  const fractionalIntensity = options.fractionalIntensity ?? 0.5
  const extraArgs = [...(options.extraArgs ?? [])]
  const mapPath =
    options.mapHostPathToGuest ??
    (runtime === "wsl" ? windowsPathToWslPath : (p: string) => p)

  const guestInput = mapPath(inputHostPath)
  const guestOutputBase = mapPath(outputBaseHostPath)
  return {
    executable,
    args: [
      ...prefixArgs,
      guestInput,
      guestOutputBase,
      "-m",
      "-n",
      "-f",
      String(fractionalIntensity),
      ...extraArgs,
    ],
  }
}

export function createFslBetExternalCliHandler(
  options: FslBetExternalCliOptions,
): ExternalCliToolHandler {
  const runtime = options.runtime
  const fractionalIntensity = options.fractionalIntensity ?? 0.5
  if (
    !Number.isFinite(fractionalIntensity) ||
    fractionalIntensity <= 0 ||
    fractionalIntensity >= 1
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "FSL BET fractionalIntensity (-f) must be a finite number strictly inside (0, 1).",
      { details: { field: "fractionalIntensity" } },
    )
  }
  const timeoutMs = options.timeoutMs ?? 180_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "FSL BET timeoutMs must be a positive finite number.",
      { details: { field: "timeoutMs" } },
    )
  }
  const extraArgs = [...(options.extraArgs ?? [])]
  for (const arg of extraArgs) {
    if (
      typeof arg !== "string" ||
      arg.length === 0 ||
      arg.includes("\0") ||
      /[\r\n]/.test(arg)
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "FSL BET extraArgs must contain only non-empty single-line strings without NUL bytes.",
        { details: { field: "extraArgs" } },
      )
    }
  }
  const segmentIdParsed = SafeIdSchema.safeParse(
    options.segmentId?.trim() || "brain",
  )
  if (!segmentIdParsed.success) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "FSL BET segmentId must be a valid SafeId.",
      { details: { field: "segmentId" } },
    )
  }
  const segmentId = segmentIdParsed.data
  const segmentLabel = options.segmentLabel?.trim() || "Brain (FSL BET)"

  return {
    toolId: "fsl_bet",
    licenseNotice: FSL_NON_COMMERCIAL_LICENSE_NOTICE,
    async execute(
      request: AiProviderSegmentationRequest,
    ): Promise<AiProviderSegmentationResult> {
      const startedAt = Date.now()
      const workDir = mkdtempSync(join(tmpdir(), "ms-fsl-bet-"))
      try {
        if (request.signal.aborted) {
          throw new CoreStoreError(
            "CANCELLED",
            "FSL BET execution cancelled before NIfTI staging.",
          )
        }

        request.reportProgress({
          percent: 28,
          phase: "preparing",
          message: "Exporting lossless NIfTI volume for external FSL BET...",
        })

        const inputNiiHostPath = join(workDir, "input.nii.gz")
        const outputBaseHostPath = join(workDir, "bet_out")
        const rawVolBytes = readFileSync(request.volumePath)
        writeLosslessNifti1Gz({
          outPath: inputNiiHostPath,
          regularGrid: request.regularGrid,
          dtype: request.volumeDtype,
          rawVolumeBytes: rawVolBytes,
          rescaleSlope: request.rescaleSlope,
          rescaleIntercept: request.rescaleIntercept,
          sliceRescale: request.sliceRescale,
        })

        const { executable, args: spawnArgs } = resolveFslBetSpawnSpec(
          options,
          inputNiiHostPath,
          outputBaseHostPath,
        )

        request.reportProgress({
          percent: 45,
          phase: "inferring",
          message: `Running external non-bundled FSL BET (${runtime})...`,
        })

        await new Promise<void>((resolveRun, rejectRun) => {
          const child = spawn(executable, [...spawnArgs], {
            shell: false,
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
            detached: process.platform !== "win32",
          })

          let settled = false
          let timedOut = false
          let stderrTail = ""

          const finish = (err?: Error) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            request.signal.removeEventListener("abort", onAbort)
            if (err) rejectRun(err)
            else resolveRun()
          }

          const onAbort = () => {
            killProcessTree(child)
            finish(
              new CoreStoreError(
                "CANCELLED",
                "External FSL BET process was cancelled and terminated cleanly.",
                { details: { reason: "EXTERNAL_CLI_CANCELLED", bundled: false } },
              ),
            )
          }

          const timer = setTimeout(() => {
            timedOut = true
            killProcessTree(child)
            finish(
              new CoreStoreError(
                "WORKER_FAILED",
                `External FSL BET timed out after ${timeoutMs} ms.`,
                {
                  retryable: true,
                  details: {
                    reason: "EXTERNAL_CLI_TIMEOUT",
                    timeoutMs,
                    bundled: false,
                  },
                },
              ),
            )
          }, timeoutMs)

          request.signal.addEventListener("abort", onAbort, { once: true })
          if (request.signal.aborted) {
            onAbort()
            return
          }

          child.stderr.on("data", (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048)
          })

          child.once("error", () => {
            finish(
              new CoreStoreError(
                "WORKER_UNAVAILABLE",
                "Configured external FSL BET executable could not be launched. Verify FSL is installed externally (never bundled in Core).",
                {
                  details: {
                    reason: "EXTERNAL_CLI_SPAWN_FAILED",
                    runtime,
                    bundled: false,
                  },
                },
              ),
            )
          })

          child.once("exit", (code, signal) => {
            if (timedOut || request.signal.aborted) return
            if (code === 0) {
              finish()
              return
            }
            const safeStderr = sanitizePublicMessage(
              stderrTail.trim(),
              "External FSL BET exited with an error.",
            )
            finish(
              new CoreStoreError(
                "WORKER_FAILED",
                `External FSL BET failed (exitCode=${String(code)}, signal=${String(signal)}): ${safeStderr}`,
                {
                  details: {
                    reason: "EXTERNAL_CLI_FAILED",
                    exitCode: code,
                    signal,
                    runtime,
                    bundled: false,
                  },
                },
              ),
            )
          })
        })

        if (request.signal.aborted) {
          throw new CoreStoreError(
            "CANCELLED",
            "External FSL BET cancelled before mask validation.",
          )
        }

        request.reportProgress({
          percent: 68,
          phase: "validating",
          message: "Validating external FSL BET mask against exact RegularGrid...",
        })

        const maskPathGz = `${outputBaseHostPath}_mask.nii.gz`
        const maskPathRaw = `${outputBaseHostPath}_mask.nii`
        const maskPath = existsSync(maskPathGz)
          ? maskPathGz
          : existsSync(maskPathRaw)
            ? maskPathRaw
            : null
        if (!maskPath) {
          throw new CoreStoreError(
            "WORKER_FAILED",
            "External FSL BET completed without producing the expected binary brain mask NIfTI (_mask.nii.gz or _mask.nii).",
            { details: { reason: "FSL_BET_MISSING_MASK_OUTPUT", bundled: false } },
          )
        }

        const { maskU8, voxelCount } = validateExternalNiftiBinaryMask({
          maskPath,
          expectedGrid: request.regularGrid,
        })

        const [nx, ny, nz] = request.regularGrid.dimensionsXYZ
        const empty = voxelCount === 0
        let stagedMaskPath: string | null = null
        let stagedFileName: string | null = null
        let stagedSha: string | null = null
        if (!empty) {
          stagedFileName = `${segmentId}.u8.bin`
          stagedMaskPath = join(request.stagingDir, stagedFileName)
          writeFileSync(stagedMaskPath, maskU8)
          stagedSha = createHash("sha256").update(maskU8).digest("hex")
        }

        return {
          algorithmName: "fsl-bet",
          modelId: request.modelSpec.id,
          modelVersion: "external-cli",
          deviceUsed: `external-cli:${runtime}`,
          fellBackToCpu: false,
          durationMs: Math.max(1, Date.now() - startedAt),
          predictionStatus: empty ? "empty" : "ok",
          segments: [
            {
              segmentId,
              segmentNumber: 1,
              label: segmentLabel,
              empty,
              voxelCount,
              maskFilePath: stagedMaskPath,
              fileName: stagedFileName,
              sha256: stagedSha,
              byteLength: empty ? 0 : maskU8.byteLength,
              dimensionsXYZ: [nx, ny, nz],
              offsetIjk: [0, 0, 0],
            },
          ],
          parameters: {
            bundled: false,
            runtime,
            fractionalIntensity,
            licenseNotice: FSL_NON_COMMERCIAL_LICENSE_NOTICE,
          },
        }
      } finally {
        try {
          rmSync(workDir, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 50,
          })
        } catch {
          // Best-effort cleanup so Windows EBUSY never masks CANCELLED/WORKER_FAILED errors.
        }
      }
    },
  }
}

export class ExternalCliAiProviderAdapter implements AiModelProviderAdapter {
  readonly id = "external-cli"
  readonly kind = "external-cli" as const
  readonly displayName = "External CLI Provider (FSL BET/FLIRT Non-Bundled Boundary)"
  readonly supportsPrompts = false
  readonly supportedBackends = ["external-cli"] as const

  private readonly tools: Readonly<Record<string, ExternalCliToolHandler>>

  constructor(options: ExternalCliAiProviderOptions = {}) {
    this.tools = options.tools ?? {}
  }

  async inspectAvailability(
    _config: AiModelConfig,
  ): Promise<AiProviderAvailability> {
    const configuredToolIds = Object.keys(this.tools)
    const toolCount = configuredToolIds.length
    return {
      configuredToolIds,
      descriptor: {
        id: this.id,
        kind: this.kind,
        displayName: this.displayName,
        available: toolCount > 0,
        supportsPrompts: false,
        bundled: false,
        licenseBoundary:
          "Non-commercial external binary only (FSL BET/FLIRT never bundled in Core)",
        supportedBackends: [...this.supportedBackends],
        note:
          toolCount > 0
            ? `${toolCount} user-configured external CLI tool(s) available (${configuredToolIds.join(", ")}).`
            : "Opt-in boundary for user-installed external CLI tools (e.g. FSL BET/FLIRT); never bundled in Core.",
      },
    }
  }

  async runSegmentation(
    request: AiProviderSegmentationRequest,
  ): Promise<AiProviderSegmentationResult> {
    const handler = this.tools[request.modelSpec.id]
    if (!handler) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        `External CLI tool for model "${request.modelSpec.id}" is not configured. Non-commercial external CLI binaries (such as FSL BET/FLIRT) are intentionally not bundled with Medical Spatial Core.`,
        {
          details: {
            reason: "EXTERNAL_CLI_NOT_CONFIGURED",
            providerId: this.id,
            bundled: false,
          },
          suggestions: [
            "Configure an external user-installed CLI handler (createFslBetExternalCliHandler) or choose a local uv/HTTP model backend.",
          ],
        },
      )
    }
    return handler.execute(request)
  }
}
