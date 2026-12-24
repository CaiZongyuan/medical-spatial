import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isLocalOrigin, validateSession, type StudioSession } from "./session.js"
import type { WorkerLaunchConfig, WorkerSeedFixture } from "./runtime-worker.js"

export type { StudioSession } from "./session.js"
export type SeedFixtureMode = WorkerSeedFixture

export interface RuntimeOptions {
  /**
   * Explicit path to the installed `@medical-spatial/server` service-manager entry
   * (e.g. `node_modules/@medical-spatial/server/dist/service-manager.js`).
   */
  serverEntry?: string
  /**
   * Explicit path to the unpacked Studio static web bundle directory containing `index.html`.
   * Required when launching with `headless: false` (default).
   */
  webDir?: string
  /** Explicit executable for the managed Python Spatial Worker (e.g. venv python or `uv`). */
  workerCommand?: string
  /** Explicit arguments passed to `workerCommand` (e.g. `["-m", "medical_spatial_engine.worker"]`). */
  workerArgs?: readonly string[]
  /**
   * Backward-compatible installation root directory used to resolve `serverEntry` and `webDir`
   * when explicit paths are omitted.
   */
  root?: string
  maxSessions?: number
  projectId?: string
  /** Lease heartbeat TTL in milliseconds for `acquire()`. Default: 300_000 ms (5 min). */
  leaseTtlMs?: number
  /** Idle grace period in milliseconds after last lease releases/expires. Default: 3_000 ms. */
  idleGraceMs?: number
  /** Maximum unrenewed worker process lifetime in ms. Reset on `renewLease()`. Default: 3_600_000 ms (1 h). */
  maxLifetimeMs?: number
}

export interface OpenOptions {
  workspaceDir: string
  parentOrigin: string
  readOnly?: boolean
  /** Explicit opt-in for API-only launches when a built Studio web bundle is not required. */
  headless?: boolean
  /**
   * Explicit opt-in fixture seeding for empty writable workspaces.
   * Defaults to `"none"` (never silently writes synthetic phantom data).
   * Forbidden when `readOnly: true`.
   */
  seedFixture?: SeedFixtureMode
}

export interface StudioLease extends StudioSession {
  leaseId: string
  leaseExpiresAt: string
}

export interface StudioRuntime {
  open(options: OpenOptions): Promise<StudioSession>
  acquire(options: OpenOptions): Promise<StudioLease>
  renewLease(workspaceDir: string, leaseId: string): boolean
  release(workspaceDir: string, leaseId: string): void
  close(workspaceDir: string): Promise<void>
  shutdown(): Promise<void>
}

interface Instance {
  parentOrigin: string
  readOnly: boolean
  headless: boolean
  ready: Promise<StudioSession>
  closed: Promise<void>
  stop(): Promise<void>
  renewWorkerLifetime(): void
  stopping: boolean
  leases: Map<string, NodeJS.Timeout>
  idle?: NodeJS.Timeout
}

const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000
const DEFAULT_IDLE_GRACE_MS = 3_000
const DEFAULT_MAX_LIFETIME_MS = 60 * 60 * 1000
const MAX_LEASES_PER_WORKSPACE = 32
const STARTUP_TIMEOUT_MS = 60_000

const ALLOWED_WORKER_ENV_RE =
  /^(path|systemroot|comspec|pathext|userprofile|home|temp|tmp|localappdata|appdata|lang|ms_worker_command)$/i

function resolveBundledWorkerEntry(): string {
  const siblingJs = fileURLToPath(new URL("./runtime-worker.js", import.meta.url))
  if (existsSync(siblingJs)) return siblingJs
  const distSiblingJs = fileURLToPath(new URL("../dist/runtime-worker.js", import.meta.url))
  if (existsSync(distSiblingJs)) return distSiblingJs
  return fileURLToPath(new URL("./runtime-worker.ts", import.meta.url))
}

function resolveDefaultServerEntryFromRoot(rootDir: string): string {
  const monorepoEntry = join(rootDir, "apps", "server", "dist", "service-manager.js")
  if (existsSync(monorepoEntry)) return monorepoEntry
  const installedEntry = join(
    rootDir,
    "node_modules",
    "@medical-spatial",
    "server",
    "dist",
    "service-manager.js",
  )
  if (existsSync(installedEntry)) return installedEntry
  return monorepoEntry
}

function resolveDefaultWebDirFromRoot(rootDir: string): string {
  return join(rootDir, "apps", "studio", "dist")
}

export function createStudioRuntime(options: RuntimeOptions): StudioRuntime {
  const {
    root,
    serverEntry,
    webDir,
    workerCommand,
    workerArgs,
    maxSessions = 4,
    projectId = "research",
    leaseTtlMs = DEFAULT_LEASE_TTL_MS,
    idleGraceMs = DEFAULT_IDLE_GRACE_MS,
    maxLifetimeMs = DEFAULT_MAX_LIFETIME_MS,
  } = options ?? {}

  const trimmedRoot = typeof root === "string" ? root.trim() : ""
  const trimmedServerEntry = typeof serverEntry === "string" ? serverEntry.trim() : ""
  const trimmedWebDir = typeof webDir === "string" ? webDir.trim() : ""
  const trimmedWorkerCmd = typeof workerCommand === "string" ? workerCommand.trim() : ""

  if (
    (!trimmedRoot && !trimmedServerEntry) ||
    !Number.isSafeInteger(maxSessions) ||
    maxSessions < 1 ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(projectId) ||
    !Number.isSafeInteger(leaseTtlMs) ||
    leaseTtlMs < 50 ||
    !Number.isSafeInteger(idleGraceMs) ||
    idleGraceMs < 0 ||
    !Number.isSafeInteger(maxLifetimeMs) ||
    maxLifetimeMs < 100
  ) {
    throw new Error("Invalid Studio runtime configuration")
  }
  if (workerCommand !== undefined && !trimmedWorkerCmd) {
    throw new Error("Invalid Studio runtime workerCommand")
  }
  if (
    workerArgs !== undefined &&
    (!trimmedWorkerCmd ||
      !Array.isArray(workerArgs) ||
      !workerArgs.every((arg) => typeof arg === "string"))
  ) {
    throw new Error("Invalid Studio runtime workerArgs")
  }
  if (webDir !== undefined && !trimmedWebDir) {
    throw new Error("Invalid Studio runtime webDir")
  }

  const resolvedRoot = trimmedRoot ? resolve(trimmedRoot) : undefined
  const resolvedServerEntry = trimmedServerEntry
    ? resolve(trimmedServerEntry)
    : resolveDefaultServerEntryFromRoot(resolvedRoot!)
  const resolvedWebDir = trimmedWebDir
    ? resolve(trimmedWebDir)
    : resolvedRoot
      ? resolveDefaultWebDirFromRoot(resolvedRoot)
      : undefined
  const workerCwd = resolvedRoot ?? dirname(resolvedServerEntry)
  const workerModulePath = resolveBundledWorkerEntry()

  const instances = new Map<string, Instance>()
  let disposed = false

  function scheduleIdleIfUnleased(instance: Instance): void {
    if (instance.leases.size > 0 || instance.stopping) return
    clearTimeout(instance.idle)
    instance.idle = setTimeout(() => {
      if (instance.leases.size === 0 && !instance.stopping) {
        void instance.stop()
      }
    }, idleGraceMs)
  }

  function armLeaseTimer(instance: Instance, leaseId: string): void {
    const existing = instance.leases.get(leaseId)
    if (existing) clearTimeout(existing)
    const expiry = setTimeout(() => {
      if (!instance.leases.delete(leaseId)) return
      scheduleIdleIfUnleased(instance)
    }, leaseTtlMs)
    instance.leases.set(leaseId, expiry)
  }

  async function openInstance({
    workspaceDir,
    parentOrigin,
    readOnly = false,
    headless = false,
    seedFixture = "none",
  }: OpenOptions): Promise<{ instance: Instance; session: StudioSession }> {
    if (
      disposed ||
      typeof workspaceDir !== "string" ||
      !workspaceDir.trim() ||
      !isLocalOrigin(parentOrigin) ||
      typeof readOnly !== "boolean" ||
      typeof headless !== "boolean" ||
      (seedFixture !== "none" && seedFixture !== "synthetic-phantom")
    ) {
      throw new Error("Invalid Studio launch")
    }
    if (readOnly && seedFixture !== "none") {
      throw new Error("Fixture seeding is forbidden in read-only mode")
    }
    if (!headless && !resolvedWebDir) {
      throw new Error("Studio webDir is required unless headless mode is enabled")
    }

    const key = resolve(workspaceDir.trim())
    const existing = instances.get(key)
    if (existing?.stopping) {
      await existing.closed
      return openInstance({ workspaceDir, parentOrigin, readOnly, headless, seedFixture })
    }
    if (existing) {
      if (
        existing.parentOrigin !== parentOrigin ||
        existing.readOnly !== readOnly ||
        existing.headless !== headless
      ) {
        throw new Error("Workspace already bound")
      }
      clearTimeout(existing.idle)
      return { instance: existing, session: await existing.ready }
    }
    if (instances.size >= maxSessions) throw new Error("Studio busy")

    // Case-insensitive env filtering (Windows env keys may have mixed casing)
    const childEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          ALLOWED_WORKER_ENV_RE.test(name) &&
          (!trimmedWorkerCmd || !/^ms_worker_command$/i.test(name)),
      ),
    )

    const child = fork(workerModulePath, [], {
      cwd: workerCwd,
      execArgv: [],
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: childEnv,
    })

    let finish!: () => void
    const closed = new Promise<void>((res) => {
      finish = res
    })
    let rejectStartup!: (reason: Error) => void
    let startupSettled = false
    let pendingStartupError: Error | null = null
    let termTimer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined

    const settleStartupError = (err: Error) => {
      if (startupSettled) return
      startupSettled = true
      rejectStartup(err)
    }

    const failStartupAfterStop = (err: Error) => {
      if (!pendingStartupError) pendingStartupError = err
      void instance.stop().then(() => settleStartupError(pendingStartupError!))
    }

    const instance: Instance = {
      parentOrigin,
      readOnly,
      headless,
      closed,
      stopping: false,
      leases: new Map(),
      renewWorkerLifetime() {
        if (!instance.stopping && child.connected) {
          try {
            child.send({ type: "renew", extendMs: maxLifetimeMs })
          } catch {
            // ignore IPC race
          }
        }
      },
      ready: new Promise((res, rej) => {
        rejectStartup = rej
        child.on("message", (value: unknown) => {
          if (!value || typeof value !== "object") {
            failStartupAfterStop(new Error("Invalid Studio worker message"))
            return
          }
          const msg = value as { type?: unknown; session?: unknown; message?: unknown }
          if (msg.type === "error") {
            clearTimeout(timeout)
            const errMsg =
              typeof msg.message === "string" && msg.message.trim()
                ? msg.message.trim()
                : "Studio unavailable"
            // Await child teardown before rejecting so SQLite locks are released cleanly
            failStartupAfterStop(new Error(errMsg))
            return
          }
          if (msg.type === "ready") {
            clearTimeout(timeout)
            try {
              const session = validateSession(msg.session)
              if (session.projectId !== projectId) throw new Error("Unexpected project")
              if (!startupSettled) {
                startupSettled = true
                res(session)
              }
            } catch (err) {
              const validationErr =
                err instanceof Error ? err : new Error("Invalid Studio session")
              failStartupAfterStop(validationErr)
            }
          }
        })
      }),
      stop() {
        if (!instance.stopping) {
          instance.stopping = true
          for (const timer of instance.leases.values()) clearTimeout(timer)
          instance.leases.clear()
          clearTimeout(instance.idle)
          if (child.connected) {
            try {
              child.send({ type: "stop" })
            } catch {
              // ignore IPC send race on exit
            }
            child.disconnect()
          }
          termTimer = setTimeout(() => {
            try {
              child.kill("SIGTERM")
            } catch {
              // ignore already exited child
            }
            killTimer = setTimeout(() => {
              try {
                if (child.exitCode === null) child.kill("SIGKILL")
              } catch {
                // ignore already exited child
              }
            }, 2_000)
          }, 5_000)
        }
        return closed
      },
    }

    const timeout = setTimeout(() => {
      failStartupAfterStop(new Error("Studio startup timed out"))
    }, STARTUP_TIMEOUT_MS)
    instances.set(key, instance)

    const cleanup = () => {
      clearTimeout(timeout)
      clearTimeout(termTimer)
      clearTimeout(killTimer)
      clearTimeout(instance.idle)
      for (const timer of instance.leases.values()) clearTimeout(timer)
      instance.leases.clear()
      instances.delete(key)
      settleStartupError(pendingStartupError ?? new Error("Studio closed"))
      finish()
    }
    child.once("error", () => (child.pid ? void instance.stop() : cleanup()))
    child.once("exit", cleanup)

    const launchConfig: WorkerLaunchConfig = {
      workspaceDir: key,
      parentOrigin,
      projectId,
      readOnly,
      headless,
      seedFixture,
      serverEntry: resolvedServerEntry,
      ...(resolvedWebDir ? { webDir: resolvedWebDir } : {}),
      ...(trimmedWorkerCmd ? { workerCommand: trimmedWorkerCmd } : {}),
      ...(workerArgs ? { workerArgs: [...workerArgs] } : {}),
      maxLifetimeMs,
    }
    if (child.connected) {
      child.send({ type: "start", config: launchConfig })
    }

    return { instance, session: await instance.ready }
  }

  async function open(openOpts: OpenOptions): Promise<StudioSession> {
    return (await openInstance(openOpts)).session
  }

  return {
    open,
    async acquire(openOpts: OpenOptions): Promise<StudioLease> {
      const readOnly = openOpts.readOnly ?? false
      const headless = openOpts.headless ?? false
      const { instance, session } = await openInstance(openOpts)
      const key = resolve(openOpts.workspaceDir.trim())
      if (
        instances.get(key) !== instance ||
        instance.stopping ||
        instance.parentOrigin !== openOpts.parentOrigin ||
        instance.readOnly !== readOnly ||
        instance.headless !== headless ||
        instance.leases.size >= MAX_LEASES_PER_WORKSPACE
      ) {
        throw new Error("Studio unavailable")
      }
      clearTimeout(instance.idle)
      const leaseId = randomUUID()
      armLeaseTimer(instance, leaseId)
      return {
        ...session,
        leaseId,
        leaseExpiresAt: new Date(Date.now() + leaseTtlMs).toISOString(),
      }
    },
    renewLease(workspaceDir: string, leaseId: string): boolean {
      if (!workspaceDir?.trim() || !leaseId?.trim()) return false
      const instance = instances.get(resolve(workspaceDir.trim()))
      if (!instance || instance.stopping || !instance.leases.has(leaseId)) {
        return false
      }
      clearTimeout(instance.idle)
      armLeaseTimer(instance, leaseId)
      instance.renewWorkerLifetime()
      return true
    },
    release(workspaceDir: string, leaseId: string): void {
      if (!workspaceDir?.trim() || !leaseId?.trim()) return
      const instance = instances.get(resolve(workspaceDir.trim()))
      const timer = instance?.leases.get(leaseId)
      if (!instance || !timer) return
      clearTimeout(timer)
      instance.leases.delete(leaseId)
      scheduleIdleIfUnleased(instance)
    },
    async close(workspaceDir: string): Promise<void> {
      if (!workspaceDir?.trim()) return
      await instances.get(resolve(workspaceDir.trim()))?.stop()
    },
    async shutdown(): Promise<void> {
      disposed = true
      await Promise.all(Array.from(instances.values(), (instance) => instance.stop()))
    },
  }
}
