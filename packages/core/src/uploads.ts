import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { basename, dirname, isAbsolute, relative, resolve } from "node:path"
import {
  SCHEMA_VERSION,
  SafeUploadFileNameSchema,
  type UploadFileStageData,
  UploadFileStageDataSchema,
  type UploadSession,
  UploadSessionSchema,
  type UploadStagedFile,
  UploadStagedFileSchema,
} from "@medical-spatial/contracts"
import { CoreStoreError, isErrnoException } from "./errors.js"
import { assertSafeSegment, resolveContainedPath } from "./paths.js"
import type { StoreFaultHooks, WorkspaceStore } from "./store.js"

export const DEFAULT_UPLOAD_TTL_SECONDS = 900 as const
export const DEFAULT_UPLOAD_MAX_BYTES = 512 * 1024 * 1024
export const DEFAULT_UPLOAD_MAX_FILE_BYTES = 64 * 1024 * 1024
export const DEFAULT_UPLOAD_MAX_FILES = 2048
const STREAM_HASH_CHUNK_BYTES = 1024 * 1024
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i

// Tracks currently streaming in-flight bytes per upload session so concurrent over-quota streams fail fast.
const inFlightUploadBytesBySession = new Map<string, number>()

export interface UploadQuotaConfig {
  readonly defaultTtlSeconds?: number
  readonly maxBytes?: number
  readonly maxFileBytes?: number
  readonly maxFiles?: number
}

function normalizePathForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p
}

export function isPathContainedInCanonicalRoot(
  canonicalRoot: string,
  canonicalTarget: string,
): boolean {
  const normRoot = normalizePathForCompare(canonicalRoot)
  const normTarget = normalizePathForCompare(canonicalTarget)
  const rel = relative(normRoot, normTarget)
  if (rel === "") return true
  if (isAbsolute(rel)) return false
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
    return false
  }
  return true
}

export function assertDirectoryPathWithinAllowedRoots(
  rawDirectoryPath: string,
  allowedImportRoots: readonly string[],
): { canonicalCandidate: string; matchedRoot: string } {
  const trimmed = rawDirectoryPath.trim()
  if (!trimmed || trimmed.includes("\0")) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Import directoryPath must be a non-empty path.",
      { details: { field: "source.directoryPath" } },
    )
  }

  if (allowedImportRoots.length === 0) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Local directory import is disabled because no authorized import roots are configured.",
      {
        details: { reason: "IMPORT_ROOTS_NOT_CONFIGURED" },
        suggestions: [
          "Configure allowedImportRoots on the Core service or upload files via POST /v1/uploads.",
        ],
      },
    )
  }

  const canonicalRoots: string[] = []
  for (const rawRoot of allowedImportRoots) {
    const cleanRoot = rawRoot.trim()
    if (!cleanRoot) continue
    try {
      const resolvedRoot = resolve(cleanRoot)
      if (existsSync(resolvedRoot)) {
        canonicalRoots.push(realpathSync(resolvedRoot))
      }
    } catch {
      // ignore unresolvable root entry
    }
  }

  if (canonicalRoots.length === 0) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Import directory falls outside configured authorized import roots.",
      { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" } },
    )
  }

  const resolvedCandidate = resolve(trimmed)
  let existingAncestor = resolvedCandidate
  const trailingSegments: string[] = []
  while (!existsSync(existingAncestor)) {
    const parent = dirname(existingAncestor)
    if (parent === existingAncestor) break
    trailingSegments.unshift(relative(parent, existingAncestor))
    existingAncestor = parent
  }

  let canonicalCandidate: string
  try {
    const canonicalAncestor = existsSync(existingAncestor)
      ? realpathSync(existingAncestor)
      : existingAncestor
    canonicalCandidate =
      trailingSegments.length > 0
        ? resolve(canonicalAncestor, ...trailingSegments)
        : canonicalAncestor
  } catch {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Import directory falls outside configured authorized import roots.",
      { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" } },
    )
  }

  const matchedRoot = canonicalRoots.find((root) =>
    isPathContainedInCanonicalRoot(root, canonicalCandidate),
  )
  if (!matchedRoot) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Import directory falls outside configured authorized import roots.",
      {
        details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" },
        suggestions: [
          "Place CT DICOM files inside an authorized import directory or stage them via POST /v1/uploads.",
        ],
      },
    )
  }

  return { canonicalCandidate, matchedRoot }
}

export function resolveAuthorizedImportDirectory(
  rawDirectoryPath: string,
  allowedImportRoots: readonly string[],
): { canonicalDir: string; matchedRoot: string } {
  const { canonicalCandidate, matchedRoot } =
    assertDirectoryPathWithinAllowedRoots(rawDirectoryPath, allowedImportRoots)

  if (!existsSync(canonicalCandidate) || !statSync(canonicalCandidate).isDirectory()) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Authorized import directory does not exist or is not a directory.",
      { details: { reason: "IMPORT_DIR_NOT_FOUND" } },
    )
  }

  return {
    canonicalDir: realpathSync(canonicalCandidate),
    matchedRoot,
  }
}

export function resolveAuthorizedImportFilePath(
  rawPath: string,
  allowedImportRoots: readonly string[],
): { canonicalFilePath: string; matchedRoot: string; fileName: string } {
  const { canonicalCandidate, matchedRoot } =
    assertDirectoryPathWithinAllowedRoots(rawPath, allowedImportRoots)

  if (!existsSync(canonicalCandidate)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Authorized import SEG path does not exist.",
      { details: { reason: "IMPORT_PATH_NOT_FOUND" } },
    )
  }

  const realTarget = realpathSync(canonicalCandidate)
  if (!isPathContainedInCanonicalRoot(matchedRoot, realTarget)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Import SEG path escapes configured authorized import roots.",
      { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" } },
    )
  }

  const stat = statSync(realTarget)
  if (stat.isFile()) {
    return {
      canonicalFilePath: realTarget,
      matchedRoot,
      fileName: basename(realTarget),
    }
  }

  if (stat.isDirectory()) {
    const entries = readdirSync(realTarget)
      .filter((name) => !name.startsWith("."))
      .map((name) => resolve(realTarget, name))
      .filter((full) => {
        try {
          return statSync(full).isFile()
        } catch {
          return false
        }
      })

    const dcmEntries = entries.filter((p) => p.toLowerCase().endsWith(".dcm"))
    const selected =
      entries.length === 1
        ? entries[0]
        : dcmEntries.length === 1
          ? dcmEntries[0]
          : null

    if (!selected) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        entries.length === 0
          ? "Authorized SEG import directory contains no files."
          : `Authorized SEG import directory contains ${entries.length} files; specify the exact SEG .dcm file path.`,
        {
          details: {
            reason:
              entries.length === 0
                ? "SEG_FILE_NOT_FOUND"
                : "SEG_FILE_AMBIGUOUS",
            fileCount: entries.length,
          },
        },
      )
    }

    const realSelected = realpathSync(selected)
    if (!isPathContainedInCanonicalRoot(matchedRoot, realSelected)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        "SEG file inside authorized directory escapes configured import roots.",
        { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" } },
      )
    }

    return {
      canonicalFilePath: realSelected,
      matchedRoot,
      fileName: basename(realSelected),
    }
  }

  throw new CoreStoreError(
    "INVALID_ARGUMENT",
    "Authorized import SEG path must be a regular file or directory.",
    { details: { reason: "INVALID_IMPORT_TARGET" } },
  )
}

export function resolveAuthorizedImportPath(
  rawPath: string,
  allowedImportRoots: readonly string[],
): { canonicalPath: string; matchedRoot: string; isDirectory: boolean } {
  const { canonicalCandidate, matchedRoot } =
    assertDirectoryPathWithinAllowedRoots(rawPath, allowedImportRoots)

  if (!existsSync(canonicalCandidate)) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      "Authorized import path does not exist.",
      { details: { reason: "IMPORT_PATH_NOT_FOUND" } },
    )
  }

  const stat = statSync(canonicalCandidate)
  if (!stat.isDirectory() && !stat.isFile()) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Authorized import path must be a regular file or directory.",
      { details: { reason: "IMPORT_PATH_INVALID_TYPE" } },
    )
  }

  const realTarget = realpathSync(canonicalCandidate)
  if (!isPathContainedInCanonicalRoot(matchedRoot, realTarget)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Import path escapes configured authorized import roots.",
      { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" } },
    )
  }

  return {
    canonicalPath: realTarget,
    matchedRoot,
    isDirectory: stat.isDirectory(),
  }
}

export function hashFileStreamingSync(filePath: string): {
  sha256: string
  byteLength: number
} {
  const hash = createHash("sha256")
  const buffer = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES)
  const fd = openSync(filePath, "r")
  let byteLength = 0
  try {
    while (true) {
      const readBytes = readSync(fd, buffer, 0, buffer.length, null)
      if (readBytes <= 0) break
      hash.update(buffer.subarray(0, readBytes))
      byteLength += readBytes
    }
  } finally {
    closeSync(fd)
  }
  return {
    sha256: hash.digest("hex"),
    byteLength,
  }
}

function uploadSessionRootDir(
  workspaceRootDir: string,
  uploadSessionId: string,
): string {
  const safeId = assertSafeSegment(uploadSessionId, "uploadSessionId")
  return resolveContainedPath(workspaceRootDir, "staging", "uploads", safeId)
}

function uploadSessionMetaPath(
  workspaceRootDir: string,
  uploadSessionId: string,
): string {
  const safeId = assertSafeSegment(uploadSessionId, "uploadSessionId")
  return resolveContainedPath(
    workspaceRootDir,
    "staging",
    "uploads",
    safeId,
    "session.json",
  )
}

export function uploadSessionFilesDir(
  workspaceRootDir: string,
  uploadSessionId: string,
): string {
  const safeId = assertSafeSegment(uploadSessionId, "uploadSessionId")
  return resolveContainedPath(
    workspaceRootDir,
    "staging",
    "uploads",
    safeId,
    "files",
  )
}

function writeJsonAtomically(targetPath: string, payload: unknown): void {
  const tmpPath = `${targetPath}.${randomUUID().replaceAll("-", "").slice(0, 12)}.tmp`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    renameSync(tmpPath, targetPath)
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // best effort
      }
    }
  }
}

export function readUploadSessionRecord(
  workspaceRootDir: string,
  uploadSessionId: string,
): UploadSession | null {
  const metaPath = uploadSessionMetaPath(workspaceRootDir, uploadSessionId)
  if (!existsSync(metaPath)) {
    return null
  }
  try {
    const raw = JSON.parse(readFileSync(metaPath, "utf8")) as unknown
    const parsed = UploadSessionSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function isUploadSessionExpired(
  session: UploadSession,
  nowMs: number = Date.now(),
): boolean {
  const expiresMs = Date.parse(session.expiresAt)
  return !Number.isFinite(expiresMs) || nowMs >= expiresMs
}

export function createUploadSession(
  store: WorkspaceStore,
  input: {
    projectId: string
    actorId: string
    ttlSeconds?: number
    limits?: UploadQuotaConfig
    nowMs?: () => number
  },
): UploadSession {
  const projectId = assertSafeSegment(input.projectId, "projectId")
  const actorId = assertSafeSegment(input.actorId, "actorId")
  const project = store.getProject(projectId)
  if (!project) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Project "${projectId}" does not exist in workspace "${store.workspaceId}".`,
      { details: { workspaceId: store.workspaceId, projectId } },
    )
  }

  const ttlSeconds =
    input.ttlSeconds ??
    input.limits?.defaultTtlSeconds ??
    DEFAULT_UPLOAD_TTL_SECONDS
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 86400) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "ttlSeconds must be an integer between 1 and 86400.",
      { details: { field: "ttlSeconds" } },
    )
  }

  const maxBytes = input.limits?.maxBytes ?? DEFAULT_UPLOAD_MAX_BYTES
  const maxFileBytes = input.limits?.maxFileBytes ?? DEFAULT_UPLOAD_MAX_FILE_BYTES
  const maxFiles = input.limits?.maxFiles ?? DEFAULT_UPLOAD_MAX_FILES

  const nowMs = input.nowMs ? input.nowMs() : Date.now()
  const createdAt = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString()
  const uploadSessionId = `upl-${randomUUID().replaceAll("-", "").slice(0, 16)}`

  const sessionDir = uploadSessionRootDir(store.paths.rootDir, uploadSessionId)
  const filesDir = uploadSessionFilesDir(store.paths.rootDir, uploadSessionId)
  mkdirSync(filesDir, { recursive: true })

  const session = UploadSessionSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    uploadSessionId,
    workspaceId: store.workspaceId,
    projectId,
    actorId,
    createdAt,
    expiresAt,
    maxBytes,
    maxFileBytes,
    maxFiles,
    totalBytes: 0,
    fileCount: 0,
    files: [],
  })

  writeJsonAtomically(
    uploadSessionMetaPath(store.paths.rootDir, uploadSessionId),
    session,
  )

  // Confirm directory still exists
  if (!existsSync(sessionDir)) {
    throw new CoreStoreError(
      "INTERNAL_ERROR",
      "Failed to initialize upload staging directory.",
    )
  }

  return session
}

export async function stageUploadFileFromStream(
  store: WorkspaceStore,
  input: {
    uploadSessionId: string
    fileName: string
    mediaType?: string
    stream: ReadableStream<Uint8Array> | null
    expectedContentLength?: number
    nowMs?: () => number
    faults?: StoreFaultHooks
  },
): Promise<UploadFileStageData> {
  const safeSessionId = assertSafeSegment(
    input.uploadSessionId,
    "uploadSessionId",
  )
  const parsedFileName = SafeUploadFileNameSchema.safeParse(input.fileName)
  if (!parsedFileName.success) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Invalid upload fileName: must be a safe basename without path separators or traversal.",
      { details: { field: "fileName", reason: "INVALID_FILE_NAME" } },
    )
  }
  const fileName = parsedFileName.data

  const rawMediaType = (input.mediaType ?? "application/dicom")
    .split(";")[0]
    .trim()
  const mediaType = MEDIA_TYPE_RE.test(rawMediaType)
    ? rawMediaType
    : "application/octet-stream"

  const session = readUploadSessionRecord(store.paths.rootDir, safeSessionId)
  if (!session) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Upload session "${safeSessionId}" does not exist.`,
      { details: { uploadSessionId: safeSessionId, reason: "UPLOAD_SESSION_NOT_FOUND" } },
    )
  }

  const nowMs = input.nowMs ? input.nowMs() : Date.now()
  if (isUploadSessionExpired(session, nowMs)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Upload session "${safeSessionId}" has expired.`,
      {
        details: {
          reason: "UPLOAD_EXPIRED",
          uploadSessionId: safeSessionId,
          expiresAt: session.expiresAt,
        },
        suggestions: ["Create a new upload session via POST /v1/uploads."],
      },
    )
  }

  const existingFile = session.files.find((f) => f.fileName === fileName)
  const projectedCount = existingFile ? session.fileCount : session.fileCount + 1
  if (projectedCount > session.maxFiles) {
    throw new CoreStoreError(
      "LIMIT_EXCEEDED",
      `Upload session exceeds maximum file limit of ${session.maxFiles}.`,
      {
        details: {
          reason: "UPLOAD_FILE_LIMIT_EXCEEDED",
          maxFiles: session.maxFiles,
          currentFileCount: session.fileCount,
        },
      },
    )
  }

  const baseBytesWithoutReplaced =
    session.totalBytes - (existingFile?.byteLength ?? 0)
  const sessionFlightKey = `${store.paths.rootDir}\0${safeSessionId}`
  const currentInFlightAtStart =
    inFlightUploadBytesBySession.get(sessionFlightKey) ?? 0

  if (
    input.expectedContentLength !== undefined &&
    Number.isFinite(input.expectedContentLength)
  ) {
    if (input.expectedContentLength <= 0) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Uploaded file must be non-empty.",
        { details: { reason: "EMPTY_UPLOAD", fileName } },
      )
    }
    if (input.expectedContentLength > session.maxFileBytes) {
      throw new CoreStoreError(
        "LIMIT_EXCEEDED",
        `Uploaded file exceeds per-file limit of ${session.maxFileBytes} bytes.`,
        {
          details: {
            reason: "UPLOAD_FILE_TOO_LARGE",
            maxFileBytes: session.maxFileBytes,
            contentLength: input.expectedContentLength,
          },
        },
      )
    }
    if (
      baseBytesWithoutReplaced +
        currentInFlightAtStart +
        input.expectedContentLength >
      session.maxBytes
    ) {
      throw new CoreStoreError(
        "LIMIT_EXCEEDED",
        `Upload session exceeds total byte quota of ${session.maxBytes} bytes.`,
        {
          details: {
            reason: "UPLOAD_QUOTA_EXCEEDED",
            maxBytes: session.maxBytes,
            currentTotalBytes: session.totalBytes,
          },
        },
      )
    }
  }

  if (!input.stream) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Upload request body stream is missing or empty.",
      { details: { reason: "EMPTY_UPLOAD", fileName } },
    )
  }

  const filesDir = uploadSessionFilesDir(store.paths.rootDir, safeSessionId)
  mkdirSync(filesDir, { recursive: true })
  const targetFilePath = resolveContainedPath(
    store.paths.rootDir,
    "staging",
    "uploads",
    safeSessionId,
    "files",
    fileName,
  )
  const tmpFileName = `.${fileName}.${randomUUID().replaceAll("-", "").slice(0, 12)}.tmp`
  const tmpFilePath = resolveContainedPath(
    store.paths.rootDir,
    "staging",
    "uploads",
    safeSessionId,
    "files",
    tmpFileName,
  )

  const hash = createHash("sha256")
  let byteLength = 0
  let reservedInFlightBytes = 0
  let fd: number | null = null
  const reader = input.stream.getReader()

  const releaseInFlightBytes = (): void => {
    if (reservedInFlightBytes <= 0) return
    const next =
      (inFlightUploadBytesBySession.get(sessionFlightKey) ?? 0) -
      reservedInFlightBytes
    reservedInFlightBytes = 0
    if (next <= 0) {
      inFlightUploadBytesBySession.delete(sessionFlightKey)
    } else {
      inFlightUploadBytesBySession.set(sessionFlightKey, next)
    }
  }

  let committedStageData: UploadFileStageData

  try {
    fd = openSync(tmpFilePath, "wx")
    while (true) {
      let chunkResult: { done: boolean; value?: Uint8Array }
      try {
        chunkResult = await reader.read()
      } catch (readErr) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Upload stream was interrupted before completion.",
          {
            details: { reason: "INCOMPLETE_UPLOAD", fileName },
            cause: readErr,
          },
        )
      }
      if (chunkResult.done) break
      const chunk = chunkResult.value
      if (!chunk || chunk.byteLength === 0) continue

      if (input.faults?.simulateEnospc) {
        throw Object.assign(
          new Error("ENOSPC: no space left on device, write"),
          { code: "ENOSPC" },
        )
      }

      const nextFileBytes = byteLength + chunk.byteLength
      if (nextFileBytes > session.maxFileBytes) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Uploaded file exceeds per-file limit of ${session.maxFileBytes} bytes.`,
          {
            details: {
              reason: "UPLOAD_FILE_TOO_LARGE",
              maxFileBytes: session.maxFileBytes,
            },
          },
        )
      }
      const projectedInFlight =
        (inFlightUploadBytesBySession.get(sessionFlightKey) ?? 0) +
        chunk.byteLength
      if (baseBytesWithoutReplaced + projectedInFlight > session.maxBytes) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Upload session exceeds total byte quota of ${session.maxBytes} bytes.`,
          {
            details: {
              reason: "UPLOAD_QUOTA_EXCEEDED",
              maxBytes: session.maxBytes,
            },
          },
        )
      }
      inFlightUploadBytesBySession.set(sessionFlightKey, projectedInFlight)
      reservedInFlightBytes += chunk.byteLength
      byteLength = nextFileBytes

      hash.update(chunk)
      let offset = 0
      while (offset < chunk.byteLength) {
        const written = writeSync(fd, chunk, offset, chunk.byteLength - offset)
        if (written <= 0) {
          throw new Error("Short write while staging uploaded file.")
        }
        offset += written
      }
    }

    if (byteLength === 0) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Uploaded file must not be empty.",
        { details: { reason: "EMPTY_UPLOAD", fileName } },
      )
    }

    if (
      input.expectedContentLength !== undefined &&
      Number.isFinite(input.expectedContentLength) &&
      byteLength !== input.expectedContentLength
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Uploaded stream ended early (${byteLength} bytes received, expected ${input.expectedContentLength}).`,
        {
          details: {
            reason: "INCOMPLETE_UPLOAD",
            fileName,
            expectedByteLength: input.expectedContentLength,
            actualByteLength: byteLength,
          },
        },
      )
    }

    fsyncSync(fd)
    closeSync(fd)
    fd = null

    // Synchronous post-stream commit section (ZERO awaits until after session.json update):
    // Re-read authoritative latestSession and enforce existence, expiry, maxFiles, and maxBytes
    // BEFORE renaming tmpFilePath into files/ or mutating session.json.
    const latestSession = readUploadSessionRecord(
      store.paths.rootDir,
      safeSessionId,
    )
    if (!latestSession) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Upload session "${safeSessionId}" no longer exists.`,
        {
          details: {
            uploadSessionId: safeSessionId,
            reason: "UPLOAD_SESSION_NOT_FOUND",
          },
        },
      )
    }

    const commitNowMs = input.nowMs ? input.nowMs() : Date.now()
    if (isUploadSessionExpired(latestSession, commitNowMs)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Upload session "${safeSessionId}" has expired.`,
        {
          details: {
            reason: "UPLOAD_EXPIRED",
            uploadSessionId: safeSessionId,
            expiresAt: latestSession.expiresAt,
          },
          suggestions: ["Create a new upload session via POST /v1/uploads."],
        },
      )
    }

    const sha256 = hash.digest("hex")
    const uploadedAt = new Date(commitNowMs).toISOString()
    const stagedFile: UploadStagedFile = UploadStagedFileSchema.parse({
      fileName,
      sha256,
      byteLength,
      mediaType,
      uploadedAt,
    })

    const updatedFiles = [
      ...latestSession.files.filter((f) => f.fileName !== fileName),
      stagedFile,
    ].sort((a, b) => a.fileName.localeCompare(b.fileName))

    if (updatedFiles.length > latestSession.maxFiles) {
      throw new CoreStoreError(
        "LIMIT_EXCEEDED",
        `Upload session exceeds maximum file limit of ${latestSession.maxFiles}.`,
        {
          details: {
            reason: "UPLOAD_FILE_LIMIT_EXCEEDED",
            maxFiles: latestSession.maxFiles,
            currentFileCount: latestSession.fileCount,
          },
        },
      )
    }

    const totalBytes = updatedFiles.reduce((acc, f) => acc + f.byteLength, 0)
    if (totalBytes > latestSession.maxBytes) {
      throw new CoreStoreError(
        "LIMIT_EXCEEDED",
        `Upload session exceeds total byte quota of ${latestSession.maxBytes} bytes.`,
        {
          details: {
            reason: "UPLOAD_QUOTA_EXCEEDED",
            maxBytes: latestSession.maxBytes,
            currentTotalBytes: latestSession.totalBytes,
          },
        },
      )
    }

    const updatedSession = UploadSessionSchema.parse({
      ...latestSession,
      totalBytes,
      fileCount: updatedFiles.length,
      files: updatedFiles,
    })

    renameSync(tmpFilePath, targetFilePath)
    writeJsonAtomically(
      uploadSessionMetaPath(store.paths.rootDir, safeSessionId),
      updatedSession,
    )
    releaseInFlightBytes()

    committedStageData = UploadFileStageDataSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      uploadSessionId: safeSessionId,
      workspaceId: updatedSession.workspaceId,
      projectId: updatedSession.projectId,
      file: stagedFile,
      totalBytes: updatedSession.totalBytes,
      fileCount: updatedSession.fileCount,
      expiresAt: updatedSession.expiresAt,
    })
  } catch (err) {
    releaseInFlightBytes()
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
      fd = null
    }
    try {
      await reader.cancel().catch(() => {})
    } catch {
      // ignore
    }
    if (existsSync(tmpFilePath)) {
      try {
        unlinkSync(tmpFilePath)
      } catch {
        // ignore
      }
    }
    if (err instanceof CoreStoreError) {
      throw err
    }
    if (isErrnoException(err) && err.code === "ENOSPC") {
      throw new CoreStoreError(
        "LIMIT_EXCEEDED",
        "Insufficient disk space (ENOSPC) while staging uploaded file.",
        {
          retryable: true,
          details: { errno: "ENOSPC", stage: "upload_staging" },
        },
      )
    }
    throw new CoreStoreError(
      "INTERNAL_ERROR",
      "Failed to stream uploaded file to staging area.",
      { retryable: true, cause: err },
    )
  } finally {
    releaseInFlightBytes()
    reader.releaseLock()
  }

  return committedStageData
}

export function validateUploadSessionForImport(
  store: WorkspaceStore,
  input: {
    uploadSessionId: string
    projectId: string
    actorId: string
    nowMs?: () => number
    verifyFileDigests?: boolean
    minFiles?: number
  },
): { session: UploadSession; filesDir: string } {
  const safeId = assertSafeSegment(input.uploadSessionId, "uploadSessionId")
  const session = readUploadSessionRecord(store.paths.rootDir, safeId)
  if (!session) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Upload session "${safeId}" does not exist in workspace "${store.workspaceId}".`,
      { details: { reason: "UPLOAD_SESSION_NOT_FOUND", uploadSessionId: safeId } },
    )
  }

  if (
    session.workspaceId !== store.workspaceId ||
    session.projectId !== input.projectId ||
    session.actorId !== input.actorId
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Upload session "${safeId}" is not accessible for this project or caller.`,
      { details: { reason: "UPLOAD_SESSION_FORBIDDEN", uploadSessionId: safeId } },
    )
  }

  const nowMs = input.nowMs ? input.nowMs() : Date.now()
  if (isUploadSessionExpired(session, nowMs)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Upload session "${safeId}" has expired and cannot be imported.`,
      {
        details: {
          reason: "UPLOAD_EXPIRED",
          uploadSessionId: safeId,
          expiresAt: session.expiresAt,
        },
        suggestions: ["Create a new upload session via POST /v1/uploads and re-upload the DICOM files."],
      },
    )
  }

  const minFiles = input.minFiles ?? 2
  if (session.files.length < minFiles) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Upload session "${safeId}" contains fewer than ${minFiles} staged file(s) (${session.files.length} staged).`,
      {
        details: {
          reason: "INCOMPLETE_UPLOAD",
          uploadSessionId: safeId,
          fileCount: session.files.length,
          minFiles,
        },
        suggestions: [
          `Upload at least ${minFiles} file(s) before triggering import.`,
        ],
      },
    )
  }

  const filesDir = uploadSessionFilesDir(store.paths.rootDir, safeId)
  if (!existsSync(filesDir) || !statSync(filesDir).isDirectory()) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Upload session "${safeId}" staging directory is missing.`,
      { details: { reason: "UPLOAD_STAGING_MISSING", uploadSessionId: safeId } },
    )
  }

  if (input.verifyFileDigests) {
    const diskNames = new Set(
      readdirSync(filesDir).filter((name) => !name.startsWith(".")),
    )
    if (diskNames.size !== session.files.length) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Upload session "${safeId}" staged file count on disk disagrees with session manifest.`,
        { details: { reason: "UPLOAD_MANIFEST_MISMATCH", uploadSessionId: safeId } },
      )
    }
    for (const fileMeta of session.files) {
      const fullPath = resolveContainedPath(
        store.paths.rootDir,
        "staging",
        "uploads",
        safeId,
        "files",
        fileMeta.fileName,
      )
      if (!existsSync(fullPath)) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Staged file "${fileMeta.fileName}" is missing from upload session "${safeId}".`,
          { details: { reason: "UPLOAD_FILE_MISSING", uploadSessionId: safeId } },
        )
      }
      const actual = hashFileStreamingSync(fullPath)
      if (
        actual.byteLength !== fileMeta.byteLength ||
        actual.sha256 !== fileMeta.sha256
      ) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Staged file "${fileMeta.fileName}" failed integrity verification against server-measured upload digest.`,
          {
            details: {
              reason: "UPLOAD_DIGEST_MISMATCH",
              uploadSessionId: safeId,
              fileName: fileMeta.fileName,
            },
          },
        )
      }
    }
  }

  return { session, filesDir }
}

export function removeUploadSessionDir(
  workspaceRootDir: string,
  uploadSessionId: string,
): void {
  try {
    const dir = uploadSessionRootDir(workspaceRootDir, uploadSessionId)
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}
