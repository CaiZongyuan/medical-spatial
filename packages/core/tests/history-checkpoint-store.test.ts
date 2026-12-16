import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  type AuthPrincipal,
  type CheckpointCompactOutput,
  type CheckpointFaultMode,
  type DraftInspectOutput,
  type DraftRedoOutput,
  type DraftUndoOutput,
  type HistoryDiffOutput,
  type HistoryRestoreOutput,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationPayloadSchema,
  type WorkerAnnotationApplyStrokeData,
  type WorkerHistoryApplyPatchData,
  type WorkerHistoryCompactData,
  type WorkerHistoryDiffData,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  type AnnotationApplyStrokeWorkerRequest,
  type CheckpointPolicyOptions,
  type CoreOperationsWorkerAdapter,
  OperationRegistry,
  WorkspaceStore,
  computeCheckpointPatchBytesThreshold,
  registerDefaultCoreOperations,
} from "../src/index.js"
import { extractRevisionPatches } from "../src/history-operations.js"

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
    actorId: "researcher-alice",
    principalKind: "cli",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    allowedWorkspaces: ["ws-ms21-core"],
    allowedProjects: ["ws-ms21-core:proj-liver"],
    ...overrides,
  } as AuthPrincipal
}

function makeGrid(): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: "dicom-for:1.2.826.0.1.3680043.21",
      dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.21",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [16, 16, 4],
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

const NX = 16
const NY = 16
const NZ = 4
const TOTAL_VOXELS = NX * NY * NZ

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

function logicalDigestFromSlices(slices: string[]): string {
  return sha256Hex(
    JSON.stringify({ dimensionsXYZ: [NX, NY, NZ], sliceDigests: slices, version: 1 }),
  )
}

function objectDigest(segId: string, slices: string[]): string {
  return sha256Hex(JSON.stringify({ segId, slices, version: 1 }))
}

function maskStats(mask: Uint8Array, segId: string) {
  let count = 0
  let x0 = NX,
    x1 = 0,
    y0 = NY,
    y1 = 0,
    z0 = NZ,
    z1 = 0
  const nonEmptySlices: number[] = []
  const slices: string[] = []
  for (let z = 0; z < NZ; z += 1) {
    let sliceHas = false
    for (let y = 0; y < NY; y += 1) {
      for (let x = 0; x < NX; x += 1) {
        if (mask[(z * NY + y) * NX + x] !== 0) {
          count += 1
          sliceHas = true
          if (x < x0) x0 = x
          if (x + 1 > x1) x1 = x + 1
          if (y < y0) y0 = y
          if (y + 1 > y1) y1 = y + 1
          if (z < z0) z0 = z
          if (z + 1 > z1) z1 = z + 1
        }
      }
    }
    if (sliceHas) nonEmptySlices.push(z)
    slices.push(sliceDigest(mask, z))
  }
  const logical = logicalDigestFromSlices(slices)
  const obj = objectDigest(segId, slices)
  const bbox: [number, number, number, number, number, number] | null =
    count === 0 ? null : [x0, x1, y0, y1, z0, z1]
  return { count, bbox, nonEmptySlices, slices, logical, obj }
}

function buildCheckpointIndex(
  grid: RegularGrid,
  segNum: number,
  label: string,
  mask: Uint8Array,
  segId: string,
  payloadBytes: Uint8Array,
) {
  const st = maskStats(mask, segId)
  if (st.count === 0 || !st.bbox) {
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
      logicalMaskSha256: st.logical,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    }
  }
  const [x0, x1, y0, y1, z0, z1] = st.bbox
  const lx = x1 - x0
  const ly = y1 - y0
  const lz = z1 - z0
  const rowStride = Math.ceil(lx / 8)
  const sha = sha256Hex(payloadBytes)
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
    bboxXYZ: st.bbox,
    localDimsXYZ: [lx, ly, lz] as [number, number, number],
    rowStrideBytes: rowStride,
    voxelCount: st.count,
    logicalMaskSha256: st.logical,
    payloadByteLength: payloadBytes.byteLength,
    indexByteLength: 64,
    chunks: [
      {
        chunkIndex: 0,
        localZStart: 0,
        localZEnd: lz,
        globalZStart: z0,
        globalZEnd: z1,
        byteOffset: 0,
        compressedByteLength: payloadBytes.byteLength,
        uncompressedByteLength: lz * ly * rowStride,
        compressedSha256: sha,
        uncompressedSha256: sha,
      },
    ],
  }
}

/**
 * In-process deterministic binary mask worker adapter implementing real voxel XOR math,
 * checksum verification, corrupt-chunk detection + intact old-chain fallback, and delay/fault hooks.
 */
function makeInProcessHistoryWorkerAdapter(options?: {
  patchBytePadding?: number
}): {
  adapter: CoreOperationsWorkerAdapter
  compactionCalls: number[]
} {
  const compactionCalls: number[] = []
  let seq = 0

  function decodeMaskWithFallback(seg: {
    segmentId: string
    checkpointAssetId?: string | null
    checkpointIndex: { empty: boolean; chunks: Array<{ compressedSha256: string }> }
    checkpointPayloadPath: string | null
    logicalMaskSha256: string
    fallbackChains?: Array<{
      anchorRevision: number
      anchorCheckpointIndex: { empty: boolean; chunks: Array<{ compressedSha256: string }> }
      anchorCheckpointPayloadPath: string | null
      patches: Array<{
        bboxIjk: [number, number, number, number, number, number]
        patchPayloadPath: string
        patchSha256: string
      }>
    }>
  }): {
    mask: Uint8Array
    diagnostics: Array<{
      code: string
      reason: string
      message: string
      segmentId: string
      chunkIndex?: number
      corruptedAssetId?: string
      recoveredFromOldChain: boolean
      fallbackAnchorRevision: number | null
      occurredAt: string
    }>
  } {
    const decodeRaw = (
      ckptIndex: { empty: boolean; chunks: Array<{ compressedSha256: string }> },
      ckptPath: string | null,
    ): Uint8Array => {
      if (ckptIndex.empty) return new Uint8Array(TOTAL_VOXELS)
      if (!ckptPath || !existsSync(ckptPath)) {
        throw { code: "CORRUPT_ASSET", reason: "MISSING_CHECKPOINT", message: "Missing checkpoint file." }
      }
      const bytes = readFileSync(ckptPath)
      const expectedSha = ckptIndex.chunks[0]?.compressedSha256
      if (expectedSha && sha256Hex(bytes) !== expectedSha) {
        throw {
          code: "CORRUPT_ASSET",
          reason: "COMPRESSED_CHECKSUM_MISMATCH",
          message: "Chunk 0 compressed SHA-256 verification failed.",
          chunkIndex: 0,
        }
      }
      if (bytes.byteLength !== TOTAL_VOXELS) {
        throw {
          code: "CORRUPT_ASSET",
          reason: "TRUNCATED_PAYLOAD",
          message: "Checkpoint payload truncated.",
          chunkIndex: 0,
        }
      }
      return new Uint8Array(bytes)
    }

    try {
      const m = decodeRaw(seg.checkpointIndex, seg.checkpointPayloadPath)
      return { mask: m, diagnostics: [] }
    } catch (err) {
      const e = err as { code?: string; reason?: string; message?: string; chunkIndex?: number }
      if (e.code === "CORRUPT_ASSET" && seg.fallbackChains && seg.fallbackChains.length > 0) {
        for (const chain of seg.fallbackChains) {
          try {
            const m = decodeRaw(chain.anchorCheckpointIndex, chain.anchorCheckpointPayloadPath)
            for (const p of chain.patches) {
              const pBytes = readFileSync(p.patchPayloadPath)
              const xorArr = new Uint8Array(pBytes.subarray(0, TOTAL_VOXELS))
              for (let i = 0; i < TOTAL_VOXELS; i += 1) m[i] ^= xorArr[i]
            }
            const st = maskStats(m, seg.segmentId)
            if (st.logical === seg.logicalMaskSha256) {
              return {
                mask: m,
                diagnostics: [
                  {
                    code: "CORRUPT_ASSET",
                    reason: e.reason ?? "CORRUPT_CHECKPOINT",
                    message: e.message ?? "Corrupt checkpoint detected.",
                    segmentId: seg.segmentId,
                    ...(e.chunkIndex !== undefined ? { chunkIndex: e.chunkIndex } : {}),
                    ...(seg.checkpointAssetId ? { corruptedAssetId: seg.checkpointAssetId } : {}),
                    recoveredFromOldChain: true,
                    fallbackAnchorRevision: chain.anchorRevision,
                    occurredAt: new Date().toISOString(),
                  },
                ],
              }
            }
          } catch {
            continue
          }
        }
      }
      throw err
    }
  }

  function makePatchPayloadBytes(xorMask: Uint8Array): Buffer {
    const pad = options?.patchBytePadding ?? 0
    if (pad <= 0) return Buffer.from(xorMask)
    const out = Buffer.alloc(TOTAL_VOXELS + pad)
    out.set(xorMask, 0)
    return out
  }

  const adapter: CoreOperationsWorkerAdapter = {
    async executeProbeCompute() {
      return {
        ok: false,
        error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
      }
    },

    async executeAnnotationApplyStroke(req: AnnotationApplyStrokeWorkerRequest) {
      seq += 1
      const { regularGrid, targetSegment, otherSegments, stroke, outputDir } = req
      const beforeMask = targetSegment.checkpointIndex.empty
        ? new Uint8Array(TOTAL_VOXELS)
        : new Uint8Array(readFileSync(targetSegment.checkpointPayloadPath!))

      const afterMask = new Uint8Array(beforeMask)
      const pt = stroke.pointsLPS[0]
      const cx = Math.max(0, Math.min(NX - 1, Math.round(pt[0] - regularGrid.voxelToWorld[3])))
      const cy = Math.max(0, Math.min(NY - 1, Math.round(pt[1] - regularGrid.voxelToWorld[7])))
      const cz = stroke.sliceIndex
      const idx = (cz * NY + cy) * NX + cx
      afterMask[idx] = stroke.operation === "paint" ? 1 : 0

      const xorMask = new Uint8Array(TOTAL_VOXELS)
      let added = 0
      let removed = 0
      for (let i = 0; i < TOTAL_VOXELS; i += 1) {
        xorMask[i] = beforeMask[i] ^ afterMask[i]
        if (beforeMask[i] === 0 && afterMask[i] === 1) added += 1
        if (beforeMask[i] === 1 && afterMask[i] === 0) removed += 1
      }

      const beforeSt = maskStats(beforeMask, targetSegment.segmentId)
      const afterSt = maskStats(afterMask, targetSegment.segmentId)

      if (added === 0 && removed === 0) {
        const noop: WorkerAnnotationApplyStrokeData = {
          schemaVersion: SCHEMA_VERSION,
          status: "ok",
          changed: false,
          noChange: true,
          authoritativeAppliedOnce: true,
          clientPatchSuperseded: stroke.clientPatchSuperseded,
          addedVoxels: 0,
          removedVoxels: 0,
          netDeltaVoxels: 0,
          voxelCountBefore: beforeSt.count,
          voxelCountAfter: beforeSt.count,
          volumeMm3After: beforeSt.count * 2,
          volumeMlAfter: (beforeSt.count * 2) / 1000,
          patchBboxIjk: null,
          beforeDigestSha256: beforeSt.logical,
          afterDigestSha256: beforeSt.logical,
          beforeObjectDigestSha256: beforeSt.obj,
          afterObjectDigestSha256: beforeSt.obj,
          changedSlices: [],
          recomputedSlices: [],
          encoding: "rle-xor",
          patchByteLength: 0,
          rleXorByteLength: 0,
          bitmapXorByteLength: 0,
          stagedPatchFileName: null,
          patchFileSha256: null,
          updatedSegment: {
            bboxIjk: beforeSt.bbox,
            nonEmptySlices: beforeSt.nonEmptySlices,
            nonEmptySliceCount: beforeSt.nonEmptySlices.length,
            sliceDigestsSha256: beforeSt.slices,
            logicalMaskSha256: beforeSt.logical,
            objectDigestSha256: beforeSt.obj,
            checkpointIndex: targetSegment.checkpointIndex,
            stagedCheckpointFileName: null,
            checkpointFileSha256: null,
            checkpointFileByteLength: 0,
          },
          overlapSummary: [...req.existingOverlapSummary],
          contentDigestSha256: sha256Hex(
            JSON.stringify([
              beforeSt.obj,
              ...otherSegments.map((s) => s.objectDigestSha256),
            ]),
          ),
          segmentationLogicalDigestSha256: sha256Hex(
            JSON.stringify([
              beforeSt.logical,
              ...otherSegments.map((s) => s.logicalMaskSha256),
            ]),
          ),
        }
        return { ok: true, result: noop }
      }

      const patchBytes = makePatchPayloadBytes(xorMask)
      const patchFileName = `patch_${seq}.xor.bin`
      writeFileSync(resolve(outputDir, patchFileName), patchBytes)

      const ckptFileName = afterSt.count > 0 ? `ckpt_${seq}.d05.bin` : null
      const ckptBytes = afterSt.count > 0 ? Buffer.from(afterMask) : Buffer.alloc(0)
      if (ckptFileName) {
        writeFileSync(resolve(outputDir, ckptFileName), ckptBytes)
      }
      const ckptIndex = buildCheckpointIndex(
        regularGrid,
        targetSegment.segmentNumber,
        targetSegment.label,
        afterMask,
        targetSegment.segmentId,
        ckptBytes,
      )

      const allSegDigests = [
        { num: targetSegment.segmentNumber, obj: afterSt.obj, logical: afterSt.logical },
        ...otherSegments.map((s) => ({
          num: s.segmentNumber,
          obj: s.objectDigestSha256,
          logical: s.logicalMaskSha256,
        })),
      ].sort((a, b) => a.num - b.num)

      const result: WorkerAnnotationApplyStrokeData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        changed: true,
        noChange: false,
        authoritativeAppliedOnce: true,
        clientPatchSuperseded: stroke.clientPatchSuperseded,
        addedVoxels: added,
        removedVoxels: removed,
        netDeltaVoxels: added - removed,
        voxelCountBefore: beforeSt.count,
        voxelCountAfter: afterSt.count,
        volumeMm3After: afterSt.count * 2,
        volumeMlAfter: (afterSt.count * 2) / 1000,
        patchBboxIjk: [cx, cx + 1, cy, cy + 1, cz, cz + 1],
        beforeDigestSha256: beforeSt.logical,
        afterDigestSha256: afterSt.logical,
        beforeObjectDigestSha256: beforeSt.obj,
        afterObjectDigestSha256: afterSt.obj,
        changedSlices: [cz],
        recomputedSlices: [cz],
        encoding: "rle-xor",
        patchByteLength: patchBytes.byteLength,
        rleXorByteLength: patchBytes.byteLength,
        bitmapXorByteLength: patchBytes.byteLength + 16,
        stagedPatchFileName: patchFileName,
        patchFileSha256: sha256Hex(patchBytes),
        updatedSegment: {
          bboxIjk: afterSt.bbox,
          nonEmptySlices: afterSt.nonEmptySlices,
          nonEmptySliceCount: afterSt.nonEmptySlices.length,
          sliceDigestsSha256: afterSt.slices,
          logicalMaskSha256: afterSt.logical,
          objectDigestSha256: afterSt.obj,
          checkpointIndex: ckptIndex,
          stagedCheckpointFileName: ckptFileName,
          checkpointFileSha256: ckptFileName ? sha256Hex(ckptBytes) : null,
          checkpointFileByteLength: ckptBytes.byteLength,
        },
        overlapSummary: [...req.existingOverlapSummary],
        contentDigestSha256: sha256Hex(
          JSON.stringify(allSegDigests.map((d) => d.obj)),
        ),
        segmentationLogicalDigestSha256: sha256Hex(
          JSON.stringify(allSegDigests.map((d) => d.logical)),
        ),
      }
      return { ok: true, result }
    },

    async executeHistoryApplyPatch(req) {
      seq += 1
      const diagnostics: WorkerHistoryApplyPatchData["recoveryDiagnostics"] = []
      const updatedSegments: WorkerHistoryApplyPatchData["updatedSegments"] = []
      const finalObjs: string[] = []
      const finalLogicals: string[] = []
      const patchBySeg = new Map(req.patches.map((p) => [p.segmentId, p]))

      for (const seg of req.segments) {
        let decoded
        try {
          decoded = decodeMaskWithFallback(seg)
        } catch (err) {
          const e = err as { code?: string; reason?: string; message?: string; chunkIndex?: number }
          return {
            ok: false,
            error: {
              code: (e.code as "CORRUPT_ASSET") ?? "CORRUPT_ASSET",
              message: e.message ?? "Corrupt checkpoint asset.",
              details: { reason: e.reason, chunkIndex: e.chunkIndex },
              retryable: false,
            },
          }
        }
        diagnostics.push(...decoded.diagnostics)
        const patchSpec = patchBySeg.get(seg.segmentId)
        if (!patchSpec) {
          finalObjs.push(seg.objectDigestSha256)
          finalLogicals.push(seg.logicalMaskSha256)
          continue
        }

        const beforeSt = maskStats(decoded.mask, seg.segmentId)
        if (beforeSt.logical !== patchSpec.expectedBeforeDigestSha256) {
          return {
            ok: false,
            error: {
              code: "REVISION_CONFLICT",
              message: "Pre-value verification failed.",
              details: { reason: "PRE_VALUE_DIGEST_MISMATCH" },
              retryable: false,
            },
          }
        }

        const pBytes = readFileSync(patchSpec.patchPayloadPath)
        const xorArr = new Uint8Array(pBytes.subarray(0, TOTAL_VOXELS))
        const afterMask = new Uint8Array(TOTAL_VOXELS)
        let added = 0
        let removed = 0
        const changedSlices = new Set<number>()
        for (let i = 0; i < TOTAL_VOXELS; i += 1) {
          afterMask[i] = decoded.mask[i] ^ xorArr[i]
          if (decoded.mask[i] === 0 && afterMask[i] === 1) {
            added += 1
            changedSlices.add(Math.floor(i / (NX * NY)))
          }
          if (decoded.mask[i] === 1 && afterMask[i] === 0) {
            removed += 1
            changedSlices.add(Math.floor(i / (NX * NY)))
          }
        }

        const afterSt = maskStats(afterMask, seg.segmentId)
        if (afterSt.logical !== patchSpec.expectedAfterDigestSha256) {
          return {
            ok: false,
            error: {
              code: "CORRUPT_ASSET",
              message: "Post-value digest verification failed.",
              details: { reason: "POST_VALUE_DIGEST_MISMATCH" },
              retryable: false,
            },
          }
        }

        const ckptFileName = afterSt.count > 0 ? `hist_ckpt_${seq}_${seg.segmentNumber}.d05.bin` : null
        const ckptBytes = afterSt.count > 0 ? Buffer.from(afterMask) : Buffer.alloc(0)
        if (ckptFileName) {
          writeFileSync(resolve(req.outputDir, ckptFileName), ckptBytes)
        }
        const ckptIndex = buildCheckpointIndex(
          req.regularGrid,
          seg.segmentNumber,
          seg.label,
          afterMask,
          seg.segmentId,
          ckptBytes,
        )
        const sortedChanged = [...changedSlices].sort((a, b) => a - b)

        updatedSegments.push({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          voxelCountBefore: beforeSt.count,
          voxelCountAfter: afterSt.count,
          addedVoxels: added,
          removedVoxels: removed,
          netDeltaVoxels: added - removed,
          volumeMm3After: afterSt.count * 2,
          volumeMlAfter: (afterSt.count * 2) / 1000,
          patchBboxIjk: patchSpec.bboxIjk,
          beforeDigestSha256: beforeSt.logical,
          afterDigestSha256: afterSt.logical,
          beforeObjectDigestSha256: beforeSt.obj,
          afterObjectDigestSha256: afterSt.obj,
          changedSlices: sortedChanged,
          recomputedSlices: sortedChanged,
          bboxIjk: afterSt.bbox,
          nonEmptySlices: afterSt.nonEmptySlices,
          nonEmptySliceCount: afterSt.nonEmptySlices.length,
          sliceDigestsSha256: afterSt.slices,
          logicalMaskSha256: afterSt.logical,
          objectDigestSha256: afterSt.obj,
          checkpointIndex: ckptIndex,
          stagedCheckpointFileName: ckptFileName,
          checkpointFileSha256: ckptFileName ? sha256Hex(ckptBytes) : null,
          checkpointFileByteLength: ckptBytes.byteLength,
        })
        finalObjs.push(afterSt.obj)
        finalLogicals.push(afterSt.logical)
      }

      const result: WorkerHistoryApplyPatchData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        preValueVerified: true,
        replayDurationMs: 1.5,
        updatedSegments,
        overlapSummary: [...req.existingOverlapSummary],
        contentDigestSha256: sha256Hex(JSON.stringify(finalObjs)),
        segmentationLogicalDigestSha256: sha256Hex(JSON.stringify(finalLogicals)),
        recoveryDiagnostics: diagnostics,
      }
      return { ok: true, result }
    },

    async executeHistoryDiff(req) {
      seq += 1
      const diagnostics: WorkerHistoryDiffData["recoveryDiagnostics"] = []
      const segments: WorkerHistoryDiffData["segments"] = []
      const emittedPatches: WorkerHistoryDiffData["emittedPatches"] = []
      const toObjs: string[] = []
      const toLogicals: string[] = []
      let totalAdded = 0
      let totalRemoved = 0
      let changedCount = 0

      for (const toSeg of req.toSegments) {
        if (req.segmentIds && !req.segmentIds.includes(toSeg.segmentId)) {
          continue
        }
        const fromSeg = req.fromSegments.find((s) => s.segmentId === toSeg.segmentId)!
        const decFrom = decodeMaskWithFallback(fromSeg)
        const decTo = decodeMaskWithFallback(toSeg)
        diagnostics.push(...decFrom.diagnostics, ...decTo.diagnostics)

        const xorMask = new Uint8Array(TOTAL_VOXELS)
        let added = 0
        let removed = 0
        const changedSlices = new Set<number>()
        let bx0 = NX,
          bx1 = 0,
          by0 = NY,
          by1 = 0,
          bz0 = NZ,
          bz1 = 0
        for (let z = 0; z < NZ; z += 1) {
          for (let y = 0; y < NY; y += 1) {
            for (let x = 0; x < NX; x += 1) {
              const idx = (z * NY + y) * NX + x
              const xval = decFrom.mask[idx] ^ decTo.mask[idx]
              xorMask[idx] = xval
              if (xval) {
                changedSlices.add(z)
                if (x < bx0) bx0 = x
                if (x + 1 > bx1) bx1 = x + 1
                if (y < by0) by0 = y
                if (y + 1 > by1) by1 = y + 1
                if (z < bz0) bz0 = z
                if (z + 1 > bz1) bz1 = z + 1
                if (decFrom.mask[idx] === 0) added += 1
                else removed += 1
              }
            }
          }
        }

        const fromSt = maskStats(decFrom.mask, fromSeg.segmentId)
        const toSt = maskStats(decTo.mask, toSeg.segmentId)
        const unchanged = added === 0 && removed === 0
        const changedBbox: [number, number, number, number, number, number] | null =
          unchanged ? null : [bx0, bx1, by0, by1, bz0, bz1]
        const sortedSlices = [...changedSlices].sort((a, b) => a - b)

        if (!unchanged) {
          changedCount += 1
          totalAdded += added
          totalRemoved += removed
        }

        segments.push({
          segmentId: toSeg.segmentId,
          segmentNumber: toSeg.segmentNumber,
          label: toSeg.label,
          unchanged,
          addedVoxels: added,
          removedVoxels: removed,
          netDeltaVoxels: added - removed,
          voxelCountBefore: fromSt.count,
          voxelCountAfter: toSt.count,
          volumeBeforeMm3: fromSt.count * 2,
          volumeAfterMm3: toSt.count * 2,
          volumeDeltaMm3: (added - removed) * 2,
          volumeDeltaMl: ((added - removed) * 2) / 1000,
          changedSlices: sortedSlices,
          changedBboxIjk: changedBbox,
          beforeDigestSha256: fromSt.logical,
          afterDigestSha256: toSt.logical,
          beforeObjectDigestSha256: fromSt.obj,
          afterObjectDigestSha256: toSt.obj,
        })
        toObjs.push(toSt.obj)
        toLogicals.push(toSt.logical)

        if (req.emitPatches && req.outputDir && !unchanged && changedBbox) {
          const patchBytes = makePatchPayloadBytes(xorMask)
          const patchFileName = `restore_patch_${seq}_${toSeg.segmentNumber}.xor.bin`
          writeFileSync(resolve(req.outputDir, patchFileName), patchBytes)

          const ckptFileName =
            toSt.count > 0 ? `restore_ckpt_${seq}_${toSeg.segmentNumber}.d05.bin` : null
          const ckptBytes = toSt.count > 0 ? Buffer.from(decTo.mask) : Buffer.alloc(0)
          if (ckptFileName) {
            writeFileSync(resolve(req.outputDir, ckptFileName), ckptBytes)
          }
          const ckptIndex = buildCheckpointIndex(
            req.regularGrid,
            toSeg.segmentNumber,
            toSeg.label,
            decTo.mask,
            toSeg.segmentId,
            ckptBytes,
          )
          emittedPatches.push({
            segmentId: toSeg.segmentId,
            segmentNumber: toSeg.segmentNumber,
            patchBboxIjk: changedBbox,
            encoding: "rle-xor",
            patchByteLength: patchBytes.byteLength,
            rleXorByteLength: patchBytes.byteLength,
            bitmapXorByteLength: patchBytes.byteLength + 16,
            stagedPatchFileName: patchFileName,
            patchFileSha256: sha256Hex(patchBytes),
            updatedSegment: {
              segmentId: toSeg.segmentId,
              segmentNumber: toSeg.segmentNumber,
              voxelCountBefore: fromSt.count,
              voxelCountAfter: toSt.count,
              addedVoxels: added,
              removedVoxels: removed,
              netDeltaVoxels: added - removed,
              volumeMm3After: toSt.count * 2,
              volumeMlAfter: (toSt.count * 2) / 1000,
              patchBboxIjk: changedBbox,
              beforeDigestSha256: fromSt.logical,
              afterDigestSha256: toSt.logical,
              beforeObjectDigestSha256: fromSt.obj,
              afterObjectDigestSha256: toSt.obj,
              changedSlices: sortedSlices,
              recomputedSlices: sortedSlices,
              bboxIjk: toSt.bbox,
              nonEmptySlices: toSt.nonEmptySlices,
              nonEmptySliceCount: toSt.nonEmptySlices.length,
              sliceDigestsSha256: toSt.slices,
              logicalMaskSha256: toSt.logical,
              objectDigestSha256: toSt.obj,
              checkpointIndex: ckptIndex,
              stagedCheckpointFileName: ckptFileName,
              checkpointFileSha256: ckptFileName ? sha256Hex(ckptBytes) : null,
              checkpointFileByteLength: ckptBytes.byteLength,
            },
          })
        }
      }

      const net = totalAdded - totalRemoved
      const result: WorkerHistoryDiffData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        unchanged: changedCount === 0,
        totals: {
          changedSegmentCount: changedCount,
          addedVoxels: totalAdded,
          removedVoxels: totalRemoved,
          netDeltaVoxels: net,
          volumeDeltaMm3: net * 2,
          volumeDeltaMl: (net * 2) / 1000,
        },
        segments,
        emittedPatches,
        ...(req.emitPatches
          ? {
              contentDigestSha256: sha256Hex(JSON.stringify(toObjs)),
              segmentationLogicalDigestSha256: sha256Hex(JSON.stringify(toLogicals)),
            }
          : {}),
        recoveryDiagnostics: diagnostics,
      }
      return { ok: true, result }
    },

    async executeHistoryCompactCheckpoint(req, callOpts) {
      compactionCalls.push(req.targetRevision)
      callOpts?.onProgress?.({
        schemaVersion: SCHEMA_VERSION,
        id: "compact",
        type: "progress",
        progress: 10,
        phase: "replaying",
        message: "Replaying patch chain",
      })

      if (req.delayMs && req.delayMs > 0) {
        await new Promise((r) => setTimeout(r, req.delayMs))
      }

      if (req.faultMode === "interrupt") {
        return {
          ok: false,
          error: {
            code: "WORKER_FAILED",
            message: "Checkpoint compaction write interrupted mid-flight; intact old chain preserved.",
            details: { reason: "CHECKPOINT_WRITE_INTERRUPTED", intactOldChainPreserved: true },
            retryable: true,
          },
        }
      }
      if (req.faultMode === "corrupt-chunk") {
        return {
          ok: false,
          error: {
            code: "CORRUPT_ASSET",
            message: "Compacted checkpoint chunk 0 failed SHA-256 verification.",
            details: {
              reason: "COMPRESSED_CHECKSUM_MISMATCH",
              chunkIndex: 0,
              intactOldChainPreserved: true,
            },
            retryable: false,
          },
        }
      }

      const segmentsOut: WorkerHistoryCompactData["segments"] = []
      const objs: string[] = []
      const logicals: string[] = []
      let totalPatches = 0
      let totalPatchBytes = 0
      let totalNewBytes = 0

      for (const task of req.segments) {
        const decAnchor = decodeMaskWithFallback({
          ...task.anchorSegment,
          fallbackChains: task.fallbackChains,
        })
        const mask = new Uint8Array(decAnchor.mask)
        let segPatchBytes = 0
        for (const p of task.patches) {
          const pBytes = readFileSync(p.patchPayloadPath)
          segPatchBytes += pBytes.byteLength
          const xorArr = new Uint8Array(pBytes.subarray(0, TOTAL_VOXELS))
          for (let i = 0; i < TOTAL_VOXELS; i += 1) mask[i] ^= xorArr[i]
        }

        const st = maskStats(mask, task.expectedTargetSegment.segmentId)
        if (st.logical !== task.expectedTargetSegment.logicalMaskSha256) {
          return {
            ok: false,
            error: {
              code: "CORRUPT_ASSET",
              message: "Replayed checkpoint digest mismatch.",
              details: { reason: "COMPACTION_LOGICAL_DIGEST_MISMATCH" },
              retryable: false,
            },
          }
        }

        const ckptFileName =
          st.count > 0 ? `compacted_seg_${task.expectedTargetSegment.segmentNumber}.d05.bin` : null
        const ckptBytes = st.count > 0 ? Buffer.from(mask) : Buffer.alloc(0)
        if (ckptFileName) {
          writeFileSync(resolve(req.outputDir, ckptFileName), ckptBytes)
        }
        const ckptIndex = buildCheckpointIndex(
          req.regularGrid,
          task.expectedTargetSegment.segmentNumber,
          task.expectedTargetSegment.label,
          mask,
          task.expectedTargetSegment.segmentId,
          ckptBytes,
        )

        totalPatches += task.patches.length
        totalPatchBytes += segPatchBytes
        totalNewBytes += ckptBytes.byteLength
        objs.push(st.obj)
        logicals.push(st.logical)

        segmentsOut.push({
          segmentId: task.expectedTargetSegment.segmentId,
          segmentNumber: task.expectedTargetSegment.segmentNumber,
          label: task.expectedTargetSegment.label,
          patchesReplayed: task.patches.length,
          patchBytesReplayed: segPatchBytes,
          replayDurationMs: 2.0,
          encodeDurationMs: 1.0,
          voxelCount: st.count,
          bboxIjk: st.bbox,
          sliceDigestsSha256: st.slices,
          logicalMaskSha256: st.logical,
          objectDigestSha256: st.obj,
          sliceDigestsVerified: true,
          recoveredFromOldChain: decAnchor.diagnostics.length > 0,
          checkpointIndex: ckptIndex,
          stagedCheckpointFileName: ckptFileName,
          checkpointFileSha256: ckptFileName ? sha256Hex(ckptBytes) : null,
          checkpointFileByteLength: ckptBytes.byteLength,
        })
      }

      const data: WorkerHistoryCompactData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        totalPatchesReplayed: totalPatches,
        totalPatchBytesReplayed: totalPatchBytes,
        replayDurationMs: 2.0,
        encodeDurationMs: 1.0,
        newCheckpointBytes: totalNewBytes,
        contentDigestSha256: sha256Hex(JSON.stringify(objs)),
        segmentationLogicalDigestSha256: sha256Hex(JSON.stringify(logicals)),
        segments: segmentsOut,
        recoveryDiagnostics: [],
      }
      return { ok: true, result: data }
    },
  }

  return { adapter, compactionCalls }
}

function seedSegmentation(store: WorkspaceStore, projectId: string) {
  const grid = makeGrid()
  const volBytes = new Uint8Array(TOTAL_VOXELS)
  const volRes = store.putVolume({
    projectId,
    artifactId: `vol-${projectId}-1`,
    name: "MS21 CT",
    actorId: "seed",
    idempotencyKey: `seed-vol-${projectId}`,
    grid,
    bytes: volBytes,
  })

  const emptyMask = new Uint8Array(TOTAL_VOXELS)
  const seg1St = maskStats(emptyMask, "seg-1-liver")
  const seg2St = maskStats(emptyMask, "seg-2-tumor")
  const rawSegBytes = Buffer.from("synthetic-seg-ms21")
  const rawSegSha = sha256Hex(rawSegBytes)

  const segPayload = SegmentationPayloadSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    sourceFormat: "dicom-seg",
    targetVolume: { id: volRes.revision.id, revision: volRes.revision.revision },
    grid,
    regularGrid: grid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: {
      sopInstanceUid: "1.2.3.4.5.seg21",
      seriesInstanceUid: "1.2.3.4.seg21",
      studyInstanceUid: "1.2.3.study21",
      frameOfReferenceUid: "1.2.826.0.1.3680043.21",
      transferSyntaxUid: "1.2.840.10008.1.2.1",
      segmentationType: "BINARY",
      frameCount: 0,
      sourceFileName: "ref.dcm",
      sourceSha256: rawSegSha,
      sourceByteLength: rawSegBytes.byteLength,
      rawAsset: {
        assetId: `asset-${rawSegSha}`,
        sha256: rawSegSha,
        mediaType: "application/dicom",
        byteLength: rawSegBytes.byteLength,
      },
    },
    segmentCount: 2,
    segments: [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        voxelCount: 0,
        volumeMm3: 0,
        volumeMl: 0,
        bboxIjk: null,
        nonEmptySlices: [],
        nonEmptySliceCount: 0,
        referencedFrameCount: 0,
        zeroFilledSliceCount: NZ,
        sliceDigestsSha256: seg1St.slices,
        logicalMaskSha256: seg1St.logical,
        objectDigestSha256: seg1St.obj,
        checkpointAssetId: null,
        checkpointAsset: null,
        checkpointIndex: buildCheckpointIndex(grid, 1, "Liver", emptyMask, "seg-1-liver", Buffer.alloc(0)),
        sourceFrameCount: 0,
        sourceSopReferences: [],
      },
      {
        segmentId: "seg-2-tumor",
        segmentNumber: 2,
        label: "Tumor_1",
        voxelCount: 0,
        volumeMm3: 0,
        volumeMl: 0,
        bboxIjk: null,
        nonEmptySlices: [],
        nonEmptySliceCount: 0,
        referencedFrameCount: 0,
        zeroFilledSliceCount: NZ,
        sliceDigestsSha256: seg2St.slices,
        logicalMaskSha256: seg2St.logical,
        objectDigestSha256: seg2St.obj,
        checkpointAssetId: null,
        checkpointAsset: null,
        checkpointIndex: buildCheckpointIndex(grid, 2, "Tumor_1", emptyMask, "seg-2-tumor", Buffer.alloc(0)),
        sourceFrameCount: 0,
        sourceSopReferences: [],
      },
    ],
    overlapSummary: [
      {
        segmentIds: ["seg-1-liver", "seg-2-tumor"],
        segmentNumbers: [1, 2],
        segmentLabels: ["Liver", "Tumor_1"],
        overlapVoxelCount: 0,
        overlapVolumeMm3: 0,
        overlapVolumeMl: 0,
        relation: "disjoint",
      },
    ],
    contentDigestSha256: sha256Hex(JSON.stringify([seg1St.obj, seg2St.obj])),
    segmentationLogicalDigestSha256: sha256Hex(
      JSON.stringify([seg1St.logical, seg2St.logical]),
    ),
  })

  const segPut = store.putArtifact({
    projectId,
    artifactId: `seg-${projectId}-1`,
    kind: "segmentation",
    name: "Reference SEG",
    actorId: "seed",
    idempotencyKey: `seed-seg-${projectId}`,
    operationName: "segmentation.import",
    bytes: rawSegBytes,
    mediaType: "application/dicom",
    assetRole: "source-seg",
    sources: [{ id: volRes.revision.id, revision: volRes.revision.revision }],
    spatial: grid.spatial,
    payload: segPayload as Record<string, unknown>,
  })

  return {
    segRef: { id: segPut.revision.id, revision: segPut.revision.revision },
    grid,
  }
}

async function waitForJobTerminal(
  store: WorkspaceStore,
  jobId: string,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = store.getJob(jobId)
    if (
      job &&
      (job.status === "succeeded" ||
        job.status === "failed" ||
        job.status === "cancelled")
    ) {
      return job
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for job ${jobId}`)
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-21 Core History, Auditable Undo/Redo, Restore & Checkpoint Compaction", () => {
  function setupCore(options?: {
    checkpointPolicy?: CheckpointPolicyOptions
    patchBytePadding?: number
  }) {
    const wsDir = makeTempDir("ms21-core-ws-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms21-core",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-liver", name: "Liver Study" })
    store.createProject({ projectId: "proj-other", name: "Other Study" })
    const seeded = seedSegmentation(store, "proj-liver")
    const otherSeeded = seedSegmentation(store, "proj-other")
    const worker = makeInProcessHistoryWorkerAdapter({
      patchBytePadding: options?.patchBytePadding,
    })

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        workerAdapter: worker.adapter,
        checkpointPolicy: options?.checkpointPolicy,
      },
    )

    const alice = makePrincipal({ actorId: "researcher-alice" })
    const readOnly = makePrincipal({
      actorId: "viewer-readonly",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      ],
    })

    return {
      wsDir,
      store,
      registry,
      alice,
      readOnly,
      segRef: seeded.segRef,
      otherSegRef: otherSeeded.segRef,
      grid: seeded.grid,
      worker,
    }
  }

  it("performs auditable undo/redo creating new child revisions, invalidates redo on new branch edit, computes history.diff, and restores with restoredFrom + no-change detection", async () => {
    const { store, registry, alice, segRef } = setupCore({
      checkpointPolicy: { autoTrigger: false },
    })

    // Create draft from seg@1
    const created = await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "d-create",
      input: { base: segRef },
    })
    const draftId = (
      created.kind === "sync"
        ? (created.response.data as { draft: { draftId: string } }).draft.draftId
        : ""
    )

    // Stroke 1 -> r2 at voxel (4, 4, 1)
    const s1 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "s1",
      input: {
        draftId,
        expectedHead: segRef,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 1,
        pointsLPS: [[-46, -36, 12]],
        radiusMm: 0.4,
      },
    })
    const r2 = (s1.kind === "sync" ? (s1.response.data as { head: { id: string; revision: number } }).head : segRef)
    expect(r2.revision).toBe(2)

    // Stroke 2 -> r3 at voxel (8, 8, 2)
    const s2 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "s2",
      input: {
        draftId,
        expectedHead: r2,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 2,
        pointsLPS: [[-42, -32, 14]],
        radiusMm: 0.4,
      },
    })
    const r3 = (s2.kind === "sync" ? (s2.response.data as { head: { id: string; revision: number } }).head : segRef)
    expect(r3.revision).toBe(3)
    const r1Digest = (store.getRevision(segRef)!.payload as { contentDigestSha256: string }).contentDigestSha256
    const r2Digest = (store.getRevision(r2)!.payload as { contentDigestSha256: string }).contentDigestSha256
    const r3Digest = (store.getRevision(r3)!.payload as { contentDigestSha256: string }).contentDigestSha256

    // Undo 1 (r3 -> r4): NEW auditable child revision, reverts r3, logical content matches r2!
    const u1 = await registry.execute({
      operationId: "draft.undo",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "undo-1",
      input: { draftId, expectedHead: r3 },
    })
    const u1Data = (u1.kind === "sync" ? u1.response.data : null) as DraftUndoOutput
    expect(u1Data.changed).toBe(true)
    expect(u1Data.noChange).toBe(false)
    expect(u1Data.preValueVerified).toBe(true)
    expect(u1Data.head.revision).toBe(4)
    expect(u1Data.revertedRevision).toEqual(r3)
    expect(u1Data.undoDepthRemaining).toBe(1)
    expect(u1Data.redoDepthAvailable).toBe(1)
    expect(store.getRevision(u1Data.head)?.parentRevision).toBe(3)
    // Original r1..r3 remain 100% readable & unmodified!
    expect((store.getRevision(r3)!.payload as { contentDigestSha256: string }).contentDigestSha256).toBe(r3Digest)
    expect(u1Data.contentDigestSha256).toBe(r2Digest)

    // Idempotent replay of Undo 1 creates 0 new revisions
    const u1Replay = await registry.execute({
      operationId: "draft.undo",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "undo-1",
      input: { draftId, expectedHead: r3 },
    })
    expect(u1Replay.kind === "sync" && u1Replay.response.replayed).toBe(true)
    expect(store.getDraft(draftId)?.head.revision).toBe(4)

    // Undo 2 (r4 -> r5): reverts r2, logical content matches r1!
    const u2 = await registry.execute({
      operationId: "draft.undo",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "undo-2",
      input: { draftId, expectedHead: u1Data.head },
    })
    const u2Data = (u2.kind === "sync" ? u2.response.data : null) as DraftUndoOutput
    expect(u2Data.head.revision).toBe(5)
    expect(u2Data.revertedRevision).toEqual(r2)
    expect(u2Data.undoDepthRemaining).toBe(0)
    expect(u2Data.redoDepthAvailable).toBe(2)

    // Undo 3 at base -> clean structured no-op (NOTHING_TO_UNDO), head stays r5!
    const u3 = await registry.execute({
      operationId: "draft.undo",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "undo-3-noop",
      input: { draftId, expectedHead: u2Data.head },
    })
    const u3Data = (u3.kind === "sync" ? u3.response.data : null) as DraftUndoOutput
    expect(u3Data.changed).toBe(false)
    expect(u3Data.noChange).toBe(true)
    expect(u3Data.reason).toBe("NOTHING_TO_UNDO")
    expect(u3Data.head).toEqual(u2Data.head)

    // Redo 1 (r5 -> r6): reapplies r2 as NEW child revision r6!
    const red1 = await registry.execute({
      operationId: "draft.redo",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "redo-1",
      input: { draftId, expectedHead: u2Data.head },
    })
    const red1Data = (red1.kind === "sync" ? red1.response.data : null) as DraftRedoOutput
    expect(red1Data.head.revision).toBe(6)
    expect(red1Data.reappliedRevision).toEqual(r2)
    expect(red1Data.preValueVerified).toBe(true)
    expect(red1Data.contentDigestSha256).toBe(r2Digest)
    expect(red1Data.redoDepthAvailable).toBe(1) // r3 still in redo stack!

    // BRANCH SAFETY: Apply a NEW stroke S3 (r6 -> r7) -> invalidates old redo branch [r3]!
    const s3 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "s3-branch",
      input: {
        draftId,
        expectedHead: red1Data.head,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 3,
        pointsLPS: [[-40, -30, 16]],
        radiusMm: 0.4,
      },
    })
    const r7 = (s3.kind === "sync" ? (s3.response.data as { head: { id: string; revision: number } }).head : segRef)
    expect(r7.revision).toBe(7)

    // Attempting draft.redo MUST REJECT with REDO_BRANCH_INVALIDATED (never overwriting r7!)
    await expect(
      registry.execute({
        operationId: "draft.redo",
        principal: alice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "redo-after-branch",
        input: { draftId, expectedHead: r7 },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: {
        reason: "REDO_BRANCH_INVALIDATED",
        invalidatedAtRevision: 7,
        invalidatedRedoRevisions: [3],
      },
    })
    expect(store.getDraft(draftId)?.head).toEqual(r7)

    // history.diff r1 -> r7
    const diffRes = await registry.execute({
      operationId: "history.diff",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      input: { from: segRef, to: r7 },
    })
    const diffData = (diffRes.kind === "sync" ? diffRes.response.data : null) as HistoryDiffOutput
    expect(diffData.unchanged).toBe(false)
    expect(diffData.totals.addedVoxels).toBe(2)
    expect(diffData.totals.removedVoxels).toBe(0)
    expect(diffData.totals.volumeDeltaMm3).toBe(4)
    expect(diffData.totals.volumeDeltaMl).toBeCloseTo(0.004, 6)

    // history.restore r7 -> r8 (restoring r1 with restoredFrom provenance!)
    const rest1 = await registry.execute({
      operationId: "history.restore",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "restore-r1",
      input: { draftId, expectedHead: r7, restoreFrom: segRef },
    })
    const rest1Data = (rest1.kind === "sync" ? rest1.response.data : null) as HistoryRestoreOutput
    expect(rest1Data.changed).toBe(true)
    expect(rest1Data.noChange).toBe(false)
    expect(rest1Data.head.revision).toBe(8)
    expect(rest1Data.restoredFrom).toEqual(segRef)
    expect(rest1Data.contentDigestSha256).toBe(r1Digest)
    const rev8 = store.getRevision(rest1Data.head)!
    expect(rev8.parentRevision).toBe(7)
    expect(rev8.restoredFrom).toEqual(segRef)

    // history.restore from r1 AGAIN at r8 (identical logical content!) -> clean no-change!
    const rest2 = await registry.execute({
      operationId: "history.restore",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "restore-r1-again",
      input: { draftId, expectedHead: rest1Data.head, restoreFrom: segRef },
    })
    const rest2Data = (rest2.kind === "sync" ? rest2.response.data : null) as HistoryRestoreOutput
    expect(rest2Data.changed).toBe(false)
    expect(rest2Data.noChange).toBe(true)
    expect(rest2Data.reason).toBe("CONTENT_IDENTICAL")
    expect(rest2Data.head).toEqual(rest1Data.head) // No spurious r9 created!
    expect(store.getArtifactLatestRevision(segRef.id)).toBe(8)
  })

  it("triggers background compaction on ALL 3 thresholds (real 64 strokes, patch bytes formula, >100 ms replay latency) with max-1 queued checkpoint while continuing to accept concurrent strokes", async () => {
    // --- Trigger 1: REAL 64-stroke trigger (default maxStrokes = 64) ---
    {
      const { store, registry, alice, segRef, worker } = setupCore({
        checkpointPolicy: {
          maxStrokes: 64,
          minPatchBytes: 1024 * 1024,
          checkpointBytesRatio: 0.25,
          maxReplayMs: 100,
          autoTrigger: true,
        },
      })
      const created = await registry.execute({
        operationId: "draft.create",
        principal: alice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "d64",
        input: { base: segRef },
      })
      const draftId = (created.kind === "sync" ? (created.response.data as { draft: { draftId: string } }).draft.draftId : "")

      let head = segRef
      for (let i = 0; i < 64; i += 1) {
        const vx = i % NX
        const vy = Math.floor(i / NX) % NY
        const vz = Math.floor(i / (NX * NY)) % NZ
        const res = await registry.execute({
          operationId: "annotation.applyStroke",
          principal: alice,
          workspaceId: "ws-ms21-core",
          projectId: "proj-liver",
          idempotencyKey: `s64-${i}`,
          input: {
            draftId,
            expectedHead: head,
            segmentId: "seg-2-tumor",
            operation: "paint",
            plane: "axial",
            sliceIndex: vz,
            pointsLPS: [[-50 + vx, -40 + vy, 10 + vz * 2]],
            radiusMm: 0.4,
          },
        })
        head = (res.kind === "sync" ? (res.response.data as { head: { id: string; revision: number } }).head : head)
        if (i === 62) {
          // At stroke 63 (< 64): NO compaction triggered yet!
          expect(worker.compactionCalls).toHaveLength(0)
        }
      }

      // On stroke 64 -> auto-triggered compaction job!
      const inspectAfter64 = await registry.execute({
        operationId: "draft.inspect",
        principal: alice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        input: { draftId },
      })
      const inspectData = (inspectAfter64.kind === "sync" ? inspectAfter64.response.data : null) as DraftInspectOutput & {
        historyState: { checkpointStatus: { activeCheckpointJobId: string | null; compactionCount: number; lastTriggerReasons: string[] } }
      }
      const activeJobId = inspectData.historyState.checkpointStatus.activeCheckpointJobId
      if (activeJobId) {
        const job = await waitForJobTerminal(store, activeJobId)
        expect(job.status).toBe("succeeded")
        const out = job.result as CheckpointCompactOutput
        expect(out.triggerReasons).toContain("stroke_count")
        expect(out.totalPatchesReplayed).toBe(64)
      }
      expect(worker.compactionCalls.length).toBe(1)
      expect(worker.compactionCalls[0]).toBe(65)
      // Original r1..r65 all remain readable!
      expect(store.getRevision(segRef)).not.toBeNull()
      expect(store.getRevision({ id: segRef.id, revision: 33 })).not.toBeNull()
      expect(store.getRevision({ id: segRef.id, revision: 65 })).not.toBeNull()
    }

    // --- Trigger 2: Patch bytes threshold max(minPatchBytes, 0.25 * lastCheckpointBytes) ---
    {
      expect(
        computeCheckpointPatchBytesThreshold(8 * 1024 * 1024, {
          minPatchBytes: 1024 * 1024,
          checkpointBytesRatio: 0.25,
        }),
      ).toBe(2 * 1024 * 1024)
      expect(
        computeCheckpointPatchBytesThreshold(100 * 1024, {
          minPatchBytes: 1024 * 1024,
          checkpointBytesRatio: 0.25,
        }),
      ).toBe(1024 * 1024)

      const { store, registry, alice, segRef } = setupCore({
        patchBytePadding: 512,
        checkpointPolicy: {
          maxStrokes: 64,
          minPatchBytes: 1200, // 2 strokes * (256+512=768B) = 1536B >= 1200B!
          checkpointBytesRatio: 0.25,
          maxReplayMs: 100,
          autoTrigger: true,
        },
      })
      const created = await registry.execute({
        operationId: "draft.create",
        principal: alice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "d-size",
        input: { base: segRef },
      })
      const draftId = (created.kind === "sync" ? (created.response.data as { draft: { draftId: string } }).draft.draftId : "")

      let head = segRef
      for (let i = 0; i < 2; i += 1) {
        const res = await registry.execute({
          operationId: "annotation.applyStroke",
          principal: alice,
          workspaceId: "ws-ms21-core",
          projectId: "proj-liver",
          idempotencyKey: `sz-${i}`,
          input: {
            draftId,
            expectedHead: head,
            segmentId: "seg-2-tumor",
            operation: "paint",
            plane: "axial",
            sliceIndex: 0,
            pointsLPS: [[-50 + i, -40, 10]],
            radiusMm: 0.4,
          },
        })
        head = (res.kind === "sync" ? (res.response.data as { head: { id: string; revision: number } }).head : head)
      }

      const jobs = store.listJobs({ projectIds: ["proj-liver"], limit: 10 })
      const compactJob = jobs.find((j) => j.operationId === "checkpoint.compact")!
      expect(compactJob).toBeDefined()
      const finalJob = await waitForJobTerminal(store, compactJob.jobId)
      expect(finalJob.status).toBe("succeeded")
      expect((finalJob.result as CheckpointCompactOutput).triggerReasons).toContain("patch_bytes")
    }

    // --- Trigger 3: >100 ms replay latency + Single-Queue Invariant + Concurrent Strokes ---
    {
      const { store, registry, alice, segRef, worker } = setupCore({
        checkpointPolicy: {
          maxStrokes: 64,
          minPatchBytes: 1024 * 1024,
          checkpointBytesRatio: 0.25,
          maxReplayMs: 100,
          compactionDelayMs: 120, // Keeps compaction job genuinely running while strokes continue!
          autoTrigger: true,
          getObservedReplayMsOverride: () => 118.5, // Exceeds 100 ms threshold!
        },
      })
      const created = await registry.execute({
        operationId: "draft.create",
        principal: alice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "d-latency",
        input: { base: segRef },
      })
      const draftId = (created.kind === "sync" ? (created.response.data as { draft: { draftId: string } }).draft.draftId : "")

      // Stroke 1 triggers background compaction on r2 (pinned!)
      const s1 = await registry.execute({
        operationId: "annotation.applyStroke",
        principal: alice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "lat-s1",
        input: {
          draftId,
          expectedHead: segRef,
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 0,
          pointsLPS: [[-48, -38, 10]],
          radiusMm: 0.4,
        },
      })
      let head = (s1.kind === "sync" ? (s1.response.data as { head: { id: string; revision: number } }).head : segRef)
      const activeJobsBefore = store.listJobs({
        projectIds: ["proj-liver"],
        statuses: ["queued", "running", "validating"],
      })
      expect(activeJobsBefore.filter((j) => j.operationId === "checkpoint.compact")).toHaveLength(1)
      const activeCkptJobId = activeJobsBefore[0].jobId

      // Explicit 2nd compaction while 1st is running MUST reject (Single-Queue Invariant!)
      await expect(
        registry.execute({
          operationId: "checkpoint.compact",
          principal: alice,
          workspaceId: "ws-ms21-core",
          projectId: "proj-liver",
          idempotencyKey: "second-ckpt-conflict",
          input: { draftId },
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        details: { reason: "CHECKPOINT_ALREADY_QUEUED", activeCheckpointJobId: activeCkptJobId },
      })

      // Meanwhile, draft CONTINUES accepting 3 subsequent strokes (r3, r4, r5) cleanly!
      for (let i = 1; i <= 3; i += 1) {
        const sr = await registry.execute({
          operationId: "annotation.applyStroke",
          principal: alice,
          workspaceId: "ws-ms21-core",
          projectId: "proj-liver",
          idempotencyKey: `lat-concurrent-${i}`,
          input: {
            draftId,
            expectedHead: head,
            segmentId: "seg-2-tumor",
            operation: "paint",
            plane: "axial",
            sliceIndex: 0,
            pointsLPS: [[-48 + i, -38, 10]],
            radiusMm: 0.4,
          },
        })
        head = (sr.kind === "sync" ? (sr.response.data as { head: { id: string; revision: number } }).head : head)
      }
      expect(head.revision).toBe(5)
      // Still strictly ONE compaction job executed!
      expect(worker.compactionCalls).toHaveLength(1)

      const finished = await waitForJobTerminal(store, activeCkptJobId)
      expect(finished.status).toBe("succeeded")
      const out = finished.result as CheckpointCompactOutput
      expect(out.triggerReasons).toContain("replay_latency")
      expect(out.compactedRevision.revision).toBe(2)
      // The 3 strokes committed during compaction are accurately counted toward the next checkpoint!
      expect(out.checkpointStatus.checkpointAnchorRevision).toBe(2)
      expect(out.checkpointStatus.patchesSinceCheckpoint).toBe(3)
    }
  })

  it("handles interrupted checkpoint write & corrupted checkpoint chunk without losing intact old chain, and recovers from real on-disk CAS corruption", async () => {
    let faultMode: CheckpointFaultMode = "interrupt"
    const { store, registry, alice, segRef } = setupCore({
      checkpointPolicy: {
        autoTrigger: false,
        getFaultMode: () => faultMode,
      },
    })

    const created = await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "d-fault",
      input: { base: segRef },
    })
    const draftId = (created.kind === "sync" ? (created.response.data as { draft: { draftId: string } }).draft.draftId : "")

    // Apply 2 strokes: r1 -> r2 -> r3
    const s1 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "flt-s1",
      input: {
        draftId,
        expectedHead: segRef,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 1,
        pointsLPS: [[-45, -35, 12]],
        radiusMm: 0.4,
      },
    })
    const r2 = (s1.kind === "sync" ? (s1.response.data as { head: { id: string; revision: number } }).head : segRef)

    const s2 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "flt-s2",
      input: {
        draftId,
        expectedHead: r2,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 2,
        pointsLPS: [[-44, -34, 14]],
        radiusMm: 0.4,
      },
    })
    const r3 = (s2.kind === "sync" ? (s2.response.data as { head: { id: string; revision: number } }).head : segRef)

    // 1. Interrupted compaction write -> fails cleanly, old anchor r1 preserved!
    const intExec = await registry.execute({
      operationId: "checkpoint.compact",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "ckpt-interrupt",
      input: { draftId },
    })
    const intJob = await waitForJobTerminal(
      store,
      intExec.kind === "job" ? intExec.job.jobId : "",
    )
    expect(intJob.status).toBe("failed")
    expect(intJob.error?.details?.reason).toBe("CHECKPOINT_WRITE_INTERRUPTED")
    expect(intJob.error?.details?.intactOldChainPreserved).toBe(true)

    // 2. Corrupted compacted chunk -> CORRUPT_ASSET detected, refused promotion, old anchor r1 preserved!
    faultMode = "corrupt-chunk"
    const corExec = await registry.execute({
      operationId: "checkpoint.compact",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "ckpt-corrupt",
      input: { draftId },
    })
    const corJob = await waitForJobTerminal(
      store,
      corExec.kind === "job" ? corExec.job.jobId : "",
    )
    expect(corJob.status).toBe("failed")
    expect(corJob.error?.code).toBe("CORRUPT_ASSET")
    expect(corJob.error?.details?.intactOldChainPreserved).toBe(true)

    const inspectAfterFaults = await registry.execute({
      operationId: "draft.inspect",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      input: { draftId },
    })
    const inspState = (inspectAfterFaults.kind === "sync" ? inspectAfterFaults.response.data : null) as DraftInspectOutput & {
      historyState: { checkpointStatus: { checkpointAnchorRevision: number; lastError: { code: string } | null } }
    }
    expect(inspState.historyState.checkpointStatus.checkpointAnchorRevision).toBe(1)
    expect(inspState.historyState.checkpointStatus.lastError?.code).toBe("CORRUPT_ASSET")

    // 3. Real on-disk bit-flip on r3's CAS checkpoint file -> draft.undo detects CORRUPT_ASSET,
    // falls back along intact old chain (r1 -> r2 -> r3), and succeeds with 100% matching digest!
    const r3Payload = SegmentationPayloadSchema.parse(store.getRevision(r3)!.payload)
    const r3TumorAssetId = r3Payload.segments.find((s) => s.segmentId === "seg-2-tumor")!.checkpointAssetId!
    const r3DiskPath = store.getAssetDiskPath(r3TumorAssetId)!.diskPath
    const origBytes = readFileSync(r3DiskPath)
    const flipped = Buffer.from(origBytes)
    flipped[0] ^= 0xff
    writeFileSync(r3DiskPath, flipped)

    const recoveredUndo = await registry.execute({
      operationId: "draft.undo",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "undo-recover-corrupt",
      input: { draftId, expectedHead: r3 },
    })
    const undoData = (recoveredUndo.kind === "sync" ? recoveredUndo.response.data : null) as DraftUndoOutput
    expect(undoData.changed).toBe(true)
    expect(undoData.preValueVerified).toBe(true)
    expect(undoData.head.revision).toBe(4)
    expect(undoData.recoveryDiagnostics).toHaveLength(1)
    expect(undoData.recoveryDiagnostics[0].code).toBe("CORRUPT_ASSET")
    expect(undoData.recoveryDiagnostics[0].recoveredFromOldChain).toBe(true)
    expect(undoData.recoveryDiagnostics[0].fallbackAnchorRevision).toBe(2)

    // Restore original bytes so subsequent clean compaction succeeds cleanly
    writeFileSync(r3DiskPath, origBytes)
    faultMode = "none"
    const cleanExec = await registry.execute({
      operationId: "checkpoint.compact",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "ckpt-clean-after-recovery",
      input: { draftId },
    })
    const cleanJob = await waitForJobTerminal(
      store,
      cleanExec.kind === "job" ? cleanExec.job.jobId : "",
    )
    expect(cleanJob.status).toBe("succeeded")
    const cleanOut = cleanJob.result as CheckpointCompactOutput
    expect(cleanOut.compactedRevision.revision).toBe(4)
    expect(cleanOut.checkpointStatus.lastError).toBeNull()
  })

  it("enforces D03 auth-first (assertAuthorized BEFORE idempotency lookup) across read-only tokens, cross-project refs, and unauthorized segments", async () => {
    const { store, registry, alice, readOnly, segRef, otherSegRef } = setupCore({
      checkpointPolicy: { autoTrigger: false },
    })

    const created = await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "d-auth",
      input: { base: segRef },
    })
    const draftId = (created.kind === "sync" ? (created.response.data as { draft: { draftId: string } }).draft.draftId : "")

    const s1 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "auth-s1",
      input: {
        draftId,
        expectedHead: segRef,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 1,
        pointsLPS: [[-45, -35, 12]],
        radiusMm: 0.4,
      },
    })
    const r2 = (s1.kind === "sync" ? (s1.response.data as { head: { id: string; revision: number } }).head : segRef)

    // 1. Read-only token rejected on ALL 4 write operations
    for (const [opId, input] of [
      ["draft.undo", { draftId, expectedHead: r2 }],
      ["draft.redo", { draftId, expectedHead: r2 }],
      ["history.restore", { draftId, expectedHead: r2, restoreFrom: segRef }],
      ["checkpoint.compact", { draftId }],
    ] as const) {
      await expect(
        registry.execute({
          operationId: opId,
          principal: readOnly,
          workspaceId: "ws-ms21-core",
          projectId: "proj-liver",
          idempotencyKey: `ro-${opId}`,
          input,
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
    }

    // 2. Principal restricted to seg-1-liver ONLY -> rejected BEFORE idempotency lookup on ALL 5 history operations!
    const liverOnlyAlice = makePrincipal({
      actorId: "researcher-alice",
      allowedSegments: ["seg-1-liver"],
    })

    // 2a. draft.undo: commit with full alice (r2 -> r3), then replay exact same idempotencyKey + expectedHead with liverOnlyAlice -> 403 PERMISSION_DENIED (NEVER 200 replayed!)
    const legitUndo = await registry.execute({
      operationId: "draft.undo",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "reused-undo-key",
      input: { draftId, expectedHead: r2 },
    })
    const r3 = (legitUndo.kind === "sync" ? (legitUndo.response.data as DraftUndoOutput).head : r2)

    await expect(
      registry.execute({
        operationId: "draft.undo",
        principal: liverOnlyAlice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "reused-undo-key",
        input: { draftId, expectedHead: r2 },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: "seg-2-tumor" },
    })

    // 2b. draft.redo: commit with full alice (r3 -> r4), then replay exact same idempotencyKey + expectedHead with liverOnlyAlice -> 403 PERMISSION_DENIED!
    const legitRedo = await registry.execute({
      operationId: "draft.redo",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "reused-redo-key",
      input: { draftId, expectedHead: r3 },
    })
    const r4 = (legitRedo.kind === "sync" ? (legitRedo.response.data as DraftRedoOutput).head : r3)

    await expect(
      registry.execute({
        operationId: "draft.redo",
        principal: liverOnlyAlice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "reused-redo-key",
        input: { draftId, expectedHead: r3 },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: "seg-2-tumor" },
    })

    // 2c. history.restore: commit with full alice (r4 -> r5 restoring segRef), then replay exact same idempotencyKey + expectedHead with liverOnlyAlice -> 403 PERMISSION_DENIED!
    const legitRestore = await registry.execute({
      operationId: "history.restore",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "reused-restore-key",
      input: { draftId, expectedHead: r4, restoreFrom: segRef },
    })
    expect(legitRestore.kind).toBe("sync")

    await expect(
      registry.execute({
        operationId: "history.restore",
        principal: liverOnlyAlice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "reused-restore-key",
        input: { draftId, expectedHead: r4, restoreFrom: segRef },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: "seg-2-tumor" },
    })

    // 2d. history.diff: omitting segmentIds MUST reject restricted principal when unauthorized segments exist!
    await expect(
      registry.execute({
        operationId: "history.diff",
        principal: liverOnlyAlice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        input: { from: segRef, to: r2 },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: "seg-2-tumor" },
    })

    // Explicit authorized segmentIds ONLY -> allowed!
    const allowedDiff = await registry.execute({
      operationId: "history.diff",
      principal: liverOnlyAlice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      input: { from: segRef, to: r2, segmentIds: ["seg-1-liver"] },
    })
    expect(allowedDiff.kind).toBe("sync")

    // 2e. checkpoint.compact: commit with full alice, then replay exact same idempotencyKey with liverOnlyAlice -> 403 PERMISSION_DENIED (NEVER 202 replayed!)
    const legitCompact = await registry.execute({
      operationId: "checkpoint.compact",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "reused-compact-key",
      input: { draftId },
    })
    expect(legitCompact.kind).toBe("job")
    if (legitCompact.kind === "job") {
      await waitForJobTerminal(store, legitCompact.job.jobId)
    }

    await expect(
      registry.execute({
        operationId: "checkpoint.compact",
        principal: liverOnlyAlice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "reused-compact-key",
        input: { draftId },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: "seg-2-tumor" },
    })

    // 3. Cross-project draftId / artifactId rejected BEFORE idempotency lookup!
    const otherProjPrincipal = makePrincipal({
      actorId: "researcher-alice",
      allowedProjects: ["ws-ms21-core:proj-other"],
    })
    await expect(
      registry.execute({
        operationId: "draft.undo",
        principal: otherProjPrincipal,
        workspaceId: "ws-ms21-core",
        projectId: "proj-other",
        idempotencyKey: "reused-undo-key",
        input: { draftId, expectedHead: r3 },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "history.diff",
        principal: otherProjPrincipal,
        workspaceId: "ws-ms21-core",
        projectId: "proj-other",
        input: { from: segRef, to: r2 },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "history.restore",
        principal: alice,
        workspaceId: "ws-ms21-core",
        projectId: "proj-liver",
        idempotencyKey: "cross-proj-restore",
        input: { draftId, expectedHead: r3, restoreFrom: otherSegRef },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "checkpoint.compact",
        principal: otherProjPrincipal,
        workspaceId: "ws-ms21-core",
        projectId: "proj-other",
        idempotencyKey: "cross-proj-compact",
        input: { draftId },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })

  it("5. checkpoint.compact atomically repairs/persists verified D05 checkpoint into CAS & SQLite assets", async () => {
    const { wsDir, store, registry, alice, segRef } = setupCore({
      checkpointPolicy: { autoTrigger: false },
    })

    const created = await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "cas-create",
      input: { base: segRef },
    })
    const draftId = (created.kind === "sync" ? (created.response.data as { draft: { draftId: string } }).draft.draftId : "")

    // Stroke 1 on seg-2-tumor -> r2
    const s1 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "cas-s1",
      input: {
        draftId,
        expectedHead: segRef,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 1,
        pointsLPS: [[-45, -35, 12]],
        radiusMm: 0.4,
      },
    })
    const r2 = (s1.kind === "sync" ? (s1.response.data as { head: { id: string; revision: number } }).head : segRef)

    // Stroke 2 on seg-2-tumor at a distinct voxel -> r3 (so r3's full checkpoint SHA-256 is distinct from every XOR patch!)
    const s2Init = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "cas-s2-init",
      input: {
        draftId,
        expectedHead: r2,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 2,
        pointsLPS: [[-44, -34, 14]],
        radiusMm: 0.4,
      },
    })
    const r3 = (s2Init.kind === "sync" ? (s2Init.response.data as { head: { id: string; revision: number } }).head : r2)

    // Corrupt r3's seg-2-tumor CAS file on disk with a 1-byte bit-flip!
    const r3Rev = store.getRevision(r3)!
    const tumorSegR3 = (r3Rev.payload as { segments: Array<{ segmentId: string; checkpointAssetId: string }> }).segments.find(
      (s) => s.segmentId === "seg-2-tumor",
    )!
    const origAssetBytes = readFileSync(store.getAssetDiskPath(tumorSegR3.checkpointAssetId)!.diskPath)
    const r3Sha = tumorSegR3.checkpointAssetId.replace(/^asset-/, "")
    const r3CasPath = join(wsDir, "assets", "sha256", r3Sha.slice(0, 2), r3Sha.slice(2, 4), r3Sha)
    const flipped = Buffer.from(origAssetBytes)
    flipped[0] ^= 0xff
    writeFileSync(r3CasPath, flipped)

    // Confirm workspace integrity is broken before compaction
    expect(store.verifyWorkspace().ok).toBe(false)

    // Run checkpoint.compact on r3 -> replays intact r1 + 2 patches -> verifies & atomically repairs/persists CAS + SQLite assets!
    const compact = await registry.execute({
      operationId: "checkpoint.compact",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "cas-compact-repair",
      input: { draftId, targetRevision: r3 },
    })
    expect(compact.kind).toBe("job")
    const compactJob = await waitForJobTerminal(
      store,
      compact.kind === "job" ? compact.job.jobId : "",
    )
    expect(compactJob.error).toBeNull()
    expect(compactJob.status).toBe("succeeded")
    const compactOut = compactJob.result as CheckpointCompactOutput
    const compactedTumor = compactOut.segments.find((s) => s.segmentId === "seg-2-tumor")!
    expect(compactedTumor.checkpointAssetId).toBe(tumorSegR3.checkpointAssetId)

    // (a) Workspace integrity is 100% repaired!
    expect(store.verifyWorkspace().ok).toBe(true)

    // (b) Asset bytes in CAS match exact verified checkpoint bytes & project ownership is bound!
    const repairedBytes = readFileSync(store.getAssetDiskPath(compactedTumor.checkpointAssetId!)!.diskPath)
    expect(repairedBytes.equals(origAssetBytes)).toBe(true)
    expect(store.getAssetProjectIds(compactedTumor.checkpointAssetId!)).toContain("proj-liver")

    // (c) Subsequent stroke on draft.head (r3 -> r4) succeeds cleanly!
    const s3 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms21-core",
      projectId: "proj-liver",
      idempotencyKey: "cas-s3-after-repair",
      input: {
        draftId,
        expectedHead: r3,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 3,
        pointsLPS: [[-43, -33, 16]],
        radiusMm: 0.4,
      },
    })
    expect(s3.kind).toBe("sync")
  })

  it("extractRevisionPatches normalizes reversible payload.segmentPatches from contour/scissors revisions", () => {
    const patchSha = sha256Hex("contour-xor-patch")
    const beforeSha = sha256Hex("before-mask")
    const afterSha = sha256Hex("after-mask")
    const beforeObjSha = sha256Hex("before-obj")
    const afterObjSha = sha256Hex("after-obj")
    const rev = {
      id: "seg-contour-1",
      revision: 2,
      kind: "segmentation",
      parentRevision: 1,
      payload: {
        segmentPatches: [
          {
            schemaVersion: SCHEMA_VERSION,
            commandId: "cmd-contour-1",
            draftId: "draft-contour",
            segmentId: "seg-5-tumor-1",
            segmentNumber: 5,
            label: "Tumor_1",
            role: "primary",
            operation: "contour_fill",
            plane: "axial",
            sliceIndex: 87,
            sourceRevision: { id: "seg-contour-1", revision: 1 },
            resultingRevision: { id: "seg-contour-1", revision: 2 },
            bboxIjk: [10, 20, 10, 20, 87, 88],
            beforeDigestSha256: beforeSha,
            afterDigestSha256: afterSha,
            beforeRegionDigestSha256: null,
            afterRegionDigestSha256: null,
            beforeObjectDigestSha256: beforeObjSha,
            afterObjectDigestSha256: afterObjSha,
            changedSlices: [87],
            recomputedSlices: [87],
            encoding: "rle-xor",
            patchByteLength: 64,
            rleXorByteLength: 64,
            bitmapXorByteLength: 128,
            patchAssetRef: {
              assetId: `asset-${patchSha}`,
              sha256: patchSha,
              byteLength: 64,
              mediaType: "application/vnd.medical-spatial.xor-patch+bin",
            },
            addedVoxels: 42,
            removedVoxels: 0,
            netDeltaVoxels: 42,
            voxelCountBefore: 100,
            voxelCountAfter: 142,
            noChange: false,
            roiIjk: [10, 20, 10, 20, 87, 88],
            actorId: "researcher-alice",
            createdAt: new Date().toISOString(),
          },
          {
            schemaVersion: SCHEMA_VERSION,
            commandId: "cmd-scissors-noop",
            draftId: "draft-contour",
            segmentId: "seg-1-liver",
            segmentNumber: 1,
            label: "Liver",
            role: "primary",
            operation: "scissors_cut_inside",
            plane: "axial",
            sliceIndex: 87,
            sourceRevision: { id: "seg-contour-1", revision: 1 },
            resultingRevision: { id: "seg-contour-1", revision: 2 },
            bboxIjk: null,
            beforeDigestSha256: beforeSha,
            afterDigestSha256: beforeSha,
            beforeRegionDigestSha256: null,
            afterRegionDigestSha256: null,
            beforeObjectDigestSha256: beforeObjSha,
            afterObjectDigestSha256: beforeObjSha,
            changedSlices: [],
            recomputedSlices: [],
            encoding: "rle-xor",
            patchByteLength: 0,
            rleXorByteLength: 0,
            bitmapXorByteLength: 0,
            patchAssetRef: null,
            addedVoxels: 0,
            removedVoxels: 0,
            netDeltaVoxels: 0,
            voxelCountBefore: 500,
            voxelCountAfter: 500,
            noChange: true,
            roiIjk: null,
            actorId: "researcher-alice",
            createdAt: new Date().toISOString(),
          },
        ],
      },
    }

    const extracted = extractRevisionPatches(rev as unknown as Parameters<typeof extractRevisionPatches>[0])
    expect(extracted).toHaveLength(1)
    expect(extracted[0]?.segmentId).toBe("seg-5-tumor-1")
    expect(extracted[0]?.operation).toBe("paint")
    expect(extracted[0]?.addedVoxels).toBe(42)
    expect(extracted[0]?.patchAssetRef?.sha256).toBe(patchSha)
  })
})
