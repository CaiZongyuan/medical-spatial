import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  ApiErrorResponseSchema,
  AsyncOperationResponseSchema,
  JobRecordSchema,
  OperationDescriptorSchema,
  ProbeAsyncComputeOutputSchema,
  ProbeSyncReadOutputSchema,
  SERVICE_PERMISSIONS,
  SyncOperationResponseSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  createClient,
  isAsyncOperationResponse,
} from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { ensureWorkspaceService } from "../src/service-manager.js"

const execFileAsync = promisify(execFile)

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const VECTORS_PATH = resolve(
  REPO_ROOT,
  "packages",
  "contracts",
  "vectors",
  "operations-v1.json",
)
const OPERATIONS_VECTORS = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as {
  probeSyncRead: {
    operationId: string
    request: { input: { echo: string; includeProjects: boolean } }
  }
  probeAsyncCompute: {
    operationId: string
    request: {
      idempotencyKey: string
      expectedLatestRevision: number
      input: {
        seed: string
        byteCount: number
        delayMs: number
        simulateFailure: boolean
        artifactId: string
      }
    }
    expectedWorkerOutput: {
      stagedFileName: string
      byteLength: number
      sha256: string
      checksumHex: string
      stepsCompleted: number
    }
  }
}

function hasLeakedPathInJson(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInJson(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInJson(entry),
    )
  }
  return false
}

interface CliRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<CliRunResult> {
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

describe("MS-10 3-entrypoint Operations, Jobs, D03 Idempotency & SSE Recovery", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  async function startTestService(options?: {
    eventRetentionLimit?: number
    persistentWorker?: boolean
  }) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms10-api-ws-"))
    const workerStderrLines: string[] = []

    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-ms10-test",
      hostName: "ms10-test-host",
      mode: "standalone",
      port: 0,
      persistentWorker: options?.persistentWorker ?? true,
      eventRetentionLimit: options?.eventRetentionLimit,
      workerOptions: {
        logger: (line) => workerStderrLines.push(line),
      },
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-ms10",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms10-test"],
            allowedProjects: ["proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "readonly-ms10",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms10-test"],
            allowedProjects: ["proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
      ],
    })

    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service for fresh temp dir.")
    }

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms10-test").store
    store.createProject({ projectId: "proj-liver", name: "Liver Segmentation" })
    store.createProject({ projectId: "proj-secret", name: "Restricted Project" })

    cleanups.push(async () => {
      await svc.stop()
      rmSync(wsDir, { recursive: true, force: true })
    })

    return {
      wsDir,
      svc,
      store,
      baseUrl: svc.baseUrl,
      writerToken: svc.issuedCredentials[0].token,
      readerToken: svc.issuedCredentials[1].token,
      workerStderrLines,
    }
  }

  it("achieves 3-entrypoint parity (HTTP, TS SDK, CLI subprocess) for discovery, syncRead, asyncCompute, and post-terminal-restart job recovery", async () => {
    const { baseUrl, writerToken, store, workerStderrLines } =
      await startTestService({ persistentWorker: true })

    // --- 1. Discovery parity across HTTP, SDK, and CLI ---
    const httpListRes = await fetch(`${baseUrl}/v1/operations`, {
      headers: { Authorization: `Bearer ${writerToken}` },
    })
    expect(httpListRes.status).toBe(200)
    const httpListBody = (await httpListRes.json()) as {
      ok: boolean
      data: { operations: unknown[] }
    }
    const httpOps = httpListBody.data.operations.map((o) =>
      OperationDescriptorSchema.parse(o),
    )

    const sdk = createClient({
      baseUrl,
      token: writerToken,
      workspaceId: "ws-ms10-test",
      projectId: "proj-liver",
    })
    const sdkOps = await sdk.listOperations()

    const cliList = await runCliSubprocess(["operations", "list", "--json"], {
      MS_SERVICE_URL: baseUrl,
      MS_TOKEN: writerToken,
    })
    expect(cliList.exitCode).toBe(0)
    const cliListBody = JSON.parse(cliList.stdout) as {
      ok: boolean
      data: { operations: unknown[] }
    }
    const cliOps = cliListBody.data.operations.map((o) =>
      OperationDescriptorSchema.parse(o),
    )

    expect(httpOps).toEqual(sdkOps)
    expect(cliOps).toEqual(sdkOps)
    expect(sdkOps.map((o) => o.id)).toEqual([
      "ai.configureModels",
      "ai.listModels",
      "ai.prepareWeights",
      "ai.runSegmentation",
      "algorithm.inspectResult",
      "algorithm.readRoiInput",
      "algorithm.submitResult",
      "annotation.applyContour",
      "annotation.applyStroke",
      "annotation.createPoint",
      "checkpoint.compact",
      "comment.cancelDelivery",
      "comment.claimDelivery",
      "comment.create",
      "comment.inspect",
      "comment.inspectDelivery",
      "comment.list",
      "comment.listDeliveries",
      "comment.reassignDelivery",
      "comment.relocate",
      "comment.reply",
      "comment.resolve",
      "comment.send",
      "draft.create",
      "draft.inspect",
      "draft.list",
      "draft.redo",
      "draft.submitReview",
      "draft.undo",
      "exec.cancel",
      "exec.decideAuthorization",
      "exec.getAvailability",
      "exec.inspectAuthorization",
      "exec.listAuthorizations",
      "exec.requestAuthorization",
      "exec.run",
      "export.inspect",
      "export.mesh",
      "export.nifti",
      "export.seg",
      "export.volumeNifti",
      "history.diff",
      "history.restore",
      "image.crop",
      "image.montage",
      "image.overview",
      "image.sample",
      "image.slice",
      "nifti.importMask",
      "nifti.importVolume",
      "nifti.inspectHeader",
      "observation.bundle",
      "probe.asyncCompute",
      "probe.syncRead",
      "project.create",
      "project.export",
      "project.import",
      "project.inspect",
      "project.inspectExport",
      "project.inspectImportProvenance",
      "project.list",
      "review.adoptToDraft",
      "review.approve",
      "review.getApprovedHead",
      "review.inspect",
      "review.list",
      "review.reject",
      "review.setPolicy",
      "review.submitAsIs",
      "review.validateCandidate",
      "run.archive",
      "run.cancel",
      "run.complete",
      "run.create",
      "run.inspect",
      "run.list",
      "run.listEvents",
      "run.recompute",
      "run.recordStep",
      "run.replay",
      "scene.inspect",
      "scene.list",
      "scene.save",
      "segmentation.applyPatch",
      "segmentation.components",
      "segmentation.filterIslands",
      "segmentation.import",
      "segmentation.inspect",
      "segmentation.interpolate",
      "segmentation.intersect",
      "segmentation.morphology",
      "segmentation.overlay",
      "segmentation.readMask",
      "segmentation.regionGrow",
      "segmentation.subtract",
      "segmentation.union",
      "segmentation.updateSegmentSemantics",
      "spatial.compareGrids",
      "spatial.distance",
      "spatial.importFlirtRegistration",
      "spatial.inspectDistance",
      "spatial.inspectMesh",
      "spatial.reconstruct",
      "spatial.register",
      "spatial.resample",
      "spatial.splitByPlane",
      "spatial.transformPoint",
      "spatial.volume",
      "study.import",
      "vascular.territory",
      "viewer.snapshot",
      "workspace.backup",
      "workspace.inspect",
      "workspace.inspectBackup",
      "workspace.restore",
    ])
    expect(hasLeakedPathInJson(cliListBody)).toBe(false)

    // CLI describe human-readable help derived from runtime JSON Schema
    const cliDescText = await runCliSubprocess(
      ["operations", "describe", "probe.asyncCompute"],
      { MS_SERVICE_URL: baseUrl, MS_TOKEN: writerToken },
    )
    expect(cliDescText.exitCode).toBe(0)
    expect(cliDescText.stdout).toContain("Operation: probe.asyncCompute (v1.0.0)")
    expect(cliDescText.stdout).toContain("Permissions: workspace.write")
    expect(cliDescText.stdout).toContain("- seed <string> [required]")

    // --- 2. probe.syncRead (200) parity across HTTP, SDK, and CLI ---
    const syncInput = OPERATIONS_VECTORS.probeSyncRead.request.input
    const httpSyncRes = await fetch(`${baseUrl}/v1/operations/probe.syncRead`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${writerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        workspaceId: "ws-ms10-test",
        projectId: "proj-liver",
        input: syncInput,
      }),
    })
    expect(httpSyncRes.status).toBe(200)
    const httpSyncBody = SyncOperationResponseSchema.parse(await httpSyncRes.json())
    const httpSyncData = ProbeSyncReadOutputSchema.parse(httpSyncBody.data)

    const sdkSyncRes = await sdk.executeOperation("probe.syncRead", syncInput)
    expect(isAsyncOperationResponse(sdkSyncRes)).toBe(false)
    const sdkSyncData = ProbeSyncReadOutputSchema.parse(
      !isAsyncOperationResponse(sdkSyncRes) ? sdkSyncRes.data : null,
    )

    const cliSync = await runCliSubprocess(
      [
        "run",
        "probe.syncRead",
        "--workspace",
        "ws-ms10-test",
        "--project",
        "proj-liver",
        "--input",
        JSON.stringify(syncInput),
        "--json",
      ],
      { MS_SERVICE_URL: baseUrl, MS_TOKEN: writerToken },
    )
    expect(cliSync.exitCode).toBe(0)
    const cliSyncBody = SyncOperationResponseSchema.parse(
      JSON.parse(cliSync.stdout),
    )
    const cliSyncData = ProbeSyncReadOutputSchema.parse(cliSyncBody.data)

    // Compare everything except serverTime timestamp (and verify proj-secret is NOT leaked!)
    expect(httpSyncData.projects).toEqual(["proj-liver"])
    expect(sdkSyncData.projects).toEqual(["proj-liver"])
    expect(cliSyncData.projects).toEqual(["proj-liver"])
    expect(httpSyncData.echo).toBe(syncInput.echo)
    expect(sdkSyncData.echo).toBe(syncInput.echo)
    expect(cliSyncData.echo).toBe(syncInput.echo)

    // --- 3. probe.asyncCompute (202) + Terminal Restart Recovery ---
    // Process 1 (CLI subprocess) submits async job and exits IMMEDIATELY (without --wait)
    const asyncReq = OPERATIONS_VECTORS.probeAsyncCompute.request
    const proc1 = await runCliSubprocess(
      [
        "run",
        "probe.asyncCompute",
        "--workspace",
        "ws-ms10-test",
        "--project",
        "proj-liver",
        "--idempotency-key",
        asyncReq.idempotencyKey,
        "--expected-latest-revision",
        String(asyncReq.expectedLatestRevision),
        "--input",
        JSON.stringify(asyncReq.input),
        "--json",
      ],
      { MS_SERVICE_URL: baseUrl, MS_TOKEN: writerToken },
    )
    expect(proc1.exitCode).toBe(0)
    expect(containsLocalFilesystemPath(proc1.stdout)).toBe(false)
    const accepted = AsyncOperationResponseSchema.parse(JSON.parse(proc1.stdout))
    expect(accepted.operationId).toBe("probe.asyncCompute")
    expect(accepted.replayed).toBe(false)

    // Wait via SDK (independent consumer) until terminal
    const seenProgressPercents: number[] = []
    const doneViaSdk = await sdk.waitForJob(accepted.jobId, {
      pollIntervalMs: 15,
      onProgress: (j) => {
        if (j.progress) seenProgressPercents.push(j.progress.percent)
      },
    })
    expect(doneViaSdk.status).toBe("succeeded")

    // Process 2 (brand new CLI subprocess simulating terminal restart!) reads job status & committed result
    const proc2 = await runCliSubprocess(
      [
        "jobs",
        "status",
        accepted.jobId,
        "--workspace",
        "ws-ms10-test",
        "--json",
      ],
      { MS_SERVICE_URL: baseUrl, MS_TOKEN: writerToken },
    )
    expect(proc2.exitCode).toBe(0)
    expect(containsLocalFilesystemPath(proc2.stdout)).toBe(false)
    const proc2Envelope = JSON.parse(proc2.stdout) as { ok: boolean; data: unknown }
    const jobFromProc2 = JobRecordSchema.parse(proc2Envelope.data)

    // Also fetch via raw HTTP GET /v1/jobs/:jobId
    const httpJobRes = await fetch(
      `${baseUrl}/v1/jobs/${accepted.jobId}?workspaceId=ws-ms10-test`,
      { headers: { Authorization: `Bearer ${writerToken}` } },
    )
    expect(httpJobRes.status).toBe(200)
    const httpJob = JobRecordSchema.parse(
      ((await httpJobRes.json()) as { data: unknown }).data,
    )

    expect(jobFromProc2).toEqual(doneViaSdk)
    expect(httpJob).toEqual(doneViaSdk)

    const output = ProbeAsyncComputeOutputSchema.parse(jobFromProc2.result)
    expect(output.stagedFileName).toBe(
      OPERATIONS_VECTORS.probeAsyncCompute.expectedWorkerOutput.stagedFileName,
    )
    expect(output.byteLength).toBe(
      OPERATIONS_VECTORS.probeAsyncCompute.expectedWorkerOutput.byteLength,
    )
    expect(output.sha256).toBe(
      OPERATIONS_VECTORS.probeAsyncCompute.expectedWorkerOutput.sha256,
    )
    expect(output.checksumHex).toBe(
      OPERATIONS_VECTORS.probeAsyncCompute.expectedWorkerOutput.checksumHex,
    )
    expect(output.stepsCompleted).toBe(3)
    expect(output.artifactRef).toEqual({ id: "probe-artifact-01", revision: 1 })

    // Verify Python worker diagnostics landed on stderr (never polluting stdout JSONL)
    expect(
      workerStderrLines.some((l) => l.includes("probe.compute completed")),
    ).toBe(true)

    // Verify workspace integrity & persisted asset bytes match exact SHA-256
    const verifyReport = store.verifyWorkspace()
    expect(verifyReport.ok).toBe(true)
    const readAsset = store.readAsset(output.asset.assetId)
    expect(readAsset.asset.sha256).toBe(output.sha256)
  }, 45_000)

  it("enforces D03 idempotency over HTTP/SDK/CLI: concurrent single job, replay before version check, IDEMPOTENCY_CONFLICT (409/exit 5), and permission/revocation checked FIRST (401/403)", async () => {
    const { baseUrl, writerToken, svc, store } = await startTestService()

    const sdk = createClient({
      baseUrl,
      token: writerToken,
      workspaceId: "ws-ms10-test",
      projectId: "proj-liver",
    })

    const inputPayload = {
      seed: "d03-race-seed",
      byteCount: 128,
      delayMs: 120,
      simulateFailure: false,
      artifactId: "art-d03",
    }

    // 1. Concurrent same-key same-input HTTP submissions -> strictly ONE job & ONE artifact revision
    const concurrentRes = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/v1/operations/probe.asyncCompute`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${writerToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workspaceId: "ws-ms10-test",
            projectId: "proj-liver",
            idempotencyKey: "k-d03-concurrent",
            expectedLatestRevision: 0,
            input: inputPayload,
          }),
        }),
      ),
    )

    const bodies = await Promise.all(
      concurrentRes.map(async (r) => {
        expect(r.status).toBe(202)
        return AsyncOperationResponseSchema.parse(await r.json())
      }),
    )
    const uniqueJobIds = new Set(bodies.map((b) => b.jobId))
    expect(uniqueJobIds.size).toBe(1)
    const [jobId] = [...uniqueJobIds]
    expect(bodies.filter((b) => b.replayed === false)).toHaveLength(1)
    expect(bodies.filter((b) => b.replayed === true)).toHaveLength(4)

    const finished = await sdk.waitForJob(jobId, { pollIntervalMs: 20 })
    expect(finished.status).toBe("succeeded")
    expect(store.getArtifactLatestRevision("art-d03")).toBe(1)

    // 2. Legitimate retry after revision moved (1 != expected 0) -> replays original job BEFORE rejecting stale version!
    const replayRes = await sdk.executeOperation(
      "probe.asyncCompute",
      inputPayload,
      {
        idempotencyKey: "k-d03-concurrent",
        expectedLatestRevision: 0,
      },
    )
    expect(isAsyncOperationResponse(replayRes)).toBe(true)
    if (isAsyncOperationResponse(replayRes)) {
      expect(replayRes.jobId).toBe(jobId)
      expect(replayRes.replayed).toBe(true)
      expect(replayRes.status).toBe("succeeded")
    }

    // 3. New key with stale expectedLatestRevision: 0 -> 409 REVISION_CONFLICT
    await expect(
      sdk.executeOperation("probe.asyncCompute", inputPayload, {
        idempotencyKey: "k-d03-new-stale",
        expectedLatestRevision: 0,
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      httpStatus: 409,
    })

    // 4. Same key + DIFFERENT input -> 409 IDEMPOTENCY_CONFLICT via SDK AND exit code 5 via CLI
    let sdkConflictErr: unknown
    try {
      await sdk.executeOperation(
        "probe.asyncCompute",
        { ...inputPayload, seed: "d03-MUTATED-seed" },
        { idempotencyKey: "k-d03-concurrent" },
      )
    } catch (err) {
      sdkConflictErr = err
    }
    expect(sdkConflictErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((sdkConflictErr as MedicalSpatialApiError).code).toBe(
      "IDEMPOTENCY_CONFLICT",
    )
    expect((sdkConflictErr as MedicalSpatialApiError).httpStatus).toBe(409)

    const cliConflict = await runCliSubprocess(
      [
        "run",
        "probe.asyncCompute",
        "--workspace",
        "ws-ms10-test",
        "--project",
        "proj-liver",
        "--idempotency-key",
        "k-d03-concurrent",
        "--input",
        JSON.stringify({ ...inputPayload, seed: "d03-MUTATED-seed" }),
        "--json",
      ],
      { MS_SERVICE_URL: baseUrl, MS_TOKEN: writerToken },
    )
    expect(cliConflict.exitCode).toBe(5)
    expect(JSON.parse(cliConflict.stdout)).toMatchObject({
      ok: false,
      error: { code: "IDEMPOTENCY_CONFLICT" },
    })

    // 5. Remove workspace.write permission -> same-key retry MUST fail with 403 PERMISSION_DENIED BEFORE replay!
    svc.authManager.updatePrincipal(writerToken, (p) => ({
      ...p,
      permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    }))
    const permRemovedRes = await fetch(
      `${baseUrl}/v1/operations/probe.asyncCompute`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: "ws-ms10-test",
          projectId: "proj-liver",
          idempotencyKey: "k-d03-concurrent",
          input: inputPayload,
        }),
      },
    )
    expect(permRemovedRes.status).toBe(403)
    expect(
      ApiErrorResponseSchema.parse(await permRemovedRes.json()).error.code,
    ).toBe("PERMISSION_DENIED")

    // 6. Revoke token -> same-key retry MUST fail with 401 UNAUTHORIZED BEFORE replay!
    svc.authManager.revokeToken(writerToken)
    const cliRevoked = await runCliSubprocess(
      [
        "run",
        "probe.asyncCompute",
        "--workspace",
        "ws-ms10-test",
        "--project",
        "proj-liver",
        "--idempotency-key",
        "k-d03-concurrent",
        "--input",
        JSON.stringify(inputPayload),
        "--json",
      ],
      { MS_SERVICE_URL: baseUrl, MS_TOKEN: writerToken },
    )
    expect(cliRevoked.exitCode).toBe(3)
    expect(JSON.parse(cliRevoked.stdout)).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED" },
    })
  }, 45_000)

  it("handles SSE reconnect via Last-Event-ID and sequence-gap resync snapshot recovery", async () => {
    // Configure tight eventRetentionLimit: 3 to deterministically exercise sequence gap detection
    const { baseUrl, writerToken, store } = await startTestService({
      eventRetentionLimit: 3,
    })

    const sdk = createClient({
      baseUrl,
      token: writerToken,
      workspaceId: "ws-ms10-test",
      projectId: "proj-liver",
    })

    // Generate 6 real workspace events (sequences 1..6) so retained window is [4, 6]
    for (let i = 1; i <= 6; i += 1) {
      store.appendEvent({
        projectId: "proj-liver",
        eventType: "probe.tick",
        operationId: "probe.syncRead",
        actorId: "researcher-ms10",
        payload: { tick: i },
      })
    }

    // 1. Normal catch-up via Last-Event-ID: 4 (within retained window [4..6]) -> delivers events 5 & 6
    const catchup = await sdk.readEventsSnapshot({ lastEventId: 4 })
    expect(catchup.resyncs).toHaveLength(0)
    expect(catchup.events.map((e) => e.sequence)).toEqual([5, 6])
    expect(catchup.lastEventId).toBe(6)

    // 2. Stale cursor Last-Event-ID: 1 (falls behind earliestRetainedSeq=4) -> emits resync snapshot + streams subsequent live event 7!
    const ac = new AbortController()
    const streamItems: Array<{ kind: string; id: number; reason?: string; seq?: number }> = []

    const streamTask = (async () => {
      for await (const item of sdk.subscribeEvents({
        lastEventId: 1,
        maxEvents: 2,
        follow: true,
        signal: ac.signal,
      })) {
        if (item.kind === "resync") {
          streamItems.push({
            kind: "resync",
            id: item.id,
            reason: item.snapshot.reason,
          })
          // Emit a live event #7 right after receiving the resync snapshot!
          store.appendEvent({
            projectId: "proj-liver",
            eventType: "probe.liveAfterResync",
            operationId: "probe.syncRead",
            actorId: "researcher-ms10",
            payload: { live: true },
          })
        } else {
          streamItems.push({
            kind: "event",
            id: item.id,
            seq: item.event.sequence,
          })
        }
      }
    })()

    await streamTask
    expect(streamItems).toEqual([
      { kind: "resync", id: 6, reason: "sequence_gap" },
      { kind: "event", id: 7, seq: 7 },
    ])

    // 3. Cursor ahead of latest (afterSeq: 999) -> emits sequence_ahead resync snapshot via CLI events tail!
    const cliTail = await runCliSubprocess(
      [
        "events",
        "tail",
        "--workspace",
        "ws-ms10-test",
        "--project",
        "proj-liver",
        "--after-seq",
        "999",
        "--no-follow",
        "--json",
      ],
      { MS_SERVICE_URL: baseUrl, MS_TOKEN: writerToken },
    )
    expect(cliTail.exitCode).toBe(0)
    const cliTailBody = JSON.parse(cliTail.stdout) as {
      ok: boolean
      resyncs: Array<{ reason: string; latestSeq: number }>
    }
    expect(cliTailBody.ok).toBe(true)
    expect(cliTailBody.resyncs).toHaveLength(1)
    expect(cliTailBody.resyncs[0].reason).toBe("sequence_ahead")
    expect(cliTailBody.resyncs[0].latestSeq).toBe(7)
  }, 30_000)

  it("handles worker failure (simulateFailure) and active job cancellation cleanly with zero partial artifacts", async () => {
    const { baseUrl, writerToken, store } = await startTestService()

    const sdk = createClient({
      baseUrl,
      token: writerToken,
      workspaceId: "ws-ms10-test",
      projectId: "proj-liver",
    })

    // 1. Simulated worker failure via CLI --wait -> exit code 7, status=failed, zero partial assets
    const cliFail = await runCliSubprocess(
      [
        "run",
        "probe.asyncCompute",
        "--workspace",
        "ws-ms10-test",
        "--project",
        "proj-liver",
        "--idempotency-key",
        "k-sim-fail",
        "--input",
        JSON.stringify({
          seed: "fail-seed",
          byteCount: 64,
          simulateFailure: true,
          artifactId: "art-failed-probe",
        }),
        "--wait",
        "--json",
      ],
      { MS_SERVICE_URL: baseUrl, MS_TOKEN: writerToken },
    )
    expect(cliFail.exitCode).toBe(7)
    const failBody = JSON.parse(cliFail.stdout) as { ok: boolean; data: unknown }
    expect(failBody.ok).toBe(false)
    const failedJob = JobRecordSchema.parse(failBody.data)
    expect(failedJob.status).toBe("failed")
    expect(failedJob.error?.code).toBe("WORKER_FAILED")
    expect(store.getArtifactLatestRevision("art-failed-probe")).toBe(0)
    expect(store.verifyWorkspace().ok).toBe(true)

    // 2. Active job cancellation via POST /v1/jobs/:jobId/cancel -> status=cancelled, zero partial assets
    const slowSub = await sdk.executeOperation(
      "probe.asyncCompute",
      {
        seed: "cancel-slow-seed",
        byteCount: 128,
        delayMs: 800,
        simulateFailure: false,
        artifactId: "art-cancelled-probe",
      },
      { idempotencyKey: "k-cancel-live" },
    )
    expect(isAsyncOperationResponse(slowSub)).toBe(true)
    const slowJobId = isAsyncOperationResponse(slowSub) ? slowSub.jobId : ""

    // Cancel immediately while worker is sleeping
    await new Promise((r) => setTimeout(r, 80))
    const cancelRes = await sdk.cancelJob(slowJobId)
    expect(["cancelling", "cancelled"]).toContain(cancelRes.status)

    const terminalCancelled = await sdk.waitForJob(slowJobId, {
      pollIntervalMs: 25,
    })
    expect(terminalCancelled.status).toBe("cancelled")
    expect(store.getArtifactLatestRevision("art-cancelled-probe")).toBe(0)
    expect(store.verifyWorkspace().ok).toBe(true)
  }, 30_000)

  it("matches @hono/cli routes and request semantics against live HTTP endpoints", async () => {
    const { baseUrl } = await startTestService()

    const serverDir = resolve(import.meta.dirname, "..")
    const honoCliJs = resolve(
      serverDir,
      "node_modules",
      "@hono",
      "cli",
      "dist",
      "cli.js",
    )

    // 1. Inspect registered routes via hono routes
    const routesRun = await execFileAsync(
      process.execPath,
      [honoCliJs, "routes", "src/app.ts"],
      { cwd: serverDir, timeout: 20_000 },
    )
    expect(routesRun.stdout).toContain("/v1/operations")
    expect(routesRun.stdout).toContain("/v1/operations/:id")
    expect(routesRun.stdout).toContain("/v1/jobs/:jobId")
    expect(routesRun.stdout).toContain("/v1/jobs/:jobId/cancel")
    expect(routesRun.stdout).toContain("/v1/events")

    // 2. Compare unauthenticated GET /v1/operations between live HTTP and @hono/cli request
    const liveUnauthRes = await fetch(`${baseUrl}/v1/operations`)
    const liveUnauthBody = ApiErrorResponseSchema.parse(
      await liveUnauthRes.json(),
    )

    const cliUnauth = await execFileAsync(
      process.execPath,
      [honoCliJs, "request", "/v1/operations", "src/app.ts"],
      { cwd: serverDir, timeout: 20_000 },
    )
    const cliUnauthEnvelope = JSON.parse(cliUnauth.stdout.trim()) as {
      ok: boolean
      data: { status: number; body: unknown }
    }
    expect(cliUnauthEnvelope.data.status).toBe(liveUnauthRes.status)
    expect(cliUnauthEnvelope.data.status).toBe(401)
    expect(ApiErrorResponseSchema.parse(cliUnauthEnvelope.data.body)).toEqual(
      liveUnauthBody,
    )

    // 3. Compare GET /v1/schemas between live HTTP and @hono/cli request (including MS-10 schemas)
    const liveSchemasRes = await fetch(`${baseUrl}/v1/schemas`)
    const liveSchemasBody = (await liveSchemasRes.json()) as {
      ok: boolean
      data: { schemaVersion: number; schemas: Record<string, unknown> }
    }
    const cliSchemas = await execFileAsync(
      process.execPath,
      [honoCliJs, "request", "/v1/schemas", "src/app.ts"],
      { cwd: serverDir, timeout: 20_000, maxBuffer: 32 * 1024 * 1024 },
    )
    const cliSchemasEnvelope = JSON.parse(cliSchemas.stdout.trim()) as {
      ok: boolean
      data: { status: number; body: unknown }
    }
    expect(cliSchemasEnvelope.data.status).toBe(200)
    expect(cliSchemasEnvelope.data.body).toEqual(liveSchemasBody)
    expect(liveSchemasBody.data.schemas.OperationDescriptor).toBeDefined()
    expect(liveSchemasBody.data.schemas.JobRecord).toBeDefined()
    expect(liveSchemasBody.data.schemas.SseResyncSnapshot).toBeDefined()
  }, 30_000)

  it("enforces publish-time expectedLatestRevision & mid-flight auth revocation over HTTP, redacts cross-project job 403s, scopes SSE resync jobs before limit, and returns 404 on missing project", async () => {
    const { baseUrl, writerToken, svc, store } = await startTestService({
      eventRetentionLimit: 3,
    })

    // Create proj-a and proj-b with isolated principals
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })

    const credA = svc.authManager.issueCredential({
      principal: {
        actorId: "principal-a",
        principalKind: "cli",
        allowedWorkspaces: ["ws-ms10-test"],
        allowedProjects: ["proj-a", "proj-ghost"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
      },
    })
    const credB = svc.authManager.issueCredential({
      principal: {
        actorId: "principal-b",
        principalKind: "cli",
        allowedWorkspaces: ["ws-ms10-test"],
        allowedProjects: ["proj-b"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
      },
    })
    const credRevoke = svc.authManager.issueCredential({
      principal: {
        actorId: "principal-midflight",
        principalKind: "cli",
        allowedWorkspaces: ["ws-ms10-test"],
        allowedProjects: ["proj-a"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
      },
    })

    const sdkA = createClient({
      baseUrl,
      token: credA.token,
      workspaceId: "ws-ms10-test",
      projectId: "proj-a",
    })

    // --- 1. Blocker #1a: 2 concurrent different-key HTTP jobs with expectedLatestRevision: 0 -> strictly ONE commits @1, other fails REVISION_CONFLICT ---
    const [raceA, raceB] = await Promise.all([
      sdkA.executeOperation(
        "probe.asyncCompute",
        {
          seed: "http-race-1",
          byteCount: 64,
          delayMs: 120,
          artifactId: "art-http-rev-race",
        },
        { idempotencyKey: "k-http-race-1", expectedLatestRevision: 0 },
      ),
      sdkA.executeOperation(
        "probe.asyncCompute",
        {
          seed: "http-race-2",
          byteCount: 64,
          delayMs: 120,
          artifactId: "art-http-rev-race",
        },
        { idempotencyKey: "k-http-race-2", expectedLatestRevision: 0 },
      ),
    ])
    expect(isAsyncOperationResponse(raceA)).toBe(true)
    expect(isAsyncOperationResponse(raceB)).toBe(true)
    const raceIdA = isAsyncOperationResponse(raceA) ? raceA.jobId : ""
    const raceIdB = isAsyncOperationResponse(raceB) ? raceB.jobId : ""

    const [doneRaceA, doneRaceB] = await Promise.all([
      sdkA.waitForJob(raceIdA, { pollIntervalMs: 20 }),
      sdkA.waitForJob(raceIdB, { pollIntervalMs: 20 }),
    ])
    expect([doneRaceA.status, doneRaceB.status].sort()).toEqual([
      "failed",
      "succeeded",
    ])
    const conflictRaceJob =
      doneRaceA.status === "failed" ? doneRaceA : doneRaceB
    expect(conflictRaceJob.error?.code).toBe("REVISION_CONFLICT")
    expect(store.getArtifactLatestRevision("art-http-rev-race")).toBe(1)
    expect(store.verifyWorkspace().ok).toBe(true)

    // --- 2. Blocker #1b: Mid-flight token revocation prevents async job commit ---
    const sdkRevoke = createClient({
      baseUrl,
      token: credRevoke.token,
      workspaceId: "ws-ms10-test",
      projectId: "proj-a",
    })
    const midSub = await sdkRevoke.executeOperation(
      "probe.asyncCompute",
      {
        seed: "midflight-revoke",
        byteCount: 64,
        delayMs: 500,
        artifactId: "art-midflight-revoked",
      },
      { idempotencyKey: "k-midflight-revoke" },
    )
    const midJobId = isAsyncOperationResponse(midSub) ? midSub.jobId : ""
    // Revoke token while Python worker is executing
    await new Promise((r) => setTimeout(r, 80))
    svc.authManager.revokeToken(credRevoke.token)

    // Inspect job via still-valid Principal A (same project) until terminal
    const afterMidRevoke = await sdkA.waitForJob(midJobId, { pollIntervalMs: 25 })
    expect(afterMidRevoke.status).toBe("failed")
    expect(afterMidRevoke.error?.code).toBe("UNAUTHORIZED")
    expect(store.getArtifactLatestRevision("art-midflight-revoked")).toBe(0)
    expect(store.verifyWorkspace().ok).toBe(true)

    // --- 3. Blocker #2: Cross-project 403 on GET /v1/jobs/:id and POST /v1/jobs/:id/cancel must NOT leak "proj-a" ---
    const getForbidden = await fetch(
      `${baseUrl}/v1/jobs/${raceIdA}?workspaceId=ws-ms10-test`,
      { headers: { Authorization: `Bearer ${credB.token}` } },
    )
    expect(getForbidden.status).toBe(403)
    const getForbiddenText = await getForbidden.text()
    expect(ApiErrorResponseSchema.parse(JSON.parse(getForbiddenText)).error.code).toBe(
      "PERMISSION_DENIED",
    )
    expect(getForbiddenText).not.toContain("proj-a")

    const cancelForbidden = await fetch(
      `${baseUrl}/v1/jobs/${raceIdA}/cancel?workspaceId=ws-ms10-test`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${credB.token}` },
      },
    )
    expect(cancelForbidden.status).toBe(403)
    const cancelForbiddenText = await cancelForbidden.text()
    expect(
      ApiErrorResponseSchema.parse(JSON.parse(cancelForbiddenText)).error.code,
    ).toBe("PERMISSION_DENIED")
    expect(cancelForbiddenText).not.toContain("proj-a")

    // --- 4. Polish #4: SSE resync filters by authorized projects BEFORE applying LIMIT 50 ---
    for (let i = 0; i < 55; i += 1) {
      store.registerJob({
        projectId: "proj-b",
        operationName: "probe.asyncCompute",
        status: "succeeded",
      })
    }
    const sdkAWorkspaceWide = createClient({
      baseUrl,
      token: credA.token,
      workspaceId: "ws-ms10-test",
    })
    const resyncSnap = await sdkAWorkspaceWide.readEventsSnapshot({
      lastEventId: 1,
    })
    expect(resyncSnap.resyncs).toHaveLength(1)
    const snap = resyncSnap.resyncs[0]
    expect(snap.recentJobs.some((j) => j.jobId === raceIdA)).toBe(true)
    expect(snap.recentJobs.every((j) => j.projectId === "proj-a")).toBe(true)

    // --- 5. Polish #5: Missing project on probe.syncRead returns 404 RESOURCE_NOT_FOUND ---
    const ghostSyncRes = await fetch(`${baseUrl}/v1/operations/probe.syncRead`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credA.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        workspaceId: "ws-ms10-test",
        projectId: "proj-ghost",
        idempotencyKey: "k-ghost-proj",
        input: { echo: "ghost-check" },
      }),
    })
    expect(ghostSyncRes.status).toBe(404)
    expect(
      ApiErrorResponseSchema.parse(await ghostSyncRes.json()).error.code,
    ).toBe("RESOURCE_NOT_FOUND")
    void writerToken
  }, 45_000)

  it("supports compact GET /v1/operations?view=summary and ?ids=... with orders-of-magnitude smaller payload and exact authorized ID parity", async () => {
    const { baseUrl, writerToken, readerToken } = await startTestService({
      persistentWorker: false,
    })

    // 1. Compare full authorized catalog vs summary view for writer & reader
    const fullRes = await fetch(
      `${baseUrl}/v1/operations?authorized=true&workspaceId=ws-ms10-test`,
      { headers: { Authorization: `Bearer ${writerToken}` } },
    )
    expect(fullRes.status).toBe(200)
    const fullBuf = await fullRes.arrayBuffer()
    const fullBytes = fullBuf.byteLength
    const fullJson = JSON.parse(new TextDecoder().decode(fullBuf)) as {
      ok: true
      data: { operations: Array<{ id: string }> }
    }

    const summaryRes = await fetch(
      `${baseUrl}/v1/operations?authorized=true&workspaceId=ws-ms10-test&view=summary`,
      { headers: { Authorization: `Bearer ${writerToken}` } },
    )
    expect(summaryRes.status).toBe(200)
    const summaryBuf = await summaryRes.arrayBuffer()
    const summaryBytes = summaryBuf.byteLength
    const summaryJson = JSON.parse(new TextDecoder().decode(summaryBuf)) as {
      ok: true
      data: {
        view: string
        authorizedOnly: boolean
        operations: Array<Record<string, unknown>>
      }
    }

    expect(summaryJson.data.view).toBe("summary")
    expect(summaryJson.data.authorizedOnly).toBe(true)
    expect(summaryJson.data.operations.map((o) => o.id)).toEqual(
      fullJson.data.operations.map((o) => o.id),
    )
    for (const op of summaryJson.data.operations) {
      expect(typeof op.id).toBe("string")
      expect(typeof op.version).toBe("string")
      expect(typeof op.mode).toBe("string")
      expect(typeof op.effect).toBe("string")
      expect(typeof op.description).toBe("string")
      expect(Array.isArray(op.permissions)).toBe(true)
      expect(typeof op.idempotencyRequired).toBe("boolean")
      expect("inputJsonSchema" in op).toBe(false)
      expect("outputJsonSchema" in op).toBe(false)
    }

    // Orders-of-magnitude reduction (full catalog is ~1 MB+, summary is ~10-25 KB)
    expect(fullBytes).toBeGreaterThan(200_000)
    expect(summaryBytes).toBeLessThan(fullBytes / 15)

    // 2. ?ids= filter respects authorized=true (reader cannot pull write ops via ?ids)
    const readerFilteredRes = await fetch(
      `${baseUrl}/v1/operations?authorized=true&workspaceId=ws-ms10-test&view=summary&ids=probe.syncRead,probe.asyncCompute`,
      { headers: { Authorization: `Bearer ${readerToken}` } },
    )
    expect(readerFilteredRes.status).toBe(200)
    const readerFilteredJson = (await readerFilteredRes.json()) as {
      ok: true
      data: { operations: Array<{ id: string }> }
    }
    expect(readerFilteredJson.data.operations.map((o) => o.id)).toEqual([
      "probe.syncRead",
    ])

    // 3. Invalid ?view returns 400 INVALID_ARGUMENT
    const invalidViewRes = await fetch(
      `${baseUrl}/v1/operations?view=invalid`,
      { headers: { Authorization: `Bearer ${writerToken}` } },
    )
    expect(invalidViewRes.status).toBe(400)
    expect(
      ApiErrorResponseSchema.parse(await invalidViewRes.json()).error.code,
    ).toBe("INVALID_ARGUMENT")

    // 4. SDK listOperationsSummary & listOperations({ view: "summary", ids }) parity
    const sdk = createClient({
      baseUrl,
      token: writerToken,
      workspaceId: "ws-ms10-test",
      projectId: "proj-liver",
    })
    const sdkSummary = await sdk.listOperationsSummary({ authorizedOnly: true })
    expect(sdkSummary.map((o) => o.id)).toEqual(
      fullJson.data.operations.map((o) => o.id),
    )

    const sdkFiltered = await sdk.listOperations({
      view: "summary",
      authorizedOnly: true,
      ids: ["probe.syncRead", "workspace.inspect"],
    })
    expect(sdkFiltered.map((o) => o.id)).toEqual([
      "probe.syncRead",
      "workspace.inspect",
    ])

    // 5. Empty ids: [] / ?ids= / ?ids=, return empty list instead of dumping full catalog
    const emptyIdsSdk = await sdk.listOperations({
      view: "summary",
      authorizedOnly: true,
      ids: [],
    })
    expect(emptyIdsSdk).toEqual([])
    const emptyIdsHttp = await fetch(
      `${baseUrl}/v1/operations?authorized=true&workspaceId=ws-ms10-test&view=summary&ids=,`,
      { headers: { Authorization: `Bearer ${writerToken}` } },
    )
    expect(emptyIdsHttp.status).toBe(200)
    expect(
      ((await emptyIdsHttp.json()) as { data: { operations: unknown[] } }).data
        .operations,
    ).toEqual([])

    // 6. Excessively large ?ids (>256) returns 400 INVALID_ARGUMENT
    const tooManyIds = Array.from({ length: 257 }, (_, i) => `op.${i}`).join(",")
    const tooManyRes = await fetch(
      `${baseUrl}/v1/operations?view=summary&ids=${tooManyIds}`,
      { headers: { Authorization: `Bearer ${writerToken}` } },
    )
    expect(tooManyRes.status).toBe(400)
    expect(
      ApiErrorResponseSchema.parse(await tooManyRes.json()).error.code,
    ).toBe("INVALID_ARGUMENT")
  })
})
