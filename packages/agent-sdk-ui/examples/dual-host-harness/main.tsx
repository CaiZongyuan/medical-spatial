import * as React from "react"
import { createRoot } from "react-dom/client"
import type {
  AgentSessionEvent,
  ContextCompactionSnapshot,
  DurableSessionRecord,
  ModelCatalogEntry,
  ThinkingLevel,
} from "@medical-spatial/agent-sdk"
import type {
  AssistantActivityItem,
  AssistantApprovalViewModel,
  AssistantConnectionState,
} from "@medical-spatial/agent-sdk-ui"
import {
  SharedHostAssistantView,
  createReferenceHostRuntimeBundle,
  type ReferenceHostKind,
  type ReferenceHostRuntimeBundle,
} from "@medical-spatial/agent-sdk-ui/testing"

interface HostPanelState {
  readonly bundle: ReferenceHostRuntimeBundle
  readonly session: DurableSessionRecord
  readonly events: readonly AgentSessionEvent[]
  readonly compactions: readonly ContextCompactionSnapshot[]
  readonly extraActivities: readonly AssistantActivityItem[]
  readonly domainApprovals: readonly AssistantApprovalViewModel[]
  readonly connectionState: AssistantConnectionState
  readonly resyncCount: number
  readonly elapsedMs: number
  readonly activeToolName: string | null
  readonly stopLifecycle: "none" | "stopping" | "stopped"
  readonly collapsed: boolean
  readonly reducedMotionOverride: boolean | null
  readonly lastSubmittedTurnThinking: ThinkingLevel | null
}

function DualHostHarnessApp() {
  const [hosts, setHosts] = React.useState<
    Record<ReferenceHostKind, HostPanelState> | null
  >(null)

  React.useEffect(() => {
    let cancelled = false
    void Promise.all([
      createReferenceHostRuntimeBundle("studio"),
      createReferenceHostRuntimeBundle("clinmesh"),
    ]).then(async ([studioBundle, clinmeshBundle]) => {
      if (cancelled) return
      const makeState = async (
        bundle: ReferenceHostRuntimeBundle,
      ): Promise<HostPanelState> => {
        const session = await bundle.runtime.getSession(bundle.sessionId)
        const listed = await bundle.storage.listEventsSince(bundle.sessionId, 0)
        return {
          bundle,
          session,
          events: listed.events,
          compactions: [],
          extraActivities: [],
          domainApprovals: [bundle.createDomainApprovalSample()],
          connectionState: "connected",
          resyncCount: 0,
          elapsedMs: 0,
          activeToolName: null,
          stopLifecycle: "none",
          collapsed: false,
          reducedMotionOverride: null,
          lastSubmittedTurnThinking:
            session.modelSelection.submittedThinkingLevel,
        }
      }
      const [studioState, clinmeshState] = await Promise.all([
        makeState(studioBundle),
        makeState(clinmeshBundle),
      ])
      if (cancelled) return
      setHosts({ studio: studioState, clinmesh: clinmeshState })
    })
    return () => {
      cancelled = true
    }
  }, [])

  const refreshHost = React.useCallback(
    async (
      kind: ReferenceHostKind,
      bundle: ReferenceHostRuntimeBundle,
      patch: Partial<HostPanelState> = {},
    ) => {
      const session = await bundle.runtime.getSession(bundle.sessionId)
      const listed = await bundle.storage.listEventsSince(bundle.sessionId, 0)
      const compactions = await bundle.storage.listCompactionSnapshots(
        bundle.sessionId,
      )
      setHosts((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          [kind]: {
            ...prev[kind],
            ...patch,
            session,
            events: listed.events,
            compactions,
          },
        }
      })
    },
    [],
  )

  const handleSelectModel = React.useCallback(
    async (kind: ReferenceHostKind, model: ModelCatalogEntry) => {
      if (!hosts) return
      const st = hosts[kind]
      await st.bundle.runtime.selectModel(st.bundle.sessionId, {
        providerId: model.providerId,
        modelId: model.modelId,
        requestedThinkingLevel: st.session.modelSelection.requestedThinkingLevel,
      })
      let submittedThinking = st.session.modelSelection.submittedThinkingLevel
      if (
        model.destinationClass !== "external_cloud" &&
        st.session.status !== "stopped" &&
        st.session.status !== "awaiting_tool_approval"
      ) {
        const receipt = await st.bundle.runtime.submitTurn(st.bundle.sessionId, {
          message: `Verify submitted thinking level after selecting ${model.modelId}.`,
        })
        submittedThinking = receipt.submittedThinkingLevel
      }
      await refreshHost(kind, st.bundle, {
        lastSubmittedTurnThinking: submittedThinking,
      })
    },
    [hosts, refreshHost],
  )

  const handleSelectThinking = React.useCallback(
    async (kind: ReferenceHostKind, level: ThinkingLevel) => {
      if (!hosts) return
      const st = hosts[kind]
      await st.bundle.runtime.selectModel(st.bundle.sessionId, {
        providerId: st.session.modelSelection.providerId,
        modelId: st.session.modelSelection.modelId,
        requestedThinkingLevel: level,
      })
      await refreshHost(kind, st.bundle)
    },
    [hosts, refreshHost],
  )

  const triggerSharedApprovalOnBoth = React.useCallback(async () => {
    if (!hosts) return
    for (const kind of ["studio", "clinmesh"] as const) {
      const st = hosts[kind]
      const toolName =
        kind === "studio"
          ? "medical.draft.apply_stroke"
          : "his.draft_order_set"
      st.bundle.driver.enqueueResponse({
        assistantText: "Requesting single tool execution permission.",
        toolCalls: [
          {
            callId: `call-shared-${kind}-${Date.now()}`,
            name: toolName,
            arguments: { target: "ship-case-01" },
            idempotencyKey: `ship-idem-${kind}-${st.session.sequence + 1}`,
          },
        ],
      })
      await st.bundle.runtime.submitTurn(st.bundle.sessionId, {
        message: "Trigger identical approval-gated tool flow across both hosts.",
      })
      await refreshHost(kind, st.bundle)
    }
  }, [hosts, refreshHost])

  const triggerCompactionAndDirtyDiagOnBoth = React.useCallback(async () => {
    if (!hosts) return
    for (const kind of ["studio", "clinmesh"] as const) {
      const st = hosts[kind]
      await st.bundle.runtime.compactSession(st.bundle.sessionId, {
        trigger: "manual",
        keepRecentMessages: 1,
      })
      const dirtyItem: AssistantActivityItem = {
        id: `dirty-${kind}-${Date.now()}`,
        sequence: 900,
        timestamp: "2026-12-16T14:20:00.000Z",
        category: "error",
        eventType: "turn.failed",
        title:
          "上游网关诊断 C:\\Users\\clinician\\secret.dcm Bearer tok_secret_1234567890",
        detail:
          "Authorization: Bearer tok_abc123456789 | sk-proj-998877665544 | /home/clinician/case.nii | PatientName=DOE^JANE | data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
        status: "error",
        badges: ["DIAG_SCRUBBED"],
        diagnosticDetails: {
          errorCode: "UPSTREAM_RETRYABLE",
          authorization: "Bearer raw_header_secret_12345678",
          localPath: "D:\\Private\\Raw\\scan.dcm",
        },
      }
      await refreshHost(kind, st.bundle, {
        extraActivities: [...st.extraActivities, dirtyItem],
      })
    }
  }, [hosts, refreshHost])

  const simulateDisconnectOnBoth = React.useCallback(() => {
    setHosts((prev) => {
      if (!prev) return prev
      return {
        studio: { ...prev.studio, connectionState: "reconnecting" },
        clinmesh: { ...prev.clinmesh, connectionState: "reconnecting" },
      }
    })
  }, [])

  const resyncBoth = React.useCallback(async () => {
    if (!hosts) return
    for (const kind of ["studio", "clinmesh"] as const) {
      const st = hosts[kind]
      await refreshHost(kind, st.bundle, {
        connectionState: "connected",
        resyncCount: st.resyncCount + 1,
      })
    }
  }, [hosts, refreshHost])

  const simulateToolWaitOnBoth = React.useCallback(() => {
    setHosts((prev) => {
      if (!prev) return prev
      return {
        studio: {
          ...prev.studio,
          activeToolName: "medical.observation.bundle",
          elapsedMs: 16_200,
          session: { ...prev.studio.session, status: "running" },
        },
        clinmesh: {
          ...prev.clinmesh,
          activeToolName: "his.read_visible_case",
          elapsedMs: 16_200,
          session: { ...prev.clinmesh.session, status: "running" },
        },
      }
    })
  }, [])

  if (!hosts) {
    return <div data-testid="harness-loading">Loading dual-host harness…</div>
  }

  return (
    <main className="harness-shell" data-testid="dual-host-harness-ready">
      <section className="harness-toolbar">
        <div>
          <h1 style={{ margin: 0, fontSize: "16px" }}>
            MS-67 Dual-Host Shared Assistant UI Verification (Studio &amp; ClinMesh)
          </h1>
          <div style={{ fontSize: "12px", color: "#475569" }}>
            同一份 <code>@medical-spatial/agent-sdk-ui</code> 组件分别运行在 Studio 暖陶主题与 ClinMesh 临床青灰主题下
          </div>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
          <input
            id="host-focus-anchor"
            data-testid="host-focus-anchor"
            className="harness-input"
            aria-label="宿主临床记录输入（验证零焦点抢占）"
            defaultValue="焦点锚点：新事件不得抢占此处焦点"
          />
          <button
            type="button"
            className="harness-btn"
            data-testid="harness-trigger-approval-both"
            onClick={() => void triggerSharedApprovalOnBoth()}
          >
            同步触发工具许可事件
          </button>
          <button
            type="button"
            className="harness-btn"
            data-testid="harness-compact-diag-both"
            onClick={() => void triggerCompactionAndDirtyDiagOnBoth()}
          >
            压缩上下文 + 脱敏诊断
          </button>
          <button
            type="button"
            className="harness-btn"
            data-testid="harness-disconnect-both"
            onClick={simulateDisconnectOnBoth}
          >
            模拟双宿主断线
          </button>
          <button
            type="button"
            className="harness-btn"
            data-testid="harness-resync-both"
            onClick={() => void resyncBoth()}
          >
            校正快照并重连
          </button>
          <button
            type="button"
            className="harness-btn"
            data-testid="harness-tool-wait-both"
            onClick={simulateToolWaitOnBoth}
          >
            模拟慢工具等待 (16s)
          </button>
        </div>
      </section>

      <section className="harness-grid">
        {(["studio", "clinmesh"] as const).map((kind) => {
          const st = hosts[kind]
          return (
            <div
              key={kind}
              data-testid={`host-column-${kind}`}
              data-last-submitted-turn-thinking={
                st.lastSubmittedTurnThinking ?? ""
              }
            >
              <SharedHostAssistantView
                hostId={kind}
                hostLabel={st.bundle.hostLabel}
                theme={st.bundle.theme}
                models={st.bundle.initialModels}
                session={st.session}
                egressPolicy={st.bundle.egressPolicy}
                events={st.events}
                compactions={st.compactions}
                extraActivities={st.extraActivities}
                domainApprovals={st.domainApprovals}
                connectionState={st.connectionState}
                resyncCount={st.resyncCount}
                elapsedMs={st.elapsedMs}
                activeToolName={st.activeToolName}
                stopLifecycle={st.stopLifecycle}
                reducedMotionOverride={st.reducedMotionOverride}
                collapsed={st.collapsed}
                testIdPrefix={kind}
                hostSpecificSlot={
                  kind === "studio" ? (
                    <div
                      data-testid="studio-host-spatial-slot"
                      style={{
                        padding: "9px 11px",
                        borderRadius: "8px",
                        border: "1px dashed #d97757",
                        background: "#0f1115",
                        color: "#e6ecf2",
                        fontSize: "11px",
                        fontFamily: "var(--ms-asst-font-mono, monospace)",
                      }}
                    >
                      <div style={{ fontWeight: 700, color: "#ff9f7f" }}>
                        [Studio 专属医学反馈槽位 — 不属于 agent-sdk-ui]
                      </div>
                      <div>
                        空间投影：第 12–16 层观察缩略图 · 候选差异：新增(青色实线) +128 / 移除(橙色虚线) -14 · ΔV=+0.42 mL
                      </div>
                    </div>
                  ) : (
                    <div
                      data-testid="clinmesh-host-his-slot"
                      style={{
                        padding: "9px 11px",
                        borderRadius: "8px",
                        border: "1px dashed #0f766e",
                        background: "#f8fafc",
                        color: "#0f172a",
                        fontSize: "11px",
                        fontFamily: "var(--ms-asst-font-mono, monospace)",
                      }}
                    >
                      <div style={{ fontWeight: 700, color: "#0f766e" }}>
                        [ClinMesh 专属 HIS 临床槽位 — 不属于 agent-sdk-ui]
                      </div>
                      <div>
                        门诊就诊：enc-outpatient-402@3 · eGFR=54 mL/min · 待签发医嘱草稿：RENAL-PANEL-FOLLOWUP
                      </div>
                    </div>
                  )
                }
                onSelectModel={(model) => void handleSelectModel(kind, model)}
                onSelectThinking={(level) =>
                  void handleSelectThinking(kind, level)
                }
                onApproveTool={(approvalId) => {
                  void st.bundle.runtime
                    .resolveToolApproval(st.bundle.sessionId, approvalId, {
                      decision: "allow",
                      decidedBy: st.bundle.operatorId,
                      reason: "Operator approved in live browser harness",
                    })
                    .then(() => refreshHost(kind, st.bundle))
                }}
                onDenyTool={(approvalId) => {
                  void st.bundle.runtime
                    .resolveToolApproval(st.bundle.sessionId, approvalId, {
                      decision: "deny",
                      decidedBy: st.bundle.operatorId,
                      reason: "Operator denied in live browser harness",
                    })
                    .then(() => refreshHost(kind, st.bundle))
                }}
                onApproveDomain={(approval) => {
                  setHosts((prev) => {
                    if (!prev) return prev
                    return {
                      ...prev,
                      [kind]: {
                        ...prev[kind],
                        domainApprovals: prev[kind].domainApprovals.map((a) =>
                          a.id === approval.id ? { ...a, status: "allowed" } : a,
                        ),
                      },
                    }
                  })
                }}
                onDenyDomain={(approval) => {
                  setHosts((prev) => {
                    if (!prev) return prev
                    return {
                      ...prev,
                      [kind]: {
                        ...prev[kind],
                        domainApprovals: prev[kind].domainApprovals.map((a) =>
                          a.id === approval.id ? { ...a, status: "denied" } : a,
                        ),
                      },
                    }
                  })
                }}
                onStop={() => {
                  void st.bundle.runtime
                    .stop(st.bundle.sessionId, "operator_clicked_stop")
                    .then(() =>
                      refreshHost(kind, st.bundle, {
                        stopLifecycle: "stopped",
                        activeToolName: null,
                      }),
                    )
                }}
                onResync={() => {
                  void refreshHost(kind, st.bundle, {
                    connectionState: "connected",
                    resyncCount: st.resyncCount + 1,
                  })
                }}
                onToggleReducedMotion={() => {
                  setHosts((prev) => {
                    if (!prev) return prev
                    const cur = prev[kind].reducedMotionOverride ?? false
                    return {
                      ...prev,
                      [kind]: {
                        ...prev[kind],
                        reducedMotionOverride: !cur,
                      },
                    }
                  })
                }}
                onToggleCollapsed={() => {
                  setHosts((prev) => {
                    if (!prev) return prev
                    return {
                      ...prev,
                      [kind]: {
                        ...prev[kind],
                        collapsed: !prev[kind].collapsed,
                      },
                    }
                  })
                }}
              />
            </div>
          )
        })}
      </section>
    </main>
  )
}

createRoot(document.getElementById("root")!).render(<DualHostHarnessApp />)
