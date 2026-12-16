import {
  AlgorithmMeasurementPayloadSchema,
  type AuthPrincipal,
  ComponentsMeasurementPayloadSchema,
  DistanceMeasurementPayloadSchema,
  MeasurementPayloadSchema,
  MeshPayloadSchema,
  NiftiSegmentationPayloadSchema,
  type ReviewRequestRecord,
  type RevisionRecord,
  SegmentationPayloadSchema,
  SplitByPlaneMeasurementPayloadSchema,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"
import type { WorkspaceStore } from "./store.js"

export function getPrincipalAllowedSegments(
  principal: AuthPrincipal,
): string[] | null {
  const raw = principal.allowedSegments
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string")
  }
  return null
}

export function assertSegmentsAllowedForPrincipal(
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

export function assertRevisionSegmentsAuthorizedForPrincipal(params: {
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
    if (parsed.success) {
      assertSegmentsAllowedForPrincipal(
        principal,
        parsed.data.segments.map((s) => s.segmentId),
        actionVerb,
      )
      return
    }
    const parsedNifti = NiftiSegmentationPayloadSchema.safeParse(rev.payload)
    if (parsedNifti.success) {
      assertSegmentsAllowedForPrincipal(
        principal,
        parsedNifti.data.segments.map((s) => s.segmentId),
        actionVerb,
      )
      return
    }
    failClosed()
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

    const splitMeas = SplitByPlaneMeasurementPayloadSchema.safeParse(
      rev.payload,
    )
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

export function assertReviewSegmentsAuthorizedForPrincipal(params: {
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

export function assertAssetSegmentsAuthorizedForPrincipal(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly assetId: string
  readonly actionVerb: string
}): void {
  if (getPrincipalAllowedSegments(params.principal) === null) return
  const exportScope = params.store.getExportAssetScope(params.assetId)
  if (exportScope && exportScope.segmentIds.length > 0) {
    assertSegmentsAllowedForPrincipal(
      params.principal,
      exportScope.segmentIds,
      params.actionVerb,
    )
  }
}
