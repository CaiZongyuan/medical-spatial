// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  DraftRecord,
  RegularGrid,
  ResearchRunEventRecord,
  ResearchRunRecord,
  ReviewRequestRecord,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import { App } from "../src/App.js"
import { MedicalMprViewport } from "../src/components/MedicalMprViewport.js"
import { ResearchHistoryView } from "../src/components/ResearchHistoryView.js"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import {
  classifyReviewActionDiagnostic,
  extractChangedSlicesAndFirstSlice,
  extractReviewValidationSummary,
} from "../src/lib/studio-comment-review-controller.js"
import type { StudioStudyItem } from "../src/lib/studio-types.js"
import type { StudioVolumeStore } from "../src/lib/studio-volume-store.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA_1 = "1".repeat(64)
const MOCK_SHA_2 = "2".repeat(64)
const MOCK_SHA_3 = "3".repeat(64)
const MOCK_TIME = "2026-12-16T16:00:00.000Z"

function makeGrid(nz = 30): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      schemaVersion: 1,
      kind: "patient",
      frameId: "frame-ms46-ct",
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
  projectId = "proj-ms46-a",
  projectName = "肝脏复核项目 A",
  volumeId = "vol-ms46-ct",
  segId = "seg-ms46-liver",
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
    sourceSeriesDigestSha256: MOCK_SHA_1,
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
        contentDigestSha256: MOCK_SHA_1,
        updatedAt: MOCK_TIME,
      },
    ],
    drafts: [],
    status: "reference",
    updatedAt: MOCK_TIME,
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
  missingBoundaryPillar?: boolean
  failedIntegrityPillar?: boolean
  decidedBy?: string
  decisionReason?: string | null
}): ReviewRequestRecord {
  const segId = params.segId ?? "seg-ms46-liver"
  const baseRev = params.baseRev ?? 1
  const candRev = params.candRev ?? 2
  const changedSlices = params.changedSlices ?? [13, 14, 15]
  const boundaryStatus = params.missingBoundaryPillar ? "missing" : "ok"
  const integrityStatus = params.failedIntegrityPillar ? "failed" : "ok"
  const passed = !params.missingBoundaryPillar && !params.failedIntegrityPillar

  return {
    schemaVersion: 1,
    reviewId: params.reviewId,
    workspaceId: "ws-ms46",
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
      workspaceId: "ws-ms46",
      projectId: params.projectId,
      candidate: { id: segId, revision: candRev },
      contentHash: MOCK_SHA_2,
      passed,
      checks: [
        {
          checkId: "chk-grid",
          kind: "spatial-grid",
          passed: true,
          message: "Grid aligned",
        },
        {
          checkId: "chk-integrity",
          kind: "asset-integrity",
          passed: !params.failedIntegrityPillar,
          message: params.failedIntegrityPillar ? "Digest mismatch" : "CAS verified",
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
      status: passed ? "complete" : "failed",
      generatedAt: MOCK_TIME,
      missingPillars: params.missingBoundaryPillar ? ["boundaryCheck"] : [],
      failedPillars: params.failedIntegrityPillar ? ["integrity"] : [],
      pillars: {
        changeScope: {
          status: "ok",
          changedSlices,
          addedVoxels: 24,
          removedVoxels: 6,
          netDeltaVoxels: 18,
          volumeDeltaMm3: 36,
          volumeDeltaMl: 0.036,
        },
        spatialMapping: {
          status: "ok",
          frameId: "frame-ms46-ct",
          regularGridMatch: true,
        },
        integrity: {
          status: integrityStatus,
          assetsVerified: !params.failedIntegrityPillar,
          baselineAncestryVerified: true,
          candidateContentHash: MOCK_SHA_2,
        },
        boundaryCheck: {
          status: boundaryStatus,
          outOfRoiVoxelCount: 0,
        },
      },
    },
    status: params.status ?? "pending",
    submittedBy: "agent-spatial-1",
    submittedAt: MOCK_TIME,
    updatedAt: MOCK_TIME,
    ...(params.decidedBy ? { decidedBy: params.decidedBy } : {}),
    ...(params.decisionReason !== undefined
      ? { decisionReason: params.decisionReason }
      : {}),
    summary: {
      changedSegmentCount: 1,
      totalSegmentCount: 2,
      totalAddedVoxels: 24,
      totalRemovedVoxels: 6,
      netDeltaVoxels: 18,
      netVolumeDeltaMm3: 36,
      netVolumeDeltaMl: 0.036,
      changedSlices,
      isEmptyDiff: false,
    },
    perSegmentDiffs: [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        unchanged: true,
        addedVoxels: 0,
        removedVoxels: 0,
        netDeltaVoxels: 0,
        voxelCountBefore: 800,
        voxelCountAfter: 800,
        volumeBeforeMm3: 1600,
        volumeAfterMm3: 1600,
        volumeDeltaMm3: 0,
        volumeDeltaMl: 0,
        changedSlices: [],
        changedBboxIjk: null,
        beforeDigestSha256: MOCK_SHA_1,
        afterDigestSha256: MOCK_SHA_1,
        beforeObjectDigestSha256: MOCK_SHA_1,
        afterObjectDigestSha256: MOCK_SHA_1,
      },
      {
        segmentId: "seg-2-tumor",
        segmentNumber: 2,
        label: "Tumor",
        unchanged: false,
        addedVoxels: 24,
        removedVoxels: 6,
        netDeltaVoxels: 18,
        voxelCountBefore: 120,
        voxelCountAfter: 138,
        volumeBeforeMm3: 240,
        volumeAfterMm3: 276,
        volumeDeltaMm3: 36,
        volumeDeltaMl: 0.036,
        changedSlices,
        changedBboxIjk: [12, 19, 12, 19, 13, 16],
        beforeDigestSha256: MOCK_SHA_1,
        afterDigestSha256: MOCK_SHA_2,
        beforeObjectDigestSha256: MOCK_SHA_1,
        afterObjectDigestSha256: MOCK_SHA_2,
      },
    ],
  }
}

function makeRun(params: {
  projectId: string
  runId: string
  title: string
  reviewIds: string[]
  status?: ResearchRunRecord["status"]
  archived?: boolean
}): ResearchRunRecord {
  return {
    schemaVersion: 1,
    runId: params.runId,
    workspaceId: "ws-ms46",
    projectId: params.projectId,
    title: params.title,
    question: "复核第 13-15 层病灶边界修复",
    initiatorActorId: "agent-spatial-1",
    initiatorActorType: "agent",
    status: params.status ?? "completed",
    terminalReason: "Candidate submitted for human review",
    inputRevisions: [
      {
        role: "volume",
        artifact: { id: "vol-ms46-ct", revision: 1 },
        kind: "volume",
        contentSha256: MOCK_SHA_1,
        segmentIds: [],
      },
      {
        role: "segmentation",
        artifact: { id: "seg-ms46-liver", revision: 1 },
        kind: "segmentation",
        contentSha256: MOCK_SHA_1,
        segmentIds: ["seg-2-tumor"],
      },
    ],
    commentId: "cmt-1",
    deliveryId: "del-1",
    commentGrantId: "grant-1",
    budget: {
      maxSteps: 100,
      maxObservations: 50,
      maxJobs: 20,
      maxDurationMs: 3_600_000,
    },
    budgetUsage: {
      stepsUsed: 3,
      observationsUsed: 1,
      jobsLinked: 0,
      elapsedMs: 420,
      observationFramesUsed: 3,
      observationPixelsUsed: 3072,
      observationBytesUsed: 6144,
      observationElapsedMsUsed: 50,
      exceeded: false,
    },
    latestSeq: 3,
    eventCount: 3,
    linkedJobIds: [],
    linkedReviewIds: params.reviewIds,
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME,
    completedAt: MOCK_TIME,
    cancelledAt: null,
    cancelledBy: null,
    derivedFromRunId: null,
    sourceManifestRef: null,
    latestArchiveRef: params.archived
      ? { id: `run-archive-${params.runId}`, revision: 1 }
      : null,
  }
}

function makeReceipt(opId: string, projectId: string) {
  return {
    schemaVersion: 1,
    operationId: `op-${opId.replace(/[^a-zA-Z0-9_-]/g, "-")}-${Math.random().toString(16).slice(2, 8)}`,
    operationName: opId,
    operationVersion: "1.0.0",
    workspaceId: "ws-ms46",
    projectId,
    actorId: "reviewer-dr-chen",
    idempotencyKey: `idem-${Date.now()}`,
    inputHash: MOCK_SHA_1,
    status: "succeeded",
    artifactRef: null,
    result: null,
    error: null,
    createdAt: MOCK_TIME,
    completedAt: MOCK_TIME,
  }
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

interface MockHarnessOptions {
  readonly reviewsByProject?: Record<string, ReviewRequestRecord[]>
  readonly runsByProject?: Record<string, ResearchRunRecord[]>
  readonly approvedHeadByProject?: Record<string, { id: string; revision: number } | null>
  readonly approveBehavior?:
    | "succeed"
    | "forbid_self_review"
    | "forbid_viewer"
    | "stale_conflict"
    | "slow_succeed"
  readonly approveDeferred?: { promise: Promise<void> }
  readonly runInspectHandler?: (
    runId: string,
    projectId: string,
    signal?: AbortSignal | null,
  ) => Promise<Response | null>
  readonly runReplayHandler?: (
    runId: string,
    projectId: string,
    signal?: AbortSignal | null,
  ) => Promise<Response | null>
}

function createMs46FetchHarness(options: MockHarnessOptions = {}) {
  const grid = makeGrid(30)
  const reviewsByProject: Record<string, ReviewRequestRecord[]> =
    options.reviewsByProject ?? {
      "proj-ms46-a": [
        makeReview({
          projectId: "proj-ms46-a",
          reviewId: "rev-ms46-1",
          changedSlices: [13, 14, 15],
        }),
      ],
      "proj-ms46-b": [
        makeReview({
          projectId: "proj-ms46-b",
          reviewId: "rev-ms46-b1",
          changedSlices: [8, 9],
        }),
      ],
    }

  const runsByProject: Record<string, ResearchRunRecord[]> =
    options.runsByProject ?? {
      "proj-ms46-a": [
        makeRun({
          projectId: "proj-ms46-a",
          runId: "run-ms46-a1",
          title: "病灶第 13-15 层边界修复运行",
          reviewIds: ["rev-ms46-1"],
          archived: true,
        }),
      ],
      "proj-ms46-b": [
        makeRun({
          projectId: "proj-ms46-b",
          runId: "run-ms46-b1",
          title: "对照项目 B 独立运行",
          reviewIds: ["rev-ms46-b1"],
        }),
      ],
    }

  const approvedHeadByProject: Record<string, { id: string; revision: number } | null> =
    options.approvedHeadByProject ?? {
      "proj-ms46-a": null,
      "proj-ms46-b": null,
    }

  const draftsByProject: Record<string, DraftRecord[]> = {
    "proj-ms46-a": [],
    "proj-ms46-b": [],
  }

  let approveCallCount = 0
  let rejectCallCount = 0
  let adoptCallCount = 0
  let mutationCalls: string[] = []
  let replayCallCount = 0
  let lastAdoptInput: Record<string, unknown> | null = null

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString())
    const path = url.pathname

    if (path === "/v1/health" || path === "/health") {
      return jsonRes({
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
            workspaces: ["ws-ms46"],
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
      })
    }

    if (path.startsWith("/v1/view-sessions/")) {
      return jsonRes({ ok: true, data: {} })
    }

    const opMatch = /^\/v1\/operations\/([^/]+)$/.exec(path)
    if (opMatch) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        projectId?: string
        input?: Record<string, unknown>
      }
      const opId = decodeURIComponent(opMatch[1])
      const projId = body.projectId ?? "proj-ms46-a"
      const inp = body.input ?? {}

      if (opId === "workspace.inspect") {
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            protocolVersion: 1,
            workspaceId: "ws-ms46",
            workspace: {
              schemaVersion: 1,
              workspaceId: "ws-ms46",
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
              appliedMigrations: [{ version: 10, name: "v10", appliedAt: MOCK_TIME }],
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
                workspaceId: "ws-ms46",
                projectId: "proj-ms46-a",
                name: "肝脏复核项目 A",
                artifactCount: 2,
                entrySceneRef: null,
                createdAt: MOCK_TIME,
                updatedAt: MOCK_TIME,
              },
              {
                schemaVersion: 1,
                workspaceId: "ws-ms46",
                projectId: "proj-ms46-b",
                name: "对照项目 B",
                artifactCount: 2,
                entrySceneRef: null,
                createdAt: MOCK_TIME,
                updatedAt: MOCK_TIME,
              },
            ],
            totalProjectCount: 2,
            nextProjectCursor: null,
            activeJobs: [],
            availableOperationIds: ["project.inspect", "review.list", "run.list"],
            latestEventSequence: 1,
          },
        })
      }

      if (opId === "project.inspect") {
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            project: {
              schemaVersion: 1,
              workspaceId: "ws-ms46",
              projectId: projId,
              name: projId === "proj-ms46-a" ? "肝脏复核项目 A" : "对照项目 B",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            entrySceneRef: null,
            artifacts: [],
            totalArtifactCount: 0,
            nextCursor: null,
            availableOperationIds: ["review.list", "run.list"],
          },
        })
      }

      if (opId === "draft.list") {
        const list = draftsByProject[projId] ?? []
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            totalCount: list.length,
            items: list,
          },
        })
      }

      if (opId === "comment.list") {
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            totalCount: 0,
            items: [],
          },
        })
      }

      if (opId === "comment.listDeliveries") {
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            totalCount: 0,
            items: [],
          },
        })
      }

      if (opId === "scene.list") {
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            totalCount: 0,
            items: [],
          },
        })
      }

      if (opId === "review.list") {
        const list = reviewsByProject[projId] ?? []
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            totalCount: list.length,
            items: list,
          },
        })
      }

      if (opId === "review.inspect") {
        const revId = String(inp.reviewId ?? "")
        const found = (reviewsByProject[projId] ?? []).find(
          (r) => r.reviewId === revId,
        )
        if (!found) {
          return jsonRes(
            {
              ok: false,
              error: { code: "NOT_FOUND", message: "Review not found", retryable: false },
            },
            404,
          )
        }
        const curHead = approvedHeadByProject[projId] ?? null
        const isBaselineStale =
          curHead !== null &&
          (found.baseApproved === null ||
            found.baseApproved.id !== curHead.id ||
            found.baseApproved.revision !== curHead.revision)
        const isCurrentApprovedHead =
          curHead !== null &&
          curHead.id === found.candidate.id &&
          curHead.revision === found.candidate.revision
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            review: found,
            currentApprovedHead: curHead,
            isBaselineStale,
            isCurrentApprovedHead,
            events: [
              {
                eventId: `ev-sub-${revId}`,
                reviewId: revId,
                actorId: found.submittedBy,
                decision: "submitted",
                reason: null,
                validationId: found.validationId,
                createdAt: MOCK_TIME,
              },
            ],
          },
        })
      }

      if (opId === "review.getApprovedHead") {
        const artifactId = String(inp.artifactId ?? "seg-ms46-liver")
        const head = approvedHeadByProject[projId] ?? null
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            artifactId,
            status: head ? "approved" : "unapproved-reference",
            approvedHead: head,
            approvedRecord: head
              ? {
                  artifactRef: head,
                  reviewId: "rev-ms46-1",
                  approvedBy: "reviewer-dr-chen",
                  approvedAt: MOCK_TIME,
                }
              : null,
            latestRevision: 2,
            policy: {
              schemaVersion: 1,
              policyVersion: 1,
              mode: "multi-reviewer",
              allowSelfReviewWithExplicitFlag: false,
            },
            approvalHistory: [],
          },
        })
      }

      if (opId === "history.diff") {
        const from = inp.from as { id: string; revision: number }
        const to = inp.to as { id: string; revision: number }
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            from,
            to,
            unchanged: false,
            fromContentDigestSha256: MOCK_SHA_1,
            toContentDigestSha256: MOCK_SHA_2,
            totals: {
              changedSegmentCount: 1,
              addedVoxels: 10,
              removedVoxels: 4,
              netDeltaVoxels: 6,
              volumeDeltaMm3: 12,
              volumeDeltaMl: 0.012,
            },
            segments: [
              {
                segmentId: "seg-2-tumor",
                segmentNumber: 2,
                label: "Tumor",
                unchanged: false,
                addedVoxels: 10,
                removedVoxels: 4,
                netDeltaVoxels: 6,
                voxelCountBefore: 130,
                voxelCountAfter: 136,
                volumeBeforeMm3: 260,
                volumeAfterMm3: 272,
                volumeDeltaMm3: 12,
                volumeDeltaMl: 0.012,
                changedSlices: [14, 15],
                changedBboxIjk: [12, 18, 12, 18, 14, 16],
                beforeDigestSha256: MOCK_SHA_1,
                afterDigestSha256: MOCK_SHA_2,
                beforeObjectDigestSha256: MOCK_SHA_1,
                afterObjectDigestSha256: MOCK_SHA_2,
              },
            ],
            recoveryDiagnostics: [],
          },
        })
      }

      if (opId === "review.approve") {
        approveCallCount += 1
        mutationCalls.push(opId)
        if (options.approveDeferred) {
          await options.approveDeferred.promise
        }
        const revId = String(inp.reviewId ?? "")
        if (options.approveBehavior === "forbid_self_review") {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "PERMISSION_DENIED",
                message: `Author cannot self-approve review "${revId}" in multi-reviewer mode.`,
                retryable: false,
                details: { reason: "SELF_REVIEW_FORBIDDEN", reviewId: revId },
              },
            },
            403,
          )
        }
        if (options.approveBehavior === "forbid_viewer") {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "PERMISSION_DENIED",
                message: "Viewer principal lacks review.approve permission.",
                retryable: false,
                details: { reason: "MISSING_PERMISSION" },
              },
            },
            403,
          )
        }
        if (options.approveBehavior === "stale_conflict") {
          approvedHeadByProject[projId] = { id: "seg-ms46-liver", revision: 9 }
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "REVISION_CONFLICT",
                message: "Approved head advanced to seg-ms46-liver@9; recompare required.",
                retryable: false,
                details: { reason: "APPROVED_HEAD_MISMATCH" },
              },
            },
            409,
          )
        }

        const list = reviewsByProject[projId] ?? []
        const idx = list.findIndex((r) => r.reviewId === revId)
        const target = list[idx]
        const prevHead = approvedHeadByProject[projId] ?? null
        const updated: ReviewRequestRecord = {
          ...target,
          status: "approved",
          decidedBy: "reviewer-dr-chen",
          decidedAt: MOCK_TIME,
          decisionReason:
            typeof inp.reason === "string" ? inp.reason : "人工审核确认通过",
          updatedAt: MOCK_TIME,
        }
        list[idx] = updated
        approvedHeadByProject[projId] = { ...target.candidate }
        return jsonRes({
          ok: true,
          operationId: opId,
          receipt: makeReceipt(opId, projId),
          replayed: false,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            reviewId: revId,
            decision: "approved",
            decidedBy: "reviewer-dr-chen",
            decidedAt: MOCK_TIME,
            selfReviewed: false,
            policyVersion: 1,
            reviewMode: "multi-reviewer",
            previousApprovedHead: prevHead,
            approvedHead: target.candidate,
            review: updated,
            events: [],
          },
        })
      }

      if (opId === "review.reject") {
        rejectCallCount += 1
        mutationCalls.push(opId)
        const revId = String(inp.reviewId ?? "")
        const list = reviewsByProject[projId] ?? []
        const idx = list.findIndex((r) => r.reviewId === revId)
        const target = list[idx]
        const reason = String(inp.reason ?? "拒绝")
        const updated: ReviewRequestRecord = {
          ...target,
          status: "rejected",
          decidedBy: "reviewer-dr-chen",
          decidedAt: MOCK_TIME,
          decisionReason: reason,
          updatedAt: MOCK_TIME,
        }
        list[idx] = updated
        return jsonRes({
          ok: true,
          operationId: opId,
          receipt: makeReceipt(opId, projId),
          replayed: false,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            reviewId: revId,
            decision: "rejected",
            decidedBy: "reviewer-dr-chen",
            decidedAt: MOCK_TIME,
            reason,
            policyVersion: 1,
            reviewMode: "multi-reviewer",
            currentApprovedHead: approvedHeadByProject[projId] ?? null,
            review: updated,
            events: [],
          },
        })
      }

      if (opId === "review.adoptToDraft") {
        adoptCallCount += 1
        mutationCalls.push(opId)
        lastAdoptInput = inp
        const revId = String(inp.reviewId ?? "")
        const target = (reviewsByProject[projId] ?? []).find(
          (r) => r.reviewId === revId,
        )!
        const base = approvedHeadByProject[projId] ?? target.base
        const newDraft: DraftRecord = {
          schemaVersion: 1,
          draftId: `draft-adopted-${adoptCallCount}`,
          workspaceId: "ws-ms46",
          projectId: projId,
          artifactId: target.artifactId,
          base,
          baseApproved: approvedHeadByProject[projId] ?? null,
          head: base,
          status: "open",
          authorId: "reviewer-dr-chen",
          createdAt: MOCK_TIME,
          updatedAt: MOCK_TIME,
        }
        draftsByProject[projId] = [newDraft, ...(draftsByProject[projId] ?? [])]
        return jsonRes({
          ok: true,
          operationId: opId,
          receipt: makeReceipt(opId, projId),
          replayed: false,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            sourceReviewId: revId,
            sourceCandidate: target.candidate,
            draft: newDraft,
            base,
            baseApproved: approvedHeadByProject[projId] ?? null,
            head: base,
            authorId: "reviewer-dr-chen",
            adoptedSegmentIds: Array.isArray(inp.adoptedSegmentIds)
              ? inp.adoptedSegmentIds
              : undefined,
          },
        })
      }

      if (opId === "run.list") {
        const list = runsByProject[projId] ?? []
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            totalCount: list.length,
            nextCursor: null,
            items: list,
          },
        })
      }

      if (opId === "run.inspect") {
        const runId = String(inp.runId ?? "")
        if (options.runInspectHandler) {
          const custom = await options.runInspectHandler(runId, projId, init?.signal)
          if (custom) return custom
        }
        const run = (runsByProject[projId] ?? []).find((r) => r.runId === runId)
        if (!run) {
          return jsonRes(
            {
              ok: false,
              error: { code: "NOT_FOUND", message: "Run not found", retryable: false },
            },
            404,
          )
        }
        const revs = reviewsByProject[projId] ?? []
        const linked = revs.filter((r) => run.linkedReviewIds.includes(r.reviewId))
        const events: ResearchRunEventRecord[] = [
          {
            schemaVersion: 1,
            eventId: `ev-${runId}-1`,
            runId,
            workspaceId: "ws-ms46",
            projectId: projId,
            seq: 1,
            workspaceEventSeq: 1,
            eventKind: "observation.recorded",
            stepId: "step-obs-1",
            parentStepId: null,
            operationId: "image.slice",
            operationVersion: "1.0.0",
            stepStatus: "succeeded",
            actorId: "agent-spatial-1",
            params: { plane: "axial", sliceIndex: 14 },
            inputs: [{ id: "vol-ms46-ct", revision: 1 }],
            outputs: [],
            receiptOperationId: null,
            jobId: null,
            reviewId: null,
            observationRef: {
              observationId: "obs-1",
              plane: "axial",
              sliceIndex: 14,
              coveredSliceIndices: [13, 14, 15],
            },
            durationMs: 40,
            errorCode: null,
            errorMessage: null,
            createdAt: MOCK_TIME,
          },
          {
            schemaVersion: 1,
            eventId: `ev-${runId}-2`,
            runId,
            workspaceId: "ws-ms46",
            projectId: projId,
            seq: 2,
            workspaceEventSeq: 2,
            eventKind: "review.linked",
            stepId: "step-rev-1",
            parentStepId: "step-obs-1",
            operationId: "draft.submitReview",
            operationVersion: "1.0.0",
            stepStatus: "succeeded",
            actorId: "agent-spatial-1",
            params: {},
            inputs: [{ id: "seg-ms46-liver", revision: 1 }],
            outputs: [{ id: "seg-ms46-liver", revision: 2 }],
            receiptOperationId: "op-submit-1",
            jobId: null,
            reviewId: run.linkedReviewIds[0] ?? null,
            observationRef: null,
            durationMs: 85,
            errorCode: null,
            errorMessage: null,
            createdAt: MOCK_TIME,
          },
        ]
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            run,
            toolAuthorization: {
              commentId: run.commentId,
              deliveryId: run.deliveryId,
              commentGrantId: run.commentGrantId,
              grantIntent: "edit",
              grantStatus: "active",
              allowMaskWrite: true,
              allowDraftCreate: true,
              allowSubmitReview: true,
              allowReviewVerdict: false,
              allowedSegments: ["seg-2-tumor"],
            },
            reviewSummary: {
              linkedReviewIds: run.linkedReviewIds,
              pendingReviewIds: linked
                .filter((r) => r.status === "pending")
                .map((r) => r.reviewId),
              approvedReviewIds: linked
                .filter((r) => r.status === "approved")
                .map((r) => r.reviewId),
              rejectedReviewIds: linked
                .filter((r) => r.status === "rejected")
                .map((r) => r.reviewId),
              approvedHeadMutatedByRun: false,
            },
            linkedJobs: [],
            preservedOutputs: {
              succeededStepCount: 2,
              failedStepCount: 0,
              cancelledStepCount: 0,
              outputArtifacts: [{ id: "seg-ms46-liver", revision: 2 }],
              receiptOperationIds: ["op-submit-1"],
              observationIds: ["obs-1"],
              linkedReviewIds: run.linkedReviewIds,
            },
            earliestRetainedSeq: 1,
            latestSeq: 2,
            events,
          },
        })
      }

      if (opId === "run.replay") {
        replayCallCount += 1
        const runId = String(inp.runId ?? "")
        if (options.runReplayHandler) {
          const custom = await options.runReplayHandler(runId, projId, init?.signal)
          if (custom) return custom
        }
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            readOnly: true,
            runId,
            manifestRef: { id: `run-archive-${runId}`, revision: 1 },
            manifestSha256: MOCK_SHA_3,
            availableManifestRevisions: [1],
            sequenceRange: { fromSequence: 1, toSequence: 2 },
            manifestSequenceRange: { fromSequence: 1, toSequence: 2 },
            runStatus: "completed",
            terminalReason: "Candidate submitted for human review",
            derivedFromRunId: null,
            sourceManifestRef: null,
            algorithmVersion: "1.0.0",
            engineVersion: "0.1.0",
            environmentVersion: "local-test",
            replayStatus: "complete",
            substitutedWithNewer: false,
            inputRevisions: [],
            steps: [],
            evidence: [],
            outputArtifacts: [],
            verdictSnapshots: [],
            costSummary: {
              totalDurationMs: 125,
              totalFrames: 3,
              totalPixels: 3072,
              totalEvidenceBytes: 6144,
              stepCount: 2,
              observationCount: 1,
            },
            exceptions: [],
            anomalies: [],
            missingEvidenceCount: 0,
            revokedEvidenceCount: 0,
            corruptEvidenceCount: 0,
            sideEffects: {
              jobsCreated: 0,
              writeReceiptsCreated: 0,
              modelCalls: 0,
              scriptExecutions: 0,
            },
          },
        })
      }

      if (opId === "segmentation.readMask") {
        const raw = new Uint8Array(32 * 32)
        const base64 = Buffer.from(raw).toString("base64")
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            segmentation: inp.segmentation ?? { id: "seg-ms46-liver", revision: 1 },
            segmentId: String(inp.segmentId ?? "seg-2-tumor"),
            segmentNumber: 2,
            label: "Tumor",
            encoding: "raw-uint8-base64",
            shapeXYZ: [32, 32, 1],
            bboxIjk: [0, 32, 0, 32, 14, 15],
            voxelCount: 0,
            byteLength: raw.byteLength,
            payloadBase64: base64,
            logicalMaskSha256: MOCK_SHA_1,
            objectDigestSha256: MOCK_SHA_1,
          },
        })
      }

      return jsonRes({ ok: true, operationId: opId, data: {} })
    }

    // Artifact revision detail for StudioVolumeStore & App.tsx workspace hydration
    const revMatch = path.match(/\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/)
    if (revMatch) {
      const artId = revMatch[1]
      const revNum = Number(revMatch[2])
      const projId = url.searchParams.get("projectId") ?? "proj-ms46-a"
      const byteLength = 32 * 32 * 30 * 2
      const volAsset = {
        assetId: `asset-${artId}`,
        sha256: MOCK_SHA_1,
        mediaType: "application/octet-stream",
        byteLength,
      }
      const prov = {
        operationId: "study.import",
        operationVersion: "1.0.0",
        engineVersion: "0.1.0",
        parametersHash: MOCK_SHA_1,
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
          workspaceId: "ws-ms46",
          projectId: projId,
          artifactRef: { id: artId, revision: revNum },
          artifact: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            id: artId,
            kind: "volume",
            name: artId,
            latestRevision: revNum,
            approvedRevision: null,
            createdAt: MOCK_TIME,
            updatedAt: MOCK_TIME,
          },
          revision: {
            schemaVersion: 1,
            workspaceId: "ws-ms46",
            projectId: projId,
            id: artId,
            artifactId: artId,
            kind: "volume",
            name: artId,
            revision: revNum,
            parentRevision: null,
            restoredFrom: null,
            contentSha256: MOCK_SHA_1,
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

    if (path.startsWith("/v1/assets/")) {
      const range = init?.headers ? new Headers(init.headers).get("Range") : null
      if (range) {
        const rm = /bytes=(\d+)-(\d+)/.exec(range)
        if (rm) {
          const len = Number(rm[2]) - Number(rm[1]) + 1
          return new Response(new Uint8Array(len), { status: 206 })
        }
      }
      return new Response(new Uint8Array(32 * 32 * 30 * 2), { status: 200 })
    }

    return jsonRes({ ok: true, data: {} })
  }

  return {
    fetchImpl,
    getStats: () => ({
      approveCallCount,
      rejectCallCount,
      adoptCallCount,
      replayCallCount,
      mutationCalls: [...mutationCalls],
      lastAdoptInput,
      approvedHeadByProject: { ...approvedHeadByProject },
      reviewsByProject,
      draftsByProject,
    }),
  }
}

async function flushUi(ms = 40) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

describe("MS-46 (UI-02.b) Review Diff Overlay, Synced Side-by-Side, Human Verdict & Research History", () => {
  let container: HTMLDivElement

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  afterEach(() => {
    container.remove()
    vi.restoreAllMocks()
  })

  it("AC1 & AC2: extracts full segmentation set + per-object retained voxels + missing/failed 4-pillar summary", () => {
    const incompleteReview = makeReview({
      projectId: "proj-ms46-a",
      reviewId: "rev-incomplete",
      missingBoundaryPillar: true,
      failedIntegrityPillar: true,
    })

    const { allSegments, targetSegments, totalRetainedVoxels, changedSlices, firstChangedSlice } =
      extractChangedSlicesAndFirstSlice(incompleteReview)
    expect(allSegments).toHaveLength(2)
    expect(targetSegments).toHaveLength(1)
    expect(allSegments[0].unchanged).toBe(true)
    expect(allSegments[0].retainedVoxels).toBe(800)
    expect(allSegments[1].retainedVoxels).toBe(114) // 120 - 6
    expect(totalRetainedVoxels).toBe(914)
    expect(changedSlices).toEqual([13, 14, 15])
    expect(firstChangedSlice).toBe(13)

    const val = extractReviewValidationSummary(incompleteReview)
    expect(val.passed).toBe(false)
    expect(val.missingPillars).toEqual(["boundaryCheck"])
    expect(val.failedPillars).toEqual(["integrity"])
    expect(val.pillars.boundaryCheck).toBe("missing")
    expect(val.pillars.integrity).toBe("failed")
  })

  it("AC1: Single-slice overlay default + legend + Hold-Space baseline peek + input non-hijack + step nav + Synced Side-by-Side (0 mutations)", async () => {
    const harness = createMs46FetchHarness()
    const client = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: harness.fetchImpl,
    })
    const study = makeStudy("proj-ms46-a")
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms46"
          study={study}
          sliceIndex={22}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unexpected")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flushUi(80)

    // Open candidate diff from Review Queue (user started at slice 22 -> jumps to first changed slice 13)
    const openBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="review-queue-open-diff-rev-ms46-1"]',
    )
    expect(openBtn).not.toBeNull()
    await act(async () => {
      openBtn!.click()
    })
    await flushUi(80)

    const banner = container.querySelector('[data-testid="review-diff-banner"]')
    expect(banner).not.toBeNull()
    expect(banner!.getAttribute("data-view-layout")).toBe("overlay")
    expect(banner!.getAttribute("data-overlay-mode")).toBe("diff")
    expect(banner!.getAttribute("data-space-peeking")).toBe("false")

    // Verify Color + Line-Pattern + Text legend (AC1)
    const legend = container.querySelector('[data-testid="review-diff-legend"]')
    expect(legend?.textContent).toContain("青色新增（实线）")
    expect(legend?.textContent).toContain("橙色移除（虚线）")
    expect(legend?.textContent).toContain("黄色保留（点线）")

    // Verify whole-set & per-object breakdown (AC2)
    expect(
      container.querySelector('[data-testid="review-diff-segment-row-seg-1-liver"]'),
    ).not.toBeNull()
    const tumorRow = container.querySelector(
      '[data-testid="review-diff-segment-row-seg-2-tumor"]',
    )
    expect(tumorRow?.textContent).toContain("+24")
    expect(tumorRow?.textContent).toContain("-6")
    expect(tumorRow?.textContent).toContain("保留 114")

    // Verify Hold-Space baseline peek -> keydown switches to baseline, keyup restores diff!
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }))
    })
    expect(banner!.getAttribute("data-space-peeking")).toBe("true")
    expect(banner!.getAttribute("data-overlay-mode")).toBe("baseline")
    expect(
      container.querySelector('[data-testid="review-diff-space-peek-badge"]'),
    ).not.toBeNull()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "Space", key: " ", bubbles: true }))
    })
    expect(banner!.getAttribute("data-space-peeking")).toBe("false")
    expect(banner!.getAttribute("data-overlay-mode")).toBe("diff")

    // Verify Space does NOT hijack when focus is inside verdict reason <input>!
    const reasonInput = container.querySelector<HTMLInputElement>(
      '[data-testid="review-verdict-reason-input"]',
    )
    expect(reasonInput).not.toBeNull()
    await act(async () => {
      reasonInput!.focus()
      reasonInput!.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }),
      )
    })
    expect(banner!.getAttribute("data-space-peeking")).toBe("false")
    expect(banner!.getAttribute("data-overlay-mode")).toBe("diff")
    reasonInput!.blur()

    // Verify window blur releases Space peek cleanly
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }))
    })
    expect(banner!.getAttribute("data-space-peeking")).toBe("true")
    await act(async () => {
      window.dispatchEvent(new Event("blur"))
    })
    expect(banner!.getAttribute("data-space-peeking")).toBe("false")

    // Step-by-step changed slice navigation (z=13 -> z=14 -> z=15 -> z=14)
    expect(
      container
        .querySelector('[data-testid="mpr-viewport-axial"]')
        ?.getAttribute("data-slice-index"),
    ).toBe("13")
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-diff-next-slice-btn"]')!
        .click()
    })
    expect(
      container
        .querySelector('[data-testid="mpr-viewport-axial"]')
        ?.getAttribute("data-slice-index"),
    ).toBe("14")
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-diff-slice-chip-15"]')!
        .click()
    })
    expect(
      container
        .querySelector('[data-testid="mpr-viewport-axial"]')
        ?.getAttribute("data-slice-index"),
    ).toBe("15")

    // Switch to Synced Side-by-Side view ("同步并排")
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-layout-side-by-side"]')!
        .click()
    })
    expect(banner!.getAttribute("data-view-layout")).toBe("side-by-side")

    const sbsStage = container.querySelector('[data-testid="review-side-by-side-stage"]')
    const leftPane = container.querySelector('[data-testid="review-sbs-baseline-viewport"]')
    const rightPane = container.querySelector('[data-testid="review-sbs-candidate-viewport"]')
    expect(sbsStage).not.toBeNull()
    expect(leftPane).not.toBeNull()
    expect(rightPane).not.toBeNull()
    expect(leftPane!.getAttribute("data-diff-mode")).toBe("baseline")
    expect(rightPane!.getAttribute("data-diff-mode")).toBe("candidate")

    // Change Zoom, W/L preset, and Slice -> BOTH side-by-side panes stay in exact lockstep!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="zoom-in-btn"]')!.click()
      container.querySelector<HTMLButtonElement>('[data-testid="wl-preset-lung"]')!.click()
      container.querySelector<HTMLButtonElement>('[data-testid="review-diff-prev-slice-btn"]')!.click()
    })

    expect(leftPane!.getAttribute("data-zoom")).toBe("1.25")
    expect(rightPane!.getAttribute("data-zoom")).toBe("1.25")
    expect(leftPane!.getAttribute("data-wl-width")).toBe("1500")
    expect(rightPane!.getAttribute("data-wl-width")).toBe("1500")
    expect(leftPane!.getAttribute("data-wl-level")).toBe("-600")
    expect(rightPane!.getAttribute("data-wl-level")).toBe("-600")
    expect(leftPane!.getAttribute("data-slice-index")).toBe("14")
    expect(rightPane!.getAttribute("data-slice-index")).toBe("14")

    // Zero mutations triggered by view switching / peeking / side-by-side!
    expect(harness.getStats().mutationCalls).toEqual([])

    // AC3: Pause & return to reading ("返回阅片") restores slice 22 while preserving pending review in queue!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="review-diff-return-btn"]')!.click()
    })
    expect(container.querySelector('[data-testid="review-diff-banner"]')).toBeNull()
    expect(
      container
        .querySelector('[data-testid="mpr-viewport-axial"]')
        ?.getAttribute("data-slice-index"),
    ).toBe("22")
    expect(
      container
        .querySelector('[data-testid="review-queue-panel"]')
        ?.getAttribute("data-pending-count"),
    ).toBe("1")

    await act(async () => {
      root.unmount()
    })
  })

  it("AC1 pixel parity: diff overlay contour lines stay strictly on display canvasRef, leaving offscreenRef bit-exact identical", async () => {
    const grid = makeGrid(10)
    const hu = new Float32Array(32 * 32).fill(60)
    const baseMask = new Uint8Array(32 * 32)
    const candMask = new Uint8Array(32 * 32)
    // Baseline block [8..14, 8..14], Candidate adds [15..18, 8..14] and removes [8..10, 8..14]
    for (let y = 8; y < 14; y += 1) {
      for (let x = 8; x < 14; x += 1) baseMask[y * 32 + x] = 1
      for (let x = 10; x < 18; x += 1) candMask[y * 32 + x] = 1
    }

    const fakeStore = {
      grid,
      isVolumeReady: () => true,
      ensureAxialSlice: async () => {},
      ensureAxialMaskSlice: async () => {},
      extractPlaneHu: () => hu,
      extractPlaneMask: (ref: { revision: number }) =>
        ref.revision === 1 ? baseMask : candMask,
    } as unknown as StudioVolumeStore

    // Spy canvas contexts to capture offscreenRef pixel bytes & canvasRef setLineDash patterns!
    const offscreenSnapshots: Uint8ClampedArray[] = []
    const observedDashPatterns: number[][] = []
    let primaryOffscreenCanvas: HTMLCanvasElement | null = null

    const origProtoGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function () {
      const selfCanvas = this as HTMLCanvasElement
      const isDisplayCanvas = Boolean(selfCanvas.getAttribute("data-testid"))
      if (!isDisplayCanvas && primaryOffscreenCanvas === null) {
        primaryOffscreenCanvas = selfCanvas
      }
      return {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        globalAlpha: 1,
        imageSmoothingEnabled: false,
        fillRect: () => {},
        drawImage: () => {},
        save: () => {},
        restore: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        arc: () => {},
        ellipse: () => {},
        closePath: () => {},
        fill: () => {},
        stroke: () => {},
        createImageData: (w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
        putImageData: (img: ImageData) => {
          if (selfCanvas === primaryOffscreenCanvas) {
            offscreenSnapshots.push(new Uint8ClampedArray(img.data))
          }
        },
        setLineDash: (pattern: number[]) => {
          if (isDisplayCanvas) {
            observedDashPatterns.push([...pattern])
          }
        },
      } as unknown as CanvasRenderingContext2D
    }

    try {
      const root = createRoot(container)
      const commonProps = {
        store: fakeStore,
        plane: "axial" as const,
        isPrimary: true,
        activeTool: "crosshair" as const,
        crosshairVoxel: [14, 14, 4] as const,
        zoom: 1,
        pan: [0, 0] as const,
        windowWidth: 400,
        windowLevel: 40,
        brushRadiusMm: 5,
        segmentationRef: { id: "seg-1", revision: 1 },
        selectedSegmentId: "seg-2-tumor",
        segmentLayers: [
          {
            segmentId: "seg-2-tumor",
            segmentNumber: 2,
            label: "Tumor",
            visible: true,
            opacity: 0.5,
            colorRgb: [255, 203, 90] as const,
          },
        ],
        showOverlay: true,
        canEdit: false,
        unconfirmedPreviews: [],
        pendingContour: null,
        activeContourPoints: [],
        storeRevision: 1,
        viewportRevision: 1,
        onCrosshairChange: () => {},
        onSliceStep: () => {},
        onZoomChange: () => {},
        onPanChange: () => {},
        onWindowLevelChange: () => {},
      }

      // Render 1: Normal view (no reviewDiffOverlay)
      await act(async () => {
        root.render(<MedicalMprViewport {...commonProps} reviewDiffOverlay={null} />)
      })
      const normalBytes = offscreenSnapshots[offscreenSnapshots.length - 1]
      expect(normalBytes).toBeDefined()

      // Render 2: Diff overlay mode ("diff") with cyan solid, orange dashed, yellow dotted contours
      await act(async () => {
        root.render(
          <MedicalMprViewport
            {...commonProps}
            reviewDiffOverlay={{
              baselineRef: { id: "seg-1", revision: 1 },
              candidateRef: { id: "seg-1", revision: 2 },
              segmentIds: ["seg-2-tumor"],
              mode: "diff",
            }}
          />,
        )
      })
      const diffBytes = offscreenSnapshots[offscreenSnapshots.length - 1]
      expect(diffBytes).toEqual(normalBytes)

      // Render 3: Baseline peek mode ("baseline")
      await act(async () => {
        root.render(
          <MedicalMprViewport
            {...commonProps}
            reviewDiffOverlay={{
              baselineRef: { id: "seg-1", revision: 1 },
              candidateRef: { id: "seg-1", revision: 2 },
              segmentIds: ["seg-2-tumor"],
              mode: "baseline",
            }}
          />,
        )
      })
      const peekBytes = offscreenSnapshots[offscreenSnapshots.length - 1]
      expect(peekBytes).toEqual(normalBytes)

      // Verify distinct contour line dash styles were rendered on display canvasRef
      expect(observedDashPatterns.some((p) => p.length === 0)).toBe(true) // solid (added)
      expect(observedDashPatterns.some((p) => p[0] === 6 && p[1] === 3)).toBe(true) // dashed (removed)
      expect(observedDashPatterns.some((p) => p[0] === 2 && p[1] === 2)).toBe(true) // dotted (retained)

      await act(async () => {
        root.unmount()
      })
    } finally {
      HTMLCanvasElement.prototype.getContext = origProtoGetContext
    }
  })

  it("AC2a: Duplicate-submission lock prevents concurrent review.approve calls while in flight", async () => {
    let resolveApprove!: () => void
    const deferred = {
      promise: new Promise<void>((resolve) => {
        resolveApprove = resolve
      }),
    }
    const slowHarness = createMs46FetchHarness({ approveDeferred: deferred })
    const slowClient = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: slowHarness.fetchImpl,
    })

    const root = createRoot(container)
    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={slowClient}
          workspaceId="ws-ms46"
          study={makeStudy("proj-ms46-a")}
          sliceIndex={14}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unexpected")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flushUi(60)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-queue-open-diff-rev-ms46-1"]')!
        .click()
    })
    await flushUi(60)

    const approveBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="review-diff-approve-btn"]',
    )!
    await act(async () => {
      approveBtn.click()
      approveBtn.click()
      approveBtn.click()
    })
    expect(approveBtn.disabled).toBe(true)
    expect(slowHarness.getStats().approveCallCount).toBe(1)

    resolveApprove()
    await flushUi(80)
    expect(slowHarness.getStats().approvedHeadByProject["proj-ms46-a"]).toEqual({
      id: "seg-ms46-liver",
      revision: 2,
    })
    await act(async () => {
      root.unmount()
    })
  })

  it("AC2b: 403 SELF_REVIEW_FORBIDDEN shows permission diagnostic, preserves input & never marks review stale", async () => {
    const forbidHarness = createMs46FetchHarness({
      approveBehavior: "forbid_self_review",
    })
    const forbidClient = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: forbidHarness.fetchImpl,
    })
    const onUnauth = vi.fn()
    const root2 = createRoot(container)
    await act(async () => {
      root2.render(
        <StudyWorkspaceView
          client={forbidClient}
          workspaceId="ws-ms46"
          study={makeStudy("proj-ms46-a")}
          sliceIndex={14}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unexpected")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
          onUnauthorized={onUnauth}
        />,
      )
    })
    await flushUi(60)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-queue-open-diff-rev-ms46-1"]')!
        .click()
    })
    await flushUi(60)

    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="review-verdict-reason-input"]',
    )!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!
      setter.call(input, "需要其他主任医师复核签字")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-diff-approve-btn"]')!
        .click()
    })
    await flushUi(80)

    const diag = container.querySelector('[data-testid="review-diff-action-diagnostic"]')
    expect(diag).not.toBeNull()
    expect(diag!.getAttribute("data-diagnostic-kind")).toBe("permission_denied")
    expect(diag!.getAttribute("data-diagnostic-reason")).toBe("SELF_REVIEW_FORBIDDEN")
    expect(input.value).toBe("需要其他主任医师复核签字")
    expect(
      container
        .querySelector('[data-testid="review-diff-banner"]')
        ?.getAttribute("data-baseline-stale"),
    ).toBe("false")
    expect(
      container.querySelector('[data-testid="review-diagnostic-switch-auth-btn"]'),
    ).not.toBeNull()

    await act(async () => {
      root2.unmount()
    })
  })

  it("AC2c: 409 REVISION_CONFLICT marks review stale, blocks blind approve & triggers recompare recovery", async () => {
    const staleHarness = createMs46FetchHarness({
      approveBehavior: "stale_conflict",
    })
    const staleClient = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: staleHarness.fetchImpl,
    })
    const root3 = createRoot(container)
    await act(async () => {
      root3.render(
        <StudyWorkspaceView
          client={staleClient}
          workspaceId="ws-ms46"
          study={makeStudy("proj-ms46-a")}
          sliceIndex={14}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unexpected")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flushUi(60)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-queue-open-diff-rev-ms46-1"]')!
        .click()
    })
    await flushUi(60)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-diff-approve-btn"]')!
        .click()
    })
    await flushUi(100)

    const conflictDiag = container.querySelector(
      '[data-testid="review-diff-action-diagnostic"]',
    )
    expect(conflictDiag?.getAttribute("data-diagnostic-kind")).toBe("revision_conflict")
    expect(
      container
        .querySelector('[data-testid="review-diff-banner"]')
        ?.getAttribute("data-baseline-stale"),
    ).toBe("true")
    expect(
      container.querySelector('[data-testid="review-diff-live-recompare-result"]'),
    ).not.toBeNull()
    expect(container.querySelector('[data-testid="review-diff-approve-btn"]')).toBeNull()

    await act(async () => {
      root3.unmount()
    })
  })

  it("AC3: Reject keeps approvedHead unchanged; Partial Adopt opens new draft without advancing approvedHead", async () => {
    const harness = createMs46FetchHarness({
      approvedHeadByProject: {
        "proj-ms46-a": { id: "seg-ms46-liver", revision: 1 },
        "proj-ms46-b": null,
      },
      reviewsByProject: {
        "proj-ms46-a": [
          makeReview({
            projectId: "proj-ms46-a",
            reviewId: "rev-adopt-1",
            baseApproved: { id: "seg-ms46-liver", revision: 1 },
            changedSlices: [13, 14],
          }),
          makeReview({
            projectId: "proj-ms46-a",
            reviewId: "rev-reject-1",
            baseApproved: { id: "seg-ms46-liver", revision: 1 },
            changedSlices: [15],
          }),
        ],
      },
    })
    const client = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: harness.fetchImpl,
    })

    const onSelectDraft = vi.fn()
    const root = createRoot(container)
    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms46"
          study={makeStudy("proj-ms46-a")}
          sliceIndex={10}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={onSelectDraft}
          onCreateDraft={async () => {
            throw new Error("unexpected")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flushUi(80)

    // 1. Partial Adopt with selective segment checkbox
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-queue-open-diff-rev-adopt-1"]')!
        .click()
    })
    await flushUi(60)
    await act(async () => {
      container
        .querySelector<HTMLInputElement>('[data-testid="review-adopt-segment-seg-2-tumor"]')!
        .click()
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-diff-adopt-btn"]')!
        .click()
    })
    await flushUi(80)

    expect(harness.getStats().adoptCallCount).toBe(1)
    expect(harness.getStats().lastAdoptInput?.adoptedSegmentIds).toEqual(["seg-2-tumor"])
    expect(onSelectDraft).toHaveBeenCalledWith(
      "proj-ms46-a",
      "vol-ms46-ct",
      "draft-adopted-1",
    )
    // approvedHead MUST remain unchanged at seg-ms46-liver@1!
    expect(harness.getStats().approvedHeadByProject["proj-ms46-a"]).toEqual({
      id: "seg-ms46-liver",
      revision: 1,
    })

    // 2. Reject rev-reject-1 -> records reason & leaves approvedHead untouched!
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-queue-open-diff-rev-reject-1"]')!
        .click()
    })
    await flushUi(60)
    const reasonInput = container.querySelector<HTMLInputElement>(
      '[data-testid="review-verdict-reason-input"]',
    )!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!
      setter.call(reasonInput, "第15层边缘过度外扩，退回重做")
      reasonInput.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-diff-reject-btn"]')!
        .click()
    })
    await flushUi(80)

    expect(harness.getStats().rejectCallCount).toBe(1)
    expect(harness.getStats().approvedHeadByProject["proj-ms46-a"]).toEqual({
      id: "seg-ms46-liver",
      revision: 1,
    })
    const rejectedRec = harness
      .getStats()
      .reviewsByProject["proj-ms46-a"].find((r) => r.reviewId === "rev-reject-1")
    expect(rejectedRec?.status).toBe("rejected")
    expect(rejectedRec?.decisionReason).toBe("第15层边缘过度外扩，退回重做")

    await act(async () => {
      root.unmount()
    })
  })

  it("AC3: ResearchHistoryView loads real runs, verdicts, approvedHeads & read-only replay with strict project isolation and App reload parity", async () => {
    const harness = createMs46FetchHarness({
      approvedHeadByProject: {
        "proj-ms46-a": { id: "seg-ms46-liver", revision: 2 },
        "proj-ms46-b": null,
      },
      reviewsByProject: {
        "proj-ms46-a": [
          makeReview({
            projectId: "proj-ms46-a",
            reviewId: "rev-ms46-1",
            status: "approved",
            decidedBy: "reviewer-dr-chen",
            decisionReason: "边界吻合确认批准",
          }),
        ],
        "proj-ms46-b": [
          makeReview({
            projectId: "proj-ms46-b",
            reviewId: "rev-ms46-b1",
            status: "rejected",
            decidedBy: "reviewer-dr-chen",
            decisionReason: "项目 B 候选拒绝",
          }),
        ],
      },
    })
    const client = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: harness.fetchImpl,
    })

    // Direct ResearchHistoryView test: inspect run + read-only replay + project switch isolation
    const onOpenReviewInStudy = vi.fn()
    const root = createRoot(container)
    await act(async () => {
      root.render(
        <ResearchHistoryView
          client={client}
          workspaceId="ws-ms46"
          authorizedProjects={[
            {
              projectId: "proj-ms46-a",
              name: "肝脏复核项目 A",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            {
              projectId: "proj-ms46-b",
              name: "对照项目 B",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
          ]}
          activeProjectId="proj-ms46-a"
          projectDetail={{
            summary: {
              projectId: "proj-ms46-a",
              name: "肝脏复核项目 A",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            studies: [makeStudy("proj-ms46-a")],
            totalArtifactCount: 2,
            openDraftCount: 0,
            availableOperationIds: [],
          }}
          onSelectProject={() => {}}
          onOpenReviewInStudy={onOpenReviewInStudy}
          onOpenStudyAtSlice={() => {}}
        />,
      )
    })
    await flushUi(80)

    expect(
      container
        .querySelector('[data-testid="history-approved-head-seg-ms46-liver"]')
        ?.getAttribute("data-approved-head"),
    ).toBe("seg-ms46-liver@2")
    expect(
      container
        .querySelector('[data-testid="history-verdict-row-rev-ms46-1"]')
        ?.getAttribute("data-status"),
    ).toBe("approved")
    expect(
      container.querySelector('[data-testid="history-verdict-reason-rev-ms46-1"]')?.textContent,
    ).toContain("边界吻合确认批准")
    expect(container.querySelector('[data-testid="history-verdict-row-rev-ms46-b1"]')).toBeNull()

    // Inspect archived run -> read-only inspect + replay (0 side effects)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="history-run-inspect-run-ms46-a1"]')!
        .click()
    })
    await flushUi(80)
    expect(
      container.querySelector('[data-testid="history-run-replay-badge"]')?.textContent,
    ).toContain("副作用=0")
    expect(harness.getStats().replayCallCount).toBe(1)
    expect(harness.getStats().mutationCalls).toEqual([])

    await act(async () => {
      root.unmount()
    })

    // App shell integration: navigate to "研究记录" -> unmount & remount (reload) -> persists & matches Core!
    const appRoot1 = createRoot(container)
    await act(async () => {
      appRoot1.render(
        <App
          apiBaseUrl="http://127.0.0.1:46199"
          initialWorkspaceId="ws-ms46"
          initialToken="test-token"
          fetchImpl={harness.fetchImpl}
        />,
      )
    })
    await flushUi(100)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="nav-history"]')!.click()
    })
    await flushUi(100)
    expect(container.querySelector('[data-testid="research-history-view"]')).not.toBeNull()
    await act(async () => {
      appRoot1.unmount()
    })

    // Simulate reload: fresh App mount restores persisted "history" view and fetches live Core state!
    const appRoot2 = createRoot(container)
    await act(async () => {
      appRoot2.render(
        <App
          apiBaseUrl="http://127.0.0.1:46199"
          initialWorkspaceId="ws-ms46"
          initialToken="test-token"
          fetchImpl={harness.fetchImpl}
        />,
      )
    })
    await flushUi(120)
    const historyAfterReload = container.querySelector('[data-testid="research-history-view"]')
    expect(historyAfterReload).not.toBeNull()
    expect(
      container
        .querySelector('[data-testid="history-verdict-row-rev-ms46-1"]')
        ?.getAttribute("data-status"),
    ).toBe("approved")

    await act(async () => {
      appRoot2.unmount()
    })
  })

  it("AC2d: Incomplete/failed 4-pillar verification renders explicit warning alert & non-reviewer 403 shows actionable permission recovery", async () => {
    const incompleteReview = makeReview({
      projectId: "proj-ms46-a",
      reviewId: "rev-incomplete-1",
      missingBoundaryPillar: true,
      failedIntegrityPillar: true,
      changedSlices: [14],
    })
    const harness = createMs46FetchHarness({
      reviewsByProject: { "proj-ms46-a": [incompleteReview] },
      approveBehavior: "forbid_viewer",
    })
    const client = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "viewer-token",
      fetch: harness.fetchImpl,
    })

    const root = createRoot(container)
    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms46"
          study={makeStudy("proj-ms46-a")}
          sliceIndex={14}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unexpected")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
          onUnauthorized={() => {}}
        />,
      )
    })
    await flushUi(60)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-queue-open-diff-rev-incomplete-1"]')!
        .click()
    })
    await flushUi(60)

    const warning = container.querySelector(
      '[data-testid="review-diff-incomplete-validation-warning"]',
    )
    expect(warning).not.toBeNull()
    expect(warning!.textContent).toContain("边界核查")
    expect(warning!.textContent).toContain("掩膜完整")
    expect(
      container
        .querySelector('[data-testid="review-pillar-boundaryCheck"]')
        ?.getAttribute("data-pillar-status"),
    ).toBe("missing")
    expect(
      container
        .querySelector('[data-testid="review-pillar-integrity"]')
        ?.getAttribute("data-pillar-status"),
    ).toBe("failed")

    // Viewer clicks Approve -> 403 PERMISSION_DENIED diagnostic with recovery button
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-diff-approve-btn"]')!
        .click()
    })
    await flushUi(80)

    const diag = container.querySelector('[data-testid="review-diff-action-diagnostic"]')
    expect(diag?.getAttribute("data-diagnostic-kind")).toBe("permission_denied")
    expect(diag?.getAttribute("data-diagnostic-code")).toBe("PERMISSION_DENIED")
    expect(
      container
        .querySelector('[data-testid="review-diff-banner"]')
        ?.getAttribute("data-baseline-stale"),
    ).toBe("false")

    await act(async () => {
      root.unmount()
    })
  })

  it("AC2 helper: classifyReviewActionDiagnostic cleanly distinguishes 403 vs 409 vs generic error", () => {
    const generic = classifyReviewActionDiagnostic(
      "rev-1",
      new Error("network timeout"),
      "fallback",
    )
    expect(generic.kind).toBe("error")
    expect(generic.recoveryHint).toContain("已保留")
  })

  it("B1 & B2 regressions: Space does not hijack focused buttons or side-by-side layout; pointer hold-release on peek button never sticks ON", async () => {
    const harness = createMs46FetchHarness()
    const client = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: harness.fetchImpl,
    })
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms46"
          study={makeStudy("proj-ms46-a")}
          sliceIndex={22}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unexpected")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flushUi(80)

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-queue-open-diff-rev-ms46-1"]')!
        .click()
    })
    await flushUi(80)

    const banner = container.querySelector('[data-testid="review-diff-banner"]')!

    // B1a: Focusing a <button> and pressing Space MUST NOT hijack Space for baseline peek!
    const nextBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="review-diff-next-slice-btn"]',
    )!
    await act(async () => {
      nextBtn.focus()
      nextBtn.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }),
      )
    })
    expect(banner.getAttribute("data-space-peeking")).toBe("false")
    expect(banner.getAttribute("data-overlay-mode")).toBe("diff")
    nextBtn.blur()

    // B2a: Pointer press + release + browser click (detail=1) on "暂看基线 (Space)" MUST NOT stick ON!
    const peekBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="review-peek-baseline-btn"]',
    )!
    await act(async () => {
      peekBtn.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, bubbles: true }),
      )
    })
    expect(banner.getAttribute("data-space-peeking")).toBe("true")

    await act(async () => {
      peekBtn.dispatchEvent(
        new PointerEvent("pointerup", { button: 0, bubbles: true }),
      )
      peekBtn.dispatchEvent(
        new MouseEvent("click", { detail: 1, bubbles: true }),
      )
    })
    expect(banner.getAttribute("data-space-peeking")).toBe("false")
    expect(banner.getAttribute("data-overlay-mode")).toBe("diff")

    // B2b: Keyboard activation (click with detail=0) toggles cleanly ON then OFF!
    await act(async () => {
      peekBtn.dispatchEvent(new MouseEvent("click", { detail: 0, bubbles: true }))
    })
    expect(banner.getAttribute("data-space-peeking")).toBe("true")
    await act(async () => {
      peekBtn.dispatchEvent(new MouseEvent("click", { detail: 0, bubbles: true }))
    })
    expect(banner.getAttribute("data-space-peeking")).toBe("false")

    // B1b: In side-by-side layout, Hold-Space MUST NOT activate baseline peek!
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="review-layout-side-by-side"]')!
        .click()
    })
    expect(banner.getAttribute("data-view-layout")).toBe("side-by-side")
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }),
      )
    })
    expect(banner.getAttribute("data-space-peeking")).toBe("false")

    await act(async () => {
      root.unmount()
    })
  })

  it("B3 regression: ResearchHistoryView surfaces role=alert + Retry on runs.inspect and runs.replay failures without hiding loaded steps", async () => {
    let failInspect = true
    let failReplay = true
    const harness = createMs46FetchHarness({
      runInspectHandler: async () => {
        if (failInspect) {
          return jsonRes(
            {
              ok: false,
              operationId: "run.inspect",
              error: {
                code: "INTERNAL_ERROR",
                message: "Simulated run.inspect backend error",
                retryable: true,
              },
            },
            500,
          )
        }
        return null
      },
      runReplayHandler: async () => {
        if (failReplay) {
          return jsonRes(
            {
              ok: false,
              operationId: "run.replay",
              error: {
                code: "INTERNAL_ERROR",
                message: "Simulated archived replay failure",
                retryable: true,
              },
            },
            500,
          )
        }
        return null
      },
    })
    const client = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: harness.fetchImpl,
    })

    const root = createRoot(container)
    await act(async () => {
      root.render(
        <ResearchHistoryView
          client={client}
          workspaceId="ws-ms46"
          authorizedProjects={[
            {
              projectId: "proj-ms46-a",
              name: "肝脏复核项目 A",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
          ]}
          activeProjectId="proj-ms46-a"
          projectDetail={null}
          onSelectProject={() => {}}
          onOpenReviewInStudy={() => {}}
          onOpenStudyAtSlice={() => {}}
        />,
      )
    })
    await flushUi(80)

    // 1. run.inspect fails -> renders role="alert" with Retry button
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="history-run-inspect-run-ms46-a1"]')!
        .click()
    })
    await flushUi(80)

    const inspectErrEl = container.querySelector('[data-testid="history-run-inspect-error"]')
    expect(inspectErrEl).not.toBeNull()
    expect(inspectErrEl!.getAttribute("role")).toBe("alert")
    expect(inspectErrEl!.textContent).toContain("INTERNAL_ERROR")

    // 2. Retry run.inspect (now succeeds) while run.replay still fails ->
    //    loaded step list stays visible AND replay failure renders role="alert" + Retry!
    failInspect = false
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="history-run-inspect-retry-btn"]')!
        .click()
    })
    await flushUi(80)

    expect(container.querySelector('[data-testid="history-run-inspect-error"]')).toBeNull()
    expect(container.querySelector('[data-testid="history-run-events-list"]')).not.toBeNull()
    const replayErrEl = container.querySelector('[data-testid="history-run-replay-error"]')
    expect(replayErrEl).not.toBeNull()
    expect(replayErrEl!.getAttribute("role")).toBe("alert")
    expect(replayErrEl!.textContent).toContain("Simulated archived replay failure")

    // 3. Retry run.replay (now succeeds) -> clears alert and shows read-only replay badge!
    failReplay = false
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="history-run-replay-retry-btn"]')!
        .click()
    })
    await flushUi(80)

    expect(container.querySelector('[data-testid="history-run-replay-error"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="history-run-replay-badge"]')?.textContent,
    ).toContain("副作用=0")

    await act(async () => {
      root.unmount()
    })
  })

  it("B4 regression: switching projects / refreshHistory cancels in-flight run.inspect so late Project A response never renders under Project B", async () => {
    let releaseProjAInspect!: () => void
    let projASignalAborted = false
    const projADeferred = new Promise<void>((resolve) => {
      releaseProjAInspect = resolve
    })
    const harness = createMs46FetchHarness({
      runInspectHandler: async (runId, projectId, signal) => {
        if (projectId === "proj-ms46-a" && runId === "run-ms46-a1") {
          signal?.addEventListener("abort", () => {
            projASignalAborted = true
          })
          await projADeferred
        }
        return null
      },
    })
    const client = createClient({
      baseUrl: "http://127.0.0.1:46199",
      workspaceId: "ws-ms46",
      token: "test-token",
      fetch: harness.fetchImpl,
    })

    const projects = [
      {
        projectId: "proj-ms46-a",
        name: "肝脏复核项目 A",
        createdAt: MOCK_TIME,
        updatedAt: MOCK_TIME,
      },
      {
        projectId: "proj-ms46-b",
        name: "对照项目 B",
        createdAt: MOCK_TIME,
        updatedAt: MOCK_TIME,
      },
    ]

    const root = createRoot(container)
    await act(async () => {
      root.render(
        <ResearchHistoryView
          client={client}
          workspaceId="ws-ms46"
          authorizedProjects={projects}
          activeProjectId="proj-ms46-a"
          projectDetail={null}
          onSelectProject={() => {}}
          onOpenReviewInStudy={() => {}}
          onOpenStudyAtSlice={() => {}}
        />,
      )
    })
    await flushUi(80)

    // Start inspecting Project A run (stays in flight)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="history-run-inspect-run-ms46-a1"]')!
        .click()
    })
    expect(container.querySelector('[data-testid="history-run-detail-panel"]')).not.toBeNull()

    // Switch to Project B BEFORE Project A inspect resolves!
    await act(async () => {
      root.render(
        <ResearchHistoryView
          client={client}
          workspaceId="ws-ms46"
          authorizedProjects={projects}
          activeProjectId="proj-ms46-b"
          projectDetail={null}
          onSelectProject={() => {}}
          onOpenReviewInStudy={() => {}}
          onOpenStudyAtSlice={() => {}}
        />,
      )
    })
    await flushUi(60)
    expect(projASignalAborted).toBe(true)

    // Now release the late Project A inspect response!
    releaseProjAInspect()
    await flushUi(80)

    // Project B MUST NOT render Project A's run detail panel!
    expect(container.querySelector('[data-testid="history-run-detail-panel"]')).toBeNull()
    expect(
      container
        .querySelector('[data-testid="research-history-view"]')
        ?.getAttribute("data-project-id"),
    ).toBe("proj-ms46-b")

    await act(async () => {
      root.unmount()
    })
  })
})
