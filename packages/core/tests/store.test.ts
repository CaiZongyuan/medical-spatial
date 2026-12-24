import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import {
  type RegularGrid,
  SCHEMA_VERSION,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { generateAnisotropicPhantomBuffer } from "@medical-spatial/spatial"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  CoreStoreError,
  WorkspaceStore,
  assetDiskPath,
  assetIdFromSha256,
  sha256Bytes,
} from "../src/index.js"

const tempDirs: string[] = []

function makeTempWorkspaceDir(prefix = "ms-core-store-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePhantomFixture(seedShift = 0): {
  grid: RegularGrid
  bytes: Uint8Array
  sha256: string
} {
  const grid: RegularGrid = {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: "frame-ms08-phantom-01",
      dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.8.498.8001",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [17, 13, 9],
    voxelToWorld: [
      -0.7, 0, 0, -42.5,
      0, 1.1, 0, 18.25,
      0, 0, 2.3, -105.0,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }

  const { data } = generateAnisotropicPhantomBuffer(grid)
  const copy = new Int16Array(data.length)
  for (let i = 0; i < data.length; i += 1) {
    copy[i] = data[i] + seedShift
  }
  const bytes = new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength)
  return {
    grid,
    bytes,
    sha256: sha256Bytes(bytes),
  }
}

function countPhysicalAssetFiles(assetsRootDir: string): number {
  let count = 0
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) count += 1
    }
  }
  walk(assetsRootDir)
  return count
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("@medical-spatial/core WorkspaceStore", () => {
  it("initializes workspace layout, enforces SQLite pragmas & foreign keys, and records policy", () => {
    const wsDir = makeTempWorkspaceDir("ms-core-init-")
    const store = WorkspaceStore.open({ workspaceDir: wsDir, workspaceId: "ws-init-01" })

    try {
      expect(existsSync(join(wsDir, "core.sqlite"))).toBe(true)
      expect(existsSync(join(wsDir, "assets", "sha256"))).toBe(true)
      expect(existsSync(join(wsDir, "staging"))).toBe(true)
      expect(existsSync(join(wsDir, "cache", "derived"))).toBe(true)
      expect(existsSync(join(wsDir, "exports"))).toBe(true)

      const info = store.getWorkspaceInfo()
      expect(info.workspaceId).toBe("ws-init-01")
      expect(info.sqlite.driver).toBe("node:sqlite")
      expect(info.sqlite.foreignKeysEnabled).toBe(true)
      expect(info.sqlite.journalMode).toBe("wal")
      expect(info.sqlite.synchronousMode).toBe("FULL")
      expect(info.sqlite.busyTimeoutMs).toBe(5000)
      expect(info.sqlite.schemaUserVersion).toBe(CURRENT_STORE_SCHEMA_VERSION)
      expect(info.appliedMigrations.map((m) => m.version)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ])
      expect(containsLocalFilesystemPath(JSON.stringify(info))).toBe(false)

      // Verify recorded policy in workspace_meta directly
      const roDb = new DatabaseSync(join(wsDir, "core.sqlite"), { readOnly: true })
      try {
        const metaRows = roDb
          .prepare("SELECT key, value FROM workspace_meta ORDER BY key")
          .all() as Array<{ key: string; value: string }>
        const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]))
        expect(meta["sqlite.journal_mode"]).toBe("wal")
        expect(meta["sqlite.synchronous"]).toBe("FULL")
        expect(meta["sqlite.foreign_keys"]).toBe("ON")
        expect(meta["sqlite.busy_timeout_ms"]).toBe("5000")
      } finally {
        roDb.close()
      }

      // Verify missing project fails explicitly before commit
      const phantom = makePhantomFixture()
      expect(() =>
        store.putVolume({
          projectId: "nonexistent-project",
          name: "Should Fail",
          actorId: "researcher-1",
          idempotencyKey: "fk-check-1",
          grid: phantom.grid,
          bytes: phantom.bytes,
        }),
      ).toThrowError(CoreStoreError)
    } finally {
      store.close()
    }
  })

  it("migrates a genuine v1 workspace database to v2 preserving pre-migration revisions and rejects unknown v99", () => {
    const wsDir = makeTempWorkspaceDir("ms-core-migrate-")
    const phantom = makePhantomFixture()

    // 1. Create a real v1 database and commit a real revision
    const v1Store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-v1-legacy",
      targetSchemaVersion: 1,
    })
    let legacyAssetId = ""
    let legacyContentSha = ""
    try {
      expect(v1Store.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(1)
      v1Store.createProject({ projectId: "proj-legacy", name: "Legacy Study" })
      const saved = v1Store.putVolume({
        projectId: "proj-legacy",
        artifactId: "vol-legacy",
        name: "Legacy CT",
        actorId: "researcher-v1",
        idempotencyKey: "legacy-commit-1",
        grid: phantom.grid,
        bytes: phantom.bytes,
      })
      expect(saved.revision.revision).toBe(1)
      legacyAssetId = saved.revision.assets[0].assetId
      legacyContentSha = saved.revision.contentSha256
    } finally {
      v1Store.close()
    }

    // 2. Reopen with current v2 store -> auto-migrates v1 -> v2 and reads legacy revision intact
    const v2Store = WorkspaceStore.open({ workspaceDir: wsDir })
    try {
      const info = v2Store.getWorkspaceInfo()
      expect(info.workspaceId).toBe("ws-v1-legacy")
      expect(info.sqlite.schemaUserVersion).toBe(CURRENT_STORE_SCHEMA_VERSION)
      expect(info.appliedMigrations.map((m) => m.version)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ])

      const rev = v2Store.getRevision({ id: "vol-legacy", revision: 1 })
      expect(rev).not.toBeNull()
      expect(rev!.contentSha256).toBe(legacyContentSha)
      expect(rev!.assets[0].assetId).toBe(legacyAssetId)
      expect(rev!.provenance.actorId).toBe("researcher-v1")

      const readBack = v2Store.readRevisionAsset({ id: "vol-legacy", revision: 1 })
      expect(sha256Bytes(readBack.bytes)).toBe(phantom.sha256)
      expect(Buffer.compare(Buffer.from(readBack.bytes), Buffer.from(phantom.bytes))).toBe(0)

      // v2 capabilities (e.g. backup pins & restoredFrom) now work on the migrated DB
      const pin = v2Store.pinAssetForBackup({
        backupId: "bkp-post-mig",
        assetId: legacyAssetId,
      })
      expect(pin.assetId).toBe(legacyAssetId)
      expect(v2Store.verifyWorkspace().ok).toBe(true)
    } finally {
      v2Store.close()
    }

    // 3. Unknown future breaking version (user_version = 99) fails explicitly and leaves DB untouched
    const futureDir = makeTempWorkspaceDir("ms-core-v99-")
    const futureDbPath = join(futureDir, "core.sqlite")
    const seedDb = new DatabaseSync(futureDbPath)
    seedDb.exec("CREATE TABLE future_table (id INTEGER PRIMARY KEY); PRAGMA user_version = 99;")
    seedDb.close()

    const beforeBytes = readFileSync(futureDbPath)
    const beforeSha = sha256Bytes(beforeBytes)

    let caughtError: unknown
    try {
      WorkspaceStore.open({ workspaceDir: futureDir })
    } catch (err) {
      caughtError = err
    }
    expect(caughtError).toBeInstanceOf(CoreStoreError)
    const storeErr = caughtError as CoreStoreError
    expect(storeErr.code).toBe("UNSUPPORTED_SCHEMA_VERSION")
    expect(storeErr.details).toMatchObject({
      databaseSchemaVersion: 99,
      supportedSchemaVersion: CURRENT_STORE_SCHEMA_VERSION,
    })
    expect(storeErr.suggestions?.length).toBeGreaterThan(0)
    expect(containsLocalFilesystemPath(JSON.stringify(storeErr.toApiError()))).toBe(false)

    // Verify DB file was left completely untouched (no WAL sidecar, identical SHA-256)
    expect(existsSync(`${futureDbPath}-wal`)).toBe(false)
    expect(sha256Bytes(readFileSync(futureDbPath))).toBe(beforeSha)
  })

  it("deduplicates identical binary content while preserving independent artifact references, lineage, and provenance", () => {
    const wsDir = makeTempWorkspaceDir("ms-core-dedup-")
    const store = WorkspaceStore.open({ workspaceDir: wsDir })
    const phantom = makePhantomFixture()

    try {
      store.createProject({ projectId: "proj-1", name: "Liver Research" })

      // Reject invalid RegularGrid (singular affine) BEFORE staging or committing
      const singularGrid: RegularGrid = {
        ...phantom.grid,
        voxelToWorld: [
          0, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          0, 0, 0, 1,
        ],
      }
      expect(() =>
        store.putVolume({
          projectId: "proj-1",
          artifactId: "vol-bad-grid",
          name: "Singular Grid",
          actorId: "researcher-1",
          idempotencyKey: "bad-grid-1",
          grid: singularGrid,
          bytes: phantom.bytes,
        }),
      ).toThrowError(CoreStoreError)
      expect(store.listArtifacts()).toHaveLength(0)
      expect(countPhysicalAssetFiles(store.paths.assetsRootDir)).toBe(0)

      // Commit Artifact A rev 1
      const revA1 = store.putVolume({
        projectId: "proj-1",
        artifactId: "vol-a",
        name: "Volume A v1",
        actorId: "researcher-1",
        idempotencyKey: "dedup-a1",
        grid: phantom.grid,
        bytes: phantom.bytes,
        expectedSha256: phantom.sha256,
      })
      expect(revA1.replayed).toBe(false)
      expect(revA1.revision.revision).toBe(1)
      expect(revA1.revision.parentRevision).toBeNull()

      // Commit Artifact B rev 1 with IDENTICAL binary bytes, referencing vol-a@1 as source
      const revB1 = store.putVolume({
        projectId: "proj-1",
        artifactId: "vol-b",
        name: "Volume B Derived Copy",
        actorId: "researcher-2",
        idempotencyKey: "dedup-b1",
        grid: phantom.grid,
        bytes: phantom.bytes,
        sources: [{ id: "vol-a", revision: 1 }],
      })

      // Commit Artifact A rev 2 restoring from vol-a@1 with identical bytes
      const revA2 = store.putVolume({
        projectId: "proj-1",
        artifactId: "vol-a",
        name: "Volume A v2 Restored",
        actorId: "researcher-1",
        idempotencyKey: "dedup-a2",
        grid: phantom.grid,
        bytes: phantom.bytes,
        parentRevision: 1,
        restoredFrom: { id: "vol-a", revision: 1 },
        sources: [{ id: "vol-a", revision: 1 }],
      })

      // Physical storage has ONLY ONE deduplicated file
      expect(countPhysicalAssetFiles(store.paths.assetsRootDir)).toBe(1)
      expect(revA1.revision.assets[0].assetId).toBe(revB1.revision.assets[0].assetId)
      expect(revA1.revision.assets[0].sha256).toBe(phantom.sha256)

      // References, provenance, lineage, and events remain strictly independent
      expect(revA1.revision.id).toBe("vol-a")
      expect(revB1.revision.id).toBe("vol-b")
      expect(revB1.revision.sources).toEqual([{ id: "vol-a", revision: 1 }])
      expect(revB1.revision.provenance.actorId).toBe("researcher-2")
      expect(revA2.revision.revision).toBe(2)
      expect(revA2.revision.parentRevision).toBe(1)
      expect(revA2.revision.restoredFrom).toEqual({ id: "vol-a", revision: 1 })
      expect(revA1.receipt.operationId).not.toBe(revB1.receipt.operationId)

      const events = store.listEvents({ projectId: "proj-1" })
      expect(events.map((e) => e.sequence)).toEqual([1, 2, 3])
      expect(events.map((e) => e.artifactRef)).toEqual([
        { id: "vol-a", revision: 1 },
        { id: "vol-b", revision: 1 },
        { id: "vol-a", revision: 2 },
      ])
    } finally {
      store.close()
    }
  })

  it("enforces D03 idempotency replay and rejects IDEMPOTENCY_CONFLICT without mutating heads", () => {
    const wsDir = makeTempWorkspaceDir("ms-core-idemp-")
    const store = WorkspaceStore.open({ workspaceDir: wsDir })
    const phantom1 = makePhantomFixture(0)
    const phantom2 = makePhantomFixture(5)

    try {
      store.createProject({ projectId: "proj-idemp", name: "Idempotency" })

      const first = store.putVolume({
        projectId: "proj-idemp",
        artifactId: "vol-idemp",
        name: "Original",
        actorId: "actor-1",
        idempotencyKey: "same-key-001",
        grid: phantom1.grid,
        bytes: phantom1.bytes,
      })

      // Exact same key + exact same input -> returns identical receipt, 0 new revisions, 0 new events
      const replay = store.putVolume({
        projectId: "proj-idemp",
        artifactId: "vol-idemp",
        name: "Original",
        actorId: "actor-1",
        idempotencyKey: "same-key-001",
        grid: phantom1.grid,
        bytes: phantom1.bytes,
      })

      expect(replay.replayed).toBe(true)
      expect(replay.receipt.replayed).toBe(true)
      expect(replay.receipt.operationId).toBe(first.receipt.operationId)
      expect(replay.receipt.artifactRef).toEqual({ id: "vol-idemp", revision: 1 })
      expect(store.listRevisions("vol-idemp")).toHaveLength(1)
      expect(store.listEvents()).toHaveLength(1)

      // Same key + different canonical input -> IDEMPOTENCY_CONFLICT, head untouched
      let conflictErr: unknown
      try {
        store.putVolume({
          projectId: "proj-idemp",
          artifactId: "vol-idemp",
          name: "Original",
          actorId: "actor-1",
          idempotencyKey: "same-key-001",
          grid: phantom2.grid,
          bytes: phantom2.bytes,
        })
      } catch (err) {
        conflictErr = err
      }
      expect(conflictErr).toBeInstanceOf(CoreStoreError)
      expect((conflictErr as CoreStoreError).code).toBe("IDEMPOTENCY_CONFLICT")
      expect(store.getArtifact("vol-idemp")?.latestRevision).toBe(1)
      expect(store.listEvents()).toHaveLength(1)

      // Different actor with the same idempotencyKey is scoped independently (D03)
      const otherActor = store.putVolume({
        projectId: "proj-idemp",
        artifactId: "vol-idemp-actor2",
        name: "Actor 2 Volume",
        actorId: "actor-2",
        idempotencyKey: "same-key-001",
        grid: phantom2.grid,
        bytes: phantom2.bytes,
      })
      expect(otherActor.replayed).toBe(false)
      expect(otherActor.receipt.operationId).not.toBe(first.receipt.operationId)

      // Path traversal identifiers are strictly rejected before staging or committing
      for (const badId of ["../escape", "C:\\evil\\vol", "a/b"]) {
        expect(() =>
          store.putVolume({
            projectId: "proj-idemp",
            artifactId: badId,
            name: "Bad ID",
            actorId: "actor-1",
            idempotencyKey: `bad-${badId}`,
            grid: phantom1.grid,
            bytes: phantom1.bytes,
          }),
        ).toThrowError(CoreStoreError)
      }
    } finally {
      store.close()
    }
  })

  it("handles crash fault injection (after_stage, after_rename, after_commit), ENOSPC, and SHA-256 mismatch safely across restarts", () => {
    const wsDir = makeTempWorkspaceDir("ms-core-faults-")
    const stablePhantom = makePhantomFixture(0)
    const stagePhantom = makePhantomFixture(11)
    const renamePhantom = makePhantomFixture(22)
    const commitPhantom = makePhantomFixture(33)
    const enospcPhantom = makePhantomFixture(44)
    const mismatchPhantom = makePhantomFixture(55)

    // Seed baseline committed volume before any fault
    {
      const store = WorkspaceStore.open({ workspaceDir: wsDir })
      store.createProject({ projectId: "proj-faults", name: "Fault Matrix" })
      store.putVolume({
        projectId: "proj-faults",
        artifactId: "vol-stable",
        name: "Baseline Stable",
        actorId: "actor-1",
        idempotencyKey: "key-baseline",
        grid: stablePhantom.grid,
        bytes: stablePhantom.bytes,
      })
      store.close()
    }

    // 1. Crash after_stage -> restart sees 0 new revisions; GC cleans stale staging
    {
      const store = WorkspaceStore.open({ workspaceDir: wsDir })
      expect(() =>
        store.putVolume(
          {
            projectId: "proj-faults",
            artifactId: "vol-after-stage",
            name: "Crash After Stage",
            actorId: "actor-1",
            idempotencyKey: "key-after-stage",
            grid: stagePhantom.grid,
            bytes: stagePhantom.bytes,
          },
          { failAfterStage: true },
        ),
      ).toThrowError(CoreStoreError)
      store.close()
    }
    {
      const restarted = WorkspaceStore.open({ workspaceDir: wsDir })
      expect(restarted.getRevision({ id: "vol-after-stage", revision: 1 })).toBeNull()
      expect(restarted.getRevision({ id: "vol-stable", revision: 1 })).not.toBeNull()
      const verify = restarted.verifyWorkspace()
      expect(verify.ok).toBe(true)
      expect(verify.staleStagingCount).toBe(1)
      const gcReport = restarted.gc({ stagingMaxAgeMs: 0 })
      expect(gcReport.stagingRemovedCount).toBe(1)
      expect(restarted.verifyWorkspace().staleStagingCount).toBe(0)

      // Retrying with the original idempotencyKey after pre-commit crash succeeds cleanly
      const recoveredStage = restarted.putVolume({
        projectId: "proj-faults",
        artifactId: "vol-after-stage",
        name: "Crash After Stage",
        actorId: "actor-1",
        idempotencyKey: "key-after-stage",
        grid: stagePhantom.grid,
        bytes: stagePhantom.bytes,
      })
      expect(recoveredStage.replayed).toBe(false)
      expect(recoveredStage.revision.revision).toBe(1)
      restarted.close()
    }

    // 2. Crash after_rename -> restart sees 0 new revisions; orphan asset detected and cleaned by GC
    {
      const store = WorkspaceStore.open({ workspaceDir: wsDir })
      expect(() =>
        store.putVolume(
          {
            projectId: "proj-faults",
            artifactId: "vol-after-rename",
            name: "Crash After Rename",
            actorId: "actor-1",
            idempotencyKey: "key-after-rename",
            grid: renamePhantom.grid,
            bytes: renamePhantom.bytes,
          },
          { failAfterRename: true },
        ),
      ).toThrowError(CoreStoreError)
      store.close()
    }
    {
      const restarted = WorkspaceStore.open({ workspaceDir: wsDir })
      expect(restarted.getRevision({ id: "vol-after-rename", revision: 1 })).toBeNull()
      expect(restarted.getRevision({ id: "vol-stable", revision: 1 })).not.toBeNull()
      const verify = restarted.verifyWorkspace()
      expect(verify.ok).toBe(true)
      expect(verify.orphanAssetCount).toBe(1)
      const gcReport = restarted.gc()
      expect(gcReport.orphanAssetsRemovedCount).toBe(1)
      expect(gcReport.removedAssetSha256s).toEqual([renamePhantom.sha256])
      expect(restarted.verifyWorkspace().orphanAssetCount).toBe(0)

      // Also verify retrying directly after a failAfterRename (before GC) deduplicates the orphan file cleanly
      expect(() =>
        restarted.putVolume(
          {
            projectId: "proj-faults",
            artifactId: "vol-after-rename",
            name: "Crash After Rename",
            actorId: "actor-1",
            idempotencyKey: "key-after-rename",
            grid: renamePhantom.grid,
            bytes: renamePhantom.bytes,
          },
          { failAfterRename: true },
        ),
      ).toThrowError(CoreStoreError)
      expect(restarted.verifyWorkspace().orphanAssetCount).toBe(1)
      const recoveredRename = restarted.putVolume({
        projectId: "proj-faults",
        artifactId: "vol-after-rename",
        name: "Crash After Rename",
        actorId: "actor-1",
        idempotencyKey: "key-after-rename",
        grid: renamePhantom.grid,
        bytes: renamePhantom.bytes,
      })
      expect(recoveredRename.replayed).toBe(false)
      expect(recoveredRename.revision.revision).toBe(1)
      expect(restarted.verifyWorkspace().orphanAssetCount).toBe(0)
      restarted.close()
    }

    // 3. Crash after_commit -> restart sees COMPLETE revision; same-key retry returns exact original receipt!
    let injectedOpId = ""
    {
      const store = WorkspaceStore.open({ workspaceDir: wsDir })
      try {
        store.putVolume(
          {
            projectId: "proj-faults",
            artifactId: "vol-after-commit",
            name: "Crash After Commit",
            actorId: "actor-1",
            idempotencyKey: "key-after-commit",
            grid: commitPhantom.grid,
            bytes: commitPhantom.bytes,
          },
          { failAfterCommit: true },
        )
        expect.unreachable("Expected failAfterCommit to throw")
      } catch (err) {
        expect(err).toBeInstanceOf(CoreStoreError)
        injectedOpId = String((err as CoreStoreError).details?.operationId ?? "")
        expect(injectedOpId.length).toBeGreaterThan(0)
      }
      store.close()
    }
    {
      const restarted = WorkspaceStore.open({ workspaceDir: wsDir })
      const visible = restarted.getRevision({ id: "vol-after-commit", revision: 1 })
      expect(visible).not.toBeNull()
      expect(visible!.provenance.operationId).toBe(injectedOpId)
      const eventsBeforeRetry = restarted.listEvents().length

      // Retry with exact same idempotencyKey -> exact original receipt, 0 duplicate revision or event
      const retried = restarted.putVolume({
        projectId: "proj-faults",
        artifactId: "vol-after-commit",
        name: "Crash After Commit",
        actorId: "actor-1",
        idempotencyKey: "key-after-commit",
        grid: commitPhantom.grid,
        bytes: commitPhantom.bytes,
      })
      expect(retried.replayed).toBe(true)
      expect(retried.receipt.operationId).toBe(injectedOpId)
      expect(retried.receipt.artifactRef).toEqual({ id: "vol-after-commit", revision: 1 })
      expect(restarted.listRevisions("vol-after-commit")).toHaveLength(1)
      expect(restarted.listEvents()).toHaveLength(eventsBeforeRetry)
      restarted.close()
    }

    // 4. Simulated ENOSPC -> fails with LIMIT_EXCEEDED, existing heads untouched, 0 partial artifacts
    {
      const store = WorkspaceStore.open({ workspaceDir: wsDir })
      let enospcErr: unknown
      try {
        store.putVolume(
          {
            projectId: "proj-faults",
            artifactId: "vol-stable",
            name: "Overwrite Attempt Under ENOSPC",
            actorId: "actor-1",
            idempotencyKey: "key-enospc",
            parentRevision: 1,
            grid: enospcPhantom.grid,
            bytes: enospcPhantom.bytes,
          },
          { simulateEnospc: true },
        )
      } catch (err) {
        enospcErr = err
      }
      expect(enospcErr).toBeInstanceOf(CoreStoreError)
      expect((enospcErr as CoreStoreError).code).toBe("LIMIT_EXCEEDED")
      expect((enospcErr as CoreStoreError).details?.errno).toBe("ENOSPC")
      expect(store.getArtifact("vol-stable")?.latestRevision).toBe(1)
      expect(store.verifyWorkspace().staleStagingCount).toBe(0)
      store.close()
    }

    // 5. SHA-256 mismatch -> fails with CORRUPT_ASSET before rename/commit, existing heads untouched
    {
      const store = WorkspaceStore.open({ workspaceDir: wsDir })
      let digestErr: unknown
      try {
        store.putVolume({
          projectId: "proj-faults",
          artifactId: "vol-stable",
          name: "Bad Digest Attempt",
          actorId: "actor-1",
          idempotencyKey: "key-bad-sha",
          parentRevision: 1,
          grid: mismatchPhantom.grid,
          bytes: mismatchPhantom.bytes,
          expectedSha256: "f".repeat(64),
        })
      } catch (err) {
        digestErr = err
      }
      expect(digestErr).toBeInstanceOf(CoreStoreError)
      expect((digestErr as CoreStoreError).code).toBe("CORRUPT_ASSET")
      expect(store.getArtifact("vol-stable")?.latestRevision).toBe(1)
      expect(existsSync(assetDiskPath(store.paths.rootDir, mismatchPhantom.sha256))).toBe(false)
      expect(store.verifyWorkspace().ok).toBe(true)
      store.close()
    }
  })

  it("protects historical revisions, active jobs, and backup pins during GC while reclaiming unreferenced orphans", () => {
    const wsDir = makeTempWorkspaceDir("ms-core-gc-")
    const store = WorkspaceStore.open({ workspaceDir: wsDir })

    const histV1 = makePhantomFixture(1)
    const histV2 = makePhantomFixture(2)
    const jobOnly = makePhantomFixture(3)
    const backupOnly = makePhantomFixture(4)
    const orphanBytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2])
    const orphanSha = sha256Bytes(orphanBytes)

    try {
      store.createProject({ projectId: "proj-gc", name: "GC Protection" })

      // 1. Historical revision @1 and newer revision @2
      store.putVolume({
        projectId: "proj-gc",
        artifactId: "vol-hist",
        name: "Hist v1",
        actorId: "actor-1",
        idempotencyKey: "gc-hist-1",
        grid: histV1.grid,
        bytes: histV1.bytes,
      })
      store.putVolume({
        projectId: "proj-gc",
        artifactId: "vol-hist",
        name: "Hist v2",
        actorId: "actor-1",
        idempotencyKey: "gc-hist-2",
        parentRevision: 1,
        grid: histV2.grid,
        bytes: histV2.bytes,
      })

      // 2. Register an asset pinned ONLY by an active in-flight job + its active staging dir
      const jobAssetRes = store.putVolume({
        projectId: "proj-gc",
        artifactId: "vol-job-temp",
        name: "Job Input",
        actorId: "actor-1",
        idempotencyKey: "gc-job-input",
        grid: jobOnly.grid,
        bytes: jobOnly.bytes,
      })
      const jobAssetId = jobAssetRes.revision.assets[0].assetId
      const activeStageOpId = "op-active-job-stage"
      mkdirSync(join(store.paths.stagingRootDir, activeStageOpId), { recursive: true })
      writeFileSync(join(store.paths.stagingRootDir, activeStageOpId, "work.tmp"), "in-progress")

      store.registerJob({
        jobId: "job-running-01",
        projectId: "proj-gc",
        operationName: "spatial.reconstruct",
        status: "running",
        stagingOpId: activeStageOpId,
        pinnedAssetIds: [jobAssetId],
      })

      // 3. Register an asset pinned ONLY by an active backup pin
      const bkpAssetRes = store.putVolume({
        projectId: "proj-gc",
        artifactId: "vol-bkp-temp",
        name: "Backup Input",
        actorId: "actor-1",
        idempotencyKey: "gc-bkp-input",
        grid: backupOnly.grid,
        bytes: backupOnly.bytes,
      })
      const bkpAssetId = bkpAssetRes.revision.assets[0].assetId
      const pin = store.pinAssetForBackup({
        pinId: "pin-backup-01",
        backupId: "bkp-20261215",
        assetId: bkpAssetId,
      })

      // Detach vol-job-temp and vol-bkp-temp from revision_assets via a separate connection
      // so job_asset_pins and backup_pins are the SOLE protectors of those two assets!
      const rawDb = new DatabaseSync(store.paths.dbPath)
      rawDb.exec("PRAGMA foreign_keys = ON;")
      rawDb
        .prepare("DELETE FROM revision_assets WHERE artifact_id IN ('vol-job-temp', 'vol-bkp-temp')")
        .run()
      rawDb.close()

      // Write an unreferenced orphan file & stale staging dir directly in workspace
      const orphanPath = assetDiskPath(store.paths.rootDir, orphanSha)
      mkdirSync(join(orphanPath, ".."), { recursive: true })
      writeFileSync(orphanPath, orphanBytes)

      const staleStageDir = join(store.paths.stagingRootDir, "op-stale-crash-01")
      mkdirSync(staleStageDir, { recursive: true })
      writeFileSync(join(staleStageDir, "payload.tmp"), "abandoned")

      // Dry-run GC reports counts without deleting
      const dryReport = store.gc({ dryRun: true, stagingMaxAgeMs: 0 })
      expect(dryReport.dryRun).toBe(true)
      expect(dryReport.stagingRemovedCount).toBe(1)
      expect(dryReport.stagingProtectedCount).toBe(1)
      expect(dryReport.orphanAssetsRemovedCount).toBe(1)
      expect(dryReport.protectedByRevisionsCount).toBe(2)
      expect(dryReport.protectedByActiveJobsCount).toBe(1)
      expect(dryReport.protectedByBackupPinsCount).toBe(1)
      expect(existsSync(orphanPath)).toBe(true)
      expect(existsSync(staleStageDir)).toBe(true)

      // Real GC removes only stale staging and orphan asset; protects historical revisions, active job, and backup pin
      const liveReport = store.gc({ dryRun: false, stagingMaxAgeMs: 0 })
      expect(liveReport.stagingRemovedCount).toBe(1)
      expect(liveReport.removedStagingIds).toEqual(["op-stale-crash-01"])
      expect(liveReport.stagingProtectedCount).toBe(1)
      expect(liveReport.orphanAssetsRemovedCount).toBe(1)
      expect(liveReport.removedAssetSha256s).toEqual([orphanSha])
      expect(existsSync(orphanPath)).toBe(false)
      expect(existsSync(staleStageDir)).toBe(false)

      // Active job staging dir and all protected assets remain intact
      expect(existsSync(join(store.paths.stagingRootDir, activeStageOpId))).toBe(true)
      expect(sha256Bytes(store.readRevisionAsset({ id: "vol-hist", revision: 1 }).bytes)).toBe(histV1.sha256)
      expect(sha256Bytes(store.readRevisionAsset({ id: "vol-hist", revision: 2 }).bytes)).toBe(histV2.sha256)
      expect(sha256Bytes(store.readAsset(jobAssetId).bytes)).toBe(jobOnly.sha256)
      expect(sha256Bytes(store.readAsset(bkpAssetId).bytes)).toBe(backupOnly.sha256)

      // Finish the job and release backup pin -> job staging dir AND now-unreferenced assets become eligible for GC
      store.updateJobStatus("job-running-01", "succeeded")
      store.releaseBackupPin(pin.pinId)
      const afterReleaseGc = store.gc({ stagingMaxAgeMs: 0 })
      expect(afterReleaseGc.removedStagingIds).toEqual([activeStageOpId])
      expect(afterReleaseGc.protectedByActiveJobsCount).toBe(0)
      expect(afterReleaseGc.protectedByBackupPinsCount).toBe(0)
      expect(afterReleaseGc.removedAssetSha256s.sort()).toEqual(
        [jobOnly.sha256, backupOnly.sha256].sort(),
      )
      expect(existsSync(join(store.paths.stagingRootDir, activeStageOpId))).toBe(false)
      // Historical revision @1 and current @2 STILL intact!
      expect(sha256Bytes(store.readRevisionAsset({ id: "vol-hist", revision: 1 }).bytes)).toBe(histV1.sha256)
      expect(sha256Bytes(store.readRevisionAsset({ id: "vol-hist", revision: 2 }).bytes)).toBe(histV2.sha256)
      expect(store.verifyWorkspace().ok).toBe(true)
    } finally {
      store.close()
    }
  })

  it("explicitly reports CORRUPT_ASSET when a referenced asset is missing or tampered (never returns zero-filled buffer)", () => {
    const cleanDir = makeTempWorkspaceDir("ms-core-corrupt-")
    const cleanStore = WorkspaceStore.open({ workspaceDir: cleanDir })
    const vol1 = makePhantomFixture(7)
    const vol2 = makePhantomFixture(8)

    try {
      cleanStore.createProject({ projectId: "proj-corrupt", name: "Integrity" })
      const saved1 = cleanStore.putVolume({
        projectId: "proj-corrupt",
        artifactId: "vol-missing",
        name: "Will Be Deleted",
        actorId: "actor-1",
        idempotencyKey: "corrupt-missing",
        grid: vol1.grid,
        bytes: vol1.bytes,
      })
      const saved2 = cleanStore.putVolume({
        projectId: "proj-corrupt",
        artifactId: "vol-tampered",
        name: "Will Be Tampered",
        actorId: "actor-1",
        idempotencyKey: "corrupt-tampered",
        grid: vol2.grid,
        bytes: vol2.bytes,
      })

      // 1. Delete physical asset file for vol-missing
      const missingPath = assetDiskPath(cleanStore.paths.rootDir, vol1.sha256)
      unlinkSync(missingPath)

      let missingErr: unknown
      try {
        cleanStore.readRevisionAsset({ id: "vol-missing", revision: 1 })
      } catch (err) {
        missingErr = err
      }
      expect(missingErr).toBeInstanceOf(CoreStoreError)
      expect((missingErr as CoreStoreError).code).toBe("CORRUPT_ASSET")
      expect((missingErr as CoreStoreError).details?.reason).toBe("missing_file")
      expect(
        containsLocalFilesystemPath(
          JSON.stringify((missingErr as CoreStoreError).toApiError()),
        ),
      ).toBe(false)

      // 2. Flip 1 byte in physical asset file for vol-tampered (same byteLength!)
      const tamperedPath = assetDiskPath(cleanStore.paths.rootDir, vol2.sha256)
      const tamperedBytes = Buffer.from(readFileSync(tamperedPath))
      tamperedBytes[0] = tamperedBytes[0] ^ 0xff
      writeFileSync(tamperedPath, tamperedBytes)

      let tamperErr: unknown
      try {
        cleanStore.readAsset(saved2.revision.assets[0].assetId)
      } catch (err) {
        tamperErr = err
      }
      expect(tamperErr).toBeInstanceOf(CoreStoreError)
      expect((tamperErr as CoreStoreError).code).toBe("CORRUPT_ASSET")
      expect((tamperErr as CoreStoreError).details?.reason).toBe("checksum_mismatch")
      expect(
        containsLocalFilesystemPath(
          JSON.stringify((tamperErr as CoreStoreError).toApiError()),
        ),
      ).toBe(false)

      // 3. verifyWorkspace detects both errors cleanly without leaking host paths
      const report = cleanStore.verifyWorkspace()
      expect(report.ok).toBe(false)
      expect(report.missingAssetCount).toBe(1)
      expect(report.corruptAssetCount).toBe(1)
      expect(report.issues.map((i) => i.code).sort()).toEqual([
        "CORRUPT_ASSET",
        "MISSING_ASSET",
      ])
      expect(containsLocalFilesystemPath(JSON.stringify(report))).toBe(false)

      // Confirm assetId helper matches stored ID
      expect(saved1.revision.assets[0].assetId).toBe(assetIdFromSha256(vol1.sha256))
    } finally {
      cleanStore.close()
    }
  })
})
