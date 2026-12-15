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
  pixelToWorldLPS,
  worldLPSToPixel,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CoreStoreError } from "../src/errors.js"
import {
  type ObservationWorkerAdapter,
  registerBuiltinObservationOperations,
} from "../src/obs-operations.js"
import { OperationRegistry } from "../src/operation-registry.js"
import { WorkspaceStore } from "../src/store.js"

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function makeTestGrid(
  frameId = "frame-core-obs",
  dims: [number, number, number] = [8, 6, 4],
  originX = -20,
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
      1, 0, 0, originX,
      0, 1, 0, -10,
      0, 0, 2, -5,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function makeFakePngBytes(seed: string): Uint8Array {
  // Minimal deterministic payload with PNG magic signature for Core store unit tests
  const header = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const body = new TextEncoder().encode(`fake-png-${seed}`)
  const combined = new Uint8Array(header.length + body.length)
  combined.set(header, 0)
  combined.set(body, header.length)
  return combined
}

describe("MS-19 Core Observation Operations (auth, isolation, mismatch, budgets, viewer.snapshot)", () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
  })

  function setupHarness(options?: {
    budgets?: {
      maxPixels?: number
      maxScaleFactor?: number
      maxSamplePoints?: number
      maxRoiVoxels?: number
    }
  }) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms19-core-obs-"))
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms19-core",
    })
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })

    const gridA = makeTestGrid("frame-a")
    const gridB = makeTestGrid("frame-b")
    const volBytes = new Uint8Array(8 * 6 * 4 * 2)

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

    // Seed matching and mismatched segmentations in proj-a
    const segGridA: RegularGrid = { ...gridA, dtype: "uint8" }
    const segGridMismatch: RegularGrid = {
      ...makeTestGrid("frame-other", [8, 6, 4]),
      dtype: "uint8",
    }

    const dummySegBytes = new TextEncoder().encode("dummy-seg-raw")
    const dummySha = sha256Hex(dummySegBytes)

    const putSeg = (
      artifactId: string,
      projectId: string,
      segGrid: RegularGrid,
      targetVol: { id: string; revision: number },
    ) => {
      const emptyDigest = sha256Hex(new TextEncoder().encode(`seg-${artifactId}`))
      const payload = SegmentationPayloadSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        kind: "segmentation",
        targetVolume: targetVol,
        grid: segGrid,
        regularGrid: segGrid,
        overlapPolicy: "allow-overlap",
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceSeg: {
          sopInstanceUid: "1.2.3.4",
          seriesInstanceUid: "1.2.3.5",
          studyInstanceUid: "1.2.3.6",
          frameOfReferenceUid: segGrid.spatial.frameId,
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
        segmentCount: 1,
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
            zeroFilledSliceCount: 4,
            sliceDigestsSha256: [],
            logicalMaskSha256: emptyDigest,
            objectDigestSha256: emptyDigest,
            checkpointAssetId: null,
            checkpointAsset: null,
            checkpointIndex: {
              schemaVersion: SCHEMA_VERSION,
              encodingVersion: 1,
              codec: "zstd",
              compressionLevel: 1,
              chunkDepthZ: 8,
              bitOrder: "little",
              referenceGrid: segGrid,
              segmentNumber: 1,
              segmentLabel: "Liver",
              empty: true,
              voxelCount: 0,
              bboxXYZ: null,
              localDimsXYZ: [0, 0, 0],
              rowStrideBytes: 0,
              logicalMaskSha256: emptyDigest,
              payloadSha256: null,
              payloadByteLength: 0,
              indexByteLength: 0,
              chunkCount: 0,
              chunks: [],
            },
            sourceFrameCount: 0,
            sourceSopReferences: [],
          },
        ],
        overlapSummary: [],
        contentDigestSha256: emptyDigest,
        segmentationLogicalDigestSha256: emptyDigest,
      })

      return store.putArtifact({
        projectId,
        artifactId,
        kind: "segmentation",
        name: `Seg ${artifactId}`,
        actorId: "seed-actor",
        idempotencyKey: `seed-${artifactId}`,
        operationName: "segmentation.import",
        bytes: dummySegBytes,
        mediaType: "application/dicom",
        assetRole: "source-seg",
        spatial: segGrid.spatial,
        payload,
      })
    }

    putSeg("seg-a-ok", "proj-a", segGridA, {
      id: volA.revision.id,
      revision: volA.revision.revision,
    })
    putSeg("seg-a-mismatch", "proj-a", segGridMismatch, {
      id: volA.revision.id,
      revision: volA.revision.revision,
    })
    putSeg("seg-b", "proj-b", { ...gridB, dtype: "uint8" }, {
      id: volB.revision.id,
      revision: volB.revision.revision,
    })

    const workerAdapter: ObservationWorkerAdapter = {
      executeImageSlice: vi.fn(async (req) => {
        const png = makeFakePngBytes(`slice-${req.plane}-${req.sliceIndex}`)
        const sha = sha256Hex(png)
        const fileName = `slice-${sha.slice(0, 12)}.png`
        writeFileSync(join(req.outputDir, fileName), png)
        return {
          ok: true as const,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok" as const,
            stagedPngFileName: fileName,
            pngSha256: sha,
            pngByteLength: png.byteLength,
            mediaType: "image/png" as const,
            widthPx: 8,
            heightPx: 6,
            pixelConvention: "zero-based pixel center" as const,
            originLPS: [-20, -10, -5 + req.sliceIndex * 2] as [number, number, number],
            stepULPS: [1, 0, 0] as [number, number, number],
            stepVLPS: [0, 1, 0] as [number, number, number],
            plane: req.plane,
            sliceIndex: req.sliceIndex,
            actualVoxelBounds: {
              xRange: [0, 8] as [number, number],
              yRange: [0, 6] as [number, number],
              zRange: [req.sliceIndex, req.sliceIndex + 1] as [number, number],
            },
            requestedVoxelBounds: {
              xRange: [0, 8] as [number, number],
              yRange: [0, 6] as [number, number],
              zRange: [req.sliceIndex, req.sliceIndex + 1] as [number, number],
            },
            clipped: false,
            missingFrameFlag: false,
            transformsApplied: {
              rotateDeg: req.rotateDeg,
              flipHorizontal: req.flipHorizontal,
              flipVertical: req.flipVertical,
              scaleFactor: req.scaleFactor,
            },
            windowWidth: req.windowWidth ?? 400,
            windowLevel: req.windowLevel ?? 40,
            frameId: req.volume.regularGrid.spatial.frameId,
          },
        }
      }),
      executeImageCrop: vi.fn(async (req) => {
        const png = makeFakePngBytes("crop")
        const sha = sha256Hex(png)
        const fileName = `crop-${sha.slice(0, 12)}.png`
        writeFileSync(join(req.outputDir, fileName), png)
        return {
          ok: true as const,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok" as const,
            stagedPngFileName: fileName,
            pngSha256: sha,
            pngByteLength: png.byteLength,
            mediaType: "image/png" as const,
            widthPx: 4,
            heightPx: 4,
            pixelConvention: "zero-based pixel center" as const,
            originLPS: [-18, -8, -3] as [number, number, number],
            stepULPS: [1, 0, 0] as [number, number, number],
            stepVLPS: [0, 1, 0] as [number, number, number],
            plane: req.plane,
            sliceIndex: req.sliceIndex ?? 1,
            actualVoxelBounds: {
              xRange: [2, 6] as [number, number],
              yRange: [2, 6] as [number, number],
              zRange: [1, 2] as [number, number],
            },
            requestedVoxelBounds: {
              xRange: [2, 6] as [number, number],
              yRange: [2, 6] as [number, number],
              zRange: [1, 2] as [number, number],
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
            frameId: req.volume.regularGrid.spatial.frameId,
          },
        }
      }),
      executeImageSample: vi.fn(async (req) => ({
        ok: true as const,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok" as const,
          frameId: req.volume.regularGrid.spatial.frameId,
          unit: "HU",
          displayWindowLevelApplied: false as const,
          samples: [
            {
              queryKind: "voxel" as const,
              worldLPS: [-19, -9, -3] as [number, number, number],
              voxelIjk: [1, 1, 1] as [number, number, number],
              continuousVoxelIjk: [1, 1, 1] as [number, number, number],
              inBounds: true,
              rawValue: 1101,
              calibratedValue: 77,
              rescaleSlope: 1,
              rescaleIntercept: -1024,
              unit: "HU",
            },
          ],
        },
      })),
      executeSegmentationOverlay: vi.fn(async (req) => {
        const png = makeFakePngBytes("overlay")
        const sha = sha256Hex(png)
        const fileName = `overlay-${sha.slice(0, 12)}.png`
        writeFileSync(join(req.outputDir, fileName), png)
        return {
          ok: true as const,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok" as const,
            stagedPngFileName: fileName,
            pngSha256: sha,
            pngByteLength: png.byteLength,
            mediaType: "image/png" as const,
            widthPx: 8,
            heightPx: 6,
            pixelConvention: "zero-based pixel center" as const,
            originLPS: [-20, -10, -3] as [number, number, number],
            stepULPS: [1, 0, 0] as [number, number, number],
            stepVLPS: [0, 1, 0] as [number, number, number],
            plane: req.plane,
            sliceIndex: req.sliceIndex ?? 1,
            actualVoxelBounds: {
              xRange: [0, 8] as [number, number],
              yRange: [0, 6] as [number, number],
              zRange: [1, 2] as [number, number],
            },
            requestedVoxelBounds: {
              xRange: [0, 8] as [number, number],
              yRange: [0, 6] as [number, number],
              zRange: [1, 2] as [number, number],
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
            frameId: req.volume.regularGrid.spatial.frameId,
            visibleSegments: [
              {
                segmentId: "seg-1-liver",
                segmentNumber: 1,
                label: "Liver",
                colorRgb: [46, 204, 113] as [number, number, number],
                opacity: req.opacity,
                hitPixelCount: 0,
              },
            ],
            hitCountsOnSlice: { "seg-1-liver": 0 },
            overlapPixelCount: 0,
          },
        }
      }),
    }

    const registry = registerBuiltinObservationOperations(
      new OperationRegistry({
        resolveStore: () => store,
      }),
      {
        observationWorkerAdapter: workerAdapter,
        budgets: options?.budgets,
      },
    )

    const readerProjA: AuthPrincipal = {
      schemaVersion: SCHEMA_VERSION,
      actorId: "reader-a",
      principalKind: "cli",
      allowedWorkspaces: ["ws-ms19-core"],
      allowedProjects: ["proj-a"],
      permissions: [
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ASSET_READ,
      ],
    }

    const noArtifactRead: AuthPrincipal = {
      schemaVersion: SCHEMA_VERSION,
      actorId: "limited-a",
      principalKind: "cli",
      allowedWorkspaces: ["ws-ms19-core"],
      allowedProjects: ["proj-a"],
      permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    }

    cleanups.push(() => {
      store.close()
      rmSync(wsDir, { recursive: true, force: true })
    })

    return { store, registry, workerAdapter, readerProjA, noArtifactRead }
  }

  it("enforces artifact.read permission and cross-project volume/segmentation isolation", async () => {
    const { registry, workerAdapter, readerProjA, noArtifactRead } = setupHarness()

    // Missing artifact.read permission -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "image.slice",
        principal: noArtifactRead,
        workspaceId: "ws-ms19-core",
        projectId: "proj-a",
        input: {
          volume: { id: "vol-a", revision: 1 },
          plane: "axial",
          sliceIndex: 1,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Cross-project volume in image.slice -> PERMISSION_DENIED (worker never called!)
    await expect(
      registry.execute({
        operationId: "image.slice",
        principal: readerProjA,
        workspaceId: "ws-ms19-core",
        projectId: "proj-a",
        input: {
          volume: { id: "vol-b", revision: 1 },
          plane: "axial",
          sliceIndex: 1,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Cross-project segmentation in segmentation.overlay -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "segmentation.overlay",
        principal: readerProjA,
        workspaceId: "ws-ms19-core",
        projectId: "proj-a",
        input: {
          volume: { id: "vol-a", revision: 1 },
          segmentation: { id: "seg-b", revision: 1 },
          plane: "axial",
          sliceIndex: 1,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    expect(workerAdapter.executeImageSlice).not.toHaveBeenCalled()
    expect(workerAdapter.executeSegmentationOverlay).not.toHaveBeenCalled()
  })

  it("rejects mismatched volume/segmentation grids with SPATIAL_MISMATCH and over-budget requests with LIMIT_EXCEEDED before worker dispatch", async () => {
    const { registry, workerAdapter, readerProjA } = setupHarness({
      budgets: {
        maxScaleFactor: 4,
        maxSamplePoints: 3,
        maxRoiVoxels: 20,
      },
    })

    // Mismatched grid -> SPATIAL_MISMATCH before worker dispatch
    await expect(
      registry.execute({
        operationId: "segmentation.overlay",
        principal: readerProjA,
        workspaceId: "ws-ms19-core",
        projectId: "proj-a",
        input: {
          volume: { id: "vol-a", revision: 1 },
          segmentation: { id: "seg-a-mismatch", revision: 1 },
          plane: "axial",
          sliceIndex: 1,
        },
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

    // Over-budget scaleFactor -> LIMIT_EXCEEDED
    await expect(
      registry.execute({
        operationId: "image.slice",
        principal: readerProjA,
        workspaceId: "ws-ms19-core",
        projectId: "proj-a",
        input: {
          volume: { id: "vol-a", revision: 1 },
          plane: "axial",
          sliceIndex: 1,
          scaleFactor: 6,
        },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })

    // Over-budget sample points -> LIMIT_EXCEEDED
    await expect(
      registry.execute({
        operationId: "image.sample",
        principal: readerProjA,
        workspaceId: "ws-ms19-core",
        projectId: "proj-a",
        input: {
          volume: { id: "vol-a", revision: 1 },
          voxelsIjk: [
            [0, 0, 0],
            [1, 0, 0],
            [2, 0, 0],
            [3, 0, 0],
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })

    // Over-budget ROI voxels -> LIMIT_EXCEEDED
    await expect(
      registry.execute({
        operationId: "image.sample",
        principal: readerProjA,
        workspaceId: "ws-ms19-core",
        projectId: "proj-a",
        input: {
          volume: { id: "vol-a", revision: 1 },
          roiIjk: [0, 8, 0, 6, 0, 4],
        },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })

    expect(workerAdapter.executeSegmentationOverlay).not.toHaveBeenCalled()
    expect(workerAdapter.executeImageSlice).not.toHaveBeenCalled()
    expect(workerAdapter.executeImageSample).not.toHaveBeenCalled()
  })

  it("reports UI_SESSION_UNAVAILABLE for viewer.snapshot without disrupting headless observations or store integrity", async () => {
    const { store, registry, readerProjA } = setupHarness()

    let capturedErr: unknown
    try {
      await registry.execute({
        operationId: "viewer.snapshot",
        principal: readerProjA,
        workspaceId: "ws-ms19-core",
        projectId: "proj-a",
        input: { viewportId: "vp-main" },
      })
    } catch (err) {
      capturedErr = err
    }

    expect(capturedErr).toBeInstanceOf(CoreStoreError)
    const snapErr = capturedErr as CoreStoreError
    expect(snapErr.code).toBe("UI_SESSION_UNAVAILABLE")
    expect(snapErr.retryable).toBe(true)

    // Headless image.slice continues working cleanly right after viewer.snapshot!
    const sliceRes = await registry.execute({
      operationId: "image.slice",
      principal: readerProjA,
      workspaceId: "ws-ms19-core",
      projectId: "proj-a",
      input: {
        volume: { id: "vol-a", revision: 1 },
        plane: "axial",
        sliceIndex: 1,
      },
    })
    expect(sliceRes.kind).toBe("sync")
    const sliceData = sliceRes.response.data as {
      image: { assetId: string; sha256: string; mediaType: string }
    }
    expect(sliceData.image.mediaType).toBe("image/png")
    expect(store.getAssetProjectIds(sliceData.image.assetId)).toEqual(["proj-a"])

    const readBack = store.readAsset(sliceData.image.assetId)
    expect(readBack.asset.sha256).toBe(sliceData.image.sha256)
    expect(readBack.bytes.slice(0, 4)).toEqual(
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
    )

    // Workspace verification remains 100% clean (0 orphan assets, 0 stale staging)
    const verifyReport = store.verifyWorkspace()
    expect(verifyReport.ok).toBe(true)
    expect(verifyReport.orphanAssetCount).toBe(0)
    expect(verifyReport.staleStagingCount).toBe(0)
  })

  it("verifies pure TS pixelToWorldLPS and worldLPSToPixel round-trip on oblique planes", () => {
    const obs = {
      widthPx: 64,
      heightPx: 48,
      originLPS: [-100.5, -80.25, -250.0] as [number, number, number],
      stepULPS: [0.65, 0.25, -0.1] as [number, number, number],
      stepVLPS: [-0.2, 0.72, 0.15] as [number, number, number],
    }

    const pt = pixelToWorldLPS(obs, 17.25, 31.5)
    const proj = worldLPSToPixel(obs, pt)
    expect(proj.inBounds).toBe(true)
    expect(proj.planeDistanceMm).toBeLessThan(1e-12)
    expect(Math.abs(proj.u - 17.25)).toBeLessThan(1e-12)
    expect(Math.abs(proj.v - 31.5)).toBeLessThan(1e-12)
  })
})
