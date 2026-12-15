#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
  type ErrorCode,
  type JobRecord,
  type OperationDescriptor,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  createClient,
  isAsyncOperationResponse,
} from "@medical-spatial/sdk"

export interface MedicalCliIo {
  stdout: (chunk: string) => void
  stderr: (chunk: string) => void
  env?: NodeJS.ProcessEnv
  fetch?: typeof globalThis.fetch
}

const USAGE_TEXT = `Usage: medical <command> [options]

Commands:
  health                          Check Core service, SQLite, and Python worker health
  operations list                 List registered operations and their metadata
  operations describe <id>        Inspect runtime schema, permissions, and parameters for an operation
  run <operationId>               Execute a synchronous or asynchronous operation
  jobs status <jobId>             Query persistent job status, progress, and committed result
  jobs cancel <jobId>             Request cancellation of an active job
  events tail                     Stream workspace SSE events (with cursor replay & resync)
  help                            Show this help message

Common Options:
  --url <url>                     Core service URL (or MS_SERVICE_URL)
  --token <token>                 CLI Bearer token (or MS_TOKEN)
  --workspace <id>                Workspace ID (or MS_WORKSPACE_ID)
  --project <id>                  Project ID (or MS_PROJECT_ID)
  --json                          Emit strict machine-readable JSON on stdout (diagnostics on stderr)
  -h, --help                      Show help

Run Options:
  --input <json|@file>            JSON input payload (or @path to JSON file)
  --idempotency-key <key>         Idempotency key for write/derive operations
  --expected-latest-revision <n>  Expected latest artifact revision precondition
  --wait                          Wait for async job completion and print final job record

Events Options:
  --after-seq <n>                 Resume after event sequence number (or send Last-Event-ID)
  --last-event-id <n>             Send explicit Last-Event-ID header on SSE reconnect
  --max-events <n>                Stop after receiving N SSE events/resyncs
  --no-follow                     Read catch-up/resync snapshot and exit immediately

Exit Codes:
  0  Success
  2  INVALID_ARGUMENT / UNSUPPORTED_OPERATION
  3  UNAUTHORIZED / PERMISSION_DENIED
  4  RESOURCE_NOT_FOUND / CORRUPT_ASSET
  5  IDEMPOTENCY_CONFLICT / REVISION_CONFLICT / SERVICE_LOCK_CONFLICT
  6  UNSUPPORTED_SCHEMA_VERSION / UNSUPPORTED_FORMAT / SPATIAL_MISMATCH
  7  LIMIT_EXCEEDED / WORKER_FAILED / WORKER_UNAVAILABLE / CANCELLED
  1  INTERNAL_ERROR
`

export function exitCodeForErrorCode(code: string): number {
  switch (code as ErrorCode) {
    case "INVALID_ARGUMENT":
    case "UNSUPPORTED_OPERATION":
      return 2
    case "UNAUTHORIZED":
    case "PERMISSION_DENIED":
      return 3
    case "RESOURCE_NOT_FOUND":
    case "CORRUPT_ASSET":
      return 4
    case "IDEMPOTENCY_CONFLICT":
    case "REVISION_CONFLICT":
    case "STALE_OBSERVATION":
    case "SERVICE_LOCK_CONFLICT":
    case "SERVICE_PROTOCOL_INCOMPATIBLE":
      return 5
    case "UNSUPPORTED_SCHEMA_VERSION":
    case "UNSUPPORTED_FORMAT":
    case "SPATIAL_MISMATCH":
      return 6
    case "LIMIT_EXCEEDED":
    case "WORKER_FAILED":
    case "WORKER_UNAVAILABLE":
    case "WORKER_PROTOCOL_MISMATCH":
    case "CANCELLED":
    case "SERVICE_UNREACHABLE":
      return 7
    default:
      return 1
  }
}

export function formatOperationHelpText(descriptor: OperationDescriptor): string {
  const schema = descriptor.inputJsonSchema as {
    properties?: Record<
      string,
      { type?: string | string[]; description?: string; default?: unknown }
    >
    required?: string[]
  }
  const requiredSet = new Set(schema.required ?? [])
  const lines: string[] = [
    `Operation: ${descriptor.id} (v${descriptor.version})`,
    `Description: ${descriptor.description}`,
    `Mode: ${descriptor.mode} | Effect: ${descriptor.effect} | Idempotency required: ${descriptor.idempotencyRequired ? "yes" : "no"}`,
    `Permissions: ${descriptor.permissions.length > 0 ? descriptor.permissions.join(", ") : "(none)"}`,
    `Parameters:`,
  ]

  const entries = Object.entries(schema.properties ?? {})
  if (entries.length === 0) {
    lines.push("  (no parameters)")
  } else {
    for (const [name, prop] of entries) {
      const typeLabel = Array.isArray(prop.type)
        ? prop.type.join("|")
        : prop.type ?? "unknown"
      const reqLabel = requiredSet.has(name) ? "required" : "optional"
      const defLabel =
        prop.default !== undefined ? ` (default: ${JSON.stringify(prop.default)})` : ""
      const descLabel = prop.description ? ` — ${prop.description}` : ""
      lines.push(`  - ${name} <${typeLabel}> [${reqLabel}]${defLabel}${descLabel}`)
    }
  }
  return `${lines.join("\n")}\n`
}

function parseIntArg(raw: string, flagName: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Flag "--${flagName}" must be a non-negative integer.`,
      httpStatus: 400,
      retryable: false,
      details: { flag: flagName },
    })
  }
  return value
}

function parseJsonInputArg(raw: string | undefined): unknown {
  if (raw === undefined) {
    return {}
  }
  let text = raw
  if (raw.startsWith("@")) {
    const filePath = raw.slice(1)
    if (!filePath) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: 'Flag "--input" with "@" prefix must specify a JSON file path.',
        httpStatus: 400,
        retryable: false,
      })
    }
    try {
      text = readFileSync(filePath, "utf8")
    } catch {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: "Unable to read JSON file specified by --input.",
        httpStatus: 400,
        retryable: false,
      })
    }
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: 'Flag "--input" must be valid JSON.',
      httpStatus: 400,
      retryable: false,
    })
  }
}

function requireUrl(
  flagUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const url = flagUrl?.trim() || env.MS_SERVICE_URL?.trim()
  if (!url) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: "Service URL is required via --url <url> or MS_SERVICE_URL.",
      httpStatus: 400,
      retryable: false,
      suggestions: ["Pass --url http://127.0.0.1:<port> or set MS_SERVICE_URL."],
    })
  }
  return url
}

function resolveToken(
  flagToken: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return flagToken?.trim() || env.MS_TOKEN?.trim() || undefined
}

function resolveWorkspace(
  flagWorkspace: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return flagWorkspace?.trim() || env.MS_WORKSPACE_ID?.trim() || undefined
}

function resolveProject(
  flagProject: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return flagProject?.trim() || env.MS_PROJECT_ID?.trim() || undefined
}

function formatJobSummary(job: JobRecord): string {
  const progressStr = job.progress
    ? ` (${job.progress.percent}% ${job.progress.phase})`
    : ""
  const lines = [
    `Job: ${job.jobId} | Operation: ${job.operationId}@${job.operationVersion}`,
    `Workspace: ${job.workspaceId}${job.projectId ? ` / ${job.projectId}` : ""}`,
    `Status: ${job.status}${progressStr}`,
  ]
  if (job.error) {
    lines.push(`Error: [${job.error.code}] ${job.error.message}`)
  }
  return `${lines.join("\n")}\n`
}

export async function runMedicalCli(
  argv: readonly string[],
  io: MedicalCliIo = {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    env: process.env,
  },
): Promise<number> {
  const env = io.env ?? process.env
  const jsonRequested = argv.includes("--json")

  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        url: { type: "string" },
        token: { type: "string" },
        workspace: { type: "string" },
        project: { type: "string" },
        input: { type: "string" },
        "idempotency-key": { type: "string" },
        "expected-latest-revision": { type: "string" },
        wait: { type: "boolean" },
        "verify-imports": { type: "boolean" },
        "after-seq": { type: "string" },
        "last-event-id": { type: "string" },
        "max-events": { type: "string" },
        "no-follow": { type: "boolean" },
      },
    })

    const { values, positionals } = parsed
    const jsonMode = Boolean(values.json)
    const cmd = positionals[0]

    if (!cmd || cmd === "help" || values.help) {
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify({ ok: true, usage: USAGE_TEXT.trim() }, null, 2)}\n`,
        )
      } else {
        io.stdout(USAGE_TEXT)
      }
      return 0
    }

    const baseUrl = requireUrl(values.url, env)
    const token = resolveToken(values.token, env)
    const workspaceId = resolveWorkspace(values.workspace, env)
    const projectId = resolveProject(values.project, env)

    const client = createClient({
      baseUrl,
      token,
      workspaceId,
      projectId,
      fetch: io.fetch,
    })

    if (cmd === "health") {
      const health = await client.health({
        verifyImports: Boolean(values["verify-imports"]),
      })
      if (jsonMode) {
        io.stdout(`${JSON.stringify(health, null, 2)}\n`)
      } else {
        io.stdout(
          `Status: ${health.data.status} (sqlite=${health.data.sqlite.status}, worker=${health.data.worker.status})\n`,
        )
      }
      return 0
    }

    if (cmd === "operations") {
      const sub = positionals[1]
      if (sub === "list") {
        const operations = await client.listOperations()
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "operations.list", data: { operations } }, null, 2)}\n`,
          )
        } else {
          for (const op of operations) {
            io.stdout(
              `${op.id}@${op.version} [${op.mode}/${op.effect}] perms=[${op.permissions.join(",")}] — ${op.description}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "describe") {
        const opId = positionals[2]
        if (!opId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: "Missing operation ID for 'medical operations describe <id>'.",
            httpStatus: 400,
            retryable: false,
          })
        }
        const descriptor = await client.describeOperation(opId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "operations.describe", data: descriptor }, null, 2)}\n`,
          )
        } else {
          io.stdout(formatOperationHelpText(descriptor))
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown operations subcommand "${sub ?? ""}". Expected "list" or "describe".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "run") {
      const opId = positionals[1]
      if (!opId) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: "Missing operationId for 'medical run <operationId>'.",
          httpStatus: 400,
          retryable: false,
        })
      }
      if (!workspaceId) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: "Workspace ID is required via --workspace <id> or MS_WORKSPACE_ID.",
          httpStatus: 400,
          retryable: false,
        })
      }

      const inputPayload = parseJsonInputArg(values.input)
      const expectedLatestRevision =
        values["expected-latest-revision"] !== undefined
          ? parseIntArg(
              values["expected-latest-revision"],
              "expected-latest-revision",
            )
          : undefined

      const result = await client.executeOperation(opId, inputPayload, {
        workspaceId,
        projectId,
        idempotencyKey: values["idempotency-key"],
        expectedLatestRevision,
      })

      if (isAsyncOperationResponse(result) && values.wait) {
        io.stderr(
          `[medical] waiting for job ${result.jobId} (${result.operationId})...\n`,
        )
        const finalJob = await client.waitForJob(result.jobId, {
          workspaceId,
          onProgress: (job) => {
            if (job.progress) {
              io.stderr(
                `[medical] job=${job.jobId} status=${job.status} progress=${job.progress.percent}% (${job.progress.phase})\n`,
              )
            }
          },
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: finalJob.status === "succeeded",
                operationId: finalJob.operationId,
                jobId: finalJob.jobId,
                replayed: result.replayed ?? false,
                data: finalJob,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(formatJobSummary(finalJob))
        }

        if (finalJob.status === "succeeded") {
          return 0
        }
        const errCode =
          finalJob.error?.code ??
          (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED")
        return exitCodeForErrorCode(errCode)
      }

      if (jsonMode) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`)
      } else if (isAsyncOperationResponse(result)) {
        io.stdout(
          `Accepted job ${result.jobId} (${result.operationId}@${result.operationVersion}) status=${result.status}${result.replayed ? " [replayed]" : ""}\n`,
        )
      } else {
        io.stdout(
          `Completed ${result.operationId}@${result.operationVersion}${result.replayed ? " [replayed]" : ""}\n`,
        )
      }
      return 0
    }

    if (cmd === "jobs") {
      const sub = positionals[1]
      const jobId = positionals[2]
      if (!jobId) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Missing jobId for 'medical jobs ${sub ?? "<subcommand>"} <jobId>'.`,
          httpStatus: 400,
          retryable: false,
        })
      }

      if (sub === "status") {
        const job = await client.getJob(jobId, { workspaceId })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "jobs.get", data: job }, null, 2)}\n`,
          )
        } else {
          io.stdout(formatJobSummary(job))
        }
        return 0
      }

      if (sub === "cancel") {
        const job = await client.cancelJob(jobId, { workspaceId })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify({ ok: true, operationId: "jobs.cancel", data: job }, null, 2)}\n`,
          )
        } else {
          io.stdout(formatJobSummary(job))
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown jobs subcommand "${sub ?? ""}". Expected "status" or "cancel".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "events") {
      const sub = positionals[1]
      if (sub !== "tail") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown events subcommand "${sub ?? ""}". Expected "tail".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      if (!workspaceId) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: "Workspace ID is required via --workspace <id> or MS_WORKSPACE_ID.",
          httpStatus: 400,
          retryable: false,
        })
      }

      const afterSeq =
        values["after-seq"] !== undefined
          ? parseIntArg(values["after-seq"], "after-seq")
          : undefined
      const lastEventId =
        values["last-event-id"] !== undefined
          ? parseIntArg(values["last-event-id"], "last-event-id")
          : undefined
      const maxEvents =
        values["max-events"] !== undefined
          ? parseIntArg(values["max-events"], "max-events")
          : undefined
      const follow = !values["no-follow"]

      const collectedEvents = []
      const collectedResyncs = []
      let latestId: number | null = null

      io.stderr(`[medical] subscribing to SSE events for workspace=${workspaceId}\n`)
      for await (const item of client.subscribeEvents({
        workspaceId,
        projectId,
        afterSeq,
        lastEventId,
        maxEvents,
        follow,
      })) {
        latestId = item.id
        if (item.kind === "resync") {
          collectedResyncs.push(item.snapshot)
          if (jsonMode && maxEvents === undefined && follow) {
            io.stdout(`${JSON.stringify({ kind: "resync", id: item.id, snapshot: item.snapshot })}\n`)
          } else if (!jsonMode) {
            io.stdout(
              `[resync] reason=${item.snapshot.reason} latestSeq=${item.snapshot.latestSeq} activeJobs=${item.snapshot.activeJobs.length}\n`,
            )
          }
        } else {
          collectedEvents.push(item.event)
          if (jsonMode && maxEvents === undefined && follow) {
            io.stdout(`${JSON.stringify({ kind: "event", id: item.id, event: item.event })}\n`)
          } else if (!jsonMode) {
            io.stdout(
              `#${item.event.sequence} ${item.event.eventType} op=${item.event.operationId ?? "-"}\n`,
            )
          }
        }
      }

      if (jsonMode && (maxEvents !== undefined || !follow)) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              operationId: "events.tail",
              workspaceId,
              lastEventId: latestId,
              events: collectedEvents,
              resyncs: collectedResyncs,
            },
            null,
            2,
          )}\n`,
        )
      }
      return 0
    }

    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Unknown command "${cmd}". Run "medical --help" for usage.`,
      httpStatus: 400,
      retryable: false,
    })
  } catch (err) {
    if (err instanceof MedicalSpatialApiError) {
      const payload = {
        ok: false,
        ...(err.operationId ? { operationId: err.operationId } : {}),
        error: {
          code: err.code,
          message: sanitizePublicMessage(err.message, `CLI error (${err.code}).`),
          ...(err.details ? { details: err.details } : {}),
          retryable: err.retryable,
          ...(err.suggestions ? { suggestions: err.suggestions } : {}),
        },
      }
      if (jsonRequested) {
        io.stdout(`${JSON.stringify(payload, null, 2)}\n`)
      }
      io.stderr(`[medical] error (${err.code}): ${payload.error.message}\n`)
      return exitCodeForErrorCode(err.code)
    }

    const isArgParseError =
      err instanceof Error &&
      "code" in err &&
      typeof (err as { code?: unknown }).code === "string" &&
      String((err as { code?: string }).code).startsWith("ERR_PARSE_ARGS_")

    const code: ErrorCode = isArgParseError ? "INVALID_ARGUMENT" : "INTERNAL_ERROR"
    const message = sanitizePublicMessage(
      err instanceof Error ? err.message : "Unexpected CLI error.",
      `Unexpected CLI error (${code}).`,
    )
    const payload = {
      ok: false,
      error: {
        code,
        message,
        retryable: !isArgParseError,
      },
    }
    if (jsonRequested) {
      io.stdout(`${JSON.stringify(payload, null, 2)}\n`)
    }
    io.stderr(`[medical] error (${code}): ${message}\n`)
    return exitCodeForErrorCode(code)
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  runMedicalCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    () => {
      process.exitCode = 1
    },
  )
}
