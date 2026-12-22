import type { Vec2, Vec3 } from "@medical-spatial/contracts"

interface BrushPlane {
  origin: Vec3
  stepU: Vec3
  stepV: Vec3
}

export interface PixelBbox {
  minU: number
  minV: number
  maxU: number
  maxV: number
}

export function roundCoord(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6
  return rounded === 0 ? 0 : rounded
}

export function pixelToPoint(
  obs: BrushPlane,
  u: number,
  v: number,
): Vec3 {
  return [
    roundCoord(obs.origin[0] + u * obs.stepU[0] + v * obs.stepV[0]),
    roundCoord(obs.origin[1] + u * obs.stepU[1] + v * obs.stepV[1]),
    roundCoord(obs.origin[2] + u * obs.stepU[2] + v * obs.stepV[2]),
  ]
}

function vec3Norm(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2])
}

/** Rasterize in the plane's native units (mm for a pinned LPS observation, px for local pictures). */
export function rasterizeBrushSegment(
  mask: Uint8Array,
  width: number,
  height: number,
  obs: BrushPlane,
  p0: Vec2,
  p1: Vec2,
  radius: number,
): { readonly addedCount: number; readonly bbox: PixelBbox | null } {
  const spacingU = Math.max(1e-6, vec3Norm(obs.stepU))
  const spacingV = Math.max(1e-6, vec3Norm(obs.stepV))
  const padU = Math.ceil(radius / spacingU) + 1
  const padV = Math.ceil(radius / spacingV) + 1

  const minU = Math.max(0, Math.floor(Math.min(p0[0], p1[0])) - padU)
  const maxU = Math.min(width - 1, Math.ceil(Math.max(p0[0], p1[0])) + padU)
  const minV = Math.max(0, Math.floor(Math.min(p0[1], p1[1])) - padV)
  const maxV = Math.min(height - 1, Math.ceil(Math.max(p0[1], p1[1])) + padV)

  const a = pixelToPoint(obs, p0[0], p0[1])
  const b = pixelToPoint(obs, p1[0], p1[1])
  const abx = b[0] - a[0]
  const aby = b[1] - a[1]
  const abz = b[2] - a[2]
  const abLenSq = abx * abx + aby * aby + abz * abz
  const rSq = radius * radius

  let addedCount = 0
  let hitMinU = width
  let hitMinV = height
  let hitMaxU = -1
  let hitMaxV = -1

  for (let v = minV; v <= maxV; v += 1) {
    const rowOff = v * width
    for (let u = minU; u <= maxU; u += 1) {
      if (mask[rowOff + u] === 1) continue
      const wx = obs.origin[0] + u * obs.stepU[0] + v * obs.stepV[0]
      const wy = obs.origin[1] + u * obs.stepU[1] + v * obs.stepV[1]
      const wz = obs.origin[2] + u * obs.stepU[2] + v * obs.stepV[2]

      let t = 0
      if (abLenSq > 1e-12) {
        t = ((wx - a[0]) * abx + (wy - a[1]) * aby + (wz - a[2]) * abz) / abLenSq
        if (t < 0) t = 0
        else if (t > 1) t = 1
      }
      const dx = wx - (a[0] + t * abx)
      const dy = wy - (a[1] + t * aby)
      const dz = wz - (a[2] + t * abz)
      if (dx * dx + dy * dy + dz * dz <= rSq) {
        mask[rowOff + u] = 1
        addedCount += 1
        if (u < hitMinU) hitMinU = u
        if (u > hitMaxU) hitMaxU = u
        if (v < hitMinV) hitMinV = v
        if (v > hitMaxV) hitMaxV = v
      }
    }
  }

  return {
    addedCount,
    bbox:
      addedCount > 0
        ? { minU: hitMinU, minV: hitMinV, maxU: hitMaxU, maxV: hitMaxV }
        : null,
  }
}
