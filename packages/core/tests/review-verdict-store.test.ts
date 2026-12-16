import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  type DraftSubmitReviewOutput,
  type RegularGrid,
  type ReviewAdoptToDraftOutput,
  type ReviewApproveOutput,
  type ReviewGetApprovedHeadOutput,
  type ReviewInspectOutput,
  type ReviewRejectOutput,
  type ReviewSetPolicyOutput,
  type ReviewValidateCandidateOutput,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationPayloadSchema,
  type WorkerHistoryDiffData,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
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
    actorType: "human",
    principalKind: "cli",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    allowedWorkspaces: ["ws-ms35-core"],
    allowedProjects: ["ws-ms35-core:proj-liver"],
    ...overrides,
  } as AuthPrincipal
}

const NX = 16
const NY = 16
const NZ = 4
const TOTAL_VOXELS = NX * NY * NZ
const VOXEL_VOL_MM3 = 2.0

function makeGrid(): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: "dicom-for:1.2.826.0.1.3680043.35",
      dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.35",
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
  const uncompressedByteLength = rowStride * ly * lz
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
    indexByteLength: 128,
    chunks: [
      {
        chunkIndex: 0,
        localZStart: 0,
        localZEnd: lz,
        globalZStart: z0,
        globalZEnd: z1,
        byteOffset: 0,
        compressedByteLength: mask.byteLength,
        uncompressedByteLength,
        compressedSha256: rawSha,
        uncompressedSha256: rawSha,
      },
    ],
  }
}

function createFakeHistoryWorker(
  maskRegistry: Map<string, Uint8Array>,
): CoreOperationsWorkerAdapter {
  return {
    async executeProbeCompute() {
      throw new Error("not used")
    },
    async executeHistoryApplyPatch() {
      throw new Error("not used")
    },
    async executeHistoryCompactCheckpoint() {
      throw new Error("not used")
    },
    async executeHistoryDiff(req) {
      const fromById = new Map(req.fromSegments.map((s) => [s.segmentId, s]))
      const segments: WorkerHistoryDiffData["segments"] = []
      const changedSliceSet = new Set<number>()
      let changedSegmentCount = 0
      let totalAdded = 0
      let totalRemoved = 0

      for (const toSeg of req.toSegments) {
        const fromSeg = fromById.get(toSeg.segmentId) ?? toSeg
        const beforeMask =
          maskRegistry.get(fromSeg.logicalMaskSha256) ??
          new Uint8Array(TOTAL_VOXELS)
        const afterMask =
          maskRegistry.get(toSeg.logicalMaskSha256) ??
          new Uint8Array(TOTAL_VOXELS)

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
        const segChangedSlices: number[] = []
        const perSliceDiffs: NonNullable<
          WorkerHistoryDiffData["segments"][number]["perSliceDiffs"]
        > = []

        for (let z = 0; z < NZ; z += 1) {
          let sAdd = 0
          let sRem = 0
          let sBefore = 0
          let sAfter = 0
          let sx0 = NX
          let sx1 = 0
          let sy0 = NY
          let sy1 = 0
          for (let y = 0; y < NY; y += 1) {
            for (let x = 0; x < NX; x += 1) {
              const i = (z * NY + y) * NX + x
              const b = beforeMask[i] !== 0
              const a = afterMask[i] !== 0
              if (b) {
                vBefore += 1
                sBefore += 1
              }
              if (a) {
                vAfter += 1
                sAfter += 1
              }
              if (!b && a) {
                added += 1
                sAdd += 1
              }
              if (b && !a) {
                removed += 1
                sRem += 1
              }
              if (b !== a) {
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
          if (sAdd > 0 || sRem > 0) {
            segChangedSlices.push(z)
            changedSliceSet.add(z)
            perSliceDiffs.push({
              zIndex: z,
              addedVoxels: sAdd,
              removedVoxels: sRem,
              netDeltaVoxels: sAdd - sRem,
              voxelCountBefore: sBefore,
              voxelCountAfter: sAfter,
              changedBbox2d: [sx0, sx1, sy0, sy1],
            })
          }
        }

        const unchanged = added === 0 && removed === 0
        if (!unchanged) changedSegmentCount += 1
        totalAdded += added
        totalRemoved += removed

        segments.push({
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
          changedSlices: segChangedSlices,
          changedBboxIjk: unchanged ? null : [bx0, bx1, by0, by1, bz0, bz1],
          beforeDigestSha256: fromSeg.logicalMaskSha256,
          afterDigestSha256: toSeg.logicalMaskSha256,
          beforeObjectDigestSha256: fromSeg.objectDigestSha256,
          afterObjectDigestSha256: toSeg.objectDigestSha256,
          perSliceDiffs,
        })
      }

      const netDelta = totalAdded - totalRemoved
      const netVolMm3 = Number((netDelta * VOXEL_VOL_MM3).toFixed(6))
      const netVolMl = Number(((netDelta * VOXEL_VOL_MM3) / 1000).toFixed(6))
      return {
        ok: true,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok",
          unchanged: changedSegmentCount === 0,
          voxelVolumeMm3: VOXEL_VOL_MM3,
          changedSegmentCount,
          totalAddedVoxels: totalAdded,
          totalRemovedVoxels: totalRemoved,
          netDeltaVoxels: netDelta,
          netVolumeDeltaMm3: netVolMm3,
          netVolumeDeltaMl: netVolMl,
          changedSlices: [...changedSliceSet].sort((a, b) => a - b),
          totals: {
            changedSegmentCount,
            addedVoxels: totalAdded,
            removedVoxels: totalRemoved,
            netDeltaVoxels: netDelta,
            volumeDeltaMm3: netVolMm3,
            volumeDeltaMl: netVolMl,
          },
          segments,
          emittedPatches: [],
          recoveryDiagnostics: [],
        },
      }
    },
  }
}

interface SeededEnv {
  store: WorkspaceStore
  registry: OperationRegistry
  grid: RegularGrid
  maskRegistry: Map<string, Uint8Array>
  commitSegRevision: (params: {
    draftId?: string
    expectedHead?: { id: string; revision: number }
    liverMask: Uint8Array
    tumor1Mask: Uint8Array
    tumor2Mask: Uint8Array
    actorId?: string
    key: string
  }) => { id: string; revision: number }
}

function setupWorkspaceEnv(): SeededEnv {
  const dir = makeTempDir("ms35-core-")
  const store = WorkspaceStore.open({
    workspaceDir: dir,
    workspaceId: "ws-ms35-core",
  })
  openStores.push(store)

  store.createProject({ projectId: "proj-liver", name: "Liver Verdict Study" })
  store.createProject({ projectId: "proj-other", name: "Other Project" })

  const grid = makeGrid()
  const maskRegistry = new Map<string, Uint8Array>()

  const registry = new OperationRegistry({
    resolveStore: (wsId) => {
      if (wsId !== "ws-ms35-core") {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", `Unknown ws ${wsId}`)
      }
      return store
    },
  })
  registerDefaultCoreOperations(registry, {
    workerAdapter: createFakeHistoryWorker(maskRegistry),
    checkpointPolicy: { autoTrigger: false },
  })

  // Seed target volume
  const volBytes = new Uint8Array(TOTAL_VOXELS)
  store.putVolume({
    projectId: "proj-liver",
    artifactId: "vol-ct-1",
    name: "Synthetic CT",
    actorId: "annotator-alice",
    idempotencyKey: "seed-vol-1",
    grid,
    bytes: volBytes,
    mediaType: "application/octet-stream",
  })
  const volRef = { id: "vol-ct-1", revision: 1 }

  const buildSegPayloadAndAssets = (
    liverMask: Uint8Array,
    tumor1Mask: Uint8Array,
    tumor2Mask: Uint8Array,
    stagePrefix: string,
  ) => {
    const rawSegs = [
      { id: "seg-1-liver", num: 1, label: "Liver", mask: liverMask },
      { id: "seg-2-tumor1", num: 2, label: "Tumor_1", mask: tumor1Mask },
      { id: "seg-3-tumor2", num: 3, label: "Tumor_2", mask: tumor2Mask },
    ]
    const files: Array<{
      key: string
      sourcePath: string
      expectedSha256: string
      expectedByteLength: number
      mediaType: string
      role: string
    }> = []

    const tempSegRecords = rawSegs.map((s) => {
      const stats = maskStats(s.mask)
      const buf = Buffer.from(s.mask)
      const filePath = join(dir, `${stagePrefix}-${s.id}.bin`)
      writeFileSync(filePath, buf)
      const fileSha = sha256Hex(buf)
      files.push({
        key: s.id,
        sourcePath: filePath,
        expectedSha256: fileSha,
        expectedByteLength: buf.byteLength,
        mediaType: "application/octet-stream",
        role: `checkpoint-${s.id}`,
      })
      const placeholderLogical = sha256Hex(buf)
      return {
        segmentId: s.id,
        segmentNumber: s.num,
        label: s.label,
        voxelCount: stats.count,
        volumeMm3: Number((stats.count * VOXEL_VOL_MM3).toFixed(6)),
        volumeMl: Number(((stats.count * VOXEL_VOL_MM3) / 1000).toFixed(6)),
        bboxIjk: stats.bbox,
        nonEmptySlices: stats.nonEmptySlices,
        nonEmptySliceCount: stats.nonEmptySlices.length,
        sliceDigestsSha256: stats.slices,
        logicalMaskSha256: placeholderLogical,
        objectDigestSha256: placeholderLogical,
        checkpointAssetId: null as string | null,
        checkpointAsset: null as {
          assetId: string
          sha256: string
          mediaType: string
          byteLength: number
        } | null,
        checkpointIndex: makeCheckpointManifest(
          s.mask,
          grid,
          s.num,
          s.label,
          placeholderLogical,
        ),
        referencedFrameCount: stats.nonEmptySlices.length,
        zeroFilledSliceCount: NZ - stats.nonEmptySlices.length,
        sourceFrameCount: stats.nonEmptySlices.length,
        sourceSopReferences: [],
        mask: s.mask,
      }
    })

    const draftPayloadForHash = {
      regularGrid: grid,
      segments: tempSegRecords,
    } as unknown as Parameters<typeof computeSegmentationContentHash>[0]
    const computed = computeSegmentationContentHash(draftPayloadForHash)

    for (const seg of tempSegRecords) {
      const logical = computed.recomputedLogicalDigests.get(seg.segmentId)!
      const objDigest = computed.recomputedObjectDigests.get(seg.segmentId)!
      seg.logicalMaskSha256 = logical
      seg.objectDigestSha256 = objDigest
      seg.checkpointIndex = {
        ...seg.checkpointIndex,
        logicalMaskSha256: logical,
      }
      maskRegistry.set(logical, seg.mask)
    }

    const overlaps: Array<{
      segmentIds: [string, string]
      segmentNumbers: [number, number]
      segmentLabels: [string, string]
      overlapVoxelCount: number
      overlapVolumeMm3: number
      overlapVolumeMl: number
      relation: "a_contains_b" | "b_contains_a" | "partial_overlap" | "identical"
    }> = []
    for (let i = 0; i < rawSegs.length; i += 1) {
      for (let j = i + 1; j < rawSegs.length; j += 1) {
        let ov = 0
        for (let k = 0; k < TOTAL_VOXELS; k += 1) {
          if (rawSegs[i].mask[k] !== 0 && rawSegs[j].mask[k] !== 0) ov += 1
        }
        if (ov > 0) {
          overlaps.push({
            segmentIds: [rawSegs[i].id, rawSegs[j].id],
            segmentNumbers: [rawSegs[i].num, rawSegs[j].num],
            segmentLabels: [rawSegs[i].label, rawSegs[j].label],
            overlapVoxelCount: ov,
            overlapVolumeMm3: Number((ov * VOXEL_VOL_MM3).toFixed(6)),
            overlapVolumeMl: Number(((ov * VOXEL_VOL_MM3) / 1000).toFixed(6)),
            relation: "a_contains_b",
          })
        }
      }
    }

    return {
      files,
      buildPayload: (
        assetsByKey: Readonly<
          Record<
            string,
            {
              assetId: string
              sha256: string
              mediaType: string
              byteLength: number
            }
          >
        >,
      ) =>
        SegmentationPayloadSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          kind: "segmentation",
          sourceFormat: "dicom-seg",
          targetVolume: volRef,
          grid,
          regularGrid: grid,
          overlapPolicy: "allow-overlap",
          approvedHead: null,
          referenceStatus: "unapproved-reference",
          sourceSeg: null,
          segmentCount: tempSegRecords.length,
          segments: tempSegRecords.map(({ mask: _mask, ...rest }) => {
            const asset = assetsByKey[rest.segmentId]
            return {
              ...rest,
              checkpointAssetId: rest.checkpointIndex.empty
                ? null
                : asset.assetId,
              checkpointAsset: rest.checkpointIndex.empty ? null : asset,
            }
          }),
          overlapSummary: overlaps,
          contentDigestSha256: computed.contentHash,
          segmentationLogicalDigestSha256: computed.contentHash,
        }),
    }
  }

  const commitSegRevision: SeededEnv["commitSegRevision"] = (params) => {
    const built = buildSegPayloadAndAssets(
      params.liverMask,
      params.tumor1Mask,
      params.tumor2Mask,
      params.key,
    )
    if (params.draftId && params.expectedHead) {
      const committed = store.commitDraftRevision({
        projectId: "proj-liver",
        draftId: params.draftId,
        expectedHead: params.expectedHead,
        actorId: params.actorId ?? "annotator-alice",
        operationName: "annotation.applyStroke",
        operationVersion: "1.0.0",
        idempotencyKey: params.key,
        inputHash: sha256Hex(params.key),
        stagingOpId: `stage-${params.key}`,
        stagedFiles: built.files,
        inheritedAssetBindings: [],
        sources: [{ ref: volRef, relation: "derived-from" }],
        spatial: grid.spatial,
        artifactName: "Liver Segmentation",
        buildRevisionPayloadAndOutput: ({ resultingRevision, assetsByKey }) => {
          const payload = built.buildPayload(assetsByKey) as Record<
            string,
            unknown
          >
          return {
            payload,
            output: { head: resultingRevision },
            eventPayload: { head: resultingRevision },
          }
        },
      })
      return committed.draft.head
    }

    const assetsByKey: Record<
      string,
      { assetId: string; sha256: string; mediaType: string; byteLength: number }
    > = {}
    for (const f of built.files) {
      assetsByKey[f.key] = store.promoteVerifiedStagedAssetToCas({
        stagedPath: f.sourcePath,
        sha256: f.expectedSha256,
        byteLength: f.expectedByteLength,
        mediaType: f.mediaType,
      })
    }
    const payload = built.buildPayload(assetsByKey) as Record<string, unknown>
    const committed = store.putArtifact({
      projectId: "proj-liver",
      artifactId: "seg-liver-1",
      kind: "segmentation",
      name: "Liver Segmentation",
      actorId: params.actorId ?? "annotator-alice",
      idempotencyKey: params.key,
      operationName: "segmentation.import",
      bytes: params.liverMask,
      mediaType: "application/octet-stream",
      assetRole: "checkpoint-seg-1-liver",
      spatial: grid.spatial,
      sources: [volRef],
      payload,
    })
    return {
      id: committed.revision.id,
      revision: committed.revision.revision,
    }
  }

  // Initial imported reference segmentation seg-liver-1@1 (approvedHead = null)
  const liver0 = buildMask((x, y, z) => x >= 2 && x < 14 && y >= 2 && y < 14 && z >= 1 && z < 3)
  const tumor10 = buildMask((x, y, z) => x >= 3 && x < 6 && y >= 3 && y < 6 && z === 1)
  const tumor20 = buildMask((x, y, z) => x >= 10 && x < 13 && y >= 10 && y < 13 && z === 2)
  commitSegRevision({
    liverMask: liver0,
    tumor1Mask: tumor10,
    tumor2Mask: tumor20,
    key: "seed-seg-1",
  })

  return { store, registry, grid, maskRegistry, commitSegRevision }
}

async function submitCandidateFlow(params: {
  registry: OperationRegistry
  principal: AuthPrincipal
  draftId: string
  candidate: { id: string; revision: number }
  reviewId?: string
  note?: string
  keyPrefix: string
}): Promise<{
  validation: ReviewValidateCandidateOutput
  submitted: DraftSubmitReviewOutput
}> {
  const valRes = (await params.registry.execute({
    operationId: "review.validateCandidate",
    principal: params.principal,
    workspaceId: "ws-ms35-core",
    projectId: "proj-liver",
    input: { candidate: params.candidate, draftId: params.draftId },
  })) as { response: { data: ReviewValidateCandidateOutput } }
  const validation = valRes.response.data
  expect(validation.passed).toBe(true)

  const subRes = (await params.registry.execute({
    operationId: "draft.submitReview",
    principal: params.principal,
    workspaceId: "ws-ms35-core",
    projectId: "proj-liver",
    idempotencyKey: `${params.keyPrefix}-submit`,
    input: {
      draftId: params.draftId,
      expectedCandidate: params.candidate,
      validationId: validation.validationId,
      expectedContentHash: validation.contentHash,
      ...(params.reviewId ? { reviewId: params.reviewId } : {}),
      ...(params.note ? { note: params.note } : {}),
    },
  })) as { response: { data: DraftSubmitReviewOutput } }

  return { validation, submitted: subRes.response.data }
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-35 Core Review Verdicts, Concurrency CAS, Role Matrix & Partial Adoption", () => {
  it("AC1 & D06: enforces atomic precondition validation, first approval from null, spoofed actorId immunity, and complete role matrix including solo-research self-review and strict agent blocking", async () => {
    const env = setupWorkspaceEnv()
    const aliceAuthor = makePrincipal({
      actorId: "annotator-alice",
      actorType: "human",
    })
    const aliceAuthorReviewer = makePrincipal({
      actorId: "annotator-alice",
      actorType: "human",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.ASSET_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })
    const bobReviewer = makePrincipal({
      actorId: "reviewer-bob",
      actorType: "human",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })
    const humanAdmin = makePrincipal({
      actorId: "admin-carol",
      actorType: "human",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })
    const humanReadOnly = makePrincipal({
      actorId: "viewer-dave",
      actorType: "human",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      ],
    })
    const agentOverPrivileged = makePrincipal({
      actorId: "agent-gpt",
      actorType: "agent",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })
    const agentNormal = makePrincipal({
      actorId: "agent-helper",
      actorType: "agent",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      ],
    })
    const servicePrincipal = makePrincipal({
      actorId: "svc-pipeline",
      actorType: "service",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })
    const unspecifiedActorType = makePrincipal({
      actorId: "legacy-token",
      actorType: undefined,
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })
    const crossProjectReviewer = makePrincipal({
      actorId: "reviewer-other-proj",
      actorType: "human",
      allowedProjects: ["ws-ms35-core:proj-other"],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })

    // Agent MUST NOT see review.approve, review.reject, or review.setPolicy in advertised operations even with permissions!
    const agentOps = env.registry.listAuthorizedOperationIds(
      agentOverPrivileged,
      "ws-ms35-core",
    )
    expect(agentOps).not.toContain("review.approve")
    expect(agentOps).not.toContain("review.reject")
    expect(agentOps).not.toContain("review.setPolicy")
    expect(agentOps).toContain("draft.submitReview")

    const humanReviewerOps = env.registry.listAuthorizedOperationIds(
      bobReviewer,
      "ws-ms35-core",
    )
    expect(humanReviewerOps).toContain("review.approve")
    expect(humanReviewerOps).toContain("review.reject")

    // Initial approved head is null ("unapproved-reference")
    const initialHead = (await env.registry.execute({
      operationId: "review.getApprovedHead",
      principal: humanReadOnly,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      input: { artifactId: "seg-liver-1" },
    })) as { response: { data: ReviewGetApprovedHeadOutput } }
    expect(initialHead.response.data.status).toBe("unapproved-reference")
    expect(initialHead.response.data.approvedHead).toBeNull()
    expect(initialHead.response.data.policy.mode).toBe("multi-reviewer")
    expect(initialHead.response.data.approvalHistory).toEqual([])

    // Alice opens draft from imported reference seg-liver-1@1 and submits unmodified reference for first approval
    await env.registry.execute({
      operationId: "draft.create",
      principal: aliceAuthor,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-draft-ref",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-ref" },
    })
    const { validation, submitted } = await submitCandidateFlow({
      registry: env.registry,
      principal: aliceAuthor,
      draftId: "draft-ref",
      candidate: { id: "seg-liver-1", revision: 1 },
      reviewId: "rev-first",
      note: "First approval of imported reference",
      keyPrefix: "k-ref",
    })
    expect(submitted.review.baseApproved).toBeNull()

    const validApprovePayload = {
      reviewId: "rev-first",
      expectedCandidate: { id: "seg-liver-1", revision: 1 },
      expectedBaseApproved: null,
      expectedContentHash: validation.contentHash,
      validationId: validation.validationId,
    }

    // Role Matrix rejections BEFORE approval:
    // 1. Agent WITH review.approve + workspace.admin -> 403 HUMAN_REVIEWER_REQUIRED
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: agentOverPrivileged,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-agent-over",
        input: validApprovePayload,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "HUMAN_REVIEWER_REQUIRED", actorType: "agent" },
    })

    // 2. Agent WITHOUT review.approve -> 403 PERMISSION_DENIED
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: agentNormal,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-agent-norm",
        input: validApprovePayload,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 3. Agent WITH workspace.admin cannot weaken policy via review.setPolicy -> 403
    await expect(
      env.registry.execute({
        operationId: "review.setPolicy",
        principal: agentOverPrivileged,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-agent-policy",
        input: { mode: "solo-research" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "HUMAN_REVIEWER_REQUIRED" },
    })

    // 4. Service principal WITH review.approve -> 403 HUMAN_REVIEWER_REQUIRED
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: servicePrincipal,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-svc",
        input: validApprovePayload,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "HUMAN_REVIEWER_REQUIRED", actorType: "service" },
    })

    // 5. Unspecified actorType WITH review.approve -> 403 fail-closed
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: unspecifiedActorType,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-unspec",
        input: validApprovePayload,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "HUMAN_REVIEWER_REQUIRED" },
    })

    // 6. Human non-reviewer -> 403
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: aliceAuthor,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-non-rev",
        input: validApprovePayload,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 7. Human read-only -> 403 on approve/reject
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: humanReadOnly,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-ro",
        input: validApprovePayload,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 8. Author WITH review.approve in default multi-reviewer mode -> 403 SELF_REVIEW_FORBIDDEN (even with explicitSelfReview=true!)
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: aliceAuthorReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-self-multi",
        input: { ...validApprovePayload, explicitSelfReview: true },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SELF_REVIEW_FORBIDDEN", reviewMode: "multi-reviewer" },
    })

    // 9. Cross-project human reviewer -> 403 PERMISSION_DENIED
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: crossProjectReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-other",
        idempotencyKey: "k-cross-proj",
        input: validApprovePayload,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Atomic precondition mismatch checks (with authorized human reviewer Bob):
    // a. Wrong expectedCandidate -> 409 CANDIDATE_MISMATCH
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-bad-cand",
        input: {
          ...validApprovePayload,
          expectedCandidate: { id: "seg-liver-1", revision: 99 },
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "CANDIDATE_MISMATCH" },
    })

    // b. Non-null expectedBaseApproved when review baseApproved is null -> 409 REVIEW_BASELINE_MISMATCH
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-bad-base",
        input: {
          ...validApprovePayload,
          expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "REVIEW_BASELINE_MISMATCH" },
    })

    // c. Wrong contentHash -> 409 DIGEST_MISMATCH
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-bad-hash",
        input: {
          ...validApprovePayload,
          expectedContentHash: "0".repeat(64),
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "DIGEST_MISMATCH" },
    })

    // d. Wrong validationId -> 409 VALIDATION_MISMATCH
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-bad-val",
        input: {
          ...validApprovePayload,
          validationId: "val-nonexistent",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "VALIDATION_MISMATCH" },
    })

    // First approval succeeds with authorized human reviewer Bob; spoofed actor fields ignored!
    const approveRes = (await env.registry.execute({
      operationId: "review.approve",
      principal: bobReviewer,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-approve-first",
      input: {
        ...validApprovePayload,
        decidedBy: "spoofed-actor",
        actorId: "spoofed-actor",
        approvedBy: "spoofed-actor",
        reason: "Verified reference baseline.",
      },
    })) as { response: { data: ReviewApproveOutput; replayed?: boolean } }

    const approvedData = approveRes.response.data
    expect(approveRes.response.replayed).toBe(false)
    expect(approvedData.decision).toBe("approved")
    expect(approvedData.decidedBy).toBe("reviewer-bob")
    expect(approvedData.selfReviewed).toBe(false)
    expect(approvedData.previousApprovedHead).toBeNull()
    expect(approvedData.approvedHead).toEqual({ id: "seg-liver-1", revision: 1 })
    expect(approvedData.review.status).toBe("approved")
    expect(approvedData.events.map((e) => e.decision)).toEqual([
      "submitted",
      "approved",
    ])

    // D03 Auth-Before-Idempotency: revoking allowedSegments blocks even same-key replay!
    const bobRevokedSegs = makePrincipal({
      actorId: "reviewer-bob",
      actorType: "human",
      permissions: bobReviewer.permissions,
      allowedSegments: ["seg-1-liver"], // missing seg-2-tumor1 & seg-3-tumor2!
    })
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: bobRevokedSegs,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-approve-first",
        input: {
          ...validApprovePayload,
          decidedBy: "spoofed-actor",
          actorId: "spoofed-actor",
          approvedBy: "spoofed-actor",
          reason: "Verified reference baseline.",
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED" },
    })

    // Now test Solo-Research Mode self-review matrix!
    const policyRes = (await env.registry.execute({
      operationId: "review.setPolicy",
      principal: humanAdmin,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-set-solo",
      input: { mode: "solo-research" },
    })) as { response: { data: ReviewSetPolicyOutput } }
    expect(policyRes.response.data.policy.mode).toBe("solo-research")
    expect(policyRes.response.data.policy.allowSelfReviewWithExplicitFlag).toBe(true)

    await env.registry.execute({
      operationId: "draft.create",
      principal: aliceAuthorReviewer,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-draft-solo",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-solo" },
    })
    const liver0 = buildMask((x, y, z) => x >= 2 && x < 14 && y >= 2 && y < 14 && z >= 1 && z < 3)
    const tumor1Solo = buildMask((x, y, z) => x >= 3 && x < 7 && y >= 3 && y < 6 && z === 1)
    const tumor20 = buildMask((x, y, z) => x >= 10 && x < 13 && y >= 10 && y < 13 && z === 2)
    const revSolo = env.commitSegRevision({
      draftId: "draft-solo",
      expectedHead: { id: "seg-liver-1", revision: 1 },
      liverMask: liver0,
      tumor1Mask: tumor1Solo,
      tumor2Mask: tumor20,
      actorId: "annotator-alice",
      key: "k-edit-solo",
    })
    const soloSub = await submitCandidateFlow({
      registry: env.registry,
      principal: aliceAuthorReviewer,
      draftId: "draft-solo",
      candidate: revSolo,
      reviewId: "rev-solo",
      keyPrefix: "k-sub-solo",
    })

    // Solo mode WITHOUT explicitSelfReview -> 403 EXPLICIT_SELF_REVIEW_REQUIRED
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: aliceAuthorReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-solo-no-flag",
        input: {
          reviewId: "rev-solo",
          expectedCandidate: revSolo,
          expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
          expectedContentHash: soloSub.validation.contentHash,
          validationId: soloSub.validation.validationId,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "EXPLICIT_SELF_REVIEW_REQUIRED" },
    })

    // Solo mode WITH explicitSelfReview=true but author LACKS review.approve -> 403
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: aliceAuthor,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-solo-no-perm",
        input: {
          reviewId: "rev-solo",
          expectedCandidate: revSolo,
          expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
          expectedContentHash: soloSub.validation.contentHash,
          validationId: soloSub.validation.validationId,
          explicitSelfReview: true,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Solo mode WITH review.approve AND explicitSelfReview=true -> 200 OK!
    const soloApprove = (await env.registry.execute({
      operationId: "review.approve",
      principal: aliceAuthorReviewer,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-solo-ok",
      input: {
        reviewId: "rev-solo",
        expectedCandidate: revSolo,
        expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
        expectedContentHash: soloSub.validation.contentHash,
        validationId: soloSub.validation.validationId,
        explicitSelfReview: true,
        reason: "Solo researcher self-review verified.",
      },
    })) as { response: { data: ReviewApproveOutput } }
    expect(soloApprove.response.data.selfReviewed).toBe(true)
    expect(soloApprove.response.data.reviewMode).toBe("solo-research")
    expect(soloApprove.response.data.approvedHead).toEqual(revSolo)
  })

  it("AC2: concurrent same-base approval race with disjoint ROIs allows strictly ONE winner, rejects loser with STALE_APPROVED_HEAD conflict evidence, replays same-key idempotently, and blocks different-key double-decision", async () => {
    const env = setupWorkspaceEnv()
    const alice = makePrincipal({ actorId: "annotator-alice", actorType: "human" })
    const agent = makePrincipal({ actorId: "agent-seg", actorType: "agent" })
    const bobReviewer = makePrincipal({
      actorId: "reviewer-bob",
      actorType: "human",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })
    const carolReviewer = makePrincipal({
      actorId: "reviewer-carol",
      actorType: "human",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })

    // First approve seg-liver-1@1 so it acts as the shared approved base (r10 equivalent)
    await env.registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-d0",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-base" },
    })
    const sub0 = await submitCandidateFlow({
      registry: env.registry,
      principal: alice,
      draftId: "draft-base",
      candidate: { id: "seg-liver-1", revision: 1 },
      reviewId: "rev-base",
      keyPrefix: "k-r0",
    })
    await env.registry.execute({
      operationId: "review.approve",
      principal: bobReviewer,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-approve-base",
      input: {
        reviewId: "rev-base",
        expectedCandidate: { id: "seg-liver-1", revision: 1 },
        expectedBaseApproved: null,
        expectedContentHash: sub0.validation.contentHash,
        validationId: sub0.validation.validationId,
      },
    })

    // Fork TWO parallel drafts from approved seg-liver-1@1 with completely DISJOINT ROIs!
    await env.registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-draft-a",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-a" },
    })
    await env.registry.execute({
      operationId: "draft.create",
      principal: agent,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-draft-b",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-b" },
    })

    const liver0 = buildMask((x, y, z) => x >= 2 && x < 14 && y >= 2 && y < 14 && z >= 1 && z < 3)
    const tumor10 = buildMask((x, y, z) => x >= 3 && x < 6 && y >= 3 && y < 6 && z === 1)
    const tumor20 = buildMask((x, y, z) => x >= 10 && x < 13 && y >= 10 && y < 13 && z === 2)

    // Draft A edits ONLY Tumor_1 on z=1
    const tumor1A = buildMask((x, y, z) => x >= 3 && x < 7 && y >= 3 && y < 6 && z === 1)
    const candA = env.commitSegRevision({
      draftId: "draft-a",
      expectedHead: { id: "seg-liver-1", revision: 1 },
      liverMask: liver0,
      tumor1Mask: tumor1A,
      tumor2Mask: tumor20,
      actorId: "annotator-alice",
      key: "k-edit-a",
    })
    // Draft B edits ONLY disjoint Tumor_2 on z=2
    const tumor2B = buildMask((x, y, z) => x >= 9 && x < 13 && y >= 10 && y < 13 && z === 2)
    const candB = env.commitSegRevision({
      draftId: "draft-b",
      expectedHead: { id: "seg-liver-1", revision: 1 },
      liverMask: liver0,
      tumor1Mask: tumor10,
      tumor2Mask: tumor2B,
      actorId: "agent-seg",
      key: "k-edit-b",
    })

    const subA = await submitCandidateFlow({
      registry: env.registry,
      principal: alice,
      draftId: "draft-a",
      candidate: candA,
      reviewId: "rev-a",
      keyPrefix: "k-sub-a",
    })
    const subB = await submitCandidateFlow({
      registry: env.registry,
      principal: agent,
      draftId: "draft-b",
      candidate: candB,
      reviewId: "rev-b",
      keyPrefix: "k-sub-b",
    })
    expect(subA.submitted.review.baseApproved).toEqual({ id: "seg-liver-1", revision: 1 })
    expect(subB.submitted.review.baseApproved).toEqual({ id: "seg-liver-1", revision: 1 })

    // Race BOTH approvals concurrently!
    const [resA, resB] = await Promise.allSettled([
      env.registry.execute({
        operationId: "review.approve",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-race-a",
        input: {
          reviewId: "rev-a",
          expectedCandidate: candA,
          expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
          expectedContentHash: subA.validation.contentHash,
          validationId: subA.validation.validationId,
          reason: "Approve Tumor_1 edit",
        },
      }),
      env.registry.execute({
        operationId: "review.approve",
        principal: carolReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-race-b",
        input: {
          reviewId: "rev-b",
          expectedCandidate: candB,
          expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
          expectedContentHash: subB.validation.contentHash,
          validationId: subB.validation.validationId,
          reason: "Approve Tumor_2 edit",
        },
      }),
    ])

    const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled")
    const rejected = [resA, resB].filter((r) => r.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)

    const winnerIsA = resA.status === "fulfilled"
    const winnerData = (
      fulfilled[0] as PromiseFulfilledResult<{
        response: { data: ReviewApproveOutput; receipt?: { operationId: string } }
      }>
    ).value.response.data
    const loserErr = (rejected[0] as PromiseRejectedResult).reason as CoreStoreError

    expect(loserErr.code).toBe("REVISION_CONFLICT")
    expect(loserErr.details).toMatchObject({
      reason: "STALE_APPROVED_HEAD",
      conflictCode: "APPROVED_HEAD_CONFLICT",
      baseApproved: { id: "seg-liver-1", revision: 1 },
      currentApprovedHead: winnerData.approvedHead,
      reviewStatus: "pending",
    })

    // Loser review remains pending with isBaselineStale=true and untouched diff evidence
    const loserReviewId = winnerIsA ? "rev-b" : "rev-a"
    const loserInspect = (await env.registry.execute({
      operationId: "review.inspect",
      principal: bobReviewer,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      input: { reviewId: loserReviewId },
    })) as { response: { data: ReviewInspectOutput } }
    expect(loserInspect.response.data.review.status).toBe("pending")
    expect(loserInspect.response.data.isBaselineStale).toBe(true)
    expect(loserInspect.response.data.isCurrentApprovedHead).toBe(false)
    expect(loserInspect.response.data.currentApprovedHead).toEqual(
      winnerData.approvedHead,
    )

    // Same-key retry on winner returns EXACT original verdict idempotently
    const winnerPrincipal = winnerIsA ? bobReviewer : carolReviewer
    const winnerKey = winnerIsA ? "k-race-a" : "k-race-b"
    const winnerPayload = winnerIsA
      ? {
          reviewId: "rev-a",
          expectedCandidate: candA,
          expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
          expectedContentHash: subA.validation.contentHash,
          validationId: subA.validation.validationId,
          reason: "Approve Tumor_1 edit",
        }
      : {
          reviewId: "rev-b",
          expectedCandidate: candB,
          expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
          expectedContentHash: subB.validation.contentHash,
          validationId: subB.validation.validationId,
          reason: "Approve Tumor_2 edit",
        }

    const replay = (await env.registry.execute({
      operationId: "review.approve",
      principal: winnerPrincipal,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: winnerKey,
      input: winnerPayload,
    })) as { response: { data: ReviewApproveOutput; replayed?: boolean } }
    expect(replay.response.replayed).toBe(true)
    expect(replay.response.data.approvedHead).toEqual(winnerData.approvedHead)
    expect(replay.response.data.decidedAt).toBe(winnerData.decidedAt)
    expect(env.store.listReviewEvents(winnerData.reviewId)).toHaveLength(2)

    // Same-key with DIFFERENT reason -> 409 IDEMPOTENCY_CONFLICT
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: winnerPrincipal,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: winnerKey,
        input: { ...winnerPayload, reason: "Different note" },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    // Different idempotencyKey on already-approved review -> 409 REVIEW_NOT_PENDING (never double-decides!)
    await expect(
      env.registry.execute({
        operationId: "review.approve",
        principal: winnerPrincipal,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-different-key-double-decide",
        input: winnerPayload,
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "REVIEW_NOT_PENDING", currentStatus: "approved" },
    })
  })

  it("AC2 (first approval from null race): two concurrent first-approval candidates from baseApproved=null allow strictly ONE winner", async () => {
    const env = setupWorkspaceEnv()
    const alice = makePrincipal({ actorId: "annotator-alice", actorType: "human" })
    const bobReviewer = makePrincipal({
      actorId: "reviewer-bob",
      actorType: "human",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
      ],
    })

    await env.registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-n1",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-n1" },
    })
    await env.registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-n2",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-n2" },
    })

    const sub1 = await submitCandidateFlow({
      registry: env.registry,
      principal: alice,
      draftId: "draft-n1",
      candidate: { id: "seg-liver-1", revision: 1 },
      reviewId: "rev-n1",
      keyPrefix: "k-sub-n1",
    })
    const sub2 = await submitCandidateFlow({
      registry: env.registry,
      principal: alice,
      draftId: "draft-n2",
      candidate: { id: "seg-liver-1", revision: 1 },
      reviewId: "rev-n2",
      keyPrefix: "k-sub-n2",
    })

    const results = await Promise.allSettled([
      env.registry.execute({
        operationId: "review.approve",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-null-race-1",
        input: {
          reviewId: "rev-n1",
          expectedCandidate: { id: "seg-liver-1", revision: 1 },
          expectedBaseApproved: null,
          expectedContentHash: sub1.validation.contentHash,
          validationId: sub1.validation.validationId,
        },
      }),
      env.registry.execute({
        operationId: "review.approve",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-null-race-2",
        input: {
          reviewId: "rev-n2",
          expectedCandidate: { id: "seg-liver-1", revision: 1 },
          expectedBaseApproved: null,
          expectedContentHash: sub2.validation.contentHash,
          validationId: sub2.validation.validationId,
        },
      }),
    ])

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1)
    const err = (
      results.find((r) => r.status === "rejected") as PromiseRejectedResult
    ).reason as CoreStoreError
    expect(err.code).toBe("REVISION_CONFLICT")
    expect(err.details).toMatchObject({
      reason: "STALE_APPROVED_HEAD",
      expectedBaseApproved: null,
      currentApprovedHead: { id: "seg-liver-1", revision: 1 },
    })
  })

  it("AC3: reject records rationale without mutating approvedHead, partial-adopt opens traceable new draft requiring fresh complete review, and historical verdicts remain distinguishable", async () => {
    const env = setupWorkspaceEnv()
    const alice = makePrincipal({ actorId: "annotator-alice", actorType: "human" })
    const agent = makePrincipal({ actorId: "agent-seg", actorType: "agent" })
    const bobReviewer = makePrincipal({
      actorId: "reviewer-bob",
      actorType: "human",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
        SERVICE_PERMISSIONS.REVIEW_REJECT,
      ],
    })

    // First approve seg-liver-1@1
    await env.registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-d1",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-1" },
    })
    const sub1 = await submitCandidateFlow({
      registry: env.registry,
      principal: alice,
      draftId: "draft-1",
      candidate: { id: "seg-liver-1", revision: 1 },
      reviewId: "rev-1",
      keyPrefix: "k-s1",
    })
    await env.registry.execute({
      operationId: "review.approve",
      principal: bobReviewer,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-a1",
      input: {
        reviewId: "rev-1",
        expectedCandidate: { id: "seg-liver-1", revision: 1 },
        expectedBaseApproved: null,
        expectedContentHash: sub1.validation.contentHash,
        validationId: sub1.validation.validationId,
      },
    })

    // Agent submits candidate editing both Tumor_1 and Tumor_2
    await env.registry.execute({
      operationId: "draft.create",
      principal: agent,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-d-agent",
      input: { base: { id: "seg-liver-1", revision: 1 }, draftId: "draft-agent" },
    })
    const liver0 = buildMask((x, y, z) => x >= 2 && x < 14 && y >= 2 && y < 14 && z >= 1 && z < 3)
    const tumor1Agent = buildMask((x, y, z) => x >= 3 && x < 7 && y >= 3 && y < 6 && z === 1)
    const tumor2Agent = buildMask((x, y, z) => x >= 9 && x < 13 && y >= 10 && y < 13 && z === 2)
    const candAgent = env.commitSegRevision({
      draftId: "draft-agent",
      expectedHead: { id: "seg-liver-1", revision: 1 },
      liverMask: liver0,
      tumor1Mask: tumor1Agent,
      tumor2Mask: tumor2Agent,
      actorId: "agent-seg",
      key: "k-edit-agent",
    })
    await submitCandidateFlow({
      registry: env.registry,
      principal: agent,
      draftId: "draft-agent",
      candidate: candAgent,
      reviewId: "rev-agent",
      keyPrefix: "k-sub-agent",
    })

    // Reject with blank reason -> 400 INVALID_ARGUMENT
    await expect(
      env.registry.execute({
        operationId: "review.reject",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-rej-blank",
        input: { reviewId: "rev-agent", reason: "   " },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // Reject with real rationale -> status="rejected", approvedHead stays seg-liver-1@1
    const rejRes = (await env.registry.execute({
      operationId: "review.reject",
      principal: bobReviewer,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-rej-1",
      input: {
        reviewId: "rev-agent",
        reason: "Tumor_1 over-segmented; adopt Tumor_2 only in a fresh draft.",
      },
    })) as { response: { data: ReviewRejectOutput } }
    expect(rejRes.response.data.decision).toBe("rejected")
    expect(rejRes.response.data.decidedBy).toBe("reviewer-bob")
    expect(rejRes.response.data.currentApprovedHead).toEqual({
      id: "seg-liver-1",
      revision: 1,
    })
    expect(env.store.getApprovedHead("seg-liver-1")).toEqual({
      id: "seg-liver-1",
      revision: 1,
    })

    // Different idempotencyKey cannot re-approve or re-reject rejected review
    await expect(
      env.registry.execute({
        operationId: "review.reject",
        principal: bobReviewer,
        workspaceId: "ws-ms35-core",
        projectId: "proj-liver",
        idempotencyKey: "k-rej-2",
        input: { reviewId: "rev-agent", reason: "Second reject attempt" },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { reason: "REVIEW_NOT_PENDING", currentStatus: "rejected" },
    })

    // Partial-adopt: open new draft from live approvedHead recording adoptedFromReviewId provenance
    const adoptRes = (await env.registry.execute({
      operationId: "review.adoptToDraft",
      principal: alice,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-adopt-1",
      input: {
        reviewId: "rev-agent",
        draftId: "draft-partial-adopt",
        adoptedSegmentIds: ["seg-3-tumor2"],
        note: "Adopting Tumor_2 refinement only from rev-agent",
      },
    })) as { response: { data: ReviewAdoptToDraftOutput } }
    expect(adoptRes.response.data.base).toEqual({ id: "seg-liver-1", revision: 1 })
    expect(adoptRes.response.data.draft.adoptedFromReviewId).toBe("rev-agent")
    expect(adoptRes.response.data.draft.adoptedFromCandidate).toEqual(candAgent)
    expect(adoptRes.response.data.draft.adoptedSegmentIds).toEqual([
      "seg-3-tumor2",
    ])
    // approvedHead MUST still be unchanged!
    expect(env.store.getApprovedHead("seg-liver-1")).toEqual({
      id: "seg-liver-1",
      revision: 1,
    })

    // Researcher applies only Tumor_2 edit in the new draft and submits a fresh complete candidate
    const tumor10 = buildMask((x, y, z) => x >= 3 && x < 6 && y >= 3 && y < 6 && z === 1)
    const candAdopted = env.commitSegRevision({
      draftId: "draft-partial-adopt",
      expectedHead: { id: "seg-liver-1", revision: 1 },
      liverMask: liver0,
      tumor1Mask: tumor10,
      tumor2Mask: tumor2Agent,
      actorId: "annotator-alice",
      key: "k-edit-adopted",
    })
    const subAdopted = await submitCandidateFlow({
      registry: env.registry,
      principal: alice,
      draftId: "draft-partial-adopt",
      candidate: candAdopted,
      reviewId: "rev-adopted",
      keyPrefix: "k-sub-adopted",
    })
    expect(subAdopted.submitted.review.adoptedFromReviewId).toBe("rev-agent")
    expect(subAdopted.submitted.review.adoptedFromCandidate).toEqual(candAgent)
    expect(subAdopted.submitted.review.adoptedSegmentIds).toEqual([
      "seg-3-tumor2",
    ])

    // Bob approves the fresh complete candidate -> approvedHead advances to candAdopted!
    await env.registry.execute({
      operationId: "review.approve",
      principal: bobReviewer,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      idempotencyKey: "k-approve-adopted",
      input: {
        reviewId: "rev-adopted",
        expectedCandidate: candAdopted,
        expectedBaseApproved: { id: "seg-liver-1", revision: 1 },
        expectedContentHash: subAdopted.validation.contentHash,
        validationId: subAdopted.validation.validationId,
      },
    })

    // Historical auditability: rev-1 is past approved (isCurrentApprovedHead=false), rev-adopted is current!
    const headQuery = (await env.registry.execute({
      operationId: "review.getApprovedHead",
      principal: alice,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      input: { artifactId: "seg-liver-1" },
    })) as { response: { data: ReviewGetApprovedHeadOutput } }
    expect(headQuery.response.data.approvedHead).toEqual(candAdopted)
    expect(headQuery.response.data.approvalHistory).toHaveLength(2)
    expect(headQuery.response.data.approvalHistory[0]).toMatchObject({
      reviewId: "rev-1",
      candidate: { id: "seg-liver-1", revision: 1 },
      isCurrentApprovedHead: false,
    })
    expect(headQuery.response.data.approvalHistory[1]).toMatchObject({
      reviewId: "rev-adopted",
      candidate: candAdopted,
      isCurrentApprovedHead: true,
    })

    const oldReviewInspect = (await env.registry.execute({
      operationId: "review.inspect",
      principal: alice,
      workspaceId: "ws-ms35-core",
      projectId: "proj-liver",
      input: { reviewId: "rev-1" },
    })) as { response: { data: ReviewInspectOutput } }
    expect(oldReviewInspect.response.data.review.status).toBe("approved")
    expect(oldReviewInspect.response.data.isCurrentApprovedHead).toBe(false)
    expect(oldReviewInspect.response.data.currentApprovedHead).toEqual(candAdopted)
  })
})
