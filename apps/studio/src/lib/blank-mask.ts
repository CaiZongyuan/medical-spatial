import type { RegularGrid } from "@medical-spatial/contracts"

/** A zero-filled NIfTI-2 label map for the existing validated mask import path. */
export async function blankMaskFile(grid: RegularGrid, signal: AbortSignal): Promise<File> {
  const header = new Uint8Array(544)
  const fields = new DataView(header.buffer)
  fields.setInt32(0, 540, true)
  header.set([110, 43, 50, 0, 13, 10, 26, 10], 4) // n+2 magic
  fields.setInt16(12, 2, true) // DT_UINT8
  fields.setInt16(14, 8, true)
  const dimensions = [3, ...grid.dimensionsXYZ, 1, 1, 1, 1]
  dimensions.forEach((size, i) => fields.setBigInt64(16 + 8 * i, BigInt(size), true))
  fields.setFloat64(104, 1, true)
  fields.setBigInt64(168, 544n, true)
  fields.setFloat64(176, 1, true)
  fields.setInt32(348, 1, true) // scanner anatomical sform
  fields.setInt32(500, 2, true) // millimeters
  const m = grid.voxelToWorld
  for (let axis = 0; axis < 3; axis++) {
    const spacing = Math.hypot(m[axis], m[axis + 4], m[axis + 8])
    fields.setFloat64(112 + axis * 8, spacing, true)
    // LPS to NIfTI RAS, including translation. Preserve the voxel ordering.
    for (let col = 0; col < 4; col++) {
      const index = axis * 4 + col
      fields.setFloat64(400 + 8 * index, (axis === 2 ? 1 : -1) * m[index], true)
    }
  }
  let remaining = grid.dimensionsXYZ.reduce((n, size) => n * size, 1)
  const zeros = new Uint8Array(Math.min(remaining, 1024 * 1024))
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) { controller.enqueue(header) },
    pull(controller) {
      if (remaining === 0) return controller.close()
      const chunk = zeros.subarray(0, remaining)
      controller.enqueue(chunk)
      remaining -= chunk.length
    },
  })
  const gzip = stream.pipeThrough(new CompressionStream("gzip"), { signal })
  return new File([await new Response(gzip).blob()], "blank.nii.gz", { type: "application/gzip" })
}
