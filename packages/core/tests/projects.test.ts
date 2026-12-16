import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  type AuthPrincipal,
  AuthPrincipalSchema,
  type ProjectCreateOutput,
  type ProjectInspectOutput,
  type ProjectListOutput,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type WorkspaceInspectOutput,
} from "@medical-spatial/contracts"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  CoreStoreError,
  OperationRegistry,
  WorkspaceStore,
  registerDefaultCoreOperations,
  sha256Bytes,
} from "../src/index.js"

function makePrincipal(
  overrides?: Partial<Omit<AuthPrincipal, "schemaVersion">>,
): AuthPrincipal {
  return AuthPrincipalSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    actorId: "researcher-a",
    principalKind: "cli",
    allowedWorkspaces: ["ws-proj-test"],
    allowedProjects: ["ws-proj-test:*"],
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.PROJECT_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ASSET_READ,
      SERVICE_PERMISSIONS.EVENTS_READ,
    ],
    ...overrides,
  })
}

describe("MS-11 Core Projects, Scoping, Pagination & v4 Migration", () => {
  const tempDirs: string[] = []
  const openStores: WorkspaceStore[] = []

  afterEach(() => {
    for (const s of openStores.splice(0)) {
      try {
        s.close()
      } catch {
        // ignore
      }
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  function makeTempWorkspaceDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "ms-core-proj-"))
    tempDirs.push(dir)
    return dir
  }

  it("migrates cleanly from v1 -> v4 preserving prior project receipts and enabling workspace-scoped receipts", () => {
    const dir = makeTempWorkspaceDir()
    const v1 = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-mig-v4",
      targetSchemaVersion: 1,
    })
    v1.createProject({ projectId: "proj-legacy", name: "Legacy Project" })
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    const put = v1.putArtifact({
      projectId: "proj-legacy",
      artifactId: "art-legacy",
      kind: "measurement",
      name: "legacy-measure",
      actorId: "actor-legacy",
      idempotencyKey: "k-legacy-1",
      operationName: "measure.put",
      bytes,
      mediaType: "application/octet-stream",
      payload: { value: 42 },
    })
    expect(put.revision.revision).toBe(1)
    v1.close()

    const v4 = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-mig-v4",
    })
    openStores.push(v4)
    expect(v4.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(
      CURRENT_STORE_SCHEMA_VERSION,
    )
    expect(CURRENT_STORE_SCHEMA_VERSION).toBe(10)

    // Prior receipt still replays identically after v4 migration
    const replayed = v4.putArtifact({
      projectId: "proj-legacy",
      artifactId: "art-legacy",
      kind: "measurement",
      name: "legacy-measure",
      actorId: "actor-legacy",
      idempotencyKey: "k-legacy-1",
      operationName: "measure.put",
      bytes,
      mediaType: "application/octet-stream",
      payload: { value: 42 },
    })
    expect(replayed.replayed).toBe(true)
    expect(replayed.receipt.operationId).toBe(put.receipt.operationId)

    // Integrity and foreign keys remain 100% clean
    const verify = v4.verifyWorkspace()
    expect(verify.ok).toBe(true)
    expect(verify.foreignKeysOk).toBe(true)
    expect(verify.sqliteIntegrityOk).toBe(true)
  })

  it("deduplicates project.create by workspace scope across retries, concurrency, and store restart", async () => {
    const dir = makeTempWorkspaceDir()
    let store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-proj-test",
    })
    openStores.push(store)

    const buildRegistry = () =>
      registerDefaultCoreOperations(
        new OperationRegistry({
          resolveStore: () => store,
          listWorkspaceIds: () => [store.workspaceId],
        }),
      )

    let registry = buildRegistry()
    const principalA = makePrincipal()

    // Concurrent first submissions with identical idempotencyKey produce strictly 1 project
    const concurrent = await Promise.all(
      Array.from({ length: 4 }, () =>
        registry.execute({
          operationId: "project.create",
          principal: principalA,
          workspaceId: "ws-proj-test",
          idempotencyKey: "k-create-alpha",
          input: { name: "Alpha Liver Study", projectId: "proj-alpha" },
        }),
      ),
    )

    const projectIds = new Set(
      concurrent.map((r) => (r.kind === "sync" ? (r.response.data as ProjectCreateOutput).projectId : "")),
    )
    expect([...projectIds]).toEqual(["proj-alpha"])
    const replayedFlags = concurrent
      .map((r) => (r.kind === "sync" ? Boolean(r.response.replayed) : false))
      .sort()
    expect(replayedFlags).toEqual([false, true, true, true])

    const firstSync = concurrent.find((r) => r.kind === "sync" && !r.response.replayed)!
    expect(firstSync.kind).toBe("sync")
    if (firstSync.kind === "sync") {
      const data = firstSync.response.data as ProjectCreateOutput
      expect(data.workspaceId).toBe("ws-proj-test")
      expect(data.projectId).toBe("proj-alpha")
      expect(firstSync.response.receipt?.workspaceId).toBe("ws-proj-test")
      expect(firstSync.response.receipt?.projectId).toBe("proj-alpha")
    }

    // Same key + different input -> IDEMPOTENCY_CONFLICT
    await expect(
      registry.execute({
        operationId: "project.create",
        principal: principalA,
        workspaceId: "ws-proj-test",
        idempotencyKey: "k-create-alpha",
        input: { name: "Different Name", projectId: "proj-alpha" },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    // Duplicate explicit projectId under NEW key -> REVISION_CONFLICT
    await expect(
      registry.execute({
        operationId: "project.create",
        principal: principalA,
        workspaceId: "ws-proj-test",
        idempotencyKey: "k-create-alpha-dup",
        input: { name: "Another Study", projectId: "proj-alpha" },
      }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" })

    // Full store restart -> same idempotencyKey still replays from SQLite without creating duplicate
    store.close()
    store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-proj-test",
    })
    openStores.push(store)
    registry = buildRegistry()

    const afterRestart = await registry.execute({
      operationId: "project.create",
      principal: principalA,
      workspaceId: "ws-proj-test",
      idempotencyKey: "k-create-alpha",
      input: { name: "Alpha Liver Study", projectId: "proj-alpha" },
    })
    expect(afterRestart.kind).toBe("sync")
    if (afterRestart.kind === "sync") {
      expect(afterRestart.response.replayed).toBe(true)
      const data = afterRestart.response.data as ProjectCreateOutput
      expect(data.projectId).toBe("proj-alpha")
      expect(afterRestart.response.receipt?.operationId).toBe(
        firstSync.kind === "sync" ? firstSync.response.receipt?.operationId : "",
      )
    }
    expect(store.listProjects()).toHaveLength(1)
  })

  it("resolves same-name artifacts strictly by ID+revision across restarts and filters pagination in SQL before LIMIT", async () => {
    const dir = makeTempWorkspaceDir()
    let tick = 0
    const nextIso = () => {
      tick += 1
      return new Date(Date.UTC(2026, 11, 15, 12, 0, tick)).toISOString()
    }

    let store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-proj-test",
      now: nextIso,
    })
    openStores.push(store)

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({
        resolveStore: () => store,
        listWorkspaceIds: () => [store.workspaceId],
        now: nextIso,
      }),
    )

    const principalA = makePrincipal()
    const principalB = makePrincipal({
      actorId: "researcher-b",
      allowedProjects: ["proj-beta"],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ASSET_READ,
      ],
    })

    // Create 3 projects: alpha-1, alpha-2 (unauthorized for B), and beta (authorized for B)
    await registry.execute({
      operationId: "project.create",
      principal: principalA,
      workspaceId: "ws-proj-test",
      idempotencyKey: "k-p-a1",
      input: { projectId: "proj-alpha", name: "Alpha Study" },
    })
    await registry.execute({
      operationId: "project.create",
      principal: principalA,
      workspaceId: "ws-proj-test",
      idempotencyKey: "k-p-a2",
      input: { projectId: "proj-alpha-2", name: "Alpha Secondary" },
    })
    await registry.execute({
      operationId: "project.create",
      principal: principalA,
      workspaceId: "ws-proj-test",
      idempotencyKey: "k-p-b",
      input: { projectId: "proj-beta", name: "Beta Study" },
    })

    // Put same-name artifacts ("liver-ct-baseline") in proj-alpha (x2!) and proj-beta (x1), plus a scene in proj-alpha
    const alphaBytes1 = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80])
    const alphaBytes2 = new Uint8Array([11, 21, 31, 41, 51, 61, 71, 81])
    const alphaBytes1Rev2 = new Uint8Array([99, 98, 97, 96, 95, 94, 93, 92])
    const betaBytes = new Uint8Array([200, 201, 202, 203, 204, 205, 206, 207])
    const sceneBytes = new TextEncoder().encode(JSON.stringify({ layout: "mpr-2x2" }))

    const a1r1 = store.putArtifact({
      projectId: "proj-alpha",
      artifactId: "vol-alpha-first",
      kind: "volume",
      name: "liver-ct-baseline",
      actorId: "researcher-a",
      idempotencyKey: "k-a1-r1",
      operationName: "artifact.put",
      bytes: alphaBytes1,
      mediaType: "application/octet-stream",
      payload: { label: "alpha-first-v1" },
    })
    const a1r2 = store.putArtifact({
      projectId: "proj-alpha",
      artifactId: "vol-alpha-first",
      kind: "volume",
      name: "liver-ct-baseline",
      actorId: "researcher-a",
      idempotencyKey: "k-a1-r2",
      operationName: "artifact.put",
      bytes: alphaBytes1Rev2,
      mediaType: "application/octet-stream",
      parentRevision: 1,
      sources: [{ id: "vol-alpha-first", revision: 1 }],
      payload: { label: "alpha-first-v2" },
    })
    const a2 = store.putArtifact({
      projectId: "proj-alpha",
      artifactId: "vol-alpha-second",
      kind: "volume",
      name: "liver-ct-baseline",
      actorId: "researcher-a",
      idempotencyKey: "k-a2-r1",
      operationName: "artifact.put",
      bytes: alphaBytes2,
      mediaType: "application/octet-stream",
      payload: { label: "alpha-second-v1" },
    })
    const scene = store.putArtifact({
      projectId: "proj-alpha",
      artifactId: "scene-alpha-main",
      kind: "scene",
      name: "Primary MPR Scene",
      actorId: "researcher-a",
      idempotencyKey: "k-scene-1",
      operationName: "scene.put",
      bytes: sceneBytes,
      mediaType: "application/json",
      sources: [{ id: "vol-alpha-first", revision: 2 }],
      payload: { layout: "mpr-2x2" },
    })
    const b1 = store.putArtifact({
      projectId: "proj-beta",
      artifactId: "vol-beta-first",
      kind: "volume",
      name: "liver-ct-baseline",
      actorId: "researcher-a",
      idempotencyKey: "k-b1-r1",
      operationName: "artifact.put",
      bytes: betaBytes,
      mediaType: "application/octet-stream",
      payload: { label: "beta-first-v1" },
    })

    // Register an active job in proj-alpha and one in proj-beta to test workspace.inspect job filtering
    store.registerJob({
      jobId: "job-alpha-active",
      projectId: "proj-alpha",
      operationName: "probe.asyncCompute",
      status: "running",
    })
    store.registerJob({
      jobId: "job-beta-active",
      projectId: "proj-beta",
      operationName: "probe.asyncCompute",
      status: "queued",
    })

    // Principal B lists projects with limit=1: unauthorized alpha projects MUST NOT crowd out proj-beta!
    const bListRes = await registry.execute({
      operationId: "project.list",
      principal: principalB,
      workspaceId: "ws-proj-test",
      input: { limit: 1 },
    })
    expect(bListRes.kind).toBe("sync")
    if (bListRes.kind === "sync") {
      const data = bListRes.response.data as ProjectListOutput
      expect(data.totalCount).toBe(1)
      expect(data.nextCursor).toBeNull()
      expect(data.items.map((p) => p.projectId)).toEqual(["proj-beta"])
    }

    // Principal B lists artifacts with limit=1 across workspace: SQL pre-LIMIT filtering returns vol-beta-first directly!
    const bArtifactsPage = store.listArtifactsPage({
      allowedProjectIds: ["proj-beta"],
      limit: 1,
    })
    expect(bArtifactsPage.totalCount).toBe(1)
    expect(bArtifactsPage.nextCursor).toBeNull()
    expect(bArtifactsPage.items.map((a) => a.id)).toEqual(["vol-beta-first"])

    // Principal A paginates all artifacts across workspace (limit=2 -> 2 pages of 2 items each)
    const p1 = store.listArtifactsPage({ limit: 2 })
    expect(p1.totalCount).toBe(4)
    expect(p1.items).toHaveLength(2)
    expect(p1.nextCursor).not.toBeNull()
    const p2 = store.listArtifactsPage({ limit: 2, cursor: p1.nextCursor! })
    expect(p2.items).toHaveLength(2)
    expect(p2.nextCursor).toBeNull()
    expect([...p1.items, ...p2.items].map((a) => a.id)).toEqual([
      "vol-alpha-first",
      "vol-alpha-second",
      "scene-alpha-main",
      "vol-beta-first",
    ])

    // Invalid cursor -> INVALID_ARGUMENT
    expect(() => store.listArtifactsPage({ cursor: "not-a-valid-cursor" })).toThrow(
      CoreStoreError,
    )

    // project.inspect for proj-alpha includes entrySceneRef, pinned catalog, provenance/sources, authorized ops
    const alphaInspect = await registry.execute({
      operationId: "project.inspect",
      principal: principalA,
      workspaceId: "ws-proj-test",
      projectId: "proj-alpha",
      input: {},
    })
    expect(alphaInspect.kind).toBe("sync")
    if (alphaInspect.kind === "sync") {
      const data = alphaInspect.response.data as ProjectInspectOutput
      expect(data.entrySceneRef).toEqual({ id: scene.revision.id, revision: 1 })
      expect(data.totalArtifactCount).toBe(3)
      const sceneEntry = data.artifacts.find((e) => e.artifact.id === "scene-alpha-main")!
      expect(sceneEntry.sources).toEqual([{ id: "vol-alpha-first", revision: 2 }])
      expect(data.availableOperationIds).toContain("project.create")
      expect(data.availableOperationIds).toContain("project.inspect")
    }

    // Principal B cannot inspect proj-alpha
    await expect(
      registry.execute({
        operationId: "project.inspect",
        principal: principalB,
        workspaceId: "ws-proj-test",
        projectId: "proj-alpha",
        input: {},
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // workspace.inspect for Principal B omits proj-alpha, omits job-alpha-active, and omits write operations!
    const bWsInspect = await registry.execute({
      operationId: "workspace.inspect",
      principal: principalB,
      workspaceId: "ws-proj-test",
      input: {},
    })
    expect(bWsInspect.kind).toBe("sync")
    if (bWsInspect.kind === "sync") {
      const data = bWsInspect.response.data as WorkspaceInspectOutput
      expect(data.projects.map((p) => p.projectId)).toEqual(["proj-beta"])
      expect(data.activeJobs.map((j) => j.jobId)).toEqual(["job-beta-active"])
      expect(data.availableOperationIds).not.toContain("project.create")
      expect(data.availableOperationIds).not.toContain("probe.asyncCompute")
      expect(data.availableOperationIds).toContain("workspace.inspect")
      expect(JSON.stringify(data)).not.toContain("proj-alpha")
    }

    // Close & reopen store -> pinned artifactId@1 still resolves to exact original bytes & SHA-256!
    store.close()
    store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-proj-test",
    })
    openStores.push(store)

    const detailA1R1 = store.getArtifactRevisionDetail({
      artifactId: "vol-alpha-first",
      revision: 1,
    })!
    const detailA1R2 = store.getArtifactRevisionDetail({
      artifactId: "vol-alpha-first",
      revision: 2,
    })!
    const detailA2R1 = store.getArtifactRevisionDetail({
      artifactId: "vol-alpha-second",
      revision: 1,
    })!
    const detailB1R1 = store.getArtifactRevisionDetail({
      artifactId: "vol-beta-first",
      revision: 1,
    })!

    expect(detailA1R1.revision.contentSha256).toBe(a1r1.revision.contentSha256)
    expect(detailA1R2.revision.contentSha256).toBe(a1r2.revision.contentSha256)
    expect(detailA2R1.revision.contentSha256).toBe(a2.revision.contentSha256)
    expect(detailB1R1.revision.contentSha256).toBe(b1.revision.contentSha256)
    expect(detailA1R1.assets[0]?.sha256).toBe(sha256Bytes(alphaBytes1))
    expect(detailB1R1.assets[0]?.sha256).toBe(sha256Bytes(betaBytes))
    expect(detailA1R1.assets[0]?.sha256).not.toBe(detailA2R1.assets[0]?.sha256)
    expect(detailA1R1.assets[0]?.sha256).not.toBe(detailB1R1.assets[0]?.sha256)
  })

  it("blocks single-project principals from creating rogue projects or probing unauthorized project IDs and rejects reserved __workspace__ ID", async () => {
    const dir = makeTempWorkspaceDir()
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-proj-test",
    })
    openStores.push(store)

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({
        resolveStore: () => store,
        listWorkspaceIds: () => [store.workspaceId],
      }),
    )

    // Reserved sentinel __workspace__ rejected directly at store boundary
    expect(() =>
      store.createProject({ projectId: "__workspace__", name: "Reserved" }),
    ).toThrow(CoreStoreError)
    expect(() =>
      store.createProjectIdempotent({
        projectId: "__workspace__",
        name: "Reserved",
        actorId: "researcher-a",
        idempotencyKey: "k-reserved",
        inputHash: "a".repeat(64),
      }),
    ).toThrow(CoreStoreError)

    const principalA = makePrincipal()
    await registry.execute({
      operationId: "project.create",
      principal: principalA,
      workspaceId: "ws-proj-test",
      idempotencyKey: "k-init-alpha",
      input: { projectId: "proj-alpha", name: "Alpha Secret" },
    })
    await registry.execute({
      operationId: "project.create",
      principal: principalA,
      workspaceId: "ws-proj-test",
      idempotencyKey: "k-init-beta",
      input: { projectId: "proj-beta", name: "Beta Allowed" },
    })

    // Single-project principal with workspace.write ONLY (lacks project.write)
    const betaWorkspaceWriteOnly = makePrincipal({
      actorId: "beta-ws-writer",
      allowedProjects: ["ws-proj-test:proj-beta"],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      ],
    })
    // Single-project principal with BOTH workspace.write AND project.write, but scoped ONLY to proj-beta
    const betaProjectWriter = makePrincipal({
      actorId: "beta-proj-writer",
      allowedProjects: ["ws-proj-test:proj-beta"],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.PROJECT_WRITE,
      ],
    })

    for (const restricted of [betaWorkspaceWriteOnly, betaProjectWriter]) {
      // Auto-ID creation -> PERMISSION_DENIED
      await expect(
        registry.execute({
          operationId: "project.create",
          principal: restricted,
          workspaceId: "ws-proj-test",
          idempotencyKey: `k-auto-${restricted.actorId}`,
          input: { name: "Rogue Auto" },
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

      // Explicit unauthorized rogue ID -> PERMISSION_DENIED
      await expect(
        registry.execute({
          operationId: "project.create",
          principal: restricted,
          workspaceId: "ws-proj-test",
          idempotencyKey: `k-rogue-${restricted.actorId}`,
          input: { projectId: "proj-rogue", name: "Rogue" },
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

      // Probing existing unauthorized proj-alpha -> PERMISSION_DENIED (NOT REVISION_CONFLICT, ZERO existence leak!)
      let probeErr: unknown
      try {
        await registry.execute({
          operationId: "project.create",
          principal: restricted,
          workspaceId: "ws-proj-test",
          idempotencyKey: `k-probe-${restricted.actorId}`,
          input: { projectId: "proj-alpha", name: "Probe" },
        })
      } catch (e) {
        probeErr = e
      }
      expect(probeErr).toBeInstanceOf(CoreStoreError)
      const coreErr = probeErr as CoreStoreError
      expect(coreErr.code).toBe("PERMISSION_DENIED")
      expect(JSON.stringify(coreErr.toApiError())).not.toContain("proj-alpha")
      expect(JSON.stringify(coreErr.toApiError())).not.toContain("already exists")

      // project.create is NOT advertised for single-project principals
      const wsInspect = await registry.execute({
        operationId: "workspace.inspect",
        principal: restricted,
        workspaceId: "ws-proj-test",
        input: {},
      })
      expect(wsInspect.kind).toBe("sync")
      if (wsInspect.kind === "sync") {
        const data = wsInspect.response.data as WorkspaceInspectOutput
        expect(data.availableOperationIds).not.toContain("project.create")
      }
    }

    // Zero rogue projects were created
    expect(store.listProjects().map((p) => p.projectId)).toEqual([
      "proj-alpha",
      "proj-beta",
    ])
  })
})
