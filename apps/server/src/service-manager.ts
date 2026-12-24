import { randomUUID } from "node:crypto"
import { serve } from "@hono/node-server"
import {
  type AuthPrincipal,
  type HealthResponse,
  type LoopbackHost,
  LoopbackHostSchema,
  SERVICE_PROTOCOL_VERSION,
  type ServiceDiscoveryRecord,
  type ServiceMode,
  type ServiceRecoverySummary,
} from "@medical-spatial/contracts"
import {
  type CheckpointPolicyOptions,
  type CoreResourceBudget,
  CoreStoreError,
  type ObservationBundleFaultHooks,
  type ProjectExportFaultHooks,
  type ProjectImportFaultHooks,
  type ResearchExecutorAdapter,
  type StoreFaultHooks,
  type UploadQuotaConfig,
  type WorkspaceBackupFaultHooks,
  type WorkspaceRestoreFaultHooks,
  acquireOrDiscoverWorkspaceLock,
  formatLoopbackBaseUrl,
} from "@medical-spatial/core"
import { createServerRuntime, type ServerRuntime } from "./app.js"
import type { AiRuntimeCoordinatorOptions } from "./ai-providers/index.js"
import type { CasePackageInstantiatorFaultHooks } from "./case-package-instantiator.js"
import type { CasePackageManifestOverride } from "./case-package-manager.js"
import {
  AuthManager,
  type IssueCredentialInput,
  type IssuedCredential,
} from "./auth.js"
import type { WorkerManagerOptions } from "./worker-manager.js"
import { WorkspaceRegistry } from "./workspace-registry.js"

export interface EnsureWorkspaceServiceOptions {
  workspaceDir: string
  workspaceId?: string
  hostName: string
  mode?: ServiceMode
  host?: LoopbackHost
  port?: number
  serviceId?: string
  protocolVersion?: number
  expectedProtocolVersion?: number
  startupWaitTimeoutMs?: number
  healthTimeoutMs?: number
  persistentWorker?: boolean
  autoShutdownWhenIdle?: boolean
  initialCredentials?: IssueCredentialInput[]
  workerOptions?: WorkerManagerOptions
  resourceBudget?: Partial<CoreResourceBudget>
  researchExecutorAdapter?: ResearchExecutorAdapter
  aiRuntimeOptions?: Omit<
    AiRuntimeCoordinatorOptions,
    "authManager" | "getOperationRegistry" | "nowMs"
  >
  allowedImportRoots?: readonly string[]
  allowedRestoreRoots?: readonly string[]
  caseRoots?: readonly string[]
  caseBundlesDir?: string
  caseCacheDir?: string
  bundledCasePacksDir?: string
  casePackageFetchImpl?: typeof globalThis.fetch
  casePackageManifestOverrides?: readonly CasePackageManifestOverride[]
  autoPrepareDefaultCase?: boolean
  localCliProviders?: boolean
  localCliHomeDir?: string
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
  onShutdown?: () => void
}

export interface OwnedWorkspaceService {
  role: "owner"
  isOwner: true
  baseUrl: string
  host: LoopbackHost
  port: number
  discovery: ServiceDiscoveryRecord
  recoverySummary: ServiceRecoverySummary
  runtime: ServerRuntime
  authManager: AuthManager
  workspaceRegistry: WorkspaceRegistry
  issuedCredentials: IssuedCredential[]
  stop: () => Promise<void>
}

export interface ReusedWorkspaceService {
  role: "client"
  isOwner: false
  baseUrl: string
  host: LoopbackHost
  port: number
  discovery: ServiceDiscoveryRecord
  health: HealthResponse
  stop: () => Promise<void>
}

export type EnsureWorkspaceServiceResult =
  | OwnedWorkspaceService
  | ReusedWorkspaceService

export interface MultiWorkspaceSpec {
  workspaceDir: string
  workspaceId?: string
}

export interface StartMultiWorkspaceServiceOptions {
  workspaces: MultiWorkspaceSpec[]
  mode?: ServiceMode
  host?: LoopbackHost
  port?: number
  serviceId?: string
  protocolVersion?: number
  persistentWorker?: boolean
  autoShutdownWhenIdle?: boolean
  initialCredentials?: IssueCredentialInput[]
  workerOptions?: WorkerManagerOptions
  resourceBudget?: Partial<CoreResourceBudget>
  researchExecutorAdapter?: ResearchExecutorAdapter
  aiRuntimeOptions?: Omit<
    AiRuntimeCoordinatorOptions,
    "authManager" | "getOperationRegistry" | "nowMs"
  >
  allowedImportRoots?: readonly string[]
  allowedRestoreRoots?: readonly string[]
  caseRoots?: readonly string[]
  caseBundlesDir?: string
  caseCacheDir?: string
  bundledCasePacksDir?: string
  casePackageFetchImpl?: typeof globalThis.fetch
  casePackageManifestOverrides?: readonly CasePackageManifestOverride[]
  autoPrepareDefaultCase?: boolean
  localCliProviders?: boolean
  localCliHomeDir?: string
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
  onShutdown?: () => void
}

export interface ManagedMultiWorkspaceService {
  baseUrl: string
  host: LoopbackHost
  port: number
  serviceId: string
  discoveries: ServiceDiscoveryRecord[]
  recoverySummaries: Record<string, ServiceRecoverySummary>
  runtime: ServerRuntime
  authManager: AuthManager
  workspaceRegistry: WorkspaceRegistry
  issuedCredentials: IssuedCredential[]
  stop: () => Promise<void>
}

export function assertLoopbackBindHost(host: string): LoopbackHost {
  const parsed = LoopbackHostSchema.safeParse(host)
  if (!parsed.success) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Core service binds strictly to loopback addresses (127.0.0.1, localhost, or ::1).",
      {
        suggestions: [
          "Set host to 127.0.0.1 (recommended) or localhost.",
        ],
      },
    )
  }
  return parsed.data
}

// WHATWG Fetch Standard blocked ports >= 1024 that Undici/browsers reject with "bad port".
const FETCH_BLOCKED_EPHEMERAL_PORTS = new Set<number>([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6697, 10080,
])

function bindOnceLoopbackHttpServer(params: {
  runtime: ServerRuntime
  host: LoopbackHost
  port: number
}): Promise<{
  port: number
  closeHttp: () => Promise<void>
}> {
  return new Promise((resolveStart, rejectStart) => {
    const server = serve(
      {
        fetch: params.runtime.app.fetch,
        hostname: params.host,
        port: params.port,
      },
      (info) => {
        resolveStart({
          port: info.port,
          closeHttp: () =>
            new Promise<void>((resolveClose) => {
              server.close(() => resolveClose())
            }),
        })
      },
    )
    server.on("error", (err) => {
      rejectStart(err)
    })
  })
}

async function bindLoopbackHttpServer(params: {
  runtime: ServerRuntime
  host: LoopbackHost
  port: number
}): Promise<{
  port: number
  closeHttp: () => Promise<void>
}> {
  if (params.port !== 0) {
    return bindOnceLoopbackHttpServer(params)
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const bound = await bindOnceLoopbackHttpServer(params)
    if (!FETCH_BLOCKED_EPHEMERAL_PORTS.has(bound.port)) {
      return bound
    }
    await bound.closeHttp()
  }
  return bindOnceLoopbackHttpServer(params)
}

/**
 * Reusable local service discovery & startup lifecycle helper (MS-09 / MS-10 public contract).
 *
 * - Acquires canonical exclusive workspace lock or connects to an existing compatible live service.
 * - Rejects incompatible protocol versions (SERVICE_PROTOCOL_INCOMPATIBLE) and unreachable live
 *   locks (SERVICE_UNREACHABLE) without disturbing the existing writer.
 * - On stale-lock reclamation, verifies SQLite integrity, prior receipts, and immutable assets
 *   BEFORE publishing discovery or accepting writes.
 */
export async function ensureWorkspaceService(
  options: EnsureWorkspaceServiceOptions,
): Promise<EnsureWorkspaceServiceResult> {
  const host = assertLoopbackBindHost(options.host ?? "127.0.0.1")
  const mode: ServiceMode = options.mode ?? "host-managed"
  const protocolVersion = options.protocolVersion ?? SERVICE_PROTOCOL_VERSION
  const expectedProtocolVersion =
    options.expectedProtocolVersion ?? SERVICE_PROTOCOL_VERSION
  const serviceId =
    options.serviceId ?? `svc-${randomUUID().replaceAll("-", "").slice(0, 16)}`

  const lockResult = await acquireOrDiscoverWorkspaceLock({
    workspaceDir: options.workspaceDir,
    serviceId,
    mode,
    host,
    protocolVersion,
    expectedProtocolVersion,
    startupWaitTimeoutMs: options.startupWaitTimeoutMs,
    healthTimeoutMs: options.healthTimeoutMs,
  })

  if (lockResult.status === "reused") {
    return {
      role: "client",
      isOwner: false,
      baseUrl: formatLoopbackBaseUrl(
        lockResult.discovery.host,
        lockResult.discovery.port,
      ),
      host: lockResult.discovery.host,
      port: lockResult.discovery.port,
      discovery: lockResult.discovery,
      health: lockResult.health,
      stop: async () => {},
    }
  }

  let stopImpl: () => Promise<void> = async () => {}
  let stopping = false
  const triggerShutdown = () => {
    void stopImpl()
  }

  const authManager = new AuthManager(
    options.nowMs ? { nowMs: options.nowMs } : undefined,
  )
  const issuedCredentials: IssuedCredential[] = []
  for (const cred of options.initialCredentials ?? []) {
    issuedCredentials.push(authManager.issueCredential(cred))
  }

  const workspaceRegistry = new WorkspaceRegistry({
    serviceId,
    mode,
    protocolVersion,
    autoShutdownWhenIdle: options.autoShutdownWhenIdle ?? false,
    onIdleShutdown: triggerShutdown,
  })

  let mounted
  try {
    mounted = await workspaceRegistry.mountWorkspace({
      workspaceDir: lockResult.canonicalDir,
      workspaceId: options.workspaceId,
      lockHandle: lockResult.handle,
      staleLockReclaimed: lockResult.staleLockReclaimed,
      previousOwnerPid: lockResult.previousOwnerPid,
      previousServiceId: lockResult.previousServiceId,
      serviceId,
      mode,
      host,
      protocolVersion,
    })
  } catch (err) {
    workspaceRegistry.close()
    throw err
  }

  const runtime = createServerRuntime({
    persistentWorker: options.persistentWorker ?? false,
    workerOptions: { logger: () => {}, ...options.workerOptions },
    resourceBudget: options.resourceBudget,
    researchExecutorAdapter: options.researchExecutorAdapter,
    aiRuntimeOptions: options.aiRuntimeOptions,
    allowedImportRoots: options.allowedImportRoots,
    allowedRestoreRoots: options.allowedRestoreRoots,
    caseRoots: options.caseRoots,
    caseBundlesDir: options.caseBundlesDir,
    caseCacheDir: options.caseCacheDir,
    bundledCasePacksDir: options.bundledCasePacksDir,
    casePackageFetchImpl: options.casePackageFetchImpl,
    casePackageManifestOverrides: options.casePackageManifestOverrides,
    autoPrepareDefaultCase: options.autoPrepareDefaultCase,
    localCliProviders: options.localCliProviders,
    localCliHomeDir: options.localCliHomeDir,
    webDir: options.webDir,
    allowedEmbedOrigins: options.allowedEmbedOrigins,
    uploadLimits: options.uploadLimits,
    nowMs: options.nowMs,
    getFaultHooks: options.getFaultHooks,
    getProjectExportFaultHooks: options.getProjectExportFaultHooks,
    getObservationBundleFaultHooks: options.getObservationBundleFaultHooks,
    getProjectImportFaultHooks: options.getProjectImportFaultHooks,
    getWorkspaceBackupFaultHooks: options.getWorkspaceBackupFaultHooks,
    getWorkspaceRestoreFaultHooks: options.getWorkspaceRestoreFaultHooks,
    getCaseInstantiateFaultHooks: options.getCaseInstantiateFaultHooks,
    checkpointPolicy: options.checkpointPolicy,
    eventRetentionLimit: options.eventRetentionLimit,
    runEventRetentionLimit: options.runEventRetentionLimit,
    sseKeepaliveMs: options.sseKeepaliveMs,
    serviceId,
    serviceMode: mode,
    protocolVersion,
    authManager,
    workspaceRegistry,
    onShutdownRequested: triggerShutdown,
  })

  let bound: { port: number; closeHttp: () => Promise<void> }
  try {
    bound = await bindLoopbackHttpServer({
      runtime,
      host,
      port: options.port ?? 0,
    })
  } catch (err) {
    await runtime.close()
    throw err
  }

  let discovery: ServiceDiscoveryRecord
  try {
    ;[discovery] = workspaceRegistry.publishDiscoveries({
      host,
      port: bound.port,
    })
  } catch (err) {
    await bound.closeHttp()
    await runtime.close()
    throw err
  }

  stopImpl = async () => {
    if (stopping) return
    stopping = true
    await bound.closeHttp()
    await runtime.close()
    options.onShutdown?.()
  }

  return {
    role: "owner",
    isOwner: true,
    baseUrl: formatLoopbackBaseUrl(host, bound.port),
    host,
    port: bound.port,
    discovery,
    recoverySummary: mounted.recoverySummary,
    runtime,
    authManager,
    workspaceRegistry,
    issuedCredentials,
    stop: stopImpl,
  }
}

/**
 * Starts a single shared Core service hosting multiple workspaces simultaneously,
 * each exclusively locked by this process and isolated by per-principal scope.
 */
export async function startMultiWorkspaceService(
  options: StartMultiWorkspaceServiceOptions,
): Promise<ManagedMultiWorkspaceService> {
  if (options.workspaces.length === 0) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "At least one workspace must be provided to startMultiWorkspaceService.",
    )
  }

  const host = assertLoopbackBindHost(options.host ?? "127.0.0.1")
  const mode: ServiceMode = options.mode ?? "standalone"
  const protocolVersion = options.protocolVersion ?? SERVICE_PROTOCOL_VERSION
  const serviceId =
    options.serviceId ?? `svc-${randomUUID().replaceAll("-", "").slice(0, 16)}`

  let stopImpl: () => Promise<void> = async () => {}
  let stopping = false
  const triggerShutdown = () => {
    void stopImpl()
  }

  const authManager = new AuthManager(
    options.nowMs ? { nowMs: options.nowMs } : undefined,
  )
  const issuedCredentials: IssuedCredential[] = []
  for (const cred of options.initialCredentials ?? []) {
    issuedCredentials.push(authManager.issueCredential(cred))
  }

  const workspaceRegistry = new WorkspaceRegistry({
    serviceId,
    mode,
    protocolVersion,
    autoShutdownWhenIdle: options.autoShutdownWhenIdle ?? false,
    onIdleShutdown: triggerShutdown,
  })

  const recoverySummaries: Record<string, ServiceRecoverySummary> = {}
  try {
    for (const spec of options.workspaces) {
      const mounted = await workspaceRegistry.mountWorkspace({
        workspaceDir: spec.workspaceDir,
        workspaceId: spec.workspaceId,
        serviceId,
        mode,
        host,
        protocolVersion,
      })
      recoverySummaries[mounted.workspaceId] = mounted.recoverySummary
    }
  } catch (err) {
    workspaceRegistry.close()
    throw err
  }

  const runtime = createServerRuntime({
    persistentWorker: options.persistentWorker ?? false,
    workerOptions: { logger: () => {}, ...options.workerOptions },
    resourceBudget: options.resourceBudget,
    researchExecutorAdapter: options.researchExecutorAdapter,
    aiRuntimeOptions: options.aiRuntimeOptions,
    allowedImportRoots: options.allowedImportRoots,
    allowedRestoreRoots: options.allowedRestoreRoots,
    caseRoots: options.caseRoots,
    caseBundlesDir: options.caseBundlesDir,
    caseCacheDir: options.caseCacheDir,
    bundledCasePacksDir: options.bundledCasePacksDir,
    casePackageFetchImpl: options.casePackageFetchImpl,
    casePackageManifestOverrides: options.casePackageManifestOverrides,
    autoPrepareDefaultCase: options.autoPrepareDefaultCase,
    localCliProviders: options.localCliProviders,
    localCliHomeDir: options.localCliHomeDir,
    webDir: options.webDir,
    allowedEmbedOrigins: options.allowedEmbedOrigins,
    uploadLimits: options.uploadLimits,
    nowMs: options.nowMs,
    getFaultHooks: options.getFaultHooks,
    getProjectExportFaultHooks: options.getProjectExportFaultHooks,
    getObservationBundleFaultHooks: options.getObservationBundleFaultHooks,
    getProjectImportFaultHooks: options.getProjectImportFaultHooks,
    getWorkspaceBackupFaultHooks: options.getWorkspaceBackupFaultHooks,
    getWorkspaceRestoreFaultHooks: options.getWorkspaceRestoreFaultHooks,
    getCaseInstantiateFaultHooks: options.getCaseInstantiateFaultHooks,
    checkpointPolicy: options.checkpointPolicy,
    eventRetentionLimit: options.eventRetentionLimit,
    runEventRetentionLimit: options.runEventRetentionLimit,
    sseKeepaliveMs: options.sseKeepaliveMs,
    serviceId,
    serviceMode: mode,
    protocolVersion,
    authManager,
    workspaceRegistry,
    onShutdownRequested: triggerShutdown,
  })

  let bound: { port: number; closeHttp: () => Promise<void> }
  try {
    bound = await bindLoopbackHttpServer({
      runtime,
      host,
      port: options.port ?? 0,
    })
  } catch (err) {
    await runtime.close()
    throw err
  }

  let discoveries: ServiceDiscoveryRecord[]
  try {
    discoveries = workspaceRegistry.publishDiscoveries({
      host,
      port: bound.port,
    })
  } catch (err) {
    await bound.closeHttp()
    await runtime.close()
    throw err
  }

  stopImpl = async () => {
    if (stopping) return
    stopping = true
    await bound.closeHttp()
    await runtime.close()
    options.onShutdown?.()
  }

  return {
    baseUrl: formatLoopbackBaseUrl(host, bound.port),
    host,
    port: bound.port,
    serviceId,
    discoveries,
    recoverySummaries,
    runtime,
    authManager,
    workspaceRegistry,
    issuedCredentials,
    stop: stopImpl,
  }
}

export type { AuthPrincipal }
