import { createHash, randomBytes } from "node:crypto"
import {
  type ApiError,
  ApiErrorSchema,
  type AuthPrincipal,
  AuthPrincipalSchema,
  SCHEMA_VERSION,
  hasPrincipalPermission,
  isProjectAllowedForPrincipal,
  isWorkspaceAllowedForPrincipal,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"

const LOOPBACK_HOST_HEADER_RE =
  /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i

export class AuthError extends Error {
  readonly status: 401 | 403
  readonly code: "UNAUTHORIZED" | "PERMISSION_DENIED"
  readonly details?: Record<string, unknown>
  readonly suggestions?: string[]

  constructor(
    status: 401 | 403,
    code: "UNAUTHORIZED" | "PERMISSION_DENIED",
    message: string,
    options?: {
      details?: Record<string, unknown>
      suggestions?: string[]
    },
  ) {
    super(sanitizePublicMessage(message, `Authentication error (${code}).`))
    this.name = "AuthError"
    this.status = status
    this.code = code
    this.details = options?.details
    this.suggestions = options?.suggestions
  }

  toApiError(): ApiError {
    return ApiErrorSchema.parse({
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
      retryable: false,
      ...(this.suggestions && this.suggestions.length > 0
        ? { suggestions: this.suggestions }
        : {}),
    })
  }
}

export function isValidLoopbackHostHeader(
  hostHeader: string | undefined,
  requestUrl: string,
): boolean {
  const trimmed = hostHeader?.trim()
  if (trimmed) {
    const match = LOOPBACK_HOST_HEADER_RE.exec(trimmed)
    if (!match) return false
    if (match[1] !== undefined) {
      const port = Number(match[1])
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return false
      }
    }
    return true
  }

  // Fallback for in-process app.request("/v1/...") where Host header may be omitted
  try {
    const parsed = new URL(requestUrl)
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    )
  } catch {
    return false
  }
}

export function isAllowedLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false
    }
    if (parsed.origin !== origin) {
      return false
    }
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    )
  } catch {
    return false
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

function extractSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=")
    if (eqIndex <= 0) continue
    const key = part.slice(0, eqIndex).trim()
    if (key === "ms_session") {
      const val = part.slice(eqIndex + 1).trim()
      return val.length > 0 ? val : undefined
    }
  }
  return undefined
}

interface StoredCredential {
  principal: AuthPrincipal
  revoked: boolean
}

export interface IssueCredentialInput {
  principal: Omit<AuthPrincipal, "schemaVersion">
  token?: string
}

export interface IssuedCredential {
  token: string
  principal: AuthPrincipal
}

export interface RequestAuthHeaders {
  method?: string
  host?: string
  origin?: string
  referer?: string
  secFetchSite?: string
  authorization?: string
  sessionToken?: string
  cookie?: string
}

function extractSameOriginFromBrowserHeaders(
  headers: RequestAuthHeaders,
  requestUrl: string,
): string | null {
  // Defense-in-depth: only safe read methods (GET / HEAD) may omit the Origin header on same-origin
  // browser requests per the Fetch spec; state-changing methods (POST/PUT/DELETE) MUST carry Origin.
  const method = headers.method?.trim().toUpperCase()
  if (method && method !== "GET" && method !== "HEAD") {
    return null
  }

  const hostHeader = headers.host?.trim()
  let requestOrigin: string | null = null
  try {
    const parsed = new URL(requestUrl)
    const proto = parsed.protocol
    if (proto !== "http:" && proto !== "https:") return null
    requestOrigin = hostHeader ? `${proto}//${hostHeader}` : parsed.origin
  } catch {
    return null
  }
  if (!requestOrigin || !isAllowedLoopbackOrigin(requestOrigin)) {
    return null
  }

  // Case 1: Browser-controlled forbidden header Sec-Fetch-Site: same-origin
  if (headers.secFetchSite?.trim().toLowerCase() === "same-origin") {
    return requestOrigin
  }

  // Case 2: Same-origin Referer header matching the loopback request origin
  const referer = headers.referer?.trim()
  if (referer) {
    try {
      const refUrl = new URL(referer)
      if (refUrl.origin === requestOrigin) {
        return requestOrigin
      }
    } catch {
      return null
    }
  }

  return null
}

export class AuthManager {
  private readonly credentialsByHash = new Map<string, StoredCredential>()
  private readonly changeListeners = new Set<() => void>()
  private readonly nowMsFn: () => number

  constructor(options?: { nowMs?: () => number }) {
    this.nowMsFn = options?.nowMs ?? (() => Date.now())
  }

  subscribeAuthChanges(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  private notifyAuthChanges(): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener()
      } catch {
        // isolate subscriber errors
      }
    }
  }

  issueCredential(input: IssueCredentialInput): IssuedCredential {
    const principal = AuthPrincipalSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      ...input.principal,
    })

    if (
      principal.principalKind === "browser" &&
      (!principal.origin || !isAllowedLoopbackOrigin(principal.origin))
    ) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        "Browser session principal origin must be a valid loopback http(s) origin.",
      )
    }

    const token =
      input.token && input.token.trim().length >= 12
        ? input.token.trim()
        : `ms_${principal.principalKind}_${randomBytes(24).toString("base64url")}`

    const tokenHash = hashToken(token)
    this.credentialsByHash.set(tokenHash, {
      principal,
      revoked: false,
    })

    return { token, principal }
  }

  revokeToken(token: string): boolean {
    const entry = this.credentialsByHash.get(hashToken(token))
    if (!entry) return false
    entry.revoked = true
    this.notifyAuthChanges()
    return true
  }

  updatePrincipal(
    token: string,
    updater: (principal: AuthPrincipal) => AuthPrincipal,
  ): AuthPrincipal | null {
    const entry = this.credentialsByHash.get(hashToken(token))
    if (!entry) return null
    const updated = AuthPrincipalSchema.parse(updater(entry.principal))
    entry.principal = updated
    this.notifyAuthChanges()
    return updated
  }

  revokeActor(actorId: string): number {
    let count = 0
    for (const entry of this.credentialsByHash.values()) {
      if (entry.principal.actorId === actorId && !entry.revoked) {
        entry.revoked = true
        count += 1
      }
    }
    if (count > 0) {
      this.notifyAuthChanges()
    }
    return count
  }

  authenticateRequest(
    headers: RequestAuthHeaders,
    requestUrl: string,
  ): AuthPrincipal {
    if (!isValidLoopbackHostHeader(headers.host, requestUrl)) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        "Rejected request with non-loopback Host header.",
        {
          suggestions: [
            "Send requests directly to loopback host 127.0.0.1, localhost, or [::1].",
          ],
        },
      )
    }

    const authHeader = headers.authorization?.trim()
    const sessionHeader = headers.sessionToken?.trim()
    const sessionCookie = extractSessionCookie(headers.cookie)
    const originHeader = headers.origin?.trim()

    let presentedKind: "cli" | "browser" | null = null
    let rawToken: string | null = null

    if (authHeader) {
      const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader)
      if (!bearerMatch) {
        throw new AuthError(
          401,
          "UNAUTHORIZED",
          "Malformed Authorization header; expected Bearer token.",
          {
            suggestions: [
              "Supply a valid CLI credential via Authorization: Bearer <token> or a browser session via X-MS-Session.",
            ],
          },
        )
      }
      presentedKind = "cli"
      rawToken = bearerMatch[1]
    } else if (sessionHeader || sessionCookie) {
      presentedKind = "browser"
      rawToken = sessionHeader ?? sessionCookie ?? null
    }

    if (!presentedKind || !rawToken) {
      throw new AuthError(
        401,
        "UNAUTHORIZED",
        "Authentication required; loopback service URL alone does not grant workspace access.",
        {
          suggestions: [
            "Authenticate with a CLI Bearer token or an origin-bound browser session credential.",
          ],
        },
      )
    }

    const entry = this.credentialsByHash.get(hashToken(rawToken))
    if (!entry) {
      throw new AuthError(
        401,
        "UNAUTHORIZED",
        "Invalid or unknown authentication credential.",
      )
    }

    if (entry.revoked) {
      throw new AuthError(
        401,
        "UNAUTHORIZED",
        "Authentication credential has been revoked.",
        {
          suggestions: ["Re-authenticate with the host to obtain a new session or token."],
        },
      )
    }

    if (entry.principal.expiresAt) {
      const expiresMs = Date.parse(entry.principal.expiresAt)
      if (Number.isFinite(expiresMs) && this.nowMsFn() >= expiresMs) {
        throw new AuthError(
          401,
          "UNAUTHORIZED",
          "Authentication credential has expired.",
          {
            suggestions: ["Refresh or re-issue the host credential before retrying."],
          },
        )
      }
    }

    if (presentedKind === "cli") {
      if (entry.principal.principalKind !== "cli") {
        throw new AuthError(
          401,
          "UNAUTHORIZED",
          "Browser session credentials cannot be presented as CLI Bearer tokens.",
        )
      }
      // Block browser cross-origin requests attempting to replay a CLI bearer token
      if (originHeader) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          "CLI bearer credentials are not accepted from browser requests carrying an Origin header.",
          {
            suggestions: [
              "Use an origin-bound browser session credential for browser hosts.",
            ],
          },
        )
      }
    } else {
      if (entry.principal.principalKind !== "browser") {
        throw new AuthError(
          401,
          "UNAUTHORIZED",
          "CLI tokens cannot be presented as browser session credentials.",
        )
      }
      const effectiveBrowserOrigin =
        originHeader ?? extractSameOriginFromBrowserHeaders(headers, requestUrl)
      if (!effectiveBrowserOrigin || effectiveBrowserOrigin !== entry.principal.origin) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          "Browser session requires a matching Origin header bound to this session.",
          {
            details: {
              originPresent: Boolean(originHeader),
            },
            suggestions: [
              "Ensure the browser host sends requests from its authorized loopback origin.",
            ],
          },
        )
      }
    }

    return entry.principal
  }
}

export function isWorkspaceAllowed(
  principal: AuthPrincipal,
  workspaceId: string,
): boolean {
  return isWorkspaceAllowedForPrincipal(principal, workspaceId)
}

export function isProjectAllowed(
  principal: AuthPrincipal,
  workspaceId: string,
  projectId: string,
): boolean {
  return isProjectAllowedForPrincipal(principal, workspaceId, projectId)
}

export function hasPermission(
  principal: AuthPrincipal,
  permission: string,
): boolean {
  return hasPrincipalPermission(principal, permission)
}

export function assertWorkspacePermission(
  principal: AuthPrincipal,
  workspaceId: string,
  permission: string,
): void {
  if (!isWorkspaceAllowed(principal, workspaceId)) {
    throw new AuthError(
      403,
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" is not authorized for workspace "${workspaceId}".`,
      { details: { workspaceId } },
    )
  }
  if (!hasPermission(principal, permission)) {
    throw new AuthError(
      403,
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" lacks required permission "${permission}".`,
      { details: { workspaceId, requiredPermission: permission } },
    )
  }
}

export function assertProjectPermission(
  principal: AuthPrincipal,
  workspaceId: string,
  projectId: string,
  permission: string,
): void {
  assertWorkspacePermission(principal, workspaceId, permission)
  if (!isProjectAllowed(principal, workspaceId, projectId)) {
    throw new AuthError(
      403,
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" is not authorized for project "${projectId}" in workspace "${workspaceId}".`,
      { details: { workspaceId, projectId } },
    )
  }
}

export function assertGlobalPermission(
  principal: AuthPrincipal,
  permission: string,
): void {
  if (!hasPermission(principal, permission)) {
    throw new AuthError(
      403,
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" lacks required permission "${permission}".`,
      { details: { requiredPermission: permission } },
    )
  }
}
