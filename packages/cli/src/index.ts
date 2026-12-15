#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
  type AnnotationPlane,
  AnnotationPlaneSchema,
  ArtifactKindSchema,
  type DraftStatus,
  DraftStatusSchema,
  type ErrorCode,
  type JobRecord,
  type NiftiImportSource,
  type NiftiMaskSegmentInput,
  type OperationDescriptor,
  SCHEMA_VERSION,
  type StrokeOperation,
  StrokeOperationSchema,
  type Vec3,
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
  health                                Check Core service, SQLite, and Python worker health
  workspace inspect                     Inspect workspace metadata, authorized projects, active jobs, and operations
  project create                        Create a project (workspace-scoped idempotent)
  project list                          List authorized projects in the workspace
  project use <projectId>               Select active project in caller-local CLI context file
  project inspect                       Inspect project metadata, entry scene, artifact catalog, and available operations
  study import                          Import a single-frame CT DICOM directory via study.import
  segmentation import                   Import a multi-frame DICOM BINARY SEG bound to a pinned CT volume
  segmentation inspect                  Inspect a pinned segmentation revision (segments, overlaps, approvedHead)
  segmentation read-mask                Read a local bitmap slice or ROI from a segment's D05 checkpoint
  draft create                          Open an independent draft from a pinned segmentation revision
  draft inspect                         Inspect a draft's base, head, approvedHead, edits, added/removed voxels & receipts
  draft list                            List drafts in a project (optionally filtered by artifact or status)
  draft stroke                          Apply a physical-mm paint/erase stroke inside an open draft
  nifti inspect                         Inspect a NIfTI (.nii/.nii.gz) header & spatial calibration diagnostics
  nifti import-volume                   Import a NIfTI (.nii/.nii.gz) volume via nifti.importVolume
  nifti import-mask                     Import NIfTI reference label mask(s) bound to a pinned reference volume
  volume slice                          Read a single axial volume slice via authorized HTTP Range with on-demand rescale
  artifacts list                        List authorized artifacts with pagination and optional kind/project filter
  artifacts get <artifactId>@<rev>      Inspect a pinned immutable artifact revision
  assets read <assetId>                 Read authorized asset bytes (supports HTTP Range and --out)
  operations list                       List registered operations and their metadata
  operations describe <id>              Inspect runtime schema, permissions, and parameters for an operation
  run <operationId>                     Execute a synchronous or asynchronous operation
  jobs status <jobId>                   Query persistent job status, progress, and committed result
  jobs cancel <jobId>                   Request cancellation of an active job
  events tail                           Stream workspace SSE events (with cursor replay & resync)
  help                                  Show this help message

Common Options:
  --url <url>                           Core service URL (or MS_SERVICE_URL)
  --token <token>                       CLI Bearer token (or MS_TOKEN)
  --workspace <id>                      Workspace ID (or MS_WORKSPACE_ID)
  --project <id>                        Project ID (overrides MS_PROJECT_ID and local context file)
  --context-file <path>                 Caller-local CLI context file path (or MS_CONTEXT_FILE)
  --protocol-version <v>                Protocol version header override (or MS_PROTOCOL_VERSION)
  --json                                Emit strict machine-readable JSON on stdout (diagnostics on stderr)
  -h, --help                            Show help

Project & Query Options:
  --name <name>                         Project display name (for 'project create')
  --project-id <id>                     Optional explicit project ID (for 'project create')
  --kind <kind>                         Artifact kind filter (study, volume, segmentation, mesh, scene, ...)
  --limit <n>                           Page size limit (1..200)
  --cursor <cursor>                     Opaque pagination cursor
  --range <start-end>                   Byte range for 'assets read' (e.g. 0-63 or bytes=0-63)
  --out <file>                          Write raw bytes to file (for 'assets read' or 'volume slice')
  --path <dir-or-file>                  Authorized local DICOM directory, SEG file, or NIfTI file/directory path
  --upload <uploadSessionId>            Active uploadSessionId staged via POST /v1/uploads
  --file-name <name>                    Optional staged filename within an upload session (for 'segmentation import')
  --file <name>                         Optional filename inside directory or upload session (for 'nifti ...')
  --volume <id>@<rev>                   Pinned volume artifact reference (for 'volume slice', 'segmentation import')
  --reference-volume <id>@<rev>         Pinned reference volume artifact (for 'nifti import-mask' / 'nifti inspect')
  --segmentation <id>@<rev>             Pinned segmentation artifact reference (for 'segmentation inspect/read-mask')
  --segment <val>                       Segment ID (for 'segmentation read-mask') or repeatable id=label[:file[:val]] (for 'nifti import-mask')
  --segment-number <n>                  Positive DICOM SegmentNumber (for 'segmentation read-mask')
  --z <index>                           Zero-based global axial slice index (for 'segmentation read-mask')
  --z-range <z0,z1>                     Half-open global Z range (for 'segmentation read-mask')
  --bbox2d <x0,x1,y0,y1>                Optional half-open 2D ROI (for 'segmentation read-mask')
  --roi <x0,x1,y0,y1,z0,z1>             Half-open 3D ROI (for 'segmentation read-mask' or 'draft stroke')
  --from <segId>@<rev>                  Pinned base segmentation reference (for 'draft create')
  --draft <draftId>                     Draft identifier (for 'draft inspect', 'draft stroke')
  --draft-id <draftId>                  Optional explicit draft identifier (for 'draft create')
  --artifact <segId>                    Optional artifactId filter (for 'draft list')
  --status <open|submitted|closed>      Optional status filter (for 'draft list')
  --expected-head <segId>@<rev>         Expected current draft head (for 'draft stroke')
  --op <paint|erase>                    Stroke operation (for 'draft stroke')
  --plane <axial|coronal|sagittal>      Orthogonal slice plane (for 'draft stroke')
  --slice <index>                       Zero-based slice index (for 'draft stroke')
  --points <x,y,z;...>                  Semicolon-separated patient LPS mm vertices (for 'draft stroke')
  --radius-mm <mm>                      Physical brush/erase radius in mm (for 'draft stroke')
  --expected-frame-id <frameId>         Optional expected spatial frameId (for 'draft stroke')
  --encoding <packed-lsb|u8-base64>     Mask bitmap encoding (default: packed-lsb)
  --intensity-unit <unit>               Optional explicit intensity unit for 'nifti import-volume'
  --index <z>                           Zero-based axial slice index (for 'volume slice')
  --sample-xy <x,y>                     Optional zero-based in-slice coordinate to evaluate world LPS & HU

Run Options:
  --input <json|@file>                  JSON input payload (or @path to JSON file)
  --idempotency-key <key>               Idempotency key for write/derive operations
  --expected-latest-revision <n>        Expected latest artifact revision precondition
  --wait                                Wait for async job completion and print final job record

Events Options:
  --after-seq <n>                       Resume after event sequence number (or send Last-Event-ID)
  --last-event-id <n>                   Send explicit Last-Event-ID header on SSE reconnect
  --max-events <n>                      Stop after receiving N SSE events/resyncs
  --no-follow                           Read catch-up/resync snapshot and exit immediately

Exit Codes:
  0  Success
  2  INVALID_ARGUMENT / UNSUPPORTED_OPERATION
  3  UNAUTHORIZED / PERMISSION_DENIED
  4  RESOURCE_NOT_FOUND / CORRUPT_ASSET
  5  IDEMPOTENCY_CONFLICT / REVISION_CONFLICT / SERVICE_LOCK_CONFLICT / SERVICE_PROTOCOL_INCOMPATIBLE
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

interface CliContextRecord {
  schemaVersion: 1
  workspaceId: string
  projectId: string
  updatedAt: string
}

function resolveContextFilePath(
  flagContextFile: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const explicit = flagContextFile?.trim() || env.MS_CONTEXT_FILE?.trim()
  if (explicit) {
    return resolve(explicit)
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  return join(home, ".medical-spatial", "cli-context.json")
}

function readCliContext(contextFilePath: string): CliContextRecord | null {
  if (!existsSync(contextFilePath)) {
    return null
  }
  try {
    const raw = JSON.parse(readFileSync(contextFilePath, "utf8")) as Partial<CliContextRecord>
    if (
      raw &&
      raw.schemaVersion === 1 &&
      typeof raw.workspaceId === "string" &&
      raw.workspaceId.trim().length > 0 &&
      typeof raw.projectId === "string" &&
      raw.projectId.trim().length > 0
    ) {
      return {
        schemaVersion: 1,
        workspaceId: raw.workspaceId.trim(),
        projectId: raw.projectId.trim(),
        updatedAt:
          typeof raw.updatedAt === "string"
            ? raw.updatedAt
            : new Date().toISOString(),
      }
    }
  } catch {
    // ignore malformed local context file
  }
  return null
}

function writeCliContext(
  contextFilePath: string,
  record: CliContextRecord,
): void {
  mkdirSync(dirname(contextFilePath), { recursive: true })
  writeFileSync(contextFilePath, `${JSON.stringify(record, null, 2)}\n`, "utf8")
}

function parsePinnedArtifactRef(raw: string): { id: string; revision: number } {
  const atIndex = raw.lastIndexOf("@")
  if (atIndex <= 0 || atIndex === raw.length - 1) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Pinned artifact reference must use "<artifactId>@<revision>" syntax (e.g. vol-001@1).',
      httpStatus: 400,
      retryable: false,
    })
  }
  const id = raw.slice(0, atIndex).trim()
  const revRaw = raw.slice(atIndex + 1).trim()
  const revision = Number(revRaw)
  if (!id || !Number.isInteger(revision) || revision < 1) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Pinned artifact reference revision must be a positive integer ("<artifactId>@<revision>").',
      httpStatus: 400,
      retryable: false,
    })
  }
  return { id, revision }
}

function parseArtifactKindFlag(
  raw: string | undefined,
): ReturnType<typeof ArtifactKindSchema.parse> | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const parsed = ArtifactKindSchema.safeParse(trimmed)
  if (!parsed.success) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: `Invalid --kind value "${sanitizePublicMessage(trimmed, "unknown")}".`,
      httpStatus: 400,
      retryable: false,
    })
  }
  return parsed.data
}

function resolveWorkspace(
  flagWorkspace: string | undefined,
  env: NodeJS.ProcessEnv,
  context: CliContextRecord | null,
): string | undefined {
  return (
    flagWorkspace?.trim() ||
    env.MS_WORKSPACE_ID?.trim() ||
    context?.workspaceId ||
    undefined
  )
}

function resolveProject(
  flagProject: string | undefined,
  env: NodeJS.ProcessEnv,
  context: CliContextRecord | null,
  activeWorkspaceId: string | undefined,
): string | undefined {
  const explicit = flagProject?.trim()
  if (explicit) return explicit
  const envProject = env.MS_PROJECT_ID?.trim()
  if (envProject) return envProject
  if (
    context &&
    (!activeWorkspaceId || context.workspaceId === activeWorkspaceId)
  ) {
    return context.projectId
  }
  return undefined
}

function requireWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: "Workspace ID is required via --workspace <id> or MS_WORKSPACE_ID.",
      httpStatus: 400,
      retryable: false,
    })
  }
  return workspaceId
}

function requireProjectId(projectId: string | undefined): string {
  if (!projectId) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        "Project ID is required via --project <id>, MS_PROJECT_ID, or 'medical project use <projectId>'.",
      httpStatus: 400,
      retryable: false,
    })
  }
  return projectId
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

function parseNiftiSegmentFlag(raw: string): NiftiMaskSegmentInput {
  const eqIndex = raw.indexOf("=")
  if (eqIndex <= 0 || eqIndex === raw.length - 1) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Flag "--segment" must use "<segmentId>=<label>[:<fileName>[:<labelValue>]]" syntax.',
      httpStatus: 400,
      retryable: false,
    })
  }
  const segmentId = raw.slice(0, eqIndex).trim()
  const rest = raw.slice(eqIndex + 1)
  const parts = rest.split(":")
  if (parts.length > 3) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Flag "--segment" has too many ":" parts; expected "<segmentId>=<label>[:<fileName>[:<labelValue>]]".',
      httpStatus: 400,
      retryable: false,
    })
  }
  const label = parts[0]?.trim() ?? ""
  const fileName = parts[1]?.trim() || undefined
  const rawLabelVal = parts[2]?.trim() || undefined
  if (!segmentId || !label) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: 'Flag "--segment" requires non-empty segmentId and label.',
      httpStatus: 400,
      retryable: false,
    })
  }
  let labelValue: number | undefined
  if (rawLabelVal !== undefined) {
    const parsed = Number(rawLabelVal)
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: 'Flag "--segment" labelValue must be a positive integer.',
        httpStatus: 400,
        retryable: false,
      })
    }
    labelValue = parsed
  }
  return {
    segmentId,
    label,
    ...(fileName !== undefined ? { fileName } : {}),
    ...(labelValue !== undefined ? { labelValue } : {}),
  }
}

function buildNiftiCliSource(
  rawPath: string | undefined,
  rawUpload: string | undefined,
  rawFile: string | undefined,
): NiftiImportSource {
  const pathVal = rawPath?.trim()
  const uploadVal = rawUpload?.trim()
  const fileName = rawFile?.trim() || undefined
  if ((pathVal && uploadVal) || (!pathVal && !uploadVal)) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message:
        'Specify exactly one of "--path <file-or-dir>" or "--upload <uploadId>".',
      httpStatus: 400,
      retryable: false,
    })
  }
  if (uploadVal) {
    return {
      kind: "upload",
      uploadId: uploadVal,
      ...(fileName ? { fileName } : {}),
    }
  }
  return {
    kind: "path",
    path: resolve(pathVal!),
    ...(fileName ? { fileName } : {}),
  }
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
    // Allow negative LPS coordinates (e.g. --points -89,-30,-8) without Node parseArgs treating them as short flags
    const normalizedArgv: string[] = []
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i]
      if (arg === "--points" && i + 1 < argv.length && /^-\d/.test(argv[i + 1])) {
        normalizedArgv.push(`--points=${argv[i + 1]}`)
        i += 1
      } else {
        normalizedArgv.push(arg)
      }
    }
    const parsed = parseArgs({
      args: normalizedArgv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        url: { type: "string" },
        token: { type: "string" },
        workspace: { type: "string" },
        project: { type: "string" },
        "context-file": { type: "string" },
        "protocol-version": { type: "string" },
        name: { type: "string" },
        "project-id": { type: "string" },
        kind: { type: "string" },
        limit: { type: "string" },
        cursor: { type: "string" },
        range: { type: "string" },
        out: { type: "string" },
        path: { type: "string" },
        upload: { type: "string" },
        "file-name": { type: "string" },
        file: { type: "string" },
        "reference-volume": { type: "string" },
        "intensity-unit": { type: "string" },
        volume: { type: "string" },
        segmentation: { type: "string" },
        segment: { type: "string", multiple: true },
        "segment-number": { type: "string" },
        z: { type: "string" },
        "z-range": { type: "string" },
        bbox2d: { type: "string" },
        roi: { type: "string" },
        encoding: { type: "string" },
        index: { type: "string" },
        "sample-xy": { type: "string" },
        input: { type: "string" },
        "idempotency-key": { type: "string" },
        "expected-latest-revision": { type: "string" },
        wait: { type: "boolean" },
        "verify-imports": { type: "boolean" },
        "after-seq": { type: "string" },
        "last-event-id": { type: "string" },
        "max-events": { type: "string" },
        "no-follow": { type: "boolean" },
        from: { type: "string" },
        draft: { type: "string" },
        "draft-id": { type: "string" },
        artifact: { type: "string" },
        status: { type: "string" },
        "expected-head": { type: "string" },
        op: { type: "string" },
        plane: { type: "string" },
        slice: { type: "string" },
        points: { type: "string" },
        "radius-mm": { type: "string" },
        "expected-frame-id": { type: "string" },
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
    const contextFilePath = resolveContextFilePath(values["context-file"], env)
    const cliContext = readCliContext(contextFilePath)
    const workspaceId = resolveWorkspace(values.workspace, env, cliContext)
    const projectId = resolveProject(
      values.project,
      env,
      cliContext,
      workspaceId,
    )
    const protocolVersion =
      values["protocol-version"]?.trim() ||
      env.MS_PROTOCOL_VERSION?.trim() ||
      undefined

    const client = createClient({
      baseUrl,
      token,
      workspaceId,
      projectId,
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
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

    if (cmd === "workspace") {
      const sub = positionals[1]
      if (sub !== "inspect") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown workspace subcommand "${sub ?? ""}". Expected "inspect".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const projectLimit =
        values.limit !== undefined ? parseIntArg(values.limit, "limit") : undefined
      const info = await client.workspaceInspect({
        workspaceId: wsId,
        projectLimit,
        projectCursor: values.cursor?.trim() || undefined,
      })
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            { ok: true, operationId: "workspace.inspect", data: info },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Workspace: ${info.workspaceId} (protocol=v${info.protocolVersion}, schema=v${info.schemaVersion})\n` +
            `Authorized projects (${info.totalProjectCount}): ${info.projects.map((p) => `${p.projectId} (${p.name})`).join(", ") || "(none)"}\n` +
            `Active jobs: ${info.activeJobs.length} | Available ops: ${info.availableOperationIds.join(", ")}\n`,
        )
      }
      return 0
    }

    if (cmd === "project") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)

      if (sub === "create") {
        const name = values.name?.trim()
        if (!name) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--name <name>" is required for "medical project create".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-proj-create-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const created = await client.projects.create({
          workspaceId: wsId,
          name,
          projectId: values["project-id"]?.trim() || undefined,
          idempotencyKey,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "project.create",
                replayed: created.replayed,
                data: {
                  schemaVersion: SCHEMA_VERSION,
                  workspaceId: created.workspaceId,
                  projectId: created.projectId,
                  project: created.project,
                },
                receipt: created.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Project: ${created.projectId} (${created.project.name}) workspace=${created.workspaceId}${created.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "list") {
        const limit =
          values.limit !== undefined ? parseIntArg(values.limit, "limit") : undefined
        const listed = await client.projects.list({
          workspaceId: wsId,
          limit,
          cursor: values.cursor?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "project.list", data: listed },
              null,
              2,
            )}\n`,
          )
        } else if (listed.items.length === 0) {
          io.stdout(`No authorized projects in workspace ${listed.workspaceId}.\n`)
        } else {
          for (const proj of listed.items) {
            io.stdout(
              `${proj.projectId}\t${proj.name}\tartifacts=${proj.artifactCount}${proj.entrySceneRef ? `\tscene=${proj.entrySceneRef.id}@${proj.entrySceneRef.revision}` : ""}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "use") {
        const targetProjectId = positionals[2]?.trim()
        if (!targetProjectId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Missing <projectId> for "medical project use <projectId>".',
            httpStatus: 400,
            retryable: false,
          })
        }
        // Verify project exists and caller is authorized BEFORE persisting local CLI context
        const inspected = await client.projects
          .open(targetProjectId, { workspaceId: wsId })
          .inspect({ limit: 1 })
        const updatedAt = new Date().toISOString()
        writeCliContext(contextFilePath, {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: inspected.workspaceId,
          projectId: inspected.projectId,
          updatedAt,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "project.use",
                data: {
                  schemaVersion: SCHEMA_VERSION,
                  workspaceId: inspected.workspaceId,
                  projectId: inspected.projectId,
                  project: inspected.project,
                  persisted: true,
                  updatedAt,
                },
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Selected project ${inspected.projectId} (${inspected.project.name}) in workspace ${inspected.workspaceId} (local CLI context only).\n`,
          )
        }
        return 0
      }

      if (sub === "inspect") {
        const targetProjectId = requireProjectId(
          positionals[2]?.trim() || projectId,
        )
        const kind = parseArtifactKindFlag(values.kind)
        const limit =
          values.limit !== undefined ? parseIntArg(values.limit, "limit") : undefined
        const inspected = await client.projects
          .open(targetProjectId, { workspaceId: wsId })
          .inspect({
            kind,
            limit,
            cursor: values.cursor?.trim() || undefined,
          })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "project.inspect", data: inspected },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Project: ${inspected.projectId} (${inspected.project.name}) workspace=${inspected.workspaceId}\n` +
              `Entry scene: ${inspected.entrySceneRef ? `${inspected.entrySceneRef.id}@${inspected.entrySceneRef.revision}` : "(none)"}\n` +
              `Artifacts (${inspected.totalArtifactCount}):\n`,
          )
          for (const entry of inspected.artifacts) {
            io.stdout(
              `  - ${entry.pinnedRef.id}@${entry.pinnedRef.revision} [${entry.artifact.kind}] "${entry.artifact.name}" sha256=${entry.latestContentSha256.slice(0, 12)}...\n`,
            )
          }
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown project subcommand "${sub ?? ""}". Expected "create", "list", "use", or "inspect".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "study") {
      const sub = positionals[1]
      if (sub !== "import") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown study subcommand "${sub ?? ""}". Expected "import".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const rawDir = values.path?.trim()
      if (!rawDir) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: 'Flag "--path <dir>" is required for "medical study import".',
          httpStatus: 400,
          retryable: false,
        })
      }
      const directoryPath = resolve(rawDir)
      const idempotencyKey =
        values["idempotency-key"]?.trim() ||
        `cli-study-import-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const name = values.name?.trim() || undefined

      const submitRes = await client.executeOperation(
        "study.import",
        {
          source: { kind: "directory", directoryPath },
          ...(name ? { name } : {}),
        },
        {
          workspaceId: wsId,
          projectId: projId,
          idempotencyKey,
        },
      )

      if (isAsyncOperationResponse(submitRes) && values.wait) {
        io.stderr(
          `[medical] waiting for study.import job ${submitRes.jobId}...\n`,
        )
        const finalJob = await client.waitForJob(submitRes.jobId, {
          workspaceId: wsId,
          timeoutMs: 120_000,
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
                replayed: submitRes.replayed ?? false,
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
        io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
      } else if (isAsyncOperationResponse(submitRes)) {
        io.stdout(
          `Accepted study.import job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
        )
      } else {
        io.stdout(`Completed study.import\n`)
      }
      return 0
    }

    if (cmd === "segmentation") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)

      if (sub === "import") {
        const volumeArg = values.volume?.trim()
        if (!volumeArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--volume <artifactId>@<revision>" is required for "medical segmentation import".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const volumeRef = parsePinnedArtifactRef(volumeArg)
        const rawPath = values.path?.trim()
        const rawUpload = values.upload?.trim()
        if ((rawPath ? 1 : 0) + (rawUpload ? 1 : 0) !== 1) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Specify exactly one of "--path <seg>" or "--upload <uploadSessionId>" for "medical segmentation import".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const source = rawPath
          ? { kind: "directory" as const, path: resolve(rawPath) }
          : {
              kind: "uploadSession" as const,
              uploadSessionId: rawUpload!,
              ...(values["file-name"]?.trim()
                ? { fileName: values["file-name"].trim() }
                : {}),
            }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-seg-import-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const name = values.name?.trim() || undefined

        const submitRes = await client.executeOperation(
          "segmentation.import",
          {
            volume: volumeRef,
            source,
            ...(name ? { name } : {}),
          },
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
          },
        )

        if (isAsyncOperationResponse(submitRes) && values.wait) {
          io.stderr(
            `[medical] waiting for segmentation.import job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 120_000,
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
                  replayed: submitRes.replayed ?? false,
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
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted segmentation.import job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed segmentation.import\n`)
        }
        return 0
      }

      if (sub === "inspect") {
        const segArg = values.segmentation?.trim() || positionals[2]?.trim()
        if (!segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segmentation <artifactId>@<revision>" is required for "medical segmentation inspect".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segRef = parsePinnedArtifactRef(segArg)
        const inspected = await client.projects
          .open(projId, { workspaceId: wsId })
          .segmentations.inspect(segRef.id, segRef.revision)

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "segmentation.inspect", data: inspected },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Segmentation: ${inspected.segmentation.id}@${inspected.segmentation.revision} "${inspected.name}"\n` +
              `Target CT: ${inspected.targetVolume.id}@${inspected.targetVolume.revision} | Approved head: ${inspected.approvedHead ? `${inspected.approvedHead.id}@${inspected.approvedHead.revision}` : "null (reference)"}\n` +
              `Segments (${inspected.segmentCount}):\n`,
          )
          for (const seg of inspected.segments) {
            io.stdout(
              `  - #${seg.segmentNumber} ${seg.segmentId} "${seg.label}": ${seg.voxelCount} voxels (${seg.volumeMl} mL) chunks=${seg.checkpointIndex.chunks.length}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "read-mask") {
        const segArg = values.segmentation?.trim() || positionals[2]?.trim()
        if (!segArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segmentation <artifactId>@<revision>" is required for "medical segmentation read-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segRef = parsePinnedArtifactRef(segArg)
        const rawSegmentFlags = values.segment ?? []
        if (rawSegmentFlags.length > 1) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--segment" may only be specified once for "medical segmentation read-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segmentId = rawSegmentFlags[0]?.trim() || undefined
        const segmentNumber =
          values["segment-number"] !== undefined
            ? parseIntArg(values["segment-number"], "segment-number")
            : undefined
        if (!segmentId && segmentNumber === undefined) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Specify "--segment <segmentId>" or "--segment-number <n>" for "medical segmentation read-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const parseTuple = (
          raw: string,
          expectedLen: number,
          flagName: string,
        ): number[] => {
          const parts = raw.split(",").map((p) => Number(p.trim()))
          if (
            parts.length !== expectedLen ||
            parts.some((n) => !Number.isInteger(n) || n < 0)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: `Flag "--${flagName}" must contain ${expectedLen} comma-separated non-negative integers.`,
              httpStatus: 400,
              retryable: false,
              details: { flag: flagName },
            })
          }
          return parts
        }

        const zSlice =
          values.z !== undefined ? parseIntArg(values.z, "z") : undefined
        const zRange = values["z-range"]?.trim()
          ? (parseTuple(values["z-range"].trim(), 2, "z-range") as [
              number,
              number,
            ])
          : undefined
        const bbox2d = values.bbox2d?.trim()
          ? (parseTuple(values.bbox2d.trim(), 4, "bbox2d") as [
              number,
              number,
              number,
              number,
            ])
          : undefined
        const roiIjk = values.roi?.trim()
          ? (parseTuple(values.roi.trim(), 6, "roi") as [
              number,
              number,
              number,
              number,
              number,
              number,
            ])
          : undefined
        const encodingRaw = values.encoding?.trim()
        if (
          encodingRaw &&
          encodingRaw !== "packed-lsb" &&
          encodingRaw !== "u8-base64"
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--encoding" must be "packed-lsb" or "u8-base64".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const maskRes = await client.projects
          .open(projId, { workspaceId: wsId })
          .segmentations.readMask(segRef.id, segRef.revision, {
            segmentId,
            segmentNumber,
            zSlice,
            zRange,
            bbox2d,
            roiIjk,
            encoding:
              (encodingRaw as "packed-lsb" | "u8-base64" | undefined) ??
              "packed-lsb",
          })

        const { rawBytes: _rawBytes, unpackSlice: _unpack, ...serializable } =
          maskRes

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "segmentation.readMask",
                data: serializable,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Mask: ${maskRes.segmentation.id}@${maskRes.segmentation.revision} ${maskRes.segmentId} (#${maskRes.segmentNumber} "${maskRes.segmentLabel}")\n` +
              `ROI: [${maskRes.roiIjk.join(", ")}] dims=[${maskRes.dimensionsXYZ.join("x")}] nonEmpty=${maskRes.nonEmptyVoxelCount} chunksDecoded=[${maskRes.decodedChunkIndices.join(",")}]\n` +
              `Bytes: ${maskRes.dataByteLength}B (${maskRes.encoding}, sha256=${maskRes.dataSha256.slice(0, 12)}...)\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown segmentation subcommand "${sub ?? ""}". Expected "import", "inspect", or "read-mask".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "nifti") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)

      if (sub === "inspect") {
        const source = buildNiftiCliSource(
          values.path,
          values.upload,
          values.file,
        )
        const refArg = values["reference-volume"]?.trim()
        const referenceVolume = refArg ? parsePinnedArtifactRef(refArg) : undefined
        const inspected = await client.projects
          .open(projId, { workspaceId: wsId })
          .inspectNiftiHeader({
            source,
            ...(referenceVolume ? { referenceVolume } : {}),
          })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "nifti.inspectHeader",
                data: inspected,
              },
              null,
              2,
            )}\n`,
          )
        } else if (inspected.valid && inspected.calibration) {
          const cal = inspected.calibration
          io.stdout(
            `NIfTI (${cal.formatVersion}${cal.compressed ? " .gz" : ""}): ${cal.sourceFileName} dims=${cal.dimensionsXYZ.join("x")} dtype=${cal.rawDatatype}->${cal.storedDtype} unit=${cal.spatialUnit}\n` +
              `Transform: ${cal.selectedTransform} (${cal.selectionRule}) qform=${cal.qformCode} sform=${cal.sformCode} deltaMm=${cal.transformMaxDeltaMm ?? "n/a"}\n`,
          )
        } else {
          io.stdout(
            `NIfTI Header Diagnostic (${inspected.sourceFileName}): ${JSON.stringify(inspected.diagnostic)}\n`,
          )
        }
        return 0
      }

      const finishAsyncNiftiJob = async (
        operationLabel: string,
        submitRes: Awaited<ReturnType<typeof client.executeOperation>>,
      ): Promise<number> => {
        if (isAsyncOperationResponse(submitRes) && values.wait) {
          io.stderr(
            `[medical] waiting for ${operationLabel} job ${submitRes.jobId}...\n`,
          )
          const finalJob = await client.waitForJob(submitRes.jobId, {
            workspaceId: wsId,
            timeoutMs: 120_000,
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
                  replayed: submitRes.replayed ?? false,
                  data: finalJob,
                },
                null,
                2,
              )}\n`,
            )
          } else {
            io.stdout(formatJobSummary(finalJob))
          }
          if (finalJob.status === "succeeded") return 0
          return exitCodeForErrorCode(
            finalJob.error?.code ??
              (finalJob.status === "cancelled" ? "CANCELLED" : "WORKER_FAILED"),
          )
        }
        if (jsonMode) {
          io.stdout(`${JSON.stringify(submitRes, null, 2)}\n`)
        } else if (isAsyncOperationResponse(submitRes)) {
          io.stdout(
            `Accepted ${operationLabel} job ${submitRes.jobId} status=${submitRes.status}${submitRes.replayed ? " [replayed]" : ""}\n`,
          )
        } else {
          io.stdout(`Completed ${operationLabel}\n`)
        }
        return 0
      }

      if (sub === "import-volume") {
        const source = buildNiftiCliSource(
          values.path,
          values.upload,
          values.file,
        )
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-nifti-vol-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const name = values.name?.trim() || undefined
        const intensityUnit = values["intensity-unit"]?.trim() || undefined

        const submitRes = await client.executeOperation(
          "nifti.importVolume",
          {
            source,
            ...(name ? { name } : {}),
            ...(intensityUnit ? { intensityUnit } : {}),
          },
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
          },
        )
        return finishAsyncNiftiJob("nifti.importVolume", submitRes)
      }

      if (sub === "import-mask") {
        const refArg = values["reference-volume"]?.trim()
        if (!refArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--reference-volume <artifactId>@<revision>" is required for "medical nifti import-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const referenceVolume = parsePinnedArtifactRef(refArg)
        const source = buildNiftiCliSource(
          values.path,
          values.upload,
          values.file,
        )
        const rawSegments = values.segment ?? []
        if (rawSegments.length === 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'At least one "--segment <id=label[:file[:val]]>" flag is required for "medical nifti import-mask".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const segments = rawSegments.map((s) => parseNiftiSegmentFlag(s))
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-nifti-mask-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const name = values.name?.trim() || undefined

        const submitRes = await client.executeOperation(
          "nifti.importMask",
          {
            referenceVolume,
            source,
            segments,
            ...(name ? { name } : {}),
          },
          {
            workspaceId: wsId,
            projectId: projId,
            idempotencyKey,
          },
        )
        return finishAsyncNiftiJob("nifti.importMask", submitRes)
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown nifti subcommand "${sub ?? ""}". Expected "inspect", "import-volume", or "import-mask".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "volume") {
      const sub = positionals[1]
      if (sub !== "slice") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown volume subcommand "${sub ?? ""}". Expected "slice".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const volumeArg = values.volume?.trim() || positionals[2]?.trim()
      if (!volumeArg) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message:
            'Flag "--volume <artifactId>@<revision>" is required for "medical volume slice".',
          httpStatus: 400,
          retryable: false,
        })
      }
      if (values.index === undefined) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: 'Flag "--index <z>" is required for "medical volume slice".',
          httpStatus: 400,
          retryable: false,
        })
      }
      const volumeRef = parsePinnedArtifactRef(volumeArg)
      const sliceIndex = parseIntArg(values.index, "index")

      let sampleCoords: [number, number] | undefined
      const sampleRaw = values["sample-xy"]?.trim()
      if (sampleRaw) {
        const parts = sampleRaw.split(",").map((p) => p.trim())
        if (parts.length !== 2) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--sample-xy" must use "<x>,<y>" integer syntax (e.g. 124,167).',
            httpStatus: 400,
            retryable: false,
          })
        }
        const sx = Number(parts[0])
        const sy = Number(parts[1])
        if (!Number.isInteger(sx) || sx < 0 || !Number.isInteger(sy) || sy < 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--sample-xy" coordinates must be non-negative integers.',
            httpStatus: 400,
            retryable: false,
          })
        }
        sampleCoords = [sx, sy]
      }

      const slice = await client.projects
        .open(projId, { workspaceId: wsId })
        .volumes.readAxialSlice(volumeRef.id, volumeRef.revision, sliceIndex)

      const sample = sampleCoords
        ? slice.samplePoint(sampleCoords[0], sampleCoords[1])
        : undefined

      const sliceSha256 = createHash("sha256")
        .update(slice.rawBytes)
        .digest("hex")

      let rawMin = Number.POSITIVE_INFINITY
      let rawMax = Number.NEGATIVE_INFINITY
      let huMin = Number.POSITIVE_INFINITY
      let huMax = Number.NEGATIVE_INFINITY
      for (let i = 0; i < slice.rawValues.length; i += 1) {
        const r = slice.rawValues[i]
        const h = slice.huFloat32[i]
        if (r < rawMin) rawMin = r
        if (r > rawMax) rawMax = r
        if (h < huMin) huMin = h
        if (h > huMax) huMax = h
      }

      const outFile = values.out?.trim()
      if (outFile) {
        const resolvedOut = resolve(outFile)
        mkdirSync(dirname(resolvedOut), { recursive: true })
        writeFileSync(resolvedOut, slice.rawBytes)
      }

      const dataPayload = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: wsId,
        projectId: projId,
        volumeRef: slice.volumeRef,
        computeAssetId: slice.computeAssetId,
        sliceIndex: slice.sliceIndex,
        width: slice.width,
        height: slice.height,
        dtype: slice.dtype,
        endianness: slice.endianness,
        byteOffset: slice.byteOffset,
        byteLength: slice.byteLength,
        httpStatus: slice.httpStatus,
        contentRange: slice.contentRange,
        sliceSha256,
        sliceOriginLPS: slice.sliceOriginLPS,
        rescaleSlope: slice.rescaleSlope,
        rescaleIntercept: slice.rescaleIntercept,
        sopInstanceUid: slice.sopInstanceUid,
        rawAssetId: slice.rawAssetId,
        rawRange: { min: rawMin, max: rawMax },
        huRange: { min: huMin, max: huMax },
        writtenToOutput: Boolean(outFile),
        ...(sample ? { sample } : {}),
      }

      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              operationId: "volume.slice",
              data: dataPayload,
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Volume: ${slice.volumeRef.id}@${slice.volumeRef.revision} z=${slice.sliceIndex} (${slice.width}x${slice.height} ${slice.dtype} ${slice.endianness})\n` +
            `Range: ${slice.contentRange ?? "-"} (${slice.byteLength}B, sha256=${sliceSha256.slice(0, 12)}...)\n` +
            `Origin LPS (mm): [${slice.sliceOriginLPS.join(", ")}] | slope=${slice.rescaleSlope} intercept=${slice.rescaleIntercept}\n` +
            (sample
              ? `Sample [${sample.voxelXYZ.join(",")}]: raw=${sample.rawValue} HU=${sample.hu} LPS=[${sample.worldLPS.join(", ")}]\n`
              : ""),
        )
      }
      return 0
    }

    if (cmd === "artifacts") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)

      if (sub === "list") {
        const kind = parseArtifactKindFlag(values.kind)
        const limit =
          values.limit !== undefined ? parseIntArg(values.limit, "limit") : undefined
        const listed = await client.artifacts.list({
          workspaceId: wsId,
          projectId,
          kind,
          limit,
          cursor: values.cursor?.trim() || undefined,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "artifacts.list", data: listed },
              null,
              2,
            )}\n`,
          )
        } else if (listed.items.length === 0) {
          io.stdout(`No artifacts found in workspace ${listed.workspaceId}.\n`)
        } else {
          for (const art of listed.items) {
            io.stdout(
              `${art.id}@${art.latestRevision}\t[${art.kind}]\t${art.projectId}\t"${art.name}"\n`,
            )
          }
        }
        return 0
      }

      if (sub === "get") {
        const refArg = positionals[2]?.trim()
        if (!refArg) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Missing <artifactId>@<revision> for "medical artifacts get <artifactId>@<revision>".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const ref = parsePinnedArtifactRef(refArg)
        const detail = await client.artifacts.getRevision(ref.id, ref.revision, {
          workspaceId: wsId,
          projectId,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "artifacts.getRevision", data: detail },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Artifact: ${detail.artifactRef.id}@${detail.artifactRef.revision} [${detail.artifact.kind}] "${detail.artifact.name}"\n` +
              `Scope: workspace=${detail.workspaceId} project=${detail.projectId}\n` +
              `Content SHA-256: ${detail.revision.contentSha256}\n` +
              `Assets: ${detail.assets.map((a) => `${a.assetId} (${a.byteLength}B, sha256=${a.sha256.slice(0, 12)}...)`).join(", ") || "(none)"}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown artifacts subcommand "${sub ?? ""}". Expected "list" or "get".`,
        httpStatus: 400,
        retryable: false,
      })
    }

    if (cmd === "assets") {
      const sub = positionals[1]
      if (sub !== "read") {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: `Unknown assets subcommand "${sub ?? ""}". Expected "read".`,
          httpStatus: 400,
          retryable: false,
        })
      }
      const wsId = requireWorkspaceId(workspaceId)
      const assetId = positionals[2]?.trim()
      if (!assetId) {
        throw new MedicalSpatialApiError({
          code: "INVALID_ARGUMENT",
          message: 'Missing <assetId> for "medical assets read <assetId>".',
          httpStatus: 400,
          retryable: false,
        })
      }

      const result = await client.assets.read(assetId, {
        workspaceId: wsId,
        projectId,
        range: values.range?.trim() || undefined,
      })
      const sliceSha256 = createHash("sha256").update(result.bytes).digest("hex")
      const outFile = values.out?.trim()
      if (outFile) {
        const resolvedOut = resolve(outFile)
        mkdirSync(dirname(resolvedOut), { recursive: true })
        writeFileSync(resolvedOut, result.bytes)
      }

      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              operationId: "asset.read",
              data: {
                schemaVersion: SCHEMA_VERSION,
                workspaceId: result.workspaceId,
                projectId: result.projectId,
                assetId: result.assetId,
                status: result.status,
                mediaType: result.mediaType,
                byteLength: result.byteLength,
                sha256: result.sha256,
                sliceSha256,
                cacheStatus: result.cacheStatus,
                contentRange: result.contentRange,
                acceptRanges: result.acceptRanges,
                writtenToOutput: Boolean(outFile),
                ...(!outFile
                  ? { dataBase64: Buffer.from(result.bytes).toString("base64") }
                  : {}),
              },
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.stdout(
          `Asset: ${result.assetId} status=${result.status} bytes=${result.byteLength} cache=${result.cacheStatus ?? "-"} sha256=${result.sha256 ?? "-"} sliceSha256=${sliceSha256}${result.contentRange ? ` range=${result.contentRange}` : ""}\n`,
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
      const wsId = requireWorkspaceId(workspaceId)
      const inputPayload = parseJsonInputArg(values.input)
      const expectedLatestRevision =
        values["expected-latest-revision"] !== undefined
          ? parseIntArg(
              values["expected-latest-revision"],
              "expected-latest-revision",
            )
          : undefined

      const result = await client.executeOperation(opId, inputPayload, {
        workspaceId: wsId,
        projectId,
        idempotencyKey: values["idempotency-key"],
        expectedLatestRevision,
      })

      if (isAsyncOperationResponse(result) && values.wait) {
        io.stderr(
          `[medical] waiting for job ${result.jobId} (${result.operationId})...\n`,
        )
        const finalJob = await client.waitForJob(result.jobId, {
          workspaceId: wsId,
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
      const wsId = requireWorkspaceId(workspaceId)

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

      io.stderr(`[medical] subscribing to SSE events for workspace=${wsId}\n`)
      for await (const item of client.subscribeEvents({
        workspaceId: wsId,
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

    if (cmd === "draft") {
      const sub = positionals[1]
      const wsId = requireWorkspaceId(workspaceId)
      const projId = requireProjectId(projectId)
      const projectClient = client.projects.open(projId, { workspaceId: wsId })

      if (sub === "create") {
        const fromRaw = values.from?.trim()
        if (!fromRaw) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--from <segId>@<rev>" is required for "medical draft create".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const base = parsePinnedArtifactRef(fromRaw)
        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-create-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const created = await projectClient.drafts.create({
          base,
          draftId: values["draft-id"]?.trim() || undefined,
          idempotencyKey,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "draft.create",
                replayed: created.replayed,
                data: {
                  schemaVersion: created.schemaVersion,
                  workspaceId: created.workspaceId,
                  projectId: created.projectId,
                  draft: created.draft,
                  base: created.base,
                  baseApproved: created.baseApproved,
                  head: created.head,
                  authorId: created.authorId,
                },
                receipt: created.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Draft: ${created.draft.draftId} base=${created.base.id}@${created.base.revision} head=${created.head.id}@${created.head.revision} approved=${created.baseApproved ? `${created.baseApproved.id}@${created.baseApproved.revision}` : "null"} author=${created.authorId}${created.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      if (sub === "inspect") {
        const draftId = values.draft?.trim() || positionals[2]?.trim()
        if (!draftId) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flag "--draft <draftId>" is required for "medical draft inspect".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const inspected = await projectClient.drafts.inspect(draftId)
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "draft.inspect", data: inspected },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Draft: ${inspected.draft.draftId} status=${inspected.draft.status} author=${inspected.draft.authorId}\n` +
              `Base: ${inspected.draft.base.id}@${inspected.draft.base.revision} | Head: ${inspected.draft.head.id}@${inspected.draft.head.revision} | ApprovedHead: ${inspected.approvedHead ? `${inspected.approvedHead.id}@${inspected.approvedHead.revision}` : "null"}\n` +
              `Edits: ${inspected.totals.editCount} (+${inspected.totals.addedVoxels} / -${inspected.totals.removedVoxels}, net ${inspected.totals.netDeltaVoxels}) | Receipts: ${inspected.receipts.length}\n`,
          )
        }
        return 0
      }

      if (sub === "list") {
        let status: DraftStatus | undefined
        if (values.status !== undefined) {
          const parsedStatus = DraftStatusSchema.safeParse(values.status.trim())
          if (!parsedStatus.success) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message: 'Flag "--status" must be "open", "submitted", or "closed".',
              httpStatus: 400,
              retryable: false,
            })
          }
          status = parsedStatus.data
        }
        const listed = await projectClient.drafts.list({
          artifactId: values.artifact?.trim() || undefined,
          status,
        })
        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              { ok: true, operationId: "draft.list", data: listed },
              null,
              2,
            )}\n`,
          )
        } else if (listed.items.length === 0) {
          io.stdout(`No drafts found in project ${listed.projectId}.\n`)
        } else {
          for (const d of listed.items) {
            io.stdout(
              `${d.draftId}\t${d.status}\tbase=${d.base.id}@${d.base.revision}\thead=${d.head.id}@${d.head.revision}\tauthor=${d.authorId}\n`,
            )
          }
        }
        return 0
      }

      if (sub === "stroke") {
        const draftId = values.draft?.trim()
        const expectedHeadRaw = values["expected-head"]?.trim()
        const segmentRaw = values.segment?.[0]?.trim()
        const opRaw = values.op?.trim()
        const planeRaw = values.plane?.trim()
        const sliceRaw = values.slice?.trim()
        const pointsRaw = values.points?.trim()
        const radiusRaw = values["radius-mm"]?.trim()

        if (
          !draftId ||
          !expectedHeadRaw ||
          !segmentRaw ||
          !opRaw ||
          !planeRaw ||
          sliceRaw === undefined ||
          !pointsRaw ||
          !radiusRaw
        ) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message:
              'Flags "--draft", "--expected-head", "--segment", "--op", "--plane", "--slice", "--points", and "--radius-mm" are required for "medical draft stroke".',
            httpStatus: 400,
            retryable: false,
          })
        }

        const expectedHead = parsePinnedArtifactRef(expectedHeadRaw)
        const parsedOp = StrokeOperationSchema.safeParse(opRaw)
        if (!parsedOp.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--op" must be "paint" or "erase".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const parsedPlane = AnnotationPlaneSchema.safeParse(planeRaw)
        if (!parsedPlane.success) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--plane" must be "axial", "coronal", or "sagittal".',
            httpStatus: 400,
            retryable: false,
          })
        }
        const sliceIndex = parseIntArg(sliceRaw, "slice")
        const radiusMm = Number(radiusRaw)
        if (!Number.isFinite(radiusMm) || radiusMm <= 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--radius-mm" must be a positive finite number in millimeters.',
            httpStatus: 400,
            retryable: false,
          })
        }

        const pointsLPS: Vec3[] = pointsRaw
          .split(";")
          .map((item) => item.trim())
          .filter(Boolean)
          .map((triple) => {
            const parts = triple.split(",").map((s) => Number(s.trim()))
            if (parts.length !== 3 || !parts.every((n) => Number.isFinite(n))) {
              throw new MedicalSpatialApiError({
                code: "INVALID_ARGUMENT",
                message:
                  'Flag "--points" must be semicolon-separated "x,y,z" LPS mm coordinates.',
                httpStatus: 400,
                retryable: false,
              })
            }
            return [parts[0], parts[1], parts[2]] as Vec3
          })
        if (pointsLPS.length === 0) {
          throw new MedicalSpatialApiError({
            code: "INVALID_ARGUMENT",
            message: 'Flag "--points" must include at least one "x,y,z" coordinate.',
            httpStatus: 400,
            retryable: false,
          })
        }

        let roiIjk: [number, number, number, number, number, number] | undefined
        if (values.roi?.trim()) {
          const roiParts = values.roi
            .trim()
            .split(",")
            .map((s) => Number(s.trim()))
          if (
            roiParts.length !== 6 ||
            !roiParts.every((n) => Number.isInteger(n) && n >= 0)
          ) {
            throw new MedicalSpatialApiError({
              code: "INVALID_ARGUMENT",
              message:
                'Flag "--roi" must be 6 non-negative integers "x0,x1,y0,y1,z0,z1".',
              httpStatus: 400,
              retryable: false,
            })
          }
          roiIjk = [
            roiParts[0],
            roiParts[1],
            roiParts[2],
            roiParts[3],
            roiParts[4],
            roiParts[5],
          ]
        }

        const idempotencyKey =
          values["idempotency-key"]?.trim() ||
          `cli-draft-stroke-${randomUUID().replaceAll("-", "").slice(0, 16)}`

        const result = await projectClient.drafts.applyStroke({
          draftId,
          expectedHead,
          segmentId: segmentRaw,
          operation: parsedOp.data as StrokeOperation,
          plane: parsedPlane.data as AnnotationPlane,
          sliceIndex,
          pointsLPS,
          radiusMm,
          ...(roiIjk ? { roiIjk } : {}),
          ...(values["expected-frame-id"]?.trim()
            ? { expectedFrameId: values["expected-frame-id"].trim() }
            : {}),
          idempotencyKey,
        })

        if (jsonMode) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                operationId: "annotation.applyStroke",
                replayed: result.replayed,
                data: {
                  schemaVersion: result.schemaVersion,
                  workspaceId: result.workspaceId,
                  projectId: result.projectId,
                  draftId: result.draftId,
                  commandId: result.commandId,
                  authorId: result.authorId,
                  changed: result.changed,
                  noChange: result.noChange,
                  previousHead: result.previousHead,
                  head: result.head,
                  approvedHead: result.approvedHead,
                  segmentId: result.segmentId,
                  addedVoxels: result.addedVoxels,
                  removedVoxels: result.removedVoxels,
                  netDeltaVoxels: result.netDeltaVoxels,
                  voxelCountBefore: result.voxelCountBefore,
                  voxelCountAfter: result.voxelCountAfter,
                  patch: result.patch,
                  contentDigestSha256: result.contentDigestSha256,
                  segmentationLogicalDigestSha256:
                    result.segmentationLogicalDigestSha256,
                  sources: result.sources,
                  recomputedSlices: result.recomputedSlices,
                },
                receipt: result.receipt,
              },
              null,
              2,
            )}\n`,
          )
        } else {
          io.stdout(
            `Stroke ${result.commandId} draft=${result.draftId} seg=${result.segmentId} head=${result.head.id}@${result.head.revision} changed=${result.changed} (+${result.addedVoxels}/-${result.removedVoxels}) encoding=${result.patch.encoding}${result.replayed ? " [replayed]" : ""}\n`,
          )
        }
        return 0
      }

      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: `Unknown draft subcommand "${sub ?? ""}". Expected "create", "inspect", "list", or "stroke".`,
        httpStatus: 400,
        retryable: false,
      })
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
