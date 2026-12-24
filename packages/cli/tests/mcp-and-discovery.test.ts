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
import { createClient } from "@medical-spatial/sdk"
import {
  runMedicalCli,
  runMedicalMcpStdioServer,
} from "../src/index.js"

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const SERVER_MANAGER_URL = new URL(
  `file:///${resolve(REPO_ROOT, "apps", "server", "dist", "service-manager.js").replaceAll("\\", "/")}`,
).href
const CONTRACTS_URL = new URL(
  `file:///${resolve(REPO_ROOT, "packages", "contracts", "dist", "index.js").replaceAll("\\", "/")}`,
).href

function makeCaptureIo(options?: {
  env?: NodeJS.ProcessEnv
  fetch?: typeof globalThis.fetch
  stdin?: NodeJS.ReadableStream
  signal?: AbortSignal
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
      signal: options?.signal,
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  }
}

interface LiveServerHandle {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly cliToken: string
  readonly commentId: string
  readonly pendingDeliveryId: string
  readonly pendingSessionId: string
  readonly claimedDeliveryId: string
  readonly claimedSessionId: string
  readonly stop: () => Promise<void>
}

async function startLiveCoreServer(): Promise<LiveServerHandle> {
  const wsDir = mkdtempSync(join(tmpdir(), "ms-cli-mcp-ws-"))
  const script = `
    import { ensureWorkspaceService } from ${JSON.stringify(SERVER_MANAGER_URL)};
    import { SERVICE_PERMISSIONS } from ${JSON.stringify(CONTRACTS_URL)};
    const wsDir = process.env.MS_CLI_TEST_WS_DIR;
    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-cli-mcp-test",
      hostName: "cli-mcp-test",
      mode: "standalone",
      port: 0,
      persistentWorker: false,
      initialCredentials: [{
        principal: {
          actorId: "cli-researcher",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: ["ws-cli-mcp-test"],
          allowedProjects: ["*"],
          permissions: Object.values(SERVICE_PERMISSIONS),
        },
      }],
    });
    const store = svc.workspaceRegistry.getMountedWorkspace("ws-cli-mcp-test").store;
    store.createProject({ projectId: "proj-live-cli", name: "CLI Live Project" });
    const volGrid = {
      schemaVersion: 1,
      spatial: {
        kind: "patient",
        frameId: "frame-cli-1",
        dicomFrameOfReferenceUID: "1.2.840.10008.77.3.1",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [4, 4, 2],
      voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      storageOrder: "x-fastest",
      dtype: "int16",
    };
    const vol = store.putVolume({
      projectId: "proj-live-cli",
      artifactId: "vol-ct",
      name: "CLI Live CT Volume",
      actorId: "cli-researcher",
      idempotencyKey: "k-cli-vol-1",
      grid: volGrid,
      bytes: new Uint8Array(64),
      metadata: {},
    });
    store.createComment({
      projectId: "proj-live-cli",
      commentId: "cmt-wait-1",
      volume: { id: vol.revision.id, revision: vol.revision.revision },
      target: null,
      segmentIds: [],
      frameId: "frame-cli-1",
      anchor: {
        kind: "point",
        pointLPS: [1, 2, 0],
        voxelIjk: [1, 2, 0],
        continuousVoxelIjk: [1, 2, 0],
        sliceIndex: 0,
        plane: "axial",
        matchedVoxelCount: 1,
        voxelSetSha256: "0".repeat(64),
      },
      observation: null,
      message: "Live delivery wait test comment",
      actorId: "cli-researcher",
      idempotencyKey: "k-cli-cmt-1",
      inputHash: "a".repeat(64),
      buildOutput: (comment, sideEffects) => ({ comment, sideEffects }),
    });
    store.createCommentGrant({
      projectId: "proj-live-cli",
      commentId: "cmt-wait-1",
      grantId: "cgrant-pending-1",
      deliveryId: "cdeliv-pending-1",
      intent: "ask",
      targetSessionId: "sess-live-pending",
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
      actorId: "cli-researcher",
      idempotencyKey: "k-cli-grant-pending",
      inputHash: "b".repeat(64),
      buildOutput: (comment, grant, delivery, sideEffects) => ({ comment, grant, delivery, sideEffects }),
    });
    store.createCommentGrant({
      projectId: "proj-live-cli",
      commentId: "cmt-wait-1",
      grantId: "cgrant-claimed-1",
      deliveryId: "cdeliv-claimed-1",
      intent: "edit",
      targetSessionId: "sess-live-claimed",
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
      actorId: "cli-researcher",
      idempotencyKey: "k-cli-grant-claimed",
      inputHash: "c".repeat(64),
      buildOutput: (comment, grant, delivery, sideEffects) => ({ comment, grant, delivery, sideEffects }),
    });
    process.stdout.write(JSON.stringify({
      baseUrl: svc.baseUrl,
      workspaceId: "ws-cli-mcp-test",
      projectId: "proj-live-cli",
      cliToken: svc.issuedCredentials[0].token,
      commentId: "cmt-wait-1",
      pendingDeliveryId: "cdeliv-pending-1",
      pendingSessionId: "sess-live-pending",
      claimedDeliveryId: "cdeliv-claimed-1",
      claimedSessionId: "sess-live-claimed",
    }) + "\\n");
    process.stdin.resume();
    const shutdown = async () => {
      await svc.stop();
      process.exit(0);
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    process.stdin.once("end", shutdown);
  `

  const child: ChildProcess = spawn(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, MS_CLI_TEST_WS_DIR: wsDir },
    },
  )

  const readyPayload = await new Promise<Omit<LiveServerHandle, "stop">>(
    (resolveReady, rejectReady) => {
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
                JSON.parse(line) as Omit<LiveServerHandle, "stop">,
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
    },
  )

  const stop = async () => {
    if (!child.killed && child.exitCode === null) {
      child.stdin?.end()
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

  return { ...readyPayload, stop }
}

describe("CLI lightweight discovery, live comment wait-delivery & hardened stdio MCP bridge (A2)", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it("supports --ids-only, --summary, --input-only, empty --ids ',', and rejects mutually exclusive --ids-only --summary against live Core", async () => {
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
      await runMedicalCli(
        ["operations", "list", "--authorized", "--json"],
        fullCap.io,
      ),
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
    expect(summaryBytes).toBeLessThan(fullBytes / 15)

    // 3. Compact --ids-only
    const idsCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        ["operations", "list", "--authorized", "--ids-only", "--json"],
        idsCap.io,
      ),
    ).toBe(0)
    const idsJson = JSON.parse(idsCap.getStdout()) as {
      ok: true
      data: { view: string; count: number; operationIds: string[] }
    }
    expect(idsJson.data.operationIds).toEqual(fullOps.map((o) => o.id))
    expect(Buffer.byteLength(idsCap.getStdout(), "utf8")).toBeLessThan(4_000)

    // 4. Empty --ids "," returns empty list instead of dumping full 1.14 MB catalog!
    const emptyIdsCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        ["operations", "list", "--authorized", "--summary", "--ids", ",", "--json"],
        emptyIdsCap.io,
      ),
    ).toBe(0)
    const emptyIdsJson = JSON.parse(emptyIdsCap.getStdout()) as {
      ok: true
      data: { operations: unknown[] }
    }
    expect(emptyIdsJson.data.operations).toEqual([])

    // 5. Mutually exclusive --ids-only --summary fails with exit 2 INVALID_ARGUMENT
    const conflictCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        ["operations", "list", "--ids-only", "--summary", "--json"],
        conflictCap.io,
      ),
    ).toBe(2)
    expect(JSON.parse(conflictCap.getStdout()).error.code).toBe(
      "INVALID_ARGUMENT",
    )

    // 6. operations describe --input-only vs default
    const descFullCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        ["operations", "describe", "image.slice", "--json"],
        descFullCap.io,
      ),
    ).toBe(0)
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
    expect(descInputOnlyJson.data.inputJsonSchema).toBeDefined()
    expect("outputJsonSchema" in descInputOnlyJson.data).toBe(false)
    expect(
      Buffer.byteLength(descInputOnlyCap.getStdout(), "utf8"),
    ).toBeLessThan(Buffer.byteLength(descFullCap.getStdout(), "utf8"))
  }, 30_000)

  it("REAL CORE ORACLE: medical comment wait-delivery handles pending, claimed, clean timeout, and invalid --intent (exit 2) against live Core", async () => {
    const srv = await startLiveCoreServer()
    cleanups.push(srv.stop)

    const env = {
      MS_SERVICE_URL: srv.baseUrl,
      MS_TOKEN: srv.cliToken,
      MS_WORKSPACE_ID: srv.workspaceId,
      MS_PROJECT_ID: srv.projectId,
    }

    // 1. Invalid --intent returns deterministic exit code 2 INVALID_ARGUMENT
    const badIntentCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        [
          "comment",
          "wait-delivery",
          "--session",
          srv.pendingSessionId,
          "--intent",
          "bogus",
          "--json",
        ],
        badIntentCap.io,
      ),
    ).toBe(2)
    expect(JSON.parse(badIntentCap.getStdout()).error).toMatchObject({
      code: "INVALID_ARGUMENT",
      retryable: false,
    })

    // 2. Clean timeout on live Core when no delivery targets session
    const timeoutCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        [
          "comment",
          "wait-delivery",
          "--session",
          "sess-none-assigned",
          "--timeout",
          "0.08",
          "--poll-ms",
          "20",
          "--json",
        ],
        timeoutCap.io,
      ),
    ).toBe(0)
    const timeoutJson = JSON.parse(timeoutCap.getStdout()) as {
      ok: true
      data: { matched: boolean; timedOut: boolean; delivery: unknown }
    }
    expect(timeoutJson.data.matched).toBe(false)
    expect(timeoutJson.data.timedOut).toBe(true)
    expect(timeoutJson.data.delivery).toBeNull()

    // 3. Immediately resolves live PENDING delivery on real Core
    const pendingCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        [
          "comment",
          "wait-delivery",
          "--session",
          srv.pendingSessionId,
          "--timeout",
          "2",
          "--poll-ms",
          "20",
          "--json",
        ],
        pendingCap.io,
      ),
    ).toBe(0)
    const pendingJson = JSON.parse(pendingCap.getStdout()) as {
      ok: true
      data: {
        matched: boolean
        timedOut: boolean
        delivery: { deliveryId: string; deliveryStatus: string }
      }
    }
    expect(pendingJson.data.matched).toBe(true)
    expect(pendingJson.data.delivery.deliveryId).toBe(srv.pendingDeliveryId)
    expect(pendingJson.data.delivery.deliveryStatus).toBe("pending")

    // 4. Claim the second delivery on real Core -> wait-delivery resolves live CLAIMED delivery!
    const sdk = createClient({
      baseUrl: srv.baseUrl,
      token: srv.cliToken,
      workspaceId: srv.workspaceId,
      projectId: srv.projectId,
    })
    await sdk.projects.open(srv.projectId).comments.claimDelivery({
      deliveryId: srv.claimedDeliveryId,
      sessionId: srv.claimedSessionId,
      idempotencyKey: "k-claim-live-wait",
    })
    const claimedCap = makeCaptureIo({ env })
    expect(
      await runMedicalCli(
        [
          "comment",
          "wait-delivery",
          "--session",
          srv.claimedSessionId,
          "--timeout",
          "2",
          "--poll-ms",
          "20",
          "--json",
        ],
        claimedCap.io,
      ),
    ).toBe(0)
    const claimedJson = JSON.parse(claimedCap.getStdout()) as {
      ok: true
      data: {
        matched: boolean
        delivery: { deliveryId: string; deliveryStatus: string }
      }
    }
    expect(claimedJson.data.matched).toBe(true)
    expect(claimedJson.data.delivery.deliveryId).toBe(srv.claimedDeliveryId)
    expect(claimedJson.data.delivery.deliveryStatus).toBe("claimed")
  }, 30_000)

  it("hardens medical mcp serve against live Core: strict loopback (ignores MS_ALLOW_REMOTE_URL=1), JSON-RPC -32600/-32602, excluded ops, pinned scope, hostBoundFields, multi-project schema, and oversized frame protection", async () => {
    const srv = await startLiveCoreServer()
    cleanups.push(srv.stop)

    // 1. Strict loopback even when MS_ALLOW_REMOTE_URL=1 is set!
    const remoteCap = makeCaptureIo({
      env: {
        MS_SERVICE_URL: "https://remote.example.com",
        MS_ALLOW_REMOTE_URL: "1",
        MS_TOKEN: srv.cliToken,
        MS_WORKSPACE_ID: srv.workspaceId,
      },
      stdin: new PassThrough(),
    })
    expect(await runMedicalCli(["mcp", "serve"], remoteCap.io)).toBe(3)

    // 2. Live multi-project (unpinned projectId) MCP session over stdio
    const startMcpSession = (opts: {
      pinnedProjectId?: string
      maxFrameBytes?: number
    }) => {
      const stdin = new PassThrough()
      const stdoutLines: string[] = []
      let rem = ""
      let stderrText = ""

      const nextLine = () =>
        new Promise<string>((resolveLine, rejectLine) => {
          if (stdoutLines.length > 0) {
            resolveLine(stdoutLines.shift()!)
            return
          }
          const timer = setTimeout(
            () =>
              rejectLine(
                new Error(`Timed out waiting for MCP line. stderr=${stderrText}`),
              ),
            10_000,
          )
          const iv = setInterval(() => {
            if (stdoutLines.length > 0) {
              clearInterval(iv)
              clearTimeout(timer)
              resolveLine(stdoutLines.shift()!)
            }
          }, 10)
        })

      const client = createClient({
        baseUrl: srv.baseUrl,
        token: srv.cliToken,
        workspaceId: srv.workspaceId,
        ...(opts.pinnedProjectId ? { projectId: opts.pinnedProjectId } : {}),
      })
      const done = runMedicalMcpStdioServer({
        client,
        workspaceId: srv.workspaceId,
        projectId: opts.pinnedProjectId,
        stdin,
        maxFrameBytes: opts.maxFrameBytes,
        stdout: (chunk) => {
          rem += chunk
          let idx = rem.indexOf("\n")
          while (idx !== -1) {
            const line = rem.slice(0, idx).trim()
            if (line.length > 0) stdoutLines.push(line)
            rem = rem.slice(idx + 1)
            idx = rem.indexOf("\n")
          }
        },
        stderr: (chunk) => {
          stderrText += chunk
        },
      })
      return { stdin, nextLine, done }
    }

    // --- Session A: Multi-project mode (no pinned projectId) + frame size cap ---
    const multi = startMcpSession({ maxFrameBytes: 512 })

    // Strict JSON-RPC -32600 on array batch, primitive, missing jsonrpc, missing method
    multi.stdin.write(`[]\n`)
    expect(JSON.parse(await multi.nextLine()).error.code).toBe(-32600)

    multi.stdin.write(`"just-a-string"\n`)
    expect(JSON.parse(await multi.nextLine()).error.code).toBe(-32600)

    multi.stdin.write(`${JSON.stringify({ id: 10, method: "ping" })}\n`)
    expect(JSON.parse(await multi.nextLine()).error.code).toBe(-32600)

    // Oversized frame > 512 bytes -> -32600 without crashing session!
    multi.stdin.write(`${"x".repeat(700)}\n`)
    expect(JSON.parse(await multi.nextLine()).error.code).toBe(-32600)

    // Session stays completely healthy after oversized frame!
    multi.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
    )
    const initResp = JSON.parse(await multi.nextLine()) as {
      id: number
      result: { serverInfo: { name: string } }
    }
    expect(initResp.id).toBe(1)
    expect(initResp.result.serverInfo.name).toBe("medical-spatial-mcp")

    // tools/list in multi-project mode: project-scoped tools include projectId in inputSchema AND zero excluded ops!
    multi.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    )
    const listResp = JSON.parse(await multi.nextLine()) as {
      result: {
        tools: Array<{
          name: string
          inputSchema: { properties?: Record<string, unknown> }
        }>
      }
    }
    const names = listResp.result.tools.map((t) => t.name)
    expect(names).toContain("image.slice")
    expect(names).toContain("probe.syncRead")
    for (const forbidden of [
      "review.approve",
      "review.reject",
      "review.setPolicy",
      "exec.decideAuthorization",
      "workspace.backup",
      "workspace.restore",
      "workspace.inspectBackup",
    ]) {
      expect(names).not.toContain(forbidden)
    }
    const sliceTool = listResp.result.tools.find((t) => t.name === "image.slice")!
    expect(sliceTool.inputSchema.properties?.projectId).toBeDefined()

    // Non-object params.arguments -> JSON-RPC -32602
    multi.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "probe.syncRead", arguments: ["bad"] },
      })}\n`,
    )
    expect(JSON.parse(await multi.nextLine()).error.code).toBe(-32602)

    // Injecting hostBoundFields (`runId` on image.slice) -> JSON-RPC -32602
    multi.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "image.slice",
          arguments: {
            volume: { id: "v", revision: 1 },
            sliceIndex: 0,
            runId: "forged-run",
          },
        },
      })}\n`,
    )
    expect(JSON.parse(await multi.nextLine()).error.code).toBe(-32602)

    // Overriding pinned workspaceId -> JSON-RPC -32602
    multi.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "probe.syncRead",
          arguments: { workspaceId: "ws-other", echo: "nope" },
        },
      })}\n`,
    )
    expect(JSON.parse(await multi.nextLine()).error.code).toBe(-32602)

    // Excluded ops (review.approve, review.setPolicy, workspace.inspectBackup) blocked fail-closed!
    for (const [idx, op] of [
      "review.approve",
      "review.setPolicy",
      "workspace.inspectBackup",
    ].entries()) {
      multi.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 10 + idx,
          method: "tools/call",
          params: { name: op, arguments: {} },
        })}\n`,
      )
      const r = JSON.parse(await multi.nextLine()) as {
        result: { isError: boolean }
      }
      expect(r.result.isError).toBe(true)
    }

    // Real Core execution via MCP tools/call
    multi.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "probe.syncRead",
          arguments: { echo: "mcp-hardened-ok", includeProjects: true },
        },
      })}\n`,
    )
    const probeResp = JSON.parse(await multi.nextLine()) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect(probeResp.result.isError).toBe(false)
    expect(JSON.parse(probeResp.result.content[0]!.text).data.echo).toBe(
      "mcp-hardened-ok",
    )

    multi.stdin.end()
    expect(await multi.done).toBe(0)

    // --- Session B: Pinned projectId mode rejects projectId override (-32602) ---
    const pinned = startMcpSession({ pinnedProjectId: srv.projectId })
    pinned.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "project.inspect",
          arguments: { projectId: "proj-other-forged" },
        },
      })}\n`,
    )
    expect(JSON.parse(await pinned.nextLine()).error.code).toBe(-32602)
    pinned.stdin.end()
    expect(await pinned.done).toBe(0)
  }, 30_000)
})
