import { randomUUID } from "node:crypto"
import {
  type AssetRef,
  type AuthPrincipal,
  type CommentGrantRecord,
  type HostLease,
  HostLeaseSchema,
  type LoopbackHost,
  ResearchRunManifestPayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SERVICE_PROTOCOL_VERSION,
  type ServiceDiscoveryRecord,
  type ServiceMode,
  type ServiceRecoverySummary,
  resolveAuthorizedProjectIds,
} from "@medical-spatial/contracts"
import {
  CoreStoreError,
  type WorkspaceLockHandle,
  WorkspaceStore,
  acquireOrDiscoverWorkspaceLock,
  assertRevisionSegmentsAuthorizedForPrincipal,
  assertSegmentsAllowedForPrincipal,
  canonicalizeWorkspaceDir,
  resolveEffectivePrincipalForGrant,
} from "@medical-spatial/core"
import {
  AuthError,
  assertWorkspacePermission,
  hasPermission,
  isProjectAllowed,
  isWorkspaceAllowed,
} from "./auth.js"

const DEFAULT_CACHE_MAX_ENTRIES = 64
const DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000

export interface MountedWorkspace {
  readonly workspaceId: string
  readonly canonicalDir: string
  readonly canonicalKey: string
  readonly store: WorkspaceStore
  readonly lockHandle: WorkspaceLockHandle
  readonly recoverySummary: ServiceRecoverySummary
  discovery: ServiceDiscoveryRecord | null
}

interface CachedAssetEntry {
  asset: AssetRef
  bytes: Uint8Array
}

export interface MountWorkspaceOptions {
  workspaceDir: string
  workspaceId?: string
  lockHandle?: WorkspaceLockHandle
  staleLockReclaimed?: boolean
  previousOwnerPid?: number | null
  previousServiceId?: string | null
  serviceId?: string
  mode?: ServiceMode
  host?: LoopbackHost
  protocolVersion?: number
}

export interface AuthorizedAssetReadResult {
  asset: AssetRef
  bytes: Uint8Array
  cacheStatus: "HIT" | "MISS"
}

export interface AuthorizedAssetRangeReadResult {
  asset: AssetRef
  bytes: Uint8Array
  start: number
  end: number
  totalByteLength: number
  cacheStatus: "HIT" | "MISS"
}

export interface DisconnectHostResult {
  disconnected: true
  leaseId: string
  remainingLeaseCount: number
  inFlightJobCount: number
  serviceContinuing: boolean
}

export class WorkspaceRegistry {
  readonly serviceId: string
  readonly mode: ServiceMode
  readonly protocolVersion: number

  private readonly workspacesById = new Map<string, MountedWorkspace>()
  private readonly workspaceIdByCanonicalKey = new Map<string, string>()
  private readonly assetCache = new Map<string, CachedAssetEntry>()
  private readonly hostLeases = new Map<string, HostLease>()
  private readonly heartbeatTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly maxCacheEntries: number
  private readonly maxCacheBytes: number
  private readonly heartbeatIntervalMs: number
  private readonly autoShutdownWhenIdle: boolean
  private readonly nowFn: () => string
  private readonly onIdleShutdown?: () => void
  private cachedTotalBytes = 0
  private inFlightJobCount = 0
  private closed = false

  constructor(options?: {
    serviceId?: string
    mode?: ServiceMode
    protocolVersion?: number
    maxCacheEntries?: number
    maxCacheBytes?: number
    heartbeatIntervalMs?: number
    autoShutdownWhenIdle?: boolean
    now?: () => string
    onIdleShutdown?: () => void
  }) {
    this.serviceId =
      options?.serviceId ?? `svc-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    this.mode = options?.mode ?? "host-managed"
    this.protocolVersion = options?.protocolVersion ?? SERVICE_PROTOCOL_VERSION
    this.maxCacheEntries = options?.maxCacheEntries ?? DEFAULT_CACHE_MAX_ENTRIES
    this.maxCacheBytes = options?.maxCacheBytes ?? DEFAULT_CACHE_MAX_BYTES
    this.heartbeatIntervalMs =
      options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.autoShutdownWhenIdle = options?.autoShutdownWhenIdle ?? false
    this.nowFn = options?.now ?? (() => new Date().toISOString())
    this.onIdleShutdown = options?.onIdleShutdown
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "WorkspaceRegistry has been closed.",
      )
    }
  }

  async mountWorkspace(options: MountWorkspaceOptions): Promise<MountedWorkspace> {
    this.assertOpen()

    const { canonicalDir, canonicalKey } = canonicalizeWorkspaceDir(
      options.workspaceDir,
      { createIfMissing: true },
    )

    const existingId = this.workspaceIdByCanonicalKey.get(canonicalKey)
    if (existingId) {
      const existing = this.workspacesById.get(existingId)
      if (existing) {
        return existing
      }
    }

    let lockHandle = options.lockHandle
    let staleLockReclaimed = options.staleLockReclaimed ?? false
    let previousOwnerPid = options.previousOwnerPid ?? null
    let previousServiceId = options.previousServiceId ?? null

    if (!lockHandle) {
      const acquired = await acquireOrDiscoverWorkspaceLock({
        workspaceDir: canonicalDir,
        serviceId: options.serviceId ?? this.serviceId,
        mode: options.mode ?? this.mode,
        host: options.host ?? "127.0.0.1",
        protocolVersion: options.protocolVersion ?? this.protocolVersion,
        expectedProtocolVersion: options.protocolVersion ?? this.protocolVersion,
      })
      if (acquired.status !== "acquired") {
        throw new CoreStoreError(
          "SERVICE_LOCK_CONFLICT",
          `Workspace is already hosted by running Core service ${acquired.discovery.serviceId} on ${acquired.discovery.host}:${acquired.discovery.port}.`,
          {
            details: {
              serviceId: acquired.discovery.serviceId,
              workspaceId: acquired.discovery.workspaceId,
              host: acquired.discovery.host,
              port: acquired.discovery.port,
            },
            suggestions: [
              "Connect to the existing Core service instead of mounting a duplicate writer.",
            ],
          },
        )
      }
      lockHandle = acquired.handle
      staleLockReclaimed = acquired.staleLockReclaimed
      previousOwnerPid = acquired.previousOwnerPid
      previousServiceId = acquired.previousServiceId
    }

    let store: WorkspaceStore | null = null
    try {
      store = WorkspaceStore.open({
        workspaceDir: canonicalDir,
        workspaceId: options.workspaceId,
        now: this.nowFn,
      })

      if (this.workspacesById.has(store.workspaceId)) {
        throw new CoreStoreError(
          "SERVICE_LOCK_CONFLICT",
          `Workspace ID "${store.workspaceId}" is already mounted in this Core service.`,
          { details: { workspaceId: store.workspaceId } },
        )
      }

      // Startup recovery verification BEFORE accepting any writes (AC-4)
      const recoverySummary = store.verifyStartupRecovery({
        staleLockReclaimed,
        previousOwnerPid,
        previousServiceId,
      })

      if (recoverySummary.status !== "ok") {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Workspace failed startup receipt and asset integrity verification; writes are blocked.",
          {
            retryable: false,
            details: {
              workspaceId: store.workspaceId,
              missingAssetCount: recoverySummary.missingAssetCount,
              corruptAssetCount: recoverySummary.corruptAssetCount,
              issueCount: recoverySummary.issues.length,
            },
            suggestions: [
              "Restore missing or corrupted immutable assets from a verified backup before reopening this workspace for writes.",
            ],
          },
        )
      }

      const mounted: MountedWorkspace = {
        workspaceId: store.workspaceId,
        canonicalDir,
        canonicalKey,
        store,
        lockHandle,
        recoverySummary,
        discovery: null,
      }

      this.workspacesById.set(mounted.workspaceId, mounted)
      this.workspaceIdByCanonicalKey.set(canonicalKey, mounted.workspaceId)

      const timer = setInterval(() => {
        if (!this.closed) {
          mounted.lockHandle.touchHeartbeat()
        }
      }, this.heartbeatIntervalMs)
      timer.unref()
      this.heartbeatTimers.set(mounted.workspaceId, timer)

      return mounted
    } catch (err) {
      try {
        store?.close()
      } catch {
        // ignore close failure
      }
      try {
        lockHandle.release()
      } catch {
        // ignore release failure
      }
      throw err
    }
  }

  publishDiscoveries(endpoint: {
    host: LoopbackHost
    port: number
    startedAt?: string
  }): ServiceDiscoveryRecord[] {
    this.assertOpen()
    const now = this.nowFn()
    const startedAt = endpoint.startedAt ?? now
    const published: ServiceDiscoveryRecord[] = []

    for (const mounted of this.workspacesById.values()) {
      const record = mounted.lockHandle.publishDiscovery({
        schemaVersion: SCHEMA_VERSION,
        protocolVersion: this.protocolVersion,
        serviceId: this.serviceId,
        pid: process.pid,
        host: endpoint.host,
        port: endpoint.port,
        workspaceId: mounted.workspaceId,
        mode: this.mode,
        startedAt,
        heartbeatAt: now,
      })
      mounted.discovery = record
      published.push(record)
    }

    return published
  }

  listWorkspaceIds(): string[] {
    return [...this.workspacesById.keys()].sort()
  }

  listActiveWorkspaceScope(): {
    readonly workspaceIds: ReadonlySet<string>
    readonly canonicalDirs: ReadonlySet<string>
  } {
    return {
      workspaceIds: new Set(this.workspacesById.keys()),
      canonicalDirs: new Set(this.workspaceIdByCanonicalKey.keys()),
    }
  }

  getMountedWorkspace(workspaceId: string): MountedWorkspace {
    this.assertOpen()
    const mounted = this.workspacesById.get(workspaceId)
    if (!mounted) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Workspace "${workspaceId}" is not hosted by this Core service.`,
        { details: { workspaceId } },
      )
    }
    return mounted
  }

  private authorizeAssetAccess(
    principal: AuthPrincipal,
    workspaceId: string,
    assetId: string,
    requestedProjectId?: string,
  ): MountedWorkspace {
    this.assertOpen()

    // 1. Verify workspace & asset.read permission BEFORE touching store or cache
    assertWorkspacePermission(
      principal,
      workspaceId,
      SERVICE_PERMISSIONS.ASSET_READ,
    )

    const mounted = this.getMountedWorkspace(workspaceId)
    const exportScope = mounted.store.getExportAssetScope(assetId)
    if (exportScope?.isWorkspaceBackup) {
      if (
        typeof principal.commentGrantId === "string" &&
        principal.commentGrantId.trim().length > 0
      ) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Comment-grant-scoped principal "${principal.actorId}" is not authorized to download workspace backup asset "${assetId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "COMMENT_GRANT_WORKSPACE_BACKUP_FORBIDDEN",
            },
          },
        )
      }
      if (Array.isArray(principal.allowedSegments)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Segment-restricted principal "${principal.actorId}" is not authorized to download workspace backup asset "${assetId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "SEGMENT_RESTRICTED_PRINCIPAL_FORBIDDEN",
            },
          },
        )
      }
      if (!hasPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" lacks required permission "${SERVICE_PERMISSIONS.WORKSPACE_ADMIN}" to download workspace backup asset "${assetId}".`,
          {
            details: {
              workspaceId,
              assetId,
              requiredPermission: SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
            },
          },
        )
      }
      if (resolveAuthorizedProjectIds(principal, workspaceId) !== "all") {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" requires full-workspace scope to download workspace backup asset "${assetId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "FULL_WORKSPACE_SCOPE_REQUIRED",
            },
          },
        )
      }
      return mounted
    }

    if (exportScope && !hasPermission(principal, SERVICE_PERMISSIONS.ARTIFACT_EXPORT)) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" lacks required permission "${SERVICE_PERMISSIONS.ARTIFACT_EXPORT}" to download export asset "${assetId}".`,
        {
          details: {
            workspaceId,
            assetId,
            requiredPermission: SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
          },
        },
      )
    }

    const ownerProjectIds = mounted.store.getAssetProjectIds(assetId)

    // 2. Verify project-level ownership & scope BEFORE touching cache or segment metadata
    if (requestedProjectId) {
      if (!isProjectAllowed(principal, workspaceId, requestedProjectId)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for project "${requestedProjectId}" in workspace "${workspaceId}".`,
          { details: { workspaceId, projectId: requestedProjectId } },
        )
      }
      if (!ownerProjectIds.includes(requestedProjectId)) {
        if (ownerProjectIds.length > 0) {
          throw new AuthError(
            403,
            "PERMISSION_DENIED",
            `Asset "${assetId}" does not belong to authorized project "${requestedProjectId}".`,
            { details: { workspaceId, projectId: requestedProjectId, assetId } },
          )
        }
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Asset "${assetId}" does not exist in workspace "${workspaceId}".`,
          { details: { workspaceId, assetId } },
        )
      }
    } else if (ownerProjectIds.length > 0) {
      const hasAuthorizedOwnerProject = ownerProjectIds.some((pid) =>
        isProjectAllowed(principal, workspaceId, pid),
      )
      if (!hasAuthorizedOwnerProject) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for any project owning asset "${assetId}" in workspace "${workspaceId}".`,
          { details: { workspaceId, assetId } },
        )
      }
    } else {
      // Asset has no revision project bindings (missing or unreferenced)
      if (!hasPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Asset "${assetId}" is not accessible in workspace "${workspaceId}".`,
          { details: { workspaceId, assetId } },
        )
      }
    }

    // 3. Validate commentGrantId (fail closed on missing/revoked/inactive/cross-project grant)
    //    and compute effectivePrincipal via strict principal.allowedSegments ∩ grant.allowedSegments intersection.
    let boundGrant: CommentGrantRecord | null = null
    const principalGrantId =
      typeof principal.commentGrantId === "string" &&
      principal.commentGrantId.trim().length > 0
        ? principal.commentGrantId.trim()
        : null
    if (principalGrantId) {
      const grant = mounted.store.getCommentGrant(principalGrantId)
      if (!grant || grant.status !== "active") {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Comment grant "${principalGrantId}" is inactive or revoked and cannot authorize asset "${assetId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "COMMENT_GRANT_INACTIVE",
              grantId: principalGrantId,
            },
          },
        )
      }
      if (
        (requestedProjectId && grant.projectId !== requestedProjectId) ||
        (ownerProjectIds.length > 0 && !ownerProjectIds.includes(grant.projectId))
      ) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Comment grant "${principalGrantId}" does not belong to the project owning asset "${assetId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "CROSS_PROJECT_GRANT",
              grantId: principalGrantId,
            },
          },
        )
      }
      boundGrant = grant
    }

    const effectivePrincipal = resolveEffectivePrincipalForGrant({
      principal,
      grant: boundGrant,
      actionVerb: "download asset",
    })

    // 4. Enforce project-bundle & segment-level restrictions for export assets using effectivePrincipal
    if (exportScope?.isProjectBundle) {
      if (boundGrant || principalGrantId) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Comment-grant-scoped principal "${principal.actorId}" is not authorized to download portable project bundle asset "${assetId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "COMMENT_GRANT_PROJECT_EXPORT_FORBIDDEN",
            },
          },
        )
      }
      if (Array.isArray(principal.allowedSegments)) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Segment-restricted principal "${principal.actorId}" is not authorized to download portable project bundle asset "${assetId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "SEGMENT_RESTRICTED_PRINCIPAL_FORBIDDEN",
            },
          },
        )
      }
    }
    if (exportScope && exportScope.segmentIds.length > 0) {
      assertSegmentsAllowedForPrincipal(
        effectivePrincipal,
        exportScope.segmentIds,
        "download export asset",
      )
    }

    // 4b. Enforce standalone derived observation asset scope (segmentIds + commentGrantId + runId)
    //     strictly BEFORE touching cache or disk bytes!
    const obsScope = mounted.store.getDerivedObservationAssetScope(assetId)
    if (obsScope) {
      if (obsScope.segmentIds.length > 0) {
        assertSegmentsAllowedForPrincipal(
          effectivePrincipal,
          obsScope.segmentIds,
          "download observation asset",
        )
      }
      if (boundGrant) {
        if (
          obsScope.commentGrantId !== null &&
          obsScope.commentGrantId !== boundGrant.grantId
        ) {
          throw new AuthError(
            403,
            "PERMISSION_DENIED",
            `Principal bound to comment grant "${boundGrant.grantId}" is not authorized to download observation asset "${assetId}".`,
            {
              details: {
                workspaceId,
                assetId,
                reason: "COMMENT_GRANT_MISMATCH",
                grantId: boundGrant.grantId,
                assetCommentGrantId: obsScope.commentGrantId,
              },
            },
          )
        }
        if (obsScope.runId !== null) {
          const run = mounted.store.getResearchRun(obsScope.runId)
          if (run && run.commentGrantId !== boundGrant.grantId) {
            throw new AuthError(
              403,
              "PERMISSION_DENIED",
              `Principal bound to comment grant "${boundGrant.grantId}" is not authorized to download observation asset "${assetId}" from run "${obsScope.runId}".`,
              {
                details: {
                  workspaceId,
                  assetId,
                  reason: "COMMENT_GRANT_MISMATCH",
                  grantId: boundGrant.grantId,
                  runId: obsScope.runId,
                },
              },
            )
          }
        }
      }
    }

    // 5. Enforce fail-closed grant & segment scope on revisions, retention pins, and run observation bindings
    const bindings = mounted.store.getAssetAuthorizationBindings(assetId)

    const checkResearchRunManifestAssetScope = (
      manifestRev: (typeof bindings.revisions)[number]["revision"],
      role?: string,
    ): void => {
      const parsed = ResearchRunManifestPayloadSchema.safeParse(
        manifestRev.payload,
      )
      if (!parsed.success) {
        assertRevisionSegmentsAuthorizedForPrincipal({
          principal: effectivePrincipal,
          store: mounted.store,
          rev: manifestRev,
          actionVerb: "download archived asset for",
        })
        return
      }
      const manifest = parsed.data
      if (boundGrant && manifest.commentGrantId !== boundGrant.grantId) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal bound to comment grant "${boundGrant.grantId}" is not authorized to download asset "${assetId}" from research run "${manifest.runId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "COMMENT_GRANT_MISMATCH",
              grantId: boundGrant.grantId,
              runId: manifest.runId,
            },
          },
        )
      }

      if (role === "manifest") {
        assertRevisionSegmentsAuthorizedForPrincipal({
          principal: effectivePrincipal,
          store: mounted.store,
          rev: manifestRev,
          actionVerb: "download archived manifest for",
        })
        return
      }

      const matchingObs = manifest.observationEvidence.filter(
        (ev) =>
          ev.pinnedAsset?.assetId === assetId ||
          ev.pinnedAsset?.sourceAssetId === assetId,
      )
      if (matchingObs.length > 0) {
        for (const ev of matchingObs) {
          if (ev.segmentIds.length > 0) {
            assertSegmentsAllowedForPrincipal(
              effectivePrincipal,
              ev.segmentIds,
              "download archived observation asset for",
            )
          }
        }
        return
      }

      const matchingOutputs = manifest.outputArtifacts.filter((out) =>
        out.pinnedAssetIds.includes(assetId),
      )
      if (matchingOutputs.length > 0) {
        for (const out of matchingOutputs) {
          if (out.segmentIds.length > 0) {
            assertSegmentsAllowedForPrincipal(
              effectivePrincipal,
              out.segmentIds,
              "download archived output asset for",
            )
          }
          const outRev = mounted.store.getRevision(out.artifact)
          if (outRev && outRev.kind !== "research-run") {
            assertRevisionSegmentsAuthorizedForPrincipal({
              principal: effectivePrincipal,
              store: mounted.store,
              rev: outRev,
              actionVerb: "download archived output asset for",
            })
          }
        }
        return
      }

      // Fallback fail-closed check on entire manifest revision
      assertRevisionSegmentsAuthorizedForPrincipal({
        principal: effectivePrincipal,
        store: mounted.store,
        rev: manifestRev,
        actionVerb: "download archived asset for",
      })
    }

    for (const pin of bindings.retentionPins) {
      const manifestRev = mounted.store.getRevision(pin.manifestRef)
      if (manifestRev && manifestRev.kind === "research-run") {
        checkResearchRunManifestAssetScope(manifestRev)
      } else if (boundGrant && pin.runId) {
        const run = mounted.store.getResearchRun(pin.runId)
        if (run && run.commentGrantId !== boundGrant.grantId) {
          throw new AuthError(
            403,
            "PERMISSION_DENIED",
            `Principal bound to comment grant "${boundGrant.grantId}" is not authorized to download retention-pinned asset "${assetId}".`,
            {
              details: {
                workspaceId,
                assetId,
                reason: "COMMENT_GRANT_MISMATCH",
                grantId: boundGrant.grantId,
                runId: pin.runId,
              },
            },
          )
        }
      }
    }

    for (const bound of bindings.revisions) {
      if (bound.revision.kind === "research-run") {
        checkResearchRunManifestAssetScope(bound.revision, bound.role)
      } else {
        assertRevisionSegmentsAuthorizedForPrincipal({
          principal: effectivePrincipal,
          store: mounted.store,
          rev: bound.revision,
          actionVerb: "download asset for",
        })
      }
    }

    for (const obsEvt of bindings.runObservationEvents) {
      if (boundGrant && obsEvt.commentGrantId !== boundGrant.grantId) {
        throw new AuthError(
          403,
          "PERMISSION_DENIED",
          `Principal bound to comment grant "${boundGrant.grantId}" is not authorized to download observation asset "${assetId}" from run "${obsEvt.runId}".`,
          {
            details: {
              workspaceId,
              assetId,
              reason: "COMMENT_GRANT_MISMATCH",
              grantId: boundGrant.grantId,
              runId: obsEvt.runId,
            },
          },
        )
      }
      if (obsEvt.segmentIds.length > 0) {
        assertSegmentsAllowedForPrincipal(
          effectivePrincipal,
          obsEvt.segmentIds,
          "download observation asset for",
        )
      }
    }

    return mounted
  }

  getAuthorizedAssetMetadata(
    principal: AuthPrincipal,
    workspaceId: string,
    assetId: string,
    requestedProjectId?: string,
  ): { asset: AssetRef; cacheStatus: "HIT" | "MISS" } {
    const mounted = this.authorizeAssetAccess(
      principal,
      workspaceId,
      assetId,
      requestedProjectId,
    )
    const cacheKey = `${workspaceId}:${assetId}`
    const cached = this.assetCache.get(cacheKey)
    if (cached) {
      return { asset: cached.asset, cacheStatus: "HIT" }
    }
    const asset = mounted.store.getAssetMetadata(assetId)
    if (!asset) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Asset "${assetId}" does not exist in workspace "${workspaceId}".`,
        { details: { workspaceId, assetId } },
      )
    }
    return { asset, cacheStatus: "MISS" }
  }

  getAuthorizedAssetStreamInfo(
    principal: AuthPrincipal,
    workspaceId: string,
    assetId: string,
    requestedProjectId?: string,
  ): {
    readonly asset: AssetRef
    readonly diskPath: string
    readonly streamRecommended: boolean
  } {
    const mounted = this.authorizeAssetAccess(
      principal,
      workspaceId,
      assetId,
      requestedProjectId,
    )
    const located = mounted.store.getAssetDiskPath(assetId)
    if (!located) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Asset "${assetId}" does not exist in workspace "${workspaceId}".`,
        { details: { workspaceId, assetId } },
      )
    }
    return {
      asset: located.asset,
      diskPath: located.diskPath,
      streamRecommended: located.asset.byteLength > this.maxCacheBytes,
    }
  }

  /**
   * Reads a single authorized byte range directly from cache (if hot) or via
   * positional file I/O (openSync + readSync) so reading one axial slice of a
   * large CT volume never buffers the entire volume in memory.
   */
  readAuthorizedAssetRange(
    principal: AuthPrincipal,
    workspaceId: string,
    assetId: string,
    start: number,
    end: number,
    requestedProjectId?: string,
  ): AuthorizedAssetRangeReadResult {
    const mounted = this.authorizeAssetAccess(
      principal,
      workspaceId,
      assetId,
      requestedProjectId,
    )

    const cacheKey = `${workspaceId}:${assetId}`
    const cached = this.assetCache.get(cacheKey)
    if (cached) {
      this.assetCache.delete(cacheKey)
      this.assetCache.set(cacheKey, cached)
      const slice = cached.bytes.slice(start, end + 1)
      return {
        asset: cached.asset,
        bytes: slice,
        start,
        end,
        totalByteLength: cached.bytes.byteLength,
        cacheStatus: "HIT",
      }
    }

    const loaded = mounted.store.readAssetRange(assetId, start, end)
    return {
      asset: loaded.asset,
      bytes: loaded.bytes,
      start: loaded.start,
      end: loaded.end,
      totalByteLength: loaded.totalByteLength,
      cacheStatus: "MISS",
    }
  }

  /**
   * Reads immutable asset bytes backed by a bounded in-memory read cache.
   *
   * Security invariant (ADR-0004 / MS-09 AC-3):
   * Workspace, project, and permission authorization MUST be re-verified on EVERY
   * request BEFORE consulting the read cache so a hot cache entry can NEVER leak
   * across workspaces or projects.
   */
  readAuthorizedAsset(
    principal: AuthPrincipal,
    workspaceId: string,
    assetId: string,
    requestedProjectId?: string,
  ): AuthorizedAssetReadResult {
    const mounted = this.authorizeAssetAccess(
      principal,
      workspaceId,
      assetId,
      requestedProjectId,
    )

    // 3. Only AFTER full workspace + project + permission authorization passes, check cache!
    const cacheKey = `${workspaceId}:${assetId}`
    const cached = this.assetCache.get(cacheKey)
    if (cached) {
      // Refresh LRU position
      this.assetCache.delete(cacheKey)
      this.assetCache.set(cacheKey, cached)
      return {
        asset: cached.asset,
        bytes: cached.bytes,
        cacheStatus: "HIT",
      }
    }

    const loaded = mounted.store.readAsset(assetId)
    this.putCacheEntry(cacheKey, loaded)
    return {
      asset: loaded.asset,
      bytes: loaded.bytes,
      cacheStatus: "MISS",
    }
  }

  private putCacheEntry(key: string, entry: CachedAssetEntry): void {
    const byteLength = entry.bytes.byteLength
    if (byteLength > this.maxCacheBytes) {
      return
    }
    const existing = this.assetCache.get(key)
    if (existing) {
      this.cachedTotalBytes -= existing.bytes.byteLength
      this.assetCache.delete(key)
    }
    while (
      this.assetCache.size >= this.maxCacheEntries ||
      this.cachedTotalBytes + byteLength > this.maxCacheBytes
    ) {
      const oldestKey = this.assetCache.keys().next().value
      if (!oldestKey) break
      const oldest = this.assetCache.get(oldestKey)
      this.assetCache.delete(oldestKey)
      if (oldest) {
        this.cachedTotalBytes -= oldest.bytes.byteLength
      }
    }
    this.assetCache.set(key, entry)
    this.cachedTotalBytes += byteLength
  }

  connectHost(input: {
    principal: AuthPrincipal
    hostName: string
    workspaceId: string
  }): HostLease {
    this.assertOpen()

    if (!isWorkspaceAllowed(input.principal, input.workspaceId)) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${input.principal.actorId}" is not authorized to connect host to workspace "${input.workspaceId}".`,
        { details: { workspaceId: input.workspaceId } },
      )
    }
    const canConnect =
      hasPermission(input.principal, SERVICE_PERMISSIONS.HOSTS_MANAGE) ||
      hasPermission(input.principal, SERVICE_PERMISSIONS.WORKSPACE_READ)
    if (!canConnect) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${input.principal.actorId}" lacks hosts.manage or workspace.read permission.`,
      )
    }

    // Confirm workspace is actually hosted by this service
    this.getMountedWorkspace(input.workspaceId)

    const now = this.nowFn()
    const lease = HostLeaseSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      leaseId: `lease-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      hostName: input.hostName,
      actorId: input.principal.actorId,
      workspaceId: input.workspaceId,
      connectedAt: now,
      lastSeenAt: now,
    })

    this.hostLeases.set(lease.leaseId, lease)
    return lease
  }

  disconnectHost(input: {
    principal: AuthPrincipal
    leaseId: string
  }): DisconnectHostResult {
    this.assertOpen()
    const existing = this.hostLeases.get(input.leaseId)
    if (!existing) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Host lease "${input.leaseId}" does not exist.`,
        { details: { leaseId: input.leaseId } },
      )
    }

    if (!isWorkspaceAllowed(input.principal, existing.workspaceId)) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${input.principal.actorId}" is not authorized for workspace "${existing.workspaceId}".`,
        { details: { workspaceId: existing.workspaceId, leaseId: input.leaseId } },
      )
    }

    const isAdmin = hasPermission(
      input.principal,
      SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
    )
    if (existing.actorId !== input.principal.actorId && !isAdmin) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${input.principal.actorId}" cannot disconnect lease "${input.leaseId}" owned by another host.`,
        { details: { leaseId: input.leaseId } },
      )
    }

    this.hostLeases.delete(input.leaseId)
    const remainingLeaseCount = this.hostLeases.size
    const shouldShutdown =
      this.mode === "host-managed" &&
      this.autoShutdownWhenIdle &&
      remainingLeaseCount === 0 &&
      this.inFlightJobCount === 0

    if (shouldShutdown && this.onIdleShutdown) {
      setTimeout(() => {
        if (
          !this.closed &&
          this.hostLeases.size === 0 &&
          this.inFlightJobCount === 0
        ) {
          this.onIdleShutdown?.()
        }
      }, 15)
    }

    return {
      disconnected: true,
      leaseId: input.leaseId,
      remainingLeaseCount,
      inFlightJobCount: this.inFlightJobCount,
      serviceContinuing: !shouldShutdown,
    }
  }

  listHostLeases(principal: AuthPrincipal): HostLease[] {
    this.assertOpen()
    const canListHosts =
      hasPermission(principal, SERVICE_PERMISSIONS.HOSTS_MANAGE) ||
      hasPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_READ) ||
      hasPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN)
    if (!canListHosts) {
      throw new AuthError(
        403,
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" lacks hosts.manage, workspace.read, or workspace.admin permission.`,
      )
    }
    const results: HostLease[] = []
    for (const lease of this.hostLeases.values()) {
      if (isWorkspaceAllowed(principal, lease.workspaceId)) {
        results.push(lease)
      }
    }
    return results.sort((a, b) => a.connectedAt.localeCompare(b.connectedAt))
  }

  getActiveLeaseCount(): number {
    return this.hostLeases.size
  }

  setInFlightJobCount(count: number): void {
    this.inFlightJobCount = Math.max(0, Math.trunc(count))
  }

  getInFlightJobCount(): number {
    return this.inFlightJobCount
  }

  close(): void {
    if (this.closed) return
    this.closed = true

    for (const timer of this.heartbeatTimers.values()) {
      clearInterval(timer)
    }
    this.heartbeatTimers.clear()

    for (const mounted of this.workspacesById.values()) {
      try {
        mounted.store.close()
      } catch {
        // best-effort close
      }
      try {
        mounted.lockHandle.release()
      } catch {
        // best-effort release
      }
    }
    this.workspacesById.clear()
    this.workspaceIdByCanonicalKey.clear()
    this.assetCache.clear()
    this.cachedTotalBytes = 0
    this.hostLeases.clear()
  }
}
