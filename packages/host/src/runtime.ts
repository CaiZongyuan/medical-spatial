import { fork } from "node:child_process"
import { join, resolve } from "node:path"
import { isLocalOrigin, validateSession, type StudioSession } from "./session.js"

export interface RuntimeOptions {
  /** Trusted local installation containing the built Core, Studio and worker. */
  root: string
  maxSessions?: number
  projectId?: string
}

export interface OpenOptions {
  workspaceDir: string
  parentOrigin: string
  readOnly?: boolean
  /** Explicit opt-in for API-only launches when a built Studio web bundle is not required. */
  headless?: boolean
}

interface Instance {
  parentOrigin: string
  readOnly: boolean
  headless: boolean
  ready: Promise<StudioSession>
  closed: Promise<void>
  stop(): Promise<void>
  stopping: boolean
  leases: Set<string>
  idle?: NodeJS.Timeout
}

export function createStudioRuntime({ root, maxSessions = 4, projectId = "research" }: RuntimeOptions) {
  if (!root || !Number.isSafeInteger(maxSessions) || maxSessions < 1 || !/^[a-zA-Z0-9_-]{1,64}$/.test(projectId)) {
    throw new Error("Invalid Studio runtime configuration")
  }
  const directory = resolve(root)
  const instances = new Map<string, Instance>()
  let disposed = false

  async function openInstance({
    workspaceDir,
    parentOrigin,
    readOnly = false,
    headless = false,
  }: OpenOptions): Promise<{ instance: Instance; session: StudioSession }> {
    if (
      disposed ||
      !workspaceDir?.trim() ||
      !isLocalOrigin(parentOrigin) ||
      typeof readOnly !== "boolean" ||
      typeof headless !== "boolean"
    ) {
      throw new Error("Invalid Studio launch")
    }
    const key = resolve(workspaceDir)
    const existing = instances.get(key)
    if (existing?.stopping) {
      await existing.closed
      return openInstance({ workspaceDir, parentOrigin, readOnly, headless })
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
    const child = fork(
      join(directory, "scripts/studio-worker.mjs"),
      [
        key,
        parentOrigin,
        projectId,
        readOnly ? "readonly" : "readwrite",
        headless ? "headless" : "web",
      ],
      {
        cwd: directory, execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          /^(path|systemroot|comspec|pathext|userprofile|home|temp|tmp|localappdata|appdata|lang)$/i.test(name))),
      },
    )
    let finish!: () => void
    const closed = new Promise<void>(resolve => { finish = resolve })
    let rejectStartup!: (reason: Error) => void
    let forceStop: NodeJS.Timeout | undefined
    const instance: Instance = {
      parentOrigin, readOnly, headless, closed, stopping: false, leases: new Set(),
      ready: new Promise((resolve, reject) => {
        rejectStartup = reject
        child.once("message", value => {
          clearTimeout(timeout)
          try {
            const session = validateSession(value)
            if (session.projectId !== projectId) throw new Error("Unexpected project")
            resolve(session)
          } catch { void instance.stop() }
        })
      }),
      stop() {
        if (!instance.stopping) {
          instance.stopping = true
          rejectStartup(new Error("Studio unavailable"))
          if (child.connected) child.disconnect()
          forceStop = setTimeout(() => child.kill(), 5000)
        }
        return closed
      },
    }
    const timeout = setTimeout(() => void instance.stop(), 60_000)
    instances.set(key, instance)
    const cleanup = () => {
      clearTimeout(timeout)
      clearTimeout(forceStop)
      clearTimeout(instance.idle)
      instances.delete(key)
      rejectStartup(new Error("Studio closed"))
      finish()
    }
    child.once("error", () => child.pid ? void instance.stop() : cleanup())
    child.once("exit", cleanup)
    return { instance, session: await instance.ready }
  }

  async function open(options: OpenOptions): Promise<StudioSession> {
    return (await openInstance(options)).session
  }

  return {
    open,
    async acquire(options: OpenOptions) {
      const readOnly = options.readOnly ?? false
      const headless = options.headless ?? false
      const { instance, session } = await openInstance(options)
      const key = resolve(options.workspaceDir)
      if (
        instances.get(key) !== instance ||
        instance.stopping ||
        instance.parentOrigin !== options.parentOrigin ||
        instance.readOnly !== readOnly ||
        instance.headless !== headless ||
        instance.leases.size >= 32
      ) {
        throw new Error("Studio unavailable")
      }
      const leaseId = crypto.randomUUID()
      instance.leases.add(leaseId)
      return { ...session, leaseId }
    },
    release(workspaceDir: string, leaseId: string) {
      const instance = instances.get(resolve(workspaceDir))
      if (!instance?.leases.delete(leaseId) || instance.leases.size || instance.stopping) return
      // Allow a quick remount to reuse the same worker and open project.
      instance.idle = setTimeout(() => { void instance.stop() }, 3000)
    },
    async close(workspaceDir: string) { await instances.get(resolve(workspaceDir))?.stop() },
    async shutdown() {
      disposed = true
      await Promise.all(Array.from(instances.values(), instance => instance.stop()))
    },
  }
}
