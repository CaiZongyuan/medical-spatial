// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createClient } from "@medical-spatial/sdk"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import {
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

describe("MS-67 Studio optional assistant integration & Assistant-OFF zero-overhead guarantee", () => {
  let container: HTMLDivElement
  let root: Root
  const originalEventSource = globalThis.EventSource

  beforeEach(() => {
    resetStudioAssistantRuntimeInitCount()
    // Prevent happy-dom EventSource from attempting real TCP sockets against mock URL
    ;(globalThis as unknown as { EventSource?: unknown }).EventSource =
      class MockEventSource {
        close() {}
        addEventListener() {}
        removeEventListener() {}
      }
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
  })

  it("keeps model runtime uninitialized (0 init, 0 extra image fetches) when assistant is OFF while preserving browse/edit/review controls, then mounts lazily when enabled", async () => {
    const { fetchImpl, imageFetchUrls } = makeFakeFetch()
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

    // Flush microtasks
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

    // Deterministic project browse, editing tool, and human review entrypoints remain 100% present!
    expect(byTestId("study-back-project-btn")).not.toBeNull()
    expect(byTestId("status-current-revision")).not.toBeNull()
    expect(byTestId("status-approved-head")).not.toBeNull()
    expect(byTestId("agent-presence-panel")).not.toBeNull()

    // 2. User explicitly clicks "启用助手" -> lazily initializes runtime ONCE with 0 extra image fetches!
    const toggleBtn = byTestId(
      "studio-assistant-toggle-btn",
    ) as HTMLButtonElement
    expect(toggleBtn.textContent).toContain("启用助手")

    await act(async () => {
      toggleBtn.click()
      await new Promise((r) => setTimeout(r, 10))
    })

    expect(wsRoot.getAttribute("data-assistant-enabled")).toBe("true")
    expect(getStudioAssistantRuntimeInitCount()).toBe(1)
    expect(imageFetchUrls.length - baselineImageFetches).toBe(0)
    expect(byTestId("studio-assistant-host-panel")).not.toBeNull()
    expect(
      byTestId("studio-assistant-theme-root")?.getAttribute(
        "data-assistant-theme",
      ),
    ).toBe("studio-warm-atelier")

    // 3. Model switch -> thinking fallback & tool approval card work in live Studio panel
    const modelSelect = byTestId(
      "studio-shared-model-select",
    ) as HTMLSelectElement
    await act(async () => {
      modelSelect.value = "studio-vpc-gateway::hospital-vpc-low-reasoner"
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(
      byTestId("studio-shared-thinking")?.getAttribute(
        "data-submitted-thinking",
      ),
    ).toBe("low")
    expect(
      byTestId("studio-shared-thinking")?.getAttribute("data-fallback-applied"),
    ).toBe("true")

    // Trigger tool approval card -> explicitly separated as tool_execution_approval
    const triggerApprovalBtn = byTestId(
      "studio-shared-trigger-tool-approval-btn",
    ) as HTMLButtonElement
    await act(async () => {
      triggerApprovalBtn.click()
      await new Promise((r) => setTimeout(r, 10))
    })
    const approvalCard = container.querySelector(
      '[data-approval-domain-kind="tool_execution_approval"]',
    )
    expect(approvalCard).not.toBeNull()

    // 4. Disable assistant cleanly -> unmounts panel, keeps deterministic workspace alive
    const disableBtn = byTestId(
      "studio-assistant-disable-btn",
    ) as HTMLButtonElement
    await act(async () => {
      disableBtn.click()
    })
    expect(wsRoot.getAttribute("data-assistant-enabled")).toBe("false")
    expect(byTestId("studio-assistant-host-panel")).toBeNull()
    expect(byTestId("study-back-project-btn")).not.toBeNull()
  })
})
