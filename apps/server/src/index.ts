import { existsSync, realpathSync } from "node:fs"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { serve } from "@hono/node-server"
import {
  type LoopbackHost,
  SERVICE_PERMISSIONS,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { formatLoopbackBaseUrl } from "@medical-spatial/core"
import { createServerRuntime } from "./app.js"
import type { IssueCredentialInput } from "./auth.js"
import {
  assertLoopbackBindHost,
  ensureWorkspaceService,
} from "./service-manager.js"
import {
  normalizeAllowedEmbedOrigins,
  prepareStaticWebConfig,
  startSameOriginWebProxyServer,
} from "./web-static.js"

export * from "./agent-llm-runtime.js"
export * from "./app.js"
export * from "./auth.js"
export * from "./case-package-instantiator.js"
export * from "./case-package-manager.js"
export * from "./health.js"
export * from "./llm-credential-store.js"
export * from "./local-cli-providers.js"
export * from "./service-manager.js"
export * from "./web-static.js"
export * from "./workspace-registry.js"

interface ParsedServerCliArgs {
  readonly host: LoopbackHost
  readonly port: number
  readonly workspaceDir?: string
  readonly workspaceId?: string
  readonly web: boolean
  readonly webDir?: string
  readonly allowedEmbedOrigins: readonly string[]
  readonly allowedImportRoots: readonly string[]
  readonly browserToken?: string
  readonly readOnlyToken?: string
  readonly cliToken?: string
  readonly browserOrigin?: string
  readonly persistentWorker: boolean
  readonly json: boolean
}

function splitCsvOrigins(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function splitImportRoots(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

/**
 * Runtime-only discovery of a pre-built Studio static directory when `--web` is passed
 * without an explicit `--web-dir`. Never imports `@medical-spatial/studio`.
 */
export function discoverRuntimeWebDir(explicitWebDir?: string): string {
  if (explicitWebDir && explicitWebDir.trim()) {
    return prepareStaticWebConfig({ webDir: explicitWebDir.trim() }).canonicalWebDir
  }
  const envWebDir = process.env.MS_WEB_DIR?.trim()
  if (envWebDir) {
    return prepareStaticWebConfig({ webDir: envWebDir }).canonicalWebDir
  }
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, "..", "..", "studio", "dist"),
    resolve(process.cwd(), "apps", "studio", "dist"),
  ]
  for (const cand of candidates) {
    if (existsSync(join(cand, "index.html"))) {
      return prepareStaticWebConfig({ webDir: cand }).canonicalWebDir
    }
  }
  throw new Error(
    "Static Studio web bundle not found. Pass --web-dir <path> (or set MS_WEB_DIR) pointing to a built Studio dist directory.",
  )
}

export function parseServerCliArgs(argv: string[]): ParsedServerCliArgs {
  let host = process.env.HOST ?? "127.0.0.1"
  let port = Number(process.env.MS_SERVER_PORT ?? process.env.PORT ?? 43100)
  let workspaceDir = process.env.MS_WORKSPACE_DIR?.trim() || undefined
  let workspaceId = process.env.MS_WORKSPACE_ID?.trim() || undefined
  let web = false
  let webDir = process.env.MS_WEB_DIR?.trim() || undefined
  const allowedEmbedOrigins: string[] = splitCsvOrigins(
    process.env.MS_ALLOWED_EMBED_ORIGINS,
  )
  const allowedImportRoots: string[] = splitImportRoots(
    process.env.MS_ALLOWED_IMPORT_ROOTS,
  )
  let browserToken = process.env.MS_BROWSER_TOKEN?.trim() || undefined
  let readOnlyToken = process.env.MS_READONLY_TOKEN?.trim() || undefined
  let cliToken = process.env.MS_CLI_TOKEN?.trim() || undefined
  let browserOrigin = process.env.MS_BROWSER_ORIGIN?.trim() || undefined
  let persistentWorker = true
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--port" && argv[i + 1]) {
      port = Number(argv[i + 1])
      i += 1
    } else if (arg === "--host" && argv[i + 1]) {
      host = argv[i + 1]
      i += 1
    } else if (arg === "--workspace" && argv[i + 1]) {
      workspaceDir = argv[i + 1]
      i += 1
    } else if (arg === "--workspace-id" && argv[i + 1]) {
      workspaceId = argv[i + 1]
      i += 1
    } else if (arg === "--web") {
      web = true
    } else if (arg === "--web-dir" && argv[i + 1]) {
      webDir = argv[i + 1]
      web = true
      i += 1
    } else if (arg === "--allowed-embed-origins" && argv[i + 1]) {
      allowedEmbedOrigins.push(...splitCsvOrigins(argv[i + 1]))
      i += 1
    } else if (arg === "--allowed-import-roots" && argv[i + 1]) {
      allowedImportRoots.push(...splitImportRoots(argv[i + 1]))
      i += 1
    } else if (arg === "--browser-token" && argv[i + 1]) {
      browserToken = argv[i + 1]
      i += 1
    } else if (arg === "--read-only-token" && argv[i + 1]) {
      readOnlyToken = argv[i + 1]
      i += 1
    } else if (arg === "--cli-token" && argv[i + 1]) {
      cliToken = argv[i + 1]
      i += 1
    } else if (arg === "--browser-origin" && argv[i + 1]) {
      browserOrigin = argv[i + 1]
      i += 1
    } else if (arg === "--no-persistent-worker") {
      persistentWorker = false
    } else if (arg === "--json") {
      json = true
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port value: ${port}`)
  }

  const normalizedOrigins = normalizeAllowedEmbedOrigins(allowedEmbedOrigins)

  return {
    host: assertLoopbackBindHost(host),
    port,
    workspaceDir,
    workspaceId,
    web,
    webDir,
    allowedEmbedOrigins: normalizedOrigins,
    allowedImportRoots,
    browserToken,
    readOnlyToken,
    cliToken,
    browserOrigin,
    persistentWorker,
    json,
  }
}

async function probeServesHtml(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/`, {
      method: "GET",
      signal: AbortSignal.timeout(2_000),
    })
    const ct = res.headers.get("content-type")?.toLowerCase() ?? ""
    return res.ok && ct.includes("text/html")
  } catch {
    return false
  }
}

export function localBrowserCredential(allowedWorkspaces: string[], origin: string): IssueCredentialInput {
  return {
    principal: {
      actorId: "studio-local-operator",
      actorType: "human",
      principalKind: "browser",
      origin,
      allowedWorkspaces,
      allowedProjects: ["*"],
      permissions: Object.values(SERVICE_PERMISSIONS),
    },
  }
}

function buildInitialCredentials(params: {
  readonly workspaceId: string
  readonly origin: string
  readonly browserToken?: string
  readonly readOnlyToken?: string
  readonly cliToken?: string
}): IssueCredentialInput[] {
  const allPerms = Object.values(SERVICE_PERMISSIONS)
  const readOnlyPerms = [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.PROJECT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
    SERVICE_PERMISSIONS.COMMENT_READ,
  ]

  const creds: IssueCredentialInput[] = [
    {
      ...localBrowserCredential([params.workspaceId, "*"], params.origin),
      ...(params.browserToken ? { token: params.browserToken } : {}),
    },
    {
      principal: {
        actorId: "cli-local-operator",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [params.workspaceId, "*"],
        allowedProjects: ["*"],
        permissions: allPerms,
      },
      ...(params.cliToken ? { token: params.cliToken } : {}),
    },
  ]

  if (params.readOnlyToken) {
    creds.push({
      principal: {
        actorId: "studio-local-readonly",
        actorType: "human",
        principalKind: "browser",
        origin: params.origin,
        allowedWorkspaces: [params.workspaceId, "*"],
        allowedProjects: ["*"],
        permissions: readOnlyPerms,
      },
      token: params.readOnlyToken,
    })
  }

  return creds
}

async function main(): Promise<void> {
  const args = parseServerCliArgs(process.argv.slice(2))
  const resolvedWebDir = args.web ? discoverRuntimeWebDir(args.webDir) : undefined

  if (args.workspaceDir) {
    const resolvedWsId = args.workspaceId ?? "default"
    const predictedOrigin =
      args.browserOrigin ??
      (args.port > 0
        ? formatLoopbackBaseUrl(args.host, args.port)
        : `http://${args.host}:43100`)

    const service = await ensureWorkspaceService({
      workspaceDir: args.workspaceDir,
      workspaceId: args.workspaceId,
      hostName: args.web ? "medical-serve-web" : "medical-serve-api",
      mode: "standalone",
      host: args.host,
      port: args.port,
      persistentWorker: args.persistentWorker,
      allowedImportRoots:
        args.allowedImportRoots.length > 0 ? args.allowedImportRoots : undefined,
      webDir: resolvedWebDir,
      allowedEmbedOrigins: args.allowedEmbedOrigins,
      initialCredentials:
        args.port > 0
          ? buildInitialCredentials({
              workspaceId: resolvedWsId,
              origin: predictedOrigin,
              browserToken: args.browserToken,
              readOnlyToken: args.readOnlyToken,
              cliToken: args.cliToken,
            })
          : [],
    })

    if (service.role === "owner") {
      // If bound on ephemeral port 0, issue credentials bound to the actual listening origin.
      if (args.port === 0) {
        const actualOrigin = args.browserOrigin ?? service.baseUrl
        for (const cred of buildInitialCredentials({
          workspaceId: service.discovery.workspaceId,
          origin: actualOrigin,
          browserToken: args.browserToken,
          readOnlyToken: args.readOnlyToken,
          cliToken: args.cliToken,
        })) {
          service.authManager.issueCredential(cred)
        }
      }

      const initialWorker = await service.runtime.workerManager.probe()
      const readyPayload = {
        ok: true,
        mode: args.web ? "serve-web" : "serve-api",
        role: "owner",
        baseUrl: service.baseUrl,
        workspaceId: service.discovery.workspaceId,
        serviceId: service.discovery.serviceId,
        webEnabled: args.web,
        allowedEmbedOrigins: args.allowedEmbedOrigins,
        workerStatus: initialWorker.status,
      }

      if (args.json) {
        process.stdout.write(`${JSON.stringify(readyPayload)}\n`)
      } else {
        process.stderr.write(
          `[core-server] listening on ${service.baseUrl} (workspaceId=${service.discovery.workspaceId}, web=${args.web}, worker=${initialWorker.status})\n`,
        )
      }

      let shuttingDown = false
      const shutdown = async (signalName: string) => {
        if (shuttingDown) return
        shuttingDown = true
        process.stderr.write(
          `[core-server] received ${signalName}; shutting down...\n`,
        )
        await service.stop()
        process.stderr.write("[core-server] shutdown complete\n")
        process.exit(0)
      }
      process.on("SIGINT", () => void shutdown("SIGINT"))
      process.on("SIGTERM", () => void shutdown("SIGTERM"))
      return
    }

    // Reused an existing live Core service for this workspace (plan §12.2).
    if (args.web && resolvedWebDir) {
      const upstreamHasWeb = await probeServesHtml(service.baseUrl)
      if (!upstreamHasWeb) {
        // Existing Core is API-only -> mount same-origin Web proxy pointing to live Core!
        const proxyPort =
          args.port === service.port ? 0 : args.port
        const proxy = await startSameOriginWebProxyServer({
          host: args.host,
          port: proxyPort,
          upstreamBaseUrl: service.baseUrl,
          webDir: resolvedWebDir,
          allowedEmbedOrigins: args.allowedEmbedOrigins,
        })
        const readyPayload = {
          ok: true,
          mode: "serve-web-proxy",
          role: "proxy",
          baseUrl: proxy.baseUrl,
          upstreamBaseUrl: proxy.upstreamBaseUrl,
          workspaceId: service.discovery.workspaceId,
          serviceId: service.discovery.serviceId,
          webEnabled: true,
          allowedEmbedOrigins: proxy.allowedEmbedOrigins,
        }
        if (args.json) {
          process.stdout.write(`${JSON.stringify(readyPayload)}\n`)
        } else {
          process.stderr.write(
            `[core-server] same-origin web proxy listening on ${proxy.baseUrl} -> upstream ${proxy.upstreamBaseUrl}\n`,
          )
        }
        let shuttingDown = false
        const shutdown = async (signalName: string) => {
          if (shuttingDown) return
          shuttingDown = true
          process.stderr.write(
            `[core-server] received ${signalName}; shutting down web proxy...\n`,
          )
          await proxy.stop()
          process.exit(0)
        }
        process.on("SIGINT", () => void shutdown("SIGINT"))
        process.on("SIGTERM", () => void shutdown("SIGTERM"))
        return
      }
    }

    const reusedPayload = {
      ok: true,
      mode: args.web ? "serve-web" : "serve-api",
      role: "reused",
      baseUrl: service.baseUrl,
      workspaceId: service.discovery.workspaceId,
      serviceId: service.discovery.serviceId,
      webEnabled: args.web,
    }
    if (args.json) {
      process.stdout.write(`${JSON.stringify(reusedPayload)}\n`)
    } else {
      process.stderr.write(
        `[core-server] reusing compatible Core service at ${service.baseUrl} (workspaceId=${service.discovery.workspaceId})\n`,
      )
    }
    return
  }

  const runtime = createServerRuntime({
    persistentWorker: args.persistentWorker,
    ...(args.allowedImportRoots.length > 0
      ? { allowedImportRoots: args.allowedImportRoots }
      : {}),
    ...(resolvedWebDir ? { webDir: resolvedWebDir } : {}),
    ...(args.allowedEmbedOrigins.length > 0
      ? { allowedEmbedOrigins: args.allowedEmbedOrigins }
      : {}),
  })

  // Warm up worker on boot so status & PID are observable immediately.
  const initialWorker = await runtime.workerManager.probe()
  process.stderr.write(
    `[core-server] initial worker status=${initialWorker.status} pid=${String(runtime.workerManager.getWorkerPid())}\n`,
  )

  const server = serve(
    {
      fetch: runtime.app.fetch,
      hostname: args.host,
      port: args.port,
    },
    (info) => {
      const listeningUrl = formatLoopbackBaseUrl(args.host, info.port)
      if (args.json) {
        process.stdout.write(
          `${JSON.stringify({
            ok: true,
            mode: args.web ? "serve-web" : "serve-api",
            baseUrl: listeningUrl,
            webEnabled: args.web,
            allowedEmbedOrigins: args.allowedEmbedOrigins,
            workerStatus: initialWorker.status,
          })}\n`,
        )
      } else {
        process.stderr.write(`[core-server] listening on ${listeningUrl}\n`)
      }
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
  main().catch((err) => {
    const msg = sanitizePublicMessage(
      err instanceof Error ? err.message : String(err),
      "Failed to start Core server.",
    )
    process.stderr.write(`[core-server] fatal: ${msg}\n`)
    process.exit(1)
  })
}
