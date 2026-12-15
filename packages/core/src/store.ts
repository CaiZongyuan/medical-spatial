import { randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AppliedMigration,
  type ArtifactKind,
  ArtifactKindSchema,
  type ArtifactRecord,
  ArtifactRecordSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  type AssetRef,
  AssetRefSchema,
  type JobStatus,
  JobStatusSchema,
  type OperationReceipt,
  OperationReceiptSchema,
  type OperationReceiptStatus,
  type ProjectRecord,
  ProjectRecordSchema,
  type Provenance,
  ProvenanceSchema,
  type RegularGrid,
  type RevisionAssetBinding,
  type RevisionRecord,
  RevisionRecordSchema,
  SCHEMA_VERSION,
  type ServiceRecoverySummary,
  ServiceRecoverySummarySchema,
  type SpatialReference,
  SpatialReferenceSchema,
  type SqliteConfigSnapshot,
  type StoreGcReport,
  StoreGcReportSchema,
  type StoreVerifyIssue,
  type StoreVerifyReport,
  StoreVerifyReportSchema,
  type VolumePayload,
  VolumePayloadSchema,
  type WorkspaceEvent,
  WorkspaceEventSchema,
  type WorkspaceInfo,
  WorkspaceInfoSchema,
} from "@medical-spatial/contracts"
import {
  SpatialValidationError,
  describeVolumeArray,
  validateRegularGrid,
} from "@medical-spatial/spatial"
import { sha256Bytes, sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError, isErrnoException } from "./errors.js"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  assertExistingDbVersionSupported,
  configureSqlitePragmas,
  runForwardMigrations,
} from "./migrations.js"
import {
  WORKSPACE_LAYOUT,
  type WorkspacePaths,
  assertSafeSegment,
  assetDiskPath,
  assetIdFromSha256,
  assetRelativeRef,
  ensureWorkspaceLayout,
  resolveContainedPath,
  resolveExistingWorkspaceDbPath,
  stagingDirPath,
} from "./paths.js"

export const CORE_ENGINE_VERSION = "0.1.0" as const
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i
const SHA256_RE = /^[0-9a-f]{64}$/
const ACTIVE_JOB_STATUSES: readonly JobStatus[] = [
  "queued",
  "running",
  "validating",
  "cancelling",
]

export interface StoreFaultHooks {
  failAfterStage?: boolean
  failAfterRename?: boolean
  failAfterCommit?: boolean
  simulateEnospc?: boolean
}

export interface OpenWorkspaceStoreOptions {
  workspaceDir: string
  workspaceId?: string
  targetSchemaVersion?: number
  now?: () => string
}

export interface PutVolumeInput {
  projectId: string
  artifactId?: string
  name: string
  actorId: string
  idempotencyKey: string
  grid: RegularGrid
  bytes: Uint8Array
  mediaType?: string
  expectedSha256?: string
  expectedByteLength?: number
  parentRevision?: number | null
  expectedLatestRevision?: number
  restoredFrom?: ArtifactRef | null
  sources?: ArtifactRef[]
  rescaleSlope?: number
  rescaleIntercept?: number
  intensityUnit?: string
  metadata?: Record<string, unknown>
  operationVersion?: string
}

export interface PutArtifactInput {
  projectId: string
  artifactId?: string
  kind: ArtifactKind
  name: string
  actorId: string
  idempotencyKey: string
  operationName: string
  operationVersion?: string
  bytes: Uint8Array
  mediaType: string
  assetRole?: string
  expectedSha256?: string
  expectedByteLength?: number
  parentRevision?: number | null
  expectedLatestRevision?: number
  restoredFrom?: ArtifactRef | null
  sources?: ArtifactRef[]
  spatial?: SpatialReference
  payload: Record<string, unknown>
}

export interface PutRevisionResult {
  receipt: OperationReceipt
  revision: RevisionRecord
  replayed: boolean
}

export interface ReadAssetResult {
  asset: AssetRef
  bytes: Uint8Array
}

export interface GcOptions {
  dryRun?: boolean
  stagingMaxAgeMs?: number
}

export interface RegisterJobInput {
  jobId?: string
  projectId: string
  operationName: string
  status?: JobStatus
  stagingOpId?: string | null
  pinnedAssetIds?: string[]
  input?: Record<string, unknown> | null
}

export interface PinBackupAssetInput {
  pinId?: string
  backupId: string
  assetId: string
  expiresAt?: string | null
}

interface RawOperationRow {
  operation_id: string
  workspace_id: string
  project_id: string
  actor_id: string
  operation_name: string
  operation_version: string
  idempotency_key: string
  input_hash: string
  status: "succeeded" | "failed"
  artifact_id: string | null
  artifact_revision: number | null
  result_json: string | null
  error_json: string | null
  created_at: string
  completed_at: string
}

interface RawRevisionRow {
  artifact_id: string
  revision: number
  workspace_id: string
  project_id: string
  kind: string
  name: string
  parent_revision: number | null
  restored_from_artifact_id?: string | null
  restored_from_revision?: number | null
  spatial_json: string | null
  payload_json: string
  provenance_json: string
  content_sha256: string
  created_at: string
}

function validateMediaType(mediaType: string): string {
  const trimmed = mediaType.trim()
  if (!MEDIA_TYPE_RE.test(trimmed)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Invalid mediaType: expected RFC-style type/subtype token.",
      { details: { field: "mediaType" } },
    )
  }
  return trimmed
}

function normalizeSha256(value: string, field: string): string {
  const normalized = value.trim().toLowerCase()
  if (!SHA256_RE.test(normalized)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Invalid ${field}: expected a 64-character lowercase hexadecimal SHA-256 digest.`,
      { details: { field } },
    )
  }
  return normalized
}

function writeFileDurably(filePath: string, bytes: Uint8Array): void {
  const fd = openSync(filePath, "wx")
  try {
    let offset = 0
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset)
      if (written <= 0) {
        throw new Error("Short write to staging file.")
      }
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function tryRemoveDir(dirPath: string): void {
  try {
    rmSync(dirPath, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

function pruneEmptyParentShardDirs(assetsRootDir: string, filePath: string): void {
  try {
    const shard2 = join(filePath, "..")
    if (existsSync(shard2) && readdirSync(shard2).length === 0) {
      rmSync(shard2, { recursive: true, force: true })
      const shard1 = join(shard2, "..")
      if (
        shard1 !== assetsRootDir &&
        existsSync(shard1) &&
        readdirSync(shard1).length === 0
      ) {
        rmSync(shard1, { recursive: true, force: true })
      }
    }
  } catch {
    // best-effort shard directory cleanup
  }
}

export class WorkspaceStore {
  readonly workspaceId: string
  readonly paths: WorkspacePaths
  readonly sqliteConfig: SqliteConfigSnapshot
  readonly appliedMigrations: readonly AppliedMigration[]
  readonly createdAt: string

  private readonly db: DatabaseSync
  private readonly nowFn: () => string
  private readonly schemaUserVersion: number
  private closed = false

  private constructor(params: {
    workspaceId: string
    createdAt: string
    paths: WorkspacePaths
    db: DatabaseSync
    sqliteConfig: SqliteConfigSnapshot
    appliedMigrations: AppliedMigration[]
    schemaUserVersion: number
    nowFn: () => string
  }) {
    this.workspaceId = params.workspaceId
    this.createdAt = params.createdAt
    this.paths = params.paths
    this.db = params.db
    this.sqliteConfig = params.sqliteConfig
    this.appliedMigrations = params.appliedMigrations
    this.schemaUserVersion = params.schemaUserVersion
    this.nowFn = params.nowFn
  }

  static open(options: OpenWorkspaceStoreOptions): WorkspaceStore {
    const nowFn = options.now ?? (() => new Date().toISOString())
    const maxVersion =
      options.targetSchemaVersion ?? CURRENT_STORE_SCHEMA_VERSION

    // Check existing database version read-only BEFORE opening read-write so an
    // unknown future database (e.g. user_version = 99) is left completely untouched.
    const existingDbPath = resolveExistingWorkspaceDbPath(options.workspaceDir)
    assertExistingDbVersionSupported(existingDbPath, CURRENT_STORE_SCHEMA_VERSION)

    const paths = ensureWorkspaceLayout(options.workspaceDir)
    const db = new DatabaseSync(paths.dbPath)

    try {
      const pragmaSnapshot = configureSqlitePragmas(db)
      const migrationResult = runForwardMigrations(db, {
        targetVersion: maxVersion,
        now: nowFn,
      })

      const sqliteConfig: SqliteConfigSnapshot = {
        ...pragmaSnapshot,
        schemaUserVersion: migrationResult.currentVersion,
      }

      const now = nowFn()
      const metaMap = new Map<string, string>()
      const metaRows = db
        .prepare("SELECT key, value FROM workspace_meta")
        .all() as Array<{ key: string; value: string }>
      for (const row of metaRows) {
        metaMap.set(row.key, row.value)
      }

      let workspaceId = metaMap.get("workspace_id")
      let createdAt = metaMap.get("created_at")
      if (!workspaceId) {
        workspaceId = options.workspaceId
          ? assertSafeSegment(options.workspaceId, "workspaceId")
          : `ws-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      }
      if (!createdAt) {
        createdAt = now
      }

      db.exec("BEGIN IMMEDIATE;")
      try {
        const upsertMeta = db.prepare(
          "INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        upsertMeta.run("workspace_id", workspaceId)
        upsertMeta.run("created_at", createdAt)
        upsertMeta.run("sqlite.journal_mode", sqliteConfig.journalMode)
        upsertMeta.run("sqlite.synchronous", sqliteConfig.synchronousMode)
        upsertMeta.run(
          "sqlite.foreign_keys",
          sqliteConfig.foreignKeysEnabled ? "ON" : "OFF",
        )
        upsertMeta.run(
          "sqlite.busy_timeout_ms",
          String(sqliteConfig.busyTimeoutMs),
        )
        upsertMeta.run(
          "sqlite.schema_user_version",
          String(sqliteConfig.schemaUserVersion),
        )
        db.exec("COMMIT;")
      } catch (err) {
        try {
          db.exec("ROLLBACK;")
        } catch {
          // ignore
        }
        throw err
      }

      return new WorkspaceStore({
        workspaceId,
        createdAt,
        paths,
        db,
        sqliteConfig,
        appliedMigrations: migrationResult.allMigrations,
        schemaUserVersion: migrationResult.currentVersion,
        nowFn,
      })
    } catch (err) {
      try {
        db.close()
      } catch {
        // ignore close error on init failure
      }
      throw err
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "WorkspaceStore handle has already been closed.",
      )
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  getWorkspaceInfo(): WorkspaceInfo {
    this.assertOpen()
    return WorkspaceInfoSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      createdAt: this.createdAt,
      sqlite: this.sqliteConfig,
      appliedMigrations: [...this.appliedMigrations],
      layout: WORKSPACE_LAYOUT,
    })
  }

  createProject(input: { projectId?: string; name: string }): ProjectRecord {
    this.assertOpen()
    const projectId = input.projectId
      ? assertSafeSegment(input.projectId, "projectId")
      : `proj-${randomUUID().replaceAll("-", "").slice(0, 12)}`
    const name = input.name.trim()
    if (!name) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Project name must be a non-empty string.",
      )
    }

    const existing = this.getProject(projectId)
    if (existing) {
      throw new CoreStoreError(
        "REVISION_CONFLICT",
        `Project "${projectId}" already exists.`,
        { details: { projectId } },
      )
    }

    const now = this.nowFn()
    this.db.exec("BEGIN IMMEDIATE;")
    try {
      this.db
        .prepare(
          "INSERT INTO projects (project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(projectId, name, now, now)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    return ProjectRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      projectId,
      name,
      createdAt: now,
      updatedAt: now,
    })
  }

  ensureProject(projectId: string, name?: string): ProjectRecord {
    this.assertOpen()
    const safeId = assertSafeSegment(projectId, "projectId")
    const existing = this.getProject(safeId)
    if (existing) return existing
    return this.createProject({
      projectId: safeId,
      name: name?.trim() || safeId,
    })
  }

  getProject(projectId: string): ProjectRecord | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        "SELECT project_id, name, created_at, updated_at FROM projects WHERE project_id = ?",
      )
      .get(projectId) as
      | {
          project_id: string
          name: string
          created_at: string
          updated_at: string
        }
      | undefined
    if (!row) return null
    return ProjectRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      projectId: row.project_id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  listProjects(): ProjectRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        "SELECT project_id, name, created_at, updated_at FROM projects ORDER BY created_at ASC, project_id ASC",
      )
      .all() as Array<{
      project_id: string
      name: string
      created_at: string
      updated_at: string
    }>
    return rows.map((row) =>
      ProjectRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId: row.project_id,
        name: row.name,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    )
  }

  putVolume(
    input: PutVolumeInput,
    faults?: StoreFaultHooks,
  ): PutRevisionResult {
    this.assertOpen()

    let validGrid: RegularGrid
    let arrayDescriptor
    try {
      validGrid = validateRegularGrid(input.grid)
      arrayDescriptor = describeVolumeArray(validGrid)
    } catch (err) {
      if (err instanceof SpatialValidationError) {
        throw new CoreStoreError(err.code, err.message, {
          retryable: err.retryable,
          details: err.details,
          suggestions: err.suggestions,
          cause: err,
        })
      }
      throw err
    }

    if (input.bytes.byteLength !== arrayDescriptor.byteLength) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Volume payload byteLength ${input.bytes.byteLength} does not match RegularGrid expected byteLength ${arrayDescriptor.byteLength}.`,
        {
          details: {
            actualByteLength: input.bytes.byteLength,
            expectedByteLength: arrayDescriptor.byteLength,
            dimensionsXYZ: validGrid.dimensionsXYZ,
            dtype: validGrid.dtype,
          },
          suggestions: [
            "Ensure raw volume bytes match shapeZYX * dtype byte size in little-endian X-fastest order.",
          ],
        },
      )
    }

    const volumePayload: VolumePayload = VolumePayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "volume",
      grid: validGrid,
      arrayDescriptor,
      ...(input.rescaleSlope !== undefined
        ? { rescaleSlope: input.rescaleSlope }
        : {}),
      ...(input.rescaleIntercept !== undefined
        ? { rescaleIntercept: input.rescaleIntercept }
        : {}),
      ...(input.intensityUnit ? { intensityUnit: input.intensityUnit } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    })

    return this.putArtifact(
      {
        projectId: input.projectId,
        artifactId: input.artifactId,
        kind: "volume",
        name: input.name,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        operationName: "volume.put",
        operationVersion: input.operationVersion ?? "1.0.0",
        bytes: input.bytes,
        mediaType: input.mediaType ?? "application/octet-stream",
        assetRole: "volume-data",
        expectedSha256: input.expectedSha256,
        expectedByteLength:
          input.expectedByteLength ?? arrayDescriptor.byteLength,
        parentRevision: input.parentRevision ?? null,
        expectedLatestRevision: input.expectedLatestRevision,
        restoredFrom: input.restoredFrom ?? null,
        sources: input.sources ?? [],
        spatial: validGrid.spatial,
        payload: volumePayload as Record<string, unknown>,
      },
      faults,
    )
  }

  putArtifact(
    input: PutArtifactInput,
    faults?: StoreFaultHooks,
  ): PutRevisionResult {
    this.assertOpen()

    const projectId = assertSafeSegment(input.projectId, "projectId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const kind = ArtifactKindSchema.parse(input.kind)
    const name = input.name.trim()
    if (!name) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Artifact name must be a non-empty string.",
      )
    }
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationName = input.operationName.trim()
    if (!operationName) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "operationName must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const mediaType = validateMediaType(input.mediaType)
    const assetRole = assertSafeSegment(input.assetRole ?? "primary", "assetRole")

    const requestedArtifactId = input.artifactId
      ? assertSafeSegment(input.artifactId, "artifactId")
      : undefined

    const parentRevision = input.parentRevision ?? null
    if (
      parentRevision !== null &&
      (!Number.isInteger(parentRevision) || parentRevision < 1)
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "parentRevision must be a positive integer or null.",
      )
    }

    const restoredFrom = input.restoredFrom
      ? ArtifactRefSchema.parse(input.restoredFrom)
      : null
    const sources = (input.sources ?? []).map((src) =>
      ArtifactRefSchema.parse(src),
    )
    const spatial = input.spatial
      ? SpatialReferenceSchema.parse(input.spatial)
      : undefined

    const expectedSha256 =
      input.expectedSha256 !== undefined
        ? normalizeSha256(input.expectedSha256, "expectedSha256")
        : undefined
    const expectedByteLength = input.expectedByteLength
    if (
      expectedByteLength !== undefined &&
      (!Number.isInteger(expectedByteLength) || expectedByteLength < 0)
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "expectedByteLength must be a non-negative integer.",
      )
    }

    const callerBytesSha256 = sha256Bytes(input.bytes)
    const parametersHash = sha256CanonicalJson({
      projectId,
      artifactId: requestedArtifactId ?? null,
      kind,
      name,
      parentRevision,
      restoredFrom,
      sources,
      mediaType,
      assetRole,
      spatial: spatial ?? null,
      payload: input.payload,
    })
    const inputHash = sha256CanonicalJson({
      operationName,
      operationVersion,
      parametersHash,
      bytesSha256: callerBytesSha256,
      byteLength: input.bytes.byteLength,
    })

    // Reject obvious expected-length/checksum mismatch before staging/idempotency replay
    // so corrupted uploads always fail explicitly and never mutate heads.
    if (
      expectedByteLength !== undefined &&
      input.bytes.byteLength !== expectedByteLength
    ) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Incoming payload byteLength ${input.bytes.byteLength} does not match expectedByteLength ${expectedByteLength}.`,
        {
          details: {
            actualByteLength: input.bytes.byteLength,
            expectedByteLength,
          },
        },
      )
    }

    if (expectedSha256 && callerBytesSha256 !== expectedSha256) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Incoming payload SHA-256 digest does not match expectedSha256.",
        {
          details: {
            expectedSha256,
            actualSha256: callerBytesSha256,
          },
          suggestions: [
            "Verify source file integrity and recompute the SHA-256 checksum before retrying.",
          ],
        },
      )
    }

    // Fast-path idempotency check (D03): if exact receipt already committed, return it
    // without touching staging or creating duplicate revisions/events.
    const existingReceipt = this.findOperationReceiptRow({
      projectId,
      actorId,
      operationName,
      idempotencyKey,
    })
    if (existingReceipt) {
      return this.resolveExistingReceipt(existingReceipt, inputHash)
    }

    // Stage incoming payload inside workspace-confined staging/<opId>/payload.tmp
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const stageDir = stagingDirPath(this.paths.rootDir, operationId)
    const stagedPayloadPath = resolveContainedPath(
      this.paths.rootDir,
      "staging",
      operationId,
      "payload.tmp",
    )
    const stageMetaPath = resolveContainedPath(
      this.paths.rootDir,
      "staging",
      operationId,
      "stage.json",
    )

    mkdirSync(stageDir, { recursive: true })
    const startedAt = this.nowFn()

    try {
      writeFileSync(
        stageMetaPath,
        JSON.stringify({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          operationName,
          projectId,
          mediaType,
          createdAt: startedAt,
        }),
        "utf8",
      )

      if (faults?.simulateEnospc) {
        const partial = input.bytes.subarray(
          0,
          Math.min(16, input.bytes.byteLength),
        )
        if (partial.byteLength > 0) {
          writeFileDurably(stagedPayloadPath, partial)
        }
        const enospc = Object.assign(
          new Error("ENOSPC: no space left on device, write"),
          { code: "ENOSPC" },
        )
        throw enospc
      }

      writeFileDurably(stagedPayloadPath, input.bytes)
    } catch (err) {
      tryRemoveDir(stageDir)
      if (isErrnoException(err) && err.code === "ENOSPC") {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          "Storage write failed during staging: insufficient disk space (ENOSPC).",
          {
            retryable: true,
            details: { errno: "ENOSPC", stage: "staging" },
            suggestions: [
              "Free disk space or run store GC to reclaim unreferenced files, then retry with the same idempotencyKey.",
            ],
            cause: err,
          },
        )
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to write incoming asset payload to staging area.",
        { retryable: true, cause: err },
      )
    }

    // Independently verify staged file length and SHA-256 directly from disk
    const stagedStat = statSync(stagedPayloadPath)
    const verifiedBytes = readFileSync(stagedPayloadPath)
    const verifiedByteLength = stagedStat.size
    const verifiedSha256 = sha256Bytes(verifiedBytes)

    if (
      verifiedByteLength !== verifiedBytes.byteLength ||
      verifiedByteLength !== input.bytes.byteLength ||
      (expectedByteLength !== undefined &&
        verifiedByteLength !== expectedByteLength)
    ) {
      tryRemoveDir(stageDir)
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged asset byte length failed independent verification.",
        {
          details: {
            verifiedByteLength,
            expectedByteLength: expectedByteLength ?? input.bytes.byteLength,
          },
        },
      )
    }

    if (expectedSha256 && verifiedSha256 !== expectedSha256) {
      tryRemoveDir(stageDir)
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged asset SHA-256 digest does not match expectedSha256.",
        {
          details: {
            expectedSha256,
            actualSha256: verifiedSha256,
          },
          suggestions: [
            "Verify source file integrity and recompute the SHA-256 checksum before retrying.",
          ],
        },
      )
    }

    if (faults?.failAfterStage) {
      // Intentionally leave staging/<operationId>/ on disk to simulate hard crash after staging.
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Injected crash fault immediately after staging.",
        {
          retryable: true,
          details: { faultPoint: "after_stage", operationId },
        },
      )
    }

    // Same-filesystem atomic rename into assets/sha256/<ab>/<cd>/<sha256>
    const targetAssetPath = assetDiskPath(this.paths.rootDir, verifiedSha256)
    const targetParentDir = resolveContainedPath(
      this.paths.rootDir,
      "assets",
      "sha256",
      verifiedSha256.slice(0, 2),
      verifiedSha256.slice(2, 4),
    )
    mkdirSync(targetParentDir, { recursive: true })

    if (existsSync(targetAssetPath)) {
      // Content-addressed dedup: verify existing physical asset is intact before reusing.
      const existingBytes = readFileSync(targetAssetPath)
      const existingSha = sha256Bytes(existingBytes)
      if (
        existingBytes.byteLength !== verifiedByteLength ||
        existingSha !== verifiedSha256
      ) {
        tryRemoveDir(stageDir)
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Existing content-addressed asset on disk failed integrity check during deduplication.",
          {
            details: {
              expectedSha256: verifiedSha256,
              actualSha256: existingSha,
            },
          },
        )
      }
      unlinkSync(stagedPayloadPath)
    } else {
      try {
        renameSync(stagedPayloadPath, targetAssetPath)
      } catch (err) {
        // Handle rare concurrent writer creating the same immutable content-addressed file
        if (existsSync(targetAssetPath)) {
          const existingBytes = readFileSync(targetAssetPath)
          if (
            existingBytes.byteLength === verifiedByteLength &&
            sha256Bytes(existingBytes) === verifiedSha256
          ) {
            unlinkSync(stagedPayloadPath)
          } else {
            tryRemoveDir(stageDir)
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              "Existing content-addressed asset failed checksum after concurrent rename.",
              { cause: err },
            )
          }
        } else {
          tryRemoveDir(stageDir)
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Atomic same-filesystem rename from staging to asset store failed.",
            { retryable: true, cause: err },
          )
        }
      }
    }

    // Staging file has been moved or deduplicated; remove empty staging wrapper dir
    tryRemoveDir(stageDir)

    if (faults?.failAfterRename) {
      // Intentionally abort BEFORE SQLite commit so the file remains an unreferenced orphan asset.
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Injected crash fault after atomic rename and before SQLite commit.",
        {
          retryable: true,
          details: {
            faultPoint: "after_rename",
            operationId,
            sha256: verifiedSha256,
          },
        },
      )
    }

    // Single atomic SQLite transaction: assets, artifacts, revisions, revision_assets,
    // source_edges, operations (idempotency receipt), and monotonic events.
    const assetId = assetIdFromSha256(verifiedSha256)
    const committedAt = this.nowFn()
    let committedArtifactId = ""
    let committedRevisionNumber = 0
    let committedReceipt: OperationReceipt | undefined
    let committedRevision: RevisionRecord | undefined

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      // Re-check idempotency inside transaction for concurrency safety
      const txExisting = this.findOperationReceiptRow({
        projectId,
        actorId,
        operationName,
        idempotencyKey,
      })
      if (txExisting) {
        this.db.exec("ROLLBACK;")
        return this.resolveExistingReceipt(txExisting, inputHash)
      }

      const projectRow = this.db
        .prepare("SELECT project_id FROM projects WHERE project_id = ?")
        .get(projectId) as { project_id: string } | undefined
      if (!projectRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${projectId}" does not exist in this workspace.`,
          {
            details: { projectId },
            suggestions: ["Create the project before writing artifacts into it."],
          },
        )
      }

      for (const src of sources) {
        const srcRow = this.db
          .prepare(
            "SELECT artifact_id, project_id FROM revisions WHERE artifact_id = ? AND revision = ?",
          )
          .get(src.id, src.revision) as
          | { artifact_id: string; project_id: string }
          | undefined
        if (!srcRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Source revision ${src.id}@${src.revision} does not exist.`,
            { details: { source: src } },
          )
        }
      }

      if (restoredFrom) {
        const restoreRow = this.db
          .prepare(
            "SELECT artifact_id FROM revisions WHERE artifact_id = ? AND revision = ?",
          )
          .get(restoredFrom.id, restoredFrom.revision) as
          | { artifact_id: string }
          | undefined
        if (!restoreRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `restoredFrom target ${restoredFrom.id}@${restoredFrom.revision} does not exist.`,
            { details: { restoredFrom } },
          )
        }
      }

      // Deduplicate asset row by sha256
      const existingAssetRow = this.db
        .prepare(
          "SELECT asset_id, byte_length FROM assets WHERE sha256 = ?",
        )
        .get(verifiedSha256) as
        | { asset_id: string; byte_length: number }
        | undefined

      const canonicalAssetId = existingAssetRow?.asset_id ?? assetId
      if (existingAssetRow) {
        if (existingAssetRow.byte_length !== verifiedByteLength) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            "Deduplicated asset metadata byteLength disagrees with verified bytes.",
            {
              details: {
                assetId: existingAssetRow.asset_id,
                recordedByteLength: existingAssetRow.byte_length,
                verifiedByteLength,
              },
            },
          )
        }
      } else if (this.schemaUserVersion >= 2) {
        this.db
          .prepare(
            "INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            canonicalAssetId,
            verifiedSha256,
            mediaType,
            verifiedByteLength,
            committedAt,
            committedAt,
          )
      } else {
        this.db
          .prepare(
            "INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            canonicalAssetId,
            verifiedSha256,
            mediaType,
            verifiedByteLength,
            committedAt,
          )
      }

      committedArtifactId =
        requestedArtifactId ??
        `${kind.slice(0, 3)}-${randomUUID().replaceAll("-", "").slice(0, 12)}`

      const existingArtifact = this.db
        .prepare(
          "SELECT artifact_id, project_id, kind, latest_revision FROM artifacts WHERE artifact_id = ?",
        )
        .get(committedArtifactId) as
        | {
            artifact_id: string
            project_id: string
            kind: string
            latest_revision: number
          }
        | undefined

      if (existingArtifact) {
        if (existingArtifact.project_id !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Artifact "${committedArtifactId}" belongs to a different project.`,
            { details: { artifactId: committedArtifactId, projectId } },
          )
        }
        if (existingArtifact.kind !== kind) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Artifact "${committedArtifactId}" has kind "${existingArtifact.kind}" and cannot change to "${kind}".`,
            { details: { artifactId: committedArtifactId, kind } },
          )
        }
        if (
          input.expectedLatestRevision !== undefined &&
          existingArtifact.latest_revision !== input.expectedLatestRevision
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Expected latest revision ${input.expectedLatestRevision} for "${committedArtifactId}", found ${existingArtifact.latest_revision}.`,
            {
              details: {
                artifactId: committedArtifactId,
                expectedLatestRevision: input.expectedLatestRevision,
                actualLatestRevision: existingArtifact.latest_revision,
              },
            },
          )
        }
        if (parentRevision !== null) {
          const parentExists = this.db
            .prepare(
              "SELECT revision FROM revisions WHERE artifact_id = ? AND revision = ?",
            )
            .get(committedArtifactId, parentRevision) as
            | { revision: number }
            | undefined
          if (!parentExists) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Parent revision ${committedArtifactId}@${parentRevision} does not exist.`,
              { details: { artifactId: committedArtifactId, parentRevision } },
            )
          }
        }
        committedRevisionNumber = existingArtifact.latest_revision + 1
        this.db
          .prepare(
            "UPDATE artifacts SET latest_revision = ?, name = ?, updated_at = ? WHERE artifact_id = ?",
          )
          .run(committedRevisionNumber, name, committedAt, committedArtifactId)
      } else {
        if (parentRevision !== null) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Cannot specify parentRevision ${parentRevision} when creating new artifact "${committedArtifactId}".`,
            { details: { artifactId: committedArtifactId, parentRevision } },
          )
        }
        if (
          input.expectedLatestRevision !== undefined &&
          input.expectedLatestRevision !== 0
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Expected latest revision ${input.expectedLatestRevision} for new artifact "${committedArtifactId}".`,
          )
        }
        committedRevisionNumber = 1
        this.db
          .prepare(
            "INSERT INTO artifacts (artifact_id, workspace_id, project_id, kind, name, latest_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            committedArtifactId,
            this.workspaceId,
            projectId,
            kind,
            name,
            committedRevisionNumber,
            committedAt,
            committedAt,
          )
      }

      const provenance: Provenance = ProvenanceSchema.parse({
        operationId,
        operationVersion,
        engineVersion: CORE_ENGINE_VERSION,
        parametersHash,
        actorId,
        createdAt: committedAt,
      })

      const assetRef: AssetRef = AssetRefSchema.parse({
        assetId: canonicalAssetId,
        sha256: verifiedSha256,
        mediaType,
        byteLength: verifiedByteLength,
      })

      const contentSha256 = sha256CanonicalJson({
        kind,
        spatial: spatial ?? null,
        payload: input.payload,
        assets: [
          {
            role: assetRole,
            sha256: verifiedSha256,
            byteLength: verifiedByteLength,
            mediaType,
          },
        ],
      })

      if (this.schemaUserVersion >= 2) {
        this.db
          .prepare(
            `INSERT INTO revisions (
              artifact_id, revision, workspace_id, project_id, kind, name,
              parent_revision, restored_from_artifact_id, restored_from_revision,
              spatial_json, payload_json, provenance_json, content_sha256, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            committedArtifactId,
            committedRevisionNumber,
            this.workspaceId,
            projectId,
            kind,
            name,
            parentRevision,
            restoredFrom?.id ?? null,
            restoredFrom?.revision ?? null,
            spatial ? JSON.stringify(spatial) : null,
            JSON.stringify(input.payload),
            JSON.stringify(provenance),
            contentSha256,
            committedAt,
          )
      } else {
        this.db
          .prepare(
            `INSERT INTO revisions (
              artifact_id, revision, workspace_id, project_id, kind, name,
              parent_revision, spatial_json, payload_json, provenance_json, content_sha256, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            committedArtifactId,
            committedRevisionNumber,
            this.workspaceId,
            projectId,
            kind,
            name,
            parentRevision,
            spatial ? JSON.stringify(spatial) : null,
            JSON.stringify(input.payload),
            JSON.stringify(provenance),
            contentSha256,
            committedAt,
          )
      }

      this.db
        .prepare(
          "INSERT INTO revision_assets (artifact_id, revision, role, asset_id, media_type) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          committedArtifactId,
          committedRevisionNumber,
          assetRole,
          canonicalAssetId,
          mediaType,
        )

      const insertSourceEdge = this.db.prepare(
        "INSERT OR IGNORE INTO source_edges (artifact_id, revision, source_artifact_id, source_revision, relation) VALUES (?, ?, ?, ?, ?)",
      )
      for (const src of sources) {
        insertSourceEdge.run(
          committedArtifactId,
          committedRevisionNumber,
          src.id,
          src.revision,
          "derived-from",
        )
      }

      const artifactRef: ArtifactRef = {
        id: committedArtifactId,
        revision: committedRevisionNumber,
      }
      const resultSummary: Record<string, unknown> = {
        artifactRef,
        assetId: canonicalAssetId,
        assetSha256: verifiedSha256,
        contentSha256,
      }

      this.db
        .prepare(
          `INSERT INTO operations (
            operation_id, workspace_id, project_id, actor_id, operation_name, operation_version,
            idempotency_key, input_hash, status, artifact_id, artifact_revision,
            result_json, error_json, created_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          operationId,
          this.workspaceId,
          projectId,
          actorId,
          operationName,
          operationVersion,
          idempotencyKey,
          inputHash,
          committedArtifactId,
          committedRevisionNumber,
          JSON.stringify(resultSummary),
          startedAt,
          committedAt,
        )

      this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "artifact.revision.committed",
          operationId,
          committedArtifactId,
          committedRevisionNumber,
          actorId,
          JSON.stringify({
            kind,
            parentRevision,
            restoredFrom,
            assetId: canonicalAssetId,
            assetSha256: verifiedSha256,
            contentSha256,
          }),
          committedAt,
        )

      this.db.exec("COMMIT;")

      committedReceipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName,
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash,
        status: "succeeded",
        artifactRef,
        result: resultSummary,
        error: null,
        replayed: false,
        createdAt: startedAt,
        completedAt: committedAt,
      })

      committedRevision = RevisionRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        id: committedArtifactId,
        revision: committedRevisionNumber,
        kind,
        name,
        parentRevision,
        restoredFrom: this.schemaUserVersion >= 2 ? restoredFrom : null,
        sources,
        assets: [assetRef],
        assetBindings: [{ role: assetRole, asset: assetRef }],
        ...(spatial ? { spatial } : {}),
        provenance,
        payload: input.payload,
        contentSha256,
      })
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback failure
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "SQLite transaction failed while committing immutable revision.",
        { cause: err },
      )
    }

    if (faults?.failAfterCommit) {
      // Transaction is durably committed on disk; crash occurs before returning receipt to caller.
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Injected crash fault after SQLite commit and before returning receipt.",
        {
          retryable: true,
          details: {
            faultPoint: "after_commit",
            operationId,
            artifactRef: {
              id: committedArtifactId,
              revision: committedRevisionNumber,
            },
          },
        },
      )
    }

    return {
      receipt: committedReceipt!,
      revision: committedRevision!,
      replayed: false,
    }
  }

  private findOperationReceiptRow(query: {
    projectId: string
    actorId: string
    operationName: string
    idempotencyKey: string
  }): RawOperationRow | undefined {
    return this.db
      .prepare(
        `SELECT operation_id, workspace_id, project_id, actor_id, operation_name, operation_version,
                idempotency_key, input_hash, status, artifact_id, artifact_revision,
                result_json, error_json, created_at, completed_at
         FROM operations
         WHERE workspace_id = ?
           AND project_id = ?
           AND actor_id = ?
           AND operation_name = ?
           AND idempotency_key = ?`,
      )
      .get(
        this.workspaceId,
        query.projectId,
        query.actorId,
        query.operationName,
        query.idempotencyKey,
      ) as RawOperationRow | undefined
  }

  private rowToOperationReceipt(
    row: RawOperationRow,
    replayed: boolean,
  ): OperationReceipt {
    return OperationReceiptSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      operationId: row.operation_id,
      operationName: row.operation_name,
      operationVersion: row.operation_version,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      actorId: row.actor_id,
      idempotencyKey: row.idempotency_key,
      inputHash: row.input_hash,
      status: row.status,
      artifactRef:
        row.artifact_id !== null && row.artifact_revision !== null
          ? { id: row.artifact_id, revision: row.artifact_revision }
          : null,
      result: row.result_json
        ? (JSON.parse(row.result_json) as Record<string, unknown>)
        : null,
      error: row.error_json
        ? (JSON.parse(row.error_json) as Record<string, unknown>)
        : null,
      replayed,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    })
  }

  private resolveExistingReceipt(
    existing: RawOperationRow,
    incomingInputHash: string,
  ): PutRevisionResult {
    if (existing.input_hash !== incomingInputHash) {
      throw new CoreStoreError(
        "IDEMPOTENCY_CONFLICT",
        "Idempotency key was already committed with different canonical input.",
        {
          retryable: false,
          details: {
            operationName: existing.operation_name,
            idempotencyKey: existing.idempotency_key,
            existingOperationId: existing.operation_id,
            existingInputHash: existing.input_hash,
            incomingInputHash,
          },
          suggestions: [
            "Use a new idempotencyKey for a distinct input payload, or retry with the exact original input.",
          ],
        },
      )
    }

    const receipt = this.rowToOperationReceipt(existing, true)
    if (!receipt.artifactRef) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Stored idempotency receipt is missing an artifact reference.",
      )
    }
    const revision = this.getRevision(receipt.artifactRef)
    if (!revision) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Revision referenced by stored operation receipt could not be found.",
        { details: { artifactRef: receipt.artifactRef } },
      )
    }

    return { receipt, revision, replayed: true }
  }

  getOperationReceipt(query: {
    projectId: string
    actorId: string
    operationName: string
    idempotencyKey: string
  }): OperationReceipt | null {
    this.assertOpen()
    const row = this.findOperationReceiptRow(query)
    if (!row) return null
    return this.rowToOperationReceipt(row, false)
  }

  listOperationReceipts(filter?: {
    projectId?: string
    status?: OperationReceiptStatus
  }): OperationReceipt[] {
    this.assertOpen()
    const clauses: string[] = ["workspace_id = ?"]
    const params: string[] = [this.workspaceId]
    if (filter?.projectId) {
      clauses.push("project_id = ?")
      params.push(filter.projectId)
    }
    if (filter?.status) {
      clauses.push("status = ?")
      params.push(filter.status)
    }
    const rows = this.db
      .prepare(
        `SELECT operation_id, workspace_id, project_id, actor_id, operation_name, operation_version,
                idempotency_key, input_hash, status, artifact_id, artifact_revision,
                result_json, error_json, created_at, completed_at
         FROM operations
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC, operation_id ASC`,
      )
      .all(...params) as unknown as RawOperationRow[]

    return rows.map((row) => this.rowToOperationReceipt(row, false))
  }

  getAssetProjectIds(assetId: string): string[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT DISTINCT r.project_id
         FROM revision_assets ra
         JOIN revisions r
           ON r.artifact_id = ra.artifact_id
          AND r.revision = ra.revision
         WHERE ra.asset_id = ?
         ORDER BY r.project_id ASC`,
      )
      .all(assetId) as Array<{ project_id: string }>
    return rows.map((row) => row.project_id)
  }

  getArtifact(artifactId: string): ArtifactRecord | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT a.artifact_id, a.workspace_id, a.project_id, a.kind, a.name,
                a.latest_revision, a.created_at, a.updated_at,
                h.approved_revision
         FROM artifacts a
         LEFT JOIN approved_heads h ON h.artifact_id = a.artifact_id
         WHERE a.artifact_id = ?`,
      )
      .get(artifactId) as
      | {
          artifact_id: string
          workspace_id: string
          project_id: string
          kind: string
          name: string
          latest_revision: number
          created_at: string
          updated_at: string
          approved_revision: number | null
        }
      | undefined

    if (!row) return null
    return ArtifactRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      id: row.artifact_id,
      kind: row.kind,
      name: row.name,
      latestRevision: row.latest_revision,
      approvedRevision: row.approved_revision ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  listArtifacts(filter?: {
    projectId?: string
    kind?: ArtifactKind
  }): ArtifactRecord[] {
    this.assertOpen()
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.projectId) {
      clauses.push("a.project_id = ?")
      params.push(filter.projectId)
    }
    if (filter?.kind) {
      clauses.push("a.kind = ?")
      params.push(filter.kind)
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
    const rows = this.db
      .prepare(
        `SELECT a.artifact_id, a.workspace_id, a.project_id, a.kind, a.name,
                a.latest_revision, a.created_at, a.updated_at,
                h.approved_revision
         FROM artifacts a
         LEFT JOIN approved_heads h ON h.artifact_id = a.artifact_id
         ${whereSql}
         ORDER BY a.created_at ASC, a.artifact_id ASC`,
      )
      .all(...params) as Array<{
      artifact_id: string
      workspace_id: string
      project_id: string
      kind: string
      name: string
      latest_revision: number
      created_at: string
      updated_at: string
      approved_revision: number | null
    }>

    return rows.map((row) =>
      ArtifactRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        id: row.artifact_id,
        kind: row.kind,
        name: row.name,
        latestRevision: row.latest_revision,
        approvedRevision: row.approved_revision ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    )
  }

  private hydrateRevisionRow(row: RawRevisionRow): RevisionRecord {
    const assetRows = this.db
      .prepare(
        `SELECT ra.role, ra.media_type, a.asset_id, a.sha256, a.byte_length
         FROM revision_assets ra
         JOIN assets a ON a.asset_id = ra.asset_id
         WHERE ra.artifact_id = ? AND ra.revision = ?
         ORDER BY ra.role ASC, a.asset_id ASC`,
      )
      .all(row.artifact_id, row.revision) as Array<{
      role: string
      media_type: string
      asset_id: string
      sha256: string
      byte_length: number
    }>

    const assetBindings: RevisionAssetBinding[] = assetRows.map((a) => ({
      role: a.role,
      asset: AssetRefSchema.parse({
        assetId: a.asset_id,
        sha256: a.sha256,
        mediaType: a.media_type,
        byteLength: a.byte_length,
      }),
    }))

    const sourceRows = this.db
      .prepare(
        `SELECT source_artifact_id, source_revision
         FROM source_edges
         WHERE artifact_id = ? AND revision = ?
         ORDER BY source_artifact_id ASC, source_revision ASC`,
      )
      .all(row.artifact_id, row.revision) as Array<{
      source_artifact_id: string
      source_revision: number
    }>

    const restoredFrom: ArtifactRef | null =
      row.restored_from_artifact_id && row.restored_from_revision
        ? {
            id: row.restored_from_artifact_id,
            revision: row.restored_from_revision,
          }
        : null

    return RevisionRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      id: row.artifact_id,
      revision: row.revision,
      kind: row.kind,
      name: row.name,
      parentRevision: row.parent_revision,
      restoredFrom,
      sources: sourceRows.map((s) => ({
        id: s.source_artifact_id,
        revision: s.source_revision,
      })),
      assets: assetBindings.map((b) => b.asset),
      assetBindings,
      ...(row.spatial_json
        ? { spatial: JSON.parse(row.spatial_json) as SpatialReference }
        : {}),
      provenance: JSON.parse(row.provenance_json) as Provenance,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      contentSha256: row.content_sha256,
    })
  }

  getRevision(ref: ArtifactRef): RevisionRecord | null {
    this.assertOpen()
    const validRef = ArtifactRefSchema.parse(ref)
    const selectCols =
      this.schemaUserVersion >= 2
        ? `artifact_id, revision, workspace_id, project_id, kind, name,
           parent_revision, restored_from_artifact_id, restored_from_revision,
           spatial_json, payload_json, provenance_json, content_sha256, created_at`
        : `artifact_id, revision, workspace_id, project_id, kind, name,
           parent_revision, spatial_json, payload_json, provenance_json, content_sha256, created_at`

    const row = this.db
      .prepare(
        `SELECT ${selectCols} FROM revisions WHERE artifact_id = ? AND revision = ?`,
      )
      .get(validRef.id, validRef.revision) as RawRevisionRow | undefined

    if (!row) return null
    return this.hydrateRevisionRow(row)
  }

  listRevisions(artifactId: string): RevisionRecord[] {
    this.assertOpen()
    const selectCols =
      this.schemaUserVersion >= 2
        ? `artifact_id, revision, workspace_id, project_id, kind, name,
           parent_revision, restored_from_artifact_id, restored_from_revision,
           spatial_json, payload_json, provenance_json, content_sha256, created_at`
        : `artifact_id, revision, workspace_id, project_id, kind, name,
           parent_revision, spatial_json, payload_json, provenance_json, content_sha256, created_at`

    const rows = this.db
      .prepare(
        `SELECT ${selectCols} FROM revisions WHERE artifact_id = ? ORDER BY revision ASC`,
      )
      .all(artifactId) as unknown as RawRevisionRow[]

    return rows.map((row) => this.hydrateRevisionRow(row))
  }

  readAsset(assetId: string): ReadAssetResult {
    this.assertOpen()
    const row = this.db
      .prepare(
        "SELECT asset_id, sha256, media_type, byte_length FROM assets WHERE asset_id = ?",
      )
      .get(assetId) as
      | {
          asset_id: string
          sha256: string
          media_type: string
          byte_length: number
        }
      | undefined

    if (!row) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Asset "${assetId}" does not exist in workspace catalog.`,
        { details: { assetId } },
      )
    }

    const diskPath = assetDiskPath(this.paths.rootDir, row.sha256)
    if (!existsSync(diskPath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Referenced asset payload is missing from immutable storage.",
        {
          retryable: false,
          details: {
            assetId: row.asset_id,
            expectedSha256: row.sha256,
            expectedByteLength: row.byte_length,
            relativeRef: assetRelativeRef(row.sha256),
            reason: "missing_file",
          },
          suggestions: [
            "Run workspace verification and restore the missing asset from a verified backup.",
          ],
        },
      )
    }

    const rawBytes = readFileSync(diskPath)
    const actualSha256 = sha256Bytes(rawBytes)
    if (
      rawBytes.byteLength !== row.byte_length ||
      actualSha256 !== row.sha256
    ) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Referenced asset payload failed byte-length or SHA-256 verification.",
        {
          retryable: false,
          details: {
            assetId: row.asset_id,
            expectedSha256: row.sha256,
            actualSha256,
            expectedByteLength: row.byte_length,
            actualByteLength: rawBytes.byteLength,
            relativeRef: assetRelativeRef(row.sha256),
            reason:
              rawBytes.byteLength !== row.byte_length
                ? "byte_length_mismatch"
                : "checksum_mismatch",
          },
          suggestions: [
            "Do not use this corrupted payload; restore the asset from a verified backup.",
          ],
        },
      )
    }

    return {
      asset: AssetRefSchema.parse({
        assetId: row.asset_id,
        sha256: row.sha256,
        mediaType: row.media_type,
        byteLength: row.byte_length,
      }),
      bytes: new Uint8Array(
        rawBytes.buffer,
        rawBytes.byteOffset,
        rawBytes.byteLength,
      ),
    }
  }

  readRevisionAsset(ref: ArtifactRef, role?: string): ReadAssetResult {
    this.assertOpen()
    const revision = this.getRevision(ref)
    if (!revision) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Revision ${ref.id}@${ref.revision} does not exist.`,
        { details: { artifactRef: ref } },
      )
    }

    const binding = role
      ? revision.assetBindings.find((b) => b.role === role)
      : revision.assetBindings[0]
    if (!binding) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        role
          ? `Revision ${ref.id}@${ref.revision} has no asset with role "${role}".`
          : `Revision ${ref.id}@${ref.revision} has no bound assets.`,
        { details: { artifactRef: ref, ...(role ? { role } : {}) } },
      )
    }

    const result = this.readAsset(binding.asset.assetId)
    return {
      asset: binding.asset,
      bytes: result.bytes,
    }
  }

  listEvents(options?: {
    projectId?: string
    afterSequence?: number
    limit?: number
  }): WorkspaceEvent[] {
    this.assertOpen()
    const clauses: string[] = ["workspace_id = ?"]
    const params: Array<string | number> = [this.workspaceId]

    if (options?.projectId) {
      clauses.push("project_id = ?")
      params.push(options.projectId)
    }
    if (options?.afterSequence !== undefined) {
      clauses.push("sequence > ?")
      params.push(options.afterSequence)
    }

    const limitSql =
      options?.limit !== undefined ? `LIMIT ${Math.max(1, Math.trunc(options.limit))}` : ""

    const rows = this.db
      .prepare(
        `SELECT sequence, workspace_id, project_id, event_type, operation_id,
                artifact_id, artifact_revision, actor_id, payload_json, created_at
         FROM events
         WHERE ${clauses.join(" AND ")}
         ORDER BY sequence ASC
         ${limitSql}`,
      )
      .all(...params) as Array<{
      sequence: number
      workspace_id: string
      project_id: string | null
      event_type: string
      operation_id: string | null
      artifact_id: string | null
      artifact_revision: number | null
      actor_id: string
      payload_json: string
      created_at: string
    }>

    return rows.map((row) =>
      WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: row.sequence,
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        eventType: row.event_type,
        operationId: row.operation_id,
        artifactRef:
          row.artifact_id !== null && row.artifact_revision !== null
            ? { id: row.artifact_id, revision: row.artifact_revision }
            : null,
        actorId: row.actor_id,
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
        createdAt: row.created_at,
      }),
    )
  }

  registerJob(input: RegisterJobInput): {
    jobId: string
    status: JobStatus
    pinnedAssetIds: string[]
    stagingOpId: string | null
  } {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const jobId = input.jobId
      ? assertSafeSegment(input.jobId, "jobId")
      : `job-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const status = JobStatusSchema.parse(input.status ?? "queued")
    const stagingOpId = input.stagingOpId
      ? assertSafeSegment(input.stagingOpId, "stagingOpId")
      : null
    const pinnedAssetIds = [...new Set(input.pinnedAssetIds ?? [])]
    const now = this.nowFn()

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      this.db
        .prepare(
          `INSERT INTO jobs (
            job_id, workspace_id, project_id, operation_name, status,
            staging_op_id, pinned_assets_json, input_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          jobId,
          this.workspaceId,
          projectId,
          input.operationName,
          status,
          stagingOpId,
          JSON.stringify(pinnedAssetIds),
          input.input ? JSON.stringify(input.input) : null,
          now,
          now,
        )

      const pinStmt = this.db.prepare(
        "INSERT OR IGNORE INTO job_asset_pins (job_id, asset_id) VALUES (?, ?)",
      )
      for (const assetId of pinnedAssetIds) {
        pinStmt.run(jobId, assetId)
      }

      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Failed to register job record (check projectId and pinnedAssetIds).",
        { cause: err },
      )
    }

    return { jobId, status, pinnedAssetIds, stagingOpId }
  }

  updateJobStatus(jobId: string, status: JobStatus): void {
    this.assertOpen()
    const validStatus = JobStatusSchema.parse(status)
    const now = this.nowFn()
    const result = this.db
      .prepare("UPDATE jobs SET status = ?, updated_at = ? WHERE job_id = ?")
      .run(validStatus, now, jobId)
    if (result.changes === 0) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Job "${jobId}" does not exist.`,
        { details: { jobId } },
      )
    }
  }

  pinAssetForBackup(input: PinBackupAssetInput): {
    pinId: string
    backupId: string
    assetId: string
    expiresAt: string | null
  } {
    this.assertOpen()
    if (this.schemaUserVersion < 2) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        "Backup asset pins require workspace schema version >= 2.",
      )
    }
    const pinId = input.pinId
      ? assertSafeSegment(input.pinId, "pinId")
      : `pin-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const backupId = assertSafeSegment(input.backupId, "backupId")
    const assetId = assertSafeSegment(input.assetId, "assetId")
    const now = this.nowFn()

    try {
      this.db
        .prepare(
          `INSERT INTO backup_pins (pin_id, workspace_id, backup_id, asset_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          pinId,
          this.workspaceId,
          backupId,
          assetId,
          now,
          input.expiresAt ?? null,
        )
    } catch (err) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Cannot pin asset "${assetId}" for backup "${backupId}".`,
        { details: { assetId, backupId }, cause: err },
      )
    }

    return {
      pinId,
      backupId,
      assetId,
      expiresAt: input.expiresAt ?? null,
    }
  }

  releaseBackupPin(pinId: string): void {
    this.assertOpen()
    if (this.schemaUserVersion < 2) return
    this.db.prepare("DELETE FROM backup_pins WHERE pin_id = ?").run(pinId)
  }

  private collectProtectedAssetSets(nowIso: string): {
    revisionSha256s: Set<string>
    jobSha256s: Set<string>
    backupSha256s: Set<string>
    activeStagingOpIds: Set<string>
    allProtectedSha256s: Set<string>
    referencedAssetRows: Array<{
      asset_id: string
      sha256: string
      byte_length: number
    }>
  } {
    const revRows = this.db
      .prepare(
        `SELECT DISTINCT a.asset_id, a.sha256, a.byte_length
         FROM revision_assets ra
         JOIN assets a ON a.asset_id = ra.asset_id`,
      )
      .all() as Array<{ asset_id: string; sha256: string; byte_length: number }>

    const placeholders = ACTIVE_JOB_STATUSES.map(() => "?").join(", ")
    const jobPinRows = this.db
      .prepare(
        `SELECT DISTINCT a.asset_id, a.sha256, a.byte_length
         FROM job_asset_pins jp
         JOIN jobs j ON j.job_id = jp.job_id
         JOIN assets a ON a.asset_id = jp.asset_id
         WHERE j.status IN (${placeholders})`,
      )
      .all(...ACTIVE_JOB_STATUSES) as Array<{
      asset_id: string
      sha256: string
      byte_length: number
    }>

    const activeJobs = this.db
      .prepare(
        `SELECT staging_op_id, pinned_assets_json
         FROM jobs
         WHERE status IN (${placeholders})`,
      )
      .all(...ACTIVE_JOB_STATUSES) as Array<{
      staging_op_id: string | null
      pinned_assets_json: string
    }>

    const activeStagingOpIds = new Set<string>()
    const extraJobAssetIds = new Set<string>()
    for (const job of activeJobs) {
      if (job.staging_op_id) {
        activeStagingOpIds.add(job.staging_op_id)
      }
      try {
        const parsed = JSON.parse(job.pinned_assets_json) as unknown
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item.length > 0) {
              extraJobAssetIds.add(item)
            }
          }
        }
      } catch {
        // ignore malformed json
      }
    }

    const backupRows =
      this.schemaUserVersion >= 2
        ? (this.db
            .prepare(
              `SELECT DISTINCT a.asset_id, a.sha256, a.byte_length
               FROM backup_pins bp
               JOIN assets a ON a.asset_id = bp.asset_id
               WHERE bp.expires_at IS NULL OR bp.expires_at > ?`,
            )
            .all(nowIso) as Array<{
            asset_id: string
            sha256: string
            byte_length: number
          }>)
        : []

    const revisionSha256s = new Set<string>(revRows.map((r) => r.sha256))
    const jobSha256s = new Set<string>(jobPinRows.map((r) => r.sha256))
    for (const extra of extraJobAssetIds) {
      if (SHA256_RE.test(extra)) {
        jobSha256s.add(extra)
      } else {
        const row = this.db
          .prepare("SELECT sha256 FROM assets WHERE asset_id = ?")
          .get(extra) as { sha256: string } | undefined
        if (row) jobSha256s.add(row.sha256)
      }
    }
    const backupSha256s = new Set<string>(backupRows.map((r) => r.sha256))

    const allProtectedSha256s = new Set<string>([
      ...revisionSha256s,
      ...jobSha256s,
      ...backupSha256s,
    ])

    const byAssetId = new Map<
      string,
      { asset_id: string; sha256: string; byte_length: number }
    >()
    for (const r of [...revRows, ...jobPinRows, ...backupRows]) {
      byAssetId.set(r.asset_id, r)
    }

    return {
      revisionSha256s,
      jobSha256s,
      backupSha256s,
      activeStagingOpIds,
      allProtectedSha256s,
      referencedAssetRows: [...byAssetId.values()],
    }
  }

  private listDiskAssetFiles(): Array<{
    sha256: string
    fullPath: string
    relativeRef: string
    byteLength: number
  }> {
    const results: Array<{
      sha256: string
      fullPath: string
      relativeRef: string
      byteLength: number
    }> = []

    const walk = (dir: string, relParts: string[]): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        const st = statSync(full)
        if (st.isDirectory()) {
          walk(full, [...relParts, entry])
        } else if (st.isFile()) {
          results.push({
            sha256: entry,
            fullPath: full,
            relativeRef: ["assets", "sha256", ...relParts, entry].join("/"),
            byteLength: st.size,
          })
        }
      }
    }

    walk(this.paths.assetsRootDir, [])
    return results
  }

  gc(options?: GcOptions): StoreGcReport {
    this.assertOpen()
    const dryRun = options?.dryRun ?? false
    const stagingMaxAgeMs = options?.stagingMaxAgeMs ?? 0
    const nowIso = this.nowFn()
    const nowMs = Date.parse(nowIso)

    const protectedSets = this.collectProtectedAssetSets(nowIso)

    // 1. Clean expired staging entries while protecting active jobs and fresh staging dirs
    const removedStagingIds: string[] = []
    let stagingProtectedCount = 0
    if (existsSync(this.paths.stagingRootDir)) {
      for (const entry of readdirSync(this.paths.stagingRootDir)) {
        const full = join(this.paths.stagingRootDir, entry)
        const st = statSync(full)
        const ageMs = Math.max(0, nowMs - st.mtimeMs)
        const isJobPinned = protectedSets.activeStagingOpIds.has(entry)
        const isWithinGrace = stagingMaxAgeMs > 0 && ageMs < stagingMaxAgeMs

        if (isJobPinned || isWithinGrace) {
          stagingProtectedCount += 1
          continue
        }
        if (!dryRun) {
          rmSync(full, { recursive: true, force: true })
        }
        removedStagingIds.push(entry)
      }
    }

    // 2. Clean unreferenced orphan files in assets/sha256 while strictly protecting
    //    revisions (current + historical), active jobs, and active backup pins.
    const diskFiles = this.listDiskAssetFiles()
    const removedAssetSha256s: string[] = []
    let orphanAssetsRemovedBytes = 0

    for (const file of diskFiles) {
      if (protectedSets.allProtectedSha256s.has(file.sha256)) {
        continue
      }
      if (!dryRun) {
        unlinkSync(file.fullPath)
        pruneEmptyParentShardDirs(this.paths.assetsRootDir, file.fullPath)
        if (SHA256_RE.test(file.sha256)) {
          const deleteSql =
            this.schemaUserVersion >= 2
              ? `DELETE FROM assets
                 WHERE sha256 = ?
                   AND asset_id NOT IN (SELECT asset_id FROM revision_assets)
                   AND asset_id NOT IN (SELECT asset_id FROM job_asset_pins)
                   AND asset_id NOT IN (SELECT asset_id FROM backup_pins)`
              : `DELETE FROM assets
                 WHERE sha256 = ?
                   AND asset_id NOT IN (SELECT asset_id FROM revision_assets)
                   AND asset_id NOT IN (SELECT asset_id FROM job_asset_pins)`
          this.db.prepare(deleteSql).run(file.sha256)
        }
      }
      if (SHA256_RE.test(file.sha256)) {
        removedAssetSha256s.push(file.sha256)
      }
      orphanAssetsRemovedBytes += file.byteLength
    }

    return StoreGcReportSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      dryRun,
      stagingRemovedCount: removedStagingIds.length,
      stagingProtectedCount,
      orphanAssetsRemovedCount: removedAssetSha256s.length,
      orphanAssetsRemovedBytes,
      protectedByRevisionsCount: protectedSets.revisionSha256s.size,
      protectedByActiveJobsCount: protectedSets.jobSha256s.size,
      protectedByBackupPinsCount: protectedSets.backupSha256s.size,
      removedStagingIds: removedStagingIds.sort(),
      removedAssetSha256s: removedAssetSha256s.sort(),
      executedAt: nowIso,
    })
  }

  verifyWorkspace(): StoreVerifyReport {
    this.assertOpen()
    const checkedAt = this.nowFn()
    const issues: StoreVerifyIssue[] = []

    const integrityRows = this.db
      .prepare("PRAGMA integrity_check")
      .all() as Array<{ integrity_check?: string }>
    const sqliteIntegrityOk =
      integrityRows.length === 1 && integrityRows[0]?.integrity_check === "ok"
    if (!sqliteIntegrityOk) {
      issues.push({
        code: "SQLITE_INTEGRITY_ERROR",
        severity: "error",
        message: "SQLite PRAGMA integrity_check reported database corruption.",
      })
    }

    const fkRows = this.db.prepare("PRAGMA foreign_key_check").all() as unknown[]
    const foreignKeysOk = fkRows.length === 0
    if (!foreignKeysOk) {
      issues.push({
        code: "FOREIGN_KEY_VIOLATION",
        severity: "error",
        message: `SQLite PRAGMA foreign_key_check detected ${fkRows.length} violation(s).`,
      })
    }

    const protectedSets = this.collectProtectedAssetSets(checkedAt)
    let verifiedAssetCount = 0
    let missingAssetCount = 0
    let corruptAssetCount = 0

    for (const row of protectedSets.referencedAssetRows) {
      const diskPath = assetDiskPath(this.paths.rootDir, row.sha256)
      const relRef = assetRelativeRef(row.sha256)
      if (!existsSync(diskPath)) {
        missingAssetCount += 1
        issues.push({
          code: "MISSING_ASSET",
          severity: "error",
          assetId: row.asset_id,
          sha256: row.sha256,
          relativeRef: relRef,
          message: `Referenced asset ${row.asset_id} is missing from immutable storage.`,
        })
        continue
      }

      const bytes = readFileSync(diskPath)
      if (bytes.byteLength !== row.byte_length) {
        corruptAssetCount += 1
        issues.push({
          code: "BYTE_LENGTH_MISMATCH",
          severity: "error",
          assetId: row.asset_id,
          sha256: row.sha256,
          relativeRef: relRef,
          message: `Asset ${row.asset_id} byteLength ${bytes.byteLength} does not match expected ${row.byte_length}.`,
        })
        continue
      }

      const actualSha = sha256Bytes(bytes)
      if (actualSha !== row.sha256) {
        corruptAssetCount += 1
        issues.push({
          code: "CORRUPT_ASSET",
          severity: "error",
          assetId: row.asset_id,
          sha256: row.sha256,
          relativeRef: relRef,
          message: `Asset ${row.asset_id} failed SHA-256 verification.`,
        })
        continue
      }

      verifiedAssetCount += 1
    }

    // Detect orphan asset files (warning — safe to clean with gc())
    const diskFiles = this.listDiskAssetFiles()
    let orphanAssetCount = 0
    for (const file of diskFiles) {
      if (!protectedSets.allProtectedSha256s.has(file.sha256)) {
        orphanAssetCount += 1
        issues.push({
          code: "ORPHAN_ASSET",
          severity: "warning",
          ...(SHA256_RE.test(file.sha256) ? { sha256: file.sha256 } : {}),
          relativeRef: file.relativeRef,
          message: "Unreferenced orphan file present in immutable asset storage.",
        })
      }
    }

    // Detect stale staging entries not tied to active jobs
    let staleStagingCount = 0
    if (existsSync(this.paths.stagingRootDir)) {
      for (const entry of readdirSync(this.paths.stagingRootDir)) {
        if (!protectedSets.activeStagingOpIds.has(entry)) {
          staleStagingCount += 1
          issues.push({
            code: "STALE_STAGING",
            severity: "warning",
            relativeRef: `staging/${entry}`,
            message: "Unreferenced staging directory left over from an incomplete operation.",
          })
        }
      }
    }

    const ok =
      sqliteIntegrityOk &&
      foreignKeysOk &&
      missingAssetCount === 0 &&
      corruptAssetCount === 0

    return StoreVerifyReportSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      ok,
      sqliteIntegrityOk,
      foreignKeysOk,
      schemaUserVersion: this.schemaUserVersion,
      checkedAssetCount: protectedSets.referencedAssetRows.length,
      verifiedAssetCount,
      missingAssetCount,
      corruptAssetCount,
      orphanAssetCount,
      staleStagingCount,
      issues,
      checkedAt,
    })
  }

  verifyStartupRecovery(options?: {
    staleLockReclaimed?: boolean
    previousOwnerPid?: number | null
    previousServiceId?: string | null
  }): ServiceRecoverySummary {
    this.assertOpen()
    const report = this.verifyWorkspace()
    const issues: StoreVerifyIssue[] = [...report.issues]
    const succeededReceipts = this.listOperationReceipts({ status: "succeeded" })

    const failedAssetIds = new Set<string>()
    for (const issue of report.issues) {
      if (issue.severity === "error" && issue.assetId) {
        failedAssetIds.add(issue.assetId)
      }
    }

    let verifiedReceiptCount = 0
    let receiptErrors = 0
    for (const receipt of succeededReceipts) {
      if (!receipt.artifactRef) {
        verifiedReceiptCount += 1
        continue
      }
      const revision = this.getRevision(receipt.artifactRef)
      if (!revision) {
        receiptErrors += 1
        issues.push({
          code: "MISSING_ASSET",
          severity: "error",
          message: `Committed receipt ${receipt.operationId} references missing revision ${receipt.artifactRef.id}@${receipt.artifactRef.revision}.`,
        })
        continue
      }
      const hasCorruptAsset = revision.assets.some((a) =>
        failedAssetIds.has(a.assetId),
      )
      if (hasCorruptAsset) {
        receiptErrors += 1
        continue
      }
      verifiedReceiptCount += 1
    }

    const ok = report.ok && receiptErrors === 0
    return ServiceRecoverySummarySchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      status: ok ? "ok" : "failed",
      staleLockReclaimed: options?.staleLockReclaimed ?? false,
      previousOwnerPid: options?.previousOwnerPid ?? null,
      previousServiceId: options?.previousServiceId ?? null,
      verifiedReceiptCount,
      verifiedAssetCount: report.verifiedAssetCount,
      missingAssetCount: report.missingAssetCount,
      corruptAssetCount: report.corruptAssetCount,
      staleStagingCount: report.staleStagingCount,
      orphanAssetCount: report.orphanAssetCount,
      verifiedAt: report.checkedAt,
      issues,
    })
  }
}
