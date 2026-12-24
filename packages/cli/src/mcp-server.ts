import { randomUUID } from "node:crypto"
import {
  AGENT_EXCLUDED_OPERATION_SET,
  containsLocalFilesystemPath,
  projectOperationDescriptorToTool,
  sanitizePublicMessage,
  type OperationDescriptor,
  type OperationSummary,
  type OperationToolBinding,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  isAsyncOperationResponse,
  type MedicalSpatialClient,
} from "@medical-spatial/sdk"

export const MCP_SERVER_NAME = "medical-spatial-mcp"
export const MCP_SERVER_VERSION = "0.1.0"
export const DEFAULT_MCP_PROTOCOL_VERSION = "2024-11-05"
export const DEFAULT_MAX_MCP_FRAME_BYTES = 4 * 1024 * 1024
export const DEFAULT_MCP_CATALOG_TTL_MS = 60_000

/**
 * Human-only medical adjudication & workspace admin operations strictly
 * excluded from MCP exposure regardless of token scope (shared single source
 * of truth from `@medical-spatial/contracts`).
 */
export const MCP_EXCLUDED_OPERATIONS: ReadonlySet<string> =
  AGENT_EXCLUDED_OPERATION_SET

/**
 * Progressive schema projection bindings for high-frequency Core operations.
 * Derived directly from Core's `OperationDescriptor.inputJsonSchema` via
 * `projectOperationDescriptorToTool` so schemas stay compact and zero-drift.
 */
const MCP_PROGRESSIVE_BINDINGS: Readonly<Record<string, OperationToolBinding>> =
  {
    "workspace.inspect": {
      pickFields: ["includeJobs", "projectLimit", "projectCursor"],
    },
    "project.inspect": {
      pickFields: ["kind", "limit", "cursor"],
    },
    "project.create": {
      pickFields: ["name", "projectId"],
    },
    "probe.syncRead": {
      pickFields: ["echo", "includeProjects"],
    },
    "image.slice": {
      hostBoundFields: ["runId"],
      pickFields: ["volume", "plane", "sliceIndex", "windowWidth", "windowLevel"],
      overrides: {
        sliceIndex: { minimum: 0 },
      },
      units: {
        sliceIndex: "0-based voxel index",
        windowWidth: "HU",
        windowLevel: "HU",
      },
    },
    "image.sample": {
      hostBoundFields: ["runId"],
      pickFields: ["volume", "pointsLPS", "voxels", "roiIjk"],
      units: {
        pointsLPS: "mm (patient LPS)",
        voxels: "0-based voxel index",
      },
    },
    "image.crop": {
      hostBoundFields: ["runId"],
      pickFields: ["volume", "plane", "sliceIndex", "centerLPS", "anchorLPS", "sizePx"],
      units: {
        sliceIndex: "0-based voxel index",
        centerLPS: "mm (patient LPS)",
        anchorLPS: "mm (patient LPS)",
        sizePx: "px",
      },
    },
    "image.montage": {
      hostBoundFields: ["runId"],
      pickFields: ["volume", "segmentation", "plane", "sliceIndices", "startSlice", "count"],
      units: { sliceIndices: "0-based voxel index" },
    },
    "observation.bundle": {
      hostBoundFields: ["runId"],
      pickFields: ["volume", "segmentation", "mode", "commentId", "items"],
      overrides: {
        items: {
          type: "array",
          items: { type: "object" },
          description: "Ordered observation item specs.",
        },
      },
    },
    "segmentation.inspect": {
      pickFields: ["segmentation"],
    },
    "history.diff": {
      pickFields: ["from", "to", "segmentIds"],
    },
    "comment.listDeliveries": {
      pickFields: ["commentId", "deliveryStatus", "targetSessionId", "claimedBySessionId", "intent"],
    },
    "comment.claimDelivery": {
      pickFields: ["deliveryId", "sessionId"],
    },
    "comment.inspect": {
      pickFields: ["commentId", "includeReplies", "includeGrants"],
    },
    "comment.reply": {
      hostBoundFields: ["replyId"],
      pickFields: [
        "commentId",
        "deliveryId",
        "commentGrantId",
        "sessionId",
        "message",
        "observationIds",
        "evidenceRefs",
        "candidate",
        "reviewId",
        "noChangeNeeded",
      ],
      overrides: {
        evidenceRefs: {
          type: "array",
          items: { type: "object" },
          description: "Optional structured evidence refs.",
        },
      },
    },
    "annotation.createPoint": {
      hostBoundFields: ["schemaVersion"],
      pickFields: ["label", "pointLPS", "frameId", "referenceArtifact", "segmentId", "description"],
      units: { pointLPS: "mm (patient LPS)" },
      actionKind: "write",
    },
    "spatial.distance": {
      hostBoundFields: ["schemaVersion"],
      pickFields: ["definition", "pointA", "pointB", "meshA", "meshB", "approximationMode", "name"],
      units: {
        pointLPS: "mm (patient LPS)",
        distanceMm: "mm (patient LPS)",
      },
      actionKind: "compute",
    },
    "spatial.inspectDistance": {
      hostBoundFields: ["schemaVersion"],
      pickFields: ["measurement"],
      units: { distanceMm: "mm (patient LPS)" },
    },
    "draft.create": {
      pickFields: ["base", "draftId", "commentGrantId"],
    },
    "draft.inspect": {
      pickFields: ["draftId"],
    },
    "draft.submitReview": {
      pickFields: ["draftId", "expectedCandidate", "validationId", "verificationId", "commentGrantId", "note"],
    },
    "run.create": {
      pickFields: ["title", "inputRevisions", "commentId", "deliveryId", "commentGrantId"],
    },
    "run.inspect": {
      pickFields: ["runId", "includeEvents", "limit"],
    },
    "run.complete": {
      pickFields: ["runId", "status", "reason"],
    },
  }

export interface McpToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export interface JsonRpcRequest {
  readonly jsonrpc?: unknown
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: unknown
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
    readonly data?: Record<string, unknown>
  }
}

export interface MedicalMcpHandlerOptions {
  readonly client: MedicalSpatialClient
  readonly workspaceId?: string
  readonly projectId?: string
  readonly catalogCacheTtlMs?: number
}

export interface MedicalMcpHandler {
  handleMessage(raw: string | JsonRpcRequest): Promise<JsonRpcResponse | null>
  invalidateCatalogCache(): void
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isValidJsonRpcId(value: unknown): value is string | number | null {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  )
}

function isWorkspaceLevelOperation(name: string): boolean {
  return (
    name.startsWith("workspace.") ||
    name === "project.create" ||
    name === "project.list"
  )
}

function formatToolDescription(
  description: string,
  units?: Readonly<Record<string, string>>,
): string {
  const entries = units ? Object.entries(units) : []
  if (entries.length === 0) return description
  const suffix = ` [units: ${entries.map(([k, v]) => `${k}=${v}`).join(", ")}]`
  return `${description}${suffix}`
}

function sanitizeErrorDetails(
  value: unknown,
  depth = 0,
): unknown {
  if (depth > 8 || value === null || value === undefined) return value
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
      ? "[REDACTED_LOCAL_PATH]"
      : value
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeErrorDetails(item, depth + 1))
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeErrorDetails(v, depth + 1)
    }
    return out
  }
  return value
}

function attachUnpinnedProjectIdToSchema(
  schema: Record<string, unknown>,
  opName: string,
  pinnedProjectId: string | undefined,
): Record<string, unknown> {
  if (pinnedProjectId || isWorkspaceLevelOperation(opName)) {
    return schema
  }
  const existingProps = isPlainObject(schema.properties) ? schema.properties : {}
  if ("projectId" in existingProps) {
    return schema
  }
  return {
    ...schema,
    properties: {
      ...existingProps,
      projectId: {
        type: "string",
        description: "Target project ID within the authorized workspace.",
      },
    },
  }
}

class McpInvalidParamsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "McpInvalidParamsError"
  }
}

export function createMedicalMcpHandler(
  options: MedicalMcpHandlerOptions,
): MedicalMcpHandler {
  const ttlMs = options.catalogCacheTtlMs ?? DEFAULT_MCP_CATALOG_TTL_MS
  let cachedSummaries: OperationSummary[] | null = null
  let cachedSummaryMap: Map<string, OperationSummary> | null = null
  let cachedProjectedDescriptors: Map<string, OperationDescriptor> | null = null
  let cachedAtMs = 0

  const invalidateCatalogCache = () => {
    cachedSummaries = null
    cachedSummaryMap = null
    cachedProjectedDescriptors = null
    cachedAtMs = 0
  }

  async function loadAuthorizedCatalog(): Promise<{
    summaries: OperationSummary[]
    summaryMap: Map<string, OperationSummary>
    projectedDescriptors: Map<string, OperationDescriptor>
  }> {
    const now = Date.now()
    if (
      cachedSummaries &&
      cachedSummaryMap &&
      cachedProjectedDescriptors &&
      now - cachedAtMs < ttlMs
    ) {
      return {
        summaries: cachedSummaries,
        summaryMap: cachedSummaryMap,
        projectedDescriptors: cachedProjectedDescriptors,
      }
    }

    const rawSummaries = await options.client.listOperationsSummary({
      authorizedOnly: true,
      workspaceId: options.workspaceId,
    })
    const summaries = rawSummaries.filter(
      (op) => !MCP_EXCLUDED_OPERATIONS.has(op.id),
    )
    const summaryMap = new Map<string, OperationSummary>()
    for (const op of summaries) {
      summaryMap.set(op.id, op)
    }

    const starterIds = summaries
      .map((op) => op.id)
      .filter((id) => id in MCP_PROGRESSIVE_BINDINGS)

    const projectedDescriptors = new Map<string, OperationDescriptor>()
    if (starterIds.length > 0) {
      const descriptors = await options.client.listOperations({
        authorizedOnly: true,
        workspaceId: options.workspaceId,
        ids: starterIds,
      })
      for (const desc of descriptors) {
        if (!MCP_EXCLUDED_OPERATIONS.has(desc.id)) {
          projectedDescriptors.set(desc.id, desc)
        }
      }
    }

    cachedSummaries = summaries
    cachedSummaryMap = summaryMap
    cachedProjectedDescriptors = projectedDescriptors
    cachedAtMs = now
    return { summaries, summaryMap, projectedDescriptors }
  }

  async function buildToolList(): Promise<McpToolDefinition[]> {
    const { summaries, projectedDescriptors } = await loadAuthorizedCatalog()
    const tools: McpToolDefinition[] = [
      {
        name: "operations.describe",
        description:
          "Inspect the compact projected input JSON Schema for any authorized Medical Spatial Core operation.",
        inputSchema: {
          type: "object",
          properties: {
            operationId: {
              type: "string",
              description: "Authorized Core operation ID to inspect.",
            },
          },
          required: ["operationId"],
          additionalProperties: false,
        },
      },
    ]

    for (const op of summaries) {
      const desc = projectedDescriptors.get(op.id)
      if (desc) {
        const projected = projectOperationDescriptorToTool(
          desc,
          MCP_PROGRESSIVE_BINDINGS[op.id] ?? {},
        )
        tools.push({
          name: projected.name,
          description: formatToolDescription(
            projected.description,
            projected.units,
          ),
          inputSchema: attachUnpinnedProjectIdToSchema(
            projected.parameters as unknown as Record<string, unknown>,
            op.id,
            options.projectId,
          ),
        })
      } else {
        tools.push({
          name: op.id,
          description: `${op.description} [${op.mode}/${op.effect}] (call operations.describe for full input schema)`,
          inputSchema: attachUnpinnedProjectIdToSchema(
            {
              type: "object",
              properties: {},
              additionalProperties: true,
            },
            op.id,
            options.projectId,
          ),
        })
      }
    }

    return tools
  }

  const mcpJsonResult = (payload: unknown, isError = false) => ({
    isError,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  })

  async function handleToolCall(
    name: string,
    rawArgs: Record<string, unknown>,
  ): Promise<{
    content: Array<{ type: "text"; text: string }>
    isError: boolean
  }> {
    if (MCP_EXCLUDED_OPERATIONS.has(name)) {
      return mcpJsonResult(
        {
          ok: false,
          error: {
            code: "PERMISSION_DENIED",
            reason: "HUMAN_REVIEWER_REQUIRED",
            message: `Operation "${name}" is human-only or administrative and is strictly excluded from MCP access.`,
          },
        },
        true,
      )
    }

    const { summaryMap } = await loadAuthorizedCatalog()

    if (name === "operations.describe") {
      const opId =
        typeof rawArgs.operationId === "string"
          ? rawArgs.operationId.trim()
          : ""
      if (!opId || MCP_EXCLUDED_OPERATIONS.has(opId) || !summaryMap.has(opId)) {
        return mcpJsonResult(
          {
            ok: false,
            error: {
              code: "PERMISSION_DENIED",
              message: `Operation "${sanitizePublicMessage(opId, "unknown")}" is not available to this MCP principal.`,
            },
          },
          true,
        )
      }
      const desc = await options.client.describeOperation(opId)
      const projected = projectOperationDescriptorToTool(
        desc,
        MCP_PROGRESSIVE_BINDINGS[opId] ?? {},
      )
      return mcpJsonResult({
        ok: true,
        operationId: "operations.describe",
        data: {
          ...projected,
          parameters: attachUnpinnedProjectIdToSchema(
            projected.parameters as unknown as Record<string, unknown>,
            opId,
            options.projectId,
          ),
        },
      })
    }

    const opSummary = summaryMap.get(name)
    if (!opSummary) {
      return mcpJsonResult(
        {
          ok: false,
          error: {
            code: "PERMISSION_DENIED",
            message: `Operation "${sanitizePublicMessage(name, "unknown")}" is not authorized or not registered.`,
          },
        },
        true,
      )
    }

    // Enforce hostBoundFields declared in progressive binding
    const hostBoundFields = MCP_PROGRESSIVE_BINDINGS[name]?.hostBoundFields ?? []
    for (const field of hostBoundFields) {
      if (rawArgs[field] !== undefined) {
        throw new McpInvalidParamsError(
          `Field "${field}" on "${name}" is host-bound and cannot be supplied by caller.`,
        )
      }
    }

    const isWorkspaceLevelOp = isWorkspaceLevelOperation(name)

    // Enforce pinned workspaceId & projectId (never allow caller to break out of pinned scope)
    if (
      options.workspaceId &&
      rawArgs.workspaceId !== undefined &&
      rawArgs.workspaceId !== options.workspaceId
    ) {
      throw new McpInvalidParamsError(
        'Argument "workspaceId" cannot override the MCP server pinned workspaceId.',
      )
    }
    if (
      !isWorkspaceLevelOp &&
      options.projectId &&
      rawArgs.projectId !== undefined &&
      rawArgs.projectId !== options.projectId
    ) {
      throw new McpInvalidParamsError(
        'Argument "projectId" cannot override the MCP server pinned projectId.',
      )
    }

    const inputPayload: Record<string, unknown> = { ...rawArgs }
    const callWorkspaceId =
      options.workspaceId ??
      (typeof inputPayload.workspaceId === "string" &&
      inputPayload.workspaceId.trim().length > 0
        ? inputPayload.workspaceId.trim()
        : undefined)
    const callProjectId = isWorkspaceLevelOp
      ? undefined
      : options.projectId ??
        (typeof inputPayload.projectId === "string" &&
        inputPayload.projectId.trim().length > 0
          ? inputPayload.projectId.trim()
          : undefined)

    const explicitIdempotencyKey =
      typeof inputPayload.idempotencyKey === "string" &&
      inputPayload.idempotencyKey.trim().length > 0
        ? inputPayload.idempotencyKey.trim()
        : undefined
    const shouldWait = inputPayload._wait !== false
    delete inputPayload.workspaceId
    if (!isWorkspaceLevelOp) {
      delete inputPayload.projectId
    }
    delete inputPayload.idempotencyKey
    delete inputPayload._wait

    const idempotencyKey =
      explicitIdempotencyKey ??
      (opSummary.idempotencyRequired
        ? `mcp-${name.replaceAll(".", "-")}-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        : undefined)

    try {
      const res = await options.client.executeOperation(name, inputPayload, {
        workspaceId: callWorkspaceId,
        projectId: callProjectId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      })

      if (isAsyncOperationResponse(res) && shouldWait) {
        const finalJob = await options.client.waitForJob(res.jobId, {
          workspaceId: callWorkspaceId,
          timeoutMs: 180_000,
        })
        const safeJobError = finalJob.error
          ? {
              ...finalJob.error,
              message: sanitizePublicMessage(
                finalJob.error.message,
                `Job failed (${finalJob.error.code}).`,
              ),
              ...(finalJob.error.details
                ? {
                    details: sanitizeErrorDetails(finalJob.error.details) as Record<
                      string,
                      unknown
                    >,
                  }
                : {}),
            }
          : undefined
        return mcpJsonResult(
          {
            ok: finalJob.status === "succeeded",
            operationId: finalJob.operationId,
            jobId: finalJob.jobId,
            status: finalJob.status,
            data: finalJob.result ?? finalJob,
            ...(safeJobError ? { error: safeJobError } : {}),
          },
          finalJob.status !== "succeeded",
        )
      }

      return mcpJsonResult(res)
    } catch (err) {
      const apiErr = err instanceof MedicalSpatialApiError ? err : null
      if (
        apiErr &&
        (apiErr.httpStatus === 401 ||
          apiErr.httpStatus === 403 ||
          apiErr.code === "UNAUTHORIZED" ||
          apiErr.code === "PERMISSION_DENIED")
      ) {
        invalidateCatalogCache()
      }
      const code = apiErr?.code ?? "INTERNAL_ERROR"
      const message = sanitizePublicMessage(
        err instanceof Error ? err.message : "Operation execution failed.",
        `MCP operation failed (${code}).`,
      )
      const sanitizedDetails = apiErr?.details
        ? (sanitizeErrorDetails(apiErr.details) as Record<string, unknown>)
        : undefined
      return mcpJsonResult(
        {
          ok: false,
          operationId: name,
          error: {
            code,
            message,
            ...(sanitizedDetails ? { details: sanitizedDetails } : {}),
            retryable: apiErr?.retryable ?? false,
          },
        },
        true,
      )
    }
  }

  return {
    invalidateCatalogCache,
    async handleMessage(
      raw: string | JsonRpcRequest,
    ): Promise<JsonRpcResponse | null> {
      let parsed: unknown
      if (typeof raw === "string") {
        try {
          parsed = JSON.parse(raw) as unknown
        } catch {
          return {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32700,
              message: "Parse error: invalid JSON.",
            },
          }
        }
      } else {
        parsed = raw
      }

      // Strictly enforce JSON-RPC 2.0 single-object request framing (reject arrays/batches/primitives/non-2.0)
      if (!isPlainObject(parsed)) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: "Invalid Request: expected a JSON-RPC 2.0 request object.",
          },
        }
      }

      const rawId = parsed.id
      const hasId = Object.prototype.hasOwnProperty.call(parsed, "id") && rawId !== undefined
      if (hasId && !isValidJsonRpcId(rawId)) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: 'Invalid Request: "id" must be a string, finite number, or null.',
          },
        }
      }
      const id: string | number | null = hasId ? (rawId as string | number | null) : null

      if (
        parsed.jsonrpc !== "2.0" ||
        typeof parsed.method !== "string" ||
        parsed.method.trim().length === 0
      ) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32600,
            message:
              'Invalid Request: "jsonrpc" must be "2.0" and "method" must be a non-empty string.',
          },
        }
      }

      const method = parsed.method
      const isNotification = !hasId
      if (
        parsed.params !== undefined &&
        !isPlainObject(parsed.params)
      ) {
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32602,
                message: 'Invalid params: "params" must be an object when provided.',
              },
            }
      }
      const params = (parsed.params ?? {}) as Record<string, unknown>

      if (
        method === "notifications/initialized" ||
        method === "notifications/cancelled"
      ) {
        return null
      }

      try {
        if (method === "initialize") {
          const requestedVersion =
            typeof params.protocolVersion === "string" &&
            params.protocolVersion.trim().length > 0
              ? params.protocolVersion.trim()
              : DEFAULT_MCP_PROTOCOL_VERSION
          if (isNotification) return null
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: requestedVersion,
              capabilities: {
                tools: {
                  listChanged: false,
                },
              },
              serverInfo: {
                name: MCP_SERVER_NAME,
                version: MCP_SERVER_VERSION,
              },
            },
          }
        }

        if (method === "ping") {
          return isNotification ? null : { jsonrpc: "2.0", id, result: {} }
        }

        if (method === "tools/list") {
          const tools = await buildToolList()
          return isNotification
            ? null
            : { jsonrpc: "2.0", id, result: { tools } }
        }

        if (method === "tools/call") {
          const toolName =
            typeof params.name === "string" ? params.name.trim() : ""
          if (!toolName) {
            return isNotification
              ? null
              : {
                  jsonrpc: "2.0",
                  id,
                  error: {
                    code: -32602,
                    message: 'Invalid params: "name" is required for tools/call.',
                  },
                }
          }
          if (
            params.arguments !== undefined &&
            !isPlainObject(params.arguments)
          ) {
            return isNotification
              ? null
              : {
                  jsonrpc: "2.0",
                  id,
                  error: {
                    code: -32602,
                    message:
                      'Invalid params: "arguments" must be a JSON object when provided.',
                  },
                }
          }
          const toolArgs = (params.arguments ?? {}) as Record<string, unknown>
          const result = await handleToolCall(toolName, toolArgs)
          return isNotification ? null : { jsonrpc: "2.0", id, result }
        }

        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32601,
                message: `Method not found: ${sanitizePublicMessage(method, "unknown")}`,
              },
            }
      } catch (err) {
        if (isNotification) return null
        if (err instanceof McpInvalidParamsError) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: sanitizePublicMessage(err.message, "Invalid params."),
            },
          }
        }
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: sanitizePublicMessage(
              err instanceof Error ? err.message : "Internal MCP error.",
              "Internal MCP error.",
            ),
          },
        }
      }
    },
  }
}

export async function runMedicalMcpStdioServer(options: {
  readonly client: MedicalSpatialClient
  readonly workspaceId?: string
  readonly projectId?: string
  readonly stdin: NodeJS.ReadableStream
  readonly stdout: (chunk: string) => void
  readonly stderr: (chunk: string) => void
  readonly maxFrameBytes?: number
  readonly catalogCacheTtlMs?: number
}): Promise<number> {
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_MCP_FRAME_BYTES
  const handler = createMedicalMcpHandler({
    client: options.client,
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    catalogCacheTtlMs: options.catalogCacheTtlMs,
  })

  return new Promise<number>((resolveExit) => {
    let buffer = ""
    let droppingOversizedFrame = false
    let chain = Promise.resolve()

    const writeResponseSafe = (resp: JsonRpcResponse) => {
      try {
        options.stdout(`${JSON.stringify(resp)}\n`)
      } catch (err) {
        options.stderr(
          `[medical-mcp] stdout write error: ${sanitizePublicMessage(
            err instanceof Error ? err.message : String(err),
            "stdout write error",
          )}\n`,
        )
      }
    }

    const enqueueLine = (line: string) => {
      const trimmed = line.trim()
      if (trimmed.length === 0) return
      if (Buffer.byteLength(trimmed, "utf8") > maxFrameBytes) {
        chain = chain
          .then(() => {
            writeResponseSafe({
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32600,
                message: `Invalid Request: frame exceeds maximum allowed size (${maxFrameBytes} bytes).`,
              },
            })
          })
          .catch((err) => {
            options.stderr(
              `[medical-mcp] frame error: ${sanitizePublicMessage(
                err instanceof Error ? err.message : String(err),
                "frame error",
              )}\n`,
            )
          })
        return
      }
      chain = chain
        .then(async () => {
          const resp = await handler.handleMessage(trimmed)
          if (resp !== null) {
            writeResponseSafe(resp)
          }
        })
        .catch((err) => {
          options.stderr(
            `[medical-mcp] handler error: ${sanitizePublicMessage(
              err instanceof Error ? err.message : String(err),
              "handler error",
            )}\n`,
          )
        })
    }

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
      let pos = 0
      while (pos < text.length) {
        const nl = text.indexOf("\n", pos)
        if (droppingOversizedFrame) {
          if (nl === -1) {
            // Still inside oversized frame; discard chunk without buffering
            return
          }
          droppingOversizedFrame = false
          pos = nl + 1
          continue
        }
        if (nl === -1) {
          const slice = text.slice(pos)
          if (
            Buffer.byteLength(buffer, "utf8") + Buffer.byteLength(slice, "utf8") >
            maxFrameBytes
          ) {
            buffer = ""
            droppingOversizedFrame = true
            chain = chain
              .then(() => {
                writeResponseSafe({
                  jsonrpc: "2.0",
                  id: null,
                  error: {
                    code: -32600,
                    message: `Invalid Request: frame exceeds maximum allowed size (${maxFrameBytes} bytes).`,
                  },
                })
              })
              .catch((err) => {
                options.stderr(
                  `[medical-mcp] frame error: ${sanitizePublicMessage(
                    err instanceof Error ? err.message : String(err),
                    "frame error",
                  )}\n`,
                )
              })
            return
          }
          buffer += slice
          return
        }
        const piece = text.slice(pos, nl).replace(/\r$/, "")
        const fullLine = buffer + piece
        buffer = ""
        pos = nl + 1
        enqueueLine(fullLine)
      }
    }

    const onEnd = () => {
      if (!droppingOversizedFrame && buffer.trim().length > 0) {
        enqueueLine(buffer)
        buffer = ""
      }
      chain.then(
        () => resolveExit(0),
        (err) => {
          options.stderr(
            `[medical-mcp] fatal: ${sanitizePublicMessage(
              err instanceof Error ? err.message : String(err),
              "MCP server error",
            )}\n`,
          )
          resolveExit(1)
        },
      )
    }

    const onError = (err: Error) => {
      options.stderr(
        `[medical-mcp] stdin error: ${sanitizePublicMessage(err.message, "stdin read error")}\n`,
      )
      resolveExit(1)
    }

    options.stdin.on("data", onData)
    options.stdin.once("end", onEnd)
    options.stdin.once("error", onError)
  })
}
