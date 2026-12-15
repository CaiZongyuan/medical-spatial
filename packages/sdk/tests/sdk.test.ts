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
})
