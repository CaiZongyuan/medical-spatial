import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import {
  type HealthResponse,
  HealthResponseSchema,
  type LoopbackHost,
  LoopbackHostSchema,
  SCHEMA_VERSION,
  SERVICE_PROTOCOL_VERSION,
  type ServiceDiscoveryRecord,
  ServiceDiscoveryRecordSchema,
  type ServiceMode,
  ServiceModeSchema,
} from "@medical-spatial/contracts"
import { CoreStoreError, isErrnoException } from "./errors.js"

const SERVICE_DIR_NAME = ".service"
const WRITER_LOCK_FILE = "writer.lock"
const RECLAIM_LOCK_FILE = "reclaim.lock"
const DISCOVERY_FILE = "discovery.json"
const DEFAULT_STARTUP_WAIT_MS = 5_000
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000
const DEFAULT_POLL_INTERVAL_MS = 40
const MAX_LOCK_ATTEMPTS = 20

export interface CanonicalWorkspacePath {
  canonicalDir: string
  canonicalKey: string
  workspacePathHash: string
}

export interface WorkspaceLockFileRecord {
  schemaVersion: typeof SCHEMA_VERSION
  protocolVersion: number
  serviceId: string
  pid: number
  mode: ServiceMode
  host: LoopbackHost
  port: number | null
  workspaceId: string | null
  state: "starting" | "ready"
  startedAt: string
  heartbeatAt: string
}

export interface HealthProbeSuccess {
  ok: true
  health: HealthResponse
}

export interface HealthProbeFailure {
  ok: false
  reason: string
}

export type HealthProbeResult = HealthProbeSuccess | HealthProbeFailure

export interface WorkspaceLockHandle {
  readonly serviceId: string
  readonly pid: number
  readonly mode: ServiceMode
  readonly protocolVersion: number
  readonly canonicalDir: string
  readonly canonicalKey: string
  readonly lockPath: string
  readonly discoveryPath: string
  publishDiscovery(record: ServiceDiscoveryRecord): ServiceDiscoveryRecord
  touchHeartbeat(nowIso?: string): boolean
  release(): void
}

export type AcquireWorkspaceLockResult =
  | {
      status: "acquired"
      handle: WorkspaceLockHandle
      canonicalDir: string
      canonicalKey: string
      staleLockReclaimed: boolean
      previousOwnerPid: number | null
      previousServiceId: string | null
    }
  | {
      status: "reused"
      canonicalDir: string
      canonicalKey: string
      discovery: ServiceDiscoveryRecord
      health: HealthResponse
    }

export interface AcquireWorkspaceLockOptions {
  workspaceDir: string
  serviceId?: string
  pid?: number
  mode?: ServiceMode
  host?: LoopbackHost
  protocolVersion?: number
  expectedProtocolVersion?: number
  startupWaitTimeoutMs?: number
  healthTimeoutMs?: number
  pollIntervalMs?: number
  now?: () => string
  isPidAlive?: (pid: number) => boolean
  probeHealth?: (
    endpoint: { host: LoopbackHost; port: number },
    timeoutMs: number,
  ) => Promise<HealthProbeResult>
}

function stripWin32ExtendedPrefix(pathStr: string): string {
  if (process.platform === "win32" && pathStr.startsWith("\\\\?\\")) {
    return pathStr.slice(4)
  }
  return pathStr
}

function trimTrailingSeparators(pathStr: string): string {
  if (process.platform === "win32") {
    if (/^[A-Za-z]:\\?$/.test(pathStr)) {
      return `${pathStr[0]}:\\`
    }
    return pathStr.replace(/[\\/]+$/, "")
  }
  if (pathStr === "/") return "/"
  return pathStr.replace(/\/+$/, "")
}

export function canonicalizeWorkspaceDir(
  workspaceDir: string,
  options?: { createIfMissing?: boolean },
): CanonicalWorkspacePath {
  if (!workspaceDir || typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Workspace directory must be a non-empty path.",
    )
  }

  const resolved = resolve(workspaceDir)
  if (options?.createIfMissing) {
    mkdirSync(resolved, { recursive: true })
  }

  let canonical: string
  if (existsSync(resolved)) {
    canonical = stripWin32ExtendedPrefix(realpathSync.native(resolved))
  } else {
    // Walk up to the deepest existing ancestor so symlinks/junctions in parent directories
    // are still canonicalized consistently before directory creation.
    let probe = resolved
    while (!existsSync(probe)) {
      const parent = dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    if (existsSync(probe)) {
      const canonicalAncestor = stripWin32ExtendedPrefix(
        realpathSync.native(probe),
      )
      const tail = relative(probe, resolved)
      canonical = tail ? resolve(canonicalAncestor, tail) : canonicalAncestor
    } else {
      canonical = resolved
    }
  }

  const canonicalDir = trimTrailingSeparators(canonical)
  const canonicalKey =
    process.platform === "win32" ? canonicalDir.toLowerCase() : canonicalDir
  const workspacePathHash = createHash("sha256")
    .update(canonicalKey)
    .digest("hex")
    .slice(0, 16)

  return { canonicalDir, canonicalKey, workspacePathHash }
}

export function parseLinuxProcStatState(statText: string): string | null {
  const closeIdx = statText.lastIndexOf(")")
  if (closeIdx === -1) return null
  const afterComm = statText.slice(closeIdx + 1).trimStart()
  return afterComm.length > 0 ? afterComm[0] : null
}

function isLinuxProcessDeadOrZombie(pid: number): boolean {
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, "utf8")
    const state = parseLinuxProcStatState(statText)
    return state === "Z" || state === "X" || state === "x"
  } catch (err) {
    if (
      isErrnoException(err) &&
      (err.code === "ENOENT" || err.code === "ESRCH")
    ) {
      return true
    }
    return false
  }
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  if (pid === process.pid) {
    return true
  }
  try {
    process.kill(pid, 0)
  } catch (err) {
    if (!isErrnoException(err) || err.code !== "EPERM") {
      return false
    }
  }
  if (process.platform === "linux" && isLinuxProcessDeadOrZombie(pid)) {
    return false
  }
  return true
}

export function formatLoopbackBaseUrl(host: LoopbackHost, port: number): string {
  const validHost = LoopbackHostSchema.parse(host)
  const hostPart = validHost === "::1" ? "[::1]" : validHost
  return `http://${hostPart}:${port}`
}

export async function probeServiceHealth(
  endpoint: { host: LoopbackHost; port: number },
  timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
): Promise<HealthProbeResult> {
  const url = `${formatLoopbackBaseUrl(endpoint.host, endpoint.port)}/v1/health`
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      return { ok: false, reason: `HTTP_${res.status}` }
    }
    const raw: unknown = await res.json()
    const parsed = HealthResponseSchema.safeParse(raw)
    if (!parsed.success) {
      return { ok: false, reason: "INVALID_HEALTH_PAYLOAD" }
    }
    return { ok: true, health: parsed.data }
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      return { ok: false, reason: "TIMEOUT" }
    }
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, reason: "TIMEOUT" }
    }
    return { ok: false, reason: "CONNECTION_FAILED" }
  }
}

function getServicePaths(canonicalDir: string): {
  serviceDir: string
  lockPath: string
  reclaimPath: string
  discoveryPath: string
} {
  const serviceDir = join(canonicalDir, SERVICE_DIR_NAME)
  return {
    serviceDir,
    lockPath: join(serviceDir, WRITER_LOCK_FILE),
    reclaimPath: join(serviceDir, RECLAIM_LOCK_FILE),
    discoveryPath: join(serviceDir, DISCOVERY_FILE),
  }
}

function writeExclusiveJson(filePath: string, payload: unknown): void {
  const fd = openSync(filePath, "wx")
  try {
    const data = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8")
    let offset = 0
    while (offset < data.byteLength) {
      const written = writeSync(fd, data, offset, data.byteLength - offset)
      if (written <= 0) {
        throw new Error("Short write to lock file.")
      }
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, ms)
}

function writeAtomicJson(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
  try {
    writeExclusiveJson(tmpPath, payload)
    const maxAttempts = process.platform === "win32" ? 5 : 1
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        renameSync(tmpPath, filePath)
        return
      } catch (err) {
        const isTransientWin32 =
          process.platform === "win32" &&
          isErrnoException(err) &&
          (err.code === "EPERM" || err.code === "EACCES")
        if (!isTransientWin32 || attempt === maxAttempts) {
          throw err
        }
        sleepSync(attempt * 15)
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

type LockFileInspection =
  | { kind: "missing" }
  | { kind: "valid"; record: WorkspaceLockFileRecord }
  | {
      kind: "unsupported_schema"
      schemaVersion: unknown
      pid: number | null
      serviceId: string | null
      protocolVersion: number | null
      workspaceId: string | null
    }
  | { kind: "corrupt" }

function extractPositivePid(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : null
}

function inspectLockFile(filePath: string): LockFileInspection {
  if (!existsSync(filePath)) return { kind: "missing" }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    return { kind: "corrupt" }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "corrupt" }
  }
  const raw = parsed as Record<string, unknown>

  if (
    "schemaVersion" in raw &&
    raw.schemaVersion !== SCHEMA_VERSION
  ) {
    return {
      kind: "unsupported_schema",
      schemaVersion: raw.schemaVersion,
      pid: extractPositivePid(raw.pid),
      serviceId:
        typeof raw.serviceId === "string" && raw.serviceId.length > 0
          ? raw.serviceId
          : null,
      protocolVersion:
        typeof raw.protocolVersion === "number" &&
        Number.isInteger(raw.protocolVersion)
          ? raw.protocolVersion
          : null,
      workspaceId:
        typeof raw.workspaceId === "string" && raw.workspaceId.length > 0
          ? raw.workspaceId
          : null,
    }
  }

  if (
    raw.schemaVersion !== SCHEMA_VERSION ||
    typeof raw.protocolVersion !== "number" ||
    !Number.isInteger(raw.protocolVersion) ||
    typeof raw.serviceId !== "string" ||
    raw.serviceId.length === 0 ||
    typeof raw.pid !== "number" ||
    !Number.isInteger(raw.pid) ||
    raw.pid < 1
  ) {
    return { kind: "corrupt" }
  }
  const mode = ServiceModeSchema.safeParse(raw.mode)
  const host = LoopbackHostSchema.safeParse(raw.host ?? "127.0.0.1")
  if (!mode.success || !host.success) return { kind: "corrupt" }
  return {
    kind: "valid",
    record: {
      schemaVersion: SCHEMA_VERSION,
      protocolVersion: raw.protocolVersion,
      serviceId: raw.serviceId,
      pid: raw.pid,
      mode: mode.data,
      host: host.data,
      port:
        typeof raw.port === "number" &&
        Number.isInteger(raw.port) &&
        raw.port >= 1 &&
        raw.port <= 65535
          ? raw.port
          : null,
      workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
      state: raw.state === "ready" ? "ready" : "starting",
      startedAt:
        typeof raw.startedAt === "string"
          ? raw.startedAt
          : new Date().toISOString(),
      heartbeatAt:
        typeof raw.heartbeatAt === "string"
          ? raw.heartbeatAt
          : new Date().toISOString(),
    },
  }
}

function safeParseLockFile(filePath: string): WorkspaceLockFileRecord | null {
  const inspected = inspectLockFile(filePath)
  return inspected.kind === "valid" ? inspected.record : null
}

function readAnyDiscoveryPid(filePath: string): number | null {
  if (!existsSync(filePath)) return null
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<
      string,
      unknown
    >
    return raw && typeof raw === "object" ? extractPositivePid(raw.pid) : null
  } catch {
    return null
  }
}

function safeParseDiscoveryFile(filePath: string): ServiceDiscoveryRecord | null {
  if (!existsSync(filePath)) return null
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"))
    const parsed = ServiceDiscoveryRecordSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function readWorkspaceLock(
  workspaceDir: string,
): WorkspaceLockFileRecord | null {
  const { canonicalDir } = canonicalizeWorkspaceDir(workspaceDir, {
    createIfMissing: false,
  })
  return safeParseLockFile(getServicePaths(canonicalDir).lockPath)
}

export function readWorkspaceDiscovery(
  workspaceDir: string,
): ServiceDiscoveryRecord | null {
  const { canonicalDir } = canonicalizeWorkspaceDir(workspaceDir, {
    createIfMissing: false,
  })
  return safeParseDiscoveryFile(getServicePaths(canonicalDir).discoveryPath)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function tryUnlink(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch {
    // ignore ENOENT or race unlink
  }
}

function createLockHandle(params: {
  serviceId: string
  pid: number
  mode: ServiceMode
  host: LoopbackHost
  protocolVersion: number
  canonicalDir: string
  canonicalKey: string
  lockPath: string
  discoveryPath: string
  startedAt: string
  nowFn: () => string
}): WorkspaceLockHandle {
  let released = false
  let publishedRecord: ServiceDiscoveryRecord | null = null

  const isStillOwned = (): boolean => {
    const current = safeParseLockFile(params.lockPath)
    return (
      current !== null &&
      current.serviceId === params.serviceId &&
      current.pid === params.pid
    )
  }

  return {
    serviceId: params.serviceId,
    pid: params.pid,
    mode: params.mode,
    protocolVersion: params.protocolVersion,
    canonicalDir: params.canonicalDir,
    canonicalKey: params.canonicalKey,
    lockPath: params.lockPath,
    discoveryPath: params.discoveryPath,

    publishDiscovery(record: ServiceDiscoveryRecord): ServiceDiscoveryRecord {
      if (released) {
        throw new CoreStoreError(
          "SERVICE_LOCK_CONFLICT",
          "Cannot publish discovery record after workspace lock has been released.",
        )
      }
      if (!isStillOwned()) {
        throw new CoreStoreError(
          "SERVICE_LOCK_CONFLICT",
          "Workspace lock ownership was lost before publishing discovery record.",
        )
      }
      const validated = ServiceDiscoveryRecordSchema.parse(record)
      if (
        validated.serviceId !== params.serviceId ||
        validated.pid !== params.pid
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Discovery record serviceId and pid must match the lock holder.",
        )
      }

      writeAtomicJson(params.discoveryPath, validated)

      const updatedLock: WorkspaceLockFileRecord = {
        schemaVersion: SCHEMA_VERSION,
        protocolVersion: validated.protocolVersion,
        serviceId: params.serviceId,
        pid: params.pid,
        mode: validated.mode,
        host: validated.host,
        port: validated.port,
        workspaceId: validated.workspaceId,
        state: "ready",
        startedAt: validated.startedAt,
        heartbeatAt: validated.heartbeatAt,
      }
      writeAtomicJson(params.lockPath, updatedLock)
      publishedRecord = validated
      return validated
    },

    touchHeartbeat(nowIso?: string): boolean {
      if (released || !isStillOwned()) return false
      const heartbeatAt = nowIso ?? params.nowFn()
      const current = safeParseLockFile(params.lockPath)
      if (!current) return false
      writeAtomicJson(params.lockPath, { ...current, heartbeatAt })
      if (publishedRecord) {
        publishedRecord = ServiceDiscoveryRecordSchema.parse({
          ...publishedRecord,
          heartbeatAt,
        })
        writeAtomicJson(params.discoveryPath, publishedRecord)
      }
      return true
    },

    release(): void {
      if (released) return
      released = true

      // Only remove discovery.json and writer.lock if STILL owned by this serviceId + pid.
      const currentDiscovery = safeParseDiscoveryFile(params.discoveryPath)
      if (
        currentDiscovery &&
        currentDiscovery.serviceId === params.serviceId &&
        currentDiscovery.pid === params.pid
      ) {
        tryUnlink(params.discoveryPath)
      }

      const currentLock = safeParseLockFile(params.lockPath)
      if (
        currentLock &&
        currentLock.serviceId === params.serviceId &&
        currentLock.pid === params.pid
      ) {
        tryUnlink(params.lockPath)
      }
    },
  }
}

async function diagnoseLiveLockHolder(params: {
  lock: WorkspaceLockFileRecord
  discoveryPath: string
  lockPath: string
  canonicalDir: string
  canonicalKey: string
  expectedProtocolVersion: number
  startupWaitTimeoutMs: number
  healthTimeoutMs: number
  pollIntervalMs: number
  isPidAlive: (pid: number) => boolean
  probeHealth: (
    endpoint: { host: LoopbackHost; port: number },
    timeoutMs: number,
  ) => Promise<HealthProbeResult>
}): Promise<
  | { outcome: "reused"; discovery: ServiceDiscoveryRecord; health: HealthResponse }
  | { outcome: "retry_dead_owner" }
> {
  const deadline = Date.now() + params.startupWaitTimeoutMs
  let currentLock: WorkspaceLockFileRecord = params.lock
  let discovery = safeParseDiscoveryFile(params.discoveryPath)

  // Wait briefly if the live lock owner is still starting up and hasn't published discovery.json yet
  while (
    (!discovery || discovery.serviceId !== currentLock.serviceId) &&
    currentLock.state === "starting" &&
    Date.now() < deadline
  ) {
    if (!params.isPidAlive(currentLock.pid)) {
      return { outcome: "retry_dead_owner" }
    }
    await sleep(params.pollIntervalMs)
    const refreshedLock = safeParseLockFile(params.lockPath)
    if (!refreshedLock) {
      return { outcome: "retry_dead_owner" }
    }
    currentLock = refreshedLock
    discovery = safeParseDiscoveryFile(params.discoveryPath)
  }

  // Re-verify liveness before failing
  if (!params.isPidAlive(currentLock.pid)) {
    return { outcome: "retry_dead_owner" }
  }

  // Case 2a: Protocol mismatch already visible in lock or discovery record
  const advertisedProtocol =
    discovery?.serviceId === currentLock.serviceId
      ? discovery.protocolVersion
      : currentLock.protocolVersion

  if (advertisedProtocol !== params.expectedProtocolVersion) {
    throw new CoreStoreError(
      "SERVICE_PROTOCOL_INCOMPATIBLE",
      `Workspace is already held by a live Core service with incompatible protocolVersion ${advertisedProtocol} (expected ${params.expectedProtocolVersion}). Existing writer was left untouched.`,
      {
        retryable: false,
        details: {
          serviceId: currentLock.serviceId,
          pid: currentLock.pid,
          workspaceId: discovery?.workspaceId ?? currentLock.workspaceId,
          existingProtocolVersion: advertisedProtocol,
          expectedProtocolVersion: params.expectedProtocolVersion,
          host: discovery?.host ?? currentLock.host,
          port: discovery?.port ?? currentLock.port,
        },
        suggestions: [
          `Align client and Core service to matching protocolVersion ${params.expectedProtocolVersion}.`,
          "Shut down the running Core service cleanly via POST /v1/admin/shutdown (or SIGTERM) before launching a new version; do not remove writer.lock while the process is active.",
        ],
      },
    )
  }

  // Case 3a: Live lock holder never published a valid discovery record
  if (!discovery || discovery.serviceId !== currentLock.serviceId) {
    throw new CoreStoreError(
      "SERVICE_UNREACHABLE",
      `Workspace lock is held by live process PID ${currentLock.pid} (service ${currentLock.serviceId}), but no ready discovery endpoint is reachable. Existing lock was preserved.`,
      {
        retryable: true,
        details: {
          serviceId: currentLock.serviceId,
          pid: currentLock.pid,
          workspaceId: currentLock.workspaceId,
          reason: "DISCOVERY_NOT_READY",
        },
        suggestions: [
          `Inspect live process PID ${currentLock.pid} to see if startup is blocked or still initializing.`,
          "Retry connecting after startup completes, or stop the hung service cleanly before retrying; do not steal a live process lock.",
        ],
      },
    )
  }

  // Probe live health endpoint on loopback
  const probe = await params.probeHealth(
    { host: discovery.host, port: discovery.port },
    params.healthTimeoutMs,
  )

  if (!probe.ok) {
    // Re-check liveness: if the process died during probe, allow stale reclamation!
    if (!params.isPidAlive(currentLock.pid)) {
      return { outcome: "retry_dead_owner" }
    }
    throw new CoreStoreError(
      "SERVICE_UNREACHABLE",
      `Workspace is locked by live service ${discovery.serviceId} (PID ${discovery.pid}) at ${formatLoopbackBaseUrl(discovery.host, discovery.port)}, but health probe failed (${probe.reason}). Existing lock was preserved.`,
      {
        retryable: true,
        details: {
          serviceId: discovery.serviceId,
          pid: discovery.pid,
          workspaceId: discovery.workspaceId,
          host: discovery.host,
          port: discovery.port,
          reason: probe.reason,
        },
        suggestions: [
          `Check loopback connectivity to ${formatLoopbackBaseUrl(discovery.host, discovery.port)}/v1/health and inspect process PID ${discovery.pid} logs.`,
          "Wait for the service to become responsive or stop it gracefully before retrying; existing writer lock was intentionally left untouched.",
        ],
      },
    )
  }

  // Case 2b: Live health endpoint reports incompatible protocolVersion
  const liveProtocol =
    probe.health.data.service.protocolVersion ?? discovery.protocolVersion
  if (liveProtocol !== params.expectedProtocolVersion) {
    throw new CoreStoreError(
      "SERVICE_PROTOCOL_INCOMPATIBLE",
      `Running Core service ${discovery.serviceId} reported incompatible protocolVersion ${liveProtocol} (expected ${params.expectedProtocolVersion}). Existing writer was left untouched.`,
      {
        retryable: false,
        details: {
          serviceId: discovery.serviceId,
          pid: discovery.pid,
          workspaceId: discovery.workspaceId,
          existingProtocolVersion: liveProtocol,
          expectedProtocolVersion: params.expectedProtocolVersion,
          host: discovery.host,
          port: discovery.port,
        },
        suggestions: [
          `Upgrade or match client and Core service to protocolVersion ${params.expectedProtocolVersion}.`,
          "Explicitly stop the existing Core service before restarting with a compatible version.",
        ],
      },
    )
  }

  // Verify the live service actually matches the discovery record's serviceId & workspaceId
  const liveServiceId = probe.health.data.service.serviceId
  if (liveServiceId && liveServiceId !== discovery.serviceId) {
    throw new CoreStoreError(
      "SERVICE_UNREACHABLE",
      `Loopback endpoint at ${formatLoopbackBaseUrl(discovery.host, discovery.port)} responded as service ${liveServiceId} instead of lock owner ${discovery.serviceId}. Existing lock was preserved.`,
      {
        retryable: false,
        details: {
          expectedServiceId: discovery.serviceId,
          actualServiceId: liveServiceId,
          pid: discovery.pid,
          workspaceId: discovery.workspaceId,
          reason: "SERVICE_ID_MISMATCH",
        },
        suggestions: [
          `Verify process PID ${discovery.pid} and check for port reuse on ${discovery.host}:${discovery.port}.`,
          "Stop the conflicting service cleanly before reconnecting.",
        ],
      },
    )
  }

  const liveWorkspaces = probe.health.data.service.workspaces
  if (
    liveWorkspaces &&
    liveWorkspaces.length > 0 &&
    !liveWorkspaces.includes(discovery.workspaceId)
  ) {
    throw new CoreStoreError(
      "SERVICE_UNREACHABLE",
      `Running Core service ${discovery.serviceId} does not serve workspace ${discovery.workspaceId}. Existing lock was preserved.`,
      {
        retryable: false,
        details: {
          serviceId: discovery.serviceId,
          pid: discovery.pid,
          workspaceId: discovery.workspaceId,
          reason: "WORKSPACE_NOT_HOSTED",
        },
        suggestions: [
          "Verify workspace discovery metadata and restart the Core service cleanly if its mounted workspace list diverged.",
        ],
      },
    )
  }

  // Case 1: Compatible live running service verified!
  return { outcome: "reused", discovery, health: probe.health }
}

/**
 * Atomically acquires exclusive writer lock for a canonical workspace directory,
 * or discovers & validates an existing compatible running Core service.
 *
 * Implements the 4-case protocol (ADR-0004 / MS-09 AC-1):
 * 1. Compatible running service -> returns `{ status: "reused", discovery, health }`
 * 2. Incompatible protocolVersion -> throws `SERVICE_PROTOCOL_INCOMPATIBLE` (existing writer preserved)
 * 3. Live lock holder with failed/timed-out health check -> throws `SERVICE_UNREACHABLE` (existing lock preserved)
 * 4. Stale lock / dead owner PID -> atomically reclaims via exclusive `reclaim.lock` so only ONE racer wins
 */
export async function acquireOrDiscoverWorkspaceLock(
  options: AcquireWorkspaceLockOptions,
): Promise<AcquireWorkspaceLockResult> {
  const { canonicalDir, canonicalKey } = canonicalizeWorkspaceDir(
    options.workspaceDir,
    { createIfMissing: true },
  )
  const { serviceDir, lockPath, reclaimPath, discoveryPath } =
    getServicePaths(canonicalDir)
  mkdirSync(serviceDir, { recursive: true })

  const serviceId =
    options.serviceId ?? `svc-${randomUUID().replaceAll("-", "").slice(0, 16)}`
  const pid = options.pid ?? process.pid
  const mode = ServiceModeSchema.parse(options.mode ?? "host-managed")
  const host = LoopbackHostSchema.parse(options.host ?? "127.0.0.1")
  const protocolVersion = options.protocolVersion ?? SERVICE_PROTOCOL_VERSION
  const expectedProtocolVersion =
    options.expectedProtocolVersion ?? SERVICE_PROTOCOL_VERSION
  const startupWaitTimeoutMs =
    options.startupWaitTimeoutMs ?? DEFAULT_STARTUP_WAIT_MS
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const nowFn = options.now ?? (() => new Date().toISOString())
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const probeHealthFn = options.probeHealth ?? probeServiceHealth

  const makeStartingLock = (): WorkspaceLockFileRecord => {
    const now = nowFn()
    return {
      schemaVersion: SCHEMA_VERSION,
      protocolVersion,
      serviceId,
      pid,
      mode,
      host,
      port: null,
      workspaceId: null,
      state: "starting",
      startedAt: now,
      heartbeatAt: now,
    }
  }

  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt += 1) {
    // Fast path: attempt atomic exclusive creation of writer.lock
    const startingLock = makeStartingLock()
    try {
      writeExclusiveJson(lockPath, startingLock)

      // Check for any orphaned discovery.json left behind without a writer.lock
      let staleLockReclaimed = false
      let previousOwnerPid: number | null = null
      let previousServiceId: string | null = null

      const orphanedDiscovery = safeParseDiscoveryFile(discoveryPath)
      if (orphanedDiscovery) {
        if (!isPidAlive(orphanedDiscovery.pid)) {
          staleLockReclaimed = true
          previousOwnerPid = orphanedDiscovery.pid
          previousServiceId = orphanedDiscovery.serviceId
          tryUnlink(discoveryPath)
        } else {
          // A live service still owns discovery.json even though writer.lock was missing.
          // Release our freshly created lock and diagnose the live service instead of clobbering it.
          tryUnlink(lockPath)
          const synthesizedLock: WorkspaceLockFileRecord = {
            schemaVersion: SCHEMA_VERSION,
            protocolVersion: orphanedDiscovery.protocolVersion,
            serviceId: orphanedDiscovery.serviceId,
            pid: orphanedDiscovery.pid,
            mode: orphanedDiscovery.mode,
            host: orphanedDiscovery.host,
            port: orphanedDiscovery.port,
            workspaceId: orphanedDiscovery.workspaceId,
            state: "ready",
            startedAt: orphanedDiscovery.startedAt,
            heartbeatAt: orphanedDiscovery.heartbeatAt,
          }
          const diag = await diagnoseLiveLockHolder({
            lock: synthesizedLock,
            discoveryPath,
            lockPath,
            canonicalDir,
            canonicalKey,
            expectedProtocolVersion,
            startupWaitTimeoutMs,
            healthTimeoutMs,
            pollIntervalMs,
            isPidAlive,
            probeHealth: probeHealthFn,
          })
          if (diag.outcome === "reused") {
            return {
              status: "reused",
              canonicalDir,
              canonicalKey,
              discovery: diag.discovery,
              health: diag.health,
            }
          }
          continue
        }
      }

      const handle = createLockHandle({
        serviceId,
        pid,
        mode,
        host,
        protocolVersion,
        canonicalDir,
        canonicalKey,
        lockPath,
        discoveryPath,
        startedAt: startingLock.startedAt,
        nowFn,
      })

      return {
        status: "acquired",
        handle,
        canonicalDir,
        canonicalKey,
        staleLockReclaimed,
        previousOwnerPid,
        previousServiceId,
      }
    } catch (err) {
      if (!isErrnoException(err) || err.code !== "EEXIST") {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Failed to acquire workspace exclusive lock file.",
          { retryable: true, cause: err },
        )
      }
    }

    // Lock already exists -> inspect holder carefully (never steal unknown/future schemaVersion locks!)
    let inspected = inspectLockFile(lockPath)
    if (inspected.kind === "missing") {
      continue
    }
    if (inspected.kind === "corrupt") {
      // File may be mid-rename or deleted right as we read it; re-read once before classifying.
      await sleep(pollIntervalMs)
      inspected = inspectLockFile(lockPath)
      if (inspected.kind === "missing") {
        continue
      }
    }

    if (inspected.kind === "unsupported_schema") {
      // Unknown/future schemaVersion: NEVER steal a live (or unverified-dead) writer lock!
      if (inspected.pid !== null && !isPidAlive(inspected.pid)) {
        const reclaimed = tryAtomicReclaimDeadUnsupportedSchemaLock({
          reclaimPath,
          lockPath,
          discoveryPath,
          expectedDeadPid: inspected.pid,
          startingLock,
          isPidAlive,
          nowFn,
        })
        if (reclaimed) {
          const handle = createLockHandle({
            serviceId,
            pid,
            mode,
            host,
            protocolVersion,
            canonicalDir,
            canonicalKey,
            lockPath,
            discoveryPath,
            startedAt: startingLock.startedAt,
            nowFn,
          })
          return {
            status: "acquired",
            handle,
            canonicalDir,
            canonicalKey,
            staleLockReclaimed: true,
            previousOwnerPid: inspected.pid,
            previousServiceId: inspected.serviceId,
          }
        }
        await sleep(pollIntervalMs)
        continue
      }

      throw new CoreStoreError(
        "SERVICE_PROTOCOL_INCOMPATIBLE",
        `Workspace lock uses unsupported schemaVersion ${String(inspected.schemaVersion)} (expected ${SCHEMA_VERSION}). Existing writer lock was left untouched.`,
        {
          retryable: false,
          details: {
            existingSchemaVersion: inspected.schemaVersion,
            expectedSchemaVersion: SCHEMA_VERSION,
            pid: inspected.pid,
            serviceId: inspected.serviceId,
            workspaceId: inspected.workspaceId,
            existingProtocolVersion: inspected.protocolVersion,
          },
          suggestions: [
            `Upgrade this client/CLI to match the newer Core service schemaVersion ${String(inspected.schemaVersion)}, or shut down the existing Core service cleanly before reopening with schemaVersion ${SCHEMA_VERSION}.`,
            "Do not delete writer.lock while the existing service process is active.",
          ],
        },
      )
    }

    if (inspected.kind === "corrupt") {
      // Before reclaiming a corrupt lock, verify discovery.json does NOT reference a live process!
      const discoveryPid = readAnyDiscoveryPid(discoveryPath)
      if (discoveryPid !== null && isPidAlive(discoveryPid)) {
        throw new CoreStoreError(
          "SERVICE_UNREACHABLE",
          `Workspace lock file is unreadable, but discovery.json references live process PID ${discoveryPid}. Existing lock and discovery files were preserved.`,
          {
            retryable: true,
            details: {
              pid: discoveryPid,
              reason: "CORRUPT_LOCK_WITH_LIVE_DISCOVERY",
            },
            suggestions: [
              `Inspect live process PID ${discoveryPid} and stop it cleanly before retrying; do not steal a live service lock.`,
            ],
          },
        )
      }

      const reclaimed = tryAtomicReclaimCorruptLock({
        reclaimPath,
        lockPath,
        discoveryPath,
        startingLock,
        isPidAlive,
        nowFn,
      })
      if (reclaimed) {
        const handle = createLockHandle({
          serviceId,
          pid,
          mode,
          host,
          protocolVersion,
          canonicalDir,
          canonicalKey,
          lockPath,
          discoveryPath,
          startedAt: startingLock.startedAt,
          nowFn,
        })
        return {
          status: "acquired",
          handle,
          canonicalDir,
          canonicalKey,
          staleLockReclaimed: true,
          previousOwnerPid: null,
          previousServiceId: null,
        }
      }
      await sleep(pollIntervalMs)
      continue
    }

    const holder = inspected.record

    if (isPidAlive(holder.pid)) {
      const diag = await diagnoseLiveLockHolder({
        lock: holder,
        discoveryPath,
        lockPath,
        canonicalDir,
        canonicalKey,
        expectedProtocolVersion,
        startupWaitTimeoutMs,
        healthTimeoutMs,
        pollIntervalMs,
        isPidAlive,
        probeHealth: probeHealthFn,
      })
      if (diag.outcome === "reused") {
        return {
          status: "reused",
          canonicalDir,
          canonicalKey,
          discovery: diag.discovery,
          health: diag.health,
        }
      }
      // Owner died during diagnosis -> fall through to atomic stale reclamation
      continue
    }

    // Case 4: Owner PID is DEAD -> atomically reclaim via exclusive reclaim.lock
    // so only ONE racing recovery process can win!
    const reclaimAttempt = tryAtomicReclaimDeadLock({
      reclaimPath,
      lockPath,
      discoveryPath,
      deadLock: holder,
      startingLock,
      isPidAlive,
      nowFn,
    })

    if (reclaimAttempt.won) {
      const handle = createLockHandle({
        serviceId,
        pid,
        mode,
        host,
        protocolVersion,
        canonicalDir,
        canonicalKey,
        lockPath,
        discoveryPath,
        startedAt: startingLock.startedAt,
        nowFn,
      })
      return {
        status: "acquired",
        handle,
        canonicalDir,
        canonicalKey,
        staleLockReclaimed: true,
        previousOwnerPid: holder.pid,
        previousServiceId: holder.serviceId,
      }
    }

    // Another racing process is currently reclaiming -> wait briefly and re-check (will discover the winner!)
    await sleep(pollIntervalMs)
  }

  throw new CoreStoreError(
    "SERVICE_LOCK_CONFLICT",
    "Could not acquire or connect to workspace service after repeated lock contention attempts.",
    {
      retryable: true,
      suggestions: [
        "Retry connecting to the workspace once concurrent startup finishes.",
      ],
    },
  )
}

function acquireReclaimMutex(
  reclaimPath: string,
  pid: number,
  isPidAlive: (pid: number) => boolean,
  nowFn: () => string,
): boolean {
  try {
    writeExclusiveJson(reclaimPath, { pid, createdAt: nowFn() })
    return true
  } catch (err) {
    if (!isErrnoException(err) || err.code !== "EEXIST") {
      return false
    }
    // Check if an earlier reclaim.lock owner crashed
    try {
      const raw = JSON.parse(readFileSync(reclaimPath, "utf8")) as {
        pid?: number
      }
      if (typeof raw.pid === "number" && !isPidAlive(raw.pid)) {
        tryUnlink(reclaimPath)
        writeExclusiveJson(reclaimPath, { pid, createdAt: nowFn() })
        return true
      }
    } catch {
      // Another process is actively holding or removing reclaim.lock
    }
    return false
  }
}

function tryAtomicReclaimDeadLock(params: {
  reclaimPath: string
  lockPath: string
  discoveryPath: string
  deadLock: WorkspaceLockFileRecord
  startingLock: WorkspaceLockFileRecord
  isPidAlive: (pid: number) => boolean
  nowFn: () => string
}): { won: boolean } {
  if (
    !acquireReclaimMutex(
      params.reclaimPath,
      params.startingLock.pid,
      params.isPidAlive,
      params.nowFn,
    )
  ) {
    return { won: false }
  }

  try {
    // Re-read writer.lock inside the exclusive reclaim mutex!
    const current = safeParseLockFile(params.lockPath)
    if (
      !current ||
      current.pid !== params.deadLock.pid ||
      current.serviceId !== params.deadLock.serviceId ||
      params.isPidAlive(current.pid)
    ) {
      return { won: false }
    }

    // Remove stale discovery & lock files and atomically install our new lock
    tryUnlink(params.discoveryPath)
    tryUnlink(params.lockPath)
    writeExclusiveJson(params.lockPath, params.startingLock)
    return { won: true }
  } catch {
    return { won: false }
  } finally {
    tryUnlink(params.reclaimPath)
  }
}

function tryAtomicReclaimDeadUnsupportedSchemaLock(params: {
  reclaimPath: string
  lockPath: string
  discoveryPath: string
  expectedDeadPid: number
  startingLock: WorkspaceLockFileRecord
  isPidAlive: (pid: number) => boolean
  nowFn: () => string
}): boolean {
  if (
    !acquireReclaimMutex(
      params.reclaimPath,
      params.startingLock.pid,
      params.isPidAlive,
      params.nowFn,
    )
  ) {
    return false
  }

  try {
    const current = inspectLockFile(params.lockPath)
    if (
      current.kind !== "unsupported_schema" ||
      current.pid !== params.expectedDeadPid ||
      params.isPidAlive(current.pid)
    ) {
      return false
    }
    const discoveryPid = readAnyDiscoveryPid(params.discoveryPath)
    if (discoveryPid !== null && params.isPidAlive(discoveryPid)) {
      return false
    }
    tryUnlink(params.discoveryPath)
    tryUnlink(params.lockPath)
    writeExclusiveJson(params.lockPath, params.startingLock)
    return true
  } catch {
    return false
  } finally {
    tryUnlink(params.reclaimPath)
  }
}

function tryAtomicReclaimCorruptLock(params: {
  reclaimPath: string
  lockPath: string
  discoveryPath: string
  startingLock: WorkspaceLockFileRecord
  isPidAlive: (pid: number) => boolean
  nowFn: () => string
}): boolean {
  if (
    !acquireReclaimMutex(
      params.reclaimPath,
      params.startingLock.pid,
      params.isPidAlive,
      params.nowFn,
    )
  ) {
    return false
  }

  try {
    const current = inspectLockFile(params.lockPath)
    if (current.kind !== "corrupt") {
      return false
    }
    // Never unlink discovery.json or reclaim lock if discovery.json still references a live PID
    const discoveryPid = readAnyDiscoveryPid(params.discoveryPath)
    if (discoveryPid !== null && params.isPidAlive(discoveryPid)) {
      return false
    }
    tryUnlink(params.discoveryPath)
    tryUnlink(params.lockPath)
    writeExclusiveJson(params.lockPath, params.startingLock)
    return true
  } catch {
    return false
  } finally {
    tryUnlink(params.reclaimPath)
  }
}
