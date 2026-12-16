// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type {
  AgentSessionEvent,
  ContextCompactionSnapshot,
  DurableSessionRecord,
  ModelCatalogEntry,
  ThinkingLevel,
} from "@medical-spatial/agent-sdk"
import {
  hasSensitiveLeak,
  type AssistantActivityItem,
  type AssistantApprovalViewModel,
  type AssistantConnectionState,
} from "../src/index.js"
import {
  SharedHostAssistantView,
  createReferenceHostRuntimeBundle,
  type ReferenceHostKind,
  type ReferenceHostRuntimeBundle,
} from "../src/testing.js"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

interface TestHarnessHandle {
  readonly bundle: ReferenceHostRuntimeBundle
  readonly getSession: () => DurableSessionRecord
  readonly setConnectionState: (state: AssistantConnectionState) => void
  readonly incrementResyncCount: () => void
  readonly setActiveToolName: (name: string | null) => void
  readonly setElapsedMs: (ms: number) => void
  readonly setStopLifecycle: (lc: "none" | "stopping" | "stopped") => void
  readonly setCollapsed: (collapsed: boolean) => void
  readonly setDomainApprovals: (
    approvals: readonly AssistantApprovalViewModel[],
  ) => void
  readonly appendExtraActivity: (item: AssistantActivityItem) => void
  readonly syncFromRuntime: () => Promise<DurableSessionRecord>
}

function DualHostTestApp({
  bundle,
  initialSession,
  initialEvents,
  initialCompactions,
  onReady,
}: {
  readonly bundle: ReferenceHostRuntimeBundle
  readonly initialSession: DurableSessionRecord
  readonly initialEvents: readonly AgentSessionEvent[]
  readonly initialCompactions: readonly ContextCompactionSnapshot[]
  readonly onReady: (handle: TestHarnessHandle) => void
}) {
  const [session, setSession] =
    React.useState<DurableSessionRecord>(initialSession)
  const [events, setEvents] =
    React.useState<readonly AgentSessionEvent[]>(initialEvents)
  const [compactions, setCompactions] =
    React.useState<readonly ContextCompactionSnapshot[]>(initialCompactions)
  const [extraActivities, setExtraActivities] = React.useState<
    readonly AssistantActivityItem[]
  >([])
  const [domainApprovals, setDomainApprovals] = React.useState<
    readonly AssistantApprovalViewModel[]
  >([bundle.createDomainApprovalSample()])
  const [connectionState, setConnectionState] =
    React.useState<AssistantConnectionState>("connected")
  const [resyncCount, setResyncCount] = React.useState(0)
  const [elapsedMs, setElapsedMs] = React.useState(0)
  const [activeToolName, setActiveToolName] = React.useState<string | null>(
    null,
  )
  const [stopLifecycle, setStopLifecycle] = React.useState<
    "none" | "stopping" | "stopped"
  >("none")
  const [collapsed, setCollapsed] = React.useState(false)
  const [reducedOverride, setReducedOverride] = React.useState<boolean | null>(
    null,
  )

  const sessionRef = React.useRef(session)
  sessionRef.current = session

  const syncFromRuntime = React.useCallback(async () => {
    const latest = await bundle.runtime.getSession(bundle.sessionId)
    const listed = await bundle.storage.listEventsSince(bundle.sessionId, 0)
    const snaps = await bundle.storage.listCompactionSnapshots(bundle.sessionId)
    setSession(latest)
    setEvents(listed.events)
    setCompactions(snaps)
    return latest
  }, [bundle])

  React.useEffect(() => {
    onReady({
      bundle,
      getSession: () => sessionRef.current,
      setConnectionState,
      incrementResyncCount: () => setResyncCount((c) => c + 1),
      setActiveToolName,
      setElapsedMs,
      setStopLifecycle,
      setCollapsed,
      setDomainApprovals,
      appendExtraActivity: (item) =>
        setExtraActivities((prev) => [...prev, item]),
      syncFromRuntime,
    })
  }, [bundle, onReady, syncFromRuntime])

  const handleSelectModel = React.useCallback(
    async (model: ModelCatalogEntry) => {
      await bundle.runtime.selectModel(bundle.sessionId, {
        providerId: model.providerId,
        modelId: model.modelId,
        requestedThinkingLevel: sessionRef.current.modelSelection.requestedThinkingLevel,
      })
      await syncFromRuntime()
    },
    [bundle, syncFromRuntime],
  )

  const handleSelectThinking = React.useCallback(
    async (level: ThinkingLevel) => {
      await bundle.runtime.selectModel(bundle.sessionId, {
        providerId: sessionRef.current.modelSelection.providerId,
        modelId: sessionRef.current.modelSelection.modelId,
        requestedThinkingLevel: level,
      })
      await syncFromRuntime()
    },
    [bundle, syncFromRuntime],
  )

  const handleApproveTool = React.useCallback(
    async (approvalId: string) => {
      await bundle.runtime.resolveToolApproval(bundle.sessionId, approvalId, {
        decision: "allow",
        decidedBy: bundle.operatorId,
        reason: "Approved via shared AssistantApprovalCard",
      })
      await syncFromRuntime()
    },
    [bundle, syncFromRuntime],
  )

  const handleDenyTool = React.useCallback(
    async (approvalId: string) => {
      await bundle.runtime.resolveToolApproval(bundle.sessionId, approvalId, {
        decision: "deny",
        decidedBy: bundle.operatorId,
        reason: "Denied via shared AssistantApprovalCard",
      })
      await syncFromRuntime()
    },
    [bundle, syncFromRuntime],
  )

  const handleStop = React.useCallback(async () => {
    setStopLifecycle("stopping")
    await bundle.runtime.stop(bundle.sessionId, "operator_clicked_stop")
    await syncFromRuntime()
    setStopLifecycle("stopped")
  }, [bundle, syncFromRuntime])

  const handleResync = React.useCallback(async () => {
    setConnectionState("resyncing")
    await syncFromRuntime()
    setResyncCount((c) => c + 1)
    setConnectionState("connected")
  }, [syncFromRuntime])

  return (
    <div>
      {/* Unrelated host input to verify zero focus theft across live updates */}
      <input
        id="host-focus-anchor"
        data-testid="host-focus-anchor"
        aria-label="宿主临床记录输入"
        defaultValue="focus-stays-here"
      />
      <SharedHostAssistantView
        hostId={bundle.hostKind}
        hostLabel={bundle.hostLabel}
        theme={bundle.theme}
        models={bundle.initialModels}
        session={session}
        egressPolicy={bundle.egressPolicy}
        events={events}
        compactions={compactions}
        extraActivities={extraActivities}
        domainApprovals={domainApprovals}
        connectionState={connectionState}
        resyncCount={resyncCount}
        elapsedMs={elapsedMs}
        activeToolName={activeToolName}
        stopLifecycle={stopLifecycle}
        reducedMotionOverride={reducedOverride}
        collapsed={collapsed}
        testIdPrefix={bundle.hostKind}
        hostSpecificSlot={
          bundle.hostKind === "studio" ? (
            <div data-testid="studio-only-spatial-slot">
              Studio 专属：第 12–16 层空间投影缩略图与候选差异叠加（保留在 Studio 内）
            </div>
          ) : (
            <div data-testid="clinmesh-only-his-slot">
              ClinMesh 专属：门诊病历摘要与检验面板（保留在 ClinMesh 内）
            </div>
          )
        }
        onSelectModel={(model) => {
          void handleSelectModel(model)
        }}
        onSelectThinking={(level) => {
          void handleSelectThinking(level)
        }}
        onApproveTool={(id) => {
          void handleApproveTool(id)
        }}
        onDenyTool={(id) => {
          void handleDenyTool(id)
        }}
        onApproveDomain={(approval) => {
          setDomainApprovals((prev) =>
            prev.map((item) =>
              item.id === approval.id ? { ...item, status: "allowed" } : item,
            ),
          )
        }}
        onDenyDomain={(approval) => {
          setDomainApprovals((prev) =>
            prev.map((item) =>
              item.id === approval.id ? { ...item, status: "denied" } : item,
            ),
          )
        }}
        onRefreshStale={(approval) => {
          setDomainApprovals((prev) =>
            prev.map((item) =>
              item.id === approval.id
                ? { ...item, isStale: false, staleReason: null }
                : item,
            ),
          )
        }}
        onStop={() => {
          void handleStop()
        }}
        onResync={() => {
          void handleResync()
        }}
        onToggleReducedMotion={() =>
          setReducedOverride((prev) => !(prev ?? false))
        }
        onToggleCollapsed={() => setCollapsed((prev) => !prev)}
      />
    </div>
  )
}

describe.each<ReferenceHostKind>(["studio", "clinmesh"])(
  "MS-67 shared assistant UI dual-host verification (%s host)",
  (hostKind) => {
    let container: HTMLDivElement
    let root: Root

    beforeEach(() => {
      container = document.createElement("div")
      document.body.appendChild(container)
      root = createRoot(container)
    })

    afterEach(() => {
      act(() => {
        root.unmount()
      })
      container.remove()
    })

    it("verifies model switching, thinking fallback alignment, approval separation, disconnect/resync, compaction, sanitization, reduced motion, stop & zero focus theft", async () => {
      const bundle = await createReferenceHostRuntimeBundle(hostKind)
      const initialSession = await bundle.runtime.getSession(bundle.sessionId)
      const initialListed = await bundle.storage.listEventsSince(
        bundle.sessionId,
        0,
      )
      let handle!: TestHarnessHandle

      await act(async () => {
        root.render(
          <DualHostTestApp
            bundle={bundle}
            initialSession={initialSession}
            initialEvents={initialListed.events}
            initialCompactions={[]}
            onReady={(h) => {
              handle = h
            }}
          />,
        )
      })

      const prefix = hostKind
      const byTestId = (id: string) =>
        container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

      // 0. Host-specific visual theme & boundary slot verification
      const themeRoot = byTestId(`${prefix}-theme-root`)!
      expect(themeRoot.getAttribute("data-assistant-theme")).toBe(
        hostKind === "studio" ? "studio-warm-atelier" : "clinmesh-clinical",
      )
      expect(
        byTestId(
          hostKind === "studio"
            ? "studio-only-spatial-slot"
            : "clinmesh-only-his-slot",
        ),
      ).not.toBeNull()

      // Focus unrelated host input to prove zero focus theft during live runtime updates
      const focusAnchor = byTestId("host-focus-anchor") as HTMLInputElement
      focusAnchor.focus()
      expect(document.activeElement).toBe(focusAnchor)

      // 1. Model switch -> thinking fallback (high -> low -> off) & actual submitted thinkingLevel match!
      const selectEl = byTestId(`${prefix}-model-select`) as HTMLSelectElement
      expect(
        byTestId(`${prefix}-thinking`)?.getAttribute("data-submitted-thinking"),
      ).toBe("high")

      // Switch to Private VPC low-max reasoner model
      const vpcModel = bundle.initialModels.find(
        (m) => m.destinationClass === "private_lan",
      )!
      await act(async () => {
        selectEl.value = `${vpcModel.providerId}::${vpcModel.modelId}`
        selectEl.dispatchEvent(new Event("change", { bubbles: true }))
      })
      await act(async () => {
        await handle.syncFromRuntime()
      })

      expect(
        byTestId(`${prefix}-model`)?.getAttribute("data-destination-tier"),
      ).toBe("private_vpc")
      expect(
        byTestId(`${prefix}-thinking`)?.getAttribute("data-requested-thinking"),
      ).toBe("high")
      expect(
        byTestId(`${prefix}-thinking`)?.getAttribute("data-submitted-thinking"),
      ).toBe("low")
      expect(
        byTestId(`${prefix}-thinking`)?.getAttribute("data-fallback-applied"),
      ).toBe("true")
      expect(byTestId(`${prefix}-thinking-fallback-notice`)).not.toBeNull()

      // Submit a real turn and verify TurnReceipt.submittedThinkingLevel === UI submittedThinkingLevel ("low")
      const lowTurn = await bundle.runtime.submitTurn(bundle.sessionId, {
        message: "Verify submitted thinking level matches low fallback.",
      })
      expect(lowTurn.submittedThinkingLevel).toBe("low")
      expect(lowTurn.fallbackApplied).toBe(true)

      // Switch to text-only no-reasoning model -> verifies capabilities & fallback to "off"
      const textOnlyModel = bundle.initialModels.find(
        (m) => !m.supportsImages && !m.reasoning,
      )!
      await act(async () => {
        selectEl.value = `${textOnlyModel.providerId}::${textOnlyModel.modelId}`
        selectEl.dispatchEvent(new Event("change", { bubbles: true }))
      })
      await act(async () => {
        await handle.syncFromRuntime()
      })

      expect(
        byTestId(`${prefix}-model-cap-image`)?.getAttribute("data-supported"),
      ).toBe("false")
      expect(
        byTestId(`${prefix}-model-cap-tools`)?.getAttribute("data-supported"),
      ).toBe("false")
      expect(
        byTestId(`${prefix}-thinking`)?.getAttribute("data-submitted-thinking"),
      ).toBe("off")
      const offTurn = await bundle.runtime.submitTurn(bundle.sessionId, {
        message: "Text summary without reasoning.",
      })
      expect(offTurn.submittedThinkingLevel).toBe("off")

      // Switch to external_cloud model -> shows egress policy warning banner
      const cloudModel = bundle.initialModels.find(
        (m) => m.destinationClass === "external_cloud",
      )!
      await act(async () => {
        selectEl.value = `${cloudModel.providerId}::${cloudModel.modelId}`
        selectEl.dispatchEvent(new Event("change", { bubbles: true }))
      })
      await act(async () => {
        await handle.syncFromRuntime()
      })
      expect(byTestId(`${prefix}-model-egress-warning`)).not.toBeNull()

      // Switch back to default local high-vision tool model
      const defaultModel = bundle.catalog.resolveDefaultModel()
      await act(async () => {
        selectEl.value = `${defaultModel.providerId}::${defaultModel.modelId}`
        selectEl.dispatchEvent(new Event("change", { bubbles: true }))
      })
      await act(async () => {
        await handle.syncFromRuntime()
      })

      // 2. Context compaction + tool approval wait + disconnect/resync + zero focus theft
      focusAnchor.focus()
      expect(document.activeElement).toBe(focusAnchor)

      await bundle.runtime.compactSession(bundle.sessionId, {
        trigger: "manual",
        keepRecentMessages: 1,
      })

      const approvalToolName =
        hostKind === "studio"
          ? "medical.draft.apply_stroke"
          : "his.draft_order_set"
      bundle.driver.enqueueResponse({
        assistantText: "Requesting single tool execution approval.",
        toolCalls: [
          {
            callId: "call-ui-approval-1",
            name: approvalToolName,
            arguments: { target: "demo-1" },
            idempotencyKey: `ui-idem-${hostKind}-1`,
          },
        ],
      })
      const pausedTurn = await bundle.runtime.submitTurn(bundle.sessionId, {
        message: "Propose gated tool call.",
      })
      expect(pausedTurn.status).toBe("awaiting_tool_approval")
      const toolApprovalId = pausedTurn.pendingApprovalId!

      await act(async () => {
        await handle.syncFromRuntime()
      })

      // Zero focus theft check!
      expect(document.activeElement).toBe(focusAnchor)

      // Both tool_execution_approval and host_domain_approval are explicitly separated!
      const toolCard = byTestId(`${prefix}-approval-${toolApprovalId}`)!
      expect(toolCard.getAttribute("data-approval-domain-kind")).toBe(
        "tool_execution_approval",
      )
      const domainId =
        hostKind === "studio" ? "review-studio-cand-01" : "his-order-sign-01"
      const domainCard = byTestId(`${prefix}-approval-${domainId}`)!
      expect(domainCard.getAttribute("data-approval-domain-kind")).toBe(
        "host_domain_approval",
      )

      // Waiting line pauses animations while waiting on human approval!
      expect(
        byTestId(`${prefix}-waiting`)?.getAttribute("data-animations-paused"),
      ).toBe("true")
      expect(
        byTestId(`${prefix}-waiting`)?.getAttribute("data-should-animate"),
      ).toBe("false")

      // 3. Disconnect disables mutating approval & stop buttons; resync restores them!
      act(() => {
        handle.setConnectionState("reconnecting")
      })
      expect(document.activeElement).toBe(focusAnchor)

      const approveToolBtn = byTestId(
        `${prefix}-approval-approve-${toolApprovalId}`,
      ) as HTMLButtonElement
      const stopBtn = byTestId(`${prefix}-status-stop-btn`) as HTMLButtonElement
      expect(approveToolBtn.disabled).toBe(true)
      expect(stopBtn.disabled).toBe(true)
      expect(
        byTestId(`${prefix}-approval-disconnected-${toolApprovalId}`),
      ).not.toBeNull()

      const resyncBtn = byTestId(
        `${prefix}-status-resync-btn`,
      ) as HTMLButtonElement
      await act(async () => {
        resyncBtn.click()
      })
      expect(approveToolBtn.disabled).toBe(false)
      expect(byTestId(`${prefix}-status-resync-badge`)?.textContent).toContain(
        "已恢复 ×1",
      )

      // Approve the tool execution once and confirm real execution count = 1
      await act(async () => {
        approveToolBtn.click()
      })
      expect(bundle.getToolExecutionCount()).toBe(1)

      // 4. Stale/expired domain approval replaces Approve/Deny with refresh CTA
      act(() => {
        handle.setDomainApprovals([
          bundle.createDomainApprovalSample({ isStale: true }),
        ])
      })
      expect(byTestId(`${prefix}-approval-approve-${domainId}`)).toBeNull()
      expect(byTestId(`${prefix}-approval-stale-${domainId}`)).not.toBeNull()
      const refreshStaleBtn = byTestId(
        `${prefix}-approval-refresh-${domainId}`,
      ) as HTMLButtonElement
      act(() => {
        refreshStaleBtn.click()
      })
      expect(byTestId(`${prefix}-approval-approve-${domainId}`)).not.toBeNull()

      // 5. Compaction preserved + dirty diagnostic scrubbed + recent 6 / full log toggle
      act(() => {
        handle.appendExtraActivity({
          id: "dirty-diag-1",
          sequence: 999,
          timestamp: "2026-12-16T14:10:00.000Z",
          category: "error",
          eventType: "turn.failed",
          title: "诊断测试 C:\\Users\\bob\\secret.dcm Bearer tok_secret_1234567890",
          detail:
            "Authorization: Bearer tok_1234567890abcdef | sk-proj-998877665544 | /home/bob/study.nii | PatientName=SMITH^JOHN | data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
          status: "error",
          badges: ["DIAG_TEST"],
          diagnosticDetails: {
            errorCode: "UPSTREAM_502",
            authorization: "Bearer secret_header_token_999999",
            localPath: "D:\\Private\\Patient\\scan.dcm",
          },
        })
      })

      expect(
        byTestId(`${prefix}-timeline-compaction-pill`)?.textContent,
      ).toContain("上下文压缩")
      expect(
        byTestId(`${prefix}-timeline-recovery-pill`)?.textContent,
      ).toContain("断线恢复")
      expect(hasSensitiveLeak(container.textContent ?? "")).toBe(false)

      const toggleFullBtn = byTestId(`${prefix}-timeline-toggle-full`)
      if (toggleFullBtn) {
        const beforeVisible = Number(
          byTestId(`${prefix}-timeline`)?.getAttribute("data-visible-groups"),
        )
        expect(beforeVisible).toBeLessThanOrEqual(6)
        act(() => {
          toggleFullBtn.click()
        })
        expect(
          byTestId(`${prefix}-timeline`)?.getAttribute("data-full-log-open"),
        ).toBe("true")
      }

      // 6. Tool wait + elapsed >= 15s slow prompt + reduced motion toggle + collapsed stop flow
      act(() => {
        handle.setActiveToolName("spatial.reconstruct")
        handle.setElapsedMs(16_400)
      })
      // Toggle reduced motion -> animations stop while text & stop button stay visible
      const motionToggle = byTestId(
        `${prefix}-status-motion-toggle`,
      ) as HTMLButtonElement
      act(() => {
        motionToggle.click()
      })
      expect(themeRoot.getAttribute("data-reduced-motion")).toBe("true")
      expect(
        byTestId(`${prefix}-status`)?.getAttribute("data-should-animate"),
      ).toBe("false")

      // Collapse panel -> status bar remains visible with stop button
      const collapseBtn = byTestId(
        `${prefix}-status-collapse-toggle`,
      ) as HTMLButtonElement
      act(() => {
        collapseBtn.click()
      })
      expect(byTestId(`${prefix}-status`)?.getAttribute("data-collapsed")).toBe(
        "true",
      )
      expect(byTestId(`${prefix}-waiting`)).toBeNull()

      // Stop run cleanly
      act(() => {
        handle.setCollapsed(false)
        handle.setStopLifecycle("none")
      })
      await act(async () => {
        await bundle.runtime.stop(bundle.sessionId, "test_stop_clean")
        await handle.syncFromRuntime()
        handle.setStopLifecycle("stopped")
      })
      expect(byTestId(`${prefix}-waiting`)?.getAttribute("data-phase")).toBe(
        "stopped",
      )
    })

    it("honors OS prefers-reduced-motion: reduce media query automatically", async () => {
      const origMatchMedia = window.matchMedia
      window.matchMedia = ((query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia

      try {
        const bundle = await createReferenceHostRuntimeBundle(hostKind)
        const initialSession = await bundle.runtime.getSession(bundle.sessionId)
        await act(async () => {
          root.render(
            <DualHostTestApp
              bundle={bundle}
              initialSession={initialSession}
              initialEvents={[]}
              initialCompactions={[]}
              onReady={() => {}}
            />,
          )
        })
        const themeRoot = container.querySelector(
          `[data-testid="${hostKind}-theme-root"]`,
        ) as HTMLElement
        expect(themeRoot.getAttribute("data-os-reduced-motion")).toBe("true")
        expect(themeRoot.getAttribute("data-reduced-motion")).toBe("true")
      } finally {
        window.matchMedia = origMatchMedia
      }
    })
  },
)
