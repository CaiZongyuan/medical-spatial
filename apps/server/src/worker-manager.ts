import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import {
  SCHEMA_VERSION,
  WORKER_PROTOCOL_VERSION,
  WorkerErrorResponseSchema,
  WorkerProbeRequestSchema,
  WorkerProbeResponseSchema,
  type HealthData,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"

export type WorkerHealth = HealthData["worker"]

export interface WorkerCommandSpec {
  command: string
  args: string[]
  cwd?: string
}

export interface WorkerManagerOptions {
  persistent?: boolean
  commandSpec?: WorkerCommandSpec
  envOverrides?: Record<string, string | undefined>
  probeTimeoutMs?: number
  logger?: (line: string) => void
}

interface PendingRequest {
  resolve: (line: string) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function findRepoRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(resolve(current, "pnpm-workspace.yaml"))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return process.cwd()
}

export function resolveDefaultWorkerCommand(): WorkerCommandSpec {
  const custom = process.env.MS_WORKER_COMMAND?.trim()
  if (custom) {
    if (custom.startsWith("[")) {
      const parsed = JSON.parse(custom) as unknown
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((part) => typeof part === "string")
      ) {
        return { command: parsed[0], args: parsed.slice(1) }
      }
    }
    const parts = custom.split(/\s+/).filter(Boolean)
    return { command: parts[0], args: parts.slice(1) }
  }

  const repoRoot = findRepoRoot()
  const engineDir = resolve(repoRoot, "engine", "spatial")
  const winPython = resolve(engineDir, ".venv", "Scripts", "python.exe")
  const posixPython = resolve(engineDir, ".venv", "bin", "python")

  if (existsSync(winPython)) {
    return {
      command: winPython,
      args: ["-m", "medical_spatial_engine.worker"],
      cwd: engineDir,
    }
  }
  if (existsSync(posixPython)) {
    return {
      command: posixPython,
      args: ["-m", "medical_spatial_engine.worker"],
      cwd: engineDir,
    }
  }

  return {
    command: "uv",
    args: [
      "run",
      "--directory",
      engineDir,
      "--locked",
      "--no-sync",
      "python",
      "-m",
      "medical_spatial_engine.worker",
    ],
    cwd: repoRoot,
  }
}

function degradedWorker(
  code: NonNullable<WorkerHealth["degradedReason"]>["code"],
  message: string,
  protocolVersion: number | null = null,
): WorkerHealth {
  return {
    status: "degraded",
    protocolVersion,
    expectedProtocolVersion: WORKER_PROTOCOL_VERSION,
    degradedReason: {
      code,
      message: sanitizePublicMessage(
        message,
        "Spatial worker is degraded; check server logs for diagnostics.",
      ),
    },
  }
}

export class WorkerManager {
  private readonly persistent: boolean
  private readonly commandSpec?: WorkerCommandSpec
  private readonly envOverrides: Record<string, string | undefined>
  private readonly probeTimeoutMs: number
  private readonly logger: (line: string) => void

  private child: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<string, PendingRequest>()
  private sequence = 0
  private unexpectedExit = false
  private closing = false

  constructor(options: WorkerManagerOptions = {}) {
    this.persistent = options.persistent ?? true
    this.commandSpec = options.commandSpec
    this.envOverrides = options.envOverrides ?? {}
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5000
    this.logger =
      options.logger ?? ((line: string) => process.stderr.write(`${line}\n`))
  }

  getWorkerPid(): number | null {
    return this.child?.pid ?? null
  }

  private getEffectiveCommand(): WorkerCommandSpec {
    return this.commandSpec ?? resolveDefaultWorkerCommand()
  }

  private buildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const [key, value] of Object.entries(this.envOverrides)) {
      if (value === undefined) {
        delete env[key]
      } else {
        env[key] = value
      }
    }
    return env
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
      this.pending.delete(id)
    }
  }

  private spawnWorker(): Promise<ChildProcessWithoutNullStreams> {
    const spec = this.getEffectiveCommand()
    this.closing = false

    return new Promise((resolveSpawn, rejectSpawn) => {
      let settled = false
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: this.buildEnv(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })

      child.once("error", (err) => {
        if (!settled) {
          settled = true
          rejectSpawn(err)
        }
        if (this.child === child) {
          this.child = null
        }
        this.rejectAllPending("Worker process error")
      })

      child.once("spawn", () => {
        if (!settled) {
          settled = true
          this.child = child
          this.unexpectedExit = false
          this.logger(`[core-server] spatial worker started (pid=${child.pid})`)
          resolveSpawn(child)
        }
      })

      const rl = createInterface({ input: child.stdout })
      rl.on("line", (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let id: string | null = null
        try {
          const parsed = JSON.parse(trimmed) as { id?: unknown }
          if (typeof parsed.id === "string") {
            id = parsed.id
          }
        } catch {
          // handled by caller
        }
        if (id && this.pending.has(id)) {
          const req = this.pending.get(id)!
          this.pending.delete(id)
          clearTimeout(req.timer)
          req.resolve(trimmed)
        }
      })

      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim()
        if (text) {
          this.logger(`[spatial-worker:stderr] ${text}`)
        }
      })

      child.once("exit", (code, signal) => {
        rl.close()
        const wasCurrent = this.child === child
        if (wasCurrent) {
          this.child = null
        }
        if (!this.closing && this.persistent && wasCurrent) {
          this.unexpectedExit = true
          this.logger(
            `[core-server] spatial worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          )
        }
        this.rejectAllPending("Worker exited before responding")
      })
    })
  }

  private sendRequest(
    child: ChildProcessWithoutNullStreams,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const id = String(payload.id)
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectReq(new Error("WORKER_TIMEOUT"))
      }, this.probeTimeoutMs)

      this.pending.set(id, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
      })

      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        rejectReq(err instanceof Error ? err : new Error("Write failed"))
      }
    })
  }

  async probe(options?: { verifyImports?: boolean }): Promise<WorkerHealth> {
    if (this.persistent && this.unexpectedExit && !this.child) {
      return degradedWorker(
        "WORKER_CRASHED",
        "Spatial worker exited unexpectedly. Recover the worker to restore availability.",
      )
    }

    let child = this.child
    if (!child) {
      try {
        child = await this.spawnWorker()
      } catch {
        return degradedWorker(
          "WORKER_UNAVAILABLE",
          "Spatial worker process could not be started. Verify the Python environment is synced.",
        )
      }
    }

    const requestId = `probe-${++this.sequence}`
    const request = WorkerProbeRequestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: requestId,
      type: "probe",
      verifyImports: options?.verifyImports ?? false,
    })

    let rawLine: string
    try {
      rawLine = await this.sendRequest(child, request)
    } catch (err) {
      const isTimeout = err instanceof Error && err.message === "WORKER_TIMEOUT"
      if (!this.persistent) {
        await this.close()
      }
      if (isTimeout) {
        return degradedWorker(
          "WORKER_TIMEOUT",
          "Spatial worker probe timed out before responding.",
        )
      }
      return degradedWorker(
        "WORKER_CRASHED",
        "Spatial worker exited unexpectedly during health probe.",
      )
    }

    if (!this.persistent) {
      await this.close()
    }

    let decoded: unknown
    try {
      decoded = JSON.parse(rawLine)
    } catch {
      return degradedWorker(
        "WORKER_INVALID_RESPONSE",
        "Spatial worker returned malformed JSON.",
      )
    }

    const parsedOk = WorkerProbeResponseSchema.safeParse(decoded)
    if (parsedOk.success) {
      const data = parsedOk.data
      if (data.protocolVersion !== WORKER_PROTOCOL_VERSION) {
        return degradedWorker(
          "WORKER_PROTOCOL_MISMATCH",
          `Spatial worker protocol version ${data.protocolVersion} is incompatible with Core protocol version ${WORKER_PROTOCOL_VERSION}.`,
          data.protocolVersion,
        )
      }

      return {
        status: "ok",
        protocolVersion: data.protocolVersion,
        expectedProtocolVersion: WORKER_PROTOCOL_VERSION,
        engineVersion: data.engineVersion,
        pythonVersion: data.pythonVersion,
        libraries: data.libraries,
      }
    }

    const parsedErr = WorkerErrorResponseSchema.safeParse(decoded)
    if (parsedErr.success) {
      return degradedWorker(
        "WORKER_UNAVAILABLE",
        sanitizePublicMessage(
          parsedErr.data.error.message,
          "Spatial worker reported an internal probe error.",
        ),
      )
    }

    return degradedWorker(
      "WORKER_INVALID_RESPONSE",
      "Spatial worker probe payload did not match expected schema.",
    )
  }

  async recover(): Promise<WorkerHealth> {
    await this.close()
    this.unexpectedExit = false
    return this.probe()
  }

  async close(): Promise<void> {
    const child = this.child
    if (!child) return

    this.closing = true
    this.child = null
    this.rejectAllPending("Worker shutting down")

    const exited = new Promise<void>((resolveExit) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        resolveExit()
      }, 1500)

      child.once("exit", () => {
        clearTimeout(killTimer)
        resolveExit()
      })
    })

    try {
      const shutdownId = `shutdown-${++this.sequence}`
      child.stdin.write(
        `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, id: shutdownId, type: "shutdown" })}\n`,
      )
      child.stdin.end()
    } catch {
      try {
        child.kill("SIGTERM")
      } catch {
        // ignore
      }
    }

    await exited
    this.closing = false
  }
}
