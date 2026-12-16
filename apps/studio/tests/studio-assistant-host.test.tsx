// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createClient } from "@medical-spatial/sdk"
import { StudioAssistantHostPanel } from "../src/components/StudioAssistantHostPanel.js"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import {
  createStudioAssistantRuntimeHandle,
  getStudioAssistantRuntimeInitCount,
  resetStudioAssistantRuntimeInitCount,
} from "../src/lib/studio-assistant-runtime.js"
import type { StudioStudyItem } from "../src/lib/studio-types.js"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

function makeStudyItem(): StudioStudyItem {
  return {
    key: "proj-ms67-test::vol-crlm-1005@1",
    projectId: "proj-ms67-test",
    projectName: "MS-67 Liver Study",
    name: "CRLM-CT-1005 Study",
    studyRef: { id: "study-crlm-1005", revision: 1 },
    volumeRef: { id: "vol-crlm-1005", revision: 1 },
    modality: "CT",
    dimensionsXYZ: [16, 16, 12],
    sliceCount: 12,
    spacingMm: [1, 1, 2],
    frameId: "frame-ms67-1",
    regularGrid: {
      schemaVersion: 1,
      spatial: {
        schemaVersion: 1,
        kind: "patient",
        frameId: "frame-ms67-1",
        dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.6700",
        coordinateSystem: "LPS",
        unit: "mm",
      },
      dimensionsXYZ: [16, 16, 12],
      voxelToWorld: [
        1, 0, 0, -100,
        0, 1, 0, -100,
        0, 0, 2, -50,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest",
      dtype: "int16",
    },
    huRange: { min: -1024, max: 1024 },
    sourceSeriesDigestSha256: "a".repeat(64),
    status: "draft",
    updatedAt: "2026-12-16T14:00:00.000Z",
    segmentations: [
      {
        ref: { id: "seg-crlm-liver", revision: 1 },
        name: "Liver & Tumor Segmentation",
        targetVolume: { id: "vol-crlm-1005", revision: 1 },
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceFormat: "dicom-seg",
        segmentCount: 2,
        contentDigestSha256: "b".repeat(64),
        updatedAt: "2026-12-16T14:00:00.000Z",
        segments: [
          {
            segmentId: "seg-liver",
            segmentNumber: 1,
            label: "Liver",
            voxelCount: 1200,
            volumeMl: 2.4,
          },
          {
            segmentId: "seg-tumor",
            segmentNumber: 2,
            label: "Tumor_1",
            voxelCount: 120,
            volumeMl: 0.24,
          },
        ],
      },
    ],
    drafts: [
      {
        schemaVersion: 1,
        draftId: "draft-ms67-1",
        workspaceId: "ws-ms67-test",
        projectId: "proj-ms67-test",
        targetArtifactId: "seg-crlm-liver",
        base: { id: "seg-crlm-liver", revision: 1 },
        head: { id: "seg-crlm-liver", revision: 1 },
        status: "open",
        createdBy: "researcher-studio-01",
        createdAt: "2026-12-16T14:00:00.000Z",
        updatedAt: "2026-12-16T14:00:00.000Z",
      },
    ],
  }
}

function makeFakeFetch() {
  const imageFetchUrls: string[] = []
  const allFetchUrls: string[] = []
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    allFetchUrls.push(url)
    if (
      url.includes("/image.") ||
      url.includes("/slices") ||
      url.includes("/volume") ||
      url.includes("/observation")
    ) {
      imageFetchUrls.push(url)
    }
    return new Response(
      JSON.stringify({
        ok: true,
        data: {
          items: [],
          drafts: [],
          reviews: [],
          scenes: [],
          measurements: [],
          runs: [],
        },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )
  }
  return { fetchImpl, imageFetchUrls, allFetchUrls }
}

describe("MS-67 Studio optional assistant integration & review blocker regressions (B2, B3, B5, P2)", () => {
  let container: HTMLDivElement
  let root: Root
  const originalEventSource = globalThis.EventSource
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    resetStudioAssistantRuntimeInitCount()
    // P2: Stub both EventSource and globalThis.fetch so happy-dom never opens TCP sockets
    ;(globalThis as unknown as { EventSource?: unknown }).EventSource =
      class MockEventSource {
        close() {}
        addEventListener() {}
        removeEventListener() {}
      }
    globalThis.fetch = makeFakeFetch().fetchImpl
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    ;(globalThis as unknown as { EventSource?: unknown }).EventSource =
      originalEventSource
    globalThis.fetch = originalFetch
  })

  it("keeps model runtime uninitialized (0 init, 0 extra image fetches) when assistant is OFF, mounts lazily when enabled, and enforces B2 blocked-egress/no-tools gating", async () => {
    const { fetchImpl, imageFetchUrls } = makeFakeFetch()
    globalThis.fetch = fetchImpl
    const client = createClient({
      baseUrl: "http://127.0.0.1:46799",
      token: "test-studio-token",
      workspaceId: "ws-ms67-test",
      fetchImpl,
    })
    const study = makeStudyItem()

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-ms67-test"
          study={study}
          sliceIndex={5}
          activeDraftId="draft-ms67-1"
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
      await Promise.resolve()
    })

    const byTestId = (id: string) =>
      container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

    // 1. Assistant-OFF AC3 guarantees
    const wsRoot = container.querySelector("[data-assistant-enabled]")!
    expect(wsRoot.getAttribute("data-assistant-enabled")).toBe("false")
    expect(byTestId("studio-assistant-host-panel")).toBeNull()
    expect(getStudioAssistantRuntimeInitCount()).toBe(0)

    const baselineImageFetches = imageFetchUrls.length

    expect(byTestId("study-back-project-btn")).not.toBeNull()
    expect(byTestId("status-current-revision")).not.toBeNull()
    expect(byTestId("status-approved-head")).not.toBeNull()
    expect(byTestId("agent-presence-panel")).not.toBeNull()

    // 2. Enable Assistant -> lazy init ONCE with 0 extra image fetches
    const toggleBtn = byTestId(
      "studio-assistant-toggle-btn",
    ) as HTMLButtonElement
    await act(async () => {
      toggleBtn.click()
      await new Promise((r) => setTimeout(r, 10))
    })

    expect(wsRoot.getAttribute("data-assistant-enabled")).toBe("true")
    expect(getStudioAssistantRuntimeInitCount()).toBe(1)
    expect(imageFetchUrls.length - baselineImageFetches).toBe(0)
    expect(byTestId("studio-assistant-host-panel")).not.toBeNull()

    const modelSelect = byTestId(
      "studio-shared-model-select",
    ) as HTMLSelectElement
    const triggerApprovalBtn = byTestId(
      "studio-shared-trigger-tool-approval-btn",
    ) as HTMLButtonElement

    // B2: Switching to external_cloud disables tool trigger button (egress denied)
    await act(async () => {
      modelSelect.value = "studio-byok-cloud::external-cloud-vision"
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(triggerApprovalBtn.disabled).toBe(true)

    // B2: Switching to fast-text-only (supportsTools=false) also disables tool trigger button
    await act(async () => {
      modelSelect.value = "studio-local-vllm::fast-text-only"
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(triggerApprovalBtn.disabled).toBe(true)

    // Switching to hospital-vpc-low-reasoner re-enables tool trigger & applies high->low fallback
    await act(async () => {
      modelSelect.value = "studio-vpc-gateway::hospital-vpc-low-reasoner"
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(triggerApprovalBtn.disabled).toBe(false)
    expect(
      byTestId("studio-shared-thinking")?.getAttribute(
        "data-submitted-thinking",
      ),
    ).toBe("low")
    expect(
      byTestId("studio-shared-thinking")?.getAttribute("data-fallback-applied"),
    ).toBe("true")

    await act(async () => {
      triggerApprovalBtn.click()
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(
      container.querySelector(
        '[data-approval-domain-kind="tool_execution_approval"]',
      ),
    ).not.toBeNull()

    // Disable cleanly
    const disableBtn = byTestId(
      "studio-assistant-disable-btn",
    ) as HTMLButtonElement
    await act(async () => {
      disableBtn.click()
    })
    expect(wsRoot.getAttribute("data-assistant-enabled")).toBe("false")
    expect(byTestId("studio-assistant-host-panel")).toBeNull()
  })

  it("B5: preserves active assistant session without re-initializing when study segmentation or approvedHead updates", async () => {
    const props = {
      workspaceId: "ws-b5",
      projectId: "proj-b5",
      studyName: "Liver Case B5",
      volumeRefLabel: "vol-b5@1",
      segmentationRefLabel: "seg-b5@1",
      approvedHeadLabel: null as string | null,
      activeSliceIndex: 4,
      onDisableAssistant: () => {},
    }

    await act(async () => {
      root.render(<StudioAssistantHostPanel {...props} />)
      await new Promise((r) => setTimeout(r, 15))
    })

    const panel = container.querySelector(
      '[data-testid="studio-assistant-host-panel"]',
    )!
    const firstSessionId = panel.getAttribute("data-session-id")
    expect(firstSessionId).toBeTruthy()
    expect(getStudioAssistantRuntimeInitCount()).toBe(1)

    // Simulate draft edit advancing segmentation revision + human review approving head
    await act(async () => {
      root.render(
        <StudioAssistantHostPanel
          {...props}
          segmentationRefLabel="seg-b5@2"
          approvedHeadLabel="seg-b5@2"
          activeSliceIndex={7}
        />,
      )
      await new Promise((r) => setTimeout(r, 15))
    })

    const panelAfter = container.querySelector(
      '[data-testid="studio-assistant-host-panel"]',
    )!
    expect(panelAfter.getAttribute("data-session-id")).toBe(firstSessionId)
    expect(getStudioAssistantRuntimeInitCount()).toBe(1)
    expect(
      container.querySelector(
        '[data-testid="studio-local-imaging-boundary-note"]',
      )?.textContent,
    ).toContain("seg-b5@2")
  })

  it("B3: recovers cleanly without wedging stopping/resyncing/approval controls when runtime calls reject", async () => {
    let failStop = true
    let failResync = false
    let failApprove = true

    const runtimeFactory: typeof createStudioAssistantRuntimeHandle = async (
      scopeInput,
    ) => {
      const real = await createStudioAssistantRuntimeHandle(scopeInput)
      const origStop = real.runtime.stop.bind(real.runtime)
      const origResolve = real.runtime.resolveToolApproval.bind(real.runtime)
      const origReadState = real.readState

      real.runtime.stop = async (...args) => {
        if (failStop) {
          failStop = false
          throw new Error("Stop RPC failed at /var/tmp/stop.sock Bearer tok_123456789")
        }
        return origStop(...args)
      }
      real.runtime.resolveToolApproval = async (...args) => {
        if (failApprove) {
          failApprove = false
          throw new Error("Approval conflict at C:\\Program Files\\sec.log")
        }
        return origResolve(...args)
      }
      return {
        ...real,
        readState: async () => {
          if (failResync) {
            failResync = false
            throw new Error("Resync timeout api_key=resync_secret_999")
          }
          return origReadState()
        },
      }
    }

    await act(async () => {
      root.render(
        <StudioAssistantHostPanel
          workspaceId="ws-b3"
          projectId="proj-b3"
          studyName="Liver Case B3"
          volumeRefLabel="vol-b3@1"
          segmentationRefLabel="seg-b3@1"
          approvedHeadLabel={null}
          activeSliceIndex={2}
          onDisableAssistant={() => {}}
          runtimeFactory={runtimeFactory}
        />,
      )
      await new Promise((r) => setTimeout(r, 15))
    })

    const byTestId = (id: string) =>
      container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

    // Trigger a pending tool approval so Stop & Approve buttons are active
    await act(async () => {
      ;(
        byTestId("studio-shared-trigger-tool-approval-btn") as HTMLButtonElement
      ).click()
      await new Promise((r) => setTimeout(r, 15))
    })

    // 1. Failing Stop must NOT stay wedged at phase="stopping"!
    const stopBtn = byTestId(
      "studio-shared-status-stop-btn",
    ) as HTMLButtonElement
    await act(async () => {
      stopBtn.click()
      await new Promise((r) => setTimeout(r, 15))
    })
    expect(
      byTestId("studio-shared-waiting")?.getAttribute("data-phase"),
    ).not.toBe("stopping")
    expect(byTestId("studio-assistant-error-banner")?.textContent).not.toContain(
      "tok_123456789",
    )
    expect(stopBtn.disabled).toBe(false)

    // 2. Failing Approve must NOT stay wedged at busy=true!
    const approveBtn = container.querySelector(
      '[data-approval-domain-kind="tool_execution_approval"] button[data-testid*="-approve-"]',
    ) as HTMLButtonElement
    await act(async () => {
      approveBtn.click()
      await new Promise((r) => setTimeout(r, 15))
    })
    expect(approveBtn.disabled).toBe(false)
    expect(byTestId("studio-assistant-error-banner")?.textContent).not.toContain(
      "Program Files",
    )

    // 3. Failing Resync must restore connectionState="reconnecting" (NOT wedged at "resyncing")!
    failResync = true
    await act(async () => {
      ;(
        byTestId("studio-shared-toggle-disconnect-btn") as HTMLButtonElement
      ).click()
    })
    const resyncBtn = byTestId(
      "studio-shared-status-resync-btn",
    ) as HTMLButtonElement
    await act(async () => {
      resyncBtn.click()
      await new Promise((r) => setTimeout(r, 15))
    })
    expect(
      byTestId("studio-shared-status")?.getAttribute("data-connection-state"),
    ).toBe("reconnecting")
    expect(resyncBtn.disabled).toBe(false)
    expect(byTestId("studio-assistant-error-banner")?.textContent).not.toContain(
      "resync_secret_999",
    )
  })
})
