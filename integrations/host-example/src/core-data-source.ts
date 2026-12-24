import {
  type ArtifactRef,
  CtVolumePayloadSchema,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  type VolumeArrayDescriptor,
  VolumePayloadSchema,
  type VoxelDtype,
} from "@medical-spatial/contracts"
import type {
  ViewerAxialSliceData,
  ViewerDataSource,
  ViewerMaskSliceData,
  ViewerMaskVolumeData,
  ViewerSegmentationDescriptor,
  ViewerVolumeDescriptor,
} from "@medical-spatial/imaging"
import type { ProjectClient } from "@medical-spatial/sdk"
import { segmentColorForNumber } from "./core-client.js"

interface CachedVolumeMeta {
  readonly descriptor: ViewerVolumeDescriptor
  readonly grid: RegularGrid
  readonly arrayDescriptor: VolumeArrayDescriptor
  readonly computeAssetId: string
  readonly sliceRescaleMap: ReadonlyMap<
    number,
    { readonly slope: number; readonly intercept: number }
  >
  readonly defaultSlope: number
  readonly defaultIntercept: number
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

function decodeLittleEndianTypedArray(
  bytes: Uint8Array,
  byteOffset: number,
  voxelCount: number,
  dtype: VoxelDtype,
): Int16Array | Uint16Array | Uint8Array | Float32Array {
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

export interface CoreViewerDataSourceOptions {
  readonly initialCrosshairVoxel?: readonly [number, number, number]
  readonly enableBatchRangeHydration?: boolean
  readonly permissions?: readonly string[]
  readonly authSessionId?: string | null
  readonly sliceDelayMs?: number
  readonly ignoreAbortOnDelay?: boolean
}

function sleepWithOptionalAbort(
  ms: number,
  signal?: AbortSignal,
  ignoreAbort = false,
): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (ignoreAbort) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const e = new Error("Aborted")
      e.name = "AbortError"
      reject(e)
      return
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      const e = new Error("Aborted")
      e.name = "AbortError"
      reject(e)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Pure vanilla host adapter implementing `@medical-spatial/imaging`'s `ViewerDataSource`
 * exclusively on top of public `@medical-spatial/sdk` (`ProjectClient`) HTTP APIs.
 */
export function createCoreViewerDataSource(
  project: ProjectClient,
  options: CoreViewerDataSourceOptions = {},
): ViewerDataSource {
  const volumeMetaCache = new Map<string, CachedVolumeMeta>()
  const segMetaCache = new Map<string, ViewerSegmentationDescriptor>()

  const refKey = (ref: ArtifactRef) => `${ref.id}@${ref.revision}`

  const loadVolumeMeta = async (
    volume: ArtifactRef,
    signal?: AbortSignal,
  ): Promise<CachedVolumeMeta> => {
    const key = refKey(volume)
    const cached = volumeMetaCache.get(key)
    if (cached) return cached

    const detail = await project.artifacts.getRevision(
      volume.id,
      volume.revision,
      { signal },
    )
    if (detail.artifact.kind !== "volume") {
      throw new Error(
        `Artifact ${key} has kind "${detail.artifact.kind}", expected "volume".`,
      )
    }

    let grid: RegularGrid
    let arrayDescriptor: VolumeArrayDescriptor
    let computeAssetId: string | undefined
    let defaultSlope = 1
    let defaultIntercept = 0
    let modality: string | undefined
    let intensityUnit: string | null | undefined
    let displayWindow: ViewerVolumeDescriptor["displayWindow"] = undefined
    const sliceRescaleList: Array<{
      readonly zIndex: number
      readonly slope: number
      readonly intercept: number
    }> = []
    const sliceRescaleMap = new Map<
      number,
      { readonly slope: number; readonly intercept: number }
    >()

    const ctParsed = CtVolumePayloadSchema.safeParse(detail.revision.payload)
    if (ctParsed.success) {
      grid = ctParsed.data.regularGrid
      arrayDescriptor = ctParsed.data.arrayDescriptor
      computeAssetId = ctParsed.data.computeAssetId
      defaultSlope = ctParsed.data.rescaleSlope ?? 1
      defaultIntercept = ctParsed.data.rescaleIntercept ?? 0
      modality = ctParsed.data.modality
      intensityUnit =
        ctParsed.data.modality.toUpperCase() === "CT" ? "HU" : "arbitrary"
      for (const s of ctParsed.data.sliceRescale) {
        sliceRescaleList.push({
          zIndex: s.zIndex,
          slope: s.slope,
          intercept: s.intercept,
        })
        sliceRescaleMap.set(s.zIndex, {
          slope: s.slope,
          intercept: s.intercept,
        })
      }
    } else {
      const niftiParsed = NiftiVolumePayloadSchema.safeParse(
        detail.revision.payload,
      )
      if (niftiParsed.success) {
        grid = niftiParsed.data.regularGrid
        arrayDescriptor = niftiParsed.data.arrayDescriptor
        computeAssetId = niftiParsed.data.computeAssetId
        defaultSlope = niftiParsed.data.rescaleSlope
        defaultIntercept = niftiParsed.data.rescaleIntercept
        modality = niftiParsed.data.modality
        intensityUnit =
          niftiParsed.data.intensityUnit ??
          (modality && modality.toUpperCase() !== "CT" ? "arbitrary" : undefined)
        displayWindow =
          niftiParsed.data.displayWindow ??
          niftiParsed.data.intensityCalibration ??
          undefined
      } else {
        const volParsed = VolumePayloadSchema.parse(detail.revision.payload)
        grid = volParsed.grid
        arrayDescriptor = volParsed.arrayDescriptor
        defaultSlope = volParsed.rescaleSlope ?? 1
        defaultIntercept = volParsed.rescaleIntercept ?? 0
        const metaMod =
          typeof volParsed.metadata?.modality === "string"
            ? volParsed.metadata.modality.trim()
            : undefined
        intensityUnit = volParsed.intensityUnit
        modality =
          metaMod ??
          (intensityUnit && intensityUnit.toUpperCase() !== "HU"
            ? "OT"
            : undefined)
      }
    }

    const resolvedAssetId =
      computeAssetId ??
      detail.revision.assetBindings.find((b) => b.role === "volume-data")?.asset
        .assetId ??
      detail.assets[0]?.assetId
    if (!resolvedAssetId) {
      throw new Error(`Volume ${key} has no compute data asset binding.`)
    }

    const descriptor: ViewerVolumeDescriptor = {
      volumeRef: { id: volume.id, revision: volume.revision },
      name: detail.artifact.name,
      ...(modality !== undefined ? { modality } : {}),
      ...(intensityUnit !== undefined ? { intensityUnit } : {}),
      ...(displayWindow !== undefined ? { displayWindow } : {}),
      grid,
      sliceRescale: sliceRescaleList,
      defaultRescaleSlope: defaultSlope,
      defaultRescaleIntercept: defaultIntercept,
      ...(options.initialCrosshairVoxel
        ? { initialCrosshairVoxel: options.initialCrosshairVoxel }
        : {}),
    }

    const meta: CachedVolumeMeta = {
      descriptor,
      grid,
      arrayDescriptor,
      computeAssetId: resolvedAssetId,
      sliceRescaleMap,
      defaultSlope,
      defaultIntercept,
    }
    volumeMetaCache.set(key, meta)
    return meta
  }

  const sliceDelayMs = options.sliceDelayMs ?? 0
  const ignoreAbortOnDelay = options.ignoreAbortOnDelay ?? false

  const dataSource: ViewerDataSource = {
    id: `core-sdk:${project.workspaceId}/${project.projectId}`,
    projectId: project.projectId,
    workspaceId: project.workspaceId,
    ...(options.permissions ? { permissions: [...options.permissions] } : {}),
    ...(options.authSessionId !== undefined
      ? { authSessionId: options.authSessionId }
      : {}),

    async getVolumeMetadata(volume, opts) {
      const meta = await loadVolumeMeta(volume, opts?.signal)
      return meta.descriptor
    },

    async readAxialSlice(volume, sliceIndex, opts): Promise<ViewerAxialSliceData> {
      if (sliceDelayMs > 0) {
        await sleepWithOptionalAbort(sliceDelayMs, opts?.signal, ignoreAbortOnDelay)
      }
      const res = await project.volumes.readAxialSlice(
        volume.id,
        volume.revision,
        sliceIndex,
        { signal: ignoreAbortOnDelay ? undefined : opts?.signal },
      )
      return {
        sliceIndex: res.sliceIndex,
        width: res.width,
        height: res.height,
        dtype: res.dtype,
        rawValues: res.rawValues,
        rawInt16: res.rawInt16.length > 0 ? res.rawInt16 : undefined,
        huFloat32: res.huFloat32,
        rescaleSlope: res.rescaleSlope,
        rescaleIntercept: res.rescaleIntercept,
        byteLength: res.byteLength,
        httpStatus: res.httpStatus,
        contentRange: res.contentRange,
      }
    },

    ...(options.enableBatchRangeHydration !== false
      ? {
          async readAxialSliceBatch(
            volume: ArtifactRef,
            sliceIndices: readonly number[],
            opts?: { readonly signal?: AbortSignal },
          ): Promise<readonly ViewerAxialSliceData[]> {
            if (sliceIndices.length === 0) return []
            const meta = await loadVolumeMeta(volume, opts?.signal)
            const [nx, ny] = meta.grid.dimensionsXYZ
            const dtype = meta.arrayDescriptor.dtype
            const bpv = bytesPerVoxel(dtype)
            const sliceVoxels = nx * ny
            const sliceBytes = sliceVoxels * bpv
            const baseOffset = meta.arrayDescriptor.byteOffset ?? 0

            // Check if requested slice indices are contiguous -> single HTTP 206 Range read
            let contiguous = true
            for (let i = 1; i < sliceIndices.length; i += 1) {
              if (sliceIndices[i] !== sliceIndices[i - 1] + 1) {
                contiguous = false
                break
              }
            }

            if (!contiguous) {
              return Promise.all(
                sliceIndices.map((z) =>
                  dataSource.readAxialSlice(volume, z, opts),
                ),
              )
            }

            const firstZ = sliceIndices[0]
            const rangeStart = baseOffset + firstZ * sliceBytes
            const expectedTotalBytes = sliceIndices.length * sliceBytes
            const rangeEnd = rangeStart + expectedTotalBytes - 1

            const assetRead = await project.assets.read(meta.computeAssetId, {
              range: { start: rangeStart, end: rangeEnd },
              signal: opts?.signal,
            })
            if (assetRead.byteLength !== expectedTotalBytes) {
              throw new Error(
                `Contiguous slice Range read returned ${assetRead.byteLength} bytes, expected ${expectedTotalBytes} bytes.`,
              )
            }

            return sliceIndices.map((z, idx) => {
              const rawValues = decodeLittleEndianTypedArray(
                assetRead.bytes,
                idx * sliceBytes,
                sliceVoxels,
                dtype,
              )
              const rescale = meta.sliceRescaleMap.get(z)
              return {
                sliceIndex: z,
                width: nx,
                height: ny,
                dtype,
                rawValues,
                rescaleSlope: rescale?.slope ?? meta.defaultSlope,
                rescaleIntercept: rescale?.intercept ?? meta.defaultIntercept,
                byteLength: sliceBytes,
                httpStatus: assetRead.status,
                contentRange: assetRead.contentRange,
              }
            })
          },
        }
      : {}),

    async getSegmentationMetadata(
      segmentation,
      opts,
    ): Promise<ViewerSegmentationDescriptor> {
      const key = refKey(segmentation)
      const cached = segMetaCache.get(key)
      if (cached) return cached

      const inspected = await project.segmentations.inspect(
        segmentation.id,
        segmentation.revision,
        { signal: opts?.signal },
      )
      const desc: ViewerSegmentationDescriptor = {
        segmentationRef: {
          id: segmentation.id,
          revision: segmentation.revision,
        },
        name: inspected.name,
        targetVolume: inspected.targetVolume,
        approvedHead: inspected.approvedHead,
        referenceLabel: inspected.referenceLabel,
        segments: inspected.segments.map((seg) => ({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          colorRgb: [...segmentColorForNumber(seg.segmentNumber)] as [
            number,
            number,
            number,
          ],
          voxelCount: seg.voxelCount,
          volumeMm3: seg.volumeMm3,
          volumeMl: seg.volumeMl,
          bboxIjk: seg.bboxIjk ? [...seg.bboxIjk] : null,
          visible: true,
          opacity: seg.segmentNumber === 1 ? 0.36 : 0.78,
        })),
      }
      segMetaCache.set(key, desc)
      return desc
    },

    async readSegmentMaskSlice(
      segmentation,
      segmentId,
      sliceIndex,
      opts,
    ): Promise<ViewerMaskSliceData> {
      const res = await project.segmentations.readMask(
        segmentation.id,
        segmentation.revision,
        {
          segmentId,
          zSlice: sliceIndex,
          encoding: "packed-lsb",
          signal: opts?.signal,
        },
      )
      return {
        segmentId: res.segmentId,
        segmentNumber: res.segmentNumber,
        sliceIndex,
        width: res.dimensionsXYZ[0],
        height: res.dimensionsXYZ[1],
        maskU8: res.unpackSlice(0),
      }
    },

    async readSegmentMaskVolume(
      segmentation,
      segmentId,
      opts,
    ): Promise<ViewerMaskVolumeData> {
      const segDesc = await dataSource.getSegmentationMetadata!(
        segmentation,
        opts,
      )
      const seg = segDesc.segments.find((s) => s.segmentId === segmentId)
      if (!seg || !seg.bboxIjk || seg.voxelCount === 0) {
        return {
          segmentId,
          segmentNumber: seg?.segmentNumber ?? 0,
          originIjk: [0, 0, 0],
          dimensionsXYZ: [0, 0, 0],
          maskData: new Uint8Array(0),
        }
      }

      const [x0, x1, y0, y1, z0, z1] = seg.bboxIjk
      const dx = x1 - x0
      const dy = y1 - y0
      const dz = z1 - z0
      const maskData = new Uint8Array(dx * dy * dz)
      const planePixels = dx * dy
      // Core's segmentation.readMask caps single-call ROI depth at 64 slices
      const MAX_SLAB_DEPTH = 64
      for (let slabZ0 = z0; slabZ0 < z1; slabZ0 += MAX_SLAB_DEPTH) {
        const slabZ1 = Math.min(z1, slabZ0 + MAX_SLAB_DEPTH)
        const res = await project.segmentations.readMask(
          segmentation.id,
          segmentation.revision,
          {
            segmentId,
            roiIjk: [x0, x1, y0, y1, slabZ0, slabZ1],
            encoding: "packed-lsb",
            signal: opts?.signal,
          },
        )
        const slabDz = res.dimensionsXYZ[2]
        const zDestBase = slabZ0 - z0
        for (let lz = 0; lz < slabDz; lz += 1) {
          const unpacked = res.unpackSlice(lz)
          maskData.set(unpacked, (zDestBase + lz) * planePixels)
        }
      }
      return {
        segmentId: seg.segmentId,
        segmentNumber: seg.segmentNumber,
        originIjk: [x0, y0, z0],
        dimensionsXYZ: [dx, dy, dz],
        maskData,
      }
    },
  }

  return dataSource
}

export interface SyntheticMprSourceOptions {
  readonly sliceDelayMs?: number
  readonly ignoreAbortOnDelay?: boolean
  readonly volumeRef?: ArtifactRef
  readonly segmentationRef?: ArtifactRef
  readonly name?: string
  readonly projectId?: string
  readonly workspaceId?: string
  readonly authSessionId?: string
  readonly permissions?: readonly string[]
  readonly tumorHu?: number
  readonly frameQuality?: "verified-lossless" | "incomplete-frames" | "lossy-placeholder" | "stale-mapping"
}

/**
 * Deterministic offline synthetic overlapping Liver + Tumor_1 phantom implementing `ViewerDataSource`.
 * Allows running the minimal vanilla MPR host with zero server and zero DICOM files.
 */
export function createSyntheticViewerDataSource(
  options: SyntheticMprSourceOptions = {},
): {
  readonly volumeRef: ArtifactRef
  readonly segmentationRef: ArtifactRef
  readonly dataSource: ViewerDataSource
} {
  const nx = 64
  const ny = 64
  const nz = 48
  const grid: RegularGrid = {
    schemaVersion: 1,
    spatial: {
      kind: "patient",
      frameId: "synthetic-mpr-host-frame",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [nx, ny, nz],
    voxelToWorld: [
      1.0, 0, 0, -160,
      0, 1.0, 0, -150,
      0, 0, 2.0, -340,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }

  const total = nx * ny * nz
  const ct = new Int16Array(total)
  const liver = new Uint8Array(total)
  const tumor = new Uint8Array(total)
  let liverCount = 0
  let tumorCount = 0

  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z)
        const dxL = (x - 32) / 18
        const dyL = (y - 32) / 16
        const dzL = (z - 24) / 14
        const inLiver = dxL * dxL + dyL * dyL + dzL * dzL <= 1

        const dxT = (x - 28) / 6
        const dyT = (y - 30) / 6
        const dzT = (z - 24) / 5
        const inTumor = dxT * dxT + dyT * dyT + dzT * dzT <= 1

        let raw = 24 // -1000 HU
        if (inLiver) {
          liver[idx] = 1
          liverCount += 1
          raw = 1174 // +150 HU
        }
        if (inTumor) {
          tumor[idx] = 1
          tumorCount += 1
          raw = (options.tumorHu ?? 77) + 1024
        }
        ct[idx] = raw
      }
    }
  }

  const volumeRef: ArtifactRef = options.volumeRef ?? {
    id: "vol-synthetic-mpr",
    revision: 1,
  }
  const segmentationRef: ArtifactRef = options.segmentationRef ?? {
    id: "seg-synthetic-mpr",
    revision: 1,
  }
  const voxelVol = 2.0
  const delayMs = options.sliceDelayMs ?? 0
  const ignoreAbortOnDelay = options.ignoreAbortOnDelay ?? false

  const dataSource: ViewerDataSource = {
    id: `synthetic-mpr-phantom:${volumeRef.id}`,
    projectId: options.projectId ?? "proj-synthetic",
    workspaceId: options.workspaceId ?? "ws-synthetic",
    authSessionId: options.authSessionId ?? `auth-${volumeRef.id}`,
    permissions: options.permissions ?? ["artifact:read", "artifact:write"],
    async getVolumeMetadata() {
      return {
        volumeRef,
        name: options.name ?? "Synthetic Overlapping Liver + Tumor_1 Phantom",
        grid,
        ...(options.frameQuality ? { frameQuality: options.frameQuality } : {}),
        defaultRescaleSlope: 1,
        defaultRescaleIntercept: -1024,
        initialCrosshairVoxel: [28, 30, 24],
      }
    },
    async readAxialSlice(_vol, z, opts) {
      await sleepWithOptionalAbort(delayMs, opts?.signal, ignoreAbortOnDelay)
      if (!ignoreAbortOnDelay && opts?.signal?.aborted) {
        const e = new Error("Aborted")
        e.name = "AbortError"
        throw e
      }
      const plane = nx * ny
      return {
        sliceIndex: z,
        width: nx,
        height: ny,
        dtype: "int16",
        rawValues: ct.slice(z * plane, (z + 1) * plane),
        rescaleSlope: 1,
        rescaleIntercept: -1024,
        byteLength: plane * 2,
        httpStatus: 200,
      }
    },
    async getSegmentationMetadata() {
      return {
        segmentationRef,
        name: "Synthetic Overlap SEG",
        targetVolume: volumeRef,
        approvedHead: null,
        referenceLabel: "reference-segmentation",
        segments: [
          {
            segmentId: "seg-1-liver",
            segmentNumber: 1,
            label: "Liver",
            colorRgb: [54, 199, 134],
            voxelCount: liverCount,
            volumeMm3: liverCount * voxelVol,
            volumeMl: (liverCount * voxelVol) / 1000,
            bboxIjk: [14, 51, 16, 49, 10, 39],
            visible: true,
            opacity: 0.36,
          },
          {
            segmentId: "seg-5-tumor",
            segmentNumber: 5,
            label: "Tumor_1",
            colorRgb: [255, 86, 102],
            voxelCount: tumorCount,
            volumeMm3: tumorCount * voxelVol,
            volumeMl: (tumorCount * voxelVol) / 1000,
            bboxIjk: [22, 35, 24, 37, 19, 30],
            visible: true,
            opacity: 0.85,
          },
        ],
      }
    },
    async readSegmentMaskSlice(_seg, segmentId, z) {
      const isLiver = segmentId === "seg-1-liver"
      const src = isLiver ? liver : tumor
      const plane = nx * ny
      return {
        segmentId,
        segmentNumber: isLiver ? 1 : 5,
        sliceIndex: z,
        width: nx,
        height: ny,
        maskU8: src.slice(z * plane, (z + 1) * plane),
      }
    },
    async readSegmentMaskVolume(_seg, segmentId) {
      const isLiver = segmentId === "seg-1-liver"
      return {
        segmentId,
        segmentNumber: isLiver ? 1 : 5,
        originIjk: [0, 0, 0],
        dimensionsXYZ: [nx, ny, nz],
        maskData: (isLiver ? liver : tumor).slice(),
      }
    },
  }

  return { volumeRef, segmentationRef, dataSource }
}

/**
 * 2D-image-only frame stack source (missing 3D patient affine, spacing, and FrameOfReferenceUID).
 * Renders cleanly in 2D viewing mode while strictly disabling 3D MPR and quantitative actions.
 */
export function createTwoDOnlyViewerDataSource(): {
  readonly volumeRef: ArtifactRef
  readonly dataSource: ViewerDataSource
} {
  const width = 64
  const height = 64
  const frameCount = 8
  const volumeRef: ArtifactRef = { id: "vol-2d-only-stack", revision: 1 }

  const frames: Int16Array[] = Array.from({ length: frameCount }, (_, z) => {
    const arr = new Int16Array(width * height)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const dx = (x - 32) / 18
        const dy = (y - 32) / 18
        const inside = dx * dx + dy * dy <= 1
        arr[y * width + x] = inside ? 1100 + z * 10 : 124
      }
    }
    return arr
  })

  const dataSource: ViewerDataSource = {
    id: "two-d-only-frame-stack",
    projectId: "proj-2d-only",
    workspaceId: "ws-2d-only",
    authSessionId: "auth-2d-only",
    permissions: ["artifact:read", "artifact:write"],
    async getVolumeMetadata() {
      return {
        volumeRef,
        name: "2D Frame Stack (No 3D Patient Geometry)",
        geometryCapability: "2d-only",
        grid: null,
        twoDDescriptor: {
          width,
          height,
          frameCount,
          dtype: "int16",
          missingGeometryFields: [
            "voxelToWorld",
            "pixelSpacing",
            "dicomFrameOfReferenceUID",
          ],
        },
        defaultRescaleSlope: 1,
        defaultRescaleIntercept: -1024,
        initialCrosshairVoxel: [32, 32, 3],
      }
    },
    async readAxialSlice(_vol, z) {
      const clamped = Math.max(0, Math.min(frameCount - 1, z))
      return {
        sliceIndex: clamped,
        width,
        height,
        dtype: "int16",
        rawValues: frames[clamped].slice(),
        rescaleSlope: 1,
        rescaleIntercept: -1024,
        byteLength: width * height * 2,
        httpStatus: 200,
      }
    },
  }

  return { volumeRef, dataSource }
}
