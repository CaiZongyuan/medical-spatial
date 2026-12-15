import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { getRequestListener } from "@hono/node-server"
import { afterEach, describe, expect, it } from "vitest"
import {
  ApiErrorResponseSchema,
  ArtifactListResponseSchema,
  ArtifactRevisionDetailResponseSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { sha256Bytes } from "@medical-spatial/core"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { createServerRuntime, type ServerRuntime } from "../src/app.js"
import { AuthManager } from "../src/auth.js"
import { WorkspaceRegistry } from "../src/workspace-registry.js"

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const SERVER_DIR = resolve(import.meta.dirname, "..")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

interface CliRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

async function runCliSubprocess(
  args: string[],
  envOverrides: Record<string, string>,
): Promise<CliRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 20_000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          ...envOverrides,
        },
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

async function startRuntimeOnLoopback(
  workspaceDir: string,
  workspaceId: string,
): Promise<{
  runtime: ServerRuntime
  server: Server
  baseUrl: string
  authManager: AuthManager
  workspaceRegistry: WorkspaceRegistry
  principalAToken: string
  principalBToken: string
  close: () => Promise<void>
}> {
  const authManager = new AuthManager()
  const workspaceRegistry = new WorkspaceRegistry({
    mode: "standalone",
    serviceId: `svc-ms11-${Date.now().toString(36)}`,
  })
  await workspaceRegistry.mountWorkspace({
    workspaceDir,
    workspaceId,
  })

  const principalACred = authManager.issueCredential({
    principal: {
      actorId: "caller-alpha-full",
      principalKind: "cli",
      allowedWorkspaces: [workspaceId],
      allowedProjects: [`${workspaceId}:*`],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.PROJECT_READ,
        SERVICE_PERMISSIONS.PROJECT_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.ASSET_READ,
        SERVICE_PERMISSIONS.EVENTS_READ,
      ],
    },
  })

  const principalBCred = authManager.issueCredential({
    principal: {
      actorId: "caller-beta-only",
      principalKind: "cli",
      allowedWorkspaces: [workspaceId],
      allowedProjects: [`${workspaceId}:proj-beta`],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.PROJECT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ASSET_READ,
        SERVICE_PERMISSIONS.EVENTS_READ,
      ],
    },
  })

  const runtime = createServerRuntime({
    persistentWorker: false,
    authManager,
    workspaceRegistry,
  })

  const server = createServer(getRequestListener(runtime.app.fetch))
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen)
    server.listen(0, "127.0.0.1", () => resolveListen())
  })
  const addr = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${addr.port}`
  workspaceRegistry.publishDiscoveries({ host: "127.0.0.1", port: addr.port })

  return {
    runtime,
    server,
    baseUrl,
    authManager,
    workspaceRegistry,
    principalAToken: principalACred.token,
    principalBToken: principalBCred.token,
    async close() {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      await runtime.close()
    },
  }
}

describe("MS-11 End-to-End Projects, Independent Scoping, Range Reads & Cross-Project Isolation", () => {
  const tempDirs: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) {
      await close().catch(() => {})
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("lets two callers create projects independently, isolates CLI/SDK switching, survives restart on pinned revisions, and enforces full query + error + cross-project hot-cache isolation", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "ms11-e2e-"))
    tempDirs.push(tmpRoot)
    const wsDir = join(tmpRoot, "workspace")
    const ctxTerminal1 = join(tmpRoot, "cli-ctx-term1.json")
    const ctxTerminal2 = join(tmpRoot, "cli-ctx-term2.json")
    const outSlicePath = join(tmpRoot, "downloaded-slice.bin")
    const workspaceId = "ws-ms11-e2e"

    let srv = await startRuntimeOnLoopback(wsDir, workspaceId)
    closers.push(srv.close)

    const sdkA = createClient({
      baseUrl: srv.baseUrl,
      token: srv.principalAToken,
      workspaceId,
    })

    // 1. Caller 1 (CLI) creates proj-alpha; Caller 2 (TS SDK) creates proj-beta
    const cliCreateAlpha = await runCliSubprocess(
      [
        "project",
        "create",
        "--name",
        "Alpha Liver Cohort",
        "--project-id",
        "proj-alpha",
        "--idempotency-key",
        "k-ms11-alpha",
        "--json",
      ],
      {
        MS_SERVICE_URL: srv.baseUrl,
        MS_TOKEN: srv.principalAToken,
        MS_WORKSPACE_ID: workspaceId,
      },
    )
    expect(cliCreateAlpha.exitCode).toBe(0)
    const alphaCreateJson = JSON.parse(cliCreateAlpha.stdout) as {
      ok: boolean
      replayed: boolean
      data: { workspaceId: string; projectId: string; project: { name: string } }
      receipt: { operationId: string; workspaceId: string; projectId: string }
    }
    expect(alphaCreateJson.ok).toBe(true)
    expect(alphaCreateJson.replayed).toBe(false)
    expect(alphaCreateJson.data.workspaceId).toBe(workspaceId)
    expect(alphaCreateJson.data.projectId).toBe("proj-alpha")
    expect(alphaCreateJson.receipt.workspaceId).toBe(workspaceId)
    expect(alphaCreateJson.receipt.projectId).toBe("proj-alpha")
    expect(containsLocalFilesystemPath(cliCreateAlpha.stdout)).toBe(false)

    // Replay same key + same input -> replayed: true, identical receipt operationId
    const cliReplayAlpha = await runCliSubprocess(
      [
        "project",
        "create",
        "--name",
        "Alpha Liver Cohort",
        "--project-id",
        "proj-alpha",
        "--idempotency-key",
        "k-ms11-alpha",
        "--json",
      ],
      {
        MS_SERVICE_URL: srv.baseUrl,
        MS_TOKEN: srv.principalAToken,
        MS_WORKSPACE_ID: workspaceId,
      },
    )
    expect(cliReplayAlpha.exitCode).toBe(0)
    const alphaReplayJson = JSON.parse(cliReplayAlpha.stdout) as {
      replayed: boolean
      receipt: { operationId: string }
    }
    expect(alphaReplayJson.replayed).toBe(true)
    expect(alphaReplayJson.receipt.operationId).toBe(
      alphaCreateJson.receipt.operationId,
    )

    // Same key + different input -> exit 5 IDEMPOTENCY_CONFLICT
    const cliConflictAlpha = await runCliSubprocess(
      [
        "project",
        "create",
        "--name",
        "Mutated Cohort Name",
        "--project-id",
        "proj-alpha",
        "--idempotency-key",
        "k-ms11-alpha",
        "--json",
      ],
      {
        MS_SERVICE_URL: srv.baseUrl,
        MS_TOKEN: srv.principalAToken,
        MS_WORKSPACE_ID: workspaceId,
      },
    )
    expect(cliConflictAlpha.exitCode).toBe(5)
    expect(JSON.parse(cliConflictAlpha.stdout).error.code).toBe(
      "IDEMPOTENCY_CONFLICT",
    )

    // Caller 2 (TS SDK) creates proj-beta
    const createdBeta = await sdkA.projects.create({
      name: "Beta Liver Cohort",
      projectId: "proj-beta",
      idempotencyKey: "k-ms11-beta",
    })
    expect(createdBeta.workspaceId).toBe(workspaceId)
    expect(createdBeta.projectId).toBe("proj-beta")
    expect(createdBeta.replayed).toBe(false)
    expect(createdBeta.receipt.projectId).toBe("proj-beta")

    // 2. Seed controlled same-name artifacts across projects AND within proj-alpha, plus scenes/measurements/jobs
    const mountedStore = srv.workspaceRegistry.getMountedWorkspace(workspaceId).store
    const alphaBytesV1 = new Uint8Array(64).map((_, i) => (i + 1) & 0xff)
    const alphaBytesV2 = new Uint8Array(64).map((_, i) => (i + 101) & 0xff)
    const alphaDupBytes = new Uint8Array(64).map((_, i) => (i + 151) & 0xff)
    const betaBytesV1 = new Uint8Array(64).map((_, i) => (255 - i) & 0xff)
    const sceneBytes = new TextEncoder().encode(
      JSON.stringify({ layout: "mpr-2x2", volumeRef: "vol-alpha-ct@2" }),
    )
    const measAlphaBytes = new TextEncoder().encode(JSON.stringify({ volumeMl: 1420.5 }))
    const measBetaBytes = new TextEncoder().encode(JSON.stringify({ volumeMl: 1185.2 }))

    const alphaCtR1 = mountedStore.putArtifact({
      projectId: "proj-alpha",
      artifactId: "vol-alpha-ct",
      kind: "volume",
      name: "baseline-ct",
      actorId: "caller-alpha-full",
      idempotencyKey: "k-seed-a-r1",
      operationName: "volume.seed",
      bytes: alphaBytesV1,
      mediaType: "application/octet-stream",
      payload: { tag: "alpha-v1" },
    })
    const alphaCtR2 = mountedStore.putArtifact({
      projectId: "proj-alpha",
      artifactId: "vol-alpha-ct",
      kind: "volume",
      name: "baseline-ct",
      actorId: "caller-alpha-full",
      idempotencyKey: "k-seed-a-r2",
      operationName: "volume.seed",
      bytes: alphaBytesV2,
      mediaType: "application/octet-stream",
      parentRevision: 1,
      sources: [{ id: "vol-alpha-ct", revision: 1 }],
      payload: { tag: "alpha-v2" },
    })
    const alphaCtDup = mountedStore.putArtifact({
      projectId: "proj-alpha",
      artifactId: "vol-alpha-ct-dup",
      kind: "volume",
      name: "baseline-ct",
      actorId: "caller-alpha-full",
      idempotencyKey: "k-seed-a-dup",
      operationName: "volume.seed",
      bytes: alphaDupBytes,
      mediaType: "application/octet-stream",
      payload: { tag: "alpha-same-name-second-id" },
    })
    const alphaScene = mountedStore.putArtifact({
      projectId: "proj-alpha",
      artifactId: "scene-alpha-entry",
      kind: "scene",
      name: "Alpha Entry Scene",
      actorId: "caller-alpha-full",
      idempotencyKey: "k-seed-a-scene",
      operationName: "scene.seed",
      bytes: sceneBytes,
      mediaType: "application/json",
      sources: [{ id: "vol-alpha-ct", revision: 2 }],
      payload: { layout: "mpr-2x2" },
    })
    mountedStore.putArtifact({
      projectId: "proj-alpha",
      artifactId: "meas-alpha-vol",
      kind: "measurement",
      name: "liver-volume-ml",
      actorId: "caller-alpha-full",
      idempotencyKey: "k-seed-a-meas",
      operationName: "measure.seed",
      bytes: measAlphaBytes,
      mediaType: "application/json",
      sources: [{ id: "vol-alpha-ct", revision: 1 }],
      payload: { value: 1420.5, unit: "mL" },
    })
    const betaCtR1 = mountedStore.putArtifact({
      projectId: "proj-beta",
      artifactId: "vol-beta-ct",
      kind: "volume",
      name: "baseline-ct",
      actorId: "caller-alpha-full",
      idempotencyKey: "k-seed-b-r1",
      operationName: "volume.seed",
      bytes: betaBytesV1,
      mediaType: "application/octet-stream",
      payload: { tag: "beta-v1" },
    })
    mountedStore.putArtifact({
      projectId: "proj-beta",
      artifactId: "meas-beta-vol",
      kind: "measurement",
      name: "liver-volume-ml",
      actorId: "caller-alpha-full",
      idempotencyKey: "k-seed-b-meas",
      operationName: "measure.seed",
      bytes: measBetaBytes,
      mediaType: "application/json",
      sources: [{ id: "vol-beta-ct", revision: 1 }],
      payload: { value: 1185.2, unit: "mL" },
    })

    // Seed active jobs in both projects for workspace.inspect & /v1/jobs isolation tests
    mountedStore.registerJob({
      jobId: "job-alpha-secret",
      projectId: "proj-alpha",
      operationName: "probe.asyncCompute",
      status: "running",
    })
    mountedStore.registerJob({
      jobId: "job-beta-ok",
      projectId: "proj-beta",
      operationName: "probe.asyncCompute",
      status: "queued",
    })

    const alphaAssetId = alphaCtR1.revision.assets[0]!.assetId
    const betaAssetId = betaCtR1.revision.assets[0]!.assetId
    expect(alphaCtR1.revision.assets[0]!.sha256).toBe(sha256Bytes(alphaBytesV1))
    expect(betaCtR1.revision.assets[0]!.sha256).toBe(sha256Bytes(betaBytesV1))
    expect(alphaAssetId).not.toBe(betaAssetId)

    // 3. Two CLI terminals + immutable SDK clients: switching Terminal 1 NEVER mutates Terminal 2 or SDK!
    const sdkAlpha = sdkA.projects.open("proj-alpha")
    const sdkBeta = sdkA.projects.open("proj-beta")

    expect(
      (
        await runCliSubprocess(
          ["project", "use", "proj-alpha", "--context-file", ctxTerminal1, "--json"],
          { MS_SERVICE_URL: srv.baseUrl, MS_TOKEN: srv.principalAToken, MS_WORKSPACE_ID: workspaceId },
        )
      ).exitCode,
    ).toBe(0)
    expect(
      (
        await runCliSubprocess(
          ["project", "use", "proj-alpha", "--context-file", ctxTerminal2, "--json"],
          { MS_SERVICE_URL: srv.baseUrl, MS_TOKEN: srv.principalAToken, MS_WORKSPACE_ID: workspaceId },
        )
      ).exitCode,
    ).toBe(0)

    // Switch Terminal 1 -> proj-beta; Terminal 2 stays on proj-alpha!
    const term1Switch = await runCliSubprocess(
      ["project", "use", "proj-beta", "--context-file", ctxTerminal1, "--json"],
      { MS_SERVICE_URL: srv.baseUrl, MS_TOKEN: srv.principalAToken, MS_WORKSPACE_ID: workspaceId },
    )
    expect(term1Switch.exitCode).toBe(0)
    expect(containsLocalFilesystemPath(term1Switch.stdout)).toBe(false)

    const [term1Inspect, term2Inspect, sdkAlphaInspect, sdkBetaInspect] =
      await Promise.all([
        runCliSubprocess(
          ["project", "inspect", "--context-file", ctxTerminal1, "--json"],
          { MS_SERVICE_URL: srv.baseUrl, MS_TOKEN: srv.principalAToken, MS_WORKSPACE_ID: workspaceId },
        ),
        runCliSubprocess(
          ["project", "inspect", "--context-file", ctxTerminal2, "--json"],
          { MS_SERVICE_URL: srv.baseUrl, MS_TOKEN: srv.principalAToken, MS_WORKSPACE_ID: workspaceId },
        ),
        sdkAlpha.inspect(),
        sdkBeta.inspect(),
      ])

    expect(term1Inspect.exitCode).toBe(0)
    expect(term2Inspect.exitCode).toBe(0)
    const term1Data = JSON.parse(term1Inspect.stdout).data
    const term2Data = JSON.parse(term2Inspect.stdout).data
    expect(term1Data.projectId).toBe("proj-beta")
    expect(term2Data.projectId).toBe("proj-alpha")
    expect(sdkAlphaInspect.projectId).toBe("proj-alpha")
    expect(sdkAlphaInspect.entrySceneRef).toEqual({
      id: alphaScene.revision.id,
      revision: 1,
    })
    expect(sdkBetaInspect.projectId).toBe("proj-beta")

    // Both terminals see "baseline-ct" with distinct artifact IDs and distinct digests!
    const term1Baseline = term1Data.artifacts.find(
      (e: { artifact: { name: string } }) => e.artifact.name === "baseline-ct",
    )
    const term2Baseline = term2Data.artifacts.find(
      (e: { artifact: { name: string } }) => e.artifact.name === "baseline-ct",
    )
    expect(term1Baseline.pinnedRef.id).toBe("vol-beta-ct")
    expect(term2Baseline.pinnedRef.id).toBe("vol-alpha-ct")
    expect(term1Baseline.latestContentSha256).not.toBe(
      term2Baseline.latestContentSha256,
    )

    // Per-command --project overrides Terminal 1's context file without mutating ctxTerminal1
    const term1Override = await runCliSubprocess(
      [
        "project",
        "inspect",
        "--context-file",
        ctxTerminal1,
        "--project",
        "proj-alpha",
        "--json",
      ],
      { MS_SERVICE_URL: srv.baseUrl, MS_TOKEN: srv.principalAToken, MS_WORKSPACE_ID: workspaceId },
    )
    expect(term1Override.exitCode).toBe(0)
    expect(JSON.parse(term1Override.stdout).data.projectId).toBe("proj-alpha")
    expect(JSON.parse(readFileSync(ctxTerminal1, "utf8")).projectId).toBe("proj-beta")

    // 4. Pagination, kind filtering, revision detail, full + HTTP 206 Range + 416 invalid Range, 404, 426 protocol mismatch
    const page1 = await sdkA.artifacts.list({ limit: 2 })
    expect(page1.totalCount).toBe(6)
    expect(page1.items).toHaveLength(2)
    expect(page1.nextCursor).not.toBeNull()
    const page2 = await sdkA.artifacts.list({ limit: 2, cursor: page1.nextCursor! })
    const page3 = await sdkA.artifacts.list({ limit: 2, cursor: page2.nextCursor! })
    expect(page3.nextCursor).toBeNull()
    expect(
      [...page1.items, ...page2.items, ...page3.items].map((a) => a.id),
    ).toEqual([
      "vol-alpha-ct",
      "vol-alpha-ct-dup",
      "scene-alpha-entry",
      "meas-alpha-vol",
      "vol-beta-ct",
      "meas-beta-vol",
    ])

    const volumesOnly = await sdkAlpha.artifacts.list({ kind: "volume" })
    expect(volumesOnly.items.map((a) => a.id)).toEqual([
      "vol-alpha-ct",
      "vol-alpha-ct-dup",
    ])
    expect(volumesOnly.items.every((a) => a.name === "baseline-ct")).toBe(true)

    // Fixed revision detail via HTTP + SDK + CLI
    const httpDetailRes = await fetch(
      `${srv.baseUrl}/v1/artifacts/vol-alpha-ct/revisions/1?workspaceId=${workspaceId}&projectId=proj-alpha`,
      { headers: { Authorization: `Bearer ${srv.principalAToken}` } },
    )
    expect(httpDetailRes.status).toBe(200)
    const httpDetail = ArtifactRevisionDetailResponseSchema.parse(
      await httpDetailRes.json(),
    )
    expect(httpDetail.data.workspaceId).toBe(workspaceId)
    expect(httpDetail.data.projectId).toBe("proj-alpha")
    expect(httpDetail.data.payload).toEqual({ tag: "alpha-v1" })
    expect(httpDetail.data.revision.contentSha256).toBe(
      alphaCtR1.revision.contentSha256,
    )

    // Missing artifact/revision -> 404 RESOURCE_NOT_FOUND
    await expect(
      sdkAlpha.artifacts.getRevision("vol-does-not-exist", 1),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND", httpStatus: 404 })
    await expect(
      sdkAlpha.artifacts.getRevision("vol-alpha-ct", 99),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND", httpStatus: 404 })

    // Unknown protocol version -> 426 SERVICE_PROTOCOL_INCOMPATIBLE (zero data leak!)
    const badProtoSdk = createClient({
      baseUrl: srv.baseUrl,
      token: srv.principalAToken,
      workspaceId,
      protocolVersion: 99,
    })
    await expect(badProtoSdk.workspaceInspect()).rejects.toMatchObject({
      code: "SERVICE_PROTOCOL_INCOMPATIBLE",
      httpStatus: 426,
    })
    const badSchemaRes = await fetch(
      `${srv.baseUrl}/v1/artifacts?workspaceId=${workspaceId}`,
      {
        headers: {
          Authorization: `Bearer ${srv.principalAToken}`,
          "X-MS-Schema-Version": "99",
        },
      },
    )
    expect(badSchemaRes.status).toBe(426)
    const badSchemaJson = ApiErrorResponseSchema.parse(await badSchemaRes.json())
    expect(badSchemaJson.error.code).toBe("UNSUPPORTED_SCHEMA_VERSION")
    expect(JSON.stringify(badSchemaJson)).not.toContain("proj-alpha")

    // 5. Strict Cross-Project Isolation for Principal B (proj-beta ONLY) BEFORE and AFTER hot-cache warm-up!
    const sdkB = createClient({
      baseUrl: srv.baseUrl,
      token: srv.principalBToken,
      workspaceId,
    })

    // Cold MISS cross-project asset read -> 403 PERMISSION_DENIED
    const coldBetaDenied = await fetch(
      `${srv.baseUrl}/v1/assets/${alphaAssetId}?workspaceId=${workspaceId}`,
      { headers: { Authorization: `Bearer ${srv.principalBToken}` } },
    )
    expect(coldBetaDenied.status).toBe(403)
    const coldDeniedText = await coldBetaDenied.text()
    expect(JSON.parse(coldDeniedText).error.code).toBe("PERMISSION_DENIED")
    expect(coldDeniedText).not.toContain("proj-alpha")

    // Warm up alphaAssetId AND betaAssetId into the server's in-memory hot cache (MISS -> HIT)
    const warmAlphaMiss = await sdkAlpha.assets.read(alphaAssetId)
    expect(warmAlphaMiss.status).toBe(200)
    expect(warmAlphaMiss.cacheStatus).toBe("MISS")
    expect(warmAlphaMiss.acceptRanges).toBe("bytes")
    expect(sha256Bytes(warmAlphaMiss.bytes)).toBe(sha256Bytes(alphaBytesV1))

    const warmAlphaHit = await sdkAlpha.assets.read(alphaAssetId)
    expect(warmAlphaHit.cacheStatus).toBe("HIT")

    // HTTP 206 Partial Content Range read (on hot cache!) via SDK + CLI
    const alphaRange = await sdkAlpha.assets.read(alphaAssetId, {
      range: { start: 4, end: 19 },
    })
    expect(alphaRange.status).toBe(206)
    expect(alphaRange.cacheStatus).toBe("HIT")
    expect(alphaRange.contentRange).toBe("bytes 4-19/64")
    expect(alphaRange.acceptRanges).toBe("bytes")
    expect([...alphaRange.bytes]).toEqual([...alphaBytesV1.slice(4, 20)])

    const cliRange = await runCliSubprocess(
      [
        "assets",
        "read",
        alphaAssetId,
        "--context-file",
        ctxTerminal2,
        "--range",
        "4-19",
        "--out",
        outSlicePath,
        "--json",
      ],
      { MS_SERVICE_URL: srv.baseUrl, MS_TOKEN: srv.principalAToken, MS_WORKSPACE_ID: workspaceId },
    )
    expect(cliRange.exitCode).toBe(0)
    expect(containsLocalFilesystemPath(cliRange.stdout)).toBe(false)
    expect([...readFileSync(outSlicePath)]).toEqual([...alphaBytesV1.slice(4, 20)])

    // Out-of-bounds & malformed Range -> 416 INVALID_ARGUMENT
    for (const badRange of ["bytes=0-9999", "bytes=30-10", "bytes=64-70", "items=0-5"]) {
      const badRangeRes = await fetch(
        `${srv.baseUrl}/v1/assets/${alphaAssetId}?workspaceId=${workspaceId}&projectId=proj-alpha`,
        {
          headers: {
            Authorization: `Bearer ${srv.principalAToken}`,
            Range: badRange,
          },
        },
      )
      expect(badRangeRes.status).toBe(416)
      expect(badRangeRes.headers.get("content-range")).toBe("bytes */64")
      const errBody = ApiErrorResponseSchema.parse(await badRangeRes.json())
      expect(errBody.error.code).toBe("INVALID_ARGUMENT")
    }

    // NOW test Principal B across EVERY surface while alphaAssetId is HOT in cache!
    // (a) project.list omits proj-alpha (even with limit=1!)
    const bProjects = await sdkB.projects.list({ limit: 1 })
    expect(bProjects.totalCount).toBe(1)
    expect(bProjects.nextCursor).toBeNull()
    expect(bProjects.items.map((p) => p.projectId)).toEqual(["proj-beta"])
    expect(JSON.stringify(bProjects)).not.toContain("proj-alpha")

    // (b) workspace.inspect omits proj-alpha & job-alpha-secret
    const bWs = await sdkB.workspaceInspect()
    expect(bWs.projects.map((p) => p.projectId)).toEqual(["proj-beta"])
    expect(bWs.activeJobs.map((j) => j.jobId)).toEqual(["job-beta-ok"])
    expect(JSON.stringify(bWs)).not.toContain("proj-alpha")
    expect(JSON.stringify(bWs)).not.toContain("job-alpha-secret")

    // (c) project.inspect(proj-alpha) -> 403 PERMISSION_DENIED
    await expect(sdkB.projects.open("proj-alpha").inspect()).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      httpStatus: 403,
    })

    // (d) GET /v1/artifacts?projectId=proj-alpha -> 403; workspace-wide omits proj-alpha
    const bAlphaArtsRes = await fetch(
      `${srv.baseUrl}/v1/artifacts?workspaceId=${workspaceId}&projectId=proj-alpha`,
      { headers: { Authorization: `Bearer ${srv.principalBToken}` } },
    )
    expect(bAlphaArtsRes.status).toBe(403)

    const bAllArtsRes = await fetch(
      `${srv.baseUrl}/v1/artifacts?workspaceId=${workspaceId}&limit=1`,
      { headers: { Authorization: `Bearer ${srv.principalBToken}` } },
    )
    expect(bAllArtsRes.status).toBe(200)
    const bAllArts = ArtifactListResponseSchema.parse(await bAllArtsRes.json())
    expect(bAllArts.data.totalCount).toBe(2)
    expect(bAllArts.data.items.every((a) => a.projectId === "proj-beta")).toBe(true)
    expect(JSON.stringify(bAllArts)).not.toContain("proj-alpha")

    // (e) GET /v1/artifacts/vol-alpha-ct/revisions/1 (with & without projectId=proj-beta) -> 403 ZERO proj-alpha leak!
    for (const url of [
      `${srv.baseUrl}/v1/artifacts/vol-alpha-ct/revisions/1?workspaceId=${workspaceId}`,
      `${srv.baseUrl}/v1/artifacts/vol-alpha-ct/revisions/1?workspaceId=${workspaceId}&projectId=proj-beta`,
      `${srv.baseUrl}/v1/artifacts/vol-alpha-ct/revisions/999?workspaceId=${workspaceId}`,
    ]) {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${srv.principalBToken}` },
      })
      expect(res.status).toBe(403)
      const text = await res.text()
      expect(JSON.parse(text).error.code).toBe("PERMISSION_DENIED")
      expect(text).not.toContain("proj-alpha")
    }

    // (f) HOT-CACHE GET /v1/assets/:alphaAssetId (BOTH full AND Range!) -> 403 ZERO proj-alpha leak!
    for (const extraHeaders of [{}, { Range: "bytes=0-7" }]) {
      const res = await fetch(
        `${srv.baseUrl}/v1/assets/${alphaAssetId}?workspaceId=${workspaceId}`,
        {
          headers: {
            Authorization: `Bearer ${srv.principalBToken}`,
            ...extraHeaders,
          },
        },
      )
      expect(res.status).toBe(403)
      const text = await res.text()
      expect(JSON.parse(text).error.code).toBe("PERMISSION_DENIED")
      expect(text).not.toContain("proj-alpha")
    }

    // (g) GET /v1/events (workspace-wide omits proj-alpha; explicit proj-alpha -> 403)
    const bEvents = await sdkB.readEventsSnapshot({ afterSeq: 0 })
    expect(bEvents.events.length).toBeGreaterThan(0)
    expect(bEvents.events.every((e) => e.projectId === "proj-beta")).toBe(true)
    expect(JSON.stringify(bEvents)).not.toContain("proj-alpha")

    await expect(
      sdkB.readEventsSnapshot({ projectId: "proj-alpha", afterSeq: 0 }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // (h) GET /v1/jobs/job-alpha-secret -> 403 ZERO proj-alpha leak!
    const bJobDenied = await fetch(
      `${srv.baseUrl}/v1/jobs/job-alpha-secret?workspaceId=${workspaceId}`,
      { headers: { Authorization: `Bearer ${srv.principalBToken}` } },
    )
    expect(bJobDenied.status).toBe(403)
    const bJobDeniedText = await bJobDenied.text()
    expect(JSON.parse(bJobDeniedText).error.code).toBe("PERMISSION_DENIED")
    expect(bJobDeniedText).not.toContain("proj-alpha")

    // (i) B-1 Regression: single-project principals holding workspace.write and/or project.write
    //     restricted to ws:proj-beta MUST be rejected (403 PERMISSION_DENIED) on both
    //     POST /v1/operations/project.create and legacy POST /v1/workspaces/:ws/projects,
    //     with ZERO rogue project creation and ZERO proj-alpha existence disclosure!
    const betaWsWriteCred = srv.authManager.issueCredential({
      principal: {
        actorId: "beta-ws-write-only",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: [`${workspaceId}:proj-beta`],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        ],
      },
    })
    const betaProjWriteCred = srv.authManager.issueCredential({
      principal: {
        actorId: "beta-proj-write-scoped",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: [`${workspaceId}:proj-beta`],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.PROJECT_WRITE,
        ],
      },
    })

    for (const cred of [betaWsWriteCred, betaProjWriteCred]) {
      for (const payload of [
        { name: "Rogue Auto Project" },
        { projectId: "proj-rogue", name: "Rogue Explicit Project" },
        { projectId: "proj-alpha", name: "Probe Existing Alpha" },
      ]) {
        const opRes = await fetch(`${srv.baseUrl}/v1/operations/project.create`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cred.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workspaceId,
            idempotencyKey: `k-deny-${cred.principal.actorId}-${payload.projectId ?? "auto"}`,
            input: payload,
          }),
        })
        expect(opRes.status).toBe(403)
        const opText = await opRes.text()
        expect(ApiErrorResponseSchema.parse(JSON.parse(opText)).error.code).toBe(
          "PERMISSION_DENIED",
        )
        expect(opText).not.toContain("proj-alpha")
        expect(opText).not.toContain("already exists")

        const legacyRes = await fetch(
          `${srv.baseUrl}/v1/workspaces/${workspaceId}/projects`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cred.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
          },
        )
        expect(legacyRes.status).toBe(403)
        const legacyText = await legacyRes.text()
        expect(
          ApiErrorResponseSchema.parse(JSON.parse(legacyText)).error.code,
        ).toBe("PERMISSION_DENIED")
        expect(legacyText).not.toContain("proj-alpha")
        expect(legacyText).not.toContain("already exists")
      }

      // Single-project principal MUST NOT see project.create advertised in workspace.inspect or project.inspect
      const scopedSdk = createClient({
        baseUrl: srv.baseUrl,
        token: cred.token,
        workspaceId,
      })
      const scopedWs = await scopedSdk.workspaceInspect()
      expect(scopedWs.availableOperationIds).not.toContain("project.create")
      const scopedProj = await scopedSdk.projects.open("proj-beta").inspect()
      expect(scopedProj.availableOperationIds).not.toContain("project.create")
    }

    // Reserved projectId "__workspace__" -> 400 INVALID_ARGUMENT on both creation endpoints
    const reservedOpRes = await fetch(
      `${srv.baseUrl}/v1/operations/project.create`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv.principalAToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId,
          idempotencyKey: "k-reserved-sentinel",
          input: { projectId: "__workspace__", name: "Reserved Sentinel" },
        }),
      },
    )
    expect(reservedOpRes.status).toBe(400)
    expect(
      ApiErrorResponseSchema.parse(await reservedOpRes.json()).error.code,
    ).toBe("INVALID_ARGUMENT")

    const reservedLegacyRes = await fetch(
      `${srv.baseUrl}/v1/workspaces/${workspaceId}/projects`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv.principalAToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          projectId: "__workspace__",
          name: "Reserved Sentinel",
        }),
      },
    )
    expect(reservedLegacyRes.status).toBe(400)
    expect(
      ApiErrorResponseSchema.parse(await reservedLegacyRes.json()).error.code,
    ).toBe("INVALID_ARGUMENT")

    // Overlong cursor (> 512 chars) on GET /v1/artifacts -> 400 INVALID_ARGUMENT
    const longCursorRes = await fetch(
      `${srv.baseUrl}/v1/artifacts?workspaceId=${workspaceId}&cursor=${"x".repeat(513)}`,
      { headers: { Authorization: `Bearer ${srv.principalAToken}` } },
    )
    expect(longCursorRes.status).toBe(400)
    expect(
      ApiErrorResponseSchema.parse(await longCursorRes.json()).error.code,
    ).toBe("INVALID_ARGUMENT")

    // Verify still strictly 2 projects (proj-alpha, proj-beta) — zero rogue projects created
    expect((await sdkA.projects.list()).items.map((p) => p.projectId)).toEqual([
      "proj-alpha",
      "proj-beta",
    ])

    // Meanwhile Principal B succeeds cleanly on proj-beta (artifact, revision, hot-cache asset + Range, job)!
    const bBetaDetail = await sdkB.projects
      .open("proj-beta")
      .artifacts.getRevision("vol-beta-ct", 1)
    expect(bBetaDetail.projectId).toBe("proj-beta")
    const bBetaMiss = await sdkB.projects.open("proj-beta").assets.read(betaAssetId)
    expect(bBetaMiss.cacheStatus).toBe("MISS")
    const bBetaHitRange = await sdkB.projects
      .open("proj-beta")
      .assets.read(betaAssetId, { range: "0-7" })
    expect(bBetaHitRange.status).toBe(206)
    expect(bBetaHitRange.cacheStatus).toBe("HIT")
    expect([...bBetaHitRange.bytes]).toEqual([...betaBytesV1.slice(0, 8)])
    expect((await sdkB.getJob("job-beta-ok")).projectId).toBe("proj-beta")

    // 6. FULL SERVICE RESTART -> pinned artifactId@revision & project.create idempotency survive intact!
    await srv.close()
    closers.pop()

    srv = await startRuntimeOnLoopback(wsDir, workspaceId)
    closers.push(srv.close)

    const restartedSdkA = createClient({
      baseUrl: srv.baseUrl,
      token: srv.principalAToken,
      workspaceId,
    })

    // Re-open pinned vol-alpha-ct@1 (NOT @2!), vol-alpha-ct-dup@1, and vol-beta-ct@1 after restart
    const [rAlpha1, rAlpha2, rAlphaDup, rBeta1] = await Promise.all([
      restartedSdkA.projects.open("proj-alpha").artifacts.getRevision("vol-alpha-ct", 1),
      restartedSdkA.projects.open("proj-alpha").artifacts.getRevision("vol-alpha-ct", 2),
      restartedSdkA.projects.open("proj-alpha").artifacts.getRevision("vol-alpha-ct-dup", 1),
      restartedSdkA.projects.open("proj-beta").artifacts.getRevision("vol-beta-ct", 1),
    ])

    expect(rAlpha1.revision.contentSha256).toBe(alphaCtR1.revision.contentSha256)
    expect(rAlpha2.revision.contentSha256).toBe(alphaCtR2.revision.contentSha256)
    expect(rAlphaDup.revision.contentSha256).toBe(alphaCtDup.revision.contentSha256)
    expect(rBeta1.revision.contentSha256).toBe(betaCtR1.revision.contentSha256)

    const restartedBytes = await restartedSdkA.projects
      .open("proj-alpha")
      .assets.read(rAlpha1.assets[0]!.assetId)
    expect(sha256Bytes(restartedBytes.bytes)).toBe(sha256Bytes(alphaBytesV1))

    // CLI artifacts get pinned ref after restart
    const cliPinnedAfterRestart = await runCliSubprocess(
      [
        "artifacts",
        "get",
        "vol-alpha-ct@1",
        "--context-file",
        ctxTerminal2,
        "--json",
      ],
      {
        MS_SERVICE_URL: srv.baseUrl,
        MS_TOKEN: srv.principalAToken,
        MS_WORKSPACE_ID: workspaceId,
      },
    )
    expect(cliPinnedAfterRestart.exitCode).toBe(0)
    const cliPinnedJson = JSON.parse(cliPinnedAfterRestart.stdout)
    expect(cliPinnedJson.data.revision.contentSha256).toBe(
      alphaCtR1.revision.contentSha256,
    )
    expect(cliPinnedJson.data.payload).toEqual({ tag: "alpha-v1" })

    // project.create idempotency replay ALSO survives service restart!
    const postRestartReplay = await restartedSdkA.projects.create({
      name: "Alpha Liver Cohort",
      projectId: "proj-alpha",
      idempotencyKey: "k-ms11-alpha",
    })
    expect(postRestartReplay.replayed).toBe(true)
    expect(postRestartReplay.receipt.operationId).toBe(
      alphaCreateJson.receipt.operationId,
    )
    expect((await restartedSdkA.projects.list()).totalCount).toBe(2)

    // Verify zero path leaks across SDK error objects too
    const postRestartBadProto = createClient({
      baseUrl: srv.baseUrl,
      token: srv.principalAToken,
      workspaceId,
      protocolVersion: 99,
    })
    let caughtErr: unknown
    try {
      await postRestartBadProto.projects.list()
    } catch (e) {
      caughtErr = e
    }
    expect(caughtErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((caughtErr as MedicalSpatialApiError).code).toBe(
      "SERVICE_PROTOCOL_INCOMPATIBLE",
    )
    expect((caughtErr as MedicalSpatialApiError).httpStatus).toBe(426)
    expect(SCHEMA_VERSION).toBe(1)
  }, 45_000)

  it("matches live HTTP semantics with @hono/cli hono routes & hono request for MS-11 routes and protocol guard", async () => {
    const honoBin = resolve(
      SERVER_DIR,
      "node_modules",
      "@hono",
      "cli",
      "dist",
      "cli.js",
    )
    const { stdout: routesOut } = await execFileAsync(
      process.execPath,
      [honoBin, "routes", "src/app.ts"],
      { cwd: SERVER_DIR, timeout: 20_000 },
    )
    expect(routesOut).toContain("/v1/artifacts")
    expect(routesOut).toContain("/v1/artifacts/:id/revisions/:rev")
    expect(routesOut).toContain("/v1/assets/:assetId")

    // Unauthenticated /v1/artifacts via hono request matches live HTTP 401 UNAUTHORIZED
    const { stdout: unauthArtifactsOut } = await execFileAsync(
      process.execPath,
      [honoBin, "request", "/v1/artifacts", "src/app.ts"],
      { cwd: SERVER_DIR, timeout: 20_000 },
    )
    const unauthArtifactsJson = JSON.parse(unauthArtifactsOut) as {
      ok: boolean
      data: {
        status: number
        headers: Record<string, string>
        body: { ok: boolean; error: { code: string } }
      }
    }
    expect(unauthArtifactsJson.ok).toBe(true)
    expect(unauthArtifactsJson.data.status).toBe(401)
    expect(unauthArtifactsJson.data.headers["x-ms-protocol-version"]).toBe("1")
    expect(unauthArtifactsJson.data.body.ok).toBe(false)
    expect(unauthArtifactsJson.data.body.error.code).toBe("UNAUTHORIZED")

    // Incompatible X-MS-Protocol-Version via hono request matches live HTTP 426 SERVICE_PROTOCOL_INCOMPATIBLE
    const { stdout: badProtoOut } = await execFileAsync(
      process.execPath,
      [
        honoBin,
        "request",
        "-H",
        "X-MS-Protocol-Version: 99",
        "/v1/health",
        "src/app.ts",
      ],
      { cwd: SERVER_DIR, timeout: 20_000 },
    )
    const badProtoJson = JSON.parse(badProtoOut) as {
      ok: boolean
      data: {
        status: number
        body: { ok: boolean; error: { code: string } }
      }
    }
    expect(badProtoJson.ok).toBe(true)
    expect(badProtoJson.data.status).toBe(426)
    expect(badProtoJson.data.body.ok).toBe(false)
    expect(badProtoJson.data.body.error.code).toBe(
      "SERVICE_PROTOCOL_INCOMPATIBLE",
    )
  }, 30_000)
})
