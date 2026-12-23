import { rasterizeBrushSegment } from "./brush.js"
type Point = [number, number]
type Tool = "navigate" | "brush" | "erase"
export type Stroke = {
  slice: string
  width: number
  height: number
  tool: Tool
  radius: number
  points: Point[]
}
export type History = { strokes: Stroke[]; cursor: number }

const pixelPlane: Parameters<typeof rasterizeBrushSegment>[3] = {
  origin: [0, 0, 0],
  stepU: [1, 0, 0],
  stepV: [0, 1, 0],
}
// Use the original editor's rasterizer in native slice pixels. Only redraw touched spans while dragging.
export function paint(
  ctx: CanvasRenderingContext2D,
  mask: Uint8Array,
  stroke: Stroke,
  from: Point,
  to: Point,
) {
  const { width, height, radius } = stroke
  const { bbox } = rasterizeBrushSegment(mask, width, height, pixelPlane, from, to, radius)
  if (!bbox) return
  for (let row = bbox.minV; row <= bbox.maxV; row++) {
    const base = row * width
    let x = bbox.minU
    while (x <= bbox.maxU) {
      if (!mask[base + x]) {
        x++
        continue
      }
      const start = x
      while (x <= bbox.maxU && mask[base + x]) mask[base + x++] = 0
      if (stroke.tool === "brush") ctx.fillRect(start, row, x - start, 1)
      else ctx.clearRect(start, row, x - start, 1)
    }
  }
}

export function redraw(
  ctx: CanvasRenderingContext2D,
  mask: Uint8Array,
  history: History,
  slice: string,
) {
  const { width, height } = ctx.canvas
  ctx.clearRect(0, 0, width, height)
  for (const stroke of history.strokes.slice(0, history.cursor)) {
    if (stroke.slice !== slice || stroke.width !== width || stroke.height !== height) continue
    stroke.points.forEach((point, i) => paint(ctx, mask, stroke, stroke.points[i - 1] ?? point, point))
  }
}
