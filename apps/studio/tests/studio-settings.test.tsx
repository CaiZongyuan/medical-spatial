// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmProviderCatalogData } from "@medical-spatial/contracts"
import { ThemeProvider } from "../src/components/theme-provider"
import { StudioSettingsView } from "../src/components/settings/StudioSettingsView"
import {
  DEFAULT_STUDIO_SETTINGS,
  readStudioSettings,
  writeStudioSettings,
} from "../src/lib/studio-settings-store"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_CATALOG: LlmProviderCatalogData = {
  discoveryEnabled: true,
  scannedAt: "2026-12-23T06:00:00.000Z",
  localProviders: [
    {
      id: "codex:magpie",
      source: "codex",
      providerKey: "magpie",
      displayName: "Codex · magpie",
      api: "openai-responses",
      baseUrlHost: "127.0.0.1:3425",
      originPath: "~/.codex/config.toml",
      authReady: true,
      authKind: "bearer-token",
      defaultModelId: "gpt-5.4-codex",
      defaultThinkingLevel: "high",
      models: [
        {
          id: "gpt-5.4-codex",
          name: "GPT-5.4 Codex",
          api: "openai-responses",
          contextWindow: 272_000,
          maxTokens: 16_384,
          reasoning: true,
          supportedThinkingLevels: ["off", "low", "medium", "high", "xhigh"],
          supportsAdaptiveThinking: false,
          isDefault: true,
        },
        {
          id: "gpt-5.3-codex",
          name: "GPT-5.3 Codex",
          api: "openai-responses",
          contextWindow: 200_000,
          maxTokens: 16_384,
          reasoning: true,
          supportedThinkingLevels: ["off", "low", "medium", "high"],
          supportsAdaptiveThinking: false,
        },
      ],
    },
    {
      id: "claude:local",
      source: "claude",
      providerKey: "claude-code",
      displayName: "Claude Code",
      api: "anthropic-messages",
      baseUrlHost: "api.anthropic.com",
      originPath: "~/.claude/settings.json",
      authReady: true,
      authKind: "oauth",
      defaultModelId: "claude-sonnet-4-6",
      defaultThinkingLevel: "medium",
      models: [
        {
          id: "claude-sonnet-4-6",
          name: "claude-sonnet-4-6 (Sonnet)",
          api: "anthropic-messages",
          contextWindow: 200_000,
          maxTokens: 16_384,
          reasoning: true,
          supportedThinkingLevels: ["off", "low", "medium", "high", "max"],
          supportsAdaptiveThinking: true,
          isDefault: true,
        },
      ],
    },
    {
      id: "pi:gateway",
      source: "pi",
      providerKey: "gateway",
      displayName: "Pi · Gateway",
      api: "openai-completions",
      baseUrlHost: "127.0.0.1:3425",
      originPath: "~/.pi/agent/models.json",
      authReady: true,
      authKind: "api-key",
      defaultModelId: "glm-5.3-flash",
      defaultThinkingLevel: null,
      models: [
        {
          id: "glm-5.3-flash",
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
  byokCredentials: {
    "openai-compatible": {
      configured: false,
      keyPreview: null,
      baseUrlHost: null,
      updatedAt: null,
    },
    anthropic: {
      configured: false,
      keyPreview: null,
      baseUrlHost: null,
      updatedAt: null,
    },
    gemini: {
      configured: false,
      keyPreview: null,
      baseUrlHost: null,
      updatedAt: null,
    },
    ollama: {
      configured: false,
      keyPreview: null,
      baseUrlHost: null,
      updatedAt: null,
    },
  },
}

describe("StudioSettingsView (ClinMesh-style Settings Center + Local CLI Providers)", () => {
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

  it("renders discovered Codex, Claude, and Pi local providers, selects Codex for Agent, and tests connection", async () => {
    let testPayloadSeen: Record<string, unknown> | null = null
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers/catalog")) {
        return new Response(JSON.stringify({ ok: true, data: MOCK_CATALOG }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.includes("/v1/agent/providers/test")) {
        testPayloadSeen = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              ok: true,
              provider: "codex:magpie",
              modelId: "gpt-5.4-codex",
              api: "openai-responses",
              latencyMs: 42,
              message: "连接成功（协议：openai-responses，模型：gpt-5.4-codex）。",
              replyPreview: "OK",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    })

    await act(async () => {
      root.render(
        <ThemeProvider defaultTheme="light" storageKey="test-settings-theme">
          <StudioSettingsView
            connection={{
              baseUrl: "http://127.0.0.1:43101",
              workspaceId: "ws-demo",
              sessionToken: "ms_browser_test",
            }}
            snapshot={null}
            sidebarCollapsed={false}
            fetchImpl={mockFetch}
            onBackToWorkspace={() => {}}
            onToggleSidebarDefault={() => {}}
            onOpenConnectionDialog={() => {}}
            onOpenAgentSidebar={() => {}}
            onOpenCasesDirectory={() => {}}
            onRefreshWorkspace={() => {}}
          />
        </ThemeProvider>,
      )
    })

    // All three CLI sources (Codex / Claude / Pi) are discovered and displayed
    expect(
      container.querySelector('[data-testid="local-provider-card-codex:magpie"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="local-provider-card-claude:local"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="local-provider-card-pi:gateway"]'),
    ).not.toBeNull()

    // Select Codex local provider for Studio Agent
    const selectCodexBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="select-local-provider-codex:magpie"]',
    )
    expect(selectCodexBtn).not.toBeNull()
    await act(async () => {
      selectCodexBtn!.click()
    })

    const nextSettings = readStudioSettings()
    expect(nextSettings.agent.mode).toBe("local-cli")
    expect(nextSettings.agent.localProviderId).toBe("codex:magpie")
    expect(nextSettings.agent.modelId).toBe("gpt-5.4-codex")
    expect(nextSettings.agent.reasoningEffort).toBe("high")

    // Trigger live connection test against selected Codex provider
    const testBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-test-connection-btn"]',
    )
    await act(async () => {
      testBtn!.click()
    })

    expect(testPayloadSeen).toMatchObject({
      mode: "local-cli",
      localProviderId: "codex:magpie",
      modelId: "gpt-5.4-codex",
    })
    const resultEl = container.querySelector('[data-testid="settings-test-result"]')
    expect(resultEl?.textContent).toContain("连接成功")
    expect(resultEl?.textContent).toContain("codex:magpie")
  })

  it("protects BYOK API keys with server encryption (zero browser localStorage persistence) and switches settings tabs cleanly", async () => {
    let savedToServer = false
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/agent/providers/credentials")) {
        savedToServer = true
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              provider: "openai-compatible",
              status: {
                configured: true,
                keyPreview: "sk-••••5678",
                baseUrlHost: "api.openai.com",
                updatedAt: "2026-12-23T06:01:00.000Z",
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            ...MOCK_CATALOG,
            byokCredentials: {
              ...MOCK_CATALOG.byokCredentials,
              "openai-compatible": {
                configured: savedToServer,
                keyPreview: savedToServer ? "sk-••••5678" : null,
                baseUrlHost: savedToServer ? "api.openai.com" : null,
                updatedAt: savedToServer ? "2026-12-23T06:01:00.000Z" : null,
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    })

    await act(async () => {
      root.render(
        <ThemeProvider defaultTheme="light" storageKey="test-settings-theme-2">
          <StudioSettingsView
            connection={{
              baseUrl: "http://127.0.0.1:43101",
              workspaceId: "ws-demo",
              sessionToken: "ms_browser_test",
            }}
            snapshot={null}
            sidebarCollapsed={false}
            fetchImpl={mockFetch}
            onBackToWorkspace={() => {}}
            onToggleSidebarDefault={() => {}}
            onOpenConnectionDialog={() => {}}
            onOpenAgentSidebar={() => {}}
            onOpenCasesDirectory={() => {}}
            onRefreshWorkspace={() => {}}
          />
        </ThemeProvider>,
      )
    })

    // Switch to BYOK mode
    const byokCard = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-mode-card-byok"]',
    )
    await act(async () => {
      byokCard!.click()
    })

    const keyInput = container.querySelector<HTMLInputElement>(
      '[data-testid="settings-byok-apikey-input"]',
    )
    expect(keyInput).not.toBeNull()
    expect(keyInput!.hasAttribute("data-agent-secret")).toBe(true)
    expect(keyInput!.hasAttribute("data-agent-hidden")).toBe(true)

    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set
    await act(async () => {
      nativeSetter?.call(keyInput, "sk-never-store-in-browser-5678")
      keyInput!.dispatchEvent(new Event("input", { bubbles: true }))
    })

    const saveBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-save-cred-btn"]',
    )
    await act(async () => {
      saveBtn!.click()
    })

    expect(savedToServer).toBe(true)
    // Browser storage must NEVER contain the API key
    expect(window.localStorage.getItem("ms-studio-settings:v1") ?? "").not.toContain(
      "sk-never-store-in-browser-5678",
    )
    expect(
      container.querySelector('[data-testid="settings-server-cred-badge"]')
        ?.textContent,
    ).toContain("sk-••••5678")

    // Switch to Approvals tab and toggle 3D reconstruction to auto
    const approvalsNav = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-nav-agent-approvals"]',
    )
    await act(async () => {
      approvalsNav!.click()
    })
    const autoBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="approval-reconstruct3d-auto"]',
    )
    await act(async () => {
      autoBtn!.click()
    })
    expect(readStudioSettings().agent.approvals.reconstruct3d).toBe("auto")

    // Switch to Appearance tab and bump font size
    const appearanceNav = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-nav-appearance"]',
    )
    await act(async () => {
      appearanceNav!.click()
    })
    const font15 = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-fontsize-15"]',
    )
    await act(async () => {
      font15!.click()
    })
    expect(readStudioSettings().appearance.fontSizePx).toBe(15)
  })
})
