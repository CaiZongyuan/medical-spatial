#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const INDEX_PATH = join(THIS_DIR, "index.html")
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])

function parseArgs(argv) {
  let host = process.env.HOST ?? "127.0.0.1"
  let port = Number(process.env.EMBED_HOST_PORT ?? process.env.PORT ?? 46310)
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--host" && argv[i + 1]) {
      host = argv[i + 1]
      i += 1
    } else if (argv[i] === "--port" && argv[i + 1]) {
      port = Number(argv[i + 1])
      i += 1
    }
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Embed host example binds strictly to loopback addresses (127.0.0.1, localhost, or ::1); got "${host}".`,
    )
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`)
  }
  return { host, port }
}

export function startEmbedHostServer({ host = "127.0.0.1", port = 46310 } = {}) {
  const htmlBytes = readFileSync(INDEX_PATH)
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const pathOnly = (req.url ?? "/").split("?")[0]
      if (pathOnly === "/" || pathOnly === "/index.html") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(htmlBytes.byteLength),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        })
        res.end(htmlBytes)
        return
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Not Found")
    })
    server.on("error", rejectStart)
    server.listen(port, host, () => {
      const addr = server.address()
      const boundPort = typeof addr === "object" && addr ? addr.port : port
      const formattedHost = host === "::1" ? "[::1]" : host
      resolveStart({
        origin: `http://${formattedHost}:${boundPort}`,
        port: boundPort,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

function isDirectExecution() {
  if (!process.argv[1]) return false
  const normalizePath = (p) => {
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

if (isDirectExecution()) {
  const opts = parseArgs(process.argv.slice(2))
  startEmbedHostServer(opts).then(
    (srv) => {
      process.stderr.write(
        `[embed-host] listening on ${srv.origin} (zero external dependencies)\n`,
      )
      const stop = () => {
        void srv.close().then(() => process.exit(0))
      }
      process.on("SIGINT", stop)
      process.on("SIGTERM", stop)
    },
    (err) => {
      process.stderr.write(`[embed-host] fatal: ${err.message}\n`)
      process.exit(1)
    },
  )
}
