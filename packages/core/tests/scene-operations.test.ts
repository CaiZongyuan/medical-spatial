import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AlgorithmMeasurementPayloadSchema,
  type AuthPrincipal,
  ComponentsMeasurementPayloadSchema,
  DistanceMeasurementPayloadSchema,
  MeshPayloadSchema,
  PLANE_SPLIT_NORMAL_REVERSAL_RULE,
  PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
  type RegularGrid,
  SCHEMA_VERSION,
  SEGMENTATION_COMPONENTS_ALGORITHM_ID,
  SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_DISTANCE_MEASUREMENT_KIND,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
  SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
  SPATIAL_RECONSTRUCT_ISOVALUE,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
  SPLIT_CLINICAL_DISCLAIMER,
  SPLIT_GEOMETRIC_RATIO_SCOPE,
  type SceneInspectOutput,
  type SceneListOutput,
  type SceneSaveOutput,
  SegmentationPayloadSchema,
  SplitByPlaneMeasurementPayloadSchema,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import { CoreStoreError } from "../src/errors.js"
import {
  OperationRegistry,
  registerDefaultCoreOperations,
} from "../src/operation-registry.js"
import { WorkspaceStore } from "../src/store.js"

const FULL_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.PROJECT_READ,
  SERVICE_PERMISSIONS.PROJECT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
] as const

function makePrincipal(
  actorId: string,
  projects: string[],
  extra?: { allowedSegments?: string[] },
): AuthPrincipal {
  return {
    actorId,
    principalKind: "cli",
    allowedWorkspaces: ["ws-scene-test"],
    allowedProjects: projects,
    permissions: [...FULL_PERMS],
    ...(extra?.allowedSegments ? { allowedSegments: extra.allowedSegments } : {}),
  } as AuthPrincipal
}

describe("MS-31 scene.save / scene.inspect / scene.list operations & D03 auth-before-idempotency", () => {
  const dirs: string[] = []
  const stores: WorkspaceStore[] = []

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close()
    }
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  function setupWorkspace() {
    const dir = mkdtempSync(join(tmpdir(), "ms31-scene-core-"))
    dirs.push(dir)
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-scene-test",
    })
    stores.push(store)
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })

    const volA = store.putArtifact({
      projectId: "proj-a",
      artifactId: "vol-a",
      kind: "volume",
      name: "CT A",
      actorId: "seed",
      idempotencyKey: "seed-vol-a",
      operationName: "study.import",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode("ct-a-bytes"),
      mediaType: "application/octet-stream",
      payload: { schemaVersion: 1, kind: "volume" },
    })
    const volARef = { id: volA.revision.id, revision: volA.revision.revision }

    const segA1 = store.putArtifact({
      projectId: "proj-a",
      artifactId: "seg-a",
      kind: "segmentation",
      name: "SEG A",
      actorId: "seed",
      idempotencyKey: "seed-seg-a1",
      operationName: "segmentation.import",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode("seg-a1-bytes"),
      mediaType: "application/json",
      sources: [volARef],
      payload: { schemaVersion: 1, kind: "segmentation" },
    })
    const segA1Ref = { id: segA1.revision.id, revision: segA1.revision.revision }

    const volB = store.putArtifact({
      projectId: "proj-b",
      artifactId: "vol-b",
      kind: "volume",
      name: "CT B",
      actorId: "seed",
      idempotencyKey: "seed-vol-b",
      operationName: "study.import",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode("ct-b-bytes"),
      mediaType: "application/octet-stream",
      payload: { schemaVersion: 1, kind: "volume" },
    })
    const volBRef = { id: volB.revision.id, revision: volB.revision.revision }

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    return { store, registry, volA, volARef, segA1, segA1Ref, volB, volBRef }
  }

  it("saves two independent scenes separately from medical revisions, preserves exact digests, and detects historical status after seg advances", async () => {
    const { store, registry, volARef, segA1, segA1Ref } = setupWorkspace()
    const principal = makePrincipal("researcher-1", ["proj-a"])

    const segBefore = store.getArtifact("seg-a")
    expect(segBefore?.latestRevision).toBe(1)

    // Save Scene 1 (MPR + 3D, W/L Liver, Tumor_1 visible)
    const save1Res = await registry.execute({
      operationId: "scene.save",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      idempotencyKey: "idem-scene-1",
      input: {
        schemaVersion: SCHEMA_VERSION,
        name: "Scene 1 · Liver MPR",
        volumeRef: volARef,
        segmentationRef: segA1Ref,
        viewport: {
          layout: "mpr",
          show3DPanel: true,
          activePlane: "axial",
          crosshairVoxel: [120, 140, 87],
          zoom: 1.0,
          pan: [0, 0],
          windowWidth: 150,
          windowLevel: 30,
          showOverlay: true,
          selectedSegmentId: "Tumor_1",
          camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1.0 },
          segmentAppearance: [
            { segmentId: "Liver", visible: true, opacity: 0.36 },
            { segmentId: "Tumor_1", visible: true, opacity: 0.8 },
          ],
        },
      },
    })
    expect(save1Res.kind).toBe("sync")
    const scene1 = save1Res.response.data as SceneSaveOutput
    expect(scene1.scene.revision).toBe(1)
    expect(scene1.isHistorical).toBe(false)

    // Save Scene 2 (Refine, W/L Soft Tissue, Liver hidden, different camera orbit)
    const save2Res = await registry.execute({
      operationId: "scene.save",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      idempotencyKey: "idem-scene-2",
      input: {
        schemaVersion: SCHEMA_VERSION,
        name: "Scene 2 · Tumor Focus",
        volumeRef: volARef,
        segmentationRef: segA1Ref,
        viewport: {
          layout: "refine",
          show3DPanel: true,
          activePlane: "coronal",
          crosshairVoxel: [200, 180, 92],
          zoom: 1.8,
          pan: [12, -8],
          windowWidth: 400,
          windowLevel: 40,
          showOverlay: true,
          selectedSegmentId: "Tumor_1",
          camera3D: { azimuthRad: 1.57, elevationRad: 0.6, zoomFactor: 1.6 },
          segmentAppearance: [
            { segmentId: "Liver", visible: false, opacity: 0.36 },
            { segmentId: "Tumor_1", visible: true, opacity: 0.95 },
          ],
        },
      },
    })
    expect(save2Res.kind).toBe("sync")
    const scene2 = save2Res.response.data as SceneSaveOutput
    expect(scene2.scene.id).not.toBe(scene1.scene.id)

    // CRITICAL AC2: saving scenes NEVER incremented medical segmentation or volume revisions!
    expect(store.getArtifact("seg-a")?.latestRevision).toBe(1)
    expect(store.getArtifact("vol-a")?.latestRevision).toBe(1)
    expect(store.getRevision(segA1Ref)?.contentSha256).toBe(
      segA1.revision.contentSha256,
    )

    // Idempotent replay with identical key returns exact same scene ref
    const replayRes = await registry.execute({
      operationId: "scene.save",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      idempotencyKey: "idem-scene-1",
      input: {
        schemaVersion: SCHEMA_VERSION,
        name: "Scene 1 · Liver MPR",
        volumeRef: volARef,
        segmentationRef: segA1Ref,
        viewport: {
          layout: "mpr",
          show3DPanel: true,
          activePlane: "axial",
          crosshairVoxel: [120, 140, 87],
          zoom: 1.0,
          pan: [0, 0],
          windowWidth: 150,
          windowLevel: 30,
          showOverlay: true,
          selectedSegmentId: "Tumor_1",
          camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1.0 },
          segmentAppearance: [
            { segmentId: "Liver", visible: true, opacity: 0.36 },
            { segmentId: "Tumor_1", visible: true, opacity: 0.8 },
          ],
        },
      },
    })
    expect(replayRes.kind).toBe("sync")
    expect(replayRes.response.replayed).toBe(true)
    expect((replayRes.response.data as SceneSaveOutput).scene).toEqual(
      scene1.scene,
    )

    // Advance segmentation to @2 -> Scene 1 now reports isHistorical=true, medicalDigestUnchanged=true
    store.putArtifact({
      projectId: "proj-a",
      artifactId: "seg-a",
      kind: "segmentation",
      name: "SEG A",
      actorId: "seed",
      idempotencyKey: "seed-seg-a2",
      operationName: "annotation.applyStroke",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode("seg-a2-bytes"),
      mediaType: "application/json",
      sources: [volARef],
      payload: { schemaVersion: 1, kind: "segmentation" },
    })

    const inspect1Res = await registry.execute({
      operationId: "scene.inspect",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      input: { schemaVersion: SCHEMA_VERSION, scene: scene1.scene },
    })
    expect(inspect1Res.kind).toBe("sync")
    const inspected1 = inspect1Res.response.data as SceneInspectOutput
    expect(inspected1.isHistorical).toBe(true)
    expect(inspected1.latestSegmentationRevision).toBe(2)
    expect(inspected1.medicalDigestUnchanged).toBe(true)
    expect(inspected1.viewport.windowWidth).toBe(150)

    const inspect2Res = await registry.execute({
      operationId: "scene.inspect",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      input: { schemaVersion: SCHEMA_VERSION, scene: scene2.scene },
    })
    expect(inspect2Res.kind).toBe("sync")
    const inspected2 = inspect2Res.response.data as SceneInspectOutput
    expect(inspected2.viewport.layout).toBe("refine")
    expect(inspected2.viewport.windowWidth).toBe(400)
    expect(inspected2.viewport.segmentAppearance[0]?.visible).toBe(false)

    // scene.list returns both scenes for vol-a
    const listRes = await registry.execute({
      operationId: "scene.list",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      input: { schemaVersion: SCHEMA_VERSION, volumeId: "vol-a" },
    })
    expect(listRes.kind).toBe("sync")
    const listed = listRes.response.data as SceneListOutput
    expect(listed.totalCount).toBe(2)
    expect(listed.items.map((i) => i.scene.id).sort()).toEqual(
      [scene1.scene.id, scene2.scene.id].sort(),
    )
  })

  it("enforces D03 auth-before-idempotency for cross-project references and allowedSegments", async () => {
    const { registry, volARef, segA1Ref, volBRef } = setupWorkspace()
    const projAPrincipal = makePrincipal("researcher-a", ["proj-a"])
    const restrictedSegPrincipal = makePrincipal("seg-scoped", ["proj-a"], {
      allowedSegments: ["Tumor_1"],
    })

    // First save a valid scene under idem-auth-check
    const okRes = await registry.execute({
      operationId: "scene.save",
      principal: projAPrincipal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      idempotencyKey: "idem-auth-check",
      input: {
        schemaVersion: SCHEMA_VERSION,
        name: "Valid Scene",
        volumeRef: volARef,
        segmentationRef: segA1Ref,
        viewport: {
          layout: "mpr",
          crosshairVoxel: [10, 10, 10],
          windowWidth: 150,
          windowLevel: 30,
          selectedSegmentId: "Tumor_1",
          segmentAppearance: [
            { segmentId: "Liver", visible: true, opacity: 0.4 },
            { segmentId: "Tumor_1", visible: true, opacity: 0.8 },
          ],
        },
      },
    })
    expect(okRes.kind).toBe("sync")
    const savedScene = okRes.response.data as SceneSaveOutput

    // Reuse SAME idempotencyKey with a cross-project volumeRef (vol-b owned by proj-b):
    // MUST throw PERMISSION_DENIED BEFORE IDEMPOTENCY_CONFLICT!
    await expect(
      registry.execute({
        operationId: "scene.save",
        principal: projAPrincipal,
        workspaceId: "ws-scene-test",
        projectId: "proj-a",
        idempotencyKey: "idem-auth-check",
        input: {
          schemaVersion: SCHEMA_VERSION,
          name: "Cross-Project Probe",
          volumeRef: volBRef,
          viewport: {
            layout: "mpr",
            crosshairVoxel: [10, 10, 10],
            windowWidth: 150,
            windowLevel: 30,
          },
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" } satisfies Partial<CoreStoreError>)

    // Principal restricted to allowedSegments=["Tumor_1"] cannot save or inspect a scene referencing "Liver"
    await expect(
      registry.execute({
        operationId: "scene.save",
        principal: restrictedSegPrincipal,
        workspaceId: "ws-scene-test",
        projectId: "proj-a",
        idempotencyKey: "idem-seg-denied",
        input: {
          schemaVersion: SCHEMA_VERSION,
          name: "Unauthorized Segment Scene",
          volumeRef: volARef,
          segmentationRef: segA1Ref,
          viewport: {
            layout: "mpr",
            crosshairVoxel: [10, 10, 10],
            windowWidth: 150,
            windowLevel: 30,
            selectedSegmentId: "Liver",
            segmentAppearance: [{ segmentId: "Liver", visible: true, opacity: 0.5 }],
          },
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" } satisfies Partial<CoreStoreError>)

    await expect(
      registry.execute({
        operationId: "scene.inspect",
        principal: restrictedSegPrincipal,
        workspaceId: "ws-scene-test",
        projectId: "proj-a",
        input: { schemaVersion: SCHEMA_VERSION, scene: savedScene.scene },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" } satisfies Partial<CoreStoreError>)
  })

  it("records segmentationLogicalDigestSha256 (not contentDigestSha256) in scene.save / scene.inspect / scene.list", async () => {
    const { store, registry, volARef } = setupWorkspace()
    const principal = makePrincipal("researcher-digest", ["proj-a"])

    const grid: RegularGrid = {
      schemaVersion: SCHEMA_VERSION,
      spatial: {
        kind: "patient",
        frameId: "frame-digest-test",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [8, 8, 4],
      voxelToWorld: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest",
      dtype: "uint8",
      voxelOrigin: "center",
    }

    const CONTENT_DIGEST = "1".repeat(64)
    const LOGICAL_DIGEST = "2".repeat(64)
    const SEG_MASK_SHA = "3".repeat(64)

    const segPayload = SegmentationPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      sourceFormat: "dicom-seg",
      targetVolume: volARef,
      grid,
      regularGrid: grid,
      overlapPolicy: "allow-overlap",
      approvedHead: null,
      referenceStatus: "unapproved-reference",
      sourceSeg: null,
      segmentCount: 1,
      segments: [
        {
          segmentId: "Tumor_1",
          segmentNumber: 1,
          label: "Tumor_1",
          voxelCount: 0,
          volumeMm3: 0,
          volumeMl: 0,
          bboxXYZ: null,
          bboxIjk: null,
          nonEmptySlices: [],
          nonEmptySliceCount: 0,
          referencedFrameCount: 0,
          zeroFilledSliceCount: 4,
          sourceFrameCount: 0,
          sourceSopReferences: [],
          sliceDigestsSha256: [SEG_MASK_SHA, SEG_MASK_SHA, SEG_MASK_SHA, SEG_MASK_SHA],
          objectDigestSha256: SEG_MASK_SHA,
          checkpointAsset: null,
          checkpointAssetId: null,
          checkpointIndex: {
            schemaVersion: SCHEMA_VERSION,
            encodingVersion: 1,
            codec: "zstd",
            compressionLevel: 1,
            chunkDepthZ: 8,
            segmentNumber: 1,
            segmentLabel: "Tumor_1",
            referenceGrid: grid,
            empty: true,
            bboxXYZ: null,
            localDimsXYZ: [0, 0, 0],
            rowStrideBytes: 0,
            voxelCount: 0,
            logicalMaskSha256: SEG_MASK_SHA,
            payloadByteLength: 0,
            indexByteLength: 0,
            chunks: [],
          },
          logicalMaskSha256: SEG_MASK_SHA,
        },
      ],
      overlapSummary: [],
      contentDigestSha256: CONTENT_DIGEST,
      segmentationLogicalDigestSha256: LOGICAL_DIGEST,
    })

    const segPut = store.putArtifact({
      projectId: "proj-a",
      artifactId: "seg-full-digest",
      kind: "segmentation",
      name: "SEG Full Digest",
      actorId: "seed",
      idempotencyKey: "seed-seg-full-digest",
      operationName: "segmentation.import",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode(JSON.stringify(segPayload)),
      mediaType: "application/json",
      sources: [volARef],
      payload: segPayload as unknown as Record<string, unknown>,
    })
    const segRef = { id: segPut.revision.id, revision: segPut.revision.revision }

    const saveRes = await registry.execute({
      operationId: "scene.save",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      idempotencyKey: "idem-scene-digest",
      input: {
        schemaVersion: SCHEMA_VERSION,
        name: "Digest Parity Scene",
        volumeRef: volARef,
        segmentationRef: segRef,
        viewport: {
          layout: "mpr",
          crosshairVoxel: [1, 1, 1],
          windowWidth: 150,
          windowLevel: 30,
          selectedSegmentId: "Tumor_1",
        },
      },
    })
    expect(saveRes.kind).toBe("sync")
    const saved = saveRes.response.data as SceneSaveOutput
    expect(saved.pinnedDigests.segmentationLogicalDigestSha256).toBe(LOGICAL_DIGEST)
    expect(saved.pinnedDigests.segmentationLogicalDigestSha256).not.toBe(CONTENT_DIGEST)

    const inspectRes = await registry.execute({
      operationId: "scene.inspect",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      input: { schemaVersion: SCHEMA_VERSION, scene: saved.scene },
    })
    expect(inspectRes.kind).toBe("sync")
    const inspected = inspectRes.response.data as SceneInspectOutput
    expect(inspected.pinnedDigests.segmentationLogicalDigestSha256).toBe(LOGICAL_DIGEST)
    expect(inspected.medicalDigestUnchanged).toBe(true)

    const listRes = await registry.execute({
      operationId: "scene.list",
      principal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      input: { schemaVersion: SCHEMA_VERSION, volumeId: volARef.id },
    })
    expect(listRes.kind).toBe("sync")
    const listed = listRes.response.data as SceneListOutput
    const found = listed.items.find((i) => i.scene.id === saved.scene.id)
    expect(found?.pinnedDigests.segmentationLogicalDigestSha256).toBe(LOGICAL_DIGEST)
  })

  it("enforces D03 allowedSegments before idempotency across meshRefs and ALL measurement kinds (components, distance, splitByPlane, algorithm, and unrecognized fail-closed)", async () => {
    const { store, registry, volARef, segA1Ref } = setupWorkspace()
    const fullPrincipal = makePrincipal("researcher-full", ["proj-a"])
    const restrictedPrincipal = makePrincipal("researcher-tumor-only", ["proj-a"], {
      allowedSegments: ["Tumor_1"],
    })

    const grid: RegularGrid = {
      schemaVersion: SCHEMA_VERSION,
      spatial: {
        kind: "patient",
        frameId: "frame-auth-test",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [8, 8, 4],
      voxelToWorld: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest",
      dtype: "uint8",
      voxelOrigin: "center",
    }
    const SHA_X = "a".repeat(64)
    const SHA_Y = "b".repeat(64)
    const NOW = new Date().toISOString()

    // 1. Seed unauthorized Liver mesh
    const liverMeshPayload = MeshPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "mesh",
      meshRole: "formal",
      sourceSegmentation: segA1Ref,
      sourceSegmentationContentSha256: SHA_X,
      sourceSegmentationLogicalDigestSha256: SHA_X,
      sourceLogicalMaskSha256: SHA_Y,
      segmentId: "Liver",
      segmentNumber: 1,
      label: "Liver",
      frameId: "frame-auth-test",
      unit: "mm",
      coordinateSystem: "LPS",
      grid,
      algorithmId: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
      algorithmVersion: SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
      vtkVersion: "9.7.2",
      isovalue: SPATIAL_RECONSTRUCT_ISOVALUE,
      boundaryPadVoxels: SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
      parameters: {
        smoothingIterations: 0,
        smoothingPassBand: 0.1,
        decimationTargetReduction: 0,
      },
      cacheKeySha256: SHA_X,
      isEmpty: false,
      vertexCount: 10,
      triangleCount: 8,
      rawDegenerateTriangleCount: 0,
      degenerateTriangleCount: 0,
      boundsLPS: [0, 5, 0, 5, 0, 3],
      cropGeometry: null,
      surfaceAreaMm2: 100,
      meshEnclosedVolumeMm3: 50,
      sourceMaskVoxelCount: 50,
      sourceMaskVolumeMm3: 50,
      sourceMaskVolumeMl: 0.05,
      volumeMeasurementNote: "Mask-based audit volume.",
      surfaceSha256: SHA_Y,
      vtpAssetRef: null,
      binaryGeometryAssetRef: null,
      jobId: "job-mesh-liver",
      computedAt: NOW,
    })
    const liverMeshPut = store.putArtifact({
      projectId: "proj-a",
      artifactId: "mesh-liver",
      kind: "mesh",
      name: "Liver Formal Mesh",
      actorId: "seed",
      idempotencyKey: "seed-mesh-liver",
      operationName: "spatial.reconstruct",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode(JSON.stringify(liverMeshPayload)),
      mediaType: "application/json",
      payload: liverMeshPayload as unknown as Record<string, unknown>,
    })
    const liverMeshRef = { id: liverMeshPut.revision.id, revision: liverMeshPut.revision.revision }

    // 2. Seed unauthorized segmentation.components measurement
    const compPayload = ComponentsMeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "segmentation.components",
      sourceSegmentation: segA1Ref,
      sourceSegmentationContentSha256: SHA_X,
      sourceSegmentId: "Liver",
      sourceSegmentNumber: 1,
      sourceSegmentLabel: "Liver",
      sourceLogicalMaskSha256: SHA_Y,
      grid,
      connectivity: "6-face",
      connectivityDescription: "6-face",
      minVoxels: 1,
      algorithmId: SEGMENTATION_COMPONENTS_ALGORITHM_ID,
      algorithmVersion: SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
      affineDeterminant: 1,
      voxelVolumeMm3: 1,
      totalSourceVoxels: 50,
      totalSourceVolumeMm3: 50,
      totalSourceVolumeMl: 0.05,
      totalComponentCount: 1,
      filteredComponentCount: 1,
      excludedComponentCount: 0,
      components: [],
      computedAt: NOW,
    })
    const compPut = store.putArtifact({
      projectId: "proj-a",
      artifactId: "meas-comp-liver",
      kind: "measurement",
      name: "Liver Components",
      actorId: "seed",
      idempotencyKey: "seed-meas-comp-liver",
      operationName: "segmentation.components",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode(JSON.stringify(compPayload)),
      mediaType: "application/json",
      payload: compPayload as unknown as Record<string, unknown>,
    })
    const compRef = { id: compPut.revision.id, revision: compPut.revision.revision }

    // 3. Seed unauthorized spatial.distance measurement (Tumor_1 to Liver)
    const distPayload = DistanceMeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: SPATIAL_DISTANCE_MEASUREMENT_KIND,
      definition: "surface-to-surface",
      definitionDescription: "Minimum continuous triangle surface distance",
      unit: "mm",
      coordinateSystem: "LPS",
      frameId: "frame-auth-test",
      distanceMm: 4.5,
      pointA: [0, 0, 0],
      pointB: [4.5, 0, 0],
      midpointLPS: [2.25, 0, 0],
      deltaLPS: [4.5, 0, 0],
      isCoincident: false,
      surfacesIntersect: false,
      endpointA: {
        role: "A",
        pointLPS: [0, 0, 0],
        feature: "face-interior",
        label: "Tumor_1",
        frameId: "frame-auth-test",
        sourceArtifact: null,
        sourceKind: "mesh",
        triangleIndex: 0,
        barycentricCoords: [1, 0, 0],
        segmentId: "Tumor_1",
      },
      endpointB: {
        role: "B",
        pointLPS: [4.5, 0, 0],
        feature: "face-interior",
        label: "Liver",
        frameId: "frame-auth-test",
        sourceArtifact: liverMeshRef,
        sourceKind: "mesh",
        triangleIndex: 0,
        barycentricCoords: [1, 0, 0],
        segmentId: "Liver",
      },
      algorithmId: "spatial.distance.surface-continuous-triangle-bvh",
      algorithmVersion: "1.0.0",
      engineVersion: "0.1.0",
      vtkVersion: "9.7.2",
      approximationMode: "exact-continuous-triangle",
      isApproximation: false,
      approximationSemantics: "exact",
      precisionMm: 1e-6,
      toleranceMm: 1e-5,
      maxErrorBoundMm: 0,
      distanceLowerBoundMm: 4.5,
      distanceUpperBoundMm: 4.5,
      errorModelDescription: "exact",
      simplificationParameters: null,
      sourceProvenance: [
        {
          role: "A",
          kind: "mesh",
          artifact: null,
          contentSha256: null,
          frameId: "frame-auth-test",
          label: "Tumor_1",
          segmentId: "Tumor_1",
          sourceSegmentation: segA1Ref,
          sourceLogicalMaskSha256: SHA_X,
          surfaceSha256: SHA_X,
          referenceArtifact: null,
          localPoint: null,
          localCoordinateSystem: null,
          appliedTransforms: null,
        },
        {
          role: "B",
          kind: "mesh",
          artifact: liverMeshRef,
          contentSha256: SHA_Y,
          frameId: "frame-auth-test",
          label: "Liver",
          segmentId: "Liver",
          sourceSegmentation: segA1Ref,
          sourceLogicalMaskSha256: SHA_Y,
          surfaceSha256: SHA_Y,
          referenceArtifact: null,
          localPoint: null,
          localCoordinateSystem: null,
          appliedTransforms: null,
        },
      ],
      sources: [liverMeshRef],
      isHistoricalAtComputation: false,
      staleSourcesAtComputation: [],
      diagnosticsAtComputation: [],
      resultDigestSha256: SHA_X,
      jobId: "job-dist-liver",
      computedAt: NOW,
    })
    const distPut = store.putArtifact({
      projectId: "proj-a",
      artifactId: "meas-dist-liver",
      kind: "measurement",
      name: "Tumor to Liver Distance",
      actorId: "seed",
      idempotencyKey: "seed-meas-dist-liver",
      operationName: "spatial.distance",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode(JSON.stringify(distPayload)),
      mediaType: "application/json",
      payload: distPayload as unknown as Record<string, unknown>,
    })
    const distRef = { id: distPut.revision.id, revision: distPut.revision.revision }

    // 4. Seed unauthorized spatial.splitByPlane measurement
    const splitPayload = SplitByPlaneMeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "spatial.splitByPlane",
      operationId: "spatial.splitByPlane",
      operationVersion: "1.0.0",
      algorithmId: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
      algorithmVersion: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
      sourceSegmentation: segA1Ref,
      sourceSegmentationContentSha256: SHA_X,
      sourceSegmentId: "Liver",
      sourceSegmentNumber: 1,
      sourceSegmentLabel: "Liver",
      sourceLogicalMaskSha256: SHA_Y,
      outputSegmentation: segA1Ref,
      positiveOutput: {
        side: "positive",
        segmentation: segA1Ref,
        segmentId: "Liver_pos",
        segmentNumber: 2,
        label: "Liver (+)",
        voxelCount: 25,
        volumeMm3: 25,
        volumeMl: 0.025,
        geometricRatio: 0.5,
        geometricPercent: 50,
        bboxIjk: [0, 4, 0, 4, 0, 2],
        isEmpty: false,
        logicalMaskSha256: SHA_X,
      },
      negativeOutput: {
        side: "negative",
        segmentation: segA1Ref,
        segmentId: "Liver_neg",
        segmentNumber: 3,
        label: "Liver (-)",
        voxelCount: 25,
        volumeMm3: 25,
        volumeMl: 0.025,
        geometricRatio: 0.5,
        geometricPercent: 50,
        bboxIjk: [4, 8, 0, 4, 0, 2],
        isEmpty: false,
        logicalMaskSha256: SHA_Y,
      },
      grid,
      affineDeterminant: 1,
      voxelVolumeMm3: 1,
      plane: {
        originLPS: [4, 0, 0],
        inputNormalLPS: [1, 0, 0],
        unitNormalLPS: [1, 0, 0],
        inputNormalNorm: 1,
        planeToleranceMm: 1e-6,
        onPlaneSide: "positive",
        frameId: "frame-auth-test",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      semantics: {
        coordinateBasis: "voxel-center-lps-mm",
        signedDistanceFormula: PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
        displayClipPlaneUsed: false,
        onPlaneSide: "positive",
        onPlaneOwnershipRule: "d >= -1e-6 -> positive",
        planeToleranceMm: 1e-6,
        unitNormalTolerance: 1e-3,
        zeroNormalEpsilon: 1e-9,
        normalReversalRule: PLANE_SPLIT_NORMAL_REVERSAL_RULE,
      },
      conservation: {
        sourceVoxelCount: 50,
        positiveVoxelCount: 25,
        negativeVoxelCount: 25,
        onPlaneVoxelCount: 0,
        intersectionVoxelCount: 0,
        voxelSumEqualsSource: true,
        unionEqualsSource: true,
        unionLogicalMaskSha256: SHA_Y,
        sourceVolumeMm3: 50,
        sourceVolumeMl: 0.05,
        positiveVolumeMm3: 25,
        positiveVolumeMl: 0.025,
        negativeVolumeMm3: 25,
        negativeVolumeMl: 0.025,
        volumeSumDeltaMm3: 0,
        positiveGeometricRatio: 0.5,
        negativeGeometricRatio: 0.5,
        positiveGeometricPercent: 50,
        negativeGeometricPercent: 50,
        geometricRatioScope: SPLIT_GEOMETRIC_RATIO_SCOPE,
        clinicalDisclaimer: SPLIT_CLINICAL_DISCLAIMER,
      },
      computedAt: NOW,
    })
    const splitPut = store.putArtifact({
      projectId: "proj-a",
      artifactId: "meas-split-liver",
      kind: "measurement",
      name: "Liver Split",
      actorId: "seed",
      idempotencyKey: "seed-meas-split-liver",
      operationName: "spatial.splitByPlane",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode(JSON.stringify(splitPayload)),
      mediaType: "application/json",
      payload: splitPayload as unknown as Record<string, unknown>,
    })
    const splitRef = { id: splitPut.revision.id, revision: splitPut.revision.revision }

    // 5. Seed unauthorized algorithm.submitResult measurement
    const algPayload = AlgorithmMeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementType: "external-algorithm",
      measurementKind: "radiomics-summary",
      unit: "HU",
      segmentId: "Liver",
      targetVolume: volARef,
      sourceSegmentation: segA1Ref,
      regularGrid: grid,
      authorizedRoiIjk: null,
      resultAsset: {
        assetId: "asset-alg-liver",
        sha256: SHA_X,
        byteLength: 32,
        mediaType: "application/json",
      },
      data: { meanHu: 55.2 },
      dataDigestSha256: SHA_X,
      externalAlgorithmProvenance: {
        schemaVersion: SCHEMA_VERSION,
        resultType: "derived-measurement",
        callerDeclared: {
          algorithmName: "ext-radiomics",
          algorithmVersion: "1.0.0",
          environment: "python-3.12",
          parameters: {},
          parametersHash: SHA_X,
          declaredInputs: {
            sourceVolume: volARef,
            sourceVolumeDigestSha256: SHA_X,
            sourceSegmentation: segA1Ref,
            sourceSegmentationContentDigestSha256: SHA_Y,
            sourceSegmentLogicalMaskSha256: null,
            verifiedInputDigestSha256: null,
          },
        },
        coreMeasured: {
          actorId: "seed",
          actorType: "service",
          principalKind: "cli",
          submittedAt: NOW,
          uploadSessionId: "up-1",
          uploadFileName: "metrics.json",
          uploadExpiresAt: NOW,
          measuredUploadSha256: SHA_X,
          measuredUploadByteLength: 32,
          verifiedInputDigestSha256: SHA_X,
          measuredOutputDigestSha256: SHA_X,
          changedVoxelCount: null,
          addedVoxelCount: null,
          removedVoxelCount: null,
          netDeltaVoxels: null,
          actualChangedBboxIjk: null,
          authorizedRoiIjk: null,
          outOfRoiChangedVoxelCount: 0,
          executablePluginRejectedCheckPassed: true,
        },
      },
    })
    const algPut = store.putArtifact({
      projectId: "proj-a",
      artifactId: "meas-alg-liver",
      kind: "measurement",
      name: "Liver Radiomics",
      actorId: "seed",
      idempotencyKey: "seed-meas-alg-liver",
      operationName: "algorithm.submitResult",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode(JSON.stringify(algPayload)),
      mediaType: "application/json",
      payload: algPayload as unknown as Record<string, unknown>,
    })
    const algRef = { id: algPut.revision.id, revision: algPut.revision.revision }

    // 6. Seed unrecognized measurement payload (MUST fail closed under restricted allowedSegments!)
    const unknownPut = store.putArtifact({
      projectId: "proj-a",
      artifactId: "meas-unknown-kind",
      kind: "measurement",
      name: "Unrecognized Measurement",
      actorId: "seed",
      idempotencyKey: "seed-meas-unknown",
      operationName: "custom.unknown",
      operationVersion: "1.0.0",
      bytes: new TextEncoder().encode('{"kind":"measurement","custom":true}'),
      mediaType: "application/json",
      payload: { schemaVersion: 1, kind: "measurement", custom: true },
    })
    const unknownRef = { id: unknownPut.revision.id, revision: unknownPut.revision.revision }

    // Restricted principal commits ONE valid Tumor_1-only scene with a known idempotencyKey
    const tumorSceneRes = await registry.execute({
      operationId: "scene.save",
      principal: restrictedPrincipal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      idempotencyKey: "idem-restricted-committed",
      input: {
        schemaVersion: SCHEMA_VERSION,
        name: "Authorized Tumor_1 Scene",
        volumeRef: volARef,
        segmentationRef: segA1Ref,
        viewport: {
          layout: "mpr",
          crosshairVoxel: [1, 1, 1],
          windowWidth: 150,
          windowLevel: 30,
          selectedSegmentId: "Tumor_1",
          segmentAppearance: [{ segmentId: "Tumor_1", visible: true, opacity: 0.8 }],
        },
      },
    })
    expect(tumorSceneRes.kind).toBe("sync")
    const tumorScene = tumorSceneRes.response.data as SceneSaveOutput

    // Full principal saves scenes referencing each unauthorized/unrecognized artifact
    const forbiddenCases: Array<{
      label: string
      meshRefs?: { id: string; revision: number }[]
      measurementRefs?: { id: string; revision: number }[]
    }> = [
      { label: "mesh(Liver)", meshRefs: [liverMeshRef] },
      { label: "components(Liver)", measurementRefs: [compRef] },
      { label: "distance(Tumor_1->Liver)", measurementRefs: [distRef] },
      { label: "splitByPlane(Liver)", measurementRefs: [splitRef] },
      { label: "algorithm(Liver)", measurementRefs: [algRef] },
      { label: "unrecognized-measurement", measurementRefs: [unknownRef] },
    ]

    for (let i = 0; i < forbiddenCases.length; i += 1) {
      const tc = forbiddenCases[i]

      // (a) Full principal can save scene referencing it
      const fullSave = await registry.execute({
        operationId: "scene.save",
        principal: fullPrincipal,
        workspaceId: "ws-scene-test",
        projectId: "proj-a",
        idempotencyKey: `idem-full-forbidden-${i}`,
        input: {
          schemaVersion: SCHEMA_VERSION,
          name: `Full Scene ${tc.label}`,
          volumeRef: volARef,
          segmentationRef: segA1Ref,
          ...(tc.meshRefs ? { meshRefs: tc.meshRefs } : {}),
          ...(tc.measurementRefs ? { measurementRefs: tc.measurementRefs } : {}),
          viewport: {
            layout: "mpr",
            crosshairVoxel: [1, 1, 1],
            windowWidth: 150,
            windowLevel: 30,
            selectedSegmentId: "Tumor_1",
          },
        },
      })
      expect(fullSave.kind).toBe("sync")
      const fullScene = fullSave.response.data as SceneSaveOutput

      // (b) Restricted principal reusing COMMITTED idempotencyKey MUST get PERMISSION_DENIED (NOT IDEMPOTENCY_CONFLICT!)
      await expect(
        registry.execute({
          operationId: "scene.save",
          principal: restrictedPrincipal,
          workspaceId: "ws-scene-test",
          projectId: "proj-a",
          idempotencyKey: "idem-restricted-committed",
          input: {
            schemaVersion: SCHEMA_VERSION,
            name: `Bypass Attempt ${tc.label}`,
            volumeRef: volARef,
            segmentationRef: segA1Ref,
            ...(tc.meshRefs ? { meshRefs: tc.meshRefs } : {}),
            ...(tc.measurementRefs ? { measurementRefs: tc.measurementRefs } : {}),
            viewport: {
              layout: "mpr",
              crosshairVoxel: [1, 1, 1],
              windowWidth: 150,
              windowLevel: 30,
              selectedSegmentId: "Tumor_1",
            },
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      } satisfies Partial<CoreStoreError>)

      // (c) Restricted principal calling scene.inspect on fullScene MUST get PERMISSION_DENIED
      await expect(
        registry.execute({
          operationId: "scene.inspect",
          principal: restrictedPrincipal,
          workspaceId: "ws-scene-test",
          projectId: "proj-a",
          input: { schemaVersion: SCHEMA_VERSION, scene: fullScene.scene },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      } satisfies Partial<CoreStoreError>)
    }

    // (d) scene.list for restrictedPrincipal excludes ALL 6 unauthorized/unrecognized scenes and ONLY returns tumorScene!
    const restrictedListRes = await registry.execute({
      operationId: "scene.list",
      principal: restrictedPrincipal,
      workspaceId: "ws-scene-test",
      projectId: "proj-a",
      input: { schemaVersion: SCHEMA_VERSION, volumeId: volARef.id },
    })
    expect(restrictedListRes.kind).toBe("sync")
    const restrictedListed = restrictedListRes.response.data as SceneListOutput
    expect(restrictedListed.items.map((item) => item.scene.id)).toEqual([
      tumorScene.scene.id,
    ])
  })
})
