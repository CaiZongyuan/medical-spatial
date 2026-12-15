import {
  HealthResponseSchema,
  SCHEMA_VERSION,
  SERVICE_PROTOCOL_VERSION,
  type HealthData,
  type HealthResponse,
  type ServiceMode,
} from "@medical-spatial/contracts"

export const SERVER_VERSION = "0.1.0"

export function buildHealthResponse(params: {
  sqlite: HealthData["sqlite"]
  worker: HealthData["worker"]
  scheduler?: HealthData["scheduler"]
  serviceVersion?: string
  protocolVersion?: number
  serviceId?: string
  mode?: ServiceMode
  workspaces?: string[]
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
        protocolVersion: params.protocolVersion ?? SERVICE_PROTOCOL_VERSION,
        ...(params.serviceId ? { serviceId: params.serviceId } : {}),
        ...(params.mode ? { mode: params.mode } : {}),
        ...(params.workspaces ? { workspaces: params.workspaces } : {}),
      },
      sqlite: params.sqlite,
      worker: params.worker,
      ...(params.scheduler ? { scheduler: params.scheduler } : {}),
      checkedAt: params.checkedAt ?? new Date().toISOString(),
    },
  })
}
