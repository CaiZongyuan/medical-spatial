import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AuthPrincipal,
  PROJECT_PACKAGE_MANIFEST_PATH,
  ProjectExportOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
  scanPaxTarStream,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  CoreStoreError,
  OperationRegistry,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

const SAMPLE_SHA256 =
  "e0dfe9b8e50b4513260d0a6ea15c6b8f785bb8247a6320ef43be6a2b3903f5f2"

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sampleGrid() {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      schemaVersion: SCHEMA_VERSION,
      kind: "patient" as const,
      frameId: "frame-b3-lps",
      dicomFrameOfReferenceUID: "1.2.840.10008.99.3.1",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [4, 4, 2] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function sampleVolumeBytes(): Uint8Array {
  return new Uint8Array(4 * 4 * 2 * 2)
}

function makeOwnerPrincipal(
  workspaceId: string,
  projectId: string,
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: "researcher-owner",
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: [workspaceId],
    allowedProjects: [`${workspaceId}:${projectId}`],
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.PROJECT_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
  }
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
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("Core SQLite Migration v11: project_case_origins & workspace_resume_records (B3)", () => {
  it.each([1, 7, 9, 10])(
    "migrates cleanly from v%i -> v11 preserving prior projects/revisions and returning caseOrigin=null for legacy projects",
    (fromVersion) => {
      const wsDir = makeTempDir(`ms-core-v${fromVersion}-to-v11-`)
      const legacyStore = WorkspaceStore.open({
        workspaceDir: wsDir,
        workspaceId: `ws-mig-${fromVersion}`,
        targetSchemaVersion: fromVersion,
      })
      let legacyVolSha = ""
      try {
        expect(legacyStore.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(
          fromVersion,
        )
        legacyStore.createProject({
          projectId: "proj-legacy",
          name: "Legacy Research Study",
        })
        const vol = legacyStore.putVolume({
          projectId: "proj-legacy",
          artifactId: "vol-legacy",
          name: "Legacy CT",
          actorId: "actor-legacy",
          idempotencyKey: "legacy-vol-1",
          grid: sampleGrid(),
          bytes: sampleVolumeBytes(),
        })
        legacyVolSha = vol.revision.contentSha256
      } finally {
        legacyStore.close()
      }

      const upgraded = WorkspaceStore.open({
        workspaceDir: wsDir,
        workspaceId: `ws-mig-${fromVersion}`,
      })
      openStores.push(upgraded)

      const info = upgraded.getWorkspaceInfo()
      expect(CURRENT_STORE_SCHEMA_VERSION).toBe(12)
      expect(info.sqlite.schemaUserVersion).toBe(12)
      expect(info.appliedMigrations.map((m) => m.version)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ])

      const legacyProject = upgraded.getProject("proj-legacy")
      expect(legacyProject).not.toBeNull()
      expect(legacyProject!.caseOrigin).toBeNull()

      const page = upgraded.listProjectsPage()
      expect(page.items).toHaveLength(1)
      expect(page.items[0].caseOrigin).toBeNull()

      const rev = upgraded.getRevision({ id: "vol-legacy", revision: 1 })
      expect(rev?.contentSha256).toBe(legacyVolSha)
      expect(upgraded.verifyWorkspace().ok).toBe(true)
    },
  )

  it("persists project_case_origins checkpoints, enforces UNIQUE(workspace_id, creation_request_key), attaches caseOrigin onto projects, and sanitizes errors", () => {
    const wsDir = makeTempDir("ms-core-case-origin-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-origin",
    })
    openStores.push(store)

    store.createProject({ projectId: "proj-a", name: "CRLM Study A" })
    store.createProject({ projectId: "proj-b", name: "CRLM Study B" })

    const createdOrigin = store.upsertProjectCaseOrigin({
      projectId: "proj-a",
      caseId: "default-case-crlm-ct-1005",
      caseVersion: "1.0.0",
      manifestSha256: SAMPLE_SHA256,
      creationRequestKey: "req-unique-1",
      setupStatus: "importing_ct",
      ctImportIdempotencyKey: "req-unique-1:import-ct",
      segImportIdempotencyKey: "req-unique-1:import-seg",
      sceneInitIdempotencyKey: "req-unique-1:init-scene",
    })
    expect(createdOrigin.setupStatus).toBe("importing_ct")
    expect(createdOrigin.volumeRef).toBeNull()

    // Duplicate creation_request_key on another project MUST throw IDEMPOTENCY_CONFLICT
    expect(() =>
      store.upsertProjectCaseOrigin({
        projectId: "proj-b",
        caseId: "default-case-crlm-ct-1005",
        caseVersion: "1.0.0",
        manifestSha256: SAMPLE_SHA256,
        creationRequestKey: "req-unique-1",
        setupStatus: "creating_project",
      }),
    ).toThrowError(CoreStoreError)

    // Update checkpoint with CT committed & SEG failure containing local path (must sanitize!)
    const failedOrigin = store.upsertProjectCaseOrigin({
      projectId: "proj-a",
      caseId: "default-case-crlm-ct-1005",
      caseVersion: "1.0.0",
      manifestSha256: SAMPLE_SHA256,
      creationRequestKey: "req-unique-1",
      setupStatus: "failed",
      ctImportIdempotencyKey: "req-unique-1:import-ct",
      segImportIdempotencyKey: "req-unique-1:import-seg",
      sceneInitIdempotencyKey: "req-unique-1:init-scene",
      studyRef: { id: "study-a", revision: 1 },
      volumeRef: { id: "vol-a", revision: 1 },
      lastError: {
        code: "WORKER_FAILED",
        message: "Failed reading C:\\Users\\secret\\seg.dcm",
      },
    })
    expect(failedOrigin.setupStatus).toBe("failed")
    expect(failedOrigin.volumeRef).toEqual({ id: "vol-a", revision: 1 })
    expect(failedOrigin.lastError?.code).toBe("WORKER_FAILED")
    expect(containsLocalFilesystemPath(failedOrigin.lastError?.message ?? "")).toBe(
      false,
    )

    // Lookup by creationRequestKey, by projectId, and by caseId
    expect(store.getProjectCaseOriginByRequestKey("req-unique-1")?.projectId).toBe(
      "proj-a",
    )
    expect(store.getProject("proj-a")?.caseOrigin?.volumeRef).toEqual({
      id: "vol-a",
      revision: 1,
    })
    expect(store.getProject("proj-b")?.caseOrigin).toBeNull()

    const page = store.listProjectsPage()
    const projASummary = page.items.find((p) => p.projectId === "proj-a")
    const projBSummary = page.items.find((p) => p.projectId === "proj-b")
    expect(projASummary?.caseOrigin?.setupStatus).toBe("failed")
    expect(projBSummary?.caseOrigin).toBeNull()

    expect(
      store.listProjectCaseOriginsByCase("default-case-crlm-ct-1005"),
    ).toHaveLength(1)
    expect(
      store.countProjectsByCaseOrigin("default-case-crlm-ct-1005", "1.0.0"),
    ).toBe(1)
  })

  it("isolates workspace_resume_records by actor & allowedProjects, validates membership, and computes live revisionStale & draftStatus", () => {
    const wsDir = makeTempDir("ms-core-resume-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-resume",
    })
    openStores.push(store)

    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })

    const volA = store.putVolume({
      projectId: "proj-a",
      artifactId: "vol-a",
      name: "CT A",
      actorId: "actor-1",
      idempotencyKey: "vol-a-1",
      grid: sampleGrid(),
      bytes: sampleVolumeBytes(),
    })
    const volB = store.putVolume({
      projectId: "proj-b",
      artifactId: "vol-b",
      name: "CT B",
      actorId: "actor-1",
      idempotencyKey: "vol-b-1",
      grid: sampleGrid(),
      bytes: sampleVolumeBytes(),
    })

    // Create segmentation revisions @1, @2, @3 in proj-a
    const seg1 = store.putArtifact({
      projectId: "proj-a",
      artifactId: "seg-a",
      kind: "segmentation",
      name: "Seg A",
      actorId: "actor-1",
      idempotencyKey: "seg-a-1",
      operationName: "segmentation.import",
      bytes: new Uint8Array([1, 2, 3]),
      mediaType: "application/octet-stream",
      payload: { kind: "segmentation", targetVolume: { id: "vol-a", revision: 1 } },
    })
    const seg2 = store.putArtifact({
      projectId: "proj-a",
      artifactId: "seg-a",
      kind: "segmentation",
      name: "Seg A",
      actorId: "actor-1",
      idempotencyKey: "seg-a-2",
      operationName: "annotation.applyStroke",
      parentRevision: 1,
      bytes: new Uint8Array([1, 2, 4]),
      mediaType: "application/octet-stream",
      payload: { kind: "segmentation", targetVolume: { id: "vol-a", revision: 1 } },
    })
    expect(seg1.revision.revision).toBe(1)
    expect(seg2.revision.revision).toBe(2)

    const { draft } = store.createDraft({
      projectId: "proj-a",
      base: { id: "seg-a", revision: 2 },
      actorId: "actor-1",
      idempotencyKey: "draft-create-a-1",
      inputHash: SAMPLE_SHA256,
    })

    // Cross-project volumeRef MUST be rejected!
    expect(() =>
      store.upsertWorkspaceResumeRecord({
        actorId: "actor-1",
        projectId: "proj-a",
        volumeRef: { id: "vol-b", revision: 1 },
      }),
    ).toThrowError(CoreStoreError)

    // Save resume record pinned at seg-a@2
    const savedA = store.upsertWorkspaceResumeRecord({
      actorId: "actor-1",
      projectId: "proj-a",
      volumeRef: { id: volA.revision.id, revision: volA.revision.revision },
      segmentationRef: { id: "seg-a", revision: 2 },
      draftId: draft.draftId,
      draftHeadRevision: 2,
      activeModuleId: "analysis",
      viewportState: {
        layout: "mpr",
        show3DPanel: true,
        activePlane: "axial",
        crosshairVoxel: [2, 2, 1],
        zoom: 1.25,
        pan: [10, -4],
        windowWidth: 150,
        windowLevel: 30,
        showOverlay: true,
        selectedSegmentId: "seg-5",
        camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
        segmentAppearance: [],
      },
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    expect(savedA.revisionStale).toBe(false)
    expect(savedA.latestSegmentationRevision).toBe(2)
    expect(savedA.draftStatus).toBe("open")

    // Another project & another actor
    store.upsertWorkspaceResumeRecord({
      actorId: "actor-1",
      projectId: "proj-b",
      volumeRef: { id: volB.revision.id, revision: volB.revision.revision },
    })
    store.upsertWorkspaceResumeRecord({
      actorId: "actor-2",
      projectId: "proj-a",
      volumeRef: { id: volA.revision.id, revision: volA.revision.revision },
    })

    // External revision @3 arrives on seg-a!
    const seg3 = store.putArtifact({
      projectId: "proj-a",
      artifactId: "seg-a",
      kind: "segmentation",
      name: "Seg A",
      actorId: "external-sdk",
      idempotencyKey: "seg-a-3",
      operationName: "annotation.applyStroke",
      parentRevision: 2,
      bytes: new Uint8Array([1, 2, 5]),
      mediaType: "application/octet-stream",
      payload: { kind: "segmentation", targetVolume: { id: "vol-a", revision: 1 } },
    })
    expect(seg3.revision.revision).toBe(3)

    // Actor-1 restricted to proj-a sees ONLY proj-a with revisionStale=true & latestSegmentationRevision=3
    const actor1ProjA = store.listWorkspaceResumeRecords({
      actorId: "actor-1",
      allowedProjectIds: ["proj-a"],
    })
    expect(actor1ProjA).toHaveLength(1)
    expect(actor1ProjA[0].projectId).toBe("proj-a")
    expect(actor1ProjA[0].segmentationRef).toEqual({ id: "seg-a", revision: 2 })
    expect(actor1ProjA[0].latestSegmentationRevision).toBe(3)
    expect(actor1ProjA[0].revisionStale).toBe(true)
    expect(actor1ProjA[0].draftStatus).toBe("open")
    expect(actor1ProjA[0].viewportState?.windowWidth).toBe(150)

    // Actor-2 sees ONLY actor-2's own record (never actor-1's)
    const actor2List = store.listWorkspaceResumeRecords({
      actorId: "actor-2",
    })
    expect(actor2List).toHaveLength(1)
    expect(actor2List[0].actorId).toBe("actor-2")
    expect(actor2List[0].segmentationRef).toBeNull()

    // Empty allowedProjectIds returns empty list
    expect(
      store.listWorkspaceResumeRecords({
        actorId: "actor-1",
        allowedProjectIds: [],
      }),
    ).toEqual([])

    // Verify draftStatus covers "submitted", "closed", and "missing"
    const { draft: draftClosed } = store.createDraft({
      projectId: "proj-a",
      base: { id: "seg-a", revision: 2 },
      actorId: "actor-1",
      idempotencyKey: "draft-create-a-closed",
      inputHash: "b".repeat(64),
    })

    const rawDb = new DatabaseSync(store.paths.dbPath)
    try {
      rawDb
        .prepare("UPDATE drafts SET status = 'submitted' WHERE draft_id = ?")
        .run(draft.draftId)
      rawDb
        .prepare("UPDATE drafts SET status = 'closed' WHERE draft_id = ?")
        .run(draftClosed.draftId)
    } finally {
      rawDb.close()
    }

    const submittedList = store.listWorkspaceResumeRecords({
      actorId: "actor-1",
      projectId: "proj-a",
    })
    expect(submittedList[0]!.draftStatus).toBe("submitted")

    const closedRec = store.upsertWorkspaceResumeRecord({
      actorId: "actor-1",
      projectId: "proj-a",
      volumeRef: { id: volA.revision.id, revision: volA.revision.revision },
      segmentationRef: { id: "seg-a", revision: 2 },
      draftId: draftClosed.draftId,
      draftHeadRevision: 2,
    })
    expect(closedRec.draftStatus).toBe("closed")

    const missingRec = store.upsertWorkspaceResumeRecord({
      actorId: "actor-1",
      projectId: "proj-a",
      volumeRef: { id: volA.revision.id, revision: volA.revision.revision },
      segmentationRef: { id: "seg-a", revision: 2 },
      draftId: "draft-deleted-missing-404",
      draftHeadRevision: 2,
    })
    expect(missingRec.draftStatus).toBe("missing")

    // Verify renameProject rejects local filesystem paths (SafePublicTextSchema) and accepts clean names
    expect(() =>
      store.renameProject("proj-a", "Cohort at C:\\Users\\secret\\scan"),
    ).toThrowError(CoreStoreError)
    expect(() =>
      store.renameProject("proj-a", "Cohort /home/alice/ct-study"),
    ).toThrowError(CoreStoreError)
    const renamed = store.renameProject("proj-a", "Renamed Clean Cohort A")
    expect(renamed.name).toBe("Renamed Clean Cohort A")
  })

  it("never exports workspace_resume_records into portable .msproj.tar project packages", async () => {
    const wsDir = makeTempDir("ms-core-export-no-resume-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-portable",
    })
    openStores.push(store)

    store.createProject({ projectId: "proj-p", name: "Portable Project" })
    const vol = store.putVolume({
      projectId: "proj-p",
      artifactId: "vol-p",
      name: "CT P",
      actorId: "researcher-owner",
      idempotencyKey: "vol-p-1",
      grid: sampleGrid(),
      bytes: sampleVolumeBytes(),
    })

    // Save a resume record with a distinctive sentinel activeModuleId
    store.upsertWorkspaceResumeRecord({
      actorId: "researcher-owner",
      projectId: "proj-p",
      volumeRef: { id: vol.revision.id, revision: vol.revision.revision },
      activeModuleId: "sentinel-private-resume-module-xyz",
    })

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({
        resolveStore: () => store,
        listWorkspaceIds: () => ["ws-portable"],
      }),
    )
    const principal = makeOwnerPrincipal("ws-portable", "proj-p")
    const execRes = await registry.execute({
      operationId: "project.export",
      workspaceId: "ws-portable",
      projectId: "proj-p",
      principal,
      idempotencyKey: "export-no-resume-1",
      input: {},
    })
    expect(execRes.kind).toBe("job")
    if (execRes.kind !== "job") return

    // Wait for export job completion
    let job = store.getJob(execRes.job.jobId)
    for (let i = 0; i < 100 && job && (job.status === "queued" || job.status === "running" || job.status === "validating"); i += 1) {
      await new Promise((r) => setTimeout(r, 25))
      job = store.getJob(execRes.job.jobId)
    }
    expect(job?.status).toBe("succeeded")

    const output = ProjectExportOutputSchema.parse(job!.result)
    const exportRecord = store.getProjectExportRecord(output.exportId)
    expect(exportRecord).not.toBeNull()

    const archiveBytes = store.readAsset(output.packageAsset.assetId).bytes
    const manifestBytes = store.readAsset(output.manifestAsset.assetId).bytes
    const manifestText = Buffer.from(manifestBytes).toString("utf8")
    const entryNames: string[] = []
    await scanPaxTarStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(archiveBytes))
          controller.close()
        },
      }),
      {
        onEntry: (entry) => {
          entryNames.push(entry.path)
        },
      },
    )

    expect(entryNames).toContain(PROJECT_PACKAGE_MANIFEST_PATH)
    expect(manifestText.length).toBeGreaterThan(0)
    expect(manifestText).not.toContain("workspace_resume_records")
    expect(manifestText).not.toContain("sentinel-private-resume-module-xyz")
    expect(entryNames.some((n) => n.includes("resume"))).toBe(false)
  })
})
