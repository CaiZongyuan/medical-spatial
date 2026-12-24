import type { Vec3 } from "@medical-spatial/contracts"
import type { SurfaceMeshInput } from "./types.js"

export type SurfaceRenderStyle = "standard" | "glacier" | "ivory" | "wireframe"

export interface CameraOrbitState {
  readonly azimuthRad: number
  readonly elevationRad: number
  readonly zoomFactor: number
}

export interface ParsedMsbgSurface {
  readonly version: number
  readonly vertexCount: number
  readonly triangleCount: number
  readonly flags: number
  readonly vertices: Float32Array
  readonly normals: Float32Array
  readonly indices: Uint32Array
}

/**
 * Parses an MSBG v1 packed WebGL2 binary surface geometry buffer produced by
 * Core `spatial.reconstruct` (`surface.msbg`) into typed vertex/normal/index arrays in LPS mm.
 */
export function parseMsbgBinarySurface(
  input: ArrayBuffer | Uint8Array,
): ParsedMsbgSurface {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < 24) {
    throw new Error("MSBG binary geometry is truncated (header < 24 bytes).")
  }
  if (
    bytes[0] !== 0x4d || // 'M'
    bytes[1] !== 0x53 || // 'S'
    bytes[2] !== 0x42 || // 'B'
    bytes[3] !== 0x47 // 'G'
  ) {
    throw new Error("Invalid MSBG binary geometry magic header.")
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint32(4, true)
  if (version !== 1) {
    throw new Error(`Unsupported MSBG binary geometry version: ${version}.`)
  }
  const vertexCount = view.getUint32(8, true)
  const triangleCount = view.getUint32(12, true)
  const flags = view.getUint32(16, true)

  const vertsBytes = vertexCount * 3 * 4
  const normsBytes = vertexCount * 3 * 4
  const indicesBytes = triangleCount * 3 * 4
  const expectedTotal = 24 + vertsBytes + normsBytes + indicesBytes
  if (bytes.byteLength !== expectedTotal) {
    throw new Error(
      `MSBG byte length mismatch: expected ${expectedTotal}, got ${bytes.byteLength}.`,
    )
  }

  const vertsOffset = 24
  const normsOffset = vertsOffset + vertsBytes
  const indicesOffset = normsOffset + normsBytes

  const toAlignedCopy = (offset: number, lengthBytes: number): ArrayBuffer => {
    const copy = new ArrayBuffer(lengthBytes)
    new Uint8Array(copy).set(bytes.subarray(offset, offset + lengthBytes))
    return copy
  }

  const aligned = bytes.byteOffset % 4 === 0
  const vertices = aligned
    ? new Float32Array(bytes.buffer, bytes.byteOffset + vertsOffset, vertexCount * 3)
    : new Float32Array(toAlignedCopy(vertsOffset, vertsBytes))
  const normals = aligned
    ? new Float32Array(bytes.buffer, bytes.byteOffset + normsOffset, vertexCount * 3)
    : new Float32Array(toAlignedCopy(normsOffset, normsBytes))
  const indices = aligned
    ? new Uint32Array(bytes.buffer, bytes.byteOffset + indicesOffset, triangleCount * 3)
    : new Uint32Array(toAlignedCopy(indicesOffset, indicesBytes))

  return {
    version,
    vertexCount,
    triangleCount,
    flags,
    vertices,
    normals,
    indices,
  }
}

interface GpuMeshRecord {
  segmentNumber: number
  label: string
  colorRgb: [number, number, number]
  visible: boolean
  opacity: number
  vertexCount: number
  triangleCount: number
  boundsLPS: { minLPS: Vec3; maxLPS: Vec3 } | null
  vao: WebGLVertexArrayObject | null
  vboVertices: WebGLBuffer | null
  vboNormals: WebGLBuffer | null
  iboIndices: WebGLBuffer | null
  gpuBytes: number
}

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
uniform mat4 uMvp;
uniform mat3 uNormalMat;
out vec3 vNormal;
out vec3 vWorldPos;
void main() {
  vWorldPos = aPosition;
  vNormal = normalize(uNormalMat * aNormal);
  gl_Position = uMvp * vec4(aPosition, 1.0);
}
`

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vWorldPos;
uniform vec3 uColor;
uniform float uAlpha;
uniform vec3 uLightDir;
uniform vec3 uLightDir2;
uniform vec3 uEyePos;
uniform int uStyleMode;
out vec4 fragColor;
void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) {
    n = -n;
  }
  vec3 v = normalize(uEyePos - vWorldPos);
  vec3 l1 = normalize(uLightDir);
  vec3 l2 = normalize(uLightDir2);
  float diff1 = max(dot(n, l1), 0.0);
  float diff2 = max(dot(n, l2), 0.0);
  vec3 h1 = normalize(l1 + v);
  float spec = pow(max(dot(n, h1), 0.0), 28.0) * 0.28;
  float ndotv = abs(dot(n, v));
  float fresnel = pow(1.0 - ndotv, 2.2);

  vec3 baseColor = uColor;
  float alpha = uAlpha;

  if (uStyleMode == 1 && uAlpha < 0.95) {
    // Glacier Fresnel translucent tint for outer shells
    baseColor = mix(vec3(0.45, 0.82, 0.98), uColor, 0.35);
    alpha = clamp(uAlpha * (0.28 + 1.35 * fresnel), 0.05, 0.88);
  } else if (uStyleMode == 2) {
    // Ivory anatomical finish
    baseColor = uAlpha < 0.95
      ? mix(vec3(0.92, 0.88, 0.80), uColor, 0.28)
      : mix(uColor, vec3(0.96, 0.92, 0.86), 0.14);
    if (uAlpha < 0.95) {
      alpha = clamp(uAlpha * (0.38 + 1.15 * fresnel), 0.06, 0.88);
    }
  } else if (uStyleMode == 3 && uAlpha < 0.95) {
    // Clinical wireframe-rim silhouette
    baseColor = mix(vec3(0.42, 0.86, 0.98), uColor, 0.4);
    float band = smoothstep(0.42, 0.88, fresnel);
    alpha = clamp(uAlpha * 0.15 + band * 0.72, 0.04, 0.86);
  } else if (uAlpha < 0.95) {
    // Standard style with subtle Fresnel rim clarity for translucent organ shells
    alpha = clamp(uAlpha * (0.58 + 0.72 * fresnel), 0.06, 0.94);
  }

  float lit = 0.26 + 0.56 * diff1 + 0.22 * diff2;
  vec3 col = clamp(baseColor * lit + vec3(spec) + baseColor * fresnel * 0.22, 0.0, 1.0);
  fragColor = vec4(col, alpha);
}
`

const LINE_VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
uniform mat4 uMvp;
void main() {
  gl_Position = uMvp * vec4(aPosition, 1.0);
}
`

const LINE_FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
uniform vec4 uColor;
out vec4 fragColor;
void main() {
  fragColor = uColor;
}
`

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3]
    }
  }
  return out
}

function mat4Perspective(
  fovyRad: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1.0 / Math.tan(fovyRad / 2)
  const nf = 1 / (near - far)
  const out = new Float32Array(16)
  out[0] = f / aspect
  out[5] = f
  out[10] = (far + near) * nf
  out[11] = -1
  out[14] = 2 * far * near * nf
  return out
}

function mat4LookAt(eye: Vec3, center: Vec3, up: Vec3): Float32Array {
  let zx = eye[0] - center[0]
  let zy = eye[1] - center[1]
  let zz = eye[2] - center[2]
  let len = Math.hypot(zx, zy, zz) || 1
  zx /= len
  zy /= len
  zz /= len

  let xx = up[1] * zz - up[2] * zy
  let xy = up[2] * zx - up[0] * zz
  let xz = up[0] * zy - up[1] * zx
  len = Math.hypot(xx, xy, xz) || 1
  xx /= len
  xy /= len
  xz /= len

  const yx = zy * xz - zz * xy
  const yy = zz * xx - zx * xz
  const yz = zx * xy - zy * xx

  const out = new Float32Array(16)
  out[0] = xx
  out[1] = yx
  out[2] = zx
  out[3] = 0
  out[4] = xy
  out[5] = yy
  out[6] = zy
  out[7] = 0
  out[8] = xz
  out[9] = yz
  out[10] = zz
  out[11] = 0
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2])
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2])
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2])
  out[15] = 1
  return out
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) {
    throw new Error("Failed to allocate WebGL2 shader.")
  }
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown"
    gl.deleteShader(shader)
    throw new Error(`WebGL2 shader compile error: ${log}`)
  }
  return shader
}

function createProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    throw new Error("Failed to create WebGL2 program.")
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "unknown"
    gl.deleteProgram(program)
    throw new Error(`WebGL2 program link error: ${log}`)
  }
  return program
}

/**
 * Pure WebGL2 patient-LPS 3D surface viewport.
 * Renders real VTK Flying Edges triangle meshes directly in patient LPS mm space,
 * with exact VBO/IBO GPU byte accounting, interactive orbit/zoom, per-segment
 * visibility/opacity, and a synchronized 3D LPS crosshair landmark marker.
 */
export class Surface3DViewport {
  private readonly container: HTMLElement
  private readonly canvas: HTMLCanvasElement
  private readonly hudCanvas: HTMLCanvasElement
  private readonly gl: WebGL2RenderingContext | null
  private meshProgram: WebGLProgram | null = null
  private lineProgram: WebGLProgram | null = null
  private crosshairVao: WebGLVertexArrayObject | null = null
  private crosshairVbo: WebGLBuffer | null = null
  private readonly meshes = new Map<number, GpuMeshRecord>()
  private readonly abortController = new AbortController()
  private disposed = false

  private centerLPS: Vec3 = [0, 0, 0]
  private radiusMm = 120
  private azimuthRad = -0.65
  private elevationRad = 0.25
  private zoomFactor = 1.0
  private surfaceStyle: SurfaceRenderStyle = "standard"
  private shellOpacityScale = 1.0
  private showMeshLegend = false
  private crosshairLPS: Vec3 | null = null
  private dragging = false
  private lastPointerX = 0
  private lastPointerY = 0
  private onCameraChange: ((orbit: CameraOrbitState) => void) | null = null

  constructor(container: HTMLElement, private readonly localPreview = false) {
    this.container = container
    this.container.style.position = "relative"

    this.canvas = document.createElement("canvas")
    this.canvas.className = "ms-surface3d-webgl-canvas"
    this.canvas.setAttribute("data-testid", "surface-3d-canvas")
    this.canvas.style.width = "100%"
    this.canvas.style.height = "100%"
    this.canvas.style.display = "block"

    this.hudCanvas = document.createElement("canvas")
    this.hudCanvas.className = "ms-surface3d-hud-canvas"
    this.hudCanvas.style.position = "absolute"
    this.hudCanvas.style.inset = "0"
    this.hudCanvas.style.width = "100%"
    this.hudCanvas.style.height = "100%"
    this.hudCanvas.style.pointerEvents = "none"

    this.container.replaceChildren(this.canvas, this.hudCanvas)

    let gl: WebGL2RenderingContext | null = null
    try {
      gl = this.canvas.getContext("webgl2", {
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
      }) as WebGL2RenderingContext | null
    } catch {
      gl = null
    }
    this.gl = gl

    if (this.gl) {
      this.meshProgram = createProgram(
        this.gl,
        VERTEX_SHADER_SRC,
        FRAGMENT_SHADER_SRC,
      )
      this.lineProgram = createProgram(
        this.gl,
        LINE_VERTEX_SHADER_SRC,
        LINE_FRAGMENT_SHADER_SRC,
      )
      this.crosshairVao = this.gl.createVertexArray()
      this.crosshairVbo = this.gl.createBuffer()
    }

    this.bindInteractions()
    this.resize()
    this.render()
  }

  get isWebGL2Active(): boolean {
    return this.gl !== null && !this.disposed
  }

  getGpuBytes(): number {
    if (this.disposed || !this.gl) return 0
    let total = 0
    for (const mesh of this.meshes.values()) {
      total += mesh.gpuBytes
    }
    return total
  }

  setSurfaces(inputs: readonly (SurfaceMeshInput | Omit<SurfaceMeshInput, "maskVolumeMm3" | "surfaceEnclosedVolumeMm3">)[]): void {
    if (this.disposed) return
    this.clearMeshes()

    let minX = Infinity
    let minY = Infinity
    let minZ = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let maxZ = -Infinity

    for (const input of inputs) {
      const vertexCount = Math.floor(input.vertices.length / 3)
      const triangleCount = Math.floor(input.indices.length / 3)
      let vao: WebGLVertexArrayObject | null = null
      let vboVertices: WebGLBuffer | null = null
      let vboNormals: WebGLBuffer | null = null
      let iboIndices: WebGLBuffer | null = null
      let gpuBytes = 0

      if (this.gl && vertexCount > 0 && triangleCount > 0) {
        const gl = this.gl
        vao = gl.createVertexArray()
        vboVertices = gl.createBuffer()
        vboNormals = gl.createBuffer()
        iboIndices = gl.createBuffer()

        gl.bindVertexArray(vao)
        gl.bindBuffer(gl.ARRAY_BUFFER, vboVertices)
        gl.bufferData(gl.ARRAY_BUFFER, input.vertices, gl.STATIC_DRAW)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)

        gl.bindBuffer(gl.ARRAY_BUFFER, vboNormals)
        gl.bufferData(gl.ARRAY_BUFFER, input.normals, gl.STATIC_DRAW)
        gl.enableVertexAttribArray(1)
        gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, iboIndices)
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, input.indices, gl.STATIC_DRAW)
        gl.bindVertexArray(null)

        gpuBytes =
          input.vertices.byteLength +
          input.normals.byteLength +
          input.indices.byteLength
      }

      if (input.boundsLPS) {
        minX = Math.min(minX, input.boundsLPS.minLPS[0])
        minY = Math.min(minY, input.boundsLPS.minLPS[1])
        minZ = Math.min(minZ, input.boundsLPS.minLPS[2])
        maxX = Math.max(maxX, input.boundsLPS.maxLPS[0])
        maxY = Math.max(maxY, input.boundsLPS.maxLPS[1])
        maxZ = Math.max(maxZ, input.boundsLPS.maxLPS[2])
      }

      this.meshes.set(input.segmentNumber, {
        segmentNumber: input.segmentNumber,
        label: input.label,
        colorRgb: [...input.colorRgb],
        visible: input.visible ?? true,
        opacity: input.opacity ?? 0.65,
        vertexCount,
        triangleCount,
        boundsLPS: input.boundsLPS,
        vao,
        vboVertices,
        vboNormals,
        iboIndices,
        gpuBytes,
      })
    }

    if (Number.isFinite(minX) && Number.isFinite(maxX)) {
      this.centerLPS = [
        (minX + maxX) * 0.5,
        (minY + maxY) * 0.5,
        (minZ + maxZ) * 0.5,
      ]
      const span = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ)
      this.radiusMm = Math.max(30, span * 0.55)
    }

    this.render()
  }

  setSegmentAppearance(
    segmentNumber: number,
    patch: { visible?: boolean; opacity?: number },
  ): void {
    if (this.disposed) return
    const record = this.meshes.get(segmentNumber)
    if (!record) return
    if (patch.visible !== undefined) record.visible = patch.visible
    if (patch.opacity !== undefined) {
      record.opacity = Math.max(0, Math.min(1, patch.opacity))
    }
    this.render()
  }

  setCrosshairLPS(worldLPS: Vec3 | null): void {
    if (this.disposed) return
    this.crosshairLPS = worldLPS ? [worldLPS[0], worldLPS[1], worldLPS[2]] : null
    this.render()
  }

  setCameraOrbit(azimuthRad: number, elevationRad: number, zoomFactor = 1.0): void {
    if (this.disposed) return
    this.azimuthRad = azimuthRad
    this.elevationRad = Math.max(-1.45, Math.min(1.45, elevationRad))
    this.zoomFactor = Math.max(0.25, Math.min(4.0, zoomFactor))
    this.render()
  }

  getCameraOrbit(): CameraOrbitState {
    return {
      azimuthRad: this.azimuthRad,
      elevationRad: this.elevationRad,
      zoomFactor: this.zoomFactor,
    }
  }

  setOnCameraChange(cb: ((orbit: CameraOrbitState) => void) | null): void {
    this.onCameraChange = cb
  }

  setSurfaceStyle(style: SurfaceRenderStyle): void {
    if (this.disposed) return
    this.surfaceStyle = style
    this.render()
  }

  getSurfaceStyle(): SurfaceRenderStyle {
    return this.surfaceStyle
  }

  setShellOpacityScale(scale: number): void {
    if (this.disposed) return
    this.shellOpacityScale = Math.max(0.05, Math.min(1.5, scale))
    this.render()
  }

  getSurfaceCount(): number {
    return this.meshes.size
  }

  resize(): void {
    if (this.disposed) return
    const width = Math.max(128, Math.round(this.container.clientWidth || 320))
    const height = Math.max(128, Math.round(this.container.clientHeight || 320))
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
      this.hudCanvas.width = width
      this.hudCanvas.height = height
    }
    this.render()
  }

  render(): void {
    if (this.disposed) return
    const width = this.canvas.width || 320
    const height = this.canvas.height || 320

    if (this.gl && this.meshProgram && this.lineProgram) {
      const gl = this.gl
      gl.viewport(0, 0, width, height)
      gl.clearColor(0.04, 0.055, 0.075, 1.0)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.enable(gl.DEPTH_TEST)
      gl.depthFunc(gl.LEQUAL)

      const dist = (this.radiusMm * 2.5) / this.zoomFactor
      const cosEl = Math.cos(this.elevationRad)
      // Anterior-inferior-left view looking at patient LPS center with +S (Superior) up
      const eye: Vec3 = [
        this.centerLPS[0] + dist * cosEl * Math.sin(this.azimuthRad),
        this.centerLPS[1] - dist * cosEl * Math.cos(this.azimuthRad),
        this.centerLPS[2] + dist * Math.sin(this.elevationRad),
      ]
      const up: Vec3 = [0, 0, 1]
      const view = mat4LookAt(eye, this.centerLPS, up)
      const proj = mat4Perspective(
        (42 * Math.PI) / 180,
        width / Math.max(1, height),
        Math.max(1, dist * 0.02),
        dist * 10,
      )
      const mvp = mat4Multiply(proj, view)
      const normalMat = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1])

      gl.useProgram(this.meshProgram)
      const uMvp = gl.getUniformLocation(this.meshProgram, "uMvp")
      const uNormalMat = gl.getUniformLocation(this.meshProgram, "uNormalMat")
      const uColor = gl.getUniformLocation(this.meshProgram, "uColor")
      const uAlpha = gl.getUniformLocation(this.meshProgram, "uAlpha")
      const uLightDir = gl.getUniformLocation(this.meshProgram, "uLightDir")
      const uLightDir2 = gl.getUniformLocation(this.meshProgram, "uLightDir2")
      const uEyePos = gl.getUniformLocation(this.meshProgram, "uEyePos")
      const uStyleMode = gl.getUniformLocation(this.meshProgram, "uStyleMode")

      gl.uniformMatrix4fv(uMvp, false, mvp)
      gl.uniformMatrix3fv(uNormalMat, false, normalMat)
      gl.uniform3f(
        uLightDir,
        eye[0] - this.centerLPS[0] + 60,
        eye[1] - this.centerLPS[1] - 40,
        eye[2] - this.centerLPS[2] + 90,
      )
      gl.uniform3f(uLightDir2, -0.6, 0.7, -0.4)
      gl.uniform3f(uEyePos, eye[0], eye[1], eye[2])
      const styleInt =
        this.surfaceStyle === "glacier"
          ? 1
          : this.surfaceStyle === "ivory"
            ? 2
            : this.surfaceStyle === "wireframe"
              ? 3
              : 0
      gl.uniform1i(uStyleMode, styleInt)

      const visibleMeshes = Array.from(this.meshes.values()).filter(
        (m) => m.visible && m.vao && m.triangleCount > 0 && m.opacity > 0.01,
      )
      // Draw higher-opacity (opaque/inner) meshes first with depth write ON, then translucent shells
      visibleMeshes.sort((a, b) => b.opacity - a.opacity)

      for (const mesh of visibleMeshes) {
        const effectiveAlpha =
          mesh.opacity < 0.95
            ? Math.max(0.04, Math.min(0.94, mesh.opacity * this.shellOpacityScale))
            : mesh.opacity
        const isTranslucent = effectiveAlpha < 0.98
        if (isTranslucent) {
          gl.enable(gl.BLEND)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          gl.depthMask(false)
        } else {
          gl.disable(gl.BLEND)
          gl.depthMask(true)
        }

        gl.uniform3f(
          uColor,
          mesh.colorRgb[0] / 255,
          mesh.colorRgb[1] / 255,
          mesh.colorRgb[2] / 255,
        )
        gl.uniform1f(uAlpha, effectiveAlpha)
        gl.bindVertexArray(mesh.vao)
        gl.drawElements(gl.TRIANGLES, mesh.triangleCount * 3, gl.UNSIGNED_INT, 0)
      }
      gl.bindVertexArray(null)
      gl.depthMask(true)
      gl.disable(gl.BLEND)

      // Draw 3D patient-LPS crosshair landmark indicator on top (depth test off so visible inside liver)
      if (this.crosshairLPS && this.crosshairVao && this.crosshairVbo) {
        const [cx, cy, cz] = this.crosshairLPS
        const arm = Math.max(12, this.radiusMm * 0.14)
        const lineVerts = new Float32Array([
          cx - arm, cy, cz, cx + arm, cy, cz,
          cx, cy - arm, cz, cx, cy + arm, cz,
          cx, cy, cz - arm, cx, cy, cz + arm,
        ])
        gl.disable(gl.DEPTH_TEST)
        gl.useProgram(this.lineProgram)
        gl.uniformMatrix4fv(
          gl.getUniformLocation(this.lineProgram, "uMvp"),
          false,
          mvp,
        )
        gl.uniform4f(
          gl.getUniformLocation(this.lineProgram, "uColor"),
          0.35,
          0.98,
          0.74,
          1.0,
        )
        gl.bindVertexArray(this.crosshairVao)
        gl.bindBuffer(gl.ARRAY_BUFFER, this.crosshairVbo)
        gl.bufferData(gl.ARRAY_BUFFER, lineVerts, gl.DYNAMIC_DRAW)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
        gl.drawArrays(gl.LINES, 0, 6)
        gl.bindVertexArray(null)
        gl.enable(gl.DEPTH_TEST)
      }
    }

    this.drawHud(width, height)
  }

  setShowMeshLegend(show: boolean): void {
    if (this.disposed) return
    this.showMeshLegend = show
    this.render()
  }

  private drawHud(width: number, height: number): void {
    const ctx = this.hudCanvas.getContext("2d")
    if (!ctx) return
    ctx.clearRect(0, 0, width, height)

    const totalCount = this.meshes.size
    let visibleCount = 0
    for (const mesh of this.meshes.values()) {
      if (mesh.visible) visibleCount += 1
    }

    ctx.fillStyle = "rgba(218, 232, 245, 0.62)"
    ctx.font = "10.5px ui-monospace, SFMono-Regular, Menlo, monospace"
    const headerText = this.localPreview
      ? "Medical Spatial · CT preview"
      : totalCount > 0
        ? `3D LPS · ${visibleCount}/${totalCount}`
        : "3D LPS"
    ctx.fillText(headerText, 10, 16)

    if (this.showMeshLegend) {
      let y = 32
      for (const mesh of this.meshes.values()) {
        const stateText = mesh.visible
          ? `ON α=${mesh.opacity.toFixed(2)}`
          : "HIDDEN"
        const displayLabel =
          width < 360 ? mesh.label.replace(/\s*\(mes-[^)]+\)\s*$/, "") : mesh.label
        ctx.fillStyle = `rgb(${mesh.colorRgb[0]}, ${mesh.colorRgb[1]}, ${mesh.colorRgb[2]})`
        ctx.fillText(
          `■ #${mesh.segmentNumber} ${displayLabel}: ${mesh.triangleCount.toLocaleString()} tris [${stateText}]`,
          10,
          y,
        )
        y += 15
      }
    }

    if (this.crosshairLPS) {
      ctx.fillStyle = "rgba(89, 250, 188, 0.85)"
      const landmarkText =
        width >= 380
          ? `LPS: (${this.crosshairLPS[0].toFixed(1)}, ${this.crosshairLPS[1].toFixed(1)}, ${this.crosshairLPS[2].toFixed(1)}) mm`
          : `LPS: (${this.crosshairLPS[0].toFixed(0)}, ${this.crosshairLPS[1].toFixed(0)}, ${this.crosshairLPS[2].toFixed(0)})`
      ctx.fillText(landmarkText, 10, height - 10)
    }

    if (width >= 440 && !this.localPreview) {
      ctx.fillStyle = "rgba(180, 198, 218, 0.58)"
      ctx.fillText("L/P/S · Drag orbit · Wheel zoom", width - 200, height - 10)
    }
  }

  private bindInteractions(): void {
    const opts = { signal: this.abortController.signal }
    this.canvas.addEventListener(
      "pointerdown",
      (ev) => {
        this.dragging = true
        this.lastPointerX = ev.clientX
        this.lastPointerY = ev.clientY
      },
      opts,
    )
    window.addEventListener(
      "pointermove",
      (ev) => {
        if (!this.dragging || this.disposed) return
        const dx = ev.clientX - this.lastPointerX
        const dy = ev.clientY - this.lastPointerY
        this.lastPointerX = ev.clientX
        this.lastPointerY = ev.clientY
        this.azimuthRad -= dx * 0.01
        this.elevationRad = Math.max(
          -1.45,
          Math.min(1.45, this.elevationRad + dy * 0.01),
        )
        this.render()
        this.onCameraChange?.(this.getCameraOrbit())
      },
      opts,
    )
    window.addEventListener(
      "pointerup",
      () => {
        this.dragging = false
      },
      opts,
    )
    this.canvas.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault()
        const factor = ev.deltaY < 0 ? 1.1 : 0.9
        this.zoomFactor = Math.max(0.25, Math.min(4.0, this.zoomFactor * factor))
        this.render()
        this.onCameraChange?.(this.getCameraOrbit())
      },
      { ...opts, passive: false },
    )
  }

  private clearMeshes(): void {
    if (this.gl) {
      for (const mesh of this.meshes.values()) {
        if (mesh.vao) this.gl.deleteVertexArray(mesh.vao)
        if (mesh.vboVertices) this.gl.deleteBuffer(mesh.vboVertices)
        if (mesh.vboNormals) this.gl.deleteBuffer(mesh.vboNormals)
        if (mesh.iboIndices) this.gl.deleteBuffer(mesh.iboIndices)
      }
    }
    this.meshes.clear()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortController.abort()
    this.clearMeshes()
    if (this.gl) {
      if (this.crosshairVao) this.gl.deleteVertexArray(this.crosshairVao)
      if (this.crosshairVbo) this.gl.deleteBuffer(this.crosshairVbo)
      if (this.meshProgram) this.gl.deleteProgram(this.meshProgram)
      if (this.lineProgram) this.gl.deleteProgram(this.lineProgram)
      this.gl.getExtension("WEBGL_lose_context")?.loseContext()
    }
    this.crosshairVao = null
    this.crosshairVbo = null
    this.meshProgram = null
    this.lineProgram = null
    this.canvas.width = 0
    this.canvas.height = 0
    this.hudCanvas.width = 0
    this.hudCanvas.height = 0
    this.container.replaceChildren()
  }
}
