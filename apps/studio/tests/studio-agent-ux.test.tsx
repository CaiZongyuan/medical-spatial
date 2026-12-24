// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { StudioMarkdownRenderer } from "../src/components/agent/StudioMarkdownRenderer"
import { StudioEffortSlider } from "../src/components/agent/StudioEffortSlider"
import { StudioClinMeshAgentSidebar } from "../src/components/StudioClinMeshAgentSidebar"
import {
  DEFAULT_STUDIO_SETTINGS,
  writeStudioSettings,
} from "../src/lib/studio-settings-store"
import type { StudioPlatformViewContext } from "../src/lib/studio-agent-orchestration"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const SAMPLE_CONTEXT: StudioPlatformViewContext = {
  workspaceId: "ws-demo",
  workspaceName: "Demo Workspace",
  theme: "light",
  activeView: "study",
  activeProjectId: "proj-1",
  activeProjectName: "CRLM Liver",
  projects: [{ projectId: "proj-1", name: "CRLM Liver", studyCount: 1 }],
  studies: [
    {
      key: "proj-1:vol-1",
      projectId: "proj-1",
      projectName: "CRLM Liver",
      volumeId: "vol-1",
      name: "CRLM Case 01 CT",
      sliceCount: 64,
    },
  ],
  study: {
    projectId: "proj-1",
    projectName: "CRLM Liver",
    studyName: "CRLM Case 01 CT",
    volumeRef: "vol-1@1",
    segmentationRef: null,
    sliceIndex: 31,
    sliceCount: 64,
    activePlane: "axial",
    crosshairVoxel: [128, 128, 31],
    crosshairLPS: [-12.5, 44.2, 118.0],
    spacingMm: [0.8, 0.8, 2.5],
    windowWidth: 400,
    windowLevel: 40,
    zoom: 1,
    hangingLayout: "1+2",
    activeTool: "crosshair",
    overlayRenderMode: "contour",
    showOverlay: true,
    leftBrowserOpen: true,
    inspectorCollapsed: false,
    inspectorTab: "layers",
    surfaceStyle: "standard",
    surfaceShellOpacityPct: 100,
    selectedSegmentId: null,
    selectedSegmentLabel: null,
    segments: [],
    meshCount: 0,
    pendingReviewCount: 0,
  },
}

describe("Studio Agent UX: GFM Markdown, ClinMesh Effort Slider, and Multimodal SSE Streaming", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    window.localStorage.clear()
    writeStudioSettings(DEFAULT_STUDIO_SETTINGS)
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
  })

  it("renders GFM headings, tables, task lists, syntax-highlighted code blocks, and safe links", async () => {
    const md = [
      "## 肝脏 CT 阅片摘要",
      "",
      "| 结构 | 体积 (mL) | 状态 |",
      "| --- | ---: | :---: |",
      "| **Liver** | `1420.5` | 已复核 |",
      "| Tumor_1 | 18.4 | 待确认 |",
      "",
      "- [x] 核查轴位第 32 层",
      "- [ ] 运行 3D VTK 重建",
      "",
      "> 注意：严禁凭空编造未测量数值。",
      "",
      "```json",
      '{"windowWidth": 400, "windowLevel": 40}',
      "```",
      "",
      "参考 [TCIA](https://cancerimagingarchive.net) 与 [blocked](javascript:alert(1))。",
    ].join("\n")

    await act(async () => {
      root.render(<StudioMarkdownRenderer content={md} streaming />)
    })

    const rootEl = container.querySelector('[data-testid="studio-markdown-prose"]')
    expect(rootEl).not.toBeNull()
    expect(rootEl?.querySelector("h3.ms-md-h2")?.textContent).toContain("肝脏 CT 阅片摘要")
    expect(rootEl?.querySelectorAll("table tbody tr").length).toBe(2)
    expect(rootEl?.querySelectorAll(".ms-md-task-check").length).toBe(2)
    expect(rootEl?.querySelector("blockquote")?.textContent).toContain("严禁凭空编造")
    expect(rootEl?.querySelector(".ms-md-code-block")).not.toBeNull()
    expect(rootEl?.querySelector(".ms-tok-key")?.textContent).toContain("windowWidth")
    expect(rootEl?.querySelector('a[href="https://cancerimagingarchive.net"]')).not.toBeNull()
    // Unsafe javascript: links must never render as <a>
    expect(rootEl?.querySelector('a[href^="javascript:"]')).toBeNull()
    // Streaming state attribute and pulse caret visible when streaming=true
    expect(rootEl?.getAttribute("data-streaming")).toBe("true")
    expect(rootEl?.querySelector(".animate-pulse")).not.toBeNull()
  })

  it("renders the ClinMesh luminous radiation field Effort Slider with interactive range state", async () => {
    const onChange = vi.fn()
    await act(async () => {
      root.render(
        <StudioEffortSlider
          ariaLabel="推理强度滑块"
          testId="studio-effort-slider"
          valueIndex={1}
          levels={[
            { value: "off", label: "关" },
            { value: "low", label: "低" },
            { value: "medium", label: "中" },
            { value: "high", label: "高" },
            { value: "xhigh", label: "极高" },
          ]}
          onValueIndexChange={onChange}
        />,
      )
    })

    const sliderEl = container.querySelector('[data-testid="studio-effort-slider"]')
    expect(sliderEl).not.toBeNull()
    expect(sliderEl?.getAttribute("data-empty")).toBe("false")
    expect(sliderEl?.querySelector("canvas")).not.toBeNull()
  })

  it("streams SSE tokens into StudioClinMeshAgentSidebar and attaches the live CT slice image in the request payload", async () => {
    const fakeSliceDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII="
    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "local-cli",
        localProviderId: "pi:magpie",
        modelId: "zhipu/glm-5.3-flash",
        reasoningEffort: "low",
        autoAttachSliceVision: true,
      },
    })

    let capturedStreamBody: Record<string, unknown> | null = null
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers/catalog")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              discoveryEnabled: true,
              scannedAt: "2026-12-23T06:00:00.000Z",
              localProviders: [
                {
                  id: "pi:magpie",
                  source: "pi",
                  providerKey: "magpie",
                  displayName: "Pi · magpie",
                  api: "openai-completions",
                  baseUrlHost: "127.0.0.1:3425",
                  originPath: "~/.pi/agent/models.json",
                  authReady: true,
                  authKind: "api-key",
                  defaultModelId: "zhipu/glm-5.3-flash",
                  defaultThinkingLevel: "low",
                  models: [
                    {
                      id: "zhipu/glm-5.3-flash",
                      name: "GLM 5.3 Flash",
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
        capturedStreamBody = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            const chunks = [
              `event: start\ndata: ${JSON.stringify({ type: "start", provider: "pi:magpie", modelId: "zhipu/glm-5.3-flash", api: "openai-completions" })}\n\n`,
              `event: thinking_delta\ndata: ${JSON.stringify({ type: "thinking_delta", delta: "正在查看轴位第 32 层肝实质影像。" })}\n\n`,
              `event: text_delta\ndata: ${JSON.stringify({ type: "text_delta", delta: "### 多模态切片解读\n\n- **所见**：已清晰接收当前轴位第 32 层 CT 图像。" })}\n\n`,
              `event: done\ndata: ${JSON.stringify({
                type: "done",
                result: {
                  provider: "pi:magpie",
                  modelId: "zhipu/glm-5.3-flash",
                  api: "openai-completions",
                  content: "### 多模态切片解读\n\n- **所见**：已清晰接收当前轴位第 32 层 CT 图像。",
                  thinking: "正在查看轴位第 32 层肝实质影像。",
                  toolCalls: [],
                  latencyMs: 120,
                  ttftMs: 42,
                  tokensPerSecond: 68.5,
                  usage: { promptTokens: 210, completionTokens: 28 },
                },
              })}\n\n`,
            ]
            for (const c of chunks) {
              controller.enqueue(encoder.encode(c))
            }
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
          viewContext={SAMPLE_CONTEXT}
          connection={{
            baseUrl: "http://127.0.0.1:43101",
            workspaceId: "ws-demo",
            sessionToken: "ms_test",
          }}
          fetchImpl={mockFetch}
          onCollapse={() => {}}
          onExpand={() => {}}
          onDispatchCommand={() => ({ ok: true, summary: "ok" })}
          onCaptureViewport={() => fakeSliceDataUrl}
        />,
      )
    })

    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="clinmesh-agent-composer-input"]',
    )
    expect(textarea).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set
      setter?.call(textarea, "请分析当前 CT 切片")
      textarea!.dispatchEvent(new Event("input", { bubbles: true }))
    })

    const sendBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="clinmesh-agent-send-btn"]',
    )
    expect(sendBtn).not.toBeNull()
    await act(async () => {
      sendBtn!.click()
    })

    // Verify request hit /v1/agent/chat/stream with reasoningEffort="low" AND multimodal CT slice PNG
    expect(capturedStreamBody).not.toBeNull()
    expect(capturedStreamBody?.reasoningEffort).toBe("low")
    const msgs = capturedStreamBody?.messages as Array<{
      role: string
      images?: Array<{ dataUrl: string }>
    }>
    const userMsg = msgs.find((m) => m.role === "user")
    expect(userMsg?.images?.[0]?.dataUrl).toBe(fakeSliceDataUrl)

    // Verify Markdown heading + live response rendered in the transcript
    expect(container.textContent).toContain("多模态切片解读")
    expect(container.textContent).toContain("已清晰接收当前轴位第 32 层 CT 图像")
  })

  it("autonomously invokes vision_inspect_slice when the model calls it and renders the inline CT thumbnail strip", async () => {
    const fakeSliceDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII="
    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "local-cli",
        localProviderId: "pi:magpie",
        modelId: "zhipu/glm-5.3-flash",
        reasoningEffort: "low",
        autoAttachSliceVision: false,
      },
    })

    let streamRound = 0
    const receivedBodies: Array<Record<string, unknown>> = []
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers/catalog")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              discoveryEnabled: true,
              scannedAt: "2026-12-23T06:00:00.000Z",
              localProviders: [
                {
                  id: "pi:magpie",
                  source: "pi",
                  providerKey: "magpie",
                  displayName: "Pi · magpie",
                  api: "openai-completions",
                  baseUrlHost: "127.0.0.1:3425",
                  originPath: "~/.pi/agent/models.json",
                  authReady: true,
                  authKind: "api-key",
                  defaultModelId: "zhipu/glm-5.3-flash",
                  defaultThinkingLevel: "low",
                  models: [
                    {
                      id: "zhipu/glm-5.3-flash",
                      name: "GLM 5.3 Flash",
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
        streamRound += 1
        receivedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
        const encoder = new TextEncoder()
        if (streamRound === 1) {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: done\ndata: ${JSON.stringify({
                    type: "done",
                    result: {
                      provider: "pi:magpie",
                      modelId: "zhipu/glm-5.3-flash",
                      api: "openai-completions",
                      content: "",
                      toolCalls: [
                        {
                          id: "tc_vis_1",
                          name: "vision_inspect_slice",
                          arguments: JSON.stringify({
                            plane: "axial",
                            sliceIndex: 66,
                            windowPreset: "liver",
                            reason: "切换肝窗自主查看第 67 层",
                          }),
                        },
                      ],
                      latencyMs: 60,
                    },
                  })}\n\n`,
                ),
              )
              controller.close()
            },
          })
          return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
        }
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: text_delta\ndata: ${JSON.stringify({ type: "text_delta", delta: "### 自主查看结果\n\n已自行切至肝窗查看第 67 层，未见明显伪影。" })}\n\n`,
              ),
            )
            controller.enqueue(
              encoder.encode(
                `event: done\ndata: ${JSON.stringify({
                  type: "done",
                  result: {
                    provider: "pi:magpie",
                    modelId: "zhipu/glm-5.3-flash",
                    api: "openai-completions",
                    content: "### 自主查看结果\n\n已自行切至肝窗查看第 67 层，未见明显伪影。",
                    toolCalls: [],
                    latencyMs: 90,
                  },
                })}\n\n`,
              ),
            )
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    })

    const inspectSpy = vi.fn(async () => ({
      dataUrl: fakeSliceDataUrl,
      plane: "axial" as const,
      sliceIndex: 66,
      sliceCount: 120,
      windowWidth: 180,
      windowLevel: 55,
      crosshairLPS: [10, 20, 30] as const,
      huAtCrosshair: 52,
      caption: "轴位第 67/120 层 · W/L 180/55",
    }))

    await act(async () => {
      root.render(
        <StudioClinMeshAgentSidebar
          open
          viewContext={SAMPLE_CONTEXT}
          connection={{
            baseUrl: "http://127.0.0.1:43101",
            workspaceId: "ws-demo",
            sessionToken: "ms_test",
          }}
          fetchImpl={mockFetch}
          onCollapse={() => {}}
          onExpand={() => {}}
          onDispatchCommand={() => ({ ok: true, summary: "ok" })}
          onCaptureViewport={() => fakeSliceDataUrl}
          onInspectSlice={inspectSpy}
        />,
      )
    })

    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="clinmesh-agent-composer-input"]',
    )
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
      setter?.call(textarea, "帮我切到肝窗看看有没有病灶")
      textarea!.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!.click()
    })

    // Round 1 had ZERO upfront eager image (autoAttachSliceVision=false), then Agent autonomously called vision_inspect_slice!
    expect(inspectSpy).toHaveBeenCalledTimes(1)
    expect(receivedBodies.length).toBe(2)
    const round1Msgs = receivedBodies[0]?.messages as Array<{ role: string; images?: unknown[] }>
    expect(round1Msgs.find((m) => m.role === "user")?.images).toBeUndefined()
    // Round 2 carried the autonomously captured CT PNG!
    const round2Msgs = receivedBodies[1]?.messages as Array<{ role: string; images?: Array<{ dataUrl: string }> }>
    expect(round2Msgs.some((m) => m.images?.[0]?.dataUrl === fakeSliceDataUrl)).toBe(true)
    // Inline visual inspection thumbnail strip rendered directly in the Agent turn!
    const strip = container.querySelector('[data-testid="agent-inspected-slices-strip"]')
    expect(strip).not.toBeNull()
    expect(strip?.textContent).toContain("轴位第 67/120 层")
    expect(container.textContent).toContain("已自行切至肝窗查看第 67 层")
  })
})
