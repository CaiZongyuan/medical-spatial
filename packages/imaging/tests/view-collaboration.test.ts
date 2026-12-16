import { describe, expect, it } from "vitest"
import {
  ViewCollaborationController,
  type AgentObservationFrame,
  type ObservationAnchorTarget,
  type ViewportCameraState,
} from "../src/index.js"

function makeUserView(overrides?: Partial<ViewportCameraState>): ViewportCameraState {
  return {
    viewportId: "main-axial",
    plane: "axial",
    sliceIndex: 22,
    worldCrosshairLPS: [12.5, -18.0, 55.0],
    windowWidth: 400,
    windowLevel: 40,
    zoom: 1.5,
    panPx: [12, -8],
    viewportRevision: 1,
    volume: { id: "vol-ct-liver", revision: 1 },
    segmentation: { id: "seg-liver", revision: 2 },
    visibleSegmentIds: ["seg-1-liver", "seg-5-tumor"],
    frameId: "frame-patient-lps-01",
    originLPS: [-100, -100, 55.0],
    stepULPS: [1.0, 0, 0],
    stepVLPS: [0, 1.0, 0],
    widthPx: 256,
    heightPx: 256,
    ...overrides,
  }
}

function makeAgentFrame(
  overrides?: Partial<AgentObservationFrame>,
): AgentObservationFrame {
  return {
    observationId: "obs-agent-001",
    runId: "run-ms43-01",
    sessionId: "sess-ui-01",
    workspaceId: "ws-ms43",
    projectId: "proj-ms43-a",
    studyId: "study-liver-01",
    viewportId: "main-axial",
    sequence: 1,
    status: "completed",
    plane: "axial",
    sliceIndex: 14,
    coveredSliceIndices: [12, 13, 14, 15, 16],
    worldAnchorLPS: [18.0, -24.0, 35.0],
    windowWidth: 350,
    windowLevel: 50,
    volume: { id: "vol-ct-liver", revision: 1 },
    segmentation: { id: "seg-liver", revision: 2 },
    capturedAt: "2026-12-16T12:00:00.000Z",
    ...overrides,
  }
}

describe("MS-43 (UX-01.a) ViewCollaborationController state machine", () => {
  it("AC1: keeps user primary viewport (z=22), camera, and active stroke 100% untouched during independent Agent observation (z=12..16)", () => {
    const appliedCalls: Array<{ viewportId: string; slice: number; reason: string }> = []
    const controller = new ViewCollaborationController({
      workspaceId: "ws-ms43",
      projectId: "proj-ms43-a",
      studyId: "study-liver-01",
      sessionId: "sess-ui-01",
      availableViewportIds: ["main-axial", "coronal", "sagittal"],
      initialUserView: makeUserView({ sliceIndex: 22 }),
      onApplyViewport: (viewportId, nextView, reason) => {
        appliedCalls.push({ viewportId, slice: nextView.sliceIndex, reason })
      },
    })

    controller.setActivelyDrawing(true)

    const res = controller.receiveAgentObservation(
      makeAgentFrame({
        sequence: 1,
        sliceIndex: 14,
        coveredSliceIndices: [12, 13, 14, 15, 16],
        status: "completed",
      }),
    )

    expect(res).toEqual({ applied: false, reason: "INDEPENDENT_MODE" })
    expect(appliedCalls).toHaveLength(0)

    const state = controller.getState()
    expect(state.mode).toBe("independent")
    expect(state.authorizationBadge).toBe("independent")
    expect(state.userView.sliceIndex).toBe(22)
    expect(state.userView.zoom).toBe(1.5)
    expect(state.userView.panPx).toEqual([12, -8])
    expect(state.userView.windowWidth).toBe(400)
    expect(state.userView.windowLevel).toBe(40)
    expect(state.userView.viewportRevision).toBe(1)
    expect(state.isActivelyDrawing).toBe(true)

    // Sidebar readout reflects Agent's independent slices z=12..16
    expect(state.agentIndependentObservation.active).toBe(true)
    expect(state.agentIndependentObservation.sliceIndex).toBe(14)
    expect(state.agentIndependentObservation.coveredSliceIndices).toEqual([
      12, 13, 14, 15, 16,
    ])
    expect(state.agentIndependentObservation.label).toContain("12–16")
  })

  it("AC1: shareCurrentViewOnce captures render-layer-only single viewportRevision, consumes once, blocks 2nd capture, and checks model pixel access independently", () => {
    let clock = Date.parse("2026-12-16T12:00:00.000Z")
    const controller = new ViewCollaborationController({
      workspaceId: "ws-ms43",
      projectId: "proj-ms43-a",
      studyId: "study-liver-01",
      sessionId: "sess-ui-01",
      availableViewportIds: ["main-axial", "coronal"],
      initialUserView: makeUserView({ sliceIndex: 22, viewportRevision: 5 }),
      nowMs: () => clock,
      captureRenderLayer: () => ({
        imagePngBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        widthPx: 256,
        heightPx: 256,
        renderLayerOnly: true,
      }),
    })

    // Share once WITHOUT model pixel access
    const shared = controller.shareCurrentViewOnce({
      viewportId: "main-axial",
      modelPixelAccessAuthorized: false,
    })
    expect(shared.ok).toBe(true)
    if (!shared.ok) return

    expect(shared.grant.mode).toBe("share_once")
    expect(shared.grant.allowEditWrite).toBe(false)
    expect(shared.grant.allowedViewportRevision).toBe(5)
    expect(shared.grant.modelPixelAccessAuthorized).toBe(false)
    expect(shared.snapshot.renderLayerOnly).toBe(true)
    expect(shared.snapshot.excludedUiChrome).toEqual(
      expect.arrayContaining([
        "activity_bar",
        "virtual_cursor",
        "hover_tooltips",
        "agent_presence_overlay",
      ]),
    )
    expect(controller.getState().authorizationBadge).toBe("shared_once")

    // Unauthorized viewport rejected
    const badVp = controller.consumeOneShotShare({ viewportId: "coronal" })
    expect(badVp.ok).toBe(false)
    if (!badVp.ok) {
      expect(badVp.code).toBe("PERMISSION_DENIED")
    }

    // Independent model pixel access denied when modelPixelAccessAuthorized=false
    const deniedModel = controller.consumeOneShotShare({
      viewportId: "main-axial",
      forModelInference: true,
    })
    expect(deniedModel.ok).toBe(false)
    if (!deniedModel.ok) {
      expect(deniedModel.code).toBe("MODEL_PIXEL_ACCESS_DENIED")
    }

    // Normal capture succeeds ONCE and consumes grant immediately
    const firstConsume = controller.consumeOneShotShare({
      viewportId: "main-axial",
      expectedViewportRevision: 5,
    })
    expect(firstConsume.ok).toBe(true)
    if (firstConsume.ok) {
      expect(firstConsume.grantConsumed).toBe(true)
      expect(firstConsume.snapshot.viewportRevision).toBe(5)
      expect(firstConsume.snapshot.sliceIndex).toBe(22)
    }
    expect(controller.getState().authorizationBadge).toBe("independent")

    // 2nd capture without re-grant MUST fail with VIEW_SHARE_EXPIRED_OR_CONSUMED
    const secondConsume = controller.consumeOneShotShare({
      viewportId: "main-axial",
    })
    expect(secondConsume.ok).toBe(false)
    if (!secondConsume.ok) {
      expect(secondConsume.code).toBe("VIEW_SHARE_EXPIRED_OR_CONSUMED")
    }

    // Subsequent user scroll advances viewportRevision and does NOT auto-send
    controller.handleManualUserInteraction("manual_scroll", { sliceIndex: 23 })
    expect(controller.getState().userView.viewportRevision).toBe(6)
    expect(controller.getState().authorizationBadge).toBe("independent")
    const afterScroll = controller.consumeOneShotShare({
      expectedViewportRevision: 6,
    })
    expect(afterScroll.ok).toBe(false)
    if (!afterScroll.ok) {
      expect(afterScroll.code).toBe("VIEW_SHARE_EXPIRED_OR_CONSUMED")
    }

    // Re-share WITH explicit model pixel access + destination allowlist
    const sharedForModel = controller.shareCurrentViewOnce({
      viewportId: "main-axial",
      modelPixelAccessAuthorized: true,
      allowedModelDestinations: ["local-vlm"],
    })
    expect(sharedForModel.ok).toBe(true)

    const wrongDest = controller.consumeOneShotShare({
      forModelInference: true,
      modelDestination: "untrusted-cloud",
    })
    expect(wrongDest.ok).toBe(false)
    if (!wrongDest.ok) {
      expect(wrongDest.code).toBe("MODEL_PIXEL_ACCESS_DENIED")
    }

    const okDest = controller.consumeOneShotShare({
      forModelInference: true,
      modelDestination: "local-vlm",
    })
    expect(okDest.ok).toBe(true)

    // TTL expiry check
    const expiring = controller.shareCurrentViewOnce({ ttlMs: 5_000 })
    expect(expiring.ok).toBe(true)
    clock += 6_000
    const expiredConsume = controller.consumeOneShotShare()
    expect(expiredConsume.ok).toBe(false)
    if (!expiredConsume.ok) {
      expect(expiredConsume.code).toBe("VIEW_SHARE_EXPIRED_OR_CONSUMED")
    }
  })

  it("AC2 & AC3: focusObservationAnchor defers during active stroke, prompts historical view on stale revision, and restores exact prior view", () => {
    const applied: Array<{ slice: number; reason: string }> = []
    const controller = new ViewCollaborationController({
      workspaceId: "ws-ms43",
      projectId: "proj-ms43-a",
      studyId: "study-liver-01",
      sessionId: "sess-ui-01",
      availableViewportIds: ["main-axial", "coronal"],
      initialUserView: makeUserView({
        sliceIndex: 22,
        zoom: 1.75,
        panPx: [20, -14],
        windowWidth: 420,
        windowLevel: 45,
        segmentation: { id: "seg-liver", revision: 2 },
      }),
      onApplyViewport: (_vp, nextView, reason) => {
        applied.push({ slice: nextView.sliceIndex, reason })
      },
    })

    const currentRevAnchor: ObservationAnchorTarget = {
      anchorId: "anc-z14",
      plane: "axial",
      sliceIndex: 14,
      worldLPS: [18.0, -24.0, 35.0],
      windowWidth: 350,
      windowLevel: 50,
      pinnedVolume: { id: "vol-ct-liver", revision: 1 },
      pinnedSegmentation: { id: "seg-liver", revision: 2 },
    }

    // 1. Defer during active stroke
    controller.setActivelyDrawing(true)
    const deferred = controller.focusObservationAnchor(currentRevAnchor)
    expect(deferred.status).toBe("deferred_during_stroke")
    expect(controller.getState().userView.sliceIndex).toBe(22)
    expect(applied).toHaveLength(0)

    // 2. Finishing stroke automatically executes deferred focus & saves prior view (z=22)
    const afterStroke = controller.setActivelyDrawing(false)
    expect(afterStroke?.status).toBe("focused")
    expect(controller.getState().userView.sliceIndex).toBe(14)
    expect(controller.getState().savedReturnView?.view.sliceIndex).toBe(22)
    expect(controller.getState().mode).toBe("independent")

    // 3. Return to previous view restores EXACT prior slice, zoom, pan, WL
    const ret = controller.returnToPreviousView()
    expect(ret.ok).toBe(true)
    if (ret.ok) {
      expect(ret.restoredView.sliceIndex).toBe(22)
      expect(ret.restoredView.zoom).toBe(1.75)
      expect(ret.restoredView.panPx).toEqual([20, -14])
      expect(ret.restoredView.windowWidth).toBe(420)
      expect(ret.restoredView.windowLevel).toBe(45)
    }

    // 4. Stale pinned revision guard (anchor @1 vs active @2 -> prompt historical instead of silent jump!)
    const staleAnchor: ObservationAnchorTarget = {
      anchorId: "anc-stale-r1",
      plane: "axial",
      sliceIndex: 12,
      worldLPS: [15.0, -20.0, 30.0],
      pinnedVolume: { id: "vol-ct-liver", revision: 1 },
      pinnedSegmentation: { id: "seg-liver", revision: 1 },
    }
    const staleRes = controller.focusObservationAnchor(staleAnchor)
    expect(staleRes.status).toBe("stale_revision_prompt")
    if (staleRes.status === "stale_revision_prompt") {
      expect(staleRes.prompt.action).toBe("view_historical")
      expect(staleRes.prompt.anchorRevision).toBe(1)
      expect(staleRes.prompt.currentRevision).toBe(2)
    }
    // Viewport MUST NOT have moved yet!
    expect(controller.getState().userView.sliceIndex).toBe(22)

    // User intentionally confirms historical inspection
    const histRes = controller.confirmHistoricalFocus()
    expect(histRes?.status).toBe("focused")
    expect(controller.getState().userView.sliceIndex).toBe(12)
    expect(controller.getState().historicalInspectionRef).toEqual({
      id: "seg-liver",
      revision: 1,
    })
    expect(controller.getState().savedReturnView?.view.sliceIndex).toBe(22)

    // Returning restores exact prior active view and clears historical ref
    const retAfterHist = controller.returnToPreviousView()
    expect(retAfterHist.ok).toBe(true)
    expect(controller.getState().userView.sliceIndex).toBe(22)
    expect(controller.getState().historicalInspectionRef).toBeNull()
  })

  it("AC2: follow mode syncs only authorized viewport & completed observations; scroll/drag/draw immediately take over while keeping return-to-previous", () => {
    const controller = new ViewCollaborationController({
      workspaceId: "ws-ms43",
      projectId: "proj-ms43-a",
      studyId: "study-liver-01",
      sessionId: "sess-ui-01",
      availableViewportIds: ["main-axial", "coronal", "sagittal"],
      initialUserView: makeUserView({ sliceIndex: 22 }),
    })

    const started = controller.startFollow({
      authorizedViewportIds: ["main-axial"],
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect(controller.getState().mode).toBe("following")
    expect(controller.getState().authorizationBadge).toBe("following_agent")
    expect(started.grant.allowEditWrite).toBe(false)

    // In-progress frame MUST NOT move viewport
    const inProg = controller.receiveAgentObservation(
      makeAgentFrame({
        sequence: 2,
        bindingEpoch: started.bindingEpoch,
        status: "in_progress",
        sliceIndex: 13,
      }),
    )
    expect(inProg).toEqual({ applied: false, reason: "OBSERVATION_INCOMPLETE" })
    expect(controller.getState().userView.sliceIndex).toBe(22)

    // Unauthorized viewport ("coronal") MUST NOT move viewport
    const unauthVp = controller.receiveAgentObservation(
      makeAgentFrame({
        sequence: 3,
        bindingEpoch: started.bindingEpoch,
        status: "completed",
        viewportId: "coronal",
        plane: "coronal",
        sliceIndex: 40,
      }),
    )
    expect(unauthVp).toEqual({ applied: false, reason: "UNAUTHORIZED_VIEWPORT" })
    expect(controller.getState().userView.sliceIndex).toBe(22)

    // Completed frame on authorized viewport ("main-axial") DOES sync
    const okFrame = controller.receiveAgentObservation(
      makeAgentFrame({
        sequence: 4,
        bindingEpoch: started.bindingEpoch,
        status: "completed",
        viewportId: "main-axial",
        sliceIndex: 15,
      }),
    )
    expect(okFrame.applied).toBe(true)
    expect(controller.getState().userView.sliceIndex).toBe(15)

    // Test manual takeover via SCROLL -> immediate exit, keeps savedReturnView (z=22)
    const takeoverScroll = controller.handleManualUserInteraction("manual_scroll", {
      sliceIndex: 16,
    })
    expect(takeoverScroll.tookOverFromFollow).toBe(true)
    expect(controller.getState().mode).toBe("independent")
    expect(controller.getState().authorizationBadge).toBe("manual_takeover")
    expect(controller.getState().lastTakeoverReason).toBe("manual_scroll")
    expect(controller.getState().savedReturnView?.view.sliceIndex).toBe(22)

    // Late frame from the old follow epoch is dropped!
    const lateAfterScroll = controller.receiveAgentObservation(
      makeAgentFrame({
        sequence: 5,
        bindingEpoch: started.bindingEpoch,
        status: "completed",
        sliceIndex: 12,
      }),
    )
    expect(lateAfterScroll).toEqual({ applied: false, reason: "LATE_FRAME_EPOCH" })
    expect(controller.getState().userView.sliceIndex).toBe(16)
    expect(controller.getState().droppedLateFrameCount).toBe(1)

    // Return to previous view STILL works after manual takeover!
    const ret = controller.returnToPreviousView()
    expect(ret.ok).toBe(true)
    expect(controller.getState().userView.sliceIndex).toBe(22)

    // Verify manual DRAG and manual DRAW also immediately take over
    const f2 = controller.startFollow({ authorizedViewportIds: ["main-axial"] })
    expect(f2.ok).toBe(true)
    const takeoverDrag = controller.handleManualUserInteraction("manual_drag", {
      panPx: [40, 10],
    })
    expect(takeoverDrag.tookOverFromFollow).toBe(true)
    expect(controller.getState().lastTakeoverReason).toBe("manual_drag")
    expect(controller.getState().savedReturnView?.view.sliceIndex).toBe(22)

    const f3 = controller.startFollow({ authorizedViewportIds: ["main-axial"] })
    expect(f3.ok).toBe(true)
    controller.setActivelyDrawing(true)
    expect(controller.getState().mode).toBe("independent")
    expect(controller.getState().authorizationBadge).toBe("manual_takeover")
    expect(controller.getState().lastTakeoverReason).toBe("manual_draw")
    expect(controller.getState().isActivelyDrawing).toBe(true)
    expect(controller.getState().savedReturnView?.view.sliceIndex).toBe(22)
  })

  it("AC3: automatically unbinds follow on study/project/session switch, disconnect, auth expiry, revoke, and run stop, ignoring all late frames", () => {
    let clock = Date.parse("2026-12-16T12:00:00.000Z")
    const controller = new ViewCollaborationController({
      workspaceId: "ws-ms43",
      projectId: "proj-ms43-a",
      studyId: "study-a",
      sessionId: "sess-a",
      availableViewportIds: ["main-axial"],
      initialUserView: makeUserView({ sliceIndex: 22 }),
      nowMs: () => clock,
    })

    // 1. Authorization expiry unbinds & drops late frame
    const s1 = controller.startFollow({ ttlMs: 10_000 })
    expect(s1.ok).toBe(true)
    clock += 15_000
    const expFrame = controller.receiveAgentObservation(
      makeAgentFrame({
        studyId: "study-a",
        sessionId: "sess-a",
        sequence: 10,
        bindingEpoch: s1.ok ? s1.bindingEpoch : 0,
        sliceIndex: 12,
      }),
    )
    expect(expFrame).toEqual({ applied: false, reason: "AUTHORIZATION_EXPIRED" })
    expect(controller.getState().mode).toBe("independent")
    expect(controller.getState().lastUnbindReason).toBe("authorization_expired")
    expect(controller.getState().userView.sliceIndex).toBe(22)

    // 2. Run stopped unbinds & drops late frame
    const s2 = controller.startFollow()
    expect(s2.ok).toBe(true)
    controller.handleRunStopped()
    expect(controller.getState().mode).toBe("independent")
    expect(controller.getState().lastUnbindReason).toBe("run_stopped")
    const lateRun = controller.receiveAgentObservation(
      makeAgentFrame({
        studyId: "study-a",
        sessionId: "sess-a",
        sequence: 11,
        bindingEpoch: s2.ok ? s2.bindingEpoch : 0,
        sliceIndex: 13,
      }),
    )
    expect(lateRun).toEqual({ applied: false, reason: "LATE_FRAME_EPOCH" })

    // 3. Disconnect unbinds, marks session_disconnected; reconnect stays independent
    const s3 = controller.startFollow()
    expect(s3.ok).toBe(true)
    controller.handleDisconnect()
    expect(controller.getState().sessionConnected).toBe(false)
    expect(controller.getState().authorizationBadge).toBe("session_disconnected")
    expect(controller.getState().lastUnbindReason).toBe("session_disconnected")
    expect(controller.shareCurrentViewOnce().ok).toBe(false)
    expect(controller.startFollow().ok).toBe(false)

    controller.handleReconnect("sess-a-reconnected")
    expect(controller.getState().sessionConnected).toBe(true)
    expect(controller.getState().mode).toBe("independent")
    expect(controller.getState().authorizationBadge).toBe("independent")

    // 4. Session switch unbinds
    const s4 = controller.startFollow()
    expect(s4.ok).toBe(true)
    controller.handleSessionSwitch("sess-b")
    expect(controller.getState().mode).toBe("independent")
    expect(controller.getState().lastUnbindReason).toBe("session_switched")

    // 5. Study switch unbinds & drops cross-study late frame
    const s5 = controller.startFollow()
    expect(s5.ok).toBe(true)
    controller.handleStudySwitch({
      studyId: "study-b",
      volume: { id: "vol-study-b", revision: 1 },
      sliceIndex: 5,
    })
    expect(controller.getState().mode).toBe("independent")
    expect(controller.getState().lastUnbindReason).toBe("study_switched")
    const crossStudy = controller.receiveAgentObservation(
      makeAgentFrame({
        studyId: "study-a",
        sessionId: "sess-b",
        sequence: 20,
        sliceIndex: 14,
      }),
    )
    expect(crossStudy).toEqual({ applied: false, reason: "SCOPE_MISMATCH" })
    expect(controller.getState().userView.sliceIndex).toBe(5)

    // 6. Project switch unbinds & drops cross-project late frame
    const s6 = controller.startFollow()
    expect(s6.ok).toBe(true)
    controller.handleProjectSwitch({
      projectId: "proj-ms43-b",
      studyId: "study-c",
      volume: { id: "vol-study-c", revision: 1 },
      sliceIndex: 8,
    })
    expect(controller.getState().mode).toBe("independent")
    expect(controller.getState().lastUnbindReason).toBe("project_switched")
    const crossProject = controller.receiveAgentObservation(
      makeAgentFrame({
        projectId: "proj-ms43-a",
        studyId: "study-b",
        sessionId: "sess-b",
        sequence: 21,
        sliceIndex: 14,
      }),
    )
    expect(crossProject).toEqual({ applied: false, reason: "SCOPE_MISMATCH" })
    expect(controller.getState().userView.sliceIndex).toBe(8)
  })
})
