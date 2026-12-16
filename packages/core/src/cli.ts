#!/usr/bin/env node
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type ApiError,
  type ArtifactRef,
  type ErrorCode,
  type RegularGrid,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { sha256Bytes } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import { type StoreFaultHooks, WorkspaceStore } from "./store.js"

const USAGE_TEXT = `Usage: medical-core <command> --workspace <dir> [options]

Commands:
  init          Initialize or migrate a workspace and ensure an initial project
  put-volume    Stage, verify, and atomically commit an immutable volume revision
  get-revision  Read immutable revision metadata by fixed reference
  read-asset    Verify and read immutable asset bytes (fails on missing/corrupt)
  verify        Verify SQLite integrity, foreign keys, and all referenced assets
  gc            Remove expired staging entries and unreferenced orphan assets
  events        List monotonic workspace events
  help          Show this help text

Common options:
  --workspace <dir>       Workspace root directory (required)
  --project <id>          Project ID (default: "default")
  --ref <id@rev>          Pinned artifact revision reference (e.g. vol-001@1)
`

interface ParsedArgs {
  command: string
  flags: Map<string, string[]>
  booleans: Set<string>
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return { command: "help", flags: new Map(), booleans: new Set() }
  }

  const command = argv[0] ?? "help"
  const flags = new Map<string, string[]>()
  const booleans = new Set<string>()
  const booleanFlags = new Set(["dry-run", "help", "include-base64"])

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith("--")) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Unexpected positional argument "${token}". Use --flag <value> syntax.`,
      )
    }
    const name = token.slice(2)
    if (booleanFlags.has(name)) {
      booleans.add(name)
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith("--")) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Flag "--${name}" requires a value.`,
      )
    }
    i += 1
    const existing = flags.get(name) ?? []
    existing.push(value)
    flags.set(name, existing)
  }

  return { command, flags, booleans }
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const values = parsed.flags.get(name)
  return values?.[values.length - 1]
}

function getAllFlags(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? []
}

function requireFlag(parsed: ParsedArgs, name: string): string {
  const value = getFlag(parsed, name)
  if (!value) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Missing required flag "--${name}".`,
    )
  }
  return value
}

function parseIntFlag(value: string, flagName: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Flag "--${flagName}" must be an integer.`,
    )
  }
  return parsed
}

function parseArtifactRefString(raw: string, flagName: string): ArtifactRef {
  const idx = raw.lastIndexOf("@")
  if (idx <= 0 || idx === raw.length - 1) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Flag "--${flagName}" must use "<artifactId>@<revision>" format.`,
    )
  }
  const id = raw.slice(0, idx)
  const revision = parseIntFlag(raw.slice(idx + 1), flagName)
  if (revision < 1) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Revision number in "--${flagName}" must be >= 1.`,
    )
  }
  return { id, revision }
}

function parseFaultFlag(raw: string | undefined): StoreFaultHooks | undefined {
  if (!raw) return undefined
  switch (raw) {
    case "after_stage":
      return { failAfterStage: true }
    case "after_rename":
      return { failAfterRename: true }
    case "after_commit":
      return { failAfterCommit: true }
    case "enospc":
      return { simulateEnospc: true }
    default:
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Unknown --fault value "${raw}". Expected one of: after_stage, after_rename, after_commit, enospc.`,
      )
  }
}

export function exitCodeForErrorCode(code: ErrorCode): number {
  switch (code) {
    case "INVALID_ARGUMENT":
    case "SPATIAL_MISMATCH":
    case "UNSUPPORTED_FORMAT":
    case "UNSUPPORTED_OPERATION":
      return 2
    case "RESOURCE_NOT_FOUND":
      return 3
    case "CORRUPT_ASSET":
    case "MISSING_EXPORT_DEPENDENCY":
    case "VERIFICATION_EVIDENCE_INCOMPLETE":
      return 4
    case "IDEMPOTENCY_CONFLICT":
    case "REVISION_CONFLICT":
    case "DUPLICATE_IMPORT_SOURCE":
    case "TARGET_WORKSPACE_NOT_EMPTY":
    case "SOURCE_WORKSPACE_NOT_QUIESCED":
    case "SERVICE_LOCK_CONFLICT":
    case "VERIFICATION_EVIDENCE_STALE":
      return 5
    case "UNSUPPORTED_SCHEMA_VERSION":
      return 6
    case "LIMIT_EXCEEDED":
    case "INSUFFICIENT_EXPORT_CAPACITY":
      return 7
    default:
      return 10
  }
}

export interface CliIo {
  stdout(line: string): void
  stderr(line: string): void
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
}

export function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): number {
  let command = argv[0] ?? "help"
  let store: WorkspaceStore | undefined

  try {
    const parsed = parseArgv(argv)
    command = parsed.command

    if (command === "help" || parsed.booleans.has("help")) {
      io.stdout(USAGE_TEXT.trimEnd())
      return 0
    }

    const workspaceDir = requireFlag(parsed, "workspace")

    switch (command) {
      case "init": {
        const workspaceId = getFlag(parsed, "workspace-id")
        const projectId = getFlag(parsed, "project") ?? "default"
        const projectName = getFlag(parsed, "project-name") ?? projectId

        store = WorkspaceStore.open({
          workspaceDir,
          ...(workspaceId ? { workspaceId } : {}),
        })
        const project = store.ensureProject(projectId, projectName)
        const workspace = store.getWorkspaceInfo()

        io.stdout(
          JSON.stringify({
            ok: true,
            command: "init",
            data: {
              workspace,
              project,
            },
          }),
        )
        return 0
      }

      case "put-volume": {
        const projectId = getFlag(parsed, "project") ?? "default"
        const gridPath = requireFlag(parsed, "grid")
        const dataPath = requireFlag(parsed, "data")
        const name = getFlag(parsed, "name") ?? "volume"
        const actorId = getFlag(parsed, "actor") ?? "local-cli"
        const idempotencyKey = requireFlag(parsed, "idempotency-key")
        const artifactId = getFlag(parsed, "artifact-id")
        const mediaType = getFlag(parsed, "media-type")
        const expectedSha256 = getFlag(parsed, "expected-sha256")
        const parentRevRaw = getFlag(parsed, "parent-revision")
        const restoredFromRaw = getFlag(parsed, "restored-from")
        const sourceRaws = getAllFlags(parsed, "source")
        const faults = parseFaultFlag(getFlag(parsed, "fault"))

        let grid: RegularGrid
        try {
          grid = JSON.parse(readFileSync(gridPath, "utf8")) as RegularGrid
        } catch (err) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Could not read or parse --grid JSON file.",
            { cause: err },
          )
        }

        let dataBytes: Uint8Array
        try {
          const buf = readFileSync(dataPath)
          dataBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        } catch (err) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            "Could not read --data binary volume file.",
            { cause: err },
          )
        }

        store = WorkspaceStore.open({ workspaceDir })
        const result = store.putVolume(
          {
            projectId,
            ...(artifactId ? { artifactId } : {}),
            name,
            actorId,
            idempotencyKey,
            grid,
            bytes: dataBytes,
            ...(mediaType ? { mediaType } : {}),
            ...(expectedSha256 ? { expectedSha256 } : {}),
            ...(parentRevRaw !== undefined
              ? { parentRevision: parseIntFlag(parentRevRaw, "parent-revision") }
              : {}),
            ...(restoredFromRaw
              ? {
                  restoredFrom: parseArtifactRefString(
                    restoredFromRaw,
                    "restored-from",
                  ),
                }
              : {}),
            ...(sourceRaws.length > 0
              ? {
                  sources: sourceRaws.map((s) =>
                    parseArtifactRefString(s, "source"),
                  ),
                }
              : {}),
          },
          faults,
        )

        io.stdout(
          JSON.stringify({
            ok: true,
            command: "put-volume",
            data: result,
          }),
        )
        return 0
      }

      case "get-revision": {
        const refRaw = getFlag(parsed, "ref")
        let ref: ArtifactRef
        if (refRaw) {
          ref = parseArtifactRefString(refRaw, "ref")
        } else {
          const id = requireFlag(parsed, "artifact")
          const revision = parseIntFlag(
            requireFlag(parsed, "revision"),
            "revision",
          )
          ref = { id, revision }
        }

        store = WorkspaceStore.open({ workspaceDir })
        const revision = store.getRevision(ref)
        if (!revision) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Revision ${ref.id}@${ref.revision} does not exist.`,
            { details: { artifactRef: ref } },
          )
        }

        io.stdout(
          JSON.stringify({
            ok: true,
            command: "get-revision",
            data: revision,
          }),
        )
        return 0
      }

      case "read-asset": {
        const assetId = getFlag(parsed, "asset-id")
        const refRaw = getFlag(parsed, "ref")
        const role = getFlag(parsed, "role")
        const outPath = getFlag(parsed, "out")
        const includeBase64 = parsed.booleans.has("include-base64")

        if (!assetId && !refRaw) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            'Specify either "--asset-id <id>" or "--ref <artifactId@revision>".',
          )
        }

        store = WorkspaceStore.open({ workspaceDir })
        const readResult = assetId
          ? store.readAsset(assetId)
          : store.readRevisionAsset(
              parseArtifactRefString(refRaw!, "ref"),
              role,
            )

        const verifiedSha256 = sha256Bytes(readResult.bytes)
        if (outPath) {
          mkdirSync(dirname(resolve(outPath)), { recursive: true })
          writeFileSync(outPath, readResult.bytes)
        }

        io.stdout(
          JSON.stringify({
            ok: true,
            command: "read-asset",
            data: {
              asset: readResult.asset,
              verifiedSha256,
              byteLength: readResult.bytes.byteLength,
              writtenToOut: Boolean(outPath),
              ...(includeBase64
                ? {
                    base64: Buffer.from(
                      readResult.bytes.buffer,
                      readResult.bytes.byteOffset,
                      readResult.bytes.byteLength,
                    ).toString("base64"),
                  }
                : {}),
            },
          }),
        )
        return 0
      }

      case "verify": {
        store = WorkspaceStore.open({ workspaceDir })
        const report = store.verifyWorkspace()
        io.stdout(
          JSON.stringify({
            ok: report.ok,
            command: "verify",
            data: report,
          }),
        )
        if (!report.ok) {
          io.stderr(
            `[medical-core] verify failed: missing=${report.missingAssetCount}, corrupt=${report.corruptAssetCount}, integrityOk=${report.sqliteIntegrityOk}`,
          )
          return 4
        }
        return 0
      }

      case "gc": {
        const dryRun = parsed.booleans.has("dry-run")
        const maxAgeRaw = getFlag(parsed, "staging-max-age-ms")
        const stagingMaxAgeMs =
          maxAgeRaw !== undefined
            ? parseIntFlag(maxAgeRaw, "staging-max-age-ms")
            : 0

        store = WorkspaceStore.open({ workspaceDir })
        const report = store.gc({ dryRun, stagingMaxAgeMs })
        io.stdout(
          JSON.stringify({
            ok: true,
            command: "gc",
            data: report,
          }),
        )
        return 0
      }

      case "events": {
        const projectId = getFlag(parsed, "project")
        const afterRaw = getFlag(parsed, "after")
        const limitRaw = getFlag(parsed, "limit")
        store = WorkspaceStore.open({ workspaceDir })
        const events = store.listEvents({
          ...(projectId ? { projectId } : {}),
          ...(afterRaw !== undefined
            ? { afterSequence: parseIntFlag(afterRaw, "after") }
            : {}),
          ...(limitRaw !== undefined
            ? { limit: parseIntFlag(limitRaw, "limit") }
            : {}),
        })

        io.stdout(
          JSON.stringify({
            ok: true,
            command: "events",
            data: { events },
          }),
        )
        return 0
      }

      default:
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Unknown command "${command}". Run with --help for available commands.`,
        )
    }
  } catch (err) {
    let apiError: ApiError
    if (err instanceof CoreStoreError) {
      apiError = err.toApiError()
    } else {
      const msg = err instanceof Error ? err.message : String(err)
      apiError = {
        code: "INTERNAL_ERROR",
        message: sanitizePublicMessage(msg, "Unexpected core CLI error."),
        retryable: false,
      }
    }

    io.stdout(
      JSON.stringify({
        ok: false,
        command,
        error: apiError,
      }),
    )
    io.stderr(`[medical-core] ${apiError.code}: ${apiError.message}`)
    return exitCodeForErrorCode(apiError.code)
  } finally {
    try {
      store?.close()
    } catch {
      // ignore close failures
    }
  }
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false
  const normalizePath = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  const entry = normalizePath(process.argv[1])
  const self = normalizePath(fileURLToPath(import.meta.url))
  if (process.platform === "win32") {
    return entry.toLowerCase() === self.toLowerCase()
  }
  return entry === self
}

if (isDirectExecution()) {
  const code = runCli(process.argv.slice(2))
  process.exit(code)
}
