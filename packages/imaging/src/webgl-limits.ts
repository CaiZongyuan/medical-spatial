import type { RegularGrid, Vec3 } from "@medical-spatial/contracts"
import { validateRegularGrid } from "@medical-spatial/spatial"
import type { WebGL2DriverLimits } from "./types.js"

export interface CornerstoneGridGeometry {
  dimensions: [number, number, number]
  origin: Vec3
  spacing: Vec3
  /** Column-major 3x3 unit direction matrix expected by vtkImageData / Cornerstone3D. */
  direction: [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
}

export function decomposeGridForCornerstone(
  grid: RegularGrid,
): CornerstoneGridGeometry {
  const valid = validateRegularGrid(grid)
  const m = valid.voxelToWorld

  const c0: Vec3 = [m[0], m[4], m[8]]
  const c1: Vec3 = [m[1], m[5], m[9]]
  const c2: Vec3 = [m[2], m[6], m[10]]

  const s0 = Math.hypot(c0[0], c0[1], c0[2])
  const s1 = Math.hypot(c1[0], c1[1], c1[2])
  const s2 = Math.hypot(c2[0], c2[1], c2[2])

  const d0: Vec3 = [c0[0] / s0, c0[1] / s0, c0[2] / s0]
  const d1: Vec3 = [c1[0] / s1, c1[1] / s1, c1[2] / s1]
  const d2: Vec3 = [c2[0] / s2, c2[1] / s2, c2[2] / s2]

  return {
    dimensions: [...valid.dimensionsXYZ],
    origin: [m[3], m[7], m[11]],
    spacing: [s0, s1, s2],
    // vtk.js ImageData.computeTransforms reads direction in column-major order:
    // col0 = direction[0..2], col1 = direction[3..5], col2 = direction[6..8].
    direction: [d0[0], d0[1], d0[2], d1[0], d1[1], d1[2], d2[0], d2[1], d2[2]],
  }
}

export function probeWebGL2DriverLimits(): WebGL2DriverLimits {
  const unavailable: WebGL2DriverLimits = {
    webgl2Available: false,
    renderer: "unavailable",
    vendor: "unavailable",
    max3DTextureSize: 0,
    maxTextureSize: 0,
    extTextureNorm16: false,
    textureFloatLinear: false,
    bytesPerVoxelEstimate: 4,
  }

  if (typeof document === "undefined") {
    return unavailable
  }

  const canvas = document.createElement("canvas")
  canvas.width = 2
  canvas.height = 2
  let gl: WebGL2RenderingContext | null = null
  try {
    gl = canvas.getContext("webgl2", {
      failIfMajorPerformanceCaveat: false,
    }) as WebGL2RenderingContext | null
  } catch {
    return unavailable
  }

  if (!gl) {
    return unavailable
  }

  try {
    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info")
    const renderer = debugInfo
      ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL))
      : String(gl.getParameter(gl.RENDERER))
    const vendor = debugInfo
      ? String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL))
      : String(gl.getParameter(gl.VENDOR))
    const max3DTextureSize = Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE)) || 0
    const maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0
    const extTextureNorm16 = Boolean(gl.getExtension("EXT_texture_norm16"))
    const textureFloatLinear = Boolean(gl.getExtension("OES_texture_float_linear"))

    return {
      webgl2Available: true,
      renderer,
      vendor,
      max3DTextureSize,
      maxTextureSize,
      extTextureNorm16,
      textureFloatLinear,
      bytesPerVoxelEstimate: extTextureNorm16 ? 2 : 4,
    }
  } finally {
    const lose = gl.getExtension("WEBGL_lose_context")
    lose?.loseContext()
    canvas.width = 0
    canvas.height = 0
  }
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

export function readJsHeapUsedBytes(): number | null {
  const perf = globalThis.performance as
    | (Performance & { memory?: { usedJSHeapSize?: number } })
    | undefined
  const used = perf?.memory?.usedJSHeapSize
  return typeof used === "number" && Number.isFinite(used) ? used : null
}
