import { createReadStream, existsSync } from "node:fs"
import { join } from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { Hono, type Context } from "hono"
import { cors } from "hono/cors"
import { streamSSE } from "hono/streaming"
import {
  AgentChatCompletionRequestSchema,
  ApiErrorResponseSchema,
  ArtifactKindSchema,
  ArtifactListResponseSchema,
  ArtifactRevisionDetailResponseSchema,
  type AuthPrincipal,
  CasePackageActionResponseSchema,
  CasePackageDetailResponseSchema,
  CasePackageInstantiateRequestSchema,
  CasePackageInstantiateResponseSchema,
  CasePackageListResponseSchema,
  CasePackagePrepareRequestSchema,
  CasePackageRetryRequestSchema,
  CreateProjectRequestSchema,
  type ErrorCode,
  GeometryProbeResponseSchema,
  HostConnectRequestSchema,
  HostDisconnectRequestSchema,
  LlmByokProviderKindSchema,
  OpenArtifactListFilesRequestSchema,
  OpenArtifactReadFileRequestSchema,
  OpenArtifactSessionAttachRequestSchema,
  OpenArtifactSessionStatusRequestSchema,
  type OpenArtifactSseEvent,
  OpenArtifactToolCallRequestSchema,
  OpenArtifactWriteFileRequestSchema,
  OperationExecuteRequestSchema,
  PutVolumeRequestSchema,
  type ResearchRunEventRecord,
  ResearchRunManifestPayloadSchema,
  RunSseEventEnvelopeSchema,
  RunSseResyncSnapshotSchema,
  SafeIdSchema,
  SaveLlmCredentialRequestSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SERVICE_PROTOCOL_VERSION,
  type ServiceMode,
  SseEventEnvelopeSchema,
  SseResyncSnapshotSchema,
  StudioAgentSessionForkRequestSchema,
  StudioAgentSessionRenameRequestSchema,
  StudioAgentSessionUpsertRequestSchema,
  TestLlmProviderRequestSchema,
  UpdateOpenArtifactConfigRequestSchema,
  UpdateOpenArtifactMetadataRequestSchema,
  UploadFileResponseSchema,
  UploadSessionCreateRequestSchema,
  UploadSessionResponseSchema,
  ViewSessionDisconnectRequestSchema,
  ViewSessionHeartbeatRequestSchema,
  ViewSessionRegisterRequestSchema,
  ViewSessionResponseSchema,
  ViewSessionRevokeRequestSchema,
  ViewSessionShareRequestSchema,
  ViewShareGrantResponseSchema,
  WORKSPACE_SCOPE_SENTINEL,
  type WorkspaceEvent,
  WorkspaceResumeRecordListResponseSchema,
  WorkspaceResumeRecordPutRequestSchema,
  WorkspaceResumeRecordPutResponseSchema,
  exportContractJsonSchemas,
  resolveAuthorizedProjectIds,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  type CheckpointPolicyOptions,
  type CoreResourceBudget,
  CoreStoreError,
  LiveViewSessionRegistry,
  type ObservationBundleFaultHooks,
  OperationRegistry,
  type ProjectExportFaultHooks,
  type ProjectImportFaultHooks,
  type ResearchExecutorAdapter,
  type StoreFaultHooks,
  type UploadQuotaConfig,
  type WorkspaceBackupFaultHooks,
  type WorkspaceRestoreFaultHooks,
  assertProjectImportPrincipalAuthorized,
  assertRevisionSegmentsAuthorizedForPrincipal,
  assertRunAuthorizedForPrincipal,
  assertRunEventAuthorizedForPrincipal,
  assertWorkspaceRestoreAdminAuthorized,
  createUploadSession,
  readUploadSessionRecord,
  registerDefaultCoreOperations,
  resolveEffectivePrincipalForGrant,
  restoreWorkspaceFromBackup,
  stageProjectBundleFromStream,
  stageUploadFileFromStream,
  stageWorkspaceBackupFromStream,
} from "@medical-spatial/core"
import {
  SpatialValidationError,
  computeCrossRuntimeParity,
  runGeometryProbe,
  validateGeometryProbeRequest,
} from "@medical-spatial/spatial"
import {
  AuthError,
  AuthManager,
  assertGlobalPermission,
  assertProjectPermission,
  assertWorkspacePermission,
  hasPermission,
  isAllowedLoopbackOrigin,
  isProjectAllowed,
  isValidLoopbackHostHeader,
  isWorkspaceAllowed,
} from "./auth.js"
import { buildHealthResponse } from "./health.js"
import { AgentLlmRuntime } from "./agent-llm-runtime.js"
import {
  AiRuntimeCoordinator,
  type AiRuntimeCoordinatorOptions,
} from "./ai-providers/index.js"
import {
  CasePackageManager,
  type CasePackageManifestOverride,
} from "./case-package-manager.js"
import {
  CasePackageInstantiator,
  type CasePackageInstantiatorFaultHooks,
} from "./case-package-instantiator.js"
import { CaseScriptRunner, type WorkspaceProjectLookupItem } from "./case-runner.js"
import {
  registerM0ProbeRoutes,
  type M0ProbeRouteOptions,
} from "./m0-probe-routes.js"
import { probeSqlite } from "./sqlite-probe.js"
import { WorkerManager, type WorkerManagerOptions } from "./worker-manager.js"
import { WorkerScheduler } from "./worker-scheduler.js"
import { StudioBrandingStore } from "./branding-store.js"
import { StudioAgentSessionStore } from "./agent-session-store.js"
import {
  OpenArtifactService,
  type OpenArtifactServiceOptions,
} from "./open-artifact-service.js"
import { registerStaticWebRoutes } from "./web-static.js"
import { WorkspaceRegistry } from "./workspace-registry.js"

export interface ServerAppOptions {
  persistentWorker?: boolean
  sqlitePath?: string
  workerOptions?: WorkerManagerOptions
  workerScheduler?: WorkerScheduler
  resourceBudget?: Partial<CoreResourceBudget>
  researchExecutorAdapter?: ResearchExecutorAdapter
  aiRuntimeOptions?: Omit<
    AiRuntimeCoordinatorOptions,
    "authManager" | "getOperationRegistry" | "nowMs"
  >
  m0ProbeOptions?: M0ProbeRouteOptions
  serviceId?: string
  serviceMode?: ServiceMode
  protocolVersion?: number
  authManager?: AuthManager
  workspaceRegistry?: WorkspaceRegistry
  operationRegistry?: OperationRegistry
  viewSessionRegistry?: LiveViewSessionRegistry
  allowedImportRoots?: readonly string[]
  allowedRestoreRoots?: readonly string[]
  caseRoots?: readonly string[]
  caseBundlesDir?: string
  caseCacheDir?: string
  bundledCasePacksDir?: string
  casePackageFetchImpl?: typeof globalThis.fetch
  casePackageManifestOverrides?: readonly CasePackageManifestOverride[]
  autoPrepareDefaultCase?: boolean
  casePackageManager?: CasePackageManager
  localCliProviders?: boolean
  localCliHomeDir?: string
  localCliEnv?: NodeJS.ProcessEnv
  llmCredentialStateDir?: string
  brandingStateDir?: string
  agentSessionStateDir?: string
  openArtifactStateDir?: string
  openArtifact?: Partial<
    Omit<OpenArtifactServiceOptions, "stateDir" | "workspaceDir" | "primaryWorkspaceId" | "sessionStore">
  >
  llmFetchImpl?: typeof globalThis.fetch
  webDir?: string
  allowedEmbedOrigins?: readonly string[]
  uploadLimits?: UploadQuotaConfig
  nowMs?: () => number
  getFaultHooks?: () => StoreFaultHooks | undefined
  getProjectExportFaultHooks?: () => ProjectExportFaultHooks | undefined
  getObservationBundleFaultHooks?: () => ObservationBundleFaultHooks | undefined
  getProjectImportFaultHooks?: () => ProjectImportFaultHooks | undefined
  getWorkspaceBackupFaultHooks?: () => WorkspaceBackupFaultHooks | undefined
  getWorkspaceRestoreFaultHooks?: () => WorkspaceRestoreFaultHooks | undefined
  getCaseInstantiateFaultHooks?: () => CasePackageInstantiatorFaultHooks | undefined
  checkpointPolicy?: CheckpointPolicyOptions
  eventRetentionLimit?: number
  runEventRetentionLimit?: number
  sseKeepaliveMs?: number
  onShutdownRequested?: () => void
}

export interface ServerRuntime {
  app: Hono
  workerManager: WorkerManager
  workerScheduler: WorkerScheduler
  authManager: AuthManager
  workspaceRegistry: WorkspaceRegistry
  operationRegistry: OperationRegistry
  viewSessionRegistry: LiveViewSessionRegistry
  casePackageManager: CasePackageManager
  casePackageInstantiator: CasePackageInstantiator
  aiRuntimeCoordinator: AiRuntimeCoordinator
  agentSessionStore: StudioAgentSessionStore
  openArtifactService: OpenArtifactService
  close(): Promise<void>
}

interface SafeParseSchema<T> {
  safeParse(
    data: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: Array<{ message?: string }> } }
}

function httpStatusForSpatialError(code: ErrorCode): 400 | 422 | 502 | 503 {
  switch (code) {
    case "LIMIT_EXCEEDED":
    case "SPATIAL_MISMATCH":
      return 422
    case "WORKER_UNAVAILABLE":
      return 503
    case "WORKER_FAILED":
      return 502
    default:
      return 400
  }
}

function httpStatusForCoreError(
  code: ErrorCode,
): 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502 | 503 | 507 {
  switch (code) {
    case "UNAUTHORIZED":
      return 401
    case "PERMISSION_DENIED":
    case "VIEW_SHARE_EXPIRED_OR_CONSUMED":
    case "MODEL_PIXEL_ACCESS_DENIED":
      return 403
    case "RESOURCE_NOT_FOUND":
      return 404
    case "REVISION_CONFLICT":
    case "STALE_OBSERVATION":
    case "VERIFICATION_EVIDENCE_STALE":
    case "DUPLICATE_IMPORT_SOURCE":
    case "TARGET_WORKSPACE_NOT_EMPTY":
    case "SOURCE_WORKSPACE_NOT_QUIESCED":
    case "IDEMPOTENCY_CONFLICT":
    case "SERVICE_LOCK_CONFLICT":
    case "SERVICE_PROTOCOL_INCOMPATIBLE":
    case "CANCELLED":
      return 409
    case "CORRUPT_ASSET":
    case "MISSING_EXPORT_DEPENDENCY":
    case "SPATIAL_MISMATCH":
    case "LIMIT_EXCEEDED":
    case "UNSUPPORTED_FORMAT":
    case "UNSUPPORTED_SCHEMA_VERSION":
    case "VERIFICATION_EVIDENCE_INCOMPLETE":
      return 422
    case "INSUFFICIENT_EXPORT_CAPACITY":
      return 507
    case "WORKER_FAILED":
      return 502
    case "SERVICE_UNREACHABLE":
    case "WORKER_UNAVAILABLE":
    case "UI_SESSION_UNAVAILABLE":
      return 503
    case "INVALID_ARGUMENT":
    case "UNSUPPORTED_OPERATION":
      return 400
    default:
      return 500
  }
}

function respondError(
  c: Context,
  err: unknown,
  operationId?: string,
): Response {
  if (err instanceof AuthError) {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      ...(operationId ? { operationId } : {}),
      error: err.toApiError(),
    })
    return c.json(body, err.status)
  }
  if (err instanceof CoreStoreError) {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      ...(operationId ? { operationId } : {}),
      error: err.toApiError(),
    })
    return c.json(body, httpStatusForCoreError(err.code))
  }
  if (err instanceof SpatialValidationError) {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      ...(operationId ? { operationId } : {}),
      error: {
        code: err.code,
        message: sanitizePublicMessage(err.message, "Spatial validation failed."),
        ...(err.details ? { details: err.details } : {}),
        retryable: err.retryable,
        ...(err.suggestions ? { suggestions: err.suggestions } : {}),
      },
    })
    return c.json(body, httpStatusForSpatialError(err.code))
  }
  const body = ApiErrorResponseSchema.parse({
    ok: false,
    ...(operationId ? { operationId } : {}),
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected internal server error occurred.",
      retryable: true,
    },
  })
  return c.json(body, 500)
}

function authenticate(c: Context, authManager: AuthManager): AuthPrincipal {
  return authManager.authenticateRequest(
    {
      method: c.req.method,
      host: c.req.header("host"),
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
      secFetchSite: c.req.header("sec-fetch-site"),
      authorization: c.req.header("authorization"),
      sessionToken: c.req.header("x-ms-session"),
      cookie: c.req.header("cookie"),
    },
    c.req.url,
  )
}

async function parseJsonBody<T>(
  c: Context,
  schema: SafeParseSchema<T>,
  operationId: string,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      operationId,
      error: {
        code: "INVALID_ARGUMENT",
        message: "Request body must be valid JSON.",
        retryable: false,
      },
    })
    return { ok: false, response: c.json(body, 400) }
  }

  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      operationId,
      error: {
        code: "INVALID_ARGUMENT",
        message: sanitizePublicMessage(
          parsed.error.issues[0]?.message ?? "Request payload failed schema validation.",
          "Request payload failed schema validation.",
        ),
        retryable: false,
      },
    })
    return { ok: false, response: c.json(body, 400) }
  }

  return { ok: true, data: parsed.data }
}

type ParsedByteRangeResult =
  | { ok: true; start: number; end: number }
  | { ok: false; message: string }

function parseSingleByteRangeHeader(
  rangeHeader: string,
  totalLength: number,
): ParsedByteRangeResult {
  const trimmed = rangeHeader.trim()
  if (!trimmed.toLowerCase().startsWith("bytes=")) {
    return {
      ok: false,
      message: 'Range header must use the "bytes=" unit (e.g. bytes=0-63).',
    }
  }
  const spec = trimmed.slice(6).trim()
  if (!spec || spec.includes(",")) {
    return {
      ok: false,
      message: "Range header must specify a single contiguous byte range.",
    }
  }
  if (totalLength <= 0) {
    return {
      ok: false,
      message: "Requested byte range cannot be satisfied for an empty asset.",
    }
  }

  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match || (!match[1] && !match[2])) {
    return {
      ok: false,
      message: `Malformed byte range "${spec}". Expected bytes=<start>-<end>.`,
    }
  }

  const startRaw = match[1]
  const endRaw = match[2]

  if (!startRaw && endRaw) {
    const suffixLength = Number(endRaw)
    if (
      !Number.isSafeInteger(suffixLength) ||
      suffixLength < 1 ||
      suffixLength > totalLength
    ) {
      return {
        ok: false,
        message: `Requested suffix byte range "-${endRaw}" is out of bounds for asset length ${totalLength}.`,
      }
    }
    return {
      ok: true,
      start: totalLength - suffixLength,
      end: totalLength - 1,
    }
  }

  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalLength) {
    return {
      ok: false,
      message: `Requested byte range start ${startRaw} is out of bounds for asset length ${totalLength}.`,
    }
  }

  if (!endRaw) {
    return { ok: true, start, end: totalLength - 1 }
  }

  const end = Number(endRaw)
  if (
    !Number.isSafeInteger(end) ||
    end < start ||
    end >= totalLength
  ) {
    return {
      ok: false,
      message: `Requested byte range ${start}-${endRaw} is out of bounds for asset length ${totalLength}.`,
    }
  }

  return { ok: true, start, end }
}

function respondAuthorizedAsset(params: {
  workspaceRegistry: WorkspaceRegistry
  principal: AuthPrincipal
  workspaceId: string
  assetId: string
  requestedProjectId?: string
  rangeHeader: string | undefined
  protocolVersion: number
}): Response {
  const {
    workspaceRegistry,
    principal,
    workspaceId,
    assetId,
    requestedProjectId,
    rangeHeader,
    protocolVersion,
  } = params

  if (rangeHeader !== undefined && rangeHeader.trim() !== "") {
    const meta = workspaceRegistry.getAuthorizedAssetMetadata(
      principal,
      workspaceId,
      assetId,
      requestedProjectId,
    )
    const totalLength = meta.asset.byteLength
    const baseHeaders: Record<string, string> = {
      "Accept-Ranges": "bytes",
      "X-MS-Cache": meta.cacheStatus,
      "X-MS-Asset-Sha256": meta.asset.sha256,
      "X-MS-Protocol-Version": String(protocolVersion),
      "Cache-Control": "private, no-store",
    }

    const parsedRange = parseSingleByteRangeHeader(rangeHeader, totalLength)
    if (!parsedRange.ok) {
      const errorBody = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "asset.read",
        error: {
          code: "INVALID_ARGUMENT",
          message: parsedRange.message,
          details: {
            totalByteLength: totalLength,
          },
          retryable: false,
          suggestions: [
            totalLength > 0
              ? `Request a valid byte range within 0-${totalLength - 1} (e.g. Range: bytes=0-${Math.min(totalLength - 1, 63)}).`
              : "Omit the Range header when reading a 0-byte asset.",
          ],
        },
      })
      return new Response(JSON.stringify(errorBody), {
        status: 416,
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Range": `bytes */${totalLength}`,
        },
      })
    }

    const rangeRead = workspaceRegistry.readAuthorizedAssetRange(
      principal,
      workspaceId,
      assetId,
      parsedRange.start,
      parsedRange.end,
      requestedProjectId,
    )
    const sliceCopy = new Uint8Array(rangeRead.bytes)
    return new Response(sliceCopy, {
      status: 206,
      headers: {
        ...baseHeaders,
        "X-MS-Cache": rangeRead.cacheStatus,
        "Content-Type": rangeRead.asset.mediaType,
        "Content-Length": String(sliceCopy.byteLength),
        "Content-Range": `bytes ${rangeRead.start}-${rangeRead.end}/${rangeRead.totalByteLength}`,
      },
    })
  }

  const streamInfo = workspaceRegistry.getAuthorizedAssetStreamInfo(
    principal,
    workspaceId,
    assetId,
    requestedProjectId,
  )
  if (streamInfo.streamRecommended && existsSync(streamInfo.diskPath)) {
    const nodeStream = createReadStream(streamInfo.diskPath, {
      highWaterMark: 1024 * 1024,
    })
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
    return new Response(webStream, {
      status: 200,
      headers: {
        "Accept-Ranges": "bytes",
        "X-MS-Cache": "MISS",
        "X-MS-Asset-Sha256": streamInfo.asset.sha256,
        "X-MS-Protocol-Version": String(protocolVersion),
        "Cache-Control": "private, no-store",
        "Content-Type": streamInfo.asset.mediaType,
        "Content-Length": String(streamInfo.asset.byteLength),
      },
    })
  }

  const readResult = workspaceRegistry.readAuthorizedAsset(
    principal,
    workspaceId,
    assetId,
    requestedProjectId,
  )
  const fullBytes = new Uint8Array(readResult.bytes)
  return new Response(fullBytes, {
    status: 200,
    headers: {
      "Accept-Ranges": "bytes",
      "X-MS-Cache": readResult.cacheStatus,
      "X-MS-Asset-Sha256": readResult.asset.sha256,
      "X-MS-Protocol-Version": String(protocolVersion),
      "Cache-Control": "private, no-store",
      "Content-Type": readResult.asset.mediaType,
      "Content-Length": String(fullBytes.byteLength),
    },
  })
}

const STUDY_SEGMENTATION_CHILD_PERMISSIONS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
] as const

const STUDY_SEGMENTATION_TOKEN_TTL_MS = 30 * 60 * 1000

function parseConcreteResourceId(raw: unknown, field: string): string {
  if (typeof raw !== "string") {
    throw new CoreStoreError("INVALID_ARGUMENT", `${field} is required.`, {
      details: { field },
    })
  }
  const trimmed = raw.trim()
  const parsed = SafeIdSchema.safeParse(trimmed)
  if (
    !parsed.success ||
    trimmed.includes("*") ||
    trimmed.includes(":") ||
    trimmed === WORKSPACE_SCOPE_SENTINEL
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `${field} must be a concrete resource identifier without wildcards or scope selectors.`,
      { details: { field } },
    )
  }
  return parsed.data
}

export function createServerRuntime(options: ServerAppOptions = {}): ServerRuntime {
  const sqlitePath = options.sqlitePath ?? process.env.MS_SQLITE_PATH ?? ":memory:"
  const workerScheduler =
    options.workerScheduler ??
    new WorkerScheduler({
      resourceBudget: options.resourceBudget,
    })
  const workerManager = new WorkerManager({
    persistent: options.persistentWorker ?? false,
    scheduler: workerScheduler,
    ...options.workerOptions,
  })
  const authManager =
    options.authManager ??
    new AuthManager(options.nowMs ? { nowMs: options.nowMs } : undefined)
  const protocolVersion = options.protocolVersion ?? SERVICE_PROTOCOL_VERSION
  const workspaceRegistry =
    options.workspaceRegistry ??
    new WorkspaceRegistry({
      serviceId: options.serviceId,
      mode: options.serviceMode,
      protocolVersion,
    })
  const viewSessionRegistry =
    options.viewSessionRegistry ??
    new LiveViewSessionRegistry(options.nowMs ? { nowMs: options.nowMs } : undefined)

  let operationRegistryRef!: OperationRegistry
  const aiRuntimeCoordinator = new AiRuntimeCoordinator({
    authManager,
    getOperationRegistry: () => operationRegistryRef,
    nowMs: options.nowMs,
    ...options.aiRuntimeOptions,
  })

  const operationRegistry =
    options.operationRegistry ??
    registerDefaultCoreOperations(
      new OperationRegistry({
        resolveStore: (workspaceId) =>
          workspaceRegistry.getMountedWorkspace(workspaceId).store,
        listWorkspaceIds: () => workspaceRegistry.listWorkspaceIds(),
        onInFlightJobsChange: (count) =>
          workspaceRegistry.setInFlightJobCount(count),
        jobScheduler: workerScheduler,
        protocolVersion,
      }),
      {
        workerAdapter: workerManager,
        allowedImportRoots: options.allowedImportRoots,
        allowedRestoreRoots: options.allowedRestoreRoots,
        nowMs: options.nowMs,
        getFaultHooks: options.getFaultHooks,
        getProjectExportFaultHooks: options.getProjectExportFaultHooks,
        getObservationBundleFaultHooks: options.getObservationBundleFaultHooks,
        getProjectImportFaultHooks: options.getProjectImportFaultHooks,
        getWorkspaceBackupFaultHooks: options.getWorkspaceBackupFaultHooks,
        getWorkspaceRestoreFaultHooks: options.getWorkspaceRestoreFaultHooks,
        getActiveWorkspaceScope: () =>
          workspaceRegistry.listActiveWorkspaceScope(),
        checkpointPolicy: options.checkpointPolicy,
        resourceBudget: workerScheduler.resourceBudget,
        researchExecutorAdapter: options.researchExecutorAdapter,
        aiRuntimeAdapter: aiRuntimeCoordinator,
        viewSessionRegistry,
      },
    )
  operationRegistryRef = operationRegistry

  const eventRetentionLimit = options.eventRetentionLimit ?? 10_000
  const runEventRetentionLimit = options.runEventRetentionLimit ?? 10_000
  const sseKeepaliveMs = options.sseKeepaliveMs ?? 15_000
  const activeSseCleanups = new Set<() => void>()

  const primaryWorkspaceDir =
    workspaceRegistry.listWorkspaceIds().length > 0
      ? workspaceRegistry.getMountedWorkspace(workspaceRegistry.listWorkspaceIds()[0]!).canonicalDir
      : process.cwd()
  // Default built-in uv AI inference & case runner discovery inside Medical Spatial
  const defaultBuiltInCaseRoots = (() => {
    if (options.caseRoots !== undefined) return options.caseRoots
    const envRoots = process.env.MS_CASE_ROOTS?.trim()
    if (envRoots) {
      return envRoots
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    }
    const candidates = [
      join(process.cwd(), "examples", "liver-ai-workbench", "cases"),
      join(process.cwd(), "..", "..", "examples", "liver-ai-workbench", "cases"),
      fileURLToPath(new URL("../../../examples/liver-ai-workbench/cases", import.meta.url)),
    ]
    const found = candidates.find((p) => existsSync(join(p, "registry.json")))
    return found ? [found] : []
  })()
  const caseRunner = new CaseScriptRunner({
    caseRoots: defaultBuiltInCaseRoots,
    bundlesDir: options.caseBundlesDir ?? `${process.cwd()}/.scratch/liver-ai-bundles`,
    workspaceDir: primaryWorkspaceDir,
    repoRoot: process.cwd(),
  })

  const defaultCaseCacheDir =
    options.caseCacheDir ??
    (process.env.MS_CASE_CACHE_DIR?.trim() ||
      (workspaceRegistry.listWorkspaceIds().length > 0
        ? join(primaryWorkspaceDir, ".service", "case-packages")
        : join(process.cwd(), ".scratch", "case-packages")))
  const resolvedBundledCasePacksDir =
    options.bundledCasePacksDir ??
    (process.env.MS_BUNDLED_CASE_PACKS_DIR?.trim() || undefined)
  const autoPrepareDefaultCase =
    options.autoPrepareDefaultCase ??
    (process.env.MS_AUTO_PREPARE_DEFAULT_CASE === "1" ||
      process.env.MS_AUTO_PREPARE_DEFAULT_CASE?.toLowerCase() === "true")
  const casePackageManager =
    options.casePackageManager ??
    new CasePackageManager({
      caseCacheDir: defaultCaseCacheDir,
      ...(resolvedBundledCasePacksDir
        ? { bundledCasePacksDir: resolvedBundledCasePacksDir }
        : {}),
      ...(options.casePackageFetchImpl
        ? { fetchImpl: options.casePackageFetchImpl }
        : {}),
      ...(options.casePackageManifestOverrides
        ? { manifestOverrides: options.casePackageManifestOverrides }
        : {}),
      countAssociatedProjects: (caseId, caseVersion) => {
        let total = 0
        for (const wsId of workspaceRegistry.listWorkspaceIds()) {
          try {
            total += workspaceRegistry
              .getMountedWorkspace(wsId)
              .store.countProjectsByCaseOrigin(caseId, caseVersion)
          } catch {
            // ignore unmounted workspace during count
          }
        }
        return total
      },
      autoPrepareDefaultCase,
    })

  const casePackageInstantiator = new CasePackageInstantiator({
    casePackageManager,
    workspaceRegistry,
    operationRegistry,
    getFaultHooks: options.getCaseInstantiateFaultHooks,
  })

  const localCliEnabled =
    options.localCliProviders ??
    process.env.MS_LOCAL_CLI_PROVIDERS?.toLowerCase() !== "false"
  const llmCredentialStateDir =
    options.llmCredentialStateDir ??
    (workspaceRegistry.listWorkspaceIds().length > 0
      ? join(primaryWorkspaceDir, ".service")
      : undefined)
  const brandingStateDir =
    options.brandingStateDir ??
    llmCredentialStateDir ??
    join(primaryWorkspaceDir, ".service")
  const brandingStore = new StudioBrandingStore(brandingStateDir)
  const primaryWorkspaceId = workspaceRegistry.listWorkspaceIds()[0] ?? "default"
  const agentSessionStore = new StudioAgentSessionStore(
    options.agentSessionStateDir ?? brandingStateDir,
  )
  const openArtifactService = new OpenArtifactService({
    stateDir: options.openArtifactStateDir ?? brandingStateDir,
    workspaceDir: primaryWorkspaceDir,
    primaryWorkspaceId,
    sessionStore: agentSessionStore,
    ...(options.openArtifact ?? {}),
  })
  const agentLlmRuntime = new AgentLlmRuntime({
    localCli: {
      enabled: localCliEnabled,
      ...(options.localCliHomeDir ? { homeDir: options.localCliHomeDir } : {}),
      ...(options.localCliEnv ? { env: options.localCliEnv } : {}),
    },
    ...(llmCredentialStateDir ? { credentialStateDir: llmCredentialStateDir } : {}),
    ...(options.llmFetchImpl ? { fetchImpl: options.llmFetchImpl } : {}),
  })

  const exposeServiceIdentity =
    Boolean(options.serviceId) || Boolean(options.workspaceRegistry)

  const app = new Hono()

  // Enforce strict loopback Host header validation and protocol version negotiation on every /v1/* endpoint
  app.use("/v1/*", async (c, next) => {
    c.header("X-MS-Protocol-Version", String(protocolVersion))

    const hostHeader = c.req.header("host")
    if (!isValidLoopbackHostHeader(hostHeader, c.req.url)) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        error: {
          code: "PERMISSION_DENIED",
          message: "Rejected request with non-loopback Host header.",
          retryable: false,
          suggestions: [
            "Send requests only to loopback host 127.0.0.1, localhost, or [::1].",
          ],
        },
      })
      return c.json(body, 403)
    }

    const requestedProtocol = c.req.header("x-ms-protocol-version")?.trim()
    if (
      requestedProtocol !== undefined &&
      requestedProtocol !== "" &&
      requestedProtocol !== String(protocolVersion)
    ) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        error: {
          code: "SERVICE_PROTOCOL_INCOMPATIBLE",
          message: `Unsupported Medical Spatial protocol version "${sanitizePublicMessage(requestedProtocol, "unknown")}". Service supports protocol version ${protocolVersion}.`,
          details: {
            requestedProtocolVersion: sanitizePublicMessage(
              requestedProtocol,
              "unknown",
            ),
            supportedProtocolVersion: protocolVersion,
          },
          retryable: false,
          suggestions: [
            `Send X-MS-Protocol-Version: ${protocolVersion} or upgrade/downgrade the client to match protocol version ${protocolVersion}.`,
          ],
        },
      })
      return c.json(body, 426)
    }

    const requestedSchema = c.req.header("x-ms-schema-version")?.trim()
    if (
      requestedSchema !== undefined &&
      requestedSchema !== "" &&
      requestedSchema !== String(SCHEMA_VERSION)
    ) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        error: {
          code: "UNSUPPORTED_SCHEMA_VERSION",
          message: `Unsupported contract schema version "${sanitizePublicMessage(requestedSchema, "unknown")}". Service supports schema version ${SCHEMA_VERSION}.`,
          details: {
            requestedSchemaVersion: sanitizePublicMessage(
              requestedSchema,
              "unknown",
            ),
            supportedSchemaVersion: SCHEMA_VERSION,
          },
          retryable: false,
          suggestions: [
            `Use schema version ${SCHEMA_VERSION} or inspect GET /v1/schemas.`,
          ],
        },
      })
      return c.json(body, 426)
    }

    await next()
  })

  app.use(
    "/v1/*",
    cors({
      origin: (origin) => (isAllowedLoopbackOrigin(origin) ? origin : ""),
      allowMethods: ["GET", "POST", "PUT", "OPTIONS"],
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "X-MS-Session",
        "Idempotency-Key",
        "Last-Event-ID",
        "Range",
        "X-MS-Protocol-Version",
        "X-MS-Client-Protocol",
        "X-MS-Schema-Version",
        "X-MS-File-Name",
        "X-MS-Workspace-Id",
        "X-MS-Project-Id",
        "X-MS-Project-Name",
        "X-MS-Duplicate-Strategy",
        "X-MS-Target-Workspace-Dir",
        "X-MS-Source-Workspace-Dir",
        "X-MS-Source-Quiesced",
      ],
      exposeHeaders: [
        "X-MS-Cache",
        "X-MS-Asset-Sha256",
        "X-MS-Protocol-Version",
        "Accept-Ranges",
        "Content-Range",
        "ETag",
      ],
    }),
  )

  // Public unauthenticated discovery probe (ZERO tokens, ZERO host paths, ZERO workspace contents)
  app.get("/v1/health", async (c) => {
    const verifyImports = c.req.query("verifyImports") === "1"
    const sqlite = probeSqlite(sqlitePath)
    const worker = await workerManager.probe({ verifyImports })
    const payload = buildHealthResponse({
      sqlite,
      worker,
      scheduler: workerScheduler.getTelemetry(),
      protocolVersion,
      ...(exposeServiceIdentity
        ? {
            serviceId: options.serviceId ?? workspaceRegistry.serviceId,
            mode: options.serviceMode ?? workspaceRegistry.mode,
            workspaces: workspaceRegistry.listWorkspaceIds(),
          }
        : {}),
    })
    return c.json(payload, 200)
  })

  app.post("/v1/worker/recover", async (c) => {
    const sqlite = probeSqlite(sqlitePath)
    const worker = await workerManager.recover()
    const payload = buildHealthResponse({
      sqlite,
      worker,
      scheduler: workerScheduler.getTelemetry(),
      protocolVersion,
      ...(exposeServiceIdentity
        ? {
            serviceId: options.serviceId ?? workspaceRegistry.serviceId,
            mode: options.serviceMode ?? workspaceRegistry.mode,
            workspaces: workspaceRegistry.listWorkspaceIds(),
          }
        : {}),
    })
    return c.json(payload, 200)
  })

  // Public unauthenticated schema catalog
  app.get("/v1/schemas", (c) => {
    return c.json(
      {
        ok: true,
        operationId: "system.schemas",
        data: exportContractJsonSchemas(),
      },
      200,
    )
  })

  // --- Operation Discovery, Execution, Job Lifecycle & SSE Endpoints (MS-10) ---

  app.get("/v1/operations", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const explicitWs = c.req.query("workspaceId")?.trim() || undefined
      if (
        explicitWs !== undefined &&
        !isWorkspaceAllowed(principal, explicitWs)
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for workspace "${explicitWs}".`,
          {
            details: {
              workspaceId: explicitWs,
              operationId: "operations.list",
            },
          },
        )
      }
      const authorizedRaw = c.req.query("authorized")?.trim().toLowerCase()
      const authorizedOnly = authorizedRaw === "true" || authorizedRaw === "1"
      const viewRaw = c.req.query("view")?.trim().toLowerCase()
      if (
        viewRaw !== undefined &&
        viewRaw !== "" &&
        viewRaw !== "full" &&
        viewRaw !== "summary"
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Invalid operations view "${sanitizePublicMessage(viewRaw, "unknown")}". Expected "full" or "summary".`,
          {
            details: {
              view: sanitizePublicMessage(viewRaw, "unknown"),
              operationId: "operations.list",
            },
          },
        )
      }
      const isSummaryView = viewRaw === "summary"
      const idsRaw = c.req.query("ids")
      let requestedIdSet: Set<string> | null = null
      if (idsRaw !== undefined) {
        const parsedIds = idsRaw
          .split(",")
          .map((id) => id.trim())
          .filter((id) => id.length > 0)
        if (parsedIds.length > 256) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Query parameter 'ids' supports at most 256 operation IDs.",
            {
              details: {
                count: parsedIds.length,
                maxCount: 256,
                operationId: "operations.list",
              },
            },
          )
        }
        requestedIdSet = new Set(parsedIds)
      }

      let operations = operationRegistry.listDescriptors()
      if (authorizedOnly) {
        const inferredWs =
          explicitWs ??
          (principal.allowedWorkspaces.length === 1 &&
          principal.allowedWorkspaces[0] !== "*"
            ? principal.allowedWorkspaces[0]
            : undefined)
        const allowedIds = new Set(
          operationRegistry.listAuthorizedOperationIds(principal, inferredWs),
        )
        operations = operations.filter((op) => allowedIds.has(op.id))
      }
      if (requestedIdSet !== null) {
        operations = operations.filter((op) => requestedIdSet.has(op.id))
      }
      const responseOperations = isSummaryView
        ? operations.map((op) => ({
            id: op.id,
            version: op.version,
            description: op.description,
            mode: op.mode,
            effect: op.effect,
            permissions: op.permissions,
            idempotencyRequired: op.idempotencyRequired,
          }))
        : operations
      return c.json(
        {
          ok: true,
          operationId: "operations.list",
          data: {
            schemaVersion: SCHEMA_VERSION,
            ...(isSummaryView ? { view: "summary" as const } : {}),
            ...(authorizedOnly ? { authorizedOnly: true } : {}),
            operations: responseOperations,
          },
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "operations.list")
    }
  })

  app.get("/v1/operations/:id", (c) => {
    const opId = c.req.param("id")
    try {
      authenticate(c, authManager)
      const descriptor = operationRegistry.getDescriptor(opId)
      if (!descriptor) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Operation "${opId}" is not registered.`,
          {
            details: { operationId: opId },
            suggestions: ["Query GET /v1/operations to discover available operations."],
          },
        )
      }
      return c.json(
        {
          ok: true,
          operationId: "operations.describe",
          data: descriptor,
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, opId)
    }
  })

  app.post("/v1/operations/:id", async (c) => {
    const opId = c.req.param("id")
    try {
      const requestAuthHeaders = {
        host: c.req.header("host"),
        origin: c.req.header("origin"),
        authorization: c.req.header("authorization"),
        sessionToken: c.req.header("x-ms-session"),
        cookie: c.req.header("cookie"),
      }
      const requestUrl = c.req.url
      const principal = authManager.authenticateRequest(
        requestAuthHeaders,
        requestUrl,
      )
      const parsed = await parseJsonBody(c, OperationExecuteRequestSchema, opId)
      if (!parsed.ok) return parsed.response

      const headerIdempotencyKey = c.req.header("idempotency-key")?.trim()
      const execution = await operationRegistry.execute({
        operationId: opId,
        principal,
        workspaceId: parsed.data.workspaceId,
        projectId: parsed.data.projectId,
        idempotencyKey: parsed.data.idempotencyKey ?? headerIdempotencyKey,
        expectedLatestRevision: parsed.data.expectedLatestRevision,
        input: parsed.data.input,
        assertPublishAuthorized: () => {
          let livePrincipal: AuthPrincipal
          try {
            livePrincipal = authManager.authenticateRequest(
              requestAuthHeaders,
              requestUrl,
            )
            const descriptor = operationRegistry.getDescriptor(opId)
            if (descriptor) {
              for (const perm of descriptor.permissions) {
                assertWorkspacePermission(
                  livePrincipal,
                  parsed.data.workspaceId,
                  perm,
                )
              }
            }
            if (
              parsed.data.projectId &&
              !isProjectAllowed(
                livePrincipal,
                parsed.data.workspaceId,
                parsed.data.projectId,
              )
            ) {
              throw new AuthError(
                403,
                "PERMISSION_DENIED",
                `Principal "${livePrincipal.actorId}" is not authorized for project "${parsed.data.projectId}" in workspace "${parsed.data.workspaceId}".`,
                {
                  details: {
                    workspaceId: parsed.data.workspaceId,
                    projectId: parsed.data.projectId,
                  },
                },
              )
            }
          } catch (authErr) {
            if (authErr instanceof AuthError) {
              throw new CoreStoreError(authErr.code, authErr.message, {
                retryable: false,
                details: authErr.details,
                suggestions: authErr.suggestions,
              })
            }
            throw authErr
          }
        },
      })

      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, opId)
    }
  })

  app.post("/v1/observations/bundle", async (c) => {
    const opId = "observation.bundle"
    try {
      const requestAuthHeaders = {
        host: c.req.header("host"),
        origin: c.req.header("origin"),
        authorization: c.req.header("authorization"),
        sessionToken: c.req.header("x-ms-session"),
        cookie: c.req.header("cookie"),
      }
      const requestUrl = c.req.url
      const principal = authManager.authenticateRequest(
        requestAuthHeaders,
        requestUrl,
      )
      let rawBody: unknown
      try {
        rawBody = await c.req.json()
      } catch {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Request body must be valid JSON.",
        )
      }
      if (rawBody === null || typeof rawBody !== "object") {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Request body must be a JSON object.",
        )
      }
      const bodyObj = rawBody as Record<string, unknown>
      const normalizedEnvelope =
        "input" in bodyObj
          ? bodyObj
          : (() => {
              const { workspaceId, projectId, idempotencyKey, ...restInput } =
                bodyObj
              return {
                workspaceId,
                projectId,
                ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
                input: restInput,
              }
            })()
      const parsed = OperationExecuteRequestSchema.safeParse(normalizedEnvelope)
      if (!parsed.success) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          sanitizePublicMessage(
            parsed.error.issues[0]?.message ??
              "Request payload failed schema validation.",
            "Request payload failed schema validation.",
          ),
        )
      }
      const execution = await operationRegistry.execute({
        operationId: opId,
        principal,
        workspaceId: parsed.data.workspaceId,
        projectId: parsed.data.projectId,
        idempotencyKey: parsed.data.idempotencyKey,
        expectedLatestRevision: parsed.data.expectedLatestRevision,
        input: parsed.data.input,
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, opId)
    }
  })

  app.get("/v1/jobs/:jobId", (c) => {
    const jobId = c.req.param("jobId")
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim() || undefined
      const job = operationRegistry.getJob({
        principal,
        jobId,
        workspaceId,
      })
      return c.json(
        {
          ok: true,
          operationId: "jobs.get",
          data: job,
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "jobs.get")
    }
  })

  app.post("/v1/jobs/:jobId/cancel", async (c) => {
    const jobId = c.req.param("jobId")
    try {
      const principal = authenticate(c, authManager)
      let workspaceId = c.req.query("workspaceId")?.trim() || undefined
      if (!workspaceId) {
        const contentType = c.req.header("content-type") ?? ""
        if (contentType.includes("application/json")) {
          try {
            const body = (await c.req.json()) as { workspaceId?: unknown }
            if (typeof body?.workspaceId === "string" && body.workspaceId.trim()) {
              workspaceId = body.workspaceId.trim()
            }
          } catch {
            // optional body
          }
        }
      }
      const job = operationRegistry.cancelJob({
        principal,
        jobId,
        workspaceId,
      })
      return c.json(
        {
          ok: true,
          operationId: "jobs.cancel",
          data: job,
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "jobs.cancel")
    }
  })

  app.get("/v1/events", (c) => {
    try {
      const requestAuthHeaders = {
        host: c.req.header("host"),
        origin: c.req.header("origin"),
        authorization: c.req.header("authorization"),
        sessionToken: c.req.header("x-ms-session"),
        cookie: c.req.header("cookie"),
      }
      const requestUrl = c.req.url
      let livePrincipal = authManager.authenticateRequest(
        requestAuthHeaders,
        requestUrl,
      )
      const workspaceId = c.req.query("workspaceId")?.trim()
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter workspaceId is required for GET /v1/events.",
          { details: { field: "workspaceId" } },
        )
      }

      assertWorkspacePermission(
        livePrincipal,
        workspaceId,
        SERVICE_PERMISSIONS.EVENTS_READ,
      )

      const projectId = c.req.query("projectId")?.trim() || undefined
      if (projectId && !isProjectAllowed(livePrincipal, workspaceId, projectId)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${livePrincipal.actorId}" is not authorized to stream events for project "${projectId}".`,
          { details: { workspaceId, projectId } },
        )
      }

      const runIdFilter = c.req.query("runId")?.trim() || undefined
      const mountedForFilter = workspaceRegistry.getMountedWorkspace(workspaceId)
      if (runIdFilter) {
        const targetRun = mountedForFilter.store.getResearchRun(runIdFilter)
        if (!targetRun) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Research run "${runIdFilter}" does not exist.`,
            { details: { reason: "RUN_NOT_FOUND", runId: runIdFilter } },
          )
        }
        if (projectId && targetRun.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Research run "${runIdFilter}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_RUN",
                runId: runIdFilter,
                projectId,
              },
            },
          )
        }
        if (!isProjectAllowed(livePrincipal, workspaceId, targetRun.projectId)) {
          throw new AuthError(
            403,
            "PERMISSION_DENIED",
            `Principal "${livePrincipal.actorId}" is not authorized to stream events for research run "${runIdFilter}".`,
            { details: { workspaceId, runId: runIdFilter } },
          )
        }
        assertRunAuthorizedForPrincipal({
          principal: livePrincipal,
          store: mountedForFilter.store,
          projectId: targetRun.projectId,
          run: targetRun,
          actionVerb: "stream events for",
        })
      }

      const rawCursor =
        c.req.header("last-event-id")?.trim() ||
        c.req.query("afterSeq")?.trim() ||
        c.req.query("afterSequence")?.trim()
      let requestedAfterSeq: number | undefined
      if (rawCursor !== undefined && rawCursor !== "") {
        const parsedSeq = Number(rawCursor)
        if (!Number.isInteger(parsedSeq) || parsedSeq < 0) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Event sequence cursor (Last-Event-ID / afterSeq) must be a non-negative integer.",
            { details: { field: "afterSeq" } },
          )
        }
        requestedAfterSeq = parsedSeq
      }

      const maxEventsRaw = c.req.query("maxEvents")?.trim()
      let maxEvents: number | undefined
      if (maxEventsRaw !== undefined && maxEventsRaw !== "") {
        const parsedMax = Number(maxEventsRaw)
        if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 10_000) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "maxEvents must be an integer between 1 and 10000.",
            { details: { field: "maxEvents" } },
          )
        }
        maxEvents = parsedMax
      }

      const follow = c.req.query("follow") !== "0"
      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)

      const revalidateLiveAuth = ():
        | { ok: true; principal: AuthPrincipal }
        | { ok: false; code: "UNAUTHORIZED" | "PERMISSION_DENIED"; message: string } => {
        try {
          const fresh = authManager.authenticateRequest(
            requestAuthHeaders,
            requestUrl,
          )
          assertWorkspacePermission(
            fresh,
            workspaceId,
            SERVICE_PERMISSIONS.EVENTS_READ,
          )
          if (projectId && !isProjectAllowed(fresh, workspaceId, projectId)) {
            return {
              ok: false,
              code: "PERMISSION_DENIED",
              message: `Principal "${fresh.actorId}" is no longer authorized for project "${projectId}".`,
            }
          }
          if (runIdFilter) {
            const targetRun = mounted.store.getResearchRun(runIdFilter)
            if (!targetRun) {
              return {
                ok: false,
                code: "PERMISSION_DENIED",
                message: `Research run "${runIdFilter}" is no longer accessible.`,
              }
            }
            if (!isProjectAllowed(fresh, workspaceId, targetRun.projectId)) {
              return {
                ok: false,
                code: "PERMISSION_DENIED",
                message: `Principal "${fresh.actorId}" is no longer authorized for research run "${runIdFilter}".`,
              }
            }
            try {
              assertRunAuthorizedForPrincipal({
                principal: fresh,
                store: mounted.store,
                projectId: targetRun.projectId,
                run: targetRun,
                actionVerb: "stream events for",
              })
            } catch (runAuthErr) {
              return {
                ok: false,
                code: "PERMISSION_DENIED",
                message:
                  runAuthErr instanceof Error
                    ? runAuthErr.message
                    : "Run authorization is no longer valid.",
              }
            }
          }
          livePrincipal = fresh
          return { ok: true, principal: fresh }
        } catch (authErr) {
          if (authErr instanceof AuthError) {
            return {
              ok: false,
              code: authErr.code,
              message: authErr.message,
            }
          }
          return {
            ok: false,
            code: "UNAUTHORIZED",
            message: "Event stream authorization is no longer valid.",
          }
        }
      }

      const isEventAuthorized = (
        evt: WorkspaceEvent,
        activePrincipal: AuthPrincipal,
      ): boolean => {
        if (projectId && evt.projectId !== projectId) return false
        if (runIdFilter) {
          const evtRunId =
            typeof evt.payload.runId === "string" ? evt.payload.runId : null
          if (evtRunId !== runIdFilter) return false
        }
        const isAdmin = hasPermission(
          activePrincipal,
          SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
        )
        if (evt.projectId === null) {
          if (isAdmin) return true
          const isUnscopedOperator =
            hasPermission(activePrincipal, SERVICE_PERMISSIONS.WORKSPACE_WRITE) &&
            !(
              typeof activePrincipal.commentGrantId === "string" &&
              activePrincipal.commentGrantId.trim().length > 0
            ) &&
            !Array.isArray(activePrincipal.allowedSegments) &&
            !activePrincipal.actorId.startsWith("ai-worker-child-") &&
            !activePrincipal.actorId.startsWith("uv-study-segment-")
          if (
            isUnscopedOperator &&
            (evt.eventType.startsWith("job.") || evt.eventType.startsWith("ai."))
          ) {
            return true
          }
          return false
        }
        if (!isProjectAllowed(activePrincipal, workspaceId, evt.projectId)) {
          return false
        }
        if (
          typeof activePrincipal.commentGrantId === "string" &&
          activePrincipal.commentGrantId.trim().length > 0
        ) {
          const grant = mounted.store.getCommentGrant(
            activePrincipal.commentGrantId.trim(),
          )
          if (
            !grant ||
            grant.status !== "active" ||
            evt.projectId !== grant.projectId
          ) {
            return false
          }
          if (evt.eventType.startsWith("comment.")) {
            const evtCommentId =
              typeof evt.payload.commentId === "string"
                ? evt.payload.commentId
                : null
            const evtGrantId =
              typeof evt.payload.grantId === "string"
                ? evt.payload.grantId
                : null
            if (evtCommentId !== grant.commentId) return false
            if (evtGrantId !== null && evtGrantId !== grant.grantId) return false
          }
          if (evt.eventType.startsWith("run.")) {
            const evtGrantId =
              typeof evt.payload.commentGrantId === "string"
                ? evt.payload.commentGrantId
                : null
            if (evtGrantId !== grant.grantId) return false
          }
        }
        if (
          evt.eventType.startsWith("run.") &&
          Array.isArray(activePrincipal.allowedSegments)
        ) {
          const evtRunId =
            typeof evt.payload.runId === "string" ? evt.payload.runId : null
          if (evtRunId) {
            const run = mounted.store.getResearchRun(evtRunId)
            if (!run) return false
            try {
              assertRunAuthorizedForPrincipal({
                principal: activePrincipal,
                store: mounted.store,
                projectId: run.projectId,
                run,
                actionVerb: "stream events for",
              })
            } catch {
              return false
            }
          }
        }
        return true
      }

      const toSseEnvelope = (evt: WorkspaceEvent) =>
        SseEventEnvelopeSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          sequence: evt.sequence,
          eventType: evt.eventType,
          workspaceId: evt.workspaceId,
          projectId: evt.projectId,
          jobId:
            typeof evt.payload.jobId === "string" ? evt.payload.jobId : null,
          operationId: evt.operationId,
          actorId: evt.actorId,
          createdAt: evt.createdAt,
          payload: evt.payload,
        })

      const encoder = new TextEncoder()
      let cleanupFn: (() => void) | null = null

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false
          let emittedCount = 0
          let lastSentSeq = 0
          let unsubscribe: (() => void) | null = null
          let unsubscribeAuth: (() => void) | null = null
          let keepaliveTimer: ReturnType<typeof setInterval> | null = null
          let expiryTimer: ReturnType<typeof setTimeout> | null = null

          const closeStream = () => {
            if (closed) return
            closed = true
            if (unsubscribe) {
              unsubscribe()
              unsubscribe = null
            }
            if (unsubscribeAuth) {
              unsubscribeAuth()
              unsubscribeAuth = null
            }
            if (keepaliveTimer) {
              clearInterval(keepaliveTimer)
              keepaliveTimer = null
            }
            if (expiryTimer) {
              clearTimeout(expiryTimer)
              expiryTimer = null
            }
            if (cleanupFn) {
              activeSseCleanups.delete(cleanupFn)
              cleanupFn = null
            }
            try {
              controller.close()
            } catch {
              // stream already closed
            }
          }

          cleanupFn = closeStream
          activeSseCleanups.add(closeStream)
          c.req.raw.signal.addEventListener("abort", closeStream, { once: true })

          const pushFrame = (eventName: string, id: number, data: unknown) => {
            if (closed) return
            const frame = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
            controller.enqueue(encoder.encode(frame))
            emittedCount += 1
            if (maxEvents !== undefined && emittedCount >= maxEvents) {
              closeStream()
            }
          }

          const closeOnAuthRevoked = (
            code: "UNAUTHORIZED" | "PERMISSION_DENIED",
            message: string,
          ) => {
            if (closed) return
            try {
              const payload = {
                schemaVersion: SCHEMA_VERSION,
                code,
                message: sanitizePublicMessage(
                  message,
                  "SSE stream closed due to authorization change.",
                ),
              }
              controller.enqueue(
                encoder.encode(
                  `event: error\ndata: ${JSON.stringify(payload)}\n\n`,
                ),
              )
            } catch {
              // ignore enqueue error on closing stream
            }
            closeStream()
          }

          // Live auth-change enforcement: immediately close stream if token revoked or scope removed!
          if (follow) {
            unsubscribeAuth = authManager.subscribeAuthChanges(() => {
              if (closed) return
              const checked = revalidateLiveAuth()
              if (!checked.ok) {
                closeOnAuthRevoked(checked.code, checked.message)
              }
            })
          }

          // Subscribe before reading snapshot so live events emitted during catch-up are buffered
          const bufferedLive: WorkspaceEvent[] = []
          let catchingUp = true
          if (follow) {
            unsubscribe = mounted.store.subscribeEvents((evt) => {
              if (closed) return
              const checked = revalidateLiveAuth()
              if (!checked.ok) {
                closeOnAuthRevoked(checked.code, checked.message)
                return
              }
              if (!isEventAuthorized(evt, checked.principal)) return
              if (catchingUp) {
                bufferedLive.push(evt)
                return
              }
              if (evt.sequence <= lastSentSeq) return
              lastSentSeq = evt.sequence
              pushFrame("workspace.event", evt.sequence, toSseEnvelope(evt))
            })
          }

          const windowInfo =
            mounted.store.getEventSequenceWindow(eventRetentionLimit)
          const hasSequenceGap =
            requestedAfterSeq !== undefined &&
            windowInfo.latestSeq > 0 &&
            requestedAfterSeq < windowInfo.earliestRetainedSeq - 1
          const isSequenceAhead =
            requestedAfterSeq !== undefined &&
            requestedAfterSeq > windowInfo.latestSeq

          if (hasSequenceGap || isSequenceAhead) {
            const isAdmin = hasPermission(
              livePrincipal,
              SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
            )
            const allowedProjectIds =
              projectId !== undefined
                ? [projectId]
                : isAdmin
                  ? undefined
                  : mounted.store
                      .listProjects()
                      .map((p) => p.projectId)
                      .filter((pid) =>
                        isProjectAllowed(livePrincipal, workspaceId, pid),
                      )
            const authorizedJobs = mounted.store.listJobs({
              ...(projectId
                ? { projectId }
                : allowedProjectIds !== undefined
                  ? { projectIds: allowedProjectIds }
                  : {}),
              limit: 50,
            })
            const activeJobs = authorizedJobs.filter(
              (j) =>
                j.status === "queued" ||
                j.status === "running" ||
                j.status === "validating" ||
                j.status === "cancelling",
            )
            const snapshot = SseResyncSnapshotSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              reason: hasSequenceGap ? "sequence_gap" : "sequence_ahead",
              requestedAfterSeq: requestedAfterSeq ?? 0,
              earliestRetainedSeq: windowInfo.earliestRetainedSeq,
              latestSeq: windowInfo.latestSeq,
              workspaceId,
              projectId: projectId ?? null,
              activeJobs,
              recentJobs: authorizedJobs,
              generatedAt: new Date().toISOString(),
            })
            lastSentSeq = windowInfo.latestSeq
            pushFrame("resync", windowInfo.latestSeq, snapshot)
          } else {
            const startAfter =
              requestedAfterSeq !== undefined
                ? requestedAfterSeq
                : Math.max(0, windowInfo.earliestRetainedSeq - 1)
            const replayEvents = mounted.store
              .listEvents({
                ...(projectId ? { projectId } : {}),
                afterSequence: startAfter,
              })
              .filter((evt) => isEventAuthorized(evt, livePrincipal))

            for (const evt of replayEvents) {
              if (closed) break
              if (evt.sequence <= lastSentSeq) continue
              lastSentSeq = evt.sequence
              pushFrame("workspace.event", evt.sequence, toSseEnvelope(evt))
            }
          }

          catchingUp = false
          for (const evt of bufferedLive) {
            if (closed) break
            const checked = revalidateLiveAuth()
            if (!checked.ok) {
              closeOnAuthRevoked(checked.code, checked.message)
              break
            }
            if (!isEventAuthorized(evt, checked.principal)) continue
            if (evt.sequence <= lastSentSeq) continue
            lastSentSeq = evt.sequence
            pushFrame("workspace.event", evt.sequence, toSseEnvelope(evt))
          }

          if (!follow) {
            closeStream()
            return
          }

          if (!closed) {
            if (livePrincipal.expiresAt) {
              const nowMs = (options.nowMs ?? (() => Date.now()))()
              const remainingMs = Date.parse(livePrincipal.expiresAt) - nowMs
              if (Number.isFinite(remainingMs)) {
                expiryTimer = setTimeout(
                  () => {
                    if (closed) return
                    const checked = revalidateLiveAuth()
                    if (!checked.ok) {
                      closeOnAuthRevoked(checked.code, checked.message)
                    }
                  },
                  Math.max(1, Math.min(remainingMs + 5, 2_147_483_647)),
                )
                expiryTimer.unref?.()
              }
            }
            keepaliveTimer = setInterval(() => {
              if (closed) return
              const checked = revalidateLiveAuth()
              if (!checked.ok) {
                closeOnAuthRevoked(checked.code, checked.message)
                return
              }
              try {
                controller.enqueue(encoder.encode(": keepalive\n\n"))
              } catch {
                closeStream()
              }
            }, sseKeepaliveMs)
            keepaliveTimer.unref?.()
          }
        },
        cancel() {
          cleanupFn?.()
        },
      })

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "X-MS-Protocol-Version": String(protocolVersion),
        },
      })
    } catch (err) {
      return respondError(c, err, "events.stream")
    }
  })

  // --- Research Run Per-Run SSE Stream (MS-38 / RUN-01.a) ---

  app.get("/v1/runs/:runId/events", (c) => {
    const runId = c.req.param("runId")?.trim()
    try {
      const requestAuthHeaders = {
        host: c.req.header("host"),
        origin: c.req.header("origin"),
        authorization: c.req.header("authorization"),
        sessionToken: c.req.header("x-ms-session"),
        cookie: c.req.header("cookie"),
      }
      const requestUrl = c.req.url
      let livePrincipal = authManager.authenticateRequest(
        requestAuthHeaders,
        requestUrl,
      )
      const workspaceId = c.req.query("workspaceId")?.trim()
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter workspaceId is required for GET /v1/runs/:runId/events.",
          { details: { field: "workspaceId" } },
        )
      }
      if (!runId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Path parameter runId is required for GET /v1/runs/:runId/events.",
          { details: { field: "runId" } },
        )
      }

      assertWorkspacePermission(
        livePrincipal,
        workspaceId,
        SERVICE_PERMISSIONS.EVENTS_READ,
      )

      const requestedProjectId = c.req.query("projectId")?.trim() || undefined
      if (
        requestedProjectId &&
        !isProjectAllowed(livePrincipal, workspaceId, requestedProjectId)
      ) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${livePrincipal.actorId}" is not authorized to stream events for project "${requestedProjectId}".`,
          { details: { workspaceId, projectId: requestedProjectId } },
        )
      }

      const rawCursor =
        c.req.header("last-event-id")?.trim() ||
        c.req.query("afterSeq")?.trim() ||
        c.req.query("afterSequence")?.trim()
      let requestedAfterSeq: number | undefined
      if (rawCursor !== undefined && rawCursor !== "") {
        const parsedSeq = Number(rawCursor)
        if (!Number.isInteger(parsedSeq) || parsedSeq < 0) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Run event sequence cursor (Last-Event-ID / afterSeq) must be a non-negative integer.",
            { details: { field: "afterSeq" } },
          )
        }
        requestedAfterSeq = parsedSeq
      }

      const maxEventsRaw = c.req.query("maxEvents")?.trim()
      let maxEvents: number | undefined
      if (maxEventsRaw !== undefined && maxEventsRaw !== "") {
        const parsedMax = Number(maxEventsRaw)
        if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 10_000) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "maxEvents must be an integer between 1 and 10000.",
            { details: { field: "maxEvents" } },
          )
        }
        maxEvents = parsedMax
      }

      const retentionRaw = c.req.query("retentionLimit")?.trim()
      let effectiveRetentionLimit = runEventRetentionLimit
      if (retentionRaw !== undefined && retentionRaw !== "") {
        const parsedRetention = Number(retentionRaw)
        if (
          !Number.isInteger(parsedRetention) ||
          parsedRetention < 1 ||
          parsedRetention > 10_000
        ) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "retentionLimit must be an integer between 1 and 10000.",
            { details: { field: "retentionLimit" } },
          )
        }
        effectiveRetentionLimit = Math.min(
          runEventRetentionLimit,
          parsedRetention,
        )
      }

      const follow = c.req.query("follow") !== "0"
      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const initialRun = mounted.store.getResearchRun(runId)
      if (!initialRun) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId } },
        )
      }
      if (requestedProjectId && initialRun.projectId !== requestedProjectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Research run "${runId}" does not belong to project "${requestedProjectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_RUN",
              runId,
              projectId: requestedProjectId,
            },
          },
        )
      }
      if (!isProjectAllowed(livePrincipal, workspaceId, initialRun.projectId)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${livePrincipal.actorId}" is not authorized to stream events for research run "${runId}".`,
          { details: { workspaceId, runId, projectId: initialRun.projectId } },
        )
      }
      assertRunAuthorizedForPrincipal({
        principal: livePrincipal,
        store: mounted.store,
        projectId: initialRun.projectId,
        run: initialRun,
        actionVerb: "stream events for",
      })

      const targetProjectId = initialRun.projectId

      const revalidateLiveRunAuth = (
        evt?: ResearchRunEventRecord,
      ):
        | { ok: true; principal: AuthPrincipal }
        | {
            ok: false
            code: "UNAUTHORIZED" | "PERMISSION_DENIED"
            message: string
          } => {
        try {
          const fresh = authManager.authenticateRequest(
            requestAuthHeaders,
            requestUrl,
          )
          assertWorkspacePermission(
            fresh,
            workspaceId,
            SERVICE_PERMISSIONS.EVENTS_READ,
          )
          if (!isProjectAllowed(fresh, workspaceId, targetProjectId)) {
            return {
              ok: false,
              code: "PERMISSION_DENIED",
              message: `Principal "${fresh.actorId}" is no longer authorized for project "${targetProjectId}".`,
            }
          }
          const latestRun = mounted.store.getResearchRun(runId)
          if (!latestRun) {
            return {
              ok: false,
              code: "PERMISSION_DENIED",
              message: `Research run "${runId}" is no longer accessible.`,
            }
          }
          assertRunAuthorizedForPrincipal({
            principal: fresh,
            store: mounted.store,
            projectId: targetProjectId,
            run: latestRun,
            actionVerb: "stream events for",
          })
          if (evt) {
            assertRunEventAuthorizedForPrincipal({
              principal: fresh,
              store: mounted.store,
              projectId: targetProjectId,
              event: evt,
              actionVerb: "stream events for",
            })
          }
          livePrincipal = fresh
          return { ok: true, principal: fresh }
        } catch (authErr) {
          if (authErr instanceof AuthError) {
            return {
              ok: false,
              code: authErr.code,
              message: authErr.message,
            }
          }
          if (authErr instanceof CoreStoreError) {
            return {
              ok: false,
              code:
                authErr.code === "UNAUTHORIZED"
                  ? "UNAUTHORIZED"
                  : "PERMISSION_DENIED",
              message: authErr.message,
            }
          }
          return {
            ok: false,
            code: "UNAUTHORIZED",
            message: "Run event stream authorization is no longer valid.",
          }
        }
      }

      const toRunSseEnvelope = (evt: ResearchRunEventRecord) =>
        RunSseEventEnvelopeSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          runId: evt.runId,
          workspaceId: evt.workspaceId,
          projectId: evt.projectId,
          seq: evt.seq,
          workspaceEventSeq: evt.workspaceEventSeq,
          event: evt,
        })

      const encoder = new TextEncoder()
      let cleanupFn: (() => void) | null = null

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false
          let emittedCount = 0
          let lastSentSeq = 0
          let unsubscribeRun: (() => void) | null = null
          let unsubscribeWorkspace: (() => void) | null = null
          let unsubscribeAuth: (() => void) | null = null
          let keepaliveTimer: ReturnType<typeof setInterval> | null = null
          let expiryTimer: ReturnType<typeof setTimeout> | null = null

          const closeStream = () => {
            if (closed) return
            closed = true
            if (unsubscribeRun) {
              unsubscribeRun()
              unsubscribeRun = null
            }
            if (unsubscribeWorkspace) {
              unsubscribeWorkspace()
              unsubscribeWorkspace = null
            }
            if (unsubscribeAuth) {
              unsubscribeAuth()
              unsubscribeAuth = null
            }
            if (keepaliveTimer) {
              clearInterval(keepaliveTimer)
              keepaliveTimer = null
            }
            if (expiryTimer) {
              clearTimeout(expiryTimer)
              expiryTimer = null
            }
            if (cleanupFn) {
              activeSseCleanups.delete(cleanupFn)
              cleanupFn = null
            }
            try {
              controller.close()
            } catch {
              // stream already closed
            }
          }

          cleanupFn = closeStream
          activeSseCleanups.add(closeStream)
          c.req.raw.signal.addEventListener("abort", closeStream, { once: true })

          const pushFrame = (eventName: string, id: number, data: unknown) => {
            if (closed) return
            const frame = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
            controller.enqueue(encoder.encode(frame))
            emittedCount += 1
            if (maxEvents !== undefined && emittedCount >= maxEvents) {
              closeStream()
            }
          }

          const closeOnAuthRevoked = (
            code: "UNAUTHORIZED" | "PERMISSION_DENIED",
            message: string,
          ) => {
            if (closed) return
            try {
              const payload = {
                schemaVersion: SCHEMA_VERSION,
                code,
                message: sanitizePublicMessage(
                  message,
                  "Run SSE stream closed due to authorization change.",
                ),
              }
              controller.enqueue(
                encoder.encode(
                  `event: error\ndata: ${JSON.stringify(payload)}\n\n`,
                ),
              )
            } catch {
              // ignore enqueue error on closing stream
            }
            closeStream()
          }

          if (follow) {
            unsubscribeAuth = authManager.subscribeAuthChanges(() => {
              if (closed) return
              const checked = revalidateLiveRunAuth()
              if (!checked.ok) {
                closeOnAuthRevoked(checked.code, checked.message)
              }
            })
            // Immediately close grant-scoped run SSE streams when the bound comment delivery/grant is cancelled!
            unsubscribeWorkspace = mounted.store.subscribeEvents((wsEvt) => {
              if (closed) return
              if (wsEvt.eventType === "comment.delivery.cancelled") {
                const checked = revalidateLiveRunAuth()
                if (!checked.ok) {
                  closeOnAuthRevoked(checked.code, checked.message)
                }
              }
            })
          }

          const bufferedLive: ResearchRunEventRecord[] = []
          let catchingUp = true
          if (follow) {
            unsubscribeRun = mounted.store.subscribeRunEvents(runId, (evt) => {
              if (closed) return
              const checked = revalidateLiveRunAuth(evt)
              if (!checked.ok) {
                closeOnAuthRevoked(checked.code, checked.message)
                return
              }
              if (catchingUp) {
                bufferedLive.push(evt)
                return
              }
              if (evt.seq <= lastSentSeq) return
              lastSentSeq = evt.seq
              pushFrame("run.event", evt.seq, toRunSseEnvelope(evt))
            })
          }

          const windowInfo = mounted.store.getRunEventSequenceWindow(
            runId,
            effectiveRetentionLimit,
          )
          const hasSequenceGap =
            requestedAfterSeq !== undefined &&
            windowInfo.latestSeq > 0 &&
            requestedAfterSeq < windowInfo.earliestRetainedSeq - 1
          const isSequenceAhead =
            requestedAfterSeq !== undefined &&
            requestedAfterSeq > windowInfo.latestSeq

          if (hasSequenceGap || isSequenceAhead) {
            const snapshot = mounted.store.buildResearchRunSnapshot(runId, {
              includeEvents: true,
              afterSeq: 0,
              retentionLimit: effectiveRetentionLimit,
              limit: 10_000,
            })
            if (!snapshot) {
              closeOnAuthRevoked(
                "PERMISSION_DENIED",
                `Research run "${runId}" is no longer available.`,
              )
              return
            }
            const resyncPayload = RunSseResyncSnapshotSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              resyncRequired: true,
              reason: hasSequenceGap ? "sequence_gap" : "sequence_ahead",
              runId,
              workspaceId,
              projectId: targetProjectId,
              requestedAfterSeq: requestedAfterSeq ?? 0,
              earliestRetainedSeq: windowInfo.earliestRetainedSeq,
              latestSeq: windowInfo.latestSeq,
              snapshot,
              generatedAt: new Date(
                (options.nowMs ?? (() => Date.now()))(),
              ).toISOString(),
            })
            lastSentSeq = windowInfo.latestSeq
            pushFrame("resync_required", windowInfo.latestSeq, resyncPayload)
          } else {
            const startAfter =
              requestedAfterSeq !== undefined
                ? requestedAfterSeq
                : Math.max(0, windowInfo.earliestRetainedSeq - 1)
            const replayEvents = mounted.store.listResearchRunEvents(runId, {
              afterSeq: startAfter,
              minSeq: Math.max(1, windowInfo.earliestRetainedSeq),
              limit: 10_000,
            })

            for (const evt of replayEvents) {
              if (closed) break
              const checked = revalidateLiveRunAuth(evt)
              if (!checked.ok) {
                closeOnAuthRevoked(checked.code, checked.message)
                break
              }
              if (evt.seq <= lastSentSeq) continue
              lastSentSeq = evt.seq
              pushFrame("run.event", evt.seq, toRunSseEnvelope(evt))
            }
          }

          catchingUp = false
          for (const evt of bufferedLive) {
            if (closed) break
            const checked = revalidateLiveRunAuth(evt)
            if (!checked.ok) {
              closeOnAuthRevoked(checked.code, checked.message)
              break
            }
            if (evt.seq <= lastSentSeq) continue
            lastSentSeq = evt.seq
            pushFrame("run.event", evt.seq, toRunSseEnvelope(evt))
          }

          if (!follow) {
            closeStream()
            return
          }

          if (!closed) {
            if (livePrincipal.expiresAt) {
              const nowMs = (options.nowMs ?? (() => Date.now()))()
              const remainingMs = Date.parse(livePrincipal.expiresAt) - nowMs
              if (Number.isFinite(remainingMs)) {
                expiryTimer = setTimeout(
                  () => {
                    if (closed) return
                    const checked = revalidateLiveRunAuth()
                    if (!checked.ok) {
                      closeOnAuthRevoked(checked.code, checked.message)
                    }
                  },
                  Math.max(1, Math.min(remainingMs + 5, 2_147_483_647)),
                )
                expiryTimer.unref?.()
              }
            }
            keepaliveTimer = setInterval(() => {
              if (closed) return
              const checked = revalidateLiveRunAuth()
              if (!checked.ok) {
                closeOnAuthRevoked(checked.code, checked.message)
                return
              }
              try {
                controller.enqueue(encoder.encode(": keepalive\n\n"))
              } catch {
                closeStream()
              }
            }, sseKeepaliveMs)
            keepaliveTimer.unref?.()
          }
        },
        cancel() {
          cleanupFn?.()
        },
      })

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "X-MS-Protocol-Version": String(protocolVersion),
        },
      })
    } catch (err) {
      return respondError(c, err, "runs.events.stream")
    }
  })

  // --- Streaming Upload Staging Endpoints (§9.2 / MS-12) ---

  const resolveUploadSessionAndStore = (params: {
    principal: AuthPrincipal
    uploadSessionId: string
    workspaceId?: string
    projectId?: string
  }) => {
    if (
      params.workspaceId &&
      !isWorkspaceAllowed(params.principal, params.workspaceId)
    ) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${params.principal.actorId}" is not authorized for workspace "${params.workspaceId}".`,
        {
          details: {
            workspaceId: params.workspaceId,
            uploadSessionId: params.uploadSessionId,
          },
        },
      )
    }

    const candidateWorkspaceIds = params.workspaceId
      ? [params.workspaceId]
      : workspaceRegistry.listWorkspaceIds()

    for (const wsId of candidateWorkspaceIds) {
      let mounted
      try {
        mounted = workspaceRegistry.getMountedWorkspace(wsId)
      } catch {
        if (params.workspaceId) throw new CoreStoreError("RESOURCE_NOT_FOUND", `Workspace "${wsId}" is not hosted by this Core service.`, { details: { workspaceId: wsId } })
        continue
      }
      const session = readUploadSessionRecord(
        mounted.store.paths.rootDir,
        params.uploadSessionId,
      )
      if (!session) continue

      if (!isWorkspaceAllowed(params.principal, session.workspaceId)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${params.principal.actorId}" is not authorized for upload session "${params.uploadSessionId}".`,
          { details: { uploadSessionId: params.uploadSessionId } },
        )
      }
      if (
        !isProjectAllowed(params.principal, session.workspaceId, session.projectId) ||
        session.actorId !== params.principal.actorId ||
        (params.projectId !== undefined && params.projectId !== session.projectId)
      ) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${params.principal.actorId}" is not authorized to access upload session "${params.uploadSessionId}".`,
          { details: { uploadSessionId: params.uploadSessionId } },
        )
      }
      return { mounted, session }
    }

    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Upload session "${params.uploadSessionId}" does not exist.`,
      { details: { uploadSessionId: params.uploadSessionId } },
    )
  }

  // --- Research Run Archive, Read-Only Replay & Recompute REST Routes (MS-39) ---

  app.post("/v1/runs/:runId/archive", async (c) => {
    const runId = c.req.param("runId")
    try {
      const principal = authenticate(c, authManager)
      let body: Record<string, unknown> = {}
      try {
        const rawText = await c.req.text()
        if (rawText.trim().length > 0) {
          const parsed = JSON.parse(rawText) as unknown
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          } else {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              "Request body for POST /v1/runs/:runId/archive must be a JSON object.",
            )
          }
        }
      } catch (err) {
        if (err instanceof CoreStoreError) throw err
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Invalid JSON request body for POST /v1/runs/:runId/archive.",
        )
      }

      const workspaceId =
        (typeof body.workspaceId === "string" && body.workspaceId.trim()) ||
        c.req.query("workspaceId")?.trim() ||
        ""
      const projectId =
        (typeof body.projectId === "string" && body.projectId.trim()) ||
        c.req.query("projectId")?.trim() ||
        ""
      if (!workspaceId || !projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Both workspaceId and projectId are required for POST /v1/runs/:runId/archive.",
        )
      }
      const idempotencyKey =
        (typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()) ||
        c.req.header("idempotency-key")?.trim() ||
        undefined
      const nestedInput =
        body.input && typeof body.input === "object" && !Array.isArray(body.input)
          ? (body.input as Record<string, unknown>)
          : body
      const {
        workspaceId: _ws,
        projectId: _proj,
        idempotencyKey: _idem,
        input: _inp,
        ...archiveFields
      } = nestedInput

      const execution = await operationRegistry.execute({
        operationId: "run.archive",
        principal,
        workspaceId,
        projectId,
        idempotencyKey,
        input: { ...archiveFields, runId },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "run.archive")
    }
  })

  app.get("/v1/runs/:runId/replay", async (c) => {
    const runId = c.req.param("runId")
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim() || ""
      const projectId = c.req.query("projectId")?.trim() || ""
      if (!workspaceId || !projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameters workspaceId and projectId are required for GET /v1/runs/:runId/replay.",
        )
      }
      const manifestRevRaw = c.req.query("manifestRevision")?.trim()
      const toSeqRaw = c.req.query("toSequence")?.trim()
      const manifestId = c.req.query("manifestId")?.trim()
      let manifestRevision: number | undefined
      if (manifestRevRaw !== undefined && manifestRevRaw !== "") {
        const parsed = Number(manifestRevRaw)
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Query parameter manifestRevision must be a positive integer.",
            { details: { field: "manifestRevision" } },
          )
        }
        manifestRevision = parsed
      }
      if (manifestId && manifestRevision === undefined) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter manifestRevision is required when manifestId is specified.",
          { details: { field: "manifestRevision" } },
        )
      }
      let toSequence: number | undefined
      if (toSeqRaw !== undefined && toSeqRaw !== "") {
        const parsed = Number(toSeqRaw)
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Query parameter toSequence must be a positive integer.",
            { details: { field: "toSequence" } },
          )
        }
        toSequence = parsed
      }

      const execution = await operationRegistry.execute({
        operationId: "run.replay",
        principal,
        workspaceId,
        projectId,
        input: {
          runId,
          ...(manifestId && manifestRevision !== undefined
            ? { manifest: { id: manifestId, revision: manifestRevision } }
            : manifestRevision !== undefined
              ? { manifestRevision }
              : {}),
          ...(toSequence !== undefined ? { toSequence } : {}),
        },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "run.replay")
    }
  })

  app.post("/v1/runs/:runId/recompute", async (c) => {
    const runId = c.req.param("runId")
    try {
      const principal = authenticate(c, authManager)
      let body: Record<string, unknown> = {}
      try {
        const rawText = await c.req.text()
        if (rawText.trim().length > 0) {
          const parsed = JSON.parse(rawText) as unknown
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          } else {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              "Request body for POST /v1/runs/:runId/recompute must be a JSON object.",
            )
          }
        }
      } catch (err) {
        if (err instanceof CoreStoreError) throw err
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Invalid JSON request body for POST /v1/runs/:runId/recompute.",
        )
      }

      const workspaceId =
        (typeof body.workspaceId === "string" && body.workspaceId.trim()) ||
        c.req.query("workspaceId")?.trim() ||
        ""
      const projectId =
        (typeof body.projectId === "string" && body.projectId.trim()) ||
        c.req.query("projectId")?.trim() ||
        ""
      if (!workspaceId || !projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Both workspaceId and projectId are required for POST /v1/runs/:runId/recompute.",
        )
      }
      const idempotencyKey =
        (typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()) ||
        c.req.header("idempotency-key")?.trim() ||
        undefined
      const nestedInput =
        body.input && typeof body.input === "object" && !Array.isArray(body.input)
          ? (body.input as Record<string, unknown>)
          : body
      const {
        workspaceId: _ws,
        projectId: _proj,
        idempotencyKey: _idem,
        input: _inp,
        ...recomputeFields
      } = nestedInput

      const execution = await operationRegistry.execute({
        operationId: "run.recompute",
        principal,
        workspaceId,
        projectId,
        idempotencyKey,
        input: { ...recomputeFields, runId },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "run.recompute")
    }
  })

  // --- Research Python Execution Authorization REST Routes (MS-64) ---

  const parseExecPostContext = async (c: Context, routeLabel: string) => {
    let body: Record<string, unknown> = {}
    try {
      const rawText = await c.req.text()
      if (rawText.trim().length > 0) {
        const parsed = JSON.parse(rawText) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>
        } else {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Request body for ${routeLabel} must be a JSON object.`,
          )
        }
      }
    } catch (err) {
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Invalid JSON request body for ${routeLabel}.`,
      )
    }

    const workspaceId =
      (typeof body.workspaceId === "string" && body.workspaceId.trim()) ||
      c.req.query("workspaceId")?.trim() ||
      ""
    const projectId =
      (typeof body.projectId === "string" && body.projectId.trim()) ||
      c.req.query("projectId")?.trim() ||
      ""
    if (!workspaceId || !projectId) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Both workspaceId and projectId are required for ${routeLabel}.`,
      )
    }
    const idempotencyKey =
      (typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()) ||
      c.req.header("idempotency-key")?.trim() ||
      undefined
    const nestedInput =
      body.input && typeof body.input === "object" && !Array.isArray(body.input)
        ? (body.input as Record<string, unknown>)
        : body
    const {
      workspaceId: _ws,
      projectId: _proj,
      idempotencyKey: _idem,
      input: _inp,
      ...fields
    } = nestedInput
    return { workspaceId, projectId, idempotencyKey, fields }
  }

  app.post("/v1/exec/authorizations", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const { workspaceId, projectId, idempotencyKey, fields } =
        await parseExecPostContext(c, "POST /v1/exec/authorizations")
      const execution = await operationRegistry.execute({
        operationId: "exec.requestAuthorization",
        principal,
        workspaceId,
        projectId,
        idempotencyKey,
        input: fields,
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "exec.requestAuthorization")
    }
  })

  app.post("/v1/exec/authorizations/:id/decide", async (c) => {
    const authorizationId = c.req.param("id")
    try {
      const principal = authenticate(c, authManager)
      const { workspaceId, projectId, idempotencyKey, fields } =
        await parseExecPostContext(c, "POST /v1/exec/authorizations/:id/decide")
      const execution = await operationRegistry.execute({
        operationId: "exec.decideAuthorization",
        principal,
        workspaceId,
        projectId,
        idempotencyKey,
        input: { ...fields, authorizationId },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "exec.decideAuthorization")
    }
  })

  app.get("/v1/exec/authorizations/:id", async (c) => {
    const authorizationId = c.req.param("id")
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim() || ""
      const projectId = c.req.query("projectId")?.trim() || ""
      if (!workspaceId || !projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameters workspaceId and projectId are required for GET /v1/exec/authorizations/:id.",
        )
      }
      const execution = await operationRegistry.execute({
        operationId: "exec.inspectAuthorization",
        principal,
        workspaceId,
        projectId,
        input: { authorizationId },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "exec.inspectAuthorization")
    }
  })

  app.get("/v1/exec/authorizations", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim() || ""
      const projectId = c.req.query("projectId")?.trim() || ""
      if (!workspaceId || !projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameters workspaceId and projectId are required for GET /v1/exec/authorizations.",
        )
      }
      const runId = c.req.query("runId")?.trim()
      const status = c.req.query("status")?.trim()
      const requestedBy = c.req.query("requestedBy")?.trim()
      const cursor = c.req.query("cursor")?.trim()
      const limitRaw = c.req.query("limit")?.trim()
      let limit: number | undefined
      if (limitRaw !== undefined && limitRaw !== "") {
        const parsed = Number(limitRaw)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Query parameter limit must be an integer between 1 and 200.",
            { details: { field: "limit" } },
          )
        }
        limit = parsed
      }

      const execution = await operationRegistry.execute({
        operationId: "exec.listAuthorizations",
        principal,
        workspaceId,
        projectId,
        input: {
          ...(runId ? { runId } : {}),
          ...(status ? { status } : {}),
          ...(requestedBy ? { requestedBy } : {}),
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "exec.listAuthorizations")
    }
  })

  app.get("/v1/exec/availability", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim()
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter workspaceId is required for GET /v1/exec/availability.",
        )
      }
      const execution = await operationRegistry.execute({
        operationId: "exec.getAvailability",
        principal,
        workspaceId,
        input: {},
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "exec.getAvailability")
    }
  })

  app.post("/v1/exec/authorizations/:id/run", async (c) => {
    const authorizationId = c.req.param("id")
    try {
      const principal = authenticate(c, authManager)
      const { workspaceId, projectId, idempotencyKey, fields } =
        await parseExecPostContext(
          c,
          "POST /v1/exec/authorizations/:id/run",
        )
      const execution = await operationRegistry.execute({
        operationId: "exec.run",
        principal,
        workspaceId,
        projectId,
        idempotencyKey,
        input: { ...fields, authorizationId },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "exec.run")
    }
  })

  app.post("/v1/exec/authorizations/:id/cancel", async (c) => {
    const authorizationId = c.req.param("id")
    try {
      const principal = authenticate(c, authManager)
      const { workspaceId, projectId, idempotencyKey, fields } =
        await parseExecPostContext(
          c,
          "POST /v1/exec/authorizations/:id/cancel",
        )
      const execution = await operationRegistry.execute({
        operationId: "exec.cancel",
        principal,
        workspaceId,
        projectId,
        idempotencyKey,
        input: { ...fields, authorizationId },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "exec.cancel")
    }
  })

  app.post("/v1/uploads", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        UploadSessionCreateRequestSchema,
        "uploads.createSession",
      )
      if (!parsed.ok) return parsed.response

      const { workspaceId, projectId, ttlSeconds } = parsed.data
      assertProjectPermission(
        principal,
        workspaceId,
        projectId,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      )
      assertProjectPermission(
        principal,
        workspaceId,
        projectId,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      )

      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const session = createUploadSession(mounted.store, {
        projectId,
        actorId: principal.actorId,
        ttlSeconds,
        limits: options.uploadLimits,
        nowMs: options.nowMs,
      })

      const body = UploadSessionResponseSchema.parse({
        ok: true,
        operationId: "uploads.createSession",
        data: session,
      })
      return c.json(body, 201)
    } catch (err) {
      return respondError(c, err, "uploads.createSession")
    }
  })

  app.post("/v1/uploads/:uploadSessionId/files", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const uploadSessionId = c.req.param("uploadSessionId")
      const workspaceId =
        c.req.query("workspaceId")?.trim() ||
        c.req.header("x-ms-workspace-id")?.trim() ||
        undefined
      const requestedProjectId =
        c.req.query("projectId")?.trim() ||
        c.req.header("x-ms-project-id")?.trim() ||
        undefined

      const { mounted, session } = resolveUploadSessionAndStore({
        principal,
        uploadSessionId,
        workspaceId,
        projectId: requestedProjectId,
      })

      assertProjectPermission(
        principal,
        session.workspaceId,
        session.projectId,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      )
      assertProjectPermission(
        principal,
        session.workspaceId,
        session.projectId,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      )

      const fileName =
        c.req.header("x-ms-file-name")?.trim() ||
        c.req.query("fileName")?.trim() ||
        ""
      const contentLengthHeader = c.req.header("content-length")?.trim()
      const expectedContentLength =
        contentLengthHeader !== undefined && contentLengthHeader !== ""
          ? Number(contentLengthHeader)
          : undefined
      if (
        expectedContentLength !== undefined &&
        (!Number.isInteger(expectedContentLength) || expectedContentLength < 0)
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Invalid Content-Length header.",
          { details: { field: "Content-Length" } },
        )
      }

      const staged = await stageUploadFileFromStream(mounted.store, {
        uploadSessionId: session.uploadSessionId,
        fileName,
        mediaType: c.req.header("content-type") ?? "application/dicom",
        stream: c.req.raw.body,
        expectedContentLength,
        nowMs: options.nowMs,
        faults: options.getFaultHooks?.(),
      })

      const body = UploadFileResponseSchema.parse({
        ok: true,
        operationId: "uploads.stageFile",
        data: staged,
      })
      return c.json(body, 201)
    } catch (err) {
      return respondError(c, err, "uploads.stageFile")
    }
  })

  app.get("/v1/uploads/:uploadSessionId", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const uploadSessionId = c.req.param("uploadSessionId")
      const workspaceId =
        c.req.query("workspaceId")?.trim() ||
        c.req.header("x-ms-workspace-id")?.trim() ||
        undefined
      const requestedProjectId =
        c.req.query("projectId")?.trim() ||
        c.req.header("x-ms-project-id")?.trim() ||
        undefined

      const { session } = resolveUploadSessionAndStore({
        principal,
        uploadSessionId,
        workspaceId,
        projectId: requestedProjectId,
      })

      const canInspect =
        hasPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_READ) ||
        hasPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE) ||
        hasPermission(principal, SERVICE_PERMISSIONS.ARTIFACT_WRITE)
      if (!canInspect) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" lacks permission to inspect upload session "${uploadSessionId}".`,
          { details: { uploadSessionId } },
        )
      }

      const body = UploadSessionResponseSchema.parse({
        ok: true,
        operationId: "uploads.getSession",
        data: session,
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "uploads.getSession")
    }
  })

  // --- Standard Artifact Catalog, Fixed Revision & Asset Endpoints (§9.2 / MS-11) ---

  app.get("/v1/artifacts", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim()
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter workspaceId is required for GET /v1/artifacts.",
          { details: { field: "workspaceId" } },
        )
      }

      assertWorkspacePermission(
        principal,
        workspaceId,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      )

      const projectId = c.req.query("projectId")?.trim() || undefined
      if (projectId && !isProjectAllowed(principal, workspaceId, projectId)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized to list artifacts for project "${projectId}".`,
          { details: { workspaceId, projectId } },
        )
      }

      const kindRaw = c.req.query("kind")?.trim() || undefined
      let kind: ReturnType<typeof ArtifactKindSchema.parse> | undefined
      if (kindRaw !== undefined) {
        const parsedKind = ArtifactKindSchema.safeParse(kindRaw)
        if (!parsedKind.success) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Invalid artifact kind "${sanitizePublicMessage(kindRaw, "unknown")}".`,
            { details: { field: "kind" } },
          )
        }
        kind = parsedKind.data
      }

      const limitRaw = c.req.query("limit")?.trim()
      let limit: number | undefined
      if (limitRaw !== undefined && limitRaw !== "") {
        const parsedLimit = Number(limitRaw)
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Query parameter limit must be an integer between 1 and 200.",
            { details: { field: "limit" } },
          )
        }
        limit = parsedLimit
      }

      const cursor = c.req.query("cursor")?.trim() || undefined
      if (cursor !== undefined && cursor.length > 512) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter cursor must not exceed 512 characters.",
          { details: { field: "cursor", maxLength: 512 } },
        )
      }
      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const allowed = resolveAuthorizedProjectIds(principal, workspaceId)

      const page = mounted.store.listArtifactsPage({
        projectId,
        allowedProjectIds:
          projectId !== undefined
            ? [projectId]
            : allowed === "all"
              ? undefined
              : allowed,
        kind,
        limit,
        cursor,
      })

      const body = ArtifactListResponseSchema.parse({
        ok: true,
        operationId: "artifacts.list",
        data: {
          schemaVersion: SCHEMA_VERSION,
          workspaceId,
          ...(projectId ? { projectId } : {}),
          ...(kind ? { kind } : {}),
          items: page.items,
          totalCount: page.totalCount,
          nextCursor: page.nextCursor,
        },
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "artifacts.list")
    }
  })

  app.get("/v1/artifacts/:id/revisions/:rev", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim()
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter workspaceId is required for GET /v1/artifacts/:id/revisions/:rev.",
          { details: { field: "workspaceId" } },
        )
      }

      assertWorkspacePermission(
        principal,
        workspaceId,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      )

      const requestedProjectId = c.req.query("projectId")?.trim() || undefined
      if (
        requestedProjectId &&
        !isProjectAllowed(principal, workspaceId, requestedProjectId)
      ) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for project "${requestedProjectId}" in workspace "${workspaceId}".`,
          { details: { workspaceId, projectId: requestedProjectId } },
        )
      }

      const artifactId = c.req.param("id")
      const revRaw = c.req.param("rev")
      const revNum = Number(revRaw)
      if (!Number.isInteger(revNum) || revNum < 1) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Revision number must be a positive integer.",
          { details: { field: "rev" } },
        )
      }

      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const detail = mounted.store.getArtifactRevisionDetail({
        artifactId,
        revision: revNum,
      })

      if (!detail) {
        const artifact = mounted.store.getArtifact(artifactId)
        if (artifact) {
          if (!isProjectAllowed(principal, workspaceId, artifact.projectId)) {
            throw new AuthError(
              403,
              "PERMISSION_DENIED",
              `Principal "${principal.actorId}" is not authorized to access artifact "${artifactId}".`,
              { details: { workspaceId, artifactId } },
            )
          }
          if (requestedProjectId && artifact.projectId !== requestedProjectId) {
            throw new AuthError(
              403,
              "PERMISSION_DENIED",
              `Artifact "${artifactId}" is not accessible in project "${requestedProjectId}".`,
              { details: { workspaceId, projectId: requestedProjectId, artifactId } },
            )
          }
        }
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Revision ${artifactId}@${revNum} does not exist in workspace "${workspaceId}".`,
          { details: { workspaceId, artifactId, revision: revNum } },
        )
      }

      if (!isProjectAllowed(principal, workspaceId, detail.projectId)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized to access artifact "${artifactId}".`,
          { details: { workspaceId, artifactId } },
        )
      }

      if (requestedProjectId && detail.projectId !== requestedProjectId) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Artifact "${artifactId}" is not accessible in project "${requestedProjectId}".`,
          { details: { workspaceId, projectId: requestedProjectId, artifactId } },
        )
      }

      const revRecord = mounted.store.getRevision({
        id: artifactId,
        revision: revNum,
      })
      if (revRecord) {
        let boundGrant = null
        const principalGrantId =
          typeof principal.commentGrantId === "string" &&
          principal.commentGrantId.trim().length > 0
            ? principal.commentGrantId.trim()
            : null
        if (principalGrantId) {
          const grant = mounted.store.getCommentGrant(principalGrantId)
          if (!grant || grant.status !== "active") {
            throw new AuthError(
              403,
              "PERMISSION_DENIED",
              `Comment grant "${principalGrantId}" is inactive or revoked and cannot read artifact "${artifactId}@${revNum}".`,
              {
                details: {
                  workspaceId,
                  artifactId,
                  revision: revNum,
                  reason: "COMMENT_GRANT_INACTIVE",
                  grantId: principalGrantId,
                },
              },
            )
          }
          if (grant.projectId !== revRecord.projectId) {
            throw new AuthError(
              403,
              "PERMISSION_DENIED",
              `Comment grant "${principalGrantId}" does not belong to the project owning artifact "${artifactId}@${revNum}".`,
              {
                details: {
                  workspaceId,
                  artifactId,
                  revision: revNum,
                  reason: "CROSS_PROJECT_GRANT",
                  grantId: principalGrantId,
                },
              },
            )
          }
          boundGrant = grant
        }

        const effectivePrincipal = resolveEffectivePrincipalForGrant({
          principal,
          grant: boundGrant,
          actionVerb: "read artifact revision for",
        })

        if (revRecord.kind === "research-run" && boundGrant) {
          const parsedManifest = ResearchRunManifestPayloadSchema.safeParse(
            revRecord.payload,
          )
          if (
            !parsedManifest.success ||
            parsedManifest.data.commentGrantId !== boundGrant.grantId
          ) {
            throw new AuthError(
              403,
              "PERMISSION_DENIED",
              `Principal bound to comment grant "${boundGrant.grantId}" is not authorized to read research-run manifest "${artifactId}@${revNum}".`,
              {
                details: {
                  workspaceId,
                  artifactId,
                  revision: revNum,
                  reason: "COMMENT_GRANT_MISMATCH",
                  grantId: boundGrant.grantId,
                },
              },
            )
          }
        }

        assertRevisionSegmentsAuthorizedForPrincipal({
          principal: effectivePrincipal,
          store: mounted.store,
          rev: revRecord,
          actionVerb: "read artifact revision for",
        })
      }

      const body = ArtifactRevisionDetailResponseSchema.parse({
        ok: true,
        operationId: "artifacts.getRevision",
        data: detail,
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "artifacts.getRevision")
    }
  })

  app.get("/v1/assets/:assetId", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim()
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter workspaceId is required for GET /v1/assets/:assetId.",
          { details: { field: "workspaceId" } },
        )
      }
      const assetId = c.req.param("assetId")
      const requestedProjectId = c.req.query("projectId")?.trim() || undefined

      return respondAuthorizedAsset({
        workspaceRegistry,
        principal,
        workspaceId,
        assetId,
        requestedProjectId,
        rangeHeader: c.req.header("range"),
        protocolVersion,
      })
    } catch (err) {
      return respondError(c, err, "asset.read")
    }
  })

  // --- Authenticated Host Lifecycle & Admin Endpoints (MS-09) ---

  app.post("/v1/hosts/connect", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const parsed = await parseJsonBody(c, HostConnectRequestSchema, "hosts.connect")
      if (!parsed.ok) return parsed.response

      const lease = workspaceRegistry.connectHost({
        principal,
        hostName: parsed.data.hostName,
        workspaceId: parsed.data.workspaceId,
      })

      return c.json(
        {
          ok: true,
          operationId: "hosts.connect",
          data: lease,
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "hosts.connect")
    }
  })

  app.post("/v1/hosts/disconnect", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        HostDisconnectRequestSchema,
        "hosts.disconnect",
      )
      if (!parsed.ok) return parsed.response

      const result = workspaceRegistry.disconnectHost({
        principal,
        leaseId: parsed.data.leaseId,
      })

      return c.json(
        {
          ok: true,
          operationId: "hosts.disconnect",
          data: result,
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "hosts.disconnect")
    }
  })

  app.get("/v1/hosts", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const leases = workspaceRegistry.listHostLeases(principal)
      return c.json(
        {
          ok: true,
          operationId: "hosts.list",
          data: { leases },
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "hosts.list")
    }
  })

  app.post("/v1/admin/shutdown", (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN)

      const unauthorizedWorkspace = workspaceRegistry
        .listWorkspaceIds()
        .find((wsId) => !isWorkspaceAllowed(principal, wsId))
      if (unauthorizedWorkspace) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for all hosted workspaces required to shut down this shared Core service.`,
          { details: { workspaceId: unauthorizedWorkspace } },
        )
      }

      if (options.onShutdownRequested) {
        setTimeout(() => {
          options.onShutdownRequested?.()
        }, 15)
      }

      return c.json(
        {
          ok: true,
          operationId: "admin.shutdown",
          data: {
            shuttingDown: true,
            serviceId: options.serviceId ?? workspaceRegistry.serviceId,
          },
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "admin.shutdown")
    }
  })

  // --- Authenticated Workspace, Project, Volume, Asset & Event Endpoints (MS-09) ---

  app.get("/v1/workspaces/:workspaceId", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.param("workspaceId")
      assertWorkspacePermission(
        principal,
        workspaceId,
        SERVICE_PERMISSIONS.WORKSPACE_READ,
      )

      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const allProjects = mounted.store.listProjects()
      const authorizedProjects = allProjects.filter((p) =>
        isProjectAllowed(principal, workspaceId, p.projectId),
      )

      return c.json(
        {
          ok: true,
          operationId: "workspace.inspect",
          data: {
            workspace: mounted.store.getWorkspaceInfo(),
            recovery: mounted.recoverySummary,
            projects: authorizedProjects,
          },
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "workspace.inspect")
    }
  })

  // --- Full Workspace Consistent Backup & Empty-Target Restore Routes (MS-56 / BACKUP-01) ---

  app.post("/v1/workspaces/:workspaceId/backup", async (c) => {
    const workspaceId = c.req.param("workspaceId")
    try {
      const principal = authenticate(c, authManager)
      let body: Record<string, unknown> = {}
      try {
        const rawText = await c.req.text()
        if (rawText.trim().length > 0) {
          const parsed = JSON.parse(rawText) as unknown
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          } else {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              "Request body for POST /v1/workspaces/:workspaceId/backup must be a JSON object.",
            )
          }
        }
      } catch (err) {
        if (err instanceof CoreStoreError) throw err
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Invalid JSON request body for POST /v1/workspaces/:workspaceId/backup.",
        )
      }

      const idempotencyKey =
        (typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()) ||
        c.req.header("idempotency-key")?.trim() ||
        c.req.query("idempotencyKey")?.trim() ||
        undefined
      const nestedInput =
        body.input && typeof body.input === "object" && !Array.isArray(body.input)
          ? (body.input as Record<string, unknown>)
          : body
      const {
        workspaceId: _ws,
        idempotencyKey: _idem,
        input: _inp,
        ...backupFields
      } = nestedInput

      const execution = await operationRegistry.execute({
        operationId: "workspace.backup",
        principal,
        workspaceId,
        idempotencyKey,
        input: backupFields,
      })
      const statusCode =
        execution.kind === "sync" && execution.response.replayed ? 200 : 201
      return c.json(execution.response, statusCode)
    } catch (err) {
      return respondError(c, err, "workspace.backup")
    }
  })

  app.get("/v1/workspaces/:workspaceId/backups/:backupId", async (c) => {
    const workspaceId = c.req.param("workspaceId")
    const backupId = c.req.param("backupId")
    try {
      const principal = authenticate(c, authManager)
      const execution = await operationRegistry.execute({
        operationId: "workspace.inspectBackup",
        principal,
        workspaceId,
        input: { backupId },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "workspace.inspectBackup")
    }
  })

  app.post("/v1/workspaces/restore", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const contentType = (c.req.header("content-type") ?? "").toLowerCase()

      if (contentType.includes("application/json")) {
        let body: Record<string, unknown> = {}
        try {
          const parsed = (await c.req.json()) as unknown
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          } else {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              "JSON request body for POST /v1/workspaces/restore must be an object.",
            )
          }
        } catch (err) {
          if (err instanceof CoreStoreError) throw err
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Invalid JSON request body for POST /v1/workspaces/restore.",
          )
        }

        const workspaceId =
          (typeof body.workspaceId === "string" && body.workspaceId.trim()) ||
          c.req.header("x-ms-workspace-id")?.trim() ||
          undefined
        const targetWorkspaceDir =
          typeof body.targetWorkspaceDir === "string"
            ? body.targetWorkspaceDir.trim()
            : ""
        const sourceWorkspaceDir =
          typeof body.sourceWorkspaceDir === "string" &&
          body.sourceWorkspaceDir.trim()
            ? body.sourceWorkspaceDir.trim()
            : undefined

        // D03 Step 1: Enforce admin restore permission, workspace scope, and allowed roots
        // strictly BEFORE checking target emptiness, reading source locks, or staging!
        assertWorkspaceRestoreAdminAuthorized({
          principal,
          workspaceId,
          requireWorkspaceScope: true,
          rawInput: body,
          allowedImportRoots: options.allowedImportRoots ?? [],
          allowedRestoreRoots: options.allowedRestoreRoots ?? [],
          targetWorkspaceDir,
          sourceWorkspaceDir,
        })

        const backupPath =
          typeof body.backupPath === "string"
            ? body.backupPath.trim()
            : body.source &&
                typeof body.source === "object" &&
                (body.source as { kind?: unknown }).kind === "backupPath" &&
                typeof (body.source as { backupPath?: unknown }).backupPath ===
                  "string"
              ? (body.source as { backupPath: string }).backupPath.trim()
              : ""
        if (!backupPath || !targetWorkspaceDir) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Both backupPath and targetWorkspaceDir are required for JSON POST /v1/workspaces/restore.",
          )
        }

        const sourceQuiesced =
          typeof body.sourceQuiesced === "boolean"
            ? body.sourceQuiesced
            : undefined
        const maxRestoreBytes =
          typeof body.maxRestoreBytes === "number"
            ? body.maxRestoreBytes
            : undefined
        const maxRestoreEntries =
          typeof body.maxRestoreEntries === "number"
            ? body.maxRestoreEntries
            : undefined

        const activeScope = workspaceRegistry.listActiveWorkspaceScope()
        const restored = await restoreWorkspaceFromBackup({
          principal,
          expectedWorkspaceId: workspaceId,
          requireWorkspaceScope: true,
          allowedRestoreRoots: options.allowedRestoreRoots ?? [],
          backupPath,
          targetWorkspaceDir,
          sourceWorkspaceDir,
          sourceQuiesced,
          activeMountedWorkspaceIds: activeScope.workspaceIds,
          activeMountedCanonicalDirs: activeScope.canonicalDirs,
          maxRestoreBytes,
          maxRestoreEntries,
          faults: options.getWorkspaceRestoreFaultHooks?.(),
        })
        return c.json(
          {
            ok: true,
            operationId: "workspace.restore",
            operationVersion: "1.0.0",
            data: restored,
          },
          201,
        )
      }

      // Raw binary .msbackup.tar streaming upload path
      const workspaceId =
        c.req.query("workspaceId")?.trim() ||
        c.req.header("x-ms-workspace-id")?.trim() ||
        undefined
      const targetWorkspaceDir =
        c.req.query("targetWorkspaceDir")?.trim() ||
        c.req.header("x-ms-target-workspace-dir")?.trim() ||
        ""
      const sourceWorkspaceDir =
        c.req.query("sourceWorkspaceDir")?.trim() ||
        c.req.header("x-ms-source-workspace-dir")?.trim() ||
        undefined

      // D03 Step 1: Enforce admin restore authorization, workspace scope, and allowed restore roots
      // strictly BEFORE validating limits, reading body bytes, or touching disk!
      assertWorkspaceRestoreAdminAuthorized({
        principal,
        workspaceId,
        requireWorkspaceScope: true,
        allowedRestoreRoots: options.allowedRestoreRoots ?? [],
        targetWorkspaceDir,
        sourceWorkspaceDir,
      })

      if (!targetWorkspaceDir) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "targetWorkspaceDir is required in query or X-MS-Target-Workspace-Dir header for POST /v1/workspaces/restore.",
          { details: { field: "targetWorkspaceDir" } },
        )
      }
      const rawQuiesced =
        c.req.query("sourceQuiesced")?.trim() ||
        c.req.header("x-ms-source-quiesced")?.trim() ||
        undefined
      let sourceQuiesced: boolean | undefined
      if (rawQuiesced !== undefined && rawQuiesced !== "") {
        if (rawQuiesced === "true") sourceQuiesced = true
        else if (rawQuiesced === "false") sourceQuiesced = false
        else {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            'sourceQuiesced must be "true" or "false".',
            { details: { field: "sourceQuiesced" } },
          )
        }
      }

      const maxRestoreBytesRaw = c.req.query("maxRestoreBytes")?.trim()
      let maxRestoreBytes: number | undefined
      if (maxRestoreBytesRaw !== undefined && maxRestoreBytesRaw !== "") {
        const parsed = Number(maxRestoreBytesRaw)
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "maxRestoreBytes must be a positive integer.",
            { details: { field: "maxRestoreBytes" } },
          )
        }
        maxRestoreBytes = parsed
      }

      const maxRestoreEntriesRaw = c.req.query("maxRestoreEntries")?.trim()
      let maxRestoreEntries: number | undefined
      if (maxRestoreEntriesRaw !== undefined && maxRestoreEntriesRaw !== "") {
        const parsed = Number(maxRestoreEntriesRaw)
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "maxRestoreEntries must be a positive integer.",
            { details: { field: "maxRestoreEntries" } },
          )
        }
        maxRestoreEntries = parsed
      }

      const staged = await stageWorkspaceBackupFromStream({
        actorId: principal.actorId,
        stream: c.req.raw.body,
        maxRestoreBytes,
      })

      try {
        const activeScope = workspaceRegistry.listActiveWorkspaceScope()
        const restored = await restoreWorkspaceFromBackup({
          principal,
          expectedWorkspaceId: workspaceId,
          requireWorkspaceScope: true,
          allowedRestoreRoots: options.allowedRestoreRoots ?? [],
          backupPath: staged.backupFilePath,
          targetWorkspaceDir,
          sourceWorkspaceDir,
          sourceQuiesced,
          activeMountedWorkspaceIds: activeScope.workspaceIds,
          activeMountedCanonicalDirs: activeScope.canonicalDirs,
          maxRestoreBytes,
          maxRestoreEntries,
          faults: options.getWorkspaceRestoreFaultHooks?.(),
        })
        return c.json(
          {
            ok: true,
            operationId: "workspace.restore",
            operationVersion: "1.0.0",
            data: restored,
          },
          201,
        )
      } finally {
        staged.release()
      }
    } catch (err) {
      return respondError(c, err, "workspace.restore")
    }
  })

  app.post("/v1/workspaces/:workspaceId/projects", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.param("workspaceId")
      assertWorkspacePermission(
        principal,
        workspaceId,
        SERVICE_PERMISSIONS.PROJECT_WRITE,
      )

      const parsed = await parseJsonBody(
        c,
        CreateProjectRequestSchema,
        "project.create",
      )
      if (!parsed.ok) return parsed.response

      if (resolveAuthorizedProjectIds(principal, workspaceId) !== "all") {
        const requestedProjectId = parsed.data.projectId?.trim()
        if (
          !requestedProjectId ||
          !isProjectAllowed(principal, workspaceId, requestedProjectId)
        ) {
          throw new AuthError(
            403,
            "PERMISSION_DENIED",
            `Principal "${principal.actorId}" is not authorized to create projects outside its authorized project scope in workspace "${workspaceId}".`,
            { details: { workspaceId } },
          )
        }
      }

      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const project = mounted.store.createProject({
        projectId: parsed.data.projectId,
        name: parsed.data.name,
      })

      return c.json(
        {
          ok: true,
          operationId: "project.create",
          data: project,
        },
        201,
      )
    } catch (err) {
      return respondError(c, err, "project.create")
    }
  })

  // --- Portable Self-Contained Project Export REST Routes (MS-54 / PROJ-02.a) ---

  app.post("/v1/projects/:projectId/export", async (c) => {
    const projectId = c.req.param("projectId")
    try {
      const requestAuthHeaders = {
        host: c.req.header("host"),
        origin: c.req.header("origin"),
        authorization: c.req.header("authorization"),
        sessionToken: c.req.header("x-ms-session"),
        cookie: c.req.header("cookie"),
      }
      const requestUrl = c.req.url
      const principal = authManager.authenticateRequest(
        requestAuthHeaders,
        requestUrl,
      )
      let body: Record<string, unknown> = {}
      try {
        const rawText = await c.req.text()
        if (rawText.trim().length > 0) {
          const parsed = JSON.parse(rawText) as unknown
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          } else {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              "Request body for POST /v1/projects/:projectId/export must be a JSON object.",
            )
          }
        }
      } catch (err) {
        if (err instanceof CoreStoreError) throw err
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Invalid JSON request body for POST /v1/projects/:projectId/export.",
        )
      }

      const workspaceId =
        (typeof body.workspaceId === "string" && body.workspaceId.trim()) ||
        c.req.query("workspaceId")?.trim() ||
        ""
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "workspaceId is required in request body or query for POST /v1/projects/:projectId/export.",
          { details: { field: "workspaceId" } },
        )
      }
      const idempotencyKey =
        (typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()) ||
        c.req.header("idempotency-key")?.trim() ||
        undefined
      const nestedInput =
        body.input && typeof body.input === "object" && !Array.isArray(body.input)
          ? (body.input as Record<string, unknown>)
          : body
      const {
        workspaceId: _ws,
        projectId: _proj,
        idempotencyKey: _idem,
        input: _inp,
        ...exportFields
      } = nestedInput

      const execution = await operationRegistry.execute({
        operationId: "project.export",
        principal,
        workspaceId,
        projectId,
        idempotencyKey,
        input: exportFields,
        assertPublishAuthorized: () => {
          try {
            const livePrincipal = authManager.authenticateRequest(
              requestAuthHeaders,
              requestUrl,
            )
            assertProjectPermission(
              livePrincipal,
              workspaceId,
              projectId,
              SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
            )
          } catch (err) {
            if (err instanceof AuthError) {
              throw new CoreStoreError(err.code, err.message, {
                details: err.details,
              })
            }
            throw err
          }
        },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "project.export")
    }
  })

  app.get("/v1/projects/:projectId/exports/:exportId", async (c) => {
    const projectId = c.req.param("projectId")
    const exportId = c.req.param("exportId")
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim() || ""
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter workspaceId is required for GET /v1/projects/:projectId/exports/:exportId.",
          { details: { field: "workspaceId" } },
        )
      }
      const execution = await operationRegistry.execute({
        operationId: "project.inspectExport",
        principal,
        workspaceId,
        projectId,
        input: { exportId },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "project.inspectExport")
    }
  })

  // --- Offline Project Bundle Import & Provenance REST Routes (MS-55 / PROJ-02.b) ---

  app.post("/v1/projects/import", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const contentType = (c.req.header("content-type") ?? "").toLowerCase()

      if (contentType.includes("application/json")) {
        let body: Record<string, unknown> = {}
        try {
          const parsed = (await c.req.json()) as unknown
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          } else {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              "JSON request body for POST /v1/projects/import must be an object.",
            )
          }
        } catch (err) {
          if (err instanceof CoreStoreError) throw err
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Invalid JSON request body for POST /v1/projects/import.",
          )
        }

        const workspaceId =
          (typeof body.workspaceId === "string" && body.workspaceId.trim()) ||
          c.req.query("workspaceId")?.trim() ||
          c.req.header("x-ms-workspace-id")?.trim() ||
          ""
        if (!workspaceId) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "workspaceId is required for POST /v1/projects/import.",
            { details: { field: "workspaceId" } },
          )
        }
        const idempotencyKey =
          (typeof body.idempotencyKey === "string" &&
            body.idempotencyKey.trim()) ||
          c.req.header("idempotency-key")?.trim() ||
          c.req.query("idempotencyKey")?.trim() ||
          undefined

        const nestedInput =
          body.input &&
          typeof body.input === "object" &&
          !Array.isArray(body.input)
            ? (body.input as Record<string, unknown>)
            : body
        const {
          workspaceId: _ws,
          idempotencyKey: _idem,
          input: _inp,
          ...importFields
        } = nestedInput

        const execution = await operationRegistry.execute({
          operationId: "project.import",
          principal,
          workspaceId,
          idempotencyKey,
          input: importFields,
        })
        const statusCode =
          execution.kind === "sync" && execution.response.replayed ? 200 : 201
        return c.json(execution.response, statusCode)
      }

      // Raw binary .msproj.tar streaming upload path
      const workspaceId =
        c.req.query("workspaceId")?.trim() ||
        c.req.header("x-ms-workspace-id")?.trim() ||
        ""
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "workspaceId is required in query or X-MS-Workspace-Id header for POST /v1/projects/import.",
          { details: { field: "workspaceId" } },
        )
      }

      const explicitProjectId =
        c.req.query("projectId")?.trim() ||
        c.req.header("x-ms-project-id")?.trim() ||
        undefined

      // D03 Step 1: Enforce workspace, project-import permissions AND project scope BEFORE reading limits or streaming any bytes to disk!
      assertWorkspacePermission(
        principal,
        workspaceId,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      )
      assertWorkspacePermission(
        principal,
        workspaceId,
        SERVICE_PERMISSIONS.PROJECT_WRITE,
      )
      assertWorkspacePermission(
        principal,
        workspaceId,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      )
      assertProjectImportPrincipalAuthorized({
        principal,
        workspaceId,
        rawInput: explicitProjectId ? { projectId: explicitProjectId } : {},
        allowedImportRoots: options.allowedImportRoots ?? [],
      })

      const idempotencyKey =
        c.req.header("idempotency-key")?.trim() ||
        c.req.query("idempotencyKey")?.trim() ||
        undefined
      const duplicateStrategy =
        c.req.query("duplicateStrategy")?.trim() ||
        c.req.header("x-ms-duplicate-strategy")?.trim() ||
        undefined
      const projectName =
        c.req.query("projectName")?.trim() ||
        c.req.header("x-ms-project-name")?.trim() ||
        undefined

      const maxImportBytesRaw = c.req.query("maxImportBytes")?.trim()
      let maxImportBytes: number | undefined
      if (maxImportBytesRaw !== undefined && maxImportBytesRaw !== "") {
        const parsed = Number(maxImportBytesRaw)
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "maxImportBytes must be a positive integer.",
            { details: { field: "maxImportBytes" } },
          )
        }
        maxImportBytes = parsed
      }

      const maxImportEntriesRaw = c.req.query("maxImportEntries")?.trim()
      let maxImportEntries: number | undefined
      if (maxImportEntriesRaw !== undefined && maxImportEntriesRaw !== "") {
        const parsed = Number(maxImportEntriesRaw)
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "maxImportEntries must be a positive integer.",
            { details: { field: "maxImportEntries" } },
          )
        }
        maxImportEntries = parsed
      }

      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const staged = await stageProjectBundleFromStream(mounted.store, {
        actorId: principal.actorId,
        stream: c.req.raw.body,
        maxImportBytes,
      })

      try {
        const execution = await operationRegistry.execute({
          operationId: "project.import",
          principal,
          workspaceId,
          idempotencyKey,
          input: {
            schemaVersion: SCHEMA_VERSION,
            source: {
              kind: "stagedBundle",
              stagedBundleId: staged.stagedBundleId,
              archiveSha256: staged.archiveSha256,
            },
            ...(explicitProjectId ? { projectId: explicitProjectId } : {}),
            ...(projectName ? { projectName } : {}),
            ...(duplicateStrategy ? { duplicateStrategy } : {}),
            ...(maxImportBytes !== undefined ? { maxImportBytes } : {}),
            ...(maxImportEntries !== undefined ? { maxImportEntries } : {}),
          },
        })
        const statusCode =
          execution.kind === "sync" && execution.response.replayed ? 200 : 201
        return c.json(execution.response, statusCode)
      } finally {
        staged.release()
      }
    } catch (err) {
      return respondError(c, err, "project.import")
    }
  })

  app.get("/v1/projects/:projectId/provenance", async (c) => {
    const projectId = c.req.param("projectId")
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.query("workspaceId")?.trim() || ""
      if (!workspaceId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Query parameter workspaceId is required for GET /v1/projects/:projectId/provenance.",
          { details: { field: "workspaceId" } },
        )
      }
      const execution = await operationRegistry.execute({
        operationId: "project.inspectImportProvenance",
        principal,
        workspaceId,
        projectId,
        input: { schemaVersion: SCHEMA_VERSION },
      })
      return c.json(execution.response, execution.httpStatus)
    } catch (err) {
      return respondError(c, err, "project.inspectImportProvenance")
    }
  })

  app.post("/v1/workspaces/:workspaceId/projects/:projectId/volumes", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.param("workspaceId")
      const projectId = c.req.param("projectId")
      assertProjectPermission(
        principal,
        workspaceId,
        projectId,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      )

      const parsed = await parseJsonBody(
        c,
        PutVolumeRequestSchema,
        "artifact.putVolume",
      )
      if (!parsed.ok) return parsed.response

      const idempotencyKey =
        parsed.data.idempotencyKey ?? c.req.header("idempotency-key")?.trim()
      if (!idempotencyKey) {
        const body = ApiErrorResponseSchema.parse({
          ok: false,
          operationId: "artifact.putVolume",
          error: {
            code: "INVALID_ARGUMENT",
            message:
              "idempotencyKey is required in body or Idempotency-Key header.",
            retryable: false,
          },
        })
        return c.json(body, 400)
      }

      const rawBuffer = Buffer.from(parsed.data.dataBase64, "base64")
      const bytes = new Uint8Array(
        rawBuffer.buffer,
        rawBuffer.byteOffset,
        rawBuffer.byteLength,
      )

      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const putResult = mounted.store.putVolume({
        projectId,
        artifactId: parsed.data.artifactId,
        name: parsed.data.name,
        actorId: principal.actorId,
        idempotencyKey,
        grid: parsed.data.grid,
        bytes,
        mediaType: parsed.data.mediaType,
        expectedSha256: parsed.data.expectedSha256,
        expectedByteLength: parsed.data.expectedByteLength,
        parentRevision: parsed.data.parentRevision,
        expectedLatestRevision: parsed.data.expectedLatestRevision,
        sources: parsed.data.sources,
        rescaleSlope: parsed.data.rescaleSlope,
        rescaleIntercept: parsed.data.rescaleIntercept,
        intensityUnit: parsed.data.intensityUnit,
        metadata: parsed.data.metadata,
      })

      return c.json(
        {
          ok: true,
          operationId: putResult.receipt.operationId,
          data: putResult,
        },
        putResult.replayed ? 200 : 201,
      )
    } catch (err) {
      return respondError(c, err, "artifact.putVolume")
    }
  })

  app.get(
    "/v1/workspaces/:workspaceId/projects/:projectId/artifacts/:artifactId/revisions/:revision",
    (c) => {
      try {
        const principal = authenticate(c, authManager)
        const workspaceId = c.req.param("workspaceId")
        const projectId = c.req.param("projectId")
        const artifactId = c.req.param("artifactId")
        const revisionRaw = c.req.param("revision")

        assertProjectPermission(
          principal,
          workspaceId,
          projectId,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
        )

        const revisionNum = Number(revisionRaw)
        if (!Number.isInteger(revisionNum) || revisionNum < 1) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "Revision number must be a positive integer.",
          )
        }

        const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
        const revision = mounted.store.getRevision({
          id: artifactId,
          revision: revisionNum,
        })
        if (!revision) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Revision ${artifactId}@${revisionNum} does not exist in workspace "${workspaceId}".`,
          )
        }
        if (revision.projectId !== projectId) {
          throw new AuthError(
            403,
            "PERMISSION_DENIED",
            `Revision ${artifactId}@${revisionNum} does not belong to project "${projectId}".`,
            { details: { workspaceId, projectId, artifactId } },
          )
        }

        return c.json(
          {
            ok: true,
            operationId: "artifact.getRevision",
            data: revision,
          },
          200,
        )
      } catch (err) {
        return respondError(c, err, "artifact.getRevision")
      }
    },
  )

  app.get("/v1/workspaces/:workspaceId/assets/:assetId", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.param("workspaceId")
      const assetId = c.req.param("assetId")
      const requestedProjectId = c.req.query("projectId")?.trim() || undefined

      return respondAuthorizedAsset({
        workspaceRegistry,
        principal,
        workspaceId,
        assetId,
        requestedProjectId,
        rangeHeader: c.req.header("range"),
        protocolVersion,
      })
    } catch (err) {
      return respondError(c, err, "asset.read")
    }
  })

  app.get("/v1/workspaces/:workspaceId/events", (c) => {
    try {
      const principal = authenticate(c, authManager)
      const workspaceId = c.req.param("workspaceId")
      assertWorkspacePermission(
        principal,
        workspaceId,
        SERVICE_PERMISSIONS.EVENTS_READ,
      )

      const projectId = c.req.query("projectId")
      if (projectId && !isProjectAllowed(principal, workspaceId, projectId)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized to read events for project "${projectId}".`,
          { details: { workspaceId, projectId } },
        )
      }

      const afterSeqRaw = c.req.query("afterSequence")
      const limitRaw = c.req.query("limit")
      let afterSequence: number | undefined
      let limit: number | undefined
      if (afterSeqRaw !== undefined) {
        afterSequence = Number(afterSeqRaw)
        if (!Number.isInteger(afterSequence) || afterSequence < 0) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "afterSequence must be a non-negative integer.",
          )
        }
      }
      if (limitRaw !== undefined) {
        limit = Number(limitRaw)
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "limit must be an integer between 1 and 1000.",
          )
        }
      }

      const mounted = workspaceRegistry.getMountedWorkspace(workspaceId)
      const isAdmin = hasPermission(
        principal,
        SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
      )
      const rawEvents = mounted.store.listEvents({
        ...(projectId ? { projectId } : {}),
        ...(afterSequence !== undefined ? { afterSequence } : {}),
      })
      const authorizedEvents = rawEvents.filter((evt) => {
        if (evt.projectId === null) {
          return isAdmin
        }
        return isProjectAllowed(principal, workspaceId, evt.projectId)
      })
      const sliced =
        limit !== undefined
          ? authorizedEvents.slice(0, limit)
          : authorizedEvents

      return c.json(
        {
          ok: true,
          operationId: "workspace.events",
          data: {
            workspaceId,
            events: sliced,
          },
        },
        200,
      )
    } catch (err) {
      return respondError(c, err, "workspace.events")
    }
  })

  // --- MS-43 Live View-Session & Ephemeral View-Share Authorization Routes ---
  // Strictly ephemeral session-scoped state (never bumps SQLite schema; never grants edit/write permissions).

  const assertViewSessionPrincipalAllowed = (
    principal: AuthPrincipal,
    mode: "mutate" | "inspect",
  ) => {
    // B2: commentGrant-scoped callers (ask & edit) are strictly forbidden from mutating or inspecting live view-sessions
    if (
      typeof principal.commentGrantId === "string" &&
      principal.commentGrantId.trim().length > 0
    ) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Comment-grant-scoped principal "${principal.actorId}" is forbidden from accessing live view-session controls.`,
        {
          details: {
            reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
            commentGrantId: principal.commentGrantId.trim(),
          },
        },
      )
    }
    // B1: Agents (and service principals) cannot register human UI sessions or mint/mutate view-share grants
    if (
      mode === "mutate" &&
      principal.actorType !== undefined &&
      principal.actorType !== "human"
    ) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" (actorType="${principal.actorType}") cannot manage human UI view sessions or mint view-share grants.`,
        {
          details: {
            reason: "HUMAN_SESSION_REQUIRED",
            actorType: principal.actorType,
          },
        },
      )
    }
  }

  app.post("/v1/view-sessions/:sessionId/register", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertViewSessionPrincipalAllowed(principal, "mutate")
      const sessionId = c.req.param("sessionId")
      const parsed = await parseJsonBody(
        c,
        ViewSessionRegisterRequestSchema,
        "viewSession.register",
      )
      if (!parsed.ok) return parsed.response

      assertProjectPermission(
        principal,
        parsed.data.workspaceId,
        parsed.data.projectId,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      )
      // Verify workspace is mounted
      workspaceRegistry.getMountedWorkspace(parsed.data.workspaceId)

      const record = viewSessionRegistry.registerSession({
        sessionId,
        workspaceId: parsed.data.workspaceId,
        projectId: parsed.data.projectId,
        studyId: parsed.data.studyId,
        actorId: principal.actorId,
        viewportIds: parsed.data.viewportIds,
        activeViewportId: parsed.data.activeViewportId,
        initialSnapshot: parsed.data.initialSnapshot,
      })

      return c.json(
        ViewSessionResponseSchema.parse({
          ok: true,
          operationId: "viewSession.register",
          data: record,
        }),
        200,
      )
    } catch (err) {
      return respondError(c, err, "viewSession.register")
    }
  })

  app.post("/v1/view-sessions/:sessionId/heartbeat", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertViewSessionPrincipalAllowed(principal, "mutate")
      const sessionId = c.req.param("sessionId")
      const parsed = await parseJsonBody(
        c,
        ViewSessionHeartbeatRequestSchema,
        "viewSession.heartbeat",
      )
      if (!parsed.ok) return parsed.response

      assertProjectPermission(
        principal,
        parsed.data.workspaceId,
        parsed.data.projectId,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      )

      const record = viewSessionRegistry.heartbeatSession({
        sessionId,
        workspaceId: parsed.data.workspaceId,
        projectId: parsed.data.projectId,
        actorId: principal.actorId,
        studyId: parsed.data.studyId,
        activeViewportId: parsed.data.activeViewportId,
        snapshot: parsed.data.snapshot,
      })

      return c.json(
        ViewSessionResponseSchema.parse({
          ok: true,
          operationId: "viewSession.heartbeat",
          data: record,
        }),
        200,
      )
    } catch (err) {
      return respondError(c, err, "viewSession.heartbeat")
    }
  })

  app.post("/v1/view-sessions/:sessionId/disconnect", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertViewSessionPrincipalAllowed(principal, "mutate")
      const sessionId = c.req.param("sessionId")
      const parsed = await parseJsonBody(
        c,
        ViewSessionDisconnectRequestSchema,
        "viewSession.disconnect",
      )
      if (!parsed.ok) return parsed.response

      assertProjectPermission(
        principal,
        parsed.data.workspaceId,
        parsed.data.projectId,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      )

      const record = viewSessionRegistry.disconnectSession({
        sessionId,
        workspaceId: parsed.data.workspaceId,
        projectId: parsed.data.projectId,
        actorId: principal.actorId,
        reason: parsed.data.reason,
      })

      return c.json(
        ViewSessionResponseSchema.parse({
          ok: true,
          operationId: "viewSession.disconnect",
          data: record,
        }),
        200,
      )
    } catch (err) {
      return respondError(c, err, "viewSession.disconnect")
    }
  })

  app.post("/v1/view-sessions/:sessionId/share", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertViewSessionPrincipalAllowed(principal, "mutate")
      const sessionId = c.req.param("sessionId")
      const parsed = await parseJsonBody(
        c,
        ViewSessionShareRequestSchema,
        "viewSession.share",
      )
      if (!parsed.ok) return parsed.response

      // View sharing is strictly separate from edit/write permissions: only ARTIFACT_READ is required!
      assertProjectPermission(
        principal,
        parsed.data.workspaceId,
        parsed.data.projectId,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      )

      const result = viewSessionRegistry.grantViewShare({
        sessionId,
        workspaceId: parsed.data.workspaceId,
        projectId: parsed.data.projectId,
        studyId: parsed.data.studyId,
        grantedByActorId: principal.actorId,
        viewportId: parsed.data.viewportId,
        authorizedViewportIds: parsed.data.authorizedViewportIds,
        mode: parsed.data.mode,
        ttlMs: parsed.data.ttlMs,
        modelPixelAccessAuthorized: parsed.data.modelPixelAccessAuthorized,
        allowedModelDestinations: parsed.data.allowedModelDestinations,
        snapshot: parsed.data.snapshot,
      })

      return c.json(
        ViewShareGrantResponseSchema.parse({
          ok: true,
          operationId: "viewSession.share",
          data: result,
        }),
        200,
      )
    } catch (err) {
      return respondError(c, err, "viewSession.share")
    }
  })

  app.post("/v1/view-sessions/:sessionId/revoke", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertViewSessionPrincipalAllowed(principal, "mutate")
      const sessionId = c.req.param("sessionId")
      const parsed = await parseJsonBody(
        c,
        ViewSessionRevokeRequestSchema,
        "viewSession.revoke",
      )
      if (!parsed.ok) return parsed.response

      assertProjectPermission(
        principal,
        parsed.data.workspaceId,
        parsed.data.projectId,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      )

      const record = viewSessionRegistry.revokeViewShare({
        sessionId,
        workspaceId: parsed.data.workspaceId,
        projectId: parsed.data.projectId,
        actorId: principal.actorId,
        grantId: parsed.data.grantId,
        viewportId: parsed.data.viewportId,
      })

      return c.json(
        ViewSessionResponseSchema.parse({
          ok: true,
          operationId: "viewSession.revoke",
          data: record,
        }),
        200,
      )
    } catch (err) {
      return respondError(c, err, "viewSession.revoke")
    }
  })

  app.get("/v1/view-sessions/:sessionId", (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertViewSessionPrincipalAllowed(principal, "inspect")
      const sessionId = c.req.param("sessionId")
      const workspaceId = c.req.query("workspaceId")?.trim()
      const projectId = c.req.query("projectId")?.trim()
      if (!workspaceId || !projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Query parameters "workspaceId" and "projectId" are required.',
        )
      }
      assertProjectPermission(
        principal,
        workspaceId,
        projectId,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      )

      const record = viewSessionRegistry.inspectSession({
        sessionId,
        workspaceId,
        projectId,
      })

      return c.json(
        ViewSessionResponseSchema.parse({
          ok: true,
          operationId: "viewSession.inspect",
          data: record,
        }),
        200,
      )
    } catch (err) {
      return respondError(c, err, "viewSession.inspect")
    }
  })

  // --- Existing M0 Geometry & Pairing Probe Routes ---

  app.post("/v1/probes/geometry", async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "geometry.probe",
        error: {
          code: "INVALID_ARGUMENT",
          message: "Request body must be valid JSON.",
          retryable: false,
          suggestions: ["Send a JSON GeometryProbeRequest payload."],
        },
      })
      return c.json(body, 400)
    }

    let validatedRequest
    let tsResult
    try {
      validatedRequest = validateGeometryProbeRequest(rawBody)
      tsResult = runGeometryProbe(validatedRequest)
    } catch (err) {
      if (err instanceof SpatialValidationError) {
        const body = ApiErrorResponseSchema.parse({
          ok: false,
          operationId: "geometry.probe",
          error: {
            code: err.code,
            message: sanitizePublicMessage(
              err.message,
              "Geometry probe validation failed.",
            ),
            ...(err.details ? { details: err.details } : {}),
            retryable: err.retryable,
            ...(err.suggestions ? { suggestions: err.suggestions } : {}),
          },
        })
        return c.json(body, httpStatusForSpatialError(err.code))
      }
      throw err
    }

    const pyCall = await workerManager.executeGeometryProbe(validatedRequest)
    if (!pyCall.ok) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "geometry.probe",
        error: {
          ...pyCall.error,
          message: sanitizePublicMessage(
            pyCall.error.message,
            "Spatial worker could not execute geometry.probe.",
          ),
        },
      })
      return c.json(body, httpStatusForSpatialError(pyCall.error.code))
    }

    const parity = computeCrossRuntimeParity(tsResult, pyCall.result)
    const response = GeometryProbeResponseSchema.parse({
      ok: true,
      operationId: "geometry.probe",
      data: {
        schemaVersion: SCHEMA_VERSION,
        typescript: tsResult,
        python: pyCall.result,
        parity,
      },
    })
    return c.json(response, 200)
  })

  registerM0ProbeRoutes(app, options.m0ProbeOptions)

  // --- Opt-in Declarative Case Directory & Per-Case uv Script Runner ---

  app.get("/v1/cases/directory", (c) => {
    try {
      const principal = authenticate(c, authManager)
      if (!caseRunner.enabled) {
        return c.json({ ok: true, data: { enabled: false, cases: [] } }, 200)
      }
      const wsIds = workspaceRegistry.listWorkspaceIds()
      const requestedWs = c.req.query("workspaceId")?.trim() || wsIds[0]
      const projectLookups: WorkspaceProjectLookupItem[] = []
      if (requestedWs && isWorkspaceAllowed(principal, requestedWs)) {
        const store = workspaceRegistry.getMountedWorkspace(requestedWs).store
        for (const proj of store.listProjects()) {
          if (!isProjectAllowed(principal, requestedWs, proj.projectId)) continue
          const arts = store.listArtifacts({ projectId: proj.projectId })
          const vol = arts.find((a) => a.kind === "volume")
          const hasSeg = arts.some((a) => a.kind === "segmentation")
          const meshCount = arts.filter((a) => a.kind === "mesh").length
          projectLookups.push({
            projectId: proj.projectId,
            name: proj.name,
            volumeId: vol?.id ?? null,
            hasSegmentation: hasSeg,
            meshCount,
          })
        }
      }
      return c.json(
        {
          ok: true,
          data: {
            enabled: true,
            cases: caseRunner.listDirectory(projectLookups),
          },
        },
        200,
      )
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.get("/v1/cases/directory/:caseId/scripts/:scriptId/source", (c) => {
    try {
      authenticate(c, authManager)
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }
      const data = caseRunner.getScriptSource(c.req.param("caseId"), c.req.param("scriptId"))
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/cases/directory/:caseId/scripts/:scriptId/run", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.ARTIFACT_WRITE)

      const body = (await c.req.json().catch(() => ({}))) as {
        workspaceId?: unknown
        params?: unknown
      }
      const wsIds = workspaceRegistry.listWorkspaceIds()
      const targetWs =
        typeof body.workspaceId === "string" && body.workspaceId.trim()
          ? body.workspaceId.trim()
          : wsIds[0]
      if (!targetWs) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "No mounted workspace available for case script execution.")
      }
      assertWorkspacePermission(principal, targetWs, SERVICE_PERMISSIONS.WORKSPACE_WRITE)

      const issued = authManager.issueCredential({
        principal: {
          actorId: `uv-case-script-${principal.actorId}`,
          actorType: "service",
          principalKind: "cli",
          allowedWorkspaces: [targetWs],
          allowedProjects: [...principal.allowedProjects],
          permissions: [...principal.permissions],
        },
      })

      const origin = new URL(c.req.url).origin
      const params =
        body.params && typeof body.params === "object" && !Array.isArray(body.params)
          ? (body.params as Record<string, unknown>)
          : {}
      const job = caseRunner.runScript(c.req.param("caseId"), c.req.param("scriptId"), params, {
        baseUrl: origin,
        workspaceId: targetWs,
        token: issued.token,
        revokeToken: () => {
          authManager.revokeToken(issued.token)
        },
      })
      return c.json({ ok: true, data: job }, 202)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.get("/v1/cases/jobs", (c) => {
    try {
      authenticate(c, authManager)
      if (!caseRunner.enabled) {
        return c.json({ ok: true, data: { jobs: [] } }, 200)
      }
      return c.json({ ok: true, data: { jobs: caseRunner.listJobs(25) } }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.get("/v1/cases/jobs/:jobId", (c) => {
    try {
      authenticate(c, authManager)
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }
      const job = caseRunner.getJob(c.req.param("jobId"))
      if (!job) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script job not found.")
      }
      return c.json({ ok: true, data: job }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/cases/jobs/:jobId/cancel", (c) => {
    try {
      const principal = authenticate(c, authManager)
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      const job = caseRunner.cancelJob(c.req.param("jobId"))
      return c.json({ ok: true, data: job }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  const assertUnscopedAiRoutePrincipal = (
    principal: AuthPrincipal,
    actionLabel: string,
  ): void => {
    if (
      (typeof principal.commentGrantId === "string" &&
        principal.commentGrantId.trim().length > 0) ||
      Array.isArray(principal.allowedSegments) ||
      principal.actorId.startsWith("ai-worker-child-") ||
      principal.actorId.startsWith("uv-study-segment-")
    ) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is scoped and cannot ${actionLabel}.`,
        { details: { reason: "SCOPED_PRINCIPAL_FORBIDDEN" } },
      )
    }
  }

  const resolveAuthorizedMountedWorkspaceId = (
    principal: AuthPrincipal,
    requestedWorkspaceId?: string,
  ): string | null => {
    const mountedIds = workspaceRegistry.listWorkspaceIds()
    if (requestedWorkspaceId && requestedWorkspaceId.trim()) {
      const clean = requestedWorkspaceId.trim()
      if (!mountedIds.includes(clean)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Workspace "${clean}" is not mounted.`,
          { details: { workspaceId: clean } },
        )
      }
      if (!isWorkspaceAllowed(principal, clean)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for workspace "${clean}".`,
          { details: { workspaceId: clean } },
        )
      }
      return clean
    }
    return mountedIds.find((wsId) => isWorkspaceAllowed(principal, wsId)) ?? null
  }

  app.get("/v1/cases/models", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      const requestedWsId = c.req.query("workspaceId")?.trim() || undefined
      const mountedWsId = resolveAuthorizedMountedWorkspaceId(
        principal,
        requestedWsId,
      )
      if (mountedWsId) {
        const mounted = workspaceRegistry.getMountedWorkspace(mountedWsId)
        if (mounted.store.getWorkspaceInfo().sqlite.schemaUserVersion >= 12) {
          const config = mounted.store.getAiModelConfig()
          const inspected = await aiRuntimeCoordinator.inspectModels({
            workspaceId: mountedWsId,
            config,
            includeDisabled: true,
          })
          return c.json(
            {
              ok: true,
              data: {
                config: {
                  ...config,
                  task: config.defaultModelId,
                  atlasDirConfigured: false,
                  weightsDirConfigured: false,
                },
                runtime: inspected.runtime,
                backends: inspected.backends,
                providers: inspected.providers,
                models: inspected.models,
              },
            },
            200,
          )
        }
      }
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }
      return c.json({ ok: true, data: caseRunner.inspectModels() }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/cases/models/config", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertUnscopedAiRoutePrincipal(principal, "modify AI model configuration")
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      const patch = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
      const requestedWsId =
        typeof patch.workspaceId === "string" && patch.workspaceId.trim()
          ? patch.workspaceId.trim()
          : undefined
      const mountedWsId = resolveAuthorizedMountedWorkspaceId(
        principal,
        requestedWsId,
      )
      if (mountedWsId) {
        const mounted = workspaceRegistry.getMountedWorkspace(mountedWsId)
        if (mounted.store.getWorkspaceInfo().sqlite.schemaUserVersion >= 12) {
          const config = mounted.store.upsertAiModelConfig({
            ...(typeof patch.defaultModelId === "string"
              ? { defaultModelId: patch.defaultModelId }
              : typeof patch.task === "string"
                ? { defaultModelId: patch.task }
                : {}),
            ...(typeof patch.backend === "string"
              ? {
                  backend: patch.backend as
                    | "totalsegmentator"
                    | "heuristic-smoke"
                    | "http"
                    | "external-cli"
                    | "interactive-prompt",
                }
              : {}),
            ...(typeof patch.device === "string"
              ? { device: patch.device as "auto" | "gpu" | "cpu" }
              : {}),
            ...(typeof patch.gpuConcurrencyLimit === "number"
              ? { gpuConcurrencyLimit: patch.gpuConcurrencyLimit }
              : {}),
            ...(typeof patch.autoReconstruct3d === "boolean"
              ? { autoReconstruct3d: patch.autoReconstruct3d }
              : {}),
            ...(typeof patch.modelEndpoint === "string"
              ? { modelEndpoint: patch.modelEndpoint }
              : {}),
            ...(patch.modelPresets && typeof patch.modelPresets === "object"
              ? {
                  modelPresets: patch.modelPresets as Record<
                    string,
                    { displayName?: string; enabled?: boolean; note?: string } | null
                  >,
                }
              : {}),
            ...(patch.backendLabels && typeof patch.backendLabels === "object"
              ? {
                  backendLabels: patch.backendLabels as Record<string, string | null>,
                }
              : {}),
            updatedBy: principal.actorId,
          })
          const inspected = await aiRuntimeCoordinator.inspectModels({
            workspaceId: mountedWsId,
            config,
            includeDisabled: true,
          })
          return c.json(
            {
              ok: true,
              data: {
                config: {
                  ...config,
                  task:
                    typeof patch.task === "string" && patch.task.trim()
                      ? patch.task.trim()
                      : config.defaultModelId,
                  atlasDirConfigured: false,
                  weightsDirConfigured: false,
                },
                runtime: inspected.runtime,
                backends: inspected.backends,
                providers: inspected.providers,
                models: inspected.models,
              },
            },
            200,
          )
        }
      }
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }
      const updated = caseRunner.saveModelConfig(patch)
      return c.json({ ok: true, data: updated }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/cases/models/download", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertUnscopedAiRoutePrincipal(principal, "download AI model weights")
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }
      const body = (await c.req.json().catch(() => ({}))) as { modelId?: unknown }
      if (typeof body.modelId !== "string" || !body.modelId.trim()) {
        throw new CoreStoreError("INVALID_ARGUMENT", "modelId is required.")
      }
      const job = caseRunner.downloadModelWeights(body.modelId.trim())
      return c.json({ ok: true, data: job }, 202)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/cases/models/install-runtime", (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertUnscopedAiRoutePrincipal(principal, "install AI runtime packages")
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }
      const job = caseRunner.installAiRuntime()
      return c.json({ ok: true, data: job }, 202)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/cases/models/segment", async (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertUnscopedAiRoutePrincipal(principal, "launch full-project AI segmentation")
      for (const perm of STUDY_SEGMENTATION_CHILD_PERMISSIONS) {
        assertGlobalPermission(principal, perm)
      }
      if (!caseRunner.enabled) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case script runner is not enabled.")
      }

      const body = (await c.req.json().catch(() => ({}))) as {
        workspaceId?: unknown
        projectId?: unknown
        volumeId?: unknown
        volumeRevision?: unknown
        modelId?: unknown
        backend?: unknown
        device?: unknown
        autoReconstruct3d?: unknown
      }

      const wsIds = workspaceRegistry.listWorkspaceIds()
      const targetWs =
        body.workspaceId !== undefined && body.workspaceId !== null && body.workspaceId !== ""
          ? parseConcreteResourceId(body.workspaceId, "workspaceId")
          : wsIds[0]
      if (!targetWs) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "No mounted workspace available for AI segmentation.")
      }
      for (const perm of STUDY_SEGMENTATION_CHILD_PERMISSIONS) {
        assertWorkspacePermission(principal, targetWs, perm)
      }

      const targetProjectId = parseConcreteResourceId(body.projectId, "projectId")
      for (const perm of STUDY_SEGMENTATION_CHILD_PERMISSIONS) {
        assertProjectPermission(principal, targetWs, targetProjectId, perm)
      }
      const targetVolumeId = parseConcreteResourceId(body.volumeId, "volumeId")
      if (typeof body.modelId !== "string" || !body.modelId.trim()) {
        throw new CoreStoreError("INVALID_ARGUMENT", "modelId is required.")
      }

      const mounted = workspaceRegistry.getMountedWorkspace(targetWs)
      if (!mounted.store.getProject(targetProjectId)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${targetProjectId}" does not exist in workspace "${targetWs}".`,
          { details: { workspaceId: targetWs, projectId: targetProjectId } },
        )
      }

      const nowMs = options.nowMs?.() ?? Date.now()
      const issued = authManager.issueCredential({
        principal: {
          actorId: `uv-study-segment-${principal.actorId}`.slice(0, 128),
          actorType: "service",
          principalKind: "cli",
          allowedWorkspaces: [targetWs],
          allowedProjects: [targetProjectId],
          permissions: [...STUDY_SEGMENTATION_CHILD_PERMISSIONS],
          expiresAt: new Date(nowMs + STUDY_SEGMENTATION_TOKEN_TTL_MS).toISOString(),
        },
      })

      const origin = new URL(c.req.url).origin
      let job
      try {
        job = caseRunner.runStudySegmentation(
          {
            projectId: targetProjectId,
            volumeId: targetVolumeId,
            ...(typeof body.volumeRevision === "number" ? { volumeRevision: body.volumeRevision } : {}),
            modelId: body.modelId.trim(),
            ...(typeof body.backend === "string" ? { backend: body.backend.trim() } : {}),
            ...(typeof body.device === "string" ? { device: body.device.trim() } : {}),
            ...(typeof body.autoReconstruct3d === "boolean"
              ? { autoReconstruct3d: body.autoReconstruct3d }
              : {}),
          },
          {
            baseUrl: origin,
            workspaceId: targetWs,
            token: issued.token,
            revokeToken: () => {
              authManager.revokeToken(issued.token)
            },
          },
        )
      } catch (err) {
        authManager.revokeToken(issued.token)
        throw err
      }
      return c.json({ ok: true, data: job }, 202)
    } catch (err) {
      return respondError(c, err)
    }
  })

  // --- Versioned Case Packages (TCIA CRLM-CT-1005 & Offline Synthetic Fallback, Phase 2 / B2) ---

  const parseCasePackageParams = (c: Context): { caseId: string; version: string } => {
    const caseIdParsed = SafeIdSchema.safeParse(c.req.param("caseId"))
    const versionParsed = SafeIdSchema.safeParse(c.req.param("version"))
    if (!caseIdParsed.success || !versionParsed.success) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Invalid case package identifier or version.",
      )
    }
    return { caseId: caseIdParsed.data, version: versionParsed.data }
  }

  const parseOptionalJsonBody = async <T>(
    c: Context,
    schema: SafeParseSchema<T>,
  ): Promise<T> => {
    const rawText = await c.req.text()
    if (!rawText.trim()) {
      const emptyParsed = schema.safeParse({})
      if (!emptyParsed.success) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Request payload failed schema validation.")
      }
      return emptyParsed.data
    }
    let raw: unknown
    try {
      raw = JSON.parse(rawText)
    } catch {
      throw new CoreStoreError("INVALID_ARGUMENT", "Request body must be valid JSON.")
    }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        sanitizePublicMessage(
          parsed.error.issues[0]?.message ?? "Request payload failed schema validation.",
          "Request payload failed schema validation.",
        ),
      )
    }
    return parsed.data
  }

  const makeAuthorizedCaseProjectCounter = (principal: AuthPrincipal) => {
    return (caseId: string, caseVersion: string): number => {
      let total = 0
      for (const wsId of workspaceRegistry.listWorkspaceIds()) {
        if (!isWorkspaceAllowed(principal, wsId)) continue
        const allowed = resolveAuthorizedProjectIds(principal, wsId)
        if (allowed !== "all" && allowed.length === 0) continue
        try {
          total += workspaceRegistry
            .getMountedWorkspace(wsId)
            .store.countProjectsByCaseOrigin(
              caseId,
              caseVersion,
              allowed === "all" ? undefined : allowed,
            )
        } catch {
          // ignore unmounted workspace during authorized count
        }
      }
      return total
    }
  }

  app.get("/v1/case-packages", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_READ)
      const body = CasePackageListResponseSchema.parse({
        ok: true,
        operationId: "casePackages.list",
        data: casePackageManager.list({
          countAssociatedProjects: makeAuthorizedCaseProjectCounter(principal),
        }),
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "casePackages.list")
    }
  })

  app.get("/v1/case-packages/:caseId/:version", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_READ)
      const { caseId, version } = parseCasePackageParams(c)
      const detail = casePackageManager.get(caseId, version, {
        countAssociatedProjects: makeAuthorizedCaseProjectCounter(principal),
      })
      if (!detail) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case package not found.")
      }
      const body = CasePackageDetailResponseSchema.parse({
        ok: true,
        operationId: "casePackages.get",
        data: detail,
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "casePackages.get")
    }
  })

  app.get("/v1/case-packages/:caseId/:version/preview", (c) => {
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_READ)
      const { caseId, version } = parseCasePackageParams(c)
      const png = casePackageManager.getPreviewPng(caseId, version)
      if (!png) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case package preview not found.")
      }
      return new Response(new Uint8Array(png), {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(png.byteLength),
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
          "X-MS-Protocol-Version": String(protocolVersion),
        },
      })
    } catch (err) {
      return respondError(c, err, "casePackages.preview")
    }
  })

  app.post("/v1/case-packages/:caseId/:version/prepare", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      const { caseId, version } = parseCasePackageParams(c)
      const reqBody = await parseOptionalJsonBody(c, CasePackagePrepareRequestSchema)
      const result = await casePackageManager.prepare(caseId, version, {
        wait: reqBody.wait,
        countAssociatedProjects: makeAuthorizedCaseProjectCounter(principal),
      })
      if (!result) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case package not found.")
      }
      const body = CasePackageActionResponseSchema.parse({
        ok: true,
        operationId: "casePackages.prepare",
        data: result,
      })
      const status =
        !reqBody.wait &&
        result.accepted &&
        result.casePackage.cacheStatus === "downloading"
          ? 202
          : 200
      return c.json(body, status)
    } catch (err) {
      return respondError(c, err, "casePackages.prepare")
    }
  })

  app.post("/v1/case-packages/:caseId/:version/pause", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      const { caseId, version } = parseCasePackageParams(c)
      const result = await casePackageManager.pause(caseId, version, {
        countAssociatedProjects: makeAuthorizedCaseProjectCounter(principal),
      })
      if (!result) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case package not found.")
      }
      const body = CasePackageActionResponseSchema.parse({
        ok: true,
        operationId: "casePackages.pause",
        data: result,
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "casePackages.pause")
    }
  })

  app.post("/v1/case-packages/:caseId/:version/retry", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      const { caseId, version } = parseCasePackageParams(c)
      const reqBody = await parseOptionalJsonBody(c, CasePackageRetryRequestSchema)
      const result = await casePackageManager.retry(caseId, version, {
        clean: reqBody.clean,
        wait: reqBody.wait,
        countAssociatedProjects: makeAuthorizedCaseProjectCounter(principal),
      })
      if (!result) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case package not found.")
      }
      const body = CasePackageActionResponseSchema.parse({
        ok: true,
        operationId: "casePackages.retry",
        data: result,
      })
      const status =
        !reqBody.wait &&
        result.accepted &&
        result.casePackage.cacheStatus === "downloading"
          ? 202
          : 200
      return c.json(body, status)
    } catch (err) {
      return respondError(c, err, "casePackages.retry")
    }
  })

  app.post("/v1/case-packages/:caseId/:version/verify", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_READ)
      const { caseId, version } = parseCasePackageParams(c)
      const allowQuarantine = hasPermission(
        principal,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      )
      const result = await casePackageManager.verify(caseId, version, {
        allowQuarantine,
        countAssociatedProjects: makeAuthorizedCaseProjectCounter(principal),
      })
      if (!result) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", "Case package not found.")
      }
      const body = CasePackageActionResponseSchema.parse({
        ok: true,
        operationId: "casePackages.verify",
        data: result,
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "casePackages.verify")
    }
  })

  async function parseRequiredJsonBody<T>(
    c: Context,
    schema: SafeParseSchema<T>,
    fallbackMessage: string,
  ): Promise<T> {
    const rawText = await c.req.text()
    let rawJson: unknown
    try {
      rawJson = JSON.parse(rawText)
    } catch {
      throw new CoreStoreError("INVALID_ARGUMENT", "Request body must be valid JSON.")
    }
    const parsed = schema.safeParse(rawJson)
    if (!parsed.success) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        sanitizePublicMessage(
          parsed.error.issues[0]?.message ?? fallbackMessage,
          fallbackMessage,
        ),
      )
    }
    return parsed.data
  }

  function assertNotCommentGrantScoped(
    principal: AuthPrincipal,
    reason: string,
    message: string,
  ): void {
    if (
      typeof principal.commentGrantId === "string" &&
      principal.commentGrantId.trim().length > 0
    ) {
      throw new AuthError(403, "PERMISSION_DENIED", message, {
        details: { reason },
      })
    }
  }

  app.post("/v1/case-packages/:caseId/:version/instantiate", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertNotCommentGrantScoped(
        principal,
        "COMMENT_GRANT_INSTANTIATE_FORBIDDEN",
        `Comment-grant-scoped principal "${principal.actorId}" cannot instantiate case packages.`,
      )
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.PROJECT_WRITE)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.ARTIFACT_WRITE)

      const { caseId, version } = parseCasePackageParams(c)
      const reqBody = await parseRequiredJsonBody(
        c,
        CasePackageInstantiateRequestSchema,
        "Instantiate request payload failed schema validation.",
      )
      assertWorkspacePermission(
        principal,
        reqBody.workspaceId,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      )
      assertWorkspacePermission(
        principal,
        reqBody.workspaceId,
        SERVICE_PERMISSIONS.PROJECT_WRITE,
      )
      assertWorkspacePermission(
        principal,
        reqBody.workspaceId,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      )
      if (
        reqBody.resumeProjectId &&
        !isProjectAllowed(principal, reqBody.workspaceId, reqBody.resumeProjectId)
      ) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized to resume setup on project "${reqBody.resumeProjectId}".`,
          {
            details: {
              workspaceId: reqBody.workspaceId,
              projectId: reqBody.resumeProjectId,
            },
          },
        )
      }

      const data = await casePackageInstantiator.instantiate({
        principal,
        caseId,
        caseVersion: version,
        request: reqBody,
      })
      const body = CasePackageInstantiateResponseSchema.parse({
        ok: true,
        operationId: "casePackages.instantiate",
        data,
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "casePackages.instantiate")
    }
  })

  // --- Cross-Port Authoritative Workspace Resume Records (B3 / v11) ---

  app.get("/v1/workspaces/:wsId/resume-records", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      const wsId = parseConcreteResourceId(c.req.param("wsId"), "workspaceId")
      assertWorkspacePermission(principal, wsId, SERVICE_PERMISSIONS.WORKSPACE_READ)

      const rawProjectId = c.req.query("projectId")?.trim()
      const projectId = rawProjectId
        ? parseConcreteResourceId(rawProjectId, "projectId")
        : undefined
      if (projectId && !isProjectAllowed(principal, wsId, projectId)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for project "${projectId}" in workspace "${wsId}".`,
          { details: { workspaceId: wsId, projectId } },
        )
      }

      const rawLimit = c.req.query("limit")?.trim()
      let limit: number | undefined
      if (rawLimit !== undefined && rawLimit !== "") {
        const parsed = Number(rawLimit)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            "limit query parameter must be an integer between 1 and 200.",
            { details: { field: "limit" } },
          )
        }
        limit = parsed
      }

      const store = workspaceRegistry.getMountedWorkspace(wsId).store
      const allowed = resolveAuthorizedProjectIds(principal, wsId)
      const records = store
        .listWorkspaceResumeRecords({
          actorId: principal.actorId,
          allowedProjectIds: allowed === "all" ? undefined : allowed,
          projectId,
          limit,
        })
        .filter((rec) => isProjectAllowed(principal, wsId, rec.projectId))

      const body = WorkspaceResumeRecordListResponseSchema.parse({
        ok: true,
        operationId: "workspaces.listResumeRecords",
        data: {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: wsId,
          items: records,
          totalCount: records.length,
        },
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "workspaces.listResumeRecords")
    }
  })

  app.put("/v1/workspaces/:wsId/projects/:projectId/resume-record", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertNotCommentGrantScoped(
        principal,
        "COMMENT_GRANT_RESUME_WRITE_FORBIDDEN",
        `Comment-grant-scoped principal "${principal.actorId}" cannot persist workspace resume records.`,
      )
      const wsId = parseConcreteResourceId(c.req.param("wsId"), "workspaceId")
      const projectId = parseConcreteResourceId(
        c.req.param("projectId"),
        "projectId",
      )
      assertProjectPermission(
        principal,
        wsId,
        projectId,
        SERVICE_PERMISSIONS.PROJECT_WRITE,
      )

      const reqBody = await parseRequiredJsonBody(
        c,
        WorkspaceResumeRecordPutRequestSchema,
        "Resume record payload failed schema validation.",
      )

      const store = workspaceRegistry.getMountedWorkspace(wsId).store
      const saved = store.upsertWorkspaceResumeRecord({
        actorId: principal.actorId,
        projectId,
        volumeRef: reqBody.volumeRef,
        segmentationRef: reqBody.segmentationRef,
        draftId: reqBody.draftId,
        draftHeadRevision: reqBody.draftHeadRevision,
        activeModuleId: reqBody.activeModuleId,
        viewportState: reqBody.viewportState,
        linkedMeshRefs: reqBody.linkedMeshRefs,
        linkedMeasurementRefs: reqBody.linkedMeasurementRefs,
      })

      const body = WorkspaceResumeRecordPutResponseSchema.parse({
        ok: true,
        operationId: "projects.saveResumeRecord",
        data: saved,
      })
      return c.json(body, 200)
    } catch (err) {
      return respondError(c, err, "projects.saveResumeRecord")
    }
  })

  // --- Studio Multi-Hospital Branding (Logo, Product Name & Institution Subtitle) ---

  app.get("/v1/branding", (c) => {
    c.header("Cache-Control", "no-store")
    return c.json({ ok: true, data: brandingStore.get() }, 200)
  })

  app.put("/v1/branding", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      const body = (await c.req.json().catch(() => ({}))) as {
        productName?: unknown
        subtitle?: unknown
        logoDataUrl?: unknown
      }
      const updated = brandingStore.save(body)
      return c.json({ ok: true, data: updated }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  // --- Studio Agent LLM Providers (Read-Only Local CLI Discovery: Pi / Claude / Codex + Encrypted Server BYOK + Chat Proxy) ---

  app.get("/v1/agent/providers/catalog", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const refresh =
        c.req.query("refresh") === "1" || c.req.query("refresh") === "true"
      const data = agentLlmRuntime.getCatalog({ force: refresh })
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/agent/providers/credentials", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      const parsed = await parseJsonBody(
        c,
        SaveLlmCredentialRequestSchema,
        "agent.providers.credentials.save",
      )
      if (!parsed.ok) return parsed.response
      const status = agentLlmRuntime.saveCredential(
        parsed.data.provider,
        parsed.data.apiKey,
        parsed.data.baseUrl,
      )
      return c.json({ ok: true, data: { provider: parsed.data.provider, status } }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.delete("/v1/agent/providers/credentials/:provider", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
      const parsed = LlmByokProviderKindSchema.safeParse(c.req.param("provider"))
      if (!parsed.success) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Unsupported BYOK provider.")
      }
      const status = agentLlmRuntime.deleteCredential(parsed.data)
      return c.json({ ok: true, data: { provider: parsed.data, status } }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/agent/providers/test", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        TestLlmProviderRequestSchema,
        "agent.providers.test",
      )
      if (!parsed.ok) return parsed.response
      const result = await agentLlmRuntime.testConnection(
        parsed.data,
        c.req.raw.signal,
      )
      return c.json({ ok: true, data: result }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/agent/chat/completions", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        AgentChatCompletionRequestSchema,
        "agent.chat.completions",
      )
      if (!parsed.ok) return parsed.response
      const result = await agentLlmRuntime.completeChat(
        parsed.data,
        c.req.raw.signal,
      )
      return c.json({ ok: true, data: result }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/agent/chat/stream", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        AgentChatCompletionRequestSchema,
        "agent.chat.stream",
      )
      if (!parsed.ok) return parsed.response
      return streamSSE(c, async (stream) => {
        try {
          await agentLlmRuntime.streamChat(
            parsed.data,
            async (evt) => {
              await stream.writeSSE({
                event: evt.type,
                data: JSON.stringify(evt),
              })
            },
            c.req.raw.signal,
          )
        } catch {
          // Error event already emitted by streamChat; exit cleanly.
        }
      })
    } catch (err) {
      return respondError(c, err)
    }
  })

  // --- Studio Agent Durable Sessions (SQLite history, full-text search, fork, export & wakes) ---

  const resolveAgentSessionWorkspaceId = (c: Context): string => {
    const requested = c.req.query("workspaceId")?.trim()
    if (requested) return requested
    return workspaceRegistry.listWorkspaceIds()[0] ?? primaryWorkspaceId
  }

  app.get("/v1/agent/sessions", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const wsId = resolveAgentSessionWorkspaceId(c)
      const scopeKey = c.req.query("scopeKey")?.trim() || undefined
      const q = c.req.query("q")?.trim() || ""
      const limitRaw = Number(c.req.query("limit") ?? "")
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined
      const sessions = agentSessionStore.listSessions(wsId, { scopeKey, limit })
      const matches = q
        ? agentSessionStore.searchSessions(wsId, q, { scopeKey, limit })
        : undefined
      return c.json(
        { ok: true, data: { sessions, ...(matches ? { matches } : {}) } },
        200,
      )
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.get("/v1/agent/sessions/:sessionId", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const wsId = resolveAgentSessionWorkspaceId(c)
      const sessionId = c.req.param("sessionId").trim()
      const detail = agentSessionStore.getSession(wsId, sessionId)
      if (!detail) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", `Agent session "${sessionId}" was not found.`)
      }
      return c.json({ ok: true, data: detail }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.put("/v1/agent/sessions/:sessionId", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      const principal = authenticate(c, authManager)
      assertGlobalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_READ)
      const wsId = resolveAgentSessionWorkspaceId(c)
      const sessionId = c.req.param("sessionId").trim()
      if (!sessionId || sessionId.length > 160) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Invalid sessionId.")
      }
      const parsed = await parseJsonBody(
        c,
        StudioAgentSessionUpsertRequestSchema,
        "agent.sessions.upsert",
      )
      if (!parsed.ok) return parsed.response
      const saved = agentSessionStore.upsertSession(wsId, sessionId, parsed.data)
      return c.json({ ok: true, data: saved }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.patch("/v1/agent/sessions/:sessionId", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const wsId = resolveAgentSessionWorkspaceId(c)
      const sessionId = c.req.param("sessionId").trim()
      const parsed = await parseJsonBody(
        c,
        StudioAgentSessionRenameRequestSchema,
        "agent.sessions.rename",
      )
      if (!parsed.ok) return parsed.response
      const updated = agentSessionStore.renameSession(wsId, sessionId, parsed.data.title)
      return c.json({ ok: true, data: updated }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/agent/sessions/:sessionId/fork", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const wsId = resolveAgentSessionWorkspaceId(c)
      const sessionId = c.req.param("sessionId").trim()
      const parsed = await parseJsonBody(
        c,
        StudioAgentSessionForkRequestSchema,
        "agent.sessions.fork",
      )
      if (!parsed.ok) return parsed.response
      const forked = agentSessionStore.forkSession(wsId, sessionId, parsed.data.title)
      return c.json({ ok: true, data: forked }, 201)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.delete("/v1/agent/sessions/:sessionId", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const wsId = resolveAgentSessionWorkspaceId(c)
      const sessionId = c.req.param("sessionId").trim()
      const deleted = agentSessionStore.deleteSession(wsId, sessionId)
      if (!deleted) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", `Agent session "${sessionId}" was not found.`)
      }
      return c.json({ ok: true, data: { deleted: true, sessionId } }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.get("/v1/agent/sessions/:sessionId/export", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const wsId = resolveAgentSessionWorkspaceId(c)
      const sessionId = c.req.param("sessionId").trim()
      const exported = agentSessionStore.exportSessionMarkdown(wsId, sessionId)
      return c.json({ ok: true, data: exported }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/agent/sessions/:sessionId/wakes/:wakeId/dismiss", (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const wsId = resolveAgentSessionWorkspaceId(c)
      const sessionId = c.req.param("sessionId").trim()
      const wakeId = c.req.param("wakeId").trim()
      const detail = agentSessionStore.dismissPendingWake(wsId, sessionId, wakeId)
      return c.json({ ok: true, data: detail }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  // --- Open Artifacts Harness Integration (ClinMesh-aligned L2/L3/L4) ---

  const captureOpenArtifactHostOrigin = (c: Context): void => {
    openArtifactService.registerHostOrigin(c.req.header("origin"))
    openArtifactService.registerHostOrigin(c.req.url)
  }

  app.get("/v1/open-artifact/status", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
      const data = await openArtifactService.getStatus({ probeConnect: true })
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.patch("/v1/open-artifact/config", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
      const parsed = await parseJsonBody(
        c,
        UpdateOpenArtifactConfigRequestSchema,
        "openArtifact.config.update",
      )
      if (!parsed.ok) return parsed.response
      const data = await openArtifactService.updateConfig(parsed.data)
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/daemon/start", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
      const data = await openArtifactService.startDaemon()
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/daemon/stop", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const data = await openArtifactService.stopDaemon()
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/daemon/restart", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
      const data = await openArtifactService.restartDaemon()
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.get("/v1/open-artifact/artifacts", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
      const data = await openArtifactService.listArtifacts()
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/artifacts/:id/open", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
      const id = c.req.param("id").trim()
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Invalid artifact id.")
      }
      const data = await openArtifactService.openArtifact(id)
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.patch("/v1/open-artifact/artifacts/:id", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const id = c.req.param("id").trim()
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Invalid artifact id.")
      }
      const parsed = await parseJsonBody(
        c,
        UpdateOpenArtifactMetadataRequestSchema,
        "openArtifact.metadata.update",
      )
      if (!parsed.ok) return parsed.response
      const artifact = await openArtifactService.updateArtifactMetadata(id, parsed.data)
      return c.json({ ok: true, data: { artifact } }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.delete("/v1/open-artifact/artifacts/:id", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const id = c.req.param("id").trim()
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Invalid artifact id.")
      }
      const data = await openArtifactService.deleteArtifact(id)
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.get("/v1/open-artifact/artifacts/:id/thumbnail", async (c) => {
    try {
      authenticate(c, authManager)
      const id = c.req.param("id").trim()
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new CoreStoreError("INVALID_ARGUMENT", "Invalid artifact id.")
      }
      const thumb = await openArtifactService.fetchArtifactThumbnail(id, c.req.query("v"))
      if (!thumb) {
        return c.json({ ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "No thumbnail available", retryable: false } }, 404)
      }
      return new Response(Buffer.from(thumb.bytes), {
        status: 200,
        headers: {
          "content-type": thumb.contentType,
          "cache-control": "private, max-age=60",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      })
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/tools/call", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
      const parsed = await parseJsonBody(
        c,
        OpenArtifactToolCallRequestSchema,
        "openArtifact.tools.call",
      )
      if (!parsed.ok) return parsed.response
      const data = await openArtifactService.callTool(
        parsed.data.toolName,
        parsed.data.args,
        parsed.data.sessionId,
        parsed.data.sessionTitle,
      )
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/files/list", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        OpenArtifactListFilesRequestSchema,
        "openArtifact.files.list",
      )
      if (!parsed.ok) return parsed.response
      const entries = await openArtifactService.listArtifactFiles(
        parsed.data.path,
        parsed.data.sessionId,
      )
      return c.json({ ok: true, data: { entries } }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/files/read", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        OpenArtifactReadFileRequestSchema,
        "openArtifact.files.read",
      )
      if (!parsed.ok) return parsed.response
      const file = await openArtifactService.readArtifactFile(
        parsed.data.path,
        parsed.data.sessionId,
      )
      return c.json({ ok: true, data: file }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/files/write", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        OpenArtifactWriteFileRequestSchema,
        "openArtifact.files.write",
      )
      if (!parsed.ok) return parsed.response
      const written = await openArtifactService.writeArtifactFile(
        parsed.data.path,
        parsed.data.content,
        parsed.data.sessionId,
      )
      return c.json({ ok: true, data: written }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/sessions/attach", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
      const parsed = await parseJsonBody(
        c,
        OpenArtifactSessionAttachRequestSchema,
        "openArtifact.sessions.attach",
      )
      if (!parsed.ok) return parsed.response
      const data = await openArtifactService.attachSession(
        parsed.data.sessionId,
        parsed.data.title,
        parsed.data.status ?? "idle",
      )
      return c.json({ ok: true, data }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.post("/v1/open-artifact/sessions/status", async (c) => {
    c.header("Cache-Control", "no-store")
    try {
      authenticate(c, authManager)
      const parsed = await parseJsonBody(
        c,
        OpenArtifactSessionStatusRequestSchema,
        "openArtifact.sessions.status",
      )
      if (!parsed.ok) return parsed.response
      await openArtifactService.setSessionStatus(
        parsed.data.sessionId,
        parsed.data.status,
      )
      return c.json({ ok: true, data: { updated: true } }, 200)
    } catch (err) {
      return respondError(c, err)
    }
  })

  app.get("/v1/open-artifact/events", (c) => {
    try {
      authenticate(c, authManager)
      captureOpenArtifactHostOrigin(c)
    } catch (err) {
      return respondError(c, err)
    }
    c.header("Cache-Control", "no-cache, no-transform")
    c.header("X-Accel-Buffering", "no")
    return streamSSE(c, async (stream) => {
      const controller = new AbortController()
      let resolved = false
      let resolveDone: (() => void) | null = null
      const finish = () => {
        if (resolved) return
        resolved = true
        controller.abort()
        resolveDone?.()
      }
      c.req.raw.signal.addEventListener("abort", finish, { once: true })
      stream.onAbort(finish)
      activeSseCleanups.add(finish)

      let writeChain = Promise.resolve()
      const enqueue = (event: OpenArtifactSseEvent) => {
        if (controller.signal.aborted) return
        writeChain = writeChain
          .then(async () => {
            if (controller.signal.aborted) return
            await stream.writeSSE({
              event: event.type,
              data: JSON.stringify(event),
            })
          })
          .catch(() => undefined)
      }

      const initialStatus = await openArtifactService.getStatus({
        probeConnect: true,
      })
      enqueue({
        type: "state",
        daemonState: initialStatus.daemonState,
        daemonUrl: initialStatus.daemonUrl,
        daemonVersion: initialStatus.daemonVersion,
        daemonError: initialStatus.daemonError,
        embedOrigins: initialStatus.embedOrigins,
      })

      const unsubscribe = openArtifactService.subscribe(enqueue)
      const ping = setInterval(() => {
        if (controller.signal.aborted) return
        writeChain = writeChain
          .then(async () => {
            if (controller.signal.aborted) return
            await stream.writeSSE({ event: "ping", data: "{}" })
          })
          .catch(() => undefined)
      }, 20_000)

      await new Promise<void>((res) => {
        resolveDone = res
        if (controller.signal.aborted) res()
      })

      clearInterval(ping)
      unsubscribe()
      activeSseCleanups.delete(finish)
    })
  })

  if (options.webDir) {
    registerStaticWebRoutes(app, {
      webDir: options.webDir,
      allowedEmbedOrigins: options.allowedEmbedOrigins,
    })
  }

  app.notFound((c) => {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      error: {
        code: "RESOURCE_NOT_FOUND",
        message: "Requested endpoint does not exist.",
        retryable: false,
        suggestions: ["Check GET /v1/health or GET /v1/schemas."],
      },
    })
    return c.json(body, 404)
  })

  app.onError((_err, c) => {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected internal server error occurred.",
        retryable: true,
      },
    })
    return c.json(body, 500)
  })

  return {
    app,
    workerManager,
    workerScheduler,
    authManager,
    workspaceRegistry,
    operationRegistry,
    viewSessionRegistry,
    casePackageManager,
    casePackageInstantiator,
    aiRuntimeCoordinator,
    agentSessionStore,
    openArtifactService,
    async close() {
      for (const cleanup of [...activeSseCleanups]) {
        cleanup()
      }
      activeSseCleanups.clear()
      openArtifactService.close()
      agentSessionStore.close()
      await operationRegistry.close()
      await aiRuntimeCoordinator.close()
      await casePackageManager.close()
      caseRunner.close()
      workspaceRegistry.close()
      await workerManager.close()
    },
  }
}

const cliRuntime = createServerRuntime({ persistentWorker: false })
export default cliRuntime.app
