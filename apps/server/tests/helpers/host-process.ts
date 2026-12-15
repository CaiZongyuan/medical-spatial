import type { LoopbackHost, ServiceMode } from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"
import type { IssueCredentialInput } from "../../src/auth.js"
import { ensureWorkspaceService } from "../../src/service-manager.js"

interface HostProcessConfig {
  workspaceDir: string
  workspaceId?: string
  hostName: string
  mode?: ServiceMode
  host?: LoopbackHost
  port?: number
  serviceId?: string
  protocolVersion?: number
  expectedProtocolVersion?: number
  startupWaitTimeoutMs?: number
  healthTimeoutMs?: number
  autoShutdownWhenIdle?: boolean
  initialCredentials?: IssueCredentialInput[]
  holdIfOwner?: boolean
}

async function main(): Promise<void> {
  const raw = process.env.MS_HOST_CONFIG
  if (!raw) {
    process.stderr.write("MS_HOST_CONFIG environment variable is required.\n")
    process.exit(2)
  }

  const config = JSON.parse(raw) as HostProcessConfig
  let shutdownResolve: (() => void) | null = null
  const shutdownPromise = new Promise<void>((res) => {
    shutdownResolve = res
  })

  try {
    const result = await ensureWorkspaceService({
      workspaceDir: config.workspaceDir,
      workspaceId: config.workspaceId,
      hostName: config.hostName,
      mode: config.mode ?? "host-managed",
      host: config.host ?? "127.0.0.1",
      port: config.port ?? 0,
      serviceId: config.serviceId,
      protocolVersion: config.protocolVersion,
      expectedProtocolVersion: config.expectedProtocolVersion,
      startupWaitTimeoutMs: config.startupWaitTimeoutMs,
      healthTimeoutMs: config.healthTimeoutMs,
      autoShutdownWhenIdle: config.autoShutdownWhenIdle ?? false,
      persistentWorker: false,
      initialCredentials: config.initialCredentials,
      onShutdown: () => {
        shutdownResolve?.()
      },
    })

    if (result.role === "owner") {
      process.stdout.write(
        `${JSON.stringify({
          ok: true,
          role: "owner",
          pid: process.pid,
          baseUrl: result.baseUrl,
          port: result.port,
          discovery: result.discovery,
          recoverySummary: result.recoverySummary,
          tokensByActor: Object.fromEntries(
            result.issuedCredentials.map((c) => [c.principal.actorId, c.token]),
          ),
        })}\n`,
      )

      if (config.holdIfOwner !== false) {
        process.stdin.resume()
        process.stdin.on("end", () => {
          void result.stop().then(() => shutdownResolve?.())
        })
        process.on("SIGTERM", () => {
          void result.stop().then(() => shutdownResolve?.())
        })
        process.on("SIGINT", () => {
          void result.stop().then(() => shutdownResolve?.())
        })
        await shutdownPromise
      } else {
        await result.stop()
      }
      process.exit(0)
    }

    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        role: "client",
        pid: process.pid,
        baseUrl: result.baseUrl,
        port: result.port,
        discovery: result.discovery,
        healthStatus: result.health.data.status,
      })}\n`,
    )
    process.exit(0)
  } catch (err) {
    const apiError =
      err instanceof CoreStoreError
        ? err.toApiError()
        : {
            code: "INTERNAL_ERROR",
            message: err instanceof Error ? err.message : String(err),
            retryable: false,
          }
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        pid: process.pid,
        error: apiError,
      })}\n`,
    )
    process.exit(0)
  }
}

void main()
