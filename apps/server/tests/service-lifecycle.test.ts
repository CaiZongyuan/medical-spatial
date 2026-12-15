import { spawn, type ChildProcess } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import {
  ApiErrorResponseSchema,
  HealthResponseSchema,
  HostLeaseSchema,
  type RegularGrid,
  RevisionRecordSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  ServiceDiscoveryRecordSchema,
  ServiceRecoverySummarySchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  CoreStoreError,
  assetDiskPath,
  defaultIsPidAlive,
  readWorkspaceDiscovery,
  readWorkspaceLock,
  sha256Bytes,
} from "@medical-spatial/core"
import { generateAnisotropicPhantomBuffer } from "@medical-spatial/spatial"
import { afterEach, describe, expect, it } from "vitest"
import { createServerRuntime } from "../src/app.js"
import {
  ensureWorkspaceService,
  startMultiWorkspaceService,
} from "../src/service-manager.js"

const SERVER_DIR = resolve(import.meta.dirname, "..")
const TSX_CLI_PATH = resolve(SERVER_DIR, "node_modules", "tsx", "dist", "cli.mjs")
const HOST_HELPER_PATH = resolve(
  import.meta.dirname,
  "helpers",
  "host-process.ts",
)

interface SpawnedHostHandle {
  child: ChildProcess
  firstLine: Promise<Record<string, unknown>>
  waitExit: () => Promise<number>
  stopGracefully: () => Promise<void>
  killHard: () => Promise<void>
}

function makePhantomVolume(seedShift = 0): {
  grid: RegularGrid
  bytes: Uint8Array
  base64: string
  sha256: string
} {
  const grid: RegularGrid = {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: "frame-ms09-phantom-01",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [9, 7, 5],
    voxelToWorld: [
      -0.8, 0, 0, -20.0,
      0, 1.2, 0, 10.0,
      0, 0, 2.0, -40.0,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "int16",
  }

  const { data } = generateAnisotropicPhantomBuffer(grid)
  const shifted = new Int16Array(data.length)
  for (let i = 0; i < data.length; i += 1) {
    shifted[i] = data[i] + seedShift
  }
  const bytes = new Uint8Array(
    shifted.buffer,
    shifted.byteOffset,
    shifted.byteLength,
  )
  return {
    grid,
    bytes,
    base64: Buffer.from(bytes).toString("base64"),
    sha256: sha256Bytes(bytes),
  }
}

function createDirectoryAlias(targetDir: string, aliasPath: string): void {
  const linkType = process.platform === "win32" ? "junction" : "dir"
  symlinkSync(targetDir, aliasPath, linkType)
}

function spawnHostProcess(config: Record<string, unknown>): SpawnedHostHandle {
  const child = spawn(process.execPath, [TSX_CLI_PATH, HOST_HELPER_PATH], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      MS_HOST_CONFIG: JSON.stringify(config),
    },
    stdio: ["pipe", "pipe", "pipe"],
  })

  let stderrBuf = ""
  child.stderr?.on("data", (chunk) => {
    stderrBuf += String(chunk)
  })

  const closePromise = new Promise<number>((res) => {
    child.once("close", (code) => res(code ?? -1))
  })

  let reportedPid: number | null = null
  const firstLine = new Promise<Record<string, unknown>>((resolveLine, rejectLine) => {
    let stdoutBuf = ""
    let resolved = false
    child.stdout?.on("data", (chunk) => {
      stdoutBuf += String(chunk)
      const nl = stdoutBuf.indexOf("\n")
      if (nl !== -1 && !resolved) {
        resolved = true
        const line = stdoutBuf.slice(0, nl).trim()
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>
          if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid)) {
            reportedPid = parsed.pid
          }
          resolveLine(parsed)
        } catch (err) {
          rejectLine(
            new Error(`Failed to parse child JSON line "${line}": ${String(err)}`),
          )
        }
      }
    })
    child.once("error", (err) => {
      if (!resolved) {
        resolved = true
        rejectLine(err)
      }
    })
    child.once("close", (code) => {
      if (!resolved) {
        resolved = true
        rejectLine(
          new Error(
            `Child exited (code=${code}) before outputting JSON. stderr=${stderrBuf}`,
          ),
        )
      }
    })
  })

  const killProcessPid = (pid: number | null | undefined): void => {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // already dead
    }
  }

  return {
    child,
    firstLine,
    waitExit: () => closePromise,
    stopGracefully: async () => {
      if (child.exitCode === null) {
        try {
          child.stdin?.end()
        } catch {
          // ignore
        }
        await Promise.race([
          closePromise,
          new Promise<void>((res) => setTimeout(res, 4000)),
        ])
        if (child.exitCode === null) {
          killProcessPid(reportedPid)
          child.kill("SIGKILL")
          await closePromise
        }
      }
      if (reportedPid && defaultIsPidAlive(reportedPid)) {
        killProcessPid(reportedPid)
        await waitForCondition(() => !defaultIsPidAlive(reportedPid!), 3000)
      }
    },
    killHard: async () => {
      // tsx spawns a grandchild Node process on Linux; kill BOTH reportedPid and wrapper child!
      killProcessPid(reportedPid)
      if (child.exitCode === null) {
        child.kill("SIGKILL")
        await closePromise
      }
      if (reportedPid) {
        await waitForCondition(() => !defaultIsPidAlive(reportedPid!), 3000)
      }
    },
  }
}

function rawLoopbackHttpRequest(params: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
}): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        path: params.path,
        method: params.method ?? "GET",
        headers: params.headers,
      },
      (res) => {
        let data = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => {
          data += chunk
        })
        res.on("end", () => {
          resolveReq({ status: res.statusCode ?? 0, body: data })
        })
      },
    )
    req.on("error", rejectReq)
    req.end()
  })
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition.")
    }
    await new Promise((res) => setTimeout(res, 30))
  }
}

describe("@medical-spatial/server MS-09 shared service lifecycle, recovery & auth isolation", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  function makeTempDir(prefix = "ms-svc-test-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    cleanups.push(() =>
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }),
    )
    return dir
  }

  it("exposes MS-09 schemas via GET /v1/schemas and rejects unauthenticated requests & spoofed Host headers", async () => {
    const runtime = createServerRuntime({ persistentWorker: false })
    cleanups.push(() => runtime.close())

    const schemasRes = await runtime.app.request("/v1/schemas")
    expect(schemasRes.status).toBe(200)
    const schemasBody = (await schemasRes.json()) as {
      ok: boolean
      data: { schemaVersion: number; schemas: Record<string, unknown> }
    }
    expect(schemasBody.ok).toBe(true)
    expect(schemasBody.data.schemaVersion).toBe(1)
    for (const key of [
      "ServiceDiscoveryRecord",
      "AuthPrincipal",
      "HostLease",
      "ServiceRecoverySummary",
    ]) {
      expect(schemasBody.data.schemas[key]).toMatchObject({ type: "object" })
    }

    // Spoofed non-loopback Host header is rejected even on /v1/health
    const spoofedRes = await runtime.app.request("/v1/health", {
      headers: { Host: "evil.example.com:44101" },
    })
    expect(spoofedRes.status).toBe(403)
    const spoofedErr = ApiErrorResponseSchema.parse(await spoofedRes.json())
    expect(spoofedErr.error.code).toBe("PERMISSION_DENIED")

    // Loopback URL alone NEVER grants access to workspace/host/admin routes -> 401 UNAUTHORIZED
    for (const [method, path] of [
      ["GET", "/v1/workspaces/ws-any"],
      ["GET", "/v1/workspaces/ws-any/events"],
      ["GET", "/v1/workspaces/ws-any/assets/asset-abc"],
      ["POST", "/v1/hosts/connect"],
      ["POST", "/v1/admin/shutdown"],
    ] as const) {
      const res = await runtime.app.request(path, { method })
      expect(res.status).toBe(401)
      const body = ApiErrorResponseSchema.parse(await res.json())
      expect(body.error.code).toBe("UNAUTHORIZED")
    }
  })

  it("launches 2 real concurrent host processes from different directory aliases with 1 writer, survives Host 1 exit, and releases lock on explicit shutdown", async () => {
    const parent = makeTempDir("ms-2host-")
    const realWsDir = join(parent, "Workspace-Shared")
    mkdirSync(realWsDir, { recursive: true })
    const aliasJunction = join(parent, "ws-junction-alias")
    createDirectoryAlias(realWsDir, aliasJunction)
    const aliasTraversal = join(aliasJunction, "..", basename(aliasJunction))

    const sharedCredentials = [
      {
        token: "cli-host-1-secret-token-ms09",
        principal: {
          actorId: "host-1-cli",
          principalKind: "cli" as const,
          allowedWorkspaces: ["ws-shared"],
          allowedProjects: ["proj-shared"],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.PROJECT_WRITE,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_WRITE,
            SERVICE_PERMISSIONS.ASSET_READ,
            SERVICE_PERMISSIONS.EVENTS_READ,
            SERVICE_PERMISSIONS.HOSTS_MANAGE,
          ],
        },
      },
      {
        token: "browser-host-2-session-ms09",
        principal: {
          actorId: "host-2-browser",
          principalKind: "browser" as const,
          origin: "http://127.0.0.1:43102",
          allowedWorkspaces: ["ws-shared"],
          allowedProjects: ["proj-shared"],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_WRITE,
            SERVICE_PERMISSIONS.ASSET_READ,
            SERVICE_PERMISSIONS.EVENTS_READ,
            SERVICE_PERMISSIONS.HOSTS_MANAGE,
          ],
        },
      },
      {
        token: "admin-shutdown-token-ms09",
        principal: {
          actorId: "ws-admin",
          principalKind: "cli" as const,
          allowedWorkspaces: ["ws-shared"],
          allowedProjects: ["proj-shared"],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
          ],
        },
      },
    ]

    // Spawn TWO independent processes concurrently from TWO different directory aliases!
    const procA = spawnHostProcess({
      workspaceDir: realWsDir,
      workspaceId: "ws-shared",
      hostName: "host-cli-alpha",
      mode: "host-managed",
      initialCredentials: sharedCredentials,
      holdIfOwner: true,
    })
    cleanups.push(() => procA.stopGracefully())

    const procB = spawnHostProcess({
      workspaceDir: aliasTraversal,
      workspaceId: "ws-shared",
      hostName: "host-browser-beta",
      mode: "host-managed",
      initialCredentials: sharedCredentials,
      holdIfOwner: true,
    })
    cleanups.push(() => procB.stopGracefully())

    const [resA, resB] = await Promise.all([procA.firstLine, procB.firstLine])
    expect(resA.ok).toBe(true)
    expect(resB.ok).toBe(true)

    const outcomes = [
      { proc: procA, res: resA },
      { proc: procB, res: resB },
    ]
    const owners = outcomes.filter((o) => o.res.role === "owner")
    const clients = outcomes.filter((o) => o.res.role === "client")

    // Strictly ONE process acquired the writer lock; the other connected to the exact same service!
    expect(owners).toHaveLength(1)
    expect(clients).toHaveLength(1)

    const owner = owners[0]
    const client = clients[0]
    const ownerDiscovery = ServiceDiscoveryRecordSchema.parse(owner.res.discovery)
    const clientDiscovery = ServiceDiscoveryRecordSchema.parse(client.res.discovery)
    expect(clientDiscovery.serviceId).toBe(ownerDiscovery.serviceId)
    expect(clientDiscovery.pid).toBe(ownerDiscovery.pid)
    expect(clientDiscovery.port).toBe(ownerDiscovery.port)
    expect(clientDiscovery.workspaceId).toBe("ws-shared")

    // Discovery file on disk must leak ZERO tokens and ZERO local paths
    const rawDiscovery = readFileSync(
      join(realWsDir, ".service", "discovery.json"),
      "utf8",
    )
    expect(containsLocalFilesystemPath(rawDiscovery)).toBe(false)
    expect(rawDiscovery).not.toContain("cli-host-1-secret-token")
    expect(rawDiscovery).not.toContain("browser-host-2-session")

    const baseUrl = String(owner.res.baseUrl)
    const host1Headers = {
      Authorization: "Bearer cli-host-1-secret-token-ms09",
      "Content-Type": "application/json",
    }
    const host2Headers = {
      "X-MS-Session": "browser-host-2-session-ms09",
      Origin: "http://127.0.0.1:43102",
      "Content-Type": "application/json",
    }

    // Both hosts connect independent leases to the single shared writer
    const lease1Res = await fetch(`${baseUrl}/v1/hosts/connect`, {
      method: "POST",
      headers: host1Headers,
      body: JSON.stringify({ hostName: "host-1", workspaceId: "ws-shared" }),
    })
    expect(lease1Res.status).toBe(200)
    const lease1 = HostLeaseSchema.parse(((await lease1Res.json()) as { data: unknown }).data)

    const lease2Res = await fetch(`${baseUrl}/v1/hosts/connect`, {
      method: "POST",
      headers: host2Headers,
      body: JSON.stringify({ hostName: "host-2", workspaceId: "ws-shared" }),
    })
    expect(lease2Res.status).toBe(200)
    const lease2 = HostLeaseSchema.parse(((await lease2Res.json()) as { data: unknown }).data)

    // Host 1 creates project and writes vol-shared@1
    const projRes = await fetch(`${baseUrl}/v1/workspaces/ws-shared/projects`, {
      method: "POST",
      headers: host1Headers,
      body: JSON.stringify({ projectId: "proj-shared", name: "Shared Study" }),
    })
    expect(projRes.status).toBe(201)

    const vol1 = makePhantomVolume(1)
    const put1Res = await fetch(
      `${baseUrl}/v1/workspaces/ws-shared/projects/proj-shared/volumes`,
      {
        method: "POST",
        headers: host1Headers,
        body: JSON.stringify({
          artifactId: "vol-shared",
          name: "Shared CT",
          idempotencyKey: "k-shared-1",
          grid: vol1.grid,
          dataBase64: vol1.base64,
          expectedSha256: vol1.sha256,
        }),
      },
    )
    expect(put1Res.status).toBe(201)
    const put1Body = (await put1Res.json()) as { data: { revision: unknown } }
    const rev1 = RevisionRecordSchema.parse(put1Body.data.revision)
    expect(rev1.revision).toBe(1)

    // Host 2 reads vol-shared@1 and its asset bytes over its independent browser session
    const h2Rev1Res = await fetch(
      `${baseUrl}/v1/workspaces/ws-shared/projects/proj-shared/artifacts/vol-shared/revisions/1`,
      { headers: host2Headers },
    )
    expect(h2Rev1Res.status).toBe(200)
    const h2AssetRes = await fetch(
      `${baseUrl}/v1/workspaces/ws-shared/assets/${rev1.assets[0].assetId}`,
      { headers: host2Headers },
    )
    expect(h2AssetRes.status).toBe(200)
    expect(sha256Bytes(new Uint8Array(await h2AssetRes.arrayBuffer()))).toBe(
      vol1.sha256,
    )

    // Host 1 disconnects -> service MUST stay alive because Host 2 is still connected (AC-3)!
    const disc1Res = await fetch(`${baseUrl}/v1/hosts/disconnect`, {
      method: "POST",
      headers: host1Headers,
      body: JSON.stringify({ leaseId: lease1.leaseId }),
    })
    expect(disc1Res.status).toBe(200)
    const disc1Body = (await disc1Res.json()) as {
      data: { remainingLeaseCount: number; serviceContinuing: boolean }
    }
    expect(disc1Body.data.remainingLeaseCount).toBe(1)
    expect(disc1Body.data.serviceContinuing).toBe(true)

    // Host 2 continues reading AND writing vol-shared@2 seamlessly!
    const vol2 = makePhantomVolume(2)
    const put2Res = await fetch(
      `${baseUrl}/v1/workspaces/ws-shared/projects/proj-shared/volumes`,
      {
        method: "POST",
        headers: host2Headers,
        body: JSON.stringify({
          artifactId: "vol-shared",
          name: "Shared CT Rev 2",
          idempotencyKey: "k-shared-2",
          parentRevision: 1,
          grid: vol2.grid,
          dataBase64: vol2.base64,
        }),
      },
    )
    expect(put2Res.status).toBe(201)
    const rev2 = RevisionRecordSchema.parse(
      ((await put2Res.json()) as { data: { revision: unknown } }).data.revision,
    )
    expect(rev2.revision).toBe(2)
    expect(rev2.provenance.actorId).toBe("host-2-browser")

    // Non-admin Host 2 CANNOT trigger explicit shutdown -> 403 PERMISSION_DENIED
    const deniedShutdownRes = await fetch(`${baseUrl}/v1/admin/shutdown`, {
      method: "POST",
      headers: host2Headers,
    })
    expect(deniedShutdownRes.status).toBe(403)
    expect(
      ApiErrorResponseSchema.parse(await deniedShutdownRes.json()).error.code,
    ).toBe("PERMISSION_DENIED")

    // Disconnect Host 2 lease, then explicit admin shutdown cleanly releases lock & discovery!
    await fetch(`${baseUrl}/v1/hosts/disconnect`, {
      method: "POST",
      headers: host2Headers,
      body: JSON.stringify({ leaseId: lease2.leaseId }),
    })

    const adminShutdownRes = await fetch(`${baseUrl}/v1/admin/shutdown`, {
      method: "POST",
      headers: { Authorization: "Bearer admin-shutdown-token-ms09" },
    })
    expect(adminShutdownRes.status).toBe(200)

    const ownerExitCode = await owner.proc.waitExit()
    expect(ownerExitCode).toBe(0)
    await waitForCondition(() => readWorkspaceLock(realWsDir) === null)
    expect(readWorkspaceDiscovery(realWsDir)).toBeNull()
  }, 30_000)

  it("recovers cleanly after writer SIGKILL by verifying prior receipts & assets before reopening writes, and blocks writes if assets are corrupted", async () => {
    const parent = makeTempDir("ms-crash-recover-")
    const wsDir = join(parent, "ws-crash")
    mkdirSync(wsDir, { recursive: true })

    const creds = [
      {
        token: "cli-recovery-actor-token-01",
        principal: {
          actorId: "actor-recover",
          principalKind: "cli" as const,
          allowedWorkspaces: ["ws-crash"],
          allowedProjects: ["proj-crash"],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.PROJECT_WRITE,
            SERVICE_PERMISSIONS.ARTIFACT_READ,
            SERVICE_PERMISSIONS.ARTIFACT_WRITE,
            SERVICE_PERMISSIONS.ASSET_READ,
            SERVICE_PERMISSIONS.EVENTS_READ,
          ],
        },
      },
    ]

    // 1. Spawn Writer 1 in a child process and commit vol-before-crash@1
    const writer1 = spawnHostProcess({
      workspaceDir: wsDir,
      workspaceId: "ws-crash",
      hostName: "host-writer-1",
      mode: "standalone",
      initialCredentials: creds,
      holdIfOwner: true,
    })
    cleanups.push(() => writer1.killHard())

    const w1Out = await writer1.firstLine
    expect(w1Out.ok).toBe(true)
    expect(w1Out.role).toBe("owner")
    const crashedPid = Number(w1Out.pid)
    const w1Discovery = ServiceDiscoveryRecordSchema.parse(w1Out.discovery)
    const baseUrl1 = String(w1Out.baseUrl)
    const headers = {
      Authorization: "Bearer cli-recovery-actor-token-01",
      "Content-Type": "application/json",
    }

    const pRes = await fetch(`${baseUrl1}/v1/workspaces/ws-crash/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: "proj-crash", name: "Crash Project" }),
    })
    expect(pRes.status).toBe(201)

    const vol = makePhantomVolume(42)
    const commitRes = await fetch(
      `${baseUrl1}/v1/workspaces/ws-crash/projects/proj-crash/volumes`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          artifactId: "vol-before-crash",
          name: "Pre-Crash Volume",
          idempotencyKey: "k-pre-crash-01",
          grid: vol.grid,
          dataBase64: vol.base64,
          expectedSha256: vol.sha256,
        }),
      },
    )
    expect(commitRes.status).toBe(201)
    const commitBody = (await commitRes.json()) as {
      data: { receipt: { operationId: string }; revision: { assets: Array<{ assetId: string; sha256: string }> } }
    }
    const originalOperationId = commitBody.data.receipt.operationId
    const committedSha256 = commitBody.data.revision.assets[0].sha256

    // 2. Hard kill Writer 1 (SIGKILL) -> leaves stale writer.lock & discovery.json on disk!
    await writer1.killHard()
    expect(readWorkspaceLock(wsDir)?.pid).toBe(crashedPid)
    expect(readWorkspaceDiscovery(wsDir)?.serviceId).toBe(w1Discovery.serviceId)

    // 3. New writer starts via ensureWorkspaceService -> reclaims stale lock & verifies old receipts + assets!
    const recovered = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-crash",
      hostName: "host-writer-2",
      mode: "standalone",
      initialCredentials: creds,
    })
    cleanups.push(() => recovered.stop())

    expect(recovered.role).toBe("owner")
    if (recovered.role !== "owner") throw new Error("Expected recovered owner")

    const summary = ServiceRecoverySummarySchema.parse(recovered.recoverySummary)
    expect(summary.status).toBe("ok")
    expect(summary.staleLockReclaimed).toBe(true)
    expect(summary.previousOwnerPid).toBe(crashedPid)
    expect(summary.previousServiceId).toBe(w1Discovery.serviceId)
    expect(summary.verifiedReceiptCount).toBe(1)
    expect(summary.verifiedAssetCount).toBe(1)
    expect(summary.missingAssetCount).toBe(0)
    expect(summary.corruptAssetCount).toBe(0)

    // Read back committed revision & idempotent retry returns exact original receipt (no duplicate!)
    const retryRes = await fetch(
      `${recovered.baseUrl}/v1/workspaces/ws-crash/projects/proj-crash/volumes`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          artifactId: "vol-before-crash",
          name: "Pre-Crash Volume",
          idempotencyKey: "k-pre-crash-01",
          grid: vol.grid,
          dataBase64: vol.base64,
          expectedSha256: vol.sha256,
        }),
      },
    )
    expect(retryRes.status).toBe(200)
    const retryBody = (await retryRes.json()) as {
      data: { replayed: boolean; receipt: { operationId: string } }
    }
    expect(retryBody.data.replayed).toBe(true)
    expect(retryBody.data.receipt.operationId).toBe(originalOperationId)

    await recovered.stop()

    // 4. Verify corruption gate: delete referenced physical asset -> startup MUST reject writes & release lock!
    const diskAsset = assetDiskPath(wsDir, committedSha256)
    expect(existsSync(diskAsset)).toBe(true)
    unlinkSync(diskAsset)

    let corruptErr: unknown
    try {
      await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-crash",
        hostName: "host-writer-3",
        mode: "standalone",
      })
    } catch (err) {
      corruptErr = err
    }
    expect(corruptErr).toBeInstanceOf(CoreStoreError)
    expect((corruptErr as CoreStoreError).code).toBe("CORRUPT_ASSET")
    expect(readWorkspaceLock(wsDir)).toBeNull()
  }, 25_000)

  it("diagnoses protocolVersion=99 mismatch (SERVICE_PROTOCOL_INCOMPATIBLE) and live unreachable lock (SERVICE_UNREACHABLE) without disturbing existing writer", async () => {
    const parent = makeTempDir("ms-diag-")

    // 1. Live service with incompatible protocolVersion: 99
    const wsProtoDir = join(parent, "ws-proto-99")
    mkdirSync(wsProtoDir, { recursive: true })

    const v99Server = await ensureWorkspaceService({
      workspaceDir: wsProtoDir,
      workspaceId: "ws-proto-99",
      hostName: "host-v99",
      mode: "standalone",
      protocolVersion: 99,
      expectedProtocolVersion: 99,
    })
    cleanups.push(() => v99Server.stop())
    expect(v99Server.role).toBe("owner")

    // Standard v1 client attempts to connect via ensureWorkspaceService -> SERVICE_PROTOCOL_INCOMPATIBLE
    let protoErr: unknown
    try {
      await ensureWorkspaceService({
        workspaceDir: wsProtoDir,
        hostName: "host-v1-client",
        protocolVersion: 1,
        expectedProtocolVersion: 1,
      })
    } catch (err) {
      protoErr = err
    }
    expect(protoErr).toBeInstanceOf(CoreStoreError)
    const protoApi = (protoErr as CoreStoreError).toApiError()
    expect(protoApi.code).toBe("SERVICE_PROTOCOL_INCOMPATIBLE")
    expect(protoApi.details?.existingProtocolVersion).toBe(99)
    expect(protoApi.details?.expectedProtocolVersion).toBe(1)
    expect(protoApi.suggestions?.length).toBeGreaterThan(0)
    expect(containsLocalFilesystemPath(JSON.stringify(protoApi))).toBe(false)

    // Existing v99 writer MUST still be untouched & healthy!
    const v99Health = HealthResponseSchema.parse(
      await (await fetch(`${v99Server.baseUrl}/v1/health`)).json(),
    )
    expect(v99Health.data.service.protocolVersion).toBe(99)
    expect(readWorkspaceLock(wsProtoDir)?.serviceId).toBe(
      v99Server.discovery.serviceId,
    )

    // 2. Live lock holder whose loopback port is unreachable -> SERVICE_UNREACHABLE (lock preserved!)
    const wsUnreachDir = join(parent, "ws-unreachable")
    mkdirSync(join(wsUnreachDir, ".service"), { recursive: true })

    // Spawn a real live sleeper process so defaultIsPidAlive(pid) === true
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
      stdio: "ignore",
    })
    cleanups.push(async () => {
      if (sleeper.exitCode === null) {
        sleeper.kill("SIGKILL")
      }
    })
    const livePid = sleeper.pid!
    const now = new Date().toISOString()

    // Point discovery at a closed loopback port (44105 is assigned to MS-09 and not listening)
    writeFileSync(
      join(wsUnreachDir, ".service", "writer.lock"),
      JSON.stringify({
        schemaVersion: 1,
        protocolVersion: 1,
        serviceId: "svc-hung-live",
        pid: livePid,
        mode: "standalone",
        host: "127.0.0.1",
        port: 44105,
        workspaceId: "ws-unreachable",
        state: "ready",
        startedAt: now,
        heartbeatAt: now,
      }),
      "utf8",
    )
    writeFileSync(
      join(wsUnreachDir, ".service", "discovery.json"),
      JSON.stringify({
        schemaVersion: 1,
        protocolVersion: 1,
        serviceId: "svc-hung-live",
        pid: livePid,
        host: "127.0.0.1",
        port: 44105,
        workspaceId: "ws-unreachable",
        mode: "standalone",
        startedAt: now,
        heartbeatAt: now,
      }),
      "utf8",
    )

    let unreachErr: unknown
    try {
      await ensureWorkspaceService({
        workspaceDir: wsUnreachDir,
        hostName: "host-probe-unreach",
        healthTimeoutMs: 500,
      })
    } catch (err) {
      unreachErr = err
    }
    expect(unreachErr).toBeInstanceOf(CoreStoreError)
    const unreachApi = (unreachErr as CoreStoreError).toApiError()
    expect(unreachApi.code).toBe("SERVICE_UNREACHABLE")
    expect(unreachApi.retryable).toBe(true)
    expect(unreachApi.suggestions?.length).toBeGreaterThan(0)
    expect(containsLocalFilesystemPath(JSON.stringify(unreachApi))).toBe(false)

    // Live PID's lock MUST NOT have been stolen or deleted!
    expect(readWorkspaceLock(wsUnreachDir)?.serviceId).toBe("svc-hung-live")
    expect(readWorkspaceLock(wsUnreachDir)?.pid).toBe(livePid)
  }, 20_000)

  it("enforces independent CLI/browser auth, Host/Origin validation, expiry/revocation, and strict cross-workspace & cross-project isolation including hot cache hits", async () => {
    const parent = makeTempDir("ms-iso-")
    const wsAlphaDir = join(parent, "ws-alpha")
    const wsBetaDir = join(parent, "ws-beta")
    mkdirSync(wsAlphaDir, { recursive: true })
    mkdirSync(wsBetaDir, { recursive: true })

    const service = await startMultiWorkspaceService({
      workspaces: [
        { workspaceDir: wsAlphaDir, workspaceId: "ws-alpha" },
        { workspaceDir: wsBetaDir, workspaceId: "ws-beta" },
      ],
      mode: "standalone",
    })
    cleanups.push(() => service.stop())

    // Health exposes both hosted workspaces without leaking tokens or paths
    const healthRes = await fetch(`${service.baseUrl}/v1/health`)
    const rawHealth = await healthRes.text()
    expect(containsLocalFilesystemPath(rawHealth)).toBe(false)
    const health = HealthResponseSchema.parse(JSON.parse(rawHealth))
    expect(health.data.service.workspaces).toEqual(["ws-alpha", "ws-beta"])

    // Issue independent principals with strict workspace & project scopes
    const cliAlpha = service.authManager.issueCredential({
      principal: {
        actorId: "actor-alpha-cli",
        principalKind: "cli",
        allowedWorkspaces: ["ws-alpha"],
        allowedProjects: ["proj-alpha"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
      },
    })

    const browserAlpha = service.authManager.issueCredential({
      principal: {
        actorId: "actor-alpha-browser",
        principalKind: "browser",
        origin: "http://127.0.0.1:43102",
        allowedWorkspaces: ["ws-alpha"],
        allowedProjects: ["proj-alpha"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ASSET_READ,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
      },
    })

    const cliOtherProject = service.authManager.issueCredential({
      principal: {
        actorId: "actor-other-proj",
        principalKind: "cli",
        allowedWorkspaces: ["ws-alpha"],
        allowedProjects: ["proj-other"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
      },
    })

    const cliBeta = service.authManager.issueCredential({
      principal: {
        actorId: "actor-beta-cli",
        principalKind: "cli",
        allowedWorkspaces: ["ws-beta"],
        allowedProjects: ["proj-beta"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
      },
    })

    const cliExpired = service.authManager.issueCredential({
      principal: {
        actorId: "actor-expired",
        principalKind: "cli",
        allowedWorkspaces: ["ws-alpha"],
        allowedProjects: ["proj-alpha"],
        permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
    })

    const cliRevocable = service.authManager.issueCredential({
      principal: {
        actorId: "actor-revocable",
        principalKind: "cli",
        allowedWorkspaces: ["ws-alpha"],
        allowedProjects: ["proj-alpha"],
        permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
      },
    })

    const hAlpha = {
      Authorization: `Bearer ${cliAlpha.token}`,
      "Content-Type": "application/json",
    }
    const hOther = {
      Authorization: `Bearer ${cliOtherProject.token}`,
      "Content-Type": "application/json",
    }
    const hBeta = {
      Authorization: `Bearer ${cliBeta.token}`,
      "Content-Type": "application/json",
    }

    // Seed ws-alpha (proj-alpha + proj-other) and ws-beta (proj-beta)
    // Both ws-alpha/proj-alpha and ws-beta/proj-beta contain EXACT SAME artifactId "vol-common"
    // with distinct payload bytes & SHA-256!
    expect(
      (
        await fetch(`${service.baseUrl}/v1/workspaces/ws-alpha/projects`, {
          method: "POST",
          headers: hAlpha,
          body: JSON.stringify({ projectId: "proj-alpha", name: "Alpha Project" }),
        })
      ).status,
    ).toBe(201)
    expect(
      (
        await fetch(`${service.baseUrl}/v1/workspaces/ws-alpha/projects`, {
          method: "POST",
          headers: hOther,
          body: JSON.stringify({ projectId: "proj-other", name: "Other Project" }),
        })
      ).status,
    ).toBe(201)
    expect(
      (
        await fetch(`${service.baseUrl}/v1/workspaces/ws-beta/projects`, {
          method: "POST",
          headers: hBeta,
          body: JSON.stringify({ projectId: "proj-beta", name: "Beta Project" }),
        })
      ).status,
    ).toBe(201)

    const volAlpha = makePhantomVolume(10)
    const volOther = makePhantomVolume(20)
    const volBeta = makePhantomVolume(30)
    expect(volAlpha.sha256).not.toBe(volBeta.sha256)
    expect(volAlpha.sha256).not.toBe(volOther.sha256)

    const putAlphaRes = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/projects/proj-alpha/volumes`,
      {
        method: "POST",
        headers: hAlpha,
        body: JSON.stringify({
          artifactId: "vol-common",
          name: "Common Volume in Alpha",
          idempotencyKey: "k-alpha-common",
          grid: volAlpha.grid,
          dataBase64: volAlpha.base64,
        }),
      },
    )
    expect(putAlphaRes.status).toBe(201)
    const revAlpha = RevisionRecordSchema.parse(
      ((await putAlphaRes.json()) as { data: { revision: unknown } }).data.revision,
    )

    const putOtherRes = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/projects/proj-other/volumes`,
      {
        method: "POST",
        headers: hOther,
        body: JSON.stringify({
          artifactId: "vol-secret-other",
          name: "Other Project Secret",
          idempotencyKey: "k-other-secret",
          grid: volOther.grid,
          dataBase64: volOther.base64,
        }),
      },
    )
    expect(putOtherRes.status).toBe(201)
    const revOther = RevisionRecordSchema.parse(
      ((await putOtherRes.json()) as { data: { revision: unknown } }).data.revision,
    )

    const putBetaRes = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-beta/projects/proj-beta/volumes`,
      {
        method: "POST",
        headers: hBeta,
        body: JSON.stringify({
          artifactId: "vol-common",
          name: "Common Volume in Beta",
          idempotencyKey: "k-beta-common",
          grid: volBeta.grid,
          dataBase64: volBeta.base64,
        }),
      },
    )
    expect(putBetaRes.status).toBe(201)
    const revBeta = RevisionRecordSchema.parse(
      ((await putBetaRes.json()) as { data: { revision: unknown } }).data.revision,
    )

    // 1. Warm the in-memory asset read cache for ALL THREE assets via their authorized principals!
    const alphaAssetId = revAlpha.assets[0].assetId
    const otherAssetId = revOther.assets[0].assetId
    const betaAssetId = revBeta.assets[0].assetId

    const aMiss = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${alphaAssetId}`,
      { headers: hAlpha },
    )
    expect(aMiss.status).toBe(200)
    expect(aMiss.headers.get("x-ms-cache")).toBe("MISS")
    expect(sha256Bytes(new Uint8Array(await aMiss.arrayBuffer()))).toBe(
      volAlpha.sha256,
    )

    const aHit = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${alphaAssetId}`,
      { headers: hAlpha },
    )
    expect(aHit.status).toBe(200)
    expect(aHit.headers.get("x-ms-cache")).toBe("HIT")

    const bMiss = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-beta/assets/${betaAssetId}`,
      { headers: hBeta },
    )
    expect(bMiss.status).toBe(200)
    expect(bMiss.headers.get("x-ms-cache")).toBe("MISS")
    expect(sha256Bytes(new Uint8Array(await bMiss.arrayBuffer()))).toBe(
      volBeta.sha256,
    )
    const bHit = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-beta/assets/${betaAssetId}`,
      { headers: hBeta },
    )
    expect(bHit.status).toBe(200)
    expect(bHit.headers.get("x-ms-cache")).toBe("HIT")

    const oMiss = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${otherAssetId}`,
      { headers: hOther },
    )
    expect(oMiss.status).toBe(200)
    expect(oMiss.headers.get("x-ms-cache")).toBe("MISS")
    const oHit = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${otherAssetId}`,
      { headers: hOther },
    )
    expect(oHit.status).toBe(200)
    expect(oHit.headers.get("x-ms-cache")).toBe("HIT")

    // 2. Strict Cross-Workspace & Cross-Project Isolation (INCLUDING hot cache hits!)
    // Principal A -> ws-beta vol-common metadata, hot cached beta asset, ws-beta events -> ALL 403!
    for (const url of [
      `${service.baseUrl}/v1/workspaces/ws-beta/projects/proj-beta/artifacts/vol-common/revisions/1`,
      `${service.baseUrl}/v1/workspaces/ws-beta/assets/${betaAssetId}`,
      `${service.baseUrl}/v1/workspaces/ws-beta/events`,
      // Cross-project within ws-alpha (proj-other metadata, hot cached asset, events) -> ALL 403!
      `${service.baseUrl}/v1/workspaces/ws-alpha/projects/proj-other/artifacts/vol-secret-other/revisions/1`,
      `${service.baseUrl}/v1/workspaces/ws-alpha/projects/proj-alpha/artifacts/vol-secret-other/revisions/1`,
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${otherAssetId}`,
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${otherAssetId}?projectId=proj-alpha`,
      `${service.baseUrl}/v1/workspaces/ws-alpha/events?projectId=proj-other`,
    ]) {
      const denied = await fetch(url, { headers: hAlpha })
      expect(denied.status).toBe(403)
      const rawText = await denied.text()
      expect(containsLocalFilesystemPath(rawText)).toBe(false)
      expect(ApiErrorResponseSchema.parse(JSON.parse(rawText)).error.code).toBe(
        "PERMISSION_DENIED",
      )
    }

    // Principal A reading workspace-wide events on ws-alpha sees ONLY proj-alpha events (ZERO proj-other leak!)
    const alphaEventsRes = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/events`,
      { headers: hAlpha },
    )
    expect(alphaEventsRes.status).toBe(200)
    const alphaEventsBody = (await alphaEventsRes.json()) as {
      data: { events: Array<{ projectId: string | null }> }
    }
    expect(alphaEventsBody.data.events.length).toBeGreaterThan(0)
    for (const evt of alphaEventsBody.data.events) {
      expect(evt.projectId).toBe("proj-alpha")
    }

    // Principal B -> ws-alpha vol-common metadata, hot cached alpha asset, events -> ALL 403!
    for (const url of [
      `${service.baseUrl}/v1/workspaces/ws-alpha/projects/proj-alpha/artifacts/vol-common/revisions/1`,
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${alphaAssetId}`,
      `${service.baseUrl}/v1/workspaces/ws-alpha/events`,
    ]) {
      const denied = await fetch(url, { headers: hBeta })
      expect(denied.status).toBe(403)
      expect(
        ApiErrorResponseSchema.parse(await denied.json()).error.code,
      ).toBe("PERMISSION_DENIED")
    }

    // 3. Browser Origin verification & CLI Origin rejection
    // Valid browser Origin -> 200 (and hits cache!)
    const browserOk = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${alphaAssetId}`,
      {
        headers: {
          "X-MS-Session": browserAlpha.token,
          Origin: "http://127.0.0.1:43102",
        },
      },
    )
    expect(browserOk.status).toBe(200)
    expect(browserOk.headers.get("x-ms-cache")).toBe("HIT")

    // Missing Origin on browser session -> 403
    const browserNoOrigin = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${alphaAssetId}`,
      { headers: { "X-MS-Session": browserAlpha.token } },
    )
    expect(browserNoOrigin.status).toBe(403)
    expect(
      ApiErrorResponseSchema.parse(await browserNoOrigin.json()).error.code,
    ).toBe("PERMISSION_DENIED")

    // Mismatched Origin on browser session -> 403
    const browserBadOrigin = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/assets/${alphaAssetId}`,
      {
        headers: {
          "X-MS-Session": browserAlpha.token,
          Origin: "http://evil.example.com",
        },
      },
    )
    expect(browserBadOrigin.status).toBe(403)

    // CLI Bearer token presented from a browser request (with Origin header) -> 403!
    const cliFromBrowser = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha/events`,
      {
        headers: {
          Authorization: `Bearer ${cliAlpha.token}`,
          Origin: "http://127.0.0.1:43102",
        },
      },
    )
    expect(cliFromBrowser.status).toBe(403)
    expect(
      ApiErrorResponseSchema.parse(await cliFromBrowser.json()).error.code,
    ).toBe("PERMISSION_DENIED")

    // 4. Real TCP Spoofed Host header -> 403 PERMISSION_DENIED
    const rawSpoof = await rawLoopbackHttpRequest({
      port: service.port,
      path: "/v1/workspaces/ws-alpha",
      headers: {
        Host: "attacker.local.test:44101",
        Authorization: `Bearer ${cliAlpha.token}`,
      },
    })
    expect(rawSpoof.status).toBe(403)
    expect(
      ApiErrorResponseSchema.parse(JSON.parse(rawSpoof.body)).error.code,
    ).toBe("PERMISSION_DENIED")

    // 5. Expired & revoked tokens -> 401 UNAUTHORIZED
    const expiredRes = await fetch(`${service.baseUrl}/v1/workspaces/ws-alpha`, {
      headers: { Authorization: `Bearer ${cliExpired.token}` },
    })
    expect(expiredRes.status).toBe(401)
    expect(
      ApiErrorResponseSchema.parse(await expiredRes.json()).error.code,
    ).toBe("UNAUTHORIZED")

    const beforeRevoke = await fetch(
      `${service.baseUrl}/v1/workspaces/ws-alpha`,
      { headers: { Authorization: `Bearer ${cliRevocable.token}` } },
    )
    expect(beforeRevoke.status).toBe(200)

    expect(service.authManager.revokeToken(cliRevocable.token)).toBe(true)
    const afterRevoke = await fetch(`${service.baseUrl}/v1/workspaces/ws-alpha`, {
      headers: { Authorization: `Bearer ${cliRevocable.token}` },
    })
    expect(afterRevoke.status).toBe(401)
    expect(
      ApiErrorResponseSchema.parse(await afterRevoke.json()).error.code,
    ).toBe("UNAUTHORIZED")

    // 6. Cross-workspace disconnectHost & admin/shutdown authorization, plus GET /v1/hosts permission check
    const adminAlphaOnly = service.authManager.issueCredential({
      principal: {
        actorId: "admin-alpha-only",
        principalKind: "cli",
        allowedWorkspaces: ["ws-alpha"],
        allowedProjects: ["proj-alpha"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
          SERVICE_PERMISSIONS.HOSTS_MANAGE,
        ],
      },
    })
    const adminBetaOnly = service.authManager.issueCredential({
      principal: {
        actorId: "admin-beta-only",
        principalKind: "cli",
        allowedWorkspaces: ["ws-beta"],
        allowedProjects: ["proj-beta"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
          SERVICE_PERMISSIONS.HOSTS_MANAGE,
        ],
      },
    })
    const zeroPermPrincipal = service.authManager.issueCredential({
      principal: {
        actorId: "actor-zero-perms",
        principalKind: "cli",
        allowedWorkspaces: ["ws-alpha"],
        allowedProjects: ["proj-alpha"],
        permissions: [],
      },
    })

    // Zero-permission principal MUST receive 403 PERMISSION_DENIED on GET /v1/hosts
    const zeroPermHostsRes = await fetch(`${service.baseUrl}/v1/hosts`, {
      headers: { Authorization: `Bearer ${zeroPermPrincipal.token}` },
    })
    expect(zeroPermHostsRes.status).toBe(403)
    expect(
      ApiErrorResponseSchema.parse(await zeroPermHostsRes.json()).error.code,
    ).toBe("PERMISSION_DENIED")

    // Connect a host lease on ws-alpha
    const alphaLeaseRes = await fetch(`${service.baseUrl}/v1/hosts/connect`, {
      method: "POST",
      headers: hAlpha,
      body: JSON.stringify({ hostName: "alpha-host", workspaceId: "ws-alpha" }),
    })
    expect(alphaLeaseRes.status).toBe(200)
    const alphaLease = HostLeaseSchema.parse(
      ((await alphaLeaseRes.json()) as { data: unknown }).data,
    )

    // Cross-workspace admin (authorized ONLY for ws-beta) MUST NOT disconnect ws-alpha's lease -> 403!
    const crossAdminDisc = await fetch(`${service.baseUrl}/v1/hosts/disconnect`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminBetaOnly.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ leaseId: alphaLease.leaseId }),
    })
    expect(crossAdminDisc.status).toBe(403)
    expect(
      ApiErrorResponseSchema.parse(await crossAdminDisc.json()).error.code,
    ).toBe("PERMISSION_DENIED")
    expect(service.workspaceRegistry.getActiveLeaseCount()).toBe(1)

    // Single-workspace admin (ws-alpha ONLY) MUST NOT shut down a shared service hosting ws-alpha + ws-beta -> 403!
    const singleWsAdminShutdown = await fetch(
      `${service.baseUrl}/v1/admin/shutdown`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${adminAlphaOnly.token}` },
      },
    )
    expect(singleWsAdminShutdown.status).toBe(403)
    expect(
      ApiErrorResponseSchema.parse(await singleWsAdminShutdown.json()).error.code,
    ).toBe("PERMISSION_DENIED")

    // Full multi-workspace admin (authorized for BOTH ws-alpha & ws-beta) CAN shut down cleanly
    const fullAdmin = service.authManager.issueCredential({
      principal: {
        actorId: "admin-all-ws",
        principalKind: "cli",
        allowedWorkspaces: ["ws-alpha", "ws-beta"],
        allowedProjects: ["proj-alpha", "proj-beta"],
        permissions: [SERVICE_PERMISSIONS.WORKSPACE_ADMIN],
      },
    })
    const fullAdminShutdown = await fetch(
      `${service.baseUrl}/v1/admin/shutdown`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${fullAdmin.token}` },
      },
    )
    expect(fullAdminShutdown.status).toBe(200)

    await waitForCondition(
      () =>
        readWorkspaceLock(wsAlphaDir) === null &&
        readWorkspaceLock(wsBetaDir) === null,
    )
    await service.stop()
    expect(readWorkspaceLock(wsAlphaDir)).toBeNull()
    expect(readWorkspaceLock(wsBetaDir)).toBeNull()
  }, 20_000)

  it("rejects non-loopback bind hosts and respects in-flight jobs before host-managed idle shutdown", async () => {
    const parent = makeTempDir("ms-bind-idle-")
    const wsDir = join(parent, "ws-idle")
    mkdirSync(wsDir, { recursive: true })

    // Non-loopback bind host is strictly rejected
    await expect(
      ensureWorkspaceService({
        workspaceDir: wsDir,
        hostName: "host-non-loopback",
        host: "0.0.0.0" as unknown as "127.0.0.1",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    let shutdownCompleted = false
    const owned = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-idle",
      hostName: "host-idle-1",
      mode: "host-managed",
      autoShutdownWhenIdle: true,
      initialCredentials: [
        {
          token: "cli-idle-host-token-01",
          principal: {
            actorId: "actor-idle",
            principalKind: "cli",
            allowedWorkspaces: ["ws-idle"],
            allowedProjects: ["proj-idle"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.HOSTS_MANAGE,
            ],
          },
        },
      ],
      onShutdown: () => {
        shutdownCompleted = true
      },
    })
    cleanups.push(() => owned.stop())
    expect(owned.role).toBe("owner")
    if (owned.role !== "owner") throw new Error("Expected owner")

    const headers = {
      Authorization: "Bearer cli-idle-host-token-01",
      "Content-Type": "application/json",
    }

    // Connect lease 1 while an in-flight job is active -> disconnecting MUST keep service alive!
    owned.workspaceRegistry.setInFlightJobCount(1)
    const leaseRes = await fetch(`${owned.baseUrl}/v1/hosts/connect`, {
      method: "POST",
      headers,
      body: JSON.stringify({ hostName: "host-idle-1", workspaceId: "ws-idle" }),
    })
    const lease = HostLeaseSchema.parse(
      ((await leaseRes.json()) as { data: unknown }).data,
    )

    const discWithJob = await fetch(`${owned.baseUrl}/v1/hosts/disconnect`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: lease.leaseId }),
    })
    const discWithJobBody = (await discWithJob.json()) as {
      data: { serviceContinuing: boolean; inFlightJobCount: number }
    }
    expect(discWithJobBody.data.inFlightJobCount).toBe(1)
    expect(discWithJobBody.data.serviceContinuing).toBe(true)
    expect(shutdownCompleted).toBe(false)

    // Once in-flight job finishes and a subsequent lease disconnects with 0 remaining -> auto-shuts down & releases lock!
    owned.workspaceRegistry.setInFlightJobCount(0)
    const lease2Res = await fetch(`${owned.baseUrl}/v1/hosts/connect`, {
      method: "POST",
      headers,
      body: JSON.stringify({ hostName: "host-idle-2", workspaceId: "ws-idle" }),
    })
    const lease2 = HostLeaseSchema.parse(
      ((await lease2Res.json()) as { data: unknown }).data,
    )
    const discIdle = await fetch(`${owned.baseUrl}/v1/hosts/disconnect`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: lease2.leaseId }),
    })
    const discIdleBody = (await discIdle.json()) as {
      data: { serviceContinuing: boolean; remainingLeaseCount: number }
    }
    expect(discIdleBody.data.remainingLeaseCount).toBe(0)
    expect(discIdleBody.data.serviceContinuing).toBe(false)

    await waitForCondition(() => shutdownCompleted && readWorkspaceLock(wsDir) === null)
    expect(readWorkspaceDiscovery(wsDir)).toBeNull()
  })
})
