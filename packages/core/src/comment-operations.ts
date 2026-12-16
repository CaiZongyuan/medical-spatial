import {
  AlgorithmMeasurementPayloadSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  type AuthPrincipal,
  COMMENT_MATCHED_VOXELS_PREVIEW_LIMIT,
  COMMENT_PIXEL_LPS_PARITY_TOLERANCE_MM,
  type CommentCancelDeliveryInput,
  CommentCancelDeliveryInputSchema,
  type CommentCancelDeliveryOutput,
  CommentCancelDeliveryOutputSchema,
  type CommentClaimDeliveryInput,
  CommentClaimDeliveryInputSchema,
  type CommentClaimDeliveryOutput,
  CommentClaimDeliveryOutputSchema,
  type CommentCreateInput,
  CommentCreateInputSchema,
  type CommentCreateOutput,
  CommentCreateOutputSchema,
  type CommentEditRoiInput,
  type CommentEvidenceRef,
  CommentEvidenceRefSchema,
  type CommentGrantRecord,
  type CommentInspectDeliveryInput,
  CommentInspectDeliveryInputSchema,
  type CommentInspectDeliveryOutput,
  CommentInspectDeliveryOutputSchema,
  type CommentInspectInput,
  CommentInspectInputSchema,
  type CommentInspectOutput,
  CommentInspectOutputSchema,
  type CommentListDeliveriesInput,
  CommentListDeliveriesInputSchema,
  type CommentListDeliveriesOutput,
  CommentListDeliveriesOutputSchema,
  type CommentListInput,
  CommentListInputSchema,
  type CommentListOutput,
  CommentListOutputSchema,
  type CommentObservationRef,
  type CommentReassignDeliveryInput,
  CommentReassignDeliveryInputSchema,
  type CommentReassignDeliveryOutput,
  CommentReassignDeliveryOutputSchema,
  type CommentRelocateInput,
  CommentRelocateInputSchema,
  type CommentRelocateOutput,
  CommentRelocateOutputSchema,
  type CommentRelocateViewProjection,
  type CommentReplyInput,
  CommentReplyInputSchema,
  type CommentReplyOutput,
  CommentReplyOutputSchema,
  type CommentResolveInput,
  CommentResolveInputSchema,
  type CommentResolveOutput,
  CommentResolveOutputSchema,
  type CommentRoiPolygonConstraint,
  type CommentSendInput,
  CommentSendInputSchema,
  type CommentSendOutput,
  CommentSendOutputSchema,
  type CommentTargetBaselineStatus,
  CommentTargetBaselineStatusSchema,
  ComponentsMeasurementPayloadSchema,
  CtVolumePayloadSchema,
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  DistanceMeasurementPayloadSchema,
  type MaskBboxXYZHalfOpen,
  MeasurementPayloadSchema,
  MeshPayloadSchema,
  NiftiVolumePayloadSchema,
  type PhysicalBoundsLPS,
  type RegularGrid,
  type ReviewRequestRecord,
  type RevisionRecord,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  SegmentationPayloadSchema,
  type SpatialAnchor,
  type SpatialAnchorInput,
  type SpatialCommentRecord,
  SplitByPlaneMeasurementPayloadSchema,
  type Vec2,
  type Vec3,
  VolumePayloadSchema,
  hasPrincipalPermission,
  pixelToWorldLPS,
  worldLPSToPixel,
} from "@medical-spatial/contracts"
import {
  SpatialValidationError,
  compareGrids,
  computePhysicalBoundsLPSForRoiIjk,
  computeRoiIjkFromPhysicalBoundsLPS,
  computeUnitNormalFromObservationSteps,
  euclideanDistance3D,
  intersectRoiIjk,
  validateAndResolvePointAnchor,
  validateAndResolveSlicePolygonAnchor,
  worldLPSToVoxel,
} from "@medical-spatial/spatial"
import { sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import type { OperationRegistry } from "./operation-registry.js"
import { loadPinnedSegmentationForProject } from "./seg-operations.js"
import type { WorkspaceStore } from "./store.js"

const ASK_ALLOWED_OPERATIONS: readonly string[] = [
  "image.slice",
  "image.crop",
  "image.sample",
  "segmentation.overlay",
  "segmentation.inspect",
  "comment.inspect",
  "comment.list",
  "comment.relocate",
  "comment.reply",
  "comment.claimDelivery",
  "comment.inspectDelivery",
  "comment.listDeliveries",
]

const EDIT_ALLOWED_OPERATIONS: readonly string[] = [
  ...ASK_ALLOWED_OPERATIONS,
  "draft.create",
  "draft.inspect",
  "draft.list",
  "annotation.applyStroke",
  "annotation.applyContour",
  "segmentation.applyPatch",
  "segmentation.updateSegmentSemantics",
  "draft.undo",
  "draft.redo",
  "history.diff",
  "review.validateCandidate",
  "draft.submitReview",
]

function normZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value
}

function getPrincipalAllowedSegments(principal: AuthPrincipal): string[] | null {
  const raw = principal.allowedSegments
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string")
  }
  return null
}

function assertSegmentsAllowedForPrincipal(
  principal: AuthPrincipal,
  segmentIds: readonly string[],
  actionVerb = "access",
): void {
  const allowed = getPrincipalAllowedSegments(principal)
  if (allowed === null) return
  for (const segId of segmentIds) {
    if (!allowed.includes(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to ${actionVerb} segment "${segId}".`,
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

function rethrowSpatialAsCoreError(err: unknown): never {
  if (err instanceof CoreStoreError) {
    throw err
  }
  if (err instanceof SpatialValidationError) {
    throw new CoreStoreError(err.code, err.message, {
      retryable: err.retryable,
      details: err.details,
      suggestions: err.suggestions,
    })
  }
  throw err
}

function loadPinnedVolumeGridForComment(
  store: WorkspaceStore,
  projectId: string,
  volumeRef: ArtifactRef,
): RegularGrid {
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
      {
        details: {
          projectId,
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
        },
      },
    )
  }
  if (rev.kind !== "volume") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${volumeRef.id}@${volumeRef.revision} has kind "${rev.kind}", expected "volume".`,
      {
        details: {
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
          actualKind: rev.kind,
        },
      },
    )
  }

  const ctParsed = CtVolumePayloadSchema.safeParse(rev.payload)
  if (ctParsed.success) return ctParsed.data.regularGrid
  const niftiParsed = NiftiVolumePayloadSchema.safeParse(rev.payload)
  if (niftiParsed.success) return niftiParsed.data.regularGrid
  const volParsed = VolumePayloadSchema.safeParse(rev.payload)
  if (volParsed.success) return volParsed.data.grid

  throw new CoreStoreError(
    "CORRUPT_ASSET",
    `Volume ${volumeRef.id}@${volumeRef.revision} payload failed RegularGrid validation.`,
    { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
  )
}

function computeTargetBaselineStatus(
  store: WorkspaceStore,
  target: ArtifactRef | null,
): CommentTargetBaselineStatus {
  if (!target) {
    return CommentTargetBaselineStatusSchema.parse({
      pinnedTarget: null,
      currentApprovedHead: null,
      latestTargetRevision: null,
      isTargetStale: false,
      isBehindLatest: false,
      staleReason: "NO_TARGET_SEGMENTATION",
    })
  }
  const currentApprovedHead = store.getApprovedHead(target.id)
  const artifact = store.getArtifact(target.id)
  const latestTargetRevision = artifact
    ? { id: artifact.id, revision: artifact.latestRevision }
    : target
  const isBehindLatest =
    latestTargetRevision !== null &&
    latestTargetRevision.revision > target.revision

  let isTargetStale = false
  let staleReason: CommentTargetBaselineStatus["staleReason"] = "CURRENT"
  if (currentApprovedHead !== null) {
    if (currentApprovedHead.revision > target.revision) {
      isTargetStale = true
      staleReason = "APPROVED_HEAD_ADVANCED"
    } else if (currentApprovedHead.revision !== target.revision) {
      isTargetStale = true
      staleReason = "TARGET_NOT_APPROVED_HEAD"
    }
  }

  return CommentTargetBaselineStatusSchema.parse({
    pinnedTarget: target,
    currentApprovedHead,
    latestTargetRevision,
    isTargetStale,
    isBehindLatest,
    staleReason,
  })
}

function resolveAnchorGeometryFromInput(params: {
  readonly grid: RegularGrid
  readonly frameId: string
  readonly anchorInput: SpatialAnchorInput
  readonly observation: CommentObservationRef | null
}): SpatialAnchor {
  const { grid, frameId, anchorInput, observation } = params

  // Frame ID check against volume RegularGrid
  if (frameId !== grid.spatial.frameId) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Comment frameId "${frameId}" does not match volume frameId "${grid.spatial.frameId}".`,
      {
        details: {
          reason: "FRAME_ID_MISMATCH",
          requestedFrameId: frameId,
          volumeFrameId: grid.spatial.frameId,
        },
      },
    )
  }

  // Observation frame & plane basis check
  let obsNormalUnit: Vec3 | undefined
  if (observation !== null) {
    if (observation.frameId !== frameId) {
      throw new CoreStoreError(
        "SPATIAL_MISMATCH",
        `Observation frameId "${observation.frameId}" does not match comment frameId "${frameId}".`,
        {
          details: {
            reason: "OBSERVATION_FRAME_MISMATCH",
            observationFrameId: observation.frameId,
            frameId,
          },
        },
      )
    }
    try {
      obsNormalUnit = computeUnitNormalFromObservationSteps(
        observation.stepULPS,
        observation.stepVLPS,
      )
    } catch (err) {
      rethrowSpatialAsCoreError(err)
    }
  }

  if (anchorInput.kind === "point") {
    let resolvedPointLPS: Vec3
    if (anchorInput.pointPixel !== undefined) {
      if (!observation) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Point anchor using "pointPixel" requires an "observation" mapping (originLPS, stepULPS, stepVLPS, frameId).',
          { details: { reason: "MISSING_OBSERVATION_MAPPING" } },
        )
      }
      const [u, v] = anchorInput.pointPixel
      if (
        u < -0.5 ||
        u > observation.widthPx - 0.5 ||
        v < -0.5 ||
        v > observation.heightPx - 0.5
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `pointPixel [${u}, ${v}] falls outside observation image dimensions ${observation.widthPx}x${observation.heightPx}.`,
          {
            details: {
              reason: "PIXEL_OUT_OF_OBSERVATION_BOUNDS",
              pointPixel: anchorInput.pointPixel,
              widthPx: observation.widthPx,
              heightPx: observation.heightPx,
            },
          },
        )
      }
      const backProjected = pixelToWorldLPS(observation, u, v)
      if (anchorInput.pointLPS !== undefined) {
        const errMm = euclideanDistance3D(backProjected, anchorInput.pointLPS)
        if (errMm > COMMENT_PIXEL_LPS_PARITY_TOLERANCE_MM) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Provided pointLPS disagrees with observation pixel back-projection by ${errMm.toFixed(4)} mm (tolerance ${COMMENT_PIXEL_LPS_PARITY_TOLERANCE_MM} mm).`,
            {
              details: {
                reason: "PIXEL_LPS_MISMATCH",
                errorMm: Number(errMm.toFixed(6)),
                toleranceMm: COMMENT_PIXEL_LPS_PARITY_TOLERANCE_MM,
              },
            },
          )
        }
      }
      resolvedPointLPS = backProjected
    } else {
      resolvedPointLPS = anchorInput.pointLPS!
    }

    let resolved
    try {
      resolved = validateAndResolvePointAnchor(grid, resolvedPointLPS)
    } catch (err) {
      rethrowSpatialAsCoreError(err)
    }
    const voxelSetSha256 = sha256CanonicalJson(resolved.matchedVoxels)
    return {
      kind: "point",
      pointLPS: resolved.pointLPS,
      voxelIjk: resolved.voxelIjk,
      continuousVoxelIjk: resolved.continuousVoxelIjk,
      matchedVoxelCount: 1,
      voxelSetSha256,
    }
  }

  // sliceROI coplanar polygon anchor
  let polygonLPS: Vec3[]
  let normalLPS: Vec3
  let planeOriginLPS: Vec3 | undefined = anchorInput.planeOriginLPS

  if (anchorInput.polygonPixel !== undefined) {
    if (!observation || !obsNormalUnit) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        'sliceROI anchor using "polygonPixel" requires an "observation" mapping (originLPS, stepULPS, stepVLPS, frameId).',
        { details: { reason: "MISSING_OBSERVATION_MAPPING" } },
      )
    }
    const backProjectedPts: Vec3[] = []
    for (let i = 0; i < anchorInput.polygonPixel.length; i += 1) {
      const [u, v] = anchorInput.polygonPixel[i]
      if (
        u < -0.5 ||
        u > observation.widthPx - 0.5 ||
        v < -0.5 ||
        v > observation.heightPx - 0.5
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `polygonPixel[${i}] [${u}, ${v}] falls outside observation image dimensions ${observation.widthPx}x${observation.heightPx}.`,
          {
            details: {
              reason: "PIXEL_OUT_OF_OBSERVATION_BOUNDS",
              vertexIndex: i,
              widthPx: observation.widthPx,
              heightPx: observation.heightPx,
            },
          },
        )
      }
      backProjectedPts.push(pixelToWorldLPS(observation, u, v))
    }

    if (anchorInput.polygonLPS !== undefined) {
      if (anchorInput.polygonLPS.length !== backProjectedPts.length) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          "Provided polygonLPS vertex count disagrees with polygonPixel.",
          { details: { reason: "PIXEL_LPS_MISMATCH" } },
        )
      }
      for (let i = 0; i < backProjectedPts.length; i += 1) {
        const errMm = euclideanDistance3D(
          backProjectedPts[i],
          anchorInput.polygonLPS[i],
        )
        if (errMm > COMMENT_PIXEL_LPS_PARITY_TOLERANCE_MM) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `polygonLPS[${i}] disagrees with observation back-projection by ${errMm.toFixed(4)} mm.`,
            {
              details: {
                reason: "PIXEL_LPS_MISMATCH",
                vertexIndex: i,
                errorMm: Number(errMm.toFixed(6)),
              },
            },
          )
        }
      }
    }

    polygonLPS = backProjectedPts
    normalLPS = anchorInput.normalLPS ?? obsNormalUnit
    planeOriginLPS = anchorInput.planeOriginLPS ?? observation.originLPS
  } else {
    polygonLPS = anchorInput.polygonLPS!
    if (anchorInput.normalLPS === undefined) {
      if (obsNormalUnit) {
        normalLPS = obsNormalUnit
      } else {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'sliceROI anchor with "polygonLPS" requires explicit unit "normalLPS" (or bound "observation").',
          { details: { reason: "MISSING_NORMAL_LPS" } },
        )
      }
    } else {
      normalLPS = anchorInput.normalLPS
    }
  }

  let resolved
  try {
    resolved = validateAndResolveSlicePolygonAnchor(grid, {
      polygonLPS,
      normalLPS,
      ...(planeOriginLPS !== undefined ? { planeOriginLPS } : {}),
    })
  } catch (err) {
    rethrowSpatialAsCoreError(err)
  }

  const voxelSetSha256 = sha256CanonicalJson(resolved.matchedVoxels)
  return {
    kind: "sliceROI",
    planeOriginLPS: resolved.planeOriginLPS,
    normalLPS: resolved.normalLPS,
    polygonLPS: [...resolved.polygonLPS],
    areaMm2: resolved.areaMm2,
    perimeterMm: resolved.perimeterMm,
    ...(resolved.plane !== undefined ? { plane: resolved.plane } : {}),
    ...(resolved.sliceIndex !== undefined
      ? { sliceIndex: resolved.sliceIndex }
      : {}),
    bboxIjk: resolved.bboxIjk,
    matchedVoxelCount: resolved.matchedVoxels.length,
    matchedVoxelsPreview: resolved.matchedVoxels.slice(
      0,
      COMMENT_MATCHED_VOXELS_PREVIEW_LIMIT,
    ),
    voxelSetSha256,
  }
}

function validateRoiIjkInGrid(
  grid: RegularGrid,
  roiIjk: MaskBboxXYZHalfOpen,
): MaskBboxXYZHalfOpen {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const [x0, x1, y0, y1, z0, z1] = roiIjk
  if (
    !(
      0 <= x0 &&
      x0 < x1 &&
      x1 <= nx &&
      0 <= y0 &&
      y0 < y1 &&
      y1 <= ny &&
      0 <= z0 &&
      z0 < z1 &&
      z1 <= nz
    )
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Authorized edit roiIjk [${roiIjk.join(", ")}] falls outside target volume grid [${nx}, ${ny}, ${nz}].`,
      {
        details: {
          reason: "INVALID_ROI_BOUNDS",
          roiIjk,
          dimensionsXYZ: [nx, ny, nz],
        },
      },
    )
  }
  return roiIjk
}

function resolveEditRoiConstraint(params: {
  readonly grid: RegularGrid
  readonly comment: SpatialCommentRecord
  readonly roiInput: CommentEditRoiInput
}): {
  readonly roiIjk: MaskBboxXYZHalfOpen
  readonly roiBoundsLPS: PhysicalBoundsLPS
  readonly roiPolygon: CommentRoiPolygonConstraint | null
} {
  const { grid, comment, roiInput } = params
  const [nx, ny, nz] = grid.dimensionsXYZ
  let effectiveRoiIjk: MaskBboxXYZHalfOpen | null = null
  let effectivePolygon: CommentRoiPolygonConstraint | null = null

  const intersectInto = (candidate: MaskBboxXYZHalfOpen) => {
    const validated = validateRoiIjkInGrid(grid, candidate)
    if (effectiveRoiIjk === null) {
      effectiveRoiIjk = validated
    } else {
      const next = intersectRoiIjk(effectiveRoiIjk, validated)
      if (!next) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Combined edit ROI constraints intersect to an empty region.",
          { details: { reason: "EMPTY_ROI_INTERSECTION" } },
        )
      }
      effectiveRoiIjk = next
    }
  }

  if (roiInput.roiIjk !== undefined) {
    intersectInto(roiInput.roiIjk)
  }

  if (roiInput.roiBoundsLPS !== undefined) {
    try {
      const box = computeRoiIjkFromPhysicalBoundsLPS(grid, roiInput.roiBoundsLPS)
      intersectInto(box)
    } catch (err) {
      rethrowSpatialAsCoreError(err)
    }
  }

  if (roiInput.roiSlicePolygon !== undefined) {
    const polySpec = roiInput.roiSlicePolygon
    let validatedPoly
    try {
      validatedPoly = validateAndResolveSlicePolygonAnchor(grid, {
        polygonLPS: polySpec.polygonLPS,
        normalLPS: polySpec.normalLPS,
        ...(polySpec.planeOriginLPS !== undefined
          ? { planeOriginLPS: polySpec.planeOriginLPS }
          : {}),
      })
    } catch (err) {
      rethrowSpatialAsCoreError(err)
    }

    const sliceAxis =
      polySpec.plane === "axial" ? 2 : polySpec.plane === "coronal" ? 1 : 0
    const axisDim = grid.dimensionsXYZ[sliceAxis]
    const sliceRange: [number, number] = polySpec.sliceRange ?? [
      polySpec.sliceIndex,
      polySpec.sliceIndex + 1,
    ]
    if (
      sliceRange[0] < 0 ||
      sliceRange[1] > axisDim ||
      sliceRange[1] <= sliceRange[0]
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `roiSlicePolygon sliceRange [${sliceRange.join(", ")}] is out of bounds for ${polySpec.plane} depth ${axisDim}.`,
        { details: { reason: "INVALID_ROI_BOUNDS", sliceRange } },
      )
    }

    const box: MaskBboxXYZHalfOpen = [...validatedPoly.bboxIjk]
    if (sliceAxis === 0) {
      box[0] = sliceRange[0]
      box[1] = sliceRange[1]
    } else if (sliceAxis === 1) {
      box[2] = sliceRange[0]
      box[3] = sliceRange[1]
    } else {
      box[4] = sliceRange[0]
      box[5] = sliceRange[1]
    }
    intersectInto(box)
    effectivePolygon = {
      plane: polySpec.plane,
      sliceRange,
      planeOriginLPS: validatedPoly.planeOriginLPS,
      normalLPS: validatedPoly.normalLPS,
      polygonLPS: [...validatedPoly.polygonLPS],
    }
  }

  if (roiInput.useAnchorRoi === true || roiInput.roiMarginMm !== undefined) {
    if (comment.anchor.kind === "sliceROI") {
      if (roiInput.roiMarginMm !== undefined) {
        const baseBounds = computePhysicalBoundsLPSForRoiIjk(
          grid,
          comment.anchor.bboxIjk,
        )
        const margin = roiInput.roiMarginMm
        const expanded = computeRoiIjkFromPhysicalBoundsLPS(grid, {
          minLPS: [
            baseBounds.minLPS[0] - margin,
            baseBounds.minLPS[1] - margin,
            baseBounds.minLPS[2] - margin,
          ],
          maxLPS: [
            baseBounds.maxLPS[0] + margin,
            baseBounds.maxLPS[1] + margin,
            baseBounds.maxLPS[2] + margin,
          ],
        })
        intersectInto(expanded)
      } else {
        intersectInto(comment.anchor.bboxIjk)
        if (
          comment.anchor.plane !== undefined &&
          comment.anchor.sliceIndex !== undefined
        ) {
          effectivePolygon = {
            plane: comment.anchor.plane,
            sliceRange: [
              comment.anchor.sliceIndex,
              comment.anchor.sliceIndex + 1,
            ],
            planeOriginLPS: comment.anchor.planeOriginLPS,
            normalLPS: comment.anchor.normalLPS,
            polygonLPS: [...comment.anchor.polygonLPS],
          }
        }
      }
    } else {
      // Point anchor
      const margin = roiInput.roiMarginMm
      if (margin === undefined) {
        if (effectiveRoiIjk === null) {
          // Single-voxel ROI around point anchor
          const [vx, vy, vz] = comment.anchor.voxelIjk
          intersectInto([vx, vx + 1, vy, vy + 1, vz, vz + 1])
        }
      } else {
        const p = comment.anchor.pointLPS
        const minLPS: Vec3 = [p[0] - margin, p[1] - margin, p[2] - margin]
        const maxLPS: Vec3 = [p[0] + margin, p[1] + margin, p[2] + margin]
        // Clamp physical box to grid voxel bounds cleanly
        const corners: Vec3[] = []
        for (const cx of [minLPS[0], maxLPS[0]]) {
          for (const cy of [minLPS[1], maxLPS[1]]) {
            for (const cz of [minLPS[2], maxLPS[2]]) {
              corners.push(worldLPSToVoxel(grid, [cx, cy, cz]))
            }
          }
        }
        const x0 = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[0])) + 0.5))
        const x1 = Math.min(nx, Math.ceil(Math.max(...corners.map((c) => c[0])) + 0.5))
        const y0 = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[1])) + 0.5))
        const y1 = Math.min(ny, Math.ceil(Math.max(...corners.map((c) => c[1])) + 0.5))
        const z0 = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[2])) + 0.5))
        const z1 = Math.min(nz, Math.ceil(Math.max(...corners.map((c) => c[2])) + 0.5))
        intersectInto([
          x0,
          Math.max(x0 + 1, x1),
          y0,
          Math.max(y0 + 1, y1),
          z0,
          Math.max(z0 + 1, z1),
        ])
      }
    }
  }

  if (effectiveRoiIjk === null) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      'Intent "edit" requires a valid non-empty physical ROI.',
      { details: { reason: "INVALID_ROI_BOUNDS" } },
    )
  }

  const roiBoundsLPS = computePhysicalBoundsLPSForRoiIjk(grid, effectiveRoiIjk)
  return {
    roiIjk: effectiveRoiIjk,
    roiBoundsLPS,
    roiPolygon: effectivePolygon,
  }
}

// =============================================================================
// Shared Scoped Comment Grant Enforcement (AC2, AC3, D03 Auth-Before-Idempotency)
// =============================================================================

export interface EffectiveEditGrantScope {
  readonly grant: CommentGrantRecord
  readonly effectiveAllowedSegments: readonly string[]
  readonly effectiveRoiIjk: MaskBboxXYZHalfOpen
  readonly effectiveRoiPolygon: CommentRoiPolygonConstraint | null
}

function resolveCombinedGrantId(params: {
  readonly principal: AuthPrincipal
  readonly inputCommentGrantId?: unknown
  readonly draftCommentGrantId?: string
}): string | null {
  const candidates: Array<{ source: string; id: string }> = []
  if (
    typeof params.principal.commentGrantId === "string" &&
    params.principal.commentGrantId.trim().length > 0
  ) {
    candidates.push({
      source: "principal",
      id: params.principal.commentGrantId.trim(),
    })
  }
  if (
    typeof params.inputCommentGrantId === "string" &&
    params.inputCommentGrantId.trim().length > 0
  ) {
    const parsed = SafeIdSchema.safeParse(params.inputCommentGrantId.trim())
    if (parsed.success) {
      candidates.push({ source: "input", id: parsed.data })
    }
  }
  if (
    typeof params.draftCommentGrantId === "string" &&
    params.draftCommentGrantId.trim().length > 0
  ) {
    candidates.push({ source: "draft", id: params.draftCommentGrantId.trim() })
  }

  if (candidates.length === 0) return null
  const first = candidates[0]
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].id !== first.id) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Conflicting commentGrantId across ${first.source} ("${first.id}") and ${candidates[i].source} ("${candidates[i].id}"); scoped principals cannot escape their assigned comment grant.`,
        {
          details: {
            reason: "COMMENT_GRANT_MISMATCH",
            grantIds: candidates.map((c) => c.id),
          },
        },
      )
    }
  }
  return first.id
}

/**
 * Enforces spatial comment grant authorization STRICTLY BEFORE Step 2 idempotency
 * lookup (D03) for write, observe, and reply operations.
 */
export function assertCommentGrantAuthorizedInAuthHook(params: {
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId: string | undefined
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
  readonly operationId: string
  readonly operationKind: "write" | "observe" | "reply"
  readonly rawCommentGrantId?: unknown
  readonly rawDraftId?: unknown
  readonly rawCommentId?: unknown
  readonly rawCandidate?: unknown
  readonly rawReviewId?: unknown
  readonly targetSegmentIds?: readonly string[]
}): CommentGrantRecord | null {
  if (params.projectId === undefined) return null
  let draftGrantId: string | undefined
  let store: WorkspaceStore | null = null
  const getStore = () => {
    if (!store) store = params.resolveStore(params.workspaceId)
    return store
  }

  if (typeof params.rawDraftId === "string" && params.rawDraftId.trim().length > 0) {
    const parsedDraft = SafeIdSchema.safeParse(params.rawDraftId.trim())
    if (parsedDraft.success) {
      const draft = getStore().getDraft(parsedDraft.data)
      if (draft && draft.projectId === params.projectId && draft.commentGrantId) {
        draftGrantId = draft.commentGrantId
      }
    }
  }

  const grantId = resolveCombinedGrantId({
    principal: params.principal,
    inputCommentGrantId: params.rawCommentGrantId,
    draftCommentGrantId: draftGrantId,
  })
  if (!grantId) return null

  const grant = getStore().getCommentGrant(grantId)
  if (!grant) {
    throw new CoreStoreError(
      params.principal.commentGrantId ? "PERMISSION_DENIED" : "RESOURCE_NOT_FOUND",
      `Comment authorization grant "${grantId}" does not exist.`,
      {
        details: {
          reason: "COMMENT_GRANT_NOT_FOUND",
          grantId,
        },
      },
    )
  }

  if (grant.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment grant "${grantId}" does not belong to project "${params.projectId}".`,
      {
        details: {
          reason: "CROSS_PROJECT_GRANT",
          grantId,
          projectId: params.projectId,
        },
      },
    )
  }

  if (grant.status !== "active") {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment grant "${grantId}" has status "${grant.status}" and is no longer active.`,
      {
        details: {
          reason: "COMMENT_GRANT_INACTIVE",
          grantId,
          status: grant.status,
        },
      },
    )
  }

  if (params.operationKind === "write") {
    if (grant.intent !== "edit" || !grant.allowMaskWrite) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Operation "${params.operationId}" is forbidden under comment grant "${grantId}" (intent="${grant.intent}"); intent "ask" permits only observation and replies with zero mask writes.`,
        {
          details: {
            reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
            grantId,
            commentId: grant.commentId,
            intent: grant.intent,
            operationId: params.operationId,
          },
          suggestions: [
            'Issue an explicit comment.send(intent="edit") with allowedSegments and physical ROI before attempting mask writes.',
          ],
        },
      )
    }

    if (
      params.operationId === "history.restore" ||
      !grant.allowedOperations.includes(params.operationId)
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Operation "${params.operationId}" is not permitted under comment grant "${grantId}" (intent="${grant.intent}").`,
        {
          details: {
            reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
            grantId,
            commentId: grant.commentId,
            intent: grant.intent,
            operationId: params.operationId,
            allowedOperations: grant.allowedOperations,
          },
        },
      )
    }

    if (params.targetSegmentIds && params.targetSegmentIds.length > 0) {
      const grantSegSet = new Set(grant.allowedSegments)
      for (const segId of params.targetSegmentIds) {
        if (!grantSegSet.has(segId)) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Segment "${segId}" is outside comment edit grant "${grantId}" allowedSegments [${grant.allowedSegments.join(", ")}].`,
            {
              details: {
                reason: "SEGMENT_NOT_AUTHORIZED",
                grantId,
                segmentId: segId,
                allowedSegments: grant.allowedSegments,
              },
            },
          )
        }
      }
    }
  } else if (params.operationKind === "reply") {
    if (
      typeof params.rawCommentId === "string" &&
      params.rawCommentId.trim() !== grant.commentId
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment grant "${grantId}" is bound to comment "${grant.commentId}", not "${params.rawCommentId}".`,
        {
          details: {
            reason: "COMMENT_GRANT_MISMATCH",
            grantId,
            expectedCommentId: grant.commentId,
          },
        },
      )
    }
    if (
      grant.intent === "ask" &&
      (params.rawCandidate !== undefined || params.rawReviewId !== undefined)
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment grant "${grantId}" (intent="ask") forbids attaching a candidate revision or reviewId; only observation replies are permitted.`,
        {
          details: {
            reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
            grantId,
            intent: grant.intent,
          },
        },
      )
    }
  }

  return grant
}

/**
 * Runtime enforcement for edit operations executing under a comment edit grant:
 * - Verifies grant is active and intent === "edit"
 * - Re-checks live approvedHead baseline against grant.baseApprovedAtGrant (AC3 stale baseline check!)
 * - Computes effective intersection of allowedSegments and roiIjk + roiPolygon
 */
export function resolveAndEnforceEditGrantScope(params: {
  readonly store: WorkspaceStore
  readonly principal: AuthPrincipal
  readonly projectId: string
  readonly operationId: string
  readonly inputCommentGrantId?: string
  readonly draftCommentGrantId?: string
  readonly targetArtifactId?: string
  readonly targetBaseRef?: ArtifactRef
  readonly inputAllowedSegmentIds?: readonly string[]
  readonly inputRoiIjk?: MaskBboxXYZHalfOpen
  readonly targetSegmentIds?: readonly string[]
}): EffectiveEditGrantScope | null {
  const grantId = resolveCombinedGrantId({
    principal: params.principal,
    inputCommentGrantId: params.inputCommentGrantId,
    draftCommentGrantId: params.draftCommentGrantId,
  })
  if (!grantId) return null

  const grant = params.store.getCommentGrant(grantId)
  if (!grant) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Comment authorization grant "${grantId}" does not exist.`,
      { details: { reason: "COMMENT_GRANT_NOT_FOUND", grantId } },
    )
  }
  if (grant.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment grant "${grantId}" does not belong to project "${params.projectId}".`,
      { details: { reason: "CROSS_PROJECT_GRANT", grantId } },
    )
  }
  if (grant.status !== "active") {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment grant "${grantId}" is not active (status="${grant.status}").`,
      { details: { reason: "COMMENT_GRANT_INACTIVE", grantId } },
    )
  }
  if (grant.intent !== "edit" || !grant.allowMaskWrite || !grant.target || !grant.roiIjk) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Operation "${params.operationId}" is forbidden under comment grant "${grantId}" (intent="${grant.intent}").`,
      {
        details: {
          reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
          grantId,
          intent: grant.intent,
          operationId: params.operationId,
        },
      },
    )
  }

  // Verify target artifact matches grant.target
  if (
    params.targetArtifactId !== undefined &&
    params.targetArtifactId !== grant.target.id
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment edit grant "${grantId}" targets segmentation "${grant.target.id}", not "${params.targetArtifactId}".`,
      {
        details: {
          reason: "GRANT_TARGET_MISMATCH",
          grantId,
          grantTarget: grant.target,
          requestedArtifactId: params.targetArtifactId,
        },
      },
    )
  }
  if (
    params.targetBaseRef !== undefined &&
    (params.targetBaseRef.id !== grant.target.id ||
      params.targetBaseRef.revision !== grant.target.revision)
  ) {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft base ${params.targetBaseRef.id}@${params.targetBaseRef.revision} does not match comment edit grant target ${grant.target.id}@${grant.target.revision}.`,
      {
        details: {
          reason: "STALE_COMMENT_BASELINE",
          grantId,
          grantTarget: grant.target,
          requestedBase: params.targetBaseRef,
        },
      },
    )
  }

  // AC3 Stale Baseline Re-Check: compare live approvedHead against baseApprovedAtGrant BEFORE any mutation!
  const currentApprovedHead = params.store.getApprovedHead(grant.target.id)
  const expectedApprovedRev = grant.baseApprovedAtGrant?.revision ?? null
  const liveApprovedRev = currentApprovedHead?.revision ?? null
  if (liveApprovedRev !== expectedApprovedRev) {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Comment edit grant "${grantId}" is stale: approvedHead for "${grant.target.id}" advanced from ${grant.baseApprovedAtGrant ? `${grant.baseApprovedAtGrant.id}@${grant.baseApprovedAtGrant.revision}` : "null"} to ${currentApprovedHead ? `${currentApprovedHead.id}@${currentApprovedHead.revision}` : "null"}. Re-confirm the current baseline before editing.`,
      {
        details: {
          reason: "STALE_COMMENT_BASELINE",
          grantId,
          commentId: grant.commentId,
          pinnedTarget: grant.target,
          baseApprovedAtGrant: grant.baseApprovedAtGrant,
          currentApprovedHead,
        },
        suggestions: [
          "Inspect the comment and current approvedHead, then re-issue comment.send(intent='edit') pinned to the latest baseline.",
        ],
      },
    )
  }

  // Compute strict intersection of allowedSegments across grant, principal, and optional input
  let allowedSet = new Set<string>(grant.allowedSegments)
  const principalSegs = getPrincipalAllowedSegments(params.principal)
  if (principalSegs !== null) {
    const pSet = new Set(principalSegs)
    allowedSet = new Set([...allowedSet].filter((s) => pSet.has(s)))
  }
  if (params.inputAllowedSegmentIds !== undefined) {
    const iSet = new Set(params.inputAllowedSegmentIds)
    allowedSet = new Set([...allowedSet].filter((s) => iSet.has(s)))
  }
  if (params.targetSegmentIds) {
    for (const segId of params.targetSegmentIds) {
      if (!allowedSet.has(segId)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Segment "${segId}" is not authorized under comment edit grant "${grantId}".`,
          {
            details: {
              reason: "SEGMENT_NOT_AUTHORIZED",
              grantId,
              segmentId: segId,
              allowedSegments: [...allowedSet],
            },
          },
        )
      }
    }
  }

  // Compute strict intersection of roiIjk across grant and optional input
  let effectiveRoiIjk: MaskBboxXYZHalfOpen = grant.roiIjk
  if (params.inputRoiIjk !== undefined) {
    const intersected = intersectRoiIjk(grant.roiIjk, params.inputRoiIjk)
    if (!intersected) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Requested roiIjk [${params.inputRoiIjk.join(", ")}] does not overlap authorized comment edit ROI [${grant.roiIjk.join(", ")}].`,
        {
          details: {
            reason: "STROKE_OUT_OF_ROI",
            grantId,
            grantRoiIjk: grant.roiIjk,
            requestedRoiIjk: params.inputRoiIjk,
          },
        },
      )
    }
    effectiveRoiIjk = intersected
  }

  return {
    grant,
    effectiveAllowedSegments: [...allowedSet],
    effectiveRoiIjk,
    effectiveRoiPolygon: grant.roiPolygon,
  }
}

function assertDeliveryAuthorizedInAuthHook(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawDeliveryId: unknown
  readonly actionVerb: string
  readonly requireDispatchCapabilities?: boolean
}): CommentGrantRecord | null {
  if (typeof params.rawDeliveryId !== "string") return null
  const parsedId = SafeIdSchema.safeParse(params.rawDeliveryId.trim())
  if (!parsedId.success) return null
  const grant = params.store.getCommentGrantByDeliveryId(parsedId.data)
  if (!grant) return null
  if (grant.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment delivery "${grant.deliveryId}" does not belong to project "${params.projectId}".`,
      {
        details: {
          reason: "CROSS_PROJECT_DELIVERY",
          deliveryId: grant.deliveryId,
          projectId: params.projectId,
        },
      },
    )
  }
  if (
    typeof params.principal.commentGrantId === "string" &&
    params.principal.commentGrantId.trim().length > 0 &&
    params.principal.commentGrantId.trim() !== grant.grantId
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${params.principal.actorId}" is scoped to comment grant "${params.principal.commentGrantId.trim()}" and cannot ${params.actionVerb} delivery "${grant.deliveryId}" (grant "${grant.grantId}").`,
      {
        details: {
          reason: "COMMENT_GRANT_MISMATCH",
          deliveryId: grant.deliveryId,
          grantId: grant.grantId,
          principalGrantId: params.principal.commentGrantId.trim(),
        },
      },
    )
  }
  if (grant.allowedSegments.length > 0) {
    assertSegmentsAllowedForPrincipal(
      params.principal,
      grant.allowedSegments,
      params.actionVerb,
    )
  }
  const comment = params.store.getComment(grant.commentId)
  if (comment && comment.segmentIds.length > 0) {
    assertSegmentsAllowedForPrincipal(
      params.principal,
      comment.segmentIds,
      params.actionVerb,
    )
  }
  if (params.requireDispatchCapabilities) {
    if (grant.intent === "ask") {
      if (!hasPrincipalPermission(params.principal, SERVICE_PERMISSIONS.ARTIFACT_READ)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${params.principal.actorId}" lacks "${SERVICE_PERMISSIONS.ARTIFACT_READ}" required to manage an "ask" delivery.`,
          {
            details: {
              reason: "CAPABILITY_ESCALATION_FORBIDDEN",
              requiredPermission: SERVICE_PERMISSIONS.ARTIFACT_READ,
              intent: "ask",
              deliveryId: grant.deliveryId,
            },
          },
        )
      }
    } else if (grant.intent === "edit") {
      for (const reqPerm of [
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      ]) {
        if (!hasPrincipalPermission(params.principal, reqPerm)) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Principal "${params.principal.actorId}" lacks "${reqPerm}" required to manage an "edit" delivery.`,
            {
              details: {
                reason: "CAPABILITY_ESCALATION_FORBIDDEN",
                requiredPermission: reqPerm,
                intent: "edit",
                deliveryId: grant.deliveryId,
              },
            },
          )
        }
      }
    }
  }
  return grant
}

function assertRevisionSegmentsAuthorizedForPrincipal(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly rev: RevisionRecord
  readonly actionVerb: string
}): void {
  const { principal, store, rev, actionVerb } = params
  if (getPrincipalAllowedSegments(principal) === null) return

  const failClosed = () => {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" cannot ${actionVerb} ${rev.kind} ${rev.id}@${rev.revision} because its segment scope could not be verified.`,
      {
        details: {
          reason: "UNRECOGNIZED_SEGMENT_SCOPE",
          artifactId: rev.id,
          revision: rev.revision,
          kind: rev.kind,
        },
      },
    )
  }

  if (rev.kind === "segmentation") {
    const parsed = SegmentationPayloadSchema.safeParse(rev.payload)
    if (!parsed.success) {
      failClosed()
      return
    }
    assertSegmentsAllowedForPrincipal(
      principal,
      parsed.data.segments.map((s) => s.segmentId),
      actionVerb,
    )
    return
  }

  if (rev.kind === "mesh") {
    const parsed = MeshPayloadSchema.safeParse(rev.payload)
    if (!parsed.success) {
      failClosed()
      return
    }
    assertSegmentsAllowedForPrincipal(
      principal,
      [parsed.data.segmentId],
      actionVerb,
    )
    return
  }

  if (rev.kind === "measurement") {
    const volMeas = MeasurementPayloadSchema.safeParse(rev.payload)
    if (volMeas.success) {
      assertSegmentsAllowedForPrincipal(
        principal,
        volMeas.data.segments.map((s) => s.segmentId),
        actionVerb,
      )
      return
    }

    const compMeas = ComponentsMeasurementPayloadSchema.safeParse(rev.payload)
    if (compMeas.success) {
      assertSegmentsAllowedForPrincipal(
        principal,
        [compMeas.data.sourceSegmentId],
        actionVerb,
      )
      return
    }

    const distMeas = DistanceMeasurementPayloadSchema.safeParse(rev.payload)
    if (distMeas.success) {
      const segIds = new Set<string>()
      for (const ep of [distMeas.data.endpointA, distMeas.data.endpointB]) {
        if (ep.segmentId) segIds.add(ep.segmentId)
        if (ep.sourceKind === "mesh" && ep.sourceArtifact) {
          const meshRev = store.getRevision(ep.sourceArtifact)
          if (meshRev && meshRev.kind === "mesh") {
            const mp = MeshPayloadSchema.safeParse(meshRev.payload)
            if (!mp.success) {
              failClosed()
              return
            }
            segIds.add(mp.data.segmentId)
          }
        }
      }
      for (const src of distMeas.data.sourceProvenance) {
        if (src.segmentId) segIds.add(src.segmentId)
      }
      if (segIds.size > 0) {
        assertSegmentsAllowedForPrincipal(principal, [...segIds], actionVerb)
      }
      return
    }

    const splitMeas = SplitByPlaneMeasurementPayloadSchema.safeParse(rev.payload)
    if (splitMeas.success) {
      const segIds = [
        ...new Set([
          splitMeas.data.sourceSegmentId,
          splitMeas.data.positiveOutput.segmentId,
          splitMeas.data.negativeOutput.segmentId,
        ]),
      ]
      assertSegmentsAllowedForPrincipal(principal, segIds, actionVerb)
      return
    }

    const algMeas = AlgorithmMeasurementPayloadSchema.safeParse(rev.payload)
    if (algMeas.success) {
      if (algMeas.data.segmentId) {
        assertSegmentsAllowedForPrincipal(
          principal,
          [algMeas.data.segmentId],
          actionVerb,
        )
        return
      }
      if (algMeas.data.sourceSegmentation !== null) {
        const srcRev = store.getRevision(algMeas.data.sourceSegmentation)
        if (!srcRev) {
          failClosed()
          return
        }
        assertRevisionSegmentsAuthorizedForPrincipal({
          principal,
          store,
          rev: srcRev,
          actionVerb,
        })
      }
      return
    }

    // Fail closed on unrecognized measurement payload when principal.allowedSegments is restricted
    failClosed()
  }
}

function assertReviewSegmentsAuthorizedForPrincipal(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly review: ReviewRequestRecord
  readonly actionVerb: string
}): void {
  if (getPrincipalAllowedSegments(params.principal) === null) return
  const candRev = params.store.getRevision(params.review.candidate)
  if (!candRev) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${params.principal.actorId}" cannot ${params.actionVerb} review "${params.review.reviewId}" because its candidate segment scope could not be verified.`,
      {
        details: {
          reason: "UNRECOGNIZED_SEGMENT_SCOPE",
          reviewId: params.review.reviewId,
          artifactId: params.review.candidate.id,
          revision: params.review.candidate.revision,
        },
      },
    )
  }
  assertRevisionSegmentsAuthorizedForPrincipal({
    principal: params.principal,
    store: params.store,
    rev: candRev,
    actionVerb: params.actionVerb,
  })
}

function validateSingleEvidenceRef(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly ref: CommentEvidenceRef
  readonly requireExists: boolean
}): void {
  const { principal, store, projectId, ref, requireExists } = params
  if (ref.kind === "artifact" || ref.kind === "measurement") {
    const rev = store.getRevision(ref.artifact)
    if (!rev) {
      if (requireExists) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Evidence ${ref.kind} ${ref.artifact.id}@${ref.artifact.revision} does not exist.`,
          { details: { reason: "EVIDENCE_NOT_FOUND", artifact: ref.artifact } },
        )
      }
      return
    }
    if (rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Evidence ${ref.kind} ${ref.artifact.id}@${ref.artifact.revision} does not belong to project "${projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_EVIDENCE",
            artifactId: ref.artifact.id,
            revision: ref.artifact.revision,
            projectId,
          },
        },
      )
    }
    assertRevisionSegmentsAuthorizedForPrincipal({
      principal,
      store,
      rev,
      actionVerb: "cite evidence for",
    })
    return
  }

  const assetId =
    ref.kind === "asset" ? ref.assetId : (ref.imageAssetId ?? null)
  if (!assetId) return
  if (requireExists && !store.getAssetMetadata(assetId)) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Evidence asset "${assetId}" does not exist.`,
      { details: { reason: "EVIDENCE_NOT_FOUND", assetId } },
    )
  }
  const ownerProjects = store.getAssetProjectIds(assetId)
  if (ownerProjects.length > 0 && !ownerProjects.includes(projectId)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Evidence asset "${assetId}" does not belong to project "${projectId}".`,
      { details: { reason: "CROSS_PROJECT_EVIDENCE", assetId, projectId } },
    )
  }
  const exportScope = store.getExportAssetScope(assetId)
  if (exportScope && exportScope.segmentIds.length > 0) {
    assertSegmentsAllowedForPrincipal(
      principal,
      exportScope.segmentIds,
      "cite evidence for",
    )
  }
}

function assertEvidenceRefsAuthorizedInAuthHook(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawEvidenceRefs: unknown
}): void {
  if (!Array.isArray(params.rawEvidenceRefs)) return
  for (const item of params.rawEvidenceRefs) {
    const parsed = CommentEvidenceRefSchema.safeParse(item)
    if (!parsed.success) continue
    validateSingleEvidenceRef({
      principal: params.principal,
      store: params.store,
      projectId: params.projectId,
      ref: parsed.data,
      requireExists: false,
    })
  }
}

function validateEvidenceRefsForProject(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly evidenceRefs: readonly CommentEvidenceRef[]
}): void {
  for (const ref of params.evidenceRefs) {
    validateSingleEvidenceRef({
      principal: params.principal,
      store: params.store,
      projectId: params.projectId,
      ref,
      requireExists: true,
    })
  }
}

// =============================================================================
// Registration of Spatial Comment Operations (MS-36 / MS-37 / Plan §10.1–10.3)
// =============================================================================

export function registerBuiltinCommentOperations(
  registry: OperationRegistry,
): OperationRegistry {
  // 1. comment.create (Strictly 'note': zero dispatch, zero model calls, zero mask writes, zero grant)
  registry.register<CommentCreateInput, CommentCreateOutput>({
    id: "comment.create",
    version: "1.0.0",
    description:
      "Creates an immutable spatial comment anchored to a physical LPS point or coplanar slice polygon on a pinned volume/segmentation revision. Strictly saves a 'note' with zero session dispatch, zero model calls, zero mask writes, and zero scoped grants.",
    inputSchema: CommentCreateInputSchema,
    outputSchema: CommentCreateOutputSchema,
    mode: "sync",
    effect: "comment-write",
    permissions: [SERVICE_PERMISSIONS.COMMENT_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as {
        volume?: unknown
        target?: unknown
        segmentId?: unknown
        segmentIds?: unknown
      }
      const store = resolveStore(workspaceId)
      const parsedVol = ArtifactRefSchema.safeParse(raw.volume)
      if (parsedVol.success) {
        const rev = store.getRevision(parsedVol.data)
        if (rev && rev.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Volume ${parsedVol.data.id}@${parsedVol.data.revision} does not belong to project "${projectId}".`,
            { details: { projectId, artifactId: parsedVol.data.id } },
          )
        }
      }
      const parsedTarget = ArtifactRefSchema.safeParse(raw.target)
      if (parsedTarget.success) {
        const rev = store.getRevision(parsedTarget.data)
        if (rev && rev.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Target segmentation ${parsedTarget.data.id}@${parsedTarget.data.revision} does not belong to project "${projectId}".`,
            { details: { projectId, artifactId: parsedTarget.data.id } },
          )
        }
      }
      const requestedSegs: string[] = []
      if (typeof raw.segmentId === "string" && raw.segmentId.trim().length > 0) {
        requestedSegs.push(raw.segmentId.trim())
      }
      if (Array.isArray(raw.segmentIds)) {
        for (const s of raw.segmentIds) {
          if (typeof s === "string" && s.trim().length > 0) {
            requestedSegs.push(s.trim())
          }
        }
      }
      if (requestedSegs.length > 0) {
        assertSegmentsAllowedForPrincipal(principal, requestedSegs, "comment on")
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.create" requires projectId and idempotencyKey.',
        )
      }
      const projectId = ctx.projectId
      const volumeGrid = loadPinnedVolumeGridForComment(
        ctx.store,
        projectId,
        input.volume,
      )

      // Deduplicate & normalize segmentIds
      const segIdSet = new Set<string>()
      if (input.segmentId) segIdSet.add(input.segmentId)
      for (const s of input.segmentIds ?? []) segIdSet.add(s)
      const normalizedSegmentIds = [...segIdSet]

      if (normalizedSegmentIds.length > 0 && !input.target) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Specifying "segmentId" or "segmentIds" requires binding a pinned "target" segmentation revision.',
          { details: { reason: "MISSING_TARGET_SEGMENTATION" } },
        )
      }

      if (input.target) {
        const { segPayload } = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.target,
        )
        const cmp = compareGrids(
          volumeGrid,
          segPayload.regularGrid,
          DEFAULT_GEOMETRY_TOLERANCE_MM,
        )
        if (
          !cmp.sameFrame ||
          !cmp.sameDimensions ||
          cmp.maxAffineDiffMm > DEFAULT_GEOMETRY_TOLERANCE_MM
        ) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Target segmentation ${input.target.id}@${input.target.revision} grid does not match volume ${input.volume.id}@${input.volume.revision}.`,
            {
              details: {
                reason: "VOLUME_SEGMENTATION_GRID_MISMATCH",
                relation: cmp.relation,
                sameFrame: cmp.sameFrame,
                sameDimensions: cmp.sameDimensions,
                maxAffineDiffMm: cmp.maxAffineDiffMm,
              },
            },
          )
        }
        const validSegs = new Set(segPayload.segments.map((s) => s.segmentId))
        for (const segId of normalizedSegmentIds) {
          if (!validSegs.has(segId)) {
            throw new CoreStoreError(
              "RESOURCE_NOT_FOUND",
              `Segment "${segId}" does not exist in segmentation ${input.target.id}@${input.target.revision}.`,
              { details: { reason: "SEGMENT_NOT_FOUND", segmentId: segId } },
            )
          }
        }
      }

      // Strict geometric validation + observation pixel->LPS back-projection + canonical voxel hash
      const anchor = resolveAnchorGeometryFromInput({
        grid: volumeGrid,
        frameId: input.frameId,
        anchorInput: input.anchor,
        observation: input.observation ?? null,
      })

      const baselineStatus = computeTargetBaselineStatus(
        ctx.store,
        input.target ?? null,
      )

      // authorId ALWAYS derived strictly from ctx.principal.actorId (ignoring any spoofed payload fields!)
      const created = ctx.store.createComment({
        projectId,
        commentId: input.commentId,
        volume: input.volume,
        target: input.target ?? null,
        segmentIds: normalizedSegmentIds,
        frameId: input.frameId,
        anchor,
        observation: input.observation ?? null,
        message: input.message,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: (comment, sideEffects) => ({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          comment,
          grant: null,
          baselineStatus,
          sideEffects,
        }),
      })

      return {
        kind: "sync-with-receipt",
        output: CommentCreateOutputSchema.parse(created.output),
        receipt: created.receipt,
        replayed: created.replayed,
      }
    },
  })

  // 2. comment.send (Explicit 'ask' or 'edit' scoped grant; never expands caller capabilities)
  registry.register<CommentSendInput, CommentSendOutput>({
    id: "comment.send",
    version: "1.0.0",
    description:
      "Explicitly dispatches an existing spatial comment with intent 'ask' (read/observation + reply only; mask writes strictly forbidden) or 'edit' (pinned allowedSegments + physical ROI strictly within caller permissions and verified against live baseline).",
    inputSchema: CommentSendInputSchema,
    outputSchema: CommentSendOutputSchema,
    mode: "sync",
    effect: "comment-write",
    permissions: [SERVICE_PERMISSIONS.COMMENT_DISPATCH],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as {
        commentId?: unknown
        intent?: unknown
        allowedSegments?: unknown
        editBase?: unknown
      }

      // Capability containment: caller CANNOT mint a grant exceeding their own permissions!
      if (raw.intent === "ask") {
        if (!hasPrincipalPermission(principal, SERVICE_PERMISSIONS.ARTIFACT_READ)) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Principal "${principal.actorId}" lacks "${SERVICE_PERMISSIONS.ARTIFACT_READ}" required to dispatch an "ask" observation grant.`,
            {
              details: {
                reason: "CAPABILITY_ESCALATION_FORBIDDEN",
                requiredPermission: SERVICE_PERMISSIONS.ARTIFACT_READ,
                intent: "ask",
              },
            },
          )
        }
      } else if (raw.intent === "edit") {
        for (const reqPerm of [
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        ]) {
          if (!hasPrincipalPermission(principal, reqPerm)) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Principal "${principal.actorId}" lacks "${reqPerm}" required to dispatch an "edit" grant; comment intent cannot expand caller capabilities.`,
              {
                details: {
                  reason: "CAPABILITY_ESCALATION_FORBIDDEN",
                  requiredPermission: reqPerm,
                  intent: "edit",
                },
              },
            )
          }
        }
        if (Array.isArray(raw.allowedSegments)) {
          const segs = raw.allowedSegments.filter(
            (s): s is string => typeof s === "string" && s.trim().length > 0,
          )
          assertSegmentsAllowedForPrincipal(principal, segs, "grant edit on")
        }
      }

      const store = resolveStore(workspaceId)
      if (typeof raw.commentId === "string") {
        const parsedId = SafeIdSchema.safeParse(raw.commentId)
        if (parsedId.success) {
          const comment = store.getComment(parsedId.data)
          if (comment) {
            if (comment.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Spatial comment "${comment.commentId}" does not belong to project "${projectId}".`,
                { details: { commentId: comment.commentId, projectId } },
              )
            }
            if (comment.segmentIds.length > 0) {
              assertSegmentsAllowedForPrincipal(
                principal,
                comment.segmentIds,
                "dispatch comment for",
              )
            }
          }
        }
      }

      const parsedEditBase = ArtifactRefSchema.safeParse(raw.editBase)
      if (parsedEditBase.success) {
        const rev = store.getRevision(parsedEditBase.data)
        if (rev && rev.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `editBase ${parsedEditBase.data.id}@${parsedEditBase.data.revision} does not belong to project "${projectId}".`,
            { details: { projectId, artifactId: parsedEditBase.data.id } },
          )
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.send" requires projectId and idempotencyKey.',
        )
      }
      const projectId = ctx.projectId
      const comment = ctx.store.getComment(input.commentId)
      if (!comment) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${input.commentId}" does not exist.`,
          { details: { commentId: input.commentId } },
        )
      }
      if (comment.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${input.commentId}" does not belong to project "${projectId}".`,
          { details: { commentId: input.commentId, projectId } },
        )
      }

      if (input.intent === "ask") {
        const baselineStatus = computeTargetBaselineStatus(
          ctx.store,
          comment.target,
        )
        const created = ctx.store.createCommentGrant({
          projectId,
          commentId: comment.commentId,
          grantId: input.grantId,
          deliveryId: input.deliveryId,
          intent: "ask",
          targetSessionId: input.targetSessionId ?? null,
          target: comment.target,
          baseApprovedAtGrant: baselineStatus.currentApprovedHead,
          allowedSegments: [],
          roiIjk: null,
          roiBoundsLPS: null,
          roiPolygon: null,
          allowedOperations: ASK_ALLOWED_OPERATIONS,
          allowMaskWrite: false,
          allowDraftCreate: false,
          allowSubmitReview: false,
          note: input.note,
          actorId: ctx.principal.actorId,
          idempotencyKey: ctx.idempotencyKey,
          inputHash: ctx.inputHash,
          operationVersion: "1.0.0",
          buildOutput: (updatedComment, grant, delivery, sideEffects) => ({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            comment: updatedComment,
            grant,
            delivery,
            baselineStatus,
            sideEffects,
          }),
        })
        return {
          kind: "sync-with-receipt",
          output: CommentSendOutputSchema.parse(created.output),
          receipt: created.receipt,
          replayed: created.replayed,
        }
      }

      // intent === "edit"
      const effectiveTarget = input.editBase ?? comment.target
      if (!effectiveTarget) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Intent "edit" requires a pinned target segmentation (on the comment or via "editBase").',
          { details: { reason: "MISSING_TARGET_SEGMENTATION" } },
        )
      }
      if (comment.target && input.editBase && input.editBase.id !== comment.target.id) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `editBase artifact "${input.editBase.id}" must match comment target artifact "${comment.target.id}".`,
          { details: { reason: "GRANT_TARGET_MISMATCH" } },
        )
      }

      const volumeGrid = loadPinnedVolumeGridForComment(
        ctx.store,
        projectId,
        comment.volume,
      )
      const { segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        effectiveTarget,
      )
      const cmp = compareGrids(
        volumeGrid,
        segPayload.regularGrid,
        DEFAULT_GEOMETRY_TOLERANCE_MM,
      )
      if (
        !cmp.sameFrame ||
        !cmp.sameDimensions ||
        cmp.maxAffineDiffMm > DEFAULT_GEOMETRY_TOLERANCE_MM
      ) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          `Target segmentation ${effectiveTarget.id}@${effectiveTarget.revision} grid does not match comment volume grid.`,
          { details: { reason: "VOLUME_SEGMENTATION_GRID_MISMATCH" } },
        )
      }

      // AC3 Stale Baseline Re-Check before authorizing edits!
      const liveApprovedHead = ctx.store.getApprovedHead(effectiveTarget.id)
      if (input.expectedApprovedHead !== undefined) {
        const expRev = input.expectedApprovedHead?.revision ?? null
        const liveRev = liveApprovedHead?.revision ?? null
        if (
          expRev !== liveRev ||
          (input.expectedApprovedHead &&
            liveApprovedHead &&
            input.expectedApprovedHead.id !== liveApprovedHead.id)
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Expected approvedHead does not match live approvedHead for "${effectiveTarget.id}".`,
            {
              details: {
                reason: "STALE_COMMENT_BASELINE",
                expectedApprovedHead: input.expectedApprovedHead,
                currentApprovedHead: liveApprovedHead,
              },
            },
          )
        }
      }
      if (
        liveApprovedHead !== null &&
        liveApprovedHead.revision !== effectiveTarget.revision
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Cannot authorize edit against stale target ${effectiveTarget.id}@${effectiveTarget.revision} while current approvedHead is ${liveApprovedHead.id}@${liveApprovedHead.revision}. Re-compare against current baseline and specify editBase=${liveApprovedHead.id}@${liveApprovedHead.revision}.`,
          {
            details: {
              reason: "STALE_COMMENT_BASELINE",
              pinnedTarget: effectiveTarget,
              currentApprovedHead: liveApprovedHead,
            },
            suggestions: [
              `Inspect the current baseline ${liveApprovedHead.id}@${liveApprovedHead.revision} and pass editBase + expectedApprovedHead matching the current approvedHead.`,
            ],
          },
        )
      }

      // Validate allowedSegments exist in target segmentation AND are within caller's permissions
      const validSegSet = new Set(segPayload.segments.map((s) => s.segmentId))
      const dedupAllowedSegments = [...new Set(input.allowedSegments!)]
      assertSegmentsAllowedForPrincipal(
        ctx.principal,
        dedupAllowedSegments,
        "grant edit on",
      )
      for (const segId of dedupAllowedSegments) {
        if (!validSegSet.has(segId)) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Authorized edit segment "${segId}" does not exist in segmentation ${effectiveTarget.id}@${effectiveTarget.revision}.`,
            { details: { reason: "SEGMENT_NOT_FOUND", segmentId: segId } },
          )
        }
      }

      const resolvedRoi = resolveEditRoiConstraint({
        grid: segPayload.regularGrid,
        comment,
        roiInput: input.roi!,
      })

      const baselineStatus = computeTargetBaselineStatus(
        ctx.store,
        effectiveTarget,
      )

      const created = ctx.store.createCommentGrant({
        projectId,
        commentId: comment.commentId,
        grantId: input.grantId,
        deliveryId: input.deliveryId,
        intent: "edit",
        targetSessionId: input.targetSessionId ?? null,
        target: effectiveTarget,
        baseApprovedAtGrant: liveApprovedHead,
        allowedSegments: dedupAllowedSegments,
        roiIjk: resolvedRoi.roiIjk,
        roiBoundsLPS: resolvedRoi.roiBoundsLPS,
        roiPolygon: resolvedRoi.roiPolygon,
        allowedOperations: EDIT_ALLOWED_OPERATIONS,
        allowMaskWrite: true,
        allowDraftCreate: true,
        allowSubmitReview: true,
        note: input.note,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: (updatedComment, grant, delivery, sideEffects) => ({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          comment: updatedComment,
          grant,
          delivery,
          baselineStatus,
          sideEffects,
        }),
      })

      return {
        kind: "sync-with-receipt",
        output: CommentSendOutputSchema.parse(created.output),
        receipt: created.receipt,
        replayed: created.replayed,
      }
    },
  })

  // 3. comment.inspect
  registry.register<CommentInspectInput, CommentInspectOutput>({
    id: "comment.inspect",
    version: "1.0.0",
    description:
      "Inspects a spatial comment, its physical anchor, observation provenance, live target staleness against approvedHead, scoped authorization grants, replies, and side-effect telemetry.",
    inputSchema: CommentInspectInputSchema,
    outputSchema: CommentInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.COMMENT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as { commentId?: unknown }
      if (typeof raw.commentId !== "string") return
      const parsedId = SafeIdSchema.safeParse(raw.commentId)
      if (!parsedId.success) return
      const store = resolveStore(workspaceId)
      const comment = store.getComment(parsedId.data)
      if (!comment) return
      if (comment.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${comment.commentId}" does not belong to project "${projectId}".`,
          { details: { commentId: comment.commentId, projectId } },
        )
      }
      if (comment.segmentIds.length > 0) {
        assertSegmentsAllowedForPrincipal(principal, comment.segmentIds, "inspect")
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.inspect" requires a projectId.',
        )
      }
      const comment = ctx.store.getComment(input.commentId)
      if (!comment) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${input.commentId}" does not exist.`,
          { details: { commentId: input.commentId } },
        )
      }
      if (comment.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${input.commentId}" does not belong to project "${ctx.projectId}".`,
          { details: { commentId: input.commentId, projectId: ctx.projectId } },
        )
      }

      const baselineStatus = computeTargetBaselineStatus(ctx.store, comment.target)
      const grants = input.includeGrants
        ? ctx.store.listCommentGrants(comment.commentId)
        : []
      const replies = input.includeReplies
        ? ctx.store.listCommentReplies(comment.commentId)
        : []
      const sideEffects = ctx.store.computeCommentSideEffects(comment.commentId)

      return CommentInspectOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        comment,
        baselineStatus,
        grants,
        replies,
        sideEffects,
      })
    },
  })

  // 4. comment.list
  registry.register<CommentListInput, CommentListOutput>({
    id: "comment.list",
    version: "1.0.0",
    description:
      "Lists spatial comments in the authorized project with live baseline staleness and side-effect telemetry, filterable by volume, target segmentation, segment, intent, or status.",
    inputSchema: CommentListInputSchema,
    outputSchema: CommentListOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.COMMENT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, rawInput }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const raw = rawInput as { segmentId?: unknown }
      if (typeof raw.segmentId === "string" && raw.segmentId.trim().length > 0) {
        assertSegmentsAllowedForPrincipal(principal, [raw.segmentId.trim()], "list")
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.list" requires a projectId.',
        )
      }
      const allowedSegs = getPrincipalAllowedSegments(ctx.principal)
      const rawItems = ctx.store.listComments({
        projectId: ctx.projectId,
        volumeId: input.volumeId,
        targetId: input.targetId,
        segmentId: input.segmentId,
        intent: input.intent,
        status: input.status,
      })

      const filtered =
        allowedSegs === null
          ? rawItems
          : rawItems.filter(
              (c) =>
                c.segmentIds.length === 0 ||
                c.segmentIds.every((s) => allowedSegs.includes(s)),
            )

      const items = filtered.map((comment) => ({
        comment,
        baselineStatus: computeTargetBaselineStatus(ctx.store, comment.target),
        sideEffects: ctx.store.computeCommentSideEffects(comment.commentId),
      }))

      return CommentListOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        totalCount: items.length,
        items,
      })
    },
  })

  // 5. comment.relocate (Deterministic re-location & view back-projection parity)
  registry.register<CommentRelocateInput, CommentRelocateOutput>({
    id: "comment.relocate",
    version: "1.0.0",
    description:
      "Re-locates a spatial comment on its pinned immutable volume/segmentation revision, recomputes and verifies exact canonical voxel parity, reports live target staleness, and optionally projects the physical anchor onto a transformed observation view.",
    inputSchema: CommentRelocateInputSchema,
    outputSchema: CommentRelocateOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.COMMENT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as { commentId?: unknown }
      if (typeof raw.commentId !== "string") return
      const parsedId = SafeIdSchema.safeParse(raw.commentId)
      if (!parsedId.success) return
      const store = resolveStore(workspaceId)
      const comment = store.getComment(parsedId.data)
      if (!comment) return
      if (comment.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${comment.commentId}" does not belong to project "${projectId}".`,
          { details: { commentId: comment.commentId, projectId } },
        )
      }
      if (comment.segmentIds.length > 0) {
        assertSegmentsAllowedForPrincipal(principal, comment.segmentIds, "relocate")
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.relocate" requires a projectId.',
        )
      }
      const comment = ctx.store.getComment(input.commentId)
      if (!comment) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${input.commentId}" does not exist.`,
          { details: { commentId: input.commentId } },
        )
      }
      if (comment.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${input.commentId}" does not belong to project "${ctx.projectId}".`,
          { details: { commentId: input.commentId, projectId: ctx.projectId } },
        )
      }

      const volumeGrid = loadPinnedVolumeGridForComment(
        ctx.store,
        ctx.projectId,
        comment.volume,
      )

      let recomputedVoxelSetSha256: string
      try {
        if (comment.anchor.kind === "point") {
          const resolved = validateAndResolvePointAnchor(
            volumeGrid,
            comment.anchor.pointLPS,
          )
          recomputedVoxelSetSha256 = sha256CanonicalJson(resolved.matchedVoxels)
        } else {
          const resolved = validateAndResolveSlicePolygonAnchor(volumeGrid, {
            polygonLPS: comment.anchor.polygonLPS,
            normalLPS: comment.anchor.normalLPS,
            planeOriginLPS: comment.anchor.planeOriginLPS,
          })
          recomputedVoxelSetSha256 = sha256CanonicalJson(resolved.matchedVoxels)
        }
      } catch (err) {
        rethrowSpatialAsCoreError(err)
      }

      const voxelParityVerified =
        recomputedVoxelSetSha256 === comment.anchor.voxelSetSha256

      let viewProjection: CommentRelocateViewProjection | null = null
      if (input.observation) {
        if (input.observation.frameId !== comment.frameId) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Target observation frameId "${input.observation.frameId}" does not match comment frameId "${comment.frameId}".`,
            {
              details: {
                reason: "OBSERVATION_FRAME_MISMATCH",
                observationFrameId: input.observation.frameId,
                commentFrameId: comment.frameId,
              },
            },
          )
        }
        if (comment.anchor.kind === "point") {
          const proj = worldLPSToPixel(input.observation, comment.anchor.pointLPS)
          const rtLPS = pixelToWorldLPS(input.observation, proj.u, proj.v)
          const rtErrMm = euclideanDistance3D(rtLPS, proj.projectedLPS)
          viewProjection = {
            observationId: input.observation.observationId ?? null,
            plane: input.observation.plane,
            sliceIndex: input.observation.sliceIndex,
            widthPx: input.observation.widthPx,
            heightPx: input.observation.heightPx,
            pointPixel: [normZero(proj.u), normZero(proj.v)],
            allVerticesInBounds: proj.inBounds,
            maxPlaneDistanceMm: normZero(proj.planeDistanceMm),
            roundTripMaxErrorMm: normZero(rtErrMm),
          }
        } else {
          const pixelVerts: Vec2[] = []
          let allIn = true
          let maxPlaneDist = 0
          let maxRtErr = 0
          for (const vLPS of comment.anchor.polygonLPS) {
            const proj = worldLPSToPixel(input.observation, vLPS)
            const rtLPS = pixelToWorldLPS(input.observation, proj.u, proj.v)
            const rtErrMm = euclideanDistance3D(rtLPS, proj.projectedLPS)
            pixelVerts.push([normZero(proj.u), normZero(proj.v)])
            if (!proj.inBounds) allIn = false
            if (proj.planeDistanceMm > maxPlaneDist) {
              maxPlaneDist = proj.planeDistanceMm
            }
            if (rtErrMm > maxRtErr) maxRtErr = rtErrMm
          }
          viewProjection = {
            observationId: input.observation.observationId ?? null,
            plane: input.observation.plane,
            sliceIndex: input.observation.sliceIndex,
            widthPx: input.observation.widthPx,
            heightPx: input.observation.heightPx,
            polygonPixel: pixelVerts,
            allVerticesInBounds: allIn,
            maxPlaneDistanceMm: normZero(maxPlaneDist),
            roundTripMaxErrorMm: normZero(maxRtErr),
          }
        }
      }

      const baselineStatus = computeTargetBaselineStatus(ctx.store, comment.target)

      return CommentRelocateOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        commentId: comment.commentId,
        volume: comment.volume,
        target: comment.target,
        segmentIds: comment.segmentIds,
        frameId: comment.frameId,
        anchor: comment.anchor,
        recomputedVoxelSetSha256,
        voxelParityVerified,
        baselineStatus,
        viewProjection,
      })
    },
  })

  // 6. comment.reply
  registry.register<CommentReplyInput, CommentReplyOutput>({
    id: "comment.reply",
    version: "1.0.0",
    description:
      "Appends an auditable reply to a spatial comment (optionally binding deliveryId/sessionId, observation/artifact/measurement evidenceRefs, a candidate revision, a linkedReviewId, or a no-modification conclusion). Pure reply never mutates approvedHead; under an 'ask' grant, attaching candidate/review write references is forbidden.",
    inputSchema: CommentReplyInputSchema,
    outputSchema: CommentReplyOutputSchema,
    mode: "sync",
    effect: "comment-write",
    permissions: [SERVICE_PERMISSIONS.COMMENT_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as {
        commentId?: unknown
        commentGrantId?: unknown
        deliveryId?: unknown
        candidate?: unknown
        reviewId?: unknown
        linkedReviewId?: unknown
        evidenceRefs?: unknown
      }

      const store = resolveStore(workspaceId)
      const deliveryGrant = assertDeliveryAuthorizedInAuthHook({
        principal,
        store,
        projectId,
        rawDeliveryId: raw.deliveryId,
        actionVerb: "reply to",
      })
      if (
        deliveryGrant &&
        typeof raw.commentGrantId === "string" &&
        raw.commentGrantId.trim().length > 0 &&
        raw.commentGrantId.trim() !== deliveryGrant.grantId
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment delivery "${deliveryGrant.deliveryId}" belongs to grant "${deliveryGrant.grantId}", not "${raw.commentGrantId.trim()}".`,
          {
            details: {
              reason: "COMMENT_GRANT_MISMATCH",
              deliveryId: deliveryGrant.deliveryId,
              expectedGrantId: deliveryGrant.grantId,
            },
          },
        )
      }

      const effectiveRawGrantId = raw.commentGrantId ?? deliveryGrant?.grantId
      const effectiveRawReviewId = raw.reviewId ?? raw.linkedReviewId

      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "comment.reply",
        operationKind: "reply",
        rawCommentGrantId: effectiveRawGrantId,
        rawCommentId: raw.commentId,
        rawCandidate: raw.candidate,
        rawReviewId: effectiveRawReviewId,
      })

      if (typeof raw.commentId === "string") {
        const parsedId = SafeIdSchema.safeParse(raw.commentId)
        if (parsedId.success) {
          const comment = store.getComment(parsedId.data)
          if (comment) {
            if (comment.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Spatial comment "${comment.commentId}" does not belong to project "${projectId}".`,
                { details: { commentId: comment.commentId, projectId } },
              )
            }
            if (comment.segmentIds.length > 0) {
              assertSegmentsAllowedForPrincipal(
                principal,
                comment.segmentIds,
                "reply to",
              )
            }
          }
        }
      }

      const parsedCand = ArtifactRefSchema.safeParse(raw.candidate)
      if (parsedCand.success) {
        const rev = store.getRevision(parsedCand.data)
        if (rev) {
          if (rev.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Candidate ${parsedCand.data.id}@${parsedCand.data.revision} does not belong to project "${projectId}".`,
              { details: { projectId, artifactId: parsedCand.data.id } },
            )
          }
          assertRevisionSegmentsAuthorizedForPrincipal({
            principal,
            store,
            rev,
            actionVerb: "attach candidate for",
          })
        }
      }
      for (const candidateReviewId of [raw.reviewId, raw.linkedReviewId]) {
        if (typeof candidateReviewId === "string") {
          const parsedRev = SafeIdSchema.safeParse(candidateReviewId)
          if (parsedRev.success) {
            const review = store.getReviewRequest(parsedRev.data)
            if (review) {
              if (review.projectId !== projectId) {
                throw new CoreStoreError(
                  "PERMISSION_DENIED",
                  `Review request "${review.reviewId}" does not belong to project "${projectId}".`,
                  { details: { reviewId: review.reviewId, projectId } },
                )
              }
              assertReviewSegmentsAuthorizedForPrincipal({
                principal,
                store,
                review,
                actionVerb: "link review for",
              })
            }
          }
        }
      }

      assertEvidenceRefsAuthorizedInAuthHook({
        principal,
        store,
        projectId,
        rawEvidenceRefs: raw.evidenceRefs,
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.reply" requires projectId and idempotencyKey.',
        )
      }
      const projectId = ctx.projectId
      const comment = ctx.store.getComment(input.commentId)
      if (!comment) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${input.commentId}" does not exist.`,
          { details: { commentId: input.commentId } },
        )
      }
      if (comment.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${input.commentId}" does not belong to project "${projectId}".`,
          { details: { commentId: input.commentId, projectId } },
        )
      }

      if (
        input.reviewId !== undefined &&
        input.linkedReviewId !== undefined &&
        input.reviewId !== input.linkedReviewId
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Conflicting reviewId ("${input.reviewId}") and linkedReviewId ("${input.linkedReviewId}") in comment.reply.`,
          {
            details: {
              reviewId: input.reviewId,
              linkedReviewId: input.linkedReviewId,
            },
          },
        )
      }
      const effectiveReviewId = input.reviewId ?? input.linkedReviewId ?? null
      const effectiveNoChangeNeeded = Boolean(
        input.noChangeNeeded || input.noChangeConclusion,
      )

      let deliveryGrantId: string | undefined
      if (input.deliveryId) {
        const deliveryGrant = ctx.store.getCommentGrantByDeliveryId(
          input.deliveryId,
        )
        if (!deliveryGrant) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Comment delivery "${input.deliveryId}" does not exist.`,
            {
              details: {
                reason: "DELIVERY_NOT_FOUND",
                deliveryId: input.deliveryId,
              },
            },
          )
        }
        if (deliveryGrant.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Comment delivery "${input.deliveryId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_DELIVERY",
                deliveryId: input.deliveryId,
                projectId,
              },
            },
          )
        }
        deliveryGrantId = deliveryGrant.grantId
      }

      const effectiveGrantId = resolveCombinedGrantId({
        principal: ctx.principal,
        inputCommentGrantId: input.commentGrantId,
        draftCommentGrantId: deliveryGrantId,
      })

      if (input.candidate) {
        const rev = ctx.store.getRevision(input.candidate)
        if (!rev) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Candidate revision ${input.candidate.id}@${input.candidate.revision} does not exist.`,
            { details: { candidate: input.candidate } },
          )
        }
        if (rev.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Candidate revision ${input.candidate.id}@${input.candidate.revision} does not belong to project "${projectId}".`,
            { details: { candidate: input.candidate, projectId } },
          )
        }
        assertRevisionSegmentsAuthorizedForPrincipal({
          principal: ctx.principal,
          store: ctx.store,
          rev,
          actionVerb: "attach candidate for",
        })
      }
      if (effectiveReviewId) {
        const review = ctx.store.getReviewRequest(effectiveReviewId)
        if (!review) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Review request "${effectiveReviewId}" does not exist.`,
            { details: { reviewId: effectiveReviewId } },
          )
        }
        if (review.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Review request "${effectiveReviewId}" does not belong to project "${projectId}".`,
            { details: { reviewId: effectiveReviewId, projectId } },
          )
        }
        assertReviewSegmentsAuthorizedForPrincipal({
          principal: ctx.principal,
          store: ctx.store,
          review,
          actionVerb: "link review for",
        })
      }

      const evidenceRefs = input.evidenceRefs ?? []
      validateEvidenceRefsForProject({
        principal: ctx.principal,
        store: ctx.store,
        projectId,
        evidenceRefs,
      })

      const baselineStatus = computeTargetBaselineStatus(ctx.store, comment.target)

      const created = ctx.store.createCommentReply({
        projectId,
        commentId: comment.commentId,
        replyId: input.replyId,
        grantId: effectiveGrantId,
        deliveryId: input.deliveryId ?? null,
        sessionId: input.sessionId ?? null,
        message: input.message,
        observationIds: input.observationIds ?? [],
        evidenceRefs,
        candidate: input.candidate ?? null,
        reviewId: effectiveReviewId,
        noChangeNeeded: effectiveNoChangeNeeded,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: (reply, delivery, sideEffects) => ({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          commentId: comment.commentId,
          reply,
          delivery,
          baselineStatus,
          sideEffects,
        }),
      })

      return {
        kind: "sync-with-receipt",
        output: CommentReplyOutputSchema.parse(created.output),
        receipt: created.receipt,
        replayed: created.replayed,
      }
    },
  })

  // 7. comment.resolve
  registry.register<CommentResolveInput, CommentResolveOutput>({
    id: "comment.resolve",
    version: "1.0.0",
    description:
      "Marks a spatial comment resolved or reopened without altering segmentation masks or approvedHead.",
    inputSchema: CommentResolveInputSchema,
    outputSchema: CommentResolveOutputSchema,
    mode: "sync",
    effect: "comment-write",
    permissions: [SERVICE_PERMISSIONS.COMMENT_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as { commentId?: unknown }
      if (typeof raw.commentId !== "string") return
      const parsedId = SafeIdSchema.safeParse(raw.commentId)
      if (!parsedId.success) return
      const store = resolveStore(workspaceId)
      const comment = store.getComment(parsedId.data)
      if (!comment) return
      if (comment.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${comment.commentId}" does not belong to project "${projectId}".`,
          { details: { commentId: comment.commentId, projectId } },
        )
      }
      if (comment.segmentIds.length > 0) {
        assertSegmentsAllowedForPrincipal(principal, comment.segmentIds, "resolve")
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.resolve" requires projectId and idempotencyKey.',
        )
      }
      const projectId = ctx.projectId
      const existing = ctx.store.getComment(input.commentId)
      if (!existing) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${input.commentId}" does not exist.`,
          { details: { commentId: input.commentId } },
        )
      }
      if (existing.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${input.commentId}" does not belong to project "${projectId}".`,
          { details: { commentId: input.commentId, projectId } },
        )
      }

      const baselineStatus = computeTargetBaselineStatus(ctx.store, existing.target)
      const resolved = ctx.store.resolveComment({
        projectId,
        commentId: existing.commentId,
        status: input.status,
        resolutionNote: input.resolutionNote,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: (comment, sideEffects) => ({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          comment,
          baselineStatus,
          sideEffects,
        }),
      })

      return {
        kind: "sync-with-receipt",
        output: CommentResolveOutputSchema.parse(resolved.output),
        receipt: resolved.receipt,
        replayed: resolved.replayed,
      }
    },
  })

  // 8. comment.claimDelivery (MS-37 / CMT-01.b — Atomic single-claim concurrency)
  registry.register<CommentClaimDeliveryInput, CommentClaimDeliveryOutput>({
    id: "comment.claimDelivery",
    version: "1.0.0",
    description:
      "Atomically claims a pending spatial comment delivery for a target session. Guarantees strictly one winner under concurrent races and returns the exact single claim receipt on repeated polling/re-delivery by the same session.",
    inputSchema: CommentClaimDeliveryInputSchema,
    outputSchema: CommentClaimDeliveryOutputSchema,
    mode: "sync",
    effect: "comment-write",
    permissions: [SERVICE_PERMISSIONS.COMMENT_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as { deliveryId?: unknown }
      const store = resolveStore(workspaceId)
      assertDeliveryAuthorizedInAuthHook({
        principal,
        store,
        projectId,
        rawDeliveryId: raw.deliveryId,
        actionVerb: "claim",
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.claimDelivery" requires projectId and idempotencyKey.',
        )
      }
      const projectId = ctx.projectId
      const claimed = ctx.store.claimCommentDelivery({
        projectId,
        deliveryId: input.deliveryId,
        sessionId: input.sessionId,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: ({
          delivery,
          grant,
          comment,
          alreadyClaimedBySelf,
          claimReceiptOperationId,
        }) => ({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          delivery,
          grant,
          comment,
          baselineStatus: computeTargetBaselineStatus(ctx.store, comment.target),
          alreadyClaimedBySelf,
          claimReceiptOperationId,
        }),
      })

      return {
        kind: "sync-with-receipt",
        output: CommentClaimDeliveryOutputSchema.parse(claimed.output),
        receipt: claimed.receipt,
        replayed: claimed.replayed,
      }
    },
  })

  // 9. comment.reassignDelivery (MS-37 — Atomic reassignment of pending deliveries; dispatcher/human-only)
  registry.register<CommentReassignDeliveryInput, CommentReassignDeliveryOutput>({
    id: "comment.reassignDelivery",
    version: "1.0.0",
    description:
      "Atomically reassigns an unclaimed ('pending') comment delivery to a new session (invalidating the previous session). If the delivery is already 'claimed' or 'replied', does not clobber and returns the existing progress.",
    inputSchema: CommentReassignDeliveryInputSchema,
    outputSchema: CommentReassignDeliveryOutputSchema,
    mode: "sync",
    effect: "comment-write",
    permissions: [SERVICE_PERMISSIONS.COMMENT_DISPATCH],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as { deliveryId?: unknown }
      const store = resolveStore(workspaceId)
      assertDeliveryAuthorizedInAuthHook({
        principal,
        store,
        projectId,
        rawDeliveryId: raw.deliveryId,
        actionVerb: "reassign",
        requireDispatchCapabilities: true,
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.reassignDelivery" requires projectId and idempotencyKey.',
        )
      }
      const projectId = ctx.projectId
      const result = ctx.store.reassignCommentDelivery({
        projectId,
        deliveryId: input.deliveryId,
        targetSessionId: input.targetSessionId,
        expectedTargetSessionId: input.expectedTargetSessionId,
        reason: input.reason,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: ({
          reassigned,
          outcome,
          previousTargetSessionId,
          delivery,
          existingProgress,
          grant,
          comment,
        }) => ({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          reassigned,
          outcome,
          previousTargetSessionId,
          delivery,
          existingProgress,
          grant,
          comment,
          baselineStatus: computeTargetBaselineStatus(ctx.store, comment.target),
        }),
      })

      return {
        kind: "sync-with-receipt",
        output: CommentReassignDeliveryOutputSchema.parse(result.output),
        receipt: result.receipt,
        replayed: result.replayed,
      }
    },
  })

  // 10. comment.inspectDelivery (MS-37 — Inspect delivery lifecycle, claim receipt & linked replies)
  registry.register<CommentInspectDeliveryInput, CommentInspectDeliveryOutput>({
    id: "comment.inspectDelivery",
    version: "1.0.0",
    description:
      "Inspects a spatial comment delivery's lifecycle status ('pending'/'claimed'/'replied'/'cancelled'), claim receipt, reassignment history, linked replies, and live target baseline status.",
    inputSchema: CommentInspectDeliveryInputSchema,
    outputSchema: CommentInspectDeliveryOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.COMMENT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as { deliveryId?: unknown }
      const store = resolveStore(workspaceId)
      assertDeliveryAuthorizedInAuthHook({
        principal,
        store,
        projectId,
        rawDeliveryId: raw.deliveryId,
        actionVerb: "inspect",
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.inspectDelivery" requires a projectId.',
        )
      }
      const grant = ctx.store.getCommentGrantByDeliveryId(input.deliveryId)
      if (!grant) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Comment delivery "${input.deliveryId}" does not exist.`,
          {
            details: {
              reason: "DELIVERY_NOT_FOUND",
              deliveryId: input.deliveryId,
            },
          },
        )
      }
      if (grant.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment delivery "${input.deliveryId}" does not belong to project "${ctx.projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_DELIVERY",
              deliveryId: input.deliveryId,
              projectId: ctx.projectId,
            },
          },
        )
      }
      const delivery = ctx.store.getCommentDelivery(input.deliveryId)!
      const comment = ctx.store.getComment(grant.commentId)
      const baselineStatus = computeTargetBaselineStatus(
        ctx.store,
        comment?.target ?? grant.target,
      )
      const replies = input.includeReplies
        ? ctx.store.listCommentRepliesByDelivery(grant.deliveryId, grant.grantId)
        : []
      const claimReceipt = delivery.claimOperationId
        ? ctx.store.getOperationReceiptById(delivery.claimOperationId)
        : null

      return CommentInspectDeliveryOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        delivery,
        grant,
        comment: input.includeComment ? comment : null,
        replies,
        baselineStatus,
        claimReceipt,
      })
    },
  })

  // 11. comment.listDeliveries (MS-37 — List & filter deliveries in authorized project)
  registry.register<CommentListDeliveriesInput, CommentListDeliveriesOutput>({
    id: "comment.listDeliveries",
    version: "1.0.0",
    description:
      "Lists spatial comment deliveries in the authorized project, filterable by commentId, deliveryStatus, targetSessionId, claimedBySessionId, unassignedOnly, or intent.",
    inputSchema: CommentListDeliveriesInputSchema,
    outputSchema: CommentListDeliveriesOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.COMMENT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as { commentId?: unknown }
      if (typeof raw.commentId === "string") {
        const parsedId = SafeIdSchema.safeParse(raw.commentId)
        if (parsedId.success) {
          const store = resolveStore(workspaceId)
          const comment = store.getComment(parsedId.data)
          if (comment) {
            if (comment.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Spatial comment "${comment.commentId}" does not belong to project "${projectId}".`,
                { details: { commentId: comment.commentId, projectId } },
              )
            }
            if (comment.segmentIds.length > 0) {
              assertSegmentsAllowedForPrincipal(
                principal,
                comment.segmentIds,
                "list deliveries for",
              )
            }
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.listDeliveries" requires a projectId.',
        )
      }
      const scopedGrantId =
        typeof ctx.principal.commentGrantId === "string" &&
        ctx.principal.commentGrantId.trim().length > 0
          ? ctx.principal.commentGrantId.trim()
          : undefined
      const rawItems = ctx.store.listCommentDeliveries({
        projectId: ctx.projectId,
        commentId: input.commentId,
        deliveryStatus: input.deliveryStatus,
        targetSessionId: input.targetSessionId,
        claimedBySessionId: input.claimedBySessionId,
        unassignedOnly: input.unassignedOnly,
        intent: input.intent,
        grantId: scopedGrantId,
      })

      const allowedSegs = getPrincipalAllowedSegments(ctx.principal)
      const filtered =
        allowedSegs === null
          ? rawItems
          : rawItems.filter(({ grant }) => {
              if (
                grant.allowedSegments.length > 0 &&
                !grant.allowedSegments.every((s) => allowedSegs.includes(s))
              ) {
                return false
              }
              const comment = ctx.store.getComment(grant.commentId)
              if (
                comment &&
                comment.segmentIds.length > 0 &&
                !comment.segmentIds.every((s) => allowedSegs.includes(s))
              ) {
                return false
              }
              return true
            })

      const items = filtered.map(({ delivery, grant }) => {
        const comment = ctx.store.getComment(grant.commentId)
        return {
          delivery,
          grant,
          baselineStatus: computeTargetBaselineStatus(
            ctx.store,
            comment?.target ?? grant.target,
          ),
        }
      })

      return CommentListDeliveriesOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        totalCount: items.length,
        items,
      })
    },
  })

  // 12. comment.cancelDelivery (MS-37 — Cancel pending/claimed delivery & revoke grant; dispatcher/human-only)
  registry.register<CommentCancelDeliveryInput, CommentCancelDeliveryOutput>({
    id: "comment.cancelDelivery",
    version: "1.0.0",
    description:
      "Cancels a pending or claimed spatial comment delivery and atomically revokes its associated comment grant so no further edits or replies can occur under that delivery.",
    inputSchema: CommentCancelDeliveryInputSchema,
    outputSchema: CommentCancelDeliveryOutputSchema,
    mode: "sync",
    effect: "comment-write",
    permissions: [SERVICE_PERMISSIONS.COMMENT_DISPATCH],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (projectId === undefined || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const raw = rawInput as { deliveryId?: unknown }
      const store = resolveStore(workspaceId)
      assertDeliveryAuthorizedInAuthHook({
        principal,
        store,
        projectId,
        rawDeliveryId: raw.deliveryId,
        actionVerb: "cancel",
        requireDispatchCapabilities: true,
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "comment.cancelDelivery" requires projectId and idempotencyKey.',
        )
      }
      const projectId = ctx.projectId
      const cancelled = ctx.store.cancelCommentDelivery({
        projectId,
        deliveryId: input.deliveryId,
        reason: input.reason,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: ({
          previousDeliveryStatus,
          delivery,
          grant,
          comment,
        }) => ({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          previousDeliveryStatus,
          delivery,
          grant,
          comment,
          baselineStatus: computeTargetBaselineStatus(ctx.store, comment.target),
        }),
      })

      return {
        kind: "sync-with-receipt",
        output: CommentCancelDeliveryOutputSchema.parse(cancelled.output),
        receipt: cancelled.receipt,
        replayed: cancelled.replayed,
      }
    },
  })

  return registry
}
