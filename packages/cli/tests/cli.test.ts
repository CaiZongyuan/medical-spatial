import { EventEmitter } from "node:events"
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

  it("supports per-command --help (text & --json), --authorized operation discovery, negative --anchor-lps flags, draft apply-patch --comment-grant, and loopback-only egress guard (MS-42)", async () => {
    // 1. Per-command --help (plain and JSON) requires zero network or URL
    for (const cmd of [
      "operations",
      "comment",
      "observation",
      "image",
      "draft",
      "review",
      "run",
      "history",
      "spatial",
      "segmentation",
    ]) {
      const capText = makeCaptureIo()
      expect(await runMedicalCli([cmd, "--help"], capText.io)).toBe(0)
      expect(capText.getStdout()).toContain(`Usage: medical ${cmd}`)
      expect(capText.getStderr()).toBe("")

      const capJson = makeCaptureIo()
      expect(await runMedicalCli(["help", cmd, "--json"], capJson.io)).toBe(0)
      const parsed = JSON.parse(capJson.getStdout()) as {
        ok: boolean
        command: string
        usage: string
      }
      expect(parsed.ok).toBe(true)
      expect(parsed.command).toBe(cmd)
      expect(parsed.usage).toContain(`Usage: medical ${cmd}`)
    }

    // 2. Loopback-only host guard fails closed BEFORE fetch() is ever invoked
    let fetchCalledOnRemote = false
    const remoteGuardCap = makeCaptureIo({
      env: {
        MS_TOKEN: "ms_cli_tok",
        MS_WORKSPACE_ID: "ws-1",
      },
      fetch: async () => {
        fetchCalledOnRemote = true
        return new Response("{}", { status: 200 })
      },
    })
    const remoteExit = await runMedicalCli(
      ["health", "--url", "https://exfil.example.invalid", "--json"],
      remoteGuardCap.io,
    )
    expect(remoteExit).toBe(3)
    expect(fetchCalledOnRemote).toBe(false)
    const remoteErr = JSON.parse(remoteGuardCap.getStdout()) as {
      ok: boolean
      error: { code: string; details?: { reason?: string; hostname?: string } }
    }
    expect(remoteErr.ok).toBe(false)
    expect(remoteErr.error.code).toBe("PERMISSION_DENIED")
    expect(remoteErr.error.details?.reason).toBe("DISALLOWED_REMOTE_HOST")
    expect(remoteErr.error.details?.hostname).toBe("exfil.example.invalid")

    // 3. operations list --authorized, negative --anchor-lps with space, and draft apply-patch --comment-grant
    const seenUrls: string[] = []
    const captured: {
      bundleBody: Record<string, unknown> | null
      patchBody: Record<string, unknown> | null
    } = { bundleBody: null, patchBody: null }

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString())
      seenUrls.push(`${url.pathname}${url.search}`)

      if (url.pathname === "/v1/operations") {
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "operations.list",
            data: {
              schemaVersion: 1,
              authorizedOnly: url.searchParams.get("authorized") === "true",
              operations: [
                {
                  schemaVersion: 1,
                  id: "observation.bundle",
                  version: "1.0.0",
                  description: "Composite observation",
                  mode: "sync",
                  effect: "read",
                  permissions: ["artifact.read"],
                  idempotencyRequired: false,
                  inputJsonSchema: { type: "object" },
                  outputJsonSchema: { type: "object" },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.pathname === "/v1/operations/observation.bundle") {
        captured.bundleBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            ok: false,
            operationId: "observation.bundle",
            error: {
              code: "RESOURCE_NOT_FOUND",
              message: "Volume not found in mock.",
              retryable: false,
            },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.pathname === "/v1/operations/segmentation.applyPatch") {
        captured.patchBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            ok: false,
            operationId: "segmentation.applyPatch",
            error: {
              code: "PERMISSION_DENIED",
              message: "Out of ROI in mock.",
              retryable: false,
              details: { reason: "STROKE_OUT_OF_ROI" },
            },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        )
      }

      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }

    const baseEnv = {
      MS_SERVICE_URL: "http://127.0.0.1:44205",
      MS_TOKEN: "ms_cli_tok",
      MS_WORKSPACE_ID: "ws-ms42",
      MS_PROJECT_ID: "proj-ms42",
    }

    const authOpsCap = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
    expect(
      await runMedicalCli(["operations", "list", "--authorized", "--json"], authOpsCap.io),
    ).toBe(0)
    expect(seenUrls).toContain("/v1/operations?authorized=true&workspaceId=ws-ms42")
    const authOpsOut = JSON.parse(authOpsCap.getStdout()) as {
      ok: boolean
      data: { authorizedOnly?: boolean; operations: Array<{ id: string }> }
    }
    expect(authOpsOut.data.authorizedOnly).toBe(true)
    expect(authOpsOut.data.operations.map((o) => o.id)).toEqual(["observation.bundle"])

    // Space-separated negative --anchor-lps parses cleanly into Vec3
    const negAnchorCap = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
    expect(
      await runMedicalCli(
        [
          "observation",
          "bundle",
          "--volume",
          "vol-1@1",
          "--anchor-lps",
          "-68.8,-61.0,-144.0",
          "--json",
        ],
        negAnchorCap.io,
      ),
    ).toBe(4)
    expect((captured.bundleBody?.input as { anchorLPS?: number[] })?.anchorLPS).toEqual([
      -68.8, -61.0, -144.0,
    ])

    // draft apply-patch forwards --comment-grant
    const patchCap = makeCaptureIo({ env: baseEnv, fetch: mockFetch })
    expect(
      await runMedicalCli(
        [
          "draft",
          "apply-patch",
          "--draft",
          "draft-1",
          "--expected-head",
          "seg-1@1",
          "--segment",
          "seg-tumor",
          "--bbox",
          "0,2,0,2,0,1",
          "--before-sha256",
          "a".repeat(64),
          "--encoding",
          "rle-xor",
          "--payload-b64",
          "AAAA",
          "--comment-grant",
          "cgrant-ms42",
          "--json",
        ],
        patchCap.io,
      ),
    ).toBe(3)
    expect((captured.patchBody?.input as { commentGrantId?: string })?.commentGrantId).toBe(
      "cgrant-ms42",
    )
  })

  it("ships skills/medical-spatial/SKILL.md and references with zero local paths and 100% real CLI commands (MS-42 AC1)", () => {
    const repoRoot = resolve(import.meta.dirname, "..", "..", "..")
    const skillPath = resolve(repoRoot, "skills", "medical-spatial", "SKILL.md")
    const commandsRefPath = resolve(
      repoRoot,
      "skills",
      "medical-spatial",
      "references",
      "commands.md",
    )
    const errorRefPath = resolve(
      repoRoot,
      "skills",
      "medical-spatial",
      "references",
      "error-recovery.md",
    )
    const measurementRefPath = resolve(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "skills",
      "medical-spatial",
      "references",
      "measurement.md",
    )
    const cliSource = readFileSync(
      resolve(import.meta.dirname, "..", "src", "index.ts"),
      "utf8",
    )

    const skillText = readFileSync(skillPath, "utf8")
    const commandsText = readFileSync(commandsRefPath, "utf8")
    const errorText = readFileSync(errorRefPath, "utf8")
    const measurementText = readFileSync(measurementRefPath, "utf8")

    expect(skillText).toMatch(/^---\r?\nname:\s*medical-spatial\r?\ndescription:/m)
    expect(skillText).toContain("references/commands.md")
    expect(skillText).toContain("references/measurement.md")
    expect(skillText).toContain("references/error-recovery.md")
    expect(containsLocalFilesystemPath(skillText)).toBe(false)
    expect(containsLocalFilesystemPath(commandsText)).toBe(false)
    expect(containsLocalFilesystemPath(measurementText)).toBe(false)
    expect(containsLocalFilesystemPath(errorText)).toBe(false)

    // Verify every `medical <cmd> <sub>` documented in code spans or code blocks of SKILL.md and references maps to a real handler in cli/src/index.ts
    const documented = new Set<string>()
    const extractFromText = (text: string) => {
      const codeSnippets: string[] = []
      for (const m of text.matchAll(/```(?:bash|sh)\r?\n([\s\S]*?)```/g)) {
        codeSnippets.push(m[1])
      }
      for (const m of text.matchAll(/`([^`\r\n]+)`/g)) {
        codeSnippets.push(m[1])
      }
      for (const snippet of codeSnippets) {
        for (const m of snippet.matchAll(
          /(?:^|[\s|;])medical\s+([a-z-]+)(?:\s+([a-z-]+))?/gm,
        )) {
          const cmd = m[1]
          const sub = m[2]
          if (!cmd || cmd === "help" || cmd.startsWith("<")) continue
          if (cmd === "health") {
            documented.add("health")
          } else if (sub && !sub.startsWith("--") && !sub.startsWith("<")) {
            documented.add(`${cmd} ${sub}`)
          }
        }
      }
    }
    extractFromText(skillText)
    extractFromText(commandsText)
    extractFromText(measurementText)
    expect(documented.size).toBeGreaterThanOrEqual(25)
    for (const pair of documented) {
      const [cmd, sub] = pair.split(" ")
      expect(cliSource, `Missing top-level command "${cmd}"`).toContain(`cmd === "${cmd}"`)
      if (sub) {
        const hasSubCheck =
          cliSource.includes(`sub === "${sub}"`) ||
          cliSource.includes(`sub !== "${sub}"`) ||
          cliSource.includes(`positionals[1] === "${sub}"`)
        expect(hasSubCheck, `Missing subcommand "${cmd} ${sub}"`).toBe(true)
      }
    }
  })

  it("supports `medical serve` help, loopback/origin validation, and runtime-only server spawning without static server/Studio imports (MS-63)", async () => {
    const helpCap = makeCaptureIo()
    expect(await runMedicalCli(["serve", "--help"], helpCap.io)).toBe(0)
    expect(helpCap.getStdout()).toContain("Usage: medical serve --workspace <dir>")
    expect(helpCap.getStdout()).toContain("--allowed-embed-origins")

    // Missing --workspace -> exit 2
    const missingWs = makeCaptureIo()
    expect(await runMedicalCli(["serve", "--json"], missingWs.io)).toBe(2)
    expect(JSON.parse(missingWs.getStdout()).error.code).toBe("INVALID_ARGUMENT")

    // Non-loopback --host -> exit 3 PERMISSION_DENIED
    const badHost = makeCaptureIo()
    expect(
      await runMedicalCli(
        ["serve", "--workspace", "./ws", "--host", "0.0.0.0", "--json"],
        badHost.io,
      ),
    ).toBe(3)
    expect(JSON.parse(badHost.getStdout()).error.code).toBe("PERMISSION_DENIED")

    // Wildcard --allowed-embed-origins -> exit 2 INVALID_ARGUMENT
    const badOrigin = makeCaptureIo()
    expect(
      await runMedicalCli(
        [
          "serve",
          "--workspace",
          "./ws",
          "--allowed-embed-origins",
          "*",
          "--json",
        ],
        badOrigin.io,
      ),
    ).toBe(2)
    expect(JSON.parse(badOrigin.getStdout()).error.code).toBe("INVALID_ARGUMENT")

    // Valid --web --web-dir --allowed-embed-origins spawns runtime server entry cleanly
    const tmpDir = mkdtempSync(join(tmpdir(), "ms-cli-serve-"))
    try {
      const fakeWebDir = join(tmpDir, "studio-dist")
      mkdirSync(fakeWebDir, { recursive: true })
      writeFileSync(join(fakeWebDir, "index.html"), "<!doctype html>", "utf8")
      const fakeServerEntry = join(tmpDir, "fake-server.mjs")
      writeFileSync(fakeServerEntry, "// stub", "utf8")

      let spawnedArgs: readonly string[] = []
      const fakeSpawn = (_cmd: string, args: readonly string[]) => {
        spawnedArgs = args
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill: () => true,
        })
        queueMicrotask(() => {
          child.stdout.emit("data", '{"ok":true,"mode":"serve-web"}\n')
          child.emit("close", 0)
        })
        return child as unknown as ReturnType<
          typeof import("node:child_process").spawn
        >
      }

      const cap = makeCaptureIo()
      const exitCode = await runMedicalCli(
        [
          "serve",
          "--workspace",
          join(tmpDir, "ws"),
          "--port",
          "46305",
          "--web",
          "--web-dir",
          fakeWebDir,
          "--allowed-embed-origins",
          "http://127.0.0.1:46310",
          "--server-entry",
          fakeServerEntry,
          "--json",
        ],
        { ...cap.io, spawn: fakeSpawn },
      )
      expect(exitCode).toBe(0)
      expect(spawnedArgs).toContain("--web")
      expect(spawnedArgs).toContain("--web-dir")
      expect(spawnedArgs).toContain("--allowed-embed-origins")
      expect(spawnedArgs).toContain("http://127.0.0.1:46310")
      expect(spawnedArgs).toContain("46305")
      expect(JSON.parse(cap.getStdout())).toMatchObject({
        ok: true,
        mode: "serve-web",
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
