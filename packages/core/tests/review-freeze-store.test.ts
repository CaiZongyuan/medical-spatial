import { createHash } from "node:crypto"
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  type DraftSubmitReviewOutput,
  type RegularGrid,
  type ReviewInspectOutput,
  type ReviewListOutput,
  type ReviewValidateCandidateOutput,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationPayloadSchema,
  type UpdateSegmentSemanticsOutput,
  type WorkerAnnotationApplyStrokeData,
  type WorkerHistoryApplyPatchData,
  type WorkerHistoryCompactData,
  type WorkerHistoryDiffData,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  type AnnotationApplyStrokeWorkerRequest,
  type CoreOperationsWorkerAdapter,
  CoreStoreError,
  OperationRegistry,
  WorkspaceStore,
  computeSegmentationContentHash,
  registerDefaultCoreOperations,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function makePrincipal(
  overrides?: Partial<AuthPrincipal> & { allowedSegments?: string[] },
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: "annotator-alice",
    principalKind: "cli",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    allowedWorkspaces: ["ws-ms34-core"],
    allowedProjects: ["ws-ms34-core:proj-liver"],
    ...overrides,
  } as AuthPrincipal
}

const NX = 16
const NY = 16
const NZ = 4
const TOTAL_VOXELS = NX * NY * NZ

function makeGrid(): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: "dicom-for:1.2.826.0.1.3680043.34",
      dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.34",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [NX, NY, NZ],
    voxelToWorld: [
      1, 0, 0, -50,
      0, 1, 0, -40,
      0, 0, 2, 10,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "uint8",
  }
}

const VOXEL_VOL_MM3 = 2.0

function sliceDigest(mask: Uint8Array, z: number): string {
  const start = z * NY * NX
  const slice = mask.subarray(start, start + NY * NX)
  let nonEmpty = false
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] !== 0) {
      nonEmpty = true
      break
    }
  }
  if (!nonEmpty) {
    return sha256Hex(`empty-slice\x00${NY}x${NX}`)
  }
  return sha256Hex(Buffer.from(slice))
}

function maskStats(mask: Uint8Array) {
  let count = 0
  let x0 = NX
  let x1 = 0
  let y0 = NY
  let y1 = 0
  let z0 = NZ
  let z1 = 0
  const nonEmptySlices: number[] = []
  const slices: string[] = []
  for (let z = 0; z < NZ; z += 1) {
    let hasVoxel = false
    for (let y = 0; y < NY; y += 1) {
      for (let x = 0; x < NX; x += 1) {
        if (mask[(z * NY + y) * NX + x] !== 0) {
          count += 1
          hasVoxel = true
          if (x < x0) x0 = x
          if (x + 1 > x1) x1 = x + 1
          if (y < y0) y0 = y
          if (y + 1 > y1) y1 = y + 1
          if (z < z0) z0 = z
          if (z + 1 > z1) z1 = z + 1
        }
      }
    }
    if (hasVoxel) nonEmptySlices.push(z)
    slices.push(sliceDigest(mask, z))
  }
  const bbox: [number, number, number, number, number, number] | null =
    count === 0 ? null : [x0, x1, y0, y1, z0, z1]
  return { count, bbox, nonEmptySlices, slices }
}

function buildMask(
  predicate: (x: number, y: number, z: number) => boolean,
): Uint8Array {
  const out = new Uint8Array(TOTAL_VOXELS)
  for (let z = 0; z < NZ; z += 1) {
    for (let y = 0; y < NY; y += 1) {
      for (let x = 0; x < NX; x += 1) {
        if (predicate(x, y, z)) {
          out[(z * NY + y) * NX + x] = 1
        }
      }
    }
  }
  return out
}

function makeCheckpointManifest(
  mask: Uint8Array,
  grid: RegularGrid,
  segNum: number,
  label: string,
  logicalMaskSha256: string,
) {
  const stats = maskStats(mask)
  const rawSha = sha256Hex(mask)
  if (stats.count === 0 || !stats.bbox) {
    return {
      schemaVersion: SCHEMA_VERSION,
      encodingVersion: 1 as const,
      codec: "zstd" as const,
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber: segNum,
      segmentLabel: label,
      referenceGrid: grid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0] as [number, number, number],
      rowStrideBytes: 0,
      voxelCount: 0,
      logicalMaskSha256,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    }
  }
  const [x0, x1, y0, y1, z0, z1] = stats.bbox
  const lx = x1 - x0
  const ly = y1 - y0
  const lz = z1 - z0
  const rowStride = Math.ceil(lx / 8)
  return {
    schemaVersion: SCHEMA_VERSION,
    encodingVersion: 1 as const,
    codec: "zstd" as const,
    compressionLevel: 1,
    chunkDepthZ: 8,
    segmentNumber: segNum,
    segmentLabel: label,
    referenceGrid: grid,
    empty: false,
    bboxXYZ: stats.bbox,
    localDimsXYZ: [lx, ly, lz] as [number, number, number],
    rowStrideBytes: rowStride,
    voxelCount: stats.count,
    logicalMaskSha256,
    payloadByteLength: mask.byteLength,
    indexByteLength: 64,
    chunks: [
      {
        chunkIndex: 0,
        localZStart: 0,
        localZEnd: lz,
        globalZStart: z0,
        globalZEnd: z1,
        byteOffset: 0,
        compressedByteLength: mask.byteLength,
        uncompressedByteLength: lz * ly * rowStride,
        compressedSha256: rawSha,
        uncompressedSha256: rawSha,
      },
    ],
  }
}

function buildCanonicalSegmentRecord(params: {
  grid: RegularGrid
  segmentId: string
  segmentNumber: number
  label: string
  mask: Uint8Array
  asset: {
    assetId: string
    sha256: string
    mediaType: string
    byteLength: number
  } | null
}) {
  const stats = maskStats(params.mask)
  const preliminaryPayload = {
    sourceFormat: "dicom-seg" as const,
    targetVolume: { id: "vol-ref", revision: 1 },
    regularGrid: params.grid,
    sourceSeg: null,
    segmentCount: 1,
    segments: [
      {
        segmentId: params.segmentId,
        segmentNumber: params.segmentNumber,
        label: params.label,
        voxelCount: stats.count,
        volumeMm3: Number((stats.count * VOXEL_VOL_MM3).toFixed(6)),
        volumeMl: Number(((stats.count * VOXEL_VOL_MM3) / 1000).toFixed(6)),
        bboxIjk: stats.bbox,
        nonEmptySlices: stats.nonEmptySlices,
        nonEmptySliceCount: stats.nonEmptySlices.length,
        referencedFrameCount: stats.nonEmptySlices.length,
        zeroFilledSliceCount: NZ - stats.nonEmptySlices.length,
        sliceDigestsSha256: stats.slices,
        logicalMaskSha256: "0".repeat(64),
        objectDigestSha256: "0".repeat(64),
        checkpointAssetId: params.asset?.assetId ?? null,
        checkpointAsset: params.asset,
        checkpointIndex: makeCheckpointManifest(
          params.mask,
          params.grid,
          params.segmentNumber,
          params.label,
          "0".repeat(64),
        ),
        sourceFrameCount: stats.nonEmptySlices.length,
        sourceSopReferences: [],
      },
    ],
    overlapSummary: [],
    contentDigestSha256: "0".repeat(64),
    segmentationLogicalDigestSha256: "0".repeat(64),
  }
  const computed = computeSegmentationContentHash(preliminaryPayload)
  const logicalMaskSha256 = computed.recomputedLogicalDigests.get(
    params.segmentId,
  )!
  const objectDigestSha256 = computed.recomputedObjectDigests.get(
    params.segmentId,
  )!
  return {
    ...preliminaryPayload.segments[0],
    logicalMaskSha256,
    objectDigestSha256,
    checkpointIndex: makeCheckpointManifest(
      params.mask,
      params.grid,
      params.segmentNumber,
      params.label,
      logicalMaskSha256,
    ),
  }
}

function createSyntheticWorkerAdapter(
  grid: RegularGrid,
): CoreOperationsWorkerAdapter {
  return {
    async executeProbeCompute() {
      throw new Error("probe.compute not used in MS-34 unit test")
    },
    async executeAnnotationApplyStroke(
      req: AnnotationApplyStrokeWorkerRequest,
    ) {
      const prevMask = req.targetSegment.checkpointPayloadPath
        ? new Uint8Array(readFileSync(req.targetSegment.checkpointPayloadPath))
        : new Uint8Array(TOTAL_VOXELS)
      const nextMask = new Uint8Array(prevMask)
      const z = req.stroke.sliceIndex
      const pt = req.stroke.pointsLPS[0]
      const cx = Math.max(0, Math.min(NX - 1, Math.round(pt[0] - grid.voxelToWorld[3])))
      const cy = Math.max(0, Math.min(NY - 1, Math.round(pt[1] - grid.voxelToWorld[7])))
      const r = Math.max(0, Math.round(req.stroke.radiusMm))

      let added = 0
      let removed = 0
      for (let y = Math.max(0, cy - r); y <= Math.min(NY - 1, cy + r); y += 1) {
        for (let x = Math.max(0, cx - r); x <= Math.min(NX - 1, cx + r); x += 1) {
          const idx = (z * NY + y) * NX + x
          if (req.stroke.operation === "paint" && nextMask[idx] === 0) {
            nextMask[idx] = 1
            added += 1
          } else if (req.stroke.operation === "erase" && nextMask[idx] === 1) {
            nextMask[idx] = 0
            removed += 1
          }
        }
      }

      const nextStats = maskStats(nextMask)
      const ckptFile = `ckpt_${req.targetSegment.segmentId}.bin`
      const patchFile = `patch_${req.targetSegment.segmentId}.bin`
      const xorBytes = new Uint8Array(TOTAL_VOXELS)
      for (let i = 0; i < TOTAL_VOXELS; i += 1) {
        xorBytes[i] = prevMask[i] ^ nextMask[i]
      }
      writeFileSync(join(req.outputDir, ckptFile), nextMask)
      writeFileSync(join(req.outputDir, patchFile), xorBytes)

      const updatedSegRec = buildCanonicalSegmentRecord({
        grid,
        segmentId: req.targetSegment.segmentId,
        segmentNumber: req.targetSegment.segmentNumber,
        label: req.targetSegment.label,
        mask: nextMask,
        asset: null,
      })

      const otherFakeSegs = req.otherSegments.map((o) => ({
        segmentId: o.segmentId,
        segmentNumber: o.segmentNumber,
        label: o.label,
        voxelCount: o.voxelCount,
        volumeMm3: o.voxelCount * VOXEL_VOL_MM3,
        volumeMl: (o.voxelCount * VOXEL_VOL_MM3) / 1000,
        bboxIjk: null,
        nonEmptySlices: [],
        nonEmptySliceCount: 0,
        referencedFrameCount: 0,
        zeroFilledSliceCount: NZ,
        sliceDigestsSha256: [],
        logicalMaskSha256: o.logicalMaskSha256,
        objectDigestSha256: o.objectDigestSha256,
        checkpointAssetId: null,
        checkpointAsset: null,
        checkpointIndex: o.checkpointIndex,
        sourceFrameCount: 0,
        sourceSopReferences: [],
      }))

      // Compute exact collection contentHash preserving existing objectDigests for untouched segments
      const allForHash = [
        {
          segmentId: updatedSegRec.segmentId,
          objectDigestSha256: updatedSegRec.objectDigestSha256,
        },
        ...otherFakeSegs.map((o) => ({
          segmentId: o.segmentId,
          objectDigestSha256: o.objectDigestSha256,
        })),
      ].sort((a, b) => (a.segmentId < b.segmentId ? -1 : a.segmentId > b.segmentId ? 1 : 0))

      // Recompute collection digest with all segments using canonical helper
      const collectionDigest = (() => {
        const formatFloat = (n: number) =>
          Number.isInteger(n) ? `${n}.0` : String(n)
        const stringify = (v: unknown, forceFloat = false): string => {
          if (v === null || v === undefined) return "null"
          if (typeof v === "boolean") return v ? "true" : "false"
          if (typeof v === "number") return forceFloat ? formatFloat(v) : String(v)
          if (typeof v === "string") return JSON.stringify(v)
          if (Array.isArray(v))
            return `[${v.map((x) => stringify(x, forceFloat)).join(",")}]`
          const rec = v as Record<string, unknown>
          const keys = Object.keys(rec)
            .filter((k) => rec[k] !== undefined)
            .sort()
          return `{${keys
            .map(
              (k) =>
                `${JSON.stringify(k)}:${stringify(rec[k], k === "voxelToWorld")}`,
            )
            .join(",")}}`
        }
        return sha256Hex(
          stringify({ version: 1, grid, segments: allForHash }),
        )
      })()

      const data: WorkerAnnotationApplyStrokeData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        changed: added + removed > 0,
        noChange: added + removed === 0,
        authoritativeAppliedOnce: true,
        clientPatchSuperseded: false,
        addedVoxels: added,
        removedVoxels: removed,
        netDeltaVoxels: added - removed,
        voxelCountBefore: req.targetSegment.voxelCount,
        voxelCountAfter: nextStats.count,
        volumeMm3After: Number((nextStats.count * VOXEL_VOL_MM3).toFixed(6)),
        volumeMlAfter: Number(((nextStats.count * VOXEL_VOL_MM3) / 1000).toFixed(6)),
        patchBboxIjk: [0, NX, 0, NY, z, z + 1],
        beforeDigestSha256: req.targetSegment.logicalMaskSha256,
        afterDigestSha256: updatedSegRec.logicalMaskSha256,
        beforeObjectDigestSha256: req.targetSegment.objectDigestSha256,
        afterObjectDigestSha256: updatedSegRec.objectDigestSha256,
        changedSlices: added + removed > 0 ? [z] : [],
        recomputedSlices: added + removed > 0 ? [z] : [],
        encoding: "bitmap-xor",
        patchByteLength: xorBytes.byteLength,
        rleXorByteLength: xorBytes.byteLength,
        bitmapXorByteLength: xorBytes.byteLength,
        stagedPatchFileName: patchFile,
        patchFileSha256: sha256Hex(xorBytes),
        updatedSegment: {
          bboxIjk: nextStats.bbox,
          nonEmptySlices: nextStats.nonEmptySlices,
          nonEmptySliceCount: nextStats.nonEmptySlices.length,
          sliceDigestsSha256: nextStats.slices,
          logicalMaskSha256: updatedSegRec.logicalMaskSha256,
          objectDigestSha256: updatedSegRec.objectDigestSha256,
          checkpointIndex: updatedSegRec.checkpointIndex,
          stagedCheckpointFileName: ckptFile,
          checkpointFileSha256: sha256Hex(nextMask),
          checkpointFileByteLength: nextMask.byteLength,
        },
        overlapSummary: [...req.existingOverlapSummary],
        contentDigestSha256: collectionDigest,
        segmentationLogicalDigestSha256: updatedSegRec.logicalMaskSha256,
      }
      return { ok: true, result: data }
    },
    async executeHistoryApplyPatch(): Promise<{
      ok: true
      result: WorkerHistoryApplyPatchData
    }> {
      throw new Error("history.applyPatch not used in MS-34 unit test")
    },
    async executeHistoryCompactCheckpoint(): Promise<{
      ok: true
      result: WorkerHistoryCompactData
    }> {
      throw new Error("history.compactCheckpoint not used in MS-34 unit test")
    },
    async executeHistoryDiff(req) {
      const fromById = new Map(req.fromSegments.map((s) => [s.segmentId, s]))
      const entries: WorkerHistoryDiffData["segments"] = []
      let changedSegmentCount = 0
      let totalAdded = 0
      let totalRemoved = 0

      for (const toSeg of [...req.toSegments].sort(
        (a, b) => a.segmentNumber - b.segmentNumber,
      )) {
        const fromSeg = fromById.get(toSeg.segmentId)!
        const fromMask = fromSeg.checkpointPayloadPath
          ? new Uint8Array(readFileSync(fromSeg.checkpointPayloadPath))
          : new Uint8Array(TOTAL_VOXELS)
        const toMask = toSeg.checkpointPayloadPath
          ? new Uint8Array(readFileSync(toSeg.checkpointPayloadPath))
          : new Uint8Array(TOTAL_VOXELS)

        let added = 0
        let removed = 0
        let vBefore = 0
        let vAfter = 0
        let bx0 = NX
        let bx1 = 0
        let by0 = NY
        let by1 = 0
        let bz0 = NZ
        let bz1 = 0
        const changedSlices: number[] = []
        const perSliceDiffs: NonNullable<
          WorkerHistoryDiffData["segments"][number]["perSliceDiffs"]
        > = []

        for (let z = 0; z < NZ; z += 1) {
          let sAdded = 0
          let sRemoved = 0
          let sBefore = 0
          let sAfter = 0
          let sx0 = NX
          let sx1 = 0
          let sy0 = NY
          let sy1 = 0
          for (let y = 0; y < NY; y += 1) {
            for (let x = 0; x < NX; x += 1) {
              const i = (z * NY + y) * NX + x
              const fb = fromMask[i] !== 0
              const tb = toMask[i] !== 0
              if (fb) {
                vBefore += 1
                sBefore += 1
              }
              if (tb) {
                vAfter += 1
                sAfter += 1
              }
              if (!fb && tb) {
                added += 1
                sAdded += 1
              }
              if (fb && !tb) {
                removed += 1
                sRemoved += 1
              }
              if (fb !== tb) {
                if (x < bx0) bx0 = x
                if (x + 1 > bx1) bx1 = x + 1
                if (y < by0) by0 = y
                if (y + 1 > by1) by1 = y + 1
                if (z < bz0) bz0 = z
                if (z + 1 > bz1) bz1 = z + 1
                if (x < sx0) sx0 = x
                if (x + 1 > sx1) sx1 = x + 1
                if (y < sy0) sy0 = y
                if (y + 1 > sy1) sy1 = y + 1
              }
            }
          }
          if (sAdded > 0 || sRemoved > 0) {
            changedSlices.push(z)
            perSliceDiffs.push({
              zIndex: z,
              addedVoxels: sAdded,
              removedVoxels: sRemoved,
              netDeltaVoxels: sAdded - sRemoved,
              voxelCountBefore: sBefore,
              voxelCountAfter: sAfter,
              changedBbox2d: [sx0, sx1, sy0, sy1],
            })
          }
        }

        const unchanged = added === 0 && removed === 0
        if (!unchanged) {
          changedSegmentCount += 1
          totalAdded += added
          totalRemoved += removed
        }

        const recomputedTo = buildCanonicalSegmentRecord({
          grid,
          segmentId: toSeg.segmentId,
          segmentNumber: toSeg.segmentNumber,
          label: toSeg.label,
          mask: toMask,
          asset: null,
        })

        entries.push({
          segmentId: toSeg.segmentId,
          segmentNumber: toSeg.segmentNumber,
          label: toSeg.label,
          unchanged,
          addedVoxels: added,
          removedVoxels: removed,
          netDeltaVoxels: added - removed,
          voxelCountBefore: vBefore,
          voxelCountAfter: vAfter,
          volumeBeforeMm3: Number((vBefore * VOXEL_VOL_MM3).toFixed(6)),
          volumeAfterMm3: Number((vAfter * VOXEL_VOL_MM3).toFixed(6)),
          volumeDeltaMm3: Number(((added - removed) * VOXEL_VOL_MM3).toFixed(6)),
          volumeDeltaMl: Number(
            (((added - removed) * VOXEL_VOL_MM3) / 1000).toFixed(6),
          ),
          changedSlices,
          changedBboxIjk: unchanged ? null : [bx0, bx1, by0, by1, bz0, bz1],
          beforeDigestSha256: fromSeg.logicalMaskSha256,
          afterDigestSha256: recomputedTo.logicalMaskSha256,
          beforeObjectDigestSha256: fromSeg.objectDigestSha256,
          afterObjectDigestSha256: recomputedTo.objectDigestSha256,
          perSliceDiffs,
        })
      }

      const netDelta = totalAdded - totalRemoved
      return {
        ok: true,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok",
          unchanged: changedSegmentCount === 0,
          totals: {
            changedSegmentCount,
            addedVoxels: totalAdded,
            removedVoxels: totalRemoved,
            netDeltaVoxels: netDelta,
            volumeDeltaMm3: Number((netDelta * VOXEL_VOL_MM3).toFixed(6)),
            volumeDeltaMl: Number(((netDelta * VOXEL_VOL_MM3) / 1000).toFixed(6)),
          },
          segments: entries,
          emittedPatches: [],
          recoveryDiagnostics: [],
        },
      }
    },
  }
}

function setupWorkspaceFixture() {
  const wsDir = makeTempDir("ms34-core-ws-")
  const store = WorkspaceStore.open({
    workspaceDir: wsDir,
    workspaceId: "ws-ms34-core",
  })
  openStores.push(store)

  store.createProject({ projectId: "proj-liver", name: "Liver CRLM Study" })
  store.createProject({ projectId: "proj-other", name: "Other Project" })

  const grid = makeGrid()
  const volBytes = new Uint8Array(TOTAL_VOXELS)
  store.putVolume({
    projectId: "proj-liver",
    artifactId: "vol-ref",
    name: "Reference CT",
    actorId: "importer",
    idempotencyKey: "seed-vol-1",
    grid,
    bytes: volBytes,
    mediaType: "application/octet-stream",
  })

  // Overlapping masks: Liver occupies x=2..13, y=2..13, z=1..2; Tumor_1 overlaps inside Liver at x=6..9, y=6..9, z=1
  const liverMask = buildMask(
    (x, y, z) => x >= 2 && x < 14 && y >= 2 && y < 14 && z >= 1 && z <= 2,
  )
  const tumorMask = buildMask(
    (x, y, z) => x >= 6 && x < 10 && y >= 6 && y < 10 && z === 1,
  )

  const liverPath = join(wsDir, "seed-liver.bin")
  const tumorPath = join(wsDir, "seed-tumor.bin")
  writeFileSync(liverPath, liverMask)
  writeFileSync(tumorPath, tumorMask)

  const liverAsset = store.promoteVerifiedStagedAssetToCas({
    stagedPath: liverPath,
    sha256: sha256Hex(liverMask),
    byteLength: liverMask.byteLength,
    mediaType: "application/octet-stream",
  })
  const tumorAsset = store.promoteVerifiedStagedAssetToCas({
    stagedPath: tumorPath,
    sha256: sha256Hex(tumorMask),
    byteLength: tumorMask.byteLength,
    mediaType: "application/octet-stream",
  })

  const liverRec = buildCanonicalSegmentRecord({
    grid,
    segmentId: "seg-1-liver",
    segmentNumber: 1,
    label: "Liver",
    mask: liverMask,
    asset: liverAsset,
  })
  const tumorRec = buildCanonicalSegmentRecord({
    grid,
    segmentId: "seg-2-tumor1",
    segmentNumber: 2,
    label: "Tumor_1",
    mask: tumorMask,
    asset: tumorAsset,
  })

  const { contentHash } = computeSegmentationContentHash({
    sourceFormat: "dicom-seg",
    targetVolume: { id: "vol-ref", revision: 1 },
    regularGrid: grid,
    sourceSeg: null,
    segmentCount: 2,
    segments: [liverRec, tumorRec],
    overlapSummary: [],
    contentDigestSha256: "0".repeat(64),
    segmentationLogicalDigestSha256: "0".repeat(64),
  })

  const segPayload = SegmentationPayloadSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    sourceFormat: "dicom-seg",
    targetVolume: { id: "vol-ref", revision: 1 },
    grid,
    regularGrid: grid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: null,
    segmentCount: 2,
    segments: [liverRec, tumorRec],
    overlapSummary: [
      {
        segmentIds: ["seg-1-liver", "seg-2-tumor1"],
        segmentNumbers: [1, 2],
        segmentLabels: ["Liver", "Tumor_1"],
        overlapVoxelCount: 16,
        overlapVolumeMm3: 32,
        overlapVolumeMl: 0.032,
        relation: "a_contains_b",
      },
    ],
    contentDigestSha256: contentHash,
    segmentationLogicalDigestSha256: contentHash,
  })

  store.putArtifact({
    projectId: "proj-liver",
    artifactId: "seg-crlm",
    kind: "segmentation",
    name: "CRLM Reference Segmentation",
    actorId: "importer",
    idempotencyKey: "seed-seg-1",
    operationName: "segmentation.import",
    bytes: liverMask,
    mediaType: "application/octet-stream",
    assetRole: "checkpoint-seg-1-liver",
    spatial: grid.spatial,
    sources: [{ id: "vol-ref", revision: 1 }],
    payload: segPayload as unknown as Record<string, unknown>,
  })

  const registry = registerDefaultCoreOperations(
    new OperationRegistry({
      resolveStore: () => store,
    }),
    {
      workerAdapter: createSyntheticWorkerAdapter(grid),
      checkpointPolicy: { autoTrigger: false },
    },
  )

  return { wsDir, store, grid, registry, liverAsset, tumorAsset, contentHash }
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
    } catch {
      // ignore close errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("MS-34 Core Store & Review Freeze Operations (REV-01.a)", () => {
  it("freezes an unmodified imported reference segmentation on first review (baseApproved=null, isEmptyDiff=true), enforces idempotency, and rejects post-freeze edits", async () => {
    const { store, registry, contentHash } = setupWorkspaceFixture()
    const alice = makePrincipal()

    // 1. Open draft from imported reference segmentation (approvedHead === null)
    const createRes = await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      idempotencyKey: "draft-ref-1",
      input: { base: { id: "seg-crlm", revision: 1 }, draftId: "draft-ref" },
    })
    expect(createRes.kind).toBe("sync")
    expect(store.getDraft("draft-ref")?.baseApproved).toBeNull()

    // 2. Validate unmodified candidate
    const valRes = await registry.execute({
      operationId: "review.validateCandidate",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      input: {
        candidate: { id: "seg-crlm", revision: 1 },
        draftId: "draft-ref",
      },
    })
    expect(valRes.kind).toBe("sync")
    const valOut = (
      valRes as Extract<typeof valRes, { kind: "sync" }>
    ).response.data as ReviewValidateCandidateOutput
    expect(valOut.passed).toBe(true)
    expect(valOut.contentHash).toBe(contentHash)
    expect(valOut.report.checks.map((c) => c.kind).sort()).toEqual([
      "asset-integrity",
      "bounds",
      "mask-digest",
      "overlap-consistency",
      "pending-jobs",
      "spatial-grid",
    ])
    expect(valOut.report.checks.every((c) => c.passed)).toBe(true)

    // 3. Submit unmodified reference segmentation directly for first review
    const submitRes = await registry.execute({
      operationId: "draft.submitReview",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      idempotencyKey: "submit-ref-1",
      input: {
        draftId: "draft-ref",
        expectedCandidate: { id: "seg-crlm", revision: 1 },
        validationId: valOut.validationId,
        expectedContentHash: valOut.contentHash,
        note: "Approve imported reference segmentation baseline",
      },
    })
    expect(submitRes.kind).toBe("sync")
    const subSync = submitRes as Extract<typeof submitRes, { kind: "sync" }>
    const subData = subSync.response.data as DraftSubmitReviewOutput
    expect(subSync.response.replayed).toBe(false)
    expect(subData.draft.status).toBe("submitted")
    expect(subData.review.status).toBe("pending")
    expect(subData.review.baseApproved).toBeNull()
    expect(subData.review.base).toEqual({ id: "seg-crlm", revision: 1 })
    expect(subData.review.candidate).toEqual({ id: "seg-crlm", revision: 1 })
    expect(subData.review.comparisonBaseline).toEqual({
      id: "seg-crlm",
      revision: 1,
    })
    expect(subData.review.contentHash).toBe(contentHash)
    expect(subData.review.validationId).toBe(valOut.validationId)
    expect(subData.review.submittedBy).toBe("annotator-alice")
    expect(subData.review.summary).toEqual({
      changedSegmentCount: 0,
      totalSegmentCount: 2,
      totalAddedVoxels: 0,
      totalRemovedVoxels: 0,
      netDeltaVoxels: 0,
      netVolumeDeltaMm3: 0,
      netVolumeDeltaMl: 0,
      changedSlices: [],
      isEmptyDiff: true,
    })
    expect(subData.review.perSegmentDiffs).toHaveLength(2)
    expect(subData.review.perSegmentDiffs.every((s) => s.unchanged)).toBe(true)
    expect(subData.events).toHaveLength(1)
    expect(subData.events[0].decision).toBe("submitted")
    expect(subData.events[0].actorId).toBe("annotator-alice")
    expect(subData.currentApprovedHead).toBeNull()
    expect(subData.isBaselineStale).toBe(false)

    // 4. Idempotent repeat returns exact same reviewId EVEN THOUGH draft is now "submitted"!
    const replayRes = await registry.execute({
      operationId: "draft.submitReview",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      idempotencyKey: "submit-ref-1",
      input: {
        draftId: "draft-ref",
        expectedCandidate: { id: "seg-crlm", revision: 1 },
        validationId: valOut.validationId,
        expectedContentHash: valOut.contentHash,
        note: "Approve imported reference segmentation baseline",
      },
    })
    const replaySync = replayRes as Extract<typeof replayRes, { kind: "sync" }>
    const replayData = replaySync.response.data as DraftSubmitReviewOutput
    expect(replaySync.response.replayed).toBe(true)
    expect(replayData.reviewId).toBe(subData.reviewId)

    // 5. Same idempotencyKey with different note -> IDEMPOTENCY_CONFLICT
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "submit-ref-1",
        input: {
          draftId: "draft-ref",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
          validationId: valOut.validationId,
          note: "Different note",
        },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    // 6. New idempotencyKey on already submitted draft -> DRAFT_NOT_OPEN
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "submit-ref-2",
        input: {
          draftId: "draft-ref",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
          validationId: valOut.validationId,
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "DRAFT_NOT_OPEN" },
    })

    // 7. Subsequent stroke on frozen draft MUST be rejected (DRAFT_NOT_OPEN)
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "stroke-after-freeze",
        input: {
          draftId: "draft-ref",
          expectedHead: { id: "seg-crlm", revision: 1 },
          segmentId: "seg-2-tumor1",
          operation: "paint",
          plane: "axial",
          sliceIndex: 2,
          pointsLPS: [[-42, -32, 14]],
          radiusMm: 1,
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "DRAFT_NOT_OPEN" },
    })

    // 8. review.inspect & review.list return exact frozen review
    const inspectRes = await registry.execute({
      operationId: "review.inspect",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      input: { reviewId: subData.reviewId },
    })
    const inspected = (
      inspectRes as Extract<typeof inspectRes, { kind: "sync" }>
    ).response.data as ReviewInspectOutput
    expect(inspected.review.reviewId).toBe(subData.reviewId)
    expect(inspected.review.summary.isEmptyDiff).toBe(true)
    expect(inspected.isBaselineStale).toBe(false)

    const listRes = await registry.execute({
      operationId: "review.list",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      input: { status: "pending" },
    })
    const listed = (
      listRes as Extract<typeof listRes, { kind: "sync" }>
    ).response.data as ReviewListOutput
    expect(listed.totalCount).toBe(1)
    expect(listed.items[0].reviewId).toBe(subData.reviewId)
  })

  it("handles partial edits preserving hidden overlapping segments, pure display invariance, and persistence across store reopen", async () => {
    const { wsDir, store, grid, registry } = setupWorkspaceFixture()
    const alice = makePrincipal()

    // Open a fresh draft for edits
    await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      idempotencyKey: "draft-edit-1",
      input: { base: { id: "seg-crlm", revision: 1 }, draftId: "draft-edit" },
    })

    // Pure display operation (hiding overlapping Liver layer via displayState) MUST NOT change contentHash!
    const valBeforeDisplay = (
      (await registry.execute({
        operationId: "review.validateCandidate",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { candidate: { id: "seg-crlm", revision: 1 } },
      })) as { response: { data: ReviewValidateCandidateOutput } }
    ).response.data

    const dispRes = (
      (await registry.execute({
        operationId: "segmentation.updateSegmentSemantics",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "hide-liver-display",
        input: {
          draftId: "draft-edit",
          expectedHead: { id: "seg-crlm", revision: 1 },
          segmentId: "seg-1-liver",
          displayState: { hiddenSegmentIds: ["seg-1-liver"] },
        },
      })) as { response: { data: UpdateSegmentSemanticsOutput } }
    ).response.data
    expect(dispRes.contentDigestSha256).toBe(valBeforeDisplay.contentHash)
    const valAfterDisplay = (
      (await registry.execute({
        operationId: "review.validateCandidate",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { candidate: dispRes.head, draftId: "draft-edit" },
      })) as { response: { data: ReviewValidateCandidateOutput } }
    ).response.data
    expect(valAfterDisplay.passed).toBe(true)
    expect(valAfterDisplay.contentHash).toBe(valBeforeDisplay.contentHash)

    // Paint partial edit on Tumor_1 on z=2 (while overlapping Liver remains untouched!)
    const strokeRes = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      idempotencyKey: "paint-tumor-z2",
      input: {
        draftId: "draft-edit",
        expectedHead: dispRes.head,
        segmentId: "seg-2-tumor1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 2,
        pointsLPS: [[-42, -32, 14]],
        radiusMm: 1,
      },
    })
    expect(strokeRes.kind).toBe("sync")
    const headRef = store.getDraft("draft-edit")!.head
    expect(headRef).toEqual({
      id: "seg-crlm",
      revision: dispRes.head.revision + 1,
    })

    // Validate & submit partial edit review
    const valEdit = (
      (await registry.execute({
        operationId: "review.validateCandidate",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { candidate: headRef, draftId: "draft-edit" },
      })) as { response: { data: ReviewValidateCandidateOutput } }
    ).response.data
    expect(valEdit.passed).toBe(true)
    expect(valEdit.contentHash).not.toBe(valBeforeDisplay.contentHash)

    const subEdit = (
      (await registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "submit-edit-1",
        input: {
          draftId: "draft-edit",
          expectedCandidate: headRef,
          validationId: valEdit.validationId,
          expectedContentHash: valEdit.contentHash,
          note: "Expanded Tumor_1 on slice z=2 while Liver hidden",
        },
      })) as { response: { data: DraftSubmitReviewOutput } }
    ).response.data

    expect(subEdit.draft.status).toBe("submitted")
    expect(subEdit.review.summary.isEmptyDiff).toBe(false)
    expect(subEdit.review.summary.changedSegmentCount).toBe(1)
    expect(subEdit.review.summary.totalSegmentCount).toBe(2)
    expect(subEdit.review.summary.totalAddedVoxels).toBe(9)
    expect(subEdit.review.summary.totalRemovedVoxels).toBe(0)
    expect(subEdit.review.summary.changedSlices).toEqual([2])

    // Hidden overlapping Liver MUST still be preserved in the frozen collection with 0-diff!
    const liverDiff = subEdit.review.perSegmentDiffs.find(
      (s) => s.segmentId === "seg-1-liver",
    )!
    const tumorDiff = subEdit.review.perSegmentDiffs.find(
      (s) => s.segmentId === "seg-2-tumor1",
    )!
    expect(liverDiff.unchanged).toBe(true)
    expect(liverDiff.addedVoxels).toBe(0)
    expect(liverDiff.removedVoxels).toBe(0)
    expect(liverDiff.voxelCountBefore).toBe(288)
    expect(liverDiff.voxelCountAfter).toBe(288)
    expect(liverDiff.perSliceDiffs).toEqual([])

    expect(tumorDiff.unchanged).toBe(false)
    expect(tumorDiff.addedVoxels).toBe(9)
    expect(tumorDiff.removedVoxels).toBe(0)
    expect(tumorDiff.voxelCountBefore).toBe(16)
    expect(tumorDiff.voxelCountAfter).toBe(25)
    expect(tumorDiff.perSliceDiffs).toEqual([
      {
        zIndex: 2,
        addedVoxels: 9,
        removedVoxels: 0,
        netDeltaVoxels: 9,
        voxelCountBefore: 0,
        voxelCountAfter: 9,
        changedBbox2d: [7, 10, 7, 10],
      },
    ])

    // Inspect with includeSliceBreakdown=false omits perSliceDiffs cleanly
    const compactInspect = (
      (await registry.execute({
        operationId: "review.inspect",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: {
          reviewId: subEdit.reviewId,
          includeSliceBreakdown: false,
        },
      })) as { response: { data: ReviewInspectOutput } }
    ).response.data
    expect(compactInspect.review.perSegmentDiffs[0].perSliceDiffs).toBeUndefined()
    expect(compactInspect.review.perSegmentDiffs[1].perSliceDiffs).toBeUndefined()

    // Close and reopen store -> frozen review, events, validation report, and draft status persist!
    store.close()
    const reopened = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms34-core",
    })
    openStores.push(reopened)
    const reopenedRegistry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => reopened }),
      { workerAdapter: createSyntheticWorkerAdapter(grid) },
    )
    const afterReopen = (
      (await reopenedRegistry.execute({
        operationId: "review.inspect",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { reviewId: subEdit.reviewId },
      })) as { response: { data: ReviewInspectOutput } }
    ).response.data
    expect(afterReopen.review.reviewId).toBe(subEdit.reviewId)
    expect(afterReopen.review.perSegmentDiffs).toEqual(
      subEdit.review.perSegmentDiffs,
    )
    expect(afterReopen.events).toHaveLength(1)
    expect(reopened.getDraft("draft-edit")?.status).toBe("submitted")
  })

  it("rejects missing/failed/mismatched validation, stale candidate, digest mismatch, and active pending jobs without freezing draft", async () => {
    const { store, registry, tumorAsset } = setupWorkspaceFixture()
    const alice = makePrincipal()

    await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      idempotencyKey: "draft-err-1",
      input: { base: { id: "seg-crlm", revision: 1 }, draftId: "draft-err" },
    })

    // 1. Missing validationId -> INVALID_ARGUMENT (VALIDATION_REQUIRED)
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "err-no-val",
        input: {
          draftId: "draft-err",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "VALIDATION_REQUIRED" },
    })
    expect(store.getDraft("draft-err")?.status).toBe("open")

    // 2. Unknown validationId -> RESOURCE_NOT_FOUND (VALIDATION_NOT_FOUND)
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "err-unknown-val",
        input: {
          draftId: "draft-err",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
          validationId: "val-does-not-exist",
        },
      }),
    ).rejects.toMatchObject({
      code: "RESOURCE_NOT_FOUND",
      details: { reason: "VALIDATION_NOT_FOUND" },
    })
    expect(store.getDraft("draft-err")?.status).toBe("open")

    // Validate r1 before advancing draft to r2
    const valR1 = (
      (await registry.execute({
        operationId: "review.validateCandidate",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: {
          candidate: { id: "seg-crlm", revision: 1 },
          draftId: "draft-err",
        },
      })) as { response: { data: ReviewValidateCandidateOutput } }
    ).response.data
    expect(valR1.passed).toBe(true)

    // Advance draft head to r2
    await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      idempotencyKey: "err-stroke-r2",
      input: {
        draftId: "draft-err",
        expectedHead: { id: "seg-crlm", revision: 1 },
        segmentId: "seg-2-tumor1",
        operation: "paint",
        plane: "axial",
        sliceIndex: 2,
        pointsLPS: [[-42, -32, 14]],
        radiusMm: 1,
      },
    })

    // 3. Stale expectedCandidate (r1 when head is r2) -> REVISION_CONFLICT (STALE_DRAFT_HEAD)
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "err-stale-cand",
        input: {
          draftId: "draft-err",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
          validationId: valR1.validationId,
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "STALE_DRAFT_HEAD" },
    })
    expect(store.getDraft("draft-err")?.status).toBe("open")

    // 4. Mismatched validationId (r1 validation used against r2 candidate) -> VALIDATION_MISMATCH
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "err-val-mismatch",
        input: {
          draftId: "draft-err",
          expectedCandidate: { id: "seg-crlm", revision: 2 },
          validationId: valR1.validationId,
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "VALIDATION_MISMATCH" },
    })
    expect(store.getDraft("draft-err")?.status).toBe("open")

    // 5. Digest mismatch -> REVISION_CONFLICT (DIGEST_MISMATCH)
    const valR2 = (
      (await registry.execute({
        operationId: "review.validateCandidate",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: {
          candidate: { id: "seg-crlm", revision: 2 },
          draftId: "draft-err",
        },
      })) as { response: { data: ReviewValidateCandidateOutput } }
    ).response.data
    expect(valR2.passed).toBe(true)

    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "err-digest-mismatch",
        input: {
          draftId: "draft-err",
          expectedCandidate: { id: "seg-crlm", revision: 2 },
          validationId: valR2.validationId,
          expectedContentHash: "f".repeat(64),
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "DIGEST_MISMATCH" },
    })
    expect(store.getDraft("draft-err")?.status).toBe("open")

    // 6. Active unconfirmed job on draft -> validateCandidate fails pending-jobs & submitReview rejects PENDING_OPERATIONS
    store.registerJob({
      jobId: "job-pending-ckpt",
      projectId: "proj-liver",
      operationName: "checkpoint.compact",
      status: "running",
      input: { draftId: "draft-err" },
    })

    const valWithJob = (
      (await registry.execute({
        operationId: "review.validateCandidate",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: {
          candidate: { id: "seg-crlm", revision: 2 },
          draftId: "draft-err",
        },
      })) as { response: { data: ReviewValidateCandidateOutput } }
    ).response.data
    expect(valWithJob.passed).toBe(false)
    expect(
      valWithJob.report.checks.find((c) => c.kind === "pending-jobs")?.passed,
    ).toBe(false)

    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "err-pending-job",
        input: {
          draftId: "draft-err",
          expectedCandidate: { id: "seg-crlm", revision: 2 },
          validationId: valR2.validationId,
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      retryable: true,
      details: {
        reason: "PENDING_OPERATIONS",
        activeJobIds: ["job-pending-ckpt"],
      },
    })
    expect(store.getDraft("draft-err")?.status).toBe("open")

    // Complete pending job, then test failed validationId rejection
    store.updateJobStatus("job-pending-ckpt", "succeeded")
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "err-failed-val",
        input: {
          draftId: "draft-err",
          expectedCandidate: { id: "seg-crlm", revision: 2 },
          validationId: valWithJob.validationId,
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "VALIDATION_FAILED" },
    })
    expect(store.getDraft("draft-err")?.status).toBe("open")

    // 7. Corrupted CAS file on disk -> validateCandidate catches asset-integrity failure!
    const tumorDiskPath = store.getAssetDiskPath(tumorAsset.assetId)!.diskPath
    const origBytes = readFileSync(tumorDiskPath)
    const tampered = Buffer.from(origBytes)
    tampered[0] ^= 0xff
    writeFileSync(tumorDiskPath, tampered)

    const valCorrupt = (
      (await registry.execute({
        operationId: "review.validateCandidate",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { candidate: { id: "seg-crlm", revision: 1 } },
      })) as { response: { data: ReviewValidateCandidateOutput } }
    ).response.data
    expect(valCorrupt.passed).toBe(false)
    expect(
      valCorrupt.report.checks.find((c) => c.kind === "asset-integrity")?.passed,
    ).toBe(false)
    // Restore original bytes so teardown is clean
    writeFileSync(tumorDiskPath, origBytes)
  })

  it("enforces D03 authorization (read-only, cross-project, and revoked allowedSegments) BEFORE idempotency replay", async () => {
    const { registry } = setupWorkspaceFixture()
    const alice = makePrincipal({
      allowedSegments: ["seg-1-liver", "seg-2-tumor1"],
    })
    const readOnlyPrincipal = makePrincipal({
      actorId: "reviewer-bob",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      ],
    })
    const otherProjPrincipal = makePrincipal({
      actorId: "other-user",
      allowedProjects: ["ws-ms34-core:proj-other"],
    })

    await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms34-core",
      projectId: "proj-liver",
      idempotencyKey: "auth-draft-1",
      input: { base: { id: "seg-crlm", revision: 1 }, draftId: "draft-auth" },
    })

    const valOut = (
      (await registry.execute({
        operationId: "review.validateCandidate",
        principal: readOnlyPrincipal,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { candidate: { id: "seg-crlm", revision: 1 } },
      })) as { response: { data: ReviewValidateCandidateOutput } }
    ).response.data
    expect(valOut.passed).toBe(true)

    // Read-only user CANNOT submitReview
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: readOnlyPrincipal,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "ro-submit",
        input: {
          draftId: "draft-auth",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
          validationId: valOut.validationId,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Cross-project submitReview rejected
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: otherProjPrincipal,
        workspaceId: "ws-ms34-core",
        projectId: "proj-other",
        idempotencyKey: "xproj-submit",
        input: {
          draftId: "draft-auth",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
          validationId: valOut.validationId,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Authorized submit succeeds
    const subOut = (
      (await registry.execute({
        operationId: "draft.submitReview",
        principal: alice,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "auth-submit-1",
        input: {
          draftId: "draft-auth",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
          validationId: valOut.validationId,
        },
      })) as { response: { data: DraftSubmitReviewOutput } }
    ).response.data

    // Read-only principal CAN inspect & list reviews in authorized project
    const roInspect = (
      (await registry.execute({
        operationId: "review.inspect",
        principal: readOnlyPrincipal,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { reviewId: subOut.reviewId },
      })) as { response: { data: ReviewInspectOutput } }
    ).response.data
    expect(roInspect.review.reviewId).toBe(subOut.reviewId)

    // Cross-project inspect & list isolation
    await expect(
      registry.execute({
        operationId: "review.inspect",
        principal: otherProjPrincipal,
        workspaceId: "ws-ms34-core",
        projectId: "proj-other",
        input: { reviewId: subOut.reviewId },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    const otherList = (
      (await registry.execute({
        operationId: "review.list",
        principal: otherProjPrincipal,
        workspaceId: "ws-ms34-core",
        projectId: "proj-other",
        input: {},
      })) as { response: { data: ReviewListOutput } }
    ).response.data
    expect(otherList.totalCount).toBe(0)

    // Revoked allowedSegments on SAME actorId + SAME idempotencyKey MUST reject 403 BEFORE idempotency replay!
    const aliceRevoked = makePrincipal({
      actorId: "annotator-alice",
      allowedSegments: ["seg-2-tumor1"], // seg-1-liver revoked!
    })
    await expect(
      registry.execute({
        operationId: "draft.submitReview",
        principal: aliceRevoked,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        idempotencyKey: "auth-submit-1",
        input: {
          draftId: "draft-auth",
          expectedCandidate: { id: "seg-crlm", revision: 1 },
          validationId: valOut.validationId,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: "seg-1-liver" },
    })

    // Revoked allowedSegments also blocks review.inspect and review.validateCandidate
    await expect(
      registry.execute({
        operationId: "review.inspect",
        principal: aliceRevoked,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { reviewId: subOut.reviewId },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: "seg-1-liver" },
    })

    await expect(
      registry.execute({
        operationId: "review.validateCandidate",
        principal: aliceRevoked,
        workspaceId: "ws-ms34-core",
        projectId: "proj-liver",
        input: { candidate: { id: "seg-crlm", revision: 1 } },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: "seg-1-liver" },
    })

    // Verify CoreStoreError instances don't leak local paths
    try {
      await registry.execute({
        operationId: "review.inspect",
        principal: otherProjPrincipal,
        workspaceId: "ws-ms34-core",
        projectId: "proj-other",
        input: { reviewId: subOut.reviewId },
      })
    } catch (err) {
      expect(err).toBeInstanceOf(CoreStoreError)
    }
  })
})
