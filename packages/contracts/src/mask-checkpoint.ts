import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { containsLocalFilesystemPath } from "./paths.js"
import {
  DimensionsXYZSchema,
  DimensionsZYXSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  VoxelDtypeSchema,
} from "./spatial.js"

export const MASK_CHECKPOINT_ENCODING_VERSION = 1 as const
export const DEFAULT_MASK_CHECKPOINT_CODEC = "zstd" as const
export const DEFAULT_MASK_CHECKPOINT_COMPRESSION_LEVEL = 1 as const
export const DEFAULT_MASK_CHECKPOINT_CHUNK_DEPTH_Z = 8 as const

export const SafePublicStringSchema = z
  .string()
  .min(1)
  .refine((value) => !containsLocalFilesystemPath(value), {
    message: "Public contract string must not leak local filesystem paths.",
  })

function findLeakedPathKey(
  value: unknown,
  pathPrefix: string = "",
): string | null {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value) ? pathPrefix || "<root>" : null
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findLeakedPathKey(value[i], `${pathPrefix}[${i}]`)
      if (hit !== null) return hit
    }
    return null
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPrefix = pathPrefix ? `${pathPrefix}.${k}` : k
      const hit = findLeakedPathKey(v, nextPrefix)
      if (hit !== null) return hit
    }
  }
  return null
}

export const MaskCheckpointCodecSchema = z.enum(["zstd", "zlib"])
export type MaskCheckpointCodec = z.infer<typeof MaskCheckpointCodecSchema>

/**
 * Tight half-open bounding box in global voxel coordinates:
 * `[x0, x1, y0, y1, z0, z1]` with `x0 < x1`, `y0 < y1`, `z0 < z1`.
 */
export const MaskBboxXYZHalfOpenSchema = z
  .tuple([
    z.number().int().nonnegative(),
    z.number().int().min(1),
    z.number().int().nonnegative(),
    z.number().int().min(1),
    z.number().int().nonnegative(),
    z.number().int().min(1),
  ])
  .superRefine((bbox, ctx) => {
    const [x0, x1, y0, y1, z0, z1] = bbox
    if (x1 <= x0 || y1 <= y0 || z1 <= z0) {
      ctx.addIssue({
        code: "custom",
        message: "bboxXYZ must satisfy x0 < x1, y0 < y1, and z0 < z1.",
      })
    }
  })

export type MaskBboxXYZHalfOpen = z.infer<typeof MaskBboxXYZHalfOpenSchema>

export const MaskLocalDimsXYZSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
])

export type MaskLocalDimsXYZ = z.infer<typeof MaskLocalDimsXYZSchema>

export const MaskChunkIndexEntrySchema = z
  .looseObject({
    chunkIndex: z.number().int().nonnegative(),
    localZStart: z.number().int().nonnegative(),
    localZEnd: z.number().int().min(1),
    globalZStart: z.number().int().nonnegative(),
    globalZEnd: z.number().int().min(1),
    byteOffset: z.number().int().nonnegative(),
    compressedByteLength: z.number().int().min(1),
    uncompressedByteLength: z.number().int().min(1),
    compressedSha256: Sha256HexSchema,
    uncompressedSha256: Sha256HexSchema,
  })
  .superRefine((entry, ctx) => {
    if (entry.localZEnd <= entry.localZStart) {
      ctx.addIssue({
        code: "custom",
        message: "Chunk localZEnd must be strictly greater than localZStart.",
      })
    }
    if (entry.globalZEnd <= entry.globalZStart) {
      ctx.addIssue({
        code: "custom",
        message: "Chunk globalZEnd must be strictly greater than globalZStart.",
      })
    }
    if (
      entry.localZEnd - entry.localZStart !==
      entry.globalZEnd - entry.globalZStart
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Chunk local Z span must equal global Z span.",
      })
    }
  })

export type MaskChunkIndexEntry = z.infer<typeof MaskChunkIndexEntrySchema>

export const MaskCheckpointManifestSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    encodingVersion: z.literal(MASK_CHECKPOINT_ENCODING_VERSION),
    codec: MaskCheckpointCodecSchema,
    compressionLevel: z.number().int().min(1).max(22),
    chunkDepthZ: z.number().int().nonnegative(),
    segmentNumber: z.number().int().min(1),
    segmentLabel: SafePublicStringSchema,
    referenceGrid: RegularGridSchema,
    empty: z.boolean(),
    bboxXYZ: MaskBboxXYZHalfOpenSchema.nullable(),
    localDimsXYZ: MaskLocalDimsXYZSchema,
    rowStrideBytes: z.number().int().nonnegative(),
    voxelCount: z.number().int().nonnegative(),
    logicalMaskSha256: Sha256HexSchema,
    payloadByteLength: z.number().int().nonnegative(),
    indexByteLength: z.number().int().nonnegative(),
    chunks: z.array(MaskChunkIndexEntrySchema),
  })
  .superRefine((manifest, ctx) => {
    const [nx, ny, nz] = manifest.referenceGrid.dimensionsXYZ
    if (manifest.empty) {
      if (manifest.bboxXYZ !== null) {
        ctx.addIssue({
          code: "custom",
          message: "Empty mask checkpoint must have bboxXYZ === null.",
        })
      }
      if (
        manifest.localDimsXYZ[0] !== 0 ||
        manifest.localDimsXYZ[1] !== 0 ||
        manifest.localDimsXYZ[2] !== 0
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Empty mask checkpoint must have localDimsXYZ === [0, 0, 0].",
        })
      }
      if (
        manifest.rowStrideBytes !== 0 ||
        manifest.voxelCount !== 0 ||
        manifest.payloadByteLength !== 0 ||
        manifest.chunks.length !== 0
      ) {
        ctx.addIssue({
          code: "custom",
          message:
            "Empty mask checkpoint must have zero rowStrideBytes, voxelCount, payloadByteLength, and no chunks.",
        })
      }
      return
    }

    if (manifest.bboxXYZ === null) {
      ctx.addIssue({
        code: "custom",
        message: "Non-empty mask checkpoint must specify bboxXYZ.",
      })
      return
    }

    const [x0, x1, y0, y1, z0, z1] = manifest.bboxXYZ
    if (x1 > nx || y1 > ny || z1 > nz) {
      ctx.addIssue({
        code: "custom",
        message: "bboxXYZ exceeds referenceGrid.dimensionsXYZ.",
      })
    }

    const lx = x1 - x0
    const ly = y1 - y0
    const lz = z1 - z0
    if (
      manifest.localDimsXYZ[0] !== lx ||
      manifest.localDimsXYZ[1] !== ly ||
      manifest.localDimsXYZ[2] !== lz
    ) {
      ctx.addIssue({
        code: "custom",
        message: "localDimsXYZ must equal bboxXYZ extents [x1-x0, y1-y0, z1-z0].",
      })
    }

    const expectedStride = Math.ceil(lx / 8)
    if (manifest.rowStrideBytes !== expectedStride) {
      ctx.addIssue({
        code: "custom",
        message: `rowStrideBytes must equal ceil(lx / 8) = ${expectedStride}.`,
      })
    }

    if (manifest.voxelCount < 1) {
      ctx.addIssue({
        code: "custom",
        message: "Non-empty mask checkpoint must have voxelCount >= 1.",
      })
    }

    if (manifest.chunks.length < 1) {
      ctx.addIssue({
        code: "custom",
        message: "Non-empty mask checkpoint must contain at least one chunk.",
      })
    }

    let expectedLocalZ = 0
    for (let i = 0; i < manifest.chunks.length; i += 1) {
      const c = manifest.chunks[i]
      if (c.chunkIndex !== i) {
        ctx.addIssue({
          code: "custom",
          message: `Chunk index must be sequential (expected ${i}, got ${c.chunkIndex}).`,
        })
      }
      if (c.localZStart !== expectedLocalZ) {
        ctx.addIssue({
          code: "custom",
          message: `Chunk Z coverage gap or overlap at chunk ${i}.`,
        })
      }
      if (c.globalZStart !== z0 + c.localZStart || c.globalZEnd !== z0 + c.localZEnd) {
        ctx.addIssue({
          code: "custom",
          message: `Chunk ${i} global Z range does not match bboxXYZ z0 + local Z range.`,
        })
      }
      const expectedUncompressed = (c.localZEnd - c.localZStart) * ly * expectedStride
      if (c.uncompressedByteLength !== expectedUncompressed) {
        ctx.addIssue({
          code: "custom",
          message: `Chunk ${i} uncompressedByteLength mismatch.`,
        })
      }
      if (c.byteOffset + c.compressedByteLength > manifest.payloadByteLength) {
        ctx.addIssue({
          code: "custom",
          message: `Chunk ${i} byte range exceeds payloadByteLength.`,
        })
      }
      expectedLocalZ = c.localZEnd
    }

    if (manifest.chunks.length > 0 && expectedLocalZ !== lz) {
      ctx.addIssue({
        code: "custom",
        message: `Chunk list does not cover full local Z depth ${lz}.`,
      })
    }
  })

export type MaskCheckpointManifest = z.infer<typeof MaskCheckpointManifestSchema>

export const StorageEnvironmentManifestSchema = z.looseObject({
  osPlatform: SafePublicStringSchema,
  osRelease: SafePublicStringSchema,
  cpuModel: SafePublicStringSchema,
  logicalCpuCount: z.number().int().min(1),
  totalMemoryGiB: z.number().finite().positive(),
  storageNote: SafePublicStringSchema,
  pythonVersion: SafePublicStringSchema,
  numpyVersion: SafePublicStringSchema,
  pydicomVersion: SafePublicStringSchema,
  zstandardVersion: SafePublicStringSchema,
  libzstdVersion: SafePublicStringSchema,
  zlibVersion: SafePublicStringSchema,
  seed: z.number().int(),
  runCount: z.number().int().min(1),
  measurementBoundaryNote: SafePublicStringSchema,
})

export type StorageEnvironmentManifest = z.infer<
  typeof StorageEnvironmentManifestSchema
>

export const StorageTraceSummarySchema = z.looseObject({
  traceVersion: z.literal(1),
  seed: z.number().int(),
  ctReadsPerPlane: z.number().int().min(1),
  maskReadsPerObject: z.number().int().min(1),
  traceSha256: Sha256HexSchema,
})

export type StorageTraceSummary = z.infer<typeof StorageTraceSummarySchema>

export const CtDicomDecodeBenchmarkSchema = z.looseObject({
  sliceCount: z.number().int().min(2),
  runCount: z.number().int().min(1),
  perRunMs: z.array(z.number().finite().nonnegative()).min(1),
  medianMs: z.number().finite().nonnegative(),
  peakRssDeltaMiB: z.number().finite().nonnegative(),
  tracemallocPeakMiB: z.number().finite().nonnegative(),
  verifiedSha256Match: z.boolean(),
})

export const CtColdReadBenchmarkSchema = z.looseObject({
  method: SafePublicStringSchema,
  pageCacheBoundaryNote: SafePublicStringSchema,
  runCount: z.number().int().min(1),
  perRunMs: z.array(z.number().finite().nonnegative()).min(1),
  medianMs: z.number().finite().nonnegative(),
  throughputMiBPerSec: z.number().finite().nonnegative(),
  verifiedSha256Match: z.boolean(),
  peakRssDeltaMiB: z.number().finite().nonnegative(),
  tracemallocPeakMiB: z.number().finite().nonnegative(),
})

export const CtWarmMemmapBenchmarkSchema = z.looseObject({
  runCount: z.number().int().min(1),
  perRunFullScanMs: z.array(z.number().finite().nonnegative()).min(1),
  medianFullScanMs: z.number().finite().nonnegative(),
  throughputMiBPerSec: z.number().finite().nonnegative(),
  verifiedSha256Match: z.boolean(),
  peakRssDeltaMiB: z.number().finite().nonnegative(),
  tracemallocPeakMiB: z.number().finite().nonnegative(),
})

export const CtPlaneSliceCopyBenchmarkSchema = z.looseObject({
  plane: z.enum(["axial", "coronal", "sagittal"]),
  sliceShape: z.tuple([z.number().int().min(1), z.number().int().min(1)]),
  sliceByteLength: z.number().int().min(1),
  sampleCountPerRun: z.number().int().min(1),
  checksumVerifiedCountPerRun: z.number().int().min(1),
  perRunP50Ms: z.array(z.number().finite().nonnegative()).min(1),
  perRunP95Ms: z.array(z.number().finite().nonnegative()).min(1),
  medianOfRunsP50Ms: z.number().finite().nonnegative(),
  medianOfRunsP95Ms: z.number().finite().nonnegative(),
  minMs: z.number().finite().nonnegative(),
  maxMs: z.number().finite().nonnegative(),
})

export const CtContiguousBenchmarkSummarySchema = z.looseObject({
  caseId: SafePublicStringSchema,
  shapeZYX: DimensionsZYXSchema,
  dimensionsXYZ: DimensionsXYZSchema,
  dtype: VoxelDtypeSchema,
  volumeByteLength: z.number().int().min(1),
  rawBinarySha256: Sha256HexSchema,
  rawDicomDecode: CtDicomDecodeBenchmarkSchema.nullable(),
  coldRead: CtColdReadBenchmarkSchema,
  warmMemmapRead: CtWarmMemmapBenchmarkSchema,
  planeSliceCopy: z.array(CtPlaneSliceCopyBenchmarkSchema).length(3),
  peakMemory: z.looseObject({
    processRssBeforeMiB: z.number().finite().nonnegative(),
    processRssPeakMiB: z.number().finite().nonnegative(),
    tracemallocPeakMiB: z.number().finite().nonnegative(),
  }),
})

export const MaskBaselineSizesSchema = z.looseObject({
  objectCount: z.number().int().min(1),
  totalVoxelCount: z.number().int().nonnegative(),
  uint8FullVolumeBytes: z.number().int().min(1),
  fullGridBitPackedBytes: z.number().int().min(1),
  bboxBitPackedBytes: z.number().int().nonnegative(),
})

export const MaskLayoutObjectSummarySchema = z.looseObject({
  segmentNumber: z.number().int().min(1),
  segmentLabel: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  bboxXYZ: MaskBboxXYZHalfOpenSchema.nullable(),
  localDimsXYZ: MaskLocalDimsXYZSchema,
  rowStrideBytes: z.number().int().nonnegative(),
  chunkCount: z.number().int().nonnegative(),
  hasTailChunk: z.boolean(),
  nonMultipleOf8Width: z.boolean(),
  payloadByteLength: z.number().int().nonnegative(),
  indexByteLength: z.number().int().nonnegative(),
  encodeMedianMs: z.number().finite().nonnegative(),
  peakDecompressKiB: z.number().finite().nonnegative(),
  randomSliceP50Us: z.number().finite().nonnegative(),
  randomSliceP95Us: z.number().finite().nonnegative(),
  bitExactXorCount: z.number().int().nonnegative(),
  logicalMaskSha256: Sha256HexSchema,
  matchesReferenceLogicalSha256: z.boolean(),
})

export const MaskLayoutComparisonEntrySchema = z.looseObject({
  layoutId: SafePublicStringSchema,
  codec: MaskCheckpointCodecSchema,
  compressionLevel: z.number().int().min(1).max(22),
  chunkDepthZ: z.number().int().nonnegative(),
  isDefault: z.boolean(),
  totalPayloadBytes: z.number().int().nonnegative(),
  totalIndexBytes: z.number().int().nonnegative(),
  totalChunkCount: z.number().int().nonnegative(),
  compressionRatioVsUint8: z.number().finite().nonnegative(),
  compressionRatioVsBboxPacked: z.number().finite().nonnegative(),
  encodeMedianMs: z.number().finite().nonnegative(),
  peakDecompressKiB: z.number().finite().nonnegative(),
  perRunP50Us: z.array(z.number().finite().nonnegative()).min(1),
  perRunP95Us: z.array(z.number().finite().nonnegative()).min(1),
  medianOfRunsP50Us: z.number().finite().nonnegative(),
  medianOfRunsP95Us: z.number().finite().nonnegative(),
  totalReadsPerRun: z.number().int().nonnegative(),
  allBitExactXorZero: z.boolean(),
  allLogicalSha256Match: z.boolean(),
  perObject: z.array(MaskLayoutObjectSummarySchema).min(1),
})

export const EdgeCaseBenchmarkResultSchema = z.looseObject({
  caseId: SafePublicStringSchema,
  description: SafePublicStringSchema,
  dimensionsXYZ: DimensionsXYZSchema,
  voxelCount: z.number().int().nonnegative(),
  bboxXYZ: MaskBboxXYZHalfOpenSchema.nullable(),
  nonMultipleOf8Width: z.boolean(),
  hasTailChunk: z.boolean(),
  layoutsTested: z.array(SafePublicStringSchema).min(1),
  allBitExactXorZero: z.boolean(),
  allLogicalSha256IdenticalAcrossLayouts: z.boolean(),
  bboxBitPackedBytes: z.number().int().nonnegative(),
  defaultLayoutPayloadBytes: z.number().int().nonnegative(),
  defaultLayoutIndexBytes: z.number().int().nonnegative(),
  defaultLayoutPeakDecompressKiB: z.number().finite().nonnegative(),
  defaultLayoutRandomSliceP50Us: z.number().finite().nonnegative(),
  defaultLayoutRandomSliceP95Us: z.number().finite().nonnegative(),
  passed: z.boolean(),
})

export const CorruptionCaseResultSchema = z.looseObject({
  caseId: SafePublicStringSchema,
  description: SafePublicStringSchema,
  expectedErrorCode: SafePublicStringSchema,
  actualErrorCode: SafePublicStringSchema,
  rejected: z.boolean(),
  messageRedacted: z.boolean(),
  passed: z.boolean(),
})

export const StorageBenchmarkReportSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    status: z.literal("ok"),
    mode: z.enum(["real-crlm", "synthetic"]),
    generatedAt: z.iso.datetime(),
    seed: z.number().int(),
    runCount: z.number().int().min(1),
    traceSummary: StorageTraceSummarySchema,
    environment: StorageEnvironmentManifestSchema,
    ct: CtContiguousBenchmarkSummarySchema,
    maskBaseline: MaskBaselineSizesSchema,
    maskLayouts: z.array(MaskLayoutComparisonEntrySchema).min(1),
    edgeCases: z.array(EdgeCaseBenchmarkResultSchema),
    corruptionCases: z.array(CorruptionCaseResultSchema),
  })
  .superRefine((report, ctx) => {
    const leakedKey = findLeakedPathKey(report)
    if (leakedKey !== null) {
      ctx.addIssue({
        code: "custom",
        message: `StorageBenchmarkReport leaks a local filesystem path at '${leakedKey}'.`,
      })
    }
  })

export type StorageBenchmarkReport = z.infer<typeof StorageBenchmarkReportSchema>
