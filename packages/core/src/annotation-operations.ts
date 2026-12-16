import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import {
  type AnnotationPlane,
  type ApiError,
  type ApplyStrokeOutput,
  ApplyStrokeOutputSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  type AssetRef,
  type DraftCreateInput,
  DraftCreateInputSchema,
  type DraftCreateOutput,
  DraftCreateOutputSchema,
  type DraftInspectInput,
  DraftInspectInputSchema,
  type DraftInspectOutput,
  DraftInspectOutputSchema,
  type DraftListInput,
  DraftListInputSchema,
  type DraftListOutput,
  DraftListOutputSchema,
  type EditStrokeInput,
  EditStrokeInputSchema,
  MAX_STROKE_RADIUS_MM,
  type RegularGrid,
  type RoiPolygonConstraint,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  type SegmentationOverlapEntry,
  type SegmentationPatchRecord,
  SegmentationPatchRecordSchema,
  SegmentationPayloadSchema,
  type SegmentationSegmentRecord,
  SegmentationSegmentRecordSchema,
  type StrokeObservationMapping,
  type Vec3,
  type WorkerAnnotationApplyStrokeData,
  type WorkerAnnotationOtherSegmentInput,
  type WorkerAnnotationTargetSegmentInput,
  checkObservationWriteEligibility,
} from "@medical-spatial/contracts"
import { sha256CanonicalJson } from "./canonical.js"
import {
  assertCommentGrantAuthorizedInAuthHook,
  resolveAndEnforceEditGrantScope,
} from "./comment-operations.js"
import { CoreStoreError } from "./errors.js"
import { buildAndPersistAutoPostWriteVerification } from "./obs-bundle-operations.js"
import type { OperationRegistry } from "./operation-registry.js"
import { stagingDirPath } from "./paths.js"
import { loadPinnedSegmentationForProject } from "./seg-operations.js"
import type { StagedCasFileInput, WorkspaceStore } from "./store.js"

const GRID_MATRIX_TOLERANCE = 1e-5
const OBSERVATION_SLICE_TOLERANCE_VOXELS = 1e-3
const PIXEL_LPS_PARITY_TOLERANCE_MM = 1e-2

export interface AnnotationApplyStrokeWorkerRequest {
  readonly regularGrid: RegularGrid
  readonly targetSegment: WorkerAnnotationTargetSegmentInput
  readonly otherSegments: readonly WorkerAnnotationOtherSegmentInput[]
  readonly existingOverlapSummary: readonly SegmentationOverlapEntry[]
  readonly stroke: {
    readonly commandId: string
    readonly operation: "paint" | "erase"
    readonly plane: AnnotationPlane
    readonly sliceIndex: number
    readonly pointsLPS: readonly Vec3[]
    readonly radiusMm: number
    readonly roiIjk?: [number, number, number, number, number, number]
    readonly roiPolygon?: RoiPolygonConstraint
    readonly clientPatchSuperseded: boolean
  }
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
}

export type AnnotationApplyStrokeWorkerResult =
  | { readonly ok: true; readonly result: WorkerAnnotationApplyStrokeData }
  | { readonly ok: false; readonly error: ApiError }

export interface AnnotationWorkerAdapter {
  executeAnnotationApplyStroke(
    request: AnnotationApplyStrokeWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<AnnotationApplyStrokeWorkerResult>
}

import type {
  DraftHistoryStateSummary,
  DraftRecord,
} from "@medical-spatial/contracts"
import type { DraftRevisionCommittedHookEvent } from "./history-operations.js"

export interface AnnotationOperationsOptions {
  readonly annotationWorkerAdapter?: AnnotationWorkerAdapter
  readonly onDraftRevisionCommitted?: (
    event: DraftRevisionCommittedHookEvent,
  ) => Promise<void>
  readonly inspectDraftHistoryState?: (
    store: WorkspaceStore,
    projectId: string,
    draft: DraftRecord,
  ) => DraftHistoryStateSummary
}

function planeToAxis(plane: AnnotationPlane): 0 | 1 | 2 {
  if (plane === "axial") return 2
  if (plane === "coronal") return 1
  return 0
}

function invertAffine3x3(m: readonly number[]): {
  inv: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  tx: number
  ty: number
  tz: number
} {
  const a00 = m[0],
    a01 = m[1],
    a02 = m[2],
    tx = m[3]
  const a10 = m[4],
    a11 = m[5],
    a12 = m[6],
    ty = m[7]
  const a20 = m[8],
    a21 = m[9],
    a22 = m[10],
    tz = m[11]

  const c00 = a11 * a22 - a12 * a21
  const c01 = -(a10 * a22 - a12 * a20)
  const c02 = a10 * a21 - a11 * a20
  const c10 = -(a01 * a22 - a02 * a21)
  const c11 = a00 * a22 - a02 * a20
  const c12 = -(a00 * a21 - a01 * a20)
  const c20 = a01 * a12 - a02 * a11
  const c21 = -(a00 * a12 - a02 * a10)
  const c22 = a00 * a11 - a01 * a10

  const det = a00 * c00 + a01 * c01 + a02 * c02
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      "Target segmentation RegularGrid affine matrix is singular.",
      { details: { reason: "SINGULAR_AFFINE" } },
    )
  }
  const invDet = 1 / det
  return {
    inv: [
      c00 * invDet,
      c10 * invDet,
      c20 * invDet,
      c01 * invDet,
      c11 * invDet,
      c21 * invDet,
      c02 * invDet,
      c12 * invDet,
      c22 * invDet,
    ],
    tx,
    ty,
    tz,
  }
}

function worldPointToVoxel(
  affineInv: ReturnType<typeof invertAffine3x3>,
  p: readonly [number, number, number],
): [number, number, number] {
  const dx = p[0] - affineInv.tx
  const dy = p[1] - affineInv.ty
  const dz = p[2] - affineInv.tz
  const inv = affineInv.inv
  return [
    inv[0] * dx + inv[1] * dy + inv[2] * dz,
    inv[3] * dx + inv[4] * dy + inv[5] * dz,
    inv[6] * dx + inv[7] * dy + inv[8] * dz,
  ]
}

function worldVecToVoxel(
  affineInv: ReturnType<typeof invertAffine3x3>,
  v: readonly [number, number, number],
): [number, number, number] {
  const inv = affineInv.inv
  return [
    inv[0] * v[0] + inv[1] * v[1] + inv[2] * v[2],
    inv[3] * v[0] + inv[4] * v[1] + inv[5] * v[2],
    inv[6] * v[0] + inv[7] * v[1] + inv[8] * v[2],
  ]
}

function assertExpectedGridMatches(
  actual: RegularGrid,
  input: EditStrokeInput,
): void {
  if (
    input.expectedFrameId !== undefined &&
    input.expectedFrameId !== actual.spatial.frameId
  ) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Expected frameId "${input.expectedFrameId}" does not match target segmentation frameId "${actual.spatial.frameId}".`,
      {
        details: {
          reason: "FRAME_ID_MISMATCH",
          expectedFrameId: input.expectedFrameId,
          actualFrameId: actual.spatial.frameId,
        },
      },
    )
  }

  if (input.expectedGridDigestSha256 !== undefined) {
    const actualDigest = sha256CanonicalJson(actual)
    if (actualDigest !== input.expectedGridDigestSha256) {
      throw new CoreStoreError(
        "SPATIAL_MISMATCH",
        "Expected RegularGrid digest does not match target segmentation grid.",
        {
          details: {
            reason: "GRID_DIGEST_MISMATCH",
            expectedGridDigestSha256: input.expectedGridDigestSha256,
            actualGridDigestSha256: actualDigest,
          },
        },
      )
    }
  }

  if (input.expectedGrid !== undefined) {
    const exp = input.expectedGrid
    if (exp.spatial.frameId !== actual.spatial.frameId) {
      throw new CoreStoreError(
        "SPATIAL_MISMATCH",
        `Expected grid frameId "${exp.spatial.frameId}" does not match target segmentation frameId "${actual.spatial.frameId}".`,
        {
          details: {
            reason: "EXPECTED_GRID_FRAME_MISMATCH",
            expectedFrameId: exp.spatial.frameId,
            actualFrameId: actual.spatial.frameId,
          },
        },
      )
    }
    if (
      exp.dimensionsXYZ[0] !== actual.dimensionsXYZ[0] ||
      exp.dimensionsXYZ[1] !== actual.dimensionsXYZ[1] ||
      exp.dimensionsXYZ[2] !== actual.dimensionsXYZ[2]
    ) {
      throw new CoreStoreError(
        "SPATIAL_MISMATCH",
        `Expected grid dimensions [${exp.dimensionsXYZ.join(", ")}] do not match target segmentation [${actual.dimensionsXYZ.join(", ")}].`,
        {
          details: {
            reason: "EXPECTED_GRID_DIMENSIONS_MISMATCH",
            expectedDimensionsXYZ: exp.dimensionsXYZ,
            actualDimensionsXYZ: actual.dimensionsXYZ,
          },
        },
      )
    }
    if (exp.storageOrder !== actual.storageOrder) {
      throw new CoreStoreError(
        "SPATIAL_MISMATCH",
        `Expected grid storageOrder "${exp.storageOrder}" does not match target "${actual.storageOrder}".`,
        { details: { reason: "EXPECTED_GRID_STORAGE_ORDER_MISMATCH" } },
      )
    }
    for (let i = 0; i < 16; i += 1) {
      if (
        Math.abs(exp.voxelToWorld[i] - actual.voxelToWorld[i]) >
        GRID_MATRIX_TOLERANCE
      ) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          "Expected grid voxelToWorld affine matrix does not match target segmentation grid.",
          {
            details: {
              reason: "EXPECTED_GRID_AFFINE_MISMATCH",
              matrixElementIndex: i,
              expectedValue: exp.voxelToWorld[i],
              actualValue: actual.voxelToWorld[i],
            },
          },
        )
      }
    }
  }
}

function validateObservationAndResolvePointsLPS(params: {
  readonly input: EditStrokeInput
  readonly grid: RegularGrid
  readonly expectedHead: ArtifactRef
}): Vec3[] {
  const { input, grid, expectedHead } = params
  const obs: StrokeObservationMapping | undefined = input.observation
  const axis = planeToAxis(input.plane)

  let mappedFromPixel: Vec3[] | null = null

  if (obs !== undefined) {
    // MS-40 AC2: Reject ungrounded 3D screenshots, missing frames, overview, and downsampled observations
    const eligibility = checkObservationWriteEligibility(obs)
    if (!eligibility.ok) {
      throw new CoreStoreError(eligibility.code, eligibility.message, {
        details: eligibility.details,
        suggestions: [
          "Request a native-resolution, non-missing-frame image.crop before applying precise edits.",
        ],
      })
    }

    if (
      obs.expectedViewportRevision !== undefined &&
      obs.viewportRevision !== undefined &&
      obs.viewportRevision !== obs.expectedViewportRevision
    ) {
      throw new CoreStoreError(
        "STALE_OBSERVATION",
        `Observation viewportRevision ${obs.viewportRevision} is stale (expected ${obs.expectedViewportRevision}).`,
        {
          details: {
            reason: "STALE_VIEWPORT_REVISION",
            viewportRevision: obs.viewportRevision,
            expectedViewportRevision: obs.expectedViewportRevision,
          },
          suggestions: [
            "Refresh the slice observation mapping from the current viewport before submitting the stroke.",
          ],
        },
      )
    }

    if (obs.sourceRevision !== undefined) {
      const staleRev =
        typeof obs.sourceRevision === "number"
          ? obs.sourceRevision !== expectedHead.revision
          : obs.sourceRevision.id !== expectedHead.id ||
            obs.sourceRevision.revision !== expectedHead.revision
      if (staleRev) {
        throw new CoreStoreError(
          "STALE_OBSERVATION",
          "Observation sourceRevision does not match the expected draft head revision.",
          {
            details: {
              reason: "STALE_OBSERVATION_REVISION",
              observationSourceRevision: obs.sourceRevision,
              expectedHead,
            },
            suggestions: [
              "Re-observe the latest draft head before submitting pixel-space edits.",
            ],
          },
        )
      }
    }

    if (obs.plane !== undefined && obs.plane !== input.plane) {
      throw new CoreStoreError(
        "STALE_OBSERVATION",
        `Observation plane "${obs.plane}" does not match stroke plane "${input.plane}".`,
        {
          details: {
            reason: "STALE_SLICE_PLANE",
            observationPlane: obs.plane,
            strokePlane: input.plane,
          },
        },
      )
    }

    if (obs.sliceIndex !== undefined && obs.sliceIndex !== input.sliceIndex) {
      throw new CoreStoreError(
        "STALE_OBSERVATION",
        `Observation sliceIndex ${obs.sliceIndex} is stale for requested stroke sliceIndex ${input.sliceIndex}.`,
        {
          details: {
            reason: "STALE_SLICE_INDEX",
            observationSliceIndex: obs.sliceIndex,
            strokeSliceIndex: input.sliceIndex,
          },
        },
      )
    }

    if (obs.frameId !== grid.spatial.frameId) {
      throw new CoreStoreError(
        "STALE_OBSERVATION",
        `Observation frameId "${obs.frameId}" does not match target segmentation frameId "${grid.spatial.frameId}".`,
        {
          details: {
            reason: "STALE_OBSERVATION_FRAME",
            observationFrameId: obs.frameId,
            targetFrameId: grid.spatial.frameId,
          },
        },
      )
    }

    const affineInv = invertAffine3x3(grid.voxelToWorld)
    const originIjk = worldPointToVoxel(affineInv, obs.originLPS)
    const sliceDrift = Math.abs(originIjk[axis] - input.sliceIndex)
    if (sliceDrift > OBSERVATION_SLICE_TOLERANCE_VOXELS) {
      throw new CoreStoreError(
        "STALE_OBSERVATION",
        `Observation originLPS maps to ${input.plane} index ${originIjk[axis].toFixed(4)}, stale relative to sliceIndex ${input.sliceIndex}.`,
        {
          details: {
            reason: "STALE_SLICE_MAPPING",
            plane: input.plane,
            expectedSliceIndex: input.sliceIndex,
            mappedSliceIndex: Number(originIjk[axis].toFixed(6)),
            driftVoxels: Number(sliceDrift.toFixed(6)),
          },
          suggestions: [
            "Capture a fresh slice observation for the active slice plane before submitting edits.",
          ],
        },
      )
    }

    const stepUIjk = worldVecToVoxel(affineInv, obs.stepULPS)
    const stepVIjk = worldVecToVoxel(affineInv, obs.stepVLPS)
    const stepUNorm = Math.hypot(
      obs.stepULPS[0],
      obs.stepULPS[1],
      obs.stepULPS[2],
    )
    const stepVNorm = Math.hypot(
      obs.stepVLPS[0],
      obs.stepVLPS[1],
      obs.stepVLPS[2],
    )
    const crossX =
      obs.stepULPS[1] * obs.stepVLPS[2] - obs.stepULPS[2] * obs.stepVLPS[1]
    const crossY =
      obs.stepULPS[2] * obs.stepVLPS[0] - obs.stepULPS[0] * obs.stepVLPS[2]
    const crossZ =
      obs.stepULPS[0] * obs.stepVLPS[1] - obs.stepULPS[1] * obs.stepVLPS[0]
    const crossNorm = Math.hypot(crossX, crossY, crossZ)
    if (
      stepUNorm <= 1e-9 ||
      stepVNorm <= 1e-9 ||
      crossNorm <= 1e-9 ||
      Math.abs(stepUIjk[axis]) > OBSERVATION_SLICE_TOLERANCE_VOXELS ||
      Math.abs(stepVIjk[axis]) > OBSERVATION_SLICE_TOLERANCE_VOXELS
    ) {
      throw new CoreStoreError(
        "STALE_OBSERVATION",
        "Observation stepULPS/stepVLPS axes are degenerate, collinear, or not coplanar with the target slice.",
        {
          details: {
            reason: "STALE_SLICE_ORIENTATION",
            plane: input.plane,
            sliceIndex: input.sliceIndex,
          },
        },
      )
    }

    // MS-40 AC2: Reject downsampled step vectors (> 1 voxel per displayed pixel) even if metadata flags were omitted
    const stepUVoxNorm = Math.hypot(stepUIjk[0], stepUIjk[1], stepUIjk[2])
    const stepVVoxNorm = Math.hypot(stepVIjk[0], stepVIjk[1], stepVIjk[2])
    if (stepUVoxNorm > 1.01 || stepVVoxNorm > 1.01) {
      throw new CoreStoreError(
        "SPATIAL_MISMATCH",
        `Observation pixel step spans (${stepUVoxNorm.toFixed(3)}, ${stepVVoxNorm.toFixed(3)}) voxels per pixel (> 1.0 native resolution); downsampled images cannot be used for precise writes.`,
        {
          details: {
            reason: "DOWNSAMPLED_OBSERVATION",
            stepUVoxelsPerPixel: Number(stepUVoxNorm.toFixed(6)),
            stepVVoxelsPerPixel: Number(stepVVoxNorm.toFixed(6)),
          },
          suggestions: [
            "Request a native-resolution image.crop (downsampleFactor=1, providerDownsampleScale=1) before editing.",
          ],
        },
      )
    }

    if (input.pointsPixel && input.pointsPixel.length > 0) {
      mappedFromPixel = input.pointsPixel.map(([u, v], idx): Vec3 => {
        if (obs.widthPx !== undefined && (u < -0.5 || u >= obs.widthPx - 0.5)) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `pointsPixel[${idx}] u=${u} falls outside observation widthPx=${obs.widthPx}.`,
            { details: { reason: "PIXEL_OUT_OF_OBSERVATION_BOUNDS", pointIndex: idx } },
          )
        }
        if (
          obs.heightPx !== undefined &&
          (v < -0.5 || v >= obs.heightPx - 0.5)
        ) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `pointsPixel[${idx}] v=${v} falls outside observation heightPx=${obs.heightPx}.`,
            { details: { reason: "PIXEL_OUT_OF_OBSERVATION_BOUNDS", pointIndex: idx } },
          )
        }
        return [
          obs.originLPS[0] + u * obs.stepULPS[0] + v * obs.stepVLPS[0],
          obs.originLPS[1] + u * obs.stepULPS[1] + v * obs.stepVLPS[1],
          obs.originLPS[2] + u * obs.stepULPS[2] + v * obs.stepVLPS[2],
        ]
      })
    }
  }

  if (input.pointsLPS && input.pointsLPS.length > 0) {
    if (mappedFromPixel !== null) {
      if (mappedFromPixel.length !== input.pointsLPS.length) {
        throw new CoreStoreError(
          "STALE_OBSERVATION",
          "pointsPixel and pointsLPS lengths disagree.",
          { details: { reason: "PIXEL_LPS_MAPPING_MISMATCH" } },
        )
      }
      for (let i = 0; i < mappedFromPixel.length; i += 1) {
        const a = mappedFromPixel[i]
        const b = input.pointsLPS[i]
        const dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
        if (dist > PIXEL_LPS_PARITY_TOLERANCE_MM) {
          throw new CoreStoreError(
            "STALE_OBSERVATION",
            `Observation pixel-to-LPS mapping disagrees with pointsLPS[${i}] by ${dist.toFixed(4)} mm.`,
            {
              details: {
                reason: "PIXEL_LPS_MAPPING_MISMATCH",
                pointIndex: i,
                deltaMm: Number(dist.toFixed(6)),
              },
            },
          )
        }
      }
    }
    return input.pointsLPS
  }

  return mappedFromPixel!
}

function resolveSegmentCheckpointDiskPath(
  store: WorkspaceStore,
  segment: SegmentationSegmentRecord,
): string | null {
  if (segment.checkpointIndex.empty) {
    return null
  }
  if (!segment.checkpointAssetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Non-empty segment "${segment.segmentId}" is missing checkpointAssetId.`,
      { details: { segmentId: segment.segmentId } },
    )
  }
  const info = store.getAssetDiskPath(segment.checkpointAssetId)
  if (!info || !existsSync(info.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Checkpoint asset "${segment.checkpointAssetId}" for segment "${segment.segmentId}" is missing from immutable storage.`,
      {
        details: {
          segmentId: segment.segmentId,
          assetId: segment.checkpointAssetId,
        },
      },
    )
  }
  return info.diskPath
}

function collectDraftEditHistory(
  store: WorkspaceStore,
  draftId: string,
  base: ArtifactRef,
  head: ArtifactRef,
): SegmentationPatchRecord[] {
  const patchesReversed: SegmentationPatchRecord[] = []
  const visited = new Set<number>()
  let cursor: number | null = head.revision

  while (cursor !== null && cursor !== base.revision && !visited.has(cursor)) {
    visited.add(cursor)
    const rev = store.getRevision({ id: head.id, revision: cursor })
    if (!rev) break
    const rawPatch = (rev.payload as { lastPatch?: unknown }).lastPatch
    if (rawPatch !== undefined && rawPatch !== null) {
      const parsed = SegmentationPatchRecordSchema.safeParse(rawPatch)
      if (parsed.success && parsed.data.draftId === draftId) {
        patchesReversed.push(parsed.data)
      }
    }
    cursor = rev.parentRevision
  }

  patchesReversed.reverse()
  return patchesReversed
}

export function registerBuiltinAnnotationOperations(
  registry: OperationRegistry,
  options?: AnnotationOperationsOptions,
): OperationRegistry {
  // --- draft.create ---
  registry.register<DraftCreateInput, DraftCreateOutput>({
    id: "draft.create",
    version: "1.0.0",
    description:
      "Opens an independent open draft from a pinned segmentation revision, recording base, nullable baseApproved, initial head = base, and authorId strictly from authenticated context.",
    inputSchema: DraftCreateInputSchema,
    outputSchema: DraftCreateOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        base?: unknown
        adoptedFromReviewId?: unknown
        adoptedSegmentIds?: unknown
        commentGrantId?: unknown
      }
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "draft.create",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
      })
      const parsedBase = ArtifactRefSchema.safeParse(rawObj.base)
      const store = resolveStore(workspaceId)
      if (parsedBase.success && projectId !== undefined) {
        const rev = store.getRevision(parsedBase.data)
        if (rev && rev.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Base segmentation ${parsedBase.data.id}@${parsedBase.data.revision} does not belong to project "${projectId}".`,
            {
              details: {
                projectId,
                artifactId: parsedBase.data.id,
                revision: parsedBase.data.revision,
              },
            },
          )
        }
      }
      if (
        typeof rawObj.adoptedFromReviewId === "string" &&
        projectId !== undefined
      ) {
        const parsedRevId = SafeIdSchema.safeParse(rawObj.adoptedFromReviewId)
        if (parsedRevId.success) {
          const sourceReview = store.getReviewRequest(parsedRevId.data)
          if (sourceReview) {
            if (sourceReview.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Adopted source review request "${sourceReview.reviewId}" does not belong to project "${projectId}".`,
                { details: { reviewId: sourceReview.reviewId, projectId } },
              )
            }
            const allowedSegs = (
              principal as { allowedSegments?: unknown }
            ).allowedSegments
            if (Array.isArray(allowedSegs)) {
              const allowedSet = new Set(
                allowedSegs.filter((v): v is string => typeof v === "string"),
              )
              const targetSegs = Array.isArray(rawObj.adoptedSegmentIds)
                ? rawObj.adoptedSegmentIds.filter(
                    (v): v is string => typeof v === "string",
                  )
                : sourceReview.perSegmentDiffs.map((s) => s.segmentId)
              for (const segId of targetSegs) {
                if (!allowedSet.has(segId)) {
                  throw new CoreStoreError(
                    "PERMISSION_DENIED",
                    `Principal "${principal.actorId}" is not authorized to adopt segment "${segId}".`,
                    {
                      details: {
                        reason: "SEGMENT_NOT_AUTHORIZED",
                        segmentId: segId,
                      },
                    },
                  )
                }
              }
            }
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "draft.create" requires a projectId.',
          { details: { operationId: "draft.create", field: "projectId" } },
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "draft.create" requires an idempotencyKey.',
          { details: { operationId: "draft.create", field: "idempotencyKey" } },
        )
      }

      // Enforce active comment edit grant (if any) + live baseline check before creating draft
      const grantScope = resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId: ctx.projectId,
        operationId: "draft.create",
        inputCommentGrantId: input.commentGrantId,
        targetArtifactId: input.base.id,
        targetBaseRef: input.base,
      })

      // authorId is ALWAYS derived from authenticated principal — never from client input
      const created = ctx.store.createDraft({
        projectId: ctx.projectId,
        base: input.base,
        draftId: input.draftId,
        adoptedFromReviewId: input.adoptedFromReviewId,
        adoptedSegmentIds: input.adoptedSegmentIds,
        adoptionNote: input.adoptionNote,
        commentGrantId: grantScope?.grant.grantId,
        commentId: grantScope?.grant.commentId,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
      })

      const output = DraftCreateOutputSchema.parse(created.output)
      return {
        kind: "sync-with-receipt",
        output,
        receipt: created.receipt,
        replayed: created.replayed,
      }
    },
  })

  // --- draft.inspect ---
  registry.register<DraftInspectInput, DraftInspectOutput>({
    id: "draft.inspect",
    version: "1.0.0",
    description:
      "Inspects an existing draft, returning its base, baseApproved, current head, live approvedHead, source refs, segment summary, edit patch records, and persisted operation receipts.",
    inputSchema: DraftInspectInputSchema,
    outputSchema: DraftInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "draft.inspect" requires a projectId.',
          { details: { operationId: "draft.inspect", field: "projectId" } },
        )
      }

      const draft = ctx.store.getDraft(input.draftId)
      if (!draft) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Draft "${input.draftId}" does not exist.`,
          { details: { draftId: input.draftId } },
        )
      }
      if (draft.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Draft "${input.draftId}" does not belong to project "${ctx.projectId}".`,
          { details: { draftId: input.draftId, projectId: ctx.projectId } },
        )
      }

      const { revision: headRevision, segPayload } =
        loadPinnedSegmentationForProject(ctx.store, ctx.projectId, draft.head)
      const approvedHead = ctx.store.getApprovedHead(draft.artifactId)
      const edits = collectDraftEditHistory(
        ctx.store,
        draft.draftId,
        draft.base,
        draft.head,
      )
      const receipts = ctx.store.listDraftReceipts(ctx.projectId, draft.draftId)

      let addedVoxels = 0
      let removedVoxels = 0
      for (const edit of edits) {
        addedVoxels += edit.addedVoxels
        removedVoxels += edit.removedVoxels
      }

      const historyState = options?.inspectDraftHistoryState?.(
        ctx.store,
        ctx.projectId,
        draft,
      )

      return DraftInspectOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        draft,
        approvedHead,
        headRevision,
        sources: headRevision.sources,
        segmentSummary: segPayload.segments.map((seg) => ({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          voxelCount: seg.voxelCount,
          volumeMm3: seg.volumeMm3,
          volumeMl: seg.volumeMl,
          bboxIjk: seg.bboxIjk,
          logicalMaskSha256: seg.logicalMaskSha256,
          objectDigestSha256: seg.objectDigestSha256,
        })),
        edits,
        receipts,
        totals: {
          editCount: edits.length,
          addedVoxels,
          removedVoxels,
          netDeltaVoxels: addedVoxels - removedVoxels,
        },
        ...(historyState !== undefined ? { historyState } : {}),
      })
    },
  })

  // --- draft.list ---
  registry.register<DraftListInput, DraftListOutput>({
    id: "draft.list",
    version: "1.0.0",
    description:
      "Lists drafts in the authorized project, optionally filtered by target segmentation artifactId or status.",
    inputSchema: DraftListInputSchema,
    outputSchema: DraftListOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "draft.list" requires a projectId.',
          { details: { operationId: "draft.list", field: "projectId" } },
        )
      }

      const items = ctx.store.listDrafts({
        projectId: ctx.projectId,
        artifactId: input.artifactId,
        status: input.status,
      })

      return DraftListOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        totalCount: items.length,
        items,
      })
    },
  })

  // --- annotation.applyStroke ---
  registry.register<EditStrokeInput, ApplyStrokeOutput>({
    id: "annotation.applyStroke",
    version: "1.0.0",
    description:
      "Applies one deterministic physical-mm paint/erase stroke inside an open draft via Spatial Worker rasterization, emitting optimal XOR patch + incremental D05 checkpoint and advancing draft.head atomically.",
    inputSchema: EditStrokeInputSchema,
    outputSchema: ApplyStrokeOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        segmentId?: unknown
        allowedSegmentIds?: unknown
        draftId?: unknown
        commentGrantId?: unknown
      }

      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "annotation.applyStroke",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
        rawDraftId: rawObj.draftId,
        targetSegmentIds:
          typeof rawObj.segmentId === "string" && rawObj.segmentId.trim().length > 0
            ? [rawObj.segmentId.trim()]
            : undefined,
      })

      if (
        typeof rawObj.segmentId === "string" &&
        rawObj.segmentId.trim().length > 0
      ) {
        const segmentId = rawObj.segmentId.trim()
        const principalAllowedSegments = (
          principal as { allowedSegments?: unknown }
        ).allowedSegments
        if (
          Array.isArray(principalAllowedSegments) &&
          !principalAllowedSegments.includes(segmentId)
        ) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Principal "${principal.actorId}" is not authorized to edit segment "${segmentId}".`,
            {
              details: {
                reason: "SEGMENT_NOT_AUTHORIZED",
                segmentId,
              },
            },
          )
        }
        if (
          Array.isArray(rawObj.allowedSegmentIds) &&
          !rawObj.allowedSegmentIds.includes(segmentId)
        ) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Segment "${segmentId}" is outside the authorized segment scope for this edit.`,
            {
              details: {
                reason: "SEGMENT_NOT_AUTHORIZED",
                segmentId,
                allowedSegmentIds: rawObj.allowedSegmentIds,
              },
            },
          )
        }
      }

      if (projectId !== undefined) {
        const parsedDraftId = SafeIdSchema.safeParse(rawObj.draftId)
        if (parsedDraftId.success) {
          const store = resolveStore(workspaceId)
          const draft = store.getDraft(parsedDraftId.data)
          if (draft && draft.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Draft "${parsedDraftId.data}" does not belong to project "${projectId}".`,
              {
                details: {
                  draftId: parsedDraftId.data,
                  projectId,
                },
              },
            )
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "annotation.applyStroke" requires a projectId.',
          {
            details: {
              operationId: "annotation.applyStroke",
              field: "projectId",
            },
          },
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "annotation.applyStroke" requires an idempotencyKey.',
          {
            details: {
              operationId: "annotation.applyStroke",
              field: "idempotencyKey",
            },
          },
        )
      }
      if (!options?.annotationWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker annotation adapter is not configured for annotation.applyStroke.",
          { retryable: true },
        )
      }

      const projectId = ctx.projectId
      const actorId = ctx.principal.actorId
      const idempotencyKey = ctx.idempotencyKey

      // 1. Validate draft existence, project ownership, open status, and expectedHead
      const draft = ctx.store.getDraft(input.draftId)
      if (!draft) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Draft "${input.draftId}" does not exist.`,
          { details: { draftId: input.draftId } },
        )
      }
      if (draft.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Draft "${input.draftId}" does not belong to project "${projectId}".`,
          { details: { draftId: input.draftId, projectId } },
        )
      }
      if (draft.status !== "open") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draft.draftId}" has status "${draft.status}" and is no longer open for edits.`,
          {
            details: {
              reason: "DRAFT_NOT_OPEN",
              draftId: draft.draftId,
              status: draft.status,
            },
          },
        )
      }
      if (
        draft.artifactId !== input.expectedHead.id ||
        draft.head.revision !== input.expectedHead.revision
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draft.draftId}" head is ${draft.head.id}@${draft.head.revision}, expected ${input.expectedHead.id}@${input.expectedHead.revision}.`,
          {
            details: {
              reason: "STALE_DRAFT_HEAD",
              draftId: draft.draftId,
              artifactId: draft.artifactId,
              expectedRevision: input.expectedHead.revision,
              currentHeadRevision: draft.head.revision,
            },
            suggestions: [
              "Inspect the current draft head via draft.inspect and re-submit against the latest revision, or open a new draft.",
            ],
          },
        )
      }

      // 2. Validate physical radius cap (LIMIT_EXCEEDED)
      if (input.radiusMm > MAX_STROKE_RADIUS_MM) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Stroke radius ${input.radiusMm} mm exceeds maximum allowed physical radius of ${MAX_STROKE_RADIUS_MM} mm.`,
          {
            details: {
              reason: "STROKE_RADIUS_LIMIT_EXCEEDED",
              radiusMm: input.radiusMm,
              maxRadiusMm: MAX_STROKE_RADIUS_MM,
            },
          },
        )
      }

      // 3. Load pinned segmentation at expectedHead
      const { revision: headRev, segPayload } =
        loadPinnedSegmentationForProject(ctx.store, projectId, input.expectedHead)
      const grid = segPayload.regularGrid

      // 4. Verify expectedGrid / expectedFrameId / expectedGridDigestSha256
      assertExpectedGridMatches(grid, input)

      // 5. Verify segment authorization & existence
      const principalAllowedSegments = (
        ctx.principal as { allowedSegments?: unknown }
      ).allowedSegments
      if (
        Array.isArray(principalAllowedSegments) &&
        !principalAllowedSegments.includes(input.segmentId)
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${actorId}" is not authorized to edit segment "${input.segmentId}".`,
          {
            details: {
              reason: "SEGMENT_NOT_AUTHORIZED",
              segmentId: input.segmentId,
            },
          },
        )
      }
      if (
        input.allowedSegmentIds !== undefined &&
        !input.allowedSegmentIds.includes(input.segmentId)
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Segment "${input.segmentId}" is outside the authorized segment scope for this edit.`,
          {
            details: {
              reason: "SEGMENT_NOT_AUTHORIZED",
              segmentId: input.segmentId,
              allowedSegmentIds: input.allowedSegmentIds,
            },
          },
        )
      }

      const targetSegment = segPayload.segments.find(
        (s) => s.segmentId === input.segmentId,
      )
      if (!targetSegment) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Segment "${input.segmentId}" does not exist in segmentation ${input.expectedHead.id}@${input.expectedHead.revision}.`,
          {
            details: {
              reason: "SEGMENT_NOT_FOUND",
              segmentId: input.segmentId,
              segmentation: input.expectedHead,
            },
          },
        )
      }

      // 5b. Enforce comment edit grant (if scoped by principal, input, or draft) + live baseline check
      const grantScope = resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "annotation.applyStroke",
        inputCommentGrantId: input.commentGrantId,
        draftCommentGrantId: draft.commentGrantId,
        targetArtifactId: draft.artifactId,
        inputAllowedSegmentIds: input.allowedSegmentIds,
        inputRoiIjk: input.roiIjk,
        targetSegmentIds: [input.segmentId],
      })
      const effectiveRoiIjk = grantScope ? grantScope.effectiveRoiIjk : input.roiIjk
      const effectiveRoiPolygon = grantScope?.effectiveRoiPolygon ?? null

      // 6. Validate observation freshness & resolve authoritative LPS stroke points
      const pointsLPS = validateObservationAndResolvePointsLPS({
        input,
        grid,
        expectedHead: input.expectedHead,
      })

      // 7. Validate effective roiIjk against grid bounds before invoking Worker
      if (effectiveRoiIjk !== undefined) {
        const [nx, ny, nz] = grid.dimensionsXYZ
        const [rx0, rx1, ry0, ry1, rz0, rz1] = effectiveRoiIjk
        if (
          rx0 < 0 ||
          rx1 > nx ||
          ry0 < 0 ||
          ry1 > ny ||
          rz0 < 0 ||
          rz1 > nz
        ) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Authorized roiIjk [${effectiveRoiIjk.join(", ")}] exceeds grid bounds [${nx}, ${ny}, ${nz}].`,
            {
              details: {
                reason: "INVALID_ROI_BOUNDS",
                roiIjk: effectiveRoiIjk,
                dimensionsXYZ: grid.dimensionsXYZ,
              },
            },
          )
        }
        const axis = planeToAxis(input.plane)
        const axisRange: [number, number] =
          axis === 0 ? [rx0, rx1] : axis === 1 ? [ry0, ry1] : [rz0, rz1]
        if (input.sliceIndex < axisRange[0] || input.sliceIndex >= axisRange[1]) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Stroke sliceIndex ${input.sliceIndex} on ${input.plane} plane falls outside authorized roiIjk.`,
            {
              details: {
                reason: "STROKE_OUT_OF_ROI",
                plane: input.plane,
                sliceIndex: input.sliceIndex,
                roiIjk: effectiveRoiIjk,
              },
            },
          )
        }
      }

      // 8. Dispatch deterministic rasterization to Spatial Worker
      const commandId =
        input.commandId ?? `cmd-${randomUUID().replaceAll("-", "").slice(0, 14)}`
      const clientPatchSuperseded = input.clientPatch !== undefined
      const stagingOpId = `stroke-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const stagingDir = stagingDirPath(ctx.store.paths.rootDir, stagingOpId)
      mkdirSync(stagingDir, { recursive: true })

      const targetCkptPath = resolveSegmentCheckpointDiskPath(
        ctx.store,
        targetSegment,
      )
      const otherSegmentsWorker: WorkerAnnotationOtherSegmentInput[] =
        segPayload.segments
          .filter((s) => s.segmentId !== targetSegment.segmentId)
          .map((s) => ({
            segmentId: s.segmentId,
            segmentNumber: s.segmentNumber,
            label: s.label,
            voxelCount: s.voxelCount,
            logicalMaskSha256: s.logicalMaskSha256,
            objectDigestSha256: s.objectDigestSha256,
            checkpointIndex: s.checkpointIndex,
            checkpointPayloadPath: resolveSegmentCheckpointDiskPath(
              ctx.store,
              s,
            ),
          }))

      let workerRes: AnnotationApplyStrokeWorkerResult
      try {
        workerRes =
          await options.annotationWorkerAdapter.executeAnnotationApplyStroke(
            {
              regularGrid: grid,
              targetSegment: {
                segmentId: targetSegment.segmentId,
                segmentNumber: targetSegment.segmentNumber,
                label: targetSegment.label,
                ...(targetSegment.description
                  ? { description: targetSegment.description }
                  : {}),
                ...(targetSegment.algorithmType
                  ? { algorithmType: targetSegment.algorithmType }
                  : {}),
                ...(targetSegment.algorithmName
                  ? { algorithmName: targetSegment.algorithmName }
                  : {}),
                ...(targetSegment.segmentedPropertyCategory
                  ? {
                      segmentedPropertyCategory:
                        targetSegment.segmentedPropertyCategory,
                    }
                  : {}),
                ...(targetSegment.segmentedPropertyType
                  ? {
                      segmentedPropertyType:
                        targetSegment.segmentedPropertyType,
                    }
                  : {}),
                voxelCount: targetSegment.voxelCount,
                sliceDigestsSha256: targetSegment.sliceDigestsSha256,
                logicalMaskSha256: targetSegment.logicalMaskSha256,
                objectDigestSha256: targetSegment.objectDigestSha256,
                checkpointIndex: targetSegment.checkpointIndex,
                checkpointPayloadPath: targetCkptPath,
                referencedFrameCount: targetSegment.referencedFrameCount,
                zeroFilledSliceCount: targetSegment.zeroFilledSliceCount,
                sourceFrameCount: targetSegment.sourceFrameCount,
                sourceSopReferences: targetSegment.sourceSopReferences,
              },
              otherSegments: otherSegmentsWorker,
              existingOverlapSummary: segPayload.overlapSummary,
              stroke: {
                commandId,
                operation: input.operation,
                plane: input.plane,
                sliceIndex: input.sliceIndex,
                pointsLPS,
                radiusMm: input.radiusMm,
                ...(effectiveRoiIjk ? { roiIjk: effectiveRoiIjk } : {}),
                ...(effectiveRoiPolygon
                  ? { roiPolygon: effectiveRoiPolygon }
                  : {}),
                clientPatchSuperseded,
              },
              outputDir: stagingDir,
              allowedInputRoot: ctx.store.paths.assetsRootDir,
              allowedOutputRoot: stagingDir,
            },
            { signal: ctx.signal },
          )
      } catch (err) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore cleanup failure
        }
        throw err
      }

      if (!workerRes.ok) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore cleanup failure
        }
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

      const wr: WorkerAnnotationApplyStrokeData = workerRes.result
      const approvedHead = ctx.store.getApprovedHead(draft.artifactId)

      // 9a. Clean NO-OP stroke: record receipt without advancing draft.head or creating a spurious revision
      if (wr.noChange) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }

        const recorded = ctx.store.recordDraftNoOpReceipt({
          projectId,
          draftId: draft.draftId,
          expectedHead: input.expectedHead,
          actorId,
          operationName: "annotation.applyStroke",
          operationVersion: "1.0.0",
          idempotencyKey,
          inputHash: ctx.inputHash,
          buildOutput: (committedAt) => {
            const patchRecord = SegmentationPatchRecordSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              commandId,
              draftId: draft.draftId,
              segmentId: targetSegment.segmentId,
              operation: input.operation,
              plane: input.plane,
              sliceIndex: input.sliceIndex,
              radiusMm: input.radiusMm,
              unit: "mm",
              sourceRevision: input.expectedHead,
              resultingRevision: input.expectedHead,
              bboxIjk: null,
              beforeDigestSha256: wr.beforeDigestSha256,
              afterDigestSha256: wr.afterDigestSha256,
              beforeObjectDigestSha256: wr.beforeObjectDigestSha256,
              afterObjectDigestSha256: wr.afterObjectDigestSha256,
              changedSlices: [],
              recomputedSlices: [],
              encoding: wr.encoding,
              patchByteLength: 0,
              rleXorByteLength: 0,
              bitmapXorByteLength: 0,
              patchAssetRef: null,
              addedVoxels: 0,
              removedVoxels: 0,
              netDeltaVoxels: 0,
              voxelCountBefore: wr.voxelCountBefore,
              voxelCountAfter: wr.voxelCountAfter,
              noChange: true,
              authoritativeAppliedOnce: wr.authoritativeAppliedOnce,
              clientPatchSuperseded: wr.clientPatchSuperseded,
              inputDigestSha256: ctx.inputHash,
              roiIjk: input.roiIjk ?? null,
              actorId,
              createdAt: committedAt,
            })

            const output = ApplyStrokeOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              draftId: draft.draftId,
              commandId,
              authorId: actorId,
              changed: false,
              noChange: true,
              previousHead: input.expectedHead,
              head: input.expectedHead,
              approvedHead,
              segmentId: targetSegment.segmentId,
              addedVoxels: 0,
              removedVoxels: 0,
              netDeltaVoxels: 0,
              voxelCountBefore: wr.voxelCountBefore,
              voxelCountAfter: wr.voxelCountAfter,
              patch: patchRecord,
              contentDigestSha256: wr.contentDigestSha256,
              segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
              sources: headRev.sources,
              recomputedSlices: [],
            })

            return {
              output: output as Record<string, unknown>,
              eventPayload: {
                draftId: draft.draftId,
                commandId,
                segmentId: targetSegment.segmentId,
                noChange: true,
                head: input.expectedHead,
              },
            }
          },
        })

        return {
          kind: "sync-with-receipt",
          output: ApplyStrokeOutputSchema.parse(recorded.output),
          receipt: recorded.receipt,
          replayed: recorded.replayed,
        }
      }

      // 9b. Changed stroke: stage new D05 checkpoint & XOR patch in CAS and commit child revision atomically!
      const stagedFiles: StagedCasFileInput[] = []
      const patchKey = "xor-patch"
      if (wr.stagedPatchFileName && wr.patchFileSha256 && wr.patchByteLength > 0) {
        stagedFiles.push({
          key: patchKey,
          sourcePath: resolve(stagingDir, wr.stagedPatchFileName),
          expectedSha256: wr.patchFileSha256,
          expectedByteLength: wr.patchByteLength,
          mediaType: "application/octet-stream",
          role: `mask-patch.${targetSegment.segmentId}`,
          moveSource: true,
        })
      }

      const ckptKey = `ckpt-${targetSegment.segmentId}`
      const hasNewCkpt =
        wr.updatedSegment.stagedCheckpointFileName !== null &&
        wr.updatedSegment.checkpointFileSha256 !== null &&
        wr.updatedSegment.checkpointFileByteLength > 0
      if (hasNewCkpt) {
        stagedFiles.push({
          key: ckptKey,
          sourcePath: resolve(
            stagingDir,
            wr.updatedSegment.stagedCheckpointFileName!,
          ),
          expectedSha256: wr.updatedSegment.checkpointFileSha256!,
          expectedByteLength: wr.updatedSegment.checkpointFileByteLength,
          mediaType: "application/octet-stream",
          role: `mask-checkpoint.${targetSegment.segmentId}`,
          moveSource: true,
        })
      }

      // Inherit all unchanged asset bindings from parent revision (raw SEG/NIfTI + untouched segment checkpoints)
      const replacedRoles = new Set<string>([
        `mask-checkpoint.${targetSegment.segmentId}`,
        `mask-patch.${targetSegment.segmentId}`,
      ])
      const inheritedAssetBindings = headRev.assetBindings
        .filter((b) => !replacedRoles.has(b.role))
        .map((b) => ({
          role: b.role,
          assetId: b.asset.assetId,
          mediaType: b.asset.mediaType,
        }))

      const sourceEdges: Array<{ ref: ArtifactRef; relation: string }> = [
        { ref: segPayload.targetVolume, relation: "derived-from" },
        { ref: input.expectedHead, relation: "edited-from" },
      ]

      let committedPatchRecord: SegmentationPatchRecord | null = null
      const committed = ctx.store.commitDraftRevision({
        projectId,
        draftId: draft.draftId,
        expectedHead: input.expectedHead,
        actorId,
        operationName: "annotation.applyStroke",
        operationVersion: "1.0.0",
        idempotencyKey,
        inputHash: ctx.inputHash,
        stagingOpId,
        stagedFiles,
        inheritedAssetBindings,
        sources: sourceEdges,
        spatial: headRev.spatial ?? grid.spatial,
        artifactName: headRev.name,
        buildRevisionPayloadAndOutput: ({
          resultingRevision,
          assetsByKey,
          committedAt,
        }) => {
          const patchAssetRef: AssetRef | null = assetsByKey[patchKey] ?? null
          const newCkptAsset: AssetRef | null = hasNewCkpt
            ? (assetsByKey[ckptKey] ?? null)
            : null

          const patchRecord = SegmentationPatchRecordSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            commandId,
            draftId: draft.draftId,
            segmentId: targetSegment.segmentId,
            operation: input.operation,
            plane: input.plane,
            sliceIndex: input.sliceIndex,
            radiusMm: input.radiusMm,
            unit: "mm",
            sourceRevision: input.expectedHead,
            resultingRevision,
            bboxIjk: wr.patchBboxIjk,
            beforeDigestSha256: wr.beforeDigestSha256,
            afterDigestSha256: wr.afterDigestSha256,
            beforeObjectDigestSha256: wr.beforeObjectDigestSha256,
            afterObjectDigestSha256: wr.afterObjectDigestSha256,
            changedSlices: wr.changedSlices,
            recomputedSlices: wr.recomputedSlices,
            encoding: wr.encoding,
            patchByteLength: wr.patchByteLength,
            rleXorByteLength: wr.rleXorByteLength,
            bitmapXorByteLength: wr.bitmapXorByteLength,
            patchAssetRef,
            addedVoxels: wr.addedVoxels,
            removedVoxels: wr.removedVoxels,
            netDeltaVoxels: wr.netDeltaVoxels,
            voxelCountBefore: wr.voxelCountBefore,
            voxelCountAfter: wr.voxelCountAfter,
            noChange: false,
            authoritativeAppliedOnce: wr.authoritativeAppliedOnce,
            clientPatchSuperseded: wr.clientPatchSuperseded,
            inputDigestSha256: ctx.inputHash,
            roiIjk: input.roiIjk ?? null,
            actorId,
            createdAt: committedAt,
          })
          committedPatchRecord = patchRecord

          const updatedSegments: SegmentationSegmentRecord[] =
            segPayload.segments.map((seg) => {
              if (seg.segmentId !== targetSegment.segmentId) {
                return seg
              }
              return SegmentationSegmentRecordSchema.parse({
                ...seg,
                voxelCount: wr.voxelCountAfter,
                volumeMm3: wr.volumeMm3After,
                volumeMl: wr.volumeMlAfter,
                bboxIjk: wr.updatedSegment.bboxIjk,
                nonEmptySlices: wr.updatedSegment.nonEmptySlices,
                nonEmptySliceCount: wr.updatedSegment.nonEmptySliceCount,
                sliceDigestsSha256: wr.updatedSegment.sliceDigestsSha256,
                logicalMaskSha256: wr.updatedSegment.logicalMaskSha256,
                objectDigestSha256: wr.updatedSegment.objectDigestSha256,
                checkpointAssetId: newCkptAsset?.assetId ?? null,
                checkpointAsset: newCkptAsset,
                checkpointIndex: wr.updatedSegment.checkpointIndex,
              })
            })

          const newPayload = SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            sourceFormat: segPayload.sourceFormat,
            targetVolume: segPayload.targetVolume,
            grid,
            regularGrid: grid,
            overlapPolicy: "allow-overlap",
            approvedHead,
            referenceStatus:
              approvedHead !== null ? "approved" : "unapproved-reference",
            sourceSeg: segPayload.sourceSeg,
            ...(segPayload.sourceNifti
              ? { sourceNifti: segPayload.sourceNifti }
              : {}),
            segmentCount: updatedSegments.length,
            segments: updatedSegments,
            overlapSummary: wr.overlapSummary,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            draftId: draft.draftId,
            lastPatch: patchRecord,
          })

          const output = ApplyStrokeOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            draftId: draft.draftId,
            commandId,
            authorId: actorId,
            changed: true,
            noChange: false,
            previousHead: input.expectedHead,
            head: resultingRevision,
            approvedHead,
            segmentId: targetSegment.segmentId,
            addedVoxels: wr.addedVoxels,
            removedVoxels: wr.removedVoxels,
            netDeltaVoxels: wr.netDeltaVoxels,
            voxelCountBefore: wr.voxelCountBefore,
            voxelCountAfter: wr.voxelCountAfter,
            patch: patchRecord,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            sources: [segPayload.targetVolume, input.expectedHead],
            recomputedSlices: wr.recomputedSlices,
          })

          return {
            payload: newPayload as Record<string, unknown>,
            output: output as Record<string, unknown>,
            eventPayload: {
              draftId: draft.draftId,
              commandId,
              segmentId: targetSegment.segmentId,
              operation: input.operation,
              previousHead: input.expectedHead,
              head: resultingRevision,
              addedVoxels: wr.addedVoxels,
              removedVoxels: wr.removedVoxels,
            },
          }
        },
      })

      if (!committed.replayed && options?.onDraftRevisionCommitted) {
        await options.onDraftRevisionCommitted({
          store: ctx.store,
          principal: ctx.principal,
          workspaceId: ctx.workspaceId,
          projectId,
          draftId: draft.draftId,
          resultingRevision: committed.draft.head,
          patches: committedPatchRecord ? [committedPatchRecord] : [],
        })
      }

      const parsedStrokeOutput = ApplyStrokeOutputSchema.parse(committed.output)
      const storedVer = committed.replayed
        ? ctx.store.getLatestVerificationBundleForDraftCandidate(
            draft.draftId,
            parsedStrokeOutput.head,
          )?.evidence
        : buildAndPersistAutoPostWriteVerification({
            store: ctx.store,
            projectId,
            draftId: draft.draftId,
            baseline: draft.baseApproved ?? draft.base,
            candidate: parsedStrokeOutput.head,
            volume: segPayload.targetVolume,
            plane: input.plane,
            sliceIndex: input.sliceIndex,
            addedVoxels: wr.addedVoxels,
            removedVoxels: wr.removedVoxels,
            changedSlices: wr.changedSlices,
            changedSegmentIds: [targetSegment.segmentId],
            changedBboxIjk: wr.patchBboxIjk ?? null,
            roiIjk: effectiveRoiIjk ?? null,
            allowedSegmentIds: input.allowedSegmentIds ?? null,
          })

      return {
        kind: "sync-with-receipt",
        output: ApplyStrokeOutputSchema.parse({
          ...parsedStrokeOutput,
          ...(storedVer ? { verificationEvidence: storedVer } : {}),
        }),
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  return registry
}
