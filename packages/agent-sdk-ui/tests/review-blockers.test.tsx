// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type {
  ModelCatalogEntry,
  ModelSelectionState,
} from "@medical-spatial/agent-sdk"
import {
  AssistantApprovalCard,
  AssistantEventTimeline,
  AssistantModelPicker,
  AssistantStatusBar,
  AssistantThemeProvider,
  AssistantThinkingPicker,
  AssistantWaitingLine,
  hasSensitiveLeak,
  type AssistantApprovalViewModel,
} from "../src/index.js"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const SAMPLE_MODELS: readonly ModelCatalogEntry[] = [
  {
    providerId: "local-gw",
    modelId: "local-high",
    displayName: "Local High C:\\Program Files\\Secret\\model.bin",
    sourceKind: "server_config",
    api: "openai-responses",
    destinationClass: "local_loopback",
    endpointHost: "127.0.0.1:8080",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsImages: true,
    supportsTools: true,
    reasoning: true,
    supportedThinkingLevels: ["low", "medium"],
    defaultThinkingLevel: "low",
    supportsAdaptiveThinking: false,
    authReady: true,
  },
  {
    providerId: "lan-gw",
    modelId: "lan-vision",
    displayName: "Hospital Private LAN Vision",
    sourceKind: "server_config",
    api: "openai-responses",
    destinationClass: "private_lan",
    endpointHost: "10.20.4.18:8080",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsImages: true,
    supportsTools: true,
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium"],
    defaultThinkingLevel: "low",
    supportsAdaptiveThinking: false,
    authReady: true,
  },
]

const SAMPLE_SELECTION: ModelSelectionState = {
  providerId: "local-gw",
  modelId: "local-high",
  sourceKind: "server_config",
  destinationClass: "local_loopback",
  requestedThinkingLevel: "high",
  submittedThinkingLevel: "medium",
  fallbackApplied: true,
  fallbackReason: "clamped_down",
  thinkingMode: "auto",
  supportsImages: true,
  supportsTools: true,
}

describe("MS-67 review blocker regressions (B1–B4 & P3–P4)", () => {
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

  it("B1: sanitizes ApprovalCard aria-label/CTA labels/knownSecrets and EventTimeline snapshotId/authorizationEpoch", () => {
    const secretVal = "CUSTOM_RUNTIME_SECRET_9911"
    const dirtyApproval: AssistantApprovalViewModel = {
      id: "appr-b1",
      domainKind: "tool_execution_approval",
      badgeLabel: `许可 ${secretVal} /tmp/secret.dcm`,
      title: `调用 C:\\Program Files\\Clin\\tool.exe`,
      summary: `api_key=leak_val_12345 (0010,0010) DOE^JANE`,
      boundaryNotice: "单次工具许可",
      requestedBy: "user-1",
      status: "pending",
      inspectActionLabel: `查看 ${secretVal}`,
      approveLabel: `允许 /var/tmp/a.dcm`,
      denyLabel: `拒绝 api_key=deny_secret`,
      secondaryActionLabel: `草稿 ${secretVal}`,
      metadata: [{ label: "路径", value: `D:/ClinicalData/${secretVal}.nii` }],
    }

    act(() => {
      root.render(
        <AssistantThemeProvider>
          <AssistantApprovalCard
            approval={dirtyApproval}
            knownSecrets={[secretVal]}
            onInspect={() => {}}
            onApprove={() => {}}
            onDeny={() => {}}
            onSecondaryAction={() => {}}
          />
          <AssistantEventTimeline
            items={[]}
            knownSecrets={[secretVal]}
            compactionSnapshots={[
              {
                snapshotId: `cmp-${secretVal}-/tmp/x`,
                sessionId: "sess-1",
                sequence: 5,
                trigger: "manual",
                createdAt: "2026-12-16T14:00:00.000Z",
                compactedTurnCount: 3,
                reclaimedTokens: 120,
                summaryTokens: 40,
                summaryText: "summary",
                pinnedScope: {
                  workspaceId: "ws-1",
                  principalId: "p-1",
                  actorRole: "clinician",
                  authorizationEpoch: `ep-${secretVal}`,
                  pinnedRevisions: { vol: "v@1" },
                  domainAttributes: {},
                },
                pinnedRevisions: { vol: "v@1" },
                preservedToolReceiptIds: [],
                preservedPendingApprovalIds: [],
              },
            ]}
            recoveryState={{
              connectionState: "connected",
              resyncCount: 1,
              lastResyncedSequence: 5,
              compactionCount: 1,
              latestCompactionSnapshotId: `cmp-${secretVal}`,
              scopeStatus: "expired",
              authorizationEpoch: `ep-${secretVal}-/var/tmp/e`,
              invalidatedObservationCount: 1,
            }}
          />
        </AssistantThemeProvider>,
      )
    })

    const article = container.querySelector('[data-approval-id="appr-b1"]')!
    const ariaLabel = article.getAttribute("aria-label") ?? ""
    expect(ariaLabel).not.toContain(secretVal)
    expect(ariaLabel).not.toContain("/tmp/secret.dcm")
    expect(container.textContent ?? "").not.toContain(secretVal)
    expect(container.textContent ?? "").not.toContain("leak_val_12345")
    expect(container.textContent ?? "").not.toContain("deny_secret")
    expect(container.textContent ?? "").not.toContain("DOE^JANE")
    expect(hasSensitiveLeak(container.textContent ?? "")).toBe(false)
    expect(hasSensitiveLeak(ariaLabel)).toBe(false)
  })

  it("B2 & P3 & P4: enforces mandatory-reasoning off disable, visible max/xhigh fallback, stale model fail-closed, accurate private_lan warning, and sanitized displayName", () => {
    const staleSelection: ModelSelectionState = {
      ...SAMPLE_SELECTION,
      providerId: "removed-provider",
      modelId: "removed-model",
    }

    // 1. Stale/unknown model fails closed with disabled option & sanitized displayName (B2 + P4)
    act(() => {
      root.render(
        <AssistantThemeProvider>
          <AssistantModelPicker
            models={SAMPLE_MODELS}
            selection={staleSelection}
            egressPolicy={{
              allowedDestinations: ["local_loopback"],
              allowCloudText: false,
              allowCloudImages: false,
              requireExplicitMockOptIn: true,
            }}
            onSelectModel={() => {}}
          />
          <AssistantThinkingPicker
            model={SAMPLE_MODELS[0]!}
            requestedLevel="max"
            onSelectLevel={() => {}}
          />
        </AssistantThemeProvider>,
      )
    })

    const picker = container.querySelector(
      '[data-testid="assistant-model-picker"]',
    )!
    expect(picker.getAttribute("data-stale-selection")).toBe("true")
    expect(picker.getAttribute("data-egress-allowed")).toBe("false")
    const staleOpt = container.querySelector(
      '[data-testid="assistant-model-picker-stale-option"]',
    ) as HTMLOptionElement
    expect(staleOpt).not.toBeNull()
    expect(staleOpt.disabled).toBe(true)
    expect(container.textContent ?? "").not.toContain("Program Files")

    // Mandatory-reasoning model (supportedThinkingLevels: ["low", "medium"]) MUST disable "off" (B2)
    const offBtn = container.querySelector(
      '[data-testid="assistant-thinking-picker-opt-off"]',
    ) as HTMLButtonElement
    expect(offBtn.disabled).toBe(true)
    expect(offBtn.getAttribute("data-supported")).toBe("false")

    // P3: Requested "max" stays visible in visibleLevels during fallback to "medium"
    const maxBtn = container.querySelector(
      '[data-testid="assistant-thinking-picker-opt-max"]',
    ) as HTMLButtonElement
    expect(maxBtn).not.toBeNull()
    expect(maxBtn.getAttribute("data-requested-fallback")).toBe("true")

    // 2. Blocked private_lan shows destination-accurate message (NOT hardcoded external_cloud message!)
    const lanSelection: ModelSelectionState = {
      ...SAMPLE_SELECTION,
      providerId: "lan-gw",
      modelId: "lan-vision",
      destinationClass: "private_lan",
    }
    act(() => {
      root.render(
        <AssistantThemeProvider>
          <AssistantModelPicker
            models={SAMPLE_MODELS}
            selection={lanSelection}
            egressPolicy={{
              allowedDestinations: ["local_loopback"],
              allowCloudText: false,
              allowCloudImages: false,
              requireExplicitMockOptIn: true,
            }}
            onSelectModel={() => {}}
          />
        </AssistantThemeProvider>,
      )
    })
    const warning = container.querySelector(
      '[data-testid="assistant-model-picker-egress-warning"]',
    )!
    expect(warning.textContent).toContain("私有内网")
    expect(warning.textContent).not.toContain("禁止向外部云端")
  })

  it("B3: ApprovalCard guards double-click race and recovers cleanly after async rejection", async () => {
    let callCount = 0
    let rejectFirst!: (err: Error) => void
    const onApprove = () => {
      callCount += 1
      return new Promise<void>((_resolve, reject) => {
        rejectFirst = reject
      })
    }

    const approval: AssistantApprovalViewModel = {
      id: "appr-b3",
      domainKind: "tool_execution_approval",
      badgeLabel: "单次工具许可",
      title: "执行受控工具",
      summary: "测试并发双击与拒绝恢复",
      boundaryNotice: "单次工具许可",
      requestedBy: "operator-1",
      status: "pending",
      metadata: [],
    }

    act(() => {
      root.render(
        <AssistantThemeProvider>
          <AssistantApprovalCard approval={approval} onApprove={onApprove} />
        </AssistantThemeProvider>,
      )
    })

    const approveBtn = container.querySelector(
      '[data-testid="assistant-approval-card-approve-appr-b3"]',
    ) as HTMLButtonElement

    // Rapid double-click while first promise is in flight -> executes strictly ONCE
    act(() => {
      approveBtn.click()
      approveBtn.click()
    })
    expect(callCount).toBe(1)
    expect(approveBtn.disabled).toBe(true)

    // Reject first promise -> card MUST un-wedge (disabled=false) & display sanitized error!
    await act(async () => {
      rejectFirst(new Error("Network error at /var/tmp/socket Bearer secret_1234567890"))
      await Promise.resolve()
    })

    expect(approveBtn.disabled).toBe(false)
    const errEl = container.querySelector(
      '[data-testid="assistant-approval-card-error-appr-b3"]',
    )!
    expect(errEl).not.toBeNull()
    expect(hasSensitiveLeak(errEl.textContent ?? "")).toBe(false)
  })

  it("B4: rejects Infinity/NaN progress denominators and normalizes invalid elapsedMs & count props", () => {
    act(() => {
      root.render(
        <AssistantThemeProvider>
          <AssistantWaitingLine
            phase="tool_wait"
            elapsedMs={Number.POSITIVE_INFINITY}
            progressCompleted={5}
            progressTotal={Number.POSITIVE_INFINITY}
          />
          <AssistantStatusBar
            hostLabel="Studio"
            phase="tool_wait"
            modelSelection={SAMPLE_SELECTION}
            elapsedMs={Number.NaN}
            pendingToolApprovalCount={Number.NaN}
            pendingDomainApprovalCount={Number.POSITIVE_INFINITY}
            compactionCount={-3}
            resyncCount={Number.NaN}
          />
        </AssistantThemeProvider>,
      )
    })

    // No bogus progress bar or Infinity elapsed/slow prompt rendered!
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="assistant-waiting-line-elapsed"]'),
    ).toBeNull()
    expect(
      container.querySelector(
        '[data-testid="assistant-waiting-line-slow-prompt"]',
      ),
    ).toBeNull()

    // Status bar counts normalized cleanly to 0
    const statusBar = container.querySelector(
      '[data-testid="assistant-status-bar"]',
    )!
    expect(statusBar.getAttribute("data-pending-total")).toBe("0")
    expect(
      container.querySelector(
        '[data-testid="assistant-status-bar-compaction-badge"]',
      ),
    ).toBeNull()
    expect(
      container.querySelector(
        '[data-testid="assistant-status-bar-resync-badge"]',
      ),
    ).toBeNull()
    expect(container.textContent ?? "").not.toContain("NaN")
    expect(container.textContent ?? "").not.toContain("Infinity")
  })
})
