import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationPayloadSchema,
  applyProviderDownsampleMapping,
  checkObservationWriteEligibility,
  montagePixelToLps,
  pixelToLps,
  validate3DScreenshotPointPromotion,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import { registerBuiltinAnnotationOperations } from "../src/annotation-operations.js"
import { registerBuiltinCommentOperations } from "../src/comment-operations.js"
import { CoreStoreError } from "../src/errors.js"
import {
  type ObservationWorkerAdapter,
  registerBuiltinObservationOperations,
} from "../src/obs-operations.js"
import { OperationRegistry } from "../src/operation-registry.js"
import { registerBuiltinRunOperations } from "../src/run-operations.js"
import { registerBuiltinSegmentOpsOperations } from "../src/segment-ops-operations.js"
import { CURRENT_STORE_SCHEMA_VERSION } from "../src/migrations.js"
import { WorkspaceStore } from "../src/store.js"

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function makeFakePngBytes(seed: string, padBytes = 0): Uint8Array {
  const header = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const body = new TextEncoder().encode(`ms40-png-${seed}`)
  const combined = new Uint8Array(header.length + body.length + padBytes)
  combined.set(header, 0)
  combined.set(body, header.length)
  return combined
}

function makeTestGrid(
  frameId = "frame-ms40-core",
  dims: [number, number, number] = [16, 12, 8],
): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: dims,
    voxelToWorld: [
      1, 0, 0, -20,
      0, 1, 0, -10,
      0, 0, 2, -5,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

describe("MS-40 Core Multi-Scale Observation, Safety Guards, Budgets & Security", () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
  })

  function setupHarness(options?: { readonly pngPadBytes?: number }) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms40-core-obs-"))
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms40-core",
    })
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })

    const gridA = makeTestGrid("frame-a")
    const gridB = makeTestGrid("frame-b")
    const volBytes = new Uint8Array(16 * 12 * 8 * 2)

    const volA = store.putVolume({
      projectId: "proj-a",
      artifactId: "vol-a",
      name: "Volume A",
      actorId: "seed-actor",
      idempotencyKey: "seed-vol-a",
      grid: gridA,
      bytes: volBytes,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      intensityUnit: "HU",
    })

    const volB = store.putVolume({
      projectId: "proj-b",
      artifactId: "vol-b",
      name: "Volume B",
      actorId: "seed-actor",
      idempotencyKey: "seed-vol-b",
      grid: gridB,
      bytes: volBytes,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      intensityUnit: "HU",
    })

    const volARef = { id: volA.revision.id, revision: volA.revision.revision }
    const volBRef = { id: volB.revision.id, revision: volB.revision.revision }

    const segGridA: RegularGrid = { ...gridA, dtype: "uint8" }
    const dummySegBytes = new TextEncoder().encode("dummy-seg-ms40")
    const dummySha = sha256Hex(dummySegBytes)
    const emptySha = sha256Hex(new Uint8Array(0))
    const makeSegPayload = (segs: Array<{ id: string; num: number; label: string }>) =>
      SegmentationPayloadSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        kind: "segmentation",
        targetVolume: volARef,
        grid: segGridA,
        regularGrid: segGridA,
        overlapPolicy: "allow-overlap",
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceSeg: {
          sopInstanceUid: "1.2.826.0.1.3680043.8.498.9001",
          seriesInstanceUid: "1.2.826.0.1.3680043.8.498.9002",
          studyInstanceUid: "1.2.826.0.1.3680043.8.498.9003",
          frameOfReferenceUid: "frame-a",
          transferSyntaxUid: "1.2.840.10008.1.2.1",
          segmentationType: "BINARY",
          frameCount: 0,
          sourceFileName: "seg.dcm",
          sourceSha256: dummySha,
          sourceByteLength: dummySegBytes.byteLength,
          rawAsset: {
            assetId: `asset-${dummySha}`,
            sha256: dummySha,
            mediaType: "application/dicom",
            byteLength: dummySegBytes.byteLength,
          },
        },
        segmentCount: segs.length,
        segments: segs.map((s) => ({
          segmentId: s.id,
          segmentNumber: s.num,
          label: s.label,
          voxelCount: 0,
          volumeMm3: 0,
          volumeMl: 0,
          bboxIjk: null,
          nonEmptySlices: [],
          nonEmptySliceCount: 0,
          referencedFrameCount: 0,
          zeroFilledSliceCount: 8,
          sliceDigestsSha256: [],
          logicalMaskSha256: emptySha,
          objectDigestSha256: emptySha,
          checkpointAssetId: null,
          checkpointAsset: null,
          checkpointIndex: {
            schemaVersion: SCHEMA_VERSION,
            encodingVersion: 1,
            codec: "zstd",
            compressionLevel: 1,
            chunkDepthZ: 8,
            bitOrder: "little",
            referenceGrid: segGridA,
            segmentNumber: s.num,
            segmentLabel: s.label,
            empty: true,
            voxelCount: 0,
            bboxXYZ: null,
            localDimsXYZ: [0, 0, 0],
            rowStrideBytes: 0,
            logicalMaskSha256: emptySha,
            payloadSha256: null,
            payloadByteLength: 0,
            indexByteLength: 0,
            chunkCount: 0,
            chunks: [],
          },
          sourceFrameCount: 0,
          sourceSopReferences: [],
        })),
        overlapSummary: [],
        contentDigestSha256: emptySha,
        segmentationLogicalDigestSha256: emptySha,
      })

    const segA = store.putArtifact({
      projectId: "proj-a",
      artifactId: "seg-a",
      kind: "segmentation",
      name: "Seg A",
      actorId: "seed-actor",
      idempotencyKey: "seed-seg-a",
      operationName: "segmentation.import",
      bytes: dummySegBytes,
      mediaType: "application/dicom",
      assetRole: "source-seg",
      spatial: segGridA.spatial,
      payload: makeSegPayload([
        { id: "seg-liver", num: 1, label: "Liver" },
        { id: "seg-tumor", num: 2, label: "Tumor_1" },
      ]),
    })

    const padBytes = options?.pngPadBytes ?? 0
    const seenSegmentIdsByOp: Record<string, string[][]> = {
      overview: [],
      montage: [],
      overlay: [],
    }

    const adapter: ObservationWorkerAdapter = {
      async executeImageOverview(req) {
        seenSegmentIdsByOp.overview.push((req.segments ?? []).map((s) => s.segmentId))
        const ds = req.downsampleFactor ?? 2
        const rw = Math.max(1, Math.round(16 / ds))
        const rh = Math.max(1, Math.round(12 / ds))
        const ps = req.providerDownsampleScale ?? 1
        const dw = Math.max(1, Math.round(rw * ps))
        const dh = Math.max(1, Math.round(rh * ps))
        const png = makeFakePngBytes(`ov-${dw}x${dh}`, padBytes)
        const fileName = "ov.png"
        writeFileSync(join(req.outputDir, fileName), png)
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            stagedPngFileName: fileName,
            pngSha256: sha256Hex(png),
            pngByteLength: png.byteLength,
            mediaType: "image/png",
            frameId: "frame-a",
            dimensionsXYZ: [16, 12, 8],
            spacingMm: [1, 1, 2],
            orientation: {
              axisDirectionsLPS: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
              anatomicalOrientationCode: "LPS",
              oblique: false,
            },
            physicalCoverageMinLPS: [-20, -10, -5],
            physicalCoverageMaxLPS: [-5, 1, 9],
            physicalExtentMm: [15, 11, 14],
            plane: req.plane,
            representativeSliceIndex: req.representativeSliceIndex ?? 4,
            downsampleFactor: ds,
            sliceStride: req.sliceStride ?? 2,
            coveredSliceIndices: [0, 2, 4, 6],
            totalSlicesAlongPlane: 8,
            segmentBoundingBoxes: (req.segments ?? []).map((s) => ({
              segmentId: s.segmentId,
              segmentNumber: s.segmentNumber,
              label: s.label,
              voxelCount: 0,
              bboxIjk: null,
              physicalMinLPS: null,
              physicalMaxLPS: null,
              centroidLPS: null,
            })),
            renderedWidthPx: rw,
            renderedHeightPx: rh,
            widthPx: dw,
            heightPx: dh,
            deliveredWidthPx: dw,
            deliveredHeightPx: dh,
            providerDownsampleRatio: ps,
            providerDownsampleScale: ps,
            pixelConvention: "zero-based pixel center",
            originLPS: [-20, -10, 3],
            stepULPS: [ds / ps, 0, 0],
            stepVLPS: [0, ds / ps, 0],
            transformsApplied: {
              rotateDeg: req.rotateDeg,
              flipHorizontal: req.flipHorizontal,
              flipVertical: req.flipVertical,
              scaleFactor: 1 / ds,
              downsampleFactor: ds,
              providerDownsampleScale: ps,
            },
            windowWidth: 400,
            windowLevel: 40,
            isNativeResolution: false,
            suitableForPreciseWrite: false,
          },
        }
      },
      async executeImageMontage(req) {
        seenSegmentIdsByOp.montage.push((req.segments ?? []).map((s) => s.segmentId))
        const cols = req.columns ?? Math.ceil(Math.sqrt(req.sliceIndices.length))
        const rows = req.rows ?? Math.ceil(req.sliceIndices.length / cols)
        const tw = Math.max(1, Math.round(16 / req.downsampleFactor))
        const th = Math.max(1, Math.round(12 / req.downsampleFactor))
        const rw = cols * tw
        const rh = rows * th
        const ps = req.providerDownsampleScale ?? 1
        const dw = Math.max(1, Math.round(rw * ps))
        const dh = Math.max(1, Math.round(rh * ps))
        const png = makeFakePngBytes(`mt-${req.sliceIndices.join("-")}`, padBytes)
        const fileName = "mt.png"
        writeFileSync(join(req.outputDir, fileName), png)
        const tiles = req.sliceIndices.map((sIdx, idx) => {
          const missing = sIdx < 0 || sIdx >= 8
          const row = Math.floor(idx / cols)
          const col = idx % cols
          const dtW = Math.max(1, Math.round(tw * ps))
          const dtH = Math.max(1, Math.round(th * ps))
          return {
            tileIndex: idx,
            row,
            col,
            pixelRect: { x: col * dtW, y: row * dtH, width: dtW, height: dtH },
            renderedPixelRect: { x: col * tw, y: row * th, width: tw, height: th },
            plane: req.plane,
            sliceIndex: sIdx,
            missingFrame: missing,
            clipped: missing,
            actualVoxelBounds: {
              xRange: [0, missing ? 0 : 16] as [number, number],
              yRange: [0, missing ? 0 : 12] as [number, number],
              zRange: [sIdx, missing ? sIdx : sIdx + 1] as [number, number],
            },
            requestedVoxelBounds: {
              xRange: [0, 16] as [number, number],
              yRange: [0, 12] as [number, number],
              zRange: [sIdx, sIdx + 1] as [number, number],
            },
            pixelConvention: "zero-based pixel center" as const,
            originLPS: [-20, -10, -5 + 2 * sIdx] as [number, number, number],
            stepULPS: [req.downsampleFactor / ps, 0, 0] as [number, number, number],
            stepVLPS: [0, req.downsampleFactor / ps, 0] as [number, number, number],
            transformApplied: {
              flipHorizontal: req.flipHorizontal,
              flipVertical: req.flipVertical,
              flipX: req.flipHorizontal,
              flipY: req.flipVertical,
              rotateDeg: req.rotateDeg,
              zoom: req.scaleFactor,
              scaleFactor: req.scaleFactor / req.downsampleFactor,
              downsampleFactor: req.downsampleFactor,
              cropOriginPx: [0, 0] as [number, number],
              providerDownsampleScale: ps,
            },
            suitableForPreciseWrite: !missing && req.downsampleFactor === 1 && ps === 1,
            isNativeResolution: !missing && req.downsampleFactor === 1 && ps === 1,
          }
        })
        const missingCount = tiles.filter((t) => t.missingFrame).length
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            stagedPngFileName: fileName,
            pngSha256: sha256Hex(png),
            pngByteLength: png.byteLength,
            mediaType: "image/png",
            plane: req.plane,
            columns: cols,
            rows,
            gutterPx: req.gutterPx,
            tileCount: tiles.length,
            validTileCount: tiles.length - missingCount,
            missingFrameCount: missingCount,
            sliceIndices: req.sliceIndices,
            stride: req.stride ?? null,
            renderedWidthPx: rw,
            renderedHeightPx: rh,
            widthPx: dw,
            heightPx: dh,
            deliveredWidthPx: dw,
            deliveredHeightPx: dh,
            providerDownsampleRatio: ps,
            providerDownsampleScale: ps,
            downsampleFactor: req.downsampleFactor,
            windowWidth: 400,
            windowLevel: 40,
            frameId: "frame-a",
            suitableForPreciseWrite:
              missingCount === 0 && req.downsampleFactor === 1 && ps === 1,
            isNativeResolution:
              missingCount === 0 && req.downsampleFactor === 1 && ps === 1,
            tiles,
            ...(req.segments
              ? {
                  visibleSegments: req.segments.map((s) => ({
                    segmentId: s.segmentId,
                    segmentNumber: s.segmentNumber,
                    label: s.label,
                    colorRgb: [46, 204, 113] as [number, number, number],
                    opacity: req.opacity,
                    hitPixelCount: 0,
                  })),
                }
              : {}),
          },
        }
      },
      async executeImageSlice(req) {
        const png = makeFakePngBytes(`slice-${req.plane}-${req.sliceIndex}`, padBytes)
        const fileName = "slice.png"
        writeFileSync(join(req.outputDir, fileName), png)
        const missing = req.sliceIndex < 0 || req.sliceIndex >= 8
        const ds = req.downsampleFactor ?? 1
        const ps = req.providerDownsampleScale ?? 1
        const w = Math.max(1, Math.round((16 / ds) * ps))
        const h = Math.max(1, Math.round((12 / ds) * ps))
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            stagedPngFileName: fileName,
            pngSha256: sha256Hex(png),
            pngByteLength: png.byteLength,
            mediaType: "image/png",
            widthPx: w,
            heightPx: h,
            renderedWidthPx: Math.max(1, Math.round(16 / ds)),
            renderedHeightPx: Math.max(1, Math.round(12 / ds)),
            deliveredWidthPx: w,
            deliveredHeightPx: h,
            providerDownsampleRatio: ps,
            providerDownsampleScale: ps,
            downsampleFactor: ds,
            isNativeResolution: !missing && ds === 1 && ps === 1,
            suitableForPreciseWrite: !missing && ds === 1 && ps === 1,
            pixelConvention: "zero-based pixel center",
            originLPS: [-20, -10, -5 + 2 * req.sliceIndex],
            stepULPS: [ds / ps, 0, 0],
            stepVLPS: [0, ds / ps, 0],
            plane: req.plane,
            sliceIndex: req.sliceIndex,
            actualVoxelBounds: {
              xRange: [0, 16],
              yRange: [0, 12],
              zRange: [req.sliceIndex, req.sliceIndex + 1],
            },
            requestedVoxelBounds: {
              xRange: [0, 16],
              yRange: [0, 12],
              zRange: [req.sliceIndex, req.sliceIndex + 1],
            },
            clipped: missing,
            missingFrameFlag: missing,
            transformsApplied: {
              rotateDeg: req.rotateDeg,
              flipHorizontal: req.flipHorizontal,
              flipVertical: req.flipVertical,
              scaleFactor: req.scaleFactor / ds,
              downsampleFactor: ds,
              providerDownsampleScale: ps,
            },
            windowWidth: 400,
            windowLevel: 40,
            frameId: "frame-a",
          },
        }
      },
      async executeImageCrop(req) {
        const w0 = req.sizePx ? req.sizePx[0] : req.crop ? req.crop.uRange[1] - req.crop.uRange[0] : 8
        const h0 = req.sizePx ? req.sizePx[1] : req.crop ? req.crop.vRange[1] - req.crop.vRange[0] : 8
        const ds = req.downsampleFactor ?? 1
        const ps = req.providerDownsampleScale ?? 1
        const rw = Math.max(1, Math.round(w0 / ds))
        const rh = Math.max(1, Math.round(h0 / ds))
        const dw = Math.max(1, Math.round(rw * ps))
        const dh = Math.max(1, Math.round(rh * ps))
        const png = makeFakePngBytes(`crop-${req.plane}-${dw}x${dh}`, padBytes)
        const fileName = `crop-${req.plane}.png`
        writeFileSync(join(req.outputDir, fileName), png)
        const sIdx = req.sliceIndex ?? 3
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            stagedPngFileName: fileName,
            pngSha256: sha256Hex(png),
            pngByteLength: png.byteLength,
            mediaType: "image/png",
            widthPx: dw,
            heightPx: dh,
            renderedWidthPx: rw,
            renderedHeightPx: rh,
            deliveredWidthPx: dw,
            deliveredHeightPx: dh,
            providerDownsampleRatio: ps,
            providerDownsampleScale: ps,
            downsampleFactor: ds,
            isNativeResolution: ds === 1 && ps === 1,
            suitableForPreciseWrite: ds === 1 && ps === 1,
            cropBoundsPx: { uRange: [0, w0], vRange: [0, h0] },
            cropBoundsIjk: [0, w0, 0, h0, sIdx, sIdx + 1],
            pixelConvention: "zero-based pixel center",
            originLPS: [-20, -10, -5 + 2 * sIdx],
            stepULPS: [ds / ps, 0, 0],
            stepVLPS: [0, ds / ps, 0],
            plane: req.plane,
            sliceIndex: sIdx,
            actualVoxelBounds: {
              xRange: [0, w0],
              yRange: [0, h0],
              zRange: [sIdx, sIdx + 1],
            },
            requestedVoxelBounds: {
              xRange: [0, w0],
              yRange: [0, h0],
              zRange: [sIdx, sIdx + 1],
            },
            clipped: false,
            missingFrameFlag: false,
            transformsApplied: {
              rotateDeg: req.rotateDeg,
              flipHorizontal: req.flipHorizontal,
              flipVertical: req.flipVertical,
              scaleFactor: req.scaleFactor / ds,
              downsampleFactor: ds,
              providerDownsampleScale: ps,
            },
            windowWidth: 400,
            windowLevel: 40,
            frameId: "frame-a",
          },
        }
      },
      async executeImageSample(req) {
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            frameId: "frame-a",
            unit: "HU",
            displayWindowLevelApplied: false,
            samples: (req.pointsLPS ?? []).map((p) => ({
              queryKind: "lps" as const,
              worldLPS: p,
              voxelIjk: [4, 4, 3] as [number, number, number],
              continuousVoxelIjk: [4, 4, 3] as [number, number, number],
              inBounds: true,
              rawValue: 1064,
              calibratedValue: 40,
              rescaleSlope: 1,
              rescaleIntercept: -1024,
              unit: "HU",
            })),
          },
        }
      },
      async executeSegmentationOverlay(req) {
        seenSegmentIdsByOp.overlay.push(req.segments.map((s) => s.segmentId))
        const png = makeFakePngBytes(`ovl-${req.plane}-${req.sliceIndex ?? 0}`, padBytes)
        const fileName = "overlay.png"
        writeFileSync(join(req.outputDir, fileName), png)
        const sIdx = req.sliceIndex ?? 0
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            stagedPngFileName: fileName,
            pngSha256: sha256Hex(png),
            pngByteLength: png.byteLength,
            mediaType: "image/png",
            widthPx: 16,
            heightPx: 12,
            pixelConvention: "zero-based pixel center",
            originLPS: [-20, -10, -5 + 2 * sIdx],
            stepULPS: [1, 0, 0],
            stepVLPS: [0, 1, 0],
            plane: req.plane,
            sliceIndex: sIdx,
            actualVoxelBounds: {
              xRange: [0, 16],
              yRange: [0, 12],
              zRange: [sIdx, sIdx + 1],
            },
            requestedVoxelBounds: {
              xRange: [0, 16],
              yRange: [0, 12],
              zRange: [sIdx, sIdx + 1],
            },
            clipped: false,
            missingFrameFlag: false,
            transformsApplied: {
              rotateDeg: req.rotateDeg,
              flipHorizontal: req.flipHorizontal,
              flipVertical: req.flipVertical,
              scaleFactor: req.scaleFactor,
            },
            windowWidth: 400,
            windowLevel: 40,
            frameId: "frame-a",
            visibleSegments: req.segments.map((s) => ({
              segmentId: s.segmentId,
              segmentNumber: s.segmentNumber,
              label: s.label,
              colorRgb: [46, 204, 113] as [number, number, number],
              opacity: req.opacity,
              hitPixelCount: 0,
            })),
            hitCountsOnSlice: Object.fromEntries(
              req.segments.map((s) => [s.segmentId, 0]),
            ),
            overlapPixelCount: 0,
          },
        }
      },
    }

    const registry = new OperationRegistry({
      resolveStore: () => store,
      listWorkspaceIds: () => ["ws-ms40-core"],
    })
    registerBuiltinObservationOperations(registry, {
      observationWorkerAdapter: adapter,
    })
    registerBuiltinRunOperations(registry)
    registerBuiltinCommentOperations(registry)
    registerBuiltinAnnotationOperations(registry, {
      annotationWorkerAdapter: {
        executeAnnotationApplyStroke: async () => {
          throw new Error("Worker must not be called for ineligible observations!")
        },
      },
    })
    registerBuiltinSegmentOpsOperations(registry)

    cleanups.push(() => {
      store.close()
      rmSync(wsDir, { recursive: true, force: true })
    })

    const fullPrincipal: AuthPrincipal = {
      schemaVersion: SCHEMA_VERSION,
      actorId: "agent-ms40",
      actorType: "agent",
      principalKind: "cli",
      allowedWorkspaces: ["ws-ms40-core"],
      allowedProjects: ["proj-a", "proj-b"],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.ASSET_READ,
        SERVICE_PERMISSIONS.COMMENT_READ,
        SERVICE_PERMISSIONS.COMMENT_WRITE,
        SERVICE_PERMISSIONS.COMMENT_DISPATCH,
      ],
    }

    const segARef = { id: segA.revision.id, revision: segA.revision.revision }
    return {
      store,
      registry,
      volA: { ref: volARef },
      volB: { ref: volBRef },
      segA: { ref: segARef },
      fullPrincipal,
      seenSegmentIdsByOp,
    }
  }

  it("verifies pure TS mapping helpers, 3D screenshot guard, and write-eligibility guard", () => {
    const base = {
      widthPx: 16,
      heightPx: 12,
      originLPS: [-20, -10, 1] as [number, number, number],
      stepULPS: [1, 0, 0] as [number, number, number],
      stepVLPS: [0, 1, 0] as [number, number, number],
    }
    const ds = applyProviderDownsampleMapping(base, 8, 6)
    expect(ds.isDownsampled).toBe(true)
    expect(ds.suitableForPreciseWrite).toBe(false)
    // Center of pixel (0, 0) in 2x downsampled image corresponds to source (0.5, 0.5)
    expect(pixelToLps(ds, 0, 0)).toEqual([-19.5, -9.5, 1])

    // Montage tile mapping: valid vs missing vs gutter
    const montage = {
      tiles: [
        {
          tileIndex: 0,
          row: 0,
          col: 0,
          pixelRect: { x: 0, y: 0, width: 8, height: 6 },
          plane: "axial" as const,
          sliceIndex: -1,
          missingFrame: true,
          originLPS: [-20, -10, -7] as [number, number, number],
          stepULPS: [1, 0, 0] as [number, number, number],
          stepVLPS: [0, 1, 0] as [number, number, number],
          suitableForPreciseWrite: false,
        },
        {
          tileIndex: 1,
          row: 0,
          col: 1,
          pixelRect: { x: 10, y: 0, width: 8, height: 6 },
          plane: "axial" as const,
          sliceIndex: 3,
          missingFrame: false,
          originLPS: [-20, -10, 1] as [number, number, number],
          stepULPS: [1, 0, 0] as [number, number, number],
          stepVLPS: [0, 1, 0] as [number, number, number],
          suitableForPreciseWrite: true,
        },
      ],
    }
    const miss = montagePixelToLps(montage, 2, 2)
    expect(miss.ok).toBe(false)
    if (!miss.ok) expect(miss.reason).toBe("MISSING_FRAME")

    const gutter = montagePixelToLps(montage, 8.8, 2)
    expect(gutter.ok).toBe(false)
    if (!gutter.ok) expect(gutter.reason).toBe("OUT_OF_TILE_BOUNDS")

    const hit = montagePixelToLps(montage, 13, 4)
    expect(hit.ok).toBe(true)
    if (hit.ok) {
      expect(hit.tileIndex).toBe(1)
      expect(hit.worldLPS).toEqual([-17, -6, 1])
    }

    // 3D screenshot without depth or pick ray hit MUST fail closed
    const bad3d = validate3DScreenshotPointPromotion({
      sourceKind: "3d-screenshot",
      screenPointPx: [120, 80],
      hasDepthOrPickRay: false,
    })
    expect(bad3d.ok).toBe(false)
    if (!bad3d.ok) expect(bad3d.reason).toBe("UNGROUNDED_3D_SCREENSHOT")

    const ok3d = validate3DScreenshotPointPromotion({
      sourceKind: "3d-screenshot",
      screenPointPx: [120, 80],
      hasPickRayHit: true,
      pickRayHitLPS: [-12, -4, 3],
    })
    expect(ok3d.ok).toBe(true)

    // Write-eligibility guard checks
    expect(
      checkObservationWriteEligibility({ samplingScale: "overview" }).ok,
    ).toBe(false)
    expect(
      checkObservationWriteEligibility({ missingFrame: true }).ok,
    ).toBe(false)
    expect(
      checkObservationWriteEligibility({ downsampleFactor: 2 }).ok,
    ).toBe(false)
    expect(
      checkObservationWriteEligibility({ providerDownsampleScale: 0.5 }).ok,
    ).toBe(false)
    expect(
      checkObservationWriteEligibility({
        sourceKind: "3d-screenshot",
        hasDepthBuffer: false,
        hasPickRayHit: false,
      }).ok,
    ).toBe(false)
    expect(
      checkObservationWriteEligibility({
        sourceKind: "2d-crop",
        samplingScale: "crop",
        missingFrameFlag: false,
        suitableForPreciseWrite: true,
        isNativeResolution: true,
        downsampleFactor: 1,
        providerDownsampleScale: 1,
      }).ok,
    ).toBe(true)
  })

  it("accumulates per-run observation budget (frames, pixels, bytes, elapsedMs) on SQLite v8 and returns narrowingOptions + uncoveredRange on cap exceedance", async () => {
    const { store, registry, volA, fullPrincipal } = setupHarness({
      pngPadBytes: 256,
    })
    expect(CURRENT_STORE_SCHEMA_VERSION).toBeGreaterThanOrEqual(8)
    expect(store.verifyWorkspace().ok).toBe(true)

    const createdRun = await registry.execute({
      operationId: "run.create",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      idempotencyKey: "run-budget-1",
      input: {
        runId: "run-obs-budget",
        title: "MS-40 Observation Budget Test",
        inputRevisions: [{ role: "volume", artifact: volA.ref }],
        budget: {
          maxObservations: 10,
          maxObservationFrames: 5,
          maxObservationPixels: 1200,
          maxObservationBytes: 2000,
          maxObservationElapsedMs: 60_000,
        },
      },
    })
    expect(createdRun.kind).toBe("sync")

    // 1. Overview (1 frame, 8*6=48 px)
    const ovRes = await registry.execute({
      operationId: "image.overview",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      input: {
        volume: volA.ref,
        plane: "axial",
        downsampleFactor: 2,
        runId: "run-obs-budget",
      },
    })
    expect(ovRes.kind).toBe("sync")
    const ovData = (ovRes as { response: { data: any } }).response.data
    expect(ovData.suitableForPreciseWrite).toBe(false)
    expect(ovData.observationViewState.independent).toBe(true)
    expect(ovData.observationViewState.userViewportMutated).toBe(false)
    expect(ovData.runAccounting.delta.frames).toBe(1)
    expect(ovData.runAccounting.delta.pixels).toBe(48)
    expect(ovData.runAccounting.delta.bytes).toBeGreaterThan(256)
    expect(ovData.runAccounting.delta.elapsedMs).toBeGreaterThanOrEqual(1)

    // 2. Montage with 3 slices (3 frames -> total 4 frames <= 5)
    const mtRes = await registry.execute({
      operationId: "image.montage",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      input: {
        volume: volA.ref,
        plane: "axial",
        startSlice: 2,
        count: 3,
        stride: 1,
        downsampleFactor: 2,
        runId: "run-obs-budget",
      },
    })
    const mtData = (mtRes as { response: { data: any } }).response.data
    expect(mtData.runAccounting.cumulative.frames).toBe(4)
    expect(mtData.runAccounting.remaining.frames).toBe(1)

    // 3. Exceed maxObservationFrames by requesting 3 more montage tiles (4 + 3 = 7 > 5)
    let frameErr: CoreStoreError | null = null
    try {
      await registry.execute({
        operationId: "image.montage",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: fullPrincipal,
        input: {
          volume: volA.ref,
          plane: "axial",
          sliceIndices: [5, 6, 7],
          runId: "run-obs-budget",
        },
      })
    } catch (err) {
      frameErr = err as CoreStoreError
    }
    expect(frameErr).toBeInstanceOf(CoreStoreError)
    expect(frameErr!.code).toBe("LIMIT_EXCEEDED")
    const details = frameErr!.details as any
    expect(details.reason).toBe("OBSERVATION_BUDGET_EXCEEDED")
    expect(details.exceededBudgetField).toBe("maxObservationFrames")
    expect(details.narrowingOptions.length).toBeGreaterThanOrEqual(2)
    expect(details.narrowingOptions.some((o: any) => o.kind === "reduce_tile_count")).toBe(true)
    expect(details.uncoveredRange.uncoveredSliceIndices).toEqual([5, 6, 7])
    expect(details.uncoveredRange.reason).toBe("BUDGET_EXCEEDED")

    // 4. Verify run.inspect exposes full observationLedger bill and failed request did NOT increment counters
    const inspectRes = await registry.execute({
      operationId: "run.inspect",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      input: { runId: "run-obs-budget" },
    })
    const snap = (inspectRes as { response: { data: any } }).response.data
    expect(snap.observationLedger.totals.observations).toBe(2)
    expect(snap.observationLedger.totals.frames).toBe(4)
    expect(snap.observationLedger.totals.bytes).toBeGreaterThan(512)
    expect(snap.observationLedger.totals.elapsedMs).toBeGreaterThanOrEqual(2)
    expect(snap.observationLedger.entries).toHaveLength(2)
    expect(snap.run.budgetUsage.observationFramesUsed).toBe(4)
    expect(store.verifyWorkspace().ok).toBe(true)

    // 5. Exceed maxObservationBytes on a tight byte-capped run
    await registry.execute({
      operationId: "run.create",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      idempotencyKey: "run-bytes-cap",
      input: {
        runId: "run-byte-cap",
        title: "Tight Byte Budget",
        inputRevisions: [{ role: "volume", artifact: volA.ref }],
        budget: { maxObservationBytes: 100 },
      },
    })
    await expect(
      registry.execute({
        operationId: "image.crop",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: fullPrincipal,
        input: {
          volume: volA.ref,
          plane: "axial",
          anchorLPS: [-12, -4, 1],
          sizePx: [8, 8],
          includeOrthogonalPlanes: true,
          runId: "run-byte-cap",
        },
      }),
    ).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
      details: {
        reason: "OBSERVATION_BUDGET_EXCEEDED",
        exceededBudgetField: "maxObservationBytes",
      },
    })
  })

  it("enforces D03 segment-scope intersection, cross-project denial, and ask-grant access across overview/montage/overlay", async () => {
    const { registry, volA, volB, segA, fullPrincipal, seenSegmentIdsByOp } =
      setupHarness()

    // Create a comment & ask-intent grant scoped ONLY to seg-liver
    const cmtRes = await registry.execute({
      operationId: "comment.create",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      idempotencyKey: "cmt-1",
      input: {
        volume: volA.ref,
        target: segA.ref,
        segmentIds: ["seg-liver"],
        frameId: "frame-a",
        anchor: { kind: "point", pointLPS: [-14, -6, 1] },
        message: "Check liver boundary",
      },
    })
    const commentId = (cmtRes as { response: { data: any } }).response.data.comment.commentId

    const sendAskRes = await registry.execute({
      operationId: "comment.send",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      idempotencyKey: "send-ask-1",
      input: {
        commentId,
        intent: "ask",
      },
    })
    const askGrantId = (sendAskRes as { response: { data: any } }).response.data.grant.grantId

    // Ask-intent grant is explicitly allowed to execute image.overview & image.montage
    const askPrincipal: AuthPrincipal = {
      ...fullPrincipal,
      actorId: "agent-ask",
      commentGrantId: askGrantId,
    }
    const ovAsk = await registry.execute({
      operationId: "image.overview",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: askPrincipal,
      input: { volume: volA.ref, plane: "axial" },
    })
    expect((ovAsk as { response: { data: any } }).response.data.samplingScale).toBe("overview")

    const sendEditRes = await registry.execute({
      operationId: "comment.send",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      idempotencyKey: "send-edit-1",
      input: {
        commentId,
        intent: "edit",
        allowedSegments: ["seg-liver"],
        roi: { roiIjk: [0, 16, 0, 12, 0, 8] },
      },
    })
    const grantId = (sendEditRes as { response: { data: any } }).response.data.grant.grantId

    const scopedPrincipal: AuthPrincipal = {
      ...fullPrincipal,
      actorId: "agent-scoped",
      commentGrantId: grantId,
      allowedSegments: ["seg-liver", "seg-tumor"], // intersection with grant ["seg-liver"] => ONLY ["seg-liver"]
    }

    // 1. image.overview with ask-grant succeeds and strictly filters segmentBoundingBoxes to ["seg-liver"]
    const ov = await registry.execute({
      operationId: "image.overview",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: scopedPrincipal,
      input: { volume: volA.ref, segmentation: segA.ref, plane: "axial" },
    })
    expect((ov as { response: { data: any } }).response.data.segmentBoundingBoxes.map((b: any) => b.segmentId)).toEqual([
      "seg-liver",
    ])
    expect(seenSegmentIdsByOp.overview.at(-1)).toEqual(["seg-liver"])

    // 2. image.montage with ask-grant succeeds and strictly filters visibleSegments to ["seg-liver"]
    const mt = await registry.execute({
      operationId: "image.montage",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: scopedPrincipal,
      input: {
        volume: volA.ref,
        segmentation: segA.ref,
        plane: "axial",
        sliceIndices: [2, 3],
      },
    })
    expect((mt as { response: { data: any } }).response.data.visibleSegments.map((s: any) => s.segmentId)).toEqual([
      "seg-liver",
    ])
    expect(seenSegmentIdsByOp.montage.at(-1)).toEqual(["seg-liver"])

    // 3. Explicitly requesting unauthorized segment seg-tumor fails closed with 403 PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "image.overview",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: scopedPrincipal,
        input: {
          volume: volA.ref,
          segmentation: segA.ref,
          segmentIds: ["seg-tumor"],
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED" },
    })

    // 4. Cross-project volume rejected with 403 PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "image.montage",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: fullPrincipal,
        input: { volume: volB.ref, sliceIndices: [0, 1] },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 5. Direct anchor image.crop via commentId + orthogonal companion planes succeeds!
    const directCrop = await registry.execute({
      operationId: "image.crop",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: scopedPrincipal,
      input: {
        volume: volA.ref,
        commentId,
        sizePx: [8, 8],
        includeOrthogonalPlanes: true,
      },
    })
    const cropData = (directCrop as { response: { data: any } }).response.data
    expect(cropData.directAnchorUsed).toBe(true)
    expect(cropData.resolvedAnchor.kind).toBe("commentId")
    expect(cropData.resolvedAnchor.commentId).toBe(commentId)
    expect(cropData.isNativeResolution).toBe(true)
    expect(cropData.suitableForPreciseWrite).toBe(true)
    expect(cropData.orthogonalViews).toHaveLength(2)
  })

  it("rejects precise writes grounded on overview, downsampled, missing-frame, or ungrounded 3D screenshot observations", async () => {
    const { registry, volA, segA, fullPrincipal } = setupHarness()

    const draftRes = await registry.execute({
      operationId: "draft.create",
      workspaceId: "ws-ms40-core",
      projectId: "proj-a",
      principal: fullPrincipal,
      idempotencyKey: "draft-ms40-guard",
      input: { base: segA.ref, draftId: "draft-guard" },
    })
    const head = (draftRes as { response: { data: any } }).response.data.head

    const baseStroke = {
      draftId: "draft-guard",
      expectedHead: head,
      segmentId: "seg-liver",
      operation: "paint",
      plane: "axial",
      sliceIndex: 3,
      pointsLPS: [[-15, -6, 1]],
      radiusMm: 2,
    }

    // 1. Overview observation rejected
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: fullPrincipal,
        idempotencyKey: "stroke-ov",
        input: {
          ...baseStroke,
          observation: {
            frameId: "frame-a",
            plane: "axial",
            sliceIndex: 3,
            samplingScale: "overview",
            suitableForPreciseWrite: false,
            originLPS: [-20, -10, 1],
            stepULPS: [2, 0, 0],
            stepVLPS: [0, 2, 0],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: { reason: "OVERVIEW_NOT_WRITABLE" },
    })

    // 2. Missing-frame observation rejected
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: fullPrincipal,
        idempotencyKey: "stroke-missing",
        input: {
          ...baseStroke,
          observation: {
            frameId: "frame-a",
            plane: "axial",
            sliceIndex: 3,
            missingFrame: true,
            originLPS: [-20, -10, 1],
            stepULPS: [1, 0, 0],
            stepVLPS: [0, 1, 0],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: { reason: "MISSING_FRAME_OBSERVATION" },
    })

    // 3. Provider-downsampled observation rejected (even via spoofed step vector!)
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: fullPrincipal,
        idempotencyKey: "stroke-downsampled",
        input: {
          ...baseStroke,
          observation: {
            frameId: "frame-a",
            plane: "axial",
            sliceIndex: 3,
            providerDownsampleScale: 0.5,
            originLPS: [-20, -10, 1],
            stepULPS: [2, 0, 0],
            stepVLPS: [0, 2, 0],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: { reason: "DOWNSAMPLED_OBSERVATION" },
    })

    // 4. Ungrounded 3D screenshot rejected on annotation.applyStroke AND comment.create
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: fullPrincipal,
        idempotencyKey: "stroke-3d",
        input: {
          ...baseStroke,
          observation: {
            frameId: "frame-a",
            sourceKind: "3d-screenshot",
            hasDepthOrPickRay: false,
            originLPS: [-20, -10, 1],
            stepULPS: [1, 0, 0],
            stepVLPS: [0, 1, 0],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: { reason: "UNGROUNDED_3D_SCREENSHOT" },
    })

    await expect(
      registry.execute({
        operationId: "comment.create",
        workspaceId: "ws-ms40-core",
        projectId: "proj-a",
        principal: fullPrincipal,
        idempotencyKey: "cmt-3d-ungrounded",
        input: {
          volume: volA.ref,
          frameId: "frame-a",
          anchor: { kind: "point", pointLPS: [-14, -6, 1] },
          observation: {
            sourceKind: "3d-screenshot",
            hasDepthOrPickRay: false,
            plane: "axial",
            sliceIndex: 3,
            widthPx: 16,
            heightPx: 12,
            originLPS: [-20, -10, 1],
            stepULPS: [1, 0, 0],
            stepVLPS: [0, 1, 0],
            frameId: "frame-a",
          },
          message: "Attempted 3D screenshot promotion",
        },
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: { reason: "UNGROUNDED_3D_SCREENSHOT" },
    })
  })

  it("isolates derived observation assetIds across segment/grant scopes on identical PNG bytes and handles zoom > 1 consistently in checkObservationWriteEligibility", () => {
    const { store } = setupHarness()
    const tmpDir = mkdtempSync(join(tmpdir(), "ms40-scope-iso-"))
    const pngPath = join(tmpDir, "same.png")
    const identicalPng = makeFakePngBytes("same-bytes-diff-scope", 64)
    writeFileSync(pngPath, identicalPng)
    const expectedSha256 = sha256Hex(identicalPng)
    const expectedByteLength = identicalPng.byteLength

    try {
      const aAll = store.putDerivedObservationAsset({
        projectId: "proj-a",
        sourcePath: pngPath,
        expectedSha256,
        expectedByteLength,
        mediaType: "image/png",
        segmentIds: ["seg-liver", "seg-tumor"],
      })
      const aLiver = store.putDerivedObservationAsset({
        projectId: "proj-a",
        sourcePath: pngPath,
        expectedSha256,
        expectedByteLength,
        mediaType: "image/png",
        segmentIds: ["seg-liver"],
      })
      const aGrant1 = store.putDerivedObservationAsset({
        projectId: "proj-a",
        sourcePath: pngPath,
        expectedSha256,
        expectedByteLength,
        mediaType: "image/png",
        segmentIds: ["seg-liver"],
        commentGrantId: "cgr-1",
      })
      const aGrant2 = store.putDerivedObservationAsset({
        projectId: "proj-a",
        sourcePath: pngPath,
        expectedSha256,
        expectedByteLength,
        mediaType: "image/png",
        segmentIds: ["seg-liver"],
        commentGrantId: "cgr-2",
      })

      // Identical bytes across distinct scopes must never collide on assetId
      expect(new Set([aAll.assetId, aLiver.assetId, aGrant1.assetId, aGrant2.assetId]).size).toBe(4)
      expect(store.getDerivedObservationAssetScope(aAll.assetId)).toMatchObject({
        projectId: "proj-a",
        segmentIds: ["seg-liver", "seg-tumor"],
        commentGrantId: null,
        runId: null,
      })
      expect(store.getDerivedObservationAssetScope(aLiver.assetId)).toMatchObject({
        projectId: "proj-a",
        segmentIds: ["seg-liver"],
        commentGrantId: null,
        runId: null,
      })
      expect(store.getDerivedObservationAssetScope(aGrant1.assetId)).toMatchObject({
        projectId: "proj-a",
        segmentIds: ["seg-liver"],
        commentGrantId: "cgr-1",
      })
      expect(store.getDerivedObservationAssetScope(aGrant2.assetId)).toMatchObject({
        projectId: "proj-a",
        segmentIds: ["seg-liver"],
        commentGrantId: "cgr-2",
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }

    const baseTf = {
      rotateDeg: 0 as const,
      flipHorizontal: false,
      flipVertical: false,
    }

    // zoom > 1 lossless upsampled crop (scaleFactor=2, downsampleFactor=1, providerDownsampleScale=1, suitableForPreciseWrite=true) is eligible
    expect(
      checkObservationWriteEligibility({
        isNativeResolution: false,
        suitableForPreciseWrite: true,
        downsampleFactor: 1,
        providerDownsampleScale: 1,
        transformsApplied: { ...baseTf, scaleFactor: 2 },
      }),
    ).toEqual({ ok: true })

    // Any downsampling or non-native without suitableForPreciseWrite=true remains rejected
    expect(
      checkObservationWriteEligibility({
        isNativeResolution: false,
        suitableForPreciseWrite: false,
        downsampleFactor: 1,
        providerDownsampleScale: 1,
        transformsApplied: { ...baseTf, scaleFactor: 2 },
      }).ok,
    ).toBe(false)
    expect(
      checkObservationWriteEligibility({
        isNativeResolution: false,
        downsampleFactor: 1,
        providerDownsampleScale: 1,
        transformsApplied: { ...baseTf, scaleFactor: 1 },
      }).ok,
    ).toBe(false)
    expect(
      checkObservationWriteEligibility({
        isNativeResolution: false,
        suitableForPreciseWrite: true,
        downsampleFactor: 2,
        providerDownsampleScale: 1,
        transformsApplied: { ...baseTf, scaleFactor: 2 },
      }).ok,
    ).toBe(false)
  })
})
