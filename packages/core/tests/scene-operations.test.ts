import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SceneInspectOutput,
  type SceneListOutput,
  type SceneSaveOutput,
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
})
