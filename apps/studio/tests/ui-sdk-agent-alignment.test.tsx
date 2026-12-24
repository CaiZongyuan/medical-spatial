// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { Dialog, DialogContent, DialogTitle } from "@ui-sdk/react/dialog"
import type { AgentSessionEvent, EgressAuthorizationPolicy } from "@medical-spatial/agent-sdk"
import type { ViewCollaborationController } from "@medical-spatial/imaging"
import { createClient } from "@medical-spatial/sdk"
import { Button } from "../src/components/ui/button"
import { Input } from "../src/components/ui/input"
import { AgentPresencePanel } from "../src/components/AgentPresencePanel"
import { CollapsedAgentStatusBar } from "../src/components/CollapsedAgentStatusBar"
import { ConnectionDialog } from "../src/components/ConnectionDialog"
import { ReviewDiffBanner } from "../src/components/ReviewDiffBanner"
import { ReviewQueuePanel } from "../src/components/ReviewQueuePanel"
import { StudioClinMeshAgentSidebar } from "../src/components/StudioClinMeshAgentSidebar"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView"
import { UnsavedLeaveDialog } from "../src/components/UnsavedLeaveDialog"
import { ViewCollaborationPanel } from "../src/components/ViewCollaborationPanel"
import { StudioAgentPresenceOverlay } from "../src/components/agent/StudioAgentPresenceOverlay"
import { StudioSettingsView } from "../src/components/settings/StudioSettingsView"
import { ThemeProvider } from "../src/components/theme-provider"
import {
  clickDiscoveredUiControl,
  discoverInteractiveUiControls,
  type StudioAgentBridgeController,
  type StudioPlatformViewContext,
} from "../src/lib/studio-agent-orchestration"
import {
  DEFAULT_STUDIO_SETTINGS,
  writeStudioSettings,
} from "../src/lib/studio-settings-store"
import type { AgentPresenceState } from "../src/lib/agent-presence-store"
import type { StudioCommentReviewState } from "../src/lib/studio-comment-review-controller"
import type { StudioStudyItem } from "../src/lib/studio-types"
import {
  StudioLiveUiBridge,
  StudioUiBridgeError,
  createStudioUiSdkAgent,
  type StudioLiveUiSessionAdapter,
  type StudioTaskAuthorizationScope,
  type StudioUiSdkAgentController,
} from "../src/ui-bridge"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

function installUiSdkDomStubs(): void {
  HTMLElement.prototype.showPopover = function () {
    this.setAttribute("data-popover-open", "true")
  }
  HTMLElement.prototype.hidePopover = function () {
    this.removeAttribute("data-popover-open")
  }
  Element.prototype.getAnimations = () => []
  Element.prototype.scrollIntoView = function () {}
  Element.prototype.checkVisibility = () => true
  Element.prototype.getClientRects = () => [] as unknown as DOMRectList
  document.elementFromPoint = () => null
  document.elementsFromPoint = () => []
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

function makeReviewQueueState(): StudioCommentReviewState {
  return {
    workspaceId: "ws-a3",
    projectId: "proj-a3",
    loading: false,
    submitting: false,
    busyActionKey: null,
    error: null,
    reviewActionDiagnostic: null,
    feedbackMessage: null,
    comments: [],
    reviews: [
      {
        review: {
          schemaVersion: 1,
          reviewId: "rev-human-only-1",
          workspaceId: "ws-a3",
          projectId: "proj-a3",
          artifactId: "seg-liver",
          comparisonBaseline: { id: "seg-liver", revision: 1 },
          baseApproved: { id: "seg-liver", revision: 1 },
          candidate: { id: "seg-liver", revision: 2 },
          status: "pending",
          submittedBy: "agent-1",
          submittedAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
          summary: {
            totalSegmentCount: 1,
            changedSegmentCount: 1,
            totalAddedVoxels: 40,
            totalRemovedVoxels: 5,
            netVolumeDeltaMl: 0.035,
            changedSlices: [12],
          },
          validation: {
            validationId: "val-1",
            passed: true,
            checks: [],
          },
          decidedBy: null,
          decidedAt: null,
          decisionReason: null,
        } as never,
        currentApprovedHead: { id: "seg-liver", revision: 1 },
        isBaselineStale: false,
        firstChangedSlice: 12,
        changedSlices: [12],
        totalRetainedVoxels: 500,
        targetSegments: [{ segmentId: "seg-1", segmentNumber: 1, label: "Liver" } as never],
        allSegments: [],
        validationSummary: {
          passed: true,
          passedCheckCount: 4,
          totalCheckCount: 4,
          missingPillars: [],
          failedPillars: [],
          outOfRoiVoxelCount: 0,
          pillars: {
            changeScope: "passed",
            spatialMapping: "passed",
            integrity: "passed",
            boundaryCheck: "passed",
          },
        },
        citationChain: {
          commentId: "cmt-1",
          deliveryId: "deliv-1",
          runId: "run-1",
          candidateRef: { id: "seg-liver", revision: 2 },
          reviewId: "rev-human-only-1",
        },
        liveRecompareDiff: null,
      },
    ],
    selectedCommentId: null,
    relocatedAnchor: null,
    activeReviewDiff: null,
    unreadReplyCount: 0,
    pendingReviewCount: 1,
    lastSyncedAt: "2026-12-24T00:00:00.000Z",
  }
}

function makePresenceStateWithPendingAuth(): AgentPresenceState {
  return {
    runId: "run-a3-1",
    runStatus: "running",
    rawPhase: "approval",
    displayPhase: "approval",
    phaseLabel: "等待确认",
    currentStepLabel: "等待人工批准受控计算",
    connectionState: "connected",
    mutatingActionsDisabled: false,
    stopLifecycle: "idle",
    reducedMotion: false,
    shouldAnimate: false,
    animationsPausedForHumanWait: true,
    edgeHighlightPhase: "none",
    elapsedMs: 1200,
    showElapsedDuration: false,
    showSlowStepPrompt: false,
    lastSequence: 4,
    deduplicatedEventCount: 0,
    coalescedMessageCount: 0,
    resyncCount: 0,
    terminalReason: null,
    cancelledJobIds: [],
    pendingApprovals: [
      {
        kind: "compute_authorization",
        id: "auth-exec-1",
        authorizationId: "auth-exec-1",
        purpose: "计算肝脏体积",
        requestedBy: "agent-1",
        expectedOutputKind: "measurement",
        inputRevisions: [{ id: "seg-liver", revision: 1 }],
        codeSha256: "a".repeat(64),
        card: { bindingDigestSha256: "b".repeat(64) } as never,
      },
      {
        kind: "medical_review",
        id: "rev-card-1",
        reviewId: "rev-card-1",
        baselineRef: { id: "seg-liver", revision: 1 },
        baseApprovedRef: { id: "seg-liver", revision: 1 },
        candidateRef: { id: "seg-liver", revision: 2 },
        submittedBy: "agent-1",
        addedVoxels: 20,
        removedVoxels: 2,
        netVolumeDeltaMl: 0.018,
        evidenceSummary: "4/4 校验通过",
        isBaselineStale: false,
        contentHash: "c".repeat(64),
        validationId: "val-1",
      },
    ],
    pendingComputeApprovalCount: 1,
    pendingMedicalReviewCount: 1,
    recentSteps: [],
    allSteps: [],
    totalStepCount: 0,
    thumbnails: [],
    savedOutputs: [],
    unsavedItems: [],
    perceive: null,
    navigate: null,
    draft: null,
    compute: null,
    verify: null,
    revert: null,
    lastError: null,
    statusAnnouncement: "等待人工确认",
    statusAnnouncementSeq: 1,
  }
}

describe("A3 Slice 1: @ui-sdk/react/agent createAgent({ allow }), Dual Protection & Safe DOM Fallback", () => {
  let container: HTMLDivElement
  let root: Root
  let uiAgent: StudioUiSdkAgentController

  beforeAll(() => {
    installUiSdkDomStubs()
    uiAgent = createStudioUiSdkAgent({ maxHumanDeltas: 4 })
  })

  beforeEach(() => {
    uiAgent.setConfirmationHandler(null)
    uiAgent.clearHumanDeltas()
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    uiAgent.setConfirmationHandler(null)
    uiAgent.clearHumanDeltas()
  })

  it("discovers named controls via snapshot/query, hides data-agent-hidden human adjudication controls, and enforces fail-closed data-agent-confirm", async () => {
    const onApproveReview = vi.fn()
    const onRejectReview = vi.fn()
    const onDecideComputeAuth = vi.fn()
    const onDiscardAndLeave = vi.fn()
    const onRefresh = vi.fn()

    await act(async () => {
      root.render(
        <main>
          <ReviewQueuePanel
            state={makeReviewQueueState()}
            onRefresh={onRefresh}
            onOpenReviewDiff={() => {}}
            onApproveReview={onApproveReview}
            onRejectReview={onRejectReview}
            onRecompareReview={() => {}}
          />
          <AgentPresencePanel
            state={makePresenceStateWithPendingAuth()}
            onCollapsePanel={() => {}}
            onStopRun={() => {}}
            onToggleReducedMotion={() => {}}
            onDecideComputeAuth={onDecideComputeAuth}
            onApproveMedicalReview={() => {}}
            onRejectMedicalReview={() => {}}
          />
          <UnsavedLeaveDialog
            open
            unconfirmedCount={2}
            commitLifecycle="conflict"
            destinationLabel="研究目录"
            onStay={() => {}}
            onDiscardAndLeave={onDiscardAndLeave}
          />
        </main>,
      )
    })

    const activeComponents = uiAgent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more")

    for (const entry of activeComponents) {
      expect(
        entry.label,
        `${entry.component} ${entry.ref} must have an accessible name`,
      ).toBeTruthy()
    }

    const labels = activeComponents.map((entry) => entry.label ?? "")

    // Safe read-only control IS visible and callable
    expect(labels).toContain("刷新队列")
    expect(labels).toContain("放弃未确认编辑并离开")

    // Human-only clinical adjudication & exec.decideAuthorization MUST be completely hidden
    expect(labels.some((l) => l.includes("批准修订"))).toBe(false)
    expect(labels.some((l) => l.includes("拒绝修订"))).toBe(false)
    expect(labels.some((l) => l.includes("允许本次计算"))).toBe(false)
    expect(labels.some((l) => l.includes("拒绝计算"))).toBe(false)
    expect(labels.some((l) => l.includes("仅存草稿"))).toBe(false)

    // Safe non-confirm control works via structured agent.act
    const refreshRes = await uiAgent.act({
      steps: [{ ref: "刷新队列", action: "press" }],
    })
    expect(refreshRes.ok, refreshRes.error?.message).toBe(true)
    expect(onRefresh).toHaveBeenCalledTimes(1)

    // Confirm-gated control MUST fail closed when NO confirmation handler is registered
    const deniedNoHandler = await uiAgent.act({
      steps: [{ ref: "放弃未确认编辑并离开", action: "press" }],
    })
    expect(deniedNoHandler.ok).toBe(false)
    expect(onDiscardAndLeave).not.toHaveBeenCalled()

    // Confirm-gated control MUST fail closed when handler returns false
    const confirmSpy = vi.fn(() => false)
    uiAgent.setConfirmationHandler(confirmSpy)
    const deniedByUser = await uiAgent.act({
      steps: [{ ref: "放弃未确认编辑并离开", action: "press" }],
    })
    expect(deniedByUser.ok).toBe(false)
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(onDiscardAndLeave).not.toHaveBeenCalled()

    // Confirm-gated control succeeds ONLY when handler explicitly returns true
    uiAgent.setConfirmationHandler((step) => Boolean(step.confirm))
    const approvedByUser = await uiAgent.act({
      steps: [{ ref: "放弃未确认编辑并离开", action: "press" }],
    })
    expect(approvedByUser.ok, approvedByUser.error?.message).toBe(true)
    expect(onDiscardAndLeave).toHaveBeenCalledTimes(1)

    // Raw DOM fallback MUST also refuse data-agent-hidden AND unconfirmed data-agent-confirm controls
    const rawControls = discoverInteractiveUiControls()
    expect(
      rawControls.some((c) => c.testId === "review-queue-approve-rev-human-only-1"),
    ).toBe(false)
    expect(
      rawControls.some((c) => c.testId === "compute-approve-btn-auth-exec-1"),
    ).toBe(false)

    const hiddenClick = clickDiscoveredUiControl({
      testId: "review-queue-approve-rev-human-only-1",
    })
    expect(hiddenClick.ok).toBe(false)
    expect(onApproveReview).not.toHaveBeenCalled()

    const unconfirmedRawClick = clickDiscoveredUiControl({
      testId: "unsaved-leave-discard-btn",
    })
    expect(unconfirmedRawClick.ok).toBe(false)
    expect(onDiscardAndLeave).toHaveBeenCalledTimes(1)

    // StudioLiveUiBridge routes uiSnapshot/uiQuery/uiAct/clickControl through ui-sdk-agent and enforces scope authorization
    const authorizedScope: StudioTaskAuthorizationScope = {
      workspaceId: "ws-1",
      projectId: "proj-1",
      authorizationEpoch: "epoch-1",
      allowLiveUiActions: true,
      liveUiSessionId: "sess-ui-1",
    }
    const stubAdapter: StudioLiveUiSessionAdapter = {
      getBinding: () => ({
        sessionId: "sess-ui-1",
        workspaceId: "ws-1",
        projectId: "proj-1",
        authorizationEpoch: "epoch-1",
        connected: true,
        isUserDrawing: false,
      }),
      getViewState: () => ({
        sessionId: "sess-ui-1",
        workspaceId: "ws-1",
        projectId: "proj-1",
        volumeRef: null,
        segmentationRef: null,
        activePlane: "axial",
        sliceIndex: 0,
        windowWidth: 400,
        windowLevel: 40,
        zoom: 1,
        panPx: [0, 0],
        worldAnchorLPS: [0, 0, 0],
        isUserDrawing: false,
      }),
      captureViewerSnapshot: async () => ({
        viewportId: "main-axial",
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,AA==",
        plane: "axial",
        sliceIndex: 0,
        windowWidth: 400,
        windowLevel: 40,
        capturedAt: "2026-12-24T00:00:00.000Z",
      }),
      focusAnchor: async () => ({
        focused: true,
        plane: "axial",
        sliceIndex: 0,
        preservedUserReturnView: true,
      }),
    }
    const liveBridge = new StudioLiveUiBridge(stubAdapter, uiAgent)
    const bridgeSnap = liveBridge.uiSnapshot(authorizedScope)
    expect(bridgeSnap.some((c) => c.label === "刷新队列")).toBe(true)
    expect(bridgeSnap.some((c) => (c.label ?? "").includes("批准修订"))).toBe(false)
    const bridgeHiddenClick = await liveBridge.clickControl(authorizedScope, {
      testId: "review-queue-approve-rev-human-only-1",
    })
    expect(bridgeHiddenClick.ok).toBe(false)
    expect(() =>
      liveBridge.uiSnapshot({ ...authorizedScope, allowLiveUiActions: false }),
    ).toThrow(StudioUiBridgeError)
  })

  it("captures ONLY human UI changes in a bounded redacted ring buffer via agent.subscribe", async () => {
    function Harness() {
      const [sceneName, setSceneName] = React.useState("初始场景")
      const [secretVal, setSecretVal] = React.useState("")
      return (
        <main>
          <Input
            aria-label="场景标题"
            value={sceneName}
            onChange={(e) => setSceneName(e.target.value)}
            data-testid="delta-scene-input"
          />
          <div data-agent-secret="">
            <Input
              aria-label="私密令牌"
              value={secretVal}
              onChange={(e) => setSecretVal(e.target.value)}
              data-testid="delta-secret-input"
            />
          </div>
          <Button type="button" onClick={() => setSceneName("按钮触发")}>
            更新标题
          </Button>
        </main>
      )
    }

    await act(async () => {
      root.render(<Harness />)
    })

    // 1. Agent change via uiAgent.act MUST NOT enter the human delta ring buffer
    const agentEdit = await uiAgent.act({
      steps: [{ ref: "场景标题", action: "setValue", args: ["助手修改的值"] }],
    })
    expect(agentEdit.ok, agentEdit.error?.message).toBe(true)
    expect(uiAgent.getRecentHumanDeltas()).toHaveLength(0)

    // 2. Human typing changes (including local path redaction + ring buffer bound = 4)
    const inputEl = container.querySelector<HTMLInputElement>(
      '[data-testid="delta-scene-input"]',
    )!
    const setVal = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set
    const humanValues = [
      "肝窗观察-1",
      "肝窗观察-2",
      "C:\\Users\\doctor\\secret.dcm",
      "肝窗观察-4",
      "肝窗观察-5",
    ]
    for (const nextVal of humanValues) {
      await act(async () => {
        setVal?.call(inputEl, nextVal)
        inputEl.dispatchEvent(new Event("input", { bubbles: true }))
      })
    }

    // Secret field input MUST be skipped / never leaked
    const secretEl = container.querySelector<HTMLInputElement>(
      '[data-testid="delta-secret-input"]',
    )!
    await act(async () => {
      setVal?.call(secretEl, "sk-super-secret-token-12345")
      secretEl.dispatchEvent(new Event("input", { bubbles: true }))
    })

    const deltas = uiAgent.getRecentHumanDeltas()
    expect(deltas.length).toBeLessThanOrEqual(4)
    expect(deltas.length).toBeGreaterThan(0)
    expect(deltas.every((d) => d.source !== "agent")).toBe(true)
    const serialized = JSON.stringify(deltas)
    expect(serialized).not.toContain("sk-super-secret-token")
    expect(serialized).not.toContain("C:\\Users\\doctor")

    const consumed = uiAgent.consumeHumanDeltaContext()
    expect(consumed.count).toBe(deltas.length)
    expect(consumed.summaryText).toContain("场景标题")
    expect(uiAgent.getRecentHumanDeltas()).toHaveLength(0)
  })
})

describe("A3 Slice 2: Persistent Agent Presence Layer via @ui-sdk/core bindPersistentLayer()", () => {
  let container: HTMLDivElement
  let root: Root

  beforeAll(() => {
    installUiSdkDomStubs()
  })

  beforeEach(() => {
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

  it("keeps emergency 停止 and 返回原视图 controls interactive above an open modal dialog and releases cleanly on unmount", async () => {
    const onStopOverlay = vi.fn()
    const onReturnOverlay = vi.fn()
    const onStopCollapsed = vi.fn()
    const onReturnCollapsed = vi.fn()
    const onDialogOpenChange = vi.fn()

    function Harness({ showPresence }: { readonly showPresence: boolean }) {
      return (
        <div>
          <button type="button" data-testid="non-persistent-outside-btn">
            普通外部控件
          </button>
          <Dialog open modal onOpenChange={onDialogOpenChange}>
            <DialogContent data-testid="blocking-modal-content">
              <DialogTitle>阻塞模态框</DialogTitle>
              <p>模态框打开时仍应能点击紧急停止与返回原视图</p>
            </DialogContent>
          </Dialog>
          {showPresence ? (
            <>
              <StudioAgentPresenceOverlay
                presence={{
                  active: true,
                  phase: "navigate",
                  headline: "助手正在检查肝脏切层",
                  sublabel: "axial z=14",
                  highlightRect: null,
                  highlightLabel: null,
                }}
                canReturnToPreviousView
                savedReturnSliceIndex={22}
                authorizationBadge="manual_takeover"
                onStop={onStopOverlay}
                onReturnToPreviousView={onReturnOverlay}
              />
              <CollapsedAgentStatusBar
                state={makePresenceStateWithPendingAuth()}
                canReturnToPreviousView
                savedReturnSliceIndex={22}
                authorizationBadge="manual_takeover"
                onExpandPanel={() => {}}
                onStopRun={onStopCollapsed}
                onToggleReducedMotion={() => {}}
                onReturnToPreviousView={onReturnCollapsed}
              />
            </>
          ) : null}
        </div>
      )
    }

    await act(async () => {
      root.render(<Harness showPresence />)
    })

    const overlayHost = container.querySelector<HTMLElement>(
      '[data-testid="agent-presence-persistent-host"]',
    )
    expect(overlayHost).not.toBeNull()
    expect(overlayHost?.getAttribute("popover")).toBe("manual")
    expect(overlayHost?.getAttribute("data-persistent-layer")).toBe("true")
    expect(overlayHost?.closest("[inert]")).toBeNull()
    expect(overlayHost?.inert).toBeFalsy()

    const overlayStopBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-presence-hud-stop-btn"]',
    )
    const overlayReturnBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-presence-hud-return-btn"]',
    )
    expect(overlayStopBtn).not.toBeNull()
    expect(overlayReturnBtn).not.toBeNull()
    expect(container.textContent).toContain("已手动接管")

    // Pressing persistent layer controls MUST execute callbacks AND NOT dismiss the open modal dialog
    await act(async () => {
      overlayStopBtn!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }))
      overlayStopBtn!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }))
      overlayStopBtn!.click()
      overlayReturnBtn!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }))
      overlayReturnBtn!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }))
      overlayReturnBtn!.click()
    })
    expect(onStopOverlay).toHaveBeenCalledTimes(1)
    expect(onReturnOverlay).toHaveBeenCalledTimes(1)
    expect(onDialogOpenChange).not.toHaveBeenCalledWith(false, expect.anything())

    const collapsedBar = container.querySelector<HTMLElement>(
      '[data-testid="collapsed-agent-status-bar"]',
    )
    expect(collapsedBar?.getAttribute("data-persistent-layer")).toBe("true")
    expect(collapsedBar?.closest("[inert]")).toBeNull()

    const collapsedStopBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="collapsed-stop-btn"]',
    )
    const collapsedReturnBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="collapsed-return-previous-btn"]',
    )
    expect(collapsedStopBtn).not.toBeNull()
    expect(collapsedReturnBtn).not.toBeNull()

    await act(async () => {
      collapsedStopBtn!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }))
      collapsedStopBtn!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }))
      collapsedStopBtn!.click()
      collapsedReturnBtn!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }))
      collapsedReturnBtn!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }))
      collapsedReturnBtn!.click()
    })
    expect(onStopCollapsed).toHaveBeenCalledTimes(1)
    expect(onReturnCollapsed).toHaveBeenCalledTimes(1)
    expect(onDialogOpenChange).not.toHaveBeenCalledWith(false, expect.anything())

    const nonPersistentOutside = container.querySelector<HTMLButtonElement>(
      '[data-testid="non-persistent-outside-btn"]',
    )!
    expect(nonPersistentOutside.closest("[inert]")).not.toBeNull()
    await act(async () => {
      nonPersistentOutside.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
      )
      nonPersistentOutside.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0 }),
      )
    })
    expect(onDialogOpenChange).toHaveBeenCalledWith(false, expect.anything())

    // Unmounting presence components MUST release bindPersistentLayer cleanly without throwing
    await act(async () => {
      root.render(<Harness showPresence={false} />)
    })
    expect(
      container.querySelector('[data-testid="agent-presence-persistent-host"]'),
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="collapsed-agent-status-bar"]'),
    ).toBeNull()
  })
})

function makeStudyForCollabTests(): StudioStudyItem {
  const nz = 24
  return {
    projectId: "proj-a3-collab",
    projectName: "肝脏视觉对齐研究",
    volumeRef: { id: "vol-a3-ct", revision: 1 },
    name: "CRLM Liver A3 CT",
    modality: "CT",
    dimensionsXYZ: [16, 16, nz],
    sliceCount: nz,
    spacingMm: [1.0, 1.0, 2.5],
    regularGrid: {
      schemaVersion: 1,
      spatial: {
        schemaVersion: 1,
        kind: "patient",
        frameId: "frame-a3-collab",
        dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.4309",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [16, 16, nz],
      voxelToWorld: [
        1, 0, 0, -50,
        0, 1, 0, -50,
        0, 0, 2.5, -20,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest",
      dtype: "int16",
    },
    segmentations: [
      {
        ref: { id: "seg-a3", revision: 1 },
        name: "Liver Seg",
        targetVolume: { id: "vol-a3-ct", revision: 1 },
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceFormat: "nifti",
        segmentCount: 1,
        segments: [
          {
            segmentId: "seg-liver",
            segmentNumber: 1,
            label: "Liver",
            voxelCount: 400,
            volumeMl: 1.0,
          },
        ],
        contentDigestSha256: "d".repeat(64),
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
    ],
    drafts: [
      {
        draftId: "draft-a3-1",
        projectId: "proj-a3-collab",
        base: { id: "seg-a3", revision: 1 },
        head: { id: "seg-a3", revision: 1 },
        status: "open",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
    ],
    status: "draft",
    updatedAt: "2026-12-24T00:00:00.000Z",
  }
}

function makeStudyMockClient() {
  const nx = 16
  const ny = 16
  const nz = 24
  const voxels = new Int16Array(nx * ny * nz)
  for (let z = 0; z < nz; z += 1) {
    voxels.fill((z + 1) * 10, z * nx * ny, (z + 1) * nx * ny)
  }
  const fullBytes = new Uint8Array(voxels.buffer)
  const byteLen = fullBytes.byteLength
  const viewSessionCalls: string[] = []
  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    })

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:44320")
    const method = (init?.method ?? "GET").toUpperCase()
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {}

    if (method === "POST" && /^\/v1\/view-sessions\/[^/]+\//.test(url.pathname)) {
      const action = url.pathname.split("/")[4] ?? "unknown"
      viewSessionCalls.push(action)
      return jsonRes({
        ok: true,
        operationId: "viewSession.ok",
        data: {
          schemaVersion: 1,
          sessionId: url.pathname.split("/")[3],
          workspaceId: body.workspaceId ?? "ws-a3",
          projectId: body.projectId ?? "proj-a3-collab",
          studyId: "vol-a3-ct",
          actorId: "clinician",
          connected: !url.pathname.endsWith("/disconnect"),
          viewportIds: ["main-axial", "coronal", "sagittal"],
          activeViewportId: "main-axial",
          registeredAt: "2026-12-24T00:00:00.000Z",
          lastHeartbeatAt: "2026-12-24T00:00:00.000Z",
          disconnectedAt: null,
          latestViewportRevisionByViewport: {},
          activeGrants: [],
        },
      })
    }

    if (method === "GET" && /^\/v1\/assets\//.test(url.pathname)) {
      const headers = new Headers(init?.headers)
      const rangeHeader = headers.get("range")
      if (rangeHeader) {
        const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader)
        const start = m ? Number(m[1]) : 0
        const end = m ? Number(m[2]) : fullBytes.byteLength - 1
        return new Response(fullBytes.slice(start, end + 1), {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": `bytes ${start}-${end}/${fullBytes.byteLength}`,
          },
        })
      }
      return new Response(fullBytes, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      })
    }

    if (method === "GET" && /^\/v1\/artifacts\/[^/]+\/revisions\/\d+$/.test(url.pathname)) {
      const artifactId = url.pathname.split("/")[3]
      const volAsset = {
        assetId: "asset-a3-vol",
        sha256: "d".repeat(64),
        mediaType: "application/octet-stream",
        byteLength: byteLen,
      }
      const grid = makeStudyForCollabTests().regularGrid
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
          shapeZYX: [24, 16, 16],
          byteOffset: 0,
          byteLength: byteLen,
        },
        rescaleSlope: 1,
        rescaleIntercept: 0,
      }
      const prov = {
        operationId: "study.import",
        operationVersion: "1.0.0",
        engineVersion: "0.1.0",
        parametersHash: "d".repeat(64),
        actorId: "clinician",
        createdAt: "2026-12-24T00:00:00.000Z",
      }
      return jsonRes({
        ok: true,
        operationId: "artifacts.getRevision",
        data: {
          schemaVersion: 1,
          workspaceId: "ws-a3",
          projectId: "proj-a3-collab",
          artifactRef: { id: artifactId, revision: 1 },
          artifact: {
            schemaVersion: 1,
            workspaceId: "ws-a3",
            projectId: "proj-a3-collab",
            id: artifactId,
            kind: "volume",
            name: "CRLM Liver A3 CT",
            latestRevision: 1,
            approvedRevision: null,
            createdAt: "2026-12-24T00:00:00.000Z",
            updatedAt: "2026-12-24T00:00:00.000Z",
          },
          revision: {
            schemaVersion: 1,
            workspaceId: "ws-a3",
            projectId: "proj-a3-collab",
            id: artifactId,
            artifactId,
            kind: "volume",
            name: "CRLM Liver A3 CT",
            revision: 1,
            parentRevision: null,
            restoredFrom: null,
            contentSha256: "d".repeat(64),
            sources: [],
            payload: volPayload,
            assets: [volAsset],
            assetBindings: [{ role: "volume-data", asset: volAsset }],
            provenance: prov,
            createdAt: "2026-12-24T00:00:00.000Z",
          },
          payload: volPayload,
          assets: [volAsset],
          sources: [],
          provenance: prov,
        },
      })
    }

    if (method === "POST" && url.pathname.startsWith("/v1/operations/")) {
      const opId = url.pathname.replace("/v1/operations/", "")
      if (opId === "scene.list") {
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-a3",
            projectId: "proj-a3-collab",
            items: [],
            totalCount: 0,
          },
        })
      }
      if (opId === "project.inspect") {
        return jsonRes({
          ok: true,
          operationId: opId,
          data: {
            schemaVersion: 1,
            workspaceId: "ws-a3",
            project: {
              schemaVersion: 1,
              workspaceId: "ws-a3",
              projectId: "proj-a3-collab",
              name: "肝脏视觉对齐研究",
              createdAt: "2026-12-24T00:00:00.000Z",
              updatedAt: "2026-12-24T00:00:00.000Z",
            },
            artifacts: [],
            totalCount: 0,
          },
        })
      }
    }

    return jsonRes(
      { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "mock", retryable: false } },
      404,
    )
  }

  const client = createClient({
    baseUrl: "http://127.0.0.1:44320",
    workspaceId: "ws-a3",
    token: "ms_test_a3",
    fetch: fetchImpl,
  })
  return Object.assign(client, { __viewSessionCalls: viewSessionCalls })
}

describe("A3 Slice 3: ViewCollaborationController Unification, isUserDrawing Bug Fix & 0 ms Manual Takeover", () => {
  let container: HTMLDivElement
  let root: Root

  beforeAll(() => {
    installUiSdkDomStubs()
  })

  beforeEach(() => {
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

  it("routes Agent viewport nav and vision_inspect_slice through ViewCollaborationController, fixes isUserDrawing to active pointer stroke only, and triggers 0 ms synchronous manual takeover", async () => {
    const client = makeStudyMockClient()
    const study = makeStudyForCollabTests()
    const agentBridgeRef: React.MutableRefObject<StudioAgentBridgeController | null> = {
      current: null,
    }

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-a3"
          study={study}
          sliceIndex={18}
          activeDraftId="draft-a3-1"
          agentBridgeRef={agentBridgeRef}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => study.drafts[0]!}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })

    const win = window as unknown as {
      __MS_STUDIO_VIEW_COLLAB__?: ViewCollaborationController
    }
    const collab = win.__MS_STUDIO_VIEW_COLLAB__!
    expect(collab).toBeDefined()
    expect(agentBridgeRef.current).not.toBeNull()
    expect(collab.getState().userView.sliceIndex).toBe(18)

    // 1. vision_inspect_slice in independent mode records observation WITHOUT hijacking user's z=18
    await act(async () => {
      await agentBridgeRef.current!.inspectSlice?.({
        plane: "axial",
        sliceIndex: 5,
        windowPreset: "liver",
      })
    })
    expect(collab.getState().agentIndependentObservation.active).toBe(true)
    expect(collab.getState().agentIndependentObservation.sliceIndex).toBe(5)
    expect(collab.getState().userView.sliceIndex).toBe(18)

    // 2. Explicit Agent viewport navigation routes through ViewCollaborationController & preserves savedReturnView
    await act(async () => {
      const res = agentBridgeRef.current!.dispatchCommand({
        type: "set-slice",
        plane: "axial",
        sliceIndex: 7,
      })
      expect(res.ok).toBe(true)
    })
    expect(collab.getState().userView.sliceIndex).toBe(7)
    expect(collab.getState().savedReturnView?.view.sliceIndex).toBe(18)
    expect(collab.getState().authorizationBadge).not.toBe("manual_takeover")

    await act(async () => {
      const res = agentBridgeRef.current!.dispatchCommand({
        type: "set-window-level",
        width: 180,
        level: 55,
      })
      expect(res.ok).toBe(true)
    })
    expect(collab.getState().userView.windowWidth).toBe(180)
    expect(collab.getState().savedReturnView?.view.sliceIndex).toBe(18)

    // Return to previous view restores clinician's original z=18
    await act(async () => {
      collab.returnToPreviousView()
    })
    expect(collab.getState().userView.sliceIndex).toBe(18)

    // 3. Selecting brush tool alone MUST NOT set isActivelyDrawing / isUserDrawing to true
    await act(async () => {
      agentBridgeRef.current!.dispatchCommand({
        type: "set-active-tool",
        tool: "brush",
      })
    })
    const workspaceRoot = container.querySelector('[data-testid="study-workspace-view"]')
    expect(workspaceRoot?.getAttribute("data-active-tool")).toBe("brush")
    expect(workspaceRoot?.getAttribute("data-actively-drawing")).toBe("false")
    expect(collab.getState().isActivelyDrawing).toBe(false)

    // 4. 0 ms Synchronous Manual Takeover on wheel scroll, W/L right-click pointerdown, and active brush pointerdown
    // 4a. Wheel scroll takeover (0 ms synchronous)
    await act(async () => {
      const started = collab.startFollow({ authorizedViewportIds: ["main-axial"] })
      expect(started.ok).toBe(true)
    })
    expect(collab.getState().mode).toBe("following")

    const canvas = container.querySelector<HTMLCanvasElement>(
      '[data-testid="axial-slice-canvas"]',
    )!
    expect(canvas).not.toBeNull()

    await act(async () => {
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }))
      // Assert SYNCHRONOUSLY inside same tick (0 ms, zero async wait!)
      expect(collab.getState().mode).toBe("independent")
      expect(collab.getState().authorizationBadge).toBe("manual_takeover")
      expect(collab.getState().savedReturnView).not.toBeNull()
    })

    // 4b. Right-click W/L pointerdown takeover (0 ms synchronous, even before pointermove!)
    await act(async () => {
      collab.returnToPreviousView()
      const started = collab.startFollow({ authorizedViewportIds: ["main-axial"] })
      expect(started.ok).toBe(true)
    })
    expect(collab.getState().mode).toBe("following")

    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 2,
          pointerId: 11,
          clientX: 40,
          clientY: 40,
          bubbles: true,
          cancelable: true,
        }),
      )
      expect(collab.getState().mode).toBe("independent")
      expect(collab.getState().authorizationBadge).toBe("manual_takeover")
    })
    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerup", {
          button: 2,
          pointerId: 11,
          bubbles: true,
        }),
      )
    })

    // 4c. Brush pointerdown -> isActivelyDrawing === true + 0 ms takeover, pointercancel -> false
    await act(async () => {
      collab.returnToPreviousView()
      const started = collab.startFollow({ authorizedViewportIds: ["main-axial"] })
      expect(started.ok).toBe(true)
    })
    expect(collab.getState().mode).toBe("following")

    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 12,
          clientX: 50,
          clientY: 50,
          bubbles: true,
          cancelable: true,
        }),
      )
      expect(collab.getState().mode).toBe("independent")
      expect(collab.getState().authorizationBadge).toBe("manual_takeover")
      expect(collab.getState().isActivelyDrawing).toBe(true)
    })
    expect(workspaceRoot?.getAttribute("data-actively-drawing")).toBe("true")

    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointercancel", {
          button: 0,
          pointerId: 12,
          bubbles: true,
        }),
      )
    })
    expect(collab.getState().isActivelyDrawing).toBe(false)
    expect(workspaceRoot?.getAttribute("data-actively-drawing")).toBe("false")
  })
})

const SIDEBAR_TEST_CONTEXT: StudioPlatformViewContext = {
  workspaceId: "ws-a3-sidebar",
  workspaceName: "A3 Sidebar Workspace",
  theme: "light",
  activeView: "study",
  activeProjectId: "proj-a3-sidebar",
  activeProjectName: "CRLM Liver",
  projects: [{ projectId: "proj-a3-sidebar", name: "CRLM Liver", studyCount: 1 }],
  studies: [
    {
      key: "proj-a3-sidebar:vol-1",
      projectId: "proj-a3-sidebar",
      projectName: "CRLM Liver",
      volumeId: "vol-1",
      name: "CRLM-CT-1005",
      sliceCount: 64,
    },
  ],
  study: {
    projectId: "proj-a3-sidebar",
    volumeId: "vol-1",
    volumeRevision: 1,
    name: "CRLM-CT-1005",
    volumeRefLabel: "vol-1@1",
    segmentationRefLabel: "seg-1@1",
    sliceIndex: 31,
    sliceCount: 64,
    activePlane: "axial",
    activeTool: "crosshair",
    brushRadiusMm: 6,
    zoom: 1,
    windowWidth: 180,
    windowLevel: 55,
    hangingLayout: "2x2",
    overlayMode: "contour",
    showOverlay: true,
    leftBrowserOpen: false,
    inspectorCollapsed: false,
    inspectorTab: "layers",
    surfaceStyle: "standard",
    surfaceShellOpacityPct: 100,
    selectedSegmentId: "seg-tumor-1",
    selectedSegmentLabel: "Tumor_1",
    segments: [],
    loadedMeshCount: 0,
    pendingReviewCount: 0,
    spacingMm: [0.8, 0.8, 2.5],
  },
}

describe("A3 Slice 4: StudioClinMeshAgentSidebar Unification onto AgentSessionRuntime + ServerProxyModelDriver", () => {
  let container: HTMLDivElement
  let root: Root
  let uiAgent: StudioUiSdkAgentController

  beforeAll(() => {
    installUiSdkDomStubs()
    uiAgent = createStudioUiSdkAgent({ maxHumanDeltas: 8 })
  })

  beforeEach(() => {
    window.localStorage.clear()
    writeStudioSettings(DEFAULT_STUDIO_SETTINGS)
    uiAgent.clearHumanDeltas()
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    window.localStorage.clear()
    uiAgent.clearHumanDeltas()
  })

  it("runs turns through AgentSessionRuntime + ServerProxyModelDriver, streams deltas, injects ui-sdk human deltas, and blocks unauthorized cloud CT PNG egress fail-closed", async () => {
    const fakeSlicePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII="

    // Part A: Loopback provider succeeds through AgentSessionRuntime + injects ui-sdk human delta context
    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "local-cli",
        localProviderId: "pi:local-a3",
        modelId: "qwen-vl-local",
        reasoningEffort: "low",
        autoAttachSliceVision: false,
      },
    })

    const streamPayloads: Array<Record<string, unknown>> = []
    const runtimeEvents: AgentSessionEvent[] = []
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers/catalog")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              discoveryEnabled: true,
              scannedAt: "2026-12-24T00:00:00.000Z",
              localProviders: [
                {
                  id: "pi:local-a3",
                  source: "pi",
                  providerKey: "local-a3",
                  displayName: "Pi · Local A3",
                  api: "openai-completions",
                  baseUrlHost: "127.0.0.1:3425",
                  originPath: "~/.pi/agent/models.json",
                  authReady: true,
                  authKind: "api-key",
                  defaultModelId: "qwen-vl-local",
                  defaultThinkingLevel: "low",
                  models: [
                    {
                      id: "qwen-vl-local",
                      name: "Qwen VL Local",
                      api: "openai-completions",
                      contextWindow: 128_000,
                      maxTokens: 8_192,
                      reasoning: true,
                      supportedThinkingLevels: ["off", "low", "medium", "high"],
                      supportsAdaptiveThinking: false,
                      isDefault: true,
                    },
                  ],
                },
              ],
              byokCredentials: {},
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.includes("/v1/agent/chat/stream")) {
        streamPayloads.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        )
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: start\ndata: ${JSON.stringify({ type: "start", provider: "pi:local-a3", modelId: "qwen-vl-local", api: "openai-completions" })}\n\n`,
              ),
            )
            controller.enqueue(
              encoder.encode(
                `event: thinking_delta\ndata: ${JSON.stringify({ type: "thinking_delta", delta: "正在结合人类刚修改的场景备注进行推理。" })}\n\n`,
              ),
            )
            controller.enqueue(
              encoder.encode(
                `event: text_delta\ndata: ${JSON.stringify({ type: "text_delta", delta: "已通过统一运行时完成流式回复。" })}\n\n`,
              ),
            )
            controller.enqueue(
              encoder.encode(
                `event: done\ndata: ${JSON.stringify({
                  type: "done",
                  result: {
                    provider: "pi:local-a3",
                    modelId: "qwen-vl-local",
                    api: "openai-completions",
                    content: "已通过统一运行时完成流式回复。",
                    thinking: "正在结合人类刚修改的场景备注进行推理。",
                    toolCalls: [],
                    latencyMs: 55,
                    usage: { promptTokens: 180, completionTokens: 24 },
                  },
                })}\n\n`,
              ),
            )
            controller.close()
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        })
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    })

    function SidebarHarness({
      egressPolicy,
    }: {
      readonly egressPolicy?: EgressAuthorizationPolicy
    }) {
      const [note, setNote] = React.useState("旧备注")
      return (
        <div>
          <main>
            <Input
              aria-label="临床阅片备注"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              data-testid="sidebar-human-delta-input"
            />
          </main>
          <StudioClinMeshAgentSidebar
            open
            viewContext={SIDEBAR_TEST_CONTEXT}
            connection={{
              baseUrl: "http://127.0.0.1:43101",
              workspaceId: "ws-a3-sidebar",
              sessionToken: "ms_test_a3",
            }}
            fetchImpl={mockFetch}
            uiSdkAgent={uiAgent}
            egressPolicy={egressPolicy}
            onRuntimeEvent={(ev) => runtimeEvents.push(ev)}
            onCollapse={() => {}}
            onExpand={() => {}}
            onDispatchCommand={() => ({ ok: true, summary: "ok" })}
            onCaptureViewport={() => fakeSlicePng}
          />
        </div>
      )
    }

    await act(async () => {
      root.render(
        <SidebarHarness
          egressPolicy={{
            allowedDestinations: ["local_loopback", "private_lan", "external_cloud"],
            allowCloudText: true,
            allowCloudImages: false,
            requireExplicitMockOptIn: true,
          }}
        />,
      )
    })

    // Simulate human editing a @ui-sdk Input before sending prompt
    const noteInput = container.querySelector<HTMLInputElement>(
      '[data-testid="sidebar-human-delta-input"]',
    )!
    const setInputVal = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set
    await act(async () => {
      setInputVal?.call(noteInput, "门静脉分支可疑转移灶")
      noteInput.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(uiAgent.getRecentHumanDeltas().length).toBeGreaterThan(0)

    const composer = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="clinmesh-agent-composer-input"]',
    )!
    const setTextareaVal = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set
    await act(async () => {
      setTextareaVal?.call(composer, "请基于我刚记录的备注总结当前病例")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
    })

    // Must run via AgentSessionRuntime (emitting durable events!) & inject human UI delta into system context
    const sidebarEl = container.querySelector('[data-testid="clinmesh-agent-sidebar"]')
    expect(sidebarEl?.getAttribute("data-runtime-engine")).toBe("agent-session-runtime")
    expect(container.textContent).toContain("已通过统一运行时完成流式回复")
    expect(runtimeEvents.some((e) => e.type === "turn.started")).toBe(true)
    expect(runtimeEvents.some((e) => e.type === "turn.text_delta")).toBe(true)
    expect(runtimeEvents.some((e) => e.type === "turn.completed")).toBe(true)

    expect(streamPayloads).toHaveLength(1)
    const sysMessages = (
      streamPayloads[0]?.messages as Array<{ role: string; content: string }>
    ).filter((m) => m.role === "system")
    expect(sysMessages.map((m) => m.content).join("\n")).toContain("临床阅片备注")
    expect(sysMessages.map((m) => m.content).join("\n")).toContain("门静脉分支可疑转移灶")
    // Human delta ring buffer must have been consumed cleanly
    expect(uiAgent.getRecentHumanDeltas()).toHaveLength(0)

    // Part B: External cloud BYOK with CT PNG attachment MUST fail closed BEFORE calling /v1/agent/chat/stream!
    await act(async () => {
      writeStudioSettings({
        ...DEFAULT_STUDIO_SETTINGS,
        agent: {
          ...DEFAULT_STUDIO_SETTINGS.agent,
          mode: "byok",
          byokProvider: "openai-compatible",
          baseUrl: "https://api.openai.com/v1",
          modelId: "gpt-4.1-mini",
          autoAttachSliceVision: true,
        },
      })
    })
    const callsBeforeCloud = streamPayloads.length

    await act(async () => {
      setTextareaVal?.call(composer, "把当前 CT 切层发给外部云端分析")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
    })

    // ZERO requests allowed to leave loopback when cloud image egress is denied!
    expect(streamPayloads.length).toBe(callsBeforeCloud)
    expect(runtimeEvents.some((e) => e.type === "turn.failed")).toBe(true)
    expect(container.textContent).toMatch(/外发|EGRESS|拒绝|云端/)
  })

  it("blocks mid-turn vision_inspect_slice CT PNG egress fail-closed on external cloud BYOK before Round 2", async () => {
    const fakeSlicePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII="
    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "byok",
        byokProvider: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        modelId: "gpt-4.1-mini",
        autoAttachSliceVision: false,
      },
    })

    const cloudRequests: Array<Record<string, unknown>> = []
    const inspectSpy = vi.fn(async () => ({
      dataUrl: fakeSlicePng,
      plane: "axial" as const,
      sliceIndex: 14,
      sliceCount: 64,
      windowWidth: 180,
      windowLevel: 55,
      crosshairLPS: [0, 0, 15] as const,
      huAtCrosshair: 62,
      caption: "轴位 第15层 · W/L 180/55",
    }))
    const runtimeEvents: AgentSessionEvent[] = []

    const cloudFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers/catalog")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              discoveryEnabled: false,
              scannedAt: "2026-12-24T00:00:00.000Z",
              localProviders: [],
              byokCredentials: {},
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.includes("/v1/agent/chat/stream")) {
        cloudRequests.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        )
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: done\ndata: ${JSON.stringify({
                  type: "done",
                  result: {
                    provider: "byok:openai-compatible",
                    modelId: "gpt-4.1-mini",
                    api: "openai-completions",
                    content: "",
                    toolCalls: [
                      {
                        id: "tc-cloud-vis-1",
                        name: "vision_inspect_slice",
                        arguments: JSON.stringify({
                          plane: "axial",
                          sliceIndex: 14,
                          windowPreset: "liver",
                          reason: "查看肝实质切片",
                        }),
                      },
                    ],
                    latencyMs: 30,
                  },
                })}\n\n`,
              ),
            )
            controller.close()
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        })
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    })

    await act(async () => {
      root.render(
        <StudioClinMeshAgentSidebar
          open
          viewContext={SIDEBAR_TEST_CONTEXT}
          egressPolicy={{
            allowedDestinations: ["local_loopback", "private_lan", "external_cloud"],
            allowCloudText: true,
            allowCloudImages: false,
            requireExplicitMockOptIn: true,
          }}
          connection={{
            baseUrl: "http://127.0.0.1:43101",
            workspaceId: "ws-a3-sidebar",
            sessionToken: "ms_test_a3",
          }}
          fetchImpl={cloudFetch}
          uiSdkAgent={uiAgent}
          onRuntimeEvent={(ev) => runtimeEvents.push(ev)}
          onCollapse={() => {}}
          onExpand={() => {}}
          onDispatchCommand={() => ({ ok: true, summary: "ok" })}
          onCaptureViewport={() => fakeSlicePng}
          onInspectSlice={inspectSpy}
        />,
      )
    })

    const composer = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="clinmesh-agent-composer-input"]',
    )!
    const setTextareaVal = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set
    await act(async () => {
      setTextareaVal?.call(composer, "帮我看看第 15 层肝脏切片")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
    })

    expect(inspectSpy).toHaveBeenCalledTimes(1)
    expect(cloudRequests).toHaveLength(1)
    expect(JSON.stringify(cloudRequests[0])).not.toContain("data:image/png")
    expect(runtimeEvents.some((e) => e.type === "turn.failed")).toBe(true)
    expect(container.textContent).toMatch(/外发|EGRESS|拒绝|云端/)
  })
})

describe("A3 Hardening Oracles: Credential Isolation, Query/Ambiguity, Stroke Recovery, Unauthorized Nav, Multi-Round & Monotonic Safety", () => {
  let container: HTMLDivElement
  let root: Root
  let uiAgent: StudioUiSdkAgentController

  beforeAll(() => {
    installUiSdkDomStubs()
    uiAgent = createStudioUiSdkAgent({ maxHumanDeltas: 6 })
  })

  beforeEach(() => {
    window.localStorage.clear()
    writeStudioSettings(DEFAULT_STUDIO_SETTINGS)
    uiAgent.clearHumanDeltas()
    uiAgent.setConfirmationHandler(null)
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    window.localStorage.clear()
    uiAgent.clearHumanDeltas()
    uiAgent.setConfirmationHandler(null)
  })

  it("hides ConnectionDialog, BYOK settings/test, ViewCollaborationPanel grants, and ReviewDiffBanner verdict reason from createAgent & clickControlStructured, and enforces query/ambiguity/visibility/disabled guards", async () => {
    const onApplyConn = vi.fn(async () => {})
    const onShareOnce = vi.fn()
    const onToggleFollow = vi.fn()
    const onTogglePixel = vi.fn()
    const onRevoke = vi.fn()
    const onApprove = vi.fn()
    const onDup1 = vi.fn()
    const onDup2 = vi.fn()
    const onHiddenBtn = vi.fn()
    const onDisabledBtn = vi.fn()

    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "byok",
        byokProvider: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        modelId: "gpt-4.1-mini",
      },
    })

    const settingsFetch: typeof globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            discoveryEnabled: false,
            scannedAt: "2026-12-24T00:00:00.000Z",
            localProviders: [],
            byokCredentials: {},
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )

    const reviewItem = makeReviewQueueState().reviews[0]!

    await act(async () => {
      root.render(
        <ThemeProvider>
        <main>
          <ConnectionDialog
            open
            onOpenChange={() => {}}
            connection={{
              baseUrl: "http://127.0.0.1:43101",
              workspaceId: "ws-a3",
              sessionToken: "ms_browser_secret",
            }}
            health={null}
            isConnecting={false}
            onApplyConnection={onApplyConn}
          />
          <StudioSettingsView
            connection={{
              baseUrl: "http://127.0.0.1:43101",
              workspaceId: "ws-a3",
              sessionToken: "ms_browser_secret",
            }}
            fetchImpl={settingsFetch}
            onOpenAgentSidebar={() => {}}
          />
          <ViewCollaborationPanel
            state={{
              sessionId: "vs-a3-1",
              workspaceId: "ws-a3",
              projectId: "proj-1",
              studyId: "vol-1",
              sessionConnected: true,
              mode: "following",
              authorizationBadge: "following_agent",
              bindingEpoch: 1,
              primaryViewportId: "main-axial",
              availableViewportIds: ["main-axial", "coronal", "sagittal"],
              authorizedViewportIds: ["main-axial"],
              isActivelyDrawing: false,
              lastAppliedFollowSequence: 0,
              droppedLateFrameCount: 0,
              lastTakeoverReason: null,
              lastUnbindReason: null,
              statusAnnouncement: "",
              savedReturnView: null,
              pendingFocusTarget: null,
              staleRevisionPrompt: null,
              historicalInspectionRef: null,
              lastSharedSnapshot: null,
              activeShareGrant: {
                grantId: "g-1",
                mode: "follow_bound",
                viewportId: "main-axial",
                authorizedViewportIds: ["main-axial"],
                allowedViewportRevision: null,
                expiresAt: "2099-01-01T00:00:00.000Z",
                createdAt: "2026-12-24T00:00:00.000Z",
                modelPixelAccessAuthorized: false,
                allowedModelDestinations: [],
                allowEditWrite: false,
                consumed: false,
                revoked: false,
              },
              userView: {
                viewportId: "main-axial",
                plane: "axial",
                sliceIndex: 4,
                worldCrosshairLPS: [0, 0, 0],
                windowWidth: 400,
                windowLevel: 40,
                zoom: 1,
                panPx: [0, 0],
                viewportRevision: 1,
                volume: { id: "vol-1", revision: 1 },
                segmentation: null,
                visibleSegmentIds: [],
                frameId: "frame-1",
                originLPS: [0, 0, 0],
                stepULPS: [1, 0, 0],
                stepVLPS: [0, 1, 0],
                widthPx: 16,
                heightPx: 16,
              },
              agentIndependentObservation: {
                active: false,
                runId: null,
                observationId: null,
                status: null,
                sequence: 0,
                plane: "axial",
                sliceIndex: 0,
                coveredSliceIndices: [],
                label: "",
                worldAnchorLPS: null,
                pinnedVolume: null,
                pinnedSegmentation: null,
                updatedAt: null,
              },
            }}
            allowModelPixelAccess={false}
            onToggleModelPixelAccess={onTogglePixel}
            onShareOnce={onShareOnce}
            onFocusAgentAnchor={() => {}}
            onToggleFollow={onToggleFollow}
            onReturnToPreviousView={() => {}}
            onConfirmHistoricalFocus={() => {}}
            onDismissStaleRevisionPrompt={() => {}}
            onRevokeAuthorization={onRevoke}
          />
          <ReviewDiffBanner
            activeDiff={{
              item: reviewItem,
              viewLayout: "overlay",
              overlayMode: "diff",
              spacePeekingBaseline: false,
              activeChangedSlice: 4,
              savedReturnView: {
                plane: "axial",
                sliceIndex: 4,
                windowWidth: 400,
                windowLevel: 40,
              },
            }}
            busy={false}
            onChangeViewLayout={() => {}}
            onChangeOverlayMode={() => {}}
            onToggleSpacePeek={() => {}}
            onJumpToSlice={() => {}}
            onReturnToPreviousView={() => {}}
            onApprove={onApprove}
            onReject={() => {}}
            onRecompare={() => {}}
            onAdoptToDraft={() => {}}
          />
          <Button type="button" onClick={onDup1} data-testid="dup-btn-1">
            导出报告
          </Button>
          <Button type="button" onClick={onDup2} data-testid="dup-btn-2">
            导出报告
          </Button>
          <button
            type="button"
            hidden
            onClick={onHiddenBtn}
            data-testid="native-hidden-btn"
          >
            隐藏按钮
          </button>
          <button
            type="button"
            disabled
            onClick={onDisabledBtn}
            data-testid="native-disabled-btn"
          >
            禁用按钮
          </button>
        </main>
        </ThemeProvider>,
      )
    })

    const snap = uiAgent.snapshot({ includeOffPage: false })
    const snapLabels = snap.map((c) => c.label ?? "")

    // ALL credential / exfiltration / grant / verdict controls MUST be invisible in snapshot
    expect(snapLabels.some((l) => l.includes("Core HTTP 地址"))).toBe(false)
    expect(snapLabels.some((l) => l.includes("连接并刷新"))).toBe(false)
    expect(snapLabels.some((l) => l.includes("测试当前配置连接"))).toBe(false)
    expect(snapLabels.some((l) => l.includes("分享当前视图"))).toBe(false)
    expect(snapLabels.some((l) => l.includes("停止跟随"))).toBe(false)
    expect(snapLabels.some((l) => l.includes("裁决备注或拒绝理由"))).toBe(false)
    expect(snapLabels.some((l) => l.includes("批准候选修订"))).toBe(false)

    // clickControlStructured MUST refuse every hidden credential/grant/verdict testId
    for (const hiddenTestId of [
      "conn-apply-btn",
      "settings-test-connection-btn",
      "collab-model-pixel-toggle",
      "collab-share-once-btn",
      "collab-follow-toggle-btn",
      "collab-revoke-auth-btn",
      "review-verdict-reason-input",
      "review-diff-approve-btn",
      "native-hidden-btn",
      "native-disabled-btn",
    ]) {
      const res = await uiAgent.clickControlStructured({ testId: hiddenTestId })
      expect(res.ok, `${hiddenTestId} must be refused`).toBe(false)
    }
    expect(onApplyConn).not.toHaveBeenCalled()
    expect(onShareOnce).not.toHaveBeenCalled()
    expect(onToggleFollow).not.toHaveBeenCalled()
    expect(onTogglePixel).not.toHaveBeenCalled()
    expect(onRevoke).not.toHaveBeenCalled()
    expect(onApprove).not.toHaveBeenCalled()
    expect(onHiddenBtn).not.toHaveBeenCalled()
    expect(onDisabledBtn).not.toHaveBeenCalled()

    // Direct uiAgent.query(...) finds named visible controls
    const queried = await uiAgent.query({ text: "导出报告" })
    expect(Array.isArray(queried)).toBe(true)
    expect((queried as Array<{ label?: string }>).length).toBeGreaterThanOrEqual(2)

    // Whitespace labelQuery MUST be rejected (never click first button on page)
    const wsClick = await uiAgent.clickControlStructured({ labelQuery: "   " })
    expect(wsClick.ok).toBe(false)

    // Ambiguous duplicate labelQuery MUST fail closed with ambiguity error instead of clicking first match
    const ambClick = await uiAgent.clickControlStructured({ labelQuery: "导出报告" })
    expect(ambClick.ok).toBe(false)
    expect(ambClick.summary).toContain("歧义")
    expect(onDup1).not.toHaveBeenCalled()
    expect(onDup2).not.toHaveBeenCalled()
  })

  it("recovers isActivelyDrawing on lostpointercapture/window.blur, triggers 0ms takeover on contour/WL/zoom buttons, refuses unauthorized & post-takeover nav, computes target-slice HU, fails closed on missing offscreen render, and drives LiveViewSessionRegistry lifecycle", async () => {
    const client = makeStudyMockClient()
    const study = makeStudyForCollabTests()
    const bridgeRef: React.MutableRefObject<StudioAgentBridgeController | null> = {
      current: null,
    }

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-a3"
          study={study}
          sliceIndex={12}
          activeDraftId="draft-a3-1"
          agentBridgeRef={bridgeRef}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => study.drafts[0]!}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await act(async () => {
      await new Promise((r) => window.setTimeout(r, 80))
    })

    const collab = (
      window as unknown as { __MS_STUDIO_VIEW_COLLAB__?: ViewCollaborationController }
    ).__MS_STUDIO_VIEW_COLLAB__!
    expect(collab).toBeDefined()
    expect(client.__viewSessionCalls).toContain("register")

    // 1. Target-slice HU integrity & fail-closed offscreen check
    // Human sits on axial z=12 (HU=130). Agent inspects axial z=4 (HU=50).
    const origGetContext = HTMLCanvasElement.prototype.getContext
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL
    HTMLCanvasElement.prototype.getContext = (() => ({
      createImageData: (w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      }),
      putImageData: () => {},
      fillRect: () => {},
      drawImage: () => {},
      measureText: () => ({ width: 80 }),
      fillText: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      closePath: () => {},
      stroke: () => {},
      fill: () => {},
      arc: () => {},
      ellipse: () => {},
      setLineDash: () => {},
      strokeRect: () => {},
      clearRect: () => {},
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.toDataURL = () =>
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII="
    try {
      let inspected: Awaited<
        ReturnType<NonNullable<StudioAgentBridgeController["inspectSlice"]>>
      > = null
      await act(async () => {
        inspected = await bridgeRef.current!.inspectSlice!({
          plane: "axial",
          sliceIndex: 4,
          windowPreset: "liver",
        })
      })
      expect(inspected).not.toBeNull()
      expect(inspected!.sliceIndex).toBe(4)
      expect(inspected!.huAtCrosshair).toBe(50)
    } finally {
      HTMLCanvasElement.prototype.toDataURL = origToDataURL
      HTMLCanvasElement.prototype.getContext = origGetContext
    }

    // When offscreen render fails (no 2D context / bad PNG) on a DIFFERENT slice/plane, MUST fail closed (null) — NEVER capture human's live canvas!
    HTMLCanvasElement.prototype.toDataURL = () => "invalid-not-image"
    try {
      let failed: Awaited<
        ReturnType<NonNullable<StudioAgentBridgeController["inspectSlice"]>>
      > = null
      await act(async () => {
        failed = await bridgeRef.current!.inspectSlice!({
          plane: "axial",
          sliceIndex: 2,
          windowPreset: "lung",
        })
      })
      expect(failed).toBeNull()
    } finally {
      HTMLCanvasElement.prototype.toDataURL = origToDataURL
    }

    // 2. Unauthorized viewport refusal during axial-only Follow mode (coronal MUST be rejected without hijacking)
    await act(async () => {
      collab.startFollow({ authorizedViewportIds: ["main-axial"] })
    })
    const sliceBeforeUnauthorized = collab.getState().userView.sliceIndex
    let coronalAttempt = { ok: true, summary: "" }
    await act(async () => {
      coronalAttempt = bridgeRef.current!.dispatchCommand({
        type: "set-slice",
        plane: "coronal",
        sliceIndex: 7,
      })
    })
    expect(coronalAttempt.ok).toBe(false)
    expect(coronalAttempt.summary).toContain("UNAUTHORIZED_VIEWPORT")
    expect(collab.getState().userView.plane).toBe("axial")
    expect(collab.getState().userView.sliceIndex).toBe(sliceBeforeUnauthorized)

    // 3. In-canvas W/L preset button & Zoom button MUST trigger 0ms synchronous takeover
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="wl-preset-liver-narrow"]')!
        .click()
    })
    expect(collab.getState().mode).toBe("independent")
    expect(collab.getState().authorizationBadge).toBe("manual_takeover")

    // Post-manual_takeover navigation MUST be refused without silently hijacking human viewport!
    let postTakeoverAttempt = { ok: true, summary: "" }
    await act(async () => {
      postTakeoverAttempt = bridgeRef.current!.dispatchCommand({
        type: "set-slice",
        plane: "axial",
        sliceIndex: 19,
      })
    })
    expect(postTakeoverAttempt.ok).toBe(false)
    expect(postTakeoverAttempt.summary).toContain("MANUAL_TAKEOVER_ACTIVE")
    expect(collab.getState().userView.sliceIndex).toBe(sliceBeforeUnauthorized)

    // Re-enter Follow -> Zoom "+" button triggers 0ms takeover
    await act(async () => {
      collab.startFollow({ authorizedViewportIds: ["main-axial"] })
    })
    expect(collab.getState().mode).toBe("following")
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="zoom-in-btn"]')!.click()
    })
    expect(collab.getState().mode).toBe("independent")
    expect(collab.getState().authorizationBadge).toBe("manual_takeover")

    // 4. Contour tool click triggers 0ms takeover AND does NOT leave isActivelyDrawing stuck true
    await act(async () => {
      collab.startFollow({ authorizedViewportIds: ["main-axial"] })
      bridgeRef.current!.dispatchCommand({
        type: "set-active-tool",
        tool: "contour-fill",
      })
    })
    const canvas = container.querySelector<HTMLCanvasElement>(
      '[data-testid="axial-slice-canvas"]',
    )!
    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 31,
          clientX: 40,
          clientY: 40,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    expect(collab.getState().mode).toBe("independent")
    expect(collab.getState().authorizationBadge).toBe("manual_takeover")
    expect(collab.getState().isActivelyDrawing).toBe(false)

    // 5. Brush stroke isActivelyDrawing recovers cleanly on lostpointercapture AND window.blur
    await act(async () => {
      bridgeRef.current!.dispatchCommand({ type: "set-active-tool", tool: "brush" })
    })
    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 41,
          clientX: 45,
          clientY: 45,
          bubbles: true,
        }),
      )
    })
    expect(collab.getState().isActivelyDrawing).toBe(true)
    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("lostpointercapture", { pointerId: 41, bubbles: true }),
      )
    })
    expect(collab.getState().isActivelyDrawing).toBe(false)

    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button: 0,
          pointerId: 42,
          clientX: 45,
          clientY: 45,
          bubbles: true,
        }),
      )
    })
    expect(collab.getState().isActivelyDrawing).toBe(true)
    await act(async () => {
      window.dispatchEvent(new Event("blur"))
    })
    expect(collab.getState().isActivelyDrawing).toBe(false)

    // Unmount triggers LiveViewSessionRegistry disconnect
    await act(async () => {
      root.unmount()
    })
    expect(client.__viewSessionCalls).toContain("disconnect")
    // Re-create root for afterEach cleanly
    root = createRoot(container)
  })

  it("enforces modelPixelAccessAuthorized=false on loopback, multi-round tool calls with preamble, approval pause halting batch, Stop-then-Send monotonic safety, scope-switch abort, error redaction, and in-place confirmation UI", async () => {
    const fakeSlicePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII="
    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "local-cli",
        localProviderId: "pi:local-hardening",
        modelId: "qwen-local",
        reasoningEffort: "low",
        autoAttachSliceVision: true,
        approvals: {
          reconstruct3d: "per-item",
          createDraft: "per-item",
          runUvScript: "per-item",
        },
      },
    })

    const encoder = new TextEncoder()
    const makeSse = (events: Array<{ event: string; data: unknown }>) =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const ev of events) {
              controller.enqueue(
                encoder.encode(
                  `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`,
                ),
              )
            }
            controller.close()
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      )

    const catalogPayload = {
      ok: true,
      data: {
        discoveryEnabled: true,
        scannedAt: "2026-12-24T00:00:00.000Z",
        localProviders: [
          {
            id: "pi:local-hardening",
            source: "pi",
            providerKey: "local-hardening",
            displayName: "Pi · Local Hardening",
            api: "openai-completions",
            baseUrlHost: "127.0.0.1:3425",
            originPath: "~/.pi/agent/models.json",
            authReady: true,
            authKind: "api-key",
            defaultModelId: "qwen-local",
            defaultThinkingLevel: "low",
            models: [
              {
                id: "qwen-local",
                name: "Qwen Local",
                api: "openai-completions",
                contextWindow: 128_000,
                maxTokens: 8_192,
                reasoning: true,
                supportedThinkingLevels: ["off", "low", "medium", "high"],
                supportsAdaptiveThinking: false,
                isDefault: true,
              },
            ],
          },
        ],
        byokCredentials: {},
      },
    }

    let scenario:
      | "pixel-denied"
      | "multi-round-and-confirm"
      | "approval-pause"
      | "error-redact"
      | "stop-then-send" = "pixel-denied"
    let streamCount = 0
    let releaseTurn1: (() => void) | null = null
    let turn1Aborted = false
    const dispatchedCommands: string[] = []
    const confirmedBtnClicked = vi.fn()

    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers/catalog")) {
        return new Response(JSON.stringify(catalogPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.includes("/v1/agent/chat/stream")) {
        streamCount += 1
        if (scenario === "multi-round-and-confirm") {
          if (streamCount === 1) {
            return makeSse([
              { event: "start", data: { type: "start", provider: "pi:local-hardening", modelId: "qwen-local", api: "openai-completions" } },
              { event: "text_delta", data: { type: "text_delta", delta: "先确认敏感按钮操作。" } },
              {
                event: "done",
                data: {
                  type: "done",
                  result: {
                    provider: "pi:local-hardening",
                    modelId: "qwen-local",
                    api: "openai-completions",
                    content: "先确认敏感按钮操作。",
                    toolCalls: [
                      {
                        id: "tc-confirm-1",
                        name: "ui_click_control",
                        arguments: JSON.stringify({ testId: "sidebar-confirm-target-btn" }),
                      },
                    ],
                    latencyMs: 10,
                  },
                },
              },
            ])
          }
          if (streamCount === 2) {
            return makeSse([
              { event: "start", data: { type: "start", provider: "pi:local-hardening", modelId: "qwen-local", api: "openai-completions" } },
              { event: "text_delta", data: { type: "text_delta", delta: "再切到肺窗。" } },
              {
                event: "done",
                data: {
                  type: "done",
                  result: {
                    provider: "pi:local-hardening",
                    modelId: "qwen-local",
                    api: "openai-completions",
                    content: "再切到肺窗。",
                    toolCalls: [
                      {
                        id: "tc-wl-2",
                        name: "ui_set_window_level",
                        arguments: JSON.stringify({ width: 1500, level: -600 }),
                      },
                    ],
                    latencyMs: 10,
                  },
                },
              },
            ])
          }
          return makeSse([
            { event: "start", data: { type: "start", provider: "pi:local-hardening", modelId: "qwen-local", api: "openai-completions" } },
            { event: "text_delta", data: { type: "text_delta", delta: "三轮任务全部完成。" } },
            {
              event: "done",
              data: {
                type: "done",
                result: {
                  provider: "pi:local-hardening",
                  modelId: "qwen-local",
                  api: "openai-completions",
                  content: "三轮任务全部完成。",
                  toolCalls: [],
                  latencyMs: 10,
                },
              },
            },
          ])
        }

        if (scenario === "approval-pause") {
          return makeSse([
            { event: "start", data: { type: "start", provider: "pi:local-hardening", modelId: "qwen-local", api: "openai-completions" } },
            {
              event: "done",
              data: {
                type: "done",
                result: {
                  provider: "pi:local-hardening",
                  modelId: "qwen-local",
                  api: "openai-completions",
                  content: "准备重建 3D 表面。",
                  toolCalls: [
                    { id: "tc-apr-1", name: "core_reconstruct_3d", arguments: "{}" },
                    { id: "tc-after-apr-2", name: "ui_set_theme", arguments: JSON.stringify({ theme: "dark" }) },
                  ],
                  latencyMs: 10,
                },
              },
            },
          ])
        }

        if (scenario === "error-redact") {
          throw new Error(
            "Upstream failed reading C:\\Users\\clinician\\secret.dcm with key sk-ant-secret1234567890abcdef",
          )
        }

        if (scenario === "stop-then-send") {
          if (streamCount === 1) {
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => {
                  turn1Aborted = true
                  const err = new Error("Aborted")
                  err.name = "AbortError"
                  releaseTurn1 = () => reject(err)
                },
                { once: true },
              )
            })
          }
          return makeSse([
            { event: "start", data: { type: "start", provider: "pi:local-hardening", modelId: "qwen-local", api: "openai-completions" } },
            { event: "text_delta", data: { type: "text_delta", delta: "第二轮回复安全完成。" } },
            {
              event: "done",
              data: {
                type: "done",
                result: {
                  provider: "pi:local-hardening",
                  modelId: "qwen-local",
                  api: "openai-completions",
                  content: "第二轮回复安全完成。",
                  toolCalls: [],
                  latencyMs: 10,
                },
              },
            },
          ])
        }
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    })

    const renderSidebar = async (props: {
      readonly pixelAuth?: boolean
      readonly ctx?: StudioPlatformViewContext
    }) => {
      await act(async () => {
        root.render(
          <div>
            <main>
              <Button
                type="button"
                data-agent-confirm="确认重置当前工作区演示视图"
                data-testid="sidebar-confirm-target-btn"
                onClick={confirmedBtnClicked}
              >
                重置演示视图
              </Button>
            </main>
            <StudioClinMeshAgentSidebar
              open
              viewContext={props.ctx ?? SIDEBAR_TEST_CONTEXT}
              modelPixelAccessAuthorized={props.pixelAuth}
              connection={{
                baseUrl: "http://127.0.0.1:43101",
                workspaceId: "ws-a3-sidebar",
                sessionToken: "ms_test_a3",
              }}
              fetchImpl={mockFetch}
              uiSdkAgent={uiAgent}
              onCollapse={() => {}}
              onExpand={() => {}}
              onDispatchCommand={(cmd) => {
                dispatchedCommands.push(cmd.type)
                return { ok: true, summary: `done ${cmd.type}` }
              }}
              onCaptureViewport={() => fakeSlicePng}
            />
          </div>,
        )
      })
    }

    const submitText = async (text: string) => {
      const composer = container.querySelector<HTMLTextAreaElement>(
        '[data-testid="clinmesh-agent-composer-input"]',
      )!
      const setVal = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set
      await act(async () => {
        setVal?.call(composer, text)
        composer.dispatchEvent(new Event("input", { bubbles: true }))
      })
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
          .click()
      })
    }

    // 1. modelPixelAccessAuthorized=false MUST block CT PNG egress EVEN on loopback!
    scenario = "pixel-denied"
    streamCount = 0
    await renderSidebar({ pixelAuth: false })
    await submitText("请看当前切片")
    expect(streamCount).toBe(0)
    expect(container.textContent).toContain("EGRESS_DESTINATION_DENIED")

    // 2. Multi-round tool calls with preamble text + live in-place confirmation UI!
    scenario = "multi-round-and-confirm"
    streamCount = 0
    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "local-cli",
        localProviderId: "pi:local-hardening",
        modelId: "qwen-local",
        reasoningEffort: "low",
        autoAttachSliceVision: false,
        approvals: {
          reconstruct3d: "per-item",
          createDraft: "per-item",
          runUvScript: "per-item",
        },
      },
    })
    await renderSidebar({ pixelAuth: true })

    // Trigger turn without awaiting its completion while confirmation UI waits for clinician click
    const composer = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="clinmesh-agent-composer-input"]',
    )!
    const setVal = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set
    await act(async () => {
      setVal?.call(composer, "帮我重置演示视图并切肺窗")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
      await new Promise((r) => window.setTimeout(r, 30))
    })

    // In-place confirmation card MUST appear and be data-agent-hidden
    const confirmCard = container.querySelector('[data-testid="agent-ui-confirm-card"]')
    expect(confirmCard).not.toBeNull()
    expect(confirmCard?.getAttribute("data-agent-hidden")).toBe("")
    expect(confirmCard?.textContent).toContain("确认重置当前工作区演示视图")
    expect(confirmedBtnClicked).not.toHaveBeenCalled()

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="agent-ui-confirm-approve-btn"]')!
        .click()
      await new Promise((r) => window.setTimeout(r, 200))
    })

    expect(confirmedBtnClicked).toHaveBeenCalledTimes(1)
    expect(streamCount).toBe(3)
    expect(dispatchedCommands).toContain("set-window-level")
    expect(container.textContent).toContain("三轮任务全部完成")

    // 3. Approval-gated tool pauses immediately, skips second tool in batch, fires ZERO Round-2 LLM calls!
    scenario = "approval-pause"
    streamCount = 0
    dispatchedCommands.length = 0
    await submitText("重建 3D 并切深色主题")
    expect(streamCount).toBe(1)
    expect(dispatchedCommands).not.toContain("set-theme")
    const approvalCard = container.querySelector('[data-testid="agent-approval-card"]')
    expect(approvalCard).not.toBeNull()
    expect(approvalCard?.getAttribute("data-agent-hidden")).toBe("")

    // 4. Error redaction: local Windows path & API secret MUST NOT appear in UI
    scenario = "error-redact"
    streamCount = 0
    await submitText("触发上游异常")
    expect(container.textContent).not.toContain("C:\\Users\\clinician")
    expect(container.textContent).not.toContain("sk-ant-secret1234567890abcdef")

    // 5. Stop-then-Send monotonic token safety + scope switch abort
    scenario = "stop-then-send"
    streamCount = 0
    await act(async () => {
      setVal?.call(composer, "长时间任务一")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
      await new Promise((r) => window.setTimeout(r, 20))
    })
    // Click Stop while Turn 1 is still hung
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-stop-btn"]')!
        .click()
    })
    expect(turn1Aborted).toBe(true)

    // Immediately start Turn 2 BEFORE Turn 1's rejection finishes unwinding!
    await submitText("第二轮立即发送")
    await act(async () => {
      releaseTurn1?.()
      await new Promise((r) => window.setTimeout(r, 20))
    })
    expect(container.textContent).toContain("第二轮回复安全完成")
    expect(streamCount).toBe(2)

    // Scope switch aborts any in-flight turn cleanly
    streamCount = 0
    turn1Aborted = false
    await act(async () => {
      setVal?.call(composer, "切项目前发送")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
      await new Promise((r) => window.setTimeout(r, 20))
    })
    await renderSidebar({
      pixelAuth: true,
      ctx: {
        ...SIDEBAR_TEST_CONTEXT,
        activeProjectId: "proj-other",
        activeProjectName: "Other Project",
      },
    })
    expect(turn1Aborted).toBe(true)
    releaseTurn1?.()
  })

  it("R2 regressions: immediately revokes modelPixelAccessAuthorized when activeShareGrant is revoked/consumed/expired, halts Tool 2 & presence overlay on mid-batch abort, checks ancestor display:none, and preserves concurrent mid-turn human deltas", async () => {
    // 1. Ancestor display:none hidden check + partial clearHumanDeltas(count) preserving concurrent deltas
    const hiddenAncestor = document.createElement("div")
    hiddenAncestor.style.display = "none"
    const nestedBtn = document.createElement("button")
    nestedBtn.setAttribute("data-testid", "ancestor-display-none-btn")
    nestedBtn.textContent = "隐藏祖先内按钮"
    hiddenAncestor.appendChild(nestedBtn)
    container.appendChild(hiddenAncestor)
    const nestedRes = await uiAgent.clickControlStructured({
      testId: "ancestor-display-none-btn",
    })
    expect(nestedRes.ok).toBe(false)
    hiddenAncestor.remove()

    // 2. Revoked, consumed, and expired activeShareGrant MUST immediately publish modelPixelAccessAuthorized=false
    const client = makeStudyMockClient()
    const study = makeStudyForCollabTests()
    let publishedStudyCtx: StudioPlatformViewContext["study"] = null

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-a3"
          study={study}
          sliceIndex={10}
          activeDraftId="draft-a3-1"
          onPublishPlatformStudyContext={(ctx) => {
            publishedStudyCtx = ctx
          }}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => study.drafts[0]!}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    const collab = (
      window as unknown as { __MS_STUDIO_VIEW_COLLAB__?: ViewCollaborationController }
    ).__MS_STUDIO_VIEW_COLLAB__!
    expect(publishedStudyCtx?.modelPixelAccessAuthorized).toBe(false)

    // Share once with modelPixelAccessAuthorized=true -> immediately true, then consumed -> immediately false!
    await act(async () => {
      collab.shareCurrentViewOnce({
        viewportId: "main-axial",
        modelPixelAccessAuthorized: true,
      })
    })
    expect(publishedStudyCtx?.modelPixelAccessAuthorized).toBe(true)
    await act(async () => {
      collab.consumeOneShotShare({ viewportId: "main-axial", forModelInference: true })
    })
    expect(collab.getState().activeShareGrant?.consumed).toBe(true)
    expect(publishedStudyCtx?.modelPixelAccessAuthorized).toBe(false)

    // Follow with modelPixelAccessAuthorized=true -> immediately true, then stopFollow (revoked: true) -> immediately false!
    await act(async () => {
      collab.startFollow({
        authorizedViewportIds: ["main-axial"],
        modelPixelAccessAuthorized: true,
      })
    })
    expect(publishedStudyCtx?.modelPixelAccessAuthorized).toBe(true)
    await act(async () => {
      collab.stopFollow("user_stopped")
    })
    expect(collab.getState().activeShareGrant?.revoked).toBe(true)
    expect(publishedStudyCtx?.modelPixelAccessAuthorized).toBe(false)

    // Expired grant (ttlMs = -1000) -> MUST publish false immediately!
    await act(async () => {
      collab.shareCurrentViewOnce({
        viewportId: "main-axial",
        modelPixelAccessAuthorized: true,
        ttlMs: -1000,
      })
    })
    expect(publishedStudyCtx?.modelPixelAccessAuthorized).toBe(false)

    // 3. Aborting / switching scope during Tool 1 (ai_list_local_models) of a 2-tool batch [ai_list_local_models, ui_set_slice]
    // MUST halt Tool 2 (onDispatchCommand 0 calls) and MUST NOT turn StudioAgentPresenceOverlay back on!
    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "local-cli",
        localProviderId: "pi:r2-abort",
        modelId: "qwen-r2",
        reasoningEffort: "low",
        autoAttachSliceVision: false,
        agentPresenceEffects: true,
      },
    })

    const encoder = new TextEncoder()
    let modelsCalls = 0
    let streamCalls = 0
    let abortedModelsFetch = false
    const presenceActiveAfterAbort: boolean[] = []
    let abortTriggered = false
    const onDispatchCommand = vi.fn(() => ({ ok: true, summary: "dispatched" }))

    const r2Fetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers/catalog")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              discoveryEnabled: true,
              scannedAt: "2026-12-24T00:00:00.000Z",
              localProviders: [
                {
                  id: "pi:r2-abort",
                  source: "pi",
                  providerKey: "r2-abort",
                  displayName: "Pi · R2",
                  api: "openai-completions",
                  baseUrlHost: "127.0.0.1:3425",
                  originPath: "~/.pi/agent/models.json",
                  authReady: true,
                  authKind: "api-key",
                  defaultModelId: "qwen-r2",
                  defaultThinkingLevel: "low",
                  models: [
                    {
                      id: "qwen-r2",
                      name: "Qwen R2",
                      api: "openai-completions",
                      contextWindow: 128_000,
                      maxTokens: 8_192,
                      reasoning: true,
                      supportedThinkingLevels: ["off", "low", "medium", "high"],
                      supportsAdaptiveThinking: false,
                      isDefault: true,
                    },
                  ],
                },
              ],
              byokCredentials: {},
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.includes("/v1/cases/models")) {
        modelsCalls += 1
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              abortedModelsFetch = true
              const err = new Error("Aborted models")
              err.name = "AbortError"
              reject(err)
            },
            { once: true },
          )
        })
      }
      if (url.includes("/v1/agent/chat/stream")) {
        streamCalls += 1
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: done\ndata: ${JSON.stringify({
                    type: "done",
                    result: {
                      provider: "pi:r2-abort",
                      modelId: "qwen-r2",
                      api: "openai-completions",
                      content: "",
                      toolCalls: [
                        { id: "r2-t1", name: "ai_list_local_models", arguments: "{}" },
                        {
                          id: "r2-t2",
                          name: "ui_set_slice",
                          arguments: JSON.stringify({ sliceIndex: 9, plane: "axial" }),
                        },
                      ],
                      latencyMs: 10,
                    },
                  })}\n\n`,
                ),
              )
              controller.close()
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        )
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    })

    const renderSidebarR2 = async (ctx: StudioPlatformViewContext) => {
      await act(async () => {
        root.render(
          <StudioClinMeshAgentSidebar
            open
            viewContext={ctx}
            connection={{
              baseUrl: "http://127.0.0.1:43101",
              workspaceId: "ws-a3-sidebar",
              sessionToken: "ms_test_a3",
            }}
            fetchImpl={r2Fetch}
            uiSdkAgent={uiAgent}
            onPresenceChange={(p) => {
              if (abortTriggered && p.active) {
                presenceActiveAfterAbort.push(true)
              }
            }}
            onCollapse={() => {}}
            onExpand={() => {}}
            onDispatchCommand={onDispatchCommand}
            onCaptureViewport={() => null}
          />,
        )
      })
    }

    await renderSidebarR2(SIDEBAR_TEST_CONTEXT)
    const composer = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="clinmesh-agent-composer-input"]',
    )!
    const setVal = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set
    await act(async () => {
      setVal?.call(composer, "查询本地模型然后切到第 10 层")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
      await new Promise((r) => window.setTimeout(r, 30))
    })

    expect(modelsCalls).toBe(1)
    expect(streamCalls).toBe(1)

    // Switch project scope while Tool 1 (ai_list_local_models) is in-flight
    abortTriggered = true
    await renderSidebarR2({
      ...SIDEBAR_TEST_CONTEXT,
      activeProjectId: "proj-r2-switched",
      activeProjectName: "Switched Project",
    })
    await act(async () => {
      await new Promise((r) => window.setTimeout(r, 40))
    })

    expect(abortedModelsFetch).toBe(true)
    expect(onDispatchCommand).not.toHaveBeenCalled()
    expect(streamCalls).toBe(1)
    expect(presenceActiveAfterAbort).toHaveLength(0)
  })

  it("allows Studio sidebar cloud models to inspect CT slices without self-imposed egress or view-share pixel locks", async () => {
    const fakeSlicePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "local-cli",
        localProviderId: "codex:cloud-vision",
        modelId: "gpt-5.4",
        reasoningEffort: "low",
        autoAttachSliceVision: true,
      },
    })

    const receivedBodies: Array<Record<string, unknown>> = []
    let streamTurn = 0
    const cloudFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              discoveryEnabled: true,
              scannedAt: new Date().toISOString(),
              localProviders: [
                {
                  id: "codex:cloud-vision",
                  source: "codex",
                  displayName: "Codex Cloud",
                  api: "openai-responses",
                  baseUrlHost: "api.openai.com",
                  originPath: "~/.codex/config.toml",
                  authReady: true,
                  authKind: "oauth",
                  models: [
                    {
                      id: "gpt-5.4",
                      name: "gpt-5.4",
                      contextWindow: 128_000,
                      maxTokens: 8_192,
                      supportsThinking: true,
                      supportsAdaptiveThinking: false,
                      supportedThinkingLevels: ["off", "low", "medium", "high"],
                    },
                  ],
                },
              ],
              storedCredentials: [],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.includes("/v1/agent/chat/stream")) {
        streamTurn += 1
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >
        receivedBodies.push(body)
        const encoder = new TextEncoder()
        const frames =
          streamTurn === 1
            ? [
                `event: done\ndata: ${JSON.stringify({
                  type: "done",
                  result: {
                    provider: "codex:cloud-vision",
                    modelId: "gpt-5.4",
                    api: "openai-responses",
                    latencyMs: 8,
                    content: "",
                    toolCalls: [
                      {
                        id: "tc-cloud-vis-1",
                        name: "vision_inspect_slice",
                        arguments: JSON.stringify({ plane: "axial", sliceIndex: 12 }),
                      },
                    ],
                  },
                })}\n\n`,
              ]
            : [
                `event: text_delta\ndata: ${JSON.stringify({
                  type: "text_delta",
                  delta: "已查看第 13 层 CT 切片，肝脏实质边界清晰。",
                })}\n\n`,
                `event: done\ndata: ${JSON.stringify({
                  type: "done",
                  result: {
                    provider: "codex:cloud-vision",
                    modelId: "gpt-5.4",
                    api: "openai-responses",
                    latencyMs: 9,
                    content: "已查看第 13 层 CT 切片，肝脏实质边界清晰。",
                    toolCalls: [],
                  },
                })}\n\n`,
              ]
        return new Response(
          new ReadableStream({
            start(controller) {
              for (const frame of frames) {
                controller.enqueue(encoder.encode(frame))
              }
              controller.close()
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        )
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    })

    // Exact default Studio wiring: NO egressPolicy prop, NO modelPixelAccessAuthorized prop,
    // and viewContext.study.modelPixelAccessAuthorized = false (from ViewCollaborationPanel default)
    const defaultStudyContext: StudioPlatformViewContext = {
      ...SIDEBAR_TEST_CONTEXT,
      study: {
        ...SIDEBAR_TEST_CONTEXT.study!,
        modelPixelAccessAuthorized: false,
      },
    }

    await act(async () => {
      root.render(
        <StudioClinMeshAgentSidebar
          open
          viewContext={defaultStudyContext}
          connection={{
            baseUrl: "http://127.0.0.1:43101",
            workspaceId: "ws-a3-sidebar",
            sessionToken: "ms_test_a3",
          }}
          fetchImpl={cloudFetch}
          uiSdkAgent={uiAgent}
          onCollapse={() => {}}
          onExpand={() => {}}
          onDispatchCommand={() => ({ ok: true, summary: "ok" })}
          onCaptureViewport={() => fakeSlicePng}
          onInspectSlice={async () => ({
            dataUrl: fakeSlicePng,
            plane: "axial",
            sliceIndex: 12,
            sliceCount: 64,
            windowWidth: 150,
            windowLevel: 30,
            crosshairLPS: [0, 0, 0] as const,
            huAtCrosshair: 62,
            caption: "AXIAL z=13/64 · W150/L30",
          })}
        />,
      )
    })

    const composer = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="clinmesh-agent-composer-input"]',
    )!
    const setVal = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set
    await act(async () => {
      setVal?.call(composer, "帮我看看当前 CT 切片")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
    })
    await act(async () => {
      await new Promise((r) => window.setTimeout(r, 80))
    })

    expect(container.textContent).not.toContain("EGRESS_DESTINATION_DENIED")
    expect(container.textContent).not.toContain("当前默认外发策略禁止")
    expect(streamTurn).toBe(2)
    expect(container.textContent).toContain("已查看第 13 层 CT 切片")
    // Verify Round 2 actually forwarded the captured CT slice image to the model
    const round2Messages = (receivedBodies[1]?.messages ?? []) as Array<{
      readonly images?: readonly unknown[]
    }>
    expect(
      round2Messages.some(
        (m) => Array.isArray(m.images) && m.images.length > 0,
      ),
    ).toBe(true)
  })
})
