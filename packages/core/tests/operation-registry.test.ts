import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  OperationRegistry,
  type ProbeComputeWorkerAdapter,
  WorkspaceStore,
  registerBuiltinProbeOperations,
} from "../src/index.js"

function makePrincipal(overrides?: Partial<AuthPrincipal>): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: "researcher-1",
    principalKind: "cli",
    allowedWorkspaces: ["ws-reg-01"],
    allowedProjects: ["proj-01"],
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.EVENTS_READ,
    ],
    ...overrides,
  }
}

function makeFakeWorkerAdapter(options?: {
  onCall?: () => Promise<void> | void
}): {
  adapter: ProbeComputeWorkerAdapter
  getCallCount: () => number
} {
  let calls = 0
  return {
    getCallCount: () => calls,
    adapter: {
      async executeProbeCompute(request, opts) {
        calls += 1
        opts?.onProgress?.({
          schemaVersion: 1,
          id: `req-${calls}`,
          type: "progress",
          progress: 0,
          phase: "initializing",
        })
        await options?.onCall?.()
        opts?.onProgress?.({
          schemaVersion: 1,
          id: `req-${calls}`,
          type: "progress",
          progress: 50,
          phase: "computing",
        })
        if (request.simulateFailure) {
          return {
            ok: false,
            error: {
              code: "WORKER_FAILED",
              message: "Simulated worker failure.",
              retryable: false,
            },
          }
        }
        const bytes = Buffer.alloc(request.byteCount, 0x42)
        bytes.write(request.seed.slice(0, Math.min(request.seed.length, request.byteCount)), 0, "utf8")
        const sha256 = createHash("sha256").update(bytes).digest("hex")
        const stagedFileName = `probe-${sha256.slice(0, 12)}.bin`
        writeFileSync(join(request.outputDir, stagedFileName), bytes)
        opts?.onProgress?.({
          schemaVersion: 1,
          id: `req-${calls}`,
          type: "progress",
          progress: 100,
          phase: "staged",
        })
        return {
          ok: true,
          data: {
            stagedFileName,
            byteLength: bytes.byteLength,
            sha256,
            checksumHex: "1234abcd",
            stepsCompleted: 3,
          },
        }
      },
    },
  }
}

describe("@medical-spatial/core OperationRegistry & Job Lifecycle (MS-10)", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  function setupHarness(workerOpts?: { onCall?: () => Promise<void> | void }) {
    const dir = mkdtempSync(join(tmpdir(), "ms-op-reg-"))
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-reg-01",
    })
    store.createProject({ projectId: "proj-01", name: "Liver Study" })
    const worker = makeFakeWorkerAdapter(workerOpts)
    const registry = new OperationRegistry({
      resolveStore: (wsId) => {
        if (wsId !== store.workspaceId) {
          throw new CoreStoreError("RESOURCE_NOT_FOUND", `Workspace "${wsId}" not found.`)
        }
        return store
      },
      listWorkspaceIds: () => [store.workspaceId],
    })
    registerBuiltinProbeOperations(registry, { workerAdapter: worker.adapter })

    cleanups.push(async () => {
      await registry.close()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    })

    return { dir, store, registry, worker }
  }

  it("derives JSON Schemas and structured help directly from registered Zod schemas and executes probe.syncRead", async () => {
    const { registry } = setupHarness()

    const descriptors = registry.listDescriptors()
    expect(descriptors.map((d) => d.id)).toEqual([
      "probe.asyncCompute",
      "probe.syncRead",
    ])

    const syncDesc = registry.getDescriptor("probe.syncRead")!
    expect(syncDesc.mode).toBe("sync")
    expect(syncDesc.effect).toBe("read")
    expect(syncDesc.permissions).toEqual(["workspace.read"])
    expect(syncDesc.inputJsonSchema).toMatchObject({ type: "object" })
    expect(syncDesc.outputJsonSchema).toMatchObject({ type: "object" })

    const help = registry.describeHelp("probe.asyncCompute")!
    expect(help.idempotencyRequired).toBe(true)
    expect(help.parameters.map((p) => p.name)).toContain("seed")
    expect(help.parameters.find((p) => p.name === "seed")?.required).toBe(true)

    const result = await registry.execute({
      operationId: "probe.syncRead",
      principal: makePrincipal(),
      workspaceId: "ws-reg-01",
      projectId: "proj-01",
      input: { echo: "core-probe-ok", includeProjects: true },
    })

    expect(result.kind).toBe("sync")
    expect(result.httpStatus).toBe(200)
    expect(result.response.ok).toBe(true)
    expect(result.response.operationId).toBe("probe.syncRead")
    if (result.kind === "sync") {
      expect(result.response.data).toMatchObject({
        workspaceId: "ws-reg-01",
        projectId: "proj-01",
        echo: "core-probe-ok",
        projects: ["proj-01"],
      })
    }
    expect(containsLocalFilesystemPath(JSON.stringify(result.response))).toBe(false)
  })

  it("enforces exact D03 idempotency ordering: permission-first, concurrent single execution, conflict, and stale-revision replay", async () => {
    let releaseWorker!: () => void
    const workerGate = new Promise<void>((res) => {
      releaseWorker = res
    })
    const { registry, store, worker } = setupHarness({
      onCall: () => workerGate,
    })

    const principal = makePrincipal()
    const payload = {
      seed: "concurrent-seed-1",
      byteCount: 128,
      artifactId: "art-probe-01",
    }

    // 1. Fire 5 concurrent identical first submissions -> strictly ONE job & ONE worker call!
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () =>
        registry.execute({
          operationId: "probe.asyncCompute",
          principal,
          workspaceId: "ws-reg-01",
          projectId: "proj-01",
          idempotencyKey: "k-race-01",
          expectedLatestRevision: 0,
          input: payload,
        }),
      ),
    )

    const jobIds = new Set(
      concurrent.map((r) => (r.kind === "job" ? r.response.jobId : "")),
    )
    expect(jobIds.size).toBe(1)
    const [jobId] = [...jobIds]
    const replayedFlags = concurrent.map((r) =>
      r.kind === "job" ? r.response.replayed : false,
    )
    expect(replayedFlags.filter((f) => f === false)).toHaveLength(1)
    expect(replayedFlags.filter((f) => f === true)).toHaveLength(4)

    releaseWorker()
    await registry.waitForAllJobs()

    expect(worker.getCallCount()).toBe(1)
    const finished = registry.getJob({ principal, jobId, workspaceId: "ws-reg-01" })
    expect(finished.status).toBe("succeeded")
    expect(finished.result).toMatchObject({
      artifactRef: { id: "art-probe-01", revision: 1 },
      byteLength: 128,
    })
    expect(store.getArtifactLatestRevision("art-probe-01")).toBe(1)

    // 2. Legitimate retry with SAME key + SAME input + stale expectedLatestRevision: 0 -> MUST replay BEFORE rejecting version!
    const replayAfterMove = await registry.execute({
      operationId: "probe.asyncCompute",
      principal,
      workspaceId: "ws-reg-01",
      projectId: "proj-01",
      idempotencyKey: "k-race-01",
      expectedLatestRevision: 0,
      input: payload,
    })
    expect(replayAfterMove.kind).toBe("job")
    if (replayAfterMove.kind === "job") {
      expect(replayAfterMove.response.jobId).toBe(jobId)
      expect(replayAfterMove.response.replayed).toBe(true)
      expect(replayAfterMove.response.status).toBe("succeeded")
    }
    expect(worker.getCallCount()).toBe(1)

    // 3. New idempotency key with stale expectedLatestRevision: 0 -> MUST fail with REVISION_CONFLICT!
    await expect(
      registry.execute({
        operationId: "probe.asyncCompute",
        principal,
        workspaceId: "ws-reg-01",
        projectId: "proj-01",
        idempotencyKey: "k-new-stale",
        expectedLatestRevision: 0,
        input: payload,
      }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" })

    // 4. Same idempotency key + DIFFERENT input -> MUST fail with IDEMPOTENCY_CONFLICT!
    await expect(
      registry.execute({
        operationId: "probe.asyncCompute",
        principal,
        workspaceId: "ws-reg-01",
        projectId: "proj-01",
        idempotencyKey: "k-race-01",
        input: { ...payload, seed: "mutated-seed" },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    // 5. Permission removed + same-key retry -> MUST fail with PERMISSION_DENIED BEFORE replay!
    const revokedWritePrincipal = makePrincipal({
      permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    })
    await expect(
      registry.execute({
        operationId: "probe.asyncCompute",
        principal: revokedWritePrincipal,
        workspaceId: "ws-reg-01",
        projectId: "proj-01",
        idempotencyKey: "k-race-01",
        input: payload,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })

  it("handles cancellation-vs-commit race cleanly without publishing partial artifacts, and preserves succeeded jobs on late cancel", async () => {
    let workerEntered!: () => void
    const enteredPromise = new Promise<void>((res) => {
      workerEntered = res
    })
    let releaseWorker!: () => void
    const releasePromise = new Promise<void>((res) => {
      releaseWorker = res
    })

    const { registry, store } = setupHarness({
      onCall: async () => {
        workerEntered()
        await releasePromise
      },
    })

    const principal = makePrincipal()

    // 1. Submit job, cancel while running, then let worker finish -> MUST refuse to publish!
    const submitted = await registry.execute({
      operationId: "probe.asyncCompute",
      principal,
      workspaceId: "ws-reg-01",
      projectId: "proj-01",
      idempotencyKey: "k-cancel-race",
      input: { seed: "cancel-me", byteCount: 64, artifactId: "art-cancelled" },
    })
    expect(submitted.kind).toBe("job")
    const cancelJobId = submitted.kind === "job" ? submitted.response.jobId : ""

    await enteredPromise
    const cancelling = registry.cancelJob({
      principal,
      jobId: cancelJobId,
      workspaceId: "ws-reg-01",
    })
    expect(cancelling.status).toBe("cancelling")

    releaseWorker()
    await registry.waitForAllJobs()

    const afterCancel = registry.getJob({
      principal,
      jobId: cancelJobId,
      workspaceId: "ws-reg-01",
    })
    expect(afterCancel.status).toBe("cancelled")
    expect(store.getArtifactLatestRevision("art-cancelled")).toBe(0)
    expect(store.verifyWorkspace().ok).toBe(true)

    // 2. Submit a second job that finishes -> calling cancel AFTER succeeded returns succeeded receipt!
    const fast = setupHarness()
    const okSub = await fast.registry.execute({
      operationId: "probe.asyncCompute",
      principal,
      workspaceId: "ws-reg-01",
      projectId: "proj-01",
      idempotencyKey: "k-late-cancel",
      input: { seed: "done-fast", byteCount: 64, artifactId: "art-done" },
    })
    const doneJobId = okSub.kind === "job" ? okSub.response.jobId : ""
    await fast.registry.waitForAllJobs()

    const lateCancel = fast.registry.cancelJob({
      principal,
      jobId: doneJobId,
      workspaceId: "ws-reg-01",
    })
    expect(lateCancel.status).toBe("succeeded")
    expect(lateCancel.receipt).not.toBeNull()
    expect(lateCancel.result).toMatchObject({
      artifactRef: { id: "art-done", revision: 1 },
    })
  })
})
