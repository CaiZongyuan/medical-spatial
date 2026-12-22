import { Surface3DViewport } from "./surface-viewport.js";

/** Display-only stack. Frames are ordered superior to inferior. No patient origin is inferred. */
type Triple = readonly [number, number, number];
type Plane = "axial" | "coronal" | "sagittal";

export function createCtStack(
  hu: Int16Array,
  dimensions: Triple,
  spacing: Triple,
) {
  const [nx, ny, nz] = dimensions;
  const [sx, sy, sz] = spacing;
  const stride = nx * ny;
  if (
    !dimensions.every((n) => Number.isSafeInteger(n) && n > 0) ||
    stride * nz !== hu.length ||
    !spacing.every((n) => Number.isFinite(n) && n > 0)
  )
    throw new RangeError("Invalid CT geometry");

  function slice(plane: Plane, index: number) {
    const count = plane === "axial" ? nz : plane === "coronal" ? ny : nx;
    if (!Number.isInteger(index) || index < 0 || index >= count)
      throw new RangeError("Invalid CT slice");
    if (plane === "axial")
      return {
        width: nx,
        height: ny,
        aspect: (nx * sx) / (ny * sy),
        pixels: hu.subarray(index * stride, (index + 1) * stride),
      };
    const width = plane === "coronal" ? nx : ny;
    const pixels = new Int16Array(width * nz);
    for (let z = 0; z < nz; z++) {
      const start = z * stride;
      if (plane === "coronal") {
        const row = start + index * nx;
        pixels.set(hu.subarray(row, row + nx), z * width);
      } else {
        for (let y = 0; y < ny; y++)
          pixels[z * width + y] = hu[start + y * nx + index]!;
      }
    }
    return {
      width,
      height: nz,
      aspect: (width * (plane === "coronal" ? sx : sy)) / (nz * sz),
      pixels,
    };
  }
  function reconstruct(threshold: number) {
    if (!Number.isFinite(threshold))
      throw new RangeError("Invalid HU threshold");
    // Limit the preview grid and the output separately. Keep the original HU array for MPR.
    const dx = Math.ceil(nx / 144),
      dy = Math.ceil(ny / 144),
      dz = Math.ceil(nz / 144);
    const w = Math.ceil(nx / dx),
      h = Math.ceil(ny / dy),
      d = Math.ceil(nz / dz);
    const mask = new Uint8Array(w * h * d);
    for (let z = 0; z < d; z++)
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const index =
            Math.min(x * dx + Math.floor(dx / 2), nx - 1) +
            nx * Math.min(y * dy + Math.floor(dy / 2), ny - 1) +
            stride * Math.min(z * dz + Math.floor(dz / 2), nz - 1);
          if (hu[index]! >= threshold) mask[(z * h + y) * w + x] = 1;
        }
    const faces = new Uint8Array(mask.length);
    let count = 0;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const x = i % w,
        y = Math.floor(i / w) % h;
      let bits = 0;
      if (!x || !mask[i - 1]) bits |= 1;
      if (x === w - 1 || !mask[i + 1]) bits |= 2;
      if (!y || !mask[i - w]) bits |= 4;
      if (y === h - 1 || !mask[i + w]) bits |= 8;
      if (!mask[i - w * h]) bits |= 16;
      if (!mask[i + w * h]) bits |= 32;
      faces[i] = bits;
      for (; bits; bits &= bits - 1) count++;
    }
    if (count > 400000)
      throw new RangeError("Surface preview exceeds memory budget");
    const vertices = new Float32Array(count * 12),
      normals = new Float32Array(count * 12),
      indices = new Uint32Array(count * 6);
    let face = 0;
    const lower = [0, 0, 0],
      upper = [0, 0, 0];
    for (let i = 0; i < faces.length; i++) {
      if (!faces[i]) continue;
      const x = (i % w) * dx,
        y = (Math.floor(i / w) % h) * dy,
        z = Math.floor(i / (w * h)) * dz;
      lower[0] = (x - 0.5) * sx;
      upper[0] = (Math.min(x + dx, nx) - 0.5) * sx;
      lower[1] = (y - 0.5) * sy;
      upper[1] = (Math.min(y + dy, ny) - 0.5) * sy;
      lower[2] = -(Math.min(z + dz, nz) - 0.5) * sz;
      upper[2] = -(z - 0.5) * sz;
      for (let side = 0; side < 6; side++) {
        if (!(faces[i]! & (1 << side))) continue;
        const axis = Math.floor(side / 2);
        const positive = axis === 2 ? side === 4 : side % 2 === 1;
        const u = (axis + 1) % 3,
          v = (axis + 2) % 3;
        for (let corner = 0; corner < 4; corner++) {
          const offset = (face * 4 + corner) * 3;
          vertices[offset + axis] = (positive ? upper : lower)[axis]!;
          vertices[offset + u] = (corner & 1 ? upper : lower)[u]!;
          vertices[offset + v] = (corner & 2 ? upper : lower)[v]!;
          normals[offset + axis] = positive ? 1 : -1;
        }
        const base = face * 4,
          a = base + (positive ? 1 : 2),
          b = base + (positive ? 2 : 1);
        indices.set([base, a, b, b, a, base + 3], face * 6);
        face++;
      }
    }
    return { vertices, normals, indices };
  }

  function mountSurface(container: HTMLElement) {
    const view = new Surface3DViewport(container, true);
    if (!view.isWebGL2Active) {
      view.dispose();
      throw new Error("WebGL2 unavailable");
    }
    return {
      display(threshold: number) {
        const mesh = reconstruct(threshold);
        view.setSurfaces([
          {
            ...mesh,
            segmentNumber: 1,
            label: threshold + " HU",
            opacity: 1,
            colorRgb: [242, 216, 181],
            boundsLPS: {
              minLPS: [-sx / 2, -sy / 2, -(nz - 0.5) * sz],
              maxLPS: [(nx - 0.5) * sx, (ny - 0.5) * sy, sz / 2],
            },
          },
        ]);
        return mesh.indices.length / 3;
      },
      orbit(azimuth: number, elevation: number, zoom: number) {
        view.setCameraOrbit(azimuth, elevation, zoom);
      },
      resize() {
        view.resize();
      },
      dispose() {
        view.dispose();
      },
    };
  }
  return { slice, reconstruct, mountSurface };
}
