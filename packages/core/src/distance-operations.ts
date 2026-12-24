import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type AnnotationCreatePointInput,
  AnnotationCreatePointInputSchema,
  type AnnotationCreatePointOutput,
  AnnotationCreatePointOutputSchema,
  type ApiError,
  type ArtifactKind,
  type ArtifactRef,
  type AuthPrincipal,
  type CommentRoiPolygonConstraint,
  CtVolumePayloadSchema,
  type DistanceDiagnostic,
  type DistanceEndpointRecord,
  type DistanceMeasurementPayload,
  DistanceMeasurementPayloadSchema,
  type DistancePointOperand,
  type DistanceSimplificationSummary,
  type DistanceSourceProvenance,
  type DistanceStaleSource,
  type MeshPayload,
  MeshPayloadSchema,
  NiftiSegmentationPayloadSchema,
  NiftiVolumePayloadSchema,
  POINT_LANDMARK_ANNOTATION_KIND,
  type PointLandmarkAnnotationPayload,
  PointLandmarkAnnotationPayloadSchema,
  type RegularGrid,
  RegularGridSchema,
  type RevisionRecord,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_DISTANCE_MEASUREMENT_KIND,
  SegmentationPayloadSchema,
  type SpatialDistanceInput,
  SpatialDistanceInputSchema,
  type SpatialDistanceOutput,
  SpatialDistanceOutputSchema,
  type SpatialInspectDistanceInput,
  SpatialInspectDistanceInputSchema,
  type SpatialInspectDistanceOutput,
  SpatialInspectDistanceOutputSchema,
  type SurfaceDistanceApproximationMode,
  type Vec3,
  VolumePayloadSchema,
  type WorkerProgressMessage,
  type WorkerResourceLimits,
  type WorkerSpatialDistanceMeshInput,
  type WorkerSpatialDistancePointData,
  type WorkerSpatialDistancePointPayload,
  type WorkerSpatialDistanceSurfaceData,
  type WorkerSpatialDistanceSurfacePayload,
} from "@medical-spatial/contracts"
import { worldLPSToVoxel } from "@medical-spatial/spatial"
import {
  type EffectiveEditGrantScope,
  assertCommentGrantAuthorizedInAuthHook,
  resolveAndEnforceEditGrantScope,
} from "./comment-operations.js"
import { CoreStoreError } from "./errors.js"
import {
  type CoreResourceBudget,
  type OperationRegistry,
  evaluateHeavyMemoryBudget,
  resolveCoreResourceBudget,
} from "./operation-registry.js"
import { assetDiskPath } from "./paths.js"
import { resolveEffectivePrincipalForGrant } from "./run-operations.js"
import type {
  StagedCasFileInput,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"

// --- Worker Adapter Contracts ---

export type SpatialDistancePointWorkerResult =
  | { readonly ok: true; readonly result: WorkerSpatialDistancePointData }
  | { readonly ok: false; readonly error: ApiError }

export type SpatialDistanceSurfaceWorkerResult =
  | { readonly ok: true; readonly result: WorkerSpatialDistanceSurfaceData }
  | { readonly ok: false; readonly error: ApiError }

export interface SpatialDistanceWorkerAdapter {
  executeSpatialDistancePoint(
    request: WorkerSpatialDistancePointPayload,
    options?: { signal?: AbortSignal },
  ): Promise<SpatialDistancePointWorkerResult>
  executeSpatialDistanceSurface(
    request: WorkerSpatialDistanceSurfacePayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialDistanceSurfaceWorkerResult>
}

export interface DistanceOperationsOptions {
  readonly spatialDistanceWorkerAdapter?: SpatialDistanceWorkerAdapter
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
}

// --- Pre-Allocation Heavy Memory Estimator ---

export function estimateSurfaceDistanceBytes(
  vertexCountA: number,
  triangleCountA: number,
  vertexCountB: number,
  triangleCountB: number,
): number {
  const vTotal = Math.max(0, Math.trunc(vertexCountA)) + Math.max(0, Math.trunc(vertexCountB))
  const tTotal = Math.max(0, Math.trunc(triangleCountA)) + Math.max(0, Math.trunc(triangleCountB))
  return Math.max(262_144, vTotal * 64 + tTotal * 192 + 262_144)
}

// --- Auth Helpers (D03 Auth-Before-Idempotency) ---

function assertRawArtifactRefOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawRef: unknown,
  label: string,
): RevisionRecord | null {
  if (rawRef === null || typeof rawRef !== "object") {
    return null
  }
  const refObj = rawRef as { id?: unknown; revision?: unknown }
  if (typeof refObj.id !== "string" || refObj.id.trim().length === 0) {
    return null
  }
  const artifactId = refObj.id.trim()
  let rev: RevisionRecord | null = null
  if (
    typeof refObj.revision === "number" &&
    Number.isInteger(refObj.revision) &&
    refObj.revision >= 1
  ) {
    rev = store.getRevision({ id: artifactId, revision: refObj.revision })
    if (rev && rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${label} ${artifactId}@${refObj.revision} does not belong to project "${projectId}".`,
        {
          details: {
            projectId,
            artifactId,
            revision: refObj.revision,
          },
        },
      )
    }
  }
  const art = store.getArtifact(artifactId)
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${artifactId}" does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId,
        },
      },
    )
  }
  return rev
}

function assertRawArtifactIdOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawArtifactId: unknown,
  label: string,
): void {
  if (typeof rawArtifactId !== "string" || rawArtifactId.trim().length === 0) {
    return
  }
  const artId = rawArtifactId.trim()
  const art = store.getArtifact(artId)
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${artId}" does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: artId,
        },
      },
    )
  }
}

function assertGrantArtifactOverwriteAllowed(
  store: WorkspaceStore,
  projectId: string,
  grantId: string,
  rawArtifactId: unknown,
  label: string,
): void {
  if (typeof rawArtifactId !== "string" || rawArtifactId.trim().length === 0) {
    return
  }
  const artId = rawArtifactId.trim()
  const existing = store.getArtifact(artId)
  if (!existing || existing.projectId !== projectId) return
  const latestRev = store.getRevision({ id: artId, revision: existing.latestRevision })
  const ownerGrantId =
    typeof latestRev?.payload?.commentGrantId === "string"
      ? latestRev.payload.commentGrantId
      : null
  if (ownerGrantId !== grantId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${artId}" was not created under comment grant "${grantId}" and cannot be overwritten or appended to.`,
      {
        details: {
          reason: "GRANT_ARTIFACT_OVERWRITE_FORBIDDEN",
          grantId,
          artifactId: artId,
        },
      },
    )
  }
}

function loadRegularGridForCommentGrant(
  store: WorkspaceStore,
  grantScope: EffectiveEditGrantScope,
): RegularGrid {
  const { grant } = grantScope
  const tryExtractGrid = (rev: RevisionRecord | null): RegularGrid | null => {
    if (!rev) return null
    const seg = SegmentationPayloadSchema.safeParse(rev.payload)
    if (seg.success) return seg.data.regularGrid
    const niftiSeg = NiftiSegmentationPayloadSchema.safeParse(rev.payload)
    if (niftiSeg.success) {
      const parsedGrid = RegularGridSchema.safeParse(niftiSeg.data.regularGrid)
      if (parsedGrid.success) return parsedGrid.data
    }
    const ct = CtVolumePayloadSchema.safeParse(rev.payload)
    if (ct.success) return ct.data.regularGrid
    const niftiVol = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (niftiVol.success) return niftiVol.data.regularGrid
    const vol = VolumePayloadSchema.safeParse(rev.payload)
    if (vol.success) return vol.data.grid
    return null
  }

  if (grant.target) {
    const grid = tryExtractGrid(store.getRevision(grant.target))
    if (grid) return grid
  }
  const comment = store.getComment(grant.commentId)
  if (comment) {
    const grid = tryExtractGrid(store.getRevision(comment.volume))
    if (grid) return grid
  }
  throw new CoreStoreError(
    "CORRUPT_ASSET",
    `Unable to resolve reference RegularGrid for comment grant "${grant.grantId}".`,
    { details: { grantId: grant.grantId, commentId: grant.commentId } },
  )
}

function isPointInsidePolygonInPlane(
  pointLPS: Vec3,
  polygon: CommentRoiPolygonConstraint,
): boolean {
  const n = polygon.normalLPS
  const orig = polygon.planeOriginLPS
  const rel: Vec3 = [
    pointLPS[0] - orig[0],
    pointLPS[1] - orig[1],
    pointLPS[2] - orig[2],
  ]
  const ref: Vec3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
  // Build deterministic orthonormal 2D basis (u, v) in the polygon plane
  const ux = n[1] * ref[2] - n[2] * ref[1]
  const uy = n[2] * ref[0] - n[0] * ref[2]
  const uz = n[0] * ref[1] - n[1] * ref[0]
  const uNorm = Math.hypot(ux, uy, uz)
  if (uNorm <= 1e-12) return false
  const u: Vec3 = [ux / uNorm, uy / uNorm, uz / uNorm]
  const v: Vec3 = [
    n[1] * u[2] - n[2] * u[1],
    n[2] * u[0] - n[0] * u[2],
    n[0] * u[1] - n[1] * u[0],
  ]

  const px = rel[0] * u[0] + rel[1] * u[1] + rel[2] * u[2]
  const py = rel[0] * v[0] + rel[1] * v[1] + rel[2] * v[2]

  const verts = polygon.polygonLPS.map((pt): [number, number] => {
    const dx = pt[0] - orig[0]
    const dy = pt[1] - orig[1]
    const dz = pt[2] - orig[2]
    return [
      dx * u[0] + dy * u[1] + dz * u[2],
      dx * v[0] + dy * v[1] + dz * v[2],
    ]
  })

  const edgeEps = 1e-4
  let inside = false
  for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
    const [xi, yi] = verts[i]!
    const [xj, yj] = verts[j]!
    const ex = xj - xi
    const ey = yj - yi
    const lenSq = ex * ex + ey * ey
    if (lenSq > 0) {
      const t = Math.max(0, Math.min(1, ((px - xi) * ex + (py - yi) * ey) / lenSq))
      if (Math.hypot(px - (xi + t * ex), py - (yi + t * ey)) <= edgeEps) {
        return true
      }
    }
    const intersects =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi) + xi
    if (intersects) inside = !inside
  }
  return inside
}

function assertPointWithinEditGrantRoi(params: {
  readonly store: WorkspaceStore
  readonly grantScope: EffectiveEditGrantScope
  readonly pointLPS: Vec3
  readonly frameId: string
  readonly pointLabel: string
}): void {
  const { store, grantScope, pointLPS, frameId, pointLabel } = params
  const grid = loadRegularGridForCommentGrant(store, grantScope)
  if (frameId !== grid.spatial.frameId) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `${pointLabel} frameId "${frameId}" does not match comment grant frameId "${grid.spatial.frameId}".`,
      {
        details: {
          reason: "FRAME_ID_MISMATCH",
          grantId: grantScope.grant.grantId,
          frameId,
          grantFrameId: grid.spatial.frameId,
        },
      },
    )
  }

  const [x0, x1, y0, y1, z0, z1] = grantScope.effectiveRoiIjk
  const q = worldLPSToVoxel(grid, pointLPS)
  const eps = 1e-4
  const inBox =
    q[0] >= x0 - 0.5 - eps &&
    q[0] <= x1 - 0.5 + eps &&
    q[1] >= y0 - 0.5 - eps &&
    q[1] <= y1 - 0.5 + eps &&
    q[2] >= z0 - 0.5 - eps &&
    q[2] <= z1 - 0.5 + eps

  if (!inBox) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${pointLabel} lies outside the authorized ROI for comment edit grant "${grantScope.grant.grantId}".`,
      {
        details: {
          reason: "POINT_OUT_OF_ROI",
          grantId: grantScope.grant.grantId,
          pointLabel,
          roiIjk: grantScope.effectiveRoiIjk,
          roiBoundsLPS: grantScope.grant.roiBoundsLPS,
        },
      },
    )
  }

  if (grantScope.effectiveRoiPolygon) {
    const poly = grantScope.effectiveRoiPolygon
    const sliceAxis = poly.plane === "axial" ? 2 : poly.plane === "coronal" ? 1 : 0
    const sliceCoord = q[sliceAxis]
    const inSliceRange =
      sliceCoord >= poly.sliceRange[0] - 0.5 - eps &&
      sliceCoord <= poly.sliceRange[1] - 0.5 + eps
    if (!inSliceRange || !isPointInsidePolygonInPlane(pointLPS, poly)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${pointLabel} lies outside the authorized slice polygon ROI for comment edit grant "${grantScope.grant.grantId}".`,
        {
          details: {
            reason: "POINT_OUT_OF_ROI",
            grantId: grantScope.grant.grantId,
            pointLabel,
            roiIjk: grantScope.effectiveRoiIjk,
          },
        },
      )
    }
  }
}

function assertPrincipalSegmentsAllowed(
  principal: AuthPrincipal,
  segmentIds: readonly (string | null | undefined)[],
): void {
  const allowedRaw = (principal as { allowedSegments?: unknown }).allowedSegments
  if (!Array.isArray(allowedRaw)) return
  const allowed = new Set(
    allowedRaw.filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    ),
  )
  for (const rawSegId of segmentIds) {
    if (!rawSegId) continue
    const segId = rawSegId.trim()
    if (!segId) continue
    if (!allowed.has(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to access segment "${segId}".`,
        {
          details: {
            reason: "SEGMENT_NOT_AUTHORIZED",
            segmentId: segId,
          },
          suggestions: [
            "Ensure the principal's allowedSegments scope includes all referenced segments.",
          ],
        },
      )
    }
  }
}

function extractSegmentIdsFromRevision(
  store: WorkspaceStore,
  rev: RevisionRecord | null,
): string[] {
  if (!rev) return []
  const ids: string[] = []
  if (rev.kind === "mesh") {
    const parsed = MeshPayloadSchema.safeParse(rev.payload)
    if (parsed.success) {
      ids.push(parsed.data.segmentId)
    }
  } else if (rev.kind === "annotation") {
    const parsed = PointLandmarkAnnotationPayloadSchema.safeParse(rev.payload)
    if (parsed.success) {
      if (parsed.data.segmentId) {
        ids.push(parsed.data.segmentId)
      }
      if (parsed.data.referenceArtifact) {
        const refRev = store.getRevision(parsed.data.referenceArtifact)
        if (refRev?.kind === "mesh") {
          const meshParsed = MeshPayloadSchema.safeParse(refRev.payload)
          if (meshParsed.success) {
            ids.push(meshParsed.data.segmentId)
          }
        }
      }
    }
  } else if (rev.kind === "measurement") {
    const parsed = DistanceMeasurementPayloadSchema.safeParse(rev.payload)
    if (parsed.success) {
      for (const sp of parsed.data.sourceProvenance) {
        if (sp.segmentId) {
          ids.push(sp.segmentId)
        }
      }
    }
  }
  return ids
}

// --- Resource Loaders & Staleness Diagnostics ---

function extractReferenceFrameFromRevision(rev: RevisionRecord): {
  readonly frameId: string
  readonly dicomFrameOfReferenceUID: string | null
  readonly segmentId: string | null
} {
  if (rev.kind === "mesh") {
    const parsed = MeshPayloadSchema.safeParse(rev.payload)
    if (!parsed.success) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Mesh ${rev.id}@${rev.revision} payload failed schema validation.`,
        { details: { artifactId: rev.id, revision: rev.revision } },
      )
    }
    return {
      frameId: parsed.data.frameId,
      dicomFrameOfReferenceUID:
        parsed.data.grid.spatial.dicomFrameOfReferenceUID ?? null,
      segmentId: parsed.data.segmentId,
    }
  }
  if (rev.kind === "segmentation") {
    const parsed = SegmentationPayloadSchema.safeParse(rev.payload)
    if (!parsed.success) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Segmentation ${rev.id}@${rev.revision} payload failed schema validation.`,
        { details: { artifactId: rev.id, revision: rev.revision } },
      )
    }
    return {
      frameId: parsed.data.regularGrid.spatial.frameId,
      dicomFrameOfReferenceUID:
        parsed.data.regularGrid.spatial.dicomFrameOfReferenceUID ?? null,
      segmentId: null,
    }
  }
  if (rev.kind === "volume") {
    const ct = CtVolumePayloadSchema.safeParse(rev.payload)
    if (ct.success) {
      return {
        frameId: ct.data.regularGrid.spatial.frameId,
        dicomFrameOfReferenceUID:
          ct.data.regularGrid.spatial.dicomFrameOfReferenceUID ?? null,
        segmentId: null,
      }
    }
    const nifti = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (nifti.success) {
      return {
        frameId: nifti.data.regularGrid.spatial.frameId,
        dicomFrameOfReferenceUID:
          nifti.data.regularGrid.spatial.dicomFrameOfReferenceUID ?? null,
        segmentId: null,
      }
    }
    const vol = VolumePayloadSchema.safeParse(rev.payload)
    if (vol.success) {
      return {
        frameId: vol.data.grid.spatial.frameId,
        dicomFrameOfReferenceUID:
          vol.data.grid.spatial.dicomFrameOfReferenceUID ?? null,
        segmentId: null,
      }
    }
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${rev.id}@${rev.revision} payload failed schema validation.`,
      { details: { artifactId: rev.id, revision: rev.revision } },
    )
  }
  if (rev.spatial && rev.spatial.kind === "patient") {
    return {
      frameId: rev.spatial.frameId,
      dicomFrameOfReferenceUID: rev.spatial.dicomFrameOfReferenceUID ?? null,
      segmentId: null,
    }
  }
  throw new CoreStoreError(
    "SPATIAL_MISMATCH",
    `Reference artifact ${rev.id}@${rev.revision} (kind "${rev.kind}") does not define a patient LPS spatial reference frame.`,
    {
      details: {
        reason: "UNREGISTERED_REFERENCE_FRAME",
        artifactId: rev.id,
        revision: rev.revision,
        kind: rev.kind,
      },
    },
  )
}

interface LoadedLandmark {
  readonly ref: ArtifactRef
  readonly revision: RevisionRecord
  readonly payload: PointLandmarkAnnotationPayload
}

function loadPinnedPointLandmark(
  store: WorkspaceStore,
  projectId: string,
  ref: ArtifactRef,
  roleLabel: string,
): LoadedLandmark {
  const rev = store.getRevision(ref)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `${roleLabel} annotation revision ${ref.id}@${ref.revision} does not exist.`,
      { details: { artifactId: ref.id, revision: ref.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${roleLabel} annotation ${ref.id}@${ref.revision} does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: ref.id, revision: ref.revision } },
    )
  }
  if (rev.kind !== "annotation") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `${roleLabel} artifact ${ref.id}@${ref.revision} has kind "${rev.kind}", expected "annotation".`,
      {
        details: {
          artifactId: ref.id,
          revision: ref.revision,
          actualKind: rev.kind,
        },
      },
    )
  }
  const parsed = PointLandmarkAnnotationPayloadSchema.safeParse(rev.payload)
  if (!parsed.success) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `${roleLabel} annotation ${ref.id}@${ref.revision} is not a valid "${POINT_LANDMARK_ANNOTATION_KIND}" landmark.`,
      {
        details: {
          reason: "INVALID_POINT_LANDMARK",
          artifactId: ref.id,
          revision: ref.revision,
        },
      },
    )
  }
  return { ref, revision: rev, payload: parsed.data }
}

interface LoadedMeshForDistance {
  readonly ref: ArtifactRef
  readonly revision: RevisionRecord
  readonly payload: MeshPayload
  readonly vtpDiskPath: string | null
  readonly binaryDiskPath: string | null
  readonly pinnedAssetIds: string[]
}

function loadPinnedMeshForDistance(
  store: WorkspaceStore,
  projectId: string,
  ref: ArtifactRef,
  roleLabel: "meshA" | "meshB",
): LoadedMeshForDistance {
  const rev = store.getRevision(ref)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `${roleLabel} revision ${ref.id}@${ref.revision} does not exist.`,
      { details: { artifactId: ref.id, revision: ref.revision, meshSide: roleLabel } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${roleLabel} ${ref.id}@${ref.revision} does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: ref.id, revision: ref.revision } },
    )
  }
  if (rev.kind !== "mesh") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `${roleLabel} artifact ${ref.id}@${ref.revision} has kind "${rev.kind}", expected "mesh".`,
      {
        details: {
          artifactId: ref.id,
          revision: ref.revision,
          actualKind: rev.kind,
        },
      },
    )
  }
  const parsed = MeshPayloadSchema.safeParse(rev.payload)
  if (!parsed.success) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `${roleLabel} ${ref.id}@${ref.revision} payload failed mesh schema validation.`,
      { details: { artifactId: ref.id, revision: ref.revision } },
    )
  }
  const payload = parsed.data

  if (
    payload.isEmpty ||
    payload.vertexCount <= 0 ||
    payload.triangleCount <= 0
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `${roleLabel} (${ref.id}@${ref.revision}) is an empty surface mesh (vertexCount=${payload.vertexCount}, triangleCount=${payload.triangleCount}); minimum surface distance is undefined for an empty object.`,
      {
        details: {
          reason: "EMPTY_SURFACE_MESH",
          meshSide: roleLabel,
          artifactId: ref.id,
          revision: ref.revision,
          vertexCount: payload.vertexCount,
          triangleCount: payload.triangleCount,
        },
        suggestions: [
          "Verify the source segmentation object is non-empty and reconstruct a valid surface mesh before measuring distance.",
        ],
      },
    )
  }

  if (payload.degenerateTriangleCount > 0) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `${roleLabel} (${ref.id}@${ref.revision}) declares ${payload.degenerateTriangleCount} degenerate triangle(s); clean or re-reconstruct the surface before measuring distance.`,
      {
        details: {
          reason: "DEGENERATE_MESH_TRIANGLES",
          meshSide: roleLabel,
          artifactId: ref.id,
          revision: ref.revision,
          degenerateTriangleCount: payload.degenerateTriangleCount,
        },
        suggestions: [
          "Re-reconstruct the surface via spatial.reconstruct to filter degenerate triangles.",
        ],
      },
    )
  }

  const pinnedAssetIds: string[] = []
  let vtpDiskPath: string | null = null
  if (payload.vtpAssetRef) {
    const candidate = assetDiskPath(store.paths.rootDir, payload.vtpAssetRef.sha256)
    if (existsSync(candidate)) {
      vtpDiskPath = candidate
      pinnedAssetIds.push(payload.vtpAssetRef.assetId)
    }
  }
  let binaryDiskPath: string | null = null
  if (payload.binaryGeometryAssetRef) {
    const candidate = assetDiskPath(
      store.paths.rootDir,
      payload.binaryGeometryAssetRef.sha256,
    )
    if (existsSync(candidate)) {
      binaryDiskPath = candidate
      pinnedAssetIds.push(payload.binaryGeometryAssetRef.assetId)
    }
  }
  if (!vtpDiskPath && !binaryDiskPath) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `${roleLabel} (${ref.id}@${ref.revision}) is missing both VTP and binary geometry assets in immutable storage.`,
      {
        details: {
          reason: "MISSING_MESH_GEOMETRY_ASSET",
          meshSide: roleLabel,
          artifactId: ref.id,
          revision: ref.revision,
        },
      },
    )
  }

  return {
    ref,
    revision: rev,
    payload,
    vtpDiskPath,
    binaryDiskPath,
    pinnedAssetIds,
  }
}

function collectStaleSourcesForProvenance(
  store: WorkspaceStore,
  sourceProvenance: readonly DistanceSourceProvenance[],
): DistanceStaleSource[] {
  const stale: DistanceStaleSource[] = []
  const seen = new Set<string>()

  const checkOne = (
    role: string,
    ref: ArtifactRef,
    kind: ArtifactKind,
    upstreamOf: ArtifactRef | null,
  ) => {
    const dedupKey = `${role}:${ref.id}@${ref.revision}:${upstreamOf ? `${upstreamOf.id}@${upstreamOf.revision}` : ""}`
    if (seen.has(dedupKey)) return
    seen.add(dedupKey)
    const latest = Math.max(ref.revision, store.getArtifactLatestRevision(ref.id))
    if (latest > ref.revision) {
      stale.push({
        role,
        artifact: ref,
        kind,
        latestRevision: latest,
        upstreamOf,
        message: upstreamOf
          ? `Upstream ${kind} ${ref.id}@${ref.revision} (used by ${upstreamOf.id}@${upstreamOf.revision}) is superseded by revision ${latest}.`
          : `Source ${kind} ${ref.id}@${ref.revision} is superseded by revision ${latest}.`,
      })
    }
  }

  for (const sp of sourceProvenance) {
    if (sp.kind === "mesh" && sp.artifact) {
      checkOne(`mesh${sp.role}`, sp.artifact, "mesh", null)
      if (sp.sourceSegmentation) {
        checkOne(
          `mesh${sp.role}.sourceSegmentation`,
          sp.sourceSegmentation,
          "segmentation",
          sp.artifact,
        )
      }
    } else if (sp.kind === "annotation" && sp.artifact) {
      checkOne(`point${sp.role}`, sp.artifact, "annotation", null)
      if (sp.referenceArtifact) {
        const refArt = store.getArtifact(sp.referenceArtifact.id)
        const refKind: ArtifactKind = refArt?.kind ?? "volume"
        checkOne(
          `point${sp.role}.referenceArtifact`,
          sp.referenceArtifact,
          refKind,
          sp.artifact,
        )
      }
    }
  }

  return stale
}

function buildDistanceDiagnostics(params: {
  readonly staleSources: readonly DistanceStaleSource[]
  readonly isApproximation: boolean
  readonly maxErrorBoundMm: number
  readonly approximationSemantics: string
  readonly simplificationParameters: DistanceSimplificationSummary | null
}): DistanceDiagnostic[] {
  const diagnostics: DistanceDiagnostic[] = []

  for (const s of params.staleSources) {
    diagnostics.push({
      severity: "warning",
      code: "STALE_SOURCE_REVISION",
      message: s.message,
      details: {
        role: s.role,
        artifactId: s.artifact.id,
        pinnedRevision: s.artifact.revision,
        latestRevision: s.latestRevision,
        ...(s.upstreamOf ? { upstreamOf: s.upstreamOf } : {}),
      },
    })
  }

  if (params.isApproximation) {
    diagnostics.push({
      severity: "warning",
      code: "APPROXIMATE_DISTANCE_MODE",
      message: `Result uses declared approximate semantics (${params.approximationSemantics}) with guaranteed error bound <= ${params.maxErrorBoundMm.toFixed(6)} mm.`,
      details: {
        approximationSemantics: params.approximationSemantics,
        maxErrorBoundMm: params.maxErrorBoundMm,
      },
    })
  }

  if (params.simplificationParameters) {
    for (const side of ["meshA", "meshB"] as const) {
      const m = params.simplificationParameters[side]
      if (
        m.parameters.smoothingIterations > 0 ||
        m.parameters.decimationTargetReduction > 0 ||
        m.meshRole === "preview"
      ) {
        diagnostics.push({
          severity: "info",
          code: "SOURCE_MESH_SMOOTHED_OR_DECIMATED",
          message: `${side} (${m.mesh.id}@${m.mesh.revision}, role=${m.meshRole}) was reconstructed with smoothingIterations=${m.parameters.smoothingIterations}, decimationTargetReduction=${m.parameters.decimationTargetReduction}.`,
          details: {
            meshSide: side,
            mesh: m.mesh,
            meshRole: m.meshRole,
            smoothingIterations: m.parameters.smoothingIterations,
            decimationTargetReduction: m.parameters.decimationTargetReduction,
          },
        })
      }
    }
  }

  return diagnostics
}

interface ResolvedPointEndpoint {
  readonly role: "A" | "B"
  readonly pointLPS: Vec3
  readonly frameId: string
  readonly label: string
  readonly provenance: DistanceSourceProvenance
  readonly sourceRef: ArtifactRef | null
  readonly segmentId: string | null
}

function resolvePointOperand(
  store: WorkspaceStore,
  projectId: string,
  principal: AuthPrincipal,
  operand: DistancePointOperand,
  role: "A" | "B",
): ResolvedPointEndpoint {
  if (operand.kind === "landmark") {
    const loaded = loadPinnedPointLandmark(
      store,
      projectId,
      operand.annotation,
      `point${role}`,
    )
    const segIds = extractSegmentIdsFromRevision(store, loaded.revision)
    assertPrincipalSegmentsAllowed(principal, segIds)
    const p = loaded.payload
    return {
      role,
      pointLPS: p.pointLPS,
      frameId: p.frameId,
      label: p.label,
      sourceRef: loaded.ref,
      segmentId: p.segmentId,
      provenance: {
        role,
        kind: "annotation",
        artifact: loaded.ref,
        contentSha256: loaded.revision.contentSha256,
        frameId: p.frameId,
        label: p.label,
        segmentId: p.segmentId,
        sourceSegmentation: null,
        sourceLogicalMaskSha256: null,
        surfaceSha256: null,
        referenceArtifact: p.referenceArtifact,
        localPoint: p.localPoint,
        localCoordinateSystem: p.localCoordinateSystem,
        appliedTransforms: p.appliedTransforms,
      },
    }
  }

  const frameId = operand.frameId.trim()
  if (!frameId) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `point${role} is missing a registered spatial frameId.`,
      { details: { reason: "UNREGISTERED_REFERENCE_FRAME", endpoint: `point${role}` } },
    )
  }
  const label = operand.label ?? `Point ${role}`
  return {
    role,
    pointLPS: operand.pointLPS,
    frameId,
    label,
    sourceRef: null,
    segmentId: null,
    provenance: {
      role,
      kind: "inline",
      artifact: null,
      contentSha256: null,
      frameId,
      label,
      segmentId: null,
      sourceSegmentation: null,
      sourceLogicalMaskSha256: null,
      surfaceSha256: null,
      referenceArtifact: null,
      localPoint: null,
      localCoordinateSystem: null,
      appliedTransforms: null,
    },
  }
}

function buildMeshProvenance(
  loaded: LoadedMeshForDistance,
  role: "A" | "B",
): DistanceSourceProvenance {
  const p = loaded.payload
  return {
    role,
    kind: "mesh",
    artifact: loaded.ref,
    contentSha256: loaded.revision.contentSha256,
    frameId: p.frameId,
    label: p.label,
    segmentId: p.segmentId,
    sourceSegmentation: p.sourceSegmentation,
    sourceLogicalMaskSha256: p.sourceLogicalMaskSha256,
    surfaceSha256: p.surfaceSha256,
    referenceArtifact: null,
    localPoint: null,
    localCoordinateSystem: null,
    appliedTransforms: null,
  }
}

function assertNotStaleIfRejected(
  staleSources: readonly DistanceStaleSource[],
  rejectStaleSources: boolean,
): void {
  if (!rejectStaleSources || staleSources.length === 0) return
  throw new CoreStoreError(
    "REVISION_CONFLICT",
    `Cannot compute spatial.distance because ${staleSources.length} pinned source(s) are superseded by newer revisions (${staleSources.map((s) => `${s.artifact.id}@${s.artifact.revision} -> @${s.latestRevision}`).join(", ")}).`,
    {
      details: {
        reason: "STALE_SOURCE_REVISION",
        staleSources,
      },
      suggestions: [
        "Re-reconstruct surfaces or update landmarks from the latest source revision.",
        "Or pass rejectStaleSources=false to reproduce a historical measurement on the pinned revisions with explicit isHistorical diagnostics.",
      ],
    },
  )
}

// --- Operation Registration ---

export function registerBuiltinDistanceOperations(
  registry: OperationRegistry,
  options?: DistanceOperationsOptions,
): OperationRegistry {
  // 1. annotation.createPoint (sync, idempotent, atomic immutable point landmark)
  registry.register<AnnotationCreatePointInput, AnnotationCreatePointOutput>({
    id: "annotation.createPoint",
    version: "1.0.0",
    description:
      "Saves a named patient-LPS 3D point landmark annotation artifact anchored to an explicit spatial frameId (and optional pinned referenceArtifact / Slicer local transform provenance) for reproducible distance measurement and client re-location.",
    inputSchema: AnnotationCreatePointInputSchema,
    outputSchema: AnnotationCreatePointOutputSchema,
    mode: "sync",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.annotationArtifactId,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        referenceArtifact?: unknown
        annotationArtifactId?: unknown
        segmentId?: unknown
      }
      const refRev = assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.referenceArtifact,
        "Reference artifact",
      )
      assertRawArtifactIdOwnedByProject(
        store,
        projectId,
        body.annotationArtifactId,
        "Annotation artifact",
      )
      const segIds: string[] = [
        ...(typeof body.segmentId === "string" && body.segmentId.trim().length > 0
          ? [body.segmentId.trim()]
          : []),
        ...extractSegmentIdsFromRevision(store, refRev),
      ]
      const grant = assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "annotation.createPoint",
        operationKind: "write",
        targetSegmentIds: segIds.length > 0 ? segIds : undefined,
      })
      if (grant) {
        assertGrantArtifactOverwriteAllowed(
          store,
          projectId,
          grant.grantId,
          body.annotationArtifactId,
          "Annotation artifact",
        )
      }
      assertPrincipalSegmentsAllowed(principal, segIds)
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId
      if (!projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "annotation.createPoint requires a projectId.",
          { details: { field: "projectId" } },
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "annotation.createPoint requires an idempotencyKey.",
          { details: { field: "idempotencyKey" } },
        )
      }

      let resolvedFrameId = input.frameId?.trim() ?? ""
      let resolvedDicomUid = input.dicomFrameOfReferenceUID?.trim() ?? null
      let resolvedRefKind: ArtifactKind | null = null
      let resolvedRefSha: string | null = null
      let resolvedSegmentId: string | null = input.segmentId ?? null
      let isHistorical = false
      let latestReferenceRevision: number | null = null
      const sources: ArtifactRef[] = []

      if (input.referenceArtifact) {
        const refRev = ctx.store.getRevision(input.referenceArtifact)
        if (!refRev) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Reference artifact revision ${input.referenceArtifact.id}@${input.referenceArtifact.revision} does not exist.`,
            {
              details: {
                artifactId: input.referenceArtifact.id,
                revision: input.referenceArtifact.revision,
              },
            },
          )
        }
        if (refRev.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Reference artifact ${input.referenceArtifact.id}@${input.referenceArtifact.revision} does not belong to project "${projectId}".`,
            {
              details: {
                projectId,
                artifactId: input.referenceArtifact.id,
                revision: input.referenceArtifact.revision,
              },
            },
          )
        }
        const extracted = extractReferenceFrameFromRevision(refRev)
        if (resolvedFrameId && resolvedFrameId !== extracted.frameId) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Declared frameId "${resolvedFrameId}" does not match referenceArtifact frameId "${extracted.frameId}".`,
            {
              details: {
                reason: "FRAME_ID_MISMATCH",
                declaredFrameId: resolvedFrameId,
                referenceFrameId: extracted.frameId,
                referenceArtifact: input.referenceArtifact,
              },
            },
          )
        }
        resolvedFrameId = extracted.frameId
        resolvedDicomUid = resolvedDicomUid ?? extracted.dicomFrameOfReferenceUID
        resolvedRefKind = refRev.kind
        resolvedRefSha = refRev.contentSha256
        if (!resolvedSegmentId && extracted.segmentId) {
          resolvedSegmentId = extracted.segmentId
        }
        assertPrincipalSegmentsAllowed(ctx.principal, [resolvedSegmentId])
        latestReferenceRevision = Math.max(
          input.referenceArtifact.revision,
          ctx.store.getArtifactLatestRevision(input.referenceArtifact.id),
        )
        isHistorical = latestReferenceRevision > input.referenceArtifact.revision
        sources.push(input.referenceArtifact)
      }

      if (!resolvedFrameId) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          "annotation.createPoint requires a registered patient LPS frameId.",
          { details: { reason: "UNREGISTERED_REFERENCE_FRAME" } },
        )
      }

      const grantScope = resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "annotation.createPoint",
        targetSegmentIds: resolvedSegmentId ? [resolvedSegmentId] : undefined,
      })
      if (grantScope) {
        assertGrantArtifactOverwriteAllowed(
          ctx.store,
          projectId,
          grantScope.grant.grantId,
          input.annotationArtifactId,
          "Annotation artifact",
        )
        assertPointWithinEditGrantRoi({
          store: ctx.store,
          grantScope,
          pointLPS: input.pointLPS,
          frameId: resolvedFrameId,
          pointLabel: "pointLPS",
        })
      }

      const createdAt = new Date().toISOString()
      const payload: PointLandmarkAnnotationPayload =
        PointLandmarkAnnotationPayloadSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          kind: "annotation",
          annotationKind: POINT_LANDMARK_ANNOTATION_KIND,
          label: input.label,
          description: input.description ?? null,
          pointLPS: input.pointLPS,
          frameId: resolvedFrameId,
          dicomFrameOfReferenceUID: resolvedDicomUid,
          coordinateSystem: "LPS",
          unit: "mm",
          referenceArtifact: input.referenceArtifact ?? null,
          referenceArtifactKind: resolvedRefKind,
          referenceArtifactContentSha256: resolvedRefSha,
          segmentId: resolvedSegmentId,
          localPoint: input.localPoint ?? null,
          localCoordinateSystem: input.localCoordinateSystem ?? null,
          appliedTransforms: input.appliedTransforms ?? null,
          ...(grantScope ? { commentGrantId: grantScope.grant.grantId } : {}),
          createdAt,
        })

      const bytes = new TextEncoder().encode(JSON.stringify(payload))
      const committed = ctx.store.putArtifact(
        {
          projectId,
          artifactId: input.annotationArtifactId,
          kind: "annotation",
          name: input.name ?? input.label,
          actorId: ctx.principal.actorId,
          idempotencyKey: ctx.idempotencyKey,
          operationName: "annotation.createPoint",
          operationVersion: "1.0.0",
          bytes,
          mediaType: "application/json",
          assetRole: "annotation-landmark",
          sources,
          spatial: {
            kind: "patient",
            frameId: resolvedFrameId,
            ...(resolvedDicomUid
              ? { dicomFrameOfReferenceUID: resolvedDicomUid }
              : {}),
            coordinateSystem: "LPS",
            unit: "mm",
          },
          payload: payload as unknown as Record<string, unknown>,
          inputHashOverride: ctx.inputHash,
          buildResult: ({ artifactRef, asset, contentSha256 }) =>
            AnnotationCreatePointOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              annotation: artifactRef,
              annotationAsset: asset,
              contentSha256,
              annotationKind: POINT_LANDMARK_ANNOTATION_KIND,
              label: payload.label,
              description: payload.description,
              pointLPS: payload.pointLPS,
              frameId: payload.frameId,
              dicomFrameOfReferenceUID: payload.dicomFrameOfReferenceUID,
              coordinateSystem: "LPS",
              unit: "mm",
              referenceArtifact: payload.referenceArtifact,
              referenceArtifactKind: payload.referenceArtifactKind,
              referenceArtifactContentSha256:
                payload.referenceArtifactContentSha256,
              segmentId: payload.segmentId,
              isHistorical,
              latestReferenceRevision,
              localPoint: payload.localPoint,
              localCoordinateSystem: payload.localCoordinateSystem,
              appliedTransforms: payload.appliedTransforms,
              createdAt: payload.createdAt,
            }) as unknown as Record<string, unknown>,
        },
        options?.getFaultHooks?.(),
      )

      const output = AnnotationCreatePointOutputSchema.parse(
        committed.receipt.result,
      )
      return {
        kind: "sync-with-receipt",
        output,
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  // 2. spatial.distance (job: point-to-point on interactive pool OR surface-to-surface on background pool)
  registry.register<SpatialDistanceInput, SpatialDistanceOutput>({
    id: "spatial.distance",
    version: "1.0.0",
    description:
      "Computes deterministic patient-LPS millimeter distance and exact reproducible endpoints for either Euclidean point-to-point landmarks/coordinates (interactive pool) or continuous triangle-to-triangle minimum surface distance between two fixed triangle meshes (background pool), publishing an immutable measurement artifact with full source provenance, algorithm version, error bounds, and staleness diagnostics.",
    inputSchema: SpatialDistanceInputSchema,
    outputSchema: SpatialDistanceOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.measurementArtifactId,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        pointA?: { kind?: unknown; annotation?: unknown }
        pointB?: { kind?: unknown; annotation?: unknown }
        meshA?: unknown
        meshB?: unknown
        measurementArtifactId?: unknown
      }

      assertRawArtifactIdOwnedByProject(
        store,
        projectId,
        body.measurementArtifactId,
        "Measurement artifact",
      )

      const checkedRevs: (RevisionRecord | null)[] = []
      if (body.pointA && typeof body.pointA === "object" && body.pointA.kind === "landmark") {
        checkedRevs.push(
          assertRawArtifactRefOwnedByProject(
            store,
            projectId,
            body.pointA.annotation,
            "pointA annotation",
          ),
        )
      }
      if (body.pointB && typeof body.pointB === "object" && body.pointB.kind === "landmark") {
        checkedRevs.push(
          assertRawArtifactRefOwnedByProject(
            store,
            projectId,
            body.pointB.annotation,
            "pointB annotation",
          ),
        )
      }
      if (body.meshA !== undefined) {
        checkedRevs.push(
          assertRawArtifactRefOwnedByProject(store, projectId, body.meshA, "meshA"),
        )
      }
      if (body.meshB !== undefined) {
        checkedRevs.push(
          assertRawArtifactRefOwnedByProject(store, projectId, body.meshB, "meshB"),
        )
      }

      const segIds: string[] = []
      for (const rev of checkedRevs) {
        segIds.push(...extractSegmentIdsFromRevision(store, rev))
      }
      const grant = assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "spatial.distance",
        operationKind: "write",
        targetSegmentIds: segIds.length > 0 ? segIds : undefined,
      })
      if (grant) {
        assertGrantArtifactOverwriteAllowed(
          store,
          projectId,
          grant.grantId,
          body.measurementArtifactId,
          "Measurement artifact",
        )
      }
      assertPrincipalSegmentsAllowed(principal, segIds)
    },
    validateBeforeEnqueue: (input, ctx) => {
      if (input.definition === "point-to-point") {
        const ptA = resolvePointOperand(
          ctx.store,
          ctx.projectId,
          ctx.principal,
          input.pointA!,
          "A",
        )
        const ptB = resolvePointOperand(
          ctx.store,
          ctx.projectId,
          ctx.principal,
          input.pointB!,
          "B",
        )
        const segIds = [ptA.segmentId, ptB.segmentId].filter(
          (s): s is string => typeof s === "string" && s.length > 0,
        )
        const grantScope = resolveAndEnforceEditGrantScope({
          store: ctx.store,
          principal: ctx.principal,
          projectId: ctx.projectId,
          operationId: "spatial.distance",
          targetSegmentIds: segIds.length > 0 ? segIds : undefined,
        })
        if (grantScope) {
          assertGrantArtifactOverwriteAllowed(
            ctx.store,
            ctx.projectId,
            grantScope.grant.grantId,
            input.measurementArtifactId,
            "Measurement artifact",
          )
          assertPointWithinEditGrantRoi({
            store: ctx.store,
            grantScope,
            pointLPS: ptA.pointLPS,
            frameId: ptA.frameId,
            pointLabel: "pointA",
          })
          assertPointWithinEditGrantRoi({
            store: ctx.store,
            grantScope,
            pointLPS: ptB.pointLPS,
            frameId: ptB.frameId,
            pointLabel: "pointB",
          })
        }
        if (ptA.frameId !== ptB.frameId) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Point endpoints belong to different spatial reference frames ("${ptA.frameId}" vs "${ptB.frameId}").`,
            {
              details: {
                reason: "FRAME_ID_MISMATCH",
                frameIdA: ptA.frameId,
                frameIdB: ptB.frameId,
              },
              suggestions: [
                "Ensure both points share the same registered patient LPS frameId, or transform coordinates via spatial.transformPoint first.",
              ],
            },
          )
        }
        const staleSources = collectStaleSourcesForProvenance(ctx.store, [
          ptA.provenance,
          ptB.provenance,
        ])
        assertNotStaleIfRejected(staleSources, input.rejectStaleSources)
        return
      }

      // surface-to-surface pre-enqueue validation
      const mA = loadPinnedMeshForDistance(ctx.store, ctx.projectId, input.meshA!, "meshA")
      const mB = loadPinnedMeshForDistance(ctx.store, ctx.projectId, input.meshB!, "meshB")
      assertPrincipalSegmentsAllowed(ctx.principal, [
        mA.payload.segmentId,
        mB.payload.segmentId,
      ])
      const surfGrantScope = resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId: ctx.projectId,
        operationId: "spatial.distance",
        targetSegmentIds: [mA.payload.segmentId, mB.payload.segmentId],
      })
      if (surfGrantScope) {
        assertGrantArtifactOverwriteAllowed(
          ctx.store,
          ctx.projectId,
          surfGrantScope.grant.grantId,
          input.measurementArtifactId,
          "Measurement artifact",
        )
      }
      if (!mA.payload.frameId.trim() || !mB.payload.frameId.trim()) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          "Surface mesh is missing a registered patient LPS frameId.",
          { details: { reason: "UNREGISTERED_REFERENCE_FRAME" } },
        )
      }
      if (mA.payload.frameId !== mB.payload.frameId) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          `Surface meshes belong to different spatial reference frames ("${mA.payload.frameId}" vs "${mB.payload.frameId}").`,
          {
            details: {
              reason: "FRAME_ID_MISMATCH",
              frameIdA: mA.payload.frameId,
              frameIdB: mB.payload.frameId,
              meshA: mA.ref,
              meshB: mB.ref,
            },
            suggestions: [
              "Both fixed meshes must share the same registered patient LPS frameId before computing surface distance.",
            ],
          },
        )
      }

      const provA = buildMeshProvenance(mA, "A")
      const provB = buildMeshProvenance(mB, "B")
      const staleSources = collectStaleSourcesForProvenance(ctx.store, [provA, provB])
      assertNotStaleIfRejected(staleSources, input.rejectStaleSources)

      // Pre-allocation Core-side memory budget enforcement BEFORE enqueueing background job!
      const resolvedBudget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateSurfaceDistanceBytes(
        mA.payload.vertexCount,
        mA.payload.triangleCount,
        mB.payload.vertexCount,
        mB.payload.triangleCount,
      )
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget: resolvedBudget,
        contextLabel: `spatial.distance (${mA.ref.id}@${mA.ref.revision} vs ${mB.ref.id}@${mB.ref.revision})`,
        details: {
          meshA: mA.ref,
          meshB: mB.ref,
          meshAVertices: mA.payload.vertexCount,
          meshATriangles: mA.payload.triangleCount,
          meshBVertices: mB.payload.vertexCount,
          meshBTriangles: mB.payload.triangleCount,
        },
        suggestions: [
          "Reconstruct surfaces with decimationTargetReduction > 0 or meshRole='preview' to lower triangle count.",
          "Increase worker memory budget (maxWorkerBytes) if workstation RAM permits.",
        ],
      })
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId
      const jobId = ctx.jobId
      if (!projectId || !jobId || !ctx.stagingDir) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "spatial.distance job context is missing projectId, jobId, or stagingDir.",
        )
      }
      if (!options?.spatialDistanceWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker adapter is not configured for spatial.distance.",
          { retryable: true },
        )
      }

      if (input.definition === "point-to-point") {
        const ptA = resolvePointOperand(
          ctx.store,
          projectId,
          ctx.principal,
          input.pointA!,
          "A",
        )
        const ptB = resolvePointOperand(
          ctx.store,
          projectId,
          ctx.principal,
          input.pointB!,
          "B",
        )
        const ptSegIds = [ptA.segmentId, ptB.segmentId].filter(
          (s): s is string => typeof s === "string" && s.length > 0,
        )
        const ptGrantScope = resolveAndEnforceEditGrantScope({
          store: ctx.store,
          principal: ctx.principal,
          projectId,
          operationId: "spatial.distance",
          targetSegmentIds: ptSegIds.length > 0 ? ptSegIds : undefined,
        })
        if (ptGrantScope) {
          assertGrantArtifactOverwriteAllowed(
            ctx.store,
            projectId,
            ptGrantScope.grant.grantId,
            input.measurementArtifactId,
            "Measurement artifact",
          )
          assertPointWithinEditGrantRoi({
            store: ctx.store,
            grantScope: ptGrantScope,
            pointLPS: ptA.pointLPS,
            frameId: ptA.frameId,
            pointLabel: "pointA",
          })
          assertPointWithinEditGrantRoi({
            store: ctx.store,
            grantScope: ptGrantScope,
            pointLPS: ptB.pointLPS,
            frameId: ptB.frameId,
            pointLabel: "pointB",
          })
        }
        if (ptA.frameId !== ptB.frameId) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Point endpoints belong to different spatial reference frames ("${ptA.frameId}" vs "${ptB.frameId}").`,
            {
              details: {
                reason: "FRAME_ID_MISMATCH",
                frameIdA: ptA.frameId,
                frameIdB: ptB.frameId,
              },
            },
          )
        }

        const sourceProvenance = [ptA.provenance, ptB.provenance]
        const staleSources = collectStaleSourcesForProvenance(
          ctx.store,
          sourceProvenance,
        )
        assertNotStaleIfRejected(staleSources, input.rejectStaleSources)

        ctx.reportProgress({
          percent: 25,
          phase: "computing",
          message: "Computing exact LPS Euclidean point-to-point distance on interactive worker.",
        })

        const workerRes =
          await options.spatialDistanceWorkerAdapter.executeSpatialDistancePoint(
            {
              schemaVersion: SCHEMA_VERSION,
              pointA: ptA.pointLPS,
              pointB: ptB.pointLPS,
              frameIdA: ptA.frameId,
              frameIdB: ptB.frameId,
              labelA: ptA.label,
              labelB: ptB.label,
              outputDir: ctx.stagingDir,
              allowedOutputRoot: ctx.stagingDir,
            },
            { signal: ctx.signal },
          )

        if (!workerRes.ok) {
          throw new CoreStoreError(
            workerRes.error.code,
            workerRes.error.message,
            {
              retryable: workerRes.error.retryable,
              details: workerRes.error.details,
              suggestions: workerRes.error.suggestions,
            },
          )
        }
        const computed = workerRes.result
        const diagnostics = buildDistanceDiagnostics({
          staleSources,
          isApproximation: false,
          maxErrorBoundMm: computed.maxErrorBoundMm,
          approximationSemantics: computed.approximationSemantics,
          simplificationParameters: null,
        })

        const endpointA: DistanceEndpointRecord = {
          role: "A",
          pointLPS: computed.pointA,
          feature: "point",
          label: ptA.label,
          frameId: computed.frameId,
          sourceArtifact: ptA.sourceRef,
          sourceKind: ptA.provenance.kind,
          triangleIndex: null,
          barycentricCoords: null,
          segmentId: ptA.segmentId,
        }
        const endpointB: DistanceEndpointRecord = {
          role: "B",
          pointLPS: computed.pointB,
          feature: "point",
          label: ptB.label,
          frameId: computed.frameId,
          sourceArtifact: ptB.sourceRef,
          sourceKind: ptB.provenance.kind,
          triangleIndex: null,
          barycentricCoords: null,
          segmentId: ptB.segmentId,
        }

        const sources: ArtifactRef[] = []
        if (ptA.sourceRef) sources.push(ptA.sourceRef)
        if (
          ptB.sourceRef &&
          (!ptA.sourceRef ||
            ptB.sourceRef.id !== ptA.sourceRef.id ||
            ptB.sourceRef.revision !== ptA.sourceRef.revision)
        ) {
          sources.push(ptB.sourceRef)
        }

        const payload: DistanceMeasurementPayload =
          DistanceMeasurementPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "measurement",
            measurementKind: SPATIAL_DISTANCE_MEASUREMENT_KIND,
            definition: "point-to-point",
            definitionDescription: computed.definitionDescription,
            unit: "mm",
            coordinateSystem: "LPS",
            frameId: computed.frameId,
            distanceMm: computed.distanceMm,
            pointA: computed.pointA,
            pointB: computed.pointB,
            midpointLPS: computed.midpointLPS,
            deltaLPS: computed.deltaLPS,
            isCoincident: computed.isCoincident,
            surfacesIntersect: null,
            endpointA,
            endpointB,
            algorithmId: computed.algorithmId,
            algorithmVersion: computed.algorithmVersion,
            engineVersion: computed.engineVersion,
            vtkVersion: null,
            approximationMode: null,
            isApproximation: false,
            approximationSemantics: computed.approximationSemantics,
            precisionMm: computed.precisionMm,
            toleranceMm: computed.toleranceMm,
            maxErrorBoundMm: computed.maxErrorBoundMm,
            distanceLowerBoundMm: computed.distanceLowerBoundMm,
            distanceUpperBoundMm: computed.distanceUpperBoundMm,
            errorModelDescription: computed.errorModelDescription,
            simplificationParameters: null,
            sourceProvenance,
            sources,
            isHistoricalAtComputation: staleSources.length > 0,
            staleSourcesAtComputation: staleSources,
            diagnosticsAtComputation: diagnostics,
            resultDigestSha256: computed.resultDigestSha256,
            jobId,
            ...(ptGrantScope ? { commentGrantId: ptGrantScope.grant.grantId } : {}),
            computedAt: computed.computedAt,
          })

        const stagedFiles: StagedCasFileInput[] = [
          {
            key: "distance-report",
            sourcePath: resolve(ctx.stagingDir, computed.stagedResultFileName),
            expectedSha256: computed.stagedResultSha256,
            expectedByteLength: computed.stagedResultByteLength,
            mediaType: "application/json",
            role: "measurement-report",
            moveSource: true,
          },
        ]

        return {
          kind: "staged-artifacts",
          files: stagedFiles,
          primaryArtifactKey: "measurement",
          faults: options?.getFaultHooks?.(),
          artifacts: [
            {
              key: "measurement",
              artifactId: input.measurementArtifactId,
              kind: "measurement",
              name:
                input.name ??
                `Point distance: ${ptA.label} <-> ${ptB.label}`,
              spatial: {
                kind: "patient",
                frameId: computed.frameId,
                coordinateSystem: "LPS",
                unit: "mm",
              },
              externalSources: sources,
              assetKeys: ["distance-report"],
              buildPayload: () => payload as unknown as Record<string, unknown>,
            },
          ],
          buildOutput: ({ refsByKey, revisionsByKey, assetsByKey }) => {
            const measRef = refsByKey.measurement
            const measRev = revisionsByKey.measurement
            const measAsset = assetsByKey["distance-report"]
            return SpatialDistanceOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              measurement: measRef,
              measurementAsset: measAsset,
              contentSha256: measRev.contentSha256,
              definition: payload.definition,
              definitionDescription: payload.definitionDescription,
              unit: payload.unit,
              coordinateSystem: payload.coordinateSystem,
              frameId: payload.frameId,
              distanceMm: payload.distanceMm,
              pointA: payload.pointA,
              pointB: payload.pointB,
              midpointLPS: payload.midpointLPS,
              deltaLPS: payload.deltaLPS,
              isCoincident: payload.isCoincident,
              surfacesIntersect: payload.surfacesIntersect,
              endpointA: payload.endpointA,
              endpointB: payload.endpointB,
              algorithmId: payload.algorithmId,
              algorithmVersion: payload.algorithmVersion,
              engineVersion: payload.engineVersion,
              vtkVersion: payload.vtkVersion,
              approximationMode: payload.approximationMode,
              isApproximation: payload.isApproximation,
              approximationSemantics: payload.approximationSemantics,
              precisionMm: payload.precisionMm,
              toleranceMm: payload.toleranceMm,
              maxErrorBoundMm: payload.maxErrorBoundMm,
              distanceLowerBoundMm: payload.distanceLowerBoundMm,
              distanceUpperBoundMm: payload.distanceUpperBoundMm,
              errorModelDescription: payload.errorModelDescription,
              simplificationParameters: payload.simplificationParameters,
              sourceProvenance: payload.sourceProvenance,
              sources: payload.sources,
              isHistorical: staleSources.length > 0,
              staleSources,
              diagnostics,
              resultDigestSha256: payload.resultDigestSha256,
              jobId,
              computedAt: payload.computedAt,
            })
          },
        }
      }

      // --- surface-to-surface execution (background heavy pool) ---
      const approxMode: SurfaceDistanceApproximationMode =
        input.approximationMode ?? "exact-continuous-triangle"
      const mA = loadPinnedMeshForDistance(ctx.store, projectId, input.meshA!, "meshA")
      const mB = loadPinnedMeshForDistance(ctx.store, projectId, input.meshB!, "meshB")
      assertPrincipalSegmentsAllowed(ctx.principal, [
        mA.payload.segmentId,
        mB.payload.segmentId,
      ])
      const surfGrantScope = resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "spatial.distance",
        targetSegmentIds: [mA.payload.segmentId, mB.payload.segmentId],
      })
      if (surfGrantScope) {
        assertGrantArtifactOverwriteAllowed(
          ctx.store,
          projectId,
          surfGrantScope.grant.grantId,
          input.measurementArtifactId,
          "Measurement artifact",
        )
      }

      if (mA.payload.frameId !== mB.payload.frameId) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          `Surface meshes belong to different spatial reference frames ("${mA.payload.frameId}" vs "${mB.payload.frameId}").`,
          {
            details: {
              reason: "FRAME_ID_MISMATCH",
              frameIdA: mA.payload.frameId,
              frameIdB: mB.payload.frameId,
              meshA: mA.ref,
              meshB: mB.ref,
            },
          },
        )
      }

      const sourceProvenance = [
        buildMeshProvenance(mA, "A"),
        buildMeshProvenance(mB, "B"),
      ]
      const staleSources = collectStaleSourcesForProvenance(
        ctx.store,
        sourceProvenance,
      )
      assertNotStaleIfRejected(staleSources, input.rejectStaleSources)

      const resolvedBudget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateSurfaceDistanceBytes(
        mA.payload.vertexCount,
        mA.payload.triangleCount,
        mB.payload.vertexCount,
        mB.payload.triangleCount,
      )
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget: resolvedBudget,
        contextLabel: `spatial.distance (${mA.ref.id}@${mA.ref.revision} vs ${mB.ref.id}@${mB.ref.revision})`,
        details: {
          meshA: mA.ref,
          meshB: mB.ref,
          meshAVertices: mA.payload.vertexCount,
          meshATriangles: mA.payload.triangleCount,
          meshBVertices: mB.payload.vertexCount,
          meshBTriangles: mB.payload.triangleCount,
        },
        suggestions: [
          "Reconstruct surfaces with decimationTargetReduction > 0 or meshRole='preview' to lower triangle count.",
          "Increase worker memory budget (maxWorkerBytes) if workstation RAM permits.",
        ],
      })

      const pinnedIds = Array.from(
        new Set([...mA.pinnedAssetIds, ...mB.pinnedAssetIds]),
      )
      if (pinnedIds.length > 0) {
        ctx.store.pinJobAssets(jobId, pinnedIds)
      }

      const meshInputA: WorkerSpatialDistanceMeshInput = {
        mesh: mA.ref,
        label: mA.payload.label,
        frameId: mA.payload.frameId,
        meshRole: mA.payload.meshRole,
        segmentId: mA.payload.segmentId,
        expectedVertexCount: mA.payload.vertexCount,
        expectedTriangleCount: mA.payload.triangleCount,
        vtpPath: mA.vtpDiskPath,
        binaryGeometryPath: mA.binaryDiskPath,
      }
      const meshInputB: WorkerSpatialDistanceMeshInput = {
        mesh: mB.ref,
        label: mB.payload.label,
        frameId: mB.payload.frameId,
        meshRole: mB.payload.meshRole,
        segmentId: mB.payload.segmentId,
        expectedVertexCount: mB.payload.vertexCount,
        expectedTriangleCount: mB.payload.triangleCount,
        vtpPath: mB.vtpDiskPath,
        binaryGeometryPath: mB.binaryDiskPath,
      }

      const limits: WorkerResourceLimits = {
        maxMemoryBytes: resolvedBudget.maxWorkerBytes,
        reservedInteractiveBytes: resolvedBudget.reservedInteractiveBytes,
      }

      const workerRes =
        await options.spatialDistanceWorkerAdapter.executeSpatialDistanceSurface(
          {
            schemaVersion: SCHEMA_VERSION,
            meshA: meshInputA,
            meshB: meshInputB,
            approximationMode: approxMode,
            outputDir: ctx.stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: ctx.stagingDir,
            limits,
          },
          {
            signal: ctx.signal,
            onProgress: (msg) => {
              ctx.reportProgress({
                percent: msg.progress,
                phase: msg.phase,
                ...(msg.message ? { message: msg.message } : {}),
              })
            },
          },
        )

      if (!workerRes.ok) {
        throw new CoreStoreError(
          workerRes.error.code,
          workerRes.error.message,
          {
            retryable: workerRes.error.retryable,
            details: workerRes.error.details,
            suggestions: workerRes.error.suggestions,
          },
        )
      }
      const computed = workerRes.result

      const simplificationParameters: DistanceSimplificationSummary = {
        distancePreDecimationApplied: false,
        meshA: {
          mesh: mA.ref,
          meshRole: mA.payload.meshRole,
          algorithmId: mA.payload.algorithmId,
          algorithmVersion: mA.payload.algorithmVersion,
          parameters: mA.payload.parameters,
          vertexCount: computed.meshAVertexCount,
          triangleCount: computed.meshATriangleCount,
          geometrySourceFormat: computed.meshAGeometrySourceFormat,
          vertexPrecisionBits: computed.meshAVertexPrecisionBits,
          maxEdgeLengthMm: computed.meshAMaxEdgeLengthMm,
        },
        meshB: {
          mesh: mB.ref,
          meshRole: mB.payload.meshRole,
          algorithmId: mB.payload.algorithmId,
          algorithmVersion: mB.payload.algorithmVersion,
          parameters: mB.payload.parameters,
          vertexCount: computed.meshBVertexCount,
          triangleCount: computed.meshBTriangleCount,
          geometrySourceFormat: computed.meshBGeometrySourceFormat,
          vertexPrecisionBits: computed.meshBVertexPrecisionBits,
          maxEdgeLengthMm: computed.meshBMaxEdgeLengthMm,
        },
      }

      const diagnostics = buildDistanceDiagnostics({
        staleSources,
        isApproximation: computed.isApproximation,
        maxErrorBoundMm: computed.maxErrorBoundMm,
        approximationSemantics: computed.approximationSemantics,
        simplificationParameters,
      })

      const endpointA: DistanceEndpointRecord = {
        role: "A",
        pointLPS: computed.pointA,
        feature: computed.featureA,
        label: mA.payload.label,
        frameId: computed.frameId,
        sourceArtifact: mA.ref,
        sourceKind: "mesh",
        triangleIndex: computed.triangleIndexA,
        barycentricCoords: computed.barycentricA,
        segmentId: mA.payload.segmentId,
      }
      const endpointB: DistanceEndpointRecord = {
        role: "B",
        pointLPS: computed.pointB,
        feature: computed.featureB,
        label: mB.payload.label,
        frameId: computed.frameId,
        sourceArtifact: mB.ref,
        sourceKind: "mesh",
        triangleIndex: computed.triangleIndexB,
        barycentricCoords: computed.barycentricB,
        segmentId: mB.payload.segmentId,
      }

      const sources: ArtifactRef[] = [mA.ref]
      if (mB.ref.id !== mA.ref.id || mB.ref.revision !== mA.ref.revision) {
        sources.push(mB.ref)
      }

      const payload: DistanceMeasurementPayload =
        DistanceMeasurementPayloadSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          kind: "measurement",
          measurementKind: SPATIAL_DISTANCE_MEASUREMENT_KIND,
          definition: "surface-to-surface",
          definitionDescription: computed.definitionDescription,
          unit: "mm",
          coordinateSystem: "LPS",
          frameId: computed.frameId,
          distanceMm: computed.distanceMm,
          pointA: computed.pointA,
          pointB: computed.pointB,
          midpointLPS: computed.midpointLPS,
          deltaLPS: computed.deltaLPS,
          isCoincident: computed.isCoincident,
          surfacesIntersect: computed.surfacesIntersect,
          endpointA,
          endpointB,
          algorithmId: computed.algorithmId,
          algorithmVersion: computed.algorithmVersion,
          engineVersion: computed.engineVersion,
          vtkVersion: computed.vtkVersion,
          approximationMode: computed.approximationMode,
          isApproximation: computed.isApproximation,
          approximationSemantics: computed.approximationSemantics,
          precisionMm: computed.precisionMm,
          toleranceMm: computed.toleranceMm,
          maxErrorBoundMm: computed.maxErrorBoundMm,
          distanceLowerBoundMm: computed.distanceLowerBoundMm,
          distanceUpperBoundMm: computed.distanceUpperBoundMm,
          errorModelDescription: computed.errorModelDescription,
          simplificationParameters,
          sourceProvenance,
          sources,
          isHistoricalAtComputation: staleSources.length > 0,
          staleSourcesAtComputation: staleSources,
          diagnosticsAtComputation: diagnostics,
          resultDigestSha256: computed.resultDigestSha256,
          jobId,
          ...(surfGrantScope ? { commentGrantId: surfGrantScope.grant.grantId } : {}),
          computedAt: computed.computedAt,
        })

      const stagedFiles: StagedCasFileInput[] = [
        {
          key: "distance-report",
          sourcePath: resolve(ctx.stagingDir, computed.stagedResultFileName),
          expectedSha256: computed.stagedResultSha256,
          expectedByteLength: computed.stagedResultByteLength,
          mediaType: "application/json",
          role: "measurement-report",
          moveSource: true,
        },
      ]

      return {
        kind: "staged-artifacts",
        files: stagedFiles,
        primaryArtifactKey: "measurement",
        faults: options?.getFaultHooks?.(),
        artifacts: [
          {
            key: "measurement",
            artifactId: input.measurementArtifactId,
            kind: "measurement",
            name:
              input.name ??
              `Surface distance: ${mA.payload.label} <-> ${mB.payload.label}`,
            spatial: {
              kind: "patient",
              frameId: computed.frameId,
              coordinateSystem: "LPS",
              unit: "mm",
            },
            externalSources: sources,
            assetKeys: ["distance-report"],
            buildPayload: () => payload as unknown as Record<string, unknown>,
          },
        ],
        buildOutput: ({ refsByKey, revisionsByKey, assetsByKey }) => {
          const measRef = refsByKey.measurement
          const measRev = revisionsByKey.measurement
          const measAsset = assetsByKey["distance-report"]
          return SpatialDistanceOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            measurement: measRef,
            measurementAsset: measAsset,
            contentSha256: measRev.contentSha256,
            definition: payload.definition,
            definitionDescription: payload.definitionDescription,
            unit: payload.unit,
            coordinateSystem: payload.coordinateSystem,
            frameId: payload.frameId,
            distanceMm: payload.distanceMm,
            pointA: payload.pointA,
            pointB: payload.pointB,
            midpointLPS: payload.midpointLPS,
            deltaLPS: payload.deltaLPS,
            isCoincident: payload.isCoincident,
            surfacesIntersect: payload.surfacesIntersect,
            endpointA: payload.endpointA,
            endpointB: payload.endpointB,
            algorithmId: payload.algorithmId,
            algorithmVersion: payload.algorithmVersion,
            engineVersion: payload.engineVersion,
            vtkVersion: payload.vtkVersion,
            approximationMode: payload.approximationMode,
            isApproximation: payload.isApproximation,
            approximationSemantics: payload.approximationSemantics,
            precisionMm: payload.precisionMm,
            toleranceMm: payload.toleranceMm,
            maxErrorBoundMm: payload.maxErrorBoundMm,
            distanceLowerBoundMm: payload.distanceLowerBoundMm,
            distanceUpperBoundMm: payload.distanceUpperBoundMm,
            errorModelDescription: payload.errorModelDescription,
            simplificationParameters: payload.simplificationParameters,
            sourceProvenance: payload.sourceProvenance,
            sources: payload.sources,
            isHistorical: staleSources.length > 0,
            staleSources,
            diagnostics,
            resultDigestSha256: payload.resultDigestSha256,
            jobId,
            computedAt: payload.computedAt,
          })
        },
      }
    },
  })

  // 3. spatial.inspectDistance (sync read, live staleness + reproducible measurement inspection)
  registry.register<SpatialInspectDistanceInput, SpatialInspectDistanceOutput>({
    id: "spatial.inspectDistance",
    version: "1.0.0",
    description:
      "Inspects a pinned spatial.distance measurement artifact revision, returning its immutable distance value, LPS endpoints, algorithm version, error model, source provenance, and live isHistorical/staleSources diagnostics.",
    inputSchema: SpatialInspectDistanceInputSchema,
    outputSchema: SpatialInspectDistanceOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as { measurement?: unknown }
      const rev = assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.measurement,
        "Measurement",
      )
      const grant = assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "spatial.inspectDistance",
        operationKind: "observe",
      })
      const effectivePrincipal = resolveEffectivePrincipalForGrant({
        principal,
        grant,
        actionVerb: "inspect distance measurement",
      })
      assertPrincipalSegmentsAllowed(
        effectivePrincipal,
        extractSegmentIdsFromRevision(store, rev),
      )
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId
      if (!projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "spatial.inspectDistance requires a projectId.",
          { details: { field: "projectId" } },
        )
      }

      const rev = ctx.store.getRevision(input.measurement)
      if (!rev) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Measurement revision ${input.measurement.id}@${input.measurement.revision} does not exist.`,
          {
            details: {
              artifactId: input.measurement.id,
              revision: input.measurement.revision,
            },
          },
        )
      }
      if (rev.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Measurement ${input.measurement.id}@${input.measurement.revision} does not belong to project "${projectId}".`,
          {
            details: {
              projectId,
              artifactId: input.measurement.id,
              revision: input.measurement.revision,
            },
          },
        )
      }
      if (rev.kind !== "measurement") {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Artifact ${input.measurement.id}@${input.measurement.revision} has kind "${rev.kind}", expected "measurement".`,
          {
            details: {
              artifactId: input.measurement.id,
              revision: input.measurement.revision,
              actualKind: rev.kind,
            },
          },
        )
      }

      const parsed = DistanceMeasurementPayloadSchema.safeParse(rev.payload)
      if (!parsed.success) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Measurement ${input.measurement.id}@${input.measurement.revision} is not a "${SPATIAL_DISTANCE_MEASUREMENT_KIND}" measurement.`,
          {
            details: {
              reason: "INVALID_DISTANCE_MEASUREMENT",
              artifactId: input.measurement.id,
              revision: input.measurement.revision,
            },
          },
        )
      }
      const payload = parsed.data
      const inspectGrant = assertCommentGrantAuthorizedInAuthHook({
        principal: ctx.principal,
        workspaceId: ctx.workspaceId,
        projectId,
        resolveStore: () => ctx.store,
        operationId: "spatial.inspectDistance",
        operationKind: "observe",
      })
      const effectiveInspectPrincipal = resolveEffectivePrincipalForGrant({
        principal: ctx.principal,
        grant: inspectGrant,
        actionVerb: "inspect distance measurement",
      })
      assertPrincipalSegmentsAllowed(
        effectiveInspectPrincipal,
        payload.sourceProvenance.map((sp) => sp.segmentId),
      )

      const measAsset =
        rev.assetBindings.find((b) => b.role === "measurement-report")?.asset ??
        rev.assets[0]
      if (!measAsset) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Measurement ${input.measurement.id}@${input.measurement.revision} has no attached report asset.`,
          {
            details: {
              artifactId: input.measurement.id,
              revision: input.measurement.revision,
            },
          },
        )
      }

      const liveStaleSources = collectStaleSourcesForProvenance(
        ctx.store,
        payload.sourceProvenance,
      )
      const liveDiagnostics = buildDistanceDiagnostics({
        staleSources: liveStaleSources,
        isApproximation: payload.isApproximation,
        maxErrorBoundMm: payload.maxErrorBoundMm,
        approximationSemantics: payload.approximationSemantics,
        simplificationParameters: payload.simplificationParameters,
      })

      return SpatialInspectDistanceOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        measurement: input.measurement,
        measurementAsset: measAsset,
        contentSha256: rev.contentSha256,
        name: rev.name,
        definition: payload.definition,
        definitionDescription: payload.definitionDescription,
        unit: payload.unit,
        coordinateSystem: payload.coordinateSystem,
        frameId: payload.frameId,
        distanceMm: payload.distanceMm,
        pointA: payload.pointA,
        pointB: payload.pointB,
        midpointLPS: payload.midpointLPS,
        deltaLPS: payload.deltaLPS,
        isCoincident: payload.isCoincident,
        surfacesIntersect: payload.surfacesIntersect,
        endpointA: payload.endpointA,
        endpointB: payload.endpointB,
        algorithmId: payload.algorithmId,
        algorithmVersion: payload.algorithmVersion,
        engineVersion: payload.engineVersion,
        vtkVersion: payload.vtkVersion,
        approximationMode: payload.approximationMode,
        isApproximation: payload.isApproximation,
        approximationSemantics: payload.approximationSemantics,
        precisionMm: payload.precisionMm,
        toleranceMm: payload.toleranceMm,
        maxErrorBoundMm: payload.maxErrorBoundMm,
        distanceLowerBoundMm: payload.distanceLowerBoundMm,
        distanceUpperBoundMm: payload.distanceUpperBoundMm,
        errorModelDescription: payload.errorModelDescription,
        simplificationParameters: payload.simplificationParameters,
        sourceProvenance: payload.sourceProvenance,
        sources: payload.sources,
        isHistorical: liveStaleSources.length > 0,
        staleSources: liveStaleSources,
        diagnostics: liveDiagnostics,
        isHistoricalAtComputation: payload.isHistoricalAtComputation,
        staleSourcesAtComputation: payload.staleSourcesAtComputation,
        resultDigestSha256: payload.resultDigestSha256,
        jobId: payload.jobId,
        computedAt: payload.computedAt,
      })
    },
  })

  return registry
}
