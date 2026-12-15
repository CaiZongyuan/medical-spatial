import { execFile } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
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
})
