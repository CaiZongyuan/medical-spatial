import { execFile } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  EXEC_AUTHORIZATION_EFFECT_NOTICE,
  ExecDecideAuthorizationOutputSchema,
  ExecInspectAuthorizationOutputSchema,
  ExecListAuthorizationsOutputSchema,
  ExecRequestAuthorizationOutputSchema,
  ExecRunOutputSchema,
  type RegularGrid,
  ResearchRunBudgetSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SegmentationPayload,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MockResearchExecutorAdapter,
  type WorkspaceStore,
  sha256Bytes,
} from "@medical-spatial/core"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { ensureWorkspaceService } from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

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

const SAMPLE_CODE = [
  "import numpy as np",
  "def run_calc(roi):",
  "    return {'voxels': int(roi.size)}",
].join("\n")

const SAMPLE_ENV = {
  runtimeName: "research-python-sandbox",
  lockfileSha256: "c".repeat(64),
  pythonVersion: "3.12.9",
  packagesSummary: ["numpy==2.2.4"],
}

function makeGrid(): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: "frame-ms64-http",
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

function seedFixture(store: WorkspaceStore) {
  store.createProject({ projectId: "proj-exec", name: "Exec Research Project" })
  const grid = makeGrid()
  const vol = store.putVolume({
    projectId: "proj-exec",
    artifactId: "vol-ct",
    name: "CT Volume",
    actorId: "seed",
    idempotencyKey: "seed-vol-ct",
    grid,
    bytes: new Uint8Array(8 * 8 * 4 * 2),
    intensityUnit: "HU",
  })
  const segGrid: RegularGrid = { ...grid, dtype: "uint8" }
  const zeroDigest = "0".repeat(64)
  const segPayload: SegmentationPayload = {
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    targetVolume: { id: "vol-ct", revision: 1 },
    grid: segGrid,
    regularGrid: segGrid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: null,
    segmentCount: 1,
    segments: [
      {
        segmentId: "seg-liver",
        segmentNumber: 1,
        label: "Liver",
        voxelCount: 0,
        volumeMm3: 0,
        volumeMl: 0,
        bboxIjk: null,
        nonEmptySlices: [],
        nonEmptySliceCount: 0,
        sliceDigestsSha256: Array.from({ length: 4 }, () => zeroDigest),
        logicalMaskSha256: zeroDigest,
        objectDigestSha256: zeroDigest,
        checkpointIndex: {
          schemaVersion: SCHEMA_VERSION,
          encodingVersion: 1,
          codec: "zstd",
          compressionLevel: 1,
          chunkDepthZ: 8,
          segmentNumber: 1,
          segmentLabel: "Liver",
          referenceGrid: segGrid,
          empty: true,
          bboxXYZ: null,
          localDimsXYZ: [0, 0, 0],
          rowStrideBytes: 0,
          voxelCount: 0,
          logicalMaskSha256: zeroDigest,
          payloadByteLength: 0,
          indexByteLength: 0,
          chunks: [],
        },
        checkpointAssetId: null,
        checkpointAsset: null,
        referencedFrameCount: 0,
        zeroFilledSliceCount: 4,
        sourceFrameCount: 0,
        sourceSopReferences: [],
      },
    ],
    overlapSummary: [],
    contentDigestSha256: zeroDigest,
    segmentationLogicalDigestSha256: zeroDigest,
  }
  const seg = store.putArtifact({
    projectId: "proj-exec",
    artifactId: "seg-liver-mask",
    kind: "segmentation",
    name: "Liver Seg",
    actorId: "seed",
    operationName: "segmentation.import",
    mediaType: "application/json",
    bytes: new TextEncoder().encode(JSON.stringify(segPayload)),
    idempotencyKey: "seed-seg-liver",
    spatial: grid.spatial,
    payload: segPayload as unknown as Record<string, unknown>,
    sources: [{ id: "vol-ct", revision: 1 }],
  })
  const run = store.createResearchRun({
    runId: "run-exec-http",
    projectId: "proj-exec",
    title: "HTTP E2E Research Run",
    question: null,
    initiatorActorId: "agent-exec",
    initiatorActorType: "agent",
    commentId: null,
    deliveryId: null,
    commentGrantId: null,
    budget: ResearchRunBudgetSchema.parse({}),
    inputRevisions: [
      {
        role: "volume",
        artifact: { id: "vol-ct", revision: 1 },
        kind: "volume",
        contentSha256: vol.revision.contentSha256,
        segmentIds: [],
      },
      {
        role: "segmentation",
        artifact: { id: "seg-liver-mask", revision: 1 },
        kind: "segmentation",
        contentSha256: seg.revision.contentSha256,
        segmentIds: ["seg-liver"],
      },
    ],
    idempotencyKey: "seed-run-exec-http",
    inputHash: sha256Bytes(new TextEncoder().encode("seed-run-exec-http")),
    operationVersion: "1.0.0",
    buildOutput: (r) => ({ run: r.run }),
  })
  return {
    volRef: { id: "vol-ct", revision: 1 },
    segRef: { id: "seg-liver-mask", revision: 1 },
    runId: run.run.runId,
  }
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST_PATH, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...(env ?? {}) },
      },
    )
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }
  }
}

describe("MS-64 HTTP REST, SDK & CLI Parity for Research Execution Authorization", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("verifies HTTP REST, SDK, and CLI parity across accept, reject, unavailable, mutation 403, human-only 403, concurrent HTTP double-consume race, and service restart", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "ms64-http-ws-"))
    const mockAdapter = new MockResearchExecutorAdapter({
      mode: "accept",
      delayMs: 15,
    })

    const startSvc = async () => {
      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms64-http",
        hostName: "ms64-http-host",
        mode: "standalone",
        port: 0,
        persistentWorker: false,
        researchExecutorAdapter: mockAdapter,
        initialCredentials: [
          {
            principal: {
              actorId: "agent-exec",
              actorType: "agent",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms64-http"],
              allowedProjects: ["proj-exec"],
              permissions: ALL_PERMS,
            },
          },
          {
            principal: {
              actorId: "human-reviewer",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms64-http"],
              allowedProjects: ["proj-exec"],
              permissions: ALL_PERMS,
            },
          },
        ],
      })
      if (!svc.isOwner) {
        throw new Error("Expected owned workspace service.")
      }
      return svc
    }

    let svc = await startSvc()
    cleanups.push(async () => {
      try {
        await svc.stop()
      } catch {
        // already stopped
      }
      rmSync(wsDir, { recursive: true, force: true })
    })

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms64-http").store
    const fixture = seedFixture(store)
    const agentToken = svc.issuedCredentials[0].token
    const humanToken = svc.issuedCredentials[1].token

    // --- 1. HTTP REST: POST /v1/exec/authorizations (accept branch) ---
    const restReq = await fetch(`${svc.baseUrl}/v1/exec/authorizations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "http-req-1",
      },
      body: JSON.stringify({
        workspaceId: "ws-ms64-http",
        projectId: "proj-exec",
        authorizationId: "execauth-http-1",
        runId: fixture.runId,
        purpose: "HTTP REST HU stats calculation",
        expectedOutputs: {
          kind: "measurement",
          description: "Liver ROI voxel summary",
        },
        codeSource: SAMPLE_CODE,
        environmentLock: SAMPLE_ENV,
        inputScope: {
          inputRevisions: [fixture.volRef, fixture.segRef],
          allowedSegments: ["seg-liver"],
          roiBoundsIjk: [1, 5, 1, 5, 0, 4],
          readOnlyInputs: true,
          writeIntent: "read_only_stats",
        },
      }),
    })
    expect(restReq.status).toBe(200)
    const restReqJson = (await restReq.json()) as {
      ok: boolean
      data: unknown
    }
    expect(restReqJson.ok).toBe(true)
    expect(containsLocalFilesystemPath(JSON.stringify(restReqJson))).toBe(false)
    const reqOut = ExecRequestAuthorizationOutputSchema.parse(restReqJson.data)
    expect(reqOut.authorization.authorizationId).toBe("execauth-http-1")
    expect(reqOut.authorization.authorizationEffect).toBe(
      EXEC_AUTHORIZATION_EFFECT_NOTICE,
    )

    // --- 2. HTTP REST: Agent attempting human approval -> 403 HUMAN_APPROVER_REQUIRED ---
    const agentDecide = await fetch(
      `${svc.baseUrl}/v1/exec/authorizations/execauth-http-1/decide`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "http-agent-decide-forbidden",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms64-http",
          projectId: "proj-exec",
          decision: "approve",
        }),
      },
    )
    expect(agentDecide.status).toBe(403)
    const agentDecideBody = (await agentDecide.json()) as {
      ok: boolean
      error: { code: string; details?: { reason?: string } }
    }
    expect(agentDecideBody.ok).toBe(false)
    expect(agentDecideBody.error.code).toBe("PERMISSION_DENIED")
    expect(agentDecideBody.error.details?.reason).toBe("HUMAN_APPROVER_REQUIRED")

    // --- 3. HTTP REST: Human approves card ---
    const humanDecide = await fetch(
      `${svc.baseUrl}/v1/exec/authorizations/execauth-http-1/decide`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "http-human-approve-1",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms64-http",
          projectId: "proj-exec",
          decision: "approve",
          reason: "Reviewed verbatim Python script",
          expectedBindingDigestSha256:
            reqOut.authorization.bindingDigestSha256,
        }),
      },
    )
    expect(humanDecide.status).toBe(200)
    const humanDecideJson = (await humanDecide.json()) as { data: unknown }
    const decOut = ExecDecideAuthorizationOutputSchema.parse(
      humanDecideJson.data,
    )
    expect(decOut.authorization.status).toBe("approved")
    expect(decOut.approvedHeadMutated).toBe(false)

    // --- 4. HTTP REST: Mutation mismatch fails closed with 403 EXEC_BINDING_MISMATCH ---
    const mutatedRun = await fetch(
      `${svc.baseUrl}/v1/exec/authorizations/execauth-http-1/run`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms64-http",
          projectId: "proj-exec",
          codeSource: `${SAMPLE_CODE}\nprint("mutated")`,
        }),
      },
    )
    expect(mutatedRun.status).toBe(403)
    const mutatedBody = (await mutatedRun.json()) as {
      error: { code: string; details?: { reason?: string } }
    }
    expect(mutatedBody.error.code).toBe("PERMISSION_DENIED")
    expect(mutatedBody.error.details?.reason).toBe("EXEC_BINDING_MISMATCH")

    // --- 5. Concurrent HTTP double-consume race: strictly 1 returns 200, 1 returns 403 ---
    const [raceA, raceB] = await Promise.all([
      fetch(`${svc.baseUrl}/v1/exec/authorizations/execauth-http-1/run`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms64-http",
          projectId: "proj-exec",
        }),
      }),
      fetch(`${svc.baseUrl}/v1/exec/authorizations/execauth-http-1/run`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms64-http",
          projectId: "proj-exec",
        }),
      }),
    ])
    const statuses = [raceA.status, raceB.status].sort((a, b) => a - b)
    expect(statuses).toEqual([200, 403])
    expect(mockAdapter.invocations).toHaveLength(1)

    const winnerRes = raceA.status === 200 ? raceA : raceB
    const loserRes = raceA.status === 403 ? raceA : raceB
    const winnerOut = ExecRunOutputSchema.parse(
      ((await winnerRes.json()) as { data: unknown }).data,
    )
    expect(winnerOut.authorization.status).toBe("consumed")
    expect(winnerOut.receipt.status).toBe("succeeded")
    expect(winnerOut.approvedHeadMutated).toBe(false)

    const loserBody = (await loserRes.json()) as {
      error: { details?: { reason?: string } }
    }
    expect(loserBody.error.details?.reason).toBe(
      "EXEC_AUTHORIZATION_ALREADY_CONSUMED",
    )

    // --- 6. HTTP GET inspect & list parity ---
    const restInspect = await fetch(
      `${svc.baseUrl}/v1/exec/authorizations/execauth-http-1?workspaceId=ws-ms64-http&projectId=proj-exec`,
      { headers: { Authorization: `Bearer ${humanToken}` } },
    )
    expect(restInspect.status).toBe(200)
    const restInspectOut = ExecInspectAuthorizationOutputSchema.parse(
      ((await restInspect.json()) as { data: unknown }).data,
    )
    expect(restInspectOut.authorization.status).toBe("consumed")
    expect(restInspectOut.authorization.executionReceipt?.executionId).toBe(
      winnerOut.receipt.executionId,
    )

    const restList = await fetch(
      `${svc.baseUrl}/v1/exec/authorizations?workspaceId=ws-ms64-http&projectId=proj-exec&runId=${fixture.runId}`,
      { headers: { Authorization: `Bearer ${humanToken}` } },
    )
    expect(restList.status).toBe(200)
    const restListOut = ExecListAuthorizationsOutputSchema.parse(
      ((await restList.json()) as { data: unknown }).data,
    )
    expect(restListOut.totalCount).toBe(1)

    // --- 7. TypeScript SDK: reject branch & unavailable branch ---
    const agentSdk = createClient({
      baseUrl: svc.baseUrl,
      token: agentToken,
      workspaceId: "ws-ms64-http",
      projectId: "proj-exec",
    }).projects.open("proj-exec")

    const humanSdk = createClient({
      baseUrl: svc.baseUrl,
      token: humanToken,
      workspaceId: "ws-ms64-http",
      projectId: "proj-exec",
    }).projects.open("proj-exec")

    const rejReq = await agentSdk.exec.requestAuthorization({
      authorizationId: "execauth-sdk-rej",
      runId: fixture.runId,
      purpose: "SDK reject branch verification",
      expectedOutputs: { kind: "summary", description: "Summary" },
      codeSource: SAMPLE_CODE,
      environmentLock: SAMPLE_ENV,
      inputScope: {
        inputRevisions: [fixture.volRef],
        allowedSegments: ["seg-liver"],
        readOnlyInputs: true,
        writeIntent: "read_only_stats",
      },
      idempotencyKey: "sdk-req-rej-1",
    })
    const rejDec = await humanSdk.exec.decideAuthorization({
      authorizationId: rejReq.authorization.authorizationId,
      decision: "reject",
      reason: "Rejected during SDK review",
      idempotencyKey: "sdk-dec-rej-1",
    })
    expect(rejDec.authorization.status).toBe("rejected")
    expect(rejDec.authorization.codeSource).toBe(SAMPLE_CODE)
    expect(rejDec.authorization.executionReceipt).toBeNull()

    await expect(
      agentSdk.exec.run({ authorizationId: "execauth-sdk-rej" }),
    ).rejects.toThrow(MedicalSpatialApiError)

    // Switch adapter to unavailable -> SDK request saves draft_only, SDK run gets 503 WORKER_UNAVAILABLE
    mockAdapter.setMode("unavailable", "Sandbox disabled in HTTP test")
    const unavailReq = await agentSdk.exec.requestAuthorization({
      authorizationId: "execauth-sdk-unavail",
      runId: fixture.runId,
      purpose: "SDK unavailable branch verification",
      expectedOutputs: { kind: "summary", description: "Summary" },
      codeSource: SAMPLE_CODE,
      environmentLock: SAMPLE_ENV,
      inputScope: {
        inputRevisions: [fixture.volRef],
        allowedSegments: ["seg-liver"],
        readOnlyInputs: true,
        writeIntent: "read_only_stats",
      },
      idempotencyKey: "sdk-req-unavail-1",
    })
    expect(unavailReq.authorization.status).toBe("draft_only")
    expect(unavailReq.authorization.executorAvailability).toBe("unavailable")
    await expect(
      agentSdk.exec.run({ authorizationId: "execauth-sdk-unavail" }),
    ).rejects.toMatchObject({ code: "WORKER_UNAVAILABLE", httpStatus: 503 })
    mockAdapter.setMode("accept")

    // --- 8. Real CLI Subprocess Parity: medical exec request -> decide -> inspect -> list -> run ---
    const cliEnvAgent = {
      MS_SERVICE_URL: svc.baseUrl,
      MS_TOKEN: agentToken,
      MS_WORKSPACE_ID: "ws-ms64-http",
      MS_PROJECT_ID: "proj-exec",
    }
    const cliEnvHuman = {
      ...cliEnvAgent,
      MS_TOKEN: humanToken,
    }

    const cliReq = await runCliSubprocess(
      [
        "exec",
        "request",
        "--run",
        fixture.runId,
        "--auth-id",
        "execauth-cli-1",
        "--purpose",
        "CLI E2E calculation",
        "--code",
        SAMPLE_CODE,
        "--env-lock-json",
        JSON.stringify(SAMPLE_ENV),
        "--input-scope-json",
        JSON.stringify({
          inputRevisions: [fixture.volRef],
          allowedSegments: ["seg-liver"],
          readOnlyInputs: true,
          writeIntent: "read_only_stats",
        }),
        "--expected-outputs-json",
        JSON.stringify({ kind: "measurement", description: "CLI summary" }),
        "--idempotency-key",
        "cli-req-1",
        "--json",
      ],
      cliEnvAgent,
    )
    expect(cliReq.exitCode).toBe(0)
    const cliReqParsed = JSON.parse(cliReq.stdout) as {
      ok: boolean
      data: { authorization: { authorizationId: string; status: string } }
    }
    expect(cliReqParsed.ok).toBe(true)
    expect(cliReqParsed.data.authorization.authorizationId).toBe(
      "execauth-cli-1",
    )
    expect(cliReqParsed.data.authorization.status).toBe("pending")

    const cliDec = await runCliSubprocess(
      [
        "exec",
        "decide",
        "execauth-cli-1",
        "--decision",
        "approve",
        "--reason",
        "Approved via CLI",
        "--idempotency-key",
        "cli-dec-1",
        "--json",
      ],
      cliEnvHuman,
    )
    expect(cliDec.exitCode).toBe(0)
    const cliDecParsed = JSON.parse(cliDec.stdout) as {
      ok: boolean
      data: { authorization: { status: string } }
    }
    expect(cliDecParsed.data.authorization.status).toBe("approved")

    const cliRun = await runCliSubprocess(
      ["exec", "run", "execauth-cli-1", "--json"],
      cliEnvAgent,
    )
    expect(cliRun.exitCode).toBe(0)
    const cliRunParsed = JSON.parse(cliRun.stdout) as {
      ok: boolean
      data: {
        authorization: { status: string }
        receipt: { status: string; exitCode: number }
      }
    }
    expect(cliRunParsed.data.authorization.status).toBe("consumed")
    expect(cliRunParsed.data.receipt.status).toBe("succeeded")
    expect(cliRunParsed.data.receipt.exitCode).toBe(0)

    const cliList = await runCliSubprocess(
      ["exec", "list", "--run", fixture.runId, "--json"],
      cliEnvHuman,
    )
    expect(cliList.exitCode).toBe(0)
    const cliListParsed = JSON.parse(cliList.stdout) as {
      ok: boolean
      data: { totalCount: number }
    }
    expect(cliListParsed.data.totalCount).toBe(4)

    // --- 8b. B3 regression: optional idempotencyKey parity across HTTP REST, SDK & CLI on exec.run ---
    const idemCard = await agentSdk.exec.requestAuthorization({
      authorizationId: "execauth-idem-rest",
      runId: fixture.runId,
      purpose: "B3 idempotencyKey parity test on REST / SDK / CLI",
      expectedOutputs: { kind: "summary", description: "Summary" },
      codeSource: SAMPLE_CODE,
      environmentLock: SAMPLE_ENV,
      inputScope: {
        inputRevisions: [fixture.volRef],
        allowedSegments: ["seg-liver"],
        readOnlyInputs: true,
        writeIntent: "read_only_stats",
      },
      idempotencyKey: "req-idem-rest",
    })
    await humanSdk.exec.decideAuthorization({
      authorizationId: idemCard.authorization.authorizationId,
      decision: "approve",
      idempotencyKey: "dec-idem-rest",
    })

    const callsBeforeRestIdem = mockAdapter.invocations.length
    const restIdemFirst = await fetch(
      `${svc.baseUrl}/v1/exec/authorizations/execauth-idem-rest/run`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "idem-exec-run-shared",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms64-http",
          projectId: "proj-exec",
        }),
      },
    )
    expect(restIdemFirst.status).toBe(200)
    const restIdemFirstBody = (await restIdemFirst.json()) as {
      ok: boolean
      replayed?: boolean
      data: { receipt: { executionId: string } }
    }
    expect(restIdemFirstBody.ok).toBe(true)
    expect(restIdemFirstBody.replayed).toBe(false)
    expect(mockAdapter.invocations.length).toBe(callsBeforeRestIdem + 1)

    // Same-key retry over HTTP REST -> 200 replayed: true, adapter NOT re-invoked!
    const restIdemReplay = await fetch(
      `${svc.baseUrl}/v1/exec/authorizations/execauth-idem-rest/run`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "idem-exec-run-shared",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms64-http",
          projectId: "proj-exec",
        }),
      },
    )
    expect(restIdemReplay.status).toBe(200)
    const restIdemReplayBody = (await restIdemReplay.json()) as {
      ok: boolean
      replayed?: boolean
      data: { receipt: { executionId: string } }
    }
    expect(restIdemReplayBody.replayed).toBe(true)
    expect(restIdemReplayBody.data.receipt.executionId).toBe(
      restIdemFirstBody.data.receipt.executionId,
    )
    expect(mockAdapter.invocations.length).toBe(callsBeforeRestIdem + 1)

    // Same-key retry via SDK -> replayed: true, exact same executionId!
    const sdkIdemReplay = await agentSdk.exec.run({
      authorizationId: "execauth-idem-rest",
      idempotencyKey: "idem-exec-run-shared",
    })
    expect(sdkIdemReplay.replayed).toBe(true)
    expect(sdkIdemReplay.receipt.executionId).toBe(
      restIdemFirstBody.data.receipt.executionId,
    )
    expect(mockAdapter.invocations.length).toBe(callsBeforeRestIdem + 1)

    // Same-key retry via CLI -> exitCode 0, replayed: true!
    const cliIdemReplay = await runCliSubprocess(
      [
        "exec",
        "run",
        "execauth-idem-rest",
        "--idempotency-key",
        "idem-exec-run-shared",
        "--json",
      ],
      cliEnvAgent,
    )
    expect(cliIdemReplay.exitCode).toBe(0)
    const cliIdemParsed = JSON.parse(cliIdemReplay.stdout) as {
      data: { replayed: boolean; receipt: { executionId: string } }
    }
    expect(cliIdemParsed.data.replayed).toBe(true)
    expect(cliIdemParsed.data.receipt.executionId).toBe(
      restIdemFirstBody.data.receipt.executionId,
    )
    expect(mockAdapter.invocations.length).toBe(callsBeforeRestIdem + 1)

    // Distinct key (and omitted key) on REST -> 403 EXEC_AUTHORIZATION_ALREADY_CONSUMED!
    const restDistinctKey = await fetch(
      `${svc.baseUrl}/v1/exec/authorizations/execauth-idem-rest/run`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "idem-exec-run-different",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms64-http",
          projectId: "proj-exec",
        }),
      },
    )
    expect(restDistinctKey.status).toBe(403)
    const restDistinctBody = (await restDistinctKey.json()) as {
      error: { details?: { reason?: string } }
    }
    expect(restDistinctBody.error.details?.reason).toBe(
      "EXEC_AUTHORIZATION_ALREADY_CONSUMED",
    )
    expect(mockAdapter.invocations.length).toBe(callsBeforeRestIdem + 1)

    // --- 9. Full Service Restart / Reconnect queryability ---
    await svc.stop()
    svc = await startSvc()
    const newHumanToken = svc.issuedCredentials[1].token

    const cliInspectRestarted = await runCliSubprocess(
      ["exec", "inspect", "execauth-cli-1", "--json"],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: newHumanToken,
        MS_WORKSPACE_ID: "ws-ms64-http",
        MS_PROJECT_ID: "proj-exec",
      },
    )
    expect(cliInspectRestarted.exitCode).toBe(0)
    const restartedParsed = JSON.parse(cliInspectRestarted.stdout) as {
      data: {
        authorization: {
          status: string
          decidedBy: string
          codeSource: string
          executionReceipt: { status: string } | null
        }
      }
    }
    expect(restartedParsed.data.authorization.status).toBe("consumed")
    expect(restartedParsed.data.authorization.decidedBy).toBe("human-reviewer")
    expect(restartedParsed.data.authorization.codeSource).toBe(SAMPLE_CODE)
    expect(restartedParsed.data.authorization.executionReceipt?.status).toBe(
      "succeeded",
    )

    // Confirm approvedHead was NEVER mutated
    const restartedStore =
      svc.workspaceRegistry.getMountedWorkspace("ws-ms64-http").store
    expect(restartedStore.getApprovedHead("seg-liver-mask")).toBeNull()
    expect(restartedStore.verifyWorkspace().ok).toBe(true)
  }, 30_000)
})
