import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { resolve } from "node:path"
import {
  type ArtifactRef,
  ArtifactRefSchema,
  type AuthPrincipal,
  PROJECT_PACKAGE_FORMAT_ID,
  PROJECT_PACKAGE_MANIFEST_PATH,
  type ProjectBundleVerifyIssue,
  type ProjectImportInput,
  ProjectImportInputSchema,
  type ProjectImportOutput,
  ProjectImportOutputSchema,
  type ProjectImportProvenanceHop,
  type ProjectImportSourceReferenceRevision,
  type ProjectImportSourceReviewEventRecord,
  type ProjectImportSourceReviewRecord,
  type ProjectInspectImportProvenanceInput,
  ProjectInspectImportProvenanceInputSchema,
  type ProjectInspectImportProvenanceOutput,
  ProjectInspectImportProvenanceOutputSchema,
  type ProjectPackageManifest,
  ProjectPackageManifestSchema,
  type ProjectPackageRevisionEntry,
  type ResearchRunInputRevision,
  ResearchRunInputRevisionSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  WORKSPACE_SCOPE_SENTINEL,
  isProjectAllowedForPrincipal,
  isSafeArchivePath,
  resolveAuthorizedProjectIds,
  scanPaxTarStream,
  verifyProjectBundleManifest,
} from "@medical-spatial/contracts"
import { sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import type {
  OperationRegistry,
  SyncOperationWithReceiptResult,
} from "./operation-registry.js"
import { createNodeSha256Hasher } from "./pax-tar.js"
import { assertSafeSegment, resolveContainedPath, stagingDirPath } from "./paths.js"
import type {
  CommitImportedProjectArchivedRunInput,
  CommitImportedProjectArtifactInput,
  CommitImportedProjectAssetInput,
  CommitImportedProjectCommentInput,
  CommitImportedProjectCommentReplyInput,
  CommitImportedProjectRevisionInput,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"
import { assertDirectoryPathWithinAllowedRoots } from "./uploads.js"

export const DEFAULT_MAX_IMPORT_BYTES = 16 * 1024 * 1024 * 1024 // 16 GiB safety cap
export const DEFAULT_MAX_IMPORT_ENTRIES = 250_000
const DEFAULT_MAX_MANIFEST_BYTES = 128 * 1024 * 1024

export interface ProjectImportFaultHooks {
  readonly failDuringStaging?: boolean
  readonly failAfterExtract?: boolean
  readonly failBeforeDbCommit?: boolean
  readonly failAfterProjectInsert?: boolean
  readonly storeFaults?: StoreFaultHooks
}

export interface ProjectImportOperationsOptions {
  readonly allowedImportRoots?: readonly string[]
  readonly getFaultHooks?: () => ProjectImportFaultHooks | undefined
  readonly now?: () => string
}

// --- Ephemeral Staged Bundle Registry (for HTTP streaming uploads with deterministic idempotency keys) ---

interface ActiveStagedBundleEntry {
  readonly stagedBundleId: string
  readonly workspaceId: string
  readonly actorId: string
  readonly stagingDir: string
  readonly bundleFilePath: string
  readonly archiveSha256: string
  readonly archiveByteLength: number
  refCount: number
}

const activeStagedBundles = new Map<string, ActiveStagedBundleEntry>()

function stagedBundleRegistryKey(workspaceId: string, stagedBundleId: string): string {
  return `${workspaceId}\0${stagedBundleId}`
}

export interface StagedProjectBundleHandle {
  readonly stagedBundleId: string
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

/**
 * Streams an incoming `.msproj.tar` binary stream into workspace staging while
 * enforcing `maxImportBytes` and computing SHA-256. The returned `stagedBundleId`
 * is deterministic on `archiveSha256` so retries with the same `idempotencyKey`
 * and same bundle produce an identical `inputHash` and replay cleanly.
 */
export async function stageProjectBundleFromStream(
  store: WorkspaceStore,
  params: {
    readonly actorId: string
    readonly stream:
      | ReadableStream<Uint8Array>
      | AsyncIterable<Uint8Array>
      | Uint8Array
      | null
    readonly maxImportBytes?: number
  },
): Promise<StagedProjectBundleHandle> {
  if (!params.stream) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Request body stream is required to upload a .msproj.tar project bundle.",
    )
  }

  const maxBytes = params.maxImportBytes ?? DEFAULT_MAX_IMPORT_BYTES
  const tempOpId = `imp-upload-${randomUUID().replaceAll("-", "").slice(0, 16)}`
  const stagingDir = stagingDirPath(store.paths.rootDir, tempOpId)
  const bundleFilePath = resolve(stagingDir, "bundle.msproj.tar")
  mkdirSync(stagingDir, { recursive: true })

  let fd: number | null = null
  const hasher = createHash("sha256")
  let totalBytes = 0

  try {
    fd = openSync(bundleFilePath, "wx")
    for await (const chunk of iterateWebOrAsyncStream(params.stream)) {
      if (chunk.byteLength === 0) continue
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Uploaded project bundle size (${totalBytes} bytes) exceeds maxImportBytes limit (${maxBytes} bytes).`,
          {
            retryable: false,
            details: {
              reason: "IMPORT_LIMIT_EXCEEDED",
              limitType: "maxImportBytes",
              maxImportBytes: maxBytes,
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
            "Short write while staging uploaded project bundle.",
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
    try {
      rmSync(stagingDir, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
    throw err
  }

  const archiveSha256 = hasher.digest("hex")
  const stagedBundleId = `bundle-${archiveSha256.slice(0, 32)}`
  const key = stagedBundleRegistryKey(store.workspaceId, stagedBundleId)
  const existing = activeStagedBundles.get(key)

  let entry: ActiveStagedBundleEntry
  if (existing && existsSync(existing.bundleFilePath)) {
    // Same exact archive bytes already staged concurrently — clean up duplicate temp file & bump refCount
    try {
      rmSync(stagingDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    existing.refCount += 1
    entry = existing
  } else {
    entry = {
      stagedBundleId,
      workspaceId: store.workspaceId,
      actorId: params.actorId,
      stagingDir,
      bundleFilePath,
      archiveSha256,
      archiveByteLength: totalBytes,
      refCount: 1,
    }
    activeStagedBundles.set(key, entry)
  }

  let released = false
  return {
    stagedBundleId,
    archiveSha256,
    archiveByteLength: totalBytes,
    release: () => {
      if (released) return
      released = true
      entry.refCount -= 1
      if (entry.refCount <= 0) {
        if (activeStagedBundles.get(key) === entry) {
          activeStagedBundles.delete(key)
        }
        try {
          rmSync(entry.stagingDir, { recursive: true, force: true })
        } catch {
          // best-effort cleanup
        }
      }
    },
  }
}

// --- Authorization Helper (D03 Step 1, Strictly Before Step 2 Idempotency!) ---

export function assertProjectImportPrincipalAuthorized(params: {
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly rawInput: unknown
  readonly allowedImportRoots: readonly string[]
}): void {
  const { principal, workspaceId, rawInput, allowedImportRoots } = params

  if (
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment-grant-scoped principal "${principal.actorId}" is not authorized to execute "project.import".`,
      {
        details: {
          reason: "COMMENT_GRANT_PROJECT_IMPORT_FORBIDDEN",
          grantId: principal.commentGrantId.trim(),
          operationId: "project.import",
        },
      },
    )
  }

  if (Array.isArray(principal.allowedSegments)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Segment-restricted principal "${principal.actorId}" cannot execute full-project "project.import".`,
      {
        details: {
          reason: "SEGMENT_RESTRICTED_PRINCIPAL_FORBIDDEN",
          operationId: "project.import",
        },
      },
    )
  }

  const rawObj =
    rawInput !== null && typeof rawInput === "object"
      ? (rawInput as { projectId?: unknown; source?: unknown })
      : {}

  const authorizedProjects = resolveAuthorizedProjectIds(principal, workspaceId)
  if (authorizedProjects !== "all") {
    const requestedProjectId =
      typeof rawObj.projectId === "string" ? rawObj.projectId.trim() : ""
    if (
      !requestedProjectId ||
      !isProjectAllowedForPrincipal(principal, workspaceId, requestedProjectId)
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to import new projects outside its authorized project scope in workspace "${workspaceId}".`,
        {
          details: {
            reason: "PROJECT_SCOPE_REQUIRED",
            workspaceId,
            operationId: "project.import",
          },
          suggestions: [
            "Use a principal authorized for workspace-wide project creation or pass an explicitly authorized projectId.",
          ],
        },
      )
    }
  }

  const source =
    rawObj.source !== null && typeof rawObj.source === "object"
      ? (rawObj.source as { kind?: unknown; bundlePath?: unknown })
      : null
  if (source?.kind === "bundlePath" && typeof source.bundlePath === "string") {
    const bundlePath = source.bundlePath.trim()
    if (bundlePath.length > 0) {
      assertDirectoryPathWithinAllowedRoots(bundlePath, allowedImportRoots)
    }
  }
}

// --- Error Mapping for Failed Bundle Verification ---

function throwForBundleVerificationFailure(
  issues: readonly ProjectBundleVerifyIssue[],
): never {
  const errors = issues.filter((i) => i.severity === "error")
  const primary = errors[0] ?? issues[0]
  const code = primary?.code ?? "INVALID_CONTAINER"

  const baseDetails: Record<string, unknown> = {
    reason: code === "REVISION_GRAPH_CYCLE" ? "CYCLIC_DEPENDENCY" : code,
    issueCode: code,
    issueCount: errors.length || issues.length,
    issues: (errors.length > 0 ? errors : issues).slice(0, 15).map((i) => ({
      code: i.code,
      ...(i.path ? { path: i.path } : {}),
      ...(i.pkgRef ? { pkgRef: i.pkgRef } : {}),
      message: i.message,
    })),
  }

  if (code === "IMPORT_LIMIT_EXCEEDED") {
    throw new CoreStoreError(
      "LIMIT_EXCEEDED",
      primary?.message ?? "Project bundle exceeds configured import size or entry limits.",
      { retryable: false, details: baseDetails },
    )
  }
  if (code === "UNSUPPORTED_SCHEMA_VERSION") {
    throw new CoreStoreError(
      "UNSUPPORTED_SCHEMA_VERSION",
      primary?.message ?? "Project bundle manifest uses an unsupported schemaVersion.",
      { retryable: false, details: baseDetails },
    )
  }
  if (code === "INVALID_SPATIAL_GRID") {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      primary?.message ?? "Project bundle failed spatial grid / regular-grid consistency verification.",
      { retryable: false, details: baseDetails },
    )
  }

  throw new CoreStoreError(
    "CORRUPT_ASSET",
    primary?.message ?? "Project bundle failed offline integrity verification.",
    {
      retryable: false,
      details: baseDetails,
      suggestions: [
        "Verify the .msproj.tar bundle offline with `medical project verify-bundle <path>` and obtain an untampered export.",
      ],
    },
  )
}

// --- Single-Pass Streaming Extraction & Verification in Workspace Staging ---

interface ExtractedVerifiedBundle {
  readonly manifest: ProjectPackageManifest
  readonly archiveSha256: string
  readonly archiveByteLength: number
  readonly extractedDiskPathByArchivePath: ReadonlyMap<string, string>
}

async function extractAndVerifyBundleInStaging(params: {
  readonly sourceFilePath: string
  readonly stagingDir: string
  readonly maxImportBytes?: number
  readonly maxImportEntries?: number
  readonly faults?: ProjectImportFaultHooks
  readonly now: () => string
}): Promise<ExtractedVerifiedBundle> {
  const {
    sourceFilePath,
    stagingDir,
    maxImportBytes,
    maxImportEntries,
    faults,
    now,
  } = params

  if (!existsSync(sourceFilePath)) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      "Project bundle archive file does not exist.",
      { details: { reason: "BUNDLE_NOT_FOUND" } },
    )
  }

  const st = statSync(sourceFilePath)
  if (!st.isFile()) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Project bundle source must be a regular .msproj.tar file.",
    )
  }
  if (maxImportBytes !== undefined && st.size > maxImportBytes) {
    throw new CoreStoreError(
      "LIMIT_EXCEEDED",
      `Project bundle size (${st.size} bytes) exceeds maxImportBytes limit (${maxImportBytes} bytes).`,
      {
        details: {
          reason: "IMPORT_LIMIT_EXCEEDED",
          limitType: "maxImportBytes",
          maxImportBytes,
          observedBytes: st.size,
        },
      },
    )
  }

  if (faults?.failDuringStaging) {
    throw new CoreStoreError(
      "INTERNAL_ERROR",
      "Simulated mid-import fault during staging extraction; staging cleaned and zero partial project created.",
      {
        retryable: true,
        details: { reason: "SIMULATED_MID_IMPORT_FAULT", stage: "during-staging" },
      },
    )
  }

  const extractedDir = resolve(stagingDir, "extracted")
  mkdirSync(extractedDir, { recursive: true })

  const extractedDiskPathByArchivePath = new Map<string, string>()
  let activeFd: number | null = null
  let activePath: string | null = null
  let activeDiskPath: string | null = null
  let extractedFileCounter = 0

  const closeActiveFd = (syncFirst: boolean): void => {
    if (activeFd === null) return
    const fdToClose = activeFd
    activeFd = null
    activePath = null
    activeDiskPath = null
    try {
      if (syncFirst) fsyncSync(fdToClose)
    } finally {
      closeSync(fdToClose)
    }
  }

  try {
    const stream = createReadStream(sourceFilePath, {
      highWaterMark: 1024 * 1024,
    })

    const scan = await scanPaxTarStream(stream, {
      createSha256: createNodeSha256Hasher,
      captureContentPaths: new Set([PROJECT_PACKAGE_MANIFEST_PATH]),
      maxCapturedContentBytes: DEFAULT_MAX_MANIFEST_BYTES,
      maxArchiveBytes: maxImportBytes,
      maxEntries: maxImportEntries,
      retainEntries: true,
      onEntryStart(entry) {
        if (entry.path === PROJECT_PACKAGE_MANIFEST_PATH) return
        if (!isSafeArchivePath(entry.path)) return
        if (extractedDiskPathByArchivePath.has(entry.path)) return
        extractedFileCounter += 1
        const outDiskPath = resolve(
          extractedDir,
          `entry-${String(extractedFileCounter).padStart(6, "0")}.bin`,
        )
        activeFd = openSync(outDiskPath, "wx")
        activePath = entry.path
        activeDiskPath = outDiskPath
      },
      onEntryChunk(path, chunk) {
        if (activeFd === null || activePath !== path || chunk.byteLength === 0) {
          return
        }
        let off = 0
        while (off < chunk.byteLength) {
          const written = writeSync(
            activeFd,
            chunk,
            off,
            chunk.byteLength - off,
          )
          if (written <= 0) {
            throw new CoreStoreError(
              "INTERNAL_ERROR",
              "Short write while extracting staged bundle asset.",
            )
          }
          off += written
        }
      },
      onEntryEnd(entry) {
        if (activeFd !== null && activePath === entry.path && activeDiskPath) {
          const diskPath = activeDiskPath
          closeActiveFd(true)
          extractedDiskPathByArchivePath.set(entry.path, diskPath)
        }
      },
    })

    closeActiveFd(false)

    if (faults?.failAfterExtract) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Simulated mid-import fault after staging extraction; staging cleaned and zero partial project created.",
        {
          retryable: true,
          details: { reason: "SIMULATED_MID_IMPORT_FAULT", stage: "after-extract" },
        },
      )
    }

    const manifestEntry = scan.entries.find(
      (entry) => entry.path === PROJECT_PACKAGE_MANIFEST_PATH,
    )
    if (!manifestEntry || !manifestEntry.contentBytes) {
      const issues: ProjectBundleVerifyIssue[] = [
        ...scan.issues,
        {
          code: "MISSING_MANIFEST",
          severity: "error",
          path: PROJECT_PACKAGE_MANIFEST_PATH,
          message: `Project package archive is missing required "${PROJECT_PACKAGE_MANIFEST_PATH}".`,
        },
      ]
      throwForBundleVerificationFailure(issues)
    }

    let rawManifest: unknown
    try {
      rawManifest = JSON.parse(
        Buffer.from(manifestEntry.contentBytes).toString("utf8"),
      )
    } catch {
      throwForBundleVerificationFailure([
        ...scan.issues,
        {
          code: "INVALID_MANIFEST_SCHEMA",
          severity: "error",
          path: PROJECT_PACKAGE_MANIFEST_PATH,
          message: `Manifest "${PROJECT_PACKAGE_MANIFEST_PATH}" is not valid UTF-8 JSON.`,
        },
      ])
    }

    const report = verifyProjectBundleManifest({
      rawManifest,
      archiveFiles: scan.entries.map((entry) => ({
        path: entry.path,
        sha256: entry.sha256,
        byteLength: entry.byteLength,
      })),
      archiveSha256: scan.archiveSha256,
      archiveByteLength: scan.archiveByteLength,
      containerIssues: scan.issues,
      createSha256: createNodeSha256Hasher,
      now,
    })

    if (!report.ok) {
      throwForBundleVerificationFailure(report.issues)
    }

    const manifest = ProjectPackageManifestSchema.parse(rawManifest)
    return {
      manifest,
      archiveSha256: scan.archiveSha256,
      archiveByteLength: scan.archiveByteLength,
      extractedDiskPathByArchivePath,
    }
  } finally {
    closeActiveFd(false)
  }
}

// --- Topological Ordering & Complete Payload Reference Remapping ---

function topologicallySortRevisions(
  revisions: readonly ProjectPackageRevisionEntry[],
): ProjectPackageRevisionEntry[] {
  const byPkgRef = new Map<string, ProjectPackageRevisionEntry>()
  for (const rev of revisions) {
    byPkgRef.set(rev.pkgRef, rev)
  }

  const visited = new Set<string>()
  const visiting = new Set<string>()
  const ordered: ProjectPackageRevisionEntry[] = []

  const visit = (pkgRef: string): void => {
    if (visited.has(pkgRef)) return
    if (visiting.has(pkgRef)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Cycle detected in revision dependency graph at "${pkgRef}".`,
        { details: { reason: "CYCLIC_DEPENDENCY", pkgRef } },
      )
    }
    visiting.add(pkgRef)
    const rev = byPkgRef.get(pkgRef)
    if (rev) {
      if (rev.parentRevisionPkgRef) visit(rev.parentRevisionPkgRef)
      if (rev.restoredFromPkgRef) visit(rev.restoredFromPkgRef)
      for (const edge of rev.sourceEdges) {
        visit(edge.targetPkgRef)
      }
      ordered.push(rev)
    }
    visiting.delete(pkgRef)
    visited.add(pkgRef)
  }

  for (const rev of revisions) {
    visit(rev.pkgRef)
  }
  return ordered
}

const ASSET_ID_FIELD_KEYS = new Set([
  "assetId",
  "computeAssetId",
  "rawAssetId",
  "checkpointAssetId",
  "imageAssetId",
  "sourceAssetId",
  "vtpAssetId",
  "stlAssetId",
  "objAssetId",
  "patchAssetId",
])

interface RemapTables {
  readonly targetWorkspaceId: string
  readonly targetProjectId: string
  readonly sourceRevKeyToLocalRef: ReadonlyMap<string, ArtifactRef>
  readonly sourceArtifactIdToLocalId: ReadonlyMap<string, string>
  readonly localAssetIdBySourceAssetId: ReadonlyMap<string, string>
  readonly localAssetIdBySha256: ReadonlyMap<string, string>
  readonly sourceCommentIdToLocalId: ReadonlyMap<string, string>
  readonly sourceRunIdToLocalId: ReadonlyMap<string, string>
}

function remapValueDeep(value: unknown, tables: RemapTables): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => remapValueDeep(item, tables))
  }
  if (value === null || typeof value !== "object") {
    return value
  }

  const rec = value as Record<string, unknown>

  // Check if this object is an ArtifactRef ({ id, revision }) pointing to a source revision
  if (
    typeof rec.id === "string" &&
    typeof rec.revision === "number" &&
    Number.isInteger(rec.revision) &&
    rec.revision >= 1
  ) {
    const mapped = tables.sourceRevKeyToLocalRef.get(`${rec.id}@${rec.revision}`)
    if (mapped) {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(rec)) {
        if (k === "id") {
          out.id = mapped.id
        } else if (k === "revision") {
          out.revision = mapped.revision
        } else {
          out[k] = remapValueDeep(v, tables)
        }
      }
      return out
    }
  }

  // Check if this object is an AssetRef ({ assetId, sha256, ... })
  if (typeof rec.assetId === "string" && typeof rec.sha256 === "string") {
    const mappedAssetId =
      tables.localAssetIdBySha256.get(rec.sha256.toLowerCase()) ??
      tables.localAssetIdBySourceAssetId.get(rec.assetId)
    if (mappedAssetId) {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(rec)) {
        if (k === "assetId") {
          out.assetId = mappedAssetId
        } else if (
          k === "sourceAssetId" &&
          typeof v === "string" &&
          tables.localAssetIdBySourceAssetId.has(v)
        ) {
          out.sourceAssetId = tables.localAssetIdBySourceAssetId.get(v)!
        } else {
          out[k] = remapValueDeep(v, tables)
        }
      }
      return out
    }
  }

  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string") {
      if (ASSET_ID_FIELD_KEYS.has(k)) {
        const mapped = tables.localAssetIdBySourceAssetId.get(v)
        out[k] = mapped ?? v
        continue
      }
      if (k === "artifactId" && tables.sourceArtifactIdToLocalId.has(v)) {
        out[k] = tables.sourceArtifactIdToLocalId.get(v)!
        continue
      }
      if (k === "commentId" && tables.sourceCommentIdToLocalId.has(v)) {
        out[k] = tables.sourceCommentIdToLocalId.get(v)!
        continue
      }
      if (k === "runId" && tables.sourceRunIdToLocalId.has(v)) {
        out[k] = tables.sourceRunIdToLocalId.get(v)!
        continue
      }
      if (k === "derivedFromRunId" && tables.sourceRunIdToLocalId.has(v)) {
        out[k] = tables.sourceRunIdToLocalId.get(v)!
        continue
      }
    }
    out[k] = remapValueDeep(v, tables)
  }
  return out
}

function finalizeRevisionPayloadForImport(
  rev: ProjectPackageRevisionEntry,
  tables: RemapTables,
): Record<string, unknown> {
  const remapped = remapValueDeep(rev.payload, tables) as Record<string, unknown>

  // Plan §5.6 #5: Imported segmentations MUST have local approvedHead === null and referenceStatus === "unapproved-reference"!
  if (rev.kind === "segmentation") {
    if ("approvedHead" in remapped) {
      remapped.approvedHead = null
    }
    if ("referenceStatus" in remapped) {
      remapped.referenceStatus = "unapproved-reference"
    }
  }

  // Archived research run manifests: rewrite workspace/project/run scope, clear source grants/deliveries,
  // enforce scriptStaticOnly, and recompute reconstructionRecipe digests over remapped local ArtifactRefs!
  if (rev.kind === "research-run") {
    remapped.workspaceId = tables.targetWorkspaceId
    remapped.projectId = tables.targetProjectId
    remapped.commentGrantId = null
    remapped.deliveryId = null
    remapped.scriptStaticOnly = true
    if (
      typeof remapped.runId === "string" &&
      tables.sourceRunIdToLocalId.has(remapped.runId)
    ) {
      remapped.runId = tables.sourceRunIdToLocalId.get(remapped.runId)!
    }
    if (Array.isArray(remapped.observationEvidence)) {
      remapped.observationEvidence = remapped.observationEvidence.map((item) => {
        if (item === null || typeof item !== "object") return item
        const ev = { ...(item as Record<string, unknown>) }
        if (
          ev.reconstructionRecipe !== null &&
          typeof ev.reconstructionRecipe === "object"
        ) {
          const recipe = {
            ...(ev.reconstructionRecipe as Record<string, unknown>),
          }
          if (
            typeof recipe.operationId === "string" &&
            Array.isArray(recipe.inputRefs) &&
            recipe.params !== undefined
          ) {
            recipe.canonicalDigestSha256 = sha256CanonicalJson({
              operationId: recipe.operationId,
              operationVersion:
                typeof recipe.operationVersion === "string"
                  ? recipe.operationVersion
                  : "1.0.0",
              inputRefs: recipe.inputRefs,
              params: recipe.params,
            })
          }
          ev.reconstructionRecipe = recipe
        }
        return ev
      })
    }
  }

  return remapped
}

// --- Operation Registrations: `project.import` & `project.inspectImportProvenance` ---

export function registerBuiltinProjectImportOperations(
  registry: OperationRegistry,
  options?: ProjectImportOperationsOptions,
): OperationRegistry {
  const allowedImportRoots = options?.allowedImportRoots ?? []
  const nowFn = options?.now ?? (() => new Date().toISOString())

  registry.register<ProjectImportInput, ProjectImportOutput>({
    id: "project.import",
    version: "1.0.0",
    description:
      "Stages and verifies an offline .msproj.tar project bundle (schema, digest, asset SHA-256, pkgRef closure, acyclic DAG, spatial grid, and replay assets), allocates a fresh local projectId and remapped local IDs, keeps all imported segmentations unapproved locally (approvedHead = null) with source reviews as read-only provenance, and publishes atomically.",
    inputSchema: ProjectImportInputSchema,
    outputSchema: ProjectImportOutputSchema,
    mode: "sync",
    effect: "import",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.PROJECT_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: false,
    dedupScope: "workspace",
    isAdvertisedForPrincipal: (principal) =>
      !principal.commentGrantId && !Array.isArray(principal.allowedSegments),
    assertAuthorized: ({ principal, workspaceId, rawInput }) => {
      assertProjectImportPrincipalAuthorized({
        principal,
        workspaceId,
        rawInput,
        allowedImportRoots,
      })
    },
    async execute(
      input,
      ctx,
    ): Promise<SyncOperationWithReceiptResult<ProjectImportOutput>> {
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "project.import" requires a non-empty idempotencyKey.',
          { details: { field: "idempotencyKey" } },
        )
      }

      const faults = options?.getFaultHooks?.()
      const maxImportBytes = input.maxImportBytes ?? DEFAULT_MAX_IMPORT_BYTES
      const maxImportEntries =
        input.maxImportEntries ?? DEFAULT_MAX_IMPORT_ENTRIES

      const stagingOpId = `projimp-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const stagingDir = stagingDirPath(ctx.store.paths.rootDir, stagingOpId)
      mkdirSync(stagingDir, { recursive: true })

      try {
        // 1. Resolve source bundle file path into staging
        let sourceBundlePath: string
        if (input.source.kind === "stagedBundle") {
          const safeStagedId = assertSafeSegment(
            input.source.stagedBundleId,
            "stagedBundleId",
          )
          const regEntry = activeStagedBundles.get(
            stagedBundleRegistryKey(ctx.workspaceId, safeStagedId),
          )
          if (regEntry) {
            if (regEntry.actorId !== ctx.principal.actorId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Staged project bundle "${safeStagedId}" belongs to a different caller.`,
                { details: { reason: "STAGED_BUNDLE_FORBIDDEN", stagedBundleId: safeStagedId } },
              )
            }
            sourceBundlePath = regEntry.bundleFilePath
          } else {
            const diskCandidate = resolveContainedPath(
              ctx.store.paths.rootDir,
              "staging",
              "project-bundles",
              safeStagedId,
              "bundle.msproj.tar",
            )
            if (!existsSync(diskCandidate)) {
              throw new CoreStoreError(
                "RESOURCE_NOT_FOUND",
                `Staged project bundle "${safeStagedId}" does not exist or has expired.`,
                { details: { reason: "STAGED_BUNDLE_NOT_FOUND", stagedBundleId: safeStagedId } },
              )
            }
            sourceBundlePath = diskCandidate
          }
        } else if (input.source.kind === "bundlePath") {
          assertDirectoryPathWithinAllowedRoots(
            input.source.bundlePath,
            allowedImportRoots,
          )
          sourceBundlePath = resolve(input.source.bundlePath)
        } else {
          // bundleBase64: enforce upper bound before decoding into staging
          const approxBytes = Math.ceil((input.source.bundleBase64.length * 3) / 4)
          if (approxBytes > maxImportBytes + 64) {
            throw new CoreStoreError(
              "LIMIT_EXCEEDED",
              `Base64 project bundle exceeds maxImportBytes limit (${maxImportBytes} bytes).`,
              {
                details: {
                  reason: "IMPORT_LIMIT_EXCEEDED",
                  limitType: "maxImportBytes",
                  maxImportBytes,
                },
              },
            )
          }
          const rawBuf = Buffer.from(input.source.bundleBase64, "base64")
          if (rawBuf.byteLength > maxImportBytes) {
            throw new CoreStoreError(
              "LIMIT_EXCEEDED",
              `Decoded project bundle (${rawBuf.byteLength} bytes) exceeds maxImportBytes limit (${maxImportBytes} bytes).`,
              {
                details: {
                  reason: "IMPORT_LIMIT_EXCEEDED",
                  limitType: "maxImportBytes",
                  maxImportBytes,
                  observedBytes: rawBuf.byteLength,
                },
              },
            )
          }
          sourceBundlePath = resolve(stagingDir, "input.msproj.tar")
          writeFileSync(sourceBundlePath, rawBuf)
        }

        // 2. Single-pass streaming extraction + complete offline bundle verification in staging
        const extracted = await extractAndVerifyBundleInStaging({
          sourceFilePath: sourceBundlePath,
          stagingDir,
          maxImportBytes,
          maxImportEntries,
          faults,
          now: nowFn,
        })

        if (
          input.source.kind === "stagedBundle" &&
          input.source.archiveSha256 &&
          input.source.archiveSha256.toLowerCase() !== extracted.archiveSha256
        ) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            "Staged bundle archive SHA-256 did not match expected archiveSha256.",
            {
              details: {
                reason: "ARCHIVE_SHA256_MISMATCH",
                expectedSha256: input.source.archiveSha256.toLowerCase(),
                actualSha256: extracted.archiveSha256,
              },
            },
          )
        }

        const { manifest } = extracted
        const importedAt = nowFn()

        // 3. Allocate fresh local IDs (guaranteed zero collisions across re-imports or same-workspace copies!)
        const localProjectId = input.projectId
          ? assertSafeSegment(input.projectId, "projectId")
          : `proj-imp-${randomUUID().replaceAll("-", "").slice(0, 12)}`
        if (localProjectId === WORKSPACE_SCOPE_SENTINEL) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Project identifier "${WORKSPACE_SCOPE_SENTINEL}" is reserved.`,
          )
        }
        const projectName = input.projectName?.trim() || manifest.projectName

        const artifactPkgRefToLocalId = new Map<string, string>()
        const sourceArtifactIdToLocalId = new Map<string, string>()
        const artifactKindByPkgRef = new Map<string, ProjectPackageManifest["artifacts"][number]["kind"]>()
        const maxRevByArtifactPkgRef = new Map<string, number>()

        for (const rev of manifest.revisions) {
          const cur = maxRevByArtifactPkgRef.get(rev.artifactPkgRef) ?? 0
          if (rev.sourceRevision > cur) {
            maxRevByArtifactPkgRef.set(rev.artifactPkgRef, rev.sourceRevision)
          }
        }

        const artifactsToCommit: CommitImportedProjectArtifactInput[] =
          manifest.artifacts.map((art) => {
            const prefix = art.kind.replace(/[^a-z0-9]/g, "").slice(0, 8) || "art"
            const localArtifactId = `${prefix}-imp-${randomUUID().replaceAll("-", "").slice(0, 12)}`
            artifactPkgRefToLocalId.set(art.pkgRef, localArtifactId)
            sourceArtifactIdToLocalId.set(art.sourceArtifactId, localArtifactId)
            artifactKindByPkgRef.set(art.pkgRef, art.kind)
            return {
              pkgRef: art.pkgRef,
              localArtifactId,
              sourceArtifactId: art.sourceArtifactId,
              kind: art.kind,
              name: art.name,
              latestRevision: maxRevByArtifactPkgRef.get(art.pkgRef) ?? 1,
              createdAt: art.createdAt,
              updatedAt: art.updatedAt,
            }
          })

        const revisionPkgRefToLocalRef = new Map<string, ArtifactRef>()
        const sourceRevKeyToLocalRef = new Map<string, ArtifactRef>()
        const revByPkgRef = new Map<string, ProjectPackageRevisionEntry>()
        const orderedRevisions = topologicallySortRevisions(manifest.revisions)

        for (const rev of orderedRevisions) {
          const localArtifactId = artifactPkgRefToLocalId.get(rev.artifactPkgRef)
          if (!localArtifactId) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Revision "${rev.pkgRef}" references unknown artifact "${rev.artifactPkgRef}".`,
              { details: { reason: "DANGLING_PKG_REF", pkgRef: rev.pkgRef } },
            )
          }
          const localRef: ArtifactRef = {
            id: localArtifactId,
            revision: rev.sourceRevision,
          }
          revisionPkgRefToLocalRef.set(rev.pkgRef, localRef)
          sourceRevKeyToLocalRef.set(
            `${rev.sourceArtifactId}@${rev.sourceRevision}`,
            localRef,
          )
          revByPkgRef.set(rev.pkgRef, rev)
        }

        const entrySceneRef = manifest.entryScenePkgRef
          ? (revisionPkgRefToLocalRef.get(manifest.entryScenePkgRef) ?? null)
          : null

        const commentPkgRefToLocalId = new Map<string, string>()
        const sourceCommentIdToLocalId = new Map<string, string>()
        for (const cmt of manifest.comments) {
          const localCommentId = `cmt-imp-${randomUUID().replaceAll("-", "").slice(0, 12)}`
          commentPkgRefToLocalId.set(cmt.pkgRef, localCommentId)
          sourceCommentIdToLocalId.set(cmt.sourceCommentId, localCommentId)
        }

        const replyPkgRefToLocalId = new Map<string, string>()
        for (const rep of manifest.commentReplies) {
          const localReplyId = `rep-imp-${randomUUID().replaceAll("-", "").slice(0, 12)}`
          replyPkgRefToLocalId.set(rep.pkgRef, localReplyId)
        }

        const runPkgRefToLocalId = new Map<string, string>()
        const sourceRunIdToLocalId = new Map<string, string>()
        for (const run of manifest.archivedResearchRuns) {
          const localRunId = `run-imp-${randomUUID().replaceAll("-", "").slice(0, 12)}`
          runPkgRefToLocalId.set(run.pkgRef, localRunId)
          sourceRunIdToLocalId.set(run.sourceRunId, localRunId)
        }

        // Build staged assets list
        const assetsToCommit: CommitImportedProjectAssetInput[] =
          manifest.assets.map((asset) => {
            const stagedDiskPath = extracted.extractedDiskPathByArchivePath.get(
              asset.archivePath,
            )
            if (!stagedDiskPath) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Asset "${asset.pkgRef}" was not extracted from archive at "${asset.archivePath}".`,
                {
                  details: {
                    reason: "MISSING_ARCHIVE_ASSET",
                    pkgRef: asset.pkgRef,
                    path: asset.archivePath,
                  },
                },
              )
            }
            return {
              pkgRef: asset.pkgRef,
              sha256: asset.sha256,
              byteLength: asset.byteLength,
              mediaType: asset.mediaType,
              stagedDiskPath,
              sourceAssetIds: asset.sourceAssetIds,
            }
          })

        const assetPkgRefBySha256 = new Map<string, string>()
        const assetPkgRefBySourceAssetId = new Map<string, string>()
        for (const asset of manifest.assets) {
          assetPkgRefBySha256.set(asset.sha256, asset.pkgRef)
          for (const srcId of asset.sourceAssetIds) {
            assetPkgRefBySourceAssetId.set(srcId, asset.pkgRef)
          }
        }

        // Build multi-hop sourceProvenanceChain (preserving ALL previous hops A -> B -> C!)
        const previousChain = manifest.sourceProvenanceChain ?? []
        const sourceProvenanceChain: ProjectImportProvenanceHop[] = [
          ...previousChain.map((hop, idx) => ({
            ...hop,
            hopIndex: idx,
          })),
          {
            hopIndex: previousChain.length,
            sourceWorkspaceId: manifest.sourceWorkspaceId,
            sourceProjectId: manifest.sourceProjectId,
            sourceSnapshotId: manifest.exportSnapshotId,
            manifestDigestSha256: manifest.manifestDigestSha256,
            exportedAt: manifest.exportedAt,
            exportedBy: manifest.exportedBy,
          },
        ]

        // Build source reference revisions (Plan §5.6 #5: local approvedHead === null!)
        const sourceReferenceRevisions: ProjectImportSourceReferenceRevision[] =
          manifest.sourceApprovedHeads.map((ah) => {
            const localRef = revisionPkgRefToLocalRef.get(ah.approvedRevisionPkgRef)!
            const revEntry = revByPkgRef.get(ah.approvedRevisionPkgRef)!
            const kind = artifactKindByPkgRef.get(ah.artifactPkgRef) ?? revEntry.kind
            return {
              pkgRef: ah.pkgRef,
              artifactPkgRef: ah.artifactPkgRef,
              sourceArtifactId: revEntry.sourceArtifactId,
              sourceRevision: revEntry.sourceRevision,
              localArtifactId: localRef.id,
              localRevision: localRef.revision,
              kind,
              sourceApprovedOnly: true,
              approvedBy: ah.approvedBy,
              approvedAt: ah.approvedAt,
              sourceReviewPkgRef: ah.reviewPkgRef,
              localApprovedHead: null,
              localApprovalStatus: "source_approved_local_pending",
              statusBadge: "来源已批准 · 本地待认可",
            }
          })

        // Build read-only source review provenance records
        const sourceReviews: ProjectImportSourceReviewRecord[] =
          manifest.sourceReviews.map((rv) => {
            const localCandidateRef = revisionPkgRefToLocalRef.get(
              rv.candidateRevisionPkgRef,
            )!
            const candEntry = revByPkgRef.get(rv.candidateRevisionPkgRef)!
            const localBaseRef = revisionPkgRefToLocalRef.get(rv.baseRevisionPkgRef)!
            const baseEntry = revByPkgRef.get(rv.baseRevisionPkgRef)!
            return {
              pkgRef: rv.pkgRef,
              sourceReviewId: rv.sourceReviewId,
              sourceArtifactId: candEntry.sourceArtifactId,
              localArtifactId: localCandidateRef.id,
              sourceCandidateRevision: candEntry.sourceRevision,
              localCandidateRef,
              sourceBaseRef: {
                id: baseEntry.sourceArtifactId,
                revision: baseEntry.sourceRevision,
              },
              localBaseRef,
              contentHash: rv.contentHash,
              status: rv.status,
              ...(rv.submittedBy !== undefined
                ? { submittedBy: rv.submittedBy }
                : {}),
              ...(rv.decidedBy !== undefined ? { decidedBy: rv.decidedBy } : {}),
              ...(rv.decidedAt !== undefined ? { decidedAt: rv.decidedAt } : {}),
              ...(rv.decisionReason !== undefined
                ? { decisionReason: rv.decisionReason }
                : {}),
              ...(rv.note !== undefined ? { note: rv.note } : {}),
              createdAt: rv.createdAt,
              updatedAt: rv.updatedAt,
              readOnlySourceProvenance: true,
            }
          })

        const sourceReviewEvents: ProjectImportSourceReviewEventRecord[] =
          manifest.sourceReviewEvents.map((evt) => ({
            pkgRef: evt.pkgRef,
            sourceEventId: evt.sourceEventId,
            sourceReviewPkgRef: evt.reviewPkgRef,
            actorId: evt.actorId,
            decision: evt.decision,
            reason: evt.reason,
            createdAt: evt.createdAt,
          }))

        // Prepare archived research runs metadata (strictly static, read-only replay only!)
        const archivedRunsToCommit: CommitImportedProjectArchivedRunInput[] =
          manifest.archivedResearchRuns.map((run) => {
            const localRunId = runPkgRefToLocalId.get(run.pkgRef)!
            const latestArchiveRef = revisionPkgRefToLocalRef.get(
              run.latestArchiveManifestRevisionPkgRef,
            )!
            const latestRevEntry = revByPkgRef.get(
              run.latestArchiveManifestRevisionPkgRef,
            )!

            const rawInputs = Array.isArray(latestRevEntry.payload.inputRevisions)
              ? latestRevEntry.payload.inputRevisions
              : []
            const inputRevisions: ResearchRunInputRevision[] = []
            for (const rawIn of rawInputs) {
              if (rawIn === null || typeof rawIn !== "object") continue
              const rec = rawIn as Record<string, unknown>
              const parsedArt = ArtifactRefSchema.safeParse(rec.artifact)
              const mappedArt = parsedArt.success
                ? (sourceRevKeyToLocalRef.get(
                    `${parsedArt.data.id}@${parsedArt.data.revision}`,
                  ) ?? parsedArt.data)
                : null
              if (!mappedArt) continue
              const parsedInput = ResearchRunInputRevisionSchema.safeParse({
                ...rec,
                artifact: mappedArt,
              })
              if (parsedInput.success) {
                inputRevisions.push(parsedInput.data)
              }
            }

            const archives = run.archiveManifestRevisionPkgRefs.map((mPkgRef) => {
              const localManifestRef = revisionPkgRefToLocalRef.get(mPkgRef)!
              const revEntry = revByPkgRef.get(mPkgRef)!
              const seqRange =
                revEntry.payload.sequenceRange !== null &&
                typeof revEntry.payload.sequenceRange === "object"
                  ? (revEntry.payload.sequenceRange as {
                      fromSequence?: unknown
                      toSequence?: unknown
                    })
                  : null
              const fromSequence =
                typeof seqRange?.fromSequence === "number" &&
                Number.isInteger(seqRange.fromSequence) &&
                seqRange.fromSequence >= 1
                  ? seqRange.fromSequence
                  : 1
              const toSequence =
                typeof seqRange?.toSequence === "number" &&
                Number.isInteger(seqRange.toSequence) &&
                seqRange.toSequence >= fromSequence
                  ? seqRange.toSequence
                  : fromSequence

              const pinnedAssetPkgRefs = new Set<string>()
              if (Array.isArray(revEntry.payload.observationEvidence)) {
                for (const rawEv of revEntry.payload.observationEvidence) {
                  if (rawEv === null || typeof rawEv !== "object") continue
                  const pinned = (rawEv as { pinnedAsset?: unknown }).pinnedAsset
                  if (pinned === null || typeof pinned !== "object") continue
                  const sha =
                    typeof (pinned as { sha256?: unknown }).sha256 === "string"
                      ? (pinned as { sha256: string }).sha256.toLowerCase()
                      : null
                  const aid =
                    typeof (pinned as { assetId?: unknown }).assetId === "string"
                      ? (pinned as { assetId: string }).assetId
                      : null
                  const pkg =
                    (sha ? assetPkgRefBySha256.get(sha) : undefined) ??
                    (aid ? assetPkgRefBySourceAssetId.get(aid) : undefined)
                  if (pkg) pinnedAssetPkgRefs.add(pkg)
                }
              }

              return {
                manifestArtifactId: localManifestRef.id,
                manifestRevision: localManifestRef.revision,
                fromSequence,
                toSequence,
                manifestSha256: revEntry.contentSha256,
                archivedBy:
                  typeof revEntry.payload.archivedBy === "string"
                    ? revEntry.payload.archivedBy
                    : run.initiatorActorId,
                reason:
                  typeof revEntry.payload.reason === "string"
                    ? revEntry.payload.reason
                    : null,
                createdAt: revEntry.createdAt,
                pinnedAssetPkgRefs: [...pinnedAssetPkgRefs],
              }
            })

            return {
              localRunId,
              title: run.title,
              question: run.question,
              initiatorActorId: run.initiatorActorId,
              initiatorActorType: run.initiatorActorType,
              archivedStatus: run.archivedStatus,
              terminalReason: run.terminalReason,
              localDerivedFromRunId: run.derivedFromRunPkgRef
                ? (runPkgRefToLocalId.get(run.derivedFromRunPkgRef) ?? null)
                : null,
              localCommentId: run.commentPkgRef
                ? (commentPkgRefToLocalId.get(run.commentPkgRef) ?? null)
                : null,
              inputRevisions,
              latestArchiveRef,
              archives,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
              completedAt: run.completedAt,
            }
          })

        // Determine authorized projects for caller-scoped duplicate & name-conflict checks!
        const authorizedProjects = resolveAuthorizedProjectIds(
          ctx.principal,
          ctx.workspaceId,
        )
        const allowedProjectIds =
          authorizedProjects === "all" ? undefined : authorizedProjects

        // 4. Commit atomically inside SQLite BEGIN IMMEDIATE (with CAS promotion & zero-residual rollback!)
        const committed = ctx.store.commitImportedProject({
          localProjectId,
          projectName,
          actorId: ctx.principal.actorId,
          idempotencyKey: ctx.idempotencyKey,
          inputHash: ctx.inputHash,
          operationVersion: "1.0.0",
          duplicateStrategy: input.duplicateStrategy ?? "prompt",
          allowedProjectIds,
          sourceWorkspaceId: manifest.sourceWorkspaceId,
          sourceProjectId: manifest.sourceProjectId,
          sourceSnapshotId: manifest.exportSnapshotId,
          manifestDigestSha256: manifest.manifestDigestSha256,
          archiveSha256: extracted.archiveSha256,
          format: PROJECT_PACKAGE_FORMAT_ID,
          formatVersion: manifest.formatVersion,
          exportedAt: manifest.exportedAt,
          exportedBy: manifest.exportedBy,
          importedAt,
          entrySceneRef,
          sourceProvenanceChain,
          pkgRefToLocalId: {},
          sourceReferenceRevisions,
          sourceReviews,
          sourceReviewEvents,
          licensesAndProvenance: manifest.licensesAndProvenance,
          nonClinicalNotice: manifest.nonClinicalNotice,
          assets: assetsToCommit,
          artifacts: artifactsToCommit,
          revisions: [],
          comments: [],
          commentReplies: [],
          archivedRuns: archivedRunsToCommit,
          finalizePayloads: ({
            localAssetIdByPkgRef,
            localAssetIdBySourceAssetId,
          }) => {
            const localAssetIdBySha256 = new Map<string, string>()
            for (const asset of manifest.assets) {
              const lid = localAssetIdByPkgRef.get(asset.pkgRef)
              if (lid) localAssetIdBySha256.set(asset.sha256, lid)
            }

            const remapTables: RemapTables = {
              targetWorkspaceId: ctx.workspaceId,
              targetProjectId: localProjectId,
              sourceRevKeyToLocalRef,
              sourceArtifactIdToLocalId,
              localAssetIdBySourceAssetId,
              localAssetIdBySha256,
              sourceCommentIdToLocalId,
              sourceRunIdToLocalId,
            }

            const revisions: CommitImportedProjectRevisionInput[] =
              orderedRevisions.map((rev) => {
                const localRef = revisionPkgRefToLocalRef.get(rev.pkgRef)!
                const parentRef = rev.parentRevisionPkgRef
                  ? revisionPkgRefToLocalRef.get(rev.parentRevisionPkgRef)!
                  : null
                const restoredFrom = rev.restoredFromPkgRef
                  ? revisionPkgRefToLocalRef.get(rev.restoredFromPkgRef)!
                  : null
                return {
                  pkgRef: rev.pkgRef,
                  localArtifactId: localRef.id,
                  revision: localRef.revision,
                  kind: rev.kind,
                  name: rev.name,
                  parentRevision: parentRef ? parentRef.revision : null,
                  restoredFrom,
                  ...(rev.spatial ? { spatial: rev.spatial } : {}),
                  provenance: rev.provenance,
                  payload: finalizeRevisionPayloadForImport(rev, remapTables),
                  contentSha256: rev.contentSha256,
                  createdAt: rev.createdAt,
                  assetBindings: rev.assetBindings.map((b) => ({
                    role: b.role,
                    assetPkgRef: b.assetPkgRef,
                    mediaType: b.mediaType,
                  })),
                  sourceEdges: rev.sourceEdges.map((edge) => {
                    const targetLocal = revisionPkgRefToLocalRef.get(
                      edge.targetPkgRef,
                    )!
                    return {
                      sourceArtifactId: targetLocal.id,
                      sourceRevision: targetLocal.revision,
                      relation: edge.relation,
                    }
                  }),
                }
              })

            const comments: CommitImportedProjectCommentInput[] =
              manifest.comments.map((cmt) => {
                const localCommentId = commentPkgRefToLocalId.get(cmt.pkgRef)!
                const volume = revisionPkgRefToLocalRef.get(
                  cmt.volumeRevisionPkgRef,
                )!
                const target = cmt.targetRevisionPkgRef
                  ? (revisionPkgRefToLocalRef.get(cmt.targetRevisionPkgRef) ??
                    null)
                  : null
                let remappedObs: Record<string, unknown> | null = null
                if (cmt.observation) {
                  remappedObs = remapValueDeep(
                    cmt.observation,
                    remapTables,
                  ) as Record<string, unknown>
                  if (cmt.observationImageAssetPkgRef) {
                    const localImgAssetId = localAssetIdByPkgRef.get(
                      cmt.observationImageAssetPkgRef,
                    )
                    if (localImgAssetId) {
                      remappedObs.imageAssetId = localImgAssetId
                    }
                  }
                }
                return {
                  localCommentId,
                  volume,
                  target,
                  segmentIds: [...cmt.segmentIds],
                  frameId: cmt.frameId,
                  anchorKind: cmt.anchorKind,
                  anchor: remapValueDeep(cmt.anchor, remapTables) as Record<
                    string,
                    unknown
                  >,
                  observation: remappedObs,
                  observationImageAssetPkgRef:
                    cmt.observationImageAssetPkgRef ?? null,
                  message: cmt.message,
                  authorId: cmt.authorId,
                  intent: cmt.intent,
                  status: cmt.status,
                  resolvedBy: cmt.resolvedBy,
                  resolvedAt: cmt.resolvedAt,
                  resolutionNote: cmt.resolutionNote,
                  createdAt: cmt.createdAt,
                  updatedAt: cmt.updatedAt,
                }
              })

            const commentReplies: CommitImportedProjectCommentReplyInput[] =
              manifest.commentReplies.map((rep) => {
                const localReplyId = replyPkgRefToLocalId.get(rep.pkgRef)!
                const localCommentId = commentPkgRefToLocalId.get(
                  rep.commentPkgRef,
                )!
                const candidate = rep.candidateRevisionPkgRef
                  ? (revisionPkgRefToLocalRef.get(rep.candidateRevisionPkgRef) ??
                    null)
                  : null
                const evidenceAssetPkgRefs: string[] = []
                const evidenceRefs = rep.evidenceRefs.map((ev) => {
                  const baseMeta = ev.metadata
                    ? (remapValueDeep(ev.metadata, remapTables) as Record<
                        string,
                        unknown
                      >)
                    : {}
                  if (ev.artifactRevisionPkgRef) {
                    const localArtRef = revisionPkgRefToLocalRef.get(
                      ev.artifactRevisionPkgRef,
                    )
                    if (localArtRef) {
                      if ("artifactRef" in baseMeta) {
                        baseMeta.artifactRef = localArtRef
                      } else if ("ref" in baseMeta) {
                        baseMeta.ref = localArtRef
                      } else {
                        baseMeta.artifactRef = localArtRef
                      }
                    }
                  }
                  if (ev.assetPkgRef) {
                    evidenceAssetPkgRefs.push(ev.assetPkgRef)
                    const localAssetId = localAssetIdByPkgRef.get(ev.assetPkgRef)
                    if (localAssetId) {
                      if ("imageAssetId" in baseMeta) {
                        baseMeta.imageAssetId = localAssetId
                      } else {
                        baseMeta.assetId = localAssetId
                      }
                    }
                  }
                  return {
                    ...baseMeta,
                    kind: ev.kind,
                  }
                })
                return {
                  localReplyId,
                  localCommentId,
                  authorId: rep.authorId,
                  message: rep.message,
                  observationIds: [...rep.observationIds],
                  evidenceRefs,
                  evidenceAssetPkgRefs,
                  candidate,
                  noChangeNeeded: rep.noChangeNeeded,
                  createdAt: rep.createdAt,
                }
              })

            // Build complete pkgRef -> localId map
            const pkgRefToLocalId: Record<string, string> = {}
            for (const [pkgRef, lid] of artifactPkgRefToLocalId.entries()) {
              pkgRefToLocalId[pkgRef] = lid
            }
            for (const [pkgRef, lref] of revisionPkgRefToLocalRef.entries()) {
              pkgRefToLocalId[pkgRef] = `${lref.id}@${lref.revision}`
            }
            for (const [pkgRef, laid] of localAssetIdByPkgRef.entries()) {
              pkgRefToLocalId[pkgRef] = laid
            }
            for (const [pkgRef, lcid] of commentPkgRefToLocalId.entries()) {
              pkgRefToLocalId[pkgRef] = lcid
            }
            for (const [pkgRef, lrid] of replyPkgRefToLocalId.entries()) {
              pkgRefToLocalId[pkgRef] = lrid
            }
            for (const [pkgRef, lrun] of runPkgRefToLocalId.entries()) {
              pkgRefToLocalId[pkgRef] = lrun
            }

            return {
              revisions,
              comments,
              commentReplies,
              pkgRefToLocalId,
            }
          },
          buildOutput: ({
            project,
            importedAt: committedAt,
            nameConflict,
            conflictingProjectIds,
            warnings,
            pkgRefToLocalId,
          }) =>
            ProjectImportOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId: project.projectId,
              projectName: project.name,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              entrySceneRef,
              sourceWorkspaceId: manifest.sourceWorkspaceId,
              sourceProjectId: manifest.sourceProjectId,
              sourceSnapshotId: manifest.exportSnapshotId,
              manifestDigestSha256: manifest.manifestDigestSha256,
              archiveSha256: extracted.archiveSha256,
              exportedAt: manifest.exportedAt,
              importedAt: committedAt,
              nameConflict,
              conflictingProjectIds: [...conflictingProjectIds],
              warnings: [...warnings],
              counts: {
                artifacts: artifactsToCommit.length,
                revisions: orderedRevisions.length,
                assets: assetsToCommit.length,
                comments: manifest.comments.length,
                commentReplies: manifest.commentReplies.length,
                archivedResearchRuns: manifest.archivedResearchRuns.length,
                sourceReviews: manifest.sourceReviews.length,
                sourceApprovedHeads: manifest.sourceApprovedHeads.length,
              },
              pkgRefToLocalId,
              sourceReferenceRevisions,
              sourceProvenanceChain,
              scriptStaticOnly: true,
              scriptExecutions: 0,
              nonClinicalNotice: manifest.nonClinicalNotice,
            }),
          faults: faults
            ? {
                failBeforeDbCommit: faults.failBeforeDbCommit,
                failAfterProjectInsert: faults.failAfterProjectInsert,
                storeFaults: faults.storeFaults,
              }
            : undefined,
        })

        return {
          kind: "sync-with-receipt",
          output: ProjectImportOutputSchema.parse(committed.output),
          receipt: committed.receipt,
          replayed: committed.replayed,
        }
      } finally {
        try {
          if (existsSync(stagingDir)) {
            rmSync(stagingDir, { recursive: true, force: true })
          }
        } catch {
          // best-effort staging cleanup
        }
      }
    },
  })

  registry.register<
    ProjectInspectImportProvenanceInput,
    ProjectInspectImportProvenanceOutput
  >({
    id: "project.inspectImportProvenance",
    version: "1.0.0",
    description:
      "Inspects durable offline import provenance lineage for a project, including multi-hop sourceProvenanceChain, pkgRefToLocalId mapping, read-only source reviews, and live local vs source approval status.",
    inputSchema: ProjectInspectImportProvenanceInputSchema,
    outputSchema: ProjectInspectImportProvenanceOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    async execute(_input, ctx) {
      const projectId = ctx.projectId
      if (!projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "project.inspectImportProvenance" requires a projectId.',
          { details: { field: "projectId" } },
        )
      }
      const project = ctx.store.getProject(projectId)
      if (!project) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${projectId}" does not exist in workspace "${ctx.workspaceId}".`,
          { details: { workspaceId: ctx.workspaceId, projectId } },
        )
      }
      const provenance = ctx.store.getProjectImportProvenance(projectId)
      return ProjectInspectImportProvenanceOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        imported: provenance !== null,
        provenance,
      })
    },
  })

  return registry
}
