import { randomUUID } from "node:crypto"
import {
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

/**
 * Human-only medical adjudication & workspace admin operations strictly
 * excluded from MCP exposure regardless of token scope.
 */
export const MCP_EXCLUDED_OPERATIONS: ReadonlySet<string> = new Set([
  "review.approve",
  "review.reject",
  "review.setPolicy",
  "exec.decideAuthorization",
  "workspace.backup",
  "workspace.restore",
])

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
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: Record<string, unknown>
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
}

export interface MedicalMcpHandler {
  handleMessage(raw: string | JsonRpcRequest): Promise<JsonRpcResponse | null>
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

export function createMedicalMcpHandler(
  options: MedicalMcpHandlerOptions,
): MedicalMcpHandler {
  let cachedSummaries: OperationSummary[] | null = null
  let cachedSummaryMap: Map<string, OperationSummary> | null = null
  let cachedProjectedDescriptors: Map<string, OperationDescriptor> | null = null

  async function loadAuthorizedCatalog(): Promise<{
    summaries: OperationSummary[]
    summaryMap: Map<string, OperationSummary>
    projectedDescriptors: Map<string, OperationDescriptor>
  }> {
    if (cachedSummaries && cachedSummaryMap && cachedProjectedDescriptors) {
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
          inputSchema: projected.parameters as unknown as Record<
            string,
            unknown
          >,
        })
      } else {
        tools.push({
          name: op.id,
          description: `${op.description} [${op.mode}/${op.effect}] (call operations.describe for full input schema)`,
          inputSchema: {
            type: "object",
            additionalProperties: true,
          },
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
        data: projected,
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

    const isWorkspaceLevelOp =
      name.startsWith("workspace.") ||
      name === "project.create" ||
      name === "project.list"

    const inputPayload: Record<string, unknown> = { ...rawArgs }
    const callWorkspaceId =
      typeof inputPayload.workspaceId === "string" &&
      inputPayload.workspaceId.trim().length > 0
        ? inputPayload.workspaceId.trim()
        : options.workspaceId
    const callProjectId =
      !isWorkspaceLevelOp &&
      typeof inputPayload.projectId === "string" &&
      inputPayload.projectId.trim().length > 0
        ? inputPayload.projectId.trim()
        : options.projectId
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
        projectId: isWorkspaceLevelOp ? undefined : callProjectId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      })

      if (isAsyncOperationResponse(res) && shouldWait) {
        const finalJob = await options.client.waitForJob(res.jobId, {
          workspaceId: callWorkspaceId,
          timeoutMs: 180_000,
        })
        return mcpJsonResult(
          {
            ok: finalJob.status === "succeeded",
            operationId: finalJob.operationId,
            jobId: finalJob.jobId,
            status: finalJob.status,
            data: finalJob.result ?? finalJob,
            ...(finalJob.error ? { error: finalJob.error } : {}),
          },
          finalJob.status !== "succeeded",
        )
      }

      return mcpJsonResult(res)
    } catch (err) {
      const apiErr = err instanceof MedicalSpatialApiError ? err : null
      const code = apiErr?.code ?? "INTERNAL_ERROR"
      const message = sanitizePublicMessage(
        err instanceof Error ? err.message : "Operation execution failed.",
        `MCP operation failed (${code}).`,
      )
      return mcpJsonResult(
        {
          ok: false,
          operationId: name,
          error: {
            code,
            message,
            ...(apiErr?.details ? { details: apiErr.details } : {}),
            retryable: apiErr?.retryable ?? false,
          },
        },
        true,
      )
    }
  }

  return {
    async handleMessage(
      raw: string | JsonRpcRequest,
    ): Promise<JsonRpcResponse | null> {
      let req: JsonRpcRequest
      if (typeof raw === "string") {
        try {
          req = JSON.parse(raw) as JsonRpcRequest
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
        req = raw
      }

      if (!req || typeof req !== "object" || typeof req.method !== "string") {
        if (req && req.id === undefined) return null
        return {
          jsonrpc: "2.0",
          id: req?.id ?? null,
          error: {
            code: -32600,
            message: "Invalid Request: missing JSON-RPC method.",
          },
        }
      }

      const isNotification = req.id === undefined
      const id = req.id ?? null

      if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
        return null
      }

      try {
        if (req.method === "initialize") {
          const requestedVersion =
            typeof req.params?.protocolVersion === "string" &&
            req.params.protocolVersion.trim().length > 0
              ? req.params.protocolVersion.trim()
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

        if (req.method === "ping") {
          return isNotification ? null : { jsonrpc: "2.0", id, result: {} }
        }

        if (req.method === "tools/list") {
          const tools = await buildToolList()
          return isNotification
            ? null
            : { jsonrpc: "2.0", id, result: { tools } }
        }

        if (req.method === "tools/call") {
          const params = req.params ?? {}
          const toolName =
            typeof params.name === "string" ? params.name.trim() : ""
          const toolArgs =
            params.arguments &&
            typeof params.arguments === "object" &&
            !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {}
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
                message: `Method not found: ${sanitizePublicMessage(req.method, "unknown")}`,
              },
            }
      } catch (err) {
        if (isNotification) return null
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
}): Promise<number> {
  const handler = createMedicalMcpHandler({
    client: options.client,
    workspaceId: options.workspaceId,
    projectId: options.projectId,
  })

  return new Promise<number>((resolveExit) => {
    let buffer = ""
    let chain = Promise.resolve()

    const enqueueLine = (line: string) => {
      const trimmed = line.trim()
      if (trimmed.length === 0) return
      chain = chain.then(async () => {
        const resp = await handler.handleMessage(trimmed)
        if (resp !== null) {
          options.stdout(`${JSON.stringify(resp)}\n`)
        }
      })
    }

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8")
      let idx = buffer.indexOf("\n")
      while (idx !== -1) {
        enqueueLine(buffer.slice(0, idx).replace(/\r$/, ""))
        buffer = buffer.slice(idx + 1)
        idx = buffer.indexOf("\n")
      }
    }

    const onEnd = () => {
      if (buffer.trim().length > 0) {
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
