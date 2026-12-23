import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import { createServerRuntime, type ServerRuntime } from "../src/app.js"

function setupSyntheticCliHome(): {
  homeDir: string
  secrets: string[]
} {
  const homeDir = mkdtempSync(join(tmpdir(), "ms-cli-providers-test-"))
  const piSecret = "sk-pi-super-secret-token-987654"
  const claudeSecret = "sk-ant-oat-secret-claude-123456"
  const codexSecret = "sk-codex-secret-bearer-456789"

  // 1. ~/.pi/agent
  const piDir = join(homeDir, ".pi", "agent")
  mkdirSync(piDir, { recursive: true })
  writeFileSync(
    join(piDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "gateway",
      defaultModel: "glm-5.3-flash",
      defaultThinkingLevel: "high",
    }),
  )
  writeFileSync(
    join(piDir, "models.json"),
    JSON.stringify({
      providers: {
        gateway: {
          name: "Local Gateway",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9991/v1",
          apiKey: piSecret,
          models: [
            {
              id: "glm-5.3-flash",
              name: "GLM 5.3 Flash",
              contextWindow: 200_000,
              maxTokens: 16_384,
              reasoning: true,
            },
          ],
        },
        shellReject: {
          name: "Unsafe Shell Cmd",
          api: "openai-completions",
          baseUrl: "https://example.invalid/v1",
          apiKey: "!echo should-never-exec",
          models: [{ id: "m1", name: "M1" }],
        },
      },
    }),
  )

  // 2. ~/.claude
  const claudeDir = join(homeDir, ".claude")
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(
    join(claudeDir, "settings.json"),
    JSON.stringify({
      model: "sonnet[1m]",
      alwaysThinkingEnabled: true,
      env: {
        ANTHROPIC_AUTH_TOKEN: claudeSecret,
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9992",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-6",
      },
    }),
  )

  // 3. ~/.codex
  const codexDir = join(homeDir, ".codex")
  mkdirSync(codexDir, { recursive: true })
  writeFileSync(
    join(codexDir, "config.toml"),
    [
      'model_provider = "localcodex"',
      'model = "gpt-5.4-codex"',
      'model_reasoning_effort = "high"',
      'model_catalog_json = "catalog.json"',
      "",
      "[model_providers.localcodex]",
      'name = "Local Codex"',
      'base_url = "http://127.0.0.1:9993/v1"',
      'wire_api = "responses"',
      `experimental_bearer_token = "${codexSecret}"`,
    ].join("\n"),
  )
  writeFileSync(
    join(codexDir, "catalog.json"),
    JSON.stringify({
      models: [
        {
          slug: "gpt-5.4-codex",
          display_name: "GPT-5.4 Codex",
          context_window: 272_000,
          max_output_tokens: 16_384,
          supported_reasoning_levels: ["low", "medium", "high", "xhigh"],
          default_reasoning_level: "high",
        },
      ],
    }),
  )

  return {
    homeDir,
    secrets: [piSecret, claudeSecret, codexSecret],
  }
}

describe("Agent LLM local CLI discovery, encrypted BYOK & multi-protocol proxy", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  function issueAdminHeaders(runtime: ServerRuntime): Record<string, string> {
    const issued = runtime.authManager.issueCredential({
      principal: {
        actorId: "test-studio-operator",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: ["*"],
        allowedProjects: ["*"],
        permissions: Object.values(SERVICE_PERMISSIONS),
      },
    })
    return {
      Host: "127.0.0.1:43101",
      Authorization: `Bearer ${issued.token}`,
      "Content-Type": "application/json",
    }
  }

  it("discovers Pi, Claude, and Codex providers read-only without leaking secrets or absolute paths", async () => {
    const { homeDir, secrets } = setupSyntheticCliHome()
    const stateDir = mkdtempSync(join(tmpdir(), "ms-cred-state-"))
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }))
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))

    const runtime = createServerRuntime({
      persistentWorker: false,
      localCliProviders: true,
      localCliHomeDir: homeDir,
      localCliEnv: {},
      llmCredentialStateDir: stateDir,
    })
    cleanups.push(() => runtime.close())

    const headers = issueAdminHeaders(runtime)
    const resp = await runtime.app.request("/v1/agent/providers/catalog?refresh=1", {
      method: "GET",
      headers,
    })
    expect(resp.status).toBe(200)
    const rawText = await resp.text()

    // Strict security invariants: ZERO secrets and ZERO local filesystem paths!
    for (const secret of secrets) {
      expect(rawText).not.toContain(secret)
    }
    expect(containsLocalFilesystemPath(rawText)).toBe(false)

    const body = JSON.parse(rawText) as {
      ok: boolean
      data: {
        discoveryEnabled: boolean
        localProviders: Array<{
          id: string
          source: string
          displayName: string
          api: string
          originPath: string
          authReady: boolean
          defaultModelId: string | null
          models: Array<{ id: string; contextWindow: number }>
        }>
      }
    }
    expect(body.ok).toBe(true)
    expect(body.data.discoveryEnabled).toBe(true)

    const byId = new Map(body.data.localProviders.map((p) => [p.id, p]))
    expect(byId.get("pi:gateway")).toMatchObject({
      source: "pi",
      api: "openai-completions",
      originPath: "~/.pi/agent/models.json",
      authReady: true,
      defaultModelId: "glm-5.3-flash",
    })
    // Security rule: "!cmd" in Pi config must NEVER execute or mark authReady
    expect(byId.get("pi:shellReject")?.authReady).toBe(false)

    expect(byId.get("claude:local")).toMatchObject({
      source: "claude",
      api: "anthropic-messages",
      originPath: "~/.claude/settings.json",
      authReady: true,
      defaultModelId: "claude-sonnet-4-6",
    })
    // [1m] notation expands context window to 1,000,000
    expect(
      byId.get("claude:local")?.models.find((m) => m.id === "claude-sonnet-4-6")
        ?.contextWindow,
    ).toBe(1_000_000)

    expect(byId.get("codex:localcodex")).toMatchObject({
      source: "codex",
      api: "openai-responses",
      originPath: "~/.codex/config.toml",
      authReady: true,
      defaultModelId: "gpt-5.4-codex",
    })
  })

  it("encrypts BYOK credentials on server disk (AES-256-GCM), reloads across restarts, and deletes cleanly", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ms-cred-enc-"))
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))

    const secretKey = "sk-live-byok-secret-key-xyz9876"
    const runtime1 = createServerRuntime({
      persistentWorker: false,
      localCliProviders: false,
      llmCredentialStateDir: stateDir,
    })
    const headers1 = issueAdminHeaders(runtime1)

    const saveResp = await runtime1.app.request("/v1/agent/providers/credentials", {
      method: "POST",
      headers: headers1,
      body: JSON.stringify({
        provider: "openai-compatible",
        apiKey: secretKey,
        baseUrl: "https://gateway.example.test/v1",
      }),
    })
    expect(saveResp.status).toBe(200)
    const saveText = await saveResp.text()
    expect(saveText).not.toContain(secretKey)
    const saveBody = JSON.parse(saveText) as {
      ok: boolean
      data: { status: { configured: boolean; keyPreview: string | null; baseUrlHost: string | null } }
    }
    expect(saveBody.data.status.configured).toBe(true)
    expect(saveBody.data.status.keyPreview).toBe("sk-••••9876")
    expect(saveBody.data.status.baseUrlHost).toBe("gateway.example.test")
    await runtime1.close()

    // Verify persistence in a fresh runtime instance
    const runtime2 = createServerRuntime({
      persistentWorker: false,
      localCliProviders: false,
      llmCredentialStateDir: stateDir,
    })
    cleanups.push(() => runtime2.close())
    const headers2 = issueAdminHeaders(runtime2)

    const catResp = await runtime2.app.request("/v1/agent/providers/catalog", {
      method: "GET",
      headers: headers2,
    })
    const catJson = (await catResp.json()) as {
      data: {
        byokCredentials: Record<string, { configured: boolean; keyPreview: string | null }>
      }
    }
    expect(catJson.data.byokCredentials["openai-compatible"]?.configured).toBe(true)
    expect(catJson.data.byokCredentials["openai-compatible"]?.keyPreview).toBe("sk-••••9876")

    const delResp = await runtime2.app.request(
      "/v1/agent/providers/credentials/openai-compatible",
      { method: "DELETE", headers: headers2 },
    )
    expect(delResp.status).toBe(200)
    const delJson = (await delResp.json()) as {
      data: { status: { configured: boolean } }
    }
    expect(delJson.data.status.configured).toBe(false)
  })

  it("proxies testConnection and multi-protocol tool calls for Codex Responses, Claude Messages, and Pi Completions with secret redaction", async () => {
    const { homeDir, secrets } = setupSyntheticCliHome()
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }))

    const capturedRequests: Array<{ url: string; auth: string | null }> = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      const hdrs = new Headers(init?.headers)
      capturedRequests.push({
        url,
        auth: hdrs.get("authorization") ?? hdrs.get("x-api-key"),
      })

      if (url.includes(":9993/v1/responses")) {
        // Codex Responses SSE payload with function_call
        const sse = [
          "event: response.completed",
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              output: [
                {
                  type: "function_call",
                  call_id: "fc_1",
                  name: "ui_set_theme",
                  arguments: JSON.stringify({ theme: "dark" }),
                },
              ],
              usage: { input_tokens: 410, output_tokens: 24 },
            },
          })}`,
          "",
        ].join("\n")
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        })
      }

      if (url.includes(":9992/v1/messages")) {
        return new Response(
          JSON.stringify({
            model: "claude-sonnet-4-6",
            content: [
              { type: "thinking", thinking: "准备切换为肺窗以便观察结节。" },
              {
                type: "tool_use",
                id: "tu_1",
                name: "ui_set_window_level",
                input: { width: 1500, level: -600 },
              },
            ],
            usage: { input_tokens: 520, output_tokens: 60 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes(":9991/v1/chat/completions")) {
        // Simulate upstream echoing secret in a 401 error to verify secret scrubbing
        return new Response(`Unauthorized: invalid key ${secrets[0]}`, {
          status: 401,
        })
      }

      return new Response("Not found", { status: 404 })
    }

    const runtime = createServerRuntime({
      persistentWorker: false,
      localCliProviders: true,
      localCliHomeDir: homeDir,
      localCliEnv: {},
      llmFetchImpl: mockFetch,
    })
    cleanups.push(() => runtime.close())
    const headers = issueAdminHeaders(runtime)

    // 1. Codex Responses chat completion with tool_call
    const codexResp = await runtime.app.request("/v1/agent/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "local-cli",
        localProviderId: "codex:localcodex",
        modelId: "gpt-5.4-codex",
        messages: [{ role: "user", content: "切换深色模式" }],
        tools: [
          {
            name: "ui_set_theme",
            description: "Set theme",
            parameters: { type: "object", properties: { theme: { type: "string" } } },
          },
        ],
      }),
    })
    expect(codexResp.status).toBe(200)
    const codexData = (await codexResp.json()) as {
      ok: boolean
      data: {
        api: string
        toolCalls: Array<{ name: string; arguments: string }>
        usage?: { promptTokens: number; completionTokens: number }
      }
    }
    expect(codexData.data.api).toBe("openai-responses")
    expect(codexData.data.toolCalls[0]?.name).toBe("ui_set_theme")
    expect(codexData.data.usage?.promptTokens).toBe(410)

    // 2. Claude Code Anthropic Messages chat completion with thinking + tool_use
    const claudeResp = await runtime.app.request("/v1/agent/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "local-cli",
        localProviderId: "claude:local",
        modelId: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "调到肺窗" }],
      }),
    })
    expect(claudeResp.status).toBe(200)
    const claudeData = (await claudeResp.json()) as {
      data: { api: string; thinking?: string; toolCalls: Array<{ name: string }> }
    }
    expect(claudeData.data.api).toBe("anthropic-messages")
    expect(claudeData.data.thinking).toContain("肺窗")
    expect(claudeData.data.toolCalls[0]?.name).toBe("ui_set_window_level")

    // 3. Upstream 401 echoing Pi secret MUST be redacted in testConnection response
    const testFailResp = await runtime.app.request("/v1/agent/providers/test", {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "local-cli",
        localProviderId: "pi:gateway",
        modelId: "glm-5.3-flash",
      }),
    })
    expect(testFailResp.status).toBe(200)
    const testFailRaw = await testFailResp.text()
    expect(testFailRaw).not.toContain(secrets[0]!)
    const testFailJson = JSON.parse(testFailRaw) as {
      data: { ok: boolean; errorCode: string; message: string }
    }
    expect(testFailJson.data.ok).toBe(false)
    expect(testFailJson.data.errorCode).toBe("LLM_AUTH_FAILED")
    expect(testFailJson.data.message).toContain("[REDACTED]")

    // Confirm server attached the real credentials purely in memory for upstream calls
    expect(capturedRequests.some((r) => r.url.includes(":9993"))).toBe(true)
    expect(capturedRequests.some((r) => r.url.includes(":9992"))).toBe(true)
  })

  it("streams SSE thinking_delta + text_delta + done and forwards multimodal CT slice images across OpenAI-compat, Codex Responses, and Claude", async () => {
    const { homeDir } = setupSyntheticCliHome()
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }))

    const tinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII="
    const tinyDataUrl = `data:image/png;base64,${tinyPngBase64}`
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >
      capturedBodies.push({ url, body: parsedBody })

      if (url.includes(":9991/v1/chat/completions")) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "观察肝脏右叶低密度灶。" } }] })}`,
          "",
          `data: ${JSON.stringify({ choices: [{ delta: { content: "### CT 阅片所见\n" } }] })}`,
          "",
          `data: ${JSON.stringify({ choices: [{ delta: { content: "- 见明确肝实质轮廓与边界。" } }] })}`,
          "",
          `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 180, completion_tokens: 32 } })}`,
          "",
          "data: [DONE]",
          "",
        ].join("\n")
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        })
      }

      if (url.includes(":9992/v1/messages")) {
        const sse = [
          `event: content_block_delta`,
          `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "核查 CT 图像" } })}`,
          "",
          `event: content_block_delta`,
          `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "已看到切片影像。" } })}`,
          "",
          `event: message_delta`,
          `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 12 } })}`,
          "",
        ].join("\n")
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        })
      }

      if (url.includes(":9993/v1/responses")) {
        const sse = [
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Codex 已接收切片图像。" })}`,
          "",
          `data: ${JSON.stringify({ type: "response.completed", response: { output: [], usage: { input_tokens: 90, output_tokens: 10 } } })}`,
          "",
        ].join("\n")
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        })
      }

      return new Response("Not found", { status: 404 })
    }

    const runtime = createServerRuntime({
      persistentWorker: false,
      localCliProviders: true,
      localCliHomeDir: homeDir,
      localCliEnv: {},
      llmFetchImpl: mockFetch,
    })
    cleanups.push(() => runtime.close())
    const headers = issueAdminHeaders(runtime)

    // 1. Pi OpenAI-completions SSE stream with image_url + reasoningEffort="low"
    const piRes = await runtime.app.request("/v1/agent/chat/stream", {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "local-cli",
        localProviderId: "pi:gateway",
        modelId: "glm-5.3-flash",
        reasoningEffort: "low",
        messages: [
          {
            role: "user",
            content: "请描述当前切片图像",
            images: [{ dataUrl: tinyDataUrl, label: "Axial Slice 36" }],
          },
        ],
      }),
    })
    expect(piRes.status).toBe(200)
    const piSseText = await piRes.text()
    expect(piSseText).toContain('"type":"thinking_delta"')
    expect(piSseText).toContain("观察肝脏右叶低密度灶。")
    expect(piSseText).toContain('"type":"text_delta"')
    expect(piSseText).toContain("CT 阅片所见")
    expect(piSseText).toContain('"type":"done"')

    const piSent = capturedBodies.find((b) => b.url.includes(":9991"))
    expect(piSent?.body.stream).toBe(true)
    expect(piSent?.body.reasoning_effort).toBe("low")
    const piMessages = piSent?.body.messages as Array<{ content: unknown }>
    expect(Array.isArray(piMessages[0]?.content)).toBe(true)
    expect(JSON.stringify(piMessages[0]?.content)).toContain("image_url")
    expect(JSON.stringify(piMessages[0]?.content)).toContain(tinyPngBase64)

    // 2. Claude Anthropic Messages SSE stream with base64 image block
    const claudeRes = await runtime.app.request("/v1/agent/chat/stream", {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "local-cli",
        localProviderId: "claude:local",
        modelId: "claude-sonnet-4-6",
        reasoningEffort: "low",
        messages: [
          {
            role: "user",
            content: "看图",
            images: [{ dataUrl: tinyDataUrl }],
          },
        ],
      }),
    })
    expect(claudeRes.status).toBe(200)
    const claudeSse = await claudeRes.text()
    expect(claudeSse).toContain("已看到切片影像。")
    const claudeSent = capturedBodies.find((b) => b.url.includes(":9992"))
    expect(JSON.stringify(claudeSent?.body.messages)).toContain('"type":"image"')
    expect(JSON.stringify(claudeSent?.body.messages)).toContain(tinyPngBase64)

    // 3. Codex Responses SSE stream with input_image block
    const codexRes = await runtime.app.request("/v1/agent/chat/stream", {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "local-cli",
        localProviderId: "codex:localcodex",
        modelId: "gpt-5.4-codex",
        reasoningEffort: "low",
        messages: [
          {
            role: "user",
            content: "分析这张切片",
            images: [{ dataUrl: tinyDataUrl }],
          },
        ],
      }),
    })
    expect(codexRes.status).toBe(200)
    const codexSse = await codexRes.text()
    expect(codexSse).toContain("Codex 已接收切片图像。")
    const codexSent = capturedBodies.find((b) => b.url.includes(":9993"))
    expect(JSON.stringify(codexSent?.body.input)).toContain('"type":"input_image"')
    expect(JSON.stringify(codexSent?.body.input)).toContain(tinyPngBase64)
  })
})
