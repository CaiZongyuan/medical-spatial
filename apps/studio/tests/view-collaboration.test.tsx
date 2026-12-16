// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ViewCollaborationController } from "@medical-spatial/imaging"
import { createClient } from "@medical-spatial/sdk"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import type { StudioStudyItem } from "../src/lib/studio-types.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA = "c".repeat(64)
const MOCK_TIME = "2026-12-16T12:00:00.000Z"

function make30SliceStudy(): StudioStudyItem {
  const nz = 30
  return {
    projectId: "proj-ms43-studio",
    projectName: "肝脏协同观察项目",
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
        frameId: "frame-ms43-studio",
        dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.4300",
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

function createStudioCollabMockFetch() {
  const shareRequests: Array<Record<string, unknown>> = []
  const registerRequests: Array<Record<string, unknown>> = []
  const revokeRequests: Array<Record<string, unknown>> = []
  const byteLength = 16 * 16 * 30 * 2

  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    })

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:44310")
    const method = (init?.method ?? "GET").toUpperCase()
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {}

    if (method === "POST" && /^\/v1\/view-sessions\/[^/]+\/register$/.test(url.pathname)) {
      registerRequests.push(body)
      return jsonRes({
        ok: true,
        operationId: "viewSession.register",
        data: {
          schemaVersion: 1,
          sessionId: url.pathname.split("/")[3],
          workspaceId: body.workspaceId,
          projectId: body.projectId,
          studyId: body.studyId,
          actorId: "studio-user",
          connected: true,
          viewportIds: body.viewportIds,
          activeViewportId: body.activeViewportId ?? "main-axial",
          registeredAt: MOCK_TIME,
          lastHeartbeatAt: MOCK_TIME,
          disconnectedAt: null,
          latestViewportRevisionByViewport: {},
          activeGrants: [],
        },
      })
    }

    if (method === "POST" && /^\/v1\/view-sessions\/[^/]+\/share$/.test(url.pathname)) {
      shareRequests.push(body)
      const grant = {
        schemaVersion: 1,
        grantId: `vsg-mock-${shareRequests.length}`,
        mode: body.mode ?? "share_once",
        workspaceId: body.workspaceId,
        projectId: body.projectId,
        studyId: body.studyId,
        sessionId: url.pathname.split("/")[3],
        viewportId: body.viewportId,
        authorizedViewportIds: body.authorizedViewportIds ?? [body.viewportId],
        allowedViewportRevision:
          (body.snapshot as { viewportRevision?: number } | undefined)?.viewportRevision ?? 1,
        expiresAt: "2026-12-16T12:05:00.000Z",
        createdAt: MOCK_TIME,
        grantedByActorId: "studio-user",
        consumedAt: null,
        revokedAt: null,
        status: "active",
        modelPixelAccessAuthorized: Boolean(body.modelPixelAccessAuthorized),
        allowedModelDestinations: [],
        allowEditWrite: false,
      }
      return jsonRes({
        ok: true,
        operationId: "viewSession.share",
        data: {
          session: {
            schemaVersion: 1,
            sessionId: url.pathname.split("/")[3],
            workspaceId: body.workspaceId,
            projectId: body.projectId,
            studyId: body.studyId,
            actorId: "studio-user",
            connected: true,
            viewportIds: ["main-axial", "coronal", "sagittal"],
            activeViewportId: "main-axial",
            registeredAt: MOCK_TIME,
            lastHeartbeatAt: MOCK_TIME,
            disconnectedAt: null,
            latestViewportRevisionByViewport: {},
            activeGrants: [grant],
          },
          grant,
        },
      })
    }

    if (method === "POST" && /^\/v1\/view-sessions\/[^/]+\/revoke$/.test(url.pathname)) {
      revokeRequests.push(body)
      return jsonRes({
        ok: true,
        operationId: "viewSession.revoke",
        data: {
          schemaVersion: 1,
          sessionId: url.pathname.split("/")[3],
          workspaceId: body.workspaceId,
          projectId: body.projectId,
          studyId: "vol-ct-liver-30",
          actorId: "studio-user",
          connected: true,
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

    if (method === "POST" && /^\/v1\/view-sessions\/[^/]+\/disconnect$/.test(url.pathname)) {
      return jsonRes({
        ok: true,
        operationId: "viewSession.disconnect",
        data: {
          schemaVersion: 1,
          sessionId: url.pathname.split("/")[3],
          workspaceId: body.workspaceId,
          projectId: body.projectId,
          studyId: "vol-ct-liver-30",
          actorId: "studio-user",
          connected: false,
          viewportIds: ["main-axial", "coronal", "sagittal"],
          activeViewportId: "main-axial",
          registeredAt: MOCK_TIME,
          lastHeartbeatAt: MOCK_TIME,
          disconnectedAt: MOCK_TIME,
          latestViewportRevisionByViewport: {},
          activeGrants: [],
        },
      })
    }

    if (method === "GET" && /^\/v1\/assets\//.test(url.pathname)) {
      return new Response(new Uint8Array(byteLength), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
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
            workspaceId: "ws-ms43-studio",
            projectId: "proj-ms43-studio",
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
            workspaceId: "ws-ms43-studio",
            project: {
              schemaVersion: 1,
              workspaceId: "ws-ms43-studio",
              projectId: "proj-ms43-studio",
              name: "肝脏协同观察项目",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            artifacts: [],
            totalCount: 0,
          },
        })
      }
    }

    return jsonRes({
      ok: false,
      error: {
        code: "RESOURCE_NOT_FOUND",
        message: "Mock endpoint not matched",
        retryable: false,
      },
    }, 404)
  }

  return { fetchImpl, shareRequests, registerRequests, revokeRequests }
}

describe("MS-43 Studio Workbench View Collaboration UI (User z=22 vs Agent z=12..16, Share Once, Focus, Follow & Manual Takeover)", () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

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

  it("renders side-by-side User z=22 vs Agent z=12..16 with zero focus theft, one-shot share, deferred focus during stroke, stale revision prompt, follow mode, instant manual takeover, and return-to-previous", async () => {
    const mock = createStudioCollabMockFetch()
    const client = createClient({
      baseUrl: "http://127.0.0.1:44310",
      workspaceId: "ws-ms43-studio",
      token: "ms_cli_ms43_studio_test",
      fetch: mock.fetchImpl,
    })
    const study = make30SliceStudy()
    const sliceHistory: number[] = []

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms43-studio"
          study={study}
          sliceIndex={22}
          activeDraftId={null}
          onSliceChange={(_p, _v, z) => {
            sliceHistory.push(z)
          }}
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
      __MS_STUDIO_VIEW_COLLAB__?: ViewCollaborationController
    }
    const collab = win.__MS_STUDIO_VIEW_COLLAB__!
    expect(collab).toBeDefined()

    // Verify user starts at Axial z=22
    const userStatus = () =>
      container.querySelector('[data-testid="collab-user-viewport-status"]')!
    const agentStatus = () =>
      container.querySelector('[data-testid="collab-agent-observation-status"]')!
    const authBadge = () =>
      container.querySelector('[data-testid="collab-auth-badge"]')!

    expect(userStatus().getAttribute("data-slice-index")).toBe("22")
    expect(authBadge().getAttribute("data-auth-state")).toBe("independent")

    // Focus an input to prove incoming Agent observations NEVER steal keyboard focus!
    const sceneInput = container.querySelector(
      '[data-testid="scene-name-input"]',
    ) as HTMLInputElement
    expect(sceneInput).not.toBeNull()
    sceneInput.focus()
    expect(document.activeElement).toBe(sceneInput)

    // 1. Agent independently observes slices z=12..16 (centered on z=14)
    await act(async () => {
      collab.receiveAgentObservation({
        observationId: "obs-montage-12-16",
        runId: "run-agent-43",
        workspaceId: "ws-ms43-studio",
        projectId: "proj-ms43-studio",
        studyId: "vol-ct-liver-30",
        viewportId: "main-axial",
        sequence: 1,
        status: "completed",
        plane: "axial",
        sliceIndex: 14,
        coveredSliceIndices: [12, 13, 14, 15, 16],
        worldAnchorLPS: [-92, -92, -15],
        volume: { id: "vol-ct-liver-30", revision: 1 },
        segmentation: { id: "seg-liver-30", revision: 2 },
      })
    })

    // User viewport MUST remain strictly at z=22; sidebar shows z=12–16; keyboard focus unchanged!
    expect(userStatus().getAttribute("data-slice-index")).toBe("22")
    expect(agentStatus().getAttribute("data-agent-covered-slices")).toBe("12,13,14,15,16")
    expect(agentStatus().textContent).toContain("z=12–16")
    expect(authBadge().getAttribute("data-auth-state")).toBe("independent")
    expect(document.activeElement).toBe(sceneInput)

    // 2. Click "Share Current View Once" -> renderLayerOnly=true, modelPixelAccessAuthorized=false
    const shareBtn = container.querySelector(
      '[data-testid="collab-share-once-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      shareBtn.click()
    })
    expect(authBadge().getAttribute("data-auth-state")).toBe("shared_once")
    expect(mock.shareRequests).toHaveLength(1)
    expect(mock.shareRequests[0]?.mode).toBe("share_once")
    expect(mock.shareRequests[0]?.modelPixelAccessAuthorized).toBe(false)
    const sentSnap = mock.shareRequests[0]?.snapshot as Record<string, unknown>
    expect(sentSnap.renderLayerOnly).toBe(true)
    expect(sentSnap.sliceIndex).toBe(22)

    // 3. Defer Focus Once during active stroke -> banner shown, user stays on z=22; stroke end jumps to z=14!
    await act(async () => {
      collab.setActivelyDrawing(true)
    })
    const focusBtn = container.querySelector(
      '[data-testid="collab-focus-once-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      focusBtn.click()
    })
    expect(
      container.querySelector('[data-testid="collab-deferred-focus-banner"]'),
    ).not.toBeNull()
    expect(userStatus().getAttribute("data-slice-index")).toBe("22")

    // Finish stroke -> deferred focus executes cleanly to z=14!
    await act(async () => {
      collab.setActivelyDrawing(false)
    })
    expect(userStatus().getAttribute("data-slice-index")).toBe("14")

    // Return to Previous View restores exact z=22!
    const returnBtn = () =>
      container.querySelector(
        '[data-testid="collab-return-previous-btn"]',
      ) as HTMLButtonElement
    expect(returnBtn().disabled).toBe(false)
    await act(async () => {
      returnBtn().click()
    })
    expect(userStatus().getAttribute("data-slice-index")).toBe("22")

    // 4. Stale revision prompt: Agent anchor pinned to seg@1 while active seg is seg@2
    await act(async () => {
      collab.receiveAgentObservation({
        observationId: "obs-stale-r1",
        runId: "run-agent-43",
        workspaceId: "ws-ms43-studio",
        projectId: "proj-ms43-studio",
        studyId: "vol-ct-liver-30",
        viewportId: "main-axial",
        sequence: 2,
        status: "completed",
        plane: "axial",
        sliceIndex: 12,
        coveredSliceIndices: [12, 13, 14, 15, 16],
        worldAnchorLPS: [-92, -92, -20],
        volume: { id: "vol-ct-liver-30", revision: 1 },
        segmentation: { id: "seg-liver-30", revision: 1 },
      })
    })
    await act(async () => {
      focusBtn.click()
    })
    // Viewport stays at z=22 and prompts historical inspection!
    expect(userStatus().getAttribute("data-slice-index")).toBe("22")
    const stalePrompt = container.querySelector(
      '[data-testid="collab-stale-revision-prompt"]',
    )
    expect(stalePrompt).not.toBeNull()
    expect(stalePrompt?.getAttribute("data-anchor-revision")).toBe("1")
    expect(stalePrompt?.getAttribute("data-current-revision")).toBe("2")

    // Confirm historical inspection -> jumps to z=12, then return restores z=22
    const viewHistBtn = container.querySelector(
      '[data-testid="collab-view-historical-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      viewHistBtn.click()
    })
    expect(userStatus().getAttribute("data-slice-index")).toBe("12")
    expect(
      container.querySelector('[data-testid="collab-historical-mode-banner"]'),
    ).not.toBeNull()
    await act(async () => {
      returnBtn().click()
    })
    expect(userStatus().getAttribute("data-slice-index")).toBe("22")

    // 5. Follow Mode -> authorized viewport follows completed frame (z=15),
    //    manual scroll (ArrowUp) IMMEDIATELY takes over, drops late frame, AND keeps Return to Previous View (z=22)!
    const followBtn = container.querySelector(
      '[data-testid="collab-follow-toggle-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      followBtn.click()
    })
    expect(authBadge().getAttribute("data-auth-state")).toBe("following_agent")
    const epochDuringFollow = collab.getState().bindingEpoch

    // Completed frame on main-axial z=15 syncs viewport
    await act(async () => {
      collab.receiveAgentObservation({
        observationId: "obs-follow-z15",
        runId: "run-agent-43",
        workspaceId: "ws-ms43-studio",
        projectId: "proj-ms43-studio",
        studyId: "vol-ct-liver-30",
        viewportId: "main-axial",
        sequence: 3,
        bindingEpoch: epochDuringFollow,
        status: "completed",
        plane: "axial",
        sliceIndex: 15,
        coveredSliceIndices: [12, 13, 14, 15, 16],
        worldAnchorLPS: [-92, -92, -12.5],
        volume: { id: "vol-ct-liver-30", revision: 1 },
        segmentation: { id: "seg-liver-30", revision: 2 },
      })
    })
    expect(userStatus().getAttribute("data-slice-index")).toBe("15")

    // User manually steps slice via keyboard ArrowUp (outside input) -> IMMEDIATE manual takeover
    // AND B4: immediately revokes Core's active follow_bound grant!
    const revokesBeforeTakeover = mock.revokeRequests.length
    sceneInput.blur()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
    })
    expect(authBadge().getAttribute("data-auth-state")).toBe("manual_takeover")
    expect(userStatus().getAttribute("data-slice-index")).toBe("16")
    expect(mock.revokeRequests.length).toBe(revokesBeforeTakeover + 1)
    expect(mock.revokeRequests[mock.revokeRequests.length - 1]?.reason).toBe(
      "manual_takeover",
    )

    // Late frame from old follow epoch MUST be ignored!
    await act(async () => {
      collab.receiveAgentObservation({
        observationId: "obs-late-z12",
        runId: "run-agent-43",
        workspaceId: "ws-ms43-studio",
        projectId: "proj-ms43-studio",
        studyId: "vol-ct-liver-30",
        viewportId: "main-axial",
        sequence: 4,
        bindingEpoch: epochDuringFollow,
        status: "completed",
        plane: "axial",
        sliceIndex: 12,
        coveredSliceIndices: [12, 13, 14, 15, 16],
        worldAnchorLPS: [-92, -92, -20],
        volume: { id: "vol-ct-liver-30", revision: 1 },
        segmentation: { id: "seg-liver-30", revision: 2 },
      })
    })
    expect(userStatus().getAttribute("data-slice-index")).toBe("16")
    expect(collab.getState().droppedLateFrameCount).toBeGreaterThanOrEqual(1)

    // Return to Previous View STILL enabled after manual takeover -> restores exact z=22!
    expect(returnBtn().disabled).toBe(false)
    await act(async () => {
      returnBtn().click()
    })
    expect(userStatus().getAttribute("data-slice-index")).toBe("22")
    expect(authBadge().getAttribute("data-auth-state")).toBe("independent")

    // B4: Re-enter Follow mode and exit directly via "Return to Previous View" -> MUST revoke Core's follow_bound grant!
    await act(async () => {
      followBtn.click()
    })
    expect(authBadge().getAttribute("data-auth-state")).toBe("following_agent")
    const revokesBeforeReturn = mock.revokeRequests.length
    await act(async () => {
      returnBtn().click()
    })
    expect(authBadge().getAttribute("data-auth-state")).toBe("independent")
    expect(userStatus().getAttribute("data-slice-index")).toBe("22")
    expect(mock.revokeRequests.length).toBe(revokesBeforeReturn + 1)
    expect(mock.revokeRequests[mock.revokeRequests.length - 1]?.reason).toBe(
      "user_stopped",
    )
    expect(sliceHistory.length).toBeGreaterThan(0)
  })
})
