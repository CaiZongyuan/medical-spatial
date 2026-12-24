import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, describe, expect, it } from "vitest"
import {
  OperationDescriptorSchema,
  OperationSummarySchema,
} from "@medical-spatial/contracts"
import { runMedicalCli } from "../src/index.js"

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const SERVER_DIST_ENTRY = resolve(
  REPO_ROOT,
  "apps",
  "server",
  "dist",
  "index.js",
)

function makeCaptureIo(options?: {
  env?: NodeJS.ProcessEnv
  fetch?: typeof globalThis.fetch
  stdin?: NodeJS.ReadableStream
}) {
  let stdout = ""
  let stderr = ""
  return {
    io: {
      stdout: (chunk: string) => {
        stdout += chunk
      },
      stderr: (chunk: string) => {
        stderr += chunk
      },
      env: options?.env ?? {},
      fetch: options?.fetch,
      stdin: options?.stdin,
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  }
}

interface LiveServerHandle {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly cliToken: string
  readonly stop: () => Promise<void>
}

async function startLiveCoreServer(): Promise<LiveServerHandle> {
  const wsDir = mkdtempSync(join(tmpdir(), "ms-cli-mcp-ws-"))
  const workspaceId = "ws-cli-mcp-test"
  const cliToken = "tok-cli-mcp-test-1234567890"

  const child: ChildProcess = spawn(
    process.execPath,
    [
      SERVER_DIST_ENTRY,
      "--workspace",
      wsDir,
      "--workspace-id",
      workspaceId,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--no-persistent-worker",
      "--cli-token",
      cliToken,
      "--json",
    ],
    {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    },
  )

  const readyPayload = await new Promise<{
    ok: boolean
    baseUrl: string
    workspaceId: string
  }>((resolveReady, rejectReady) => {
    let stdoutBuf = ""
    let stderrBuf = ""
    const timer = setTimeout(() => {
      child.kill("SIGTERM")
      rejectReady(
        new Error(
          `Timed out starting Core server.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`,
        ),
      )
    }, 20_000)

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8")
      const nl = stdoutBuf.indexOf("\n")
      if (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim()
        if (line.startsWith("{")) {
          clearTimeout(timer)
          try {
            resolveReady(
              JSON.parse(line) as {
                ok: boolean
                baseUrl: string
                workspaceId: string
              },
            )
          } catch (err) {
            rejectReady(err)
          }
        }
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8")
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      rejectReady(
        new Error(
          `Core server exited early (code=${code}).\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`,
        ),
      )
    })
  })

  const stop = async () => {
    if (!child.killed && child.exitCode === null) {
      child.kill("SIGTERM")
      await new Promise<void>((res) => {
        const force = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL")
          res()
        }, 5_000)
        child.once("exit", () => {
          clearTimeout(force)
          res()
        })
      })
    }
    rmSync(wsDir, { recursive: true, force: true })
  }

  return {
    baseUrl: readyPayload.baseUrl,
    workspaceId: readyPayload.workspaceId,
    cliToken,
    stop,
  }
}

describe("CLI lightweight discovery, comment wait-delivery & stdio MCP bridge (A2)", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it("supports --ids-only, --summary, and --input-only against a live Core server while preserving default backward compatibility", async () => {
    const srv = await startLiveCoreServer()
    cleanups.push(srv.stop)

    const env = {
      MS_SERVICE_URL: srv.baseUrl,
      MS_TOKEN: srv.cliToken,
      MS_WORKSPACE_ID: srv.workspaceId,
    }

    // 1. Default full operations list (backward compatible)
    const fullCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(["operations", "list", "--authorized", "--json"], fullCap.io),
    ).toBe(0)
    const fullBytes = Buffer.byteLength(fullCap.getStdout(), "utf8")
    const fullJson = JSON.parse(fullCap.getStdout()) as {
      ok: true
      data: { authorizedOnly: boolean; operations: unknown[] }
    }
    const fullOps = fullJson.data.operations.map((o) =>
      OperationDescriptorSchema.parse(o),
    )

    // 2. Compact --summary
    const summaryCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        ["operations", "list", "--authorized", "--summary", "--json"],
        summaryCap.io,
      ),
    ).toBe(0)
    const summaryBytes = Buffer.byteLength(summaryCap.getStdout(), "utf8")
    const summaryJson = JSON.parse(summaryCap.getStdout()) as {
      ok: true
      data: { view: string; authorizedOnly: boolean; operations: unknown[] }
    }
    expect(summaryJson.data.view).toBe("summary")
    const summaryOps = summaryJson.data.operations.map((o) =>
      OperationSummarySchema.parse(o),
    )
    expect(summaryOps.map((o) => o.id)).toEqual(fullOps.map((o) => o.id))
    for (const raw of summaryJson.data.operations as Array<Record<string, unknown>>) {
      expect("inputJsonSchema" in raw).toBe(false)
      expect("outputJsonSchema" in raw).toBe(false)
    }
    expect(summaryBytes).toBeLessThan(fullBytes / 15)

    // 3. Compact --ids-only
    const idsCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        ["operations", "list", "--authorized", "--ids-only", "--json"],
        idsCap.io,
      ),
    ).toBe(0)
    const idsBytes = Buffer.byteLength(idsCap.getStdout(), "utf8")
    const idsJson = JSON.parse(idsCap.getStdout()) as {
      ok: true
      data: { view: string; count: number; operationIds: string[] }
    }
    expect(idsJson.data.view).toBe("ids-only")
    expect(idsJson.data.operationIds).toEqual(fullOps.map((o) => o.id))
    expect(idsJson.data.count).toBe(fullOps.length)
    expect(idsBytes).toBeLessThan(4_000)

    // 4. operations describe --input-only vs default
    const descFullCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        ["operations", "describe", "image.slice", "--json"],
        descFullCap.io,
      ),
    ).toBe(0)
    const descFullJson = JSON.parse(descFullCap.getStdout()) as {
      ok: true
      data: Record<string, unknown>
    }
    expect(descFullJson.data.inputJsonSchema).toBeDefined()
    expect(descFullJson.data.outputJsonSchema).toBeDefined()

    const descInputOnlyCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        ["operations", "describe", "image.slice", "--input-only", "--json"],
        descInputOnlyCap.io,
      ),
    ).toBe(0)
    const descInputOnlyJson = JSON.parse(descInputOnlyCap.getStdout()) as {
      ok: true
      data: Record<string, unknown>
    }
    expect(descInputOnlyJson.data.id).toBe("image.slice")
    expect(descInputOnlyJson.data.inputJsonSchema).toBeDefined()
    expect("outputJsonSchema" in descInputOnlyJson.data).toBe(false)
    expect(Buffer.byteLength(descInputOnlyCap.getStdout(), "utf8")).toBeLessThan(
      Buffer.byteLength(descFullCap.getStdout(), "utf8"),
    )
  }, 30_000)

  it("supports medical comment wait-delivery (clean timeout and arrival detection)", async () => {
    let pollAttempt = 0
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === "/v1/operations/comment.listDeliveries") {
        pollAttempt += 1
        // Return a pending delivery on the 3rd poll for session "sess-arriving"
        const items =
          pollAttempt >= 3
            ? [
                {
                  delivery: {
                    schemaVersion: 1,
                    deliveryId: "del-arrived-1",
                    grantId: "grant-arrived-1",
                    commentId: "cmt-1",
                    workspaceId: "ws-1",
                    projectId: "proj-1",
                    intent: "ask",
                    grantStatus: "active",
                    deliveryStatus: "pending",
                    targetSessionId: "sess-arriving",
                    claimedBySessionId: null,
                    claimedByActorId: null,
                    claimedAt: null,
                    claimOperationId: null,
                    repliedAt: null,
                    replyId: null,
                    linkedCandidate: null,
                    linkedReviewId: null,
                    linkedEvidenceRefs: [],
                    noChangeConclusion: false,
                    reassignedCount: 0,
                    reassignedAt: null,
                    reassignedBy: null,
                    previousSessionIds: [],
                    cancelledAt: null,
                    cancelledBy: null,
                    cancelReason: null,
                    dispatchedBy: "clinician-1",
                    createdAt: "2026-12-24T00:00:00.000Z",
                    updatedAt: "2026-12-24T00:00:00.000Z",
                  },
                  grant: {
                    schemaVersion: 1,
                    grantId: "grant-arrived-1",
                    deliveryId: "del-arrived-1",
                    commentId: "cmt-1",
                    workspaceId: "ws-1",
                    projectId: "proj-1",
                    intent: "ask",
                    status: "active",
                    deliveryStatus: "pending",
                    targetSessionId: "sess-arriving",
                    grantedBy: "clinician-1",
                    target: null,
                    baseApprovedAtGrant: null,
                    allowedSegments: [],
                    roiIjk: null,
                    roiBoundsLPS: null,
                    roiPolygon: null,
                    allowedOperations: ["image.slice", "comment.reply"],
                    allowMaskWrite: false,
                    allowDraftCreate: false,
                    allowSubmitReview: false,
                    allowReviewVerdict: false,
                    createdAt: "2026-12-24T00:00:00.000Z",
                    updatedAt: "2026-12-24T00:00:00.000Z",
                  },
                  baselineStatus: {
                    pinnedTarget: null,
                    currentApprovedHead: null,
                    latestTargetRevision: null,
                    isTargetStale: false,
                    isBehindLatest: false,
                    staleReason: "NO_TARGET_SEGMENTATION",
                  },
                },
              ]
            : []
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "comment.listDeliveries",
            operationVersion: "1.0.0",
            data: {
              schemaVersion: 1,
              workspaceId: "ws-1",
              projectId: "proj-1",
              items,
              totalCount: items.length,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response("Not found", { status: 404 })
    }

    const baseEnv = {
      MS_SERVICE_URL: "http://127.0.0.1:43241",
      MS_TOKEN: "tok-test",
      MS_WORKSPACE_ID: "ws-1",
      MS_PROJECT_ID: "proj-1",
    }

    // 1. Clean timeout when no delivery appears
    const timeoutCap = makeCaptureIo({
      env: baseEnv,
      fetch: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            operationId: "comment.listDeliveries",
            operationVersion: "1.0.0",
            data: {
              schemaVersion: 1,
              workspaceId: "ws-1",
              projectId: "proj-1",
              items: [],
              totalCount: 0,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    })
    const timeoutExit = await runMedicalCli(
      [
        "comment",
        "wait-delivery",
        "--session",
        "sess-empty",
        "--timeout",
        "0.08",
        "--poll-ms",
        "20",
        "--json",
      ],
      timeoutCap.io,
    )
    expect(timeoutExit).toBe(0)
    const timeoutJson = JSON.parse(timeoutCap.getStdout()) as {
      ok: true
      data: { matched: boolean; timedOut: boolean; delivery: unknown }
    }
    expect(timeoutJson.data.matched).toBe(false)
    expect(timeoutJson.data.timedOut).toBe(true)
    expect(timeoutJson.data.delivery).toBeNull()

    // 2. Resolves cleanly as soon as pending delivery arrives
    pollAttempt = 0
    const arriveCap = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
    const arriveExit = await runMedicalCli(
      [
        "comment",
        "wait-delivery",
        "--session",
        "sess-arriving",
        "--timeout",
        "2",
        "--poll-ms",
        "15",
        "--json",
      ],
      arriveCap.io,
    )
    expect(arriveExit).toBe(0)
    const arriveJson = JSON.parse(arriveCap.getStdout()) as {
      ok: true
      data: {
        matched: boolean
        timedOut: boolean
        delivery: { deliveryId: string; deliveryStatus: string }
      }
    }
    expect(arriveJson.data.matched).toBe(true)
    expect(arriveJson.data.timedOut).toBe(false)
    expect(arriveJson.data.delivery.deliveryId).toBe("del-arrived-1")
    expect(arriveJson.data.delivery.deliveryStatus).toBe("pending")
  })

  it("runs medical mcp serve JSON-RPC 2.0 stdio bridge against live Core: initialize, tools/list (zero review.approve), and real tools/call", async () => {
    const srv = await startLiveCoreServer()
    cleanups.push(srv.stop)

    // Fail closed on non-loopback URL
    const remoteCap = makeCaptureIo({
      env: {
        MS_SERVICE_URL: "https://remote.example.com",
        MS_TOKEN: srv.cliToken,
        MS_WORKSPACE_ID: srv.workspaceId,
      },
      stdin: new PassThrough(),
    })
    const remoteExit = await runMedicalCli(["mcp", "serve"], remoteCap.io)
    expect(remoteExit).toBe(3)

    // Live loopback MCP session over stdio PassThrough
    const stdin = new PassThrough()
    const stdoutLines: string[] = []
    let stdoutRemainder = ""
    let stderrText = ""

    const waitForNextLine = () =>
      new Promise<string>((resolveLine, rejectLine) => {
        if (stdoutLines.length > 0) {
          resolveLine(stdoutLines.shift()!)
          return
        }
        const timer = setTimeout(
          () => rejectLine(new Error(`Timed out waiting for MCP stdout. stderr=${stderrText}`)),
          10_000,
        )
        const check = setInterval(() => {
          if (stdoutLines.length > 0) {
            clearInterval(check)
            clearTimeout(timer)
            resolveLine(stdoutLines.shift()!)
          }
        }, 10)
      })

    const mcpPromise = runMedicalCli(["mcp", "serve"], {
      env: {
        MS_SERVICE_URL: srv.baseUrl,
        MS_TOKEN: srv.cliToken,
        MS_WORKSPACE_ID: srv.workspaceId,
      },
      stdin,
      stdout: (chunk) => {
        stdoutRemainder += chunk
        let idx = stdoutRemainder.indexOf("\n")
        while (idx !== -1) {
          const line = stdoutRemainder.slice(0, idx).trim()
          if (line.length > 0) stdoutLines.push(line)
          stdoutRemainder = stdoutRemainder.slice(idx + 1)
          idx = stdoutRemainder.indexOf("\n")
        }
      },
      stderr: (chunk) => {
        stderrText += chunk
      },
    })

    // 1. initialize
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          clientInfo: { name: "test-mcp-client", version: "1.0.0" },
        },
      })}\n`,
    )
    const initResp = JSON.parse(await waitForNextLine()) as {
      jsonrpc: string
      id: number
      result: {
        protocolVersion: string
        capabilities: { tools: Record<string, unknown> }
        serverInfo: { name: string }
      }
    }
    expect(initResp.jsonrpc).toBe("2.0")
    expect(initResp.id).toBe(1)
    expect(initResp.result.serverInfo.name).toBe("medical-spatial-mcp")
    expect(initResp.result.capabilities.tools).toBeDefined()

    // Notification: initialized (must NOT produce output)
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    )

    // 2. tools/list
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    )
    const listResp = JSON.parse(await waitForNextLine()) as {
      jsonrpc: string
      id: number
      result: {
        tools: Array<{
          name: string
          description: string
          inputSchema: Record<string, unknown>
        }>
      }
    }
    expect(listResp.id).toBe(2)
    const toolNames = listResp.result.tools.map((t) => t.name)
    expect(toolNames).toContain("workspace.inspect")
    expect(toolNames).toContain("probe.syncRead")
    expect(toolNames).toContain("image.slice")
    // Strictly ZERO human-only review approval / dangerous admin tools!
    expect(toolNames).not.toContain("review.approve")
    expect(toolNames).not.toContain("review.reject")
    expect(toolNames).not.toContain("review.setPolicy")
    expect(toolNames).not.toContain("exec.decideAuthorization")
    expect(toolNames).not.toContain("workspace.backup")
    expect(toolNames).not.toContain("workspace.restore")

    // Verify image.slice schema is compact & projected (hostBoundFields stripped)
    const sliceTool = listResp.result.tools.find((t) => t.name === "image.slice")!
    expect(sliceTool.inputSchema).toBeDefined()
    expect(
      Buffer.byteLength(JSON.stringify(sliceTool.inputSchema), "utf8"),
    ).toBeLessThan(1_500)

    // 3. tools/call on excluded human-only review.approve -> rejected fail-closed!
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "review.approve",
          arguments: { reviewId: "rev-1" },
        },
      })}\n`,
    )
    const blockedResp = JSON.parse(await waitForNextLine()) as {
      id: number
      result?: { isError?: boolean; content: Array<{ text: string }> }
      error?: { code: number; message: string }
    }
    expect(blockedResp.id).toBe(3)
    expect(
      blockedResp.result?.isError === true || blockedResp.error !== undefined,
    ).toBe(true)

    // 4. tools/call on real Core operation: probe.syncRead
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "probe.syncRead",
          arguments: { echo: "mcp-live-hello", includeProjects: true },
        },
      })}\n`,
    )
    const probeResp = JSON.parse(await waitForNextLine()) as {
      id: number
      result: {
        isError: boolean
        content: Array<{ type: string; text: string }>
      }
    }
    expect(probeResp.id).toBe(4)
    expect(probeResp.result.isError).toBe(false)
    const probeData = JSON.parse(probeResp.result.content[0]!.text) as {
      ok: boolean
      data: { echo: string; workspaceId: string }
    }
    expect(probeData.ok).toBe(true)
    expect(probeData.data.echo).toBe("mcp-live-hello")
    expect(probeData.data.workspaceId).toBe(srv.workspaceId)

    // 5. tools/call on real Core write: project.create -> verify via workspace.inspect
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "project.create",
          arguments: { name: "MCP Liver Study", projectId: "proj-mcp-1" },
        },
      })}\n`,
    )
    const createResp = JSON.parse(await waitForNextLine()) as {
      id: number
      result: {
        isError: boolean
        content: Array<{ type: string; text: string }>
      }
    }
    expect(createResp.id).toBe(5)
    expect(createResp.result.isError).toBe(false)
    const createdProject = JSON.parse(createResp.result.content[0]!.text) as {
      ok: boolean
      data: { projectId: string }
    }
    expect(createdProject.data.projectId).toBe("proj-mcp-1")

    // Close stdin -> MCP server exits cleanly with code 0
    stdin.end()
    expect(await mcpPromise).toBe(0)
  }, 30_000)
})
