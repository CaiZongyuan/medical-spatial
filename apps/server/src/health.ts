import {
  HealthResponseSchema,
  SCHEMA_VERSION,
  type HealthData,
  type HealthResponse,
} from "@medical-spatial/contracts"

export const SERVER_VERSION = "0.1.0"

export function buildHealthResponse(params: {
  sqlite: HealthData["sqlite"]
  worker: HealthData["worker"]
  serviceVersion?: string
  checkedAt?: string
}): HealthResponse {
  const overallStatus =
    params.sqlite.status === "ok" && params.worker.status === "ok"
      ? "ok"
      : "degraded"

  return HealthResponseSchema.parse({
    ok: true,
    operationId: "system.health",
    data: {
      schemaVersion: SCHEMA_VERSION,
      status: overallStatus,
      service: {
        name: "medical-spatial-core",
        version: params.serviceVersion ?? SERVER_VERSION,
        runtime: "node",
        nodeVersion: process.version,
      },
      sqlite: params.sqlite,
      worker: params.worker,
      checkedAt: params.checkedAt ?? new Date().toISOString(),
    },
  })
}
