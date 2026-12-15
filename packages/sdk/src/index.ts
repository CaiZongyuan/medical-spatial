import {
  ApiErrorResponseSchema,
  type ArtifactKind,
  type ArtifactListData,
  ArtifactListResponseSchema,
  type ArtifactRevisionDetailData,
  ArtifactRevisionDetailResponseSchema,
  type AsyncOperationResponse,
  AsyncOperationResponseSchema,
  type ErrorCode,
  type HealthResponse,
  HealthResponseSchema,
  type JobRecord,
  JobRecordSchema,
  type OperationDescriptor,
  OperationDescriptorSchema,
  type OperationReceipt,
  OperationReceiptSchema,
  type ProjectCreateOutput,
  ProjectCreateOutputSchema,
  type ProjectInspectOutput,
  ProjectInspectOutputSchema,
  type ProjectListOutput,
  ProjectListOutputSchema,
  type ProjectRecord,
  SERVICE_PROTOCOL_VERSION,
  type SseEventEnvelope,
  SseEventEnvelopeSchema,
  type SseResyncSnapshot,
  SseResyncSnapshotSchema,
  type SyncOperationResponse,
  SyncOperationResponseSchema,
  type WorkspaceInspectOutput,
  WorkspaceInspectOutputSchema,
} from "@medical-spatial/contracts"

export class MedicalSpatialApiError extends Error {
  readonly code: ErrorCode
  readonly httpStatus: number
  readonly retryable: boolean
  readonly details?: Record<string, unknown>
  readonly suggestions?: string[]
  readonly operationId?: string

  constructor(params: {
    code: ErrorCode
    message: string
    httpStatus: number
    retryable: boolean
    details?: Record<string, unknown>
    suggestions?: string[]
    operationId?: string
  }) {
    super(params.message)
    this.name = "MedicalSpatialApiError"
    this.code = params.code
    this.httpStatus = params.httpStatus
    this.retryable = params.retryable
    this.details = params.details
    this.suggestions = params.suggestions
    this.operationId = params.operationId
  }

  toJSON(): Record<string, unknown> {
    return {
      ok: false,
      ...(this.operationId ? { operationId: this.operationId } : {}),
      httpStatus: this.httpStatus,
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
        retryable: this.retryable,
        ...(this.suggestions ? { suggestions: this.suggestions } : {}),
      },
    }
  }
}

export interface MedicalSpatialClientOptions {
  readonly baseUrl: string
  readonly token?: string
  readonly sessionToken?: string
  readonly origin?: string
  readonly workspaceId?: string
  readonly projectId?: string
  readonly protocolVersion?: number | string
  readonly fetch?: typeof globalThis.fetch
  readonly headers?: Record<string, string>
}

export interface WorkspaceInspectOptions {
  readonly workspaceId?: string
  readonly includeJobs?: boolean
  readonly projectLimit?: number
  readonly projectCursor?: string
  readonly signal?: AbortSignal
}

export interface CreateProjectOptions {
  readonly name: string
  readonly projectId?: string
  readonly idempotencyKey: string
  readonly workspaceId?: string
  readonly signal?: AbortSignal
}

export interface CreateProjectResult {
  readonly workspaceId: string
  readonly projectId: string
  readonly project: ProjectRecord
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ListProjectsOptions {
  readonly workspaceId?: string
  readonly limit?: number
  readonly cursor?: string
  readonly signal?: AbortSignal
}

export interface ProjectInspectOptions {
  readonly kind?: ArtifactKind
  readonly limit?: number
  readonly cursor?: string
  readonly signal?: AbortSignal
}

export interface ListArtifactsOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly kind?: ArtifactKind
  readonly limit?: number
  readonly cursor?: string
  readonly signal?: AbortSignal
}

export interface GetArtifactRevisionOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly signal?: AbortSignal
}

export type ByteRangeSpec =
  | string
  | { readonly start: number; readonly end?: number }

export interface ReadAssetOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly range?: ByteRangeSpec
  readonly signal?: AbortSignal
}

export interface ReadAssetResponse {
  readonly assetId: string
  readonly workspaceId: string
  readonly projectId: string | null
  readonly status: number
  readonly mediaType: string
  readonly byteLength: number
  readonly bytes: Uint8Array
  readonly sha256: string | null
  readonly cacheStatus: string | null
  readonly contentRange: string | null
  readonly acceptRanges: string | null
}

export interface ExecuteOperationOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly signal?: AbortSignal
}

export interface WaitForJobOptions {
  readonly workspaceId?: string
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly onProgress?: (job: JobRecord) => void
  readonly signal?: AbortSignal
}

export type SseStreamItem =
  | {
      readonly kind: "event"
      readonly id: number
      readonly event: SseEventEnvelope
    }
  | {
      readonly kind: "resync"
      readonly id: number
      readonly snapshot: SseResyncSnapshot
    }

export interface ReadEventsSnapshotOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly afterSeq?: number
  readonly lastEventId?: number
  readonly maxEvents?: number
  readonly signal?: AbortSignal
}

export interface SubscribeEventsOptions {
  readonly workspaceId?: string
  readonly projectId?: string
  readonly afterSeq?: number
  readonly lastEventId?: number
  readonly maxEvents?: number
  readonly follow?: boolean
  readonly reconnect?: boolean
  readonly reconnectDelayMs?: number
  readonly maxReconnectAttempts?: number
  readonly onEvent?: (event: SseEventEnvelope) => void
  readonly onResync?: (snapshot: SseResyncSnapshot) => void
  readonly signal?: AbortSignal
}

export interface EventsSnapshotResult {
  readonly events: SseEventEnvelope[]
  readonly resyncs: SseResyncSnapshot[]
  readonly lastEventId: number | null
}

function isTerminalJobStatus(status: JobRecord["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled"
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error("Aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

interface ParsedSseBlock {
  readonly id?: string
  readonly event: string
  readonly data: string
}

function parseSseFrame(rawBlock: string): ParsedSseBlock | null {
  const lines = rawBlock.split(/\r?\n/)
  let eventName = "message"
  let id: string | undefined
  const dataLines: string[] = []

  for (const line of lines) {
    if (!line || line.startsWith(":")) continue
    const colonIdx = line.indexOf(":")
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1)
    if (value.startsWith(" ")) {
      value = value.slice(1)
    }
    if (field === "event") {
      eventName = value
    } else if (field === "id") {
      id = value
    } else if (field === "data") {
      dataLines.push(value)
    }
  }

  if (dataLines.length === 0) return null
  return {
    ...(id !== undefined ? { id } : {}),
    event: eventName,
    data: dataLines.join("\n"),
  }
}

function assertSyncOperationResponse<TData>(
  res: SyncOperationResponse<TData> | AsyncOperationResponse,
  operationId: string,
): SyncOperationResponse<TData> {
  if (isAsyncOperationResponse(res)) {
    throw new MedicalSpatialApiError({
      code: "INTERNAL_ERROR",
      message: `Unexpected async response from ${operationId}.`,
      httpStatus: 202,
      retryable: false,
      operationId,
    })
  }
  return res
}

function formatRangeHeader(range: ByteRangeSpec): string {
  if (typeof range === "string") {
    const trimmed = range.trim()
    return trimmed.toLowerCase().startsWith("bytes=")
      ? trimmed
      : `bytes=${trimmed}`
  }
  return range.end !== undefined
    ? `bytes=${range.start}-${range.end}`
    : `bytes=${range.start}-`
}

export class ProjectClient {
  readonly workspaceId: string
  readonly projectId: string
  private readonly client: MedicalSpatialClient

  readonly artifacts: {
    list: (
      options?: Omit<ListArtifactsOptions, "workspaceId" | "projectId">,
    ) => Promise<ArtifactListData>
    getRevision: (
      artifactId: string,
      revision: number,
      options?: Omit<GetArtifactRevisionOptions, "workspaceId" | "projectId">,
    ) => Promise<ArtifactRevisionDetailData>
  }

  readonly assets: {
    read: (
      assetId: string,
      options?: Omit<ReadAssetOptions, "workspaceId" | "projectId">,
    ) => Promise<ReadAssetResponse>
  }

  constructor(
    client: MedicalSpatialClient,
    workspaceId: string,
    projectId: string,
  ) {
    this.client = client
    this.workspaceId = workspaceId
    this.projectId = projectId

    this.artifacts = Object.freeze({
      list: (options?: Omit<ListArtifactsOptions, "workspaceId" | "projectId">) =>
        this.client.artifacts.list({
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
      getRevision: (
        artifactId: string,
        revision: number,
        options?: Omit<GetArtifactRevisionOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.artifacts.getRevision(artifactId, revision, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
    })

    this.assets = Object.freeze({
      read: (
        assetId: string,
        options?: Omit<ReadAssetOptions, "workspaceId" | "projectId">,
      ) =>
        this.client.assets.read(assetId, {
          ...options,
          workspaceId: this.workspaceId,
          projectId: this.projectId,
        }),
    })

    Object.freeze(this)
  }

  async inspect(
    options?: ProjectInspectOptions,
  ): Promise<ProjectInspectOutput> {
    const res = await this.client.executeOperation<ProjectInspectOutput>(
      "project.inspect",
      {
        ...(options?.kind !== undefined ? { kind: options.kind } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
      },
      {
        workspaceId: this.workspaceId,
        projectId: this.projectId,
        signal: options?.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "project.inspect")
    return ProjectInspectOutputSchema.parse(syncRes.data)
  }

  executeOperation<TData = unknown>(
    operationId: string,
    input: unknown,
    options?: Omit<ExecuteOperationOptions, "workspaceId" | "projectId">,
  ): Promise<SyncOperationResponse<TData> | AsyncOperationResponse> {
    return this.client.executeOperation<TData>(operationId, input, {
      ...options,
      workspaceId: this.workspaceId,
      projectId: this.projectId,
    })
  }

  readEventsSnapshot(
    options?: Omit<ReadEventsSnapshotOptions, "workspaceId" | "projectId">,
  ): Promise<EventsSnapshotResult> {
    return this.client.readEventsSnapshot({
      ...options,
      workspaceId: this.workspaceId,
      projectId: this.projectId,
    })
  }

  subscribeEvents(
    options?: Omit<SubscribeEventsOptions, "workspaceId" | "projectId">,
  ): AsyncGenerator<SseStreamItem, void, unknown> {
    return this.client.subscribeEvents({
      ...options,
      workspaceId: this.workspaceId,
      projectId: this.projectId,
    })
  }
}

export class MedicalSpatialClient {
  private readonly baseUrl: string
  private readonly token?: string
  private readonly sessionToken?: string
  private readonly origin?: string
  private readonly defaultWorkspaceId?: string
  private readonly defaultProjectId?: string
  private readonly protocolVersion: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly extraHeaders: Record<string, string>

  readonly projects: {
    create: (options: CreateProjectOptions) => Promise<CreateProjectResult>
    list: (options?: ListProjectsOptions) => Promise<ProjectListOutput>
    open: (projectId: string, options?: { workspaceId?: string }) => ProjectClient
  }

  readonly artifacts: {
    list: (options?: ListArtifactsOptions) => Promise<ArtifactListData>
    getRevision: (
      artifactId: string,
      revision: number,
      options?: GetArtifactRevisionOptions,
    ) => Promise<ArtifactRevisionDetailData>
  }

  readonly assets: {
    read: (
      assetId: string,
      options?: ReadAssetOptions,
    ) => Promise<ReadAssetResponse>
  }

  constructor(options: MedicalSpatialClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "")
    this.token = options.token
    this.sessionToken = options.sessionToken
    this.origin = options.origin
    this.defaultWorkspaceId = options.workspaceId
    this.defaultProjectId = options.projectId
    this.protocolVersion = String(
      options.protocolVersion ?? SERVICE_PROTOCOL_VERSION,
    )
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.extraHeaders = { ...(options.headers ?? {}) }

    this.projects = Object.freeze({
      create: (opts: CreateProjectOptions) => this.createProject(opts),
      list: (opts?: ListProjectsOptions) => this.listProjects(opts),
      open: (projectId: string, opts?: { workspaceId?: string }) =>
        this.openProject(projectId, opts),
    })

    this.artifacts = Object.freeze({
      list: (opts?: ListArtifactsOptions) => this.listArtifacts(opts),
      getRevision: (
        artifactId: string,
        revision: number,
        opts?: GetArtifactRevisionOptions,
      ) => this.getArtifactRevision(artifactId, revision, opts),
    })

    this.assets = Object.freeze({
      read: (assetId: string, opts?: ReadAssetOptions) =>
        this.readAsset(assetId, opts),
    })
  }

  private resolveRequiredWorkspaceId(
    explicitWorkspaceId: string | undefined,
    operationId: string,
  ): string {
    const workspaceId = explicitWorkspaceId ?? this.defaultWorkspaceId
    if (!workspaceId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          "workspaceId must be provided either in client options or call options.",
        httpStatus: 400,
        retryable: false,
        operationId,
      })
    }
    return workspaceId
  }

  private buildHeaders(
    additional?: Record<string, string | undefined>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      "X-MS-Protocol-Version": this.protocolVersion,
      ...this.extraHeaders,
    }
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`
    } else if (this.sessionToken) {
      headers["X-MS-Session"] = this.sessionToken
      if (this.origin) {
        headers["Origin"] = this.origin
      }
    }
    for (const [k, v] of Object.entries(additional ?? {})) {
      if (v !== undefined) {
        headers[k] = v
      }
    }
    return headers
  }

  private async throwForErrorResponse(
    res: Response,
    fallbackOperationId?: string,
  ): Promise<never> {
    let rawBody: unknown
    try {
      rawBody = await res.json()
    } catch {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: `HTTP ${res.status} error from Medical Spatial service.`,
        httpStatus: res.status,
        retryable: res.status >= 500,
        operationId: fallbackOperationId,
      })
    }

    const parsed = ApiErrorResponseSchema.safeParse(rawBody)
    if (parsed.success) {
      throw new MedicalSpatialApiError({
        code: parsed.data.error.code,
        message: parsed.data.error.message,
        httpStatus: res.status,
        retryable: parsed.data.error.retryable,
        details: parsed.data.error.details,
        suggestions: parsed.data.error.suggestions,
        operationId: parsed.data.operationId ?? fallbackOperationId,
      })
    }

    throw new MedicalSpatialApiError({
      code: "INTERNAL_ERROR",
      message: `Unexpected HTTP ${res.status} response from Medical Spatial service.`,
      httpStatus: res.status,
      retryable: res.status >= 500,
      operationId: fallbackOperationId,
    })
  }

  private async requestJson(
    path: string,
    init: {
      method: "GET" | "POST"
      body?: unknown
      headers?: Record<string, string | undefined>
      signal?: AbortSignal
      operationId?: string
    },
  ): Promise<{ status: number; json: unknown }> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: this.buildHeaders({
        Accept: "application/json",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      }),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: init.signal,
    })

    if (!res.ok) {
      await this.throwForErrorResponse(res, init.operationId)
    }

    const json = (await res.json()) as unknown
    return { status: res.status, json }
  }

  async health(options?: {
    verifyImports?: boolean
    signal?: AbortSignal
  }): Promise<HealthResponse> {
    const query = options?.verifyImports ? "?verifyImports=1" : ""
    const { json } = await this.requestJson(`/v1/health${query}`, {
      method: "GET",
      signal: options?.signal,
      operationId: "system.health",
    })
    return HealthResponseSchema.parse(json)
  }

  async workspaceInspect(
    options?: WorkspaceInspectOptions,
  ): Promise<WorkspaceInspectOutput> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "workspace.inspect",
    )
    const res = await this.executeOperation<WorkspaceInspectOutput>(
      "workspace.inspect",
      {
        ...(options?.includeJobs !== undefined
          ? { includeJobs: options.includeJobs }
          : {}),
        ...(options?.projectLimit !== undefined
          ? { projectLimit: options.projectLimit }
          : {}),
        ...(options?.projectCursor !== undefined
          ? { projectCursor: options.projectCursor }
          : {}),
      },
      {
        workspaceId,
        projectId: undefined,
        signal: options?.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "workspace.inspect")
    return WorkspaceInspectOutputSchema.parse(syncRes.data)
  }

  private async createProject(
    options: CreateProjectOptions,
  ): Promise<CreateProjectResult> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options.workspaceId,
      "project.create",
    )
    const res = await this.executeOperation<ProjectCreateOutput>(
      "project.create",
      {
        name: options.name,
        ...(options.projectId !== undefined
          ? { projectId: options.projectId }
          : {}),
      },
      {
        workspaceId,
        projectId: undefined,
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "project.create")
    const parsedData = ProjectCreateOutputSchema.parse(syncRes.data)
    if (!syncRes.receipt) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Missing operation receipt from project.create.",
        httpStatus: 200,
        retryable: false,
        operationId: "project.create",
      })
    }
    const parsedReceipt = OperationReceiptSchema.parse(syncRes.receipt)
    return {
      workspaceId: parsedData.workspaceId,
      projectId: parsedData.projectId,
      project: parsedData.project,
      receipt: parsedReceipt,
      replayed: Boolean(syncRes.replayed),
    }
  }

  private async listProjects(
    options?: ListProjectsOptions,
  ): Promise<ProjectListOutput> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "project.list",
    )
    const res = await this.executeOperation<ProjectListOutput>(
      "project.list",
      {
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
      },
      {
        workspaceId,
        projectId: undefined,
        signal: options?.signal,
      },
    )
    const syncRes = assertSyncOperationResponse(res, "project.list")
    return ProjectListOutputSchema.parse(syncRes.data)
  }

  private openProject(
    projectId: string,
    options?: { workspaceId?: string },
  ): ProjectClient {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "project.open",
    )
    const trimmedProjectId = projectId.trim()
    if (!trimmedProjectId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message: "projectId must be a non-empty string.",
        httpStatus: 400,
        retryable: false,
        operationId: "project.open",
      })
    }
    return new ProjectClient(this, workspaceId, trimmedProjectId)
  }

  private async listArtifacts(
    options?: ListArtifactsOptions,
  ): Promise<ArtifactListData> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "artifacts.list",
    )
    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const params = new URLSearchParams()
    params.set("workspaceId", workspaceId)
    if (projectId) params.set("projectId", projectId)
    if (options?.kind) params.set("kind", options.kind)
    if (options?.limit !== undefined) params.set("limit", String(options.limit))
    if (options?.cursor) params.set("cursor", options.cursor)

    const { json } = await this.requestJson(
      `/v1/artifacts?${params.toString()}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId: "artifacts.list",
      },
    )
    return ArtifactListResponseSchema.parse(json).data
  }

  private async getArtifactRevision(
    artifactId: string,
    revision: number,
    options?: GetArtifactRevisionOptions,
  ): Promise<ArtifactRevisionDetailData> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "artifacts.getRevision",
    )
    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const params = new URLSearchParams()
    params.set("workspaceId", workspaceId)
    if (projectId) params.set("projectId", projectId)

    const { json } = await this.requestJson(
      `/v1/artifacts/${encodeURIComponent(artifactId)}/revisions/${encodeURIComponent(String(revision))}?${params.toString()}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId: "artifacts.getRevision",
      },
    )
    return ArtifactRevisionDetailResponseSchema.parse(json).data
  }

  private async readAsset(
    assetId: string,
    options?: ReadAssetOptions,
  ): Promise<ReadAssetResponse> {
    const workspaceId = this.resolveRequiredWorkspaceId(
      options?.workspaceId,
      "asset.read",
    )
    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const params = new URLSearchParams()
    params.set("workspaceId", workspaceId)
    if (projectId) params.set("projectId", projectId)

    const headers = this.buildHeaders(
      options?.range !== undefined
        ? { Range: formatRangeHeader(options.range) }
        : undefined,
    )

    const res = await this.fetchImpl(
      `${this.baseUrl}/v1/assets/${encodeURIComponent(assetId)}?${params.toString()}`,
      {
        method: "GET",
        headers,
        signal: options?.signal,
      },
    )

    if (!res.ok) {
      await this.throwForErrorResponse(res, "asset.read")
    }

    const buffer = await res.arrayBuffer()
    const bytes = new Uint8Array(buffer)
    return {
      assetId,
      workspaceId,
      projectId: projectId ?? null,
      status: res.status,
      mediaType:
        res.headers.get("content-type") ?? "application/octet-stream",
      byteLength: bytes.byteLength,
      bytes,
      sha256: res.headers.get("x-ms-asset-sha256"),
      cacheStatus: res.headers.get("x-ms-cache"),
      contentRange: res.headers.get("content-range"),
      acceptRanges: res.headers.get("accept-ranges"),
    }
  }

  async listOperations(options?: {
    signal?: AbortSignal
  }): Promise<OperationDescriptor[]> {
    const { json } = await this.requestJson("/v1/operations", {
      method: "GET",
      signal: options?.signal,
      operationId: "operations.list",
    })
    const envelope = json as { data?: { operations?: unknown[] } }
    const rawOps = envelope?.data?.operations
    if (!Array.isArray(rawOps)) {
      throw new MedicalSpatialApiError({
        code: "INTERNAL_ERROR",
        message: "Malformed operations list response from service.",
        httpStatus: 200,
        retryable: false,
        operationId: "operations.list",
      })
    }
    return rawOps.map((item) => OperationDescriptorSchema.parse(item))
  }

  async describeOperation(
    operationId: string,
    options?: { signal?: AbortSignal },
  ): Promise<OperationDescriptor> {
    const { json } = await this.requestJson(
      `/v1/operations/${encodeURIComponent(operationId)}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId,
      },
    )
    const envelope = json as { data?: unknown }
    return OperationDescriptorSchema.parse(envelope?.data)
  }

  async executeOperation<TData = unknown>(
    operationId: string,
    input: unknown,
    options?: ExecuteOperationOptions,
  ): Promise<SyncOperationResponse<TData> | AsyncOperationResponse> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    if (!workspaceId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          "workspaceId must be provided either in client options or executeOperation options.",
        httpStatus: 400,
        retryable: false,
        operationId,
      })
    }

    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const { status, json } = await this.requestJson(
      `/v1/operations/${encodeURIComponent(operationId)}`,
      {
        method: "POST",
        headers: options?.idempotencyKey
          ? { "Idempotency-Key": options.idempotencyKey }
          : undefined,
        body: {
          workspaceId,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(options?.idempotencyKey !== undefined
            ? { idempotencyKey: options.idempotencyKey }
            : {}),
          ...(options?.expectedLatestRevision !== undefined
            ? { expectedLatestRevision: options.expectedLatestRevision }
            : {}),
          input,
        },
        signal: options?.signal,
        operationId,
      },
    )

    if (status === 202) {
      return AsyncOperationResponseSchema.parse(json)
    }
    return SyncOperationResponseSchema.parse(json) as SyncOperationResponse<TData>
  }

  async getJob(
    jobId: string,
    options?: { workspaceId?: string; signal?: AbortSignal },
  ): Promise<JobRecord> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    const qs = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : ""
    const { json } = await this.requestJson(
      `/v1/jobs/${encodeURIComponent(jobId)}${qs}`,
      {
        method: "GET",
        signal: options?.signal,
        operationId: "jobs.get",
      },
    )
    const envelope = json as { data?: unknown }
    return JobRecordSchema.parse(envelope?.data)
  }

  async waitForJob(
    jobId: string,
    options?: WaitForJobOptions,
  ): Promise<JobRecord> {
    const pollIntervalMs = options?.pollIntervalMs ?? 50
    const timeoutMs = options?.timeoutMs ?? 30_000
    const deadline = Date.now() + timeoutMs
    let lastProgressKey = ""

    while (true) {
      const job = await this.getJob(jobId, {
        workspaceId: options?.workspaceId,
        signal: options?.signal,
      })
      const progressKey = `${job.status}:${job.progress?.percent ?? -1}:${job.progress?.phase ?? ""}`
      if (progressKey !== lastProgressKey) {
        lastProgressKey = progressKey
        options?.onProgress?.(job)
      }
      if (isTerminalJobStatus(job.status)) {
        return job
      }
      if (Date.now() >= deadline) {
        throw new MedicalSpatialApiError({
          code: "WORKER_FAILED",
          message: `Timed out waiting for job "${jobId}" to finish (last status: ${job.status}).`,
          httpStatus: 504,
          retryable: true,
          details: { jobId, lastStatus: job.status },
          operationId: job.operationId,
        })
      }
      await sleep(pollIntervalMs, options?.signal)
    }
  }

  async cancelJob(
    jobId: string,
    options?: { workspaceId?: string; signal?: AbortSignal },
  ): Promise<JobRecord> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    const qs = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : ""
    const { json } = await this.requestJson(
      `/v1/jobs/${encodeURIComponent(jobId)}/cancel${qs}`,
      {
        method: "POST",
        body: workspaceId ? { workspaceId } : {},
        signal: options?.signal,
        operationId: "jobs.cancel",
      },
    )
    const envelope = json as { data?: unknown }
    return JobRecordSchema.parse(envelope?.data)
  }

  async readEventsSnapshot(
    options?: ReadEventsSnapshotOptions,
  ): Promise<EventsSnapshotResult> {
    const events: SseEventEnvelope[] = []
    const resyncs: SseResyncSnapshot[] = []
    let lastEventId: number | null = null

    for await (const item of this.subscribeEvents({
      workspaceId: options?.workspaceId,
      projectId: options?.projectId,
      afterSeq: options?.afterSeq,
      lastEventId: options?.lastEventId,
      maxEvents: options?.maxEvents,
      follow: false,
      reconnect: false,
      signal: options?.signal,
    })) {
      lastEventId = item.id
      if (item.kind === "event") {
        events.push(item.event)
      } else {
        resyncs.push(item.snapshot)
      }
    }

    return { events, resyncs, lastEventId }
  }

  async *subscribeEvents(
    options?: SubscribeEventsOptions,
  ): AsyncGenerator<SseStreamItem, void, unknown> {
    const workspaceId = options?.workspaceId ?? this.defaultWorkspaceId
    if (!workspaceId) {
      throw new MedicalSpatialApiError({
        code: "INVALID_ARGUMENT",
        message:
          "workspaceId must be provided either in client options or subscribeEvents options.",
        httpStatus: 400,
        retryable: false,
        operationId: "events.stream",
      })
    }

    const projectId =
      options && "projectId" in options
        ? options.projectId
        : this.defaultProjectId
    const follow = options?.follow ?? true
    const reconnect = options?.reconnect ?? false
    const reconnectDelayMs = options?.reconnectDelayMs ?? 150
    const maxReconnectAttempts = options?.maxReconnectAttempts ?? 5

    let cursorLastEventId: number | undefined = options?.lastEventId
    let initialAfterSeq: number | undefined = options?.afterSeq
    let yieldedCount = 0
    let reconnectAttempt = 0

    while (true) {
      if (options?.signal?.aborted) {
        return
      }
      if (
        options?.maxEvents !== undefined &&
        yieldedCount >= options.maxEvents
      ) {
        return
      }

      const params = new URLSearchParams()
      params.set("workspaceId", workspaceId)
      if (projectId) params.set("projectId", projectId)
      if (!follow) params.set("follow", "0")
      if (options?.maxEvents !== undefined) {
        const remaining = options.maxEvents - yieldedCount
        params.set("maxEvents", String(Math.max(1, remaining)))
      }
      if (cursorLastEventId === undefined && initialAfterSeq !== undefined) {
        params.set("afterSeq", String(initialAfterSeq))
      }

      const headers = this.buildHeaders({
        Accept: "text/event-stream",
        ...(cursorLastEventId !== undefined
          ? { "Last-Event-ID": String(cursorLastEventId) }
          : {}),
      })

      let res: Response
      try {
        res = await this.fetchImpl(
          `${this.baseUrl}/v1/events?${params.toString()}`,
          {
            method: "GET",
            headers,
            signal: options?.signal,
          },
        )
      } catch (err) {
        if (options?.signal?.aborted) return
        if (reconnect && reconnectAttempt < maxReconnectAttempts) {
          reconnectAttempt += 1
          await sleep(reconnectDelayMs, options?.signal)
          continue
        }
        throw err
      }

      if (!res.ok) {
        await this.throwForErrorResponse(res, "events.stream")
      }
      if (!res.body) {
        return
      }

      reconnectAttempt = 0
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })

          let boundaryMatch = /\r?\n\r?\n/.exec(buffer)
          while (boundaryMatch) {
            const rawBlock = buffer.slice(0, boundaryMatch.index)
            buffer = buffer.slice(
              boundaryMatch.index + boundaryMatch[0].length,
            )
            const frame = parseSseFrame(rawBlock)
            if (frame) {
              const parsedJson = JSON.parse(frame.data) as unknown
              if (frame.event === "resync") {
                const snapshot = SseResyncSnapshotSchema.parse(parsedJson)
                const frameId =
                  frame.id !== undefined ? Number(frame.id) : snapshot.latestSeq
                cursorLastEventId = frameId
                initialAfterSeq = undefined
                options?.onResync?.(snapshot)
                yieldedCount += 1
                yield { kind: "resync", id: frameId, snapshot }
              } else {
                const event = SseEventEnvelopeSchema.parse(parsedJson)
                const frameId =
                  frame.id !== undefined ? Number(frame.id) : event.sequence
                cursorLastEventId = frameId
                initialAfterSeq = undefined
                options?.onEvent?.(event)
                yieldedCount += 1
                yield { kind: "event", id: frameId, event }
              }

              if (
                options?.maxEvents !== undefined &&
                yieldedCount >= options.maxEvents
              ) {
                await reader.cancel().catch(() => {})
                return
              }
            }
            boundaryMatch = /\r?\n\r?\n/.exec(buffer)
          }
        }
      } catch (err) {
        if (options?.signal?.aborted) return
        if (!reconnect || reconnectAttempt >= maxReconnectAttempts) {
          throw err
        }
      } finally {
        reader.releaseLock()
      }

      if (!follow || !reconnect) {
        return
      }
      if (
        options?.maxEvents !== undefined &&
        yieldedCount >= options.maxEvents
      ) {
        return
      }
      reconnectAttempt += 1
      if (reconnectAttempt > maxReconnectAttempts) {
        return
      }
      await sleep(reconnectDelayMs, options?.signal)
    }
  }
}

export function isAsyncOperationResponse(
  response: SyncOperationResponse | AsyncOperationResponse,
): response is AsyncOperationResponse {
  return (
    typeof (response as { jobId?: unknown }).jobId === "string" &&
    typeof (response as { status?: unknown }).status === "string"
  )
}

export function createClient(
  options: MedicalSpatialClientOptions,
): MedicalSpatialClient {
  return new MedicalSpatialClient(options)
}
