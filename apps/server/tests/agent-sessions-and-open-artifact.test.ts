import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Harness, HarnessOptions } from "@openartifactsai/harness-kit"
import {
  parseVerifiedOpenArtifactReceipt,
  SERVICE_PERMISSIONS,
} from "@medical-spatial/contracts"
import { createServerRuntime } from "../src/app.js"
import { StudioAgentSessionStore } from "../src/agent-session-store.js"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function createMockHarnessFactory(artifactRootDir: string) {
  let capturedOptions: HarnessOptions | null = null
  const wroteCalls: Array<{ paths: string[]; session?: string }> = []
  const attached: Array<{ session: string; status?: string }> = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let connected = true

  const mockHarness = {
    get connected() {
      return connected
    },
    features: ["embed.origins", "view.open"],
    async ready() {
      connected = true
      return { protocol: 1, features: [] } as never
    },
    async attach(params: { session: string; status?: string }) {
      attached.push({ session: params.session, status: params.status })
      return { key: params.session, inbox: [] }
    },
    async status(caller: string | { session: string }, status: string) {
      const sid = typeof caller === "string" ? caller : caller.session
      attached.push({ session: sid, status })
    },
    async detach() {},
    async rename() {},
    async tools() {
      return []
    },
    async call(name: string, args: Record<string, unknown>) {
      if (name === "Artifact" && args.action === "publish") {
        const title =
          typeof args.title === "string" ? args.title : "Liver Rounds Deck"
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                id: "art-liver-01",
                url: "open-artifacts://artifact/art-liver-01",
                view_url: "http://127.0.0.1:41999/a/art-liver-01",
                title,
                type: typeof args.type === "string" ? args.type : "slides",
                root: artifactRootDir,
              }),
            },
          ],
          structuredContent: {
            id: "art-liver-01",
            url: "open-artifacts://artifact/art-liver-01",
            view_url: "http://127.0.0.1:41999/a/art-liver-01",
            title,
            type: typeof args.type === "string" ? args.type : "slides",
            root: artifactRootDir,
          },
        }
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ok: true }) }],
      }
    },
    async wrote(paths: string[], caller?: { session?: string }) {
      wroteCalls.push({ paths, session: caller?.session })
      return { ok: true as const }
    },
    async open() {
      return { opened: true }
    },
    owns() {
      return true
    },
    async viewUrl() {
      return "http://127.0.0.1:41999/a/art-liver-01"
    },
    async publicUrl() {
      return null
    },
    async embedOrigins() {
      return { origins: ["http://127.0.0.1:41999"] }
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => set?.delete(listener)
    },
    daemon: {
      get stopped() {
        return !connected
      },
      async start() {
        connected = true
        return { pid: 1234, url: "http://127.0.0.1:41999", version: "0.35.0" }
      },
      async stop() {
        connected = false
        return { stopped: null, others: null }
      },
      async restart() {
        connected = true
        return { pid: 1234, url: "http://127.0.0.1:41999", version: "0.35.0" }
      },
    },
    close: vi.fn(() => {
      connected = false
    }),
  } as unknown as Harness

  const factory = async (options: HarnessOptions) => {
    capturedOptions = options
    return mockHarness
  }

  return {
    factory,
    wroteCalls,
    attached,
    getOptions: () => capturedOptions,
    triggerWake: async (params: Parameters<NonNullable<HarnessOptions["wake"]>>[0]) => {
      return capturedOptions?.wake?.(params)
    },
    triggerOpen: async (req: Parameters<NonNullable<HarnessOptions["open"]>>[0]) => {
      return capturedOptions?.open?.(req)
    },
  }
}

describe("Studio Agent Durable Sessions + Open Artifacts Integration", () => {
  it("persists sessions across SQLite restarts, supports search/rename/fork/export/delete and pending wakes", async () => {
    const dir = makeTempDir("ms-agent-sessions-")
    const store1 = new StudioAgentSessionStore(dir)

    const created = store1.upsertSession("ws-1", "sess-liver-1", {
      scopeKey: "study:proj-1:vol-1",
      projectId: "proj-1",
      studyId: "vol-1",
      title: "CRLM 肝脏转移瘤评估",
      modelId: "gpt-5.4",
      turns: [
        {
          id: "u-1",
          role: "user",
          text: "请分析 Couinaud S7 病灶与门静脉右支距离",
          timestamp: "18:01",
        },
        {
          id: "a-1",
          role: "assistant",
          text: "S7 病灶体积 46.59 mL，距门静脉右支约 5.2 mm。",
          timestamp: "18:02",
          openArtifacts: [
            {
              ok: true,
              kind: "open-artifact",
              action: "publish",
              artifactId: "art-liver-01",
              url: "open-artifacts://artifact/art-liver-01",
              viewUrl: "http://127.0.0.1:41999/a/art-liver-01",
              artifactType: "slides",
              title: "术前规划汇报",
            },
          ],
        },
      ],
    })
    expect(created.session.turnCount).toBe(2)
    expect(created.turns[1]?.openArtifacts).toHaveLength(1)

    const forked = store1.forkSession("ws-1", "sess-liver-1", "S7 手术方案对比分支")
    expect(forked.session.forkedFromSessionId).toBe("sess-liver-1")

    const wake = store1.addPendingWake("ws-1", {
      sessionId: "sess-liver-1",
      artifactId: "art-liver-01",
      artifactUrl: "open-artifacts://artifact/art-liver-01",
      artifactTitle: "术前规划汇报",
      text: "请把第 3 页的保留肝体积表改成百分比显示",
      fromKind: "owner",
    })
    expect(wake).not.toBeNull()

    // Close and reopen SQLite from disk to prove restart durability!
    store1.close()
    const store2 = new StudioAgentSessionStore(dir)

    const listed = store2.listSessions("ws-1", { scopeKey: "study:proj-1:vol-1" })
    expect(listed).toHaveLength(2)
    expect(listed.find((s) => s.sessionId === "sess-liver-1")?.pendingWakeCount).toBe(1)

    const searchTitle = store2.searchSessions("ws-1", "方案对比")
    expect(searchTitle).toHaveLength(1)
    expect(searchTitle[0]?.matchedIn).toBe("title")

    const searchContent = store2.searchSessions("ws-1", "46.59 mL")
    expect(searchContent.length).toBeGreaterThanOrEqual(1)
    expect(searchContent[0]?.matchedIn).toBe("content")
    expect(searchContent[0]?.snippet).toContain("46.59 mL")

    const renamed = store2.renameSession("ws-1", "sess-liver-1", "CRLM 终版评估")
    expect(renamed.session.title).toBe("CRLM 终版评估")

    const exported = store2.exportSessionMarkdown("ws-1", "sess-liver-1")
    expect(exported.markdown).toContain("# CRLM 终版评估")
    expect(exported.markdown).toContain("术前规划汇报")

    const afterDismiss = store2.dismissPendingWake(
      "ws-1",
      "sess-liver-1",
      wake!.wakeId,
    )
    expect(afterDismiss.pendingOpenArtifactWakes).toHaveLength(0)

    expect(store2.deleteSession("ws-1", forked.session.sessionId)).toBe(true)
    expect(store2.listSessions("ws-1")).toHaveLength(1)
    store2.close()
  })

  it("exposes /v1/agent/sessions and /v1/open-artifact/* routes with path-jailed file tools, receipt extraction, and wake routing", async () => {
    const dir = makeTempDir("ms-oa-server-")
    const artifactRoot = join(dir, "oa-artifact-root")
    mkdirSync(artifactRoot, { recursive: true })
    writeFileSync(join(artifactRoot, "deck.json"), '{"title":"Init"}', "utf8")
    const outsideSecret = join(dir, "secret.txt")
    writeFileSync(outsideSecret, "TOP_SECRET", "utf8")

    const mock = createMockHarnessFactory(artifactRoot)
    const runtime = createServerRuntime({
      persistentWorker: false,
      sqlitePath: join(dir, "core.sqlite"),
      agentSessionStateDir: dir,
      openArtifactStateDir: dir,
      openArtifact: {
        defaultEnabled: true,
        daemonBin: "mock-daemon-bin",
        harnessFactory: mock.factory,
      },
    })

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
    const headers = {
      host: "127.0.0.1:43101",
      authorization: `Bearer ${issued.token}`,
      "content-type": "application/json",
    }

    try {
      // 1. Persist a session via PUT /v1/agent/sessions/:id
      const putRes = await runtime.app.request(
        "/v1/agent/sessions/sess-oa-1",
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            scopeKey: "study:p1:v1",
            title: "肝段汇报会话",
            modelId: "gpt-5.4",
            turns: [
              {
                id: "u-1",
                role: "user",
                text: "帮我生成一份术前汇报 PPT",
                timestamp: "18:10",
              },
            ],
          }),
        },
      )
      expect(putRes.status).toBe(200)

      // 2. Call Open Artifacts tool `Artifact publish` -> returns verified receipt + marker
      const callRes = await runtime.app.request("/v1/open-artifact/tools/call", {
        method: "POST",
        headers,
        body: JSON.stringify({
          toolName: "Artifact",
          sessionId: "sess-oa-1",
          sessionTitle: "肝段汇报会话",
          args: {
            action: "publish",
            type: "slides",
            title: "肝脏术前规划汇报",
          },
        }),
      })
      expect(callRes.status).toBe(200)
      const callJson = (await callRes.json()) as {
        ok: boolean
        data: { text: string; receipt: { artifactId: string; title: string } | null }
      }
      expect(callJson.ok).toBe(true)
      expect(callJson.data.receipt?.artifactId).toBe("art-liver-01")
      expect(parseVerifiedOpenArtifactReceipt(callJson.data.text)?.title).toBe(
        "肝脏术前规划汇报",
      )

      // 3. Safety guard: reject forbidden `folder` / `adopt` / `scope: "all"`
      const forbiddenRes = await runtime.app.request(
        "/v1/open-artifact/tools/call",
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            toolName: "Artifact",
            sessionId: "sess-oa-1",
            args: { action: "adopt", folder: dir },
          }),
        },
      )
      expect(forbiddenRes.status).toBe(403)

      // 4. Path-jailed file tools: allow reading/writing inside artifact root, block outside
      const listRes = await runtime.app.request("/v1/open-artifact/files/list", {
        method: "POST",
        headers,
        body: JSON.stringify({ path: artifactRoot, sessionId: "sess-oa-1" }),
      })
      expect(listRes.status).toBe(200)

      const writeRes = await runtime.app.request("/v1/open-artifact/files/write", {
        method: "POST",
        headers,
        body: JSON.stringify({
          path: join(artifactRoot, "slides", "s1.html"),
          content: "<h1>CRLM-CT-1005</h1>",
          sessionId: "sess-oa-1",
        }),
      })
      expect(writeRes.status).toBe(200)
      expect(mock.wroteCalls).toHaveLength(1)

      const escapeRead = await runtime.app.request("/v1/open-artifact/files/read", {
        method: "POST",
        headers,
        body: JSON.stringify({ path: outsideSecret, sessionId: "sess-oa-1" }),
      })
      expect(escapeRead.status).toBe(403)

      // 5. Bidirectional wake: comment from owner persists into pendingOpenArtifactWakes on sess-oa-1
      const wakeAns = await mock.triggerWake({
        session: "sess-oa-1",
        workspace: dir,
        artifact: "open-artifacts://artifact/art-liver-01",
        text: "把第 2 页改成保留肝体积对比图",
        source: {
          kind: "comment",
          title: "肝脏术前规划汇报",
          from: { kind: "owner" },
        },
      } as never)
      expect(wakeAns).toBe("drafted")

      const detailRes = await runtime.app.request(
        "/v1/agent/sessions/sess-oa-1",
        { headers },
      )
      expect(detailRes.status).toBe(200)
      const detailJson = (await detailRes.json()) as {
        data: { pendingOpenArtifactWakes: Array<{ text: string; artifactTitle: string }> }
      }
      expect(detailJson.data.pendingOpenArtifactWakes).toHaveLength(1)
      expect(detailJson.data.pendingOpenArtifactWakes[0]?.text).toContain(
        "保留肝体积对比图",
      )
    } finally {
      await runtime.close()
    }
  })
})
