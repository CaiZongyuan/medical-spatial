import { z } from "zod"
import { containsLocalFilesystemPath } from "./paths.js"
import { ArtifactRefSchema, RegularGridSchema, SCHEMA_VERSION } from "./spatial.js"
import { SafeIdSchema, StoreVerifyIssueSchema } from "./store.js"

export const SERVICE_PROTOCOL_VERSION = 1 as const
export const WORKSPACE_SCOPE_SENTINEL = "__workspace__" as const

export const SERVICE_PERMISSIONS = {
  WORKSPACE_READ: "workspace.read",
  WORKSPACE_WRITE: "workspace.write",
  WORKSPACE_ADMIN: "workspace.admin",
  PROJECT_READ: "project.read",
  PROJECT_WRITE: "project.write",
  ARTIFACT_READ: "artifact.read",
  ARTIFACT_WRITE: "artifact.write",
  ARTIFACT_EXPORT: "artifact.export",
  ASSET_READ: "asset.read",
  EVENTS_READ: "events.read",
  HOSTS_MANAGE: "hosts.manage",
  REVIEW_APPROVE: "review.approve",
  REVIEW_REJECT: "review.reject",
  COMMENT_READ: "comment.read",
  COMMENT_WRITE: "comment.write",
  COMMENT_DISPATCH: "comment.dispatch",
} as const

export type StandardServicePermission =
  (typeof SERVICE_PERMISSIONS)[keyof typeof SERVICE_PERMISSIONS]

const PERMISSION_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/
const FORBIDDEN_SECRET_KEY_RE =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|credential|cookie|session)/i

const HTTP_ORIGIN_RE =
  /^https?:\/\/(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/

function isNormalizedHttpOrigin(value: string): boolean {
  if (containsLocalFilesystemPath(value)) return false
  const match = HTTP_ORIGIN_RE.exec(value)
  if (!match) return false
  if (match[1] !== undefined) {
    const port = Number(match[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false
    }
  }
  return true
}

function hasForbiddenSecretKeyOrPath(value: unknown, path: string[] = []): string | null {
  if (typeof value === "string") {
    if (containsLocalFilesystemPath(value)) {
      return `Field "${path.join(".") || "root"}" must not contain local filesystem paths.`
    }
    return null
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const problem = hasForbiddenSecretKeyOrPath(value[i], [...path, String(i)])
      if (problem) return problem
    }
    return null
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEY_RE.test(key)) {
        return `Discovery record must not contain secret or token field "${key}".`
      }
      const problem = hasForbiddenSecretKeyOrPath(entry, [...path, key])
      if (problem) return problem
    }
  }
  return null
}

export const ServiceModeSchema = z.enum(["standalone", "host-managed"])
export type ServiceMode = z.infer<typeof ServiceModeSchema>

export const PrincipalKindSchema = z.enum(["cli", "browser"])
export type PrincipalKind = z.infer<typeof PrincipalKindSchema>

export const ActorTypeSchema = z.enum(["human", "agent", "service"])
export type ActorType = z.infer<typeof ActorTypeSchema>

export const LoopbackHostSchema = z.enum(["127.0.0.1", "localhost", "::1"])
export type LoopbackHost = z.infer<typeof LoopbackHostSchema>

export const ServicePermissionSchema = z
  .string()
  .min(2)
  .max(64)
  .refine((value) => PERMISSION_RE.test(value), {
    message: "Permission must be a lowercase dotted identifier (e.g. artifact.read).",
  })

export type ServicePermission = z.infer<typeof ServicePermissionSchema>

export const HttpOriginSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(isNormalizedHttpOrigin, {
    message: "Origin must be a normalized http(s) origin without path, query, or hash.",
  })

export type HttpOrigin = z.infer<typeof HttpOriginSchema>

export const ServiceDiscoveryRecordSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    protocolVersion: z.number().int().min(1),
    serviceId: SafeIdSchema,
    pid: z.number().int().min(1),
    host: LoopbackHostSchema,
    port: z.number().int().min(1).max(65535),
    workspaceId: SafeIdSchema,
    mode: ServiceModeSchema,
    startedAt: z.iso.datetime(),
    heartbeatAt: z.iso.datetime(),
  })
  .superRefine((value, ctx) => {
    const problem = hasForbiddenSecretKeyOrPath(value)
    if (problem) {
      ctx.addIssue({
        code: "custom",
        message: problem,
      })
    }
  })

export type ServiceDiscoveryRecord = z.infer<typeof ServiceDiscoveryRecordSchema>

export const AuthPrincipalSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    actorId: SafeIdSchema,
    actorType: ActorTypeSchema.optional(),
    principalKind: PrincipalKindSchema,
    allowedWorkspaces: z.array(SafeIdSchema),
    allowedProjects: z.array(SafeIdSchema),
    permissions: z.array(ServicePermissionSchema),
    allowedSegments: z.array(SafeIdSchema).optional(),
    commentGrantId: SafeIdSchema.optional(),
    origin: HttpOriginSchema.optional(),
    expiresAt: z.iso.datetime().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.principalKind === "browser" && !value.origin) {
      ctx.addIssue({
        code: "custom",
        path: ["origin"],
        message: "Browser session principal must declare an explicit allowed origin.",
      })
    }
  })

export type AuthPrincipal = z.infer<typeof AuthPrincipalSchema>

export const HostLeaseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  leaseId: SafeIdSchema,
  hostName: SafeIdSchema,
  actorId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  connectedAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
})

export type HostLease = z.infer<typeof HostLeaseSchema>

export const ServiceRecoverySummarySchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  status: z.enum(["ok", "failed"]),
  staleLockReclaimed: z.boolean(),
  previousOwnerPid: z.number().int().min(1).nullable(),
  previousServiceId: SafeIdSchema.nullable(),
  verifiedReceiptCount: z.number().int().nonnegative(),
  verifiedAssetCount: z.number().int().nonnegative(),
  missingAssetCount: z.number().int().nonnegative(),
  corruptAssetCount: z.number().int().nonnegative(),
  staleStagingCount: z.number().int().nonnegative(),
  orphanAssetCount: z.number().int().nonnegative(),
  verifiedAt: z.iso.datetime(),
  issues: z.array(StoreVerifyIssueSchema),
})

export type ServiceRecoverySummary = z.infer<typeof ServiceRecoverySummarySchema>

export const HostConnectRequestSchema = z.object({
  hostName: SafeIdSchema,
  workspaceId: SafeIdSchema,
})
export type HostConnectRequest = z.infer<typeof HostConnectRequestSchema>

export const HostDisconnectRequestSchema = z.object({
  leaseId: SafeIdSchema,
})
export type HostDisconnectRequest = z.infer<typeof HostDisconnectRequestSchema>

export const CreateProjectRequestSchema = z.object({
  projectId: SafeIdSchema.refine((value) => value !== WORKSPACE_SCOPE_SENTINEL, {
    message: `Project identifier "${WORKSPACE_SCOPE_SENTINEL}" is reserved.`,
  }).optional(),
  name: z.string().min(1).max(256),
})
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>

export const PutVolumeRequestSchema = z.object({
  artifactId: SafeIdSchema.optional(),
  name: z.string().min(1).max(256),
  idempotencyKey: z.string().min(1).max(256).optional(),
  grid: RegularGridSchema,
  dataBase64: z.string().min(1),
  mediaType: z.string().min(1).max(128).optional(),
  expectedSha256: z.string().min(1).max(128).optional(),
  expectedByteLength: z.number().int().nonnegative().optional(),
  parentRevision: z.number().int().min(1).nullable().optional(),
  expectedLatestRevision: z.number().int().nonnegative().optional(),
  sources: z.array(ArtifactRefSchema).optional(),
  rescaleSlope: z.number().finite().optional(),
  rescaleIntercept: z.number().finite().optional(),
  intensityUnit: z.string().min(1).max(64).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})
export type PutVolumeRequest = z.infer<typeof PutVolumeRequestSchema>

export function isWorkspaceAllowedForPrincipal(
  principal: AuthPrincipal,
  workspaceId: string,
): boolean {
  return principal.allowedWorkspaces.includes(workspaceId)
}

export function isProjectAllowedForPrincipal(
  principal: AuthPrincipal,
  workspaceId: string,
  projectId: string,
): boolean {
  if (!isWorkspaceAllowedForPrincipal(principal, workspaceId)) {
    return false
  }
  return (
    principal.allowedProjects.includes("*") ||
    principal.allowedProjects.includes(`${workspaceId}:*`) ||
    principal.allowedProjects.includes(`${workspaceId}:${projectId}`) ||
    principal.allowedProjects.includes(projectId)
  )
}

export function hasPrincipalPermission(
  principal: AuthPrincipal,
  permission: string,
): boolean {
  return principal.permissions.includes(permission)
}

export function isHumanPrincipal(principal: AuthPrincipal): boolean {
  return principal.actorType === "human"
}

/**
 * Resolves the authorized project scope for a principal inside a specific workspace.
 * Returns `"all"` only when the principal explicitly holds `"*"` or `"<workspaceId>:*"`.
 * Otherwise returns the deduplicated list of project IDs authorized in `workspaceId`
 * (ignoring entries explicitly qualified for other workspaces).
 */
export function resolveAuthorizedProjectIds(
  principal: AuthPrincipal,
  workspaceId: string,
): string[] | "all" {
  if (!isWorkspaceAllowedForPrincipal(principal, workspaceId)) {
    return []
  }
  if (
    principal.allowedProjects.includes("*") ||
    principal.allowedProjects.includes(`${workspaceId}:*`)
  ) {
    return "all"
  }
  const prefix = `${workspaceId}:`
  const allowed = new Set<string>()
  for (const entry of principal.allowedProjects) {
    if (entry.startsWith(prefix)) {
      const bare = entry.slice(prefix.length)
      if (bare.length > 0) allowed.add(bare)
    } else if (!entry.includes(":")) {
      allowed.add(entry)
    }
  }
  return [...allowed].sort()
}
