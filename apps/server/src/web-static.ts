import {
  createReadStream,
  existsSync,
  realpathSync,
  statSync,
} from "node:fs"
import { extname, isAbsolute, join, relative, resolve } from "node:path"
import { Readable } from "node:stream"
import { serve } from "@hono/node-server"
import { Hono, type Context } from "hono"
import {
  ApiErrorResponseSchema,
  type LoopbackHost,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { CoreStoreError, formatLoopbackBaseUrl } from "@medical-spatial/core"
import { isAllowedLoopbackOrigin, isValidLoopbackHostHeader } from "./auth.js"

const STRICT_HTTP_ORIGIN_RE = /^https?:\/\/[^/\s?#]+$/i

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
}

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
])

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

export interface StaticWebServeOptions {
  readonly webDir: string
  readonly allowedEmbedOrigins?: readonly string[]
}

export interface NormalizedStaticWebConfig {
  readonly canonicalWebDir: string
  readonly indexHtmlPath: string
  readonly allowedEmbedOrigins: readonly string[]
  readonly cspHeader: string
}

/**
 * Validates and normalizes explicit allowed iframe ancestor origins.
 * Strictly forbids wildcards ("*"), paths, queries, fragments, or non-http(s) schemes.
 */
export function normalizeAllowedEmbedOrigins(
  origins?: readonly string[],
): string[] {
  if (!origins || origins.length === 0) return []
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const raw of origins) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (
      trimmed === "*" ||
      trimmed.includes("*") ||
      !STRICT_HTTP_ORIGIN_RE.test(trimmed)
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Invalid allowedEmbedOrigin "${sanitizePublicMessage(trimmed, "invalid")}". Wildcards and paths are forbidden; supply an exact http(s) origin.`,
      )
    }
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Malformed allowedEmbedOrigin "${sanitizePublicMessage(trimmed, "invalid")}".`,
      )
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.origin !== trimmed ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `allowedEmbedOrigin must be an exact http(s) origin without path, query, or hash.`,
      )
    }
    if (!seen.has(parsed.origin)) {
      seen.add(parsed.origin)
      normalized.push(parsed.origin)
    }
  }
  return normalized
}

export function buildWebCspHeader(allowedEmbedOrigins: readonly string[]): string {
  const frameAncestors =
    allowedEmbedOrigins.length > 0
      ? `'self' ${allowedEmbedOrigins.join(" ")}`
      : "'none'"
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' http://127.0.0.1:* http://localhost:*",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    `frame-ancestors ${frameAncestors}`,
  ].join("; ")
}

/**
 * Resolves and validates a pre-built static web directory on disk (strictly runtime path-based,
 * ZERO compile-time or package-graph dependency on `@medical-spatial/studio`).
 */
export function prepareStaticWebConfig(
  options: StaticWebServeOptions,
): NormalizedStaticWebConfig {
  const rawDir = options.webDir.trim()
  if (!rawDir) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Static web directory (--web-dir) must be a non-empty directory path.",
    )
  }
  const absDir = resolve(rawDir)
  if (!existsSync(absDir)) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      "Static web bundle directory does not exist. Build the web bundle first or pass --web-dir.",
    )
  }
  const canonicalWebDir = realpathSync(absDir)
  if (!statSync(canonicalWebDir).isDirectory()) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Static web bundle path is not a directory.",
    )
  }
  const indexCandidate = join(canonicalWebDir, "index.html")
  if (!existsSync(indexCandidate) || !statSync(indexCandidate).isFile()) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      "Static web bundle directory does not contain index.html.",
    )
  }
  const indexHtmlPath = realpathSync(indexCandidate)
  if (!isPathInsideRoot(canonicalWebDir, indexHtmlPath)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Static web bundle index.html escapes the configured web root.",
    )
  }

  const allowedEmbedOrigins = normalizeAllowedEmbedOrigins(
    options.allowedEmbedOrigins,
  )

  return {
    canonicalWebDir,
    indexHtmlPath,
    allowedEmbedOrigins,
    cspHeader: buildWebCspHeader(allowedEmbedOrigins),
  }
}

function isPathInsideRoot(canonicalRoot: string, candidatePath: string): boolean {
  const rel = relative(canonicalRoot, candidatePath)
  if (rel === "") return true
  if (rel.startsWith("..") || isAbsolute(rel)) return false
  return true
}

function contentTypeForPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return STATIC_MIME_TYPES[ext] ?? "application/octet-stream"
}

function containsRawTraversalPattern(rawPathname: string): boolean {
  if (rawPathname.includes("\0") || rawPathname.includes("\\")) return true
  const lower = rawPathname.toLowerCase()
  if (
    lower.includes("%2e%2e") ||
    lower.includes("%2e.") ||
    lower.includes(".%2e") ||
    lower.includes("%5c") ||
    lower.includes("%00")
  ) {
    return true
  }
  const segments = rawPathname.split("/")
  if (segments.some((seg) => seg === "..")) {
    return true
  }
  return false
}

type StaticLookupResult =
  | { kind: "file"; realPath: string; size: number; isHashedAsset: boolean }
  | { kind: "spa-fallback" }
  | { kind: "not-found" }
  | { kind: "forbidden"; reason: string }

function resolveStaticLookup(
  config: NormalizedStaticWebConfig,
  rawRequestUrl: string,
  normalizedPathname: string,
): StaticLookupResult {
  // Inspect the raw URL pathname BEFORE any normalization so "/../secret" or "/%2e%2e/secret"
  // is ALWAYS rejected with 403 rather than collapsed by URL parsing or SPA fallback.
  const rawWithoutQuery = rawRequestUrl.split("?")[0] ?? "/"
  const schemeIdx = rawWithoutQuery.indexOf("://")
  let rawPathPart = rawWithoutQuery
  if (schemeIdx !== -1) {
    const firstSlashAfterHost = rawWithoutQuery.indexOf("/", schemeIdx + 3)
    rawPathPart =
      firstSlashAfterHost === -1 ? "/" : rawWithoutQuery.slice(firstSlashAfterHost)
  }

  if (
    containsRawTraversalPattern(rawPathPart) ||
    containsRawTraversalPattern(normalizedPathname)
  ) {
    return {
      kind: "forbidden",
      reason: "Path traversal outside static web root is forbidden.",
    }
  }

  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(normalizedPathname)
  } catch {
    return {
      kind: "forbidden",
      reason: "Malformed percent-encoding in static asset path.",
    }
  }

  if (containsRawTraversalPattern(decodedPath)) {
    return {
      kind: "forbidden",
      reason: "Decoded path traversal outside static web root is forbidden.",
    }
  }

  const trimmed = decodedPath.replace(/^\/+/, "")
  if (trimmed === "" || trimmed === "index.html") {
    const st = statSync(config.indexHtmlPath)
    return {
      kind: "file",
      realPath: config.indexHtmlPath,
      size: st.size,
      isHashedAsset: false,
    }
  }

  const candidate = resolve(config.canonicalWebDir, trimmed)
  if (!isPathInsideRoot(config.canonicalWebDir, candidate)) {
    return {
      kind: "forbidden",
      reason: "Resolved path escapes static web root.",
    }
  }

  if (existsSync(candidate)) {
    let realPath: string
    try {
      realPath = realpathSync(candidate)
    } catch {
      return { kind: "not-found" }
    }
    if (!isPathInsideRoot(config.canonicalWebDir, realPath)) {
      return {
        kind: "forbidden",
        reason: "Symlink target escapes static web root.",
      }
    }
    const st = statSync(realPath)
    if (st.isFile()) {
      const rel = relative(config.canonicalWebDir, realPath).replaceAll("\\", "/")
      return {
        kind: "file",
        realPath,
        size: st.size,
        isHashedAsset: rel.startsWith("assets/"),
      }
    }
  }

  // Missing explicit static asset files (e.g. /assets/missing.js) return 404, NOT SPA HTML.
  const baseExt = extname(trimmed)
  if (baseExt && baseExt.toLowerCase() !== ".html") {
    return { kind: "not-found" }
  }

  return { kind: "spa-fallback" }
}

function buildStaticSecurityHeaders(
  config: NormalizedStaticWebConfig,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "Content-Security-Policy": config.cspHeader,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    ...extra,
  }
}

export function serveStaticWebRequest(
  c: Context,
  config: NormalizedStaticWebConfig,
): Response {
  const method = c.req.method.toUpperCase()
  if (method !== "GET" && method !== "HEAD") {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      error: {
        code: "INVALID_ARGUMENT",
        message: "Static web routes support GET and HEAD only.",
        retryable: false,
      },
    })
    return new Response(JSON.stringify(body), {
      status: 405,
      headers: buildStaticSecurityHeaders(config, {
        "Content-Type": "application/json; charset=utf-8",
        Allow: "GET, HEAD",
      }),
    })
  }

  if (!isValidLoopbackHostHeader(c.req.header("host"), c.req.url)) {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      error: {
        code: "PERMISSION_DENIED",
        message: "Rejected web request with non-loopback Host header.",
        retryable: false,
      },
    })
    return new Response(JSON.stringify(body), {
      status: 403,
      headers: buildStaticSecurityHeaders(config, {
        "Content-Type": "application/json; charset=utf-8",
      }),
    })
  }

  const rawRequestUrl =
    (c.req.raw as Request & { url: string }).url ?? c.req.url
  const lookup = resolveStaticLookup(config, rawRequestUrl, c.req.path)

  if (lookup.kind === "forbidden") {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      error: {
        code: "PERMISSION_DENIED",
        message: lookup.reason,
        retryable: false,
      },
    })
    return new Response(JSON.stringify(body), {
      status: 403,
      headers: buildStaticSecurityHeaders(config, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      }),
    })
  }

  if (lookup.kind === "not-found") {
    const body = ApiErrorResponseSchema.parse({
      ok: false,
      error: {
        code: "RESOURCE_NOT_FOUND",
        message: "Requested static web asset does not exist.",
        retryable: false,
      },
    })
    return new Response(JSON.stringify(body), {
      status: 404,
      headers: buildStaticSecurityHeaders(config, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      }),
    })
  }

  const targetPath =
    lookup.kind === "file" ? lookup.realPath : config.indexHtmlPath
  const targetSize =
    lookup.kind === "file" ? lookup.size : statSync(config.indexHtmlPath).size
  const isHashedAsset = lookup.kind === "file" && lookup.isHashedAsset
  const cacheControl = isHashedAsset
    ? "public, max-age=31536000, immutable"
    : "no-cache"

  const headers = buildStaticSecurityHeaders(config, {
    "Content-Type": contentTypeForPath(targetPath),
    "Content-Length": String(targetSize),
    "Cache-Control": cacheControl,
  })

  if (method === "HEAD") {
    return new Response(null, { status: 200, headers })
  }

  const nodeStream = createReadStream(targetPath)
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
  return new Response(webStream, { status: 200, headers })
}

/**
 * Registers runtime static web serving on a Core Hono app for all non-`/v1/*` routes.
 */
export function registerStaticWebRoutes(
  app: Hono,
  options: StaticWebServeOptions,
): NormalizedStaticWebConfig {
  const config = prepareStaticWebConfig(options)
  app.all("*", (c, next) => {
    if (c.req.path === "/v1" || c.req.path.startsWith("/v1/")) {
      return next()
    }
    return serveStaticWebRequest(c, config)
  })
  return config
}

export interface SameOriginWebProxyOptions {
  readonly upstreamBaseUrl: string
  readonly webDir: string
  readonly allowedEmbedOrigins?: readonly string[]
  readonly fetchImpl?: typeof globalThis.fetch
}

export function validateLoopbackUpstreamBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Same-origin web proxy requires a non-empty loopback upstreamBaseUrl.",
    )
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Malformed upstreamBaseUrl "${sanitizePublicMessage(trimmed, "invalid")}".`,
    )
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !isAllowedLoopbackOrigin(parsed.origin)
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Same-origin web proxy upstreamBaseUrl must be a clean loopback http(s) origin (127.0.0.1, localhost, or [::1]) with no path, query, hash, or credentials.",
    )
  }
  return parsed.origin
}

/**
 * Creates a same-origin Hono app that serves static Studio files from `webDir`
 * and transparently proxies `/v1/*` (JSON, binary Range 206, and SSE `/v1/events`)
 * to an already-running API-only Core service (plan §12.2).
 */
export function createSameOriginWebProxyApp(
  options: SameOriginWebProxyOptions,
): { app: Hono; config: NormalizedStaticWebConfig; upstreamBaseUrl: string } {
  const upstreamBase = validateLoopbackUpstreamBaseUrl(options.upstreamBaseUrl)
  const config = prepareStaticWebConfig({
    webDir: options.webDir,
    allowedEmbedOrigins: options.allowedEmbedOrigins,
  })
  const fetchFn = options.fetchImpl ?? globalThis.fetch

  const app = new Hono()

  app.all("/v1/*", async (c) => {
    if (!isValidLoopbackHostHeader(c.req.header("host"), c.req.url)) {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        error: {
          code: "PERMISSION_DENIED",
          message: "Rejected proxied request with non-loopback Host header.",
          retryable: false,
        },
      })
      return c.json(body, 403)
    }

    const incomingUrl = new URL(c.req.url)
    const targetUrl = `${upstreamBase}${incomingUrl.pathname}${incomingUrl.search}`
    const method = c.req.method.toUpperCase()

    const hostHeader = c.req.header("host")?.trim()
    const proxyOrigin = hostHeader
      ? `${incomingUrl.protocol}//${hostHeader}`
      : incomingUrl.origin

    const forwardHeaders = new Headers()
    c.req.raw.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) return
      if (lower === "host") return
      forwardHeaders.set(key, value)
    })

    // Translate verified browser same-origin GET/HEAD requests to explicit Origin: proxyOrigin
    // and strip sec-fetch-site / referer so upstream Core cannot confuse proxyOrigin with upstreamBaseUrl!
    const incomingSecFetchSite = forwardHeaders
      .get("sec-fetch-site")
      ?.trim()
      .toLowerCase()
    const incomingReferer = forwardHeaders.get("referer")?.trim()
    forwardHeaders.delete("sec-fetch-site")
    forwardHeaders.delete("referer")

    if (
      !forwardHeaders.has("origin") &&
      (method === "GET" || method === "HEAD") &&
      isAllowedLoopbackOrigin(proxyOrigin)
    ) {
      let refererMatchesProxy = false
      if (incomingReferer) {
        try {
          refererMatchesProxy = new URL(incomingReferer).origin === proxyOrigin
        } catch {
          refererMatchesProxy = false
        }
      }
      if (incomingSecFetchSite === "same-origin" || refererMatchesProxy) {
        forwardHeaders.set("origin", proxyOrigin)
      }
    }

    const hasBody = method !== "GET" && method !== "HEAD"
    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers: forwardHeaders,
      redirect: "manual",
      signal: c.req.raw.signal,
    }
    if (hasBody && c.req.raw.body) {
      init.body = c.req.raw.body
      init.duplex = "half"
    }

    try {
      const upstreamRes = await fetchFn(targetUrl, init)
      const resHeaders = new Headers()
      upstreamRes.headers.forEach((value, key) => {
        if (HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) return
        resHeaders.set(key, value)
      })
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: resHeaders,
      })
    } catch {
      const body = ApiErrorResponseSchema.parse({
        ok: false,
        error: {
          code: "SERVICE_UNREACHABLE",
          message: "Upstream Medical Spatial Core service is unreachable.",
          retryable: true,
        },
      })
      return c.json(body, 503)
    }
  })

  registerStaticWebRoutes(app, {
    webDir: config.canonicalWebDir,
    allowedEmbedOrigins: config.allowedEmbedOrigins,
  })

  return { app, config, upstreamBaseUrl: upstreamBase }
}

export interface RunningSameOriginWebProxy {
  readonly baseUrl: string
  readonly host: LoopbackHost
  readonly port: number
  readonly upstreamBaseUrl: string
  readonly allowedEmbedOrigins: readonly string[]
  readonly stop: () => Promise<void>
}

export async function startSameOriginWebProxyServer(params: {
  readonly host: LoopbackHost
  readonly port: number
  readonly upstreamBaseUrl: string
  readonly webDir: string
  readonly allowedEmbedOrigins?: readonly string[]
}): Promise<RunningSameOriginWebProxy> {
  const { app, config, upstreamBaseUrl } = createSameOriginWebProxyApp({
    upstreamBaseUrl: params.upstreamBaseUrl,
    webDir: params.webDir,
    allowedEmbedOrigins: params.allowedEmbedOrigins,
  })

  return new Promise((resolveStart, rejectStart) => {
    const server = serve(
      {
        fetch: app.fetch,
        hostname: params.host,
        port: params.port,
      },
      (info) => {
        resolveStart({
          baseUrl: formatLoopbackBaseUrl(params.host, info.port),
          host: params.host,
          port: info.port,
          upstreamBaseUrl,
          allowedEmbedOrigins: config.allowedEmbedOrigins,
          stop: () =>
            new Promise<void>((resolveClose) => {
              server.close(() => resolveClose())
              if (
                "closeAllConnections" in server &&
                typeof server.closeAllConnections === "function"
              ) {
                server.closeAllConnections()
              }
            }),
        })
      },
    )
    server.on("error", (err) => {
      rejectStart(err)
    })
  })
}
