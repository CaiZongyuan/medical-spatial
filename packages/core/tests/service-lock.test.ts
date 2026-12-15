import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  HealthResponseSchema,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PROTOCOL_VERSION,
  ServiceDiscoveryRecordSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { generateAnisotropicPhantomBuffer } from "@medical-spatial/spatial"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  WorkspaceStore,
  acquireOrDiscoverWorkspaceLock,
  canonicalizeWorkspaceDir,
  defaultIsPidAlive,
  parseLinuxProcStatState,
  readWorkspaceDiscovery,
  readWorkspaceLock,
} from "../src/index.js"

const CORE_DIST_INDEX_URL = pathToFileURL(
  resolve(import.meta.dirname, "..", "dist", "index.js"),
).href

function makeHealthyResponse(params: {
  serviceId: string
  workspaceId: string
  protocolVersion?: number
}) {
  return HealthResponseSchema.parse({
    ok: true,
    operationId: "system.health",
    data: {
      schemaVersion: SCHEMA_VERSION,
      status: "ok",
      service: {
        name: "medical-spatial-core",
        version: "0.1.0",
        runtime: "node",
        nodeVersion: process.version,
        protocolVersion: params.protocolVersion ?? SERVICE_PROTOCOL_VERSION,
        serviceId: params.serviceId,
        mode: "host-managed",
        workspaces: [params.workspaceId],
      },
      sqlite: {
        driver: "node:sqlite",
        status: "ok",
        sqliteVersion: "3.53.1",
        journalMode: "wal",
        foreignKeysEnabled: true,
      },
      worker: {
        status: "ok",
        protocolVersion: 1,
        expectedProtocolVersion: 1,
      },
      checkedAt: new Date().toISOString(),
    },
  })
}

function createDirectoryAlias(targetDir: string, aliasPath: string): void {
  const linkType = process.platform === "win32" ? "junction" : "dir"
  symlinkSync(targetDir, aliasPath, linkType)
}

function runNodeInlineJson(
  script: string,
  env: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk)
    })
    child.on("error", rejectRun)
    child.on("close", (code) => {
      resolveRun({ exitCode: code ?? -1, stdout, stderr })
    })
  })
}

describe("@medical-spatial/core service lock & canonical discovery (MS-09)", () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      }
    }
  })

  function makeTempDir(prefix = "ms-lock-test-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  it("canonicalizes Windows junctions/symlinks, relative traversal aliases, trailing slashes, and Win32 case variants to the exact same key", () => {
    const parent = makeTempDir()
    const realWs = join(parent, "Workspace-Real")
    mkdirSync(realWs, { recursive: true })

    const aliasJunction = join(parent, "ws-alias-link")
    createDirectoryAlias(realWs, aliasJunction)

    const dotDotAlias = join(realWs, "..", basename(realWs), ".")
    const trailingSlashAlias = `${realWs}${process.platform === "win32" ? "\\" : "/"}`

    const c1 = canonicalizeWorkspaceDir(realWs)
    const c2 = canonicalizeWorkspaceDir(aliasJunction)
    const c3 = canonicalizeWorkspaceDir(dotDotAlias)
    const c4 = canonicalizeWorkspaceDir(trailingSlashAlias)

    expect(c2.canonicalKey).toBe(c1.canonicalKey)
    expect(c3.canonicalKey).toBe(c1.canonicalKey)
    expect(c4.canonicalKey).toBe(c1.canonicalKey)
    expect(c2.workspacePathHash).toBe(c1.workspacePathHash)
    expect(c3.workspacePathHash).toBe(c1.workspacePathHash)

    if (process.platform === "win32") {
      const caseVariant = join(dirname(realWs), "workspace-real")
      const c5 = canonicalizeWorkspaceDir(caseVariant)
      expect(c5.canonicalKey).toBe(c1.canonicalKey)
      expect(c5.workspacePathHash).toBe(c1.workspacePathHash)
    }
  })

  it("handles all 4 discovery & conflict cases cleanly without stealing live locks or leaking local paths", async () => {
    const parent = makeTempDir()
    const wsDir = join(parent, "ws-4case")
    const wsAlias = join(parent, "ws-4case-alias")
    mkdirSync(wsDir, { recursive: true })
    createDirectoryAlias(wsDir, wsAlias)

    // Acquire initial lock as Writer 1
    const first = await acquireOrDiscoverWorkspaceLock({
      workspaceDir: wsDir,
      serviceId: "svc-writer-1",
      pid: 70001,
      mode: "host-managed",
      isPidAlive: (pid) => pid === 70001,
    })
    expect(first.status).toBe("acquired")
    if (first.status !== "acquired") throw new Error("Expected acquired")
    expect(first.staleLockReclaimed).toBe(false)

    const now = new Date().toISOString()
    const discovery = first.handle.publishDiscovery({
      schemaVersion: 1,
      protocolVersion: SERVICE_PROTOCOL_VERSION,
      serviceId: "svc-writer-1",
      pid: 70001,
      host: "127.0.0.1",
      port: 44101,
      workspaceId: "ws-four-case",
      mode: "host-managed",
      startedAt: now,
      heartbeatAt: now,
    })
    expect(ServiceDiscoveryRecordSchema.parse(discovery).port).toBe(44101)
    // Verify serialized discovery.json contains ZERO paths and ZERO secret keys
    const rawDiscoveryText = readFileSync(first.handle.discoveryPath, "utf8")
    expect(containsLocalFilesystemPath(rawDiscoveryText)).toBe(false)
    expect(rawDiscoveryText).not.toMatch(/token|secret|password/i)

    // Case 1: Compatible live running service discovered via directory alias -> reused!
    const reused = await acquireOrDiscoverWorkspaceLock({
      workspaceDir: wsAlias,
      serviceId: "svc-host-2",
      pid: 70002,
      isPidAlive: (pid) => pid === 70001 || pid === 70002,
      probeHealth: async () => ({
        ok: true,
        health: makeHealthyResponse({
          serviceId: "svc-writer-1",
          workspaceId: "ws-four-case",
          protocolVersion: 1,
        }),
      }),
    })
    expect(reused.status).toBe("reused")
    if (reused.status === "reused") {
      expect(reused.discovery.serviceId).toBe("svc-writer-1")
      expect(reused.discovery.port).toBe(44101)
    }

    // Case 2: Protocol version mismatch -> SERVICE_PROTOCOL_INCOMPATIBLE, existing lock untouched!
    let mismatchErr: unknown
    try {
      await acquireOrDiscoverWorkspaceLock({
        workspaceDir: wsAlias,
        serviceId: "svc-v99-client",
        pid: 70003,
        expectedProtocolVersion: 99,
        isPidAlive: (pid) => pid === 70001 || pid === 70003,
        probeHealth: async () => ({
          ok: true,
          health: makeHealthyResponse({
            serviceId: "svc-writer-1",
            workspaceId: "ws-four-case",
            protocolVersion: 1,
          }),
        }),
      })
    } catch (err) {
      mismatchErr = err
    }
    expect(mismatchErr).toBeInstanceOf(CoreStoreError)
    const mismatchApi = (mismatchErr as CoreStoreError).toApiError()
    expect(mismatchApi.code).toBe("SERVICE_PROTOCOL_INCOMPATIBLE")
    expect(mismatchApi.suggestions?.length).toBeGreaterThan(0)
    expect(containsLocalFilesystemPath(JSON.stringify(mismatchApi))).toBe(false)
    // Existing lock & discovery MUST remain untouched
    expect(readWorkspaceLock(wsDir)?.serviceId).toBe("svc-writer-1")
    expect(readWorkspaceDiscovery(wsDir)?.serviceId).toBe("svc-writer-1")

    // Case 3: Live lock holder whose health probe fails/times out -> SERVICE_UNREACHABLE, lock preserved!
    let unreachableErr: unknown
    try {
      await acquireOrDiscoverWorkspaceLock({
        workspaceDir: wsAlias,
        serviceId: "svc-host-3",
        pid: 70004,
        isPidAlive: (pid) => pid === 70001 || pid === 70004,
        probeHealth: async () => ({ ok: false, reason: "TIMEOUT" }),
      })
    } catch (err) {
      unreachableErr = err
    }
    expect(unreachableErr).toBeInstanceOf(CoreStoreError)
    const unreachableApi = (unreachableErr as CoreStoreError).toApiError()
    expect(unreachableApi.code).toBe("SERVICE_UNREACHABLE")
    expect(unreachableApi.retryable).toBe(true)
    expect(unreachableApi.suggestions?.length).toBeGreaterThan(0)
    expect(containsLocalFilesystemPath(JSON.stringify(unreachableApi))).toBe(false)
    // Existing lock MUST remain untouched
    expect(readWorkspaceLock(wsDir)?.serviceId).toBe("svc-writer-1")

    // Case 4: Owner PID dies (simulated crash) -> new writer reclaims atomically!
    const reclaimed = await acquireOrDiscoverWorkspaceLock({
      workspaceDir: wsAlias,
      serviceId: "svc-writer-2",
      pid: 70005,
      isPidAlive: (pid) => pid === 70005, // 70001 is now DEAD
    })
    expect(reclaimed.status).toBe("acquired")
    if (reclaimed.status !== "acquired") throw new Error("Expected reclaimed")
    expect(reclaimed.staleLockReclaimed).toBe(true)
    expect(reclaimed.previousOwnerPid).toBe(70001)
    expect(reclaimed.previousServiceId).toBe("svc-writer-1")
    expect(readWorkspaceLock(wsDir)?.serviceId).toBe("svc-writer-2")

    // Old writer calling release() MUST NOT delete new writer's lock!
    first.handle.release()
    expect(readWorkspaceLock(wsDir)?.serviceId).toBe("svc-writer-2")

    // New writer calling release() cleans up lock & discovery cleanly
    reclaimed.handle.release()
    expect(existsSync(reclaimed.handle.lockPath)).toBe(false)
    expect(existsSync(reclaimed.handle.discoveryPath)).toBe(false)
  })

  it("reclaims stale lock in a real multi-process race so strictly ONE child wins and verifies prior receipts & assets", async () => {
    const parent = makeTempDir("ms-mp-lock-")
    const wsDir = join(parent, "ws-race")
    const wsAlias = join(parent, "ws-race-alias")
    mkdirSync(wsDir, { recursive: true })
    createDirectoryAlias(wsDir, wsAlias)

    // Seed workspace with a committed volume receipt before crash
    const grid: RegularGrid = {
      schemaVersion: SCHEMA_VERSION,
      spatial: {
        kind: "patient",
        frameId: "frame-ms09-race-01",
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
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-race-01",
    })
    try {
      store.createProject({ projectId: "proj-race", name: "Race Project" })
      const { data } = generateAnisotropicPhantomBuffer(grid)
      const put = store.putVolume({
        projectId: "proj-race",
        artifactId: "vol-prior",
        name: "Prior Volume",
        actorId: "actor-init",
        idempotencyKey: "k-prior-1",
        grid,
        bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      })
      expect(put.revision.revision).toBe(1)
    } finally {
      store.close()
    }

    // Spawn Process 1 that acquires the lock, signals READY, then waits to be SIGKILLed
    const holderScript = `
      import { acquireOrDiscoverWorkspaceLock } from ${JSON.stringify(CORE_DIST_INDEX_URL)};
      const res = await acquireOrDiscoverWorkspaceLock({
        workspaceDir: process.env.WS_DIR,
        serviceId: "svc-crashed-holder",
      });
      if (res.status !== "acquired") process.exit(2);
      const now = new Date().toISOString();
      res.handle.publishDiscovery({
        schemaVersion: 1,
        protocolVersion: 1,
        serviceId: "svc-crashed-holder",
        pid: process.pid,
        host: "127.0.0.1",
        port: 44105,
        workspaceId: "ws-race-01",
        mode: "host-managed",
        startedAt: now,
        heartbeatAt: now,
      });
      process.stdout.write("READY:" + process.pid + "\\n");
      setInterval(() => {}, 10000);
    `
    const crashedChild = spawn(
      process.execPath,
      ["--input-type=module", "-e", holderScript],
      {
        env: { ...process.env, WS_DIR: wsDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )

    const crashedPid = await new Promise<number>((resolveReady, rejectReady) => {
      let buf = ""
      crashedChild.stdout.on("data", (chunk) => {
        buf += String(chunk)
        const match = /READY:(\d+)/.exec(buf)
        if (match) resolveReady(Number(match[1]))
      })
      crashedChild.on("error", rejectReady)
      crashedChild.on("exit", (code) => {
        if (!buf.includes("READY:")) {
          rejectReady(new Error(`Holder exited early with code ${code}`))
        }
      })
    })

    // Hard kill Process 1 and await full reap ('close') to leave a real stale dead-PID lock on disk
    const closePromise = new Promise<void>((res) =>
      crashedChild.once("close", () => res()),
    )
    crashedChild.kill("SIGKILL")
    await closePromise
    expect(defaultIsPidAlive(crashedPid)).toBe(false)

    expect(readWorkspaceLock(wsDir)?.pid).toBe(crashedPid)

    // Launch TWO racing recovery child processes concurrently from TWO different directory aliases!
    const racerScript = `
      import { acquireOrDiscoverWorkspaceLock, WorkspaceStore } from ${JSON.stringify(CORE_DIST_INDEX_URL)};
      try {
        const res = await acquireOrDiscoverWorkspaceLock({
          workspaceDir: process.env.WS_DIR,
          serviceId: process.env.SVC_ID,
          startupWaitTimeoutMs: 600,
          healthTimeoutMs: 300,
        });
        if (res.status === "acquired") {
          const store = WorkspaceStore.open({ workspaceDir: res.canonicalDir });
          const recovery = store.verifyStartupRecovery({
            staleLockReclaimed: res.staleLockReclaimed,
            previousOwnerPid: res.previousOwnerPid,
            previousServiceId: res.previousServiceId,
          });
          // Hold lock briefly so the loser sees a live winner
          await new Promise((r) => setTimeout(r, 900));
          store.close();
          res.handle.release();
          process.stdout.write(JSON.stringify({ outcome: "won", serviceId: res.handle.serviceId, recovery }) + "\\n");
        } else {
          process.stdout.write(JSON.stringify({ outcome: "reused", ownerServiceId: res.discovery.serviceId }) + "\\n");
        }
      } catch (err) {
        process.stdout.write(JSON.stringify({ outcome: "deferred", code: err.code ?? "UNKNOWN" }) + "\\n");
      }
    `

    const [r1, r2] = await Promise.all([
      runNodeInlineJson(racerScript, { WS_DIR: wsDir, SVC_ID: "svc-racer-a" }),
      runNodeInlineJson(racerScript, {
        WS_DIR: wsAlias,
        SVC_ID: "svc-racer-b",
      }),
    ])

    expect(r1.exitCode).toBe(0)
    expect(r2.exitCode).toBe(0)

    const out1 = JSON.parse(r1.stdout.trim()) as {
      outcome: string
      serviceId?: string
      recovery?: {
        status: string
        staleLockReclaimed: boolean
        previousOwnerPid: number | null
        verifiedReceiptCount: number
        verifiedAssetCount: number
      }
      code?: string
    }
    const out2 = JSON.parse(r2.stdout.trim()) as typeof out1

    const winners = [out1, out2].filter((o) => o.outcome === "won")
    const losers = [out1, out2].filter((o) => o.outcome !== "won")

    // Strictly ONE racing process wins stale reclamation!
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    expect(winners[0].recovery?.status).toBe("ok")
    expect(winners[0].recovery?.staleLockReclaimed).toBe(true)
    expect(winners[0].recovery?.previousOwnerPid).toBe(crashedPid)
    expect(winners[0].recovery?.verifiedReceiptCount).toBe(1)
    expect(winners[0].recovery?.verifiedAssetCount).toBe(1)
    // Loser did NOT steal the live winner's lock (received SERVICE_UNREACHABLE since winner didn't start HTTP)
    expect(losers[0].code).toBe("SERVICE_UNREACHABLE")

    // Clean shutdown released the lock
    expect(readWorkspaceLock(wsDir)).toBeNull()
  }, 20_000)

  it("preserves live future schemaVersion locks, protects live discovery on corrupt lock, and parses Linux /proc/<pid>/stat zombie states", async () => {
    // 1. Linux /proc/<pid>/stat state parser handles spaces & parens in comm name
    expect(parseLinuxProcStatState("3453 (node) Z 3440 3440 3440 0 -1")).toBe("Z")
    expect(parseLinuxProcStatState("3453 (node (worker)) X 1 1 1 0 -1")).toBe("X")
    expect(parseLinuxProcStatState("3453 (node) S 3440 3440 3440 0 -1")).toBe("S")
    expect(parseLinuxProcStatState("malformed")).toBeNull()

    // 2. Live lock with unknown/future schemaVersion: 2 MUST NOT be stolen!
    const parent = makeTempDir("ms-future-schema-")
    const wsFuture = join(parent, "ws-future")
    const serviceDir = join(wsFuture, ".service")
    mkdirSync(serviceDir, { recursive: true })

    const futureLockText = JSON.stringify(
      {
        schemaVersion: 2,
        protocolVersion: 2,
        serviceId: "svc-future-live",
        pid: 88001,
        mode: "standalone",
        host: "127.0.0.1",
        port: 44101,
        workspaceId: "ws-future",
        state: "ready",
      },
      null,
      2,
    )
    const futureDiscoveryText = JSON.stringify(
      {
        schemaVersion: 2,
        protocolVersion: 2,
        serviceId: "svc-future-live",
        pid: 88001,
        host: "127.0.0.1",
        port: 44101,
        workspaceId: "ws-future",
      },
      null,
      2,
    )
    const lockPath = join(serviceDir, "writer.lock")
    const discoveryPath = join(serviceDir, "discovery.json")
    writeFileSync(lockPath, futureLockText, "utf8")
    writeFileSync(discoveryPath, futureDiscoveryText, "utf8")

    let futureErr: unknown
    try {
      await acquireOrDiscoverWorkspaceLock({
        workspaceDir: wsFuture,
        serviceId: "svc-v1-attempt",
        pid: 88002,
        isPidAlive: (pid) => pid === 88001 || pid === 88002,
      })
    } catch (err) {
      futureErr = err
    }
    expect(futureErr).toBeInstanceOf(CoreStoreError)
    const futureApi = (futureErr as CoreStoreError).toApiError()
    expect(futureApi.code).toBe("SERVICE_PROTOCOL_INCOMPATIBLE")
    expect(futureApi.retryable).toBe(false)
    expect(futureApi.details?.existingSchemaVersion).toBe(2)
    // BOTH writer.lock and discovery.json MUST remain byte-for-byte untouched!
    expect(readFileSync(lockPath, "utf8")).toBe(futureLockText)
    expect(readFileSync(discoveryPath, "utf8")).toBe(futureDiscoveryText)

    // 3. Future schemaVersion: 2 lock WITHOUT a confirmable dead PID is also preserved untouched!
    const noPidFutureLock = JSON.stringify({
      schemaVersion: 2,
      serviceId: "svc-future-nopid",
    })
    writeFileSync(lockPath, noPidFutureLock, "utf8")
    await expect(
      acquireOrDiscoverWorkspaceLock({
        workspaceDir: wsFuture,
        serviceId: "svc-v1-attempt",
        pid: 88002,
        isPidAlive: () => false,
      }),
    ).rejects.toMatchObject({ code: "SERVICE_PROTOCOL_INCOMPATIBLE" })
    expect(readFileSync(lockPath, "utf8")).toBe(noPidFutureLock)

    // 4. Corrupt writer.lock paired with a discovery.json referencing a LIVE PID MUST NOT unlink discovery.json!
    writeFileSync(lockPath, "{not-valid-json", "utf8")
    await expect(
      acquireOrDiscoverWorkspaceLock({
        workspaceDir: wsFuture,
        serviceId: "svc-v1-attempt",
        pid: 88002,
        isPidAlive: (pid) => pid === 88001 || pid === 88002,
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNREACHABLE" })
    expect(readFileSync(lockPath, "utf8")).toBe("{not-valid-json")
    expect(readFileSync(discoveryPath, "utf8")).toBe(futureDiscoveryText)

    // 5. Once future schemaVersion: 2 owner PID IS confirmed dead, atomic reclamation succeeds cleanly!
    writeFileSync(lockPath, futureLockText, "utf8")
    const reclaimed = await acquireOrDiscoverWorkspaceLock({
      workspaceDir: wsFuture,
      serviceId: "svc-v1-reclaim",
      pid: 88003,
      isPidAlive: (pid) => pid === 88003,
    })
    expect(reclaimed.status).toBe("acquired")
    if (reclaimed.status === "acquired") {
      expect(reclaimed.staleLockReclaimed).toBe(true)
      expect(reclaimed.previousOwnerPid).toBe(88001)
      reclaimed.handle.release()
    }
  })
})
