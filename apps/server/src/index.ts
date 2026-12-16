import { realpathSync } from "node:fs"
import { delimiter, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { serve } from "@hono/node-server"
import { createServerRuntime } from "./app.js"
import { assertLoopbackBindHost } from "./service-manager.js"

export * from "./app.js"
export * from "./auth.js"
export * from "./health.js"
export * from "./service-manager.js"
export * from "./workspace-registry.js"

function parseCliArgs(argv: string[]): { host: string; port: number } {
  let host = process.env.HOST ?? "127.0.0.1"
  let port = Number(process.env.MS_SERVER_PORT ?? process.env.PORT ?? 43100)

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--port" && argv[i + 1]) {
      port = Number(argv[i + 1])
      i += 1
    } else if (arg === "--host" && argv[i + 1]) {
      host = argv[i + 1]
      i += 1
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port value: ${port}`)
  }

  return { host: assertLoopbackBindHost(host), port }
}

async function main(): Promise<void> {
  const { host, port } = parseCliArgs(process.argv.slice(2))
  const allowedImportRoots = (process.env.MS_ALLOWED_IMPORT_ROOTS ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  const runtime = createServerRuntime({
    persistentWorker: true,
    ...(allowedImportRoots.length > 0 ? { allowedImportRoots } : {}),
  })

  // Warm up worker on boot so status & PID are observable immediately.
  const initialWorker = await runtime.workerManager.probe()
  process.stderr.write(
    `[core-server] initial worker status=${initialWorker.status} pid=${String(runtime.workerManager.getWorkerPid())}\n`,
  )

  const server = serve(
    {
      fetch: runtime.app.fetch,
      hostname: host,
      port,
    },
    (info) => {
      process.stderr.write(
        `[core-server] listening on http://${info.address}:${info.port}\n`,
      )
    },
  )

  let shuttingDown = false
  const shutdown = async (signalName: string) => {
    if (shuttingDown) return
    shuttingDown = true
    process.stderr.write(`[core-server] received ${signalName}; shutting down...\n`)
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
    })
    await runtime.close()
    process.stderr.write("[core-server] shutdown complete\n")
    process.exit(0)
  }

  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
}

function isServerDirectExecution(): boolean {
  if (!process.argv[1]) return false
  const normalizePath = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  const entry = normalizePath(process.argv[1])
  const self = normalizePath(fileURLToPath(import.meta.url))
  return process.platform === "win32"
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self
}

if (isServerDirectExecution()) {
  void main()
}
