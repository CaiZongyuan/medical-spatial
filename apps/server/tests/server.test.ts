import { execFile } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { serve } from "@hono/node-server"
import {
  ApiErrorResponseSchema,
  HealthResponseSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import { createServerRuntime, type ServerRuntime } from "../src/app.js"

const execFileAsync = promisify(execFile)

async function startLiveServer(runtime: ServerRuntime): Promise<{
  baseUrl: string
  stop: () => Promise<void>
}> {
  return new Promise((resolveStart) => {
    const server = serve(
      {
        fetch: runtime.app.fetch,
        hostname: "127.0.0.1",
        port: 0,
      },
      (info) => {
        resolveStart({
          baseUrl: `http://127.0.0.1:${info.port}`,
          stop: async () => {
            await new Promise<void>((res) => server.close(() => res()))
            await runtime.close()
          },
        })
      },
    )
  })
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now()
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      if (predicate()) {
        resolveWait()
        return
      }
      if (Date.now() - start > timeoutMs) {
        rejectWait(new Error("Timed out waiting for condition"))
        return
      }
      setTimeout(tick, 25)
    }
    tick()
  })
}

describe("@medical-spatial/server public HTTP & worker lifecycle", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it("serves GET /v1/health over real HTTP without browser, Pi, or model config, and survives worker stop + independent recovery", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ms-server-test-"))
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }))

    const runtime = createServerRuntime({
      persistentWorker: true,
      sqlitePath: join(tempDir, "core.sqlite"),
      workerOptions: { logger: () => {} },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    // 1. Initial healthy probe
    const res1 = await fetch(`${live.baseUrl}/v1/health`)
    expect(res1.status).toBe(200)
    const raw1 = await res1.text()
    expect(containsLocalFilesystemPath(raw1)).toBe(false)

    const parsed1 = HealthResponseSchema.parse(JSON.parse(raw1))
    expect(parsed1.ok).toBe(true)
    expect(parsed1.operationId).toBe("system.health")
    expect(parsed1.data.status).toBe("ok")
    expect(parsed1.data.sqlite.driver).toBe("node:sqlite")
    expect(parsed1.data.sqlite.status).toBe("ok")
    expect(parsed1.data.sqlite.journalMode).toBe("wal")
    expect(parsed1.data.sqlite.foreignKeysEnabled).toBe(true)
    expect(parsed1.data.worker.status).toBe("ok")
    expect(parsed1.data.worker.protocolVersion).toBe(1)
    expect(parsed1.data.worker.libraries?.SimpleITK).toBeTruthy()
    expect(parsed1.data.worker.libraries?.vtk).toBeTruthy()

    const originalPid = runtime.workerManager.getWorkerPid()
    expect(originalPid).toBeTypeOf("number")

    // 2. Stop/kill the running Python worker externally while server stays running
    process.kill(originalPid!)
    await waitForCondition(() => runtime.workerManager.getWorkerPid() === null)

    const resDegraded = await fetch(`${live.baseUrl}/v1/health`)
    expect(resDegraded.status).toBe(200)
    const rawDegraded = await resDegraded.text()
    expect(containsLocalFilesystemPath(rawDegraded)).toBe(false)

    const parsedDegraded = HealthResponseSchema.parse(JSON.parse(rawDegraded))
    expect(parsedDegraded.data.status).toBe("degraded")
    expect(parsedDegraded.data.sqlite.status).toBe("ok")
    expect(parsedDegraded.data.worker.status).toBe("degraded")
    expect(parsedDegraded.data.worker.degradedReason?.code).toBe("WORKER_CRASHED")

    // 3. Independently recover worker without restarting Core server
    const resRecover = await fetch(`${live.baseUrl}/v1/worker/recover`, {
      method: "POST",
    })
    expect(resRecover.status).toBe(200)
    const parsedRecover = HealthResponseSchema.parse(await resRecover.json())
    expect(parsedRecover.data.status).toBe("ok")
    expect(parsedRecover.data.worker.status).toBe("ok")

    const recoveredPid = runtime.workerManager.getWorkerPid()
    expect(recoveredPid).toBeTypeOf("number")
    expect(recoveredPid).not.toBe(originalPid)

    // 4. Subsequent GET /v1/health confirms healthy state
    const resAfter = await fetch(`${live.baseUrl}/v1/health`)
    const parsedAfter = HealthResponseSchema.parse(await resAfter.json())
    expect(parsedAfter.data.status).toBe("ok")
  })

  it("reports WORKER_UNAVAILABLE when worker command is missing without leaking local paths", async () => {
    const runtime = createServerRuntime({
      persistentWorker: true,
      workerOptions: {
        commandSpec: {
          command: "nonexistent-medical-spatial-worker-binary-xyz",
          args: [],
        },
        logger: () => {},
      },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    const res = await fetch(`${live.baseUrl}/v1/health`)
    expect(res.status).toBe(200)
    const raw = await res.text()
    expect(containsLocalFilesystemPath(raw)).toBe(false)

    const parsed = HealthResponseSchema.parse(JSON.parse(raw))
    expect(parsed.data.status).toBe("degraded")
    expect(parsed.data.worker.status).toBe("degraded")
    expect(parsed.data.worker.protocolVersion).toBeNull()
    expect(parsed.data.worker.degradedReason?.code).toBe("WORKER_UNAVAILABLE")
  })

  it("reports WORKER_PROTOCOL_MISMATCH when worker returns an incompatible protocolVersion", async () => {
    const runtime = createServerRuntime({
      persistentWorker: true,
      workerOptions: {
        envOverrides: { MS_WORKER_PROTOCOL_OVERRIDE: "99" },
        logger: () => {},
      },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    const res = await fetch(`${live.baseUrl}/v1/health`)
    expect(res.status).toBe(200)
    const raw = await res.text()
    expect(containsLocalFilesystemPath(raw)).toBe(false)

    const parsed = HealthResponseSchema.parse(JSON.parse(raw))
    expect(parsed.data.status).toBe("degraded")
    expect(parsed.data.worker.status).toBe("degraded")
    expect(parsed.data.worker.protocolVersion).toBe(99)
    expect(parsed.data.worker.expectedProtocolVersion).toBe(1)
    expect(parsed.data.worker.degradedReason?.code).toBe(
      "WORKER_PROTOCOL_MISMATCH",
    )
  })

  it("returns structured ApiErrorResponse for unknown routes and exposes versioned JSON schemas on GET /v1/schemas", async () => {
    const runtime = createServerRuntime({
      persistentWorker: false,
      workerOptions: { logger: () => {} },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    const res = await fetch(`${live.baseUrl}/v1/does-not-exist`)
    expect(res.status).toBe(404)
    const errBody = ApiErrorResponseSchema.parse(await res.json())
    expect(errBody.error.code).toBe("RESOURCE_NOT_FOUND")

    const schemasRes = await fetch(`${live.baseUrl}/v1/schemas`)
    expect(schemasRes.status).toBe(200)
    const schemasBody = (await schemasRes.json()) as {
      ok: boolean
      operationId: string
      data: { schemaVersion: number; schemas: Record<string, unknown> }
    }
    expect(schemasBody.ok).toBe(true)
    expect(schemasBody.operationId).toBe("system.schemas")
    expect(schemasBody.data.schemaVersion).toBe(1)
    expect(schemasBody.data.schemas.MaskChunkIndexEntry).toMatchObject({ type: "object" })
    expect(schemasBody.data.schemas.MaskCheckpointManifest).toMatchObject({ type: "object" })
    expect(schemasBody.data.schemas.StorageBenchmarkReport).toMatchObject({ type: "object" })
  })

  it("matches live HTTP GET /v1/health semantics with @hono/cli request output", async () => {
    const runtime = createServerRuntime({
      persistentWorker: true,
      workerOptions: { logger: () => {} },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    const httpRes = await fetch(`${live.baseUrl}/v1/health`)
    const httpBody = HealthResponseSchema.parse(await httpRes.json())

    const serverDir = resolve(import.meta.dirname, "..")
    const honoCliJs = resolve(
      serverDir,
      "node_modules",
      "@hono",
      "cli",
      "dist",
      "cli.js",
    )
    const { stdout } = await execFileAsync(
      process.execPath,
      [honoCliJs, "request", "/v1/health", "src/app.ts"],
      { cwd: serverDir, timeout: 20_000 },
    )

    const cliEnvelope = JSON.parse(stdout.trim()) as {
      ok: boolean
      data: { status: number; body: unknown }
    }
    expect(cliEnvelope.ok).toBe(true)
    expect(cliEnvelope.data.status).toBe(200)

    const cliBody = HealthResponseSchema.parse(cliEnvelope.data.body)
    expect(containsLocalFilesystemPath(stdout)).toBe(false)

    // Compare everything except ephemeral checkedAt timestamp and process-local worker PID
    const normalize = (r: typeof httpBody) => ({
      ...r,
      data: {
        ...r.data,
        checkedAt: "<normalized>",
        ...(r.data.scheduler
          ? {
              scheduler: {
                ...r.data.scheduler,
                interactiveWorkerPid: null,
              },
            }
          : {}),
      },
    })
    expect(normalize(cliBody)).toEqual(normalize(httpBody))
  }, 30_000)

  it("coalesces concurrent health/recover calls and leaks zero worker processes after close", async () => {
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    const spawnedPids: number[] = []
    const runtime = createServerRuntime({
      persistentWorker: true,
      workerOptions: {
        logger: () => {},
        onWorkerSpawn: (pid) => spawnedPids.push(pid),
      },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    // 1. Fire 5 concurrent GET /v1/health on a fresh runtime -> must spawn exactly 1 worker
    const healthResponses = await Promise.all(
      Array.from({ length: 5 }, () => fetch(`${live.baseUrl}/v1/health`)),
    )
    for (const res of healthResponses) {
      expect(res.status).toBe(200)
      const parsed = HealthResponseSchema.parse(await res.json())
      expect(parsed.data.status).toBe("ok")
    }
    expect(spawnedPids).toHaveLength(1)
    const firstPid = spawnedPids[0]

    // 2. Fire 3 concurrent POST /v1/worker/recover -> must coalesce to 1 replacement worker
    const recoverResponses = await Promise.all(
      Array.from({ length: 3 }, () =>
        fetch(`${live.baseUrl}/v1/worker/recover`, { method: "POST" }),
      ),
    )
    for (const res of recoverResponses) {
      expect(res.status).toBe(200)
      const parsed = HealthResponseSchema.parse(await res.json())
      expect(parsed.data.status).toBe("ok")
    }
    expect(spawnedPids).toHaveLength(2)
    expect(spawnedPids[1]).not.toBe(firstPid)
    expect(isPidAlive(firstPid)).toBe(false)

    // 3. Stop server & close runtime -> ZERO spawned PIDs may remain alive
    await live.stop()
    for (const pid of spawnedPids) {
      expect(isPidAlive(pid)).toBe(false)
    }

    // 4. Also verify persistent: false concurrent probes isolate & clean up every child
    const oneShotPids: number[] = []
    const oneShotRuntime = createServerRuntime({
      persistentWorker: false,
      workerOptions: {
        logger: () => {},
        onWorkerSpawn: (pid) => oneShotPids.push(pid),
      },
    })
    const oneShotLive = await startLiveServer(oneShotRuntime)
    cleanups.push(() => oneShotLive.stop())

    const oneShotResponses = await Promise.all(
      Array.from({ length: 3 }, () => fetch(`${oneShotLive.baseUrl}/v1/health`)),
    )
    for (const res of oneShotResponses) {
      expect(res.status).toBe(200)
      const parsed = HealthResponseSchema.parse(await res.json())
      expect(parsed.data.status).toBe("ok")
    }
    await oneShotLive.stop()
    expect(oneShotPids.length).toBeGreaterThanOrEqual(1)
    for (const pid of oneShotPids) {
      expect(isPidAlive(pid)).toBe(false)
    }
  }, 30_000)

  it("exposes versioned MS-08 store contracts via GET /v1/schemas", async () => {
    const runtime = createServerRuntime({ persistentWorker: false })
    const res = await runtime.app.request("/v1/schemas")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      data: { schemaVersion: number; schemas: Record<string, unknown> }
    }
    expect(body.ok).toBe(true)
    expect(body.data.schemaVersion).toBe(1)
    for (const key of [
      "ProjectRecord",
      "ArtifactRecord",
      "RevisionRecord",
      "VolumePayload",
      "Provenance",
      "OperationReceipt",
      "WorkspaceEvent",
      "WorkspaceInfo",
      "StoreGcReport",
      "StoreVerifyReport",
    ]) {
      expect(body.data.schemas[key]).toBeDefined()
    }
    await runtime.close()
  })
})
