// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CommentDeliveryRecord,
  CommentGrantRecord,
  CommentReplyRecord,
  RegularGrid,
  ResearchRunRecord,
  ReviewRequestRecord,
  SpatialCommentRecord,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import { App } from "../src/App.js"
import { MedicalMprViewport } from "../src/components/MedicalMprViewport.js"
import { SpatialCommentPanel } from "../src/components/SpatialCommentPanel.js"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import {
  StudioCommentReviewController,
  type StagedSliceRoiSpatialAnchor,
  extractChangedSlicesAndFirstSlice,
  extractReviewValidationSummary,
} from "../src/lib/studio-comment-review-controller.js"
import {
  validateSliceRoiPolygonLPS,
  validateSliceRoiPolygonPixels,
} from "../src/lib/studio-mpr-geometry.js"
import type { StudioStudyItem } from "../src/lib/studio-types.js"
import type { StudioVolumeStore } from "../src/lib/studio-volume-store.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA = "a".repeat(64)
const MOCK_SHA_2 = "b".repeat(64)
const MOCK_TIME = "2026-12-16T14:00:00.000Z"

function makeGrid(nz = 30): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      schemaVersion: 1,
      kind: "patient",
      frameId: "frame-ms45-ct",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [32, 32, nz],
    voxelToWorld: [1, 0, 0, -16, 0, 1, 0, -16, 0, 0, 2, -30, 0, 0, 0, 1],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function makeStudy(
  projectId: string,
  projectName: string,
  volumeId = "vol-liver-30",
  segId = "seg-liver-30",
): StudioStudyItem {
  const grid = makeGrid(30)
  return {
    key: `${projectId}:${volumeId}`,
    projectId,
    projectName,
    name: `CT-${projectId}`,
    modality: "CT",
    studyRef: { id: `study-${projectId}`, revision: 1 },
    volumeRef: { id: volumeId, revision: 1 },
    dimensionsXYZ: grid.dimensionsXYZ,
    sliceCount: 30,
    spacingMm: [1, 1, 2],
    frameId: grid.spatial.frameId,
    regularGrid: grid,
    huRange: { min: -1024, max: 600 },
    sourceSeriesDigestSha256: MOCK_SHA,
    segmentations: [
      {
        ref: { id: segId, revision: 1 },
        name: `SEG-${projectId}`,
        targetVolume: { id: volumeId, revision: 1 },
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceFormat: "nifti",
        segmentCount: 2,
        segments: [
          {
            segmentId: "seg-1-liver",
            segmentNumber: 1,
            label: "Liver",
            voxelCount: 800,
            volumeMl: 1.6,
          },
          {
            segmentId: "seg-2-tumor",
            segmentNumber: 2,
            label: "Tumor",
            voxelCount: 120,
            volumeMl: 0.24,
          },
        ],
        contentDigestSha256: MOCK_SHA,
        updatedAt: MOCK_TIME,
      },
    ],
    drafts: [],
    status: "reference",
    updatedAt: MOCK_TIME,
  }
}

interface MockProjectData {
  comments: SpatialCommentRecord[]
  grants: CommentGrantRecord[]
  deliveries: CommentDeliveryRecord[]
  replies: CommentReplyRecord[]
  reviews: ReviewRequestRecord[]
  runs: ResearchRunRecord[]
  approvedHead: { id: string; revision: number } | null
}

function jsonRes(body: unknown, status = 200): Response {
  const enriched =
    body &&
    typeof body === "object" &&
    (body as { ok?: unknown }).ok === true &&
    "operationId" in (body as Record<string, unknown>) &&
    !("operationVersion" in (body as Record<string, unknown>))
      ? { operationVersion: "1.0.0", ...(body as Record<string, unknown>) }
      : body
  return new Response(JSON.stringify(enriched), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function makeReceipt(opId: string, projectId: string, actorId = "clinician-1") {
  return {
    schemaVersion: 1,
    operationId: `op-${opId.replace(/[^a-zA-Z0-9_-]/g, "-")}-${Math.random().toString(16).slice(2, 8)}`,
    operationName: opId,
    operationVersion: "1.0.0",
    workspaceId: "ws-ms45",
    projectId,
    actorId,
    idempotencyKey: `idem-${Date.now()}`,
    inputHash: MOCK_SHA,
    status: "succeeded",
    artifactRef: null,
    result: null,
    error: null,
    createdAt: MOCK_TIME,
    completedAt: MOCK_TIME,
  }
}

function makeReview(params: {
  projectId: string
  reviewId: string
  segId?: string
  baseRev?: number
  candRev?: number
  baseApproved?: { id: string; revision: number } | null
  changedSlices?: number[]
  status?: "pending" | "approved" | "rejected"
}): ReviewRequestRecord {
  const segId = params.segId ?? "seg-liver-30"
  const baseRev = params.baseRev ?? 1
  const candRev = params.candRev ?? 2
  const changedSlices = params.changedSlices ?? [14, 15]
  return {
    schemaVersion: 1,
    reviewId: params.reviewId,
    workspaceId: "ws-ms45",
    projectId: params.projectId,
    draftId: `draft-${params.reviewId}`,
    artifactId: segId,
    base: { id: segId, revision: baseRev },
    baseApproved: params.baseApproved ?? null,
    candidate: { id: segId, revision: candRev },
    comparisonBaseline: { id: segId, revision: baseRev },
    contentHash: MOCK_SHA_2,
    validationId: `val-${params.reviewId}`,
    validationReport: {
      schemaVersion: 1,
      validationId: `val-${params.reviewId}`,
      workspaceId: "ws-ms45",
      projectId: params.projectId,
      candidate: { id: segId, revision: candRev },
      contentHash: MOCK_SHA_2,
      passed: true,
      checks: [
        {
          checkId: "chk-grid",
          kind: "spatial-grid",
          passed: true,
          message: "Grid aligned",
        },
        {
          checkId: "chk-asset",
          kind: "asset-integrity",
          passed: true,
          message: "CAS verified",
        },
        {
          checkId: "chk-bounds",
          kind: "bounds",
          passed: true,
          message: "Within bounds",
        },
      ],
      verifiedAt: MOCK_TIME,
      engineVersion: "0.1.0",
    },
    verificationEvidence: {
      schemaVersion: 1,
      verificationId: `ver-${params.reviewId}`,
      baseline: { id: segId, revision: baseRev },
      candidate: { id: segId, revision: candRev },
      candidateContentHash: MOCK_SHA_2,
      candidateDigestSha256: MOCK_SHA_2,
      status: "complete",
      generatedAt: MOCK_TIME,
      missingPillars: [],
      failedPillars: [],
      pillars: {
        changeScope: {
          status: "ok",
          changedSlices,
          addedVoxels: 18,
          removedVoxels: 2,
          netDeltaVoxels: 16,
          volumeDeltaMm3: 32,
          volumeDeltaMl: 0.032,
        },
        spatialMapping: {
          status: "ok",
          frameId: "frame-ms45-ct",
          regularGridMatch: true,
        },
        integrity: {
          status: "ok",
          assetsVerified: true,
          baselineAncestryVerified: true,
          candidateContentHash: MOCK_SHA_2,
        },
        boundaryCheck: {
          status: "ok",
          outOfRoiVoxelCount: 0,
        },
      },
    },
    status: params.status ?? "pending",
    submittedBy: "agent-external-1",
    submittedAt: MOCK_TIME,
    updatedAt: MOCK_TIME,
    summary: {
      changedSegmentCount: 1,
      totalSegmentCount: 2,
      totalAddedVoxels: 18,
      totalRemovedVoxels: 2,
      netDeltaVoxels: 16,
      netVolumeDeltaMm3: 32,
      netVolumeDeltaMl: 0.032,
      changedSlices,
      isEmptyDiff: false,
    },
    perSegmentDiffs: [
      {
        segmentId: "seg-2-tumor",
        segmentNumber: 2,
        label: "Tumor",
        unchanged: false,
        addedVoxels: 18,
        removedVoxels: 2,
        netDeltaVoxels: 16,
        voxelCountBefore: 120,
        voxelCountAfter: 136,
        volumeBeforeMm3: 240,
        volumeAfterMm3: 272,
        volumeDeltaMm3: 32,
        volumeDeltaMl: 0.032,
        changedSlices,
        changedBboxIjk: [12, 19, 12, 19, changedSlices[0], changedSlices[changedSlices.length - 1] + 1],
        beforeDigestSha256: MOCK_SHA,
        afterDigestSha256: MOCK_SHA_2,
        beforeObjectDigestSha256: MOCK_SHA,
        afterObjectDigestSha256: MOCK_SHA_2,
      },
    ],
  }
}

function createCommentReviewMock(options?: {
  readonly projects?: Record<string, MockProjectData>
  readonly delayCommentList?: (projectId: string) => Promise<void>
}) {
  const projects: Record<string, MockProjectData> = options?.projects ?? {
    "proj-a": {
      comments: [],
      grants: [],
      deliveries: [],
      replies: [],
      reviews: [],
      runs: [],
      approvedHead: null,
    },
  }

  const calls: Array<{ op: string; projectId: string; input: Record<string, unknown> }> = []
  let seq = 1

  const ensureProj = (pid: string): MockProjectData => {
    if (!projects[pid]) {
      projects[pid] = {
        comments: [],
        grants: [],
        deliveries: [],
        replies: [],
        reviews: [],
        runs: [],
        approvedHead: null,
      }
    }
    return projects[pid]
  }

  const fetchImpl: typeof globalThis.fetch = async (inputUrl, init) => {
    const url = new URL(typeof inputUrl === "string" ? inputUrl : inputUrl.toString())
    const method = (init?.method ?? "GET").toUpperCase()
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {}

    // Ignore non-comment/review studio hydration calls gracefully
    if (url.pathname.startsWith("/v1/view-sessions/")) {
      return jsonRes({ ok: true, data: {} })
    }
    if (method === "GET" && /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.test(url.pathname)) {
      const m = /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.exec(url.pathname)!
      const artifactId = m[1]
      const rev = Number(m[2])
      const projectId = url.searchParams.get("projectId") ?? "proj-a"
      const grid = makeGrid(30)
      const byteLength = 32 * 32 * 30 * 2
      const volAsset = {
        assetId: `asset-${artifactId}`,
        sha256: MOCK_SHA,
        mediaType: "application/octet-stream",
        byteLength,
      }
      const prov = {
        operationId: "study.import",
        operationVersion: "1.0.0",
        engineVersion: "0.1.0",
        parametersHash: MOCK_SHA,
        actorId: "studio-user",
        createdAt: MOCK_TIME,
      }
      const volPayload = {
        schemaVersion: 1,
        kind: "volume",
        grid,
        arrayDescriptor: {
          schemaVersion: 1,
          dtype: "int16",
          endianness: "little",
          memoryOrder: "zyx",
          storageOrder: "x-fastest",
          shapeZYX: [30, 32, 32],
          byteOffset: 0,
          byteLength,
        },
        rescaleSlope: 1,
        rescaleIntercept: 0,
      }
      return jsonRes({
        ok: true,
        operationId: "artifacts.getRevision",
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          artifactRef: { id: artifactId, revision: rev },
          artifact: {
            schemaVersion: 1,
            workspaceId: "ws-ms45",
            projectId,
            id: artifactId,
            kind: "volume",
            name: artifactId,
            latestRevision: rev,
            approvedRevision: null,
            createdAt: MOCK_TIME,
            updatedAt: MOCK_TIME,
          },
          revision: {
            schemaVersion: 1,
            workspaceId: "ws-ms45",
            projectId,
            id: artifactId,
            artifactId,
            kind: "volume",
            name: artifactId,
            revision: rev,
            parentRevision: null,
            restoredFrom: null,
            contentSha256: MOCK_SHA,
            sources: [],
            assets: [volAsset],
            assetBindings: [{ role: "volume-data", asset: volAsset }],
            provenance: prov,
            payload: volPayload,
            createdAt: MOCK_TIME,
          },
          payload: volPayload,
          assets: [volAsset],
          sources: [],
          provenance: prov,
        },
      })
    }
    if (method === "GET" && url.pathname.startsWith("/v1/assets/")) {
      const range = init?.headers
        ? new Headers(init.headers).get("Range")
        : null
      if (range) {
        const rm = /bytes=(\d+)-(\d+)/.exec(range)
        if (rm) {
          const len = Number(rm[2]) - Number(rm[1]) + 1
          return new Response(new Uint8Array(len), { status: 206 })
        }
      }
      return new Response(new Uint8Array(32 * 32 * 30 * 2), { status: 200 })
    }

    const opMatch = /^\/v1\/operations\/([^/]+)$/.exec(url.pathname)
    if (!opMatch || method !== "POST") {
      return jsonRes(
        { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Not found", retryable: false } },
        404,
      )
    }

    const op = decodeURIComponent(opMatch[1])
    const projectId = String(body.projectId ?? "proj-a")
    const opInput = (body.input ?? {}) as Record<string, unknown>
    calls.push({ op, projectId, input: opInput })
    const store = ensureProj(projectId)

    const baselineStatus = (target: { id: string; revision: number } | null) => ({
      pinnedTarget: target,
      currentApprovedHead: store.approvedHead,
      latestTargetRevision: target,
      isTargetStale: Boolean(
        target && store.approvedHead && store.approvedHead.revision > target.revision,
      ),
      isBehindLatest: false,
      staleReason:
        target && store.approvedHead && store.approvedHead.revision > target.revision
          ? "APPROVED_HEAD_ADVANCED"
          : target
            ? "CURRENT"
            : "NO_TARGET_SEGMENTATION",
    })

    const sideEffectsFor = (commentId: string) => ({
      dispatchCount: store.deliveries.filter((d) => d.commentId === commentId).length,
      activeGrantCount: store.grants.filter(
        (g) => g.commentId === commentId && g.status === "active",
      ).length,
      modelCallCount: 0,
      maskWriteCount: 0,
      replyCount: store.replies.filter((r) => r.commentId === commentId).length,
    })

    if (op === "comment.list") {
      if (options?.delayCommentList) {
        await options.delayCommentList(projectId)
      }
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          totalCount: store.comments.length,
          items: store.comments.map((c) => ({
            comment: c,
            baselineStatus: baselineStatus(c.target),
            sideEffects: sideEffectsFor(c.commentId),
          })),
        },
      })
    }

    if (op === "comment.listDeliveries") {
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          totalCount: store.deliveries.length,
          items: store.deliveries.map((d) => ({
            delivery: d,
            grant: store.grants.find((g) => g.grantId === d.grantId) ?? store.grants[0],
            baselineStatus: baselineStatus(null),
          })),
        },
      })
    }

    if (op === "comment.inspect") {
      const commentId = String(opInput.commentId)
      const comment = store.comments.find((c) => c.commentId === commentId)
      if (!comment) {
        return jsonRes(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Missing", retryable: false } },
          404,
        )
      }
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          comment,
          baselineStatus: baselineStatus(comment.target),
          grants: store.grants.filter((g) => g.commentId === commentId),
          replies: store.replies.filter((r) => r.commentId === commentId),
          sideEffects: sideEffectsFor(commentId),
        },
      })
    }

    if (op === "comment.create") {
      const commentId = `cmt-${projectId}-${seq++}`
      const anchorIn = opInput.anchor as Record<string, unknown>
      const obsIn = (opInput.observation as Record<string, unknown> | undefined) ?? null
      const sliceIdx = typeof obsIn?.sliceIndex === "number" ? obsIn.sliceIndex : 14
      const anchor =
        anchorIn.kind === "point"
          ? {
              kind: "point" as const,
              pointLPS: (anchorIn.pointLPS as [number, number, number]) ?? [0, 0, -2],
              voxelIjk: [16, 16, sliceIdx] as [number, number, number],
              continuousVoxelIjk: [16, 16, sliceIdx] as [number, number, number],
              matchedVoxelCount: 1 as const,
              voxelSetSha256: MOCK_SHA,
            }
          : {
              kind: "sliceROI" as const,
              planeOriginLPS: (anchorIn.planeOriginLPS as [number, number, number]) ?? [-16, -16, -2],
              normalLPS: (anchorIn.normalLPS as [number, number, number]) ?? [0, 0, 1],
              polygonLPS: (anchorIn.polygonLPS as Array<[number, number, number]>) ?? [
                [-4, -4, -2],
                [4, -4, -2],
                [4, 4, -2],
                [-4, 4, -2],
              ],
              areaMm2: 64,
              perimeterMm: 32,
              plane: "axial" as const,
              sliceIndex: sliceIdx,
              bboxIjk: [12, 20, 12, 20, sliceIdx, sliceIdx + 1] as [
                number,
                number,
                number,
                number,
                number,
                number,
              ],
              matchedVoxelCount: 64,
              matchedVoxelsPreview: [[16, 16, sliceIdx] as [number, number, number]],
              voxelSetSha256: MOCK_SHA,
            }

      const comment: SpatialCommentRecord = {
        schemaVersion: 1,
        commentId,
        workspaceId: "ws-ms45",
        projectId,
        volume: opInput.volume as { id: string; revision: number },
        target: (opInput.target as { id: string; revision: number } | undefined) ?? null,
        segmentId: (opInput.segmentId as string | undefined) ?? null,
        segmentIds: (opInput.segmentIds as string[] | undefined) ?? [],
        frameId: String(opInput.frameId ?? "frame-ms45-ct"),
        anchor,
        observation: obsIn as SpatialCommentRecord["observation"],
        message: String(opInput.message ?? ""),
        authorId: "clinician-1",
        intent: "note",
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
        createdAt: MOCK_TIME,
        updatedAt: MOCK_TIME,
      }
      store.comments.push(comment)
      return jsonRes({
        ok: true,
        operationId: op,
        receipt: makeReceipt(op, projectId),
        replayed: false,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          comment,
          grant: null,
          baselineStatus: baselineStatus(comment.target),
          sideEffects: sideEffectsFor(commentId),
        },
      })
    }

    if (op === "comment.send") {
      const commentId = String(opInput.commentId)
      const intent = opInput.intent as "ask" | "edit"
      const comment = store.comments.find((c) => c.commentId === commentId)!
      comment.intent = intent
      const grantId = `grant-${seq}`
      const deliveryId = `del-${seq}`
      seq += 1
      const targetSessionId = (opInput.targetSessionId as string | null | undefined) ?? null
      const roiIn = (opInput.roi as { roiBoundsLPS?: { minLPS: [number, number, number]; maxLPS: [number, number, number] } } | undefined)
      const grant: CommentGrantRecord = {
        schemaVersion: 1,
        grantId,
        deliveryId,
        commentId,
        workspaceId: "ws-ms45",
        projectId,
        intent,
        status: "active",
        deliveryStatus: "pending",
        targetSessionId,
        claimedBySessionId: null,
        claimedByActorId: null,
        claimedAt: null,
        claimOperationId: null,
        repliedAt: null,
        replyId: null,
        linkedReviewId: null,
        linkedEvidenceRefs: [],
        reassignedCount: 0,
        reassignedAt: null,
        reassignedBy: null,
        previousSessionIds: [],
        cancelledAt: null,
        cancelledBy: null,
        cancelReason: null,
        grantedBy: "clinician-1",
        target: comment.target,
        baseApprovedAtGrant: store.approvedHead,
        allowedSegments: (opInput.allowedSegments as string[] | undefined) ?? [],
        roiIjk: intent === "edit" ? [12, 20, 12, 20, 14, 15] : null,
        roiBoundsLPS: intent === "edit" ? (roiIn?.roiBoundsLPS ?? null) : null,
        roiPolygon: null,
        allowedOperations: intent === "edit" ? ["draft.create", "comment.reply"] : ["comment.reply"],
        allowMaskWrite: intent === "edit",
        allowDraftCreate: intent === "edit",
        allowSubmitReview: intent === "edit",
        allowReviewVerdict: false,
        createdAt: MOCK_TIME,
        updatedAt: MOCK_TIME,
      }
      const delivery: CommentDeliveryRecord = {
        schemaVersion: 1,
        deliveryId,
        grantId,
        commentId,
        workspaceId: "ws-ms45",
        projectId,
        intent,
        grantStatus: "active",
        deliveryStatus: "pending",
        targetSessionId,
        claimedBySessionId: null,
        claimedByActorId: null,
        claimedAt: null,
        claimOperationId: null,
        repliedAt: null,
        replyId: null,
        linkedCandidate: null,
        linkedReviewId: null,
        linkedEvidenceRefs: [],
        noChangeConclusion: false,
        reassignedCount: 0,
        reassignedAt: null,
        reassignedBy: null,
        previousSessionIds: [],
        cancelledAt: null,
        cancelledBy: null,
        cancelReason: null,
        dispatchedBy: "clinician-1",
        createdAt: MOCK_TIME,
        updatedAt: MOCK_TIME,
      }
      store.grants.push(grant)
      store.deliveries.push(delivery)
      return jsonRes({
        ok: true,
        operationId: op,
        receipt: makeReceipt(op, projectId),
        replayed: false,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          comment,
          grant,
          delivery,
          baselineStatus: baselineStatus(comment.target),
          sideEffects: sideEffectsFor(commentId),
        },
      })
    }

    if (op === "comment.reassignDelivery") {
      const deliveryId = String(opInput.deliveryId)
      const delivery = store.deliveries.find((d) => d.deliveryId === deliveryId)!
      const grant = store.grants.find((g) => g.grantId === delivery.grantId)!
      const comment = store.comments.find((c) => c.commentId === delivery.commentId)!
      const prev = delivery.targetSessionId
      const next = (opInput.targetSessionId as string | null) ?? null
      if (delivery.deliveryStatus === "pending") {
        if (prev && !delivery.previousSessionIds.includes(prev)) {
          delivery.previousSessionIds.push(prev)
        }
        delivery.targetSessionId = next
        delivery.reassignedCount += 1
        grant.targetSessionId = next
        return jsonRes({
          ok: true,
          operationId: op,
          receipt: makeReceipt(op, projectId),
          replayed: false,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms45",
            projectId,
            reassigned: true,
            outcome: "reassigned",
            previousTargetSessionId: prev,
            delivery,
            existingProgress: null,
            grant,
            comment,
            baselineStatus: baselineStatus(comment.target),
          },
        })
      }
      return jsonRes({
        ok: true,
        operationId: op,
        receipt: makeReceipt(op, projectId),
        replayed: false,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          reassigned: false,
          outcome: "already_claimed",
          previousTargetSessionId: prev,
          delivery,
          existingProgress: {
            deliveryStatus: delivery.deliveryStatus,
            claimedBySessionId: delivery.claimedBySessionId,
            claimedByActorId: delivery.claimedByActorId,
            claimedAt: delivery.claimedAt,
            claimOperationId: delivery.claimOperationId,
            replyId: delivery.replyId,
            repliedAt: delivery.repliedAt,
            linkedCandidate: delivery.linkedCandidate,
            linkedReviewId: delivery.linkedReviewId,
            linkedEvidenceRefs: [],
            noChangeConclusion: delivery.noChangeConclusion,
          },
          grant,
          comment,
          baselineStatus: baselineStatus(comment.target),
        },
      })
    }

    if (op === "comment.inspectDelivery") {
      const deliveryId = String(opInput.deliveryId)
      const delivery = store.deliveries.find((d) => d.deliveryId === deliveryId)!
      const grant = store.grants.find((g) => g.grantId === delivery.grantId)!
      const comment = store.comments.find((c) => c.commentId === delivery.commentId)!
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          delivery,
          grant,
          comment,
          replies: store.replies.filter((r) => r.commentId === comment.commentId),
          baselineStatus: baselineStatus(comment.target),
          claimReceipt: null,
        },
      })
    }

    if (op === "comment.cancelDelivery") {
      const deliveryId = String(opInput.deliveryId)
      const delivery = store.deliveries.find((d) => d.deliveryId === deliveryId)!
      const grant = store.grants.find((g) => g.grantId === delivery.grantId)!
      const comment = store.comments.find((c) => c.commentId === delivery.commentId)!
      const prevStatus = delivery.deliveryStatus
      delivery.deliveryStatus = "cancelled"
      delivery.cancelReason = String(opInput.reason ?? "cancelled")
      grant.status = "revoked"
      grant.deliveryStatus = "cancelled"
      return jsonRes({
        ok: true,
        operationId: op,
        receipt: makeReceipt(op, projectId),
        replayed: false,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          previousDeliveryStatus: prevStatus,
          delivery,
          grant,
          comment,
          baselineStatus: baselineStatus(comment.target),
        },
      })
    }

    if (op === "comment.relocate") {
      const commentId = String(opInput.commentId)
      const comment = store.comments.find((c) => c.commentId === commentId)!
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          commentId,
          volume: comment.volume,
          target: comment.target,
          segmentIds: comment.segmentIds,
          frameId: comment.frameId,
          anchor: comment.anchor,
          recomputedVoxelSetSha256: comment.anchor.voxelSetSha256,
          voxelParityVerified: true,
          baselineStatus: baselineStatus(comment.target),
          viewProjection: null,
        },
      })
    }

    if (op === "comment.reply") {
      const commentId = String(opInput.commentId)
      const comment = store.comments.find((c) => c.commentId === commentId)!
      const reply: CommentReplyRecord = {
        schemaVersion: 1,
        replyId: `rep-${seq++}`,
        commentId,
        grantId: null,
        deliveryId: null,
        sessionId: null,
        workspaceId: "ws-ms45",
        projectId,
        authorId: "clinician-1",
        message: String(opInput.message ?? ""),
        observationIds: [],
        evidenceRefs: [],
        candidate: null,
        reviewId: null,
        noChangeNeeded: Boolean(opInput.noChangeNeeded),
        createdAt: MOCK_TIME,
      }
      store.replies.push(reply)
      return jsonRes({
        ok: true,
        operationId: op,
        receipt: makeReceipt(op, projectId),
        replayed: false,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          commentId,
          reply,
          delivery: null,
          baselineStatus: baselineStatus(comment.target),
          sideEffects: sideEffectsFor(commentId),
        },
      })
    }

    if (op === "review.list") {
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          totalCount: store.reviews.length,
          items: store.reviews,
        },
      })
    }

    if (op === "review.inspect") {
      const reviewId = String(opInput.reviewId)
      const review = store.reviews.find((r) => r.reviewId === reviewId)!
      const stale =
        store.approvedHead !== null &&
        (review.baseApproved === null ||
          review.baseApproved.revision !== store.approvedHead.revision)
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          review,
          currentApprovedHead: store.approvedHead,
          isBaselineStale: stale,
          isCurrentApprovedHead:
            store.approvedHead !== null &&
            store.approvedHead.revision === review.candidate.revision,
          events: [],
        },
      })
    }

    if (op === "review.approve") {
      const reviewId = String(opInput.reviewId)
      const review = store.reviews.find((r) => r.reviewId === reviewId)!
      const updated = {
        ...review,
        status: "approved" as const,
        decidedBy: "clinician-1",
        decidedAt: MOCK_TIME,
        updatedAt: MOCK_TIME,
      }
      store.reviews = store.reviews.map((r) => (r.reviewId === reviewId ? updated : r))
      store.approvedHead = updated.candidate
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          review: updated,
          approvedHead: updated.candidate,
          previousApprovedHead: review.baseApproved,
          decisionEvent: {
            schemaVersion: 1,
            eventId: `rev-ev-${reviewId}`,
            reviewId,
            workspaceId: "ws-ms45",
            projectId,
            eventKind: "approved",
            actorId: "clinician-1",
            reason: null,
            payload: {},
            createdAt: MOCK_TIME,
          },
          alreadyDecided: false,
        },
      })
    }

    if (op === "history.diff") {
      const from = opInput.from as { id: string; revision: number }
      const to = opInput.to as { id: string; revision: number }
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          from,
          to,
          unchanged: false,
          fromContentDigestSha256: MOCK_SHA,
          toContentDigestSha256: MOCK_SHA_2,
          totals: {
            changedSegmentCount: 1,
            addedVoxels: 11,
            removedVoxels: 4,
            netDeltaVoxels: 7,
            volumeDeltaMm3: 14,
            volumeDeltaMl: 0.014,
          },
          segments: [
            {
              segmentId: "seg-2-tumor",
              segmentNumber: 2,
              label: "Tumor",
              unchanged: false,
              addedVoxels: 11,
              removedVoxels: 4,
              netDeltaVoxels: 7,
              voxelCountBefore: 125,
              voxelCountAfter: 132,
              volumeBeforeMm3: 250,
              volumeAfterMm3: 264,
              volumeDeltaMm3: 14,
              volumeDeltaMl: 0.014,
              changedSlices: [14],
              changedBboxIjk: [12, 19, 12, 19, 14, 15],
              beforeDigestSha256: MOCK_SHA,
              afterDigestSha256: MOCK_SHA_2,
              beforeObjectDigestSha256: MOCK_SHA,
              afterObjectDigestSha256: MOCK_SHA_2,
            },
          ],
          recoveryDiagnostics: [],
        },
      })
    }

    if (op === "run.list") {
      return jsonRes({
        ok: true,
        operationId: op,
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms45",
          projectId,
          totalCount: store.runs.length,
          nextCursor: null,
          items: store.runs,
        },
      })
    }

    return jsonRes(
      { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: `Unhandled op ${op}`, retryable: false } },
      404,
    )
  }

  return { fetchImpl, calls, projects }
}

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

describe("MS-45 (UI-02.a) Spatial Comments, Delivery Lifecycle, Review Queue & First-Diff Jump", () => {
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  afterEach(() => {
    if (container) {
      container.remove()
      container = null
    }
  })

  it("extracts authoritative firstChangedSlice and 4-pillar validation summary cleanly", () => {
    const rev = makeReview({
      projectId: "proj-a",
      reviewId: "rev-extract-1",
      changedSlices: [16, 14, 15],
    })
    const diffInfo = extractChangedSlicesAndFirstSlice(rev)
    expect(diffInfo.changedSlices).toEqual([14, 15, 16])
    expect(diffInfo.firstChangedSlice).toBe(14)
    expect(diffInfo.targetSegments[0]?.segmentId).toBe("seg-2-tumor")

    const summary = extractReviewValidationSummary(rev)
    expect(summary.passed).toBe(true)
    expect(summary.pillars).toEqual({
      changeScope: "passed",
      spatialMapping: "passed",
      integrity: "passed",
      boundaryCheck: "passed",
    })
    expect(summary.outOfRoiVoxelCount).toBe(0)
  })

  it("AC1 & AC2: distinguishes 3 actions (note=0 send, ask=read-only, edit=pinned ROI), preserves slice 22 when reply arrives, jumps to first changed slice on '查看差异', and returns to slice 22", async () => {
    const mock = createCommentReviewMock()
    const client = createClient({
      baseUrl: "http://127.0.0.1:45150",
      workspaceId: "ws-ms45",
      token: "tok-clinician",
      fetch: mock.fetchImpl,
    })
    const study = makeStudy("proj-a", "肝脏研究项目 A")
    const sliceEvents: number[] = []

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms45"
          study={study}
          sliceIndex={14}
          activeDraftId={null}
          onSliceChange={(_pid, _vid, z) => sliceEvents.push(z)}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unused")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flush()

    const setTextarea = async (el: HTMLTextAreaElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set
      await act(async () => {
        setter?.call(el, val)
        el.dispatchEvent(new Event("input", { bubbles: true }))
        el.dispatchEvent(new Event("change", { bubbles: true }))
      })
    }

    const setInput = async (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set
      await act(async () => {
        setter?.call(el, val)
        el.dispatchEvent(new Event("input", { bubbles: true }))
        el.dispatchEvent(new Event("change", { bubbles: true }))
      })
    }

    // 1) Action 1: 留下评论 (note) -> comment.create ONLY, ZERO comment.send!
    await act(async () => {
      ;(container!.querySelector('[data-testid="comment-quick-roi-btn"]') as HTMLButtonElement).click()
      ;(container!.querySelector('[data-testid="comment-action-note"]') as HTMLButtonElement).click()
    })
    expect(
      container.querySelector('[data-testid="comment-action-scope-label"]')?.textContent,
    ).toContain("零投递")
    await setTextarea(
      container.querySelector('[data-testid="comment-message-input"]') as HTMLTextAreaElement,
      "第14层纯空间备注：仅记录讨论",
    )
    await act(async () => {
      ;(container!.querySelector('[data-testid="comment-submit-btn"]') as HTMLButtonElement).click()
    })
    await flush()

    expect(mock.calls.filter((c) => c.op === "comment.create")).toHaveLength(1)
    expect(mock.calls.filter((c) => c.op === "comment.send")).toHaveLength(0)

    // 2) Action 2: 询问 Agent (ask) -> comment.create + comment.send(intent="ask")
    await act(async () => {
      ;(container!.querySelector('[data-testid="comment-quick-roi-btn"]') as HTMLButtonElement).click()
      ;(container!.querySelector('[data-testid="comment-action-ask"]') as HTMLButtonElement).click()
    })
    expect(
      container.querySelector('[data-testid="comment-action-scope-label"]')?.textContent,
    ).toContain("只读观察")
    await setTextarea(
      container.querySelector('[data-testid="comment-message-input"]') as HTMLTextAreaElement,
      "询问第14层病灶边缘密度特征",
    )
    await act(async () => {
      ;(container!.querySelector('[data-testid="comment-submit-btn"]') as HTMLButtonElement).click()
    })
    await flush()

    const askSend = mock.calls.find(
      (c) => c.op === "comment.send" && c.input.intent === "ask",
    )
    expect(askSend).toBeDefined()
    expect(askSend?.input.allowedSegments).toBeUndefined()
    expect(askSend?.input.roi).toBeUndefined()

    // 3) Action 3: 请求修改 (edit) on slice 14 -> pins segmentId + roiBoundsLPS + targetSessionId
    await act(async () => {
      ;(container!.querySelector('[data-testid="comment-quick-roi-btn"]') as HTMLButtonElement).click()
      ;(container!.querySelector('[data-testid="comment-action-edit"]') as HTMLButtonElement).click()
    })
    await setInput(
      container.querySelector('[data-testid="comment-target-session-input"]') as HTMLInputElement,
      "sess-agent-old",
    )
    await setTextarea(
      container.querySelector('[data-testid="comment-message-input"]') as HTMLTextAreaElement,
      "请补齐第14层病灶缺口",
    )
    await act(async () => {
      ;(container!.querySelector('[data-testid="comment-submit-btn"]') as HTMLButtonElement).click()
    })
    await flush()

    const editSend = mock.calls.find(
      (c) => c.op === "comment.send" && c.input.intent === "edit",
    )
    expect(editSend).toBeDefined()
    expect(editSend?.input.allowedSegments).toEqual(["seg-1-liver"])
    expect((editSend?.input.roi as { roiBoundsLPS?: unknown })?.roiBoundsLPS).toBeDefined()

    const editComment = mock.projects["proj-a"].comments[2]
    const editDelivery = mock.projects["proj-a"].deliveries[1]

    // Test delivery reassignment UI: reassign from sess-agent-old -> sess-agent-new
    await setInput(
      container.querySelector(
        `[data-testid="delivery-reassign-input-${editDelivery.deliveryId}"]`,
      ) as HTMLInputElement,
      "sess-agent-new",
    )
    await act(async () => {
      ;(
        container!.querySelector(
          `[data-testid="delivery-reassign-btn-${editDelivery.deliveryId}"]`,
        ) as HTMLButtonElement
      ).click()
    })
    await flush()
    expect(
      container.querySelector(
        `[data-testid="delivery-previous-sessions-${editDelivery.deliveryId}"]`,
      )?.textContent,
    ).toContain("sess-agent-old")

    // 4) Researcher moves independently to slice 22 to keep reading!
    const sliceSlider = container.querySelector(
      '[data-testid="slice-slider"]',
    ) as HTMLInputElement
    const sliderSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set
    await act(async () => {
      sliderSetter?.call(sliceSlider, "22")
      sliceSlider.dispatchEvent(new Event("input", { bubbles: true }))
      sliceSlider.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await flush()
    expect(
      container.querySelector('[data-testid="mpr-viewport-axial"]')?.getAttribute(
        "data-slice-index",
      ),
    ).toBe("22")

    // 5) External Agent completes bounded edit, submits review (changedSlices=[14,15]),
    //    records run, AND posts BOTH a candidate reply AND a no-change reply on the ask comment!
    const askComment = mock.projects["proj-a"].comments[1]
    mock.projects["proj-a"].replies.push({
      schemaVersion: 1,
      replyId: "rep-no-change-1",
      commentId: askComment.commentId,
      grantId: mock.projects["proj-a"].grants[0].grantId,
      deliveryId: mock.projects["proj-a"].deliveries[0].deliveryId,
      sessionId: "sess-ask",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      authorId: "agent-external-1",
      message: "只读核查确认边缘连续，无需修改掩膜。",
      observationIds: ["obs-14"],
      evidenceRefs: [],
      candidate: null,
      reviewId: null,
      noChangeNeeded: true,
      createdAt: MOCK_TIME,
    })

    const review = makeReview({
      projectId: "proj-a",
      reviewId: "rev-ms45-01",
      changedSlices: [14, 15],
    })
    mock.projects["proj-a"].reviews.push(review)
    mock.projects["proj-a"].runs.push({
      schemaVersion: 1,
      runId: "run-ms45-01",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      title: "第14层病灶边界修复",
      question: "修复选区缺口",
      initiatorActorId: "agent-external-1",
      initiatorActorType: "agent",
      status: "completed",
      terminalReason: null,
      inputRevisions: [],
      commentId: editComment.commentId,
      deliveryId: editDelivery.deliveryId,
      commentGrantId: editDelivery.grantId,
      budget: { maxSteps: 50, maxObservations: 20, maxJobs: 10, maxDurationMs: 600_000 },
      budgetUsage: {
        stepsUsed: 4,
        observationsUsed: 2,
        jobsLinked: 1,
        elapsedMs: 1200,
        observationFramesUsed: 2,
        observationPixelsUsed: 2048,
        observationBytesUsed: 4096,
        observationElapsedMsUsed: 300,
        exceeded: false,
      },
      latestSeq: 4,
      eventCount: 4,
      linkedJobIds: [],
      linkedReviewIds: ["rev-ms45-01"],
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
      completedAt: MOCK_TIME,
      cancelledAt: null,
      cancelledBy: null,
      derivedFromRunId: null,
      sourceManifestRef: null,
      latestArchiveRef: null,
    })
    editDelivery.deliveryStatus = "replied"
    editDelivery.linkedReviewId = "rev-ms45-01"
    editDelivery.linkedCandidate = { id: "seg-liver-30", revision: 2 }
    mock.projects["proj-a"].replies.push({
      schemaVersion: 1,
      replyId: "rep-cand-1",
      commentId: editComment.commentId,
      grantId: editDelivery.grantId,
      deliveryId: editDelivery.deliveryId,
      sessionId: "sess-agent-new",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      authorId: "agent-external-1",
      message: "已在限定 ROI 内补齐第14层病灶并提交审核。",
      observationIds: ["obs-edit-14"],
      evidenceRefs: [],
      candidate: { id: "seg-liver-30", revision: 2 },
      reviewId: "rev-ms45-01",
      noChangeNeeded: false,
      createdAt: MOCK_TIME,
    })

    // Sync replies & queue from Core -> MUST NOT hijack slice 22!
    await act(async () => {
      ;(container!.querySelector('[data-testid="comments-refresh-btn"]') as HTMLButtonElement).click()
    })
    await flush(10)

    // Viewport MUST STILL BE STRICTLY ON SLICE 22!
    expect(
      container.querySelector('[data-testid="mpr-viewport-axial"]')?.getAttribute(
        "data-slice-index",
      ),
    ).toBe("22")

    // No-change reply stays cleanly in comments and creates ZERO fake review queue entries!
    expect(
      container.querySelector('[data-testid="comment-reply-no-change-rep-no-change-1"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="review-queue-panel"]')?.getAttribute(
        "data-pending-count",
      ),
    ).toBe("1")

    // Complete 5-link citation chain rendered on comment & queue!
    const commentChain = container.querySelector(
      `[data-testid="comment-citation-chain-${editComment.commentId}"]`,
    )
    expect(commentChain?.getAttribute("data-comment-id")).toBe(editComment.commentId)
    expect(commentChain?.getAttribute("data-delivery-id")).toBe(editDelivery.deliveryId)
    expect(commentChain?.getAttribute("data-run-id")).toBe("run-ms45-01")
    expect(commentChain?.getAttribute("data-candidate-ref")).toBe("seg-liver-30@2")
    expect(commentChain?.getAttribute("data-review-id")).toBe("rev-ms45-01")

    // 6) User explicitly clicks "查看差异" on reply -> jumps to FIRST changed slice (14)!
    await act(async () => {
      ;(
        container!.querySelector(
          '[data-testid="comment-reply-view-diff-rep-cand-1"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flush(8)

    expect(
      container.querySelector('[data-testid="mpr-viewport-axial"]')?.getAttribute(
        "data-slice-index",
      ),
    ).toBe("14")

    const diffBanner = container.querySelector('[data-testid="review-diff-banner"]')
    expect(diffBanner).not.toBeNull()
    expect(diffBanner?.getAttribute("data-first-changed-slice")).toBe("14")
    expect(
      container.querySelector('[data-testid="review-diff-target-objects"]')?.textContent,
    ).toContain("seg-2-tumor")
    expect(
      container.querySelector('[data-testid="review-diff-baseline-ref"]')?.textContent,
    ).toContain("seg-liver-30@1")
    expect(
      container.querySelector('[data-testid="review-diff-candidate-ref"]')?.textContent,
    ).toContain("seg-liver-30@2")
    expect(
      container.querySelector('[data-testid="review-diff-delta"]')?.textContent,
    ).toContain("+18 / -2")
    expect(
      container.querySelector('[data-testid="review-diff-validation-summary"]')?.textContent,
    ).toContain("改动范围 通过 ✓")

    // 7) User clicks "返回原视图 (z=22)" -> returns cleanly to slice 22!
    await act(async () => {
      ;(
        container!.querySelector('[data-testid="review-diff-return-btn"]') as HTMLButtonElement
      ).click()
    })
    await flush()
    expect(
      container.querySelector('[data-testid="mpr-viewport-axial"]')?.getAttribute(
        "data-slice-index",
      ),
    ).toBe("22")
    expect(sliceEvents).toContain(14)
    expect(sliceEvents[sliceEvents.length - 1]).toBe(22)

    await act(async () => {
      root.unmount()
    })
  })

  it("AC3: enforces strict project isolation against delayed Project A async fetches and blocks blind approval on stale candidates with explicit '重新比较'", async () => {
    let releaseProjA!: () => void
    const projADeferred = new Promise<void>((resolve) => {
      releaseProjA = resolve
    })

    const staleReview = makeReview({
      projectId: "proj-b",
      reviewId: "rev-stale-b",
      baseRev: 1,
      candRev: 2,
      baseApproved: null,
      changedSlices: [11, 12],
    })
    const projAReview = makeReview({
      projectId: "proj-a",
      reviewId: "rev-only-in-a",
      changedSlices: [7],
    })

    const mock = createCommentReviewMock({
      projects: {
        "proj-a": {
          comments: [],
          grants: [],
          deliveries: [],
          replies: [],
          reviews: [projAReview],
          runs: [],
          approvedHead: null,
        },
        "proj-b": {
          comments: [],
          grants: [],
          deliveries: [],
          replies: [],
          reviews: [staleReview],
          runs: [],
          // Approved head already advanced to @3 -> rev-stale-b is STALE!
          approvedHead: { id: "seg-liver-30", revision: 3 },
        },
      },
      delayCommentList: async (pid) => {
        if (pid === "proj-a") {
          await projADeferred
        }
      },
    })

    const client = createClient({
      baseUrl: "http://127.0.0.1:45151",
      workspaceId: "ws-ms45",
      token: "tok-clinician",
      fetch: mock.fetchImpl,
    })

    // Start controller for Project A (slow), then dispose & switch to Project B
    const ctrlA = new StudioCommentReviewController({
      client,
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      volumeRef: { id: "vol-a", revision: 1 },
      grid: makeGrid(30),
    })
    const ctrlB = new StudioCommentReviewController({
      client,
      workspaceId: "ws-ms45",
      projectId: "proj-b",
      volumeRef: { id: "vol-b", revision: 1 },
      grid: makeGrid(30),
    })

    const refreshA = ctrlA.refresh()
    ctrlA.dispose()
    await ctrlB.refresh()
    releaseProjA()
    await refreshA

    // Project B has strictly Project B's stale review and ZERO leakage from Project A!
    expect(ctrlB.getState().projectId).toBe("proj-b")
    expect(ctrlB.getState().reviews.map((r) => r.review.reviewId)).toEqual([
      "rev-stale-b",
    ])
    expect(ctrlB.getState().reviews[0]?.isBaselineStale).toBe(true)

    // Blind direct approval MUST be blocked locally before hitting approve endpoint!
    const approveAttempt = await ctrlB.approveReview("rev-stale-b")
    expect(approveAttempt).toBe(false)
    expect(mock.calls.filter((c) => c.op === "review.approve")).toHaveLength(0)
    expect(ctrlB.getState().error?.code).toBe("REVISION_CONFLICT")

    // Explicit "重新比较" runs fresh review.inspect + history.diff against approvedHead @3!
    const recompared = await ctrlB.recompareStaleReview("rev-stale-b")
    expect(recompared?.isBaselineStale).toBe(true)
    expect(recompared?.liveRecompareDiff?.totals.addedVoxels).toBe(11)
    expect(recompared?.liveRecompareDiff?.totals.removedVoxels).toBe(4)

    ctrlB.dispose()
  })

  it("AC1 & AC3 UI: renders stale '重新比较' without blind approve, relocates persisted anchor with voxel parity, and handles delivery recover/cancel & stopped run status", async () => {
    const staleRev = makeReview({
      projectId: "proj-a",
      reviewId: "rev-stale-ui",
      baseRev: 1,
      candRev: 2,
      baseApproved: null,
      changedSlices: [14],
    })
    const persistedComment: SpatialCommentRecord = {
      schemaVersion: 1,
      commentId: "cmt-persisted-14",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      volume: { id: "vol-liver-30", revision: 1 },
      target: { id: "seg-liver-30", revision: 1 },
      segmentId: "seg-2-tumor",
      segmentIds: ["seg-2-tumor"],
      frameId: "frame-ms45-ct",
      anchor: {
        kind: "point",
        pointLPS: [0, 0, -2],
        voxelIjk: [16, 16, 14],
        continuousVoxelIjk: [16, 16, 14],
        matchedVoxelCount: 1,
        voxelSetSha256: MOCK_SHA,
      },
      observation: null,
      message: "重启后仍应精准回到第14层 [16,16,14]",
      authorId: "clinician-1",
      intent: "edit",
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      resolutionNote: null,
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    }
    const grant: CommentGrantRecord = {
      schemaVersion: 1,
      grantId: "grant-stop-1",
      deliveryId: "del-stop-1",
      commentId: "cmt-persisted-14",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      intent: "edit",
      status: "revoked",
      deliveryStatus: "cancelled",
      targetSessionId: "sess-orig",
      claimedBySessionId: null,
      claimedByActorId: null,
      claimedAt: null,
      claimOperationId: null,
      repliedAt: null,
      replyId: null,
      linkedReviewId: null,
      linkedEvidenceRefs: [],
      reassignedCount: 0,
      reassignedAt: null,
      reassignedBy: null,
      previousSessionIds: [],
      cancelledAt: MOCK_TIME,
      cancelledBy: "clinician-1",
      cancelReason: "原会话中断后取消",
      grantedBy: "clinician-1",
      target: { id: "seg-liver-30", revision: 1 },
      baseApprovedAtGrant: null,
      allowedSegments: ["seg-2-tumor"],
      roiIjk: [12, 20, 12, 20, 14, 15],
      roiBoundsLPS: { minLPS: [-4, -4, -2], maxLPS: [4, 4, -2] },
      roiPolygon: null,
      allowedOperations: ["draft.create"],
      allowMaskWrite: true,
      allowDraftCreate: true,
      allowSubmitReview: true,
      allowReviewVerdict: false,
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    }
    const delivery: CommentDeliveryRecord = {
      schemaVersion: 1,
      deliveryId: "del-stop-1",
      grantId: "grant-stop-1",
      commentId: "cmt-persisted-14",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      intent: "edit",
      grantStatus: "revoked",
      deliveryStatus: "cancelled",
      targetSessionId: "sess-orig",
      claimedBySessionId: null,
      claimedByActorId: null,
      claimedAt: null,
      claimOperationId: null,
      repliedAt: null,
      replyId: null,
      linkedCandidate: null,
      linkedReviewId: null,
      linkedEvidenceRefs: [],
      noChangeConclusion: false,
      reassignedCount: 0,
      reassignedAt: null,
      reassignedBy: null,
      previousSessionIds: [],
      cancelledAt: MOCK_TIME,
      cancelledBy: "clinician-1",
      cancelReason: "原会话中断后取消",
      dispatchedBy: "clinician-1",
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    }
    const stoppedRun: ResearchRunRecord = {
      schemaVersion: 1,
      runId: "run-stopped-1",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      title: "被中止的研究运行",
      question: "检查第14层",
      initiatorActorId: "agent-external-1",
      initiatorActorType: "agent",
      status: "cancelled",
      terminalReason: "研究人员手动停止",
      inputRevisions: [],
      commentId: "cmt-persisted-14",
      deliveryId: "del-stop-1",
      commentGrantId: "grant-stop-1",
      budget: { maxSteps: 50, maxObservations: 20, maxJobs: 10, maxDurationMs: 600_000 },
      budgetUsage: {
        stepsUsed: 1,
        observationsUsed: 1,
        jobsLinked: 0,
        elapsedMs: 300,
        observationFramesUsed: 1,
        observationPixelsUsed: 1024,
        observationBytesUsed: 2048,
        observationElapsedMsUsed: 100,
        exceeded: false,
      },
      latestSeq: 2,
      eventCount: 2,
      linkedJobIds: [],
      linkedReviewIds: [],
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
      completedAt: null,
      cancelledAt: MOCK_TIME,
      cancelledBy: "clinician-1",
      derivedFromRunId: null,
      sourceManifestRef: null,
      latestArchiveRef: null,
    }

    const mock = createCommentReviewMock({
      projects: {
        "proj-a": {
          comments: [persistedComment],
          grants: [grant],
          deliveries: [delivery],
          replies: [],
          reviews: [staleRev],
          runs: [stoppedRun],
          approvedHead: { id: "seg-liver-30", revision: 3 },
        },
      },
    })

    const client = createClient({
      baseUrl: "http://127.0.0.1:45152",
      workspaceId: "ws-ms45",
      token: "tok-clinician",
      fetch: mock.fetchImpl,
    })

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms45"
          study={makeStudy("proj-a", "项目 A")}
          sliceIndex={22}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unused")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flush(10)

    // Stopped run outcome & cancelled delivery visible in UI
    expect(
      container.querySelector('[data-testid="comment-linked-run-run-stopped-1"]')?.textContent,
    ).toContain("已停止")
    expect(
      container.querySelector('[data-testid="comment-linked-run-run-stopped-1"]')?.textContent,
    ).toContain("研究人员手动停止")

    // Retry original session dispatches a new pending delivery to sess-orig
    await act(async () => {
      ;(
        container!.querySelector(
          '[data-testid="delivery-recover-btn-del-stop-1"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flush(8)
    expect(
      mock.calls.some(
        (c) => c.op === "comment.send" && c.input.targetSessionId === "sess-orig",
      ),
    ).toBe(true)

    // Relocate persisted anchor from slice 22 -> lands on exact voxel [16,16,14] with parity verified!
    await act(async () => {
      ;(
        container!.querySelector(
          '[data-testid="comment-relocate-btn-cmt-persisted-14"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flush(8)
    const relocateBanner = container.querySelector('[data-testid="relocated-anchor-banner"]')
    expect(relocateBanner?.getAttribute("data-voxel-parity")).toBe("true")
    expect(relocateBanner?.getAttribute("data-target-voxel")).toBe("16,16,14")
    expect(
      container.querySelector('[data-testid="mpr-viewport-axial"]')?.getAttribute(
        "data-slice-index",
      ),
    ).toBe("14")

    // Stale candidate review shows "重新比较" and blocks blind approve button!
    expect(
      container.querySelector('[data-testid="review-queue-approve-rev-stale-ui"]'),
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="review-queue-recompare-rev-stale-ui"]'),
    ).not.toBeNull()

    await act(async () => {
      ;(
        container!.querySelector(
          '[data-testid="review-queue-open-diff-rev-stale-ui"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flush(8)
    expect(
      container.querySelector('[data-testid="review-diff-approve-btn"]'),
    ).toBeNull()
    await act(async () => {
      ;(
        container!.querySelector(
          '[data-testid="review-diff-recompare-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flush(8)
    expect(
      container.querySelector('[data-testid="review-diff-live-recompare-result"]')?.textContent,
    ).toContain("+11 / -4")

    await act(async () => {
      root.unmount()
    })
  })

  it("B1 regression: stepping slices in StudyWorkspaceView emits zero React setState-in-render warnings", async () => {
    const mock = createCommentReviewMock()
    const client = createClient({
      baseUrl: "http://127.0.0.1:45153",
      workspaceId: "ws-ms45",
      token: "tok-clinician",
      fetch: mock.fetchImpl,
    })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <StudyWorkspaceView
            client={client}
            workspaceId="ws-ms45"
            study={makeStudy("proj-a", "项目 A")}
            sliceIndex={14}
            activeDraftId={null}
            onSliceChange={() => {}}
            onSelectDraft={() => {}}
            onCreateDraft={async () => {
              throw new Error("unused")
            }}
            onOpenImportSeg={() => {}}
            onReturnToProject={() => {}}
            onRefreshStudy={async () => {}}
          />,
        )
      })
      await flush(6)

      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
        )
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
        )
      })
      await flush(4)

      const renderWarnings = errorSpy.mock.calls
        .map((args) => args.map(String).join(" "))
        .filter((msg) => msg.includes("Cannot update a component"))
      expect(renderWarnings).toEqual([])
    } finally {
      await act(async () => {
        root.unmount()
      })
      errorSpy.mockRestore()
    }
  })

  it("B2 regression: reviewDiffOverlay composites onto a separate display canvas so offscreenRef / viewer.snapshot stays bit-exact identical", async () => {
    const grid = makeGrid(10)
    const width = 32
    const height = 32
    const hu = new Float32Array(width * height).fill(40)
    const baseMask = new Uint8Array(width * height)
    const candMask = new Uint8Array(width * height)
    baseMask[10 * width + 10] = 1
    candMask[10 * width + 10] = 1
    candMask[12 * width + 14] = 1 // added voxel in candidate!

    const fakeStore = {
      grid,
      isVolumeReady: () => true,
      sampleHuAtVoxel: () => 40,
      ensureAxialSlice: async () => {},
      ensureAxialMaskSlice: async () => {},
      ensureFullSegmentMask: async () => {},
      extractPlaneHu: () => hu,
      extractPlaneMask: (ref: { id: string; revision: number }) =>
        ref.revision === 2 ? candMask : baseMask,
    } as unknown as StudioVolumeStore

    const canvasImageDataMap = new WeakMap<HTMLCanvasElement, Uint8ClampedArray>()
    const drawnSources: HTMLCanvasElement[] = []
    const origGetContext = HTMLCanvasElement.prototype.getContext
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL

    HTMLCanvasElement.prototype.getContext = function mockGetContext() {
      const canvasEl = this as HTMLCanvasElement
      return {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        font: "",
        imageSmoothingEnabled: false,
        fillRect: () => {},
        strokeRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        closePath: () => {},
        arc: () => {},
        stroke: () => {},
        fill: () => {},
        save: () => {},
        restore: () => {},
        setLineDash: () => {},
        fillText: () => {},
        createImageData: (w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
        putImageData: (img: { data: Uint8ClampedArray }) => {
          canvasImageDataMap.set(canvasEl, new Uint8ClampedArray(img.data))
        },
        drawImage: (src: HTMLCanvasElement) => {
          drawnSources.push(src)
        },
      } as unknown as CanvasRenderingContext2D
    } as typeof HTMLCanvasElement.prototype.getContext

    HTMLCanvasElement.prototype.toDataURL = function mockToDataURL() {
      const bytes = canvasImageDataMap.get(this as HTMLCanvasElement)
      const encoded = bytes ? Buffer.from(bytes).toString("base64") : ""
      return `data:image/png;base64,${encoded}`
    }

    let capturedGetter:
      | (() => {
          readonly imagePngBase64?: string
          readonly widthPx: number
          readonly heightPx: number
          readonly renderLayerOnly: true
        } | null)
      | null = null

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    const baseProps = {
      store: fakeStore,
      plane: "axial" as const,
      isPrimary: true,
      activeTool: "crosshair" as const,
      crosshairVoxel: [16, 16, 5] as const,
      zoom: 1,
      pan: [0, 0] as const,
      windowWidth: 400,
      windowLevel: 40,
      brushRadiusMm: 4,
      segmentationRef: { id: "seg-liver-30", revision: 1 },
      selectedSegmentId: "seg-1-liver",
      segmentLayers: [
        {
          segmentId: "seg-1-liver",
          label: "Liver",
          visible: true,
          opacity: 0.45,
          colorRgb: [224, 108, 72] as const,
        },
      ],
      showOverlay: true,
      canEdit: true,
      unconfirmedPreviews: [],
      pendingContour: null,
      activeContourPoints: [],
      storeRevision: 1,
      viewportRevision: 1,
      onActivatePlane: () => {},
      onCrosshairChange: () => {},
      onSliceStep: () => {},
      onZoomChange: () => {},
      onPanChange: () => {},
      onWindowLevelChange: () => {},
      onActiveStrokeChange: () => {},
      onCommitStroke: () => {},
      onAddContourPoint: () => {},
      onCommitContour: () => {},
      onRegisterRenderLayerCapture: (
        _plane: "axial" | "coronal" | "sagittal",
        fn: typeof capturedGetter,
      ) => {
        capturedGetter = fn
      },
    }

    try {
      await act(async () => {
        root.render(<MedicalMprViewport {...baseProps} reviewDiffOverlay={null} />)
      })
      const snapWithoutDiff = capturedGetter?.()
      expect(snapWithoutDiff?.imagePngBase64).toBeTruthy()

      drawnSources.length = 0
      await act(async () => {
        root.render(
          <MedicalMprViewport
            {...baseProps}
            reviewDiffOverlay={{
              baselineRef: { id: "seg-liver-30", revision: 1 },
              candidateRef: { id: "seg-liver-30", revision: 2 },
              segmentIds: ["seg-1-liver"],
              mode: "diff",
            }}
          />,
        )
      })
      const snapWithDiff = capturedGetter?.()
      expect(snapWithDiff?.imagePngBase64).toBeTruthy()
      // Bit-exact render-layer parity: offscreenRef MUST be identical with reviewDiffOverlay open vs closed!
      expect(snapWithDiff!.imagePngBase64).toBe(snapWithoutDiff!.imagePngBase64)

      // Meanwhile canvasRef composited the separate diffOffscreenRef canvas with cyan added pixels!
      expect(drawnSources.length).toBeGreaterThanOrEqual(1)
      const diffCanvasBytes = canvasImageDataMap.get(drawnSources[drawnSources.length - 1])
      expect(diffCanvasBytes).toBeDefined()
      const addedIdx = (12 * width + 14) * 4
      const offscreenBytes = Buffer.from(snapWithoutDiff!.imagePngBase64!, "base64")
      expect(diffCanvasBytes![addedIdx]).not.toBe(offscreenBytes[addedIdx])
    } finally {
      await act(async () => {
        root.unmount()
      })
      HTMLCanvasElement.prototype.getContext = origGetContext
      HTMLCanvasElement.prototype.toDataURL = origToDataURL
    }
  })

  it("B3 regression: clicking '重新比较' on AgentPresencePanel runs real history.diff via commentReviewController and synchronizes ReviewDiffBanner & ReviewQueuePanel", async () => {
    const staleRev = makeReview({
      projectId: "proj-a",
      reviewId: "rev-b3-sync",
      candRev: 2,
      baseApproved: { id: "seg-liver-30", revision: 1 },
      changedSlices: [14],
    })
    const mock = createCommentReviewMock({
      projects: {
        "proj-a": {
          comments: [],
          grants: [],
          deliveries: [],
          replies: [],
          reviews: [staleRev],
          runs: [],
          approvedHead: { id: "seg-liver-30", revision: 3 },
        },
      },
    })
    const client = createClient({
      baseUrl: "http://127.0.0.1:45154",
      workspaceId: "ws-ms45",
      token: "tok-clinician",
      fetch: mock.fetchImpl,
    })

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms45"
          study={makeStudy("proj-a", "项目 A")}
          sliceIndex={22}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unused")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flush(10)

    // Open ReviewDiffBanner first
    await act(async () => {
      ;(
        container!.querySelector(
          '[data-testid="review-queue-open-diff-rev-b3-sync"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flush(8)
    expect(container.querySelector('[data-testid="review-diff-live-recompare-result"]')).toBeNull()

    // Click "重新比较" on AgentPresencePanel (NOT ReviewDiffBanner!)
    const presenceRecompareBtn = container.querySelector(
      '[data-testid="review-recompare-btn-rev-b3-sync"]',
    ) as HTMLButtonElement
    expect(presenceRecompareBtn).not.toBeNull()
    await act(async () => {
      presenceRecompareBtn.click()
    })
    await flush(8)

    // Real history.diff MUST have been called and ReviewDiffBanner MUST reflect live recompare delta!
    const diffCalls = mock.calls.filter((c) => c.op === "history.diff")
    expect(diffCalls.length).toBeGreaterThanOrEqual(1)
    expect(
      container.querySelector('[data-testid="review-diff-live-recompare-result"]')?.textContent,
    ).toContain("+11 / -4")

    await act(async () => {
      root.unmount()
    })
  })

  it("B4 & Polish 1-3 regression: surfaces history.diff & top review queue errors, preserves user input on failure, preserves return slice across relocate->openReviewDiff, validates collinear ROI, and keeps 409 conflict error", async () => {
    // 1) Polish #2: Collinear 3-point sliceROI rejected client-side with zero Core calls
    const collinearPixels = [
      [2, 2],
      [4, 4],
      [6, 6],
    ] as const
    expect(validateSliceRoiPolygonPixels(collinearPixels).ok).toBe(false)
    const collinearLps = [
      [-14, -14, -2],
      [-12, -12, -2],
      [-10, -10, -2],
    ] as const
    expect(validateSliceRoiPolygonLPS(collinearLps).ok).toBe(false)

    // 2) Controller tests for B4 (history.diff 500 error), Polish #1 (relocate -> openReviewDiff -> close restores 22),
    //    Polish #2 (collinear sliceROI blocked), Polish #3 (409 conflict preserved across auto-recompare)
    let failHistoryDiff = false
    let conflictOnApprove = false
    const rev = makeReview({
      projectId: "proj-a",
      reviewId: "rev-b4-1",
      candRev: 2,
      baseApproved: { id: "seg-liver-30", revision: 1 },
      changedSlices: [14],
    })
    const cmt: SpatialCommentRecord = {
      schemaVersion: 1,
      commentId: "cmt-p1-14",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      volume: { id: "vol-liver-30", revision: 1 },
      target: { id: "seg-liver-30", revision: 1 },
      segmentId: "seg-2-tumor",
      segmentIds: ["seg-2-tumor"],
      frameId: "frame-ms45-ct",
      anchor: {
        kind: "point",
        pointLPS: [0, 0, -2],
        voxelIjk: [16, 16, 14],
        continuousVoxelIjk: [16, 16, 14],
        matchedVoxelCount: 1,
        voxelSetSha256: MOCK_SHA,
      },
      observation: null,
      authorId: "clinician-1",
      intent: "edit",
      message: "定位后查看差异测试",
      status: "open",
      resolutionNote: null,
      resolvedBy: null,
      resolvedAt: null,
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    }
    const baseMock = createCommentReviewMock({
      projects: {
        "proj-a": {
          comments: [cmt],
          grants: [],
          deliveries: [],
          replies: [],
          reviews: [rev],
          runs: [],
          approvedHead: { id: "seg-liver-30", revision: 1 },
        },
      },
    })

    const wrappedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      const opMatch = /\/v1\/operations\/([^/?]+)/.exec(url)
      const op = opMatch ? opMatch[1] : ""
      if (op === "history.diff" && failHistoryDiff) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: "INTERNAL_ERROR",
              message: "history.diff worker crashed",
              retryable: true,
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        )
      }
      if (op === "review.approve" && conflictOnApprove) {
        baseMock.projects["proj-a"].approvedHead = { id: "seg-liver-30", revision: 3 }
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: "REVISION_CONFLICT",
              message: "approvedHead advanced from @1 to @3",
              retryable: false,
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        )
      }
      return baseMock.fetchImpl(input, init)
    }

    const client = createClient({
      baseUrl: "http://127.0.0.1:45155",
      workspaceId: "ws-ms45",
      token: "tok-clinician",
      fetch: wrappedFetch,
    })
    const ctrl = new StudioCommentReviewController({
      client,
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      volumeRef: { id: "vol-liver-30", revision: 1 },
      grid: makeGrid(30),
    })
    await ctrl.refresh()

    // Polish #2: controller rejects collinear sliceROI with 0 comment.create calls
    const badAnchor: StagedSliceRoiSpatialAnchor = {
      kind: "sliceROI",
      plane: "axial",
      sliceIndex: 14,
      polygonPixel: collinearPixels,
      polygonLPS: collinearLps,
      normalLPS: [0, 0, 1],
      planeOriginLPS: [-16, -16, -2],
      observation: {
        observationId: "obs-bad",
        plane: "axial",
        sliceIndex: 14,
        widthPx: 32,
        heightPx: 32,
        pixelConvention: "zero-based pixel center",
        originLPS: [-16, -16, -2],
        stepULPS: [1, 0, 0],
        stepVLPS: [0, 1, 0],
        frameId: "frame-ms45-ct",
        sourceViewportRevision: 1,
        windowWidth: 400,
        windowLevel: 40,
      },
      derivedRoiBoundsLPS: { minLPS: [-14, -14, -2], maxLPS: [-10, -10, -2] },
    }
    const rejectedCollinear = await ctrl.submitSpatialComment({
      action: "edit",
      anchor: badAnchor,
      message: "退化多边形测试",
      targetSegmentation: { id: "seg-liver-30", revision: 1 },
      segmentId: "seg-2-tumor",
    })
    expect(rejectedCollinear).toBeNull()
    expect(ctrl.getState().error?.code).toBe("INVALID_ARGUMENT")
    expect(baseMock.calls.filter((c) => c.op === "comment.create")).toHaveLength(0)

    // Polish #1: Slice 22 -> relocateComment(14) -> openReviewDiff(14) -> closeReviewDiff() restores 22!
    const snap22 = {
      plane: "axial" as const,
      sliceIndex: 22,
      crosshairVoxel: [16, 16, 22] as const,
      windowWidth: 400,
      windowLevel: 40,
      zoom: 1,
      pan: [0, 0] as const,
    }
    await ctrl.relocateComment({
      commentId: "cmt-p1-14",
      currentViewSnapshot: snap22,
    })
    await ctrl.openReviewDiff({
      reviewId: "rev-b4-1",
      currentViewSnapshot: { ...snap22, sliceIndex: 14, crosshairVoxel: [16, 16, 14] },
    })
    const restoredAfterClose = ctrl.closeReviewDiff()
    expect(restoredAfterClose?.sliceIndex).toBe(22)

    // B4: history.diff failure MUST surface in state.error and NOT emit false success feedback!
    failHistoryDiff = true
    const failedRecompare = await ctrl.recompareStaleReview("rev-b4-1")
    expect(failedRecompare).toBeNull()
    expect(ctrl.getState().error?.code).toBe("INTERNAL_ERROR")
    expect(ctrl.getState().feedbackMessage).toBeNull()
    failHistoryDiff = false

    // Polish #3: 409 REVISION_CONFLICT on approveReview preserves conflict diagnostic after auto-recompare
    conflictOnApprove = true
    const approved = await ctrl.approveReview("rev-b4-1")
    expect(approved).toBe(false)
    expect(ctrl.getState().error?.code).toBe("REVISION_CONFLICT")
    expect(ctrl.getState().reviews[0]?.isBaselineStale).toBe(true)
    ctrl.dispose()

    // 3) B4: SpatialCommentPanel preserves messageInput, replyDrafts & reassignDrafts when handlers return false!
    const pendingDelivery: CommentDeliveryRecord = {
      schemaVersion: 1,
      deliveryId: "del-b4-fail",
      commentId: "cmt-p1-14",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      intent: "edit",
      grantId: "gr-1",
      targetSessionId: "sess-a",
      previousSessionIds: [],
      deliveryStatus: "pending",
      claimedByActorId: null,
      claimedBySessionId: null,
      claimOperationId: null,
      claimedAt: null,
      replyId: null,
      repliedAt: null,
      linkedCandidate: null,
      linkedReviewId: null,
      noChangeConclusion: null,
      reassignedCount: 0,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
      dispatchedBy: "clinician-1",
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    }
    const panelState = {
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      volumeId: "vol-liver-30",
      loading: false,
      submitting: false,
      busyActionKey: null,
      error: null,
      feedbackMessage: null,
      comments: [
        {
          comment: cmt,
          deliveries: [pendingDelivery],
          grants: [],
          replies: [],
          linkedRuns: [],
          unreadReplyCount: 0,
          citationChain: {
            commentId: cmt.commentId,
            deliveryId: pendingDelivery.deliveryId,
            grantId: "gr-1",
            runId: null,
            candidateRef: null,
            reviewId: null,
          },
          sideEffects: {
            dispatchCount: 1,
            activeDeliveryCount: 1,
            maskWriteCount: 0,
          },
        },
      ],
      reviews: [],
      pendingReviewCount: 0,
      unreadReplyCount: 0,
      activeCommentId: null,
      activeReviewDiff: null,
      relocatedAnchor: null,
      lastSyncedAt: MOCK_TIME,
    }

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    const stagedPoint = {
      kind: "point" as const,
      plane: "axial" as const,
      sliceIndex: 14,
      pointPixel: [16, 16] as const,
      pointLPS: [0, 0, -2] as const,
      voxelIjk: [16, 16, 14] as const,
      observation: badAnchor.observation,
      derivedRoiBoundsLPS: { minLPS: [-2, -2, -3], maxLPS: [2, 2, -1] },
    }
    await act(async () => {
      root.render(
        <SpatialCommentPanel
          state={panelState}
          activeTool="crosshair"
          stagedAnchor={stagedPoint}
          activeRoiVertexCount={0}
          availableSegments={[{ segmentId: "seg-2-tumor", label: "Tumor" }]}
          selectedSegmentId="seg-2-tumor"
          activeSegmentationRef={{ id: "seg-liver-30", revision: 1 }}
          onSelectAnchorTool={() => {}}
          onQuickStageCrosshairRoi={() => {}}
          onFinalizeRoi={() => {}}
          onClearAnchor={() => {}}
          onSubmitComment={async () => false}
          onRefresh={() => {}}
          onSelectComment={() => {}}
          onRelocateComment={() => {}}
          onReturnFromRelocate={() => {}}
          onRecoverDelivery={() => {}}
          onReassignDelivery={async () => false}
          onCancelDelivery={() => {}}
          onReplyComment={async () => false}
          onResolveComment={() => {}}
          onOpenReviewDiff={() => {}}
        />,
      )
    })

    const msgEl = container.querySelector('[data-testid="comment-message-input"]') as HTMLTextAreaElement
    const reassignEl = container.querySelector(
      '[data-testid="delivery-reassign-input-del-b4-fail"]',
    ) as HTMLInputElement
    const replyEl = container.querySelector(
      '[data-testid="comment-reply-input-cmt-p1-14"]',
    ) as HTMLInputElement

    const setTA = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
    const setIN = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
    await act(async () => {
      setTA?.call(msgEl, "保留这条失败的评论内容")
      msgEl.dispatchEvent(new Event("input", { bubbles: true }))
      setIN?.call(reassignEl, "sess-next")
      reassignEl.dispatchEvent(new Event("input", { bubbles: true }))
      setIN?.call(replyEl, "保留这条失败的线程回复")
      replyEl.dispatchEvent(new Event("input", { bubbles: true }))
    })

    await act(async () => {
      ;(container!.querySelector('[data-testid="comment-submit-btn"]') as HTMLButtonElement).click()
      ;(container!.querySelector('[data-testid="delivery-reassign-btn-del-b4-fail"]') as HTMLButtonElement).click()
      ;(container!.querySelector('[data-testid="comment-reply-submit-cmt-p1-14"]') as HTMLButtonElement).click()
    })
    await flush(4)

    // Failed Core calls MUST NEVER wipe user-typed inputs!
    expect(msgEl.value).toBe("保留这条失败的评论内容")
    expect(reassignEl.value).toBe("sess-next")
    expect(replyEl.value).toBe("保留这条失败的线程回复")

    await act(async () => {
      root.unmount()
    })

    // 4) B4: Top-level "审核队列" in App.tsx renders role="alert" diagnostic error instead of empty state when review.list returns 500
    const appFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "system.health",
            data: {
              schemaVersion: 1,
              status: "ok",
              service: {
                name: "medical-spatial-core",
                version: "0.1.0",
                runtime: "node",
                nodeVersion: "v24.18.0",
                workspaces: ["ws-ms45"],
              },
              sqlite: {
                driver: "node:sqlite",
                status: "ok",
                sqliteVersion: "3.53.1",
                journalMode: "wal",
                foreignKeysEnabled: true,
              },
              worker: {
                status: "ok",
                protocolVersion: 1,
                expectedProtocolVersion: 1,
                engineVersion: "0.1.0",
                pythonVersion: "3.12.13",
                libraries: { numpy: "2.5.5" },
              },
              checkedAt: MOCK_TIME,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/v1/operations/workspace.inspect")) {
        return jsonRes({
          ok: true,
          operationId: "workspace.inspect",
          data: {
            schemaVersion: 1,
            protocolVersion: 1,
            workspaceId: "ws-ms45",
            workspace: {
              schemaVersion: 1,
              workspaceId: "ws-ms45",
              createdAt: MOCK_TIME,
              sqlite: {
                driver: "node:sqlite",
                sqliteVersion: "3.53.1",
                schemaUserVersion: 10,
                foreignKeysEnabled: true,
                journalMode: "wal",
                synchronousMode: "NORMAL",
                busyTimeoutMs: 5000,
              },
              appliedMigrations: [
                { version: 10, name: "v10", appliedAt: MOCK_TIME },
              ],
              layout: {
                databaseFile: "core.sqlite",
                assetsDir: "assets/sha256",
                stagingDir: "staging",
                cacheDir: "cache/derived",
                exportsDir: "exports",
              },
            },
            projects: [
              {
                schemaVersion: 1,
                workspaceId: "ws-ms45",
                projectId: "proj-a",
                name: "项目 A",
                artifactCount: 0,
                entrySceneRef: null,
                createdAt: MOCK_TIME,
                updatedAt: MOCK_TIME,
              },
            ],
            totalProjectCount: 1,
            nextProjectCursor: null,
            activeJobs: [],
            availableOperationIds: ["project.inspect", "review.list"],
            latestEventSequence: 1,
          },
        })
      }
      if (url.includes("/v1/operations/project.inspect")) {
        return jsonRes({
          ok: true,
          operationId: "project.inspect",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms45",
            projectId: "proj-a",
            project: {
              schemaVersion: 1,
              workspaceId: "ws-ms45",
              projectId: "proj-a",
              name: "项目 A",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            entrySceneRef: null,
            artifacts: [],
            totalArtifactCount: 0,
            nextCursor: null,
            availableOperationIds: [],
          },
        })
      }
      if (url.includes("/v1/operations/draft.list")) {
        return jsonRes({
          ok: true,
          operationId: "draft.list",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms45",
            projectId: "proj-a",
            totalCount: 0,
            items: [],
          },
        })
      }
      if (url.includes("/v1/operations/review.list")) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: "INTERNAL_ERROR",
              message: "review queue backend unavailable",
              retryable: true,
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        )
      }
      return baseMock.fetchImpl(input, init)
    }

    const appContainer = document.createElement("div")
    document.body.append(appContainer)
    const appRoot = createRoot(appContainer)
    try {
      await act(async () => {
        appRoot.render(
          <App
            apiBaseUrl="http://127.0.0.1:45156"
            initialWorkspaceId="ws-ms45"
            initialToken="tok-clinician"
            fetchImpl={appFetch}
          />,
        )
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25))
      })
      await flush(12)
      const reviewsNavBtn = appContainer.querySelector(
        '[data-testid="nav-reviews"]',
      ) as HTMLButtonElement
      expect(reviewsNavBtn).not.toBeNull()
      await act(async () => {
        reviewsNavBtn.click()
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25))
      })
      await flush(12)

      const errAlert = appContainer.querySelector('[data-testid="top-review-queue-error"]')
      expect(errAlert).not.toBeNull()
      expect(errAlert?.getAttribute("role")).toBe("alert")
      expect(errAlert?.textContent).toContain("INTERNAL_ERROR")
      expect(appContainer.textContent).not.toContain("当前项目暂无审核候选")
    } finally {
      await act(async () => {
        appRoot.unmount()
      })
      appContainer.remove()
    }
  })

  it("B5 regression: synchronous in-flight guards prevent duplicate HTTP calls on double-click and disable comment action buttons while busy", async () => {
    const rev = makeReview({
      projectId: "proj-a",
      reviewId: "rev-b5-lock",
      candRev: 2,
      baseApproved: { id: "seg-liver-30", revision: 1 },
      changedSlices: [14],
    })
    const del: CommentDeliveryRecord = {
      schemaVersion: 1,
      deliveryId: "del-b5-lock",
      commentId: "cmt-b5-1",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      intent: "edit",
      grantId: "gr-b5",
      targetSessionId: "sess-a",
      previousSessionIds: [],
      deliveryStatus: "pending",
      claimedByActorId: null,
      claimedBySessionId: null,
      claimOperationId: null,
      claimedAt: null,
      replyId: null,
      repliedAt: null,
      linkedCandidate: null,
      linkedReviewId: null,
      noChangeConclusion: null,
      reassignedCount: 0,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
      dispatchedBy: "clinician-1",
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    }
    const baseMock = createCommentReviewMock({
      projects: {
        "proj-a": {
          comments: [],
          grants: [],
          deliveries: [del],
          replies: [],
          reviews: [rev],
          runs: [],
          approvedHead: { id: "seg-liver-30", revision: 1 },
        },
      },
    })

    let activeGateOp: string | null = null
    let releaseActiveGate: (() => void) | null = null
    const deferredFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      const opMatch = /\/v1\/operations\/([^/?]+)/.exec(url)
      const op = opMatch ? opMatch[1] : ""
      if (activeGateOp !== null && op === activeGateOp) {
        activeGateOp = null
        await new Promise<void>((resolve) => {
          releaseActiveGate = resolve
        })
      }
      return baseMock.fetchImpl(input, init)
    }

    const client = createClient({
      baseUrl: "http://127.0.0.1:45157",
      workspaceId: "ws-ms45",
      token: "tok-clinician",
      fetch: deferredFetch,
    })
    const ctrl = new StudioCommentReviewController({
      client,
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      volumeRef: { id: "vol-liver-30", revision: 1 },
      grid: makeGrid(30),
    })

    const anchor = {
      kind: "point" as const,
      plane: "axial" as const,
      sliceIndex: 14,
      pointPixel: [16, 16] as const,
      pointLPS: [0, 0, -2] as const,
      voxelIjk: [16, 16, 14] as const,
      observation: {
        observationId: "obs-b5",
        plane: "axial" as const,
        sliceIndex: 14,
        widthPx: 32,
        heightPx: 32,
        pixelConvention: "zero-based pixel center" as const,
        originLPS: [-16, -16, -2] as const,
        stepULPS: [1, 0, 0] as const,
        stepVLPS: [0, 1, 0] as const,
        frameId: "frame-ms45-ct",
        sourceViewportRevision: 1,
        windowWidth: 400,
        windowLevel: 40,
      },
      derivedRoiBoundsLPS: { minLPS: [-2, -2, -3] as const, maxLPS: [2, 2, -1] as const },
    }

    // 1) Double-fire submitSpatialComment synchronously -> strictly 1 comment.create call!
    const createCountBefore = baseMock.calls.filter((c) => c.op === "comment.create").length
    activeGateOp = "comment.create"
    const p1 = ctrl.submitSpatialComment({
      action: "note",
      anchor,
      message: "防双击测试",
      targetSegmentation: null,
      segmentId: null,
    })
    const p2 = ctrl.submitSpatialComment({
      action: "note",
      anchor,
      message: "防双击测试",
      targetSegmentation: null,
      segmentId: null,
    })
    expect(await p2).toBeNull()
    releaseActiveGate?.()
    await p1
    expect(baseMock.calls.filter((c) => c.op === "comment.create").length - createCountBefore).toBe(1)

    // 2) Double-fire reassignDelivery synchronously -> strictly 1 comment.reassignDelivery call!
    const rBefore = baseMock.calls.filter((c) => c.op === "comment.reassignDelivery").length
    activeGateOp = "comment.reassignDelivery"
    const r1 = ctrl.reassignDelivery({
      deliveryId: "del-b5-lock",
      targetSessionId: "sess-b",
      expectedTargetSessionId: "sess-a",
    })
    const r2 = ctrl.reassignDelivery({
      deliveryId: "del-b5-lock",
      targetSessionId: "sess-b",
      expectedTargetSessionId: "sess-a",
    })
    expect(await r2).toBeNull()
    releaseActiveGate?.()
    await r1
    expect(baseMock.calls.filter((c) => c.op === "comment.reassignDelivery").length - rBefore).toBe(1)

    // 3) Double-fire recompareStaleReview synchronously -> strictly 1 review.inspect call!
    const inspBefore = baseMock.calls.filter((c) => c.op === "review.inspect").length
    activeGateOp = "review.inspect"
    const rc1 = ctrl.recompareStaleReview("rev-b5-lock")
    const rc2 = ctrl.recompareStaleReview("rev-b5-lock")
    expect(await rc2).toBeNull()
    releaseActiveGate?.()
    await rc1
    expect(baseMock.calls.filter((c) => c.op === "review.inspect").length - inspBefore).toBe(1)

    // 4) Double-fire approveReview synchronously -> strictly 1 review.approve call!
    const appBefore = baseMock.calls.filter((c) => c.op === "review.approve").length
    activeGateOp = "review.approve"
    const ap1 = ctrl.approveReview("rev-b5-lock", undefined, {
      fallbackTarget: {
        candidateRef: rev.candidate,
        baseApprovedRef: rev.baseApproved,
        contentHash: rev.contentHash,
        validationId: rev.validationId,
        isBaselineStale: false,
      },
    })
    const ap2 = ctrl.approveReview("rev-b5-lock", undefined, {
      fallbackTarget: {
        candidateRef: rev.candidate,
        baseApprovedRef: rev.baseApproved,
        contentHash: rev.contentHash,
        validationId: rev.validationId,
        isBaselineStale: false,
      },
    })
    expect(await ap2).toBe(false)
    releaseActiveGate?.()
    await ap1
    expect(baseMock.calls.filter((c) => c.op === "review.approve").length - appBefore).toBe(1)
    ctrl.dispose()

    // 5) SpatialCommentPanel disables relocate, resolve, and reply view-diff buttons while busyActionKey !== null
    const busyComment: SpatialCommentRecord = {
      schemaVersion: 1,
      commentId: "cmt-busy-ui",
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      volume: { id: "vol-liver-30", revision: 1 },
      target: { id: "seg-liver-30", revision: 1 },
      segmentId: "seg-2-tumor",
      segmentIds: ["seg-2-tumor"],
      frameId: "frame-ms45-ct",
      anchor: {
        kind: "point",
        pointLPS: [0, 0, -2],
        voxelIjk: [16, 16, 14],
        continuousVoxelIjk: [16, 16, 14],
        matchedVoxelCount: 1,
        voxelSetSha256: MOCK_SHA,
      },
      observation: null,
      authorId: "clinician-1",
      intent: "edit",
      message: "忙碌态按钮禁用检查",
      status: "open",
      resolutionNote: null,
      resolvedBy: null,
      resolvedAt: null,
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    }
    const busyReply: CommentReplyRecord = {
      schemaVersion: 1,
      replyId: "rep-busy-ui",
      commentId: "cmt-busy-ui",
      grantId: null,
      deliveryId: null,
      sessionId: null,
      workspaceId: "ws-ms45",
      projectId: "proj-a",
      authorId: "agent-1",
      message: "含候选",
      noChangeNeeded: false,
      candidate: { id: "seg-liver-30", revision: 2 },
      reviewId: "rev-b5-lock",
      observationIds: [],
      evidenceRefs: [],
      createdAt: MOCK_TIME,
    }

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        <SpatialCommentPanel
          state={{
            workspaceId: "ws-ms45",
            projectId: "proj-a",
            volumeId: "vol-liver-30",
            loading: false,
            submitting: false,
            busyActionKey: "relocate:cmt-busy-ui",
            error: null,
            feedbackMessage: null,
            comments: [
              {
                comment: busyComment,
                deliveries: [],
                grants: [],
                replies: [busyReply],
                linkedRuns: [],
                unreadReplyCount: 0,
                citationChain: {
                  commentId: "cmt-busy-ui",
                  deliveryId: null,
                  grantId: null,
                  runId: "run-1",
                  candidateRef: { id: "seg-liver-30", revision: 2 },
                  reviewId: "rev-b5-lock",
                },
                sideEffects: {
                  dispatchCount: 1,
                  activeDeliveryCount: 0,
                  maskWriteCount: 1,
                },
              },
            ],
            reviews: [],
            pendingReviewCount: 0,
            unreadReplyCount: 0,
            activeCommentId: null,
            activeReviewDiff: null,
            relocatedAnchor: null,
            lastSyncedAt: MOCK_TIME,
          }}
          activeTool="crosshair"
          stagedAnchor={null}
          activeRoiVertexCount={0}
          availableSegments={[{ segmentId: "seg-2-tumor", label: "Tumor" }]}
          selectedSegmentId="seg-2-tumor"
          activeSegmentationRef={{ id: "seg-liver-30", revision: 1 }}
          onSelectAnchorTool={() => {}}
          onQuickStageCrosshairRoi={() => {}}
          onFinalizeRoi={() => {}}
          onClearAnchor={() => {}}
          onSubmitComment={async () => true}
          onRefresh={() => {}}
          onSelectComment={() => {}}
          onRelocateComment={() => {}}
          onReturnFromRelocate={() => {}}
          onRecoverDelivery={() => {}}
          onReassignDelivery={async () => true}
          onCancelDelivery={() => {}}
          onReplyComment={async () => true}
          onResolveComment={() => {}}
          onOpenReviewDiff={() => {}}
        />,
      )
    })

    expect(
      (container.querySelector('[data-testid="comment-relocate-btn-cmt-busy-ui"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (container.querySelector('[data-testid="comment-resolve-btn-cmt-busy-ui"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (container.querySelector('[data-testid="comment-reply-view-diff-rep-busy-ui"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    await act(async () => {
      root.unmount()
    })
  })
})
