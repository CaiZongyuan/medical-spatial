import { randomUUID } from "node:crypto"
import {
  existsSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs"
import { resolve } from "node:path"
import {
  type ArtifactRef,
  ArtifactRefSchema,
  type AuthPrincipal,
  FORBIDDEN_EXPORT_KEY_RE,
  FORBIDDEN_EXPORT_SECRET_VALUE_RE,
  PROJECT_PACKAGE_FILE_EXTENSION,
  PROJECT_PACKAGE_FORMAT_ID,
  PROJECT_PACKAGE_FORMAT_VERSION,
  PROJECT_PACKAGE_MANIFEST_PATH,
  PROJECT_PACKAGE_MEDIA_TYPE,
  PROJECT_PACKAGE_NON_CLINICAL_NOTICE,
  type ProjectExportInput,
  ProjectExportInputSchema,
  type ProjectExportOutput,
  ProjectExportOutputSchema,
  type ProjectInspectExportInput,
  ProjectInspectExportInputSchema,
  type ProjectInspectExportOutput,
  ProjectInspectExportOutputSchema,
  type ProjectPackageApprovedHeadEntry,
  type ProjectPackageArchivedRunEntry,
  type ProjectPackageArtifactEntry,
  type ProjectPackageAssetEntry,
  type ProjectPackageCommentEntry,
  type ProjectPackageCommentReplyEntry,
  type ProjectPackageCommentReplyEvidence,
  type ProjectPackageDraftEntry,
  type ProjectPackageLicenseProvenance,
  type ProjectPackageManifest,
  type ProjectPackageManifestBody,
  ProjectPackageManifestSchema,
  type ProjectPackageReviewEventEntry,
  type ProjectPackageReviewRequestEntry,
  type ProjectPackageRevisionAssetBinding,
  type ProjectPackageRevisionEntry,
  type ProjectPackageRevisionSourceEdge,
  type ProjectPackageValidationReportEntry,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  computeManifestDigestSha256,
  containsLocalFilesystemPath,
  isProjectAllowedForPrincipal,
} from "@medical-spatial/contracts"
import { sha256Bytes } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import type {
  OperationRegistry,
  StagedProjectExportCommitSpec,
} from "./operation-registry.js"
import {
  PaxTarStreamWriter,
  type PaxTarWriterFaultHooks,
  computePaxTarArchiveBytes,
  createFilePaxTarSink,
  createNodeSha256Hasher,
  verifyProjectBundle,
} from "./pax-tar.js"
import { assertSafeSegment, assetDiskPath, assetRelativeRef } from "./paths.js"
import type {
  CapturedProjectExportSnapshot,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"

const INFLIGHT_JOB_STATUSES = new Set([
  "queued",
  "running",
  "validating",
  "cancelling",
])

export interface ProjectExportFaultHooks extends PaxTarWriterFaultHooks {
  readonly storeFaults?: StoreFaultHooks
  readonly availableDiskBytesOverride?: number
  readonly onSnapshotFrozen?: (ctx: {
    readonly exportId: string
    readonly exportSnapshotId: string
    readonly projectId: string
    readonly pinnedAssetIds: readonly string[]
    readonly stagingDir: string
  }) => void | Promise<void>
}

export interface ProjectExportOperationsOptions {
  readonly getFaultHooks?: () => ProjectExportFaultHooks | undefined
  readonly now?: () => string
}

interface RedactionCounters {
  strippedSensitiveFieldCount: number
  strippedLocalPathCount: number
}

function sanitizeForPortableExport(
  value: unknown,
  counters: RedactionCounters,
): unknown {
  if (typeof value === "string") {
    let out = value
    if (containsLocalFilesystemPath(out)) {
      counters.strippedLocalPathCount += 1
      return "[redacted-path]"
    }
    if (FORBIDDEN_EXPORT_SECRET_VALUE_RE.test(out)) {
      counters.strippedSensitiveFieldCount += 1
      return "[redacted-secret]"
    }
    return out
  }
  if (Array.isArray(value)) {
    const cleaned: unknown[] = []
    for (const item of value) {
      if (
        item !== null &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof (item as { jobId?: unknown }).jobId === "string" &&
        typeof (item as { status?: unknown }).status === "string" &&
        INFLIGHT_JOB_STATUSES.has((item as { status: string }).status)
      ) {
        counters.strippedSensitiveFieldCount += 1
        continue
      }
      cleaned.push(sanitizeForPortableExport(item, counters))
    }
    return cleaned
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_EXPORT_KEY_RE.test(key)) {
        counters.strippedSensitiveFieldCount += 1
        continue
      }
      if (
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        typeof (entry as { jobId?: unknown }).jobId === "string" &&
        typeof (entry as { status?: unknown }).status === "string" &&
        INFLIGHT_JOB_STATUSES.has((entry as { status: string }).status)
      ) {
        counters.strippedSensitiveFieldCount += 1
        continue
      }
      out[key] = sanitizeForPortableExport(entry, counters)
    }
    return out
  }
  return value
}

function sanitizeSafeText(
  value: string,
  counters: RedactionCounters,
  fallback = "[redacted]",
): string {
  const sanitized = sanitizeForPortableExport(value, counters)
  if (typeof sanitized === "string" && sanitized.trim().length > 0) {
    return sanitized
  }
  return fallback
}

function formatPkgRef(kind: string, index: number): string {
  return `pkg:${kind}:${String(index).padStart(6, "0")}`
}

function revKey(id: string, revision: number): string {
  return `${id}@${revision}`
}

function assertProjectExportPrincipalAuthorized(params: {
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId?: string
  readonly operationId: string
}): void {
  const { principal, workspaceId, projectId, operationId } = params
  if (
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment-grant-scoped principal "${principal.actorId}" is not authorized to execute "${operationId}".`,
      {
        details: {
          reason: "COMMENT_GRANT_PROJECT_EXPORT_FORBIDDEN",
          grantId: principal.commentGrantId.trim(),
          operationId,
        },
      },
    )
  }
  if (Array.isArray(principal.allowedSegments)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Segment-restricted principal "${principal.actorId}" cannot execute full-project "${operationId}".`,
      {
        details: {
          reason: "SEGMENT_RESTRICTED_PRINCIPAL_FORBIDDEN",
          operationId,
        },
        suggestions: [
          "Use a project-level principal with artifact.export permission and no segment or comment-grant restrictions.",
        ],
      },
    )
  }
  if (
    projectId &&
    !isProjectAllowedForPrincipal(principal, workspaceId, projectId)
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" is not authorized for project "${projectId}" in workspace "${workspaceId}".`,
      { details: { workspaceId, projectId, operationId } },
    )
  }
}

function extractEmbeddedPayloadArtifactRefs(
  payload: Record<string, unknown>,
): ArtifactRef[] {
  const refs: ArtifactRef[] = []
  const singleFields = [
    "studyRef",
    "volumeRef",
    "sourceVolume",
    "sourceSegmentation",
    "sourceMesh",
    "segmentationRef",
    "meshRef",
  ]
  for (const field of singleFields) {
    const candidate = payload[field]
    if (candidate !== null && typeof candidate === "object") {
      const parsed = ArtifactRefSchema.safeParse(candidate)
      if (parsed.success) {
        refs.push(parsed.data)
      }
    }
  }
  // Scene viewports / layers / meshes / measurements
  const viewports = payload.viewports
  if (Array.isArray(viewports)) {
    for (const vp of viewports) {
      if (vp !== null && typeof vp === "object") {
        const vpRec = vp as Record<string, unknown>
        for (const key of ["volume", "volumeRef", "segmentation", "segmentationRef"]) {
          const parsed = ArtifactRefSchema.safeParse(vpRec[key])
          if (parsed.success) refs.push(parsed.data)
        }
        if (Array.isArray(vpRec.meshes)) {
          for (const m of vpRec.meshes) {
            const parsed = ArtifactRefSchema.safeParse(m)
            if (parsed.success) refs.push(parsed.data)
          }
        }
      }
    }
  }
  // Research run manifest inputRevisions / outputArtifacts
  if (Array.isArray(payload.inputRevisions)) {
    for (const entry of payload.inputRevisions) {
      if (entry !== null && typeof entry === "object") {
        const refObj = (entry as { ref?: unknown }).ref ?? entry
        const parsed = ArtifactRefSchema.safeParse(refObj)
        if (parsed.success) refs.push(parsed.data)
      }
    }
  }
  if (Array.isArray(payload.outputArtifacts)) {
    for (const entry of payload.outputArtifacts) {
      if (entry !== null && typeof entry === "object") {
        const parsed = ArtifactRefSchema.safeParse(
          (entry as { artifact?: unknown }).artifact,
        )
        if (parsed.success) refs.push(parsed.data)
      }
    }
  }
  return refs
}

function extractLicenseProvenanceEntry(
  rev: ProjectPackageRevisionEntry,
  counters: RedactionCounters,
): ProjectPackageLicenseProvenance {
  const p = rev.payload
  const meta =
    p.metadata !== null && typeof p.metadata === "object" && !Array.isArray(p.metadata)
      ? (p.metadata as Record<string, unknown>)
      : {}

  const pickStr = (...candidates: unknown[]): string | undefined => {
    for (const c of candidates) {
      if (typeof c === "string" && c.trim().length > 0) {
        return sanitizeSafeText(c.trim(), counters)
      }
    }
    return undefined
  }

  const license = pickStr(p.license, meta.license, meta.licenseName, p.dataLicense)
  const licenseUrl = pickStr(p.licenseUrl, meta.licenseUrl)
  const attribution = pickStr(p.attribution, meta.attribution, meta.citation)
  const sourceCollection = pickStr(
    p.sourceCollection,
    meta.sourceCollection,
    meta.collection,
  )
  const sourceDataset = pickStr(p.sourceDataset, meta.sourceDataset, meta.dataset)
  const modality = pickStr(p.modality, meta.modality)
  const studyInstanceUid = pickStr(p.studyInstanceUid, meta.studyInstanceUid)
  const seriesInstanceUid = pickStr(p.seriesInstanceUid, meta.seriesInstanceUid)
  const frameOfReferenceUid = pickStr(
    p.frameOfReferenceUid,
    meta.frameOfReferenceUid,
  )
  const sourceFormat = pickStr(p.sourceFormat, p.importSourceKind, meta.sourceFormat)

  return {
    subjectPkgRef: rev.pkgRef,
    subjectKind: rev.kind,
    sourceArtifactId: rev.sourceArtifactId,
    sourceRevision: rev.sourceRevision,
    ...(license ? { license } : {}),
    ...(licenseUrl ? { licenseUrl } : {}),
    ...(attribution ? { attribution } : {}),
    ...(sourceCollection ? { sourceCollection } : {}),
    ...(sourceDataset ? { sourceDataset } : {}),
    ...(modality ? { modality } : {}),
    ...(studyInstanceUid ? { studyInstanceUid } : {}),
    ...(seriesInstanceUid ? { seriesInstanceUid } : {}),
    ...(frameOfReferenceUid ? { frameOfReferenceUid } : {}),
    ...(sourceFormat ? { sourceFormat } : {}),
    operationId: rev.provenance.operationId,
    operationVersion: rev.provenance.operationVersion,
    engineVersion: rev.provenance.engineVersion,
    actorId: rev.provenance.actorId,
    createdAt: rev.provenance.createdAt,
  }
}

interface DeduplicatedAssetPlan {
  readonly pkgRef: string
  readonly sha256: string
  readonly byteLength: number
  readonly mediaType: string
  readonly archivePath: string
  readonly diskPath: string
  readonly sourceAssetIds: Set<string>
  readonly referencedBy: Set<string>
}

export interface BuiltProjectPackagePlan {
  readonly manifest: ProjectPackageManifest
  readonly manifestJsonBytes: Uint8Array
  readonly manifestJsonSha256: string
  readonly assetsToPack: readonly {
    readonly pkgRef: string
    readonly sha256: string
    readonly byteLength: number
    readonly mediaType: string
    readonly archivePath: string
    readonly diskPath: string
  }[]
  readonly exactArchiveBytes: number
}

export function buildProjectPackagePlan(params: {
  readonly store: WorkspaceStore
  readonly snapshot: CapturedProjectExportSnapshot
  readonly exportSnapshotId: string
  readonly exportedBy: string
  readonly exportedAt: string
}): BuiltProjectPackagePlan {
  const { store, snapshot, exportSnapshotId, exportedBy, exportedAt } = params
  const counters: RedactionCounters = {
    strippedSensitiveFieldCount: 0,
    strippedLocalPathCount: 0,
  }

  // 1. Assign canonical pkgRefs for artifacts & revisions
  const artifactPkgRefById = new Map<string, string>()
  const revisionPkgRefByKey = new Map<string, string>()

  snapshot.artifacts.forEach((art, idx) => {
    artifactPkgRefById.set(art.id, formatPkgRef("artifact", idx + 1))
  })
  snapshot.revisions.forEach((rev, idx) => {
    revisionPkgRefByKey.set(revKey(rev.id, rev.revision), formatPkgRef("revision", idx + 1))
  })

  const requireRevisionPkgRef = (
    ref: ArtifactRef,
    context: string,
  ): string => {
    const pkgRef = revisionPkgRefByKey.get(revKey(ref.id, ref.revision))
    if (!pkgRef) {
      throw new CoreStoreError(
        "MISSING_EXPORT_DEPENDENCY",
        `Missing required revision dependency ${ref.id}@${ref.revision} referenced by ${context}.`,
        {
          details: {
            projectId: snapshot.project.projectId,
            missingArtifactId: ref.id,
            missingRevision: ref.revision,
            context,
          },
          suggestions: [
            "Ensure all ancestor, source, and referenced revisions belong to this project and exist before exporting.",
          ],
        },
      )
    }
    return pkgRef
  }

  const requireArtifactPkgRef = (artifactId: string, context: string): string => {
    const pkgRef = artifactPkgRefById.get(artifactId)
    if (!pkgRef) {
      throw new CoreStoreError(
        "MISSING_EXPORT_DEPENDENCY",
        `Missing required artifact "${artifactId}" referenced by ${context}.`,
        {
          details: {
            projectId: snapshot.project.projectId,
            missingArtifactId: artifactId,
            context,
          },
        },
      )
    }
    return pkgRef
  }

  // 2. Entry scene ref closure
  const entryScenePkgRef = snapshot.entrySceneRef
    ? requireRevisionPkgRef(snapshot.entrySceneRef, "project.entrySceneRef")
    : null

  // 3. Index sourceEdges and revisionAssets by revision key
  const sourceEdgesByRevKey = new Map<
    string,
    Array<{
      readonly sourceArtifactId: string
      readonly sourceRevision: number
      readonly relation: string
    }>
  >()
  for (const edge of snapshot.sourceEdges) {
    const k = revKey(edge.artifactId, edge.revision)
    const list = sourceEdgesByRevKey.get(k) ?? []
    list.push({
      sourceArtifactId: edge.sourceArtifactId,
      sourceRevision: edge.sourceRevision,
      relation: edge.relation,
    })
    sourceEdgesByRevKey.set(k, list)
  }

  const revAssetsByRevKey = new Map<
    string,
    Array<(typeof snapshot.revisionAssets)[number]>
  >()
  for (const ra of snapshot.revisionAssets) {
    const k = revKey(ra.artifactId, ra.revision)
    const list = revAssetsByRevKey.get(k) ?? []
    list.push(ra)
    revAssetsByRevKey.set(k, list)
  }

  // 4. Deduplicated asset registry (keyed strictly by SHA-256!)
  const assetPlanBySha = new Map<string, DeduplicatedAssetPlan>()

  const registerPhysicalAsset = (input: {
    readonly assetId: string
    readonly sha256: string
    readonly byteLength: number
    readonly mediaType: string
    readonly diskPath: string
    readonly referencedByPkgRef: string
    readonly context: string
  }): DeduplicatedAssetPlan => {
    const normalizedSha = input.sha256.toLowerCase()
    if (!existsSync(input.diskPath)) {
      throw new CoreStoreError(
        "MISSING_EXPORT_DEPENDENCY",
        `Physical asset "${input.assetId}" (${normalizedSha.slice(0, 12)}...) referenced by ${input.context} is missing on disk.`,
        {
          details: {
            assetId: input.assetId,
            sha256: normalizedSha,
            context: input.context,
          },
          suggestions: [
            "Run workspace verification and restore missing immutable assets before retrying project.export.",
          ],
        },
      )
    }
    const st = statSync(input.diskPath)
    if (st.size !== input.byteLength) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Physical asset "${input.assetId}" byteLength mismatch on disk (expected ${input.byteLength}, actual ${st.size}).`,
        {
          details: {
            assetId: input.assetId,
            sha256: normalizedSha,
            expectedByteLength: input.byteLength,
            actualByteLength: st.size,
          },
        },
      )
    }

    const existing = assetPlanBySha.get(normalizedSha)
    if (existing) {
      if (existing.byteLength !== input.byteLength) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Conflicting byteLength for content-addressed asset SHA-256 ${normalizedSha}.`,
          { details: { sha256: normalizedSha } },
        )
      }
      existing.sourceAssetIds.add(input.assetId)
      existing.referencedBy.add(input.referencedByPkgRef)
      return existing
    }

    const created: DeduplicatedAssetPlan = {
      pkgRef: `pkg:asset:${normalizedSha}`,
      sha256: normalizedSha,
      byteLength: input.byteLength,
      mediaType: input.mediaType,
      archivePath: assetRelativeRef(normalizedSha),
      diskPath: input.diskPath,
      sourceAssetIds: new Set([input.assetId]),
      referencedBy: new Set([input.referencedByPkgRef]),
    }
    assetPlanBySha.set(normalizedSha, created)
    return created
  }

  // 5. Build artifact entries
  const manifestArtifacts: ProjectPackageArtifactEntry[] = snapshot.artifacts.map(
    (art) => {
      const pkgRef = artifactPkgRefById.get(art.id)!
      const latestRevisionPkgRef = requireRevisionPkgRef(
        { id: art.id, revision: art.latestRevision },
        `artifact ${art.id}.latestRevision`,
      )
      const approvedRevisionPkgRef =
        art.approvedRevision !== null
          ? requireRevisionPkgRef(
              { id: art.id, revision: art.approvedRevision },
              `artifact ${art.id}.approvedRevision`,
            )
          : null
      return {
        pkgRef,
        sourceArtifactId: art.id,
        kind: art.kind,
        name: sanitizeSafeText(art.name, counters, art.id),
        latestRevisionPkgRef,
        approvedRevisionPkgRef,
        createdAt: art.createdAt,
        updatedAt: art.updatedAt,
      }
    },
  )

  // 6. Build revision entries & verify complete source/parent/restore/payload closure
  const manifestRevisions: ProjectPackageRevisionEntry[] = []
  const licensesAndProvenance: ProjectPackageLicenseProvenance[] = []

  for (const rev of snapshot.revisions) {
    const key = revKey(rev.id, rev.revision)
    const pkgRef = revisionPkgRefByKey.get(key)!
    const artifactPkgRef = requireArtifactPkgRef(rev.id, `revision ${key}`)

    const parentRevisionPkgRef =
      rev.parentRevision !== null
        ? requireRevisionPkgRef(
            { id: rev.id, revision: rev.parentRevision },
            `revision ${key}.parentRevision`,
          )
        : null

    const restoredFromPkgRef =
      rev.restoredFrom !== null
        ? requireRevisionPkgRef(
            rev.restoredFrom,
            `revision ${key}.restoredFrom`,
          )
        : null

    const rawEdges = sourceEdgesByRevKey.get(key) ?? []
    const sourceEdges: ProjectPackageRevisionSourceEdge[] = rawEdges.map((edge) => ({
      targetPkgRef: requireRevisionPkgRef(
        { id: edge.sourceArtifactId, revision: edge.sourceRevision },
        `revision ${key}.source_edges`,
      ),
      relation: edge.relation,
      sourceArtifactId: edge.sourceArtifactId,
      sourceRevision: edge.sourceRevision,
    }))

    // Verify any embedded ArtifactRefs inside payload also resolve within project closure!
    const embeddedRefs = extractEmbeddedPayloadArtifactRefs(rev.payload)
    for (const embedded of embeddedRefs) {
      requireRevisionPkgRef(embedded, `revision ${key}.payload`)
    }

    const rawBindings = revAssetsByRevKey.get(key) ?? []
    const assetBindings: ProjectPackageRevisionAssetBinding[] = rawBindings.map(
      (binding) => {
        const plan = registerPhysicalAsset({
          assetId: binding.assetId,
          sha256: binding.sha256,
          byteLength: binding.byteLength,
          mediaType: binding.mediaType,
          diskPath: assetDiskPath(store.paths.rootDir, binding.sha256),
          referencedByPkgRef: pkgRef,
          context: `revision ${key} (${binding.role})`,
        })
        return {
          role: binding.role,
          assetPkgRef: plan.pkgRef,
          sha256: plan.sha256,
          mediaType: binding.mediaType,
          byteLength: binding.byteLength,
          sourceAssetId: binding.assetId,
        }
      },
    )

    const sanitizedPayload = sanitizeForPortableExport(
      rev.payload,
      counters,
    ) as Record<string, unknown>

    const revEntry: ProjectPackageRevisionEntry = {
      pkgRef,
      artifactPkgRef,
      sourceArtifactId: rev.id,
      sourceRevision: rev.revision,
      kind: rev.kind,
      name: sanitizeSafeText(rev.name, counters, rev.id),
      parentRevisionPkgRef,
      restoredFromPkgRef,
      sourceEdges,
      assetBindings,
      ...(rev.spatial ? { spatial: rev.spatial } : {}),
      provenance: {
        ...rev.provenance,
        actorId: sanitizeSafeText(rev.provenance.actorId, counters, "unknown"),
      },
      payload: sanitizedPayload,
      contentSha256: rev.contentSha256,
      createdAt: rev.provenance.createdAt,
    }
    manifestRevisions.push(revEntry)
    licensesAndProvenance.push(extractLicenseProvenanceEntry(revEntry, counters))
  }

  // Also ensure any retention-pinned assets (e.g. promoted research-run archive observations) are included!
  for (const rp of snapshot.retentionPinAssets) {
    const manifestRevPkgRef = revisionPkgRefByKey.get(
      revKey(rp.manifestArtifactId, rp.manifestRevision),
    )
    if (!manifestRevPkgRef) continue
    registerPhysicalAsset({
      assetId: rp.assetId,
      sha256: rp.sha256,
      byteLength: rp.byteLength,
      mediaType: rp.mediaType,
      diskPath: assetDiskPath(store.paths.rootDir, rp.sha256),
      referencedByPkgRef: manifestRevPkgRef,
      context: `retention pin for ${rp.manifestArtifactId}@${rp.manifestRevision}`,
    })
  }

  // 7. Verify revision dependency DAG is acyclic BEFORE building rest of manifest
  const revByPkgRef = new Map<string, ProjectPackageRevisionEntry>()
  for (const rev of manifestRevisions) revByPkgRef.set(rev.pkgRef, rev)
  const visitState = new Map<string, 0 | 1 | 2>()
  const checkAcyclic = (pkgRef: string): void => {
    const st = visitState.get(pkgRef) ?? 0
    if (st === 2) return
    if (st === 1) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Cycle detected in project revision lineage/source graph at "${pkgRef}".`,
        { details: { pkgRef } },
      )
    }
    visitState.set(pkgRef, 1)
    const rev = revByPkgRef.get(pkgRef)
    if (rev) {
      if (rev.parentRevisionPkgRef) checkAcyclic(rev.parentRevisionPkgRef)
      if (rev.restoredFromPkgRef) checkAcyclic(rev.restoredFromPkgRef)
      for (const edge of rev.sourceEdges) checkAcyclic(edge.targetPkgRef)
    }
    visitState.set(pkgRef, 2)
  }
  for (const rev of manifestRevisions) checkAcyclic(rev.pkgRef)

  // 8. Assign pkgRefs for comments, drafts, validations, reviews, runs so cross-links resolve cleanly
  const commentPkgRefById = new Map<string, string>()
  snapshot.comments.forEach((c, idx) => {
    commentPkgRefById.set(c.commentId, formatPkgRef("comment", idx + 1))
  })

  const draftPkgRefById = new Map<string, string>()
  snapshot.drafts.forEach((d, idx) => {
    draftPkgRefById.set(d.draft.draftId, formatPkgRef("draft", idx + 1))
  })

  const validationPkgRefById = new Map<string, string>()
  snapshot.validationReports.forEach((v, idx) => {
    validationPkgRefById.set(v.validationId, formatPkgRef("validation", idx + 1))
  })

  const reviewPkgRefById = new Map<string, string>()
  snapshot.reviewRequests.forEach((r, idx) => {
    reviewPkgRefById.set(r.review.reviewId, formatPkgRef("review", idx + 1))
  })

  // Only ARCHIVED research runs are exported (in-flight/unarchived runs are stripped!)
  const archivesByRunId = new Map<
    string,
    Array<(typeof snapshot.researchRunArchives)[number]>
  >()
  for (const arch of snapshot.researchRunArchives) {
    const list = archivesByRunId.get(arch.runId) ?? []
    list.push(arch)
    archivesByRunId.set(arch.runId, list)
  }

  const archivedRuns = snapshot.researchRuns.filter((entry) => {
    const archives = archivesByRunId.get(entry.run.runId)
    return archives !== undefined && archives.length > 0
  })
  const strippedUnarchivedRunCount =
    snapshot.researchRuns.length - archivedRuns.length

  const runPkgRefById = new Map<string, string>()
  archivedRuns.forEach((entry, idx) => {
    runPkgRefById.set(entry.run.runId, formatPkgRef("run", idx + 1))
  })

  // 9. Build drafts
  const manifestDrafts: ProjectPackageDraftEntry[] = snapshot.drafts.map(
    ({ draft, provenanceBlob, commentId }) => {
      const pkgRef = draftPkgRefById.get(draft.draftId)!
      const artifactPkgRef = requireArtifactPkgRef(
        draft.artifactId,
        `draft ${draft.draftId}`,
      )
      const baseRevisionPkgRef = requireRevisionPkgRef(
        draft.base,
        `draft ${draft.draftId}.base`,
      )
      const headRevisionPkgRef = requireRevisionPkgRef(
        draft.head,
        `draft ${draft.draftId}.head`,
      )
      const baseApprovedRevisionPkgRef = draft.baseApproved
        ? requireRevisionPkgRef(
            draft.baseApproved,
            `draft ${draft.draftId}.baseApproved`,
          )
        : null

      let adoptedFromReviewPkgRef: string | null = null
      let adoptedFromCandidatePkgRef: string | null = null
      let adoptedSegmentIds: string[] | undefined
      let adoptionNote: string | undefined

      if (provenanceBlob) {
        if (typeof provenanceBlob.adoptedFromReviewId === "string") {
          adoptedFromReviewPkgRef =
            reviewPkgRefById.get(provenanceBlob.adoptedFromReviewId) ?? null
        }
        const candParsed = ArtifactRefSchema.safeParse(
          provenanceBlob.adoptedFromCandidate,
        )
        if (candParsed.success) {
          adoptedFromCandidatePkgRef =
            revisionPkgRefByKey.get(
              revKey(candParsed.data.id, candParsed.data.revision),
            ) ?? null
        }
        if (Array.isArray(provenanceBlob.adoptedSegmentIds)) {
          const segs = provenanceBlob.adoptedSegmentIds.filter(
            (s): s is string => typeof s === "string" && s.length > 0,
          )
          if (segs.length > 0) adoptedSegmentIds = segs
        }
        if (
          typeof provenanceBlob.adoptionNote === "string" &&
          provenanceBlob.adoptionNote.trim().length > 0
        ) {
          adoptionNote = sanitizeSafeText(provenanceBlob.adoptionNote, counters)
        }
      }

      const commentPkgRef =
        commentId !== null ? (commentPkgRefById.get(commentId) ?? null) : null

      return {
        pkgRef,
        sourceDraftId: draft.draftId,
        artifactPkgRef,
        baseRevisionPkgRef,
        baseApprovedRevisionPkgRef,
        headRevisionPkgRef,
        authorId: sanitizeSafeText(draft.authorId, counters, "unknown"),
        status: draft.status,
        ...(adoptedFromReviewPkgRef ? { adoptedFromReviewPkgRef } : {}),
        ...(adoptedFromCandidatePkgRef ? { adoptedFromCandidatePkgRef } : {}),
        ...(adoptedSegmentIds ? { adoptedSegmentIds } : {}),
        ...(adoptionNote ? { adoptionNote } : {}),
        ...(commentPkgRef ? { commentPkgRef } : {}),
        createdAt: draft.createdAt,
        updatedAt: draft.updatedAt,
      }
    },
  )

  // 10. Build validation reports
  const manifestValidationReports: ProjectPackageValidationReportEntry[] =
    snapshot.validationReports.map(({ validationId, report }) => {
      const pkgRef = validationPkgRefById.get(validationId)!
      const candRef = ArtifactRefSchema.safeParse(
        (report as { candidate?: unknown }).candidate,
      )
      const candidateRevisionPkgRef = candRef.success
        ? (revisionPkgRefByKey.get(
            revKey(candRef.data.id, candRef.data.revision),
          ) ?? null)
        : null
      return {
        pkgRef,
        sourceValidationId: validationId,
        candidateRevisionPkgRef,
        report: sanitizeForPortableExport(report, counters) as Record<
          string,
          unknown
        >,
      }
    })

  // 11. Build source reviews (read-only historical provenance for MS-55!)
  const manifestReviews: ProjectPackageReviewRequestEntry[] =
    snapshot.reviewRequests.map(({ review, detailBlob }) => {
      const pkgRef = reviewPkgRefById.get(review.reviewId)!
      const draftPkgRef = draftPkgRefById.get(review.draftId)
      if (!draftPkgRef) {
        throw new CoreStoreError(
          "MISSING_EXPORT_DEPENDENCY",
          `Review "${review.reviewId}" references missing draft "${review.draftId}".`,
          { details: { reviewId: review.reviewId, draftId: review.draftId } },
        )
      }
      const artifactPkgRef = requireArtifactPkgRef(
        review.candidate.id,
        `review ${review.reviewId}`,
      )
      const baseRevisionPkgRef = requireRevisionPkgRef(
        review.base,
        `review ${review.reviewId}.base`,
      )
      const candidateRevisionPkgRef = requireRevisionPkgRef(
        review.candidate,
        `review ${review.reviewId}.candidate`,
      )
      const baseApprovedRevisionPkgRef = review.baseApproved
        ? requireRevisionPkgRef(
            review.baseApproved,
            `review ${review.reviewId}.baseApproved`,
          )
        : null

      const compRefParsed = detailBlob
        ? ArtifactRefSchema.safeParse(detailBlob.comparisonBaseline)
        : { success: false as const }
      const comparisonBaselinePkgRef = compRefParsed.success
        ? (revisionPkgRefByKey.get(
            revKey(compRefParsed.data.id, compRefParsed.data.revision),
          ) ?? null)
        : null

      const validationReportPkgRef =
        validationPkgRefById.get(review.validationId) ?? null

      const summary =
        detailBlob?.summary && typeof detailBlob.summary === "object"
          ? (sanitizeForPortableExport(detailBlob.summary, counters) as Record<
              string,
              unknown
            >)
          : undefined
      const perSegmentDiffs = Array.isArray(detailBlob?.perSegmentDiffs)
        ? (sanitizeForPortableExport(
            detailBlob.perSegmentDiffs,
            counters,
          ) as Record<string, unknown>[])
        : undefined
      const note =
        typeof detailBlob?.note === "string" && detailBlob.note.trim().length > 0
          ? sanitizeSafeText(detailBlob.note, counters)
          : undefined
      const decisionReason =
        typeof detailBlob?.decisionReason === "string" &&
        detailBlob.decisionReason.trim().length > 0
          ? sanitizeSafeText(detailBlob.decisionReason, counters)
          : detailBlob?.decisionReason === null
            ? null
            : undefined

      return {
        pkgRef,
        sourceReviewId: review.reviewId,
        draftPkgRef,
        artifactPkgRef,
        baseRevisionPkgRef,
        baseApprovedRevisionPkgRef,
        comparisonBaselinePkgRef,
        candidateRevisionPkgRef,
        contentHash: review.contentHash,
        validationReportPkgRef,
        sourceValidationId: review.validationId,
        status: review.status,
        ...(typeof detailBlob?.submittedBy === "string"
          ? { submittedBy: sanitizeSafeText(detailBlob.submittedBy, counters) }
          : {}),
        ...(typeof detailBlob?.decidedBy === "string"
          ? { decidedBy: sanitizeSafeText(detailBlob.decidedBy, counters) }
          : {}),
        ...(typeof detailBlob?.decidedAt === "string"
          ? { decidedAt: detailBlob.decidedAt }
          : {}),
        ...(decisionReason !== undefined ? { decisionReason } : {}),
        ...(typeof detailBlob?.selfReviewed === "boolean"
          ? { selfReviewed: detailBlob.selfReviewed }
          : {}),
        ...(detailBlob?.reviewMode === "single-researcher" ||
        detailBlob?.reviewMode === "multi-reviewer"
          ? { reviewMode: detailBlob.reviewMode }
          : {}),
        ...(summary ? { summary } : {}),
        ...(perSegmentDiffs ? { perSegmentDiffs } : {}),
        ...(note ? { note } : {}),
        createdAt: review.submittedAt,
        updatedAt: review.updatedAt,
        readOnlySourceProvenance: true,
      }
    })

  // 12. Build source review events
  const manifestReviewEvents: ProjectPackageReviewEventEntry[] =
    snapshot.reviewEvents.map((evt, idx) => {
      const reviewPkgRef = reviewPkgRefById.get(evt.reviewId)
      if (!reviewPkgRef) {
        throw new CoreStoreError(
          "MISSING_EXPORT_DEPENDENCY",
          `Review event "${evt.eventId}" references missing review "${evt.reviewId}".`,
        )
      }
      return {
        pkgRef: formatPkgRef("review-event", idx + 1),
        sourceEventId: evt.eventId,
        reviewPkgRef,
        actorId: sanitizeSafeText(evt.actorId, counters, "unknown"),
        decision: evt.decision,
        reason:
          evt.reason && evt.reason.trim().length > 0
            ? sanitizeSafeText(evt.reason, counters)
            : null,
        validationReportPkgRef: evt.validationId
          ? (validationPkgRefById.get(evt.validationId) ?? null)
          : null,
        sourceValidationId: evt.validationId ?? null,
        createdAt: evt.createdAt,
      }
    })

  // 13. Build source approved heads (explicitly marked sourceApprovedOnly: true for MS-55!)
  const manifestApprovedHeads: ProjectPackageApprovedHeadEntry[] =
    snapshot.approvedHeads.map((ah, idx) => ({
      pkgRef: formatPkgRef("approved-head", idx + 1),
      artifactPkgRef: requireArtifactPkgRef(
        ah.artifactId,
        `approvedHead ${ah.artifactId}`,
      ),
      approvedRevisionPkgRef: requireRevisionPkgRef(
        { id: ah.artifactId, revision: ah.approvedRevision },
        `approvedHead ${ah.artifactId}@${ah.approvedRevision}`,
      ),
      reviewPkgRef: ah.reviewId ? (reviewPkgRefById.get(ah.reviewId) ?? null) : null,
      approvedBy: sanitizeSafeText(ah.approvedBy, counters, "unknown"),
      approvedAt: ah.approvedAt,
      sourceApprovedOnly: true,
    }))

  // 14. Build comments & anchors (resolving any attached observation image asset!)
  const manifestComments: ProjectPackageCommentEntry[] = snapshot.comments.map(
    (comment) => {
      const pkgRef = commentPkgRefById.get(comment.commentId)!
      const volumeRevisionPkgRef = requireRevisionPkgRef(
        comment.volume,
        `comment ${comment.commentId}.volume`,
      )
      const targetRevisionPkgRef = comment.target
        ? requireRevisionPkgRef(
            comment.target,
            `comment ${comment.commentId}.target`,
          )
        : null

      let observationImageAssetPkgRef: string | null = null
      if (comment.observation?.imageAssetId) {
        const located = store.getAssetDiskPath(comment.observation.imageAssetId)
        if (!located) {
          throw new CoreStoreError(
            "MISSING_EXPORT_DEPENDENCY",
            `Comment "${comment.commentId}" references missing observation image asset "${comment.observation.imageAssetId}".`,
            {
              details: {
                commentId: comment.commentId,
                assetId: comment.observation.imageAssetId,
              },
            },
          )
        }
        const plan = registerPhysicalAsset({
          assetId: located.asset.assetId,
          sha256: located.asset.sha256,
          byteLength: located.asset.byteLength,
          mediaType: located.asset.mediaType,
          diskPath: located.diskPath,
          referencedByPkgRef: pkgRef,
          context: `comment ${comment.commentId}.observation`,
        })
        observationImageAssetPkgRef = plan.pkgRef
      }

      return {
        pkgRef,
        sourceCommentId: comment.commentId,
        volumeRevisionPkgRef,
        targetRevisionPkgRef,
        segmentIds: [...comment.segmentIds],
        frameId: comment.frameId,
        anchorKind: comment.anchor.kind,
        anchor: sanitizeForPortableExport(comment.anchor, counters) as Record<
          string,
          unknown
        >,
        observation: comment.observation
          ? (sanitizeForPortableExport(comment.observation, counters) as Record<
              string,
              unknown
            >)
          : null,
        ...(observationImageAssetPkgRef ? { observationImageAssetPkgRef } : {}),
        message: sanitizeSafeText(comment.message, counters),
        authorId: sanitizeSafeText(comment.authorId, counters, "unknown"),
        intent: comment.intent,
        status: comment.status,
        resolvedBy: comment.resolvedBy
          ? sanitizeSafeText(comment.resolvedBy, counters)
          : null,
        resolvedAt: comment.resolvedAt ?? null,
        resolutionNote:
          comment.resolutionNote && comment.resolutionNote.trim().length > 0
            ? sanitizeSafeText(comment.resolutionNote, counters)
            : null,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
      }
    },
  )

  // 15. Build comment replies (strictly stripping live sessionId & delivery routing!)
  const manifestCommentReplies: ProjectPackageCommentReplyEntry[] =
    snapshot.commentReplies.map((reply, idx) => {
      const pkgRef = formatPkgRef("comment-reply", idx + 1)
      const commentPkgRef = commentPkgRefById.get(reply.commentId)
      if (!commentPkgRef) {
        throw new CoreStoreError(
          "MISSING_EXPORT_DEPENDENCY",
          `Comment reply "${reply.replyId}" references missing comment "${reply.commentId}".`,
        )
      }
      const candidateRevisionPkgRef = reply.candidate
        ? requireRevisionPkgRef(
            reply.candidate,
            `commentReply ${reply.replyId}.candidate`,
          )
        : null
      const reviewPkgRef = reply.reviewId
        ? (reviewPkgRefById.get(reply.reviewId) ?? null)
        : null

      const evidenceRefs: ProjectPackageCommentReplyEvidence[] = (
        reply.evidenceRefs ?? []
      ).map((ev) => {
        const rec = ev as Record<string, unknown>
        const kind = typeof rec.kind === "string" && rec.kind ? rec.kind : "evidence"
        let artifactRevisionPkgRef: string | null = null
        const refParsed = ArtifactRefSchema.safeParse(rec.artifactRef ?? rec.ref)
        if (refParsed.success) {
          artifactRevisionPkgRef =
            revisionPkgRefByKey.get(
              revKey(refParsed.data.id, refParsed.data.revision),
            ) ?? null
        }
        let assetPkgRef: string | null = null
        const rawAssetId =
          typeof rec.assetId === "string"
            ? rec.assetId
            : typeof rec.imageAssetId === "string"
              ? rec.imageAssetId
              : null
        if (rawAssetId) {
          const located = store.getAssetDiskPath(rawAssetId)
          if (located && existsSync(located.diskPath)) {
            const plan = registerPhysicalAsset({
              assetId: located.asset.assetId,
              sha256: located.asset.sha256,
              byteLength: located.asset.byteLength,
              mediaType: located.asset.mediaType,
              diskPath: located.diskPath,
              referencedByPkgRef: pkgRef,
              context: `commentReply ${reply.replyId}.evidenceRefs`,
            })
            assetPkgRef = plan.pkgRef
          }
        }
        const cleanedMeta = sanitizeForPortableExport(rec, counters) as Record<
          string,
          unknown
        >
        return {
          kind,
          ...(artifactRevisionPkgRef ? { artifactRevisionPkgRef } : {}),
          ...(assetPkgRef ? { assetPkgRef } : {}),
          metadata: cleanedMeta,
        }
      })

      return {
        pkgRef,
        sourceReplyId: reply.replyId,
        commentPkgRef,
        authorId: sanitizeSafeText(reply.authorId, counters, "unknown"),
        message: sanitizeSafeText(reply.message, counters),
        observationIds: [...reply.observationIds],
        evidenceRefs,
        candidateRevisionPkgRef,
        reviewPkgRef,
        noChangeNeeded: reply.noChangeNeeded,
        createdAt: reply.createdAt,
      }
    })

  // 16. Build archived research runs (static, read-only replay only; unarchived/in-flight runs excluded!)
  const reviewIdsByRunId = new Map<string, string[]>()
  for (const link of snapshot.researchRunReviews) {
    const list = reviewIdsByRunId.get(link.runId) ?? []
    list.push(link.reviewId)
    reviewIdsByRunId.set(link.runId, list)
  }

  const manifestArchivedRuns: ProjectPackageArchivedRunEntry[] =
    archivedRuns.map(({ run, derivedFromRunId, latestArchiveRef }) => {
      const pkgRef = runPkgRefById.get(run.runId)!
      const archives = archivesByRunId.get(run.runId) ?? []
      const archiveManifestRevisionPkgRefs = archives.map((arch) =>
        requireRevisionPkgRef(
          { id: arch.manifestArtifactId, revision: arch.manifestRevision },
          `archivedRun ${run.runId}.archive`,
        ),
      )
      const latestArchiveManifestRevisionPkgRef = latestArchiveRef
        ? requireRevisionPkgRef(
            latestArchiveRef,
            `archivedRun ${run.runId}.latestArchive`,
          )
        : archiveManifestRevisionPkgRefs[archiveManifestRevisionPkgRefs.length - 1]

      const archivedStatus =
        run.status === "completed" ||
        run.status === "completed_no_changes" ||
        run.status === "partial_failure" ||
        run.status === "cancelled" ||
        run.status === "failed"
          ? run.status
          : "completed"

      const linkedReviewPkgRefs = (reviewIdsByRunId.get(run.runId) ?? [])
        .map((rId) => reviewPkgRefById.get(rId))
        .filter((v): v is string => typeof v === "string")

      return {
        pkgRef,
        sourceRunId: run.runId,
        title: sanitizeSafeText(run.title, counters, run.runId),
        question:
          run.question && run.question.trim().length > 0
            ? sanitizeSafeText(run.question, counters)
            : null,
        initiatorActorId: sanitizeSafeText(run.initiatorActorId, counters, "unknown"),
        initiatorActorType: run.initiatorActorType,
        archivedStatus,
        terminalReason:
          run.terminalReason && run.terminalReason.trim().length > 0
            ? sanitizeSafeText(run.terminalReason, counters)
            : null,
        derivedFromRunPkgRef: derivedFromRunId
          ? (runPkgRefById.get(derivedFromRunId) ?? null)
          : null,
        commentPkgRef: run.commentId
          ? (commentPkgRefById.get(run.commentId) ?? null)
          : null,
        archiveManifestRevisionPkgRefs,
        latestArchiveManifestRevisionPkgRef,
        linkedReviewPkgRefs,
        scriptStaticOnly: true,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        completedAt: run.completedAt ?? null,
      }
    })

  // 17. Finalize deduplicated assets sorted deterministically by sha256
  const sortedAssetPlans = [...assetPlanBySha.values()].sort((a, b) =>
    a.sha256.localeCompare(b.sha256),
  )
  const manifestAssets: ProjectPackageAssetEntry[] = sortedAssetPlans.map(
    (plan) => ({
      pkgRef: plan.pkgRef,
      sha256: plan.sha256,
      byteLength: plan.byteLength,
      mediaType: plan.mediaType,
      archivePath: plan.archivePath,
      sourceAssetIds: [...plan.sourceAssetIds].sort(),
      referencedBy: [...plan.referencedBy].sort(),
    }),
  )
  const totalAssetBytes = manifestAssets.reduce(
    (sum, a) => sum + a.byteLength,
    0,
  )

  const manifestBody: ProjectPackageManifestBody = {
    schemaVersion: SCHEMA_VERSION,
    format: PROJECT_PACKAGE_FORMAT_ID,
    formatVersion: PROJECT_PACKAGE_FORMAT_VERSION,
    exportSnapshotId,
    exportedAt,
    exportedBy: sanitizeSafeText(exportedBy, counters, "unknown"),
    sourceWorkspaceId: snapshot.workspaceId,
    sourceProjectId: snapshot.project.projectId,
    ...(snapshot.sourceProvenanceChain &&
    snapshot.sourceProvenanceChain.length > 0
      ? { sourceProvenanceChain: [...snapshot.sourceProvenanceChain] }
      : {}),
    projectName: sanitizeSafeText(
      snapshot.project.name,
      counters,
      snapshot.project.projectId,
    ),
    projectCreatedAt: snapshot.project.createdAt,
    projectUpdatedAt: snapshot.project.updatedAt,
    entrySceneRef: snapshot.entrySceneRef,
    entryScenePkgRef,
    nonClinicalNotice: PROJECT_PACKAGE_NON_CLINICAL_NOTICE,
    snapshotBoundary: {
      capturedAt: snapshot.capturedAt,
      latestWorkspaceEventSeq: snapshot.latestWorkspaceEventSeq,
      artifactCount: manifestArtifacts.length,
      revisionCount: manifestRevisions.length,
      assetCount: manifestAssets.length,
      totalAssetBytes,
      draftCount: manifestDrafts.length,
      reviewCount: manifestReviews.length,
      commentCount: manifestComments.length,
      archivedRunCount: manifestArchivedRuns.length,
    },
    redactionSummary: {
      strippedActiveJobCount: snapshot.strippedActiveJobCount,
      strippedUnarchivedRunCount,
      strippedDeliveryGrantCount: snapshot.strippedDeliveryGrantCount,
      strippedSensitiveFieldCount: counters.strippedSensitiveFieldCount,
      strippedLocalPathCount: counters.strippedLocalPathCount,
    },
    licensesAndProvenance,
    artifacts: manifestArtifacts,
    revisions: manifestRevisions,
    assets: manifestAssets,
    drafts: manifestDrafts,
    validationReports: manifestValidationReports,
    sourceReviews: manifestReviews,
    sourceReviewEvents: manifestReviewEvents,
    sourceApprovedHeads: manifestApprovedHeads,
    comments: manifestComments,
    commentReplies: manifestCommentReplies,
    archivedResearchRuns: manifestArchivedRuns,
  }

  const manifestDigestSha256 = computeManifestDigestSha256(
    manifestBody as unknown as Record<string, unknown>,
    createNodeSha256Hasher,
  )

  const manifest = ProjectPackageManifestSchema.parse({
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
      path: PROJECT_PACKAGE_MANIFEST_PATH,
      byteLength: manifestJsonBytes.byteLength,
    },
    ...sortedAssetPlans.map((a) => ({
      path: a.archivePath,
      byteLength: a.byteLength,
    })),
  ])

  return {
    manifest,
    manifestJsonBytes,
    manifestJsonSha256,
    assetsToPack: sortedAssetPlans.map((a) => ({
      pkgRef: a.pkgRef,
      sha256: a.sha256,
      byteLength: a.byteLength,
      mediaType: a.mediaType,
      archivePath: a.archivePath,
      diskPath: a.diskPath,
    })),
    exactArchiveBytes,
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

export function registerBuiltinProjectExportOperations(
  registry: OperationRegistry,
  options?: ProjectExportOperationsOptions,
): OperationRegistry {
  const nowFn = options?.now ?? (() => new Date().toISOString())

  registry.register<ProjectExportInput, ProjectExportOutput>({
    id: "project.export",
    version: "1.0.0",
    description:
      "Freezes a consistent point-in-time project snapshot (revisions, sources, restore edges, scenes, comments, archived runs, source reviews, and deduplicated assets), strips local credentials/sessions/paths/in-flight jobs, streams a verified self-contained PAX TAR (.msproj.tar) bundle, and publishes atomically.",
    inputSchema: ProjectExportInputSchema,
    outputSchema: ProjectExportOutputSchema,
    mode: "job",
    effect: "export",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    isAdvertisedForPrincipal: (principal) =>
      !principal.commentGrantId && !Array.isArray(principal.allowedSegments),
    assertAuthorized: ({ principal, workspaceId, projectId }) => {
      assertProjectExportPrincipalAuthorized({
        principal,
        workspaceId,
        projectId,
        operationId: "project.export",
      })
    },
    async execute(input, ctx): Promise<StagedProjectExportCommitSpec<ProjectExportOutput>> {
      const projectId = ctx.projectId
      if (!projectId || !ctx.stagingDir) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing projectId or staging directory for project.export.",
        )
      }

      const faults = options?.getFaultHooks?.()
      const safeExportId = input.exportId
        ? assertSafeSegment(input.exportId, "exportId")
        : `projexp-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const exportSnapshotId = `snap-${safeExportId}`

      ctx.reportProgress({
        percent: 5,
        phase: "snapshotting",
        message: `Freezing consistent snapshot for project "${projectId}".`,
      })

      // 1. Capture consistent point-in-time SQLite snapshot + pin all snapshot assets in asset_retention_pins
      const snapshot = ctx.store.captureProjectExportSnapshot({
        projectId,
        exportId: safeExportId,
      })

      const packageFileName = `${safeExportId}${PROJECT_PACKAGE_FILE_EXTENSION}`
      const manifestFileName = PROJECT_PACKAGE_MANIFEST_PATH
      const stagedTarPath = resolve(ctx.stagingDir, packageFileName)
      const stagedManifestPath = resolve(ctx.stagingDir, manifestFileName)

      const cleanupStagedFiles = (): void => {
        for (const p of [stagedTarPath, stagedManifestPath]) {
          try {
            if (existsSync(p)) rmSync(p, { force: true })
          } catch {
            // best-effort cleanup
          }
        }
      }

      try {
        // Optional deterministic test hook executed AFTER snapshot freeze + GC pins are active
        if (faults?.onSnapshotFrozen) {
          await faults.onSnapshotFrozen({
            exportId: safeExportId,
            exportSnapshotId,
            projectId,
            pinnedAssetIds: snapshot.pinnedAssetIds,
            stagingDir: ctx.stagingDir,
          })
        }

        if (ctx.signal.aborted || ctx.isCancellationRequested()) {
          throw new CoreStoreError(
            "CANCELLED",
            "Project export cancelled before streaming began; zero files were published.",
            { details: { exportId: safeExportId } },
          )
        }

        ctx.reportProgress({
          percent: 20,
          phase: "planning",
          message: "Validating dependency closure, redaction rules, and capacity.",
        })

        // 2. Build closure-validated, redacted manifest and exact archive size plan
        const exportedAt = nowFn()
        const plan = buildProjectPackagePlan({
          store: ctx.store,
          snapshot,
          exportSnapshotId,
          exportedBy: ctx.principal.actorId,
          exportedAt,
        })

        // 3. Pre-flight capacity checks (maxOutputBytes + filesystem free bytes)
        if (
          input.maxOutputBytes !== undefined &&
          plan.exactArchiveBytes > input.maxOutputBytes
        ) {
          throw new CoreStoreError(
            "INSUFFICIENT_EXPORT_CAPACITY",
            `Required project bundle size (${plan.exactArchiveBytes} bytes) exceeds maxOutputBytes limit (${input.maxOutputBytes} bytes).`,
            {
              retryable: false,
              details: {
                reason: "MAX_OUTPUT_BYTES_EXCEEDED",
                exportId: safeExportId,
                requiredBytes: plan.exactArchiveBytes,
                availableBytes: input.maxOutputBytes,
                limitSource: "maxOutputBytes",
              },
              suggestions: [
                `Increase maxOutputBytes to at least ${plan.exactArchiveBytes} bytes to export this project snapshot.`,
              ],
            },
          )
        }

        const totalRequiredDiskBytes =
          plan.exactArchiveBytes + plan.manifestJsonBytes.byteLength
        const availableDiskBytes =
          faults?.availableDiskBytesOverride !== undefined
            ? faults.availableDiskBytesOverride
            : getAvailableDiskBytes(ctx.store.paths.exportsDir)

        if (
          availableDiskBytes !== null &&
          totalRequiredDiskBytes > availableDiskBytes
        ) {
          throw new CoreStoreError(
            "INSUFFICIENT_EXPORT_CAPACITY",
            `Insufficient disk capacity to export project "${projectId}": requires ${totalRequiredDiskBytes} bytes, only ${availableDiskBytes} bytes available.`,
            {
              retryable: true,
              details: {
                reason: "INSUFFICIENT_DISK_SPACE",
                exportId: safeExportId,
                requiredBytes: totalRequiredDiskBytes,
                availableBytes: availableDiskBytes,
                limitSource: "disk",
              },
              suggestions: [
                `Free at least ${totalRequiredDiskBytes - availableDiskBytes} additional bytes on the workspace filesystem and retry project.export.`,
              ],
            },
          )
        }

        // 4. Stream manifest.json + deduplicated assets into staging PAX TAR archive
        ctx.reportProgress({
          percent: 30,
          phase: "streaming",
          message: `Streaming ${plan.assetsToPack.length} deduplicated asset(s) into portable PAX TAR bundle.`,
        })

        writeFileSync(stagedManifestPath, plan.manifestJsonBytes)

        const sink = createFilePaxTarSink(stagedTarPath)
        const writer = new PaxTarStreamWriter({
          sink,
          maxOutputBytes: input.maxOutputBytes,
          signal: ctx.signal,
          defaultMtimeSeconds: Math.floor(Date.parse(exportedAt) / 1000),
          faults,
        })

        await writer.addBufferEntry({
          path: PROJECT_PACKAGE_MANIFEST_PATH,
          bytes: plan.manifestJsonBytes,
        })

        const totalAssets = plan.assetsToPack.length
        for (let i = 0; i < totalAssets; i += 1) {
          const asset = plan.assetsToPack[i]
          if (ctx.signal.aborted || ctx.isCancellationRequested()) {
            await sink.abort?.()
            throw new CoreStoreError(
              "CANCELLED",
              "Project export cancelled mid-stream; staging cleaned and zero files published.",
              { details: { exportId: safeExportId } },
            )
          }
          await writer.addFileEntry({
            path: asset.archivePath,
            filePath: asset.diskPath,
            expectedByteLength: asset.byteLength,
            expectedSha256: asset.sha256,
          })
          const pct = 30 + Math.floor(((i + 1) / Math.max(1, totalAssets)) * 55)
          ctx.reportProgress({
            percent: Math.min(85, pct),
            phase: "streaming",
            message: `Packed asset ${i + 1}/${totalAssets} (${asset.sha256.slice(0, 12)}...).`,
          })
        }

        const tarResult = await writer.finalize()

        // 5. Run offline bundle verifier on the staged archive BEFORE atomic publish!
        ctx.reportProgress({
          percent: 90,
          phase: "verifying",
          message: "Running offline manifest & SHA-256 verification on staged project bundle.",
        })

        const verified = await verifyProjectBundle(stagedTarPath, { now: nowFn })
        if (!verified.report.ok) {
          const firstIssue = verified.report.issues[0]
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged project bundle failed offline integrity verification: ${firstIssue?.message ?? "unknown verification error"}`,
            {
              details: {
                exportId: safeExportId,
                issueCount: verified.report.issues.length,
                firstIssueCode: firstIssue?.code,
              },
            },
          )
        }

        return {
          kind: "staged-project-export",
          exportId: safeExportId,
          exportSnapshotId,
          formatVersion: PROJECT_PACKAGE_FORMAT_VERSION,
          nonClinicalNotice: PROJECT_PACKAGE_NON_CLINICAL_NOTICE,
          entrySceneRef: plan.manifest.entrySceneRef,
          entryScenePkgRef: plan.manifest.entryScenePkgRef,
          packageFileName,
          packageExpectedSha256: tarResult.archiveSha256,
          packageExpectedByteLength: tarResult.totalBytesWritten,
          packageMediaType: PROJECT_PACKAGE_MEDIA_TYPE,
          manifestFileName,
          manifestExpectedSha256: plan.manifestJsonSha256,
          manifestExpectedByteLength: plan.manifestJsonBytes.byteLength,
          manifestDigestSha256: plan.manifest.manifestDigestSha256,
          snapshotBoundary: plan.manifest.snapshotBoundary,
          redactionSummary: plan.manifest.redactionSummary,
          manifest: plan.manifest,
          faults: faults?.storeFaults,
          buildOutput: ({ packageAsset, manifestAsset, exportedAt: committedAt }) =>
            ProjectExportOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              exportId: safeExportId,
              exportSnapshotId,
              format: PROJECT_PACKAGE_FORMAT_ID,
              formatVersion: PROJECT_PACKAGE_FORMAT_VERSION,
              nonClinicalNotice: PROJECT_PACKAGE_NON_CLINICAL_NOTICE,
              entrySceneRef: plan.manifest.entrySceneRef,
              entryScenePkgRef: plan.manifest.entryScenePkgRef,
              packageFileName,
              packageAsset,
              manifestFileName,
              manifestAsset,
              manifestDigestSha256: plan.manifest.manifestDigestSha256,
              snapshotBoundary: plan.manifest.snapshotBoundary,
              redactionSummary: plan.manifest.redactionSummary,
              exportedAt: committedAt,
            }),
        }
      } catch (err) {
        cleanupStagedFiles()
        throw err
      } finally {
        ctx.store.releaseProjectExportPins(safeExportId)
      }
    },
  })

  registry.register<ProjectInspectExportInput, ProjectInspectExportOutput>({
    id: "project.inspectExport",
    version: "1.0.0",
    description:
      "Inspects a committed portable project export bundle by exportId, returning its manifest, snapshot boundary, redaction summary, and authorized downloadable AssetRefs.",
    inputSchema: ProjectInspectExportInputSchema,
    outputSchema: ProjectInspectExportOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
    ],
    idempotencyRequired: false,
    projectScoped: true,
    isAdvertisedForPrincipal: (principal) =>
      !principal.commentGrantId && !Array.isArray(principal.allowedSegments),
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      assertProjectExportPrincipalAuthorized({
        principal,
        workspaceId,
        projectId,
        operationId: "project.inspectExport",
      })
      if (!projectId || !rawInput || typeof rawInput !== "object") return
      const exportId = (rawInput as { exportId?: unknown }).exportId
      if (typeof exportId !== "string" || exportId.trim().length === 0) return
      const store = resolveStore(workspaceId)
      let record = null
      try {
        record = store.getProjectExportRecord(exportId.trim())
      } catch {
        return
      }
      if (record && record.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Project export bundle "${record.exportId}" does not belong to project "${projectId}".`,
          { details: { projectId, exportId: record.exportId } },
        )
      }
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId!
      const record = ctx.store.getProjectExportRecord(input.exportId)
      if (!record) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project export bundle "${input.exportId}" does not exist.`,
          { details: { exportId: input.exportId } },
        )
      }
      if (record.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Project export bundle "${record.exportId}" does not belong to project "${projectId}".`,
          { details: { projectId, exportId: record.exportId } },
        )
      }
      return ProjectInspectExportOutputSchema.parse(record)
    },
  })

  return registry
}
