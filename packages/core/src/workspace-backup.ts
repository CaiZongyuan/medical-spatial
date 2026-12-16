import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  statfsSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AuthPrincipal,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  WORKSPACE_BACKUP_FILE_EXTENSION,
  WORKSPACE_BACKUP_FORMAT_ID,
  WORKSPACE_BACKUP_FORMAT_VERSION,
  WORKSPACE_BACKUP_MANIFEST_PATH,
  WORKSPACE_BACKUP_MEDIA_TYPE,
  WORKSPACE_BACKUP_NON_CLINICAL_NOTICE,
  WORKSPACE_BACKUP_SQLITE_PATH,
  WORKSPACE_SCOPE_SENTINEL,
  type WorkspaceBackupInput,
  WorkspaceBackupInputSchema,
  type WorkspaceBackupManifest,
  type WorkspaceBackupManifestBody,
  WorkspaceBackupManifestSchema,
  type WorkspaceBackupOutput,
  WorkspaceBackupOutputSchema,
  type WorkspaceBackupRecord,
  type WorkspaceBackupVerifyIssue,
  type WorkspaceBackupVerifyReport,
  type WorkspaceInspectBackupInput,
  WorkspaceInspectBackupInputSchema,
  type WorkspaceInspectBackupOutput,
  WorkspaceInspectBackupOutputSchema,
  type WorkspaceRestoreInput,
  WorkspaceRestoreInputSchema,
  type WorkspaceRestoreOutput,
  WorkspaceRestoreOutputSchema,
  computeManifestDigestSha256,
  hasPrincipalPermission,
  isSafeArchivePath,
  isWorkspaceAllowedForPrincipal,
  resolveAuthorizedProjectIds,
  scanPaxTarStream,
  verifyWorkspaceBackupManifest,
  verifyWorkspaceBackupStream,
} from "@medical-spatial/contracts"
import { sha256Bytes, sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError, isErrnoException } from "./errors.js"
import { forceRemoveTreeSync } from "./exec-isolated-adapter.js"
import { CURRENT_STORE_SCHEMA_VERSION } from "./migrations.js"
import type {
  OperationRegistry,
  SyncOperationWithReceiptResult,
} from "./operation-registry.js"
import {
  PaxTarStreamWriter,
  type PaxTarWriterFaultHooks,
  computePaxTarArchiveBytes,
  createFilePaxTarSink,
  createNodeSha256Hasher,
} from "./pax-tar.js"
import {
  assertSafeSegment,
  resolveContainedPath,
  stagingDirPath,
} from "./paths.js"
import {
  type WorkspaceLockHandle,
  acquireOrDiscoverWorkspaceLock,
  canonicalizeWorkspaceDir,
  defaultIsPidAlive,
  readWorkspaceDiscovery,
  readWorkspaceLock,
} from "./service-lock.js"
import {
  type StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"
import {
  assertDirectoryPathWithinAllowedRoots,
  isPathContainedInCanonicalRoot,
} from "./uploads.js"

export const DEFAULT_MAX_RESTORE_BYTES = 32 * 1024 * 1024 * 1024 // 32 GiB
export const DEFAULT_MAX_RESTORE_ENTRIES = 500_000
const DEFAULT_MAX_BACKUP_MANIFEST_BYTES = 64 * 1024 * 1024

export interface WorkspaceBackupFaultHooks extends PaxTarWriterFaultHooks {
  readonly storeFaults?: StoreFaultHooks
  readonly availableDiskBytesOverride?: number
  readonly onSnapshotFrozen?: (ctx: {
    readonly backupId: string
    readonly workspaceId: string
    readonly pinnedAssetIds: readonly string[]
    readonly stagingDir: string
    readonly sqliteSnapshotPath: string
  }) => void | Promise<void>
}

export interface WorkspaceRestoreFaultHooks {
  readonly failAfterExtract?: boolean
  readonly failBeforePublish?: boolean
  readonly failAfterAssetsMove?: boolean
}

export interface WorkspaceBackupOperationsOptions {
  readonly allowedImportRoots?: readonly string[]
  readonly allowedRestoreRoots?: readonly string[]
  readonly getBackupFaultHooks?: () => WorkspaceBackupFaultHooks | undefined
  readonly getRestoreFaultHooks?: () => WorkspaceRestoreFaultHooks | undefined
  readonly getActiveWorkspaceScope?: () => {
    readonly workspaceIds: ReadonlySet<string>
    readonly canonicalDirs: ReadonlySet<string>
  }
  readonly now?: () => string
}

// --- Ephemeral Staged Restore Backup Registry (for HTTP streaming uploads) ---

interface ActiveStagedBackupEntry {
  readonly stagedBackupId: string
  readonly actorId: string
  readonly stagingDir: string
  readonly backupFilePath: string
  readonly archiveSha256: string
  readonly archiveByteLength: number
  refCount: number
}

const activeStagedBackups = new Map<string, ActiveStagedBackupEntry>()

export interface StagedWorkspaceBackupHandle {
  readonly stagedBackupId: string
  readonly backupFilePath: string
  readonly archiveSha256: string
  readonly archiveByteLength: number
  readonly release: () => void
}

async function* iterateWebOrAsyncStream(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array,
): AsyncGenerator<Uint8Array, void, unknown> {
  if (body instanceof Uint8Array) {
    yield body
    return
  }
  if (Symbol.asyncIterator in body) {
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      yield chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    }
    return
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        yield value
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export async function stageWorkspaceBackupFromStream(params: {
  readonly actorId: string
  readonly stream:
    | ReadableStream<Uint8Array>
    | AsyncIterable<Uint8Array>
    | Uint8Array
    | null
  readonly maxRestoreBytes?: number
}): Promise<StagedWorkspaceBackupHandle> {
  if (!params.stream) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Request body stream is required to upload a .msbackup.tar workspace backup.",
    )
  }

  const maxBytes = params.maxRestoreBytes ?? DEFAULT_MAX_RESTORE_BYTES
  const stagingDir = mkdtempSync(join(tmpdir(), "ms-ws-restore-upload-"))
  const backupFilePath = resolve(stagingDir, "workspace.msbackup.tar")

  let fd: number | null = null
  const hasher = createHash("sha256")
  let totalBytes = 0

  try {
    fd = openSync(backupFilePath, "wx")
    for await (const chunk of iterateWebOrAsyncStream(params.stream)) {
      if (chunk.byteLength === 0) continue
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Uploaded workspace backup size (${totalBytes} bytes) exceeds maxRestoreBytes limit (${maxBytes} bytes).`,
          {
            retryable: false,
            details: {
              reason: "BACKUP_LIMIT_EXCEEDED",
              limitType: "maxRestoreBytes",
              maxRestoreBytes: maxBytes,
              observedBytes: totalBytes,
            },
          },
        )
      }
      hasher.update(chunk)
      let off = 0
      while (off < chunk.byteLength) {
        const written = writeSync(fd, chunk, off, chunk.byteLength - off)
        if (written <= 0) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Short write while staging uploaded workspace backup.",
          )
        }
        off += written
      }
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = null
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore close error
      }
    }
    forceRemoveTreeSync(stagingDir)
    throw err
  }

  const archiveSha256 = hasher.digest("hex")
  const stagedBackupId = `wsbkp-stage-${archiveSha256.slice(0, 24)}-${randomUUID().replaceAll("-", "").slice(0, 8)}`
  const entry: ActiveStagedBackupEntry = {
    stagedBackupId,
    actorId: params.actorId,
    stagingDir,
    backupFilePath,
    archiveSha256,
    archiveByteLength: totalBytes,
    refCount: 1,
  }
  activeStagedBackups.set(stagedBackupId, entry)

  let released = false
  return {
    stagedBackupId,
    backupFilePath,
    archiveSha256,
    archiveByteLength: totalBytes,
    release: () => {
      if (released) return
      released = true
      entry.refCount -= 1
      if (entry.refCount <= 0) {
        if (activeStagedBackups.get(stagedBackupId) === entry) {
          activeStagedBackups.delete(stagedBackupId)
        }
        forceRemoveTreeSync(entry.stagingDir)
      }
    },
  }
}

// --- Offline File-Based Verifier ---

export async function verifyWorkspaceBackup(
  backupPath: string,
  options?: {
    readonly maxSupportedSqliteSchemaVersion?: number
    readonly maxArchiveBytes?: number
    readonly maxEntries?: number
    readonly now?: () => string
  },
): Promise<{
  readonly report: WorkspaceBackupVerifyReport
  readonly manifest: WorkspaceBackupManifest | null
}> {
  if (!existsSync(backupPath)) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      "Workspace backup archive file does not exist.",
    )
  }
  const stream = createReadStream(backupPath, {
    highWaterMark: 1024 * 1024,
  })
  return verifyWorkspaceBackupStream(stream, {
    createSha256: createNodeSha256Hasher,
    maxSupportedSqliteSchemaVersion:
      options?.maxSupportedSqliteSchemaVersion ?? CURRENT_STORE_SCHEMA_VERSION,
    maxArchiveBytes: options?.maxArchiveBytes,
    maxEntries: options?.maxEntries,
    now: options?.now,
  })
}

// --- Strict Admin Authorization Helpers (D03 Pre-Idempotency / Pre-Staging) ---

export function assertWorkspaceBackupAdminAuthorized(params: {
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly operationId: string
  readonly requireWrite?: boolean
}): void {
  const { principal, workspaceId, operationId } = params
  const requireWrite = params.requireWrite ?? true

  if (
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment-grant-scoped principal "${principal.actorId}" is not authorized to execute "${operationId}".`,
      {
        details: {
          reason: "COMMENT_GRANT_WORKSPACE_BACKUP_FORBIDDEN",
          grantId: principal.commentGrantId.trim(),
          operationId,
        },
      },
    )
  }

  if (Array.isArray(principal.allowedSegments)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Segment-restricted principal "${principal.actorId}" is not authorized to execute full-workspace "${operationId}".`,
      {
        details: {
          reason: "SEGMENT_RESTRICTED_PRINCIPAL_FORBIDDEN",
          operationId,
        },
      },
    )
  }

  if (!isWorkspaceAllowedForPrincipal(principal, workspaceId)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" is not authorized for workspace "${workspaceId}".`,
      { details: { workspaceId, operationId } },
    )
  }

  if (!hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" lacks required "${SERVICE_PERMISSIONS.WORKSPACE_ADMIN}" permission for "${operationId}".`,
      {
        details: {
          workspaceId,
          operationId,
          requiredPermission: SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
        },
      },
    )
  }

  if (
    requireWrite &&
    !hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" lacks required "${SERVICE_PERMISSIONS.WORKSPACE_WRITE}" permission for "${operationId}".`,
      {
        details: {
          workspaceId,
          operationId,
          requiredPermission: SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        },
      },
    )
  }

  if (
    !hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_READ)
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" lacks required "${SERVICE_PERMISSIONS.WORKSPACE_READ}" permission for "${operationId}".`,
      {
        details: {
          workspaceId,
          operationId,
          requiredPermission: SERVICE_PERMISSIONS.WORKSPACE_READ,
        },
      },
    )
  }

  if (resolveAuthorizedProjectIds(principal, workspaceId) !== "all") {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" requires full-workspace project scope ("*" or "${workspaceId}:*") to execute "${operationId}".`,
      {
        details: {
          reason: "FULL_WORKSPACE_SCOPE_REQUIRED",
          workspaceId,
          operationId,
        },
      },
    )
  }
}

function normalizeRealpath(p: string): string {
  return p.replace(/^\\\\\?\\/, "")
}

function lstatExistsSync(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

export function assertWorkspaceRestoreDirectoryWithinAllowedRoots(
  rawDirectoryPath: string,
  allowedRestoreRoots: readonly string[],
  fieldName: "targetWorkspaceDir" | "sourceWorkspaceDir",
): { canonicalCandidate: string; matchedRoot: string } {
  const trimmed = rawDirectoryPath.trim()
  if (!trimmed || trimmed.includes("\0")) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `${fieldName} must be a non-empty path.`,
      { details: { field: fieldName } },
    )
  }

  if (allowedRestoreRoots.length === 0) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Workspace restore is disabled because no authorized restore roots are configured.",
      {
        details: {
          reason: "RESTORE_ROOTS_NOT_CONFIGURED",
          field: fieldName,
          operationId: "workspace.restore",
        },
        suggestions: [
          "Configure allowedRestoreRoots on the Core service before executing workspace.restore.",
        ],
      },
    )
  }

  const canonicalRoots: string[] = []
  for (const rawRoot of allowedRestoreRoots) {
    const cleanRoot = rawRoot.trim()
    if (!cleanRoot) continue
    try {
      const resolvedRoot = resolve(cleanRoot)
      if (existsSync(resolvedRoot)) {
        canonicalRoots.push(normalizeRealpath(realpathSync.native(resolvedRoot)))
      }
    } catch {
      // ignore unresolvable root entry
    }
  }

  if (canonicalRoots.length === 0) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Requested ${fieldName} falls outside configured authorized restore roots.`,
      {
        details: {
          reason: "RESTORE_PATH_NOT_AUTHORIZED",
          field: fieldName,
          operationId: "workspace.restore",
        },
      },
    )
  }

  const resolvedCandidate = resolve(trimmed)
  let existingAncestor = resolvedCandidate
  const trailingSegments: string[] = []
  while (!lstatExistsSync(existingAncestor)) {
    const parent = dirname(existingAncestor)
    if (parent === existingAncestor) break
    trailingSegments.unshift(relative(parent, existingAncestor))
    existingAncestor = parent
  }

  let canonicalCandidate: string
  try {
    const canonicalAncestor = lstatExistsSync(existingAncestor)
      ? normalizeRealpath(realpathSync.native(existingAncestor))
      : existingAncestor
    canonicalCandidate =
      trailingSegments.length > 0
        ? resolve(canonicalAncestor, ...trailingSegments)
        : canonicalAncestor
  } catch {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Requested ${fieldName} falls outside configured authorized restore roots.`,
      {
        details: {
          reason: "RESTORE_PATH_NOT_AUTHORIZED",
          field: fieldName,
          operationId: "workspace.restore",
        },
      },
    )
  }

  const matchedRoot = canonicalRoots.find((root) =>
    isPathContainedInCanonicalRoot(root, canonicalCandidate),
  )
  if (!matchedRoot) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Requested ${fieldName} falls outside configured authorized restore roots.`,
      {
        details: {
          reason: "RESTORE_PATH_NOT_AUTHORIZED",
          field: fieldName,
          operationId: "workspace.restore",
        },
        suggestions: [
          "Choose a directory strictly inside an authorized restore root.",
        ],
      },
    )
  }

  return { canonicalCandidate, matchedRoot }
}

export function assertWorkspaceRestoreAdminAuthorized(params: {
  readonly principal: AuthPrincipal
  readonly workspaceId?: string
  readonly requireWorkspaceScope?: boolean
  readonly rawInput?: unknown
  readonly allowedImportRoots?: readonly string[]
  readonly allowedRestoreRoots?: readonly string[]
  readonly targetWorkspaceDir?: string
  readonly sourceWorkspaceDir?: string
}): void {
  const { principal } = params
  const workspaceId = params.workspaceId?.trim() || undefined

  if (
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment-grant-scoped principal "${principal.actorId}" is not authorized to execute "workspace.restore".`,
      {
        details: {
          reason: "COMMENT_GRANT_WORKSPACE_RESTORE_FORBIDDEN",
          grantId: principal.commentGrantId.trim(),
          operationId: "workspace.restore",
        },
      },
    )
  }

  if (Array.isArray(principal.allowedSegments)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Segment-restricted principal "${principal.actorId}" is not authorized to execute "workspace.restore".`,
      {
        details: {
          reason: "SEGMENT_RESTRICTED_PRINCIPAL_FORBIDDEN",
          operationId: "workspace.restore",
        },
      },
    )
  }

  if (!hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" lacks required "${SERVICE_PERMISSIONS.WORKSPACE_ADMIN}" permission to restore a workspace.`,
      {
        details: {
          operationId: "workspace.restore",
          requiredPermission: SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
        },
      },
    )
  }

  if (!hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" lacks required "${SERVICE_PERMISSIONS.WORKSPACE_WRITE}" permission to restore a workspace.`,
      {
        details: {
          operationId: "workspace.restore",
          requiredPermission: SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        },
      },
    )
  }

  if (workspaceId) {
    if (!isWorkspaceAllowedForPrincipal(principal, workspaceId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to restore workspace "${workspaceId}".`,
        { details: { workspaceId, operationId: "workspace.restore" } },
      )
    }
    if (resolveAuthorizedProjectIds(principal, workspaceId) !== "all") {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" requires full-workspace scope ("*" or "${workspaceId}:*") to restore workspace "${workspaceId}".`,
        {
          details: {
            reason: "FULL_WORKSPACE_SCOPE_REQUIRED",
            workspaceId,
            operationId: "workspace.restore",
          },
        },
      )
    }
  } else if (params.requireWorkspaceScope !== false) {
    const hasGlobalWildcardRestoreAuthority =
      principal.allowedWorkspaces.includes("*") &&
      principal.allowedProjects.includes("*")
    if (!hasGlobalWildcardRestoreAuthority) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" must specify an authorized workspaceId or hold wildcard ("*") workspace restore authority to execute "workspace.restore".`,
        {
          details: {
            reason: "WORKSPACE_SCOPE_REQUIRED",
            operationId: "workspace.restore",
          },
        },
      )
    }
  } else {
    const hasWildcardProjectScope =
      principal.allowedProjects.includes("*") ||
      principal.allowedProjects.some((p) => p.endsWith(":*"))
    if (!hasWildcardProjectScope) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" requires full-workspace project scope to execute "workspace.restore".`,
        {
          details: {
            reason: "FULL_WORKSPACE_SCOPE_REQUIRED",
            operationId: "workspace.restore",
          },
        },
      )
    }
  }

  const rawObj =
    params.rawInput !== null && typeof params.rawInput === "object"
      ? (params.rawInput as {
          source?: unknown
          backupPath?: unknown
          targetWorkspaceDir?: unknown
          sourceWorkspaceDir?: unknown
        })
      : undefined

  if (params.allowedRestoreRoots !== undefined) {
    if (params.allowedRestoreRoots.length === 0) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        "Workspace restore is disabled because no authorized restore roots are configured.",
        {
          details: {
            reason: "RESTORE_ROOTS_NOT_CONFIGURED",
            operationId: "workspace.restore",
          },
          suggestions: [
            "Configure allowedRestoreRoots on the Core service before executing workspace.restore.",
          ],
        },
      )
    }
    const targetDir =
      typeof params.targetWorkspaceDir === "string"
        ? params.targetWorkspaceDir.trim()
        : typeof rawObj?.targetWorkspaceDir === "string"
          ? rawObj.targetWorkspaceDir.trim()
          : ""
    if (targetDir.length > 0) {
      assertWorkspaceRestoreDirectoryWithinAllowedRoots(
        targetDir,
        params.allowedRestoreRoots,
        "targetWorkspaceDir",
      )
    }
    const sourceDir =
      typeof params.sourceWorkspaceDir === "string"
        ? params.sourceWorkspaceDir.trim()
        : typeof rawObj?.sourceWorkspaceDir === "string"
          ? rawObj.sourceWorkspaceDir.trim()
          : ""
    if (sourceDir.length > 0) {
      assertWorkspaceRestoreDirectoryWithinAllowedRoots(
        sourceDir,
        params.allowedRestoreRoots,
        "sourceWorkspaceDir",
      )
    }
  }

  if (rawObj && params.allowedImportRoots !== undefined) {
    const directPath =
      typeof rawObj.backupPath === "string" ? rawObj.backupPath.trim() : ""
    const source = rawObj.source
    const sourcePath =
      source !== null &&
      typeof source === "object" &&
      (source as { kind?: unknown }).kind === "backupPath" &&
      typeof (source as { backupPath?: unknown }).backupPath === "string"
        ? (source as { backupPath: string }).backupPath.trim()
        : ""
    const bp = sourcePath || directPath
    if (bp.length > 0) {
      assertDirectoryPathWithinAllowedRoots(bp, params.allowedImportRoots)
    }
  }
}

function getAvailableDiskBytes(targetDir: string): number | null {
  try {
    const fsStats = statfsSync(targetDir)
    const avail = Number(fsStats.bavail) * Number(fsStats.bsize)
    return Number.isFinite(avail) && avail >= 0 ? avail : null
  } catch {
    return null
  }
}

// --- Public Workspace Backup Entrypoint ---

export interface CreateWorkspaceBackupOptions {
  readonly principal: AuthPrincipal
  readonly backupId?: string
  readonly idempotencyKey: string
  readonly inputHash?: string
  readonly maxOutputBytes?: number
  readonly signal?: AbortSignal
  readonly faults?: WorkspaceBackupFaultHooks
  readonly assertPublishAuthorized?: () => void
  readonly now?: () => string
}

export interface CreateWorkspaceBackupResult {
  readonly output: WorkspaceBackupOutput
  readonly backupRecord: WorkspaceBackupRecord
  readonly receipt: SyncOperationWithReceiptResult<WorkspaceBackupOutput>["receipt"]
  readonly replayed: boolean
  readonly packageDiskPath: string
}

export async function createWorkspaceBackup(
  store: WorkspaceStore,
  options: CreateWorkspaceBackupOptions,
): Promise<CreateWorkspaceBackupResult> {
  // D03 Step 1: Strictly enforce admin authorization BEFORE idempotency or any staging I/O!
  assertWorkspaceBackupAdminAuthorized({
    principal: options.principal,
    workspaceId: store.workspaceId,
    operationId: "workspace.backup",
    requireWrite: true,
  })

  const nowFn = options.now ?? (() => new Date().toISOString())
  const safeBackupId = options.backupId
    ? assertSafeSegment(options.backupId, "backupId")
    : `wsbkp-${randomUUID().replaceAll("-", "").slice(0, 16)}`
  const inputHash =
    options.inputHash ??
    sha256CanonicalJson({
      schemaVersion: SCHEMA_VERSION,
      ...(options.backupId ? { backupId: safeBackupId } : {}),
      ...(options.maxOutputBytes !== undefined
        ? { maxOutputBytes: options.maxOutputBytes }
        : {}),
    })

  // D03 Step 2: Check workspace-scoped idempotency BEFORE taking any snapshot or writing staging files!
  const existing = store.findOperationReceipt({
    scopeKey: WORKSPACE_SCOPE_SENTINEL,
    actorId: options.principal.actorId,
    operationName: "workspace.backup",
    idempotencyKey: options.idempotencyKey,
  })
  if (existing) {
    if (existing.inputHash !== inputHash) {
      throw new CoreStoreError(
        "IDEMPOTENCY_CONFLICT",
        `Idempotency key "${options.idempotencyKey}" was already used for "workspace.backup" with different input parameters.`,
        {
          details: {
            operationName: "workspace.backup",
            idempotencyKey: options.idempotencyKey,
          },
        },
      )
    }
    const output = WorkspaceBackupOutputSchema.parse(existing.result)
    const record = store.getWorkspaceBackupRecord(output.backupId)
    if (!record) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Replayed workspace backup record "${output.backupId}" is no longer present on disk.`,
        { details: { backupId: output.backupId } },
      )
    }
    const located = store.getAssetDiskPath(output.packageAsset.assetId)
    return {
      output,
      backupRecord: record,
      receipt: { ...existing, replayed: true },
      replayed: true,
      packageDiskPath: located?.diskPath ?? "",
    }
  }

  const stagingOpId = `wsbkp-stage-${safeBackupId}`.slice(0, 120)
  const stagingDir = stagingDirPath(store.paths.rootDir, stagingOpId)
  store.protectStagingOpId(stagingOpId)
  if (existsSync(stagingDir)) {
    forceRemoveTreeSync(stagingDir)
  }
  mkdirSync(stagingDir, { recursive: true })

  const stagedSnapshotPath = resolveContainedPath(
    stagingDir,
    WORKSPACE_BACKUP_SQLITE_PATH,
  )
  const packageFileName = `${safeBackupId}${WORKSPACE_BACKUP_FILE_EXTENSION}`
  const manifestFileName = WORKSPACE_BACKUP_MANIFEST_PATH
  const stagedTarPath = resolveContainedPath(stagingDir, packageFileName)
  const stagedManifestPath = resolveContainedPath(stagingDir, manifestFileName)

  let snapshot
  try {
    snapshot = store.captureWorkspaceBackupSnapshot({
      backupId: safeBackupId,
      stagedSnapshotPath,
    })
  } catch (err) {
    store.releaseStagingOpId(stagingOpId)
    forceRemoveTreeSync(stagingDir)
    throw err
  }

  try {
    // Optional deterministic test hook AFTER SQLite snapshot is frozen & CAS assets are GC-pinned
    if (options.faults?.onSnapshotFrozen) {
      await options.faults.onSnapshotFrozen({
        backupId: safeBackupId,
        workspaceId: store.workspaceId,
        pinnedAssetIds: snapshot.pinnedAssetIds,
        stagingDir,
        sqliteSnapshotPath: stagedSnapshotPath,
      })
    }

    if (options.signal?.aborted) {
      throw new CoreStoreError(
        "CANCELLED",
        "Workspace backup was cancelled before streaming began; zero backup files were published.",
        { details: { backupId: safeBackupId } },
      )
    }

    const createdAt = nowFn()
    const totalAssetBytes = snapshot.assets.reduce(
      (sum, a) => sum + a.byteLength,
      0,
    )
    const excludedTransientState = {
      stagingExcluded: true as const,
      derivedCacheExcluded: true as const,
      serviceLocksExcluded: true as const,
      hostLeasesAndCredentialsExcluded: true as const,
    }

    const manifestBody: WorkspaceBackupManifestBody = {
      schemaVersion: SCHEMA_VERSION,
      format: WORKSPACE_BACKUP_FORMAT_ID,
      formatVersion: WORKSPACE_BACKUP_FORMAT_VERSION,
      backupId: safeBackupId,
      createdAt,
      createdBy: options.principal.actorId,
      workspaceId: snapshot.workspaceId,
      sqliteSchemaVersion: snapshot.sqliteSchemaVersion,
      minCompatibleSchemaVersion: snapshot.minCompatibleSchemaVersion,
      sqliteSnapshotPath: WORKSPACE_BACKUP_SQLITE_PATH,
      sqliteSnapshotSha256: snapshot.sqliteSnapshotSha256,
      sqliteSnapshotBytes: snapshot.sqliteSnapshotBytes,
      assetCount: snapshot.assets.length,
      totalAssetBytes,
      assets: snapshot.assets.map((a) => ({
        assetId: a.assetId,
        sourceAssetIds: [...a.sourceAssetIds],
        sha256: a.sha256,
        byteLength: a.byteLength,
        mediaType: a.mediaType,
        archivePath: a.archivePath,
      })),
      inventorySummary: snapshot.inventorySummary,
      excludedTransientState,
      nonClinicalNotice: WORKSPACE_BACKUP_NON_CLINICAL_NOTICE,
    }

    const manifestDigestSha256 = computeManifestDigestSha256(
      manifestBody as unknown as Record<string, unknown>,
      createNodeSha256Hasher,
    )
    const manifest = WorkspaceBackupManifestSchema.parse({
      ...manifestBody,
      manifestDigestSha256,
    })

    const manifestJsonBytes = Buffer.from(
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    )
    const manifestJsonSha256 = sha256Bytes(manifestJsonBytes)

    const exactArchiveBytes = computePaxTarArchiveBytes([
      {
        path: WORKSPACE_BACKUP_MANIFEST_PATH,
        byteLength: manifestJsonBytes.byteLength,
      },
      {
        path: WORKSPACE_BACKUP_SQLITE_PATH,
        byteLength: snapshot.sqliteSnapshotBytes,
      },
      ...snapshot.assets.map((a) => ({
        path: a.archivePath,
        byteLength: a.byteLength,
      })),
    ])

    if (
      options.maxOutputBytes !== undefined &&
      exactArchiveBytes > options.maxOutputBytes
    ) {
      throw new CoreStoreError(
        "INSUFFICIENT_EXPORT_CAPACITY",
        `Required workspace backup size (${exactArchiveBytes} bytes) exceeds maxOutputBytes limit (${options.maxOutputBytes} bytes).`,
        {
          retryable: false,
          details: {
            reason: "MAX_OUTPUT_BYTES_EXCEEDED",
            backupId: safeBackupId,
            requiredBytes: exactArchiveBytes,
            availableBytes: options.maxOutputBytes,
          },
        },
      )
    }

    const totalRequiredDiskBytes =
      exactArchiveBytes + manifestJsonBytes.byteLength
    const availableDiskBytes =
      options.faults?.availableDiskBytesOverride !== undefined
        ? options.faults.availableDiskBytesOverride
        : getAvailableDiskBytes(store.paths.exportsDir)
    if (
      availableDiskBytes !== null &&
      totalRequiredDiskBytes > availableDiskBytes
    ) {
      throw new CoreStoreError(
        "INSUFFICIENT_EXPORT_CAPACITY",
        `Insufficient disk capacity for workspace backup "${safeBackupId}": requires ${totalRequiredDiskBytes} bytes, only ${availableDiskBytes} bytes available.`,
        {
          retryable: true,
          details: {
            reason: "INSUFFICIENT_DISK_SPACE",
            backupId: safeBackupId,
            requiredBytes: totalRequiredDiskBytes,
            availableBytes: availableDiskBytes,
          },
        },
      )
    }

    writeFileSync(stagedManifestPath, manifestJsonBytes)

    const sink = createFilePaxTarSink(stagedTarPath)
    const writer = new PaxTarStreamWriter({
      sink,
      maxOutputBytes: options.maxOutputBytes,
      signal: options.signal,
      defaultMtimeSeconds: Math.floor(Date.parse(createdAt) / 1000),
      faults: options.faults,
    })

    await writer.addBufferEntry({
      path: WORKSPACE_BACKUP_MANIFEST_PATH,
      bytes: manifestJsonBytes,
    })
    await writer.addFileEntry({
      path: WORKSPACE_BACKUP_SQLITE_PATH,
      filePath: stagedSnapshotPath,
      expectedByteLength: snapshot.sqliteSnapshotBytes,
      expectedSha256: snapshot.sqliteSnapshotSha256,
    })

    for (const asset of snapshot.assets) {
      if (options.signal?.aborted) {
        await sink.abort?.()
        throw new CoreStoreError(
          "CANCELLED",
          "Workspace backup cancelled mid-stream; staging cleaned and zero files published.",
          { details: { backupId: safeBackupId } },
        )
      }
      await writer.addFileEntry({
        path: asset.archivePath,
        filePath: asset.diskPath,
        expectedByteLength: asset.byteLength,
        expectedSha256: asset.sha256,
      })
    }

    const tarResult = await writer.finalize()

    // Run offline verifier on staged .msbackup.tar BEFORE atomic publish!
    const verified = await verifyWorkspaceBackup(stagedTarPath, { now: nowFn })
    if (!verified.report.ok) {
      const first = verified.report.issues[0]
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Staged workspace backup failed offline verification: ${first?.message ?? "unknown verification error"}`,
        {
          details: {
            backupId: safeBackupId,
            issueCount: verified.report.issues.length,
            firstIssueCode: first?.code,
          },
        },
      )
    }

    const committed = store.commitStagedWorkspaceBackup({
      actorId: options.principal.actorId,
      operationName: "workspace.backup",
      operationVersion: "1.0.0",
      idempotencyKey: options.idempotencyKey,
      inputHash,
      stagingOpId,
      backupId: safeBackupId,
      formatVersion: WORKSPACE_BACKUP_FORMAT_VERSION,
      sqliteSchemaVersion: snapshot.sqliteSchemaVersion,
      minCompatibleSchemaVersion: snapshot.minCompatibleSchemaVersion,
      nonClinicalNotice: WORKSPACE_BACKUP_NON_CLINICAL_NOTICE,
      packageFileName,
      packageExpectedSha256: tarResult.archiveSha256,
      packageExpectedByteLength: tarResult.totalBytesWritten,
      packageMediaType: WORKSPACE_BACKUP_MEDIA_TYPE,
      manifestFileName,
      manifestExpectedSha256: manifestJsonSha256,
      manifestExpectedByteLength: manifestJsonBytes.byteLength,
      sqliteSnapshotSha256: snapshot.sqliteSnapshotSha256,
      sqliteSnapshotBytes: snapshot.sqliteSnapshotBytes,
      manifestDigestSha256,
      inventorySummary: snapshot.inventorySummary,
      excludedTransientState,
      manifest,
      assertPublishAuthorized: options.assertPublishAuthorized,
      faults: options.faults?.storeFaults,
      buildResult: ({ packageAsset, manifestAsset, createdAt: committedAt }) =>
        WorkspaceBackupOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: store.workspaceId,
          backupId: safeBackupId,
          format: WORKSPACE_BACKUP_FORMAT_ID,
          formatVersion: WORKSPACE_BACKUP_FORMAT_VERSION,
          sqliteSchemaVersion: snapshot.sqliteSchemaVersion,
          minCompatibleSchemaVersion: snapshot.minCompatibleSchemaVersion,
          nonClinicalNotice: WORKSPACE_BACKUP_NON_CLINICAL_NOTICE,
          packageFileName,
          packageAsset,
          manifestFileName,
          manifestAsset,
          sqliteSnapshotSha256: snapshot.sqliteSnapshotSha256,
          sqliteSnapshotBytes: snapshot.sqliteSnapshotBytes,
          manifestDigestSha256,
          inventorySummary: snapshot.inventorySummary,
          excludedTransientState,
          createdAt: committedAt,
        }),
    })

    const output = WorkspaceBackupOutputSchema.parse(committed.output)
    const located = store.getAssetDiskPath(output.packageAsset.assetId)
    return {
      output,
      backupRecord: committed.backupRecord,
      receipt: committed.receipt,
      replayed: committed.replayed,
      packageDiskPath: located?.diskPath ?? "",
    }
  } catch (err) {
    forceRemoveTreeSync(stagingDir)
    throw err
  } finally {
    store.releaseWorkspaceBackupPins(safeBackupId)
    store.releaseStagingOpId(stagingOpId)
    if (existsSync(stagingDir)) {
      forceRemoveTreeSync(stagingDir)
    }
  }
}

// --- Strict Empty-Target Workspace Restore (AC2 & AC3) ---

function throwForBackupVerificationFailure(
  issues: readonly WorkspaceBackupVerifyIssue[],
): never {
  const errors = issues.filter((i) => i.severity === "error")
  const primary = errors[0] ?? issues[0]
  const code = primary?.code ?? "INVALID_CONTAINER"

  const details: Record<string, unknown> = {
    reason: code,
    issueCode: code,
    issueCount: errors.length || issues.length,
    issues: (errors.length > 0 ? errors : issues).slice(0, 15).map((i) => ({
      code: i.code,
      ...(i.path ? { path: i.path } : {}),
      ...(i.assetId ? { assetId: i.assetId } : {}),
      message: i.message,
    })),
  }

  if (code === "BACKUP_LIMIT_EXCEEDED") {
    throw new CoreStoreError(
      "LIMIT_EXCEEDED",
      primary?.message ?? "Workspace backup archive exceeds configured restore limits.",
      { retryable: false, details },
    )
  }
  if (
    code === "UNSUPPORTED_SCHEMA_VERSION" ||
    code === "UNSUPPORTED_SQLITE_SCHEMA_VERSION"
  ) {
    throw new CoreStoreError(
      "UNSUPPORTED_SCHEMA_VERSION",
      primary?.message ?? "Workspace backup uses an unsupported schema version.",
      { retryable: false, details },
    )
  }
  throw new CoreStoreError(
    "CORRUPT_ASSET",
    primary?.message ?? "Workspace backup archive failed integrity verification.",
    { retryable: false, details },
  )
}

function assertTargetDirStrictlyEmpty(
  targetWorkspaceDir: string,
  allowedEntries: ReadonlySet<string> = new Set(),
): void {
  if (!existsSync(targetWorkspaceDir)) {
    return
  }
  const st = statSync(targetWorkspaceDir)
  if (!st.isDirectory()) {
    throw new CoreStoreError(
      "TARGET_WORKSPACE_NOT_EMPTY",
      "Target workspace path already exists and is not an empty directory. Refusing to overwrite existing data.",
      {
        retryable: false,
        details: { reason: "TARGET_PATH_NOT_DIRECTORY" },
        suggestions: [
          "Provide a strictly empty or non-existent target directory for workspace.restore.",
        ],
      },
    )
  }
  const entries = readdirSync(targetWorkspaceDir).filter(
    (name) => !allowedEntries.has(name),
  )
  if (entries.length > 0) {
    throw new CoreStoreError(
      "TARGET_WORKSPACE_NOT_EMPTY",
      `Target workspace directory is not empty (${entries.length} existing item(s)). Refusing to overwrite existing workspace data.`,
      {
        retryable: false,
        details: {
          reason: "TARGET_WORKSPACE_NOT_EMPTY",
          existingEntryCount: entries.length,
        },
        suggestions: [
          "Choose a brand-new empty directory for workspace.restore; existing workspaces are never overwritten in place.",
        ],
      },
    )
  }
}

function assertSourceWorkspaceQuiesced(params: {
  readonly sourceWorkspaceDir?: string
  readonly sourceQuiesced?: boolean
  readonly activeMountedCanonicalDirs?: ReadonlySet<string>
  readonly isPidAlive: (pid: number) => boolean
}): { readonly canonicalSourceKey: string | null } {
  if (params.sourceQuiesced === false) {
    throw new CoreStoreError(
      "SOURCE_WORKSPACE_NOT_QUIESCED",
      "Source workspace is not quiesced (sourceQuiesced=false). Stop all writers on the source workspace before restoring.",
      {
        retryable: true,
        details: { reason: "SOURCE_QUIESCE_FLAG_FALSE" },
        suggestions: [
          "Shut down the source Core service cleanly via POST /v1/admin/shutdown (or SIGTERM) before migrating/restoring.",
        ],
      },
    )
  }

  if (!params.sourceWorkspaceDir) {
    return { canonicalSourceKey: null }
  }

  const { canonicalKey } = canonicalizeWorkspaceDir(params.sourceWorkspaceDir, {
    createIfMissing: false,
  })

  if (params.activeMountedCanonicalDirs?.has(canonicalKey)) {
    throw new CoreStoreError(
      "SOURCE_WORKSPACE_NOT_QUIESCED",
      "Source workspace is currently mounted and active in this Core service. Stop the source workspace before restoring.",
      {
        retryable: true,
        details: { reason: "SOURCE_WORKSPACE_MOUNTED_ACTIVE" },
        suggestions: [
          "Stop the running Core service hosting the source workspace before running workspace.restore.",
        ],
      },
    )
  }

  const lock = readWorkspaceLock(params.sourceWorkspaceDir)
  if (lock && params.isPidAlive(lock.pid)) {
    throw new CoreStoreError(
      "SOURCE_WORKSPACE_NOT_QUIESCED",
      `Source workspace is still held by active writer service ${lock.serviceId} (PID ${lock.pid}). Stop the source writer before restoring.`,
      {
        retryable: true,
        details: {
          reason: "SOURCE_WRITER_LOCK_ACTIVE",
          serviceId: lock.serviceId,
          pid: lock.pid,
          workspaceId: lock.workspaceId,
        },
        suggestions: [
          "Stop the running Core service on the source workspace cleanly before executing workspace.restore.",
        ],
      },
    )
  }

  const discovery = readWorkspaceDiscovery(params.sourceWorkspaceDir)
  if (discovery && params.isPidAlive(discovery.pid)) {
    throw new CoreStoreError(
      "SOURCE_WORKSPACE_NOT_QUIESCED",
      `Source workspace discovery record references live service ${discovery.serviceId} (PID ${discovery.pid}). Stop the source writer before restoring.`,
      {
        retryable: true,
        details: {
          reason: "SOURCE_DISCOVERY_ACTIVE",
          serviceId: discovery.serviceId,
          pid: discovery.pid,
          workspaceId: discovery.workspaceId,
        },
      },
    )
  }

  return { canonicalSourceKey: canonicalKey }
}

export interface RestoreWorkspaceFromBackupOptions {
  readonly principal: AuthPrincipal
  readonly expectedWorkspaceId?: string
  readonly requireWorkspaceScope?: boolean
  readonly allowedRestoreRoots?: readonly string[]
  readonly backupPath: string
  readonly targetWorkspaceDir: string
  readonly sourceWorkspaceDir?: string
  readonly sourceQuiesced?: boolean
  readonly activeMountedWorkspaceIds?: ReadonlySet<string>
  readonly activeMountedCanonicalDirs?: ReadonlySet<string>
  readonly maxRestoreBytes?: number
  readonly maxRestoreEntries?: number
  readonly isPidAlive?: (pid: number) => boolean
  readonly faults?: WorkspaceRestoreFaultHooks
  readonly now?: () => string
}

export async function restoreWorkspaceFromBackup(
  options: RestoreWorkspaceFromBackupOptions,
): Promise<WorkspaceRestoreOutput> {
  const nowFn = options.now ?? (() => new Date().toISOString())
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const maxRestoreBytes = options.maxRestoreBytes ?? DEFAULT_MAX_RESTORE_BYTES
  const maxRestoreEntries =
    options.maxRestoreEntries ?? DEFAULT_MAX_RESTORE_ENTRIES
  const expectedWorkspaceId = options.expectedWorkspaceId?.trim() || undefined

  // Precondition 1: Admin Permission, Workspace Scope & Allowed Restore Root Containment
  // (strictly BEFORE any filesystem mutation, lock/discovery probe, or empty-dir oracle!)
  assertWorkspaceRestoreAdminAuthorized({
    principal: options.principal,
    workspaceId: expectedWorkspaceId,
    requireWorkspaceScope: options.requireWorkspaceScope ?? false,
    allowedRestoreRoots: options.allowedRestoreRoots,
    targetWorkspaceDir: options.targetWorkspaceDir,
    sourceWorkspaceDir: options.sourceWorkspaceDir,
  })

  if (!options.targetWorkspaceDir || !options.targetWorkspaceDir.trim()) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "targetWorkspaceDir is required for workspace.restore.",
      { details: { field: "targetWorkspaceDir" } },
    )
  }

  let resolvedTarget = resolve(options.targetWorkspaceDir)
  let resolvedSourceWorkspaceDir = options.sourceWorkspaceDir
  if (options.allowedRestoreRoots !== undefined) {
    resolvedTarget = assertWorkspaceRestoreDirectoryWithinAllowedRoots(
      options.targetWorkspaceDir,
      options.allowedRestoreRoots,
      "targetWorkspaceDir",
    ).canonicalCandidate
    if (options.sourceWorkspaceDir?.trim()) {
      resolvedSourceWorkspaceDir =
        assertWorkspaceRestoreDirectoryWithinAllowedRoots(
          options.sourceWorkspaceDir,
          options.allowedRestoreRoots,
          "sourceWorkspaceDir",
        ).canonicalCandidate
    }
  }

  if (!existsSync(options.backupPath)) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      "Workspace backup archive file does not exist.",
    )
  }

  // Precondition 2: Source Quiesce Check
  const { canonicalSourceKey } = assertSourceWorkspaceQuiesced({
    sourceWorkspaceDir: resolvedSourceWorkspaceDir,
    sourceQuiesced: options.sourceQuiesced,
    activeMountedCanonicalDirs: options.activeMountedCanonicalDirs,
    isPidAlive,
  })

  const { canonicalDir: canonicalTargetDir, canonicalKey: canonicalTargetKey } =
    canonicalizeWorkspaceDir(resolvedTarget, { createIfMissing: false })

  if (canonicalSourceKey && canonicalSourceKey === canonicalTargetKey) {
    throw new CoreStoreError(
      "TARGET_WORKSPACE_NOT_EMPTY",
      "Target workspace directory cannot be the same directory as the source workspace.",
      { retryable: false, details: { reason: "TARGET_EQUALS_SOURCE" } },
    )
  }

  if (options.activeMountedCanonicalDirs?.has(canonicalTargetKey)) {
    throw new CoreStoreError(
      "TARGET_WORKSPACE_NOT_EMPTY",
      "Target workspace directory is currently mounted by a live Core service. Refusing to overwrite.",
      { retryable: false, details: { reason: "TARGET_MOUNTED_ACTIVE" } },
    )
  }

  // Precondition 3: Strict Empty Target Check (touching ZERO existing files!)
  const targetExistedBefore = existsSync(canonicalTargetDir)
  assertTargetDirStrictlyEmpty(canonicalTargetDir)

  // Precondition 4: Acquire canonical process-level exclusive lock on target directory
  let lockHandle: WorkspaceLockHandle | null = null
  const restoreId = randomUUID().replaceAll("-", "").slice(0, 12)
  const stagingDirName = `.restore-staging-${restoreId}`
  let stagingDir: string | null = null
  let publishedCommitted = false
  const createdTopLevelEntries = new Set<string>()

  const cleanupTargetOnFailure = (): void => {
    if (stagingDir && existsSync(stagingDir)) {
      forceRemoveTreeSync(stagingDir)
    }
    if (!publishedCommitted) {
      for (const entryName of createdTopLevelEntries) {
        const p = join(canonicalTargetDir, entryName)
        if (existsSync(p)) {
          forceRemoveTreeSync(p)
        }
      }
    }
    try {
      lockHandle?.release()
    } catch {
      // best-effort release
    }
    lockHandle = null
    // Remove empty .service dir created by restore lock so target returns strictly empty & retryable!
    const serviceDir = join(canonicalTargetDir, ".service")
    if (existsSync(serviceDir)) {
      try {
        if (readdirSync(serviceDir).length === 0) {
          forceRemoveTreeSync(serviceDir)
        }
      } catch {
        // ignore
      }
    }
    if (!targetExistedBefore && !publishedCommitted && existsSync(canonicalTargetDir)) {
      try {
        if (readdirSync(canonicalTargetDir).length === 0) {
          forceRemoveTreeSync(canonicalTargetDir)
        }
      } catch {
        // ignore
      }
    }
  }

  try {
    const lockResult = await acquireOrDiscoverWorkspaceLock({
      workspaceDir: canonicalTargetDir,
      serviceId: `restore-${restoreId}`,
      mode: "standalone",
      isPidAlive,
    })

    if (lockResult.status === "reused") {
      throw new CoreStoreError(
        "SERVICE_LOCK_CONFLICT",
        "Target workspace directory is already held by a live Core service. Refusing to restore.",
        {
          retryable: false,
          details: {
            reason: "TARGET_LOCK_HELD_BY_LIVE_SERVICE",
            serviceId: lockResult.discovery.serviceId,
            pid: lockResult.discovery.pid,
          },
        },
      )
    }
    lockHandle = lockResult.handle

    // Re-check emptiness AFTER acquiring exclusive lock (eliminates TOCTOU race!)
    assertTargetDirStrictlyEmpty(canonicalTargetDir, new Set([".service"]))

    // Precondition 5: Isolated staging + streaming extraction + full verification
    stagingDir = resolveContainedPath(canonicalTargetDir, stagingDirName)
    mkdirSync(stagingDir, { recursive: true })

    let openFd: number | null = null
    const seenExtractedPaths = new Set<string>()
    const closeOpenFd = (): void => {
      if (openFd !== null) {
        const fd = openFd
        openFd = null
        try {
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
      }
    }

    let scanResult
    try {
      scanResult = await scanPaxTarStream(
        createReadStream(options.backupPath, { highWaterMark: 1024 * 1024 }),
        {
          createSha256: createNodeSha256Hasher,
          captureContentPaths: new Set([WORKSPACE_BACKUP_MANIFEST_PATH]),
          maxCapturedContentBytes: DEFAULT_MAX_BACKUP_MANIFEST_BYTES,
          maxArchiveBytes: maxRestoreBytes,
          maxEntries: maxRestoreEntries,
          onEntryStart: ({ path: entryPath }) => {
            closeOpenFd()
            if (entryPath === WORKSPACE_BACKUP_MANIFEST_PATH) {
              return
            }
            if (!isSafeArchivePath(entryPath)) {
              return
            }
            const seenKey =
              process.platform === "win32" ? entryPath.toLowerCase() : entryPath
            if (seenExtractedPaths.has(seenKey)) {
              return
            }
            seenExtractedPaths.add(seenKey)
            const destPath = resolveContainedPath(
              stagingDir!,
              ...entryPath.split("/"),
            )
            try {
              mkdirSync(dirname(destPath), { recursive: true })
              openFd = openSync(destPath, "wx")
            } catch (fsErr) {
              if (
                isErrnoException(fsErr) &&
                (fsErr.code === "EEXIST" ||
                  fsErr.code === "ENOTDIR" ||
                  fsErr.code === "EISDIR" ||
                  fsErr.code === "ENAMETOOLONG" ||
                  fsErr.code === "EINVAL")
              ) {
                throw new CoreStoreError(
                  "CORRUPT_ASSET",
                  "Workspace backup archive contains duplicate or conflicting entry paths.",
                  {
                    retryable: false,
                    details: {
                      reason: "CONFLICTING_ARCHIVE_ENTRY",
                    },
                  },
                )
              }
              throw fsErr
            }
          },
          onEntryChunk: (_entryPath, chunk) => {
            if (openFd === null || chunk.byteLength === 0) return
            let off = 0
            while (off < chunk.byteLength) {
              const written = writeSync(openFd, chunk, off, chunk.byteLength - off)
              if (written <= 0) {
                throw new CoreStoreError(
                  "INTERNAL_ERROR",
                  "Short write while extracting staged workspace backup entry.",
                )
              }
              off += written
            }
          },
          onEntryEnd: () => {
            closeOpenFd()
          },
        },
      )
    } finally {
      closeOpenFd()
    }

    const containerIssues: WorkspaceBackupVerifyIssue[] = scanResult.issues.map(
      (i) => ({
        code:
          i.code === "UNSAFE_ARCHIVE_PATH"
            ? "UNSAFE_ARCHIVE_PATH"
            : i.code === "DUPLICATE_ARCHIVE_PATH"
              ? "DUPLICATE_ARCHIVE_PATH"
              : i.code === "IMPORT_LIMIT_EXCEEDED"
                ? "BACKUP_LIMIT_EXCEEDED"
                : "INVALID_CONTAINER",
        severity: i.severity,
        ...(i.path ? { path: i.path } : {}),
        message: i.message,
      }),
    )

    const manifestEntry = scanResult.entries.find(
      (e) => e.path === WORKSPACE_BACKUP_MANIFEST_PATH,
    )
    if (!manifestEntry || !manifestEntry.contentBytes) {
      throwForBackupVerificationFailure([
        ...containerIssues,
        {
          code: "MISSING_MANIFEST",
          severity: "error",
          path: WORKSPACE_BACKUP_MANIFEST_PATH,
          message: `Workspace backup archive is missing required "${WORKSPACE_BACKUP_MANIFEST_PATH}".`,
        },
      ])
    }

    let rawManifest: unknown
    try {
      rawManifest = JSON.parse(
        Buffer.from(manifestEntry.contentBytes).toString("utf8"),
      )
    } catch {
      throwForBackupVerificationFailure([
        ...containerIssues,
        {
          code: "INVALID_MANIFEST_JSON",
          severity: "error",
          path: WORKSPACE_BACKUP_MANIFEST_PATH,
          message: `Workspace backup "${WORKSPACE_BACKUP_MANIFEST_PATH}" is not valid JSON.`,
        },
      ])
    }

    const verified = verifyWorkspaceBackupManifest({
      rawManifest,
      archiveFiles: scanResult.entries.map((e) => ({
        path: e.path,
        sha256: e.sha256,
        byteLength: e.byteLength,
      })),
      archiveSha256: scanResult.archiveSha256,
      archiveByteLength: scanResult.archiveByteLength,
      maxSupportedSqliteSchemaVersion: CURRENT_STORE_SCHEMA_VERSION,
      containerIssues,
      createSha256: createNodeSha256Hasher,
      now: nowFn,
    })

    if (!verified.report.ok || !verified.manifest) {
      throwForBackupVerificationFailure(verified.report.issues)
    }
    const manifest = verified.manifest

    if (expectedWorkspaceId && manifest.workspaceId !== expectedWorkspaceId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Backup archive workspaceId ("${manifest.workspaceId}") does not match authorized restore workspaceId ("${expectedWorkspaceId}").`,
        {
          retryable: false,
          details: {
            reason: "RESTORE_WORKSPACE_ID_MISMATCH",
            expectedWorkspaceId,
            actualWorkspaceId: manifest.workspaceId,
            operationId: "workspace.restore",
          },
        },
      )
    }

    // Re-verify principal is authorized specifically for the backed-up workspaceId!
    assertWorkspaceRestoreAdminAuthorized({
      principal: options.principal,
      workspaceId: manifest.workspaceId,
    })

    // Verify the same workspaceId is NOT currently mounted/active in this Core service!
    if (options.activeMountedWorkspaceIds?.has(manifest.workspaceId)) {
      throw new CoreStoreError(
        "SOURCE_WORKSPACE_NOT_QUIESCED",
        `Workspace "${manifest.workspaceId}" is currently running and mounted in this Core service. Stop the active workspace before restoring.`,
        {
          retryable: true,
          details: {
            reason: "SAME_WORKSPACE_ID_ACTIVE",
            workspaceId: manifest.workspaceId,
          },
          suggestions: [
            "Shut down the active Core service hosting this workspace before restoring its backup.",
          ],
        },
      )
    }

    if (options.faults?.failAfterExtract) {
      throw new CoreStoreError(
        "WORKER_FAILED",
        "Simulated mid-restore interruption after staging extraction; staging cleaned and target left empty.",
        { retryable: true, details: { reason: "FAIL_AFTER_EXTRACT" } },
      )
    }

    // Deep SQLite verification inside isolated staging BEFORE publishing anything to target!
    const stagedSqlitePath = resolveContainedPath(
      stagingDir,
      WORKSPACE_BACKUP_SQLITE_PATH,
    )
    if (!existsSync(stagedSqlitePath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged SQLite snapshot is missing after extraction.",
      )
    }

    let probeDb: DatabaseSync | undefined
    try {
      probeDb = new DatabaseSync(stagedSqlitePath, { readOnly: true })
      const uvRow = probeDb.prepare("PRAGMA user_version").get() as
        | { user_version?: number }
        | undefined
      const actualUserVersion = Number(uvRow?.user_version ?? 0)
      if (actualUserVersion > CURRENT_STORE_SCHEMA_VERSION) {
        throw new CoreStoreError(
          "UNSUPPORTED_SCHEMA_VERSION",
          `Staged SQLite snapshot user_version ${actualUserVersion} exceeds supported version ${CURRENT_STORE_SCHEMA_VERSION}.`,
          {
            retryable: false,
            details: {
              databaseSchemaVersion: actualUserVersion,
              supportedSchemaVersion: CURRENT_STORE_SCHEMA_VERSION,
            },
          },
        )
      }
      if (actualUserVersion !== manifest.sqliteSchemaVersion) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Staged SQLite user_version (${actualUserVersion}) does not match backup manifest sqliteSchemaVersion (${manifest.sqliteSchemaVersion}).`,
          {
            retryable: false,
            details: {
              actualUserVersion,
              manifestSqliteSchemaVersion: manifest.sqliteSchemaVersion,
            },
          },
        )
      }

      const integrityRows = probeDb
        .prepare("PRAGMA integrity_check")
        .all() as Array<{ integrity_check?: string }>
      if (
        integrityRows.length !== 1 ||
        integrityRows[0]?.integrity_check !== "ok"
      ) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Staged SQLite backup database failed PRAGMA integrity_check before publish.",
          { retryable: false, details: { reason: "SQLITE_INTEGRITY_ERROR" } },
        )
      }

      const fkRows = probeDb.prepare("PRAGMA foreign_key_check").all() as unknown[]
      if (fkRows.length > 0) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Staged SQLite backup database failed PRAGMA foreign_key_check (${fkRows.length} violation(s)).`,
          { retryable: false, details: { reason: "FOREIGN_KEY_VIOLATION" } },
        )
      }

      const wsMetaRow = probeDb
        .prepare("SELECT value FROM workspace_meta WHERE key = 'workspace_id'")
        .get() as { value?: string } | undefined
      if (wsMetaRow?.value !== manifest.workspaceId) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Staged SQLite workspace_id ("${wsMetaRow?.value ?? ""}") does not match backup manifest workspaceId ("${manifest.workspaceId}").`,
          { retryable: false, details: { reason: "WORKSPACE_ID_MISMATCH" } },
        )
      }
    } catch (err) {
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged SQLite backup file could not be opened or verified as a valid SQLite database.",
        { retryable: false, cause: err },
      )
    } finally {
      try {
        probeDb?.close()
      } catch {
        // ignore close error
      }
    }

    if (options.faults?.failBeforePublish) {
      throw new CoreStoreError(
        "WORKER_FAILED",
        "Simulated mid-restore interruption immediately before atomic publish; staging cleaned and target left empty.",
        { retryable: true, details: { reason: "FAIL_BEFORE_PUBLISH" } },
      )
    }

    // Atomic Publish into Target Directory
    const stagedAssetsRoot = resolveContainedPath(stagingDir, "assets")
    const targetAssetsRoot = resolveContainedPath(canonicalTargetDir, "assets")
    const targetDbPath = resolveContainedPath(
      canonicalTargetDir,
      WORKSPACE_BACKUP_SQLITE_PATH,
    )

    for (const rel of ["staging", "cache", "exports"]) {
      createdTopLevelEntries.add(rel)
    }
    mkdirSync(resolveContainedPath(canonicalTargetDir, "staging"), {
      recursive: true,
    })
    mkdirSync(resolveContainedPath(canonicalTargetDir, "cache", "derived"), {
      recursive: true,
    })
    mkdirSync(resolveContainedPath(canonicalTargetDir, "exports"), {
      recursive: true,
    })

    createdTopLevelEntries.add("assets")
    if (existsSync(stagedAssetsRoot)) {
      renameSync(stagedAssetsRoot, targetAssetsRoot)
    } else {
      mkdirSync(resolveContainedPath(canonicalTargetDir, "assets", "sha256"), {
        recursive: true,
      })
    }

    if (options.faults?.failAfterAssetsMove) {
      throw new CoreStoreError(
        "WORKER_FAILED",
        "Simulated mid-publish crash after assets move; rolling back target directory cleanly.",
        { retryable: true, details: { reason: "FAIL_AFTER_ASSETS_MOVE" } },
      )
    }

    createdTopLevelEntries.add(WORKSPACE_BACKUP_SQLITE_PATH)
    renameSync(stagedSqlitePath, targetDbPath)

    // Remove staging directory immediately after atomic move
    forceRemoveTreeSync(stagingDir)
    stagingDir = null

    // Post-restore open, active-job reconciliation, and full verifyWorkspace()
    let restoredStore: WorkspaceStore | undefined
    let reconciledJobIds: string[] = []
    let reconciledExecutionIds: string[] = []
    let postRestoreInventory = manifest.inventorySummary
    let verifyOk = false

    try {
      restoredStore = WorkspaceStore.open({
        workspaceDir: canonicalTargetDir,
        now: nowFn,
      })
      const recoveredJobs = restoredStore.recoverInterruptedJobs()
      reconciledJobIds = recoveredJobs.map((j) => j.jobId)
      const recoveredExecs = restoredStore.recoverInterruptedExecutions()
      reconciledExecutionIds = recoveredExecs.map((r) => r.executionId)

      const verifyReport = restoredStore.verifyWorkspace()
      verifyOk = verifyReport.ok
      if (!verifyReport.ok) {
        const firstIssue = verifyReport.issues.find((i) => i.severity === "error")
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Restored workspace failed post-restore integrity verification: ${firstIssue?.message ?? "verifyWorkspace reported errors"}`,
          {
            retryable: false,
            details: {
              workspaceId: manifest.workspaceId,
              missingAssetCount: verifyReport.missingAssetCount,
              corruptAssetCount: verifyReport.corruptAssetCount,
            },
          },
        )
      }

      postRestoreInventory = restoredStore.getWorkspaceInventorySummary()
    } finally {
      try {
        restoredStore?.close()
      } catch {
        // ignore close error
      }
    }

    publishedCommitted = true

    // Release restore lock cleanly so a Core service can immediately mount the restored workspace
    try {
      lockHandle.release()
    } finally {
      lockHandle = null
    }
    const serviceDir = join(canonicalTargetDir, ".service")
    if (existsSync(serviceDir)) {
      try {
        if (readdirSync(serviceDir).length === 0) {
          forceRemoveTreeSync(serviceDir)
        }
      } catch {
        // ignore
      }
    }

    return WorkspaceRestoreOutputSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: manifest.workspaceId,
      backupId: manifest.backupId,
      format: manifest.format,
      formatVersion: manifest.formatVersion,
      sqliteSchemaVersion: manifest.sqliteSchemaVersion,
      manifestDigestSha256: manifest.manifestDigestSha256,
      archiveSha256: scanResult.archiveSha256,
      archiveByteLength: scanResult.archiveByteLength,
      sqliteSnapshotSha256: manifest.sqliteSnapshotSha256,
      sqliteSnapshotBytes: manifest.sqliteSnapshotBytes,
      restoredAssetCount: manifest.assetCount,
      restoredAssetBytes: manifest.totalAssetBytes,
      inventorySummary: manifest.inventorySummary,
      postRestoreInventory,
      reconciledJobIds,
      reconciledExecutionIds,
      activeHostLeasesInherited: 0,
      reauthRequired: true,
      verifyOk,
      restoredAt: nowFn(),
    })
  } catch (err) {
    cleanupTargetOnFailure()
    throw err
  }
}

// --- Core Operation Registrations (`workspace.backup`, `workspace.inspectBackup`, `workspace.restore`) ---

export function registerBuiltinWorkspaceBackupOperations(
  registry: OperationRegistry,
  options?: WorkspaceBackupOperationsOptions,
): OperationRegistry {
  const nowFn = options?.now ?? (() => new Date().toISOString())
  const allowedImportRoots = options?.allowedImportRoots ?? []
  const allowedRestoreRoots = options?.allowedRestoreRoots ?? []

  registry.register<WorkspaceBackupInput, WorkspaceBackupOutput>({
    id: "workspace.backup",
    version: "1.0.0",
    description:
      "Takes a point-in-time consistent online SQLite snapshot (VACUUM INTO) and pins all referenced immutable CAS assets against concurrent GC, packaging a verified streaming PAX TAR (.msbackup.tar) workspace backup with canonical manifest digest (workspace admin only).",
    inputSchema: WorkspaceBackupInputSchema,
    outputSchema: WorkspaceBackupOutputSchema,
    mode: "sync",
    effect: "workspace-admin",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
    ],
    idempotencyRequired: true,
    projectScoped: false,
    dedupScope: "workspace",
    isAdvertisedForPrincipal: (principal, workspaceId) =>
      !principal.commentGrantId &&
      !Array.isArray(principal.allowedSegments) &&
      hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN) &&
      hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE) &&
      (workspaceId !== undefined
        ? resolveAuthorizedProjectIds(principal, workspaceId) === "all"
        : principal.allowedProjects.includes("*")),
    assertAuthorized: ({ principal, workspaceId }) => {
      assertWorkspaceBackupAdminAuthorized({
        principal,
        workspaceId,
        operationId: "workspace.backup",
        requireWrite: true,
      })
    },
    async execute(
      input,
      ctx,
    ): Promise<SyncOperationWithReceiptResult<WorkspaceBackupOutput>> {
      const idempotencyKey =
        ctx.idempotencyKey ??
        `wsbkp-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const inputHash =
        ctx.inputHash ??
        sha256CanonicalJson({
          schemaVersion: input.schemaVersion,
          ...(input.backupId ? { backupId: input.backupId } : {}),
          ...(input.maxOutputBytes !== undefined
            ? { maxOutputBytes: input.maxOutputBytes }
            : {}),
        })

      const created = await createWorkspaceBackup(ctx.store, {
        principal: ctx.principal,
        backupId: input.backupId,
        idempotencyKey,
        inputHash,
        maxOutputBytes: input.maxOutputBytes,
        signal: ctx.signal,
        faults: options?.getBackupFaultHooks?.(),
        now: nowFn,
      })

      return {
        kind: "sync-with-receipt",
        output: created.output,
        receipt: created.receipt,
        replayed: created.replayed,
      }
    },
  })

  registry.register<WorkspaceInspectBackupInput, WorkspaceInspectBackupOutput>({
    id: "workspace.inspectBackup",
    version: "1.0.0",
    description:
      "Inspects a committed workspace backup by backupId, returning its manifest, inventory summary, SQLite snapshot digest, and admin-only downloadable AssetRefs.",
    inputSchema: WorkspaceInspectBackupInputSchema,
    outputSchema: WorkspaceInspectBackupOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
    ],
    idempotencyRequired: false,
    projectScoped: false,
    isAdvertisedForPrincipal: (principal, workspaceId) =>
      !principal.commentGrantId &&
      !Array.isArray(principal.allowedSegments) &&
      hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN) &&
      (workspaceId !== undefined
        ? resolveAuthorizedProjectIds(principal, workspaceId) === "all"
        : principal.allowedProjects.includes("*")),
    assertAuthorized: ({ principal, workspaceId }) => {
      assertWorkspaceBackupAdminAuthorized({
        principal,
        workspaceId,
        operationId: "workspace.inspectBackup",
        requireWrite: false,
      })
    },
    async execute(input, ctx) {
      const record = ctx.store.getWorkspaceBackupRecord(input.backupId)
      if (!record) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Workspace backup "${input.backupId}" does not exist.`,
          { details: { backupId: input.backupId } },
        )
      }
      return WorkspaceInspectBackupOutputSchema.parse(record)
    },
  })

  registry.register<WorkspaceRestoreInput, WorkspaceRestoreOutput>({
    id: "workspace.restore",
    version: "1.0.0",
    description:
      "Restores a verified .msbackup.tar workspace backup into a strictly empty target directory with exclusive lock, source quiesce check, PRAGMA integrity_check, post-restore job reconciliation, and zero existing-data overwrite (workspace admin only).",
    inputSchema: WorkspaceRestoreInputSchema,
    outputSchema: WorkspaceRestoreOutputSchema,
    mode: "sync",
    effect: "workspace-admin",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
    ],
    idempotencyRequired: false,
    projectScoped: false,
    dedupScope: "workspace",
    isAdvertisedForPrincipal: (principal, workspaceId) =>
      !principal.commentGrantId &&
      !Array.isArray(principal.allowedSegments) &&
      hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN) &&
      hasPrincipalPermission(principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE) &&
      (workspaceId !== undefined
        ? resolveAuthorizedProjectIds(principal, workspaceId) === "all"
        : principal.allowedProjects.includes("*")),
    assertAuthorized: ({ principal, workspaceId, rawInput }) => {
      const rawObj =
        rawInput !== null && typeof rawInput === "object"
          ? (rawInput as {
              workspaceId?: unknown
              targetWorkspaceDir?: unknown
              sourceWorkspaceDir?: unknown
            })
          : undefined
      const requestedWorkspaceId =
        typeof rawObj?.workspaceId === "string" && rawObj.workspaceId.trim()
          ? rawObj.workspaceId.trim()
          : principal.allowedWorkspaces.includes("*") &&
              principal.allowedProjects.includes("*")
            ? undefined
            : workspaceId
      assertWorkspaceRestoreAdminAuthorized({
        principal,
        workspaceId: requestedWorkspaceId,
        requireWorkspaceScope: true,
        rawInput,
        allowedImportRoots,
        allowedRestoreRoots,
        targetWorkspaceDir:
          typeof rawObj?.targetWorkspaceDir === "string"
            ? rawObj.targetWorkspaceDir
            : undefined,
        sourceWorkspaceDir:
          typeof rawObj?.sourceWorkspaceDir === "string"
            ? rawObj.sourceWorkspaceDir
            : undefined,
      })
    },
    async execute(input, ctx) {
      let resolvedBackupPath: string
      if (input.source.kind === "backupPath") {
        assertDirectoryPathWithinAllowedRoots(
          input.source.backupPath,
          allowedImportRoots,
        )
        resolvedBackupPath = resolve(input.source.backupPath)
      } else {
        const staged = activeStagedBackups.get(input.source.stagedBackupId)
        if (!staged || !existsSync(staged.backupFilePath)) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Staged workspace backup "${input.source.stagedBackupId}" was not found or has already expired.`,
            { details: { stagedBackupId: input.source.stagedBackupId } },
          )
        }
        if (staged.actorId !== ctx.principal.actorId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            "Staged workspace backup belongs to a different principal.",
          )
        }
        if (staged.archiveSha256 !== input.source.archiveSha256) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            "Staged workspace backup SHA-256 does not match declared archiveSha256.",
          )
        }
        resolvedBackupPath = staged.backupFilePath
      }

      const expectedWorkspaceId =
        input.workspaceId?.trim() ||
        (ctx.principal.allowedWorkspaces.includes("*") &&
        ctx.principal.allowedProjects.includes("*")
          ? undefined
          : ctx.workspaceId)

      const activeScope = options?.getActiveWorkspaceScope?.()
      return restoreWorkspaceFromBackup({
        principal: ctx.principal,
        expectedWorkspaceId,
        requireWorkspaceScope: true,
        allowedRestoreRoots,
        backupPath: resolvedBackupPath,
        targetWorkspaceDir: input.targetWorkspaceDir,
        sourceWorkspaceDir: input.sourceWorkspaceDir,
        sourceQuiesced: input.sourceQuiesced,
        activeMountedWorkspaceIds: activeScope?.workspaceIds,
        activeMountedCanonicalDirs: activeScope?.canonicalDirs,
        maxRestoreBytes: input.maxRestoreBytes,
        maxRestoreEntries: input.maxRestoreEntries,
        faults: options?.getRestoreFaultHooks?.(),
        now: nowFn,
      })
    },
  })

  return registry
}
