// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { StudioClinMeshAgentSidebar } from "@/components/StudioClinMeshAgentSidebar"
import { OpenArtifactFrame } from "@/components/open-artifact/OpenArtifactFrame"
import type { OpenArtifactCardTarget } from "@/components/open-artifact/OpenArtifactCard"
import type { StudioPlatformViewContext } from "@/lib/studio-agent-orchestration"
import {
  DEFAULT_STUDIO_SETTINGS,
  writeStudioSettings,
} from "@/lib/studio-settings-store"

const TEST_CONTEXT: StudioPlatformViewContext = {
  workspaceId: "ws-oa-ui",
  workspaceName: "Medical Spatial",
  theme: "dark",
  activeView: "study",
  activeProjectId: "proj-liver",
  activeProjectName: "Liver Case",
  projects: [{ projectId: "proj-liver", name: "Liver Case", studyCount: 1 }],
  studies: [
    {
      key: "proj-liver:vol-1",
      projectId: "proj-liver",
      projectName: "Liver Case",
      volumeId: "vol-1",
      name: "CRLM-CT-1005",
      sliceCount: 141,
    },
  ],
  study: {
    projectId: "proj-liver",
    volumeId: "vol-1",
    volumeRevision: 1,
    volumeRefLabel: "vol-1@1",
    segmentationRefLabel: "seg-1@1",
    name: "CRLM-CT-1005",
    sliceIndex: 87,
    sliceCount: 141,
    activePlane: "axial",
    activeTool: "crosshair",
    brushRadiusMm: 6,
    zoom: 1,
    windowWidth: 150,
    windowLevel: 30,
    hangingLayout: "2x2",
    overlayMode: "contour",
    showOverlay: true,
    leftBrowserOpen: false,
    inspectorCollapsed: false,
    inspectorTab: "layers",
    surfaceStyle: "standard",
    surfaceShellOpacityPct: 100,
    selectedSegmentId: "seg-5",
    selectedSegmentLabel: "Tumor_1",
    segments: [
      {
        segmentId: "seg-5",
        segmentNumber: 5,
        label: "Tumor_1",
        visible: true,
        opacity: 0.75,
        voxelCount: 40000,
        volumeMl: 46.59,
        colorRgb: [240, 196, 64],
      },
    ],
    segmentations: [],
    loadedMeshCount: 1,
    pendingReviewCount: 0,
    spacingMm: [0.8, 0.8, 2.5],
  },
}

describe("Studio Durable History Menu + Open Artifacts Integration", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
    window.localStorage.clear()
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn()
    }
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.restoreAllMocks()
  })

  it("hydrates durable sessions from server, renders history search/list, executes Artifact tool and opens OpenArtifactCard", async () => {
    writeStudioSettings({
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode: "local-cli",
        localProviderId: "codex:oa-test",
        modelId: "gpt-5.4",
        reasoningEffort: "low",
        autoAttachSliceVision: false,
      },
    })

    const savedPuts: Array<{ url: string; body: Record<string, unknown> }> = []
    const openedTargets: Array<{ target: OpenArtifactCardTarget; origins: readonly string[] }> = []
    let streamRound = 0

    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      const method = (init?.method ?? "GET").toUpperCase()

      if (url.includes("/v1/agent/providers/catalog")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              discoveryEnabled: true,
              scannedAt: new Date().toISOString(),
              localProviders: [
                {
                  id: "codex:oa-test",
                  source: "codex",
                  displayName: "Codex",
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

      if (url.includes("/v1/agent/sessions") && method === "GET" && !url.includes("/v1/agent/sessions/")) {
        const parsed = new URL(url)
        const q = parsed.searchParams.get("q")
        const summary = {
          sessionId: "sess-hist-1",
          scopeKey: "ws-oa-ui:proj-liver:vol-1@1",
          workspaceId: "ws-oa-ui",
          projectId: "proj-liver",
          studyId: "vol-1",
          title: "历史病例术前评估",
          forkedFromSessionId: null,
          turnCount: 2,
          lastMessagePreview: "Tumor_1 体积 46.59 mL，已完成术前评估。",
          modelId: "gpt-5.4",
          pendingWakeCount: 1,
          createdAt: "2026-12-24T09:00:00.000Z",
          updatedAt: "2026-12-24T09:30:00.000Z",
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              sessions: [summary],
              ...(q
                ? {
                    matches: [
                      {
                        session: summary,
                        matchedIn: "content",
                        snippet: "Tumor_1 体积 46.59 mL，已完成术前评估。",
                      },
                    ],
                  }
                : {}),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/v1/agent/sessions/sess-hist-1") && method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              session: {
                sessionId: "sess-hist-1",
                scopeKey: "ws-oa-ui:proj-liver:vol-1@1",
                workspaceId: "ws-oa-ui",
                projectId: "proj-liver",
                studyId: "vol-1",
                title: "历史病例术前评估",
                forkedFromSessionId: null,
                turnCount: 2,
                lastMessagePreview: "Tumor_1 体积 46.59 mL，已完成术前评估。",
                modelId: "gpt-5.4",
                pendingWakeCount: 1,
                createdAt: "2026-12-24T09:00:00.000Z",
                updatedAt: "2026-12-24T09:30:00.000Z",
              },
              turns: [
                {
                  id: "u-hist-1",
                  role: "user",
                  text: "帮我总结 Tumor_1 体积",
                  timestamp: "09:20",
                },
                {
                  id: "a-hist-1",
                  role: "assistant",
                  text: "Tumor_1 体积 46.59 mL，已完成术前评估。",
                  timestamp: "09:21",
                },
              ],
              compactedSummary: null,
              modelCalls: [],
              contextEvents: [],
              pendingOpenArtifactWakes: [
                {
                  wakeId: "wake-1",
                  sessionId: "sess-hist-1",
                  artifactId: "art-slides-1",
                  artifactUrl: "open-artifacts://artifact/art-slides-1",
                  artifactTitle: "术前规划汇报",
                  text: "请补充残肝体积百分比",
                  fromKind: "owner",
                  createdAt: "2026-12-24T09:25:00.000Z",
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/v1/agent/sessions/") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        savedPuts.push({ url, body })
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              session: {
                sessionId: "sess-hist-1",
                scopeKey: String(body.scopeKey ?? ""),
                workspaceId: "ws-oa-ui",
                projectId: "proj-liver",
                studyId: "vol-1",
                title: String(body.title ?? "会话"),
                forkedFromSessionId: null,
                turnCount: Array.isArray(body.turns) ? body.turns.length : 0,
                lastMessagePreview: "",
                modelId: "gpt-5.4",
                pendingWakeCount: 0,
                createdAt: "2026-12-24T09:00:00.000Z",
                updatedAt: new Date().toISOString(),
              },
              turns: body.turns ?? [],
              compactedSummary: null,
              modelCalls: [],
              contextEvents: [],
              pendingOpenArtifactWakes: [],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/v1/open-artifact/status")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              harnessName: "medical-spatial",
              config: { enabled: true, autoStart: true, allowRemoteTypes: false },
              daemonState: "connected",
              daemonUrl: "http://127.0.0.1:41999",
              daemonVersion: "0.35.0",
              daemonError: null,
              runtimeAvailable: true,
              embedOrigins: ["http://127.0.0.1:41999"],
              types: [],
              artifacts: [],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/v1/open-artifact/events")) {
        const encoder = new TextEncoder()
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode("event: ping\ndata: {}\n\n"))
              controller.close()
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        )
      }

      if (url.includes("/v1/open-artifact/sessions/")) {
        return new Response(JSON.stringify({ ok: true, data: { attached: true } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }

      if (url.includes("/v1/open-artifact/tools/call")) {
        const receipt = {
          ok: true,
          kind: "open-artifact",
          action: "publish",
          artifactId: "art-slides-1",
          url: "open-artifacts://artifact/art-slides-1",
          viewUrl: "http://127.0.0.1:41999/a/art-slides-1",
          artifactType: "slides",
          title: "CRLM 术前汇报 PPT",
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              ok: true,
              text: `Published slides.\n\n<!--MS_OA_RECEIPT:${JSON.stringify(receipt)}-->`,
              receipt,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/v1/agent/chat/stream")) {
        streamRound += 1
        const encoder = new TextEncoder()
        const frames =
          streamRound === 1
            ? [
                `event: done\ndata: ${JSON.stringify({
                  type: "done",
                  result: {
                    provider: "codex:oa-test",
                    modelId: "gpt-5.4",
                    api: "openai-responses",
                    latencyMs: 6,
                    content: "",
                    toolCalls: [
                      {
                        id: "tc-oa-pub-1",
                        name: "Artifact",
                        arguments: JSON.stringify({
                          action: "publish",
                          type: "slides",
                          title: "CRLM 术前汇报 PPT",
                        }),
                      },
                    ],
                  },
                })}\n\n`,
              ]
            : [
                `event: text_delta\ndata: ${JSON.stringify({
                  type: "text_delta",
                  delta: "已为你生成 Open Artifacts 汇报幻灯片。",
                })}\n\n`,
                `event: done\ndata: ${JSON.stringify({
                  type: "done",
                  result: {
                    provider: "codex:oa-test",
                    modelId: "gpt-5.4",
                    api: "openai-responses",
                    latencyMs: 8,
                    content: "已为你生成 Open Artifacts 汇报幻灯片。",
                    toolCalls: [],
                  },
                })}\n\n`,
              ]
        return new Response(
          new ReadableStream({
            start(controller) {
              for (const f of frames) controller.enqueue(encoder.encode(f))
              controller.close()
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        )
      }

      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    })

    await act(async () => {
      root.render(
        <StudioClinMeshAgentSidebar
          open
          viewContext={TEST_CONTEXT}
          connection={{
            baseUrl: "http://127.0.0.1:43101",
            workspaceId: "ws-oa-ui",
            sessionToken: "ms_test",
          }}
          fetchImpl={mockFetch}
          onOpenArtifact={(target, origins) =>
            openedTargets.push({ target, origins })
          }
          onCollapse={() => {}}
          onExpand={() => {}}
          onDispatchCommand={() => ({ ok: true, summary: "ok" })}
          onCaptureViewport={() => null}
        />,
      )
      await new Promise((r) => window.setTimeout(r, 40))
    })

    // 1. Hydrated durable session & pending wake banner are visible immediately
    expect(container.textContent).toContain("历史病例术前评估")
    expect(container.textContent).toContain("Tumor_1 体积 46.59 mL")
    expect(
      container.querySelector('[data-testid="open-artifact-pending-wakes"]'),
    ).not.toBeNull()
    expect(container.textContent).toContain("请补充残肝体积百分比")

    // 2. Open durable history popover and verify search & scope controls
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="agent-session-dropdown-trigger"]')!
        .click()
    })
    expect(
      container.querySelector('[data-testid="agent-history-popover"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="agent-history-item-sess-hist-1"]'),
    ).not.toBeNull()

    // Close history menu
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="agent-session-dropdown-trigger"]')!
        .click()
    })

    // 3. Send /artifact slides prompt -> LLM calls Artifact(publish) -> renders OpenArtifactCard & persists session!
    const composer = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="clinmesh-agent-composer-input"]',
    )!
    const setVal = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set
    await act(async () => {
      setVal?.call(composer, "/artifact slides CRLM 术前汇报")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="clinmesh-agent-send-btn"]')!
        .click()
      await new Promise((r) => window.setTimeout(r, 90))
    })

    const card = container.querySelector('[data-testid="open-artifact-card-art-slides-1"]')
    expect(card).not.toBeNull()
    expect(card?.textContent).toContain("CRLM 术前汇报 PPT")
    expect(openedTargets.length).toBeGreaterThanOrEqual(1)
    expect(savedPuts.length).toBeGreaterThanOrEqual(1)
  })

  it("blocks untrusted OpenArtifactFrame origin and renders trusted iframe cleanly", async () => {
    await act(async () => {
      root.render(
        <OpenArtifactFrame
          artifactId="art-1"
          url="open-artifacts://artifact/art-1"
          viewUrl="https://evil.example.com/a/art-1"
          title="Evil"
          artifactType="slides"
          embedOrigins={["http://127.0.0.1:41999"]}
          onClose={() => {}}
        />,
      )
    })
    expect(
      container.querySelector('[data-testid="open-artifact-untrusted-alert"]'),
    ).not.toBeNull()
    expect(container.querySelector('[data-testid="open-artifact-iframe"]')).toBeNull()

    await act(async () => {
      root.render(
        <OpenArtifactFrame
          artifactId="art-1"
          url="open-artifacts://artifact/art-1"
          viewUrl="http://127.0.0.1:41999/a/art-1"
          title="Trusted Deck"
          artifactType="slides"
          embedOrigins={["http://127.0.0.1:41999"]}
          onClose={() => {}}
        />,
      )
    })
    expect(
      container.querySelector('[data-testid="open-artifact-untrusted-alert"]'),
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="open-artifact-iframe"]'),
    ).not.toBeNull()
  })
})
