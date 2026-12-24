import { mkdtempSync, rmSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  type AuthPrincipal,
  EXEC_AUTHORIZATION_EFFECT_NOTICE,
  ExecAuthorizationCardSchema,
  ExecDecideAuthorizationOutputSchema,
  ExecInspectAuthorizationOutputSchema,
  ExecListAuthorizationsOutputSchema,
  ExecRequestAuthorizationOutputSchema,
  ExecRunOutputSchema,
  type RegularGrid,
  ResearchRunBudgetSchema,
  RunArchiveOutputSchema,
  RunInspectOutputSchema,
  RunReplayOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SegmentationPayload,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  CoreStoreError,
  MockResearchExecutorAdapter,
  OperationRegistry,
  WorkspaceStore,
  computeExecBindingDigest,
  computeExecCodeSha256,
  registerDefaultCoreOperations,
  sha256Bytes,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
    } catch {
      // ignore close errors on already-closed stores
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
    allowedWorkspaces: ["ws-ms64"],
    allowedProjects: ["ws-ms64:*"],
    permissions: ALL_PERMS,
    ...overrides,
  }
}

function makeGrid(frameId = "frame-ms64"): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [16, 16, 8],
    voxelToWorld: [
      1, 0, 0, -8,
      0, 1, 0, -8,
      0, 0, 2, -8,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

const SAMPLE_PYTHON_CODE = [
  "import numpy as np",
  "",
  "def compute_hu_summary(volume_roi, mask_roi):",
  "    voxels = volume_roi[mask_roi > 0]",
  "    return {'count': int(voxels.size), 'mean_hu': float(voxels.mean())}",
].join("\n")

const SAMPLE_ENV_LOCK = {
  runtimeName: "research-python-sandbox",
  lockfileSha256: "a".repeat(64),
  pythonVersion: "3.12.9",
  packagesSummary: ["numpy==2.2.4", "scipy==1.15.2"],
}

const SAMPLE_BUDGET = {
  maxDurationMs: 15_000,
  maxMemoryBytes: 256 * 1024 * 1024,
  maxCpuCores: 2,
  maxOutputBytes: 4 * 1024 * 1024,
  networkDisabled: true as const,
}

function makeSyntheticSegmentationPayload(
  grid: RegularGrid,
  volumeId: string,
): SegmentationPayload {
  const segGrid: RegularGrid = { ...grid, dtype: "uint8" }
  const zeroDigest = "0".repeat(64)
  const zSlices = grid.dimensionsXYZ[2]
  const makeSeg = (id: string, num: number, label: string) => ({
    segmentId: id,
    segmentNumber: num,
    label,
    voxelCount: 0,
    volumeMm3: 0,
    volumeMl: 0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    sliceDigestsSha256: Array.from({ length: zSlices }, () => zeroDigest),
    logicalMaskSha256: zeroDigest,
    objectDigestSha256: zeroDigest,
    checkpointIndex: {
      schemaVersion: SCHEMA_VERSION,
      encodingVersion: 1 as const,
      codec: "zstd" as const,
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber: num,
      segmentLabel: label,
      referenceGrid: segGrid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0] as [number, number, number],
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
    zeroFilledSliceCount: zSlices,
    sourceFrameCount: 0,
    sourceSopReferences: [],
  })

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    targetVolume: { id: volumeId, revision: 1 },
    grid: segGrid,
    regularGrid: segGrid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: null,
    segmentCount: 2,
    segments: [
      makeSeg("seg-liver", 1, "Liver"),
      makeSeg("seg-spleen", 2, "Spleen"),
    ],
    overlapSummary: [],
    contentDigestSha256: zeroDigest,
    segmentationLogicalDigestSha256: zeroDigest,
  }
}

function seedProjectWithVolumeSegAndRun(
  store: WorkspaceStore,
  projectId: string,
  options?: {
    volumeId?: string
    segId?: string
    runId?: string
    commentGrantId?: string
  },
) {
  store.createProject({ projectId, name: `Project ${projectId}` })
  const grid = makeGrid(`frame-${projectId}`)
  const volBytes = new Uint8Array(16 * 16 * 8 * 2)
  const volId = options?.volumeId ?? `vol-${projectId}`
  const segId = options?.segId ?? `seg-${projectId}`

  const vol = store.putVolume({
    projectId,
    artifactId: volId,
    name: "CT Volume",
    actorId: "seed-actor",
    idempotencyKey: `seed-vol-${projectId}-${volId}`,
    grid,
    bytes: volBytes,
    intensityUnit: "HU",
  })

  const segPayload = makeSyntheticSegmentationPayload(grid, volId)
  const seg = store.putArtifact({
    projectId,
    artifactId: segId,
    kind: "segmentation",
    name: "Liver & Spleen Seg",
    actorId: "seed-actor",
    operationName: "segmentation.import",
    mediaType: "application/json",
    bytes: new TextEncoder().encode(JSON.stringify(segPayload)),
    idempotencyKey: `seed-seg-${projectId}-${segId}`,
    spatial: grid.spatial,
    payload: segPayload as unknown as Record<string, unknown>,
    sources: [{ id: volId, revision: vol.revision.revision }],
  })

  const runId = options?.runId ?? `run-${projectId}`
  const createdRun = store.createResearchRun({
    runId,
    projectId,
    title: `Research run ${runId}`,
    question: "Compute liver ROI HU statistics",
    initiatorActorId: "researcher-1",
    initiatorActorType: "human",
    inputRevisions: [
      {
        role: "volume",
        artifact: { id: volId, revision: 1 },
        kind: "volume",
        contentSha256: vol.revision.contentSha256,
        segmentIds: [],
      },
      {
        role: "segmentation",
        artifact: { id: segId, revision: 1 },
        kind: "segmentation",
        contentSha256: seg.revision.contentSha256,
        segmentIds: ["seg-liver"],
      },
    ],
    commentId: null,
    deliveryId: null,
    commentGrantId: options?.commentGrantId ?? null,
    budget: ResearchRunBudgetSchema.parse({}),
    idempotencyKey: `seed-run-${runId}`,
    inputHash: sha256Bytes(new TextEncoder().encode(`seed-run-${runId}`)),
    operationVersion: "1.0.0",
    buildOutput: (r) => ({ run: r.run }),
  })

  return {
    volRef: { id: volId, revision: 1 },
    volSha: vol.revision.contentSha256,
    segRef: { id: segId, revision: 1 },
    segSha: seg.revision.contentSha256,
    runId: createdRun.run.runId,
  }
}

async function expectCoreError(
  promise: Promise<unknown>,
  expectedCode: string,
  expectedReason?: string,
): Promise<CoreStoreError> {
  try {
    await promise
    throw new Error(`Expected CoreStoreError(${expectedCode}) but resolved`)
  } catch (err) {
    expect(err).toBeInstanceOf(CoreStoreError)
    const coreErr = err as CoreStoreError
    expect(coreErr.code).toBe(expectedCode)
    if (expectedReason !== undefined) {
      expect(coreErr.details?.reason).toBe(expectedReason)
    }
    return coreErr
  }
}

describe("MS-64 (EXEC-01.a) Research Execution Authorization Card & One-Shot CAS", () => {
  it("migrates a live pre-existing v8 workspace DB to v9 (v9_research_exec_auth) and passes verifyWorkspace()", () => {
    const wsDir = makeTempDir("ms64-mig-v8-v9-")

    // 1. Seed a real v8 workspace with project, volume, segmentation, and research run
    const v8 = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
      targetSchemaVersion: 8,
    })
    const seeded = seedProjectWithVolumeSegAndRun(v8, "proj-v8")
    expect(v8.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(8)
    expect(v8.getWorkspaceInfo().appliedMigrations.map((m) => m.version)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8],
    )
    v8.close()

    // 2. Reopen at current v9 -> automatic forward migration v8 -> v9
    const v9 = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
    })
    openStores.push(v9)

    expect(CURRENT_STORE_SCHEMA_VERSION).toBe(12)
    const info = v9.getWorkspaceInfo()
    expect(info.sqlite.schemaUserVersion).toBe(12)
    expect(info.appliedMigrations.map((m) => m.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ])
    expect(info.appliedMigrations[8]?.name).toBe("v9_research_exec_auth")
    expect(info.appliedMigrations[9]?.name).toBe("v10_project_import_provenance")

    // Pre-existing v8 records survive intact
    expect(v9.getProject("proj-v8")?.projectId).toBe("proj-v8")
    expect(v9.getRevision(seeded.volRef)?.contentSha256).toBe(seeded.volSha)
    expect(v9.getResearchRun(seeded.runId)?.status).toBe("running")

    // Live SQLite integrity + foreign keys + assets verification
    const report = v9.verifyWorkspace()
    expect(report.ok).toBe(true)
    expect(report.sqliteIntegrityOk).toBe(true)
    expect(report.foreignKeysOk).toBe(true)
    expect(report.schemaUserVersion).toBe(12)
  })

  it("cryptographically binds all card fields (AC1) and fails closed (403 EXEC_BINDING_MISMATCH) on ANY mutation (AC2)", async () => {
    const wsDir = makeTempDir("ms64-binding-")
    let nowMs = Date.parse("2026-12-16T10:00:00.000Z")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
      now: () => new Date(nowMs).toISOString(),
    })
    openStores.push(store)

    const seeded = seedProjectWithVolumeSegAndRun(store, "proj-a")
    const mockAdapter = new MockResearchExecutorAdapter({ mode: "accept" })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        researchExecutorAdapter: mockAdapter,
        nowMs: () => nowMs,
        now: () => new Date(nowMs).toISOString(),
      },
    )

    const agent = makePrincipal("agent-researcher", { actorType: "agent" })
    const human = makePrincipal("dr-reviewer", { actorType: "human" })

    // 1. Agent drafts & requests execution authorization
    const reqRes = await registry.execute({
      operationId: "exec.requestAuthorization",
      principal: agent,
      workspaceId: "ws-ms64",
      projectId: "proj-a",
      idempotencyKey: "req-binding-1",
      input: {
        authorizationId: "execauth-binding-1",
        runId: seeded.runId,
        purpose: "Calculate mean HU inside liver ROI",
        expectedOutputs: {
          kind: "measurement",
          description: "JSON summary of voxel count and mean HU",
        },
        codeSource: SAMPLE_PYTHON_CODE,
        environmentLock: SAMPLE_ENV_LOCK,
        inputScope: {
          inputRevisions: [seeded.volRef, seeded.segRef],
          allowedSegments: ["seg-liver"],
          roiBoundsIjk: [2, 10, 2, 10, 1, 5],
          roiBoundsLPS: { minLPS: [-6, -6, -6], maxLPS: [2, 2, 2] },
          readOnlyInputs: true,
          writeIntent: "read_only_stats",
        },
        resourceBudget: SAMPLE_BUDGET,
      },
    })
    expect(reqRes.kind).toBe("sync")
    const reqOut = ExecRequestAuthorizationOutputSchema.parse(
      reqRes.kind === "sync" ? reqRes.response.data : null,
    )
    const card = ExecAuthorizationCardSchema.parse(reqOut.authorization)

    // AC1: Reviewer sees verbatim source, purpose, inputs, environment, expectedOutputs, authorizationEffect, digests
    expect(card.codeSource).toBe(SAMPLE_PYTHON_CODE)
    expect(card.codeSha256).toBe(computeExecCodeSha256(SAMPLE_PYTHON_CODE).sha256)
    expect(card.environmentLock).toEqual(SAMPLE_ENV_LOCK)
    expect(card.purpose).toBe("Calculate mean HU inside liver ROI")
    expect(card.expectedOutputs).toEqual({
      kind: "measurement",
      description: "JSON summary of voxel count and mean HU",
    })
    expect(card.authorizationEffect).toBe(EXEC_AUTHORIZATION_EFFECT_NOTICE)
    expect(card.inputScope.readOnlyInputs).toBe(true)
    expect(card.inputScope.writeIntent).toBe("read_only_stats")
    expect(card.inputScope.allowedSegments).toEqual(["seg-liver"])
    expect(card.inputScope.roiBoundsIjk).toEqual([2, 10, 2, 10, 1, 5])
    expect(card.inputScope.roiBoundsLPS).toEqual({
      minLPS: [-6, -6, -6],
      maxLPS: [2, 2, 2],
    })
    expect(card.inputScope.inputRevisions).toHaveLength(2)
    expect(card.resourceBudget).toEqual(SAMPLE_BUDGET)
    expect(card.bindingDigestSha256).toBe(
      computeExecBindingDigest({
        projectId: "proj-a",
        runId: seeded.runId,
        codeSha256: card.codeSha256,
        lockfileSha256: SAMPLE_ENV_LOCK.lockfileSha256,
        inputScope: card.inputScope,
        resourceBudget: card.resourceBudget,
      }),
    )
    expect(card.status).toBe("pending")
    expect(card.executorAvailability).toBe("available")
    expect(card.approvedHeadMutated).toBe(false)
    expect(containsLocalFilesystemPath(JSON.stringify(card))).toBe(false)

    // 2. Human reviewer approves card
    const decRes = await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-a",
      idempotencyKey: "dec-binding-1",
      input: {
        authorizationId: card.authorizationId,
        decision: "approve",
        reason: "Verified read-only HU script and ROI bounds",
        expectedBindingDigestSha256: card.bindingDigestSha256,
      },
    })
    const decOut = ExecDecideAuthorizationOutputSchema.parse(
      decRes.kind === "sync" ? decRes.response.data : null,
    )
    expect(decOut.authorization.status).toBe("approved")
    expect(decOut.approvedHeadMutated).toBe(false)

    // 3. Complete mutation invalidation matrix -> EVERY mutation fails closed with 403 EXEC_BINDING_MISMATCH
    const mutationCases: Array<{
      name: string
      input: Record<string, unknown>
    }> = [
      {
        name: "code mutation",
        input: { codeSource: `${SAMPLE_PYTHON_CODE}\n# tampered` },
      },
      {
        name: "environment lock mutation",
        input: {
          environmentLock: {
            ...SAMPLE_ENV_LOCK,
            lockfileSha256: "b".repeat(64),
          },
        },
      },
      {
        name: "allowedSegments mutation",
        input: {
          inputScope: {
            inputRevisions: [seeded.volRef, seeded.segRef],
            allowedSegments: ["seg-liver", "seg-spleen"],
            roiBoundsIjk: [2, 10, 2, 10, 1, 5],
            roiBoundsLPS: { minLPS: [-6, -6, -6], maxLPS: [2, 2, 2] },
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      },
      {
        name: "ROI voxel bounds mutation",
        input: {
          inputScope: {
            inputRevisions: [seeded.volRef, seeded.segRef],
            allowedSegments: ["seg-liver"],
            roiBoundsIjk: [0, 16, 0, 16, 0, 8],
            roiBoundsLPS: { minLPS: [-6, -6, -6], maxLPS: [2, 2, 2] },
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      },
      {
        name: "input revisions subset mutation",
        input: {
          inputScope: {
            inputRevisions: [seeded.volRef],
            allowedSegments: ["seg-liver"],
            roiBoundsIjk: [2, 10, 2, 10, 1, 5],
            roiBoundsLPS: { minLPS: [-6, -6, -6], maxLPS: [2, 2, 2] },
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      },
      {
        name: "resource budget duration mutation",
        input: {
          resourceBudget: {
            ...SAMPLE_BUDGET,
            maxDurationMs: 60_000,
          },
        },
      },
      {
        name: "writeIntent escalation mutation",
        input: { writeIntent: "draft_candidate" },
      },
      {
        name: "tampered expectedBindingDigestSha256",
        input: { expectedBindingDigestSha256: "f".repeat(64) },
      },
    ]

    for (const tc of mutationCases) {
      await expectCoreError(
        registry.execute({
          operationId: "exec.run",
          principal: agent,
          workspaceId: "ws-ms64",
          projectId: "proj-a",
          input: {
            authorizationId: card.authorizationId,
            ...tc.input,
          },
        }),
        "PERMISSION_DENIED",
        "EXEC_BINDING_MISMATCH",
      )
    }

    // Adapter was NEVER invoked by any tampered payload
    expect(mockAdapter.invocations).toHaveLength(0)

    // Matching untouched payload executes cleanly once
    const runRes = await registry.execute({
      operationId: "exec.run",
      principal: agent,
      workspaceId: "ws-ms64",
      projectId: "proj-a",
      input: {
        authorizationId: card.authorizationId,
        expectedBindingDigestSha256: card.bindingDigestSha256,
        codeSource: SAMPLE_PYTHON_CODE,
        environmentLock: SAMPLE_ENV_LOCK,
        resourceBudget: SAMPLE_BUDGET,
      },
    })
    const runOut = ExecRunOutputSchema.parse(
      runRes.kind === "sync" ? runRes.response.data : null,
    )
    expect(runOut.authorization.status).toBe("consumed")
    expect(runOut.receipt.status).toBe("succeeded")
    expect(runOut.receipt.exitCode).toBe(0)
    expect(runOut.approvedHeadMutated).toBe(false)
    expect(mockAdapter.invocations).toHaveLength(1)
  })

  it("enforces strict atomic one-shot CAS under concurrent double-consume race plus expired, revoked, rejected, draft_only, and actor-mismatch refusal", async () => {
    const wsDir = makeTempDir("ms64-oneshot-")
    let nowMs = Date.parse("2026-12-16T11:00:00.000Z")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
      now: () => new Date(nowMs).toISOString(),
    })
    openStores.push(store)

    const seeded = seedProjectWithVolumeSegAndRun(store, "proj-race")
    const mockAdapter = new MockResearchExecutorAdapter({
      mode: "accept",
      delayMs: 15,
    })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        researchExecutorAdapter: mockAdapter,
        nowMs: () => nowMs,
        now: () => new Date(nowMs).toISOString(),
      },
    )

    const requester = makePrincipal("agent-alpha", { actorType: "agent" })
    const otherActor = makePrincipal("agent-beta", { actorType: "agent" })
    const human = makePrincipal("dr-approver", { actorType: "human" })

    const makeCard = async (
      authId: string,
      opts?: { ttlMs?: number; saveDraftOnly?: boolean },
    ) => {
      const res = await registry.execute({
        operationId: "exec.requestAuthorization",
        principal: requester,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        idempotencyKey: `idem-req-${authId}`,
        input: {
          authorizationId: authId,
          runId: seeded.runId,
          purpose: `Test card ${authId}`,
          expectedOutputs: { kind: "summary", description: "Mock summary" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [seeded.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
          resourceBudget: SAMPLE_BUDGET,
          ttlMs: opts?.ttlMs,
          saveDraftOnly: opts?.saveDraftOnly,
        },
      })
      return ExecRequestAuthorizationOutputSchema.parse(
        res.kind === "sync" ? res.response.data : null,
      ).authorization
    }

    // --- 1. Concurrent double-consume race: strictly 1 wins, 1 fails closed ---
    const raceCard = await makeCard("execauth-race")
    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-race",
      idempotencyKey: "dec-race",
      input: { authorizationId: raceCard.authorizationId, decision: "approve" },
    })

    // Actor mismatch before consumption fails closed without consuming!
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: otherActor,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        input: { authorizationId: raceCard.authorizationId },
      }),
      "PERMISSION_DENIED",
      "EXEC_ACTOR_MISMATCH",
    )

    // Fire 2 parallel calls simultaneously
    const raceResults = await Promise.allSettled([
      registry.execute({
        operationId: "exec.run",
        principal: requester,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        input: { authorizationId: raceCard.authorizationId },
      }),
      registry.execute({
        operationId: "exec.run",
        principal: requester,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        input: { authorizationId: raceCard.authorizationId },
      }),
    ])

    const fulfilled = raceResults.filter((r) => r.status === "fulfilled")
    const rejected = raceResults.filter((r) => r.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const raceErr = (rejected[0] as PromiseRejectedResult)
      .reason as CoreStoreError
    expect(raceErr).toBeInstanceOf(CoreStoreError)
    expect(raceErr.code).toBe("PERMISSION_DENIED")
    expect(raceErr.details?.reason).toBe("EXEC_AUTHORIZATION_ALREADY_CONSUMED")
    expect(mockAdapter.invocations).toHaveLength(1)

    // Subsequent reuse of consumed card also fails closed
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: requester,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        input: { authorizationId: raceCard.authorizationId },
      }),
      "PERMISSION_DENIED",
      "EXEC_AUTHORIZATION_ALREADY_CONSUMED",
    )
    expect(mockAdapter.invocations).toHaveLength(1)

    // --- 2. Expired card fails closed ---
    const expCard = await makeCard("execauth-exp", { ttlMs: 5_000 })
    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-race",
      idempotencyKey: "dec-exp",
      input: { authorizationId: expCard.authorizationId, decision: "approve" },
    })
    nowMs += 10_000 // Advance past expiresAt
    const inspectedExp = ExecInspectAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.inspectAuthorization",
          principal: human,
          workspaceId: "ws-ms64",
          projectId: "proj-race",
          input: { authorizationId: expCard.authorizationId },
        })
      ).response.data,
    )
    expect(inspectedExp.authorization.status).toBe("expired")

    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: requester,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        input: { authorizationId: expCard.authorizationId },
      }),
      "PERMISSION_DENIED",
      "EXEC_AUTHORIZATION_EXPIRED",
    )

    // --- 3. Revoked card fails closed ---
    const revCard = await makeCard("execauth-rev")
    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-race",
      idempotencyKey: "dec-rev-approve",
      input: { authorizationId: revCard.authorizationId, decision: "approve" },
    })
    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-race",
      idempotencyKey: "dec-rev-revoke",
      input: {
        authorizationId: revCard.authorizationId,
        decision: "revoke",
        reason: "Scope narrowed before execution",
      },
    })
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: requester,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        input: { authorizationId: revCard.authorizationId },
      }),
      "PERMISSION_DENIED",
      "EXEC_AUTHORIZATION_NOT_APPROVED",
    )

    // --- 4. Rejected card preserves draft, creates ZERO execution receipts, never invokes adapter ---
    const rejCard = await makeCard("execauth-rej")
    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-race",
      idempotencyKey: "dec-rej",
      input: {
        authorizationId: rejCard.authorizationId,
        decision: "reject",
        reason: "Use deterministic spatial.volume instead",
      },
    })
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: requester,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        input: { authorizationId: rejCard.authorizationId },
      }),
      "PERMISSION_DENIED",
      "EXEC_AUTHORIZATION_NOT_APPROVED",
    )
    const inspectedRej = ExecInspectAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.inspectAuthorization",
          principal: human,
          workspaceId: "ws-ms64",
          projectId: "proj-race",
          input: { authorizationId: rejCard.authorizationId },
        })
      ).response.data,
    )
    expect(inspectedRej.authorization.status).toBe("rejected")
    expect(inspectedRej.authorization.codeSource).toBe(SAMPLE_PYTHON_CODE)
    expect(inspectedRej.authorization.draftPreserved).toBe(true)
    expect(inspectedRej.authorization.executionReceipt).toBeNull()

    // --- 5. save_draft_only card preserves draft, zero execution records ---
    const draftCard = await makeCard("execauth-draft", { saveDraftOnly: false })
    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-race",
      idempotencyKey: "dec-draft-only",
      input: {
        authorizationId: draftCard.authorizationId,
        decision: "save_draft_only",
        reason: "Keep script for offline code review first",
      },
    })
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: requester,
        workspaceId: "ws-ms64",
        projectId: "proj-race",
        input: { authorizationId: draftCard.authorizationId },
      }),
      "PERMISSION_DENIED",
      "EXEC_AUTHORIZATION_NOT_APPROVED",
    )
    const inspectedDraft = ExecInspectAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.inspectAuthorization",
          principal: human,
          workspaceId: "ws-ms64",
          projectId: "proj-race",
          input: { authorizationId: draftCard.authorizationId },
        })
      ).response.data,
    )
    expect(inspectedDraft.authorization.status).toBe("draft_only")
    expect(inspectedDraft.authorization.codeSource).toBe(SAMPLE_PYTHON_CODE)
    expect(inspectedDraft.authorization.executionReceipt).toBeNull()
    expect(mockAdapter.invocations).toHaveLength(1) // Only the single winning race execution!
  })

  it("enforces human-only approval, reconnect persistence, ask-intent write isolation, and leaves approvedHead untouched", async () => {
    const wsDir = makeTempDir("ms64-governance-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
    })
    openStores.push(store)

    const seeded = seedProjectWithVolumeSegAndRun(store, "proj-gov")
    const mockAdapter = new MockResearchExecutorAdapter({ mode: "accept" })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      { researchExecutorAdapter: mockAdapter },
    )

    const human = makePrincipal("dr-human", { actorType: "human" })
    const agent = makePrincipal("agent-bot", { actorType: "agent" })
    const svc = makePrincipal("svc-worker", { actorType: "service" })

    // Create a spatial comment + dispatch an 'ask' intent commentGrant
    const cmtRes = await registry.execute({
      operationId: "comment.create",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-gov",
      idempotencyKey: "cmt-ask-1",
      input: {
        volume: seeded.volRef,
        target: seeded.segRef,
        segmentIds: ["seg-liver"],
        frameId: "frame-proj-gov",
        anchor: { kind: "point", pointLPS: [0, 0, 0] },
        message: "Check liver HU mean without modifying mask",
      },
    })
    const commentId = (
      cmtRes.response.data as { comment: { commentId: string } }
    ).comment.commentId

    const sendRes = await registry.execute({
      operationId: "comment.send",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-gov",
      idempotencyKey: "send-ask-1",
      input: {
        commentId,
        intent: "ask",
        targetSessionId: "sess-ask-1",
      },
    })
    const askGrantId = (
      sendRes.response.data as { grant: { grantId: string } }
    ).grant.grantId

    const askAgent = makePrincipal("agent-ask", {
      actorType: "agent",
      commentGrantId: askGrantId,
      allowedSegments: ["seg-liver"],
    })

    // Create a run bound to the ask grant
    const askRunRes = await registry.execute({
      operationId: "run.create",
      principal: askAgent,
      workspaceId: "ws-ms64",
      projectId: "proj-gov",
      idempotencyKey: "run-ask-1",
      input: {
        runId: "run-ask-gov",
        title: "Ask-intent read-only check",
        commentId,
        commentGrantId: askGrantId,
        inputRevisions: [{ role: "volume", artifact: seeded.volRef }],
      },
    })
    expect(askRunRes.kind).toBe("sync")

    // 1. Ask-intent commentGrant CANNOT request writeIntent="draft_candidate" -> 403 ASK_INTENT_READ_ONLY
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: askAgent,
        workspaceId: "ws-ms64",
        projectId: "proj-gov",
        idempotencyKey: "req-ask-write-denied",
        input: {
          runId: "run-ask-gov",
          purpose: "Attempt unauthorized draft write via ask grant",
          expectedOutputs: {
            kind: "draft-candidate",
            description: "Modified liver mask draft",
          },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [seeded.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "draft_candidate",
          },
        },
      }),
      "PERMISSION_DENIED",
      "ASK_INTENT_READ_ONLY",
    )

    // 2. Ask-intent commentGrant CAN request read_only_stats
    const askReqRes = await registry.execute({
      operationId: "exec.requestAuthorization",
      principal: askAgent,
      workspaceId: "ws-ms64",
      projectId: "proj-gov",
      idempotencyKey: "req-ask-ro-1",
      input: {
        authorizationId: "execauth-ask-ro",
        runId: "run-ask-gov",
        purpose: "Read-only liver HU summary",
        expectedOutputs: {
          kind: "measurement",
          description: "Read-only mean HU",
        },
        codeSource: SAMPLE_PYTHON_CODE,
        environmentLock: SAMPLE_ENV_LOCK,
        inputScope: {
          inputRevisions: [seeded.volRef],
          allowedSegments: ["seg-liver"],
          readOnlyInputs: true,
          writeIntent: "read_only_stats",
        },
      },
    })
    expect(askReqRes.kind).toBe("sync")

    // 3. Human-only approval enforcement: agent, service, and ask-grant principals ALL fail closed BEFORE idempotency
    for (const nonHuman of [agent, svc, askAgent]) {
      await expectCoreError(
        registry.execute({
          operationId: "exec.decideAuthorization",
          principal: nonHuman,
          workspaceId: "ws-ms64",
          projectId: "proj-gov",
          idempotencyKey: `dec-nonhuman-${nonHuman.actorId}`,
          input: {
            authorizationId: "execauth-ask-ro",
            decision: "approve",
          },
        }),
        "PERMISSION_DENIED",
      )
    }

    // Human approves cleanly
    const approved = ExecDecideAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.decideAuthorization",
          principal: human,
          workspaceId: "ws-ms64",
          projectId: "proj-gov",
          idempotencyKey: "dec-human-approve",
          input: {
            authorizationId: "execauth-ask-ro",
            decision: "approve",
            reason: "Read-only stat approved by clinician",
          },
        })
      ).response.data,
    )
    expect(approved.authorization.status).toBe("approved")
    expect(approved.authorization.decidedBy).toBe("dr-human")
    expect(approved.approvedHeadMutated).toBe(false)

    // 4. Reconnect/Restart persistence: close store and reopen fresh store + registry
    store.close()
    openStores.pop()

    const reopened = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
    })
    openStores.push(reopened)
    const reopenedRegistry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => reopened }),
      { researchExecutorAdapter: mockAdapter },
    )

    const inspectedAfterRestart = ExecInspectAuthorizationOutputSchema.parse(
      (
        await reopenedRegistry.execute({
          operationId: "exec.inspectAuthorization",
          principal: human,
          workspaceId: "ws-ms64",
          projectId: "proj-gov",
          input: { authorizationId: "execauth-ask-ro" },
        })
      ).response.data,
    )
    expect(inspectedAfterRestart.authorization.status).toBe("approved")
    expect(inspectedAfterRestart.authorization.decidedBy).toBe("dr-human")
    expect(inspectedAfterRestart.authorization.decisionReason).toBe(
      "Read-only stat approved by clinician",
    )
    expect(inspectedAfterRestart.authorization.codeSource).toBe(
      SAMPLE_PYTHON_CODE,
    )

    // Ask-agent executes after restart
    const executed = ExecRunOutputSchema.parse(
      (
        await reopenedRegistry.execute({
          operationId: "exec.run",
          principal: askAgent,
          workspaceId: "ws-ms64",
          projectId: "proj-gov",
          input: { authorizationId: "execauth-ask-ro" },
        })
      ).response.data,
    )
    expect(executed.authorization.status).toBe("consumed")
    expect(executed.approvedHeadMutated).toBe(false)

    // 5. Medical Review Separation: approvedHead on segmentation remains completely untouched (null)
    expect(reopened.getApprovedHead(seeded.segRef.id)).toBeNull()
    expect(reopened.listReviewRequests({ projectId: "proj-gov" })).toHaveLength(
      0,
    )
  })

  it("verifies MockResearchExecutorAdapter unavailable branch (request-time & run-time) and Research Run archive/replay audit lineage", async () => {
    const wsDir = makeTempDir("ms64-unavail-audit-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
    })
    openStores.push(store)

    const seeded = seedProjectWithVolumeSegAndRun(store, "proj-audit")
    const mockAdapter = new MockResearchExecutorAdapter({
      mode: "unavailable",
      unavailableReason:
        "Host OS container sandbox unavailable; draft export only.",
    })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      { researchExecutorAdapter: mockAdapter },
    )

    const researcher = makePrincipal("researcher-1", { actorType: "human" })

    // --- Branch 3A: Unavailable at request time -> saved as draft_only, execution & approval refused ---
    const unavailReq = ExecRequestAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.requestAuthorization",
          principal: researcher,
          workspaceId: "ws-ms64",
          projectId: "proj-audit",
          idempotencyKey: "req-unavail-1",
          input: {
            authorizationId: "execauth-unavail-1",
            runId: seeded.runId,
            purpose: "Draft script while sandbox unavailable",
            expectedOutputs: { kind: "summary", description: "Draft summary" },
            codeSource: SAMPLE_PYTHON_CODE,
            environmentLock: SAMPLE_ENV_LOCK,
            inputScope: {
              inputRevisions: [seeded.volRef],
              allowedSegments: ["seg-liver"],
              readOnlyInputs: true,
              writeIntent: "read_only_stats",
            },
          },
        })
      ).response.data,
    )
    expect(unavailReq.authorization.status).toBe("draft_only")
    expect(unavailReq.authorization.executorAvailability).toBe("unavailable")
    expect(unavailReq.authorization.codeSource).toBe(SAMPLE_PYTHON_CODE)
    expect(unavailReq.authorization.draftPreserved).toBe(true)
    expect(unavailReq.authorization.executionReceipt).toBeNull()

    // Approval refused cleanly while unavailable
    await expectCoreError(
      registry.execute({
        operationId: "exec.decideAuthorization",
        principal: researcher,
        workspaceId: "ws-ms64",
        projectId: "proj-audit",
        idempotencyKey: "dec-unavail-approve",
        input: {
          authorizationId: "execauth-unavail-1",
          decision: "approve",
        },
      }),
      "WORKER_UNAVAILABLE",
      "EXEC_EXECUTOR_UNAVAILABLE",
    )

    // Execution refused cleanly while unavailable; adapter NEVER called; zero receipts!
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: researcher,
        workspaceId: "ws-ms64",
        projectId: "proj-audit",
        input: { authorizationId: "execauth-unavail-1" },
      }),
      "WORKER_UNAVAILABLE",
      "EXEC_EXECUTOR_UNAVAILABLE",
    )
    expect(mockAdapter.invocations).toHaveLength(0)

    // --- Branch 3B: Available at approve, then becomes unavailable before run -> refuses cleanly, card NOT consumed ---
    mockAdapter.setMode("accept")
    const req2 = ExecRequestAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.requestAuthorization",
          principal: researcher,
          workspaceId: "ws-ms64",
          projectId: "proj-audit",
          idempotencyKey: "req-flip-1",
          input: {
            authorizationId: "execauth-flip-1",
            runId: seeded.runId,
            purpose: "Run after sandbox recovery",
            expectedOutputs: { kind: "measurement", description: "HU stats" },
            codeSource: SAMPLE_PYTHON_CODE,
            environmentLock: SAMPLE_ENV_LOCK,
            inputScope: {
              inputRevisions: [seeded.volRef],
              allowedSegments: ["seg-liver"],
              readOnlyInputs: true,
              writeIntent: "read_only_stats",
            },
          },
        })
      ).response.data,
    )
    expect(req2.authorization.status).toBe("pending")

    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: researcher,
      workspaceId: "ws-ms64",
      projectId: "proj-audit",
      idempotencyKey: "dec-flip-approve",
      input: { authorizationId: "execauth-flip-1", decision: "approve" },
    })

    // Sandbox goes down before exec.run
    mockAdapter.setMode("unavailable", "Sandbox daemon stopped before run")
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: researcher,
        workspaceId: "ws-ms64",
        projectId: "proj-audit",
        input: { authorizationId: "execauth-flip-1" },
      }),
      "WORKER_UNAVAILABLE",
      "EXEC_EXECUTOR_UNAVAILABLE",
    )
    expect(mockAdapter.invocations).toHaveLength(0)

    // Inspect shows live executorAvailability === 'unavailable', status still 'approved', zero receipts
    const inspectedDown = ExecInspectAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.inspectAuthorization",
          principal: researcher,
          workspaceId: "ws-ms64",
          projectId: "proj-audit",
          input: { authorizationId: "execauth-flip-1" },
        })
      ).response.data,
    )
    expect(inspectedDown.authorization.executorAvailability).toBe("unavailable")
    expect(inspectedDown.authorization.status).toBe("approved")
    expect(inspectedDown.authorization.executionReceipt).toBeNull()

    // Sandbox recovers -> one-shot execution now succeeds!
    mockAdapter.setMode("accept")
    const executed = ExecRunOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.run",
          principal: researcher,
          workspaceId: "ws-ms64",
          projectId: "proj-audit",
          input: { authorizationId: "execauth-flip-1" },
        })
      ).response.data,
    )
    expect(executed.authorization.status).toBe("consumed")
    expect(executed.receipt.status).toBe("succeeded")
    expect(mockAdapter.invocations).toHaveLength(1)

    // --- Research Run Audit Trail: run.inspect + run.archive + run.replay ---
    const runSnapshot = RunInspectOutputSchema.parse(
      (
        await registry.execute({
          operationId: "run.inspect",
          principal: researcher,
          workspaceId: "ws-ms64",
          projectId: "proj-audit",
          input: { runId: seeded.runId, includeEvents: true },
        })
      ).response.data,
    )
    const execOps = runSnapshot.events
      .filter((e) => e.operationId.startsWith("exec."))
      .map((e) => ({
        op: e.operationId,
        status: e.stepStatus,
        execAuthId: e.params.execAuthId,
      }))
    expect(execOps.length).toBeGreaterThanOrEqual(5)
    expect(
      execOps.some(
        (x) =>
          x.op === "exec.requestAuthorization" &&
          x.execAuthId === "execauth-flip-1",
      ),
    ).toBe(true)
    expect(
      execOps.some(
        (x) =>
          x.op === "exec.decideAuthorization" &&
          x.execAuthId === "execauth-flip-1",
      ),
    ).toBe(true)
    expect(
      execOps.some(
        (x) =>
          x.op === "exec.run" &&
          x.status === "failed" &&
          x.execAuthId === "execauth-flip-1",
      ),
    ).toBe(true)
    expect(
      execOps.some(
        (x) =>
          x.op === "exec.run" &&
          x.status === "succeeded" &&
          x.execAuthId === "execauth-flip-1",
      ),
    ).toBe(true)

    // Archive and Replay the run -> zero script re-execution & full authorization audit preserved!
    const archived = RunArchiveOutputSchema.parse(
      (
        await registry.execute({
          operationId: "run.archive",
          principal: researcher,
          workspaceId: "ws-ms64",
          projectId: "proj-audit",
          idempotencyKey: "archive-audit-1",
          input: { runId: seeded.runId, reason: "Audit exec authorization trail" },
        })
      ).response.data,
    )
    const replayed = RunReplayOutputSchema.parse(
      (
        await registry.execute({
          operationId: "run.replay",
          principal: researcher,
          workspaceId: "ws-ms64",
          projectId: "proj-audit",
          input: { runId: seeded.runId, manifest: archived.manifestRef },
        })
      ).response.data,
    )
    expect(replayed.sideEffects.scriptExecutions).toBe(0)
    expect(mockAdapter.invocations).toHaveLength(1) // Replay NEVER re-executes script!
    expect(
      replayed.steps.some(
        (s) =>
          s.operationId === "exec.decideAuthorization" &&
          s.params.bindingDigestSha256 === req2.authorization.bindingDigestSha256,
      ),
    ).toBe(true)
  })

  it("enforces D03 pre-idempotency cross-project and segment-scope authorization checks", async () => {
    const wsDir = makeTempDir("ms64-d03-scope-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
    })
    openStores.push(store)

    const projA = seedProjectWithVolumeSegAndRun(store, "proj-a")
    const projB = seedProjectWithVolumeSegAndRun(store, "proj-b")
    // Create a volume-only run in proj-a so liver-only specialist is authorized for the run itself
    const liverOnlyRun = store.createResearchRun({
      runId: "run-proj-a-liver",
      projectId: "proj-a",
      title: "Liver-only run",
      question: null,
      initiatorActorId: "liver-specialist",
      initiatorActorType: "human",
      inputRevisions: [
        {
          role: "volume",
          artifact: projA.volRef,
          kind: "volume",
          contentSha256: projA.volSha,
          segmentIds: [],
        },
      ],
      commentId: null,
      deliveryId: null,
      commentGrantId: null,
      budget: ResearchRunBudgetSchema.parse({}),
      idempotencyKey: "seed-run-proj-a-liver",
      inputHash: sha256Bytes(new TextEncoder().encode("seed-run-proj-a-liver")),
      operationVersion: "1.0.0",
      buildOutput: (r) => ({ run: r.run }),
    })
    const mockAdapter = new MockResearchExecutorAdapter({ mode: "accept" })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      { researchExecutorAdapter: mockAdapter },
    )

    const liverOnly = makePrincipal("liver-specialist", {
      actorType: "human",
      allowedProjects: ["proj-a"],
      allowedSegments: ["seg-liver"],
    })
    const adminBoth = makePrincipal("admin-both", {
      actorType: "human",
      allowedProjects: ["proj-a", "proj-b"],
    })

    // 1. Out-of-scope segment ('seg-spleen') rejected with 403 BEFORE idempotency
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: liverOnly,
        workspaceId: "ws-ms64",
        projectId: "proj-a",
        idempotencyKey: "req-seg-out",
        input: {
          runId: liverOnlyRun.run.runId,
          purpose: "Try reading unauthorized spleen segment",
          expectedOutputs: { kind: "summary", description: "Spleen stats" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [projA.volRef],
            allowedSegments: ["seg-spleen"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      }),
      "PERMISSION_DENIED",
      "SEGMENT_NOT_AUTHORIZED",
    )

    // 1b. Run pinning unauthorized segment ('seg-spleen') also fails closed with 403 BEFORE idempotency
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: liverOnly,
        workspaceId: "ws-ms64",
        projectId: "proj-a",
        idempotencyKey: "req-run-seg-out",
        input: {
          runId: projA.runId,
          purpose: "Try attaching to run pinning spleen segment",
          expectedOutputs: { kind: "summary", description: "Liver stats" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [projA.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      }),
      "PERMISSION_DENIED",
      "SEGMENT_NOT_AUTHORIZED",
    )

    // 2. Cross-project runId rejected with 403 BEFORE idempotency
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: adminBoth,
        workspaceId: "ws-ms64",
        projectId: "proj-a",
        idempotencyKey: "req-xproj-run",
        input: {
          runId: projB.runId,
          purpose: "Cross project run probe",
          expectedOutputs: { kind: "summary", description: "Cross project" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [projA.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      }),
      "PERMISSION_DENIED",
      "CROSS_PROJECT_RUN",
    )

    // 3. Cross-project inputRevision rejected with 403 BEFORE idempotency
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: adminBoth,
        workspaceId: "ws-ms64",
        projectId: "proj-a",
        idempotencyKey: "req-xproj-art",
        input: {
          runId: projA.runId,
          purpose: "Cross project artifact probe",
          expectedOutputs: { kind: "summary", description: "Cross project" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [projB.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      }),
      "PERMISSION_DENIED",
      "CROSS_PROJECT_ARTIFACT",
    )

    // 4. Create card in proj-a with seg-liver, verify cross-project inspect/decide/run fail closed
    const okReq = ExecRequestAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.requestAuthorization",
          principal: liverOnly,
          workspaceId: "ws-ms64",
          projectId: "proj-a",
          idempotencyKey: "req-liver-ok",
          input: {
            authorizationId: "execauth-liver-ok",
            runId: liverOnlyRun.run.runId,
            purpose: "Authorized liver stats",
            expectedOutputs: { kind: "summary", description: "Liver stats" },
            codeSource: SAMPLE_PYTHON_CODE,
            environmentLock: SAMPLE_ENV_LOCK,
            inputScope: {
              inputRevisions: [projA.volRef],
              allowedSegments: ["seg-liver"],
              readOnlyInputs: true,
              writeIntent: "read_only_stats",
            },
          },
        })
      ).response.data,
    )
    expect(okReq.authorization.authorizationId).toBe("execauth-liver-ok")

    // Replaying the SAME idempotencyKey after segment scope narrowed -> 403 BEFORE Step 2 idempotency!
    const revokedLiverPrincipal = makePrincipal("liver-specialist", {
      actorType: "human",
      allowedProjects: ["proj-a"],
      allowedSegments: ["seg-kidney"],
    })
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: revokedLiverPrincipal,
        workspaceId: "ws-ms64",
        projectId: "proj-a",
        idempotencyKey: "req-liver-ok",
        input: {
          authorizationId: "execauth-liver-ok",
          runId: liverOnlyRun.run.runId,
          purpose: "Authorized liver stats",
          expectedOutputs: { kind: "summary", description: "Liver stats" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [projA.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      }),
      "PERMISSION_DENIED",
      "SEGMENT_NOT_AUTHORIZED",
    )

    // Cross-project inspect fails closed with 403
    await expectCoreError(
      registry.execute({
        operationId: "exec.inspectAuthorization",
        principal: adminBoth,
        workspaceId: "ws-ms64",
        projectId: "proj-b",
        input: { authorizationId: "execauth-liver-ok" },
      }),
      "PERMISSION_DENIED",
      "CROSS_PROJECT_AUTHORIZATION",
    )

    // List filters out unauthorized segments cleanly
    const listed = ExecListAuthorizationsOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.listAuthorizations",
          principal: revokedLiverPrincipal,
          workspaceId: "ws-ms64",
          projectId: "proj-a",
          input: {},
        })
      ).response.data,
    )
    expect(listed.items).toHaveLength(0)
  })

  it("B1 regression: rejects comment-grant caller targeting unbound human runs or other-grant runs on requestAuthorization (fresh & reused key) and listAuthorizations", async () => {
    const wsDir = makeTempDir("ms64-b1-grant-iso-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
    })
    openStores.push(store)

    const seeded = seedProjectWithVolumeSegAndRun(store, "proj-b1")
    const mockAdapter = new MockResearchExecutorAdapter({ mode: "accept" })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      { researchExecutorAdapter: mockAdapter },
    )

    const human = makePrincipal("dr-owner", { actorType: "human" })

    // Create two distinct ask comment grants
    const createGrant = async (suffix: string) => {
      const cmt = await registry.execute({
        operationId: "comment.create",
        principal: human,
        workspaceId: "ws-ms64",
        projectId: "proj-b1",
        idempotencyKey: `b1-cmt-${suffix}`,
        input: {
          volume: seeded.volRef,
          target: seeded.segRef,
          segmentIds: ["seg-liver"],
          frameId: "frame-proj-b1",
          anchor: { kind: "point", pointLPS: [0, 0, 0] },
          message: `Comment ${suffix}`,
        },
      })
      const commentId = (
        cmt.response.data as { comment: { commentId: string } }
      ).comment.commentId
      const sent = await registry.execute({
        operationId: "comment.send",
        principal: human,
        workspaceId: "ws-ms64",
        projectId: "proj-b1",
        idempotencyKey: `b1-send-${suffix}`,
        input: {
          commentId,
          intent: "ask",
          targetSessionId: `sess-${suffix}`,
        },
      })
      return {
        commentId,
        grantId: (sent.response.data as { grant: { grantId: string } }).grant
          .grantId,
      }
    }

    const g1 = await createGrant("g1")
    const g2 = await createGrant("g2")

    const grant1Agent = makePrincipal("agent-g1", {
      actorType: "agent",
      commentGrantId: g1.grantId,
      allowedSegments: ["seg-liver"],
    })
    const grant2Agent = makePrincipal("agent-g2", {
      actorType: "agent",
      commentGrantId: g2.grantId,
      allowedSegments: ["seg-liver"],
    })

    // Create bound runs for g1 and g2, plus an unbound human run (seeded.runId has commentGrantId === null)
    const unboundHumanRun = store.createResearchRun({
      runId: "run-unbound-human",
      projectId: "proj-b1",
      title: "Unbound human run",
      question: null,
      initiatorActorId: "dr-owner",
      initiatorActorType: "human",
      inputRevisions: [
        {
          role: "volume",
          artifact: seeded.volRef,
          kind: "volume",
          contentSha256: seeded.volSha,
          segmentIds: [],
        },
      ],
      commentId: null,
      deliveryId: null,
      commentGrantId: null,
      budget: ResearchRunBudgetSchema.parse({}),
      idempotencyKey: "seed-run-unbound",
      inputHash: sha256Bytes(new TextEncoder().encode("seed-run-unbound")),
      operationVersion: "1.0.0",
      buildOutput: (r) => ({ run: r.run }),
    })

    await registry.execute({
      operationId: "run.create",
      principal: grant1Agent,
      workspaceId: "ws-ms64",
      projectId: "proj-b1",
      idempotencyKey: "b1-run-g1",
      input: {
        runId: "run-bound-g1",
        title: "Bound run G1",
        commentId: g1.commentId,
        commentGrantId: g1.grantId,
        inputRevisions: [{ role: "volume", artifact: seeded.volRef }],
      },
    })
    await registry.execute({
      operationId: "run.create",
      principal: grant2Agent,
      workspaceId: "ws-ms64",
      projectId: "proj-b1",
      idempotencyKey: "b1-run-g2",
      input: {
        runId: "run-bound-g2",
        title: "Bound run G2",
        commentId: g2.commentId,
        commentGrantId: g2.grantId,
        inputRevisions: [{ role: "volume", artifact: seeded.volRef }],
      },
    })

    // First commit a valid authorization on grant1's own bound run using key 'b1-committed-key'
    await registry.execute({
      operationId: "exec.requestAuthorization",
      principal: grant1Agent,
      workspaceId: "ws-ms64",
      projectId: "proj-b1",
      idempotencyKey: "b1-committed-key",
      input: {
        authorizationId: "execauth-b1-ok",
        runId: "run-bound-g1",
        purpose: "Authorized calculation on own bound run",
        expectedOutputs: { kind: "summary", description: "Summary" },
        codeSource: SAMPLE_PYTHON_CODE,
        environmentLock: SAMPLE_ENV_LOCK,
        inputScope: {
          inputRevisions: [seeded.volRef],
          allowedSegments: ["seg-liver"],
          readOnlyInputs: true,
          writeIntent: "read_only_stats",
        },
      },
    })

    // 1. Grant-bound caller targeting unbound human run with FRESH key -> 403 COMMENT_GRANT_MISMATCH
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: grant1Agent,
        workspaceId: "ws-ms64",
        projectId: "proj-b1",
        idempotencyKey: "b1-fresh-unbound-key",
        input: {
          runId: unboundHumanRun.run.runId,
          purpose: "Attempt binding to unbound human run",
          expectedOutputs: { kind: "summary", description: "Summary" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [seeded.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      }),
      "PERMISSION_DENIED",
      "COMMENT_GRANT_MISMATCH",
    )

    // 2. Grant-bound caller targeting unbound human run with REUSED committed key -> 403 BEFORE idempotency (NOT 409!)
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: grant1Agent,
        workspaceId: "ws-ms64",
        projectId: "proj-b1",
        idempotencyKey: "b1-committed-key",
        input: {
          runId: unboundHumanRun.run.runId,
          purpose: "Attempt binding to unbound human run with reused key",
          expectedOutputs: { kind: "summary", description: "Summary" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [seeded.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      }),
      "PERMISSION_DENIED",
      "COMMENT_GRANT_MISMATCH",
    )

    // 3. Unbound principal passing explicit input.commentGrantId on unbound run -> 403 COMMENT_GRANT_MISMATCH
    await expectCoreError(
      registry.execute({
        operationId: "exec.requestAuthorization",
        principal: human,
        workspaceId: "ws-ms64",
        projectId: "proj-b1",
        idempotencyKey: "b1-explicit-grant-on-unbound",
        input: {
          runId: unboundHumanRun.run.runId,
          commentGrantId: g1.grantId,
          purpose: "Explicit grant on unbound run",
          expectedOutputs: { kind: "summary", description: "Summary" },
          codeSource: SAMPLE_PYTHON_CODE,
          environmentLock: SAMPLE_ENV_LOCK,
          inputScope: {
            inputRevisions: [seeded.volRef],
            allowedSegments: ["seg-liver"],
            readOnlyInputs: true,
            writeIntent: "read_only_stats",
          },
        },
      }),
      "PERMISSION_DENIED",
      "COMMENT_GRANT_MISMATCH",
    )

    // 4. Grant-bound caller filtering exec.listAuthorizations by unbound run OR another grant's run -> 403 COMMENT_GRANT_MISMATCH
    await expectCoreError(
      registry.execute({
        operationId: "exec.listAuthorizations",
        principal: grant1Agent,
        workspaceId: "ws-ms64",
        projectId: "proj-b1",
        input: { runId: unboundHumanRun.run.runId },
      }),
      "PERMISSION_DENIED",
      "COMMENT_GRANT_MISMATCH",
    )
    await expectCoreError(
      registry.execute({
        operationId: "exec.listAuthorizations",
        principal: grant1Agent,
        workspaceId: "ws-ms64",
        projectId: "proj-b1",
        input: { runId: "run-bound-g2" },
      }),
      "PERMISSION_DENIED",
      "COMMENT_GRANT_MISMATCH",
    )

    // Own bound run lists cleanly
    const ownList = ExecListAuthorizationsOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.listAuthorizations",
          principal: grant1Agent,
          workspaceId: "ws-ms64",
          projectId: "proj-b1",
          input: { runId: "run-bound-g1" },
        })
      ).response.data,
    )
    expect(ownList.totalCount).toBe(1)
    expect(ownList.items[0]?.authorizationId).toBe("execauth-b1-ok")
  })

  it("B2 & crash-safety regression: rejects stored revision digest tampering and contradictory input pairs with 403 EXEC_BINDING_MISMATCH, and records failed receipt if adapter.execute() throws", async () => {
    const wsDir = makeTempDir("ms64-b2-tamper-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms64",
    })
    openStores.push(store)

    const seeded = seedProjectWithVolumeSegAndRun(store, "proj-b2")
    let throwInAdapter = false
    const mockAdapter = new MockResearchExecutorAdapter({
      mode: "accept",
      onExecute: () => {
        if (throwInAdapter) {
          throw new Error("Simulated sandbox crash inside isolated worker")
        }
      },
    })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      { researchExecutorAdapter: mockAdapter },
    )

    const agent = makePrincipal("agent-b2", { actorType: "agent" })
    const human = makePrincipal("human-b2", { actorType: "human" })

    const req = ExecRequestAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.requestAuthorization",
          principal: agent,
          workspaceId: "ws-ms64",
          projectId: "proj-b2",
          idempotencyKey: "b2-req-1",
          input: {
            authorizationId: "execauth-b2-1",
            runId: seeded.runId,
            purpose: "B2 binding gate test",
            expectedOutputs: { kind: "summary", description: "Summary" },
            codeSource: SAMPLE_PYTHON_CODE,
            environmentLock: SAMPLE_ENV_LOCK,
            inputScope: {
              inputRevisions: [seeded.volRef],
              allowedSegments: ["seg-liver"],
              readOnlyInputs: true,
              writeIntent: "read_only_stats",
            },
            resourceBudget: SAMPLE_BUDGET,
          },
        })
      ).response.data,
    )
    await registry.execute({
      operationId: "exec.decideAuthorization",
      principal: human,
      workspaceId: "ws-ms64",
      projectId: "proj-b2",
      idempotencyKey: "b2-dec-1",
      input: {
        authorizationId: req.authorization.authorizationId,
        decision: "approve",
      },
    })

    // 1. Contradictory pair: valid codeSource + mutated codeSha256 -> 403 EXEC_BINDING_MISMATCH
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: agent,
        workspaceId: "ws-ms64",
        projectId: "proj-b2",
        input: {
          authorizationId: "execauth-b2-1",
          codeSource: SAMPLE_PYTHON_CODE,
          codeSha256: "e".repeat(64),
        },
      }),
      "PERMISSION_DENIED",
      "EXEC_BINDING_MISMATCH",
    )

    // 2. Contradictory pair: mutated environmentLock + valid lockfileSha256 -> 403 EXEC_BINDING_MISMATCH
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: agent,
        workspaceId: "ws-ms64",
        projectId: "proj-b2",
        input: {
          authorizationId: "execauth-b2-1",
          environmentLock: {
            ...SAMPLE_ENV_LOCK,
            lockfileSha256: "d".repeat(64),
          },
          lockfileSha256: SAMPLE_ENV_LOCK.lockfileSha256,
        },
      }),
      "PERMISSION_DENIED",
      "EXEC_BINDING_MISMATCH",
    )
    expect(mockAdapter.invocations).toHaveLength(0)

    // 3. Stored revision content_sha256 tampered directly in SQLite -> exec.run without inputScope override MUST catch it!
    const rawDb = new DatabaseSync(join(wsDir, "core.sqlite"))
    try {
      rawDb
        .prepare(
          "UPDATE revisions SET content_sha256 = ? WHERE artifact_id = ? AND revision = 1",
        )
        .run("9".repeat(64), seeded.volRef.id)
    } finally {
      rawDb.close()
    }

    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: agent,
        workspaceId: "ws-ms64",
        projectId: "proj-b2",
        input: {
          authorizationId: "execauth-b2-1",
        },
      }),
      "PERMISSION_DENIED",
      "EXEC_BINDING_MISMATCH",
    )
    expect(mockAdapter.invocations).toHaveLength(0)

    // Restore original content_sha256 and verify crash-safety when adapter.execute() throws after CAS
    const restoreDb = new DatabaseSync(join(wsDir, "core.sqlite"))
    try {
      restoreDb
        .prepare(
          "UPDATE revisions SET content_sha256 = ? WHERE artifact_id = ? AND revision = 1",
        )
        .run(seeded.volSha, seeded.volRef.id)
    } finally {
      restoreDb.close()
    }

    throwInAdapter = true
    await expectCoreError(
      registry.execute({
        operationId: "exec.run",
        principal: agent,
        workspaceId: "ws-ms64",
        projectId: "proj-b2",
        input: {
          authorizationId: "execauth-b2-1",
        },
      }),
      "WORKER_FAILED",
      "EXEC_ADAPTER_THREW",
    )

    // Card is consumed AND has a persisted failed execution receipt + failed run step!
    const afterCrash = ExecInspectAuthorizationOutputSchema.parse(
      (
        await registry.execute({
          operationId: "exec.inspectAuthorization",
          principal: human,
          workspaceId: "ws-ms64",
          projectId: "proj-b2",
          input: { authorizationId: "execauth-b2-1" },
        })
      ).response.data,
    )
    expect(afterCrash.authorization.status).toBe("consumed")
    expect(afterCrash.authorization.executionReceipt).not.toBeNull()
    expect(afterCrash.authorization.executionReceipt?.status).toBe("failed")
    expect(afterCrash.authorization.executionReceipt?.exitCode).toBe(-1)
    expect(afterCrash.authorization.executionReceipt?.errorCode).toBe(
      "WORKER_FAILED",
    )
    expect(afterCrash.authorization.approvedHeadMutated).toBe(false)

    const runSnap = RunInspectOutputSchema.parse(
      (
        await registry.execute({
          operationId: "run.inspect",
          principal: human,
          workspaceId: "ws-ms64",
          projectId: "proj-b2",
          input: { runId: seeded.runId, includeEvents: true },
        })
      ).response.data,
    )
    expect(
      runSnap.events.filter(
        (e) => e.operationId === "exec.run" && e.stepStatus === "failed",
      ).length,
    ).toBeGreaterThanOrEqual(4) // 3 binding-mismatch diagnostics + 1 adapter crash failure
  })
})
