import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  ArtifactRefSchema,
  type AuthPrincipal,
  CtVolumePayloadSchema,
  type ExportApprovalState,
  type ExportApprovalStatus,
  ExportApprovalStatusSchema,
  type ExportInspectInput,
  ExportInspectInputSchema,
  type ExportInspectOutput,
  ExportInspectOutputSchema,
  EXPORT_MESH_FORMAT_ID,
  EXPORT_NIFTI_FORMAT_ID,
  EXPORT_NON_CLINICAL_NOTICE,
  EXPORT_SEG_FORMAT_ID,
  EXPORT_VOLUME_NIFTI_FORMAT_ID,
  type ExportMeshInput,
  ExportMeshInputSchema,
  type ExportMeshOutput,
  ExportMeshOutputSchema,
  type ExportNiftiInput,
  ExportNiftiInputSchema,
  type ExportNiftiOutput,
  ExportNiftiOutputSchema,
  type ExportSegInput,
  ExportSegInputSchema,
  type ExportSegOutput,
  ExportSegOutputSchema,
  type ExportVolumeNiftiInput,
  ExportVolumeNiftiInputSchema,
  type ExportVolumeNiftiOutput,
  ExportVolumeNiftiOutputSchema,
  type ExportSourceSegmentationSummary,
  type ExportSourceVolumeSummary,
  type MeshPayload,
  MeshPayloadSchema,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  type RevisionRecord,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SegmentationSegmentRecord,
  VolumePayloadSchema,
  type WorkerExportMeshData,
  type WorkerExportMeshPayload,
  type WorkerExportNiftiData,
  type WorkerExportNiftiPayload,
  type WorkerExportSegData,
  type WorkerExportSegPayload,
  type WorkerExportSegmentInput,
  type WorkerExportVolumeNiftiData,
  type WorkerExportVolumeNiftiPayload,
  type WorkerProgressMessage,
  type WorkerResourceLimits,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"
import {
  type CoreResourceBudget,
  type OperationRegistry,
  type StagedExportCommitSpec,
  evaluateHeavyMemoryBudget,
  resolveCoreResourceBudget,
} from "./operation-registry.js"
import {
  type NormalizedSegmentationPayload,
  loadPinnedSegmentationForProject,
} from "./seg-operations.js"
import {
  CORE_ENGINE_VERSION,
  type StoreFaultHooks,
  type WorkspaceStore,
} from "./store.js"

const ORTHOGONALITY_DOT_TOLERANCE = 1e-4
const AFFINE_SINGULARITY_EPSILON = 1e-12

// --- Worker Adapter Contracts ---

export type ExportNiftiWorkerResult =
  | { readonly ok: true; readonly result: WorkerExportNiftiData }
  | { readonly ok: false; readonly error: ApiError }

export type ExportSegWorkerResult =
  | { readonly ok: true; readonly result: WorkerExportSegData }
  | { readonly ok: false; readonly error: ApiError }

export type ExportMeshWorkerResult =
  | { readonly ok: true; readonly result: WorkerExportMeshData }
  | { readonly ok: false; readonly error: ApiError }

export type ExportVolumeNiftiWorkerResult =
  | { readonly ok: true; readonly result: WorkerExportVolumeNiftiData }
  | { readonly ok: false; readonly error: ApiError }

export interface ExportWorkerAdapter {
  executeExportNifti(
    request: WorkerExportNiftiPayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ExportNiftiWorkerResult>
  executeExportSeg(
    request: WorkerExportSegPayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ExportSegWorkerResult>
  executeExportMesh(
    request: WorkerExportMeshPayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ExportMeshWorkerResult>
  executeExportVolumeNifti?(
    request: WorkerExportVolumeNiftiPayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ExportVolumeNiftiWorkerResult>
}

export interface ExportOperationsOptions {
  readonly exportWorkerAdapter?: ExportWorkerAdapter
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
  readonly now?: () => string
}

// --- Pre-Allocation Heavy Memory Estimators ---

export function estimateExportNiftiBytes(
  grid: RegularGrid,
  segmentCount: number,
): number {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const voxels = Math.max(1, nx * ny * nz)
  // Peak working set per segment processed sequentially: mask + serialization + SimpleITK verify
  const base = voxels * 3 + 262_144
  return Math.max(262_144, base + Math.max(0, segmentCount - 1) * 16_384)
}

export function estimateExportSegBytes(
  grid: RegularGrid,
  segments: readonly SegmentationSegmentRecord[],
  omitEmptyFrames: boolean,
): number {
  const [nx, ny, nz] = grid.dimensionsXYZ
  let estFrames = 0
  for (const seg of segments) {
    if (omitEmptyFrames) {
      if (!seg.checkpointIndex.empty && seg.checkpointIndex.localDimsXYZ) {
        estFrames += seg.checkpointIndex.localDimsXYZ[2]
      }
    } else {
      estFrames += nz
    }
  }
  estFrames = Math.max(1, estFrames)
  const packedBytes = Math.ceil((estFrames * nx * ny) / 8)
  const verifyBytes = estFrames * nx * ny
  return Math.max(262_144, nx * ny * nz + packedBytes * 2 + verifyBytes + 262_144)
}

export function estimateExportMeshBytes(
  vertexCount: number,
  triangleCount: number,
): number {
  return Math.max(
    262_144,
    Math.max(0, Math.trunc(vertexCount)) * 96 +
      Math.max(0, Math.trunc(triangleCount)) * 192 +
      262_144,
  )
}

// --- Auth & Scope Helpers (D03 Auth-Before-Idempotency) ---

function getPrincipalAllowedSegments(
  principal: AuthPrincipal,
): Set<string> | null {
  const raw = (principal as { allowedSegments?: unknown }).allowedSegments
  if (!Array.isArray(raw)) return null
  return new Set(
    raw.filter((s): s is string => typeof s === "string" && s.trim().length > 0),
  )
}

function assertPrincipalSegmentsAllowed(
  principal: AuthPrincipal,
  segmentIds: readonly string[],
): void {
  const allowed = getPrincipalAllowedSegments(principal)
  if (allowed === null) return
  for (const segId of segmentIds) {
    if (!allowed.has(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to export or inspect segment "${segId}".`,
        {
          details: {
            reason: "SEGMENT_NOT_AUTHORIZED",
            segmentId: segId,
          },
          suggestions: [
            "Restrict segmentIds to segments included in the principal's allowedSegments scope.",
          ],
        },
      )
    }
  }
}

function assertRawArtifactRefOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawRef: unknown,
  label: string,
): RevisionRecord | null {
  const parsed = ArtifactRefSchema.safeParse(rawRef)
  if (!parsed.success) {
    if (rawRef && typeof rawRef === "object") {
      const id = (rawRef as { id?: unknown }).id
      if (typeof id === "string" && id.trim().length > 0) {
        const art = store.getArtifact(id.trim())
        if (art && art.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `${label} "${art.id}" does not belong to project "${projectId}".`,
            { details: { projectId, artifactId: art.id } },
          )
        }
      }
    }
    return null
  }
  const rev = store.getRevision(parsed.data)
  if (rev && rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} ${parsed.data.id}@${parsed.data.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: parsed.data.id,
          revision: parsed.data.revision,
        },
      },
    )
  }
  const art = store.getArtifact(parsed.data.id)
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${parsed.data.id}" does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: parsed.data.id } },
    )
  }
  return rev
}

function assertSegmentationExportAuthorized(ctx: {
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId?: string
  readonly rawInput: unknown
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
}): void {
  if (!ctx.projectId || !ctx.rawInput || typeof ctx.rawInput !== "object") {
    return
  }
  const store = ctx.resolveStore(ctx.workspaceId)
  const raw = ctx.rawInput as {
    segmentation?: unknown
    segmentIds?: unknown
  }
  const rev = assertRawArtifactRefOwnedByProject(
    store,
    ctx.projectId,
    raw.segmentation,
    "Segmentation",
  )

  const allowed = getPrincipalAllowedSegments(ctx.principal)
  if (allowed === null) return

  if (Array.isArray(raw.segmentIds)) {
    const requested = raw.segmentIds.filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    )
    assertPrincipalSegmentsAllowed(ctx.principal, requested)
  } else if (rev && rev.kind === "segmentation") {
    const loaded = loadPinnedSegmentationForProject(store, ctx.projectId, {
      id: rev.id,
      revision: rev.revision,
    })
    assertPrincipalSegmentsAllowed(
      ctx.principal,
      loaded.segPayload.segments.map((s) => s.segmentId),
    )
  }
}

function assertMeshExportAuthorized(ctx: {
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId?: string
  readonly rawInput: unknown
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
}): void {
  if (!ctx.projectId || !ctx.rawInput || typeof ctx.rawInput !== "object") {
    return
  }
  const store = ctx.resolveStore(ctx.workspaceId)
  const raw = ctx.rawInput as { mesh?: unknown }
  const rev = assertRawArtifactRefOwnedByProject(
    store,
    ctx.projectId,
    raw.mesh,
    "Mesh",
  )
  if (!rev || rev.kind !== "mesh") return
  const parsedMesh = MeshPayloadSchema.safeParse(rev.payload)
  if (parsedMesh.success) {
    assertPrincipalSegmentsAllowed(ctx.principal, [parsedMesh.data.segmentId])
  }
}

// --- Provenance, Approval Status & Spatial Helpers ---

export function computeExportApprovalStatus(
  store: WorkspaceStore,
  projectId: string,
  segRef: ArtifactRef,
): ExportApprovalStatus {
  const approvedHead = store.getApprovedHead(segRef.id)
  const latestRevision = Math.max(
    segRef.revision,
    store.getArtifactLatestRevision(segRef.id),
  )
  const isHistorical = latestRevision > segRef.revision
  const isPinnedRevisionApproved =
    approvedHead !== null &&
    approvedHead.id === segRef.id &&
    approvedHead.revision === segRef.revision

  const reviews = store
    .listReviewRequests({ projectId, artifactId: segRef.id })
    .filter((r) => r.candidate.revision === segRef.revision)

  const latestReview = reviews.length > 0 ? reviews[reviews.length - 1] : null
  const reviewSummary = latestReview
    ? {
        status: latestReview.status,
        reviewId: latestReview.reviewId,
        submittedAt: latestReview.submittedAt ?? null,
        decidedAt: latestReview.decidedAt ?? null,
      }
    : {
        status: "none" as const,
        reviewId: null,
        submittedAt: null,
        decidedAt: null,
      }

  let status: ExportApprovalState
  if (isPinnedRevisionApproved) {
    status = "approved"
  } else if (latestReview?.status === "pending") {
    status = "candidate-pending-review"
  } else if (latestReview?.status === "rejected") {
    status = "rejected"
  } else if (
    approvedHead !== null &&
    (segRef.revision < approvedHead.revision ||
      latestReview?.status === "approved")
  ) {
    status = "historical-superseded"
  } else {
    status = "unapproved-reference"
  }

  return ExportApprovalStatusSchema.parse({
    status,
    approvedHead,
    isPinnedRevisionApproved,
    isHistorical,
    latestRevision,
    reviewSummary,
  })
}

function summarizeSourceVolume(
  store: WorkspaceStore,
  projectId: string,
  volumeRef: ArtifactRef,
): {
  readonly summary: ExportSourceVolumeSummary
  readonly ctPayload: ReturnType<typeof CtVolumePayloadSchema.parse> | null
} {
  const rev = store.getRevision(volumeRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Source volume revision ${volumeRef.id}@${volumeRef.revision} does not exist.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Source volume ${volumeRef.id}@${volumeRef.revision} does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }

  const ctParsed = CtVolumePayloadSchema.safeParse(rev.payload)
  if (ctParsed.success) {
    return {
      summary: {
        ref: volumeRef,
        sourceFormat: "dicom-ct",
        studyInstanceUid: ctParsed.data.studyInstanceUid,
        seriesInstanceUid: ctParsed.data.seriesInstanceUid,
        frameOfReferenceUid: ctParsed.data.frameOfReferenceUid,
        intensityUnit: ctParsed.data.intensityUnit,
      },
      ctPayload: ctParsed.data,
    }
  }
  const niftiParsed = NiftiVolumePayloadSchema.safeParse(rev.payload)
  if (niftiParsed.success) {
    return {
      summary: {
        ref: volumeRef,
        sourceFormat: "nifti",
        intensityUnit: niftiParsed.data.intensityUnit ?? null,
      },
      ctPayload: null,
    }
  }
  const volParsed = VolumePayloadSchema.safeParse(rev.payload)
  return {
    summary: {
      ref: volumeRef,
      sourceFormat: "generic-volume",
      intensityUnit: volParsed.success ? (volParsed.data.intensityUnit ?? null) : null,
    },
    ctPayload: null,
  }
}

function selectExportSegments(
  segPayload: NormalizedSegmentationPayload,
  segRef: ArtifactRef,
  requestedSegmentIds?: readonly string[],
): SegmentationSegmentRecord[] {
  if (!requestedSegmentIds || requestedSegmentIds.length === 0) {
    return [...segPayload.segments]
  }
  const byId = new Map(segPayload.segments.map((s) => [s.segmentId, s]))
  const selected: SegmentationSegmentRecord[] = []
  const seen = new Set<string>()
  for (const id of requestedSegmentIds) {
    if (seen.has(id)) continue
    const match = byId.get(id)
    if (!match) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Segment "${id}" does not exist in segmentation ${segRef.id}@${segRef.revision}.`,
        {
          details: {
            reason: "SEGMENT_NOT_FOUND",
            artifactId: segRef.id,
            revision: segRef.revision,
            segmentId: id,
            availableSegmentIds: segPayload.segments.map((s) => s.segmentId),
          },
          suggestions: [
            "Inspect the segmentation via segmentation.inspect to list valid segmentIds.",
          ],
        },
      )
    }
    seen.add(id)
    selected.push(match)
  }
  return selected
}

function buildWorkerSegmentInputs(
  store: WorkspaceStore,
  segments: readonly SegmentationSegmentRecord[],
): WorkerExportSegmentInput[] {
  return segments.map((seg) => {
    let checkpointPayloadPath: string | null = null
    if (!seg.checkpointIndex.empty) {
      if (!seg.checkpointAssetId) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Non-empty segment "${seg.segmentId}" is missing checkpointAssetId.`,
          { details: { segmentId: seg.segmentId } },
        )
      }
      const info = store.getAssetDiskPath(seg.checkpointAssetId)
      if (!info || !existsSync(info.diskPath)) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Checkpoint asset "${seg.checkpointAssetId}" for segment "${seg.segmentId}" is missing from immutable storage.`,
          { details: { segmentId: seg.segmentId, assetId: seg.checkpointAssetId } },
        )
      }
      checkpointPayloadPath = info.diskPath
    }

    const extra = seg as Record<string, unknown>
    const colorRgb = Array.isArray(extra.colorRgb) ? extra.colorRgb : undefined
    const partitionGroup =
      typeof extra.partitionGroup === "string" ? extra.partitionGroup : undefined

    return {
      segmentId: seg.segmentId,
      segmentNumber: seg.segmentNumber,
      label: seg.label,
      ...(seg.description ? { description: seg.description } : {}),
      ...(colorRgb ? { colorRgb: colorRgb as [number, number, number] } : {}),
      ...(partitionGroup ? { partitionGroup } : {}),
      ...(seg.algorithmType ? { algorithmType: seg.algorithmType } : {}),
      ...(seg.algorithmName ? { algorithmName: seg.algorithmName } : {}),
      ...(seg.segmentedPropertyCategory
        ? { segmentedPropertyCategory: seg.segmentedPropertyCategory }
        : {}),
      ...(seg.segmentedPropertyType
        ? { segmentedPropertyType: seg.segmentedPropertyType }
        : {}),
      voxelCount: seg.voxelCount,
      volumeMm3: seg.volumeMm3,
      volumeMl: seg.volumeMl,
      bboxIjk: seg.bboxIjk,
      logicalMaskSha256: seg.logicalMaskSha256,
      objectDigestSha256: seg.objectDigestSha256,
      checkpointPayloadPath,
      checkpointManifest: seg.checkpointIndex,
    }
  })
}

function assertGridOrthogonalForDicomSeg(grid: RegularGrid): void {
  const m = grid.voxelToWorld
  const rx = m[0], ry = m[4], rz = m[8]
  const cx = m[1], cy = m[5], cz = m[9]
  const sx = m[2], sy = m[6], sz = m[10]
  const dx = Math.hypot(rx, ry, rz)
  const dy = Math.hypot(cx, cy, cz)
  const dz = Math.hypot(sx, sy, sz)
  if (
    dx <= AFFINE_SINGULARITY_EPSILON ||
    dy <= AFFINE_SINGULARITY_EPSILON ||
    dz <= AFFINE_SINGULARITY_EPSILON
  ) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      "Segmentation grid has degenerate voxel spacing and cannot be exported as DICOM SEG.",
      { details: { reason: "DEGENERATE_SPACING" } },
    )
  }
  const dotRC = Math.abs((rx * cx + ry * cy + rz * cz) / (dx * dy))
  const dotRS = Math.abs((rx * sx + ry * sy + rz * sz) / (dx * dz))
  const dotCS = Math.abs((cx * sx + cy * sy + cz * sz) / (dy * dz))
  const maxDot = Math.max(dotRC, dotRS, dotCS)
  if (maxDot > ORTHOGONALITY_DOT_TOLERANCE) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Non-orthogonal / sheared grid (max axis dot=${maxDot.toFixed(6)}) cannot preserve spatial fidelity in DICOM BINARY SEG.`,
      {
        details: {
          reason: "NON_ORTHOGONAL_GRID_UNSUPPORTED_FOR_DICOM_SEG",
          maxOrthogonalityDot: maxDot,
          tolerance: ORTHOGONALITY_DOT_TOLERANCE,
        },
        suggestions: [
          "Export via export.nifti to preserve the general affine sform, or explicitly resample onto an orthogonal grid first.",
        ],
      },
    )
  }
}

function loadFormalMeshForExport(
  store: WorkspaceStore,
  projectId: string,
  meshRef: ArtifactRef,
): {
  readonly revision: RevisionRecord
  readonly meshPayload: MeshPayload
  readonly vtpDiskPath: string
} {
  const rev = store.getRevision(meshRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Mesh revision ${meshRef.id}@${meshRef.revision} does not exist.`,
      { details: { artifactId: meshRef.id, revision: meshRef.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Mesh ${meshRef.id}@${meshRef.revision} does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: meshRef.id, revision: meshRef.revision } },
    )
  }
  if (rev.kind !== "mesh") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${meshRef.id}@${meshRef.revision} has kind "${rev.kind}", expected "mesh".`,
      { details: { artifactId: meshRef.id, revision: meshRef.revision, actualKind: rev.kind } },
    )
  }

  const parsed = MeshPayloadSchema.safeParse(rev.payload)
  if (!parsed.success) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Mesh ${meshRef.id}@${meshRef.revision} payload failed schema validation.`,
      { details: { artifactId: meshRef.id, revision: meshRef.revision } },
    )
  }
  const meshPayload = parsed.data
  if (meshPayload.meshRole !== "formal") {
    throw new CoreStoreError(
      "UNSUPPORTED_FORMAT",
      `Mesh ${meshRef.id}@${meshRef.revision} has meshRole="${meshPayload.meshRole}"; only "formal" surfaces may be exported.`,
      {
        details: {
          reason: "PREVIEW_MESH_EXPORT_NOT_ALLOWED",
          artifactId: meshRef.id,
          revision: meshRef.revision,
          meshRole: meshPayload.meshRole,
        },
        suggestions: [
          'Reconstruct a formal surface via spatial.reconstruct with meshRole: "formal" and includeVtp: true before exporting.',
        ],
      },
    )
  }
  if (
    meshPayload.isEmpty ||
    meshPayload.vertexCount === 0 ||
    meshPayload.triangleCount === 0 ||
    meshPayload.boundsLPS === null
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Formal mesh ${meshRef.id}@${meshRef.revision} is empty (0 triangles) and cannot be exported as a surface.`,
      {
        details: {
          reason: "EMPTY_SURFACE_MESH",
          artifactId: meshRef.id,
          revision: meshRef.revision,
        },
      },
    )
  }
  if (!meshPayload.vtpAssetRef) {
    throw new CoreStoreError(
      "UNSUPPORTED_FORMAT",
      `Formal mesh ${meshRef.id}@${meshRef.revision} was reconstructed without a VTP asset (includeVtp=false).`,
      {
        details: {
          reason: "MISSING_FORMAL_VTP_ASSET",
          artifactId: meshRef.id,
          revision: meshRef.revision,
        },
        suggestions: [
          "Reconstruct the formal surface with includeVtp: true before exporting.",
        ],
      },
    )
  }
  const vtpDisk = store.getAssetDiskPath(meshPayload.vtpAssetRef.assetId)
  if (!vtpDisk || !existsSync(vtpDisk.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Formal VTP asset "${meshPayload.vtpAssetRef.assetId}" is missing from immutable storage.`,
      {
        details: {
          reason: "MISSING_FORMAL_VTP_ASSET",
          assetId: meshPayload.vtpAssetRef.assetId,
        },
      },
    )
  }
  return { revision: rev, meshPayload, vtpDiskPath: vtpDisk.diskPath }
}

function loadPinnedVolumeForNiftiExport(
  store: WorkspaceStore,
  projectId: string,
  volumeRef: ArtifactRef,
): {
  readonly revision: RevisionRecord
  readonly grid: RegularGrid
  readonly volumeDiskPath: string
  readonly summary: ExportSourceVolumeSummary
  readonly rescaleSlope?: number
  readonly rescaleIntercept?: number
  readonly sliceRescale?: Array<{ zIndex: number; slope: number; intercept: number }>
  readonly calMin: number | null
  readonly calMax: number | null
  readonly modality: string | null
  readonly intensityUnit: string | null
} {
  const rev = store.getRevision(volumeRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Volume revision ${volumeRef.id}@${volumeRef.revision} does not exist.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Volume ${volumeRef.id}@${volumeRef.revision} does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }
  if (rev.kind !== "volume") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${volumeRef.id}@${volumeRef.revision} has kind "${rev.kind}", expected "volume".`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision, actualKind: rev.kind } },
    )
  }

  let grid: RegularGrid
  let computeAssetId: string | undefined
  let rescaleSlope: number | undefined
  let rescaleIntercept: number | undefined
  let sliceRescale: Array<{ zIndex: number; slope: number; intercept: number }> | undefined
  let calMin: number | null = null
  let calMax: number | null = null
  let modality: string | null = null
  let intensityUnit: string | null = null
  let summary: ExportSourceVolumeSummary

  const ctParsed = CtVolumePayloadSchema.safeParse(rev.payload)
  if (ctParsed.success) {
    grid = ctParsed.data.regularGrid
    computeAssetId = ctParsed.data.computeAssetId
    rescaleSlope = ctParsed.data.rescaleSlope
    rescaleIntercept = ctParsed.data.rescaleIntercept
    sliceRescale = ctParsed.data.sliceRescale.map((s) => ({
      zIndex: s.zIndex,
      slope: s.slope,
      intercept: s.intercept,
    }))
    modality = ctParsed.data.modality
    intensityUnit = ctParsed.data.intensityUnit
    summary = {
      ref: volumeRef,
      sourceFormat: "dicom-ct",
      studyInstanceUid: ctParsed.data.studyInstanceUid,
      seriesInstanceUid: ctParsed.data.seriesInstanceUid,
      frameOfReferenceUid: ctParsed.data.frameOfReferenceUid,
      intensityUnit: ctParsed.data.intensityUnit,
    }
  } else {
    const niftiParsed = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (niftiParsed.success) {
      grid = niftiParsed.data.regularGrid
      computeAssetId = niftiParsed.data.computeAssetId
      rescaleSlope = niftiParsed.data.rescaleSlope
      rescaleIntercept = niftiParsed.data.rescaleIntercept
      calMin = niftiParsed.data.calibration.calMin ?? niftiParsed.data.displayWindow?.calMin ?? null
      calMax = niftiParsed.data.calibration.calMax ?? niftiParsed.data.displayWindow?.calMax ?? null
      modality = niftiParsed.data.modality ?? null
      intensityUnit = niftiParsed.data.intensityUnit ?? null
      summary = {
        ref: volumeRef,
        sourceFormat: "nifti",
        intensityUnit,
      }
    } else {
      const volParsed = VolumePayloadSchema.safeParse(rev.payload)
      if (!volParsed.success) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Volume ${volumeRef.id}@${volumeRef.revision} payload failed schema validation.`,
          { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
        )
      }
      grid = volParsed.data.grid
      const dataBinding =
        rev.assetBindings.find((b) => b.role === "volume-data") ??
        rev.assetBindings[0]
      computeAssetId = dataBinding?.asset.assetId ?? rev.assets[0]?.assetId
      rescaleSlope = volParsed.data.rescaleSlope
      rescaleIntercept = volParsed.data.rescaleIntercept
      intensityUnit = volParsed.data.intensityUnit ?? null
      summary = {
        ref: volumeRef,
        sourceFormat: "generic-volume",
        intensityUnit,
      }
    }
  }

  if (!computeAssetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${volumeRef.id}@${volumeRef.revision} has no compute binary asset.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }
  const disk = store.getAssetDiskPath(computeAssetId)
  if (!disk || !existsSync(disk.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${volumeRef.id}@${volumeRef.revision} binary asset "${computeAssetId}" is missing from immutable storage.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision, assetId: computeAssetId } },
    )
  }

  return {
    revision: rev,
    grid,
    volumeDiskPath: disk.diskPath,
    summary,
    rescaleSlope,
    rescaleIntercept,
    sliceRescale,
    calMin,
    calMax,
    modality,
    intensityUnit,
  }
}

export function estimateExportVolumeNiftiBytes(grid: RegularGrid): number {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const bpp = grid.dtype === "uint8" ? 1 : grid.dtype === "float32" ? 4 : 2
  const rawBytes = Math.max(1, nx * ny * nz) * bpp
  return Math.max(262_144, rawBytes * 3 + 262_144)
}

function makeExportId(prefix: string, explicitId?: string): string {
  if (explicitId) return explicitId
  return `${prefix}-${randomUUID().replaceAll("-", "").slice(0, 16)}`
}

// --- Operation Registration ---

export function registerBuiltinExportOperations(
  registry: OperationRegistry,
  options?: ExportOperationsOptions,
): OperationRegistry {
  const adapter = options?.exportWorkerAdapter
  const nowFn = options?.now ?? (() => new Date().toISOString())

  // 1. export.nifti
  registry.register<ExportNiftiInput, ExportNiftiOutput>({
    id: "export.nifti",
    version: "1.0.0",
    description:
      "Exports a pinned segmentation revision (historical or current) as per-object binary NIfTI masks (.nii.gz/.nii) plus a verified JSON label/spatial/approval/provenance manifest preserving overlaps, sparse slices, and empty objects.",
    inputSchema: ExportNiftiInputSchema,
    outputSchema: ExportNiftiOutputSchema,
    mode: "job",
    effect: "export",
    permissions: [
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: assertSegmentationExportAuthorized,
    validateBeforeEnqueue: (input, ctx) => {
      const loaded = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      const selected = selectExportSegments(
        loaded.segPayload,
        input.segmentation,
        input.segmentIds,
      )
      assertPrincipalSegmentsAllowed(
        ctx.principal,
        selected.map((s) => s.segmentId),
      )
      summarizeSourceVolume(ctx.store, ctx.projectId, loaded.segPayload.targetVolume)
      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateExportNiftiBytes(
        loaded.segPayload.regularGrid,
        selected.length,
      )
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget,
        contextLabel: `export.nifti (${input.segmentation.id}@${input.segmentation.revision})`,
        suggestions: [
          "Export a smaller subset of segmentIds or increase MS_WORKER_MAX_MEMORY_BYTES.",
        ],
        details: {
          artifactId: input.segmentation.id,
          revision: input.segmentation.revision,
          segmentCount: selected.length,
        },
      })
    },
    async execute(input, ctx): Promise<StagedExportCommitSpec<ExportNiftiOutput>> {
      if (!adapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker export adapter is not configured.",
          { retryable: true },
        )
      }
      const projectId = ctx.projectId!
      const loaded = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        input.segmentation,
      )
      const selected = selectExportSegments(
        loaded.segPayload,
        input.segmentation,
        input.segmentIds,
      )
      assertPrincipalSegmentsAllowed(
        ctx.principal,
        selected.map((s) => s.segmentId),
      )
      const volInfo = summarizeSourceVolume(
        ctx.store,
        projectId,
        loaded.segPayload.targetVolume,
      )
      const approvalStatus = computeExportApprovalStatus(
        ctx.store,
        projectId,
        input.segmentation,
      )

      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateExportNiftiBytes(
        loaded.segPayload.regularGrid,
        selected.length,
      )
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget,
        contextLabel: `export.nifti (${input.segmentation.id}@${input.segmentation.revision})`,
        suggestions: [
          "Export a smaller subset of segmentIds or increase MS_WORKER_MAX_MEMORY_BYTES.",
        ],
      })

      const exportId = makeExportId("exp-nifti", input.exportId)
      const selectedIdSet = new Set(selected.map((s) => s.segmentId))
      const filteredOverlaps = loaded.segPayload.overlapSummary.filter(
        (ov) => selectedIdSet.has(ov.segmentIds[0]) && selectedIdSet.has(ov.segmentIds[1]),
      )

      const sourceSegmentationSummary: ExportSourceSegmentationSummary = {
        ref: input.segmentation,
        name: loaded.revision.name,
        sourceFormat: loaded.segPayload.sourceFormat,
        contentSha256: loaded.revision.contentSha256,
        contentDigestSha256: loaded.segPayload.contentDigestSha256,
        segmentationLogicalDigestSha256:
          loaded.segPayload.segmentationLogicalDigestSha256,
      }

      const limits: WorkerResourceLimits = {
        maxMemoryBytes: budget.maxWorkerBytes,
        reservedInteractiveBytes: budget.reservedInteractiveBytes,
        cancelSignalPath: resolve(ctx.stagingDir!, ".ms-cancel"),
      }

      const workerResult = await adapter.executeExportNifti(
        {
          schemaVersion: SCHEMA_VERSION,
          exportId,
          grid: loaded.segPayload.regularGrid,
          compression: input.compression,
          niftiVersion: input.niftiVersion,
          sourceSegmentation: sourceSegmentationSummary,
          sourceVolume: volInfo.summary,
          approvalStatus,
          nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
          provenance: {
            operationId: "export.nifti",
            operationVersion: "1.0.0",
            engineVersion: CORE_ENGINE_VERSION,
            parametersHash: ctx.inputHash,
            actorId: ctx.principal.actorId,
            exportedAt: nowFn(),
            sourceProvenance: loaded.revision.provenance,
          },
          segments: buildWorkerSegmentInputs(ctx.store, selected),
          overlapSummary: filteredOverlaps,
          outputDir: ctx.stagingDir!,
          allowedInputRoot: ctx.store.paths.rootDir,
          allowedOutputRoot: ctx.stagingDir!,
          limits,
        },
        {
          onProgress: (p) =>
            ctx.reportProgress({
              percent: p.progress,
              phase: p.phase,
              message: p.message,
            }),
          signal: ctx.signal,
        },
      )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const data = workerResult.result
      return {
        kind: "staged-export",
        exportId: data.exportId,
        format: EXPORT_NIFTI_FORMAT_ID,
        sourceArtifact: input.segmentation,
        sourceSegmentation: input.segmentation,
        segmentIds: selected.map((s) => s.segmentId),
        manifestFileName: data.manifestFileName,
        approvalStatus,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        manifest: data.manifest as Record<string, unknown>,
        files: data.stagedFiles.map((f) => ({
          fileName: f.fileName,
          role: f.role,
          expectedSha256: f.sha256,
          expectedByteLength: f.byteLength,
          mediaType: f.mediaType,
          ...(f.segmentId ? { segmentId: f.segmentId } : {}),
          ...(f.segmentNumber !== undefined ? { segmentNumber: f.segmentNumber } : {}),
        })),
        faults: options?.getFaultHooks?.(),
        buildOutput: ({ files, manifestAsset, exportedAt }) =>
          ExportNiftiOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            exportId: data.exportId,
            format: EXPORT_NIFTI_FORMAT_ID,
            nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
            sourceSegmentation: input.segmentation,
            sourceVolume: loaded.segPayload.targetVolume,
            approvalStatus,
            spatial: data.spatial,
            manifestAsset,
            files: [...files],
            manifest: data.manifest,
            exportedAt,
          }),
      }
    },
  })

  // 2. export.seg
  registry.register<ExportSegInput, ExportSegOutput>({
    id: "export.seg",
    version: "1.0.0",
    description:
      "Exports a pinned segmentation revision bound to a DICOM CT volume as a verified multi-frame DICOM BINARY SEG (Explicit VR Little Endian, BitsAllocated=1) preserving overlaps, sparse slices, coded entries, and source CT UID references.",
    inputSchema: ExportSegInputSchema,
    outputSchema: ExportSegOutputSchema,
    mode: "job",
    effect: "export",
    permissions: [
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: assertSegmentationExportAuthorized,
    validateBeforeEnqueue: (input, ctx) => {
      const loaded = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      const selected = selectExportSegments(
        loaded.segPayload,
        input.segmentation,
        input.segmentIds,
      )
      assertPrincipalSegmentsAllowed(
        ctx.principal,
        selected.map((s) => s.segmentId),
      )
      const volInfo = summarizeSourceVolume(
        ctx.store,
        ctx.projectId,
        loaded.segPayload.targetVolume,
      )
      if (!volInfo.ctPayload) {
        throw new CoreStoreError(
          "UNSUPPORTED_FORMAT",
          `Segmentation ${input.segmentation.id}@${input.segmentation.revision} references non-DICOM volume ${loaded.segPayload.targetVolume.id}@${loaded.segPayload.targetVolume.revision}; DICOM BINARY SEG export requires a DICOM CT source volume with Study/Series/SOPInstanceUIDs.`,
          {
            details: {
              reason: "MISSING_DICOM_SOURCE_REFERENCE",
              sourceVolumeFormat: volInfo.summary.sourceFormat,
              targetVolume: loaded.segPayload.targetVolume,
            },
            suggestions: [
              "Export this segmentation via export.nifti instead, which does not require DICOM CT UIDs.",
            ],
          },
        )
      }
      assertGridOrthogonalForDicomSeg(loaded.segPayload.regularGrid)

      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateExportSegBytes(
        loaded.segPayload.regularGrid,
        selected,
        input.omitEmptyFrames,
      )
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget,
        contextLabel: `export.seg (${input.segmentation.id}@${input.segmentation.revision})`,
        suggestions: [
          "Export fewer segments or keep omitEmptyFrames=true, or increase MS_WORKER_MAX_MEMORY_BYTES.",
        ],
        details: {
          artifactId: input.segmentation.id,
          revision: input.segmentation.revision,
          segmentCount: selected.length,
        },
      })
    },
    async execute(input, ctx): Promise<StagedExportCommitSpec<ExportSegOutput>> {
      if (!adapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker export adapter is not configured.",
          { retryable: true },
        )
      }
      const projectId = ctx.projectId!
      const loaded = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        input.segmentation,
      )
      const selected = selectExportSegments(
        loaded.segPayload,
        input.segmentation,
        input.segmentIds,
      )
      assertPrincipalSegmentsAllowed(
        ctx.principal,
        selected.map((s) => s.segmentId),
      )
      const volInfo = summarizeSourceVolume(
        ctx.store,
        projectId,
        loaded.segPayload.targetVolume,
      )
      if (!volInfo.ctPayload) {
        throw new CoreStoreError(
          "UNSUPPORTED_FORMAT",
          "DICOM BINARY SEG export requires a DICOM CT source volume with per-slice SOPInstanceUIDs.",
          { details: { reason: "MISSING_DICOM_SOURCE_REFERENCE" } },
        )
      }
      assertGridOrthogonalForDicomSeg(loaded.segPayload.regularGrid)

      const approvalStatus = computeExportApprovalStatus(
        ctx.store,
        projectId,
        input.segmentation,
      )

      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateExportSegBytes(
        loaded.segPayload.regularGrid,
        selected,
        input.omitEmptyFrames,
      )
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget,
        contextLabel: `export.seg (${input.segmentation.id}@${input.segmentation.revision})`,
        suggestions: [
          "Export fewer segments or keep omitEmptyFrames=true, or increase MS_WORKER_MAX_MEMORY_BYTES.",
        ],
      })

      const exportId = makeExportId("exp-seg", input.exportId)
      const selectedIdSet = new Set(selected.map((s) => s.segmentId))
      const filteredOverlaps = loaded.segPayload.overlapSummary.filter(
        (ov) => selectedIdSet.has(ov.segmentIds[0]) && selectedIdSet.has(ov.segmentIds[1]),
      )

      const sourceSegmentationSummary: ExportSourceSegmentationSummary = {
        ref: input.segmentation,
        name: loaded.revision.name,
        sourceFormat: loaded.segPayload.sourceFormat,
        contentSha256: loaded.revision.contentSha256,
        contentDigestSha256: loaded.segPayload.contentDigestSha256,
        segmentationLogicalDigestSha256:
          loaded.segPayload.segmentationLogicalDigestSha256,
      }

      const ct = volInfo.ctPayload
      const limits: WorkerResourceLimits = {
        maxMemoryBytes: budget.maxWorkerBytes,
        reservedInteractiveBytes: budget.reservedInteractiveBytes,
        cancelSignalPath: resolve(ctx.stagingDir!, ".ms-cancel"),
      }

      const workerResult = await adapter.executeExportSeg(
        {
          schemaVersion: SCHEMA_VERSION,
          exportId,
          targetCt: {
            studyInstanceUid: ct.studyInstanceUid,
            seriesInstanceUid: ct.seriesInstanceUid,
            frameOfReferenceUid: ct.frameOfReferenceUid,
            regularGrid: loaded.segPayload.regularGrid,
            slices: ct.sliceRescale.map((sl) => ({
              zIndex: sl.zIndex,
              sopInstanceUid: sl.sopInstanceUid,
              instanceNumber: sl.instanceNumber,
              imagePositionPatient: sl.imagePositionPatient,
            })),
          },
          omitEmptyFrames: input.omitEmptyFrames,
          ...(input.seriesDescription
            ? { seriesDescription: input.seriesDescription }
            : {}),
          sourceSegmentation: sourceSegmentationSummary,
          sourceVolume: volInfo.summary,
          approvalStatus,
          nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
          provenance: {
            operationId: "export.seg",
            operationVersion: "1.0.0",
            engineVersion: CORE_ENGINE_VERSION,
            parametersHash: ctx.inputHash,
            actorId: ctx.principal.actorId,
            exportedAt: nowFn(),
            sourceProvenance: loaded.revision.provenance,
          },
          segments: buildWorkerSegmentInputs(ctx.store, selected),
          overlapSummary: filteredOverlaps,
          outputDir: ctx.stagingDir!,
          allowedInputRoot: ctx.store.paths.rootDir,
          allowedOutputRoot: ctx.stagingDir!,
          limits,
        },
        {
          onProgress: (p) =>
            ctx.reportProgress({
              percent: p.progress,
              phase: p.phase,
              message: p.message,
            }),
          signal: ctx.signal,
        },
      )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const data = workerResult.result
      return {
        kind: "staged-export",
        exportId: data.exportId,
        format: EXPORT_SEG_FORMAT_ID,
        sourceArtifact: input.segmentation,
        sourceSegmentation: input.segmentation,
        segmentIds: selected.map((s) => s.segmentId),
        manifestFileName: data.manifestFileName,
        approvalStatus,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        manifest: data.manifest as Record<string, unknown>,
        files: data.stagedFiles.map((f) => ({
          fileName: f.fileName,
          role: f.role,
          expectedSha256: f.sha256,
          expectedByteLength: f.byteLength,
          mediaType: f.mediaType,
        })),
        faults: options?.getFaultHooks?.(),
        buildOutput: ({ files, manifestAsset, exportedAt }) => {
          const dicomEntry = files.find((f) => f.role === "dicom-binary-seg")
          if (!dicomEntry) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              "Published DICOM SEG export is missing the dicom-binary-seg asset entry.",
            )
          }
          return ExportSegOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            exportId: data.exportId,
            format: EXPORT_SEG_FORMAT_ID,
            nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
            sourceSegmentation: input.segmentation,
            sourceVolume: loaded.segPayload.targetVolume,
            approvalStatus,
            dicomAsset: dicomEntry.asset,
            manifestAsset,
            files: [...files],
            manifest: data.manifest,
            exportedAt,
          })
        },
      }
    },
  })

  // 3. export.mesh
  registry.register<ExportMeshInput, ExportMeshOutput>({
    id: "export.mesh",
    version: "1.0.0",
    description:
      "Exports a pinned formal 3D surface mesh (meshRole='formal') as a verified VTP file with embedded VTK FieldData metadata plus a spatial, algorithm, simplification-error, approval, and provenance manifest JSON.",
    inputSchema: ExportMeshInputSchema,
    outputSchema: ExportMeshOutputSchema,
    mode: "job",
    effect: "export",
    permissions: [
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: assertMeshExportAuthorized,
    validateBeforeEnqueue: (input, ctx) => {
      const loaded = loadFormalMeshForExport(ctx.store, ctx.projectId, input.mesh)
      assertPrincipalSegmentsAllowed(ctx.principal, [loaded.meshPayload.segmentId])
      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateExportMeshBytes(
        loaded.meshPayload.vertexCount,
        loaded.meshPayload.triangleCount,
      )
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget,
        contextLabel: `export.mesh (${input.mesh.id}@${input.mesh.revision})`,
        suggestions: [
          "Increase MS_WORKER_MAX_MEMORY_BYTES or export a decimated formal mesh.",
        ],
        details: {
          artifactId: input.mesh.id,
          revision: input.mesh.revision,
          vertexCount: loaded.meshPayload.vertexCount,
          triangleCount: loaded.meshPayload.triangleCount,
        },
      })
    },
    async execute(input, ctx): Promise<StagedExportCommitSpec<ExportMeshOutput>> {
      if (!adapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker export adapter is not configured.",
          { retryable: true },
        )
      }
      const projectId = ctx.projectId!
      const loaded = loadFormalMeshForExport(ctx.store, projectId, input.mesh)
      const mp = loaded.meshPayload
      assertPrincipalSegmentsAllowed(ctx.principal, [mp.segmentId])

      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateExportMeshBytes(mp.vertexCount, mp.triangleCount)
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget,
        contextLabel: `export.mesh (${input.mesh.id}@${input.mesh.revision})`,
        suggestions: [
          "Increase MS_WORKER_MAX_MEMORY_BYTES or export a decimated formal mesh.",
        ],
      })

      const approvalStatus = computeExportApprovalStatus(
        ctx.store,
        projectId,
        mp.sourceSegmentation,
      )

      // Locate source segment checkpoint if available so worker can measure exact simplification error when smoothed/decimated
      let srcCheckpointPath: string | null = null
      let srcCheckpointManifest = undefined
      try {
        const srcSegLoaded = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          mp.sourceSegmentation,
        )
        const srcSegment = srcSegLoaded.segPayload.segments.find(
          (s) => s.segmentId === mp.segmentId,
        )
        if (srcSegment) {
          srcCheckpointManifest = srcSegment.checkpointIndex
          if (!srcSegment.checkpointIndex.empty && srcSegment.checkpointAssetId) {
            const ckptInfo = ctx.store.getAssetDiskPath(srcSegment.checkpointAssetId)
            if (ckptInfo && existsSync(ckptInfo.diskPath)) {
              srcCheckpointPath = ckptInfo.diskPath
            }
          }
        }
      } catch {
        // Optional when computing raw reference deviation; falls back cleanly to volume-delta-only
      }

      const exportId = makeExportId("exp-mesh", input.exportId)
      const limits: WorkerResourceLimits = {
        maxMemoryBytes: budget.maxWorkerBytes,
        reservedInteractiveBytes: budget.reservedInteractiveBytes,
        cancelSignalPath: resolve(ctx.stagingDir!, ".ms-cancel"),
      }

      const workerResult = await adapter.executeExportMesh(
        {
          schemaVersion: SCHEMA_VERSION,
          exportId,
          sourceMesh: {
            ref: input.mesh,
            name: loaded.revision.name,
            meshRole: "formal",
            contentSha256: loaded.revision.contentSha256,
            surfaceSha256: mp.surfaceSha256,
            cacheKeySha256: mp.cacheKeySha256,
            vtpPath: loaded.vtpDiskPath,
            expectedVtpSha256: mp.vtpAssetRef!.sha256,
            expectedVertexCount: mp.vertexCount,
            expectedTriangleCount: mp.triangleCount,
            expectedBoundsLPS: mp.boundsLPS!,
            surfaceAreaMm2: mp.surfaceAreaMm2,
            meshEnclosedVolumeMm3: mp.meshEnclosedVolumeMm3,
            sourceMaskVoxelCount: mp.sourceMaskVoxelCount,
            sourceMaskVolumeMm3: mp.sourceMaskVolumeMm3,
            sourceMaskVolumeMl: mp.sourceMaskVolumeMl,
            volumeMeasurementNote: mp.volumeMeasurementNote,
            algorithmId: mp.algorithmId,
            algorithmVersion: mp.algorithmVersion,
            vtkVersion: mp.vtkVersion,
            isovalue: mp.isovalue,
            boundaryPadVoxels: mp.boundaryPadVoxels,
            parameters: mp.parameters,
          },
          sourceSegmentation: {
            ref: mp.sourceSegmentation,
            contentSha256: mp.sourceSegmentationContentSha256,
            logicalDigestSha256: mp.sourceSegmentationLogicalDigestSha256,
            sourceLogicalMaskSha256: mp.sourceLogicalMaskSha256,
            segmentId: mp.segmentId,
            segmentNumber: mp.segmentNumber,
            label: mp.label,
            ...(srcCheckpointManifest
              ? {
                  checkpointPayloadPath: srcCheckpointPath,
                  checkpointManifest: srcCheckpointManifest,
                }
              : {}),
          },
          grid: mp.grid,
          approvalStatus,
          nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
          provenance: {
            operationId: "export.mesh",
            operationVersion: "1.0.0",
            engineVersion: CORE_ENGINE_VERSION,
            parametersHash: ctx.inputHash,
            actorId: ctx.principal.actorId,
            exportedAt: nowFn(),
            sourceProvenance: loaded.revision.provenance,
          },
          outputDir: ctx.stagingDir!,
          allowedInputRoot: ctx.store.paths.rootDir,
          allowedOutputRoot: ctx.stagingDir!,
          limits,
        },
        {
          onProgress: (p) =>
            ctx.reportProgress({
              percent: p.progress,
              phase: p.phase,
              message: p.message,
            }),
          signal: ctx.signal,
        },
      )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const data = workerResult.result
      return {
        kind: "staged-export",
        exportId: data.exportId,
        format: EXPORT_MESH_FORMAT_ID,
        sourceArtifact: input.mesh,
        sourceSegmentation: mp.sourceSegmentation,
        segmentIds: [mp.segmentId],
        manifestFileName: data.manifestFileName,
        approvalStatus,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        manifest: data.manifest as Record<string, unknown>,
        files: data.stagedFiles.map((f) => ({
          fileName: f.fileName,
          role: f.role,
          expectedSha256: f.sha256,
          expectedByteLength: f.byteLength,
          mediaType: f.mediaType,
          ...(f.segmentId ? { segmentId: f.segmentId } : {}),
          ...(f.segmentNumber !== undefined ? { segmentNumber: f.segmentNumber } : {}),
        })),
        faults: options?.getFaultHooks?.(),
        buildOutput: ({ files, manifestAsset, exportedAt }) => {
          const vtpEntry = files.find((f) => f.role === "formal-surface-vtp")
          if (!vtpEntry) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              "Published formal mesh export is missing the formal-surface-vtp asset entry.",
            )
          }
          return ExportMeshOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            exportId: data.exportId,
            format: EXPORT_MESH_FORMAT_ID,
            nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
            sourceMesh: input.mesh,
            sourceSegmentation: mp.sourceSegmentation,
            approvalStatus,
            vtpAsset: vtpEntry.asset,
            manifestAsset,
            files: [...files],
            manifest: data.manifest,
            exportedAt,
          })
        },
      }
    },
  })

  // 4. export.volumeNifti
  registry.register<ExportVolumeNiftiInput, ExportVolumeNiftiOutput>({
    id: "export.volumeNifti",
    version: "1.0.0",
    description:
      "Exports a pinned 3D volume revision (CT, MRI, or NIfTI) as a lossless NIfTI-1/NIfTI-2 file (.nii.gz or .nii) converting canonical LPS voxelToWorld to RAS+ with exact sform/qform, cal_min/cal_max, scl_slope/scl_inter, and verified voxel parity.",
    inputSchema: ExportVolumeNiftiInputSchema,
    outputSchema: ExportVolumeNiftiOutputSchema,
    mode: "job",
    effect: "export",
    permissions: [
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({ workspaceId, projectId, rawInput, resolveStore }) => {
      if (!projectId || !rawInput || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      const raw = rawInput as { volume?: unknown }
      assertRawArtifactRefOwnedByProject(store, projectId, raw.volume, "Volume")
    },
    validateBeforeEnqueue: (input, ctx) => {
      const loaded = loadPinnedVolumeForNiftiExport(
        ctx.store,
        ctx.projectId,
        input.volume,
      )
      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      evaluateHeavyMemoryBudget({
        estimatedBytes: estimateExportVolumeNiftiBytes(loaded.grid),
        budget,
        contextLabel: `export.volumeNifti (${input.volume.id}@${input.volume.revision})`,
        suggestions: [
          "Increase MS_WORKER_MAX_MEMORY_BYTES or export a smaller cropped volume.",
        ],
        details: {
          artifactId: input.volume.id,
          revision: input.volume.revision,
        },
      })
    },
    async execute(input, ctx): Promise<StagedExportCommitSpec<ExportVolumeNiftiOutput>> {
      if (!adapter?.executeExportVolumeNifti) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker volume NIfTI export adapter is not configured.",
          { retryable: true },
        )
      }
      const projectId = ctx.projectId!
      const loaded = loadPinnedVolumeForNiftiExport(
        ctx.store,
        projectId,
        input.volume,
      )
      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      evaluateHeavyMemoryBudget({
        estimatedBytes: estimateExportVolumeNiftiBytes(loaded.grid),
        budget,
        contextLabel: `export.volumeNifti (${input.volume.id}@${input.volume.revision})`,
        suggestions: [
          "Increase MS_WORKER_MAX_MEMORY_BYTES or export a smaller cropped volume.",
        ],
      })

      const approvalStatus = computeExportApprovalStatus(
        ctx.store,
        projectId,
        input.volume,
      )
      const compression =
        input.compression ?? (input.gzip === false ? "none" : "gzip")
      const exportId = makeExportId("exp-vol-nii", input.exportId)
      const limits: WorkerResourceLimits = {
        maxMemoryBytes: budget.maxWorkerBytes,
        reservedInteractiveBytes: budget.reservedInteractiveBytes,
        cancelSignalPath: resolve(ctx.stagingDir!, ".ms-cancel"),
      }

      const workerResult = await adapter.executeExportVolumeNifti(
        {
          schemaVersion: SCHEMA_VERSION,
          exportId,
          volumeBinaryPath: loaded.volumeDiskPath,
          grid: loaded.grid,
          compression,
          niftiVersion: input.niftiVersion,
          ...(loaded.rescaleSlope !== undefined
            ? { rescaleSlope: loaded.rescaleSlope }
            : {}),
          ...(loaded.rescaleIntercept !== undefined
            ? { rescaleIntercept: loaded.rescaleIntercept }
            : {}),
          ...(loaded.sliceRescale !== undefined
            ? { sliceRescale: loaded.sliceRescale }
            : {}),
          calMin: loaded.calMin,
          calMax: loaded.calMax,
          modality: loaded.modality,
          intensityUnit: loaded.intensityUnit,
          sourceVolume: loaded.summary,
          approvalStatus,
          nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
          provenance: {
            operationId: "export.volumeNifti",
            operationVersion: "1.0.0",
            engineVersion: CORE_ENGINE_VERSION,
            parametersHash: ctx.inputHash,
            actorId: ctx.principal.actorId,
            exportedAt: nowFn(),
            sourceProvenance: loaded.revision.provenance,
          },
          outputDir: ctx.stagingDir!,
          allowedInputRoot: ctx.store.paths.rootDir,
          allowedOutputRoot: ctx.stagingDir!,
          limits,
        },
        {
          onProgress: (p) =>
            ctx.reportProgress({
              percent: p.progress,
              phase: p.phase,
              message: p.message,
            }),
          signal: ctx.signal,
        },
      )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const data = workerResult.result
      return {
        kind: "staged-export",
        exportId: data.exportId,
        format: EXPORT_VOLUME_NIFTI_FORMAT_ID,
        sourceArtifact: input.volume,
        sourceSegmentation: null,
        segmentIds: [],
        manifestFileName: data.manifestFileName,
        approvalStatus,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        manifest: data.manifest as Record<string, unknown>,
        files: data.stagedFiles.map((f) => ({
          fileName: f.fileName,
          role: f.role,
          expectedSha256: f.sha256,
          expectedByteLength: f.byteLength,
          mediaType: f.mediaType,
        })),
        faults: options?.getFaultHooks?.(),
        buildOutput: ({ files, manifestAsset, exportedAt }) => {
          const niftiEntry = files.find((f) => f.role === "nifti-volume")
          if (!niftiEntry) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              "Published volume NIfTI export is missing the nifti-volume asset entry.",
            )
          }
          return ExportVolumeNiftiOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            exportId: data.exportId,
            format: EXPORT_VOLUME_NIFTI_FORMAT_ID,
            nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
            sourceVolume: input.volume,
            approvalStatus,
            spatial: data.spatial,
            niftiAsset: niftiEntry.asset,
            manifestAsset,
            files: [...files],
            manifest: data.manifest,
            exportedAt,
          })
        },
      }
    },
  })

  // 5. export.inspect
  registry.register<ExportInspectInput, ExportInspectOutput>({
    id: "export.inspect",
    version: "1.0.0",
    description:
      "Inspects a committed export bundle by exportId, returning its manifest, approval status, provenance, and authorized downloadable AssetRefs.",
    inputSchema: ExportInspectInputSchema,
    outputSchema: ExportInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
    ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      if (!projectId || !rawInput || typeof rawInput !== "object") return
      const exportId = (rawInput as { exportId?: unknown }).exportId
      if (typeof exportId !== "string" || exportId.trim().length === 0) return
      const store = resolveStore(workspaceId)
      let record = null
      try {
        record = store.getExportRecord(exportId.trim())
      } catch {
        return
      }
      if (!record) return
      if (record.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Export bundle "${record.exportId}" does not belong to project "${projectId}".`,
          { details: { projectId, exportId: record.exportId } },
        )
      }
      assertPrincipalSegmentsAllowed(principal, record.segmentIds)
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId!
      const record = ctx.store.getExportRecord(input.exportId)
      if (!record) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Export bundle "${input.exportId}" does not exist.`,
          { details: { exportId: input.exportId } },
        )
      }
      if (record.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Export bundle "${record.exportId}" does not belong to project "${projectId}".`,
          { details: { projectId, exportId: record.exportId } },
        )
      }
      assertPrincipalSegmentsAllowed(ctx.principal, record.segmentIds)
      return ExportInspectOutputSchema.parse(record)
    },
  })

  return registry
}
