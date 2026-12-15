import { Hono } from "hono"
import { cors } from "hono/cors"
import {
  ApiErrorResponseSchema,
  exportContractJsonSchemas,
} from "@medical-spatial/contracts"
import { buildHealthResponse } from "./health.js"
import { probeSqlite } from "./sqlite-probe.js"
import { WorkerManager, type WorkerManagerOptions } from "./worker-manager.js"

export interface ServerAppOptions {
  persistentWorker?: boolean
  sqlitePath?: string
  workerOptions?: WorkerManagerOptions
}

export interface ServerRuntime {
  app: Hono
  workerManager: WorkerManager
  close(): Promise<void>
}

function isAllowedLocalOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin)
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"
  } catch {
    return false
  }
}

export function createServerRuntime(options: ServerAppOptions = {}): ServerRuntime {
  const sqlitePath = options.sqlitePath ?? process.env.MS_SQLITE_PATH ?? ":memory:"
  const workerManager = new WorkerManager({
    persistent: options.persistentWorker ?? false,
    ...options.workerOptions,
  })

  const app = new Hono()

  app.use(
    "/v1/*",
    cors({
      origin: (origin) => (isAllowedLocalOrigin(origin) ? origin : ""),
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Content-Type"],
    }),
  )

  app.get("/v1/health", async (c) => {
    const verifyImports = c.req.query("verifyImports") === "1"
    const sqlite = probeSqlite(sqlitePath)
    const worker = await workerManager.probe({ verifyImports })
    const payload = buildHealthResponse({ sqlite, worker })
    return c.json(payload, 200)
  })

  app.post("/v1/worker/recover", async (c) => {
    const sqlite = probeSqlite(sqlitePath)
    const worker = await workerManager.recover()
    const payload = buildHealthResponse({ sqlite, worker })
    return c.json(payload, 200)
  })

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
    async close() {
      await workerManager.close()
    },
  }
}

const cliRuntime = createServerRuntime({ persistentWorker: false })
export default cliRuntime.app
