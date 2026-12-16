import {
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "./paths.js"
import type { ProjectBundleVerifyIssue } from "./project-package.js"
import {
  type ArchiveFileDigest,
  type CreateSha256Hasher,
  computeManifestDigestSha256,
  createPureJsSha256Hasher,
  isSafeArchivePath,
  scanPaxTarStream,
} from "./project-package-verify.js"
import { SCHEMA_VERSION, checkSchemaVersion } from "./spatial.js"
import {
  WORKSPACE_BACKUP_FORMAT_ID,
  WORKSPACE_BACKUP_MANIFEST_PATH,
  WORKSPACE_BACKUP_MAX_COMPATIBLE_SCHEMA_VERSION,
  WORKSPACE_BACKUP_SQLITE_PATH,
  type WorkspaceBackupManifest,
  WorkspaceBackupManifestSchema,
  type WorkspaceBackupVerifyIssue,
  type WorkspaceBackupVerifyIssueCode,
  type WorkspaceBackupVerifyReport,
  WorkspaceBackupVerifyReportSchema,
} from "./workspace-backup.js"

const DEFAULT_MAX_BACKUP_MANIFEST_BYTES = 64 * 1024 * 1024 // 64 MiB

function sanitizeBackupIssue(
  issue: WorkspaceBackupVerifyIssue,
): WorkspaceBackupVerifyIssue {
  const safePath =
    issue.path !== undefined
      ? containsLocalFilesystemPath(issue.path)
        ? "[redacted-path]"
        : issue.path
      : undefined
  return {
    code: issue.code,
    severity: issue.severity,
    ...(safePath ? { path: safePath } : {}),
    ...(issue.assetId ? { assetId: issue.assetId } : {}),
    message: sanitizePublicMessage(
      issue.message,
      `Workspace backup verification issue (${issue.code}).`,
    ),
  }
}

function mapContainerIssueToBackupIssue(
  issue: ProjectBundleVerifyIssue,
): WorkspaceBackupVerifyIssue {
  let code: WorkspaceBackupVerifyIssueCode = "INVALID_CONTAINER"
  if (issue.code === "UNSAFE_ARCHIVE_PATH") {
    code = "UNSAFE_ARCHIVE_PATH"
  } else if (issue.code === "DUPLICATE_ARCHIVE_PATH") {
    code = "DUPLICATE_ARCHIVE_PATH"
  } else if (issue.code === "IMPORT_LIMIT_EXCEEDED") {
    code = "BACKUP_LIMIT_EXCEEDED"
  }
  return sanitizeBackupIssue({
    code,
    severity: issue.severity,
    ...(issue.path ? { path: issue.path } : {}),
    message: issue.message,
  })
}

function scanBackupManifestForLocalPaths(
  value: unknown,
): WorkspaceBackupVerifyIssue[] {
  const issues: WorkspaceBackupVerifyIssue[] = []
  const walk = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      if (containsLocalFilesystemPath(node)) {
        issues.push(
          sanitizeBackupIssue({
            code: "LOCAL_PATH_LEAKED",
            severity: "error",
            path,
            message: `Backup manifest field "${path}" contains a local filesystem path.`,
          }),
        )
      }
      return
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${path}[${i}]`)
      }
      return
    }
    if (node !== null && typeof node === "object") {
      for (const [key, entry] of Object.entries(
        node as Record<string, unknown>,
      )) {
        const keyHasPath = containsLocalFilesystemPath(key)
        const safeKey = keyHasPath ? "[redacted-key]" : key
        const childPath = path ? `${path}.${safeKey}` : safeKey
        if (keyHasPath) {
          issues.push(
            sanitizeBackupIssue({
              code: "LOCAL_PATH_LEAKED",
              severity: "error",
              path: childPath,
              message: `Backup manifest object key under "${path}" contains a local filesystem path.`,
            }),
          )
        }
        walk(entry, childPath)
      }
    }
  }
  walk(value, "backupManifest")
  return issues
}

function expectedAssetArchivePath(sha256: string): string {
  return `assets/sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`
}

function decodeUtf8Safe(bytes: Uint8Array): string {
  const parts: string[] = []
  const chunkChars: number[] = []
  const flush = (): void => {
    if (chunkChars.length > 0) {
      parts.push(String.fromCharCode(...chunkChars))
      chunkChars.length = 0
    }
  }
  let i = 0
  while (i < bytes.byteLength) {
    const b0 = bytes[i]
    let cp: number
    if (b0 < 0x80) {
      cp = b0
      i += 1
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < bytes.byteLength) {
      cp = ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f)
      i += 2
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < bytes.byteLength) {
      cp =
        ((b0 & 0x0f) << 12) |
        ((bytes[i + 1] & 0x3f) << 6) |
        (bytes[i + 2] & 0x3f)
      i += 3
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < bytes.byteLength) {
      cp =
        ((b0 & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f)
      i += 4
    } else {
      cp = 0xfffd
      i += 1
    }
    if (cp <= 0xffff) {
      chunkChars.push(cp)
    } else {
      const adj = cp - 0x10000
      chunkChars.push(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff))
    }
    if (chunkChars.length >= 4096) flush()
  }
  flush()
  return parts.join("")
}

export interface VerifyWorkspaceBackupManifestParams {
  readonly rawManifest: unknown
  readonly archiveFiles: readonly ArchiveFileDigest[]
  readonly archiveSha256: string
  readonly archiveByteLength: number
  readonly maxSupportedSqliteSchemaVersion?: number
  readonly containerIssues?: readonly WorkspaceBackupVerifyIssue[]
  readonly createSha256?: CreateSha256Hasher
  readonly now?: () => string
}

export function verifyWorkspaceBackupManifest(
  params: VerifyWorkspaceBackupManifestParams,
): {
  readonly report: WorkspaceBackupVerifyReport
  readonly manifest: WorkspaceBackupManifest | null
} {
  const verifiedAt = (params.now ?? (() => new Date().toISOString()))()
  const maxSqliteVersion =
    params.maxSupportedSqliteSchemaVersion ??
    WORKSPACE_BACKUP_MAX_COMPATIBLE_SCHEMA_VERSION
  const issues: WorkspaceBackupVerifyIssue[] = [
    ...(params.containerIssues ?? []).map(sanitizeBackupIssue),
  ]

  const buildReport = (fields: {
    readonly ok: boolean
    readonly formatVersion: string | null
    readonly backupId: string | null
    readonly workspaceId: string | null
    readonly createdAt: string | null
    readonly sqliteSchemaVersion: number | null
    readonly minCompatibleSchemaVersion: number | null
    readonly sqliteSnapshotSha256: string | null
    readonly sqliteSnapshotBytes: number | null
    readonly manifestDigestSha256: string | null
    readonly verifiedAssetCount: number
    readonly inventorySummary: WorkspaceBackupManifest["inventorySummary"] | null
  }): WorkspaceBackupVerifyReport =>
    WorkspaceBackupVerifyReportSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      ok: fields.ok,
      format: WORKSPACE_BACKUP_FORMAT_ID,
      formatVersion: fields.formatVersion,
      backupId: fields.backupId,
      workspaceId: fields.workspaceId,
      createdAt: fields.createdAt,
      sqliteSchemaVersion: fields.sqliteSchemaVersion,
      minCompatibleSchemaVersion: fields.minCompatibleSchemaVersion,
      sqliteSnapshotSha256: fields.sqliteSnapshotSha256,
      sqliteSnapshotBytes: fields.sqliteSnapshotBytes,
      manifestDigestSha256: fields.manifestDigestSha256,
      archiveSha256: params.archiveSha256,
      archiveByteLength: params.archiveByteLength,
      tarEntryCount: params.archiveFiles.length,
      verifiedAssetCount: fields.verifiedAssetCount,
      inventorySummary: fields.inventorySummary,
      issues,
      verifiedAt,
    })

  // 1. Contract schemaVersion forward-compatibility check (D02)
  const versionCheck = checkSchemaVersion(params.rawManifest, SCHEMA_VERSION)
  if (!versionCheck.ok) {
    issues.push(
      sanitizeBackupIssue({
        code:
          versionCheck.code === "UNSUPPORTED_SCHEMA_VERSION"
            ? "UNSUPPORTED_SCHEMA_VERSION"
            : "INVALID_MANIFEST_SCHEMA",
        severity: "error",
        path: WORKSPACE_BACKUP_MANIFEST_PATH,
        message: versionCheck.message,
      }),
    )
    return {
      report: buildReport({
        ok: false,
        formatVersion: null,
        backupId: null,
        workspaceId: null,
        createdAt: null,
        sqliteSchemaVersion: null,
        minCompatibleSchemaVersion: null,
        sqliteSnapshotSha256: null,
        sqliteSnapshotBytes: null,
        manifestDigestSha256: null,
        verifiedAssetCount: 0,
        inventorySummary: null,
      }),
      manifest: null,
    }
  }

  // 2. Scan manifest for leaked local filesystem paths before schema parsing
  issues.push(...scanBackupManifestForLocalPaths(params.rawManifest))

  // 3. Validate manifest schema (fail closed without throwing ZodError)
  const parsed = WorkspaceBackupManifestSchema.safeParse(params.rawManifest)
  if (!parsed.success) {
    for (const zIssue of parsed.error.issues.slice(0, 10)) {
      issues.push(
        sanitizeBackupIssue({
          code: "INVALID_MANIFEST_SCHEMA",
          severity: "error",
          path:
            zIssue.path.length > 0
              ? `backupManifest.${zIssue.path.join(".")}`
              : WORKSPACE_BACKUP_MANIFEST_PATH,
          message: zIssue.message,
        }),
      )
    }
    return {
      report: buildReport({
        ok: false,
        formatVersion: null,
        backupId: null,
        workspaceId: null,
        createdAt: null,
        sqliteSchemaVersion: null,
        minCompatibleSchemaVersion: null,
        sqliteSnapshotSha256: null,
        sqliteSnapshotBytes: null,
        manifestDigestSha256: null,
        verifiedAssetCount: 0,
        inventorySummary: null,
      }),
      manifest: null,
    }
  }

  const manifest = parsed.data

  // 4. Verify SQLite schema version compatibility
  if (
    manifest.sqliteSchemaVersion > maxSqliteVersion ||
    manifest.sqliteSchemaVersion < manifest.minCompatibleSchemaVersion
  ) {
    issues.push(
      sanitizeBackupIssue({
        code: "UNSUPPORTED_SQLITE_SCHEMA_VERSION",
        severity: "error",
        path: "backupManifest.sqliteSchemaVersion",
        message: `Backup SQLite schema version ${manifest.sqliteSchemaVersion} is incompatible with supported range [${manifest.minCompatibleSchemaVersion}, ${maxSqliteVersion}].`,
      }),
    )
  }

  // 5. Verify canonical manifestDigestSha256
  const expectedDigest = computeManifestDigestSha256(
    params.rawManifest as Record<string, unknown>,
    params.createSha256 ?? createPureJsSha256Hasher,
  )
  if (expectedDigest !== manifest.manifestDigestSha256) {
    issues.push(
      sanitizeBackupIssue({
        code: "MANIFEST_DIGEST_MISMATCH",
        severity: "error",
        path: "backupManifest.manifestDigestSha256",
        message: `Manifest digest mismatch: expected ${manifest.manifestDigestSha256}, computed ${expectedDigest}.`,
      }),
    )
  }

  // 6. Verify assetCount & totalAssetBytes consistency
  if (manifest.assetCount !== manifest.assets.length) {
    issues.push(
      sanitizeBackupIssue({
        code: "ASSET_COUNT_MISMATCH",
        severity: "error",
        path: "backupManifest.assetCount",
        message: `Declared assetCount (${manifest.assetCount}) does not match assets array length (${manifest.assets.length}).`,
      }),
    )
  }
  const summedAssetBytes = manifest.assets.reduce(
    (sum, a) => sum + a.byteLength,
    0,
  )
  if (manifest.totalAssetBytes !== summedAssetBytes) {
    issues.push(
      sanitizeBackupIssue({
        code: "ASSET_SIZE_MISMATCH",
        severity: "error",
        path: "backupManifest.totalAssetBytes",
        message: `Declared totalAssetBytes (${manifest.totalAssetBytes}) does not match summed asset bytes (${summedAssetBytes}).`,
      }),
    )
  }

  // 7. Index scanned archive entries and verify SQLite snapshot + every declared asset + zero rogue entries
  const archiveByPath = new Map<string, ArchiveFileDigest>()
  for (const file of params.archiveFiles) {
    archiveByPath.set(file.path, file)
  }

  const expectedPaths = new Set<string>([
    WORKSPACE_BACKUP_MANIFEST_PATH,
    WORKSPACE_BACKUP_SQLITE_PATH,
  ])

  const sqliteEntry = archiveByPath.get(WORKSPACE_BACKUP_SQLITE_PATH)
  if (!sqliteEntry) {
    issues.push(
      sanitizeBackupIssue({
        code: "MISSING_SQLITE_SNAPSHOT",
        severity: "error",
        path: WORKSPACE_BACKUP_SQLITE_PATH,
        message: `Backup archive is missing required SQLite snapshot "${WORKSPACE_BACKUP_SQLITE_PATH}".`,
      }),
    )
  } else {
    if (sqliteEntry.byteLength !== manifest.sqliteSnapshotBytes) {
      issues.push(
        sanitizeBackupIssue({
          code: "SQLITE_SNAPSHOT_SIZE_MISMATCH",
          severity: "error",
          path: WORKSPACE_BACKUP_SQLITE_PATH,
          message: `SQLite snapshot size mismatch: expected ${manifest.sqliteSnapshotBytes} bytes, found ${sqliteEntry.byteLength} bytes.`,
        }),
      )
    }
    if (sqliteEntry.sha256 !== manifest.sqliteSnapshotSha256) {
      issues.push(
        sanitizeBackupIssue({
          code: "SQLITE_SNAPSHOT_SHA256_MISMATCH",
          severity: "error",
          path: WORKSPACE_BACKUP_SQLITE_PATH,
          message: `SQLite snapshot SHA-256 mismatch: expected ${manifest.sqliteSnapshotSha256}, computed ${sqliteEntry.sha256}.`,
        }),
      )
    }
  }

  const seenAssetShas = new Set<string>()
  let verifiedAssetCount = 0
  for (const asset of manifest.assets) {
    const canonicalPath = expectedAssetArchivePath(asset.sha256)
    if (!isSafeArchivePath(asset.archivePath) || asset.archivePath !== canonicalPath) {
      issues.push(
        sanitizeBackupIssue({
          code: "UNSAFE_ARCHIVE_PATH",
          severity: "error",
          path: asset.archivePath,
          assetId: asset.assetId,
          message: `Backup asset "${asset.assetId}" archivePath must match canonical CAS path "${canonicalPath}".`,
        }),
      )
      continue
    }
    if (seenAssetShas.has(asset.sha256)) {
      issues.push(
        sanitizeBackupIssue({
          code: "DUPLICATE_ARCHIVE_PATH",
          severity: "error",
          path: asset.archivePath,
          assetId: asset.assetId,
          message: `Duplicate asset digest ${asset.sha256} declared in backup manifest.`,
        }),
      )
      continue
    }
    seenAssetShas.add(asset.sha256)
    expectedPaths.add(asset.archivePath)

    const archived = archiveByPath.get(asset.archivePath)
    if (!archived) {
      issues.push(
        sanitizeBackupIssue({
          code: "MISSING_ARCHIVE_ASSET",
          severity: "error",
          path: asset.archivePath,
          assetId: asset.assetId,
          message: `Declared backup asset "${asset.assetId}" is missing from archive at "${asset.archivePath}".`,
        }),
      )
      continue
    }
    if (archived.byteLength !== asset.byteLength) {
      issues.push(
        sanitizeBackupIssue({
          code: "ASSET_SIZE_MISMATCH",
          severity: "error",
          path: asset.archivePath,
          assetId: asset.assetId,
          message: `Backup asset "${asset.assetId}" size mismatch: expected ${asset.byteLength} bytes, found ${archived.byteLength} bytes.`,
        }),
      )
      continue
    }
    if (archived.sha256 !== asset.sha256) {
      issues.push(
        sanitizeBackupIssue({
          code: "ASSET_SHA256_MISMATCH",
          severity: "error",
          path: asset.archivePath,
          assetId: asset.assetId,
          message: `Backup asset "${asset.assetId}" SHA-256 mismatch: expected ${asset.sha256}, computed ${archived.sha256}.`,
        }),
      )
      continue
    }
    verifiedAssetCount += 1
  }

  for (const file of params.archiveFiles) {
    if (!expectedPaths.has(file.path)) {
      issues.push(
        sanitizeBackupIssue({
          code: "UNEXPECTED_ARCHIVE_ENTRY",
          severity: "error",
          path: file.path,
          message: `Unexpected undeclared archive entry "${file.path}" found in workspace backup.`,
        }),
      )
    }
  }

  const hasErrors = issues.some((i) => i.severity === "error")
  return {
    report: buildReport({
      ok: !hasErrors,
      formatVersion: manifest.formatVersion,
      backupId: manifest.backupId,
      workspaceId: manifest.workspaceId,
      createdAt: manifest.createdAt,
      sqliteSchemaVersion: manifest.sqliteSchemaVersion,
      minCompatibleSchemaVersion: manifest.minCompatibleSchemaVersion,
      sqliteSnapshotSha256: manifest.sqliteSnapshotSha256,
      sqliteSnapshotBytes: manifest.sqliteSnapshotBytes,
      manifestDigestSha256: manifest.manifestDigestSha256,
      verifiedAssetCount,
      inventorySummary: manifest.inventorySummary,
    }),
    manifest,
  }
}

export interface VerifyWorkspaceBackupStreamOptions {
  readonly createSha256?: CreateSha256Hasher
  readonly maxSupportedSqliteSchemaVersion?: number
  readonly maxArchiveBytes?: number
  readonly maxEntries?: number
  readonly maxManifestBytes?: number
  readonly now?: () => string
}

export async function verifyWorkspaceBackupStream(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options?: VerifyWorkspaceBackupStreamOptions,
): Promise<{
  readonly report: WorkspaceBackupVerifyReport
  readonly manifest: WorkspaceBackupManifest | null
}> {
  const verifiedAt = (options?.now ?? (() => new Date().toISOString()))()
  const scan = await scanPaxTarStream(chunks, {
    createSha256: options?.createSha256,
    captureContentPaths: new Set([WORKSPACE_BACKUP_MANIFEST_PATH]),
    maxCapturedContentBytes:
      options?.maxManifestBytes ?? DEFAULT_MAX_BACKUP_MANIFEST_BYTES,
    maxArchiveBytes: options?.maxArchiveBytes,
    maxEntries: options?.maxEntries,
  })

  const containerIssues = scan.issues.map(mapContainerIssueToBackupIssue)
  const manifestEntry = scan.entries.find(
    (entry) => entry.path === WORKSPACE_BACKUP_MANIFEST_PATH,
  )

  if (!manifestEntry || !manifestEntry.contentBytes) {
    const issues: WorkspaceBackupVerifyIssue[] = [
      ...containerIssues,
      sanitizeBackupIssue({
        code: "MISSING_MANIFEST",
        severity: "error",
        path: WORKSPACE_BACKUP_MANIFEST_PATH,
        message: `Workspace backup archive is missing required "${WORKSPACE_BACKUP_MANIFEST_PATH}".`,
      }),
    ]
    return {
      report: WorkspaceBackupVerifyReportSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        ok: false,
        format: WORKSPACE_BACKUP_FORMAT_ID,
        formatVersion: null,
        backupId: null,
        workspaceId: null,
        createdAt: null,
        sqliteSchemaVersion: null,
        minCompatibleSchemaVersion: null,
        sqliteSnapshotSha256: null,
        sqliteSnapshotBytes: null,
        manifestDigestSha256: null,
        archiveSha256: scan.archiveSha256,
        archiveByteLength: scan.archiveByteLength,
        tarEntryCount: scan.entryCount,
        verifiedAssetCount: 0,
        inventorySummary: null,
        issues,
        verifiedAt,
      }),
      manifest: null,
    }
  }

  let rawManifest: unknown
  try {
    rawManifest = JSON.parse(decodeUtf8Safe(manifestEntry.contentBytes))
  } catch {
    const issues: WorkspaceBackupVerifyIssue[] = [
      ...containerIssues,
      sanitizeBackupIssue({
        code: "INVALID_MANIFEST_JSON",
        severity: "error",
        path: WORKSPACE_BACKUP_MANIFEST_PATH,
        message: `Workspace backup "${WORKSPACE_BACKUP_MANIFEST_PATH}" is not valid JSON.`,
      }),
    ]
    return {
      report: WorkspaceBackupVerifyReportSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        ok: false,
        format: WORKSPACE_BACKUP_FORMAT_ID,
        formatVersion: null,
        backupId: null,
        workspaceId: null,
        createdAt: null,
        sqliteSchemaVersion: null,
        minCompatibleSchemaVersion: null,
        sqliteSnapshotSha256: null,
        sqliteSnapshotBytes: null,
        manifestDigestSha256: null,
        archiveSha256: scan.archiveSha256,
        archiveByteLength: scan.archiveByteLength,
        tarEntryCount: scan.entryCount,
        verifiedAssetCount: 0,
        inventorySummary: null,
        issues,
        verifiedAt,
      }),
      manifest: null,
    }
  }

  return verifyWorkspaceBackupManifest({
    rawManifest,
    archiveFiles: scan.entries.map((entry) => ({
      path: entry.path,
      sha256: entry.sha256,
      byteLength: entry.byteLength,
    })),
    archiveSha256: scan.archiveSha256,
    archiveByteLength: scan.archiveByteLength,
    maxSupportedSqliteSchemaVersion: options?.maxSupportedSqliteSchemaVersion,
    containerIssues,
    createSha256: options?.createSha256,
    now: () => verifiedAt,
  })
}
