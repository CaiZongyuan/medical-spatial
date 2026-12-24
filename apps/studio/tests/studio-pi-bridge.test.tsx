// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { AgentRuntimeError } from "@medical-spatial/agent-sdk"
import type {
  ArtifactRef,
  ExecAuthorizationCard,
  ResearchRunEventRecord,
  ResearchRunRecord,
  ReviewRequestRecord,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { StudioAssistantHostPanel } from "../src/components/StudioAssistantHostPanel.js"
import { createStudioAssistantRuntimeHandle } from "../src/lib/studio-assistant-runtime.js"
import {
  SimulatedPiProcessCrashError,
  StudioAgentSessionStorage,
  StudioPiAgentOrchestrator,
} from "../src/lib/studio-pi-orchestrator.js"
import {
  STUDIO_PI_STRICTLY_EXCLUDED_TOOLS,
  StudioLiveUiBridge,
  StudioUiBridgeError,
  assertAgentToolNotExcluded,
  isStrictlyExcludedAgentTool,
  type StudioLiveUiSessionAdapter,
} from "../src/ui-bridge/index.js"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

/**
 * Stateful in-memory Core SDK stub faithfully modeling Core's durable receipts,
 * run event ledger, drafts, patches, 4-pillar verification, reviews, replies,
 * and isolated Python compute authorizations — allowing exact mutation counts
 * (`applyPatchCalls`, `submitReviewCalls`, `execRunCalls`, `approvedHead`).
 */
function createStatefulCoreMock() {
  const counts = {
    montageCalls: 0,
    inspectSegCalls: 0,
    bundleVerifyCalls: 0,
    draftCreateCalls: 0,
    applyPatchCalls: 0,
    submitReviewCalls: 0,
    replyCalls: 0,
    execRequestCalls: 0,
    execRunCalls: 0,
    runCancelCalls: 0,
    inspectDeliveryCalls: 0,
    claimDeliveryCalls: 0,
    runsCreateCalls: 0,
    runsListCalls: 0,
  }

  let approvedHead: ArtifactRef | null = null
  const runs = new Map<string, ResearchRunRecord>()
  const runEvents = new Map<string, ResearchRunEventRecord[]>()
  const drafts = new Map<
    string,
    {
      draftId: string
      base: ArtifactRef
      head: ArtifactRef
      status: "open" | "submitted" | "closed"
    }
  >()
  const reviews = new Map<string, ReviewRequestRecord>()
  const replies = new Map<
    string,
    Array<{ replyId: string; message: string; reviewId?: string }>
  >()
  const execAuths = new Map<string, ExecAuthorizationCard>()

  const makeReceipt = (opId: string) => ({
    schemaVersion: 1 as const,
    operationId: opId,
    workspaceId: "ws-pi-test",
    projectId: "proj-pi-a",
    actorId: "researcher-studio-01",
    completedAt: "2026-12-16T12:00:00.000Z",
    idempotencyKey: opId,
  })

  const projectClient = {
    observations: {
      montage: async (opts: { sliceIndices?: number[] }) => {
        counts.montageCalls += 1
        const slices = opts.sliceIndices ?? [12, 13, 14, 15, 16]
        return {
          observationId: `obs-montage-${counts.montageCalls}`,
          widthPx: 320,
          heightPx: 64,
          tiles: slices.map((z, idx) => ({ tileIndex: idx, sliceIndex: z })),
        }
      },
      slice: async (opts: { sliceIndex: number; plane?: string }) => ({
        observationId: `obs-slice-${opts.sliceIndex}`,
        plane: opts.plane ?? "axial",
        widthPx: 64,
        heightPx: 64,
      }),
      crop: async () => ({
        observationId: "obs-crop-1",
        widthPx: 64,
        heightPx: 64,
      }),
      bundle: async (opts: {
        mode?: string
        segmentation?: ArtifactRef
        baselineSegmentation?: ArtifactRef
        draftId?: string
        roiIjk?: [number, number, number, number, number, number]
      }) => {
        counts.bundleVerifyCalls += 1
        const baseline = opts.baselineSegmentation ?? {
          id: "seg-tumor",
          revision: 1,
        }
        const candidate = opts.segmentation ?? { id: "seg-tumor", revision: 2 }
        return {
          schemaVersion: 1,
          bundleId: `bundle-${counts.bundleVerifyCalls}`,
          workspaceId: "ws-pi-test",
          projectId: "proj-pi-a",
          mode: opts.mode ?? "verify",
          status: "complete",
          readOnly: true,
          items: [{ itemId: "diff-1", kind: "history.diff", status: "ok" }],
          missingItems: [],
          fillInSpec: null,
          metrics: { actualPixels: 4096 },
          verificationEvidence: {
            schemaVersion: 1,
            verificationId: `verify-${counts.bundleVerifyCalls}`,
            bundleId: `bundle-${counts.bundleVerifyCalls}`,
            draftId: opts.draftId,
            baseline,
            candidate,
            candidateContentHash: "a".repeat(64),
            candidateDigestSha256: "b".repeat(64),
            status: "complete",
            generatedAt: "2026-12-16T12:00:00.000Z",
            pillars: {
              changeScope: { status: "ok" },
              spatialMapping: { status: "ok" },
              integrity: { status: "ok" },
              boundaryCheck: {
                status: "ok",
                outOfRoiVoxelCount: 0,
                roiIjk: opts.roiIjk ?? null,
              },
            },
            missingPillars: [],
            failedPillars: [],
          },
        }
      },
    },
    segmentations: {
      inspect: async (id: string, revision: number) => {
        counts.inspectSegCalls += 1
        return {
          segmentation: { id, revision },
          segments: [
            { segmentId: "seg-2-tumor", label: "Tumor", voxelCount: 380 },
          ],
        }
      },
    },
    history: {
      diff: async () => ({
        unchanged: false,
        addedVoxels: 9,
        removedVoxels: 0,
      }),
    },
    comments: {
      claimDelivery: async (opts: {
        deliveryId: string
        sessionId: string
        idempotencyKey: string
      }) => {
        counts.claimDeliveryCalls += 1
        return {
          delivery: {
            deliveryId: opts.deliveryId,
            grantStatus: "active",
            deliveryStatus: "claimed",
            targetSessionId: opts.sessionId,
            claimedBySessionId: opts.sessionId,
            replyId: null,
          },
          receipt: makeReceipt(`claim-${opts.deliveryId}-${opts.sessionId}`),
          replayed: false,
        }
      },
      inspect: async (commentId: string) => ({
        comment: { commentId, message: "Inspect tumor gap on z=14" },
        replies: replies.get(commentId) ?? [],
        grants: [],
      }),
      reply: async (opts: {
        commentId: string
        replyId?: string
        message: string
        reviewId?: string
      }) => {
        counts.replyCalls += 1
        const replyId = opts.replyId ?? `reply-${counts.replyCalls}`
        const list = replies.get(opts.commentId) ?? []
        const rec = {
          replyId,
          message: opts.message,
          ...(opts.reviewId ? { reviewId: opts.reviewId } : {}),
        }
        list.push(rec)
        replies.set(opts.commentId, list)
        return {
          reply: rec,
          receipt: makeReceipt(`op-reply-${replyId}`),
          replayed: false,
        }
      },
    },
    runs: {
      create: async (opts: {
        runId?: string
        title: string
        deliveryId?: string
      }) => {
        counts.runsCreateCalls += 1
        const runId = opts.runId ?? `run-${runs.size + 1}`
        const existing = runs.get(runId)
        if (existing) {
          return {
            run: existing,
            receipt: makeReceipt(`op-run-${runId}`),
            replayed: true,
          }
        }
        const rec = {
          schemaVersion: 1,
          runId,
          workspaceId: "ws-pi-test",
          projectId: "proj-pi-a",
          title: opts.title,
          status: "running",
          deliveryId: opts.deliveryId,
          latestSequence: 0,
          createdAt: "2026-12-16T12:00:00.000Z",
          updatedAt: "2026-12-16T12:00:00.000Z",
        } as unknown as ResearchRunRecord
        runs.set(runId, rec)
        runEvents.set(runId, [])
        return {
          run: rec,
          receipt: makeReceipt(`op-run-${runId}`),
          replayed: false,
        }
      },
      recordStep: async (opts: {
        runId: string
        stepId?: string
        operationId: string
        stepStatus?: string
        params?: Record<string, unknown>
        outputs?: ArtifactRef[]
        receiptOperationId?: string
        reviewId?: string
      }) => {
        const list = runEvents.get(opts.runId) ?? []
        const seq = list.length + 1
        const ev = {
          sequence: seq,
          runId: opts.runId,
          stepId: opts.stepId ?? `step-${seq}`,
          operationId: opts.operationId,
          stepStatus: opts.stepStatus ?? "succeeded",
          params: opts.params ?? {},
          outputs: opts.outputs ?? [],
          receiptOperationId: opts.receiptOperationId,
          reviewId: opts.reviewId,
        } as unknown as ResearchRunEventRecord
        list.push(ev)
        runEvents.set(opts.runId, list)
        return {
          event: ev,
          receipt: makeReceipt(`op-step-${seq}`),
          replayed: false,
        }
      },
      inspect: async (runId: string) => {
        const run = runs.get(runId)
        if (!run) throw new Error(`Run ${runId} not found`)
        return {
          run,
          events: runEvents.get(runId) ?? [],
        }
      },
      list: async (opts?: { deliveryId?: string }) => {
        counts.runsListCalls += 1
        const all = Array.from(runs.values())
        const filtered = opts?.deliveryId
          ? all.filter(
              (r) =>
                (r as unknown as { deliveryId?: string }).deliveryId ===
                opts.deliveryId,
            )
          : all
        return { items: filtered, totalCount: filtered.length }
      },
      complete: async (opts: { runId: string }) => {
        const run = runs.get(opts.runId)
        if (run) {
          ;(run as { status: string }).status = "completed"
          ;(run as { completedAt?: string }).completedAt =
            "2026-12-16T12:01:00.000Z"
        }
        return {
          run,
          receipt: makeReceipt(`op-complete-${opts.runId}`),
          replayed: false,
        }
      },
      cancel: async (opts: { runId: string }) => {
        counts.runCancelCalls += 1
        const run = runs.get(opts.runId)
        if (run) {
          ;(run as { status: string }).status = "cancelled"
        }
        return {
          run,
          receipt: makeReceipt(`op-cancel-${opts.runId}`),
          replayed: false,
        }
      },
    },
    drafts: {
      create: async (opts: { base: ArtifactRef; draftId?: string }) => {
        counts.draftCreateCalls += 1
        const draftId = opts.draftId ?? `draft-${counts.draftCreateCalls}`
        const rec = {
          draftId,
          base: opts.base,
          head: { ...opts.base },
          status: "open" as const,
        }
        drafts.set(draftId, rec)
        return {
          draft: rec,
          receipt: makeReceipt(`op-draft-create-${draftId}`),
          replayed: false,
        }
      },
      inspect: async (draftId: string) => {
        const found = drafts.get(draftId)
        if (!found) throw new Error(`Draft ${draftId} not found`)
        return { draft: found }
      },
      list: async () => ({
        items: Array.from(drafts.values()),
        totalCount: drafts.size,
      }),
      applyPatch: async (opts: { draftId: string; expectedHead: ArtifactRef }) => {
        counts.applyPatchCalls += 1
        const draft = drafts.get(opts.draftId)!
        const nextHead: ArtifactRef = {
          id: draft.head.id,
          revision: draft.head.revision + 1,
        }
        draft.head = nextHead
        return {
          head: nextHead,
          totalChangedVoxelCount: 9,
          receipt: makeReceipt(
            `op-patch-${opts.draftId}-r${nextHead.revision}`,
          ),
          replayed: false,
        }
      },
      submitReview: async (opts: {
        draftId: string
        expectedCandidate: ArtifactRef
        note?: string
      }) => {
        counts.submitReviewCalls += 1
        const reviewId = `rev-${counts.submitReviewCalls}`
        const review = {
          reviewId,
          draftId: opts.draftId,
          candidate: opts.expectedCandidate,
          status: "pending",
          note: opts.note ?? "",
          contentHash: "a".repeat(64),
          validationReport: {
            validationId: "val-1",
            passed: true,
            checks: [],
          },
        } as unknown as ReviewRequestRecord
        reviews.set(reviewId, review)
        return {
          review,
          receipt: makeReceipt(`op-submit-review-${reviewId}`),
          replayed: false,
        }
      },
    },
    reviews: {
      validateCandidate: async (opts: { candidate: ArtifactRef }) => ({
        validationId: "val-1",
        candidate: opts.candidate,
        contentHash: "a".repeat(64),
        passed: true,
        report: { validationId: "val-1", passed: true, checks: [] },
      }),
      list: async (opts?: { draftId?: string }) => {
        const all = Array.from(reviews.values())
        const items = opts?.draftId
          ? all.filter((r) => r.draftId === opts.draftId)
          : all
        return { items, totalCount: items.length }
      },
      approve: async (opts: { reviewId: string }) => {
        const rev = reviews.get(opts.reviewId)!
        ;(rev as { status: string }).status = "approved"
        approvedHead = rev.candidate
        return { review: rev, approvedHead }
      },
    },
    exec: {
      requestAuthorization: async (opts: {
        authorizationId?: string
        runId: string
        purpose: string
      }) => {
        counts.execRequestCalls += 1
        const authorizationId =
          opts.authorizationId ?? `auth-${counts.execRequestCalls}`
        const card = {
          authorizationId,
          runId: opts.runId,
          purpose: opts.purpose,
          status: "pending",
          bindingDigestSha256: "c".repeat(64),
        } as unknown as ExecAuthorizationCard
        execAuths.set(authorizationId, card)
        return {
          authorization: card,
          receipt: makeReceipt(`op-exec-req-${authorizationId}`),
          replayed: false,
        }
      },
      decideAuthorization: async (opts: {
        authorizationId: string
        decision: "allow" | "deny"
      }) => {
        const card = execAuths.get(opts.authorizationId)!
        ;(card as { status: string }).status =
          opts.decision === "allow" ? "approved" : "rejected"
        return { authorization: card }
      },
      inspectAuthorization: async (authorizationId: string) => ({
        authorization: execAuths.get(authorizationId)!,
      }),
      listAuthorizations: async () => ({
        items: Array.from(execAuths.values()),
      }),
      run: async (opts: { authorizationId: string }) => {
        counts.execRunCalls += 1
        const card = execAuths.get(opts.authorizationId)!
        ;(card as { status: string }).status = "consumed"
        return {
          authorization: card,
          exitCode: 0,
          operationReceipt: makeReceipt(`op-exec-run-${opts.authorizationId}`),
          replayed: false,
        }
      },
    },
  }

  const client = {
    projects: {
      open: () => projectClient,
    },
  } as unknown as MedicalSpatialClient

  return {
    client,
    projectClient,
    counts,
    getApprovedHead: () => approvedHead,
    getReviewCount: () => reviews.size,
    getDraftHead: (draftId: string) => drafts.get(draftId)?.head ?? null,
    getExecStatus: (authId: string) => execAuths.get(authId)?.status ?? null,
  }
}

function createMutableLiveUiAdapter(initial: {
  connected: boolean
  sessionId: string
  workspaceId: string
  projectId: string
  authorizationEpoch: string
  sliceIndex: number
  isUserDrawing?: boolean
}) {
  const state = {
    ...initial,
    isUserDrawing: initial.isUserDrawing ?? false,
    focusCalls: 0,
    viewportRevision: 1,
  }
  const adapter: StudioLiveUiSessionAdapter = {
    getBinding: () => ({
      connected: state.connected,
      sessionId: state.sessionId,
      workspaceId: state.workspaceId,
      projectId: state.projectId,
      authorizationEpoch: state.authorizationEpoch,
      activeViewportId: "axial",
      isUserDrawing: state.isUserDrawing,
    }),
    getViewState: () => ({
      sessionId: state.sessionId,
      workspaceId: state.workspaceId,
      projectId: state.projectId,
      activeViewportId: "axial",
      plane: "axial",
      sliceIndex: state.sliceIndex,
      windowWidth: 400,
      windowLevel: 40,
      crosshairVoxel: [16, 16, state.sliceIndex],
      viewportRevision: state.viewportRevision,
      followModeActive: false,
    }),
    captureViewerSnapshot: () => ({
      sessionId: state.sessionId,
      workspaceId: state.workspaceId,
      projectId: state.projectId,
      viewportId: "axial",
      viewportRevision: state.viewportRevision,
      plane: "axial",
      sliceIndex: state.sliceIndex,
      windowWidth: 400,
      windowLevel: 40,
      pixelWidth: 32,
      pixelHeight: 32,
      imageDigestSha256: "d".repeat(64),
      excludesOverlays: true,
    }),
    focusAnchor: (req) => {
      state.focusCalls += 1
      return {
        focused: true,
        plane: req.plane,
        sliceIndex: req.sliceIndex,
        preservedUserReturnView: true,
      }
    },
  }
  return { state, adapter }
}

describe("MS-68 (PI-01) Studio Pi Tool Registry, Live UI Bridge, Crash-Restart Recovery & Independence", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it("AC1: registers ONLY task-scoped Medical SDK/Observation tools, strictly excludes human-only & dangerous tools, and gates live UI with UI_SESSION_UNAVAILABLE", async () => {
    const core = createStatefulCoreMock()
    const liveUi = createMutableLiveUiAdapter({
      connected: true,
      sessionId: "view-sess-1",
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      authorizationEpoch: "epoch-1",
      sliceIndex: 22,
    })

    // 1. Ask-intent session: read/observation tools ONLY (no draft/exec write tools, no live UI when allowLiveUiActions=false)
    const askOrch = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: "epoch-1",
      taskIntent: "ask",
      allowLiveUiActions: false,
    })
    const askTools = await askOrch.listAuthorizedToolNames()
    expect(askTools).toContain("observation.bundle")
    expect(askTools).toContain("image.montage")
    expect(askTools).toContain("comment.reply")
    expect(askTools).not.toContain("draft.create")
    expect(askTools).not.toContain("draft.applyPatch")
    expect(askTools).not.toContain("draft.submitReview")
    expect(askTools).not.toContain("exec.requestAuthorization")
    expect(askTools).not.toContain("ui.viewerSnapshot")

    // 2. Edit-intent session with live UI authorized: strictly excludes review.approve/reject, shell, fs, net, workspace.backup
    const editOrch = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: "epoch-1",
      taskIntent: "edit",
      liveUiSessionId: "view-sess-1",
      allowLiveUiActions: true,
      liveUiAdapter: liveUi.adapter,
    })
    const editTools = await editOrch.listAuthorizedToolNames()
    expect(editTools).toContain("draft.create")
    expect(editTools).toContain("draft.applyPatch")
    expect(editTools).toContain("draft.submitReview")
    expect(editTools).toContain("exec.requestAuthorization")
    expect(editTools).toContain("ui.getViewState")
    expect(editTools).toContain("ui.viewerSnapshot")
    expect(editTools).toContain("ui.focusAnchor")

    const session = (await editOrch.readState()).session
    for (const forbidden of STUDIO_PI_STRICTLY_EXCLUDED_TOOLS) {
      expect(editTools).not.toContain(forbidden)
      expect(isStrictlyExcludedAgentTool(forbidden)).toBe(true)
      expect(() => assertAgentToolNotExcluded(forbidden)).toThrow(
        StudioUiBridgeError,
      )
      const lookedUp = await editOrch.toolRegistry.port.getTool(
        forbidden,
        session.scope,
      )
      expect(lookedUp).toBeNull()
    }
    expect(editOrch.toolRegistry.getMetrics().excludedToolRejections).toBe(
      STUDIO_PI_STRICTLY_EXCLUDED_TOOLS.length,
    )

    // 3. Authorized live UI calls succeed while bound
    const viewState = (await editOrch.invokeLiveUiTool("ui.getViewState")) as {
      sliceIndex: number
    }
    expect(viewState.sliceIndex).toBe(22)

    // Drawing deferral preserves user stroke
    liveUi.state.isUserDrawing = true
    const deferredFocus = (await editOrch.invokeLiveUiTool("ui.focusAnchor", {
      anchorId: "anc-1",
      label: "z=14",
      plane: "axial",
      sliceIndex: 14,
    })) as { focused: boolean; deferredReason?: string }
    expect(deferredFocus.focused).toBe(false)
    expect(deferredFocus.deferredReason).toBe("user_drawing_active")
    liveUi.state.isUserDrawing = false

    // 4. Disconnected / mismatched live UI returns UI_SESSION_UNAVAILABLE WITHOUT impacting headless Core observation tools!
    liveUi.state.connected = false
    await expect(
      editOrch.invokeLiveUiTool("ui.viewerSnapshot"),
    ).rejects.toMatchObject({ code: "UI_SESSION_UNAVAILABLE" })
    expect(editOrch.toolRegistry.getMetrics().liveUiUnavailableCount).toBe(1)

    // Headless observation tool still works cleanly while UI is disconnected!
    const montageTool = await editOrch.toolRegistry.port.getTool(
      "image.montage",
      session.scope,
    )
    expect(montageTool).not.toBeNull()
    const obsRes = await montageTool!.execute(
      { sliceIndices: [12, 13, 14, 15, 16] },
      {
        sessionId: editOrch.sessionId,
        turnId: "t-headless",
        toolCallId: "c-headless",
        idempotencyKey: "headless-obs-1",
        scope: session.scope,
      },
    )
    expect(obsRes.externalReceiptId).toBe("obs-montage-1")
    expect(core.counts.montageCalls).toBe(1)

    // Wrong sessionId / epoch mismatch also throws UI_SESSION_UNAVAILABLE
    liveUi.state.connected = true
    liveUi.state.sessionId = "view-sess-other"
    const bridge = new StudioLiveUiBridge(liveUi.adapter)
    expect(() => bridge.getViewState(editOrch.getTaskScope())).toThrowError(
      StudioUiBridgeError,
    )
  })

  it("AC1: dynamically re-verifies scope on project switch, epoch expiration/rebind, model switch, and context compaction", async () => {
    const core = createStatefulCoreMock()
    const liveUi = createMutableLiveUiAdapter({
      connected: true,
      sessionId: "view-sess-1",
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      authorizationEpoch: "epoch-1",
      sliceIndex: 22,
    })
    const orch = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-a", revision: 1 },
      pinnedSegmentationRef: { id: "seg-a", revision: 1 },
      authorizationEpoch: "epoch-1",
      taskIntent: "edit",
      liveUiSessionId: "view-sess-1",
      allowLiveUiActions: true,
      liveUiAdapter: liveUi.adapter,
    })

    // Record one observation before switches
    orch.mockDriver!.enqueueResponse({
      assistantText: "Observed montage.",
      toolCalls: [
        {
          callId: "c-obs",
          name: "image.montage",
          arguments: { sliceIndices: [12, 13, 14] },
          idempotencyKey: "obs-before-switch",
        },
      ],
    })
    await orch.runtime.submitTurn(orch.sessionId, {
      message: "Inspect slices 12-14",
      requireTools: true,
    })
    expect((await orch.readState()).session.observations[0]?.valid).toBe(true)

    // 1. Model switch -> external_cloud blocks egress; hospital-vpc clamps high->low
    const cloudSwitch = await orch.selectModel({
      providerId: "studio-byok-cloud",
      modelId: "external-cloud-vision",
    })
    expect(cloudSwitch.verification.egressAllowed).toBe(false)

    const vpcSwitch = await orch.selectModel({
      providerId: "studio-vpc-gateway",
      modelId: "hospital-vpc-low-reasoner",
      requestedThinkingLevel: "high",
    })
    expect(vpcSwitch.selection.submittedThinkingLevel).toBe("low")
    expect(vpcSwitch.selection.fallbackApplied).toBe(true)
    expect(vpcSwitch.verification.egressAllowed).toBe(true)

    // 2. Compaction preserves pinned revisions & tool receipts and re-verifies scope
    const compacted = await orch.compactAndReverify(1)
    expect(compacted.snapshot.pinnedRevisions.volume).toBe("vol-a@1")
    expect(compacted.snapshot.preservedToolReceiptIds.length).toBeGreaterThan(0)
    expect(compacted.verification.ok).toBe(true)

    // 3. Project switch invalidates prior observations & unbinds old live UI session
    const projSwitch = await orch.switchProject({
      projectId: "proj-pi-b",
      pinnedVolumeRef: { id: "vol-b", revision: 1 },
      pinnedSegmentationRef: { id: "seg-b", revision: 1 },
      newAuthorizationEpoch: "epoch-2",
    })
    expect(projSwitch.projectId).toBe("proj-pi-b")
    expect(projSwitch.invalidatedObservationCount).toBe(1)
    expect(projSwitch.liveUiAvailable).toBe(false)
    await expect(
      orch.invokeLiveUiTool("ui.getViewState"),
    ).rejects.toMatchObject({ code: "UI_SESSION_UNAVAILABLE" })

    // 4. Expired authorization blocks execution until explicit rebind
    const expiredReport = await orch.expireAuthorization("grant_ttl_expired")
    expect(expiredReport.scopeStatus).toBe("expired")
    expect(expiredReport.ok).toBe(false)

    await expect(
      orch.executeSpatialCommentTask({
        commentId: "cmt-expired",
        deliveryId: "del-expired",
        intent: "ask",
      }),
    ).rejects.toMatchObject({ code: "SESSION_AWAITING_REBIND" })

    // Explicit rebind with fresh epoch restores execution cleanly
    const rebound = await orch.rebindAuthorization({
      grantToken: "fresh-grant-token-epoch-3",
      authorizationEpoch: "epoch-3",
      actorId: orch.principalId,
    })
    expect(rebound.status).toBe("idle")
    expect(rebound.scope.authorizationEpoch).toBe("epoch-3")
  })

  it("AC2: survives Pi crash right AFTER Core draft.applyPatch and draft.submitReview succeed via receipt-first replay with ZERO duplicate Core writes", async () => {
    const core = createStatefulCoreMock()
    const storage = new StudioAgentSessionStorage()
    expect(storage.storageIsolation).toBe("separate_from_core_sqlite")

    const orch1 = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: "epoch-1",
      taskIntent: "edit",
      storage,
    })

    const taskInput = {
      commentId: "cmt-14",
      deliveryId: "del-crash-test-1",
      commentGrantId: "grant-14",
      intent: "edit" as const,
      observeSliceIndices: [12, 13, 14, 15, 16],
      targetSegmentId: "seg-2-tumor",
      roiBoundsIjk: [12, 20, 12, 20, 13, 16] as [
        number,
        number,
        number,
        number,
        number,
        number,
      ],
      patchInstruction: {
        segmentId: "seg-2-tumor",
        bboxIjk: [15, 18, 15, 18, 14, 15] as [
          number,
          number,
          number,
          number,
          number,
          number,
        ],
        patchEncoding: "bitmap-xor" as const,
        payloadBase64: "AQ==",
      },
    }

    // Phase 1: Crash Pi RIGHT AFTER draft.applyPatch commits on Core (before Pi writes local receipt!)
    await expect(
      orch1.executeSpatialCommentTask({
        ...taskInput,
        simulateCrashAfterTool: "draft.applyPatch",
      }),
    ).rejects.toBeInstanceOf(SimulatedPiProcessCrashError)

    expect(core.counts.draftCreateCalls).toBe(1)
    expect(core.counts.applyPatchCalls).toBe(1)
    expect(core.counts.submitReviewCalls).toBe(0)
    const draftId = `draft-${taskInput.deliveryId}-draft-create`
    expect(core.getDraftHead(draftId)).toEqual({ id: "seg-tumor", revision: 2 })

    // Verify Pi's isolated local store does NOT have the draft.applyPatch receipt (truly simulating mid-write crash!)
    const preCrashSnapshot = storage.exportSnapshot()
    const localPatchReceipt = await storage.findToolReceiptByIdempotencyKey(
      orch1.sessionId,
      `${taskInput.deliveryId}-draft-patch`,
    )
    expect(localPatchReceipt).toBeNull()

    // Phase 2: Cold restart Pi from isolated snapshot -> crash AGAIN right after draft.submitReview commits on Core!
    const orch2 = await StudioPiAgentOrchestrator.restartFromSnapshot({
      snapshot: preCrashSnapshot,
      sessionId: orch1.sessionId,
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      taskIntent: "edit",
    })

    await expect(
      orch2.executeSpatialCommentTask({
        ...taskInput,
        simulateCrashAfterTool: "draft.submitReview",
      }),
    ).rejects.toBeInstanceOf(SimulatedPiProcessCrashError)

    // draft.create & draft.applyPatch were NOT re-executed (Core receipt precheck hit!)
    expect(core.counts.draftCreateCalls).toBe(1)
    expect(core.counts.applyPatchCalls).toBe(1)
    expect(core.getDraftHead(draftId)).toEqual({ id: "seg-tumor", revision: 2 })
    // draft.submitReview committed once before second crash
    expect(core.counts.submitReviewCalls).toBe(1)
    expect(core.getReviewCount()).toBe(1)

    // Phase 3: Third cold restart from snapshot -> completes comment.reply with ZERO duplicate Core writes!
    const orch3 = await StudioPiAgentOrchestrator.restartFromSnapshot({
      snapshot: orch2.storage.exportSnapshot(),
      sessionId: orch1.sessionId,
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      taskIntent: "edit",
    })

    const finalOut = await orch3.executeSpatialCommentTask(taskInput)
    expect(finalOut.status).toBe("completed")
    expect(finalOut.duplicateCoreWrites).toBe(0)
    expect(finalOut.replayedFromCoreReceiptCount).toBeGreaterThanOrEqual(1)
    expect(core.counts.draftCreateCalls).toBe(1)
    expect(core.counts.applyPatchCalls).toBe(1)
    expect(core.counts.submitReviewCalls).toBe(1)
    expect(core.counts.replyCalls).toBe(1)
    expect(core.getReviewCount()).toBe(1)
    expect(core.getApprovedHead()).toBeNull()

    // Phase 4: Duplicate delivery with the EXACT same deliveryId executes ZERO additional writes
    const dupOut = await orch3.executeSpatialCommentTask(taskInput)
    expect(dupOut.status).toBe("deduplicated")
    expect(dupOut.duplicateCoreWrites).toBe(0)
    expect(core.counts.applyPatchCalls).toBe(1)
    expect(core.counts.submitReviewCalls).toBe(1)
    expect(core.counts.replyCalls).toBe(1)
  })

  it("AC2 & AC3: enforces stop mid-run, invalid reconnect rejection, and strict independence between Python compute auth & medical verdict", async () => {
    const core = createStatefulCoreMock()
    const orch = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: "epoch-1",
      taskIntent: "edit",
    })

    // 1. Invalid reconnect checks
    await expect(
      orch.validateReconnect({
        sessionId: "unknown-sess",
        projectId: "proj-pi-a",
        authorizationEpoch: "epoch-1",
      }),
    ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" })

    await expect(
      orch.validateReconnect({
        sessionId: orch.sessionId,
        projectId: "proj-wrong",
        authorizationEpoch: "epoch-1",
      }),
    ).rejects.toMatchObject({ code: "INVALID_REBIND_SCOPE" })

    await expect(
      orch.validateReconnect({
        sessionId: orch.sessionId,
        projectId: "proj-pi-a",
        authorizationEpoch: "stale-epoch-0",
      }),
    ).rejects.toMatchObject({ code: "INVALID_REBIND_SCOPE" })

    await expect(
      orch.validateReconnect({
        sessionId: orch.sessionId,
        projectId: "proj-pi-a",
        authorizationEpoch: "epoch-1",
        actorId: "unauthorized-actor",
      }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })

    const validReconnect = await orch.validateReconnect({
      sessionId: orch.sessionId,
      projectId: "proj-pi-a",
      authorizationEpoch: "epoch-1",
      actorId: orch.principalId,
    })
    expect(validReconnect.ok).toBe(true)

    // 2. Python compute authorization vs Medical review independence
    const out = await orch.executeSpatialCommentTask({
      commentId: "cmt-indep",
      deliveryId: "del-indep-1",
      commentGrantId: "grant-indep",
      intent: "edit",
      targetSegmentId: "seg-2-tumor",
      computeRequest: {
        purpose: "Compute ROI intensity statistics",
        codeSource: "print('roi_stats_ok')",
        expectedOutputs: {
          kind: "summary",
          description: "ROI HU stats JSON",
        },
        environmentLock: {
          runtimeName: "python-uv-locked",
          lockfileSha256: "e".repeat(64),
          pythonVersion: "3.12",
          packagesSummary: [],
        },
        inputScope: {
          inputRevisions: [{ id: "vol-1", revision: 1 }],
          allowedSegments: ["seg-2-tumor"],
          writeIntent: "read_only_stats",
        },
      },
      patchInstruction: {
        segmentId: "seg-2-tumor",
        bboxIjk: [15, 18, 15, 18, 14, 15],
        patchEncoding: "bitmap-xor",
        payloadBase64: "AQ==",
      },
    })

    expect(out.authorizationId).toBeTruthy()
    expect(out.reviewId).toBeTruthy()
    expect(core.getExecStatus(out.authorizationId!)).toBe("pending")
    expect(core.getApprovedHead()).toBeNull()

    // Human approves ONLY script execution -> executes script once -> approvedHead MUST remain NULL!
    await core.projectClient.exec.decideAuthorization({
      authorizationId: out.authorizationId!,
      decision: "allow",
    })
    const session = (await orch.readState()).session
    const execRunTool = await orch.toolRegistry.port.getTool(
      "exec.run",
      session.scope,
    )
    expect(execRunTool).not.toBeNull()
    await execRunTool!.execute(
      { authorizationId: out.authorizationId! },
      {
        sessionId: orch.sessionId,
        turnId: "t-exec",
        toolCallId: "c-exec",
        idempotencyKey: "exec-run-once-1",
        scope: session.scope,
      },
    )
    expect(core.counts.execRunCalls).toBe(1)
    expect(core.getExecStatus(out.authorizationId!)).toBe("consumed")
    expect(core.getApprovedHead()).toBeNull()

    // Replay/restore mode strictly blocks exec.run from auto-executing scripts!
    orch.setReplayOrRestoreMode(true)
    await expect(
      execRunTool!.execute(
        { authorizationId: out.authorizationId! },
        {
          sessionId: orch.sessionId,
          turnId: "t-replay",
          toolCallId: "c-replay",
          idempotencyKey: "exec-run-replay-1",
          scope: session.scope,
        },
      ),
    ).rejects.toMatchObject({ code: "EXEC_AUTHORIZATION_REQUIRED" })
    expect(core.counts.execRunCalls).toBe(1)

    // Human medical review approval advances approvedHead and NEVER re-runs scripts!
    await core.projectClient.reviews.approve({ reviewId: out.reviewId! })
    expect(core.getApprovedHead()).toEqual({ id: "seg-tumor", revision: 2 })
    expect(core.counts.execRunCalls).toBe(1)

    // 3. Stop mid-run transitions session cleanly, cancels an active running run, and rejects subsequent turns
    await core.projectClient.runs.create({
      runId: "run-active-mid-run",
      title: "Active mid-run task",
    })
    const stopOrch = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: "epoch-1",
      taskIntent: "edit",
    })
    stopOrch.updateTaskScope({ runId: "run-active-mid-run" })
    await stopOrch.stop("user_clicked_stop")
    expect((await stopOrch.readState()).session.status).toBe("stopped")
    expect(core.counts.runCancelCalls).toBe(1)
    await expect(
      stopOrch.executeSpatialCommentTask({
        commentId: "cmt-after-stop",
        deliveryId: "del-after-stop",
        intent: "ask",
      }),
    ).rejects.toBeInstanceOf(AgentRuntimeError)

    // Stopping after a completed run does NOT issue a redundant 409 cancel
    await orch.stop("user_stopped_after_complete")
    expect((await orch.readState()).session.status).toBe("stopped")
    expect(core.counts.runCancelCalls).toBe(1)
  })

  it("AC1 & AC4: StudioAssistantHostPanel mounts Pi UI Bridge lazily with review.approve excluded and isolated session store", async () => {
    const core = createStatefulCoreMock()
    const liveUi = createMutableLiveUiAdapter({
      connected: true,
      sessionId: "view-ui-panel-1",
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      authorizationEpoch: "studio-pi-epoch-1",
      sliceIndex: 22,
    })

    await act(async () => {
      root.render(
        <StudioAssistantHostPanel
          workspaceId="ws-pi-test"
          projectId="proj-pi-a"
          studyName="CRLM-CT-1005"
          volumeRefLabel="vol-1@1"
          segmentationRefLabel="seg-tumor@1"
          approvedHeadLabel={null}
          activeSliceIndex={22}
          client={core.client}
          volumeRef={{ id: "vol-1", revision: 1 }}
          segmentationRef={{ id: "seg-tumor", revision: 1 }}
          viewSessionId="view-ui-panel-1"
          liveUiAdapter={liveUi.adapter}
          onDisableAssistant={() => {}}
        />,
      )
      await new Promise((r) => setTimeout(r, 30))
    })

    const bridgeCard = container.querySelector(
      '[data-testid="studio-pi-bridge-status"]',
    )
    expect(bridgeCard).not.toBeNull()
    expect(bridgeCard?.getAttribute("data-pi-ready")).toBe("true")
    expect(bridgeCard?.getAttribute("data-review-approve-excluded")).toBe(
      "true",
    )
    expect(bridgeCard?.getAttribute("data-storage-isolation")).toBe(
      "separate_from_core_sqlite",
    )
    expect(bridgeCard?.textContent).toContain("review.approve")
    expect(bridgeCard?.textContent).toContain("已绑定当前会话")
    // Zero extra image fetches at mount time!
    expect(core.counts.montageCalls).toBe(0)
  })

  it("B1 regression: fails CLOSED on runs.inspect 503 during crash recovery AND replays safely via draft.base fallback when crash occurs before runs.recordStep", async () => {
    const core = createStatefulCoreMock()
    const storage = new StudioAgentSessionStorage()

    // Inject failure on runs.recordStep for draft.applyPatch so no run step is persisted on Core before crash!
    const origRecordStep = core.projectClient.runs.recordStep
    core.projectClient.runs.recordStep = async (opts) => {
      if (opts.operationId === "draft.applyPatch") {
        throw new Error("Simulated pre-recordStep crash/failure")
      }
      return origRecordStep(opts)
    }

    const orch1 = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: "epoch-1",
      taskIntent: "edit",
      storage,
    })

    const taskInput = {
      commentId: "cmt-b1",
      deliveryId: "del-b1-crash",
      commentGrantId: "grant-b1",
      intent: "edit" as const,
      targetSegmentId: "seg-2-tumor",
      patchInstruction: {
        segmentId: "seg-2-tumor",
        bboxIjk: [15, 18, 15, 18, 14, 15] as [
          number,
          number,
          number,
          number,
          number,
          number,
        ],
        patchEncoding: "bitmap-xor" as const,
        payloadBase64: "AQ==",
      },
    }

    // 1. Crash after draft.applyPatch committed on Core, with NO runs.recordStep persisted for draft.applyPatch!
    await expect(
      orch1.executeSpatialCommentTask({
        ...taskInput,
        simulateCrashAfterTool: "draft.applyPatch",
      }),
    ).rejects.toBeInstanceOf(SimulatedPiProcessCrashError)

    const draftId = `draft-${taskInput.deliveryId}-draft-create`
    expect(core.counts.applyPatchCalls).toBe(1)
    expect(core.getDraftHead(draftId)).toEqual({ id: "seg-tumor", revision: 2 })

    // 2. Simulate Core runs.inspect returning HTTP 503 during crash recovery -> MUST FAIL CLOSED (0 duplicate writes!)
    const origInspectRun = core.projectClient.runs.inspect
    core.projectClient.runs.inspect = async () => {
      const err = new Error("Service temporarily unavailable") as Error & {
        httpStatus: number
        code: string
      }
      err.httpStatus = 503
      err.code = "SERVICE_UNAVAILABLE"
      throw err
    }

    const orchDuring503 = await StudioPiAgentOrchestrator.restartFromSnapshot({
      snapshot: storage.exportSnapshot(),
      sessionId: orch1.sessionId,
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      taskIntent: "edit",
    })

    await expect(
      orchDuring503.executeSpatialCommentTask(taskInput),
    ).rejects.toMatchObject({ code: "RECEIPT_PRECHECK_UNAVAILABLE" })
    expect(core.counts.draftCreateCalls).toBe(1)
    expect(core.counts.applyPatchCalls).toBe(1)
    expect(core.getDraftHead(draftId)).toEqual({ id: "seg-tumor", revision: 2 })

    // 3. Restore runs.inspect (still missing draft.applyPatch run step!) -> resource-level draft.base fallback
    //    detects draft.head.revision > draft.base.revision and replays cleanly with ZERO duplicate writes!
    core.projectClient.runs.inspect = origInspectRun
    core.projectClient.runs.recordStep = origRecordStep

    const orchRecovered = await StudioPiAgentOrchestrator.restartFromSnapshot({
      snapshot: storage.exportSnapshot(),
      sessionId: orch1.sessionId,
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      taskIntent: "edit",
    })

    const recovered = await orchRecovered.executeSpatialCommentTask(taskInput)
    expect(recovered.status).toBe("completed")
    expect(recovered.duplicateCoreWrites).toBe(0)
    expect(recovered.replayedFromCoreReceiptCount).toBeGreaterThanOrEqual(1)
    expect(core.counts.draftCreateCalls).toBe(1)
    expect(core.counts.applyPatchCalls).toBe(1)
    expect(core.getDraftHead(draftId)).toEqual({ id: "seg-tumor", revision: 2 })
    expect(core.counts.submitReviewCalls).toBe(1)
    expect(core.counts.replyCalls).toBe(1)
  })

  it("B2 & B4 regressions: blocks exec.run after scope downgrade, excludes/blocks comment.reply under readonly_replay, and rejects bare dangerous tool names", async () => {
    const core = createStatefulCoreMock()
    const orch = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: "epoch-1",
      taskIntent: "edit",
    })

    // B4: Bare dangerous tool names MUST be rejected and increment excludedToolRejections
    const session = (await orch.readState()).session
    const bareDangerous = ["bash", "shell", "cmd", "powershell", "BASH", "PowerShell"]
    for (const name of bareDangerous) {
      expect(isStrictlyExcludedAgentTool(name)).toBe(true)
      expect(() => assertAgentToolNotExcluded(name)).toThrow(StudioUiBridgeError)
      const lookedUp = await orch.toolRegistry.port.getTool(name, session.scope)
      expect(lookedUp).toBeNull()
    }
    expect(orch.toolRegistry.getMetrics().excludedToolRejections).toBe(
      bareDangerous.length,
    )

    // B2: Grab exec.run and comment.reply tool handles while taskIntent="edit"
    const execRunHandle = await orch.toolRegistry.port.getTool(
      "exec.run",
      session.scope,
    )
    const commentReplyHandle = await orch.toolRegistry.port.getTool(
      "comment.reply",
      session.scope,
    )
    expect(execRunHandle).not.toBeNull()
    expect(commentReplyHandle).not.toBeNull()

    // Downgrade scope to "ask" -> previously grabbed exec.run handle MUST throw TASK_INTENT_DENIED
    orch.updateTaskScope({ taskIntent: "ask" })
    await expect(
      execRunHandle!.execute(
        { authorizationId: "auth-any" },
        {
          sessionId: orch.sessionId,
          turnId: "t-downgrade-ask",
          toolCallId: "c-downgrade-ask",
          idempotencyKey: "downgrade-ask-1",
          scope: session.scope,
        },
      ),
    ).rejects.toMatchObject({ code: "TASK_INTENT_DENIED" })
    expect(core.counts.execRunCalls).toBe(0)

    // Downgrade scope to "readonly_replay" -> comment.get STILL SUCCEEDS while comment.reply is excluded & blocked
    orch.updateTaskScope({
      taskIntent: "readonly_replay",
      commentId: "cmt-readonly",
    })
    const replayTools = await orch.listAuthorizedToolNames()
    expect(replayTools).toContain("comment.get")
    expect(replayTools).not.toContain("comment.reply")
    expect(replayTools).not.toContain("exec.run")
    expect(
      await orch.toolRegistry.port.getTool("comment.reply", session.scope),
    ).toBeNull()

    const commentGetHandle = await orch.toolRegistry.port.getTool(
      "comment.get",
      session.scope,
    )
    expect(commentGetHandle).not.toBeNull()
    const commentGetRes = await commentGetHandle!.execute(
      { commentId: "cmt-readonly" },
      {
        sessionId: orch.sessionId,
        turnId: "t-readonly-get",
        toolCallId: "c-readonly-get",
        idempotencyKey: "readonly-get-1",
        scope: session.scope,
      },
    )
    expect(commentGetRes.externalReceiptId).toBe("cmt-readonly")

    await expect(
      commentReplyHandle!.execute(
        { commentId: "cmt-readonly", message: "Should be blocked" },
        {
          sessionId: orch.sessionId,
          turnId: "t-readonly-reply",
          toolCallId: "c-readonly-reply",
          idempotencyKey: "readonly-reply-1",
          scope: session.scope,
        },
      ),
    ).rejects.toMatchObject({ code: "TASK_INTENT_DENIED" })
    expect(core.counts.replyCalls).toBe(0)

    await expect(
      execRunHandle!.execute(
        { authorizationId: "auth-any" },
        {
          sessionId: orch.sessionId,
          turnId: "t-readonly-exec",
          toolCallId: "c-readonly-exec",
          idempotencyKey: "readonly-exec-1",
          scope: session.scope,
        },
      ),
    ).rejects.toMatchObject({ code: "TASK_INTENT_DENIED" })
    expect(core.counts.execRunCalls).toBe(0)
  })

  it("B3 regression: clears stale Study A session on Study B init failure, blocks same-tick double-click, and syncs panel actions with piOrchestrator", async () => {
    const core = createStatefulCoreMock()
    const liveUi = createMutableLiveUiAdapter({
      connected: true,
      sessionId: "view-b3-1",
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      authorizationEpoch: "studio-pi-epoch-1",
      sliceIndex: 14,
    })

    let capturedHandle: Awaited<
      ReturnType<typeof createStudioAssistantRuntimeHandle>
    > | null = null
    let failStudyB = false

    const runtimeFactory: typeof createStudioAssistantRuntimeHandle = async (
      scopeInput,
    ) => {
      if (failStudyB && scopeInput.volumeRefLabel === "vol-b@1") {
        throw new Error("Study B init rejected by policy")
      }
      const created = await createStudioAssistantRuntimeHandle(scopeInput)
      capturedHandle = created
      return created
    }

    // 1. Mount Study A with live client + Pi orchestrator
    await act(async () => {
      root.render(
        <StudioAssistantHostPanel
          workspaceId="ws-pi-test"
          projectId="proj-pi-a"
          studyName="Study A"
          volumeRefLabel="vol-a@1"
          segmentationRefLabel="seg-tumor@1"
          approvedHeadLabel={null}
          activeSliceIndex={14}
          client={core.client}
          volumeRef={{ id: "vol-a", revision: 1 }}
          segmentationRef={{ id: "seg-tumor", revision: 1 }}
          viewSessionId="view-b3-1"
          liveUiAdapter={liveUi.adapter}
          runtimeFactory={runtimeFactory}
          onDisableAssistant={() => {}}
        />,
      )
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(
      container.querySelector('[data-testid="studio-assistant-host-panel"]'),
    ).not.toBeNull()
    expect(capturedHandle).not.toBeNull()

    const piBridge = (
      window as unknown as {
        __MS_STUDIO_PI_BRIDGE__?: { orchestrator: StudioPiAgentOrchestrator }
      }
    ).__MS_STUDIO_PI_BRIDGE__
    expect(piBridge).toBeDefined()

    // 2. Same-tick double-click on trigger tool approval button MUST execute only once (0 orphaned driver responses!)
    const triggerBtn = container.querySelector(
      '[data-testid="studio-shared-trigger-tool-approval-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      triggerBtn.click()
      triggerBtn.click()
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(capturedHandle!.driver.callCount).toBe(1)
    const snapAfterDoubleClick = await capturedHandle!.readState()
    expect(snapAfterDoubleClick.session.pendingApprovals.length).toBe(1)

    // 3. Panel model switch + thinking switch + compaction + stop synchronize directly with piOrchestrator!
    const modelSelect = container.querySelector(
      '[data-testid="studio-shared-model-select"]',
    ) as HTMLSelectElement
    await act(async () => {
      modelSelect.value = "studio-vpc-gateway::hospital-vpc-low-reasoner"
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }))
      await new Promise((r) => setTimeout(r, 30))
    })
    const piAfterModel = await piBridge!.orchestrator.readState()
    expect(piAfterModel.session.modelSelection.modelId).toBe(
      "hospital-vpc-low-reasoner",
    )
    expect(piAfterModel.session.modelSelection.submittedThinkingLevel).toBe(
      "low",
    )

    const compactBtn = container.querySelector(
      '[data-testid="studio-shared-compact-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      compactBtn.click()
      await new Promise((r) => setTimeout(r, 30))
    })
    expect((await piBridge!.orchestrator.readState()).session.compactionCount).toBe(
      1,
    )

    const stopBtn = container.querySelector(
      '[data-testid="studio-shared-status-stop-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      stopBtn.click()
      await new Promise((r) => setTimeout(r, 30))
    })
    expect((await piBridge!.orchestrator.readState()).session.status).toBe(
      "stopped",
    )

    // 4. Switch to Study B whose runtimeFactory rejects -> Study A's panel MUST NOT remain mounted!
    failStudyB = true
    await act(async () => {
      root.render(
        <StudioAssistantHostPanel
          workspaceId="ws-pi-test"
          projectId="proj-pi-b"
          studyName="Study B"
          volumeRefLabel="vol-b@1"
          segmentationRefLabel={null}
          approvedHeadLabel={null}
          activeSliceIndex={0}
          runtimeFactory={runtimeFactory}
          onDisableAssistant={() => {}}
        />,
      )
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(
      container.querySelector('[data-testid="studio-assistant-host-panel"]'),
    ).toBeNull()
    const loadingFallback = container.querySelector(
      '[data-testid="studio-assistant-host-loading"]',
    )
    expect(loadingFallback).not.toBeNull()
    expect(loadingFallback?.textContent).toContain("Study B init rejected")
  })

  it("P1, P2 & P3 regressions: serializes concurrent delivery execution, propagates rotated epochs to live UI, and exits uniformly on mid-run stop", async () => {
    const core = createStatefulCoreMock()
    let liveEpoch = "epoch-1"
    const liveUi = createMutableLiveUiAdapter({
      connected: true,
      sessionId: "view-p-1",
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      authorizationEpoch: liveEpoch,
      sliceIndex: 22,
    })

    const orch = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: liveEpoch,
      taskIntent: "edit",
      liveUiSessionId: "view-p-1",
      allowLiveUiActions: true,
      liveUiAdapter: liveUi.adapter,
      onEpochChanged: (nextEpoch) => {
        liveEpoch = nextEpoch
        liveUi.state.authorizationEpoch = nextEpoch
      },
    })

    // P1: Concurrent executeSpatialCommentTask with same deliveryId serializes cleanly with ZERO duplicate writes!
    const concurrentInput = {
      commentId: "cmt-p1",
      deliveryId: "del-p1-race",
      commentGrantId: "grant-p1",
      intent: "edit" as const,
      targetSegmentId: "seg-2-tumor",
      patchInstruction: {
        segmentId: "seg-2-tumor",
        bboxIjk: [15, 18, 15, 18, 14, 15] as [
          number,
          number,
          number,
          number,
          number,
          number,
        ],
        patchEncoding: "bitmap-xor" as const,
        payloadBase64: "AQ==",
      },
    }
    const [r1, r2] = await Promise.all([
      orch.executeSpatialCommentTask(concurrentInput),
      orch.executeSpatialCommentTask(concurrentInput),
    ])
    expect([r1.status, r2.status].sort()).toEqual(["completed", "deduplicated"])
    expect(core.counts.draftCreateCalls).toBe(1)
    expect(core.counts.applyPatchCalls).toBe(1)
    expect(core.counts.submitReviewCalls).toBe(1)
    expect(core.counts.replyCalls).toBe(1)

    // P2: Rebinding epoch propagates to live UI adapter so live UI calls keep working on rotated epoch!
    await orch.expireAuthorization("rotate_for_p2")
    await orch.rebindAuthorization({
      grantToken: "fresh-p2-token-epoch-2",
      authorizationEpoch: "epoch-2",
      actorId: orch.principalId,
      liveUiSessionId: "view-p-1",
    })
    expect(liveEpoch).toBe("epoch-2")
    const viewAfterRebind = (await orch.invokeLiveUiTool("ui.getViewState")) as {
      sliceIndex: number
    }
    expect(viewAfterRebind.sliceIndex).toBe(22)

    // P3: Triggering stop() mid-run right after draft.create exits uniformly with status="stopped"
    const stopOrch = await StudioPiAgentOrchestrator.create({
      client: core.client,
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      studyName: "CRLM-CT-1005",
      pinnedVolumeRef: { id: "vol-1", revision: 1 },
      pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
      authorizationEpoch: "epoch-2",
      taskIntent: "edit",
    })
    const origDraftCreate = core.projectClient.drafts.create
    let stopPromise: Promise<void> | null = null
    core.projectClient.drafts.create = async (opts) => {
      const res = await origDraftCreate(opts)
      // Simulate operator clicking Stop asynchronously while draft.create tool is in-flight
      stopPromise = stopOrch.stop("mid_run_stop_p3")
      return res
    }
    const stoppedOut = await stopOrch.executeSpatialCommentTask({
      commentId: "cmt-p3",
      deliveryId: "del-p3-stop",
      commentGrantId: "grant-p3",
      intent: "edit",
      targetSegmentId: "seg-2-tumor",
      patchInstruction: {
        segmentId: "seg-2-tumor",
        bboxIjk: [15, 18, 15, 18, 14, 15],
        patchEncoding: "bitmap-xor",
        payloadBase64: "AQ==",
      },
    })
    core.projectClient.drafts.create = origDraftCreate
    await stopPromise
    expect(stoppedOut.status).toBe("stopped")
    expect((await stopOrch.readState()).session.status).toBe("stopped")
    // applyPatch was NEVER executed after mid-run stop!
    expect(core.counts.applyPatchCalls).toBe(1)
  })

  it("A1 fail-closed delivery claim gate: covers Scenarios 1-5 (409 conflict, claimed by other, already replied, transient 503 outage + recovery, cancelled/revoked) and listRecoverableDeliveries()", async () => {
    const makeOrch = async (core: ReturnType<typeof createStatefulCoreMock>) =>
      StudioPiAgentOrchestrator.create({
        client: core.client,
        workspaceId: "ws-pi-test",
        projectId: "proj-pi-a",
        studyName: "CRLM-CT-1005",
        pinnedVolumeRef: { id: "vol-1", revision: 1 },
        pinnedSegmentationRef: { id: "seg-tumor", revision: 1 },
        authorizationEpoch: "epoch-1",
        taskIntent: "ask",
      })

    const makeMockDelivery = (overrides: Record<string, unknown> = {}) => ({
      schemaVersion: 1,
      deliveryId: "del-a1-1",
      grantId: "grant-a1-1",
      commentId: "cmt-a1-1",
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      intent: "ask" as const,
      grantStatus: "active" as const,
      deliveryStatus: "pending" as const,
      targetSessionId: null as string | null,
      claimedBySessionId: null as string | null,
      claimedByActorId: null as string | null,
      claimedAt: null as string | null,
      claimOperationId: null as string | null,
      repliedAt: null as string | null,
      replyId: null as string | null,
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
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
      ...overrides,
    })

    // --- Scenario 1: Pending -> 409 claim conflicts (DELIVERY_ALREADY_CLAIMED, DELIVERY_SESSION_MISMATCH, IDEMPOTENCY_CONFLICT) -> 0 runs.create ---
    {
      const core = createStatefulCoreMock()
      const orch = await makeOrch(core)
      const comments = core.projectClient.comments as Record<string, unknown>

      let inspectCalls = 0
      comments.inspectDelivery = async (deliveryId: string) => {
        core.counts.inspectDeliveryCalls += 1
        inspectCalls += 1
        // First inspect sees pending; post-409 re-inspect sees claimed by sess-winner
        const delivery =
          inspectCalls === 1
            ? makeMockDelivery({ deliveryId, deliveryStatus: "pending" })
            : makeMockDelivery({
                deliveryId,
                deliveryStatus: "claimed",
                claimedBySessionId: "sess-winner",
                targetSessionId: "sess-winner",
              })
        return { delivery, grant: { status: delivery.grantStatus } }
      }
      comments.claimDelivery = async () => {
        core.counts.claimDeliveryCalls += 1
        const err = new Error("Already claimed") as Error & {
          httpStatus: number
          code: string
          details: Record<string, unknown>
        }
        err.httpStatus = 409
        err.code = "REVISION_CONFLICT"
        err.details = {
          reason: "DELIVERY_ALREADY_CLAIMED",
          claimedBySessionId: "sess-winner",
        }
        throw err
      }

      const outClaimed = await orch.executeSpatialCommentTask({
        commentId: "cmt-a1-1",
        deliveryId: "del-s1-claimed",
        intent: "ask",
        observeSliceIndices: [12, 13],
      })
      expect(outClaimed.status).toBe("claimed_by_other_session")
      expect(outClaimed.claimedBySessionId).toBe("sess-winner")
      expect(outClaimed.observedSlices).toEqual([])
      expect(inspectCalls).toBe(2)
      expect(core.counts.claimDeliveryCalls).toBe(1)
      expect(core.counts.runsCreateCalls).toBe(0)
      expect(core.counts.replyCalls).toBe(0)

      // 409 DELIVERY_SESSION_MISMATCH -> reassigned_to_other_session, 0 runs.create
      inspectCalls = 0
      comments.inspectDelivery = async (deliveryId: string) => {
        core.counts.inspectDeliveryCalls += 1
        inspectCalls += 1
        const delivery =
          inspectCalls === 1
            ? makeMockDelivery({
                deliveryId,
                deliveryStatus: "pending",
                targetSessionId: orch.sessionId,
              })
            : makeMockDelivery({
                deliveryId,
                deliveryStatus: "pending",
                targetSessionId: "sess-reassigned",
              })
        return { delivery, grant: { status: "active" } }
      }
      comments.claimDelivery = async () => {
        core.counts.claimDeliveryCalls += 1
        const err = new Error("Session mismatch") as Error & {
          httpStatus: number
          code: string
          details: Record<string, unknown>
        }
        err.httpStatus = 409
        err.code = "REVISION_CONFLICT"
        err.details = {
          reason: "DELIVERY_SESSION_MISMATCH",
          expectedSessionId: "sess-reassigned",
        }
        throw err
      }
      const outMismatch = await orch.executeSpatialCommentTask({
        commentId: "cmt-a1-1",
        deliveryId: "del-s1-mismatch",
        intent: "ask",
        observeSliceIndices: [12, 13],
      })
      expect(outMismatch.status).toBe("reassigned_to_other_session")
      expect(outMismatch.targetSessionId).toBe("sess-reassigned")
      expect(outMismatch.observedSlices).toEqual([])
      expect(inspectCalls).toBe(2)
      expect(core.counts.runsCreateCalls).toBe(0)

      // 409 IDEMPOTENCY_CONFLICT -> fail closed throwing DELIVERY_CLAIM_CONFLICT, 0 runs.create
      comments.inspectDelivery = async (deliveryId: string) => ({
        delivery: makeMockDelivery({ deliveryId, deliveryStatus: "pending" }),
        grant: { status: "active" },
      })
      comments.claimDelivery = async () => {
        core.counts.claimDeliveryCalls += 1
        const err = new Error("Idempotency mismatch") as Error & {
          httpStatus: number
          code: string
        }
        err.httpStatus = 409
        err.code = "IDEMPOTENCY_CONFLICT"
        throw err
      }
      await expect(
        orch.executeSpatialCommentTask({
          commentId: "cmt-a1-1",
          deliveryId: "del-s1-idem",
          intent: "ask",
        }),
      ).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_CONFLICT",
        retryable: false,
      })
      expect(core.counts.runsCreateCalls).toBe(0)

      // Malformed 200 claim returning mismatched claimedBySessionId -> fail closed with DELIVERY_CLAIM_CONFLICT
      comments.claimDelivery = async (opts: { deliveryId: string }) => {
        core.counts.claimDeliveryCalls += 1
        return {
          delivery: makeMockDelivery({
            deliveryId: opts.deliveryId,
            deliveryStatus: "claimed",
            claimedBySessionId: "sess-wrong-owner",
          }),
          receipt: { operationId: "op-malformed" },
          replayed: false,
        }
      }
      await expect(
        orch.executeSpatialCommentTask({
          commentId: "cmt-a1-1",
          deliveryId: "del-s1-malformed-200",
          intent: "ask",
        }),
      ).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_CONFLICT",
        retryable: false,
      })
      expect(core.counts.runsCreateCalls).toBe(0)
    }

    // --- Scenario 2: Claimed by another session (sess-other) & Pending reassigned to sess-other -> 0 claimDelivery, 0 runs.create ---
    {
      const core = createStatefulCoreMock()
      const orch = await makeOrch(core)
      const comments = core.projectClient.comments as Record<string, unknown>

      comments.inspectDelivery = async (deliveryId: string) => {
        core.counts.inspectDeliveryCalls += 1
        return {
          delivery: makeMockDelivery({
            deliveryId,
            deliveryStatus: "claimed",
            claimedBySessionId: "sess-other",
            targetSessionId: "sess-other",
          }),
          grant: { status: "active" },
        }
      }

      const outOtherClaimed = await orch.executeSpatialCommentTask({
        commentId: "cmt-a1-2",
        deliveryId: "del-s2-claimed-other",
        intent: "ask",
      })
      expect(outOtherClaimed.status).toBe("claimed_by_other_session")
      expect(outOtherClaimed.claimedBySessionId).toBe("sess-other")
      expect(core.counts.claimDeliveryCalls).toBe(0)
      expect(core.counts.runsCreateCalls).toBe(0)

      comments.inspectDelivery = async (deliveryId: string) => {
        core.counts.inspectDeliveryCalls += 1
        return {
          delivery: makeMockDelivery({
            deliveryId,
            deliveryStatus: "pending",
            targetSessionId: "sess-other",
          }),
          grant: { status: "active" },
        }
      }
      const outOtherTarget = await orch.executeSpatialCommentTask({
        commentId: "cmt-a1-2",
        deliveryId: "del-s2-target-other",
        intent: "ask",
      })
      expect(outOtherTarget.status).toBe("reassigned_to_other_session")
      expect(outOtherTarget.targetSessionId).toBe("sess-other")
      expect(core.counts.claimDeliveryCalls).toBe(0)
      expect(core.counts.runsCreateCalls).toBe(0)
    }

    // --- Scenario 3: Already replied -> 0 claimDelivery, 0 runs.create, status="already_replied" + persists summary ---
    {
      const core = createStatefulCoreMock()
      const orch = await makeOrch(core)
      const comments = core.projectClient.comments as Record<string, unknown>

      comments.inspectDelivery = async (deliveryId: string) => {
        core.counts.inspectDeliveryCalls += 1
        return {
          delivery: makeMockDelivery({
            deliveryId,
            deliveryStatus: "replied",
            claimedBySessionId: "sess-earlier",
            replyId: "reply-existing-42",
            repliedAt: "2026-12-24T00:05:00.000Z",
          }),
          grant: { status: "active" },
        }
      }

      const outReplied = await orch.executeSpatialCommentTask({
        commentId: "cmt-a1-3",
        deliveryId: "del-s3-replied",
        intent: "ask",
      })
      expect(outReplied.status).toBe("already_replied")
      expect(outReplied.existingReplyId).toBe("reply-existing-42")
      expect(outReplied.replyId).toBe("reply-existing-42")
      expect(core.counts.claimDeliveryCalls).toBe(0)
      expect(core.counts.runsCreateCalls).toBe(0)
      expect(orch.storage.getHandledDelivery("del-s3-replied")?.replyId).toBe(
        "reply-existing-42",
      )

      // Duplicate wake now short-circuits locally at Step 0
      const outDup = await orch.executeSpatialCommentTask({
        commentId: "cmt-a1-3",
        deliveryId: "del-s3-replied",
        intent: "ask",
      })
      expect(outDup.status).toBe("deduplicated")
      expect(core.counts.inspectDeliveryCalls).toBe(1)
      expect(core.counts.claimDeliveryCalls).toBe(0)
      expect(core.counts.runsCreateCalls).toBe(0)
    }

    // --- Scenario 4: Transient 503 outage on inspectDelivery, claimDelivery, and runs.list -> 0 runs.create, retryable; clears -> succeeds once ---
    {
      const core = createStatefulCoreMock()
      const orch = await makeOrch(core)
      const comments = core.projectClient.comments as Record<string, unknown>
      const origClaim = core.projectClient.comments.claimDelivery
      const origRunsList = core.projectClient.runs.list

      let failStage: "inspect" | "claim" | "runs.list" | "none" = "inspect"
      let claimedBy: string | null = null
      let capturedClaimKey: string | null = null

      const make503 = (stage: string) => {
        const err = new Error(`503 outage at ${stage}`) as Error & {
          httpStatus: number
          code: string
          retryable: boolean
        }
        err.httpStatus = 503
        err.code = "SERVICE_UNAVAILABLE"
        err.retryable = true
        return err
      }

      comments.inspectDelivery = async (deliveryId: string) => {
        core.counts.inspectDeliveryCalls += 1
        if (failStage === "inspect") throw make503("inspectDelivery")
        return {
          delivery: makeMockDelivery({
            deliveryId,
            deliveryStatus: claimedBy ? "claimed" : "pending",
            claimedBySessionId: claimedBy,
            targetSessionId: claimedBy ?? orch.sessionId,
          }),
          grant: { status: "active" },
        }
      }
      core.projectClient.comments.claimDelivery = async (opts) => {
        capturedClaimKey = opts.idempotencyKey
        if (failStage === "claim") {
          core.counts.claimDeliveryCalls += 1
          throw make503("claimDelivery")
        }
        const res = await origClaim(opts)
        claimedBy = opts.sessionId
        return res
      }
      core.projectClient.runs.list = async (opts) => {
        if (failStage === "runs.list") {
          core.counts.runsListCalls += 1
          throw make503("runs.list")
        }
        return origRunsList(opts)
      }

      const task = {
        commentId: "cmt-a1-4",
        deliveryId: "del-s4-503",
        intent: "ask" as const,
      }

      // 4a. 503 on inspectDelivery
      await expect(orch.executeSpatialCommentTask(task)).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })
      expect(core.counts.claimDeliveryCalls).toBe(0)
      expect(core.counts.runsCreateCalls).toBe(0)

      // 4b. 503 on claimDelivery
      failStage = "claim"
      await expect(orch.executeSpatialCommentTask(task)).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })
      expect(capturedClaimKey).toBe(`pi-claim-${task.deliveryId}-${orch.sessionId}`)
      expect(core.counts.runsCreateCalls).toBe(0)

      // 4c. 503 on runs.list
      failStage = "runs.list"
      await expect(orch.executeSpatialCommentTask(task)).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })
      expect(core.counts.runsCreateCalls).toBe(0)

      // 4d. Outage clears -> succeeds strictly once
      failStage = "none"
      const recovered = await orch.executeSpatialCommentTask(task)
      expect(recovered.status).toBe("completed")
      expect(core.counts.runsCreateCalls).toBe(1)
      expect(core.counts.replyCalls).toBe(1)

      // 4e. Non-transient 403/404 on inspectDelivery MUST rethrow fail-closed (never swallowed!)
      comments.inspectDelivery = async () => {
        const err = new Error("Forbidden") as Error & {
          httpStatus: number
          code: string
        }
        err.httpStatus = 403
        err.code = "PERMISSION_DENIED"
        throw err
      }
      await expect(
        orch.executeSpatialCommentTask({
          commentId: "cmt-a1-4-forbid",
          deliveryId: "del-s4-403",
          intent: "ask",
        }),
      ).rejects.toMatchObject({ httpStatus: 403, code: "PERMISSION_DENIED" })
      expect(core.counts.runsCreateCalls).toBe(1)

      // 4f. Non-HTTP fetch/transport failures & SERVICE_UNREACHABLE -> retryable DELIVERY_CLAIM_UNAVAILABLE
      comments.inspectDelivery = async () => {
        throw new TypeError("fetch failed")
      }
      await expect(
        orch.executeSpatialCommentTask({
          commentId: "cmt-a1-4-fetch",
          deliveryId: "del-s4-fetch",
          intent: "ask",
        }),
      ).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })

      comments.inspectDelivery = async () => {
        const err = new TypeError("fetch failed") as Error & { cause?: unknown }
        err.cause = Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
        })
        throw err
      }
      await expect(
        orch.executeSpatialCommentTask({
          commentId: "cmt-a1-4-cause",
          deliveryId: "del-s4-cause",
          intent: "ask",
        }),
      ).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })

      comments.inspectDelivery = async () => {
        throw Object.assign(new Error("Core unreachable"), {
          code: "SERVICE_UNREACHABLE",
        })
      }
      await expect(
        orch.executeSpatialCommentTask({
          commentId: "cmt-a1-4-unreachable",
          deliveryId: "del-s4-unreachable",
          intent: "ask",
        }),
      ).rejects.toMatchObject({
        code: "DELIVERY_CLAIM_UNAVAILABLE",
        retryable: true,
      })

      // 4g. Programming TypeError & non-transient domain errors (even with "network" in message) MUST NOT be wrapped as retryable!
      comments.inspectDelivery = async () => {
        throw new TypeError("Cannot read properties of undefined (reading 'delivery')")
      }
      await expect(
        orch.executeSpatialCommentTask({
          commentId: "cmt-a1-4-prog-bug",
          deliveryId: "del-s4-prog-bug",
          intent: "ask",
        }),
      ).rejects.toThrow(TypeError)

      comments.inspectDelivery = async () => {
        throw Object.assign(new Error("network policy denied for principal"), {
          code: "PERMISSION_DENIED",
        })
      }
      await expect(
        orch.executeSpatialCommentTask({
          commentId: "cmt-a1-4-domain-msg",
          deliveryId: "del-s4-domain-msg",
          intent: "ask",
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(core.counts.runsCreateCalls).toBe(1)
    }

    // --- Scenario 5: Cancelled / revoked delivery -> 0 claimDelivery, 0 runs.create, status="delivery_cancelled" ---
    {
      const core = createStatefulCoreMock()
      const orch = await makeOrch(core)
      const comments = core.projectClient.comments as Record<string, unknown>

      comments.inspectDelivery = async (deliveryId: string) => ({
        delivery: makeMockDelivery({
          deliveryId,
          deliveryStatus: "cancelled",
          grantStatus: "revoked",
        }),
        grant: { status: "revoked" },
      })
      const outCancelled = await orch.executeSpatialCommentTask({
        commentId: "cmt-a1-5",
        deliveryId: "del-s5-cancelled",
        intent: "ask",
      })
      expect(outCancelled.status).toBe("delivery_cancelled")
      expect(core.counts.claimDeliveryCalls).toBe(0)
      expect(core.counts.runsCreateCalls).toBe(0)

      // Revoked grant even if deliveryStatus still reported pending
      comments.inspectDelivery = async (deliveryId: string) => ({
        delivery: makeMockDelivery({
          deliveryId,
          deliveryStatus: "pending",
          grantStatus: "revoked",
        }),
        grant: { status: "revoked" },
      })
      const outRevoked = await orch.executeSpatialCommentTask({
        commentId: "cmt-a1-5",
        deliveryId: "del-s5-revoked",
        intent: "ask",
      })
      expect(outRevoked.status).toBe("delivery_cancelled")
      expect(core.counts.claimDeliveryCalls).toBe(0)
      expect(core.counts.runsCreateCalls).toBe(0)
    }

    // --- Reconnect recovery helper: listRecoverableDeliveries() merges pending + claimed & deduplicates ---
    {
      const core = createStatefulCoreMock()
      const orch = await makeOrch(core)
      const comments = core.projectClient.comments as Record<string, unknown>
      const queriedFilters: Array<Record<string, unknown>> = []

      comments.listDeliveries = async (opts: Record<string, unknown>) => {
        queriedFilters.push(opts)
        if (opts.deliveryStatus === "pending") {
          return {
            items: [
              {
                delivery: makeMockDelivery({
                  deliveryId: "del-rec-pending",
                  deliveryStatus: "pending",
                  targetSessionId: orch.sessionId,
                }),
                grant: { status: "active" },
              },
              {
                delivery: makeMockDelivery({
                  deliveryId: "del-rec-transitioned",
                  deliveryStatus: "pending",
                  targetSessionId: orch.sessionId,
                }),
                grant: { status: "active" },
              },
              {
                delivery: makeMockDelivery({
                  deliveryId: "del-rec-revoked",
                  deliveryStatus: "pending",
                  grantStatus: "revoked",
                  targetSessionId: orch.sessionId,
                }),
                grant: { status: "revoked" },
              },
            ],
          }
        }
        return {
          items: [
            {
              delivery: makeMockDelivery({
                deliveryId: "del-rec-claimed",
                deliveryStatus: "claimed",
                claimedBySessionId: orch.sessionId,
                targetSessionId: orch.sessionId,
              }),
              grant: { status: "active" },
            },
            {
              delivery: makeMockDelivery({
                deliveryId: "del-rec-transitioned",
                deliveryStatus: "claimed",
                claimedBySessionId: orch.sessionId,
                targetSessionId: orch.sessionId,
              }),
              grant: { status: "active" },
            },
          ],
        }
      }

      const recoverable = await orch.listRecoverableDeliveries()
      expect(queriedFilters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            targetSessionId: orch.sessionId,
            deliveryStatus: "pending",
          }),
          expect.objectContaining({
            claimedBySessionId: orch.sessionId,
            deliveryStatus: "claimed",
          }),
        ]),
      )
      const ids = recoverable.map((item) => item.delivery.deliveryId).sort()
      expect(ids).toEqual([
        "del-rec-claimed",
        "del-rec-pending",
        "del-rec-transitioned",
      ])
      const transitioned = recoverable.find(
        (item) => item.delivery.deliveryId === "del-rec-transitioned",
      )
      expect(transitioned?.delivery.deliveryStatus).toBe("claimed")
      expect(
        recoverable.some((item) => item.delivery.deliveryId === "del-rec-revoked"),
      ).toBe(false)

      // Caller AbortSignal abort rethrows original AbortError untouched (NOT DELIVERY_CLAIM_UNAVAILABLE)
      const ac = new AbortController()
      const abortErr = Object.assign(new Error("The operation was aborted"), {
        name: "AbortError",
      })
      comments.listDeliveries = async () => {
        ac.abort()
        throw abortErr
      }
      await expect(
        orch.listRecoverableDeliveries({ signal: ac.signal }),
      ).rejects.toBe(abortErr)
    }
  })

  it("A1 UI: StudioAssistantHostPanel renders truthful non-executing status copy and omits empty run=/观察层=", async () => {
    const core = createStatefulCoreMock()
    const comments = core.projectClient.comments as Record<string, unknown>
    comments.inspectDelivery = async (deliveryId: string) => ({
      delivery: {
        schemaVersion: 1,
        deliveryId,
        grantId: "grant-ui-1",
        commentId: "cmt-ui-1",
        workspaceId: "ws-pi-test",
        projectId: "proj-pi-a",
        intent: "ask",
        grantStatus: "active",
        deliveryStatus: "claimed",
        targetSessionId: "sess-remote-owner",
        claimedBySessionId: "sess-remote-owner",
        claimedByActorId: "agent-other",
        claimedAt: "2026-12-24T00:00:00.000Z",
        claimOperationId: "op-claim-other",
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
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
      grant: { status: "active" },
    })

    const liveUi = createMutableLiveUiAdapter({
      connected: true,
      sessionId: "view-ui-a1-1",
      workspaceId: "ws-pi-test",
      projectId: "proj-pi-a",
      authorizationEpoch: "studio-pi-epoch-1",
      sliceIndex: 14,
    })

    await act(async () => {
      root.render(
        <StudioAssistantHostPanel
          workspaceId="ws-pi-test"
          projectId="proj-pi-a"
          studyName="CRLM-CT-1005"
          volumeRefLabel="vol-1@1"
          segmentationRefLabel="seg-tumor@1"
          approvedHeadLabel={null}
          activeSliceIndex={14}
          client={core.client}
          volumeRef={{ id: "vol-1", revision: 1 }}
          segmentationRef={{ id: "seg-tumor", revision: 1 }}
          viewSessionId="view-ui-a1-1"
          liveUiAdapter={liveUi.adapter}
          onDisableAssistant={() => {}}
        />,
      )
      await new Promise((r) => setTimeout(r, 40))
    })

    const piBridge = (
      window as unknown as {
        __MS_STUDIO_PI_BRIDGE__?: {
          executeCommentTask: (input: {
            commentId: string
            deliveryId: string
            intent: "ask" | "edit"
            observeSliceIndices?: readonly number[]
          }) => Promise<{ status: string }>
        }
      }
    ).__MS_STUDIO_PI_BRIDGE__
    expect(piBridge).toBeDefined()

    await act(async () => {
      const out = await piBridge!.executeCommentTask({
        commentId: "cmt-ui-1",
        deliveryId: "del-ui-other",
        intent: "ask",
        observeSliceIndices: [12, 13, 14],
      })
      expect(out.status).toBe("claimed_by_other_session")
    })

    const noteEl = container.querySelector('[data-testid="studio-pi-status-note"]')
    const outcomeEl = container.querySelector(
      '[data-testid="studio-pi-last-outcome"]',
    )
    expect(noteEl?.textContent).toContain("sess-remote-owner")
    expect(noteEl?.textContent).toContain("未执行")
    expect(outcomeEl?.getAttribute("data-outcome-status")).toBe(
      "claimed_by_other_session",
    )
    expect(outcomeEl?.textContent).toContain("状态=claimed_by_other_session")
    expect(outcomeEl?.textContent).toContain("认领会话=sess-remote-owner")
    expect(outcomeEl?.textContent).not.toContain("run=")
    expect(outcomeEl?.textContent).not.toContain("观察层=")
  })
})
