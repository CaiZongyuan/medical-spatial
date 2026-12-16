import { describe, expect, it, vi } from "vitest"
import type {
  ArtifactRef,
  HistoryDiffOutput,
  JobRecord,
  RegularGrid,
  SceneInspectOutput,
  SceneSaveOutput,
  SpatialReconstructOutput,
  SpatialVolumeOutput,
} from "@medical-spatial/contracts"
import { parseMsbgBinarySurface } from "@medical-spatial/imaging/surface-viewport"
import { MedicalSpatialApiError, type MedicalSpatialClient } from "@medical-spatial/sdk"
import {
  StudioSpatialController,
  isArtifactRefHistorical,
} from "@/lib/studio-spatial-controller"

function buildValidMsbgBuffer(vertexCount = 3, triangleCount = 1): Uint8Array {
  const vertsBytes = vertexCount * 3 * 4
  const normsBytes = vertexCount * 3 * 4
  const idxBytes = triangleCount * 3 * 4
  const buf = new ArrayBuffer(24 + vertsBytes + normsBytes + idxBytes)
  const u8 = new Uint8Array(buf)
  u8[0] = 0x4d
  u8[1] = 0x53
  u8[2] = 0x42
  u8[3] = 0x47
  const dv = new DataView(buf)
  dv.setUint32(4, 1, true)
  dv.setUint32(8, vertexCount, true)
  dv.setUint32(12, triangleCount, true)
  dv.setUint32(16, 1, true)
  dv.setUint32(20, 0, true)

  const verts = new Float32Array(buf, 24, vertexCount * 3)
  verts.set([0, 0, 0, 10, 0, 0, 0, 10, 0].slice(0, vertexCount * 3))
  const norms = new Float32Array(buf, 24 + vertsBytes, vertexCount * 3)
  norms.set([0, 0, 1, 0, 0, 1, 0, 0, 1].slice(0, vertexCount * 3))
  const idx = new Uint32Array(buf, 24 + vertsBytes + normsBytes, triangleCount * 3)
  idx.set([0, 1, 2].slice(0, triangleCount * 3))
  return u8
}

const TEST_GRID: RegularGrid = {
  schemaVersion: 1,
  spatial: {
    kind: "patient",
    frameId: "frame-ms31-test",
    coordinateSystem: "LPS",
    unit: "mm",
  },
  dimensionsXYZ: [64, 64, 32],
  voxelToWorld: [
    0.5, 0, 0, -10,
    0, 0.75, 0, -10,
    0, 0, 2.0, 0,
    0, 0, 0, 1,
  ],
  voxelOrigin: "center",
}

const SHA_A = "a".repeat(64)
const SHA_B = "b".repeat(64)

function makeMeshOutput(params: {
  meshRef: ArtifactRef
  segRef: ArtifactRef
  triangles: number
  maskVoxels: number
  jobId: string
}): SpatialReconstructOutput {
  const voxelVol = 0.75 // 0.5 * 0.75 * 2.0
  const maskMm3 = params.maskVoxels * voxelVol
  return {
    schemaVersion: 1,
    workspaceId: "ws-ms31",
    projectId: "proj-ms31",
    mesh: params.meshRef,
    cacheHit: false,
    cachedFromMesh: null,
    isHistorical: false,
    latestSourceRevision: params.segRef.revision,
    meshRole: "formal",
    sourceSegmentation: params.segRef,
    sourceSegmentationContentSha256: SHA_A,
    sourceSegmentationLogicalDigestSha256: SHA_A,
    sourceLogicalMaskSha256: SHA_B,
    segmentId: "Tumor_1",
    segmentNumber: 2,
    label: "Tumor_1",
    frameId: "frame-ms31-test",
    unit: "mm",
    coordinateSystem: "LPS",
    grid: TEST_GRID,
    algorithmId: "vtk.flying-edges-3d",
    algorithmVersion: "1.0.0",
    vtkVersion: "9.4.0",
    isovalue: 0.5,
    boundaryPadVoxels: 1,
    parameters: {
      smoothingIterations: 0,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0,
    },
    cacheKeySha256: SHA_A,
    isEmpty: false,
    vertexCount: 3,
    triangleCount: params.triangles,
    rawDegenerateTriangleCount: 0,
    degenerateTriangleCount: 0,
    boundsLPS: [-10, 10, -10, 10, 0, 20],
    cropGeometry: null,
    surfaceAreaMm2: 120.5,
    meshEnclosedVolumeMm3: maskMm3 * 0.96,
    sourceMaskVoxelCount: params.maskVoxels,
    sourceMaskVolumeMm3: maskMm3,
    sourceMaskVolumeMl: maskMm3 / 1000,
    volumeMeasurementNote: "Audit volume uses exact binary mask voxel count.",
    surfaceSha256: SHA_B,
    vtpAssetRef: {
      assetId: `asset-vtp-${params.meshRef.id}`,
      sha256: SHA_A,
      byteLength: 256,
      mediaType: "application/vnd.vtk.vtp+xml",
    },
    binaryGeometryAssetRef: {
      assetId: `asset-bin-${params.meshRef.id}`,
      sha256: SHA_B,
      byteLength: 108,
      mediaType: "application/vnd.medical-spatial.surface-bin+v1",
    },
    jobId: params.jobId,
    computedAt: new Date().toISOString(),
  }
}

describe("MS-31 parseMsbgBinarySurface & StudioSpatialController", () => {
  it("parses valid MSBG v1 buffers (aligned and unaligned offsets) and rejects corrupt headers", () => {
    const raw = buildValidMsbgBuffer(3, 1)
    const parsed = parseMsbgBinarySurface(raw)
    expect(parsed.version).toBe(1)
    expect(parsed.vertexCount).toBe(3)
    expect(parsed.triangleCount).toBe(1)
    expect(Array.from(parsed.vertices)).toEqual([0, 0, 0, 10, 0, 0, 0, 10, 0])
    expect(Array.from(parsed.indices)).toEqual([0, 1, 2])

    // Unaligned Uint8Array view (byteOffset = 1)
    const padded = new Uint8Array(raw.byteLength + 1)
    padded.set(raw, 1)
    const unaligned = parseMsbgBinarySurface(padded.subarray(1))
    expect(unaligned.vertexCount).toBe(3)
    expect(Array.from(unaligned.vertices)).toEqual([0, 0, 0, 10, 0, 0, 0, 10, 0])

    expect(() => parseMsbgBinarySurface(new Uint8Array(10))).toThrow(/truncated/i)
    const badMagic = new Uint8Array(raw)
    badMagic[0] = 0x58
    expect(() => parseMsbgBinarySurface(badMagic)).toThrow(/magic/i)
  })

  it("computes exact before/after mask delta parity, marks @1 historical, guards delayed @1 completion against @2, and preserves surface on mid-job cancel", async () => {
    const msbgBytes = buildValidMsbgBuffer(3, 1)
    let resolveDelayedR1!: (v: { output: SpatialReconstructOutput }) => void
    let rejectCancelJob!: (err: unknown) => void
    let reconstructCallIndex = 0
    const cancelSpy = vi.fn(async () => {
      rejectCancelJob(
        new MedicalSpatialApiError({
          code: "CANCELLED",
          message: "Job cancelled by user.",
          httpStatus: 409,
          retryable: false,
        }),
      )
      return {
        schemaVersion: 1,
        jobId: "job-cancel-1",
        operationId: "spatial.reconstruct",
        workspaceId: "ws-ms31",
        projectId: "proj-ms31",
        status: "cancelled",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as JobRecord
    })

    const mockProjectClient = {
      artifacts: {
        list: vi.fn(async () => ({ items: [], nextCursor: null })),
        getRevision: vi.fn(),
      },
      assets: {
        read: vi.fn(async () => ({ bytes: msbgBytes })),
      },
      history: {
        diff: vi.fn(
          async (): Promise<HistoryDiffOutput> => ({
            schemaVersion: 1,
            workspaceId: "ws-ms31",
            projectId: "proj-ms31",
            from: { id: "seg-1", revision: 1 },
            to: { id: "seg-1", revision: 2 },
            unchanged: false,
            voxelVolumeMm3: 0.75,
            segments: [
              {
                segmentId: "Tumor_1",
                segmentNumber: 2,
                label: "Tumor_1",
                unchanged: false,
                voxelCountBefore: 1000,
                voxelCountAfter: 1139,
                addedVoxels: 155,
                removedVoxels: 16,
                netDeltaVoxels: 139,
                volumeBeforeMm3: 750,
                volumeAfterMm3: 854.25,
                volumeDeltaMm3: 104.25,
                volumeDeltaMl: 0.10425,
                changedSlices: [14],
                changedBboxIjk: [10, 20, 10, 20, 14, 15],
                beforeDigestSha256: SHA_A,
                afterDigestSha256: SHA_B,
                beforeObjectDigestSha256: SHA_A,
                afterObjectDigestSha256: SHA_B,
              },
            ],
            totals: {
              changedSegments: 1,
              addedVoxels: 155,
              removedVoxels: 16,
              netDeltaVoxels: 139,
              volumeDeltaMm3: 104.25,
              volumeDeltaMl: 0.10425,
              changedSliceCount: 1,
            },
            beforeCollectionDigestSha256: SHA_A,
            afterCollectionDigestSha256: SHA_B,
          }) as unknown as HistoryDiffOutput,
        ),
      },
      spatial: {
        volume: vi.fn(async (opts: { segmentation: ArtifactRef; segmentId: string }) => {
          const voxels = opts.segmentation.revision === 1 ? 1000 : 1139
          const volMm3 = voxels * 0.75
          const out: SpatialVolumeOutput = {
            schemaVersion: 1,
            workspaceId: "ws-ms31",
            projectId: "proj-ms31",
            measurement: { id: `meas-r${opts.segmentation.revision}`, revision: 1 },
            measurementAsset: {
              assetId: `asset-meas-r${opts.segmentation.revision}`,
              sha256: SHA_A,
              byteLength: 128,
              mediaType: "application/json",
            },
            sourceSegmentation: opts.segmentation,
            sourceSegmentationContentSha256: SHA_A,
            sourceSegmentationLogicalDigestSha256: SHA_A,
            grid: TEST_GRID,
            algorithmId: "spatial.volume.binary-voxel-count",
            algorithmVersion: "1.0.0",
            definition: "count(mask > 0) * abs(det(voxelToWorld[0:3,0:3])) mm^3; mL = mm^3 / 1000",
            toleranceMm3: 1e-6,
            overlapPolicy: "independent-per-segment",
            affineDeterminant: 0.75,
            voxelVolumeMm3: 0.75,
            segments: [
              {
                segmentId: "Tumor_1",
                segmentNumber: 2,
                label: "Tumor_1",
                voxelCount: voxels,
                voxelVolumeMm3: 0.75,
                affineDeterminant: 0.75,
                volumeMm3: volMm3,
                volumeMl: volMm3 / 1000,
                bboxIjk: [10, 20, 10, 20, 5, 15],
                isEmpty: false,
                sourceCheckpointAssetId: null,
                sourceLogicalMaskSha256: SHA_A,
              },
            ],
            totalMeasuredSegments: 1,
            computedAt: new Date().toISOString(),
          }
          return {
            jobId: `job-vol-r${opts.segmentation.revision}`,
            cancel: vi.fn(),
            waitForResult: async () => ({ output: out }),
          }
        }),
        reconstruct: vi.fn(async (opts: { segmentation: ArtifactRef }) => {
          reconstructCallIndex += 1
          if (reconstructCallIndex === 1) {
            // Delayed @1 reconstruction that finishes AFTER @2!
            return {
              jobId: "job-mesh-r1-delayed",
              cancel: vi.fn(),
              waitForResult: () =>
                new Promise<{ output: SpatialReconstructOutput }>((res) => {
                  resolveDelayedR1 = res
                }),
            }
          }
          if (reconstructCallIndex === 2) {
            // Fast @2 reconstruction
            const out2 = makeMeshOutput({
              meshRef: { id: "mesh-r2", revision: 1 },
              segRef: opts.segmentation,
              triangles: 4200,
              maskVoxels: 1139,
              jobId: "job-mesh-r2",
            })
            return {
              jobId: "job-mesh-r2",
              cancel: vi.fn(),
              waitForResult: async () => ({ output: out2 }),
            }
          }
          // Third call: cancellable mid-job reconstruction
          return {
            jobId: "job-cancel-1",
            cancel: cancelSpy,
            waitForResult: () =>
              new Promise<{ output: SpatialReconstructOutput }>((_res, rej) => {
                rejectCancelJob = rej
              }),
          }
        }),
        inspectMesh: vi.fn(),
      },
      scenes: {
        list: vi.fn(async () => ({
          schemaVersion: 1,
          workspaceId: "ws-ms31",
          projectId: "proj-ms31",
          items: [],
          totalCount: 0,
        })),
        save: vi.fn(async (opts: { name: string; viewport: SceneSaveOutput["viewport"] }) => ({
          schemaVersion: 1,
          workspaceId: "ws-ms31",
          projectId: "proj-ms31",
          scene: { id: "scene-1", revision: 1 },
          sceneAsset: {
            assetId: "asset-scene-1",
            sha256: SHA_A,
            byteLength: 200,
            mediaType: "application/json",
          },
          contentSha256: SHA_A,
          name: opts.name,
          description: null,
          volumeRef: { id: "vol-1", revision: 1 },
          segmentationRef: { id: "seg-1", revision: 2 },
          meshRefs: [],
          measurementRefs: [],
          draftId: null,
          viewport: opts.viewport,
          pinnedDigests: {
            volumeContentSha256: SHA_A,
            segmentationContentSha256: SHA_B,
            segmentationLogicalDigestSha256: SHA_B,
          },
          isHistorical: false,
          latestSegmentationRevision: 2,
          latestVolumeRevision: 1,
          savedAt: new Date().toISOString(),
        })),
        inspect: vi.fn(async (ref: ArtifactRef): Promise<SceneInspectOutput> => ({
          schemaVersion: 1,
          workspaceId: "ws-ms31",
          projectId: "proj-ms31",
          scene: ref,
          contentSha256: SHA_A,
          name: "Scene 1",
          description: null,
          volumeRef: { id: "vol-1", revision: 1 },
          segmentationRef: { id: "seg-1", revision: 1 },
          meshRefs: [],
          measurementRefs: [],
          draftId: null,
          viewport: {
            layout: "mpr",
            show3DPanel: true,
            activePlane: "axial",
            crosshairVoxel: [10, 10, 14],
            zoom: 1,
            pan: [0, 0],
            windowWidth: 150,
            windowLevel: 30,
            showOverlay: true,
            selectedSegmentId: "Tumor_1",
            camera3D: { azimuthRad: -0.5, elevationRad: 0.3, zoomFactor: 1.2 },
            segmentAppearance: [],
          },
          pinnedDigests: {
            volumeContentSha256: SHA_A,
            segmentationContentSha256: SHA_B,
            segmentationLogicalDigestSha256: SHA_B,
          },
          isHistorical: true,
          latestSegmentationRevision: 2,
          latestVolumeRevision: 1,
          medicalDigestUnchanged: true,
          savedAt: new Date().toISOString(),
        })),
      },
    }

    const fakeClient = {
      projects: {
        open: () => mockProjectClient,
      },
    } as unknown as MedicalSpatialClient

    const ctrl = new StudioSpatialController({
      client: fakeClient,
      workspaceId: "ws-ms31",
      projectId: "proj-ms31",
      volumeRef: { id: "vol-1", revision: 1 },
      grid: TEST_GRID,
      initialSourceRef: { id: "seg-1", revision: 1 },
    })

    // 1. Measure @1 volume
    const m1 = await ctrl.computeSegmentVolume({
      segmentationRef: { id: "seg-1", revision: 1 },
      segmentId: "Tumor_1",
      segmentLabel: "Tumor_1",
    })
    expect(m1?.voxelCount).toBe(1000)
    expect(m1?.volumeMm3).toBe(750)

    // 2. Start slow @1 reconstruction (in-flight)
    const slowR1Promise = ctrl.reconstructFormalSurface({
      segmentationRef: { id: "seg-1", revision: 1 },
      segmentId: "Tumor_1",
      segmentLabel: "Tumor_1",
    })

    // 3. Advance active revision to @2 -> @1 measurement is now Historical!
    ctrl.setActiveSourceRef({ id: "seg-1", revision: 2 })
    expect(isArtifactRefHistorical(m1!.sourceSegmentation, ctrl.getState().activeSourceRef)).toBe(true)

    // 4. Measure @2 volume -> verify exact before/after delta parity (139 * 0.75 = 104.25 mm^3)
    const m2 = await ctrl.computeSegmentVolume({
      segmentationRef: { id: "seg-1", revision: 2 },
      segmentId: "Tumor_1",
      segmentLabel: "Tumor_1",
    })
    expect(m2?.voxelCount).toBe(1139)
    const delta = ctrl.getState().deltaBySegment["Tumor_1"]
    expect(delta).toBeDefined()
    expect(delta.addedVoxels).toBe(155)
    expect(delta.removedVoxels).toBe(16)
    expect(delta.netDeltaVoxels).toBe(139)
    expect(delta.displayedDeltaMm3).toBeCloseTo(104.25, 6)
    expect(delta.expectedDeltaFromNetVoxelsMm3).toBeCloseTo(104.25, 6)
    expect(delta.deltaParityOk).toBe(true)

    // 5. Complete fast @2 formal surface reconstruction
    const mesh2 = await ctrl.reconstructFormalSurface({
      segmentationRef: { id: "seg-1", revision: 2 },
      segmentId: "Tumor_1",
      segmentLabel: "Tumor_1",
    })
    expect(mesh2?.meshRef.id).toBe("mesh-r2")
    expect(ctrl.getState().activeMeshKeyBySegment["Tumor_1"]).toBe("mesh-r2@1")

    // 6. Now delayed @1 reconstruction finishes late -> MUST NOT overwrite @2!
    resolveDelayedR1({
      output: makeMeshOutput({
        meshRef: { id: "mesh-r1-late", revision: 1 },
        segRef: { id: "seg-1", revision: 1 },
        triangles: 3800,
        maskVoxels: 1000,
        jobId: "job-mesh-r1-delayed",
      }),
    })
    await slowR1Promise
    expect(ctrl.getState().activeMeshKeyBySegment["Tumor_1"]).toBe("mesh-r2@1")
    expect(ctrl.getState().guardedLateCompletionCount).toBe(1)
    expect(ctrl.getState().meshes.some((m) => m.meshRef.id === "mesh-r1-late")).toBe(true)

    // 7. Start another reconstruction and cancel it mid-flight -> prior @2 surface stays preserved!
    const cancellablePromise = ctrl.reconstructFormalSurface({
      segmentationRef: { id: "seg-1", revision: 2 },
      segmentId: "Tumor_1",
      segmentLabel: "Tumor_1",
      smoothingIterations: 10,
    })
    // Let submit resolve & register job
    await Promise.resolve()
    await Promise.resolve()
    const okCancel = await ctrl.cancelJob("job-cancel-1")
    expect(okCancel).toBe(true)
    await cancellablePromise
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(ctrl.getState().activeMeshKeyBySegment["Tumor_1"]).toBe("mesh-r2@1")
    expect(ctrl.getState().lastCancelledJobId).toBe("job-cancel-1")

    ctrl.dispose()
  })

  it("hydrates segmentation logical digests and saves/reloads patient-LPS point landmarks (MS-32)", async () => {
    const landmarkPayload = {
      schemaVersion: 1 as const,
      kind: "annotation" as const,
      annotationKind: "point-landmark" as const,
      label: "Tumor_1_Interior_LPS",
      description: "Verified interior landmark",
      pointLPS: [-101.835984, -84.662172, -292.5] as [number, number, number],
      frameId: "frame-ms31-test",
      dicomFrameOfReferenceUID: null,
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
      referenceArtifact: { id: "seg-1", revision: 2 },
      referenceArtifactKind: "segmentation" as const,
      referenceArtifactContentSha256: SHA_A,
      segmentId: "Tumor_1",
      localPoint: null,
      localCoordinateSystem: null,
      appliedTransforms: null,
      createdAt: "2026-12-16T00:00:00.000Z",
    }

    const mockProjectClient = {
      artifacts: {
        list: vi.fn(async (opts?: { kind?: string }) => {
          if (opts?.kind === "annotation") {
            return {
              items: [{ id: "ann-lm-1", latestRevision: 1 }],
              nextCursor: null,
            }
          }
          return { items: [], nextCursor: null }
        }),
        getRevision: vi.fn(async () => ({
          artifactRef: { id: "ann-lm-1", revision: 1 },
          payload: landmarkPayload,
        })),
      },
      segmentations: {
        inspect: vi.fn(async () => ({
          segmentationLogicalDigestSha256: SHA_A,
          segments: [
            { segmentId: "Tumor_1", logicalMaskSha256: SHA_B },
          ],
        })),
      },
      annotations: {
        createPoint: vi.fn(async (input: { label: string; pointLPS: [number, number, number] }) => ({
          output: {
            annotation: { id: "ann-lm-2", revision: 1 },
            label: input.label,
            description: null,
            pointLPS: input.pointLPS,
            frameId: "frame-ms31-test",
            referenceArtifact: { id: "seg-1", revision: 2 },
            segmentId: "Tumor_1",
            createdAt: "2026-12-16T01:00:00.000Z",
          },
        })),
      },
      scenes: {
        list: vi.fn(async () => ({ items: [], totalCount: 0 })),
      },
    }

    const mockClient = {
      projects: { open: () => mockProjectClient },
    } as unknown as MedicalSpatialClient

    const ctrl = new StudioSpatialController({
      client: mockClient,
      workspaceId: "ws-ms32",
      projectId: "proj-ms32",
      volumeRef: { id: "vol-1", revision: 1 },
      grid: TEST_GRID,
      initialSourceRef: { id: "seg-1", revision: 2 },
    })

    await ctrl.hydrateFromCore()
    expect(ctrl.getState().activeSegmentationLogicalDigestSha256).toBe(SHA_A)
    expect(ctrl.getState().activeSegmentLogicalMaskSha256ById["Tumor_1"]).toBe(SHA_B)
    expect(ctrl.getState().landmarks).toHaveLength(1)
    expect(ctrl.getState().landmarks[0]?.label).toBe("Tumor_1_Interior_LPS")
    expect(ctrl.getState().landmarks[0]?.pointLPS).toEqual([-101.835984, -84.662172, -292.5])

    const created = await ctrl.savePointLandmark({
      label: "Manual_LPS_Check",
      pointLPS: [-77.92, -45.32, -297],
      referenceArtifact: { id: "seg-1", revision: 2 },
      segmentId: "Tumor_1",
    })
    expect(created?.landmarkRef.id).toBe("ann-lm-2")
    expect(ctrl.getState().landmarks).toHaveLength(2)

    ctrl.dispose()
  })
})
