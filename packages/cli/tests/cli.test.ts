import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { containsLocalFilesystemPath } from "@medical-spatial/contracts"
import {
  exitCodeForErrorCode,
  formatOperationHelpText,
  runMedicalCli,
} from "../src/index.js"

const execFileAsync = promisify(execFile)

function makeCaptureIo(options?: {
  env?: NodeJS.ProcessEnv
  fetch?: typeof globalThis.fetch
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
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  }
}

describe("@medical-spatial/cli (MS-10)", () => {
  it("supports --help independently and derives human-readable help from runtime JSON Schema", async () => {
    const cap = makeCaptureIo()
    const code = await runMedicalCli(["--help"], cap.io)
    expect(code).toBe(0)
    expect(cap.getStdout()).toContain("Usage: medical <command> [options]")
    expect(cap.getStdout()).toContain("operations describe")
    expect(cap.getStderr()).toBe("")

    const helpText = formatOperationHelpText({
      schemaVersion: 1,
      id: "probe.asyncCompute",
      version: "1.0.0",
      description: "Async worker probe",
      mode: "job",
      effect: "derive",
      permissions: ["workspace.write"],
      idempotencyRequired: true,
      inputJsonSchema: {
        type: "object",
        required: ["seed"],
        properties: {
          seed: { type: "string", description: "Deterministic seed." },
          byteCount: { type: "integer", default: 1024, description: "Output size." },
        },
      },
      outputJsonSchema: { type: "object" },
    })
    expect(helpText).toContain("Operation: probe.asyncCompute (v1.0.0)")
    expect(helpText).toContain("Permissions: workspace.write")
    expect(helpText).toContain("- seed <string> [required] — Deterministic seed.")
    expect(helpText).toContain("- byteCount <integer> [optional] (default: 1024)")
  })

  it("maps every contract error code to deterministic exit codes", () => {
    expect(exitCodeForErrorCode("INVALID_ARGUMENT")).toBe(2)
    expect(exitCodeForErrorCode("UNAUTHORIZED")).toBe(3)
    expect(exitCodeForErrorCode("PERMISSION_DENIED")).toBe(3)
    expect(exitCodeForErrorCode("RESOURCE_NOT_FOUND")).toBe(4)
    expect(exitCodeForErrorCode("CORRUPT_ASSET")).toBe(4)
    expect(exitCodeForErrorCode("IDEMPOTENCY_CONFLICT")).toBe(5)
    expect(exitCodeForErrorCode("REVISION_CONFLICT")).toBe(5)
    expect(exitCodeForErrorCode("UNSUPPORTED_SCHEMA_VERSION")).toBe(6)
    expect(exitCodeForErrorCode("UNSUPPORTED_FORMAT")).toBe(6)
    expect(exitCodeForErrorCode("LIMIT_EXCEEDED")).toBe(7)
    expect(exitCodeForErrorCode("WORKER_FAILED")).toBe(7)
    expect(exitCodeForErrorCode("CANCELLED")).toBe(7)
  })

  it("keeps --json stdout strictly valid JSON and writes diagnostics exclusively to stderr while supporting MS_SERVICE_URL & MS_TOKEN env vars", async () => {
    let observedAuth: string | null = null
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      observedAuth = new Headers(init?.headers).get("Authorization")
      if (url.pathname === "/v1/operations/probe.asyncCompute" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: false,
            operationId: "probe.asyncCompute",
            error: {
              code: "IDEMPOTENCY_CONFLICT",
              message: "Key already used with different input.",
              retryable: false,
            },
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }

    const cap = makeCaptureIo({
      env: {
        MS_SERVICE_URL: "http://127.0.0.1:44201",
        MS_TOKEN: "ms_cli_env_secret_token",
        MS_WORKSPACE_ID: "ws-env-1",
        MS_PROJECT_ID: "proj-env-1",
      },
      fetch: mockFetch,
    })

    const code = await runMedicalCli(
      [
        "run",
        "probe.asyncCompute",
        "--input",
        '{"seed":"s1"}',
        "--idempotency-key",
        "k-conflict",
        "--json",
      ],
      cap.io,
    )

    expect(code).toBe(5)
    expect(observedAuth).toBe("Bearer ms_cli_env_secret_token")
    const parsedOut = JSON.parse(cap.getStdout()) as {
      ok: boolean
      error: { code: string }
    }
    expect(parsedOut.ok).toBe(false)
    expect(parsedOut.error.code).toBe("IDEMPOTENCY_CONFLICT")
    expect(cap.getStderr()).toContain("IDEMPOTENCY_CONFLICT")
    expect(cap.getStdout()).not.toContain("ms_cli_env_secret_token")
    expect(cap.getStderr()).not.toContain("ms_cli_env_secret_token")
  })

  it("executes the built dist/index.js executable cleanly via real subprocess for --help and invalid args", async () => {
    const cliDist = resolve(import.meta.dirname, "..", "dist", "index.js")
    const helpRes = await execFileAsync(process.execPath, [cliDist, "--help"], {
      timeout: 10_000,
    })
    expect(helpRes.stdout).toContain("Usage: medical <command> [options]")

    let badCode = 0
    let badStdout = ""
    let badStderr = ""
    try {
      await execFileAsync(
        process.execPath,
        [cliDist, "run", "probe.syncRead", "--json"],
        { timeout: 10_000, env: { PATH: process.env.PATH } },
      )
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string }
      badCode = e.code ?? -1
      badStdout = e.stdout ?? ""
      badStderr = e.stderr ?? ""
    }
    expect(badCode).toBe(2)
    expect(JSON.parse(badStdout)).toMatchObject({
      ok: false,
      error: { code: "INVALID_ARGUMENT" },
    })
    expect(badStderr).toContain("INVALID_ARGUMENT")
  })

  it("isolates caller-local --context-file project selection, honors --project override, supports artifacts get & assets read --range --out, and never leaks local paths", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "ms-cli-ctx-"))
    try {
      const ctx1 = join(tmpDir, "terminal-1-ctx.json")
      const ctx2 = join(tmpDir, "terminal-2-ctx.json")
      const outBin = join(tmpDir, "slice.bin")
      const now = "2026-12-15T16:20:00.000Z"
      const sha = "c".repeat(64)

      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input.toString())
        const headers = new Headers(init?.headers)
        if (headers.get("x-ms-protocol-version") !== "1") {
          return new Response(
            JSON.stringify({
              ok: false,
              error: {
                code: "SERVICE_PROTOCOL_INCOMPATIBLE",
                message: "Unsupported protocol version.",
                retryable: false,
              },
            }),
            { status: 426, headers: { "Content-Type": "application/json" } },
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

        if (url.pathname === "/v1/artifacts/vol-alpha/revisions/1") {
          const pid = url.searchParams.get("projectId") ?? "proj-alpha"
          return new Response(
            JSON.stringify({
              ok: true,
              operationId: "artifacts.getRevision",
              data: {
                schemaVersion: 1,
                workspaceId: "ws-cli",
                projectId: pid,
                artifactRef: { id: "vol-alpha", revision: 1 },
                artifact: {
                  schemaVersion: 1,
                  workspaceId: "ws-cli",
                  projectId: pid,
                  id: "vol-alpha",
                  kind: "volume",
                  name: "baseline-ct",
                  latestRevision: 1,
                  approvedRevision: null,
                  createdAt: now,
                  updatedAt: now,
                },
                revision: {
                  schemaVersion: 1,
                  workspaceId: "ws-cli",
                  projectId: pid,
                  id: "vol-alpha",
                  revision: 1,
                  kind: "volume",
                  name: "baseline-ct",
                  parentRevision: null,
                  restoredFrom: null,
                  sources: [],
                  assets: [
                    {
                      assetId: "asset-01",
                      sha256: sha,
                      mediaType: "application/octet-stream",
                      byteLength: 8,
                    },
                  ],
                  assetBindings: [
                    {
                      role: "volume-data",
                      asset: {
                        assetId: "asset-01",
                        sha256: sha,
                        mediaType: "application/octet-stream",
                        byteLength: 8,
                      },
                    },
                  ],
                  provenance: {
                    operationId: "op-1",
                    operationVersion: "1.0.0",
                    engineVersion: "0.1.0",
                    parametersHash: sha,
                    actorId: "actor-a",
                    createdAt: now,
                  },
                  payload: { label: "v1" },
                  contentSha256: sha,
                },
                assets: [
                  {
                    assetId: "asset-01",
                    sha256: sha,
                    mediaType: "application/octet-stream",
                    byteLength: 8,
                  },
                ],
                sources: [],
                provenance: {
                  operationId: "op-1",
                  operationVersion: "1.0.0",
                  engineVersion: "0.1.0",
                  parametersHash: sha,
                  actorId: "actor-a",
                  createdAt: now,
                },
                payload: { label: "v1" },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )
        }

        if (url.pathname === "/v1/assets/asset-01") {
          const full = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80])
          if (headers.get("range") === "bytes=1-4") {
            return new Response(full.slice(1, 5), {
              status: 206,
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes 1-4/8",
                "Accept-Ranges": "bytes",
                "X-MS-Cache": "HIT",
                "X-MS-Asset-Sha256": sha,
              },
            })
          }
        }

        return new Response(JSON.stringify({ ok: false }), { status: 404 })
      }

      const baseEnv = {
        MS_SERVICE_URL: "http://127.0.0.1:44301",
        MS_TOKEN: "ms_cli_test_tok",
        MS_WORKSPACE_ID: "ws-cli",
      }

      // Terminal 1 selects proj-alpha; Terminal 2 selects proj-beta
      const use1 = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
      expect(
        await runMedicalCli(
          ["project", "use", "proj-alpha", "--context-file", ctx1, "--json"],
          use1.io,
        ),
      ).toBe(0)
      expect(containsLocalFilesystemPath(use1.getStdout())).toBe(false)

      const use2 = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
      expect(
        await runMedicalCli(
          ["project", "use", "proj-beta", "--context-file", ctx2, "--json"],
          use2.io,
        ),
      ).toBe(0)

      // Terminal 1 switches to proj-beta -> Terminal 2 remains unaffected, and --project overrides context file!
      const inspectOverride = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
      expect(
        await runMedicalCli(
          ["project", "inspect", "--context-file", ctx2, "--project", "proj-alpha", "--json"],
          inspectOverride.io,
        ),
      ).toBe(0)
      expect(JSON.parse(inspectOverride.getStdout()).data.projectId).toBe("proj-alpha")

      // artifacts get <id>@<rev>
      const artGet = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
      expect(
        await runMedicalCli(
          ["artifacts", "get", "vol-alpha@1", "--context-file", ctx1, "--json"],
          artGet.io,
        ),
      ).toBe(0)
      expect(JSON.parse(artGet.getStdout()).data.artifactRef).toEqual({
        id: "vol-alpha",
        revision: 1,
      })

      // Invalid pinned ref syntax -> exit 2
      const badRef = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
      expect(
        await runMedicalCli(
          ["artifacts", "get", "vol-alpha-no-rev", "--context-file", ctx1, "--json"],
          badRef.io,
        ),
      ).toBe(2)

      // assets read with --range and --out (zero local path leak in JSON stdout!)
      const assetRead = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
      expect(
        await runMedicalCli(
          [
            "assets",
            "read",
            "asset-01",
            "--context-file",
            ctx1,
            "--range",
            "1-4",
            "--out",
            outBin,
            "--json",
          ],
          assetRead.io,
        ),
      ).toBe(0)
      const assetJson = JSON.parse(assetRead.getStdout()) as {
        data: { status: number; byteLength: number; writtenToOutput: boolean; contentRange: string }
      }
      expect(assetJson.data.status).toBe(206)
      expect(assetJson.data.byteLength).toBe(4)
      expect(assetJson.data.writtenToOutput).toBe(true)
      expect(assetJson.data.contentRange).toBe("bytes 1-4/8")
      expect(containsLocalFilesystemPath(assetRead.getStdout())).toBe(false)
      expect([...readFileSync(outBin)]).toEqual([20, 30, 40, 50])

      // Incompatible protocol version -> exit 5
      const badProto = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
      expect(
        await runMedicalCli(
          ["project", "inspect", "--context-file", ctx1, "--protocol-version", "99", "--json"],
          badProto.io,
        ),
      ).toBe(5)
      expect(JSON.parse(badProto.getStdout()).error.code).toBe(
        "SERVICE_PROTOCOL_INCOMPATIBLE",
      )
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
