import { describe, expect, it } from "vitest"
import {
  MedicalSpatialApiError,
  type SseStreamItem,
  createClient,
  isAsyncOperationResponse,
} from "../src/index.js"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  let index = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]))
        index += 1
      } else {
        controller.close()
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  })
}

describe("@medical-spatial/sdk (MS-10)", () => {
  it("handles health, operation discovery, sync/async execution, job wait/cancel, and structured API errors", async () => {
    let pollCount = 0
    const seenAuthHeaders: Array<string | null> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      seenAuthHeaders.push(headers.get("Authorization"))

      if (url.pathname === "/v1/health") {
        return jsonResponse({
          ok: true,
          operationId: "system.health",
          data: {
            schemaVersion: 1,
            status: "ok",
            service: {
              name: "medical-spatial-core",
              version: "0.1.0",
              runtime: "node",
              nodeVersion: "v24.19.0",
            },
            sqlite: { driver: "node:sqlite", status: "ok" },
            worker: { status: "ok", protocolVersion: 1, expectedProtocolVersion: 1 },
            checkedAt: "2026-12-15T16:00:00.000Z",
          },
        })
      }

      if (url.pathname === "/v1/operations") {
        return jsonResponse({
          ok: true,
          operationId: "operations.list",
          data: {
            schemaVersion: 1,
            operations: [
              {
                schemaVersion: 1,
                id: "probe.syncRead",
                version: "1.0.0",
                description: "Sync probe",
                mode: "sync",
                effect: "read",
                permissions: ["workspace.read"],
                idempotencyRequired: false,
                inputJsonSchema: { type: "object" },
                outputJsonSchema: { type: "object" },
              },
            ],
          },
        })
      }

      if (url.pathname === "/v1/operations/probe.syncRead" && init?.method === "GET") {
        return jsonResponse({
          ok: true,
          operationId: "operations.describe",
          data: {
            schemaVersion: 1,
            id: "probe.syncRead",
            version: "1.0.0",
            description: "Sync probe",
            mode: "sync",
            effect: "read",
            permissions: ["workspace.read"],
            idempotencyRequired: false,
            inputJsonSchema: { type: "object" },
            outputJsonSchema: { type: "object" },
          },
        })
      }

      if (url.pathname === "/v1/operations/probe.syncRead" && init?.method === "POST") {
        return jsonResponse(
          {
            ok: true,
            operationId: "probe.syncRead",
            operationVersion: "1.0.0",
            data: { echo: "sdk-ok" },
          },
          200,
        )
      }

      if (url.pathname === "/v1/operations/probe.asyncCompute" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { idempotencyKey?: string }
        if (body.idempotencyKey === "conflict-key") {
          return jsonResponse(
            {
              ok: false,
              operationId: "probe.asyncCompute",
              error: {
                code: "IDEMPOTENCY_CONFLICT",
                message: "Conflicting input for idempotencyKey.",
                details: { idempotencyKey: "conflict-key" },
                retryable: false,
                suggestions: ["Use a fresh idempotencyKey."],
              },
            },
            409,
          )
        }
        return jsonResponse(
          {
            ok: true,
            operationId: "probe.asyncCompute",
            operationVersion: "1.0.0",
            jobId: "job-sdk-01",
            status: "queued",
            replayed: false,
          },
          202,
        )
      }

      if (url.pathname === "/v1/jobs/job-sdk-01" && init?.method === "GET") {
        pollCount += 1
        const done = pollCount >= 2
        return jsonResponse({
          ok: true,
          operationId: "jobs.get",
          data: {
            schemaVersion: 1,
            jobId: "job-sdk-01",
            workspaceId: "ws-1",
            projectId: "proj-1",
            actorId: "actor-1",
            operationId: "probe.asyncCompute",
            operationName: "probe.asyncCompute",
            operationVersion: "1.0.0",
            idempotencyKey: "k-1",
            inputHash: "a".repeat(64),
            status: done ? "succeeded" : "running",
            progress: {
              percent: done ? 100 : 50,
              phase: done ? "succeeded" : "computing",
              updatedAt: "2026-12-15T16:00:01.000Z",
            },
            result: done ? { ok: true } : null,
            receipt: null,
            error: null,
            createdAt: "2026-12-15T16:00:00.000Z",
            updatedAt: "2026-12-15T16:00:01.000Z",
            completedAt: done ? "2026-12-15T16:00:01.000Z" : null,
          },
        })
      }

      if (url.pathname === "/v1/jobs/job-sdk-01/cancel" && init?.method === "POST") {
        return jsonResponse({
          ok: true,
          operationId: "jobs.cancel",
          data: {
            schemaVersion: 1,
            jobId: "job-sdk-01",
            workspaceId: "ws-1",
            projectId: "proj-1",
            actorId: "actor-1",
            operationId: "probe.asyncCompute",
            operationName: "probe.asyncCompute",
            operationVersion: "1.0.0",
            idempotencyKey: "k-1",
            inputHash: "a".repeat(64),
            status: "succeeded",
            progress: null,
            result: { ok: true },
            receipt: null,
            error: null,
            createdAt: "2026-12-15T16:00:00.000Z",
            updatedAt: "2026-12-15T16:00:01.000Z",
            completedAt: "2026-12-15T16:00:01.000Z",
          },
        })
      }

      return jsonResponse(
        {
          ok: false,
          error: {
            code: "RESOURCE_NOT_FOUND",
            message: "Not found",
            retryable: false,
          },
        },
        404,
      )
    }

    const client = createClient({
      baseUrl: "http://127.0.0.1:44201",
      token: "ms_cli_test_token_1234",
      workspaceId: "ws-1",
      projectId: "proj-1",
      fetch: mockFetch,
    })

    const health = await client.health()
    expect(health.data.status).toBe("ok")

    const ops = await client.listOperations()
    expect(ops).toHaveLength(1)
    expect(ops[0].id).toBe("probe.syncRead")

    const desc = await client.describeOperation("probe.syncRead")
    expect(desc.mode).toBe("sync")

    const syncRes = await client.executeOperation<{ echo: string }>(
      "probe.syncRead",
      { echo: "sdk-ok" },
    )
    expect(isAsyncOperationResponse(syncRes)).toBe(false)
    if (!isAsyncOperationResponse(syncRes)) {
      expect(syncRes.data.echo).toBe("sdk-ok")
    }

    const asyncRes = await client.executeOperation(
      "probe.asyncCompute",
      { seed: "s1" },
      { idempotencyKey: "k-1" },
    )
    expect(isAsyncOperationResponse(asyncRes)).toBe(true)
    if (isAsyncOperationResponse(asyncRes)) {
      const seenStatuses: string[] = []
      const done = await client.waitForJob(asyncRes.jobId, {
        pollIntervalMs: 5,
        onProgress: (j) => seenStatuses.push(j.status),
      })
      expect(done.status).toBe("succeeded")
      expect(seenStatuses).toEqual(["running", "succeeded"])

      const cancelLate = await client.cancelJob(asyncRes.jobId)
      expect(cancelLate.status).toBe("succeeded")
    }

    // Structured error preservation
    let caught: unknown
    try {
      await client.executeOperation(
        "probe.asyncCompute",
        { seed: "mutated" },
        { idempotencyKey: "conflict-key" },
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(MedicalSpatialApiError)
    const apiErr = caught as MedicalSpatialApiError
    expect(apiErr.code).toBe("IDEMPOTENCY_CONFLICT")
    expect(apiErr.httpStatus).toBe(409)
    expect(apiErr.retryable).toBe(false)
    expect(apiErr.operationId).toBe("probe.asyncCompute")
    expect(apiErr.details).toEqual({ idempotencyKey: "conflict-key" })
    expect(apiErr.suggestions).toEqual(["Use a fresh idempotencyKey."])
    expect(seenAuthHeaders.every((h) => h === "Bearer ms_cli_test_token_1234")).toBe(true)
  })

  it("parses chunked SSE streams, reconnects with Last-Event-ID, and invokes resync & event callbacks", async () => {
    const receivedLastEventIds: Array<string | null> = []
    let connectionCount = 0

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      connectionCount += 1
      const headers = new Headers(init?.headers)
      receivedLastEventIds.push(headers.get("Last-Event-ID"))

      if (connectionCount === 1) {
        const resyncPayload = JSON.stringify({
          schemaVersion: 1,
          reason: "sequence_gap",
          requestedAfterSeq: 1,
          earliestRetainedSeq: 4,
          latestSeq: 5,
          workspaceId: "ws-1",
          projectId: "proj-1",
          activeJobs: [],
          recentJobs: [],
          generatedAt: "2026-12-15T16:00:05.000Z",
        })
        // Split SSE frame across chunks + include keepalive comment
        return sseResponse([
          ": keepalive\n\nid: 5\nevent: res",
          `ync\ndata: ${resyncPayload}\n\n`,
        ])
      }

      const evtPayload = JSON.stringify({
        schemaVersion: 1,
        sequence: 6,
        eventType: "job.queued",
        workspaceId: "ws-1",
        projectId: "proj-1",
        jobId: "job-6",
        operationId: "probe.asyncCompute",
        createdAt: "2026-12-15T16:00:06.000Z",
        payload: { status: "queued" },
      })
      return sseResponse([`id: 6\nevent: workspace.event\ndata: ${evtPayload}\n\n`])
    }

    const client = createClient({
      baseUrl: "http://127.0.0.1:44201",
      token: "ms_cli_sse_token_1234",
      workspaceId: "ws-1",
      projectId: "proj-1",
      fetch: mockFetch,
    })

    const resyncReasons: string[] = []
    const eventSeqs: number[] = []
    const items: SseStreamItem[] = []

    for await (const item of client.subscribeEvents({
      afterSeq: 1,
      reconnect: true,
      reconnectDelayMs: 5,
      maxEvents: 2,
      onResync: (snap) => resyncReasons.push(snap.reason),
      onEvent: (evt) => eventSeqs.push(evt.sequence),
    })) {
      items.push(item)
    }

    expect(items).toHaveLength(2)
    expect(items[0].kind).toBe("resync")
    expect(items[1].kind).toBe("event")
    expect(resyncReasons).toEqual(["sequence_gap"])
    expect(eventSeqs).toEqual([6])
    // Second connection MUST send Last-Event-ID: 5 from the resync frame!
    expect(receivedLastEventIds).toEqual([null, "5"])
  })

  it("supports workspaceInspect, projects create/list/open (immutable isolation), artifact queries, Range asset reads, and protocolVersion header", async () => {
    const now = "2026-12-15T16:10:00.000Z"
    const shaA = "a".repeat(64)
    const shaB = "b".repeat(64)
    const observedHeaders: Array<{ path: string; protocol: string | null; range: string | null }> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString())
      const headers = new Headers(init?.headers)
      const protocol = headers.get("x-ms-protocol-version")
      const range = headers.get("range")
      observedHeaders.push({ path: `${url.pathname}${url.search}`, protocol, range })

      if (protocol && protocol !== "1") {
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: "SERVICE_PROTOCOL_INCOMPATIBLE",
              message: `Unsupported protocol version "${protocol}".`,
              retryable: false,
            },
          }),
          { status: 426, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.pathname === "/v1/operations/project.create" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          workspaceId: string
          input: { name: string; projectId?: string }
          idempotencyKey: string
        }
        const projectId = body.input.projectId ?? "proj-gen"
        const project = {
          schemaVersion: 1,
          workspaceId: body.workspaceId,
          projectId,
          name: body.input.name,
          createdAt: now,
          updatedAt: now,
        }
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "project.create",
            operationVersion: "1.0.0",
            replayed: false,
            data: {
              schemaVersion: 1,
              workspaceId: body.workspaceId,
              projectId,
              project,
            },
            receipt: {
              schemaVersion: 1,
              operationId: `op-create-${projectId}`,
              operationName: "project.create",
              operationVersion: "1.0.0",
              workspaceId: body.workspaceId,
              projectId,
              actorId: "actor-a",
              idempotencyKey: body.idempotencyKey,
              inputHash: shaA,
              status: "succeeded",
              artifactRef: null,
              result: { projectId },
              error: null,
              replayed: false,
              createdAt: now,
              completedAt: now,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.pathname === "/v1/operations/project.inspect" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          workspaceId: string
          projectId: string
        }
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "project.inspect",
            operationVersion: "1.0.0",
            data: {
              schemaVersion: 1,
              workspaceId: body.workspaceId,
              projectId: body.projectId,
              project: {
                schemaVersion: 1,
                workspaceId: body.workspaceId,
                projectId: body.projectId,
                name: body.projectId === "proj-alpha" ? "Alpha" : "Beta",
                createdAt: now,
                updatedAt: now,
              },
              entrySceneRef: null,
              artifacts: [],
              totalArtifactCount: 0,
              nextCursor: null,
              availableOperationIds: ["project.inspect"],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.pathname === "/v1/artifacts" && init?.method === "GET") {
        const pid = url.searchParams.get("projectId")!
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "artifacts.list",
            data: {
              schemaVersion: 1,
              workspaceId: url.searchParams.get("workspaceId")!,
              projectId: pid,
              items: [
                {
                  schemaVersion: 1,
                  workspaceId: url.searchParams.get("workspaceId")!,
                  projectId: pid,
                  id: pid === "proj-alpha" ? "vol-a" : "vol-b",
                  kind: "volume",
                  name: "baseline-ct",
                  latestRevision: 1,
                  approvedRevision: null,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              totalCount: 1,
              nextCursor: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.pathname === "/v1/assets/asset-1" && init?.method === "GET") {
        const full = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])
        if (range === "bytes=2-5") {
          return new Response(full.slice(2, 6), {
            status: 206,
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Range": "bytes 2-5/8",
              "Accept-Ranges": "bytes",
              "X-MS-Cache": "HIT",
              "X-MS-Asset-Sha256": shaB,
            },
          })
        }
        return new Response(full, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Accept-Ranges": "bytes",
            "X-MS-Cache": "MISS",
            "X-MS-Asset-Sha256": shaB,
          },
        })
      }

      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }

    const client = createClient({
      baseUrl: "http://127.0.0.1:44301",
      token: "ms_cli_sdk_proj_token",
      workspaceId: "ws-sdk",
      fetch: mockFetch,
    })

    const created = await client.projects.create({
      name: "Alpha Study",
      projectId: "proj-alpha",
      idempotencyKey: "k-sdk-alpha",
    })
    expect(created.workspaceId).toBe("ws-sdk")
    expect(created.projectId).toBe("proj-alpha")
    expect(created.receipt.projectId).toBe("proj-alpha")

    // Two immutable ProjectClient instances stay completely isolated
    const alphaClient = client.projects.open("proj-alpha")
    const betaClient = client.projects.open("proj-beta")
    expect(alphaClient.projectId).toBe("proj-alpha")
    expect(betaClient.projectId).toBe("proj-beta")
    expect(Object.isFrozen(alphaClient)).toBe(true)

    const [alphaInspect, betaInspect, alphaArts, betaArts] = await Promise.all([
      alphaClient.inspect(),
      betaClient.inspect(),
      alphaClient.artifacts.list(),
      betaClient.artifacts.list(),
    ])
    expect(alphaInspect.projectId).toBe("proj-alpha")
    expect(betaInspect.projectId).toBe("proj-beta")
    expect(alphaArts.items[0]?.id).toBe("vol-a")
    expect(betaArts.items[0]?.id).toBe("vol-b")

    // Range read (206 Partial Content)
    const slice = await alphaClient.assets.read("asset-1", {
      range: { start: 2, end: 5 },
    })
    expect(slice.status).toBe(206)
    expect(slice.contentRange).toBe("bytes 2-5/8")
    expect(slice.cacheStatus).toBe("HIT")
    expect([...slice.bytes]).toEqual([2, 3, 4, 5])

    // Incompatible protocolVersion override surfaces SERVICE_PROTOCOL_INCOMPATIBLE
    const badProtoClient = createClient({
      baseUrl: "http://127.0.0.1:44301",
      token: "ms_cli_sdk_proj_token",
      workspaceId: "ws-sdk",
      protocolVersion: 99,
      fetch: mockFetch,
    })
    await expect(
      badProtoClient.projects.open("proj-alpha").inspect(),
    ).rejects.toMatchObject({
      code: "SERVICE_PROTOCOL_INCOMPATIBLE",
      httpStatus: 426,
    })
    expect(observedHeaders.some((h) => h.protocol === "1")).toBe(true)
    expect(observedHeaders.some((h) => h.protocol === "99")).toBe(true)
  })
})
