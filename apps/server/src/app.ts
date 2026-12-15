import { Hono } from "hono"
import { cors } from "hono/cors"
import {
  ApiErrorResponseSchema,
  type ErrorCode,
  GeometryProbeResponseSchema,
  SCHEMA_VERSION,
  exportContractJsonSchemas,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  SpatialValidationError,
  computeCrossRuntimeParity,
  runGeometryProbe,
  validateGeometryProbeRequest,
} from "@medical-spatial/spatial"
import { buildHealthResponse } from "./health.js"
import {
  registerM0ProbeRoutes,
  type M0ProbeRouteOptions,
} from "./m0-probe-routes.js"
import { probeSqlite } from "./sqlite-probe.js"
import { WorkerManager, type WorkerManagerOptions } from "./worker-manager.js"

export interface ServerAppOptions {
  persistentWorker?: boolean
  sqlitePath?: string
  workerOptions?: WorkerManagerOptions
  m0ProbeOptions?: M0ProbeRouteOptions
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
