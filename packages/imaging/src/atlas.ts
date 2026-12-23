import { parseMsbgBinarySurface, Surface3DViewport } from "./surface-viewport.js"
export { Surface3DViewport }
type Point = [number, number, number]
export interface AtlasEntry {
  shape: Point
  spacing: Point
  sha256: string
  cols: number
}
export const structures = [
  { bit: 1, name: "肝脏", en: "Liver", rgb: [211, 114, 81] },
  { bit: 2, name: "门静脉", en: "Portal vein", rgb: [173, 125, 255] },
  { bit: 4, name: "肝静脉", en: "Hepatic vein", rgb: [74, 166, 255] },
  { bit: 8, name: "肿瘤", en: "Tumor", rgb: [255, 202, 64] },
] as const

export async function decodeAtlas<T extends AtlasEntry>(
  entry: T,
  compressed: Uint8Array,
  signal: AbortSignal,
) {
  if (
    entry.shape.some((n) => !Number.isSafeInteger(n) || n <= 0 || n > 512) ||
    entry.spacing.some((n) => !Number.isFinite(n) || n <= 0) ||
    !Number.isSafeInteger(entry.cols) ||
    entry.cols < 1
  ) {
    throw new Error("Invalid local atlas geometry")
  }
  signal.throwIfAborted()
  const digest = await crypto.subtle.digest("SHA-256", compressed.slice().buffer)
  if (
    Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("") !== entry.sha256
  )
    throw new Error("Invalid teaching case")
  const stream = new Blob([compressed.slice()]).stream().pipeThrough(new DecompressionStream("gzip"))
  const bytes = await new Response(stream).arrayBuffer()
  signal.throwIfAborted()
  const lengths = new DataView(bytes)
  let start = 24
  const parts = Array.from({ length: 6 }, (_, i) => {
    const length = lengths.getUint32(i * 4, true)
    const part = new Uint8Array(bytes, start, length)
    start += length
    return part
  })
  const [depth, height, width] = entry.shape
  const size = width * height
  const labels = parts[1]!
  if (start !== bytes.byteLength || labels.length !== size * depth)
    throw new Error("Invalid atlas dimensions")
  const tiles = await createImageBitmap(new Blob([parts[0]!.slice()], { type: "image/webp" }))
  const pixels = new Uint8Array(labels.length)
  const counts = [0, 0, 0, 0]
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!
  try {
    if (tiles.width !== entry.cols * width || tiles.height !== Math.ceil(depth / entry.cols) * height)
      throw new Error("Incorrect image layout")
    for (let z = 0; z < depth; z++) {
      signal.throwIfAborted()
      ctx.drawImage(
        tiles,
        (z % entry.cols) * width,
        Math.floor(z / entry.cols) * height,
        width,
        height,
        0,
        0,
        width,
        height,
      )
      const data = ctx.getImageData(0, 0, width, height).data
      for (let i = 0; i < size; i++) {
        pixels[z * size + i] = data[4 * i]!
        const tag = labels[z * size + i]!
        if (tag) for (let j = 0; j < 4; j++) if (tag & (1 << j)) counts[j] = counts[j]! + 1
      }
      if (z % 20 === 19) await new Promise((resolve) => setTimeout(resolve, 0))
    }
  } finally {
    tiles.close()
  }
  const [sx, sy, sz] = entry.spacing
  const boundsLPS: { minLPS: Point; maxLPS: Point } = {
    minLPS: [0, 0, 0],
    maxLPS: [sx * width, sy * height, sz * depth],
  }
  const meshes = structures.flatMap((layer, index) => {
    const part = parts[index + 2]!
    if (!part.length) return []
    return [
      {
        ...parseMsbgBinarySurface(part),
        segmentNumber: layer.bit,
        label: layer.en,
        colorRgb: layer.rgb,
        opacity: index === 0 ? 0.23 : 1,
        boundsLPS,
      },
    ]
  })
  return { entry, pixels, labels, meshes, volumes: counts.map((n) => (n * sx * sy * sz) / 1000) }
}

export function drawAtlasSlice(
  ctx: CanvasRenderingContext2D,
  volume: Awaited<ReturnType<typeof decodeAtlas>>,
  axis: number,
  point: Point,
  bits: number,
) {
  const { entry, pixels, labels } = volume
  const [nz, ny, nx] = entry.shape
  const horizontal = axis === 0 ? 1 : 0
  const vertical = axis === 2 ? 1 : 2
  const w = axis === 0 ? ny : nx
  const h = axis === 2 ? ny : nz
  const image = ctx.createImageData(w, h)
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const z = axis === 2 ? point[2] : nz - row - 1
      const y = axis === 2 ? row : axis === 1 ? point[1] : col
      const x = axis === 0 ? point[0] : col
      const offset = (z * ny + y) * nx + x
      const value = pixels[offset]!
      const tag = labels[offset]! & bits
      const color =
        tag & 8
          ? structures[3]
          : tag & 4
            ? structures[2]
            : tag & 2
              ? structures[1]
              : tag & 1
                ? structures[0]
                : undefined
      const opacity = tag & 14 ? 0.82 : 0.27
      const pos = (row * w + col) * 4
      for (let c = 0; c < 3; c++)
        image.data[pos + c] = color ? value * (1 - opacity) + color.rgb[c]! * opacity : value
      image.data[pos + 3] = 255
    }
  }
  ctx.putImageData(image, 0, 0)
  ctx.fillStyle = "rgba(96,230,221,.75)"
  ctx.fillRect(point[horizontal], 0, 0.65, h)
  ctx.fillRect(0, vertical === 2 ? h - 1 - point[2] : point[1], w, 0.65)
}
