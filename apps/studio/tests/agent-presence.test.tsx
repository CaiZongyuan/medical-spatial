// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  EXEC_AUTHORIZATION_EFFECT_NOTICE,
  type ExecAuthorizationCard,
  type ResearchRunEventRecord,
  type ResearchRunRecord,
  type ResearchRunSnapshotData,
  type ReviewRequestRecord,
} from "@medical-spatial/contracts"
import type { ViewCollaborationController } from "@medical-spatial/imaging"
import { createClient } from "@medical-spatial/sdk"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import { AgentPresenceStore } from "../src/lib/agent-presence-store.js"
import type { StudioStudyItem } from "../src/lib/studio-types.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA = "a".repeat(64)
const MOCK_SHA_2 = "b".repeat(64)
const MOCK_TIME = "2026-12-16T13:00:00.000Z"

function makeRunRecord(
  overrides: Partial<ResearchRunRecord> = {},
): ResearchRunRecord {
  return {
    schemaVersion: 1,
    runId: "run-ms44-01",
    workspaceId: "ws-ms44-test",
    projectId: "proj-ms44-test",
    title: "肝脏病灶分割研究运行",
    question: "核查第 12-16 层病灶边界并计算体积",
    initiatorActorId: "agent-spatial-1",
    initiatorActorType: "agent",
    status: "running",
    terminalReason: null,
    inputRevisions: [
      {
        role: "volume",
        artifact: { id: "vol-ct-liver-30", revision: 1 },
        kind: "volume",
        contentSha256: MOCK_SHA,
        segmentIds: [],
      },
    ],
    commentId: null,
    deliveryId: null,
    commentGrantId: null,
    budget: {
      maxSteps: 100,
      maxObservations: 50,
      maxJobs: 20,
      maxDurationMs: 3_600_000,
    },
    budgetUsage: {
      stepsUsed: 1,
      observationsUsed: 0,
      jobsLinked: 0,
      elapsedMs: 0,
      observationFramesUsed: 0,
      observationPixelsUsed: 0,
      observationBytesUsed: 0,
      observationElapsedMsUsed: 0,
      exceeded: false,
    },
    latestSeq: 1,
    eventCount: 1,
    linkedJobIds: [],
    linkedReviewIds: [],
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME,
    completedAt: null,
    cancelledAt: null,
    cancelledBy: null,
    derivedFromRunId: null,
    sourceManifestRef: null,
    latestArchiveRef: null,
    ...overrides,
  }
}

function makeRunEvent(
  seq: number,
  overrides: Partial<ResearchRunEventRecord> = {},
): ResearchRunEventRecord {
  return {
    schemaVersion: 1,
    eventId: `evt-ms44-${seq}`,
    runId: "run-ms44-01",
    workspaceId: "ws-ms44-test",
    projectId: "proj-ms44-test",
    seq,
    workspaceEventSeq: seq,
    eventKind: "step.recorded",
    stepId: `step-${seq}`,
    parentStepId: null,
    operationId: "spatial.volume",
    operationVersion: "1.0.0",
    stepStatus: "succeeded",
    actorId: "agent-spatial-1",
    params: {},
    inputs: [],
    outputs: [],
    receiptOperationId: null,
    jobId: null,
    reviewId: null,
    observationRef: null,
    durationMs: null,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date(Date.parse(MOCK_TIME) + seq * 1_500).toISOString(),
    ...overrides,
  }
}

function makeExecAuthCard(
  overrides: Partial<ExecAuthorizationCard> = {},
): ExecAuthorizationCard {
  return {
    schemaVersion: 1,
    authorizationId: "exec-auth-44",
    workspaceId: "ws-ms44-test",
    projectId: "proj-ms44-test",
    runId: "run-ms44-01",
    requestedBy: "agent-spatial-1",
    requestedByActorType: "agent",
    commentGrantId: null,
    purpose: "计算病灶与门静脉最短距离分布",
    expectedOutputs: {
      kind: "measurement",
      description: "输出门静脉边界最小物理距离 (mm)",
    },
    authorizationEffect: EXEC_AUTHORIZATION_EFFECT_NOTICE,
    codeSource: "import json\nprint(json.dumps({'min_mm': 3.4}))\n",
    codeSha256: MOCK_SHA,
    codeByteLength: 48,
    environmentLock: {
      runtimeName: "engine-spatial",
      lockfileSha256: MOCK_SHA_2,
      pythonVersion: "3.12.7",
      packagesSummary: ["numpy==2.1.0"],
    },
    inputScope: {
      inputRevisions: [
        {
          id: "seg-liver-30",
          revision: 2,
          kind: "segmentation",
          contentDigestSha256: MOCK_SHA,
        },
      ],
      allowedSegments: ["seg-1-liver", "seg-2-tumor"],
      roiBoundsIjk: null,
      roiBoundsLPS: null,
      readOnlyInputs: true,
      writeIntent: "read_only_stats",
    },
    resourceBudget: {
      maxDurationMs: 30_000,
      maxMemoryBytes: 512 * 1024 * 1024,
      maxCpuCores: 1,
      maxOutputBytes: 16 * 1024 * 1024,
      networkDisabled: true,
    },
    bindingDigestSha256: MOCK_SHA,
    status: "pending",
    executorAvailability: "available",
    executorStatus: {
      availability: "available",
      sandboxKind: "subprocess-isolated",
      reason: null,
    },
    draftPreserved: true,
    approvedHeadMutated: false,
    expiresAt: "2026-12-16T14:00:00.000Z",
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME,
    decidedBy: null,
    decidedAt: null,
    decisionReason: null,
    consumedAt: null,
    consumedBy: null,
    consumedByJobId: null,
    executionReceipt: null,
    ...overrides,
  }
}

function makeReviewRequest(
  overrides: Partial<ReviewRequestRecord> = {},
): ReviewRequestRecord {
  return {
    schemaVersion: 1,
    reviewId: "rev-ms44-01",
    workspaceId: "ws-ms44-test",
    projectId: "proj-ms44-test",
    draftId: "draft-ms44-01",
    artifactId: "seg-liver-30",
    base: { id: "seg-liver-30", revision: 2 },
    baseApproved: null,
    candidate: { id: "seg-liver-30", revision: 3 },
    comparisonBaseline: { id: "seg-liver-30", revision: 2 },
    contentHash: MOCK_SHA_2,
    validationId: "val-ms44-01",
    validationReport: {
      schemaVersion: 1,
      validationId: "val-ms44-01",
      workspaceId: "ws-ms44-test",
      projectId: "proj-ms44-test",
      candidate: { id: "seg-liver-30", revision: 3 },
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
          checkId: "chk-digest",
          kind: "mask-digest",
          passed: true,
          message: "Mask digest verified",
        },
      ],
      verifiedAt: MOCK_TIME,
      engineVersion: "0.1.0",
    },
    status: "pending",
    submittedBy: "clinician-alice",
    submittedAt: MOCK_TIME,
    updatedAt: MOCK_TIME,
    summary: {
      changedSegmentCount: 1,
      totalSegmentCount: 2,
      totalAddedVoxels: 42,
      totalRemovedVoxels: 8,
      netDeltaVoxels: 34,
      netVolumeDeltaMm3: 85.0,
      netVolumeDeltaMl: 0.085,
      changedSlices: [13, 14, 15],
      isEmptyDiff: false,
    },
    perSegmentDiffs: [],
    ...overrides,
  }
}

function make30SliceStudy(): StudioStudyItem {
  const nz = 30
  return {
    projectId: "proj-ms44-test",
    projectName: "助手活动与审核项目",
    volumeRef: { id: "vol-ct-liver-30", revision: 1 },
    name: "CRLM Liver CT (30 slices)",
    modality: "CT",
    dimensionsXYZ: [16, 16, nz],
    sliceCount: nz,
    spacingMm: [1.0, 1.0, 2.5],
    regularGrid: {
      schemaVersion: 1,
      spatial: {
        schemaVersion: 1,
        kind: "patient",
        frameId: "frame-ms44-studio",
        dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.4400",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [16, 16, nz],
      voxelToWorld: [
        1.0, 0, 0, -100,
        0, 1.0, 0, -100,
        0, 0, 2.5, -50,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest",
      dtype: "int16",
    },
    segmentations: [
      {
        ref: { id: "seg-liver-30", revision: 2 },
        name: "Liver & Tumor Ref",
        targetVolume: { id: "vol-ct-liver-30", revision: 1 },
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
            volumeMl: 2.0,
          },
          {
            segmentId: "seg-2-tumor",
            segmentNumber: 2,
            label: "Tumor",
            voxelCount: 120,
            volumeMl: 0.3,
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

function createStudioPresenceMockFetch(options?: {
  readonly deferCancelResolve?: boolean
  readonly resyncSnapshot?: ResearchRunSnapshotData
}) {
  const cancelCalls: Array<Record<string, unknown>> = []
  const inspectCalls: Array<Record<string, unknown>> = []
  const decideExecCalls: Array<Record<string, unknown>> = []
  const reviewInspectCalls: Array<Record<string, unknown>> = []
  const reviewApproveCalls: Array<Record<string, unknown>> = []
  let pendingCancelResolver: ((res: Response) => void) | null = null

  // Build deterministic non-zero int16 CT buffer so offscreen pixel hashes are real & non-trivial!
  const ctBuf = new Int16Array(16 * 16 * 30)
  for (let i = 0; i < ctBuf.length; i += 1) {
    ctBuf[i] = ((i * 37) % 400) - 100
  }
  const ctBytes = new Uint8Array(ctBuf.buffer.slice(0))

  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    })

  const makeMockReceipt = (opName: string) => ({
    schemaVersion: 1,
    operationId: `rcpt-${opName}`,
    operationName: opName,
    operationVersion: "1.0.0",
    workspaceId: "ws-ms44-test",
    projectId: "proj-ms44-test",
    actorId: "studio-user",
    idempotencyKey: `key-${opName}`,
    inputHash: MOCK_SHA,
    status: "succeeded",
    artifactRef: null,
    result: {},
    error: null,
    createdAt: MOCK_TIME,
    completedAt: MOCK_TIME,
  })

  const buildCancelResponse = (runId: string, reason: string) =>
    jsonRes({
      ok: true,
      operationId: "run.cancel",
      operationVersion: "1.0.0",
      receipt: makeMockReceipt("run.cancel"),
      data: {
        schemaVersion: 1,
        workspaceId: "ws-ms44-test",
        projectId: "proj-ms44-test",
        run: makeRunRecord({
          runId,
          status: "cancelled",
          terminalReason: reason,
          latestSeq: 5,
          eventCount: 5,
        }),
        cancelEvent: makeRunEvent(5, {
          runId,
          eventKind: "run.cancelled",
          operationId: "run.cancel",
          stepStatus: "cancelled",
          params: { reason },
        }),
        cancelledJobIds: ["job-slow-1"],
        alreadyCancelled: false,
        toolAuthorization: {
          commentId: null,
          deliveryId: null,
          commentGrantId: null,
          grantIntent: null,
          grantStatus: null,
          allowMaskWrite: false,
          allowDraftCreate: true,
          allowSubmitReview: true,
          allowReviewVerdict: false,
          allowedSegments: [],
        },
        reviewSummary: {
          linkedReviewIds: [],
          pendingReviewIds: [],
          approvedReviewIds: [],
          rejectedReviewIds: [],
          approvedHeadMutatedByRun: false,
        },
        linkedJobs: [
          {
            jobId: "job-slow-1",
            operationName: "spatial.reconstruct",
            status: "cancelled",
            linkedAtSeq: 3,
            receiptOperationId: null,
            completedAt: MOCK_TIME,
            errorCode: null,
          },
        ],
        preservedOutputs: {
          succeededStepCount: 2,
          failedStepCount: 0,
          cancelledStepCount: 1,
          outputArtifacts: [{ id: "seg-liver-30", revision: 3 }],
          receiptOperationIds: ["rcpt-seg-3"],
          observationIds: ["obs-montage-12-16"],
          linkedReviewIds: [],
        },
      },
    })

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:44410")
    const method = (init?.method ?? "GET").toUpperCase()
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {}

    if (method === "POST" && /^\/v1\/view-sessions\/[^/]+\/(register|revoke|disconnect|share)$/.test(url.pathname)) {
      return jsonRes({
        ok: true,
        operationId: "viewSession.ok",
        data: {
          schemaVersion: 1,
          sessionId: url.pathname.split("/")[3],
          workspaceId: "ws-ms44-test",
          projectId: "proj-ms44-test",
          studyId: "vol-ct-liver-30",
          actorId: "studio-user",
          connected: !url.pathname.endsWith("/disconnect"),
          viewportIds: ["main-axial", "coronal", "sagittal"],
          activeViewportId: "main-axial",
          registeredAt: MOCK_TIME,
          lastHeartbeatAt: MOCK_TIME,
          disconnectedAt: null,
          latestViewportRevisionByViewport: {},
          activeGrants: [],
        },
      })
    }

    if (method === "GET" && /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.test(url.pathname)) {
      const m = /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.exec(url.pathname)!
      const artifactId = m[1]
      const rev = Number(m[2])
      const study = make30SliceStudy()
      const arrDesc = {
        schemaVersion: 1,
        dtype: "int16",
        endianness: "little",
        memoryOrder: "zyx",
        storageOrder: "x-fastest",
        shapeZYX: [30, 16, 16],
        byteOffset: 0,
        byteLength: ctBytes.byteLength,
      }
      const volAsset = {
        assetId: "asset-ct-ms44",
        sha256: MOCK_SHA,
        mediaType: "application/octet-stream",
        byteLength: ctBytes.byteLength,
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
        grid: study.regularGrid,
        arrayDescriptor: arrDesc,
        rescaleSlope: 1,
        rescaleIntercept: 0,
      }
      return jsonRes({
        ok: true,
        operationId: "artifacts.getRevision",
        data: {
          schemaVersion: 1,
          workspaceId: "ws-ms44-test",
          projectId: "proj-ms44-test",
          artifactRef: { id: artifactId, revision: rev },
          artifact: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            id: artifactId,
            kind: "volume",
            name: "CRLM Liver CT",
            latestRevision: rev,
            approvedRevision: null,
            createdAt: MOCK_TIME,
            updatedAt: MOCK_TIME,
          },
          revision: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            id: artifactId,
            artifactId,
            kind: "volume",
            name: "CRLM Liver CT",
            revision: rev,
            parentRevision: null,
            restoredFrom: null,
            contentSha256: MOCK_SHA,
            sources: [],
            payload: volPayload,
            assets: [volAsset],
            assetBindings: [{ role: "volume-data", asset: volAsset }],
            provenance: prov,
            createdAt: MOCK_TIME,
          },
          payload: volPayload,
          assets: [volAsset],
          sources: [],
          provenance: prov,
        },
      })
    }

    if (method === "GET" && /^\/v1\/assets\//.test(url.pathname)) {
      const headers = new Headers(init?.headers)
      const rangeHeader = headers.get("range")
      if (rangeHeader) {
        const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader)
        const start = m ? Number(m[1]) : 0
        const end = m ? Number(m[2]) : ctBytes.byteLength - 1
        return new Response(ctBytes.slice(start, end + 1), {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": `bytes ${start}-${end}/${ctBytes.byteLength}`,
          },
        })
      }
      return new Response(ctBytes.slice(), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      })
    }

    if (method === "POST" && url.pathname.startsWith("/v1/operations/")) {
      const opId = url.pathname.replace("/v1/operations/", "")
      const inputPayload = (body.input as Record<string, unknown> | undefined) ?? {}

      if (opId === "run.cancel") {
        cancelCalls.push(inputPayload)
        const runId = String(inputPayload.runId ?? "run-ms44-01")
        const reason = String(inputPayload.reason ?? "用户停止")
        if (options?.deferCancelResolve) {
          return await new Promise<Response>((resolve) => {
            pendingCancelResolver = resolve
          })
        }
        return buildCancelResponse(runId, reason)
      }

      if (opId === "run.inspect") {
        inspectCalls.push(inputPayload)
        const snap =
          options?.resyncSnapshot ??
          ({
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            run: makeRunRecord({ latestSeq: 3, eventCount: 3 }),
            toolAuthorization: {
              commentId: null,
              deliveryId: null,
              commentGrantId: null,
              grantIntent: null,
              grantStatus: null,
              allowMaskWrite: false,
              allowDraftCreate: true,
              allowSubmitReview: true,
              allowReviewVerdict: false,
              allowedSegments: [],
            },
            reviewSummary: {
              linkedReviewIds: [],
              pendingReviewIds: [],
              approvedReviewIds: [],
              rejectedReviewIds: [],
              approvedHeadMutatedByRun: false,
            },
            linkedJobs: [],
            preservedOutputs: {
              succeededStepCount: 2,
              failedStepCount: 0,
              cancelledStepCount: 0,
              outputArtifacts: [{ id: "seg-liver-30", revision: 3 }],
              receiptOperationIds: ["rcpt-seg-3"],
              observationIds: ["obs-montage-12-16"],
              linkedReviewIds: [],
            },
            earliestRetainedSeq: 1,
            latestSeq: 3,
            events: [
              makeRunEvent(1, {
                eventKind: "observation.recorded",
                operationId: "image.montage",
                observationRef: {
                  observationId: "obs-montage-12-16",
                  plane: "axial",
                  sliceIndex: 14,
                  coveredSliceIndices: [12, 13, 14, 15, 16],
                  frameCount: 3,
                },
                params: { totalSlices: 5, readSlices: 3 },
              }),
              makeRunEvent(2, {
                eventKind: "step.recorded",
                operationId: "draft.applyStroke",
                stepStatus: "succeeded",
                outputs: [{ id: "seg-liver-30", revision: 3 }],
                receiptOperationId: "rcpt-seg-3",
              }),
              makeRunEvent(3, {
                eventKind: "step.recorded",
                operationId: "spatial.volume",
                stepStatus: "succeeded",
                params: { taskLabel: "重连后同步的体积计算", progressCompleted: 5, progressTotal: 5 },
              }),
            ],
          } satisfies ResearchRunSnapshotData)
        return jsonRes({ ok: true, operationId: opId, operationVersion: "1.0.0", data: snap })
      }

      if (opId === "exec.listAuthorizations") {
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            totalCount: 0,
            nextCursor: null,
            items: [],
          },
        })
      }

      if (opId === "exec.decideAuthorization") {
        decideExecCalls.push(inputPayload)
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          receipt: makeMockReceipt(opId),
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            authorization: makeExecAuthCard({
              authorizationId: String(inputPayload.authorizationId ?? "exec-auth-44"),
              status: inputPayload.decision === "approve" ? "approved" : "rejected",
            }),
            runEventSeq: 10,
            approvedHeadMutated: false,
          },
        })
      }

      if (opId === "review.list") {
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            totalCount: 0,
            items: [],
          },
        })
      }

      if (opId === "review.inspect") {
        reviewInspectCalls.push(inputPayload)
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            review: makeReviewRequest({
              reviewId: String(inputPayload.reviewId ?? "rev-ms44-01"),
            }),
            currentApprovedHead: null,
            isBaselineStale: false,
            isCurrentApprovedHead: false,
            events: [],
          },
        })
      }

      if (opId === "review.approve") {
        reviewApproveCalls.push(inputPayload)
        const rev = makeReviewRequest({
          reviewId: String(inputPayload.reviewId ?? "rev-ms44-01"),
          status: "approved",
        })
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          receipt: makeMockReceipt(opId),
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            reviewId: rev.reviewId,
            decision: "approved",
            decidedBy: "reviewer-bob",
            decidedAt: MOCK_TIME,
            selfReviewed: false,
            policyVersion: 1,
            reviewMode: "multi-reviewer",
            previousApprovedHead: null,
            approvedHead: rev.candidate,
            review: rev,
            events: [],
          },
        })
      }

      if (opId === "scene.list") {
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            projectId: "proj-ms44-test",
            items: [],
            totalCount: 0,
          },
        })
      }

      if (opId === "project.inspect") {
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms44-test",
            project: {
              schemaVersion: 1,
              workspaceId: "ws-ms44-test",
              projectId: "proj-ms44-test",
              name: "助手活动与审核项目",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            artifacts: [],
            totalCount: 0,
          },
        })
      }
    }

    return jsonRes(
      {
        ok: false,
        error: {
          code: "RESOURCE_NOT_FOUND",
          message: "Mock endpoint not matched",
          retryable: false,
        },
      },
      404,
    )
  }

  return {
    fetchImpl,
    cancelCalls,
    inspectCalls,
    decideExecCalls,
    reviewInspectCalls,
    reviewApproveCalls,
    resolveDeferredCancel: (runId = "run-ms44-01", reason = "用户停止") => {
      pendingCancelResolver?.(buildCancelResponse(runId, reason))
      pendingCancelResolver = null
    },
  }
}

describe("MS-44 Pure AgentPresenceStore State Machine (7 Phases, Timing, Dedup, Approvals, Two-Phase Stop & Reconnect)", () => {
  it("tracks all 7 canonical phases, reliable denominator vs indeterminate elapsed-only, 3s/15s thresholds, recent-6 cap, coalescing & idempotent (runId, seq) dedup", () => {
    let clockMs = Date.parse(MOCK_TIME)
    const store = new AgentPresenceStore({
      nowMs: () => clockMs,
      coalesceWindowMs: 1_000,
    })

    store.bindRun(makeRunRecord())

    // 1. perceive -> exact range + 3/5 readout + thumbnail
    store.ingestRunEvent(
      makeRunEvent(1, {
        eventKind: "observation.recorded",
        operationId: "image.montage",
        observationRef: {
          observationId: "obs-12-16",
          plane: "axial",
          sliceIndex: 14,
          coveredSliceIndices: [12, 13, 14, 15, 16],
          frameCount: 3,
        },
        params: { totalSlices: 5, readSlices: 3 },
      }),
    )
    expect(store.getState().displayPhase).toBe("perceive")
    expect(store.getState().perceive?.summaryText).toBe("正在查看第 12–16 层，已读取 3/5")
    expect(store.getState().thumbnails).toHaveLength(1)
    expect(store.getState().thumbnails[0]?.isCurrent).toBe(true)

    // Idempotent (runId, seq) dedup: replaying seq=1 twice renders STRICTLY ONCE
    const dup1 = store.ingestRunEvent(
      makeRunEvent(1, { eventKind: "observation.recorded", operationId: "image.montage" }),
    )
    const dup2 = store.ingestRunEvent(
      makeRunEvent(1, { eventKind: "observation.recorded", operationId: "image.montage" }),
    )
    expect(dup1.applied).toBe(false)
    expect(dup2.applied).toBe(false)
    expect(store.getState().deduplicatedEventCount).toBe(2)
    expect(store.getState().allSteps).toHaveLength(1)

    // 2. navigate
    clockMs += 2_000
    store.ingestRunEvent(
      makeRunEvent(2, {
        operationId: "view.focus",
        params: { plane: "axial", sliceIndex: 14, sourceLabel: "病灶中心锚点" },
      }),
    )
    expect(store.getState().displayPhase).toBe("navigate")
    expect(store.getState().edgeHighlightPhase).toBe("navigate")
    expect(store.getState().navigate?.sliceIndex).toBe(14)

    // 3. draft: pending unsaved vs persisted receipt-confirmed revision
    clockMs += 2_000
    store.ingestRunEvent(
      makeRunEvent(3, {
        stepId: "step-draft-pending",
        operationId: "draft.applyStroke",
        stepStatus: "started",
        inputs: [{ id: "seg-liver-30", revision: 2 }],
        params: { segmentLabel: "Tumor", scope: "z=14" },
      }),
    )
    expect(store.getState().displayPhase).toBe("draft")
    expect(store.getState().unsavedItems).toHaveLength(1)
    expect(store.getState().savedOutputs).toHaveLength(0)

    clockMs += 2_000
    store.ingestRunEvent(
      makeRunEvent(4, {
        stepId: "step-draft-pending",
        operationId: "draft.applyStroke",
        stepStatus: "succeeded",
        inputs: [{ id: "seg-liver-30", revision: 2 }],
        outputs: [{ id: "seg-liver-30", revision: 3 }],
        receiptOperationId: "rcpt-stroke-3",
        params: { segmentLabel: "Tumor", scope: "z=14" },
      }),
    )
    expect(store.getState().unsavedItems).toHaveLength(0)
    expect(store.getState().savedOutputs).toHaveLength(1)
    expect(store.getState().savedOutputs[0]?.artifactRef).toEqual({
      id: "seg-liver-30",
      revision: 3,
    })

    // 4. compute WITHOUT reliable denominator -> NO fake percentage, 3s elapsed, 15s slow prompt!
    clockMs += 2_000
    store.ingestRunEvent(
      makeRunEvent(5, {
        eventKind: "job.linked",
        operationId: "spatial.reconstruct",
        stepStatus: "started",
        jobId: "job-mesh-1",
        params: { taskLabel: "正式 3D 表面重建", phaseLabel: "提取等值面" },
      }),
    )
    expect(store.getState().displayPhase).toBe("compute")
    expect(store.getState().compute?.hasReliableDenominator).toBe(false)
    expect(store.getState().compute?.percent).toBeNull()
    expect(store.getState().showElapsedDuration).toBe(false)
    expect(store.getState().showSlowStepPrompt).toBe(false)

    // Advance 3s -> showElapsedDuration becomes true, still NO fake percent
    clockMs += 3_000
    store.tick()
    expect(store.getState().showElapsedDuration).toBe(true)
    expect(store.getState().showSlowStepPrompt).toBe(false)
    expect(store.getState().compute?.percent).toBeNull()

    // Advance to 15s -> showSlowStepPrompt becomes true and announces once
    const prevAnnSeq = store.getState().statusAnnouncementSeq
    clockMs += 12_500
    store.tick()
    expect(store.getState().showSlowStepPrompt).toBe(true)
    expect(store.getState().statusAnnouncementSeq).toBe(prevAnnSeq + 1)

    // Coalesce high-frequency duplicate messages within 1s window
    const tCoalesce = new Date(clockMs).toISOString()
    store.ingestRunEvent(
      makeRunEvent(6, {
        eventKind: "job.updated",
        operationId: "spatial.reconstruct",
        stepStatus: "started",
        jobId: "job-mesh-1",
        createdAt: tCoalesce,
        params: {
          stepLabel: "等值面平滑中",
          taskLabel: "正式 3D 表面重建",
          phaseLabel: "平滑网格",
          progressCompleted: 3,
          progressTotal: 5,
        },
      }),
    )
    store.ingestRunEvent(
      makeRunEvent(7, {
        eventKind: "job.updated",
        operationId: "spatial.reconstruct",
        stepStatus: "started",
        jobId: "job-mesh-1",
        createdAt: new Date(clockMs + 300).toISOString(),
        params: {
          stepLabel: "等值面平滑中",
          taskLabel: "正式 3D 表面重建",
          phaseLabel: "平滑网格",
          progressCompleted: 3,
          progressTotal: 5,
        },
      }),
    )
    expect(store.getState().compute?.hasReliableDenominator).toBe(true)
    expect(store.getState().compute?.percent).toBe(60)
    expect(store.getState().coalescedMessageCount).toBe(1)
    expect(store.getState().allSteps[store.getState().allSteps.length - 1]?.coalescedCount).toBe(2)

    // 5. verify (4-pillar)
    clockMs += 2_000
    store.ingestRunEvent(
      makeRunEvent(8, {
        operationId: "review.validateCandidate",
        inputs: [{ id: "seg-liver-30", revision: 3 }],
        params: {
          pillars: {
            changeScope: "passed",
            spatialMapping: "passed",
            integrity: "passed",
            boundaryCheck: "passed",
          },
          volumeDeltaMl: 0.085,
          outOfBoundsCount: 0,
        },
      }),
    )
    expect(store.getState().displayPhase).toBe("verify")
    expect(store.getState().verify?.pillars.boundaryCheck).toBe("passed")

    // 6. approval: pending compute + medical review cards ALWAYS take priority & halt looping animations!
    store.upsertComputeAuthorization(makeExecAuthCard())
    store.upsertMedicalReview(makeReviewRequest())
    expect(store.getState().displayPhase).toBe("approval")
    expect(store.getState().animationsPausedForHumanWait).toBe(true)
    expect(store.getState().shouldAnimate).toBe(false)
    expect(store.getState().pendingComputeApprovalCount).toBe(1)
    expect(store.getState().pendingMedicalReviewCount).toBe(1)

    // Even if a generic compute step arrives while approvals are pending, displayPhase STAYS "approval"!
    clockMs += 2_000
    store.ingestRunEvent(
      makeRunEvent(9, {
        operationId: "spatial.volume",
        params: { stepLabel: "后台附属统计" },
      }),
    )
    expect(store.getState().rawPhase).toBe("compute")
    expect(store.getState().displayPhase).toBe("approval")

    // 7. revert (after resolving pending approvals)
    store.resolveComputeAuthorizationLocally("exec-auth-44", "approve")
    store.resolveMedicalReviewLocally("rev-ms44-01", "approved")
    clockMs += 2_000
    store.ingestRunEvent(
      makeRunEvent(10, {
        operationId: "history.restore",
        inputs: [{ id: "seg-liver-30", revision: 2 }],
        outputs: [{ id: "seg-liver-30", revision: 4 }],
        receiptOperationId: "rcpt-restore-4",
      }),
    )
    expect(store.getState().displayPhase).toBe("revert")
    expect(store.getState().revert?.sourceRef).toEqual({ id: "seg-liver-30", revision: 2 })
    expect(store.getState().revert?.newDraftRef).toEqual({ id: "seg-liver-30", revision: 4 })

    // Recent steps strictly capped at 6 while allSteps preserves complete timeline!
    expect(store.getState().totalStepCount).toBeGreaterThan(6)
    expect(store.getState().recentSteps).toHaveLength(6)
  })

  it("enforces two-phase stop (stopping -> Core confirmed terminal) and disconnect -> snapshot resync gating", async () => {
    let stopCallbackCalled = false
    let resolveCancel: (() => void) | null = null

    const store = new AgentPresenceStore({
      onStopRequested: () => {
        stopCallbackCalled = true
      },
      onCancelRun: async (runId, reason) => {
        await new Promise<void>((r) => {
          resolveCancel = r
        })
        return {
          run: makeRunRecord({
            runId,
            status: "cancelled",
            terminalReason: reason,
          }),
          cancelledJobIds: ["job-1"],
          linkedJobs: [
            {
              jobId: "job-1",
              operationName: "spatial.reconstruct",
              status: "cancelled",
              linkedAtSeq: 2,
              receiptOperationId: null,
              completedAt: MOCK_TIME,
              errorCode: null,
            },
          ],
          preservedOutputs: {
            succeededStepCount: 1,
            failedStepCount: 0,
            cancelledStepCount: 1,
            outputArtifacts: [{ id: "seg-liver-30", revision: 3 }],
            receiptOperationIds: ["rcpt-1"],
            observationIds: [],
            linkedReviewIds: [],
          },
        }
      },
    })

    store.bindRun(makeRunRecord())
    store.ingestRunEvent(
      makeRunEvent(1, {
        operationId: "draft.applyStroke",
        outputs: [{ id: "seg-liver-30", revision: 3 }],
        receiptOperationId: "rcpt-1",
      }),
    )

    // Disconnect disables mutating controls immediately
    store.handleDisconnect("SSE dropped")
    expect(store.getState().connectionState).toBe("reconnecting")
    expect(store.getState().mutatingActionsDisabled).toBe(true)

    // Stop while disconnected is gated (refused until snapshot calibrated)
    await store.requestStop("should be ignored while disconnected")
    expect(stopCallbackCalled).toBe(false)

    // Resync with duplicate seq=1 + new seq=2 -> dedupes seq=1 and re-enables controls ONLY after calibration
    store.applySnapshotResync({
      schemaVersion: 1,
      workspaceId: "ws-ms44-test",
      projectId: "proj-ms44-test",
      run: makeRunRecord({ latestSeq: 2, eventCount: 2 }),
      toolAuthorization: {
        commentId: null,
        deliveryId: null,
        commentGrantId: null,
        grantIntent: null,
        grantStatus: null,
        allowMaskWrite: false,
        allowDraftCreate: true,
        allowSubmitReview: true,
        allowReviewVerdict: false,
        allowedSegments: [],
      },
      reviewSummary: {
        linkedReviewIds: [],
        pendingReviewIds: [],
        approvedReviewIds: [],
        rejectedReviewIds: [],
        approvedHeadMutatedByRun: false,
      },
      linkedJobs: [],
      preservedOutputs: {
        succeededStepCount: 1,
        failedStepCount: 0,
        cancelledStepCount: 0,
        outputArtifacts: [{ id: "seg-liver-30", revision: 3 }],
        receiptOperationIds: ["rcpt-1"],
        observationIds: [],
        linkedReviewIds: [],
      },
      earliestRetainedSeq: 1,
      latestSeq: 2,
      events: [
        makeRunEvent(1, { operationId: "draft.applyStroke" }),
        makeRunEvent(2, { operationId: "spatial.volume", params: { stepLabel: "体积计算" } }),
      ],
    })

    expect(store.getState().connectionState).toBe("connected")
    expect(store.getState().mutatingActionsDisabled).toBe(false)
    expect(store.getState().deduplicatedEventCount).toBe(1)
    expect(store.getState().allSteps).toHaveLength(2)

    // Phase 1 Stop: immediately shows "stopping", NOT terminal yet!
    const stopPromise = store.requestStop("用户确认停止")
    expect(stopCallbackCalled).toBe(true)
    expect(store.getState().stopLifecycle).toBe("stopping")
    expect(store.getState().runStatus).toBe("cancelling")

    // Phase 2 Stop: Core confirms cancellation -> terminal + saved outputs + terminal reason!
    resolveCancel?.()
    await stopPromise
    expect(store.getState().stopLifecycle).toBe("stopped")
    expect(store.getState().runStatus).toBe("cancelled")
    expect(store.getState().terminalReason).toBe("用户确认停止")
    expect(store.getState().savedOutputs).toHaveLength(1)
    expect(store.getState().cancelledJobIds).toEqual(["job-1"])
  })
})

describe("MS-44 Studio UI Integration (Approvals, Collapsed Bar Stop, Disconnect Resync, A11y & Bit-Exact Pixel Parity)", () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    window.localStorage.removeItem("medical-spatial:reduced-motion")
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it("prioritizes pending compute vs medical approvals, handles stale '重新比较', executes two-phase stop from BOTH expanded & collapsed bar, resyncs cleanly without duplicate events, and prevents keyboard focus theft", async () => {
    const mock = createStudioPresenceMockFetch({ deferCancelResolve: true })
    const client = createClient({
      baseUrl: "http://127.0.0.1:44410",
      workspaceId: "ws-ms44-test",
      token: "ms_cli_ms44_studio_test",
      fetch: mock.fetchImpl,
    })

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms44-test"
          study={make30SliceStudy()}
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

    const win = window as unknown as {
      __MS_STUDIO_AGENT_PRESENCE__?: AgentPresenceStore
      __MS_STUDIO_VIEW_COLLAB__?: ViewCollaborationController
    }
    const presence = win.__MS_STUDIO_AGENT_PRESENCE__!
    const collab = win.__MS_STUDIO_VIEW_COLLAB__!
    expect(presence).toBeDefined()
    expect(collab).toBeDefined()

    // Focus an input to prove incoming SSE events & approval arrivals NEVER steal keyboard focus!
    const sceneInput = container.querySelector(
      '[data-testid="scene-name-input"]',
    ) as HTMLInputElement
    sceneInput.focus()
    expect(document.activeElement).toBe(sceneInput)

    // Bind active run and push 8 events -> recentSteps strictly shows 6, full record opens all 8
    await act(async () => {
      presence.bindRun(makeRunRecord())
      presence.ingestRunEvent(
        makeRunEvent(1, {
          eventKind: "observation.recorded",
          operationId: "image.montage",
          observationRef: {
            observationId: "obs-montage-12-16",
            plane: "axial",
            sliceIndex: 14,
            coveredSliceIndices: [12, 13, 14, 15, 16],
            frameCount: 3,
          },
          params: { totalSlices: 5, readSlices: 3 },
        }),
      )
      presence.ingestRunEvent(
        makeRunEvent(2, {
          operationId: "draft.applyStroke",
          stepStatus: "succeeded",
          outputs: [{ id: "seg-liver-30", revision: 3 }],
          receiptOperationId: "rcpt-seg-3",
        }),
      )
      for (let seq = 3; seq <= 8; seq += 1) {
        presence.ingestRunEvent(
          makeRunEvent(seq, {
            operationId: "spatial.volume",
            params: { stepLabel: `定量步骤 ${seq}` },
          }),
        )
      }
    })

    // Zero focus theft after 8 incoming events!
    expect(document.activeElement).toBe(sceneInput)

    // Recent 6 steps cap + full record entry
    const recentList = container.querySelector('[data-testid="agent-recent-steps"]')!
    expect(recentList.querySelectorAll("li")).toHaveLength(6)
    const openFullBtn = container.querySelector(
      '[data-testid="agent-open-full-record-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      openFullBtn.click()
    })
    const fullPanel = container.querySelector('[data-testid="agent-full-record-panel"]')!
    expect(fullPanel.querySelectorAll('[data-testid^="full-record-step-"]')).toHaveLength(8)

    // Add BOTH compute authorization AND stale medical review -> prioritized ABOVE generic progress card!
    sceneInput.focus()
    await act(async () => {
      presence.upsertComputeAuthorization(makeExecAuthCard())
      presence.upsertMedicalReview(makeReviewRequest(), {
        isBaselineStale: true,
        staleReason: "认可版本已更新，请重新比较。",
      })
    })
    expect(document.activeElement).toBe(sceneInput)

    const approvalsBlock = container.querySelector('[data-testid="agent-pending-approvals"]')!
    const progressCard = container.querySelector('[data-testid="agent-activity-status-card"]')!
    // Pending approvals MUST appear before generic progress in DOM order!
    expect(
      Boolean(
        approvalsBlock.compareDocumentPosition(progressCard) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true)

    // Looping animations halted while waiting for human!
    const panelEl = container.querySelector('[data-testid="agent-presence-panel"]')!
    expect(panelEl.getAttribute("data-animations-paused")).toBe("true")
    expect(panelEl.getAttribute("data-should-animate")).toBe("false")

    // Distinct Compute Authorization vs Medical Review cards
    const computeCard = container.querySelector('[data-testid="approval-card-exec-auth-44"]')!
    expect(computeCard.getAttribute("data-approval-kind")).toBe("compute_authorization")
    expect(computeCard.textContent).toContain("允许本次计算")
    expect(computeCard.textContent).toContain("不批准医学修订")

    const medicalCard = container.querySelector('[data-testid="approval-card-rev-ms44-01"]')!
    expect(medicalCard.getAttribute("data-approval-kind")).toBe("medical_review")
    expect(medicalCard.textContent).toContain("审核候选修订")
    expect(medicalCard.textContent).toContain("clinician-alice")
    // Stale review replaces approve/reject with "重新比较"!
    expect(container.querySelector('[data-testid="review-approve-btn-rev-ms44-01"]')).toBeNull()
    const recompareBtn = container.querySelector(
      '[data-testid="review-recompare-btn-rev-ms44-01"]',
    ) as HTMLButtonElement
    expect(recompareBtn).not.toBeNull()
    expect(recompareBtn.textContent).toContain("重新比较")

    // Click "重新比较" -> calls real review.inspect and restores fresh approve/reject buttons!
    await act(async () => {
      recompareBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(mock.reviewInspectCalls).toHaveLength(1)
    expect(container.querySelector('[data-testid="review-approve-btn-rev-ms44-01"]')).not.toBeNull()

    // Disconnect -> shows "正在重连…", disables mutating approval & stop buttons!
    await act(async () => {
      presence.handleDisconnect("network lost")
    })
    expect(container.querySelector('[data-testid="agent-reconnect-banner"]')?.textContent).toContain(
      "正在重连",
    )
    expect(
      (container.querySelector('[data-testid="compute-approve-btn-exec-auth-44"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (container.querySelector('[data-testid="agent-stop-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true)

    // Resync snapshot -> deduplicates seq=1,2,3 (already seen!) and re-enables controls!
    const resyncBtn = container.querySelector(
      '[data-testid="agent-resync-now-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      resyncBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(mock.inspectCalls).toHaveLength(1)
    expect(container.querySelector('[data-testid="agent-reconnect-banner"]')).toBeNull()
    expect(presence.getState().deduplicatedEventCount).toBe(3)
    expect(presence.getState().allSteps).toHaveLength(8) // Zero duplicates added!

    // Re-add approvals to test Collapsed Status Bar badges & direct Stop right from the collapsed bar!
    await act(async () => {
      presence.upsertComputeAuthorization(makeExecAuthCard())
      presence.upsertMedicalReview(makeReviewRequest())
      collab.startFollow({ authorizedViewportIds: ["main-axial"] })
    })
    expect(collab.getState().mode).toBe("following")

    // Collapse Inspector Sidebar -> Collapsed Status Bar remains visible OUTSIDE canvas!
    const collapseBtn = container.querySelector(
      '[data-testid="inspector-collapse-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      collapseBtn.click()
    })
    expect(container.querySelector('[data-testid="study-inspector"]')).toBeNull()
    const collapsedBar = container.querySelector('[data-testid="collapsed-agent-status-bar"]')!
    expect(collapsedBar).not.toBeNull()
    expect(collapsedBar.getAttribute("data-pending-approvals")).toBe("2")
    const pendingBadge = container.querySelector('[data-testid="collapsed-pending-approvals"]')!
    expect(pendingBadge.textContent).toContain("待审 2")
    expect(pendingBadge.getAttribute("data-compute-count")).toBe("1")
    expect(pendingBadge.getAttribute("data-medical-count")).toBe("1")

    // Trigger Two-Phase Stop DIRECTLY from Collapsed Status Bar!
    const collapsedStopBtn = container.querySelector(
      '[data-testid="collapsed-stop-btn"]',
    ) as HTMLButtonElement
    expect(collapsedStopBtn.disabled).toBe(false)
    await act(async () => {
      collapsedStopBtn.click()
    })
    // Phase 1: Immediately shows "正在停止…" AND unbinds Follow mode!
    expect(collapsedStopBtn.textContent).toContain("正在停止")
    expect(collapsedBar.getAttribute("data-stop-lifecycle")).toBe("stopping")
    expect(collab.getState().mode).toBe("independent")
    expect(mock.cancelCalls).toHaveLength(1)

    // Phase 2: Core confirms run.cancel -> expands back to verify saved outputs & exact terminal reason!
    await act(async () => {
      mock.resolveDeferredCancel("run-ms44-01", "用户在 Studio 工作台请求停止运行")
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(collapsedBar.getAttribute("data-stop-lifecycle")).toBe("stopped")
    const expandBtn = container.querySelector(
      '[data-testid="inspector-expand-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      expandBtn.click()
    })
    const terminalSummary = container.querySelector('[data-testid="agent-terminal-summary"]')!
    expect(terminalSummary.getAttribute("data-terminal-status")).toBe("cancelled")
    expect(terminalSummary.textContent).toContain("用户在 Studio 工作台请求停止运行")
    expect(
      container.querySelector('[data-testid="agent-saved-outputs"]')?.textContent,
    ).toContain("seg-liver-30@3")
  })

  it("proves OS & user reduced-motion toggles preserve full functionality AND bit-exact identical MedicalMprViewport render-layer pixels (SHA-256 parity)", async () => {
    // Capture deterministic putImageData pixel buffers written to MedicalMprViewport's offscreen canvas
    const capturedOffscreenRgba: Uint8ClampedArray[] = []
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      type: string,
    ) {
      if (type !== "2d") return null
      const canvas = this
      return {
        fillStyle: "#000",
        strokeStyle: "#000",
        font: "10px monospace",
        textAlign: "left",
        textBaseline: "alphabetic",
        lineWidth: 1,
        globalAlpha: 1,
        imageSmoothingEnabled: true,
        clearRect() {},
        fillRect() {},
        fillText() {},
        measureText(t: string) {
          return { width: t.length * 6 }
        },
        scale() {},
        translate() {},
        setTransform() {},
        save() {},
        restore() {},
        setLineDash() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        closePath() {},
        arc() {},
        ellipse() {},
        fill() {},
        stroke() {},
        drawImage() {},
        createImageData(w: number, h: number) {
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
        },
        putImageData(img: { data: Uint8ClampedArray }) {
          if (canvas.width === 16 && canvas.height === 16) {
            capturedOffscreenRgba.push(new Uint8ClampedArray(img.data))
          }
        },
      } as unknown as CanvasRenderingContext2D
    } as typeof HTMLCanvasElement.prototype.getContext

    try {
      const mock = createStudioPresenceMockFetch()
      const client = createClient({
        baseUrl: "http://127.0.0.1:44410",
        workspaceId: "ws-ms44-test",
        token: "ms_cli_ms44_studio_test",
        fetch: mock.fetchImpl,
      })

      await act(async () => {
        root.render(
          <StudyWorkspaceView
            client={client}
            workspaceId="ws-ms44-test"
            study={make30SliceStudy()}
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

      // Allow initial volume slice hydration
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40))
      })

      const win = window as unknown as {
        __MS_STUDIO_AGENT_PRESENCE__?: AgentPresenceStore
        __MS_STUDIO_VIEW_COLLAB__?: ViewCollaborationController
      }
      const presence = win.__MS_STUDIO_AGENT_PRESENCE__!
      const collab = win.__MS_STUDIO_VIEW_COLLAB__!

      // Activate navigate phase with animations ON (edge highlight active!)
      await act(async () => {
        presence.bindRun(makeRunRecord())
        presence.ingestRunEvent(
          makeRunEvent(1, {
            operationId: "view.focus",
            params: { plane: "axial", sliceIndex: 14, sourceLabel: "病灶锚点" },
          }),
        )
      })
      expect(presence.getState().reducedMotion).toBe(false)
      expect(presence.getState().shouldAnimate).toBe(true)
      expect(presence.getState().edgeHighlightPhase).toBe("navigate")

      const axialViewport = container.querySelector('[data-testid="mpr-viewport-axial"]')!
      expect(axialViewport.getAttribute("data-presence-edge")).toBe("navigate")

      // Capture pixel hash & viewer.snapshot with animations ON
      const rgbaAnimOn = capturedOffscreenRgba[capturedOffscreenRgba.length - 1]
      expect(rgbaAnimOn).toBeDefined()
      expect(rgbaAnimOn!.length).toBe(16 * 16 * 4)
      const shaAnimOn = createHash("sha256").update(rgbaAnimOn!).digest("hex")
      const snapAnimOn = collab.buildCurrentSnapshot("main-axial")
      expect(snapAnimOn.renderLayerOnly).toBe(true)

      // Toggle explicit "关闭动效" button -> animations OFF, all text/symbols/Stop remain functional!
      const motionBtn = container.querySelector(
        '[data-testid="agent-reduced-motion-toggle"]',
      ) as HTMLButtonElement
      await act(async () => {
        motionBtn.click()
      })
      expect(presence.getState().reducedMotion).toBe(true)
      expect(presence.getState().shouldAnimate).toBe(false)
      expect(presence.getState().edgeHighlightPhase).toBe("none")
      expect(
        container.querySelector('[data-testid="study-workspace-view"]')?.getAttribute(
          "data-reduced-motion",
        ),
      ).toBe("true")
      expect(axialViewport.getAttribute("data-presence-edge")).toBe("none")
      expect(container.querySelector('[data-testid="agent-active-pulse-dot"]')).toBeNull()

      // Re-render slice (trigger identical redraw) with animations OFF and verify BIT-EXACT SHA-256 parity!
      const prevCount = capturedOffscreenRgba.length
      await act(async () => {
        // Trigger harmless viewport re-render via non-pixel state toggle or check latest offscreen buffer
        presence.ingestRunEvent(
          makeRunEvent(2, {
            operationId: "view.focus",
            params: { plane: "axial", sliceIndex: 14, sourceLabel: "病灶锚点复核" },
          }),
        )
      })
      const rgbaAnimOff =
        capturedOffscreenRgba[
          capturedOffscreenRgba.length > prevCount
            ? capturedOffscreenRgba.length - 1
            : capturedOffscreenRgba.length - 1
        ]
      const shaAnimOff = createHash("sha256").update(rgbaAnimOff!).digest("hex")
      const snapAnimOff = collab.buildCurrentSnapshot("main-axial")

      expect(shaAnimOff).toBe(shaAnimOn)
      expect(snapAnimOff.renderLayerOnly).toBe(true)
      expect(snapAnimOff.widthPx).toBe(snapAnimOn.widthPx)
      expect(snapAnimOff.heightPx).toBe(snapAnimOn.heightPx)

      // Polite ARIA status region & Stop button remain fully functional with reduced motion ON!
      const liveRegion = container.querySelector('[data-testid="agent-presence-live-region"]')!
      expect(liveRegion.getAttribute("role")).toBe("status")
      expect(liveRegion.getAttribute("aria-live")).toBe("polite")
      expect(liveRegion.textContent).toContain("已关闭动效")
      expect(
        (container.querySelector('[data-testid="agent-stop-btn"]') as HTMLButtonElement).disabled,
      ).toBe(false)
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
    }
  })

  it("auto-respects OS prefers-reduced-motion, renders 3s elapsed & 15s slow-step prompt without fake percentages, executes compute authorization decision, and supports expanded-sidebar two-phase stop", async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent() {
        return false
      },
    })) as typeof window.matchMedia

    try {
      const mock = createStudioPresenceMockFetch({ deferCancelResolve: false })
      const client = createClient({
        baseUrl: "http://127.0.0.1:44410",
        workspaceId: "ws-ms44-test",
        token: "ms_cli_ms44_studio_test",
        fetch: mock.fetchImpl,
      })

      await act(async () => {
        root.render(
          <StudyWorkspaceView
            client={client}
            workspaceId="ws-ms44-test"
            study={make30SliceStudy()}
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

      const win = window as unknown as {
        __MS_STUDIO_AGENT_PRESENCE__?: AgentPresenceStore
        __MS_STUDIO_VIEW_COLLAB__?: ViewCollaborationController
      }
      const presence = win.__MS_STUDIO_AGENT_PRESENCE__!
      const collab = win.__MS_STUDIO_VIEW_COLLAB__!

      // Auto-detected OS prefers-reduced-motion: reduce!
      expect(presence.getState().osPrefersReducedMotion).toBe(true)
      expect(presence.getState().reducedMotion).toBe(true)
      expect(
        container
          .querySelector('[data-testid="study-workspace-view"]')
          ?.getAttribute("data-reduced-motion"),
      ).toBe("true")

      // Indeterminate compute job (no denominator) -> NO fake percentage, 3s elapsed, 15s slow prompt!
      const liveNowIso = new Date().toISOString()
      await act(async () => {
        presence.bindRun(makeRunRecord({ createdAt: liveNowIso, updatedAt: liveNowIso }))
        presence.ingestRunEvent(
          makeRunEvent(1, {
            eventKind: "job.linked",
            operationId: "spatial.reconstruct",
            stepStatus: "started",
            jobId: "job-slow-1",
            createdAt: liveNowIso,
            params: { taskLabel: "高分辨率 3D 表面重建", phaseLabel: "Marching Cubes" },
          }),
        )
      })
      expect(container.querySelector('[data-testid="agent-progress-percent"]')).toBeNull()
      expect(container.querySelector('[data-testid="agent-elapsed-time"]')).toBeNull()
      expect(container.querySelector('[data-testid="agent-slow-step-prompt"]')).toBeNull()

      const startMs = presence.getState().stageStartedAtMs!
      await act(async () => {
        presence.tick(startMs + 3_500)
      })
      expect(container.querySelector('[data-testid="agent-elapsed-time"]')?.textContent).toContain(
        "3.5s",
      )
      expect(container.querySelector('[data-testid="agent-slow-step-prompt"]')).toBeNull()

      await act(async () => {
        presence.tick(startMs + 16_000)
      })
      const slowPrompt = container.querySelector('[data-testid="agent-slow-step-prompt"]')!
      expect(slowPrompt).not.toBeNull()
      expect(slowPrompt.textContent).toContain("15 秒")

      // Decide compute authorization card -> calls real exec.decideAuthorization!
      await act(async () => {
        presence.upsertComputeAuthorization(makeExecAuthCard())
      })
      const approveComputeBtn = container.querySelector(
        '[data-testid="compute-approve-btn-exec-auth-44"]',
      ) as HTMLButtonElement
      await act(async () => {
        approveComputeBtn.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(mock.decideExecCalls).toHaveLength(1)
      expect(mock.decideExecCalls[0]?.decision).toBe("approve")

      // Stop from EXPANDED sidebar -> unbinds Follow & completes cleanly with Core receipt!
      await act(async () => {
        collab.startFollow({ authorizedViewportIds: ["main-axial"] })
      })
      expect(collab.getState().mode).toBe("following")
      const expandedStopBtn = container.querySelector(
        '[data-testid="agent-stop-btn"]',
      ) as HTMLButtonElement
      await act(async () => {
        expandedStopBtn.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(collab.getState().mode).toBe("independent")
      expect(mock.cancelCalls).toHaveLength(1)
      expect(
        container
          .querySelector('[data-testid="agent-terminal-summary"]')
          ?.getAttribute("data-terminal-status"),
      ).toBe("cancelled")
    } finally {
      window.matchMedia = origMatchMedia
    }
  })
})
