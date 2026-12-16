import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  type AuthPrincipal,
  DEFAULT_EXCLUDED_UI_CHROME,
  DEFAULT_VIEW_SESSION_TIMEOUT_MS,
  DEFAULT_VIEW_SHARE_TTL_MS,
  type FollowUnbindReason,
  type LiveViewSessionRecord,
  LiveViewSessionRecordSchema,
  type LiveViewportSnapshot,
  LiveViewportSnapshotSchema,
  SCHEMA_VERSION,
  SafeIdSchema,
  type ViewShareGrant,
  ViewShareGrantSchema,
  type ViewShareMode,
  type ViewerSnapshotInput,
  type ViewerSnapshotOutput,
  ViewerSnapshotOutputSchema,
} from "@medical-spatial/contracts"
import { sha256Bytes } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import { assertSegmentsAllowedForPrincipal } from "./segment-scope.js"
import type { WorkspaceStore } from "./store.js"

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_SNAPSHOT_PNG_BYTES = 16 * 1024 * 1024 // 16 MiB

// Minimal valid 1x1 dark-neutral RGBA PNG used only when a programmatic caller omits imagePngBase64.
const FALLBACK_1X1_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
)

interface StoredGrantEntry {
  grant: ViewShareGrant
  /** Frozen snapshot for share_once, or initial/latest snapshot for follow_bound. */
  frozenSnapshot: LiveViewportSnapshot
  frozenPngBytes: Buffer
  frozenPngSha256: string
}

interface StoredSessionEntry {
  sessionId: string
  workspaceId: string
  projectId: string
  studyId: string
  actorId: string
  connected: boolean
  viewportIds: string[]
  activeViewportId: string
  registeredAtMs: number
  lastHeartbeatAtMs: number
  disconnectedAtMs: number | null
  latestViewportRevisionByViewport: Map<string, number>
  latestSnapshotByViewport: Map<
    string,
    { snapshot: LiveViewportSnapshot; pngBytes: Buffer; pngSha256: string }
  >
  grants: Map<string, StoredGrantEntry>
  grantOrder: string[]
}

export interface LiveViewSessionRegistryOptions {
  readonly nowMs?: () => number
  readonly defaultShareTtlMs?: number
  readonly sessionTimeoutMs?: number
}

function decodeAndValidatePng(snapshot: LiveViewportSnapshot): {
  bytes: Buffer
  sha256: string
} {
  if (!snapshot.imagePngBase64) {
    const sha256 = sha256Bytes(FALLBACK_1X1_PNG_BYTES)
    if (snapshot.imageSha256 && snapshot.imageSha256 !== sha256) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Viewport snapshot imageSha256 does not match image bytes.",
        { details: { reason: "SNAPSHOT_SHA256_MISMATCH" } },
      )
    }
    return { bytes: FALLBACK_1X1_PNG_BYTES, sha256 }
  }

  const rawBase64 = snapshot.imagePngBase64.replace(
    /^data:image\/png;base64,/i,
    "",
  )
  const bytes = Buffer.from(rawBase64, "base64")
  if (bytes.byteLength < PNG_MAGIC.byteLength) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Viewport snapshot imagePngBase64 is not a valid PNG payload.",
      { details: { reason: "INVALID_SNAPSHOT_PNG" } },
    )
  }
  if (bytes.byteLength > MAX_SNAPSHOT_PNG_BYTES) {
    throw new CoreStoreError(
      "LIMIT_EXCEEDED",
      `Viewport snapshot PNG size (${bytes.byteLength} bytes) exceeds maximum limit (${MAX_SNAPSHOT_PNG_BYTES} bytes).`,
      {
        details: {
          reason: "SNAPSHOT_TOO_LARGE",
          byteLength: bytes.byteLength,
          maxBytes: MAX_SNAPSHOT_PNG_BYTES,
        },
      },
    )
  }
  if (!bytes.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Viewport snapshot imagePngBase64 must start with valid PNG magic bytes.",
      { details: { reason: "INVALID_SNAPSHOT_PNG_MAGIC" } },
    )
  }
  const sha256 = sha256Bytes(bytes)
  if (snapshot.imageSha256 && snapshot.imageSha256 !== sha256) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      "Viewport snapshot imageSha256 does not match decoded PNG bytes.",
      { details: { reason: "SNAPSHOT_SHA256_MISMATCH" } },
    )
  }
  return { bytes, sha256 }
}

/**
 * Ephemeral, in-memory session-scoped bridge managing live Studio / ViewerController
 * view-share grants (`share_once` and `follow_bound`) and serving `viewer.snapshot`.
 *
 * Architectural invariants (MS-43 / Plan §10.1 & §11.1):
 *   - Strictly ephemeral runtime state: ZERO SQLite tables or schema bump (stays on v10).
 *   - View sharing is completely separate from edit/write permissions (`allowEditWrite: false`).
 *   - `share_once` is pinned to one exact `viewportRevision` and consumed immediately on first
 *     `viewer.snapshot` delivery; any subsequent call fails with `403 VIEW_SHARE_EXPIRED_OR_CONSUMED`.
 *   - Model pixel egress (`forModelInference: true`) is independently checked via
 *     `modelPixelAccessAuthorized` and `allowedModelDestinations` -> `403 MODEL_PIXEL_ACCESS_DENIED`.
 *   - When no live UI session is connected (or after disconnect/timeout), `viewer.snapshot`
 *     returns `503 UI_SESSION_UNAVAILABLE`, leaving headless observations 100% unaffected.
 */
export class LiveViewSessionRegistry {
  private readonly sessions = new Map<string, StoredSessionEntry>()
  private readonly grantIndex = new Map<string, string>() // grantId -> sessionId
  private readonly nowMsFn: () => number
  private readonly defaultShareTtlMs: number
  private readonly sessionTimeoutMs: number

  constructor(options?: LiveViewSessionRegistryOptions) {
    this.nowMsFn = options?.nowMs ?? (() => Date.now())
    this.defaultShareTtlMs =
      options?.defaultShareTtlMs ?? DEFAULT_VIEW_SHARE_TTL_MS
    this.sessionTimeoutMs =
      options?.sessionTimeoutMs ?? DEFAULT_VIEW_SESSION_TIMEOUT_MS
  }

  private nowIso(): string {
    return new Date(this.nowMsFn()).toISOString()
  }

  private refreshSessionState(entry: StoredSessionEntry): void {
    const now = this.nowMsFn()
    if (
      entry.connected &&
      now - entry.lastHeartbeatAtMs > this.sessionTimeoutMs
    ) {
      entry.connected = false
      entry.disconnectedAtMs = now
      this.revokeAllActiveGrants(entry, now)
    }
    for (const stored of entry.grants.values()) {
      if (stored.grant.status === "active") {
        const expMs = Date.parse(stored.grant.expiresAt)
        if (Number.isFinite(expMs) && now >= expMs) {
          stored.grant = {
            ...stored.grant,
            status: "expired",
          }
        }
      }
    }
  }

  private revokeAllActiveGrants(entry: StoredSessionEntry, nowMs: number): void {
    const nowIso = new Date(nowMs).toISOString()
    for (const stored of entry.grants.values()) {
      if (stored.grant.status === "active") {
        stored.grant = {
          ...stored.grant,
          status: "revoked",
          revokedAt: nowIso,
        }
      }
    }
  }

  private toPublicRecord(entry: StoredSessionEntry): LiveViewSessionRecord {
    this.refreshSessionState(entry)
    const activeGrants: ViewShareGrant[] = []
    for (const gid of entry.grantOrder) {
      const stored = entry.grants.get(gid)
      if (stored && stored.grant.status === "active") {
        activeGrants.push({ ...stored.grant })
      }
    }
    const revMap: Record<string, number> = {}
    for (const [vp, rev] of entry.latestViewportRevisionByViewport.entries()) {
      revMap[vp] = rev
    }
    return LiveViewSessionRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      sessionId: entry.sessionId,
      workspaceId: entry.workspaceId,
      projectId: entry.projectId,
      studyId: entry.studyId,
      actorId: entry.actorId,
      connected: entry.connected,
      viewportIds: [...entry.viewportIds],
      activeViewportId: entry.activeViewportId,
      registeredAt: new Date(entry.registeredAtMs).toISOString(),
      lastHeartbeatAt: new Date(entry.lastHeartbeatAtMs).toISOString(),
      disconnectedAt:
        entry.disconnectedAtMs !== null
          ? new Date(entry.disconnectedAtMs).toISOString()
          : null,
      latestViewportRevisionByViewport: revMap,
      activeGrants,
    })
  }

  private assertSessionScope(
    entry: StoredSessionEntry,
    workspaceId: string,
    projectId: string,
  ): void {
    if (entry.workspaceId !== workspaceId || entry.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `View session "${entry.sessionId}" does not belong to project "${projectId}" in workspace "${workspaceId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_VIEW_SESSION",
            sessionId: entry.sessionId,
            workspaceId,
            projectId,
          },
        },
      )
    }
  }

  private assertSessionOwner(
    entry: StoredSessionEntry,
    actorId: string,
  ): void {
    if (entry.actorId !== actorId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${actorId}" does not own live view session "${entry.sessionId}".`,
        {
          details: {
            reason: "SESSION_OWNER_MISMATCH",
            sessionId: entry.sessionId,
          },
        },
      )
    }
  }

  /**
   * Pre-idempotency D03 check for `viewer.snapshot` operation hook.
   * Rejects cross-project sessionId/grantId references with 403 PERMISSION_DENIED immediately.
   */
  assertSnapshotRequestScope(params: {
    readonly workspaceId: string
    readonly projectId: string
    readonly sessionId?: string
    readonly grantId?: string
  }): void {
    if (params.sessionId) {
      const entry = this.sessions.get(params.sessionId)
      if (entry) {
        this.assertSessionScope(entry, params.workspaceId, params.projectId)
      }
    }
    if (params.grantId) {
      const ownerSessionId = this.grantIndex.get(params.grantId)
      if (ownerSessionId) {
        const entry = this.sessions.get(ownerSessionId)
        if (entry) {
          this.assertSessionScope(entry, params.workspaceId, params.projectId)
        }
      }
    }
  }

  hasLiveUiSession(ctx: {
    readonly workspaceId: string
    readonly projectId: string
    readonly viewportId?: string
    readonly sessionId?: string
  }): boolean {
    if (ctx.sessionId) {
      const entry = this.sessions.get(ctx.sessionId)
      if (!entry) return false
      this.refreshSessionState(entry)
      if (
        !entry.connected ||
        entry.workspaceId !== ctx.workspaceId ||
        entry.projectId !== ctx.projectId
      ) {
        return false
      }
      if (ctx.viewportId && !entry.viewportIds.includes(ctx.viewportId)) {
        return false
      }
      return true
    }

    for (const entry of this.sessions.values()) {
      this.refreshSessionState(entry)
      if (
        entry.connected &&
        entry.workspaceId === ctx.workspaceId &&
        entry.projectId === ctx.projectId
      ) {
        if (!ctx.viewportId || entry.viewportIds.includes(ctx.viewportId)) {
          return true
        }
      }
    }
    return false
  }

  registerSession(params: {
    readonly sessionId: string
    readonly workspaceId: string
    readonly projectId: string
    readonly studyId: string
    readonly actorId: string
    readonly viewportIds: readonly string[]
    readonly activeViewportId?: string
    readonly initialSnapshot?: LiveViewportSnapshot
  }): LiveViewSessionRecord {
    const sessionId = SafeIdSchema.parse(params.sessionId)
    const viewportIds = [...new Set(params.viewportIds)]
    if (viewportIds.length === 0) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "View session must declare at least one viewportId.",
      )
    }
    const activeViewportId = params.activeViewportId ?? viewportIds[0]!
    if (!viewportIds.includes(activeViewportId)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `activeViewportId "${activeViewportId}" must be listed in viewportIds.`,
      )
    }

    const now = this.nowMsFn()
    const existing = this.sessions.get(sessionId)
    if (existing) {
      this.assertSessionScope(existing, params.workspaceId, params.projectId)
      this.assertSessionOwner(existing, params.actorId)
      // Re-registering or switching study immediately invalidates prior grants
      if (existing.studyId !== params.studyId || !existing.connected) {
        this.revokeAllActiveGrants(existing, now)
      }
      existing.studyId = params.studyId
      existing.connected = true
      existing.viewportIds = viewportIds
      existing.activeViewportId = activeViewportId
      existing.lastHeartbeatAtMs = now
      existing.disconnectedAtMs = null
      if (params.initialSnapshot) {
        const snap = LiveViewportSnapshotSchema.parse(params.initialSnapshot)
        const decoded = decodeAndValidatePng(snap)
        existing.latestViewportRevisionByViewport.set(
          snap.viewportId,
          snap.viewportRevision,
        )
        existing.latestSnapshotByViewport.set(snap.viewportId, {
          snapshot: snap,
          pngBytes: decoded.bytes,
          pngSha256: decoded.sha256,
        })
      }
      return this.toPublicRecord(existing)
    }

    const entry: StoredSessionEntry = {
      sessionId,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      studyId: params.studyId,
      actorId: params.actorId,
      connected: true,
      viewportIds,
      activeViewportId,
      registeredAtMs: now,
      lastHeartbeatAtMs: now,
      disconnectedAtMs: null,
      latestViewportRevisionByViewport: new Map(),
      latestSnapshotByViewport: new Map(),
      grants: new Map(),
      grantOrder: [],
    }
    if (params.initialSnapshot) {
      const snap = LiveViewportSnapshotSchema.parse(params.initialSnapshot)
      const decoded = decodeAndValidatePng(snap)
      entry.latestViewportRevisionByViewport.set(
        snap.viewportId,
        snap.viewportRevision,
      )
      entry.latestSnapshotByViewport.set(snap.viewportId, {
        snapshot: snap,
        pngBytes: decoded.bytes,
        pngSha256: decoded.sha256,
      })
    }
    this.sessions.set(sessionId, entry)
    return this.toPublicRecord(entry)
  }

  heartbeatSession(params: {
    readonly sessionId: string
    readonly workspaceId: string
    readonly projectId: string
    readonly actorId: string
    readonly studyId?: string
    readonly activeViewportId?: string
    readonly snapshot?: LiveViewportSnapshot
  }): LiveViewSessionRecord {
    const entry = this.sessions.get(params.sessionId)
    if (!entry) {
      throw new CoreStoreError(
        "UI_SESSION_UNAVAILABLE",
        `Live view session "${params.sessionId}" is not registered.`,
        {
          retryable: true,
          details: { reason: "SESSION_NOT_FOUND", sessionId: params.sessionId },
        },
      )
    }
    this.assertSessionScope(entry, params.workspaceId, params.projectId)
    this.assertSessionOwner(entry, params.actorId)
    this.refreshSessionState(entry)
    if (!entry.connected) {
      throw new CoreStoreError(
        "UI_SESSION_UNAVAILABLE",
        `Live view session "${params.sessionId}" is disconnected.`,
        {
          retryable: true,
          details: { reason: "SESSION_DISCONNECTED", sessionId: params.sessionId },
        },
      )
    }

    const now = this.nowMsFn()
    entry.lastHeartbeatAtMs = now

    if (params.studyId && params.studyId !== entry.studyId) {
      // Study switch immediately revokes all active view-share & follow grants!
      this.revokeAllActiveGrants(entry, now)
      entry.studyId = params.studyId
      entry.latestSnapshotByViewport.clear()
      entry.latestViewportRevisionByViewport.clear()
    }

    if (params.activeViewportId) {
      if (!entry.viewportIds.includes(params.activeViewportId)) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `activeViewportId "${params.activeViewportId}" is not registered on session "${params.sessionId}".`,
        )
      }
      entry.activeViewportId = params.activeViewportId
    }

    if (params.snapshot) {
      const snap = LiveViewportSnapshotSchema.parse(params.snapshot)
      if (snap.projectId !== entry.projectId || snap.sessionId !== entry.sessionId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          "Snapshot scope does not match the registered view session.",
          { details: { reason: "SNAPSHOT_SCOPE_MISMATCH" } },
        )
      }
      const decoded = decodeAndValidatePng(snap)
      entry.latestViewportRevisionByViewport.set(
        snap.viewportId,
        snap.viewportRevision,
      )
      entry.latestSnapshotByViewport.set(snap.viewportId, {
        snapshot: snap,
        pngBytes: decoded.bytes,
        pngSha256: decoded.sha256,
      })
      // NOTE: Updating heartbeat snapshot NEVER modifies or extends an existing `share_once`
      // grant's frozen snapshot or `allowedViewportRevision`!
    }

    return this.toPublicRecord(entry)
  }

  disconnectSession(params: {
    readonly sessionId: string
    readonly workspaceId: string
    readonly projectId: string
    readonly actorId: string
    readonly reason?: FollowUnbindReason
  }): LiveViewSessionRecord {
    const entry = this.sessions.get(params.sessionId)
    if (!entry) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `View session "${params.sessionId}" does not exist.`,
        { details: { sessionId: params.sessionId } },
      )
    }
    this.assertSessionScope(entry, params.workspaceId, params.projectId)
    this.assertSessionOwner(entry, params.actorId)
    const now = this.nowMsFn()
    entry.connected = false
    entry.disconnectedAtMs = now
    this.revokeAllActiveGrants(entry, now)
    return this.toPublicRecord(entry)
  }

  inspectSession(params: {
    readonly sessionId: string
    readonly workspaceId: string
    readonly projectId: string
  }): LiveViewSessionRecord {
    const entry = this.sessions.get(params.sessionId)
    if (!entry) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `View session "${params.sessionId}" does not exist.`,
        { details: { sessionId: params.sessionId } },
      )
    }
    this.assertSessionScope(entry, params.workspaceId, params.projectId)
    return this.toPublicRecord(entry)
  }

  grantViewShare(params: {
    readonly sessionId: string
    readonly workspaceId: string
    readonly projectId: string
    readonly studyId: string
    readonly grantedByActorId: string
    readonly viewportId: string
    readonly authorizedViewportIds?: readonly string[]
    readonly mode: ViewShareMode
    readonly ttlMs?: number
    readonly modelPixelAccessAuthorized: boolean
    readonly allowedModelDestinations?: readonly string[]
    readonly snapshot: LiveViewportSnapshot
  }): { readonly session: LiveViewSessionRecord; readonly grant: ViewShareGrant } {
    const entry = this.sessions.get(params.sessionId)
    if (!entry) {
      throw new CoreStoreError(
        "UI_SESSION_UNAVAILABLE",
        `Live view session "${params.sessionId}" is not registered.`,
        {
          retryable: true,
          details: { reason: "SESSION_NOT_FOUND", sessionId: params.sessionId },
        },
      )
    }
    this.assertSessionScope(entry, params.workspaceId, params.projectId)
    this.assertSessionOwner(entry, params.grantedByActorId)
    this.refreshSessionState(entry)
    if (!entry.connected) {
      throw new CoreStoreError(
        "UI_SESSION_UNAVAILABLE",
        `Live view session "${params.sessionId}" is disconnected.`,
        {
          retryable: true,
          details: { reason: "SESSION_DISCONNECTED", sessionId: params.sessionId },
        },
      )
    }
    if (entry.studyId !== params.studyId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `View session "${params.sessionId}" is bound to study "${entry.studyId}", not "${params.studyId}".`,
        {
          details: {
            reason: "STUDY_SCOPE_MISMATCH",
            sessionStudyId: entry.studyId,
            requestedStudyId: params.studyId,
          },
        },
      )
    }
    if (!entry.viewportIds.includes(params.viewportId)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Viewport "${params.viewportId}" is not registered on session "${params.sessionId}".`,
      )
    }

    const authorizedViewportIds =
      params.mode === "share_once"
        ? [params.viewportId]
        : [...new Set(params.authorizedViewportIds ?? [params.viewportId])]
    for (const vp of authorizedViewportIds) {
      if (!entry.viewportIds.includes(vp)) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Authorized viewport "${vp}" is not registered on session "${params.sessionId}".`,
        )
      }
    }

    const snap = LiveViewportSnapshotSchema.parse(params.snapshot)
    if (
      snap.sessionId !== params.sessionId ||
      snap.projectId !== params.projectId ||
      snap.studyId !== params.studyId ||
      snap.viewportId !== params.viewportId
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Shared LiveViewportSnapshot scope (sessionId, projectId, studyId, viewportId) must match the share request.",
      )
    }

    const decoded = decodeAndValidatePng(snap)
    const now = this.nowMsFn()
    entry.lastHeartbeatAtMs = now
    entry.latestViewportRevisionByViewport.set(
      snap.viewportId,
      snap.viewportRevision,
    )
    entry.latestSnapshotByViewport.set(snap.viewportId, {
      snapshot: snap,
      pngBytes: decoded.bytes,
      pngSha256: decoded.sha256,
    })

    const ttlMs = params.ttlMs ?? this.defaultShareTtlMs
    const grantId = `vsg-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const grant = ViewShareGrantSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      grantId,
      mode: params.mode,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      studyId: params.studyId,
      sessionId: params.sessionId,
      viewportId: params.viewportId,
      authorizedViewportIds,
      allowedViewportRevision:
        params.mode === "share_once" ? snap.viewportRevision : null,
      expiresAt: new Date(now + ttlMs).toISOString(),
      createdAt: new Date(now).toISOString(),
      grantedByActorId: params.grantedByActorId,
      consumedAt: null,
      revokedAt: null,
      status: "active",
      modelPixelAccessAuthorized: params.modelPixelAccessAuthorized,
      allowedModelDestinations: [...(params.allowedModelDestinations ?? [])],
      allowEditWrite: false,
    })

    entry.grants.set(grantId, {
      grant,
      frozenSnapshot: snap,
      frozenPngBytes: decoded.bytes,
      frozenPngSha256: decoded.sha256,
    })
    entry.grantOrder.push(grantId)
    this.grantIndex.set(grantId, params.sessionId)

    return {
      session: this.toPublicRecord(entry),
      grant,
    }
  }

  revokeViewShare(params: {
    readonly sessionId: string
    readonly workspaceId: string
    readonly projectId: string
    readonly actorId: string
    readonly grantId?: string
    readonly viewportId?: string
  }): LiveViewSessionRecord {
    const entry = this.sessions.get(params.sessionId)
    if (!entry) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `View session "${params.sessionId}" does not exist.`,
        { details: { sessionId: params.sessionId } },
      )
    }
    this.assertSessionScope(entry, params.workspaceId, params.projectId)
    this.assertSessionOwner(entry, params.actorId)
    this.refreshSessionState(entry)

    const nowIso = this.nowIso()
    if (params.grantId) {
      const stored = entry.grants.get(params.grantId)
      if (stored && stored.grant.status === "active") {
        stored.grant = {
          ...stored.grant,
          status: "revoked",
          revokedAt: nowIso,
        }
      }
    } else if (params.viewportId) {
      for (const stored of entry.grants.values()) {
        if (
          stored.grant.status === "active" &&
          (stored.grant.viewportId === params.viewportId ||
            stored.grant.authorizedViewportIds.includes(params.viewportId))
        ) {
          stored.grant = {
            ...stored.grant,
            status: "revoked",
            revokedAt: nowIso,
          }
        }
      }
    } else {
      this.revokeAllActiveGrants(entry, this.nowMsFn())
    }

    return this.toPublicRecord(entry)
  }

  /**
   * Executes an authorized `viewer.snapshot` capture for a connected live UI session.
   */
  captureAuthorizedSnapshot(params: {
    readonly principal: AuthPrincipal
    readonly effectiveGrantId?: string | null
    readonly store: WorkspaceStore
    readonly workspaceId: string
    readonly projectId: string
    readonly input: ViewerSnapshotInput
    readonly tmpDir: string
    readonly observationId: string
  }): ViewerSnapshotOutput {
    const {
      principal,
      effectiveGrantId = null,
      store,
      workspaceId,
      projectId,
      input,
      tmpDir,
      observationId,
    } = params

    // 1. Resolve connected live UI session within (workspaceId, projectId)
    let entry: StoredSessionEntry | undefined
    if (input.sessionId) {
      const candidate = this.sessions.get(input.sessionId)
      if (candidate) {
        this.assertSessionScope(candidate, workspaceId, projectId)
        this.refreshSessionState(candidate)
        if (candidate.connected) {
          entry = candidate
        }
      }
    } else if (input.grantId) {
      const ownerSessionId = this.grantIndex.get(input.grantId)
      if (ownerSessionId) {
        const candidate = this.sessions.get(ownerSessionId)
        if (candidate) {
          this.assertSessionScope(candidate, workspaceId, projectId)
          this.refreshSessionState(candidate)
          if (candidate.connected) {
            entry = candidate
          }
        }
      }
    } else {
      for (const candidate of this.sessions.values()) {
        this.refreshSessionState(candidate)
        if (
          candidate.connected &&
          candidate.workspaceId === workspaceId &&
          candidate.projectId === projectId &&
          (!input.studyId || candidate.studyId === input.studyId)
        ) {
          entry = candidate
          break
        }
      }
    }

    if (!entry) {
      throw new CoreStoreError(
        "UI_SESSION_UNAVAILABLE",
        "No live browser UI session is currently attached to capture a viewport snapshot. Headless observations (image.overview, image.montage, image.slice, image.crop, image.sample, segmentation.overlay, observation.bundle) remain available.",
        {
          retryable: true,
          details: {
            reason: "NO_LIVE_UI_SESSION",
            workspaceId,
            projectId,
            ...(input.viewportId ? { viewportId: input.viewportId } : {}),
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          },
          suggestions: [
            "Use headless observation operations (image.overview, image.montage, image.slice, image.crop, image.sample, segmentation.overlay, observation.bundle) which require zero browser session.",
            "Attach a live browser viewer session and explicitly share a viewport before calling viewer.snapshot.",
          ],
        },
      )
    }

    if (input.studyId && entry.studyId !== input.studyId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Live view session "${entry.sessionId}" is currently showing study "${entry.studyId}", not "${input.studyId}".`,
        {
          details: {
            reason: "STUDY_SCOPE_MISMATCH",
            sessionId: entry.sessionId,
            sessionStudyId: entry.studyId,
            requestedStudyId: input.studyId,
          },
        },
      )
    }

    const requestedViewportId = input.viewportId ?? entry.activeViewportId

    // 2. Locate and validate the ViewShareGrant
    let storedGrant: StoredGrantEntry | undefined
    if (input.grantId) {
      const ownerSessionId = this.grantIndex.get(input.grantId)
      if (ownerSessionId && ownerSessionId !== entry.sessionId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `View share grant "${input.grantId}" does not belong to session "${entry.sessionId}".`,
          { details: { reason: "GRANT_SESSION_MISMATCH", grantId: input.grantId } },
        )
      }
      storedGrant = entry.grants.get(input.grantId)
      if (!storedGrant) {
        throw new CoreStoreError(
          "VIEW_SHARE_EXPIRED_OR_CONSUMED",
          `View share grant "${input.grantId}" does not exist or is no longer valid. Ask the user to share the view again.`,
          {
            details: {
              reason: "GRANT_NOT_FOUND",
              grantId: input.grantId,
              sessionId: entry.sessionId,
            },
          },
        )
      }
      if (storedGrant.grant.status !== "active") {
        throw new CoreStoreError(
          "VIEW_SHARE_EXPIRED_OR_CONSUMED",
          `View share grant "${input.grantId}" is ${storedGrant.grant.status}. Continuous viewing requires explicit re-authorization from the user.`,
          {
            details: {
              reason: `GRANT_${storedGrant.grant.status.toUpperCase()}`,
              grantId: storedGrant.grant.grantId,
              grantStatus: storedGrant.grant.status,
              sessionId: entry.sessionId,
            },
          },
        )
      }
      if (!storedGrant.grant.authorizedViewportIds.includes(requestedViewportId)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Viewport "${requestedViewportId}" is not authorized by view share grant "${storedGrant.grant.grantId}".`,
          {
            details: {
              reason: "UNAUTHORIZED_VIEWPORT",
              requestedViewportId,
              authorizedViewportIds: storedGrant.grant.authorizedViewportIds,
              grantId: storedGrant.grant.grantId,
            },
          },
        )
      }
    } else {
      // Search newest-first for an active grant authorizing requestedViewportId
      let hasAnyActiveGrantOnOtherViewport = false
      for (let i = entry.grantOrder.length - 1; i >= 0; i -= 1) {
        const gid = entry.grantOrder[i]!
        const candidate = entry.grants.get(gid)
        if (!candidate || candidate.grant.status !== "active") continue
        if (candidate.grant.authorizedViewportIds.includes(requestedViewportId)) {
          storedGrant = candidate
          break
        }
        hasAnyActiveGrantOnOtherViewport = true
      }

      if (!storedGrant) {
        if (hasAnyActiveGrantOnOtherViewport && input.viewportId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Viewport "${requestedViewportId}" is not authorized for view sharing in session "${entry.sessionId}".`,
            {
              details: {
                reason: "UNAUTHORIZED_VIEWPORT",
                requestedViewportId,
                sessionId: entry.sessionId,
              },
            },
          )
        }
        throw new CoreStoreError(
          "VIEW_SHARE_EXPIRED_OR_CONSUMED",
          `No active view-share grant is available for viewport "${requestedViewportId}" in session "${entry.sessionId}". One-shot shares expire immediately after capture; request explicit user authorization to capture again.`,
          {
            details: {
              reason: "NO_ACTIVE_VIEW_SHARE_GRANT",
              sessionId: entry.sessionId,
              viewportId: requestedViewportId,
            },
            suggestions: [
              'Ask the user to click "Share Current View Once" or enable "Follow Agent" in Studio.',
              "Use headless observation operations (image.slice, image.montage, observation.bundle) for independent observation.",
            ],
          },
        )
      }
    }

    const grant = storedGrant.grant

    // 3. Resolve snapshot payload (frozen revision for share_once; latest for follow_bound)
    let activeSnap: LiveViewportSnapshot
    let pngBytes: Buffer
    let pngSha256: string
    if (grant.mode === "share_once") {
      activeSnap = storedGrant.frozenSnapshot
      pngBytes = storedGrant.frozenPngBytes
      pngSha256 = storedGrant.frozenPngSha256
      if (
        grant.allowedViewportRevision !== null &&
        activeSnap.viewportRevision !== grant.allowedViewportRevision
      ) {
        throw new CoreStoreError(
          "VIEW_SHARE_EXPIRED_OR_CONSUMED",
          `Shared viewport revision (${activeSnap.viewportRevision}) no longer matches authorized one-shot revision (${grant.allowedViewportRevision}).`,
          {
            details: {
              reason: "VIEWPORT_REVISION_MISMATCH",
              grantId: grant.grantId,
              allowedViewportRevision: grant.allowedViewportRevision,
              actualViewportRevision: activeSnap.viewportRevision,
            },
          },
        )
      }
    } else {
      const latestForVp = entry.latestSnapshotByViewport.get(requestedViewportId)
      if (latestForVp) {
        activeSnap = latestForVp.snapshot
        pngBytes = latestForVp.pngBytes
        pngSha256 = latestForVp.pngSha256
      } else {
        activeSnap = storedGrant.frozenSnapshot
        pngBytes = storedGrant.frozenPngBytes
        pngSha256 = storedGrant.frozenPngSha256
      }
    }

    if (
      input.expectedViewportRevision !== undefined &&
      activeSnap.viewportRevision !== input.expectedViewportRevision
    ) {
      throw new CoreStoreError(
        "VIEW_SHARE_EXPIRED_OR_CONSUMED",
        `Expected viewportRevision ${input.expectedViewportRevision}, but authorized snapshot is pinned to viewportRevision ${activeSnap.viewportRevision}.`,
        {
          details: {
            reason: "VIEWPORT_REVISION_MISMATCH",
            grantId: grant.grantId,
            expectedViewportRevision: input.expectedViewportRevision,
            actualViewportRevision: activeSnap.viewportRevision,
          },
        },
      )
    }

    // 4. Independent Model Pixel Access & Destination Check (Plan §10.1 & §13)
    if (input.forModelInference === true) {
      if (!grant.modelPixelAccessAuthorized) {
        throw new CoreStoreError(
          "MODEL_PIXEL_ACCESS_DENIED",
          `View share grant "${grant.grantId}" does not authorize delivering image pixels to a model for inference.`,
          {
            details: {
              reason: "MODEL_PIXEL_ACCESS_NOT_GRANTED",
              grantId: grant.grantId,
              sessionId: entry.sessionId,
              viewportId: requestedViewportId,
            },
            suggestions: [
              "Request explicit user authorization for model pixel access before sending snapshot pixels to a model.",
            ],
          },
        )
      }
      if (grant.allowedModelDestinations.length > 0) {
        if (
          !input.modelDestination ||
          !grant.allowedModelDestinations.includes(input.modelDestination)
        ) {
          throw new CoreStoreError(
            "MODEL_PIXEL_ACCESS_DENIED",
            `Model destination "${input.modelDestination ?? "(unspecified)"}" is not authorized by view share grant "${grant.grantId}".`,
            {
              details: {
                reason: "MODEL_DESTINATION_NOT_ALLOWED",
                grantId: grant.grantId,
                requestedDestination: input.modelDestination ?? null,
                allowedModelDestinations: grant.allowedModelDestinations,
              },
            },
          )
        }
      }
    }

    // 5. Verify pinned volume & segmentation belong to this project + filter visibleSegmentIds
    const volRev = store.getRevision(activeSnap.volume)
    if (volRev && volRev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Snapshot volume ${activeSnap.volume.id}@${activeSnap.volume.revision} does not belong to project "${projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_ARTIFACT",
            projectId,
            artifactId: activeSnap.volume.id,
            revision: activeSnap.volume.revision,
          },
        },
      )
    }
    if (activeSnap.segmentation) {
      const segRev = store.getRevision(activeSnap.segmentation)
      if (segRev && segRev.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Snapshot segmentation ${activeSnap.segmentation.id}@${activeSnap.segmentation.revision} does not belong to project "${projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_ARTIFACT",
              projectId,
              artifactId: activeSnap.segmentation.id,
              revision: activeSnap.segmentation.revision,
            },
          },
        )
      }
    }

    // Fail-closed segment authorization against the ACTUAL rendered segments BEFORE
    // persisting the derived PNG asset or consuming a one-shot grant (prevents pixel leak!).
    const renderedSegmentIds = [...activeSnap.visibleSegmentIds]
    if (renderedSegmentIds.length > 0) {
      assertSegmentsAllowedForPrincipal(
        principal,
        renderedSegmentIds,
        "capture viewer snapshot for",
      )
    }

    // 6. Store render-layer PNG into derived observation asset storage with TRUE rendered segmentIds
    //    and strict grant isolation (commentGrantId = effectiveGrantId ?? grant.grantId so unrelated
    //    commentGrant callers cannot siphon another principal's live viewport snapshot bytes).
    const stagedPngPath = resolve(tmpDir, `${observationId}.png`)
    writeFileSync(stagedPngPath, pngBytes)
    const imageAsset = store.putDerivedObservationAsset({
      projectId,
      sourcePath: stagedPngPath,
      expectedSha256: pngSha256,
      expectedByteLength: pngBytes.byteLength,
      mediaType: "image/png",
      ...(renderedSegmentIds.length > 0 ? { segmentIds: renderedSegmentIds } : {}),
      commentGrantId: effectiveGrantId ?? grant.grantId,
    })

    // 7. Immediately consume one-shot grant BEFORE returning!
    let grantConsumed = false
    if (grant.mode === "share_once") {
      storedGrant.grant = {
        ...grant,
        status: "consumed",
        consumedAt: this.nowIso(),
      }
      grantConsumed = true
    }

    const sliceIdx = activeSnap.sliceIndex
    const zeroBounds = {
      xRange: [0, activeSnap.widthPx] as [number, number],
      yRange: [0, activeSnap.heightPx] as [number, number],
      zRange: [sliceIdx, sliceIdx + 1] as [number, number],
    }

    return ViewerSnapshotOutputSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      observationId,
      workspaceId,
      projectId,
      volume: activeSnap.volume,
      ...(activeSnap.segmentation ? { segmentation: activeSnap.segmentation } : {}),
      image: imageAsset,
      mediaType: "image/png",
      widthPx: activeSnap.widthPx,
      heightPx: activeSnap.heightPx,
      renderedWidthPx: activeSnap.widthPx,
      renderedHeightPx: activeSnap.heightPx,
      deliveredWidthPx: activeSnap.widthPx,
      deliveredHeightPx: activeSnap.heightPx,
      samplingScale: "snapshot",
      isNativeResolution: true,
      suitableForPreciseWrite: false,
      pixelConvention: "zero-based pixel center",
      originLPS: activeSnap.originLPS,
      stepULPS: activeSnap.stepULPS,
      stepVLPS: activeSnap.stepVLPS,
      plane: activeSnap.plane,
      sliceIndex: sliceIdx,
      actualVoxelBounds: zeroBounds,
      requestedVoxelBounds: zeroBounds,
      clipped: false,
      missingFrameFlag: false,
      transformsApplied: {
        rotateDeg: 0,
        flipHorizontal: false,
        flipVertical: false,
        scaleFactor: activeSnap.zoom,
        zoom: activeSnap.zoom,
      },
      windowWidth: activeSnap.windowWidth,
      windowLevel: activeSnap.windowLevel,
      frameId: activeSnap.frameId,
      sourceViewportRevision: activeSnap.viewportRevision,
      viewportId: requestedViewportId,
      sessionId: entry.sessionId,
      studyId: entry.studyId,
      grantId: grant.grantId,
      shareMode: grant.mode,
      grantConsumed,
      modelPixelAccessAuthorized: grant.modelPixelAccessAuthorized,
      renderLayerOnly: true,
      excludedUiChrome:
        activeSnap.excludedUiChrome.length > 0
          ? activeSnap.excludedUiChrome
          : [...DEFAULT_EXCLUDED_UI_CHROME],
      visibleSegmentIds: renderedSegmentIds,
      worldCrosshairLPS: activeSnap.worldCrosshairLPS,
      zoom: activeSnap.zoom,
      panPx: activeSnap.panPx,
      allowEditWrite: false,
      redaction: { applied: false, policyVersion: "v1" },
    })
  }
}
