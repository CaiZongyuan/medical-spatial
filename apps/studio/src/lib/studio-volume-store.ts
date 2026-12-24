import {
  type ArtifactRef,
  CtVolumePayloadSchema,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  VolumePayloadSchema,
  type VoxelDtype,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient, ProjectClient } from "@medical-spatial/sdk"
import { isAbortError } from "./studio-core"
import type { MprPlane } from "./studio-mpr-geometry"

type TypedVolumeArray = Int16Array | Uint16Array | Uint8Array | Float32Array

export interface StudioVolumeStoreSnapshot {
  readonly hydratedSlices: number
  readonly totalSlices: number
  readonly volumeReady: boolean
  readonly firstSliceReady: boolean
  readonly maskVersion: number
  readonly error: unknown | null
}

function bytesPerVoxel(dtype: VoxelDtype): number {
  switch (dtype) {
    case "uint8":
      return 1
    case "int16":
    case "uint16":
      return 2
    case "float32":
      return 4
  }
}

function allocateTypedArray(dtype: VoxelDtype, length: number): TypedVolumeArray {
  switch (dtype) {
    case "uint8":
      return new Uint8Array(length)
    case "uint16":
      return new Uint16Array(length)
    case "float32":
      return new Float32Array(length)
    case "int16":
    default:
      return new Int16Array(length)
  }
}

function decodeLittleEndianTypedArray(
  bytes: Uint8Array,
  byteOffset: number,
  voxelCount: number,
  dtype: VoxelDtype,
): TypedVolumeArray {
  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset + byteOffset,
    voxelCount * bytesPerVoxel(dtype),
  )
  if (dtype === "int16") {
    const out = new Int16Array(voxelCount)
    for (let i = 0; i < voxelCount; i += 1) {
      out[i] = view.getInt16(i * 2, true)
    }
    return out
  }
  if (dtype === "uint16") {
    const out = new Uint16Array(voxelCount)
    for (let i = 0; i < voxelCount; i += 1) {
      out[i] = view.getUint16(i * 2, true)
    }
    return out
  }
  if (dtype === "uint8") {
    return bytes.slice(byteOffset, byteOffset + voxelCount)
  }
  const out = new Float32Array(voxelCount)
  for (let i = 0; i < voxelCount; i += 1) {
    out[i] = view.getFloat32(i * 4, true)
  }
  return out
}

function refKey(ref: ArtifactRef): string {
  return `${ref.id}@${ref.revision}`
}

function sliceMaskKey(ref: ArtifactRef, segmentId: string, z: number): string {
  return `${refKey(ref)}:${segmentId}:${z}`
}

function volumeMaskKey(ref: ArtifactRef, segmentId: string): string {
  return `${refKey(ref)}:${segmentId}`
}

/**
 * Single shared 3D CT volume + per-segment mask cache for one pinned study.
 * Axial, Coronal, Sagittal MPR viewports and the continuous slice strip share ONE
 * typed array buffer and abort all in-flight reads on study switch / unmount.
 */
export class StudioVolumeStore {
  readonly projectId: string
  readonly workspaceId: string
  readonly volumeRef: ArtifactRef
  readonly grid: RegularGrid
  private readonly projectClient: ProjectClient
  private abortController = new AbortController()
  private readonly listeners = new Set<() => void>()

  private readonly nx: number
  private readonly ny: number
  private readonly nz: number
  private readonly slicePixels: number
  private readonly flipZ: boolean

  private volumeData: TypedVolumeArray | null = null
  private readonly sliceLoaded: Uint8Array
  private readonly sliceSlopes: Float32Array
  private readonly sliceIntercepts: Float32Array
  private hydratedCount = 0
  private firstSliceReady = false
  private volumeReady = false
  private fatalError: unknown | null = null
  private disposed = false

  // Per-slice axial mask cache (instant axial & strip rendering)
  private readonly axialMaskSlices = new Map<string, Uint8Array | null>()
  private readonly inFlightAxialMasks = new Map<string, Promise<Uint8Array | null>>()

  // Full 3D mask cache per (segRef, segmentId) for real Coronal & Sagittal overlays
  private readonly fullMasks3D = new Map<string, Uint8Array | null>()
  private readonly inFlightFullMasks = new Map<string, Promise<void>>()

  private maskVersion = 0
  private cachedSnapshot: StudioVolumeStoreSnapshot | null = null

  constructor(params: {
    readonly client: MedicalSpatialClient
    readonly workspaceId: string
    readonly projectId: string
    readonly volumeRef: ArtifactRef
    readonly grid: RegularGrid
  }) {
    this.workspaceId = params.workspaceId
    this.projectId = params.projectId
    this.volumeRef = { ...params.volumeRef }
    this.grid = params.grid
    this.projectClient = params.client.projects.open(params.projectId, {
      workspaceId: params.workspaceId,
    })

    const [nx, ny, nz] = params.grid.dimensionsXYZ
    this.nx = nx
    this.ny = ny
    this.nz = nz
    this.slicePixels = nx * ny
    this.flipZ = params.grid.voxelToWorld[10] >= 0

    this.sliceLoaded = new Uint8Array(nz)
    this.sliceSlopes = new Float32Array(nz).fill(1)
    this.sliceIntercepts = new Float32Array(nz).fill(0)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Restores store lifecycle after a React 19 <StrictMode> simulated unmount -> remount
   * when the same memoized store instance is reused.
   */
  ensureActive(): void {
    if (!this.disposed) return
    this.disposed = false
    this.abortController = new AbortController()
    this.sliceLoaded.fill(0)
    this.hydratedCount = 0
    this.firstSliceReady = false
    this.volumeReady = false
    this.fatalError = null
    this.cachedSnapshot = null
  }

  getSnapshot(): StudioVolumeStoreSnapshot {
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = {
        hydratedSlices: this.hydratedCount,
        totalSlices: this.nz,
        volumeReady: this.volumeReady,
        firstSliceReady: this.firstSliceReady,
        maskVersion: this.maskVersion,
        error: this.fatalError,
      }
    }
    return this.cachedSnapshot
  }

  hasAxialSlice(z: number): boolean {
    if (z < 0 || z >= this.nz) return false
    return this.sliceLoaded[z] === 1 && this.volumeData !== null
  }

  isVolumeReady(): boolean {
    return this.volumeReady && this.volumeData !== null
  }

  /**
   * Starts progressive loading:
   * 1. Immediately fetches `initialSlice` so first axial frame renders without waiting.
   * 2. Hydrates remaining slices into the single shared typed array via HTTP 206 Range chunks.
   */
  async startHydration(initialSlice: number): Promise<void> {
    if (this.disposed) return
    const clampedZ = Math.max(0, Math.min(this.nz - 1, Math.trunc(initialSlice)))
    const signal = this.abortController.signal

    // Step 1: Immediate first axial slice
    try {
      await this.loadSingleAxialSlice(clampedZ, signal)
      if (this.disposed || signal.aborted) return
      this.firstSliceReady = true
      this.fatalError = null
      this.emit()
    } catch (err) {
      if (this.disposed || signal.aborted || isAbortError(err)) return
      this.fatalError = err
      this.emit()
      return
    }

    // Step 2: Progressive shared-volume hydration for real Coronal & Sagittal MPR + strip
    if (this.hydratedCount >= this.nz) {
      this.volumeReady = true
      this.emit()
      return
    }

    try {
      const hydratedViaRange = await this.hydrateViaRangeChunks(signal)
      if (this.disposed || signal.aborted) return
      if (!hydratedViaRange) {
        await this.hydrateViaIndividualSlices(clampedZ, signal)
      }
      if (this.disposed || signal.aborted) return
      if (this.hydratedCount >= this.nz) {
        this.volumeReady = true
        this.emit()
      }
    } catch (err) {
      if (this.disposed || signal.aborted || isAbortError(err)) return
      // Non-fatal if first axial slice succeeded; user can still view/edit axial slices
    }
  }

  async ensureAxialSlice(z: number): Promise<void> {
    if (this.disposed) return
    const clampedZ = Math.max(0, Math.min(this.nz - 1, Math.trunc(z)))
    if (this.hasAxialSlice(clampedZ)) return
    const signal = this.abortController.signal
    try {
      await this.loadSingleAxialSlice(clampedZ, signal)
      if (!this.disposed && !signal.aborted) {
        this.firstSliceReady = true
        this.emit()
      }
    } catch (err) {
      if (this.disposed || signal.aborted || isAbortError(err)) return
      this.fatalError = err
      this.emit()
    }
  }

  private writeSliceToBuffer(
    z: number,
    rawValues: TypedVolumeArray,
    slope: number,
    intercept: number,
    dtype: VoxelDtype,
  ): void {
    if (!this.volumeData) {
      this.volumeData = allocateTypedArray(dtype, this.slicePixels * this.nz)
    }
    const offset = z * this.slicePixels
    const len = Math.min(this.slicePixels, rawValues.length)
    for (let i = 0; i < len; i += 1) {
      this.volumeData[offset + i] = rawValues[i]
    }
    this.sliceSlopes[z] = slope
    this.sliceIntercepts[z] = intercept
    if (this.sliceLoaded[z] === 0) {
      this.sliceLoaded[z] = 1
      this.hydratedCount += 1
    }
  }

  private async loadSingleAxialSlice(z: number, signal: AbortSignal): Promise<void> {
    if (this.hasAxialSlice(z)) return
    const res = await this.projectClient.volumes.readAxialSlice(
      this.volumeRef.id,
      this.volumeRef.revision,
      z,
      { signal },
    )
    if (this.disposed || signal.aborted) return
    this.writeSliceToBuffer(
      z,
      res.rawValues,
      res.rescaleSlope,
      res.rescaleIntercept,
      res.dtype,
    )
  }

  private async hydrateViaRangeChunks(signal: AbortSignal): Promise<boolean> {
    let detail
    try {
      detail = await this.projectClient.artifacts.getRevision(
        this.volumeRef.id,
        this.volumeRef.revision,
        { signal },
      )
    } catch {
      return false
    }
    if (this.disposed || signal.aborted) return true

    let computeAssetId: string | undefined
    let dtype: VoxelDtype = this.grid.dtype
    let baseOffset = 0
    let defaultSlope = 1
    let defaultIntercept = 0
    const rescaleMap = new Map<number, { slope: number; intercept: number }>()

    const ctParsed = CtVolumePayloadSchema.safeParse(detail.revision.payload)
    if (ctParsed.success) {
      computeAssetId = ctParsed.data.computeAssetId
      dtype = ctParsed.data.arrayDescriptor.dtype
      baseOffset = ctParsed.data.arrayDescriptor.byteOffset ?? 0
      defaultSlope = ctParsed.data.rescaleSlope ?? 1
      defaultIntercept = ctParsed.data.rescaleIntercept ?? 0
      for (const entry of ctParsed.data.sliceRescale) {
        rescaleMap.set(entry.zIndex, {
          slope: entry.slope,
          intercept: entry.intercept,
        })
      }
    } else {
      const niftiParsed = NiftiVolumePayloadSchema.safeParse(detail.revision.payload)
      if (niftiParsed.success) {
        computeAssetId = niftiParsed.data.computeAssetId
        dtype = niftiParsed.data.arrayDescriptor.dtype
        baseOffset = niftiParsed.data.arrayDescriptor.byteOffset ?? 0
        defaultSlope = niftiParsed.data.rescaleSlope
        defaultIntercept = niftiParsed.data.rescaleIntercept
      } else {
        const volParsed = VolumePayloadSchema.safeParse(detail.revision.payload)
        if (volParsed.success) {
          dtype = volParsed.data.arrayDescriptor.dtype
          baseOffset = volParsed.data.arrayDescriptor.byteOffset ?? 0
          defaultSlope = volParsed.data.rescaleSlope ?? 1
          defaultIntercept = volParsed.data.rescaleIntercept ?? 0
        }
      }
    }

    const resolvedAssetId =
      computeAssetId ??
      detail.revision.assetBindings.find((b) => b.role === "volume-data")?.asset.assetId ??
      detail.assets[0]?.assetId

    if (!resolvedAssetId) return false

    const bpv = bytesPerVoxel(dtype)
    const sliceBytes = this.slicePixels * bpv
    const CHUNK = 16

    for (let startZ = 0; startZ < this.nz; startZ += CHUNK) {
      if (this.disposed || signal.aborted) return true
      const endZ = Math.min(this.nz, startZ + CHUNK)
      const count = endZ - startZ
      let allLoaded = true
      for (let z = startZ; z < endZ; z += 1) {
        if (this.sliceLoaded[z] === 0) {
          allLoaded = false
          break
        }
      }
      if (allLoaded) continue

      const rangeStart = baseOffset + startZ * sliceBytes
      const expectedBytes = count * sliceBytes
      const rangeEnd = rangeStart + expectedBytes - 1

      let assetRead
      try {
        assetRead = await this.projectClient.assets.read(resolvedAssetId, {
          range: { start: rangeStart, end: rangeEnd },
          signal,
        })
      } catch (err) {
        if (isAbortError(err)) throw err
        return false
      }
      if (this.disposed || signal.aborted) return true
      if (assetRead.byteLength < expectedBytes) {
        return false
      }

      for (let idx = 0; idx < count; idx += 1) {
        const z = startZ + idx
        if (this.sliceLoaded[z] === 1) continue
        const rawSlice = decodeLittleEndianTypedArray(
          assetRead.bytes,
          idx * sliceBytes,
          this.slicePixels,
          dtype,
        )
        const r = rescaleMap.get(z)
        this.writeSliceToBuffer(
          z,
          rawSlice,
          r?.slope ?? defaultSlope,
          r?.intercept ?? defaultIntercept,
          dtype,
        )
      }
      this.emit()
    }

    return true
  }

  private async hydrateViaIndividualSlices(
    centerZ: number,
    signal: AbortSignal,
  ): Promise<void> {
    const order: number[] = []
    for (let delta = 1; delta < this.nz; delta += 1) {
      if (centerZ + delta < this.nz) order.push(centerZ + delta)
      if (centerZ - delta >= 0) order.push(centerZ - delta)
    }

    const CONCURRENCY = 4
    let cursor = 0
    const workers = Array.from(
      { length: Math.min(CONCURRENCY, order.length) },
      async () => {
        while (!this.disposed && !signal.aborted) {
          const idx = cursor
          cursor += 1
          if (idx >= order.length) return
          const z = order[idx]
          if (this.sliceLoaded[z] === 1) continue
          await this.loadSingleAxialSlice(z, signal)
          if (idx > 0 && idx % 32 === 0) this.emit()
        }
      },
    )
    await Promise.all(workers)
  }

  sampleHuAtVoxel(x: number, y: number, z: number): number | null {
    if (!this.volumeData) return null
    if (x < 0 || x >= this.nx || y < 0 || y >= this.ny || z < 0 || z >= this.nz) {
      return null
    }
    if (this.sliceLoaded[z] === 0) return null
    const raw = this.volumeData[z * this.slicePixels + y * this.nx + x]
    return raw * this.sliceSlopes[z] + this.sliceIntercepts[z]
  }

  extractPlaneHu(plane: MprPlane, sliceIndex: number): Float32Array | null {
    const data = this.volumeData
    if (!data) return null

    if (plane === "axial") {
      if (sliceIndex < 0 || sliceIndex >= this.nz) return null
      if (this.sliceLoaded[sliceIndex] === 0) return null
      const out = new Float32Array(this.slicePixels)
      const base = sliceIndex * this.slicePixels
      const slope = this.sliceSlopes[sliceIndex]
      const intercept = this.sliceIntercepts[sliceIndex]
      for (let i = 0; i < this.slicePixels; i += 1) {
        out[i] = data[base + i] * slope + intercept
      }
      return out
    }

    if (this.hydratedCount === 0) return null

    if (plane === "coronal") {
      if (sliceIndex < 0 || sliceIndex >= this.ny) return null
      const out = new Float32Array(this.nx * this.nz)
      const yOffset = sliceIndex * this.nx
      for (let v = 0; v < this.nz; v += 1) {
        const z = this.flipZ ? this.nz - 1 - v : v
        const dstRow = v * this.nx
        if (this.sliceLoaded[z] === 0) {
          out.fill(-1000, dstRow, dstRow + this.nx)
          continue
        }
        const srcRow = z * this.slicePixels + yOffset
        const slope = this.sliceSlopes[z]
        const intercept = this.sliceIntercepts[z]
        for (let x = 0; x < this.nx; x += 1) {
          out[dstRow + x] = data[srcRow + x] * slope + intercept
        }
      }
      return out
    }

    // Sagittal: u = y (0..ny-1), v = z (superior at top), sliceIndex = x
    if (sliceIndex < 0 || sliceIndex >= this.nx) return null
    const out = new Float32Array(this.ny * this.nz)
    for (let v = 0; v < this.nz; v += 1) {
      const z = this.flipZ ? this.nz - 1 - v : v
      const dstRow = v * this.ny
      if (this.sliceLoaded[z] === 0) {
        out.fill(-1000, dstRow, dstRow + this.ny)
        continue
      }
      const zBase = z * this.slicePixels + sliceIndex
      const slope = this.sliceSlopes[z]
      const intercept = this.sliceIntercepts[z]
      for (let y = 0; y < this.ny; y += 1) {
        out[dstRow + y] = data[zBase + y * this.nx] * slope + intercept
      }
    }
    return out
  }

  /**
   * Loads an axial mask slice for one segment on demand (cached).
   */
  async ensureAxialMaskSlice(
    segRef: ArtifactRef,
    segmentId: string,
    z: number,
  ): Promise<Uint8Array | null> {
    if (this.disposed || z < 0 || z >= this.nz) return null

    // If full 3D mask is already loaded, slice from it directly!
    const fullKey = volumeMaskKey(segRef, segmentId)
    if (this.fullMasks3D.has(fullKey)) {
      const full = this.fullMasks3D.get(fullKey)
      if (!full) return null
      const start = z * this.slicePixels
      return full.subarray(start, start + this.slicePixels)
    }

    const key = sliceMaskKey(segRef, segmentId, z)
    if (this.axialMaskSlices.has(key)) {
      return this.axialMaskSlices.get(key) ?? null
    }
    const existing = this.inFlightAxialMasks.get(key)
    if (existing) return existing

    const promise = (async () => {
      try {
        const res = await this.projectClient.segmentations.readMask(
          segRef.id,
          segRef.revision,
          {
            segmentId,
            zSlice: z,
            signal: this.abortController.signal,
          },
        )
        if (this.disposed || this.abortController.signal.aborted) return null
        const mask = res.empty ? null : res.unpackSlice(0)
        this.axialMaskSlices.set(key, mask)
        this.maskVersion += 1
        this.emit()
        return mask
      } catch (err) {
        if (isAbortError(err)) return null
        return null
      } finally {
        this.inFlightAxialMasks.delete(key)
      }
    })()

    this.inFlightAxialMasks.set(key, promise)
    return promise
  }

  /**
   * Loads full 3D mask for a visible segment in bounded Z-batches (<= 32 slices & <= 32 MB
   * per `segmentation.readMask` call, aligned with D05 8-slice Zstd chunks) so Coronal &
   * Sagittal planes display real 3D overlays without exceeding worker ROI limits.
   */
  ensureFullSegmentMask(segRef: ArtifactRef, segmentId: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const key = volumeMaskKey(segRef, segmentId)
    if (this.fullMasks3D.has(key)) return Promise.resolve()
    const existing = this.inFlightFullMasks.get(key)
    if (existing) return existing

    const promise = (async () => {
      try {
        const batchSlices = Math.max(
          1,
          Math.min(32, Math.floor((32 * 1024 * 1024) / Math.max(1, this.slicePixels))),
        )
        let full: Uint8Array | null = null

        for (let zStart = 0; zStart < this.nz; zStart += batchSlices) {
          if (this.disposed || this.abortController.signal.aborted) return
          const zEnd = Math.min(this.nz, zStart + batchSlices)
          const res = await this.projectClient.segmentations.readMask(
            segRef.id,
            segRef.revision,
            {
              segmentId,
              zRange: [zStart, zEnd],
              signal: this.abortController.signal,
            },
          )
          if (this.disposed || this.abortController.signal.aborted) return
          if (res.empty) continue
          if (!full) {
            full = new Uint8Array(this.slicePixels * this.nz)
          }
          const [x0, x1, y0, y1, z0, z1] = res.roiIjk
          const roiW = x1 - x0
          const roiH = y1 - y0
          const roiD = z1 - z0
          for (let lz = 0; lz < roiD; lz += 1) {
            const slice = res.unpackSlice(lz)
            const gz = z0 + lz
            if (gz < 0 || gz >= this.nz) continue
            const zBase = gz * this.slicePixels
            if (x0 === 0 && y0 === 0 && roiW === this.nx && roiH === this.ny) {
              full.set(slice, zBase)
            } else {
              for (let ly = 0; ly < roiH; ly += 1) {
                const gy = y0 + ly
                if (gy < 0 || gy >= this.ny) continue
                const dstOff = zBase + gy * this.nx + x0
                const srcOff = ly * roiW
                full.set(slice.subarray(srcOff, srcOff + roiW), dstOff)
              }
            }
          }
        }

        if (this.disposed || this.abortController.signal.aborted) return
        this.fullMasks3D.set(key, full)
        this.maskVersion += 1
        this.emit()
      } catch (err) {
        if (isAbortError(err)) return
        // Fall back silently to per-slice axial masks
      } finally {
        this.inFlightFullMasks.delete(key)
      }
    })()

    this.inFlightFullMasks.set(key, promise)
    return promise
  }

  /**
   * Immediately preserves cached masks for segments NOT modified by a revision bump,
   * and updates affected slices (and 3D volume mask) for modified segments from Core.
   */
  carryForwardUnmodifiedMasks(
    prevRef: ArtifactRef,
    nextRef: ArtifactRef,
    allSegmentIds: readonly string[],
    modifiedSegmentIds: ReadonlySet<string>,
  ): void {
    if (refKey(prevRef) === refKey(nextRef)) return
    for (const segId of allSegmentIds) {
      if (modifiedSegmentIds.has(segId)) continue
      const prevFullKey = volumeMaskKey(prevRef, segId)
      if (this.fullMasks3D.has(prevFullKey)) {
        this.fullMasks3D.set(
          volumeMaskKey(nextRef, segId),
          this.fullMasks3D.get(prevFullKey) ?? null,
        )
      }
      // Copy any cached axial slices for unmodified segment
      const prefix = `${refKey(prevRef)}:${segId}:`
      for (const [k, val] of this.axialMaskSlices.entries()) {
        if (k.startsWith(prefix)) {
          const zStr = k.slice(prefix.length)
          this.axialMaskSlices.set(`${refKey(nextRef)}:${segId}:${zStr}`, val)
        }
      }
    }
  }

  /**
   * Refreshes affected axial slices from Core at `nextRef` and patches the 3D mask buffer
   * in place so Axial, Coronal, Sagittal, and continuous slice strip reconcile seamlessly!
   */
  async reconcileModifiedSegment(
    prevRef: ArtifactRef,
    nextRef: ArtifactRef,
    segmentId: string,
    affectedSlices: readonly number[],
  ): Promise<void> {
    if (this.disposed) return
    const signal = this.abortController.signal
    const slicesToFetch =
      affectedSlices.length > 0 ? Array.from(new Set(affectedSlices)) : []

    // Start from previous 3D mask copy if available so non-affected Z slices stay populated
    const prevFull = this.fullMasks3D.get(volumeMaskKey(prevRef, segmentId))
    let nextFull: Uint8Array | null = prevFull ? prevFull.slice() : null

    if (slicesToFetch.length > 0 && slicesToFetch.length <= 24) {
      await Promise.all(
        slicesToFetch.map(async (z) => {
          if (z < 0 || z >= this.nz) return
          try {
            const res = await this.projectClient.segmentations.readMask(
              nextRef.id,
              nextRef.revision,
              { segmentId, zSlice: z, signal },
            )
            if (this.disposed || signal.aborted) return
            const mask = res.empty ? null : res.unpackSlice(0)
            this.axialMaskSlices.set(sliceMaskKey(nextRef, segmentId, z), mask)
            if (nextFull) {
              const start = z * this.slicePixels
              if (mask) {
                nextFull.set(mask, start)
              } else {
                nextFull.fill(0, start, start + this.slicePixels)
              }
            } else if (mask) {
              // Carry forward cached slices if we didn't have full 3D yet
              nextFull = null
            }
          } catch (err) {
            if (isAbortError(err)) return
          }
        }),
      )
      if (!this.disposed && !signal.aborted) {
        if (nextFull) {
          this.fullMasks3D.set(volumeMaskKey(nextRef, segmentId), nextFull)
        }
        this.maskVersion += 1
        this.emit()
      }
      return
    }

    // Many slices affected (e.g. undo/redo/coronal/sagittal edit) -> reload full 3D mask
    this.fullMasks3D.delete(volumeMaskKey(nextRef, segmentId))
    await this.ensureFullSegmentMask(nextRef, segmentId)
  }

  extractPlaneMask(
    segRef: ArtifactRef,
    segmentId: string,
    plane: MprPlane,
    sliceIndex: number,
  ): Uint8Array | null {
    const full = this.fullMasks3D.get(volumeMaskKey(segRef, segmentId))

    if (plane === "axial") {
      if (sliceIndex < 0 || sliceIndex >= this.nz) return null
      if (full) {
        const start = sliceIndex * this.slicePixels
        return full.subarray(start, start + this.slicePixels)
      }
      return this.axialMaskSlices.get(sliceMaskKey(segRef, segmentId, sliceIndex)) ?? null
    }

    if (!full) return null

    if (plane === "coronal") {
      if (sliceIndex < 0 || sliceIndex >= this.ny) return null
      const out = new Uint8Array(this.nx * this.nz)
      const yOff = sliceIndex * this.nx
      for (let v = 0; v < this.nz; v += 1) {
        const z = this.flipZ ? this.nz - 1 - v : v
        const srcRow = z * this.slicePixels + yOff
        const dstRow = v * this.nx
        for (let x = 0; x < this.nx; x += 1) {
          out[dstRow + x] = full[srcRow + x]
        }
      }
      return out
    }

    // Sagittal
    if (sliceIndex < 0 || sliceIndex >= this.nx) return null
    const out = new Uint8Array(this.ny * this.nz)
    for (let v = 0; v < this.nz; v += 1) {
      const z = this.flipZ ? this.nz - 1 - v : v
      const zBase = z * this.slicePixels + sliceIndex
      const dstRow = v * this.ny
      for (let y = 0; y < this.ny; y += 1) {
        out[dstRow + y] = full[zBase + y * this.nx]
      }
    }
    return out
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortController.abort()
    this.axialMaskSlices.clear()
    this.inFlightAxialMasks.clear()
    this.fullMasks3D.clear()
    this.inFlightFullMasks.clear()
    this.volumeData = null
  }

  private emit(): void {
    this.cachedSnapshot = null
    for (const listener of this.listeners) {
      listener()
    }
  }
}
