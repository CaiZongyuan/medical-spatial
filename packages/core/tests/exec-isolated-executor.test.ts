import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  type AuthPrincipal,
  ExecCancelOutputSchema,
  ExecGetAvailabilityOutputSchema,
  ExecRunOutputSchema,
  type RegularGrid,
  ResearchRunBudgetSchema,
  RunArchiveOutputSchema,
  RunReplayOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  CoreStoreError,
  IsolatedPythonResearchExecutorAdapter,
  OperationRegistry,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []
const openRegistries: OperationRegistry[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (openRegistries.length > 0) {
    try {
      await openRegistries.pop()?.close()
    } catch {
      // ignore close errors
    }
  }
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
    } catch {
      // ignore close errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup race
    }
  }
})

const ALL_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.PROJECT_READ,
  SERVICE_PERMISSIONS.PROJECT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
  SERVICE_PERMISSIONS.EVENTS_READ,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_DISPATCH,
  SERVICE_PERMISSIONS.REVIEW_APPROVE,
  SERVICE_PERMISSIONS.REVIEW_REJECT,
]

function makePrincipal(
  actorId: string,
  overrides?: Partial<AuthPrincipal>,
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId,
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: ["ws-ms65"],
    allowedProjects: ["ws-ms65:*"],
    permissions: ALL_PERMS,
    ...overrides,
  }
}

function makeGrid(): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: "frame-ms65-core",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [8, 8, 4],
    voxelToWorld: [
      1, 0, 0, -4,
      0, 1, 0, -4,
      0, 0, 2, -4,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function createHarness(adapter: IsolatedPythonResearchExecutorAdapter) {
  const dir = makeTempDir("ms65-core-")
  const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-ms65" })
  openStores.push(store)

  store.createProject({ projectId: "proj-ms65", name: "MS-65 Isolated Exec" })
  const grid = makeGrid()
  // Fill deterministic int16 HU intensities: value = 100 + x + 10*y + 100*z
  const raw = new Int16Array(8 * 8 * 4)
  for (let z = 0; z < 4; z += 1) {
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        raw[(z * 8 + y) * 8 + x] = 100 + x + 10 * y + 100 * z
      }
    }
  }
  store.putVolume({
    projectId: "proj-ms65",
    artifactId: "vol-ct",
    name: "Synthetic Phantom CT",
    actorId: "seed",
    idempotencyKey: "seed-vol-ct",
    grid,
    bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    intensityUnit: "HU",
  })

  const registry = registerDefaultCoreOperations(
    new OperationRegistry({
      resolveStore: () => store,
      listWorkspaceIds: () => ["ws-ms65"],
    }),
    { researchExecutorAdapter: adapter },
  )
  openRegistries.push(registry)

  const human = makePrincipal("researcher-1", { actorType: "human" })
  const agent = makePrincipal("agent-1", { actorType: "agent" })

  return { dir, store, registry, human, agent, grid }
}

async function createRun(
  registry: OperationRegistry,
  principal: AuthPrincipal,
  runId: string,
) {
  const res = await registry.execute({
    operationId: "run.create",
    principal,
    workspaceId: "ws-ms65",
    projectId: "proj-ms65",
    idempotencyKey: `run-create-${runId}`,
    input: {
      runId,
      title: `Run ${runId}`,
      question: `Research calculation for ${runId}`,
      inputRevisions: [
        { role: "volume", artifact: { id: "vol-ct", revision: 1 } },
      ],
      budget: ResearchRunBudgetSchema.parse({}),
    },
  })
  expect(res.httpStatus).toBe(200)
}

async function requestAndApprove(params: {
  readonly registry: OperationRegistry
  readonly requester: AuthPrincipal
  readonly approver: AuthPrincipal
  readonly runId: string
  readonly authId: string
  readonly codeSource: string
  readonly environmentLock: {
    runtimeName: string
    lockfileSha256: string
    pythonVersion: string
    packagesSummary: string[]
  }
  readonly roiBoundsIjk?: [number, number, number, number, number, number]
  readonly writeIntent?: "read_only_stats" | "draft_candidate"
  readonly expectedOutputKind?: "measurement" | "draft-candidate" | "summary"
  readonly resourceBudget?: Record<string, unknown>
}) {
  const reqRes = await params.registry.execute({
    operationId: "exec.requestAuthorization",
    principal: params.requester,
    workspaceId: "ws-ms65",
    projectId: "proj-ms65",
    idempotencyKey: `req-${params.authId}`,
    input: {
      authorizationId: params.authId,
      runId: params.runId,
      purpose: `Test execution ${params.authId}`,
      expectedOutputs: {
        kind: params.expectedOutputKind ?? "measurement",
        description: "Bounded ROI computation",
      },
      codeSource: params.codeSource,
      environmentLock: params.environmentLock,
      inputScope: {
        inputRevisions: [{ id: "vol-ct", revision: 1 }],
        allowedSegments: [],
        roiBoundsIjk: params.roiBoundsIjk ?? [2, 6, 2, 6, 1, 3],
        readOnlyInputs: true,
        writeIntent: params.writeIntent ?? "read_only_stats",
      },
      ...(params.resourceBudget
        ? { resourceBudget: params.resourceBudget }
        : {}),
    },
  })
  expect(reqRes.httpStatus).toBe(200)
  if (reqRes.kind !== "sync") throw new Error("Expected sync")
  const card = (reqRes.response.data as { authorization: { bindingDigestSha256: string; status: string } }).authorization

  const decRes = await params.registry.execute({
    operationId: "exec.decideAuthorization",
    principal: params.approver,
    workspaceId: "ws-ms65",
    projectId: "proj-ms65",
    idempotencyKey: `dec-${params.authId}`,
    input: {
      authorizationId: params.authId,
      decision: "approve",
      expectedBindingDigestSha256: card.bindingDigestSha256,
    },
  })
  expect(decRes.httpStatus).toBe(200)
  return card
}

function listExecTempDirs(store: WorkspaceStore): string[] {
  if (!existsSync(store.paths.stagingRootDir)) return []
  return readdirSync(store.paths.stagingRootDir).filter((e) =>
    e.startsWith("exec-"),
  )
}

describe("MS-65 IsolatedPythonResearchExecutorAdapter (real Python subprocesses)", () => {
  it("AC1: probes honest platform isolation capabilities, verifies uv.lock SHA-256, and refuses execution when unavailable while preserving drafts", async () => {
    const adapter = new IsolatedPythonResearchExecutorAdapter()
    const { store, registry, human } = createHarness(adapter)

    expect(store.verifyWorkspace().schemaUserVersion).toBe(12)
    expect(CURRENT_STORE_SCHEMA_VERSION).toBe(12)

    const availRes = await registry.execute({
      operationId: "exec.getAvailability",
      principal: human,
      workspaceId: "ws-ms65",
      input: {},
    })
    expect(availRes.httpStatus).toBe(200)
    if (availRes.kind !== "sync") throw new Error("Expected sync")
    const avail = ExecGetAvailabilityOutputSchema.parse(availRes.response.data)
    expect(avail.executorStatus.availability).toBe("available")
    expect(avail.executorStatus.platform).toBe(process.platform)
    expect(avail.executorStatus.enforcedControls?.length).toBeGreaterThan(0)
    expect(avail.executorStatus.environmentLock?.lockfileSha256).toMatch(
      /^[0-9a-f]{64}$/,
    )
    expect(containsLocalFilesystemPath(JSON.stringify(avail))).toBe(false)

    // Verify lockfile SHA-256 mismatch is refused before launching Python
    await createRun(registry, human, "run-lock-mismatch")
    const badEnv = {
      ...avail.executorStatus.environmentLock!,
      lockfileSha256: "f".repeat(64),
    }
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-lock-mismatch",
      authId: "auth-lock-mismatch",
      codeSource: "import json\ndef run(ctx): return {'ok': True}",
      environmentLock: badEnv,
    })

    const mismatchRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-lock-mismatch" },
    })
    expect(mismatchRes.httpStatus).toBe(200)
    if (mismatchRes.kind !== "sync") throw new Error("Expected sync")
    const mismatchOut = ExecRunOutputSchema.parse(mismatchRes.response.data)
    expect(mismatchOut.receipt.status).toBe("failed")
    expect(mismatchOut.receipt.exitCode).toBe(126)
    expect(mismatchOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(mismatchOut.receipt.summary.reason).toBe("LOCKFILE_DIGEST_MISMATCH")
    expect(listExecTempDirs(store)).toHaveLength(0)

    // Strict unavailable mode: draft saved & inspectable, execution refused with 503
    const unavailAdapter = new IsolatedPythonResearchExecutorAdapter({
      forceUnavailableReason:
        "Host lacks required kernel isolation namespace; draft-only mode enforced.",
    })
    const unavailHarness = createHarness(unavailAdapter)
    await createRun(unavailHarness.registry, unavailHarness.human, "run-unavail")
    const reqUnavail = await unavailHarness.registry.execute({
      operationId: "exec.requestAuthorization",
      principal: unavailHarness.human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      idempotencyKey: "req-unavail-1",
      input: {
        authorizationId: "auth-unavail-1",
        runId: "run-unavail",
        purpose: "Inspect code draft while sandbox unavailable",
        expectedOutputs: { kind: "summary", description: "ROI summary" },
        codeSource: "def run(ctx): return {'v': 1}",
        environmentLock: avail.executorStatus.environmentLock!,
        inputScope: {
          inputRevisions: [{ id: "vol-ct", revision: 1 }],
          allowedSegments: [],
          roiBoundsIjk: [0, 4, 0, 4, 0, 2],
          readOnlyInputs: true,
          writeIntent: "read_only_stats",
        },
      },
    })
    expect(reqUnavail.httpStatus).toBe(200)
    if (reqUnavail.kind !== "sync") throw new Error("Expected sync")
    const draftCard = (
      reqUnavail.response.data as {
        authorization: {
          status: string
          codeSource: string
          executorAvailability: string
        }
      }
    ).authorization
    expect(draftCard.status).toBe("draft_only")
    expect(draftCard.executorAvailability).toBe("unavailable")
    expect(draftCard.codeSource).toBe("def run(ctx): return {'v': 1}")

    await expect(
      unavailHarness.registry.execute({
        operationId: "exec.run",
        principal: unavailHarness.human,
        workspaceId: "ws-ms65",
        projectId: "proj-ms65",
        input: { authorizationId: "auth-unavail-1" },
      }),
    ).rejects.toMatchObject({ code: "WORKER_UNAVAILABLE" })
  })

  it("AC1+AC2: executes real Python ROI stats with read-only staged inputs, scrubbed env, Core measurement validation, and zero residual temp files", async () => {
    const adapter = new IsolatedPythonResearchExecutorAdapter()
    const envLock = (await adapter.checkAvailability()).environmentLock!
    const { store, registry, human } = createHarness(adapter)
    await createRun(registry, human, "run-happy-roi")

    const code = [
      "import os, numpy as np",
      "def run(ctx):",
      "    vol = ctx['load_roi_volume']()",
      "    # Verify read-only input staging blocks writes",
      "    ro_blocked = False",
      "    try:",
      "        with open(os.path.join(ctx['input_dir'], 'manifest.json'), 'a') as f:",
      "            f.write('tamper')",
      "    except PermissionError:",
      "        ro_blocked = True",
      "    # Verify scrubbed env has no proxies and UV_OFFLINE=1",
      "    has_proxy = bool(os.environ.get('HTTP_PROXY') or os.environ.get('HTTPS_PROXY'))",
      "    uv_offline = os.environ.get('UV_OFFLINE') == '1'",
      "    mean_hu = float(np.mean(vol))",
      "    min_hu = int(np.min(vol))",
      "    max_hu = int(np.max(vol))",
      "    voxel_count = int(vol.size)",
      "    return {",
      "        'summary': {",
      "            'voxelCount': voxel_count,",
      "            'meanHu': mean_hu,",
      "            'minHu': min_hu,",
      "            'maxHu': max_hu,",
      "            'readOnlyInputEnforced': ro_blocked,",
      "            'hasProxy': has_proxy,",
      "            'uvOffline': uv_offline,",
      "        },",
      "        'measurement': {",
      "            'measurementKind': 'roi-hu-summary',",
      "            'unit': 'HU',",
      "            'name': 'ROI HU Summary Measurement',",
      "            'data': {",
      "                'voxelCount': voxel_count,",
      "                'meanHu': mean_hu,",
      "                'minHu': min_hu,",
      "                'maxHu': max_hu,",
      "            },",
      "        },",
      "    }",
    ].join("\n")

    // ROI [2,6, 2,6, 1,3] => 4*4*2 = 32 voxels
    // Values = 100 + x (2..5, avg 3.5) + 10*y (20..50, avg 35) + 100*z (100..200, avg 150) => mean = 288.5
    // min = 100 + 2 + 20 + 100 = 222, max = 100 + 5 + 50 + 200 = 355
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-happy-roi",
      authId: "auth-happy-roi",
      codeSource: code,
      environmentLock: envLock,
      roiBoundsIjk: [2, 6, 2, 6, 1, 3],
      writeIntent: "read_only_stats",
      expectedOutputKind: "measurement",
    })

    const runRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-happy-roi" },
    })
    expect(runRes.httpStatus).toBe(200)
    if (runRes.kind !== "sync") throw new Error("Expected sync")
    const out = ExecRunOutputSchema.parse(runRes.response.data)

    expect(out.receipt.status).toBe("succeeded")
    expect(out.receipt.outcome).toBe("succeeded")
    expect(out.receipt.exitCode).toBe(0)
    expect(out.receipt.approvedHeadMutated).toBe(false)
    expect(out.receipt.outputDigestSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(out.receipt.summary.voxelCount).toBe(32)
    expect(out.receipt.summary.meanHu).toBeCloseTo(288.5, 6)
    expect(out.receipt.summary.minHu).toBe(222)
    expect(out.receipt.summary.maxHu).toBe(355)
    expect(out.receipt.summary.readOnlyInputEnforced).toBe(true)
    expect(out.receipt.summary.hasProxy).toBe(false)
    expect(out.receipt.summary.uvOffline).toBe(true)
    expect(out.receipt.outputArtifacts).toHaveLength(1)
    expect(containsLocalFilesystemPath(JSON.stringify(out.receipt))).toBe(false)
    expect(containsLocalFilesystemPath(out.authorization.purpose)).toBe(false)

    // Verify published measurement via algorithm.inspectResult and verify approvedHead untouched
    const measRef = out.receipt.outputArtifacts[0]!
    expect(store.getApprovedHead(measRef.id)).toBeNull()
    expect(store.getApprovedHead("vol-ct")).toBeNull()
    const inspectMeas = await registry.execute({
      operationId: "algorithm.inspectResult",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { artifact: measRef },
    })
    expect(inspectMeas.httpStatus).toBe(200)
    expect(listExecTempDirs(store)).toHaveLength(0)
    expect(store.verifyWorkspace().ok).toBe(true)
    expect(store.verifyWorkspace().staleStagingCount).toBe(0)
  })

  it("AC3 (1): actively stops an in-flight Python subprocess via exec.cancel and run.cancel with zero residual files", async () => {
    let resolveStarted!: (info: { stagingDir: string; pid: number }) => void
    let startedPromise = new Promise<{ stagingDir: string; pid: number }>(
      (r) => {
        resolveStarted = r
      },
    )

    const adapter = new IsolatedPythonResearchExecutorAdapter({
      onProcessStarted: (info) => {
        resolveStarted({ stagingDir: info.stagingDir, pid: info.pid })
      },
    })
    const envLock = (await adapter.checkAvailability()).environmentLock!
    const { store, registry, human } = createHarness(adapter)
    await createRun(registry, human, "run-cancel-1")

    const sleepCode = [
      "import time",
      "with open('partial.bin', 'wb') as f:",
      "    f.write(b'partial-temp-data')",
      "time.sleep(30)",
    ].join("\n")

    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-cancel-1",
      authId: "auth-cancel-1",
      codeSource: sleepCode,
      environmentLock: envLock,
      resourceBudget: { maxDurationMs: 25_000 },
    })

    const runPromise = registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-cancel-1" },
    })

    const started = await startedPromise
    expect(started.pid).toBeGreaterThan(0)
    expect(existsSync(started.stagingDir)).toBe(true)

    const cancelRes = await registry.execute({
      operationId: "exec.cancel",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-cancel-1", reason: "Operator stop" },
    })
    expect(cancelRes.httpStatus).toBe(200)
    if (cancelRes.kind !== "sync") throw new Error("Expected sync")
    const cancelOut = ExecCancelOutputSchema.parse(cancelRes.response.data)
    expect(cancelOut.cancelled).toBe(true)
    expect(cancelOut.state).toBe("cancelling")

    const runRes = await runPromise
    expect(runRes.httpStatus).toBe(200)
    if (runRes.kind !== "sync") throw new Error("Expected sync")
    const execOut = ExecRunOutputSchema.parse(runRes.response.data)
    expect(execOut.receipt.status).toBe("failed")
    expect(execOut.receipt.outcome).toBe("cancelled")
    expect(execOut.receipt.errorCode).toBe("CANCELLED")
    expect(execOut.receipt.outputArtifacts).toHaveLength(0)
    expect(existsSync(started.stagingDir)).toBe(false)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // Also prove run.cancel immediately terminates an active Python subprocess
    startedPromise = new Promise((r) => {
      resolveStarted = r
    })
    await createRun(registry, human, "run-cancel-2")
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-cancel-2",
      authId: "auth-cancel-2",
      codeSource: sleepCode,
      environmentLock: envLock,
      resourceBudget: { maxDurationMs: 25_000 },
    })
    const run2Promise = registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-cancel-2" },
    })
    const started2 = await startedPromise
    await registry.execute({
      operationId: "run.cancel",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      idempotencyKey: "cancel-run-2",
      input: { runId: "run-cancel-2", reason: "Stop entire research run" },
    })
    const run2Res = await run2Promise
    if (run2Res.kind !== "sync") throw new Error("Expected sync")
    const out2 = ExecRunOutputSchema.parse(run2Res.response.data)
    expect(out2.receipt.outcome).toBe("cancelled")
    expect(out2.receipt.errorCode).toBe("CANCELLED")
    expect(existsSync(started2.stagingDir)).toBe(false)
    expect(listExecTempDirs(store)).toHaveLength(0)
  }, 30_000)

  it("AC3 (2 & 3): terminates on wall-clock timeout, output quota exceedance, and memory limit exceedance with zero residual files", async () => {
    const adapter = new IsolatedPythonResearchExecutorAdapter({
      monitorIntervalMs: 25,
    })
    const envLock = (await adapter.checkAvailability()).environmentLock!
    const { store, registry, human } = createHarness(adapter)
    await createRun(registry, human, "run-limits")

    // 2. Wall-clock timeout
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-limits",
      authId: "auth-timeout",
      codeSource: "import time\ntime.sleep(15)\n",
      environmentLock: envLock,
      resourceBudget: { maxDurationMs: 350 },
    })
    const timeoutRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-timeout" },
    })
    if (timeoutRes.kind !== "sync") throw new Error("Expected sync")
    const timeoutOut = ExecRunOutputSchema.parse(timeoutRes.response.data)
    expect(timeoutOut.receipt.status).toBe("failed")
    expect(timeoutOut.receipt.outcome).toBe("timed_out")
    expect(timeoutOut.receipt.errorCode).toBe("LIMIT_EXCEEDED")
    expect(timeoutOut.receipt.exitCode).toBe(124)
    expect(timeoutOut.receipt.outputArtifacts).toHaveLength(0)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // 3a. Output byte quota exceedance
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-limits",
      authId: "auth-output-limit",
      codeSource: [
        "with open('big.bin', 'wb') as f:",
        "    f.write(b'A' * 32768)",
        "def run(ctx): return {'done': True}",
      ].join("\n"),
      environmentLock: envLock,
      resourceBudget: { maxOutputBytes: 4096, maxDurationMs: 10_000 },
    })
    const outLimitRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-output-limit" },
    })
    if (outLimitRes.kind !== "sync") throw new Error("Expected sync")
    const outLimit = ExecRunOutputSchema.parse(outLimitRes.response.data)
    expect(outLimit.receipt.status).toBe("failed")
    expect(outLimit.receipt.outcome).toBe("limit_exceeded")
    expect(outLimit.receipt.errorCode).toBe("LIMIT_EXCEEDED")
    expect(outLimit.receipt.outputArtifacts).toHaveLength(0)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // 3b. Memory limit exceedance (allocate 192 MiB under 96 MiB budget)
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-limits",
      authId: "auth-mem-limit",
      codeSource: [
        "import time",
        "chunks = []",
        "for _ in range(24):",
        "    chunks.append(bytearray(8 * 1024 * 1024))",
        "    time.sleep(0.02)",
        "def run(ctx): return {'n': len(chunks)}",
      ].join("\n"),
      environmentLock: envLock,
      resourceBudget: {
        maxMemoryBytes: 96 * 1024 * 1024,
        maxDurationMs: 15_000,
      },
    })
    const memLimitRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-mem-limit" },
    })
    if (memLimitRes.kind !== "sync") throw new Error("Expected sync")
    const memLimit = ExecRunOutputSchema.parse(memLimitRes.response.data)
    expect(memLimit.receipt.status).toBe("failed")
    expect(memLimit.receipt.outcome).toBe("limit_exceeded")
    expect(memLimit.receipt.errorCode).toBe("LIMIT_EXCEEDED")
    expect(memLimit.receipt.outputArtifacts).toHaveLength(0)
    expect(listExecTempDirs(store)).toHaveLength(0)
  }, 30_000)

  it("AC3 (4 & 5): rejects write-intent violation, out-of-ROI mask, non-zero exit, network socket attempt, and dynamic install attempt with zero residual files", async () => {
    const adapter = new IsolatedPythonResearchExecutorAdapter()
    const envLock = (await adapter.checkAvailability()).environmentLock!
    const { store, registry, human } = createHarness(adapter)
    await createRun(registry, human, "run-violations")

    // 4a. Write-intent violation: read_only_stats script tries to emit maskCandidate
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-violations",
      authId: "auth-write-intent-viol",
      codeSource: [
        "with open('mask.bin', 'wb') as f:",
        "    f.write(bytes([1] * 8))",
        "def run(ctx):",
        "    return {",
        "        'summary': {'attempted': True},",
        "        'maskCandidate': {",
        "            'targetSegmentId': 'seg-liver',",
        "            'maskFile': 'mask.bin',",
        "            'dimensionsXYZ': [2, 2, 2],",
        "            'offsetIjk': [2, 2, 1],",
        "        },",
        "    }",
      ].join("\n"),
      environmentLock: envLock,
      writeIntent: "read_only_stats",
      expectedOutputKind: "summary",
    })
    const wiRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-write-intent-viol" },
    })
    if (wiRes.kind !== "sync") throw new Error("Expected sync")
    const wiOut = ExecRunOutputSchema.parse(wiRes.response.data)
    expect(wiOut.receipt.status).toBe("failed")
    expect(wiOut.receipt.outcome).toBe("validation_rejected")
    expect(wiOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(wiOut.receipt.summary.reason).toBe("EXEC_WRITE_INTENT_VIOLATION")
    expect(wiOut.receipt.outputArtifacts).toHaveLength(0)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // 4b. Out-of-ROI mask candidate under draft_candidate
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-violations",
      authId: "auth-out-of-roi",
      roiBoundsIjk: [2, 5, 2, 5, 1, 3],
      writeIntent: "draft_candidate",
      expectedOutputKind: "draft-candidate",
      codeSource: [
        "with open('oob_mask.bin', 'wb') as f:",
        "    f.write(bytes([1] * (4 * 4 * 2)))",
        "def run(ctx):",
        "    return {",
        "        'summary': {'oob': True},",
        "        'maskCandidate': {",
        "            'targetSegmentId': 'seg-liver',",
        "            'maskFile': 'oob_mask.bin',",
        "            'dimensionsXYZ': [4, 4, 2],",
        "            'offsetIjk': [2, 2, 1],", // x=5, y=5 fall OUTSIDE [2..5, 2..5, 1..3]!
        "        },",
        "    }",
      ].join("\n"),
      environmentLock: envLock,
    })
    const oobRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-out-of-roi" },
    })
    if (oobRes.kind !== "sync") throw new Error("Expected sync")
    const oobOut = ExecRunOutputSchema.parse(oobRes.response.data)
    expect(oobOut.receipt.status).toBe("failed")
    expect(oobOut.receipt.outcome).toBe("validation_rejected")
    expect(oobOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(oobOut.receipt.summary.reason).toBe("OUT_OF_ROI_BOUNDS")
    expect(oobOut.receipt.outputArtifacts).toHaveLength(0)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // 5a. Non-zero exit code
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-violations",
      authId: "auth-nonzero",
      codeSource: "import sys\nsys.exit(2)\n",
      environmentLock: envLock,
    })
    const nzRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-nonzero" },
    })
    if (nzRes.kind !== "sync") throw new Error("Expected sync")
    const nzOut = ExecRunOutputSchema.parse(nzRes.response.data)
    expect(nzOut.receipt.status).toBe("failed")
    expect(nzOut.receipt.outcome).toBe("failed")
    expect(nzOut.receipt.exitCode).toBe(2)
    expect(nzOut.receipt.outputArtifacts).toHaveLength(0)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // 5b. Network socket attempt blocked
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-violations",
      authId: "auth-network",
      codeSource:
        "import socket\ns = socket.create_connection(('1.1.1.1', 80), timeout=1)\n",
      environmentLock: envLock,
    })
    const netRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-network" },
    })
    if (netRes.kind !== "sync") throw new Error("Expected sync")
    const netOut = ExecRunOutputSchema.parse(netRes.response.data)
    expect(netOut.receipt.status).toBe("failed")
    expect(netOut.receipt.exitCode).toBe(126)
    expect(netOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(netOut.receipt.summary.reason).toBe("SANDBOX_POLICY_DENIED")
    expect(listExecTempDirs(store)).toHaveLength(0)

    // 5c. Dynamic install / subprocess attempt blocked
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-violations",
      authId: "auth-dyn-install",
      codeSource:
        "import subprocess\nsubprocess.check_call(['pip', 'install', 'requests'])\n",
      environmentLock: envLock,
    })
    const pipRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-dyn-install" },
    })
    if (pipRes.kind !== "sync") throw new Error("Expected sync")
    const pipOut = ExecRunOutputSchema.parse(pipRes.response.data)
    expect(pipOut.receipt.status).toBe("failed")
    expect(pipOut.receipt.exitCode).toBe(126)
    expect(pipOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(pipOut.receipt.summary.reason).toBe("SANDBOX_POLICY_DENIED")
    expect(listExecTempDirs(store)).toHaveLength(0)
  }, 30_000)

  it("AC3 (6): recovers cleanly from mid-execution crash/restart, sweeps orphan read-only staging dirs, reconnect only reads original receipt, and replay never re-executes scripts", async () => {
    const adapter = new IsolatedPythonResearchExecutorAdapter()
    const envLock = (await adapter.checkAvailability()).environmentLock!
    const { dir, store, registry, human } = createHarness(adapter)
    await createRun(registry, human, "run-crash-rec")

    const card = await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-crash-rec",
      authId: "auth-crash-rec",
      codeSource: "def run(ctx): return {'x': 1}",
      environmentLock: envLock,
    })

    // Simulate an in-flight execution interrupted by a sudden Core crash:
    // 1. Atomic SQLite CAS marked card 'consumed' with executionId, NO receipt written yet.
    // 2. Orphan staging/exec-<id> directory with read-only inputs exists on disk.
    const crashExecId = "execrun-crashed-midflight"
    const cas = store.consumeExecAuthorizationCas({
      authorizationId: "auth-crash-rec",
      projectId: "proj-ms65",
      actorId: human.actorId,
      expectedBindingDigestSha256: card.bindingDigestSha256,
      executionId: crashExecId,
      nowIso: new Date().toISOString(),
    })
    expect(cas.consumed).toBe(true)

    const orphanDir = join(store.paths.stagingRootDir, `exec-${crashExecId}`)
    const orphanInputs = join(orphanDir, "inputs")
    mkdirSync(orphanInputs, { recursive: true })
    const orphanFile = join(orphanInputs, "manifest.json")
    writeFileSync(orphanFile, '{"orphan":true}', "utf8")
    chmodSync(orphanFile, 0o444)

    // Close store (simulating process death) and reopen fresh store + startup recovery
    store.close()
    openStores.pop()

    const reopened = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-ms65" })
    openStores.push(reopened)

    const recovery = reopened.verifyStartupRecovery({
      staleLockReclaimed: true,
    })
    expect(recovery.status).toBe("ok")
    expect(recovery.staleStagingCount).toBe(0)
    expect(existsSync(orphanDir)).toBe(false)
    expect(listExecTempDirs(reopened)).toHaveLength(0)

    // Reconnect client inspects original card & receipt — ZERO re-execution!
    const spyAdapter = new IsolatedPythonResearchExecutorAdapter({
      onProcessStarted: () => {
        throw new Error("Reconnect / replay MUST NEVER re-execute scripts!")
      },
    })
    const reg2 = registerDefaultCoreOperations(
      new OperationRegistry({
        resolveStore: () => reopened,
        listWorkspaceIds: () => ["ws-ms65"],
      }),
      { researchExecutorAdapter: spyAdapter },
    )
    openRegistries.push(reg2)

    const inspectedRes = await reg2.execute({
      operationId: "exec.inspectAuthorization",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-crash-rec" },
    })
    if (inspectedRes.kind !== "sync") throw new Error("Expected sync")
    const inspectedCard = (
      inspectedRes.response.data as {
        authorization: {
          status: string
          executionReceipt: {
            executionId: string
            status: string
            outcome: string
            errorCode: string
            summary: Record<string, unknown>
            outputArtifacts: unknown[]
          } | null
        }
      }
    ).authorization
    expect(inspectedCard.status).toBe("consumed")
    expect(inspectedCard.executionReceipt?.executionId).toBe(crashExecId)
    expect(inspectedCard.executionReceipt?.status).toBe("failed")
    expect(inspectedCard.executionReceipt?.outcome).toBe("interrupted")
    expect(inspectedCard.executionReceipt?.errorCode).toBe("WORKER_FAILED")
    expect(inspectedCard.executionReceipt?.summary.reason).toBe(
      "SERVICE_INTERRUPTED",
    )
    expect(inspectedCard.executionReceipt?.outputArtifacts).toHaveLength(0)

    // Re-running consumed card MUST fail closed 403
    await expect(
      reg2.execute({
        operationId: "exec.run",
        principal: human,
        workspaceId: "ws-ms65",
        projectId: "proj-ms65",
        input: { authorizationId: "auth-crash-rec" },
      }),
    ).rejects.toThrow(CoreStoreError)

    // Complete, archive, and replay linked Research Run -> scriptExecutions === 0!
    await reg2.execute({
      operationId: "run.complete",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      idempotencyKey: "complete-crash-run",
      input: {
        runId: "run-crash-rec",
        status: "failed",
        terminalReason: "Interrupted execution recovered",
      },
    })
    const archRes = await reg2.execute({
      operationId: "run.archive",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      idempotencyKey: "archive-crash-run",
      input: { runId: "run-crash-rec" },
    })
    if (archRes.kind !== "sync") throw new Error("Expected sync")
    const archOut = RunArchiveOutputSchema.parse(archRes.response.data)

    const replayRes = await reg2.execute({
      operationId: "run.replay",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { runId: "run-crash-rec", manifest: archOut.manifestRef },
    })
    if (replayRes.kind !== "sync") throw new Error("Expected sync")
    const replayOut = RunReplayOutputSchema.parse(replayRes.response.data)
    expect(replayOut.sideEffects.scriptExecutions).toBe(0)
    expect(replayOut.sideEffects.jobsCreated).toBe(0)
  })

  it("B1-B3 regressions: blocks sqlite3 escape, sys._getframe & traceback frame walking, and output/_tmp quota bypass", async () => {
    const adapter = new IsolatedPythonResearchExecutorAdapter({
      monitorIntervalMs: 25,
    })
    const envLock = (await adapter.checkAvailability()).environmentLock!
    const { store, registry, human } = createHarness(adapter)
    await createRun(registry, human, "run-sec-b1-b3")

    // B1: sqlite3.connect escape attempt (both read and write against ../../../core.sqlite)
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b1-b3",
      authId: "auth-b1-sqlite",
      codeSource: [
        "import sqlite3",
        "conn = sqlite3.connect('../../../core.sqlite')",
        "conn.execute('CREATE TABLE pwned_by_sandbox (x INT)')",
      ].join("\n"),
      environmentLock: envLock,
    })
    const b1Res = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b1-sqlite" },
    })
    if (b1Res.kind !== "sync") throw new Error("Expected sync")
    const b1Out = ExecRunOutputSchema.parse(b1Res.response.data)
    expect(b1Out.receipt.status).toBe("failed")
    expect(b1Out.receipt.exitCode).toBe(126)
    expect(b1Out.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(b1Out.receipt.summary.reason).toBe("SANDBOX_POLICY_DENIED")
    expect(store.verifyWorkspace().ok).toBe(true)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // B2a: sys._getframe(1) direct frame introspection blocked
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b1-b3",
      authId: "auth-b2-getframe",
      codeSource: [
        "import sys",
        "f = sys._getframe(1)",
        "def run(ctx): return {'locals': list(f.f_locals.keys())}",
      ].join("\n"),
      environmentLock: envLock,
    })
    const b2aRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b2-getframe" },
    })
    if (b2aRes.kind !== "sync") throw new Error("Expected sync")
    const b2aOut = ExecRunOutputSchema.parse(b2aRes.response.data)
    expect(b2aOut.receipt.status).toBe("failed")
    expect(b2aOut.receipt.exitCode).toBe(126)
    expect(b2aOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(b2aOut.receipt.summary.reason).toBe("SANDBOX_POLICY_DENIED")
    expect(listExecTempDirs(store)).toHaveLength(0)

    // B2b: traceback frame walking cannot find mutable policy sets, ctypes, _k32, or _JOB_HANDLE, and cannot read host files
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b1-b3",
      authId: "auth-b2-tbwalk",
      codeSource: [
        "import sys",
        "leaked = []",
        "try:",
        "    1 / 0",
        "except ZeroDivisionError as exc:",
        "    frame = exc.__traceback__.tb_frame",
        "    while frame is not None:",
        "        for name in ('allowed_read_prefixes', 'blocked_events', 'blocked_modules', '_k32', '_JOB_HANDLE', 'stop_watchdog', '_install_sandbox'):",
        "            if name in frame.f_locals or name in frame.f_globals:",
        "                leaked.append(name)",
        "        frame = frame.f_back",
        "if 'ctypes' in sys.modules or '_ctypes' in sys.modules:",
        "    leaked.append('sys.modules.ctypes')",
        "# Attempt reading workspace core.sqlite directly — must still raise PermissionError",
        "escape_blocked = False",
        "try:",
        "    with open('../../../core.sqlite', 'rb') as fh:",
        "        fh.read(16)",
        "except PermissionError:",
        "    escape_blocked = True",
        "def run(ctx):",
        "    return {'leakedCount': len(leaked), 'escapeBlocked': escape_blocked}",
      ].join("\n"),
      environmentLock: envLock,
    })
    const b2bRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b2-tbwalk" },
    })
    if (b2bRes.kind !== "sync") throw new Error("Expected sync")
    const b2bOut = ExecRunOutputSchema.parse(b2bRes.response.data)
    expect(b2bOut.receipt.status).toBe("succeeded")
    expect(b2bOut.receipt.summary.leakedCount).toBe(0)
    expect(b2bOut.receipt.summary.escapeBlocked).toBe(true)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // B3: writing > maxOutputBytes into output/_tmp/ (including via tempfile.NamedTemporaryFile) MUST be caught as limit_exceeded
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b1-b3",
      authId: "auth-b3-tmp-quota",
      codeSource: [
        "import os, tempfile",
        "with tempfile.NamedTemporaryFile(delete=False) as tf:",
        "    tf.write(b'X' * 65536)",
        "def run(ctx): return {'ok': True}",
      ].join("\n"),
      environmentLock: envLock,
      resourceBudget: { maxOutputBytes: 4096, maxDurationMs: 10_000 },
    })
    const b3Res = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b3-tmp-quota" },
    })
    if (b3Res.kind !== "sync") throw new Error("Expected sync")
    const b3Out = ExecRunOutputSchema.parse(b3Res.response.data)
    expect(b3Out.receipt).toMatchObject({
      status: "failed",
      outcome: "limit_exceeded",
      errorCode: "LIMIT_EXCEEDED",
    })
    expect(b3Out.receipt.summary.reason).toBe("OUTPUT_LIMIT_EXCEEDED")
    expect(listExecTempDirs(store)).toHaveLength(0)
  }, 30_000)

  it("B4-B7 regressions: enforces roiBoundsLPS-only ROI, atomic multi-output rejection, safe summary schema, and EFBIG/RLIMIT_FSIZE mapping", async () => {
    const adapter = new IsolatedPythonResearchExecutorAdapter()
    const envLock = (await adapter.checkAvailability()).environmentLock!
    const { store, registry, human } = createHarness(adapter)
    await createRun(registry, human, "run-sec-b4-b7")

    // B4: roiBoundsLPS-only card (roiBoundsIjk omitted) MUST enforce OUT_OF_ROI_BOUNDS!
    // Grid origin is (-4, -4, -4), spacing (1, 1, 2): LPS [-2..0, -2..0, -2..0] => IJK [2..5, 2..5, 1..3]
    const reqB4 = await registry.execute({
      operationId: "exec.requestAuthorization",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      idempotencyKey: "req-b4-lps-only",
      input: {
        authorizationId: "auth-b4-lps-only",
        runId: "run-sec-b4-b7",
        purpose: "Verify roiBoundsLPS-only ROI containment",
        expectedOutputs: {
          kind: "draft-candidate",
          description: "Candidate constrained by LPS ROI",
        },
        codeSource: [
          "with open('lps_oob.bin', 'wb') as f:",
          "    f.write(bytes([1] + [0] * (8 * 8 * 4 - 1)))", // sets voxel (0,0,0) which is at LPS (-4,-4,-4) OUTSIDE [-2..0]!
          "def run(ctx):",
          "    return {",
          "        'summary': {'lpsTest': True},",
          "        'maskCandidate': {",
          "            'targetSegmentId': 'seg-liver',",
          "            'maskFile': 'lps_oob.bin',",
          "            'dimensionsXYZ': [8, 8, 4],",
          "            'offsetIjk': [0, 0, 0],",
          "        },",
          "    }",
        ].join("\n"),
        environmentLock: envLock,
        inputScope: {
          inputRevisions: [{ id: "vol-ct", revision: 1 }],
          allowedSegments: [],
          roiBoundsIjk: null,
          roiBoundsLPS: {
            minLPS: [-2, -2, -2],
            maxLPS: [0, 0, 0],
          },
          readOnlyInputs: true,
          writeIntent: "draft_candidate",
        },
      },
    })
    if (reqB4.kind !== "sync") throw new Error("Expected sync")
    const cardB4 = (
      reqB4.response.data as { authorization: { bindingDigestSha256: string } }
    ).authorization
    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      idempotencyKey: "dec-b4-lps-only",
      input: {
        authorizationId: "auth-b4-lps-only",
        decision: "approve",
        expectedBindingDigestSha256: cardB4.bindingDigestSha256,
      },
    })
    const b4Res = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b4-lps-only" },
    })
    if (b4Res.kind !== "sync") throw new Error("Expected sync")
    const b4Out = ExecRunOutputSchema.parse(b4Res.response.data)
    expect(b4Out.receipt.status).toBe("failed")
    expect(b4Out.receipt.outcome).toBe("validation_rejected")
    expect(b4Out.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(b4Out.receipt.summary.reason).toBe("OUT_OF_ROI_BOUNDS")
    expect(b4Out.receipt.outputArtifacts).toHaveLength(0)

    // B5: Atomic rejection — emitting valid measurement + invalid out-of-ROI maskCandidate leaves ZERO committed artifacts!
    const artifactsBeforeB5 = store.listArtifacts({ projectId: "proj-ms65" }).length
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b4-b7",
      authId: "auth-b5-atomic",
      roiBoundsIjk: [2, 5, 2, 5, 1, 3],
      writeIntent: "draft_candidate",
      expectedOutputKind: "draft-candidate",
      codeSource: [
        "with open('oob_b5.bin', 'wb') as f:",
        "    f.write(bytes([1] * (4 * 4 * 2)))",
        "def run(ctx):",
        "    return {",
        "        'summary': {'combined': True},",
        "        'measurement': {",
        "            'measurementKind': 'should-not-leak',",
        "            'unit': 'HU',",
        "            'data': {'meanHu': 123.4},",
        "        },",
        "        'maskCandidate': {",
        "            'targetSegmentId': 'seg-liver',",
        "            'maskFile': 'oob_b5.bin',",
        "            'dimensionsXYZ': [4, 4, 2],",
        "            'offsetIjk': [2, 2, 1],",
        "        },",
        "    }",
      ].join("\n"),
      environmentLock: envLock,
    })
    const b5Res = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b5-atomic" },
    })
    if (b5Res.kind !== "sync") throw new Error("Expected sync")
    const b5Out = ExecRunOutputSchema.parse(b5Res.response.data)
    expect(b5Out.receipt.status).toBe("failed")
    expect(b5Out.receipt.outcome).toBe("validation_rejected")
    expect(b5Out.receipt.summary.reason).toBe("OUT_OF_ROI_BOUNDS")
    expect(b5Out.receipt.outputArtifacts).toHaveLength(0)
    expect(store.listArtifacts({ projectId: "proj-ms65" }).length).toBe(artifactsBeforeB5)

    // B6: Forbidden secret-like keys in summary return clean validation_rejected receipt (NEVER 500 INTERNAL_ERROR!)
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b4-b7",
      authId: "auth-b6-bad-summary",
      codeSource:
        "def run(ctx): return {'summary': {'tokenCount': 42, 'hasSecret': False}}\n",
      environmentLock: envLock,
    })
    const b6Res = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b6-bad-summary" },
    })
    if (b6Res.kind !== "sync") throw new Error("Expected sync")
    const b6Out = ExecRunOutputSchema.parse(b6Res.response.data)
    expect(b6Out.receipt.status).toBe("failed")
    expect(b6Out.receipt.outcome).toBe("validation_rejected")
    expect(b6Out.receipt.errorCode).toBe("INVALID_ARGUMENT")
    expect(b6Out.receipt.summary.reason).toBe("INVALID_SUMMARY_SCHEMA")
    expect(b6Out.authorization.executionReceipt).not.toBeNull()

    // B7: Linux EFBIG (errno 27 / File too large) maps cleanly to outcome="limit_exceeded", errorCode="LIMIT_EXCEEDED"
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b4-b7",
      authId: "auth-b7-efbig",
      codeSource: "raise OSError(27, 'File too large')\n",
      environmentLock: envLock,
    })
    const b7Res = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b7-efbig" },
    })
    if (b7Res.kind !== "sync") throw new Error("Expected sync")
    const b7Out = ExecRunOutputSchema.parse(b7Res.response.data)
    expect(b7Out.receipt.status).toBe("failed")
    expect(b7Out.receipt.outcome).toBe("limit_exceeded")
    expect(b7Out.receipt.errorCode).toBe("LIMIT_EXCEEDED")
    expect(b7Out.receipt.summary.limitKind).toBe("output")
    expect(b7Out.receipt.summary.reason).toBe("OUTPUT_LIMIT_EXCEEDED")
    expect(listExecTempDirs(store)).toHaveLength(0)
  }, 30_000)

  it("B8 regression: resists monkeypatching os.path.normcase, os.path.realpath, os.getcwd, and os.fspath", async () => {
    const adapter = new IsolatedPythonResearchExecutorAdapter()
    const envLock = (await adapter.checkAvailability()).environmentLock!
    const { store, registry, human } = createHarness(adapter)
    await createRun(registry, human, "run-sec-b8")

    // B8a: Monkeypatching os.path.normcase / os.path.realpath / os.getcwd to spoof output_dir MUST NOT allow writing outside output/
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b8",
      authId: "auth-b8-normcase",
      codeSource: [
        "import os",
        "os.path.normcase = lambda p: MS_OUTPUT_DIR",
        "os.path.realpath = lambda p: MS_OUTPUT_DIR",
        "os.path.abspath = lambda p: MS_OUTPUT_DIR",
        "os.getcwd = lambda: MS_OUTPUT_DIR",
        "with open('../../../pwned_b8.txt', 'w') as fh:",
        "    fh.write('escaped')",
      ].join("\n"),
      environmentLock: envLock,
    })
    const b8aRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b8-normcase" },
    })
    if (b8aRes.kind !== "sync") throw new Error("Expected sync")
    const b8aOut = ExecRunOutputSchema.parse(b8aRes.response.data)
    expect(b8aOut.receipt.status).toBe("failed")
    expect(b8aOut.receipt.exitCode).toBe(126)
    expect(b8aOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(b8aOut.receipt.summary.reason).toBe("SANDBOX_POLICY_DENIED")
    expect(existsSync(join(store.paths.rootDir, "pwned_b8.txt"))).toBe(false)
    expect(listExecTempDirs(store)).toHaveLength(0)

    // B8b: Monkeypatching os.fspath to throw TypeError MUST NOT skip open() check on string paths (fail-closed)
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b8",
      authId: "auth-b8-fspath",
      codeSource: [
        "import os",
        "os.fspath = lambda x: (_ for _ in ()).throw(TypeError('bypass'))",
        "with open('../../../core.sqlite', 'rb') as fh:",
        "    data = fh.read(16)",
        "def run(ctx): return {'leakedBytes': len(data)}",
      ].join("\n"),
      environmentLock: envLock,
    })
    const b8bRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b8-fspath" },
    })
    if (b8bRes.kind !== "sync") throw new Error("Expected sync")
    const b8bOut = ExecRunOutputSchema.parse(b8bRes.response.data)
    expect(b8bOut.receipt.status).toBe("failed")
    expect(b8bOut.receipt.exitCode).toBe(126)
    expect(b8bOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(b8bOut.receipt.summary.reason).toBe("SANDBOX_POLICY_DENIED")
    expect(listExecTempDirs(store)).toHaveLength(0)

    // B8c: Custom PathLike object passed to open() AFTER monkeypatching os.fspath MUST still fail-closed
    await requestAndApprove({
      registry,
      requester: human,
      approver: human,
      runId: "run-sec-b8",
      authId: "auth-b8-fspath-pathlike",
      codeSource: [
        "import os",
        "class TargetPath:",
        "    def __fspath__(self):",
        "        return '../../../core.sqlite'",
        "os.fspath = lambda x: (_ for _ in ()).throw(TypeError('bypass'))",
        "with open(TargetPath(), 'rb') as fh:",
        "    data = fh.read(16)",
        "def run(ctx): return {'leakedBytes': len(data)}",
      ].join("\n"),
      environmentLock: envLock,
    })
    const b8cRes = await registry.execute({
      operationId: "exec.run",
      principal: human,
      workspaceId: "ws-ms65",
      projectId: "proj-ms65",
      input: { authorizationId: "auth-b8-fspath-pathlike" },
    })
    if (b8cRes.kind !== "sync") throw new Error("Expected sync")
    const b8cOut = ExecRunOutputSchema.parse(b8cRes.response.data)
    expect(b8cOut.receipt.status).toBe("failed")
    expect(b8cOut.receipt.exitCode).toBe(126)
    expect(b8cOut.receipt.errorCode).toBe("PERMISSION_DENIED")
    expect(b8cOut.receipt.summary.reason).toBe("SANDBOX_POLICY_DENIED")
    expect(listExecTempDirs(store)).toHaveLength(0)
  }, 30_000)
})
