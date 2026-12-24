import { redactSecrets } from "@medical-spatial/agent-sdk"
import {
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  agentTools,
  createAgent,
  type AgentAction,
  type AgentComponent,
  type AgentStep,
  type ObservedChange,
} from "@ui-sdk/react/agent"

export type UiSdkConfirmHandler = (
  step: AgentAction,
  context: { readonly signal: AbortSignal },
) => boolean | Promise<boolean>

export interface StudioHumanUiDelta {
  readonly ref: string
  readonly component: string
  readonly label: string
  readonly key: string
  readonly previous: unknown
  readonly value: unknown
  readonly reason: string
  readonly source: ObservedChange["source"]
  readonly recordedAt: string
}

export interface StudioHumanDeltaContext {
  readonly count: number
  readonly deltas: readonly StudioHumanUiDelta[]
  readonly summaryText: string | null
}

export interface StudioUiSdkAgentOptions {
  readonly confirmAction?: UiSdkConfirmHandler | null
  readonly timeout?: number
  readonly maxHumanDeltas?: number
}

export interface StudioStructuredClickResult {
  readonly ok: boolean
  readonly summary: string
  readonly usedUiSdk: boolean
  readonly highlightTarget?: HTMLElement | null
  readonly highlightLabel?: string
}

const DEFAULT_MAX_HUMAN_DELTAS = 10
const SECRET_LABEL_PATTERN =
  /(api\s*key|token|secret|password|credential|密钥|令牌|密码|凭据)/i

function sanitizeDeltaValue(value: unknown): {
  readonly skip: boolean
  readonly sanitized: unknown
} {
  if (value === "[redacted]") {
    return { skip: true, sanitized: "[redacted]" }
  }
  if (typeof value === "string") {
    const withoutSecrets = redactSecrets(value)
    if (withoutSecrets !== value || containsLocalFilesystemPath(withoutSecrets)) {
      return {
        skip: false,
        sanitized: sanitizePublicMessage(withoutSecrets, "[redacted]"),
      }
    }
    return {
      skip: false,
      sanitized:
        withoutSecrets.length > 96
          ? `${withoutSecrets.slice(0, 95)}…`
          : withoutSecrets,
    }
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null ||
    value === undefined
  ) {
    return { skip: false, sanitized: value }
  }
  try {
    const raw = JSON.stringify(value)
    if (raw.includes("[redacted]")) return { skip: true, sanitized: "[redacted]" }
    const cleaned = sanitizePublicMessage(redactSecrets(raw), "[redacted]")
    return {
      skip: false,
      sanitized: cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned,
    }
  } catch {
    return { skip: false, sanitized: String(value).slice(0, 96) }
  }
}

function formatDeltaSummary(deltas: readonly StudioHumanUiDelta[]): string | null {
  if (deltas.length === 0) return null
  const lines = deltas.map((d) => {
    const prev =
      d.previous === undefined ? "" : `${JSON.stringify(d.previous)} → `
    return `- [${d.component}] ${d.label}.${d.key}: ${prev}${JSON.stringify(d.value)} (${d.source}/${d.reason})`
  })
  return `人类近期界面操作增量 (${deltas.length} 项):\n${lines.join("\n")}`
}

export interface StudioUiSdkAgentController {
  readonly tools: typeof agentTools
  snapshot(options?: { readonly includeOffPage?: boolean }): AgentComponent[]
  query(input: {
    readonly text?: string
    readonly within?: string
    readonly kind?: string
    readonly closed?: boolean
    readonly from?: number
  }): Promise<AgentComponent[] | { readonly error: string }>
  act(
    input: { readonly steps: AgentStep[] },
    options?: { readonly signal?: AbortSignal },
  ): ReturnType<ReturnType<typeof createAgent>["act"]>
  clickControlStructured(
    query: { readonly ref?: string; readonly testId?: string; readonly labelQuery?: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<StudioStructuredClickResult>
  setConfirmationHandler(handler: UiSdkConfirmHandler | null): void
  getRecentHumanDeltas(): readonly StudioHumanUiDelta[]
  consumeHumanDeltaContext(): StudioHumanDeltaContext
  clearHumanDeltas(): void
  dispose(): void
}

export function createStudioUiSdkAgent(
  options: StudioUiSdkAgentOptions = {},
): StudioUiSdkAgentController {
  const maxDeltas = Math.max(1, options.maxHumanDeltas ?? DEFAULT_MAX_HUMAN_DELTAS)
  let confirmHandler: UiSdkConfirmHandler | null = options.confirmAction ?? null
  const humanDeltas: StudioHumanUiDelta[] = []
  let disposed = false

  const evaluateAllow = async (
    step: AgentAction,
    context: { signal: AbortSignal },
  ): Promise<boolean> => {
    if (context.signal.aborted) return false
    if (typeof step.confirm === "string" && step.confirm.trim().length > 0) {
      if (!confirmHandler) return false
      try {
        return Boolean(await confirmHandler(step, context))
      } catch {
        return false
      }
    }
    return true
  }

  const bridge = createAgent({
    allow: evaluateAllow,
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  })

  const unsubscribe = bridge.subscribe((change) => {
    if (disposed || change.source === "agent") return
    const label = (change.label ?? change.component ?? change.ref).trim()
    if (SECRET_LABEL_PATTERN.test(label) || SECRET_LABEL_PATTERN.test(change.key)) {
      return
    }
    const nextCheck = sanitizeDeltaValue(change.value)
    const prevCheck = sanitizeDeltaValue(change.previous)
    if (nextCheck.skip || prevCheck.skip) return

    humanDeltas.push({
      ref: change.ref,
      component: change.component,
      label: sanitizePublicMessage(label, change.component),
      key: change.key,
      previous: prevCheck.sanitized,
      value: nextCheck.sanitized,
      reason: change.reason,
      source: change.source,
      recordedAt: new Date().toISOString(),
    })
    while (humanDeltas.length > maxDeltas) {
      humanDeltas.shift()
    }
  })

  return {
    tools: agentTools,

    snapshot(snapOpts) {
      const list = bridge.snapshot()
      if (snapOpts?.includeOffPage === false) {
        return list.filter((entry) => !entry.offPage)
      }
      return list
    },

    query(input) {
      return bridge.query({
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.within !== undefined ? { within: input.within } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.closed !== undefined ? { closed: input.closed } : {}),
        ...(input.from !== undefined ? { from: input.from } : {}),
      })
    },

    act(input, actOpts) {
      return bridge.act(input, actOpts)
    },

    async clickControlStructured(query, actOpts) {
      if (typeof document === "undefined") {
        return { ok: false, summary: "DOM 不可用", usedUiSdk: false }
      }

      if (query.ref) {
        const res = await bridge.act(
          { steps: [{ ref: query.ref, action: "press" }] },
          actOpts,
        )
        return {
          ok: res.ok,
          summary: res.ok
            ? `已通过 UI SDK 操作控件「${query.ref}」`
            : res.error?.message ?? `控件「${query.ref}」操作被拒绝`,
          usedUiSdk: true,
        }
      }

      const clickSafeNativeElement = async (
        el: HTMLElement,
        fallbackRef: string,
        fallbackLabel: string,
        successSummary: string,
      ): Promise<StudioStructuredClickResult> => {
        if (
          el.closest("[data-agent-hidden]") ||
          el.closest("[data-agent-secret]") ||
          el.closest('[aria-hidden="true"]') ||
          el.closest("[inert]")
        ) {
          return {
            ok: false,
            summary: `控件 [${fallbackRef}] 仅限人工操作（data-agent-hidden），已拒绝访问`,
            usedUiSdk: false,
          }
        }
        const confirmHost = el.closest<HTMLElement>("[data-agent-confirm]")
        if (confirmHost) {
          const confirmText =
            confirmHost.getAttribute("data-agent-confirm")?.trim() ||
            `执行控件 [${fallbackRef}]`
          const signal = actOpts?.signal ?? new AbortController().signal
          const allowed = await evaluateAllow(
            {
              ref: fallbackRef,
              component: el.tagName.toLowerCase(),
              label:
                el.getAttribute("aria-label") ||
                el.textContent?.trim() ||
                fallbackLabel,
              action: "press",
              args: [],
              confirm: confirmText,
            },
            { signal },
          )
          if (!allowed) {
            return {
              ok: false,
              summary: `需要人工确认：「${confirmText}」`,
              usedUiSdk: true,
            }
          }
        }
        el.click()
        const lbl =
          el.getAttribute("aria-label") ||
          el.textContent?.trim() ||
          fallbackLabel
        return {
          ok: true,
          summary: successSummary,
          usedUiSdk: Boolean(confirmHost),
          highlightTarget: el,
          highlightLabel: lbl,
        }
      }

      if (query.testId) {
        const el = document.querySelector<HTMLElement>(
          `[data-testid="${CSS.escape(query.testId)}"]`,
        )
        if (!el) {
          return {
            ok: false,
            summary: `未找到控件 [${query.testId}]`,
            usedUiSdk: false,
          }
        }
        return clickSafeNativeElement(
          el,
          query.testId,
          query.testId,
          `已点击控件 [${query.testId}]`,
        )
      }

      if (query.labelQuery) {
        const q = query.labelQuery.trim()
        const activeEntries = bridge
          .snapshot()
          .filter(
            (entry) =>
              !entry.offPage &&
              entry.component !== "more" &&
              entry.component !== "closed" &&
              entry.actions.includes("press"),
          )
        const matched = activeEntries.find(
          (entry) =>
            typeof entry.label === "string" &&
            entry.label.toLowerCase().includes(q.toLowerCase()),
        )
        if (matched) {
          const res = await bridge.act(
            { steps: [{ ref: matched.ref, action: "press" }] },
            actOpts,
          )
          return {
            ok: res.ok,
            summary: res.ok
              ? `已通过 UI SDK 操作控件「${matched.label ?? matched.ref}」`
              : res.error?.message ?? `操作「${matched.label ?? q}」被拒绝`,
            usedUiSdk: true,
            highlightLabel: matched.label ?? q,
          }
        }

        const main = document.querySelector("main") ?? document.body
        const nativeNodes = main.querySelectorAll<HTMLElement>(
          'button, [role="tab"], [role="button"]',
        )
        const qLower = q.toLowerCase()
        for (const el of nativeNodes) {
          if (
            el.closest("[data-agent-hidden]") ||
            el.closest("[data-agent-secret]") ||
            el.closest('[aria-hidden="true"]') ||
            el.closest("[inert]") ||
            el.closest(".hidden")
          ) {
            continue
          }
          const haystack = `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`
            .toLowerCase()
            .trim()
          if (haystack.includes(qLower)) {
            const lbl = (el.getAttribute("aria-label") || el.textContent || q)
              .trim()
              .slice(0, 32)
            return clickSafeNativeElement(
              el,
              el.getAttribute("data-testid") ?? lbl,
              lbl,
              `已操作界面控件「${lbl}」`,
            )
          }
        }
      }

      return {
        ok: false,
        summary: `未找到匹配的安全可操作控件（${query.ref ?? query.testId ?? query.labelQuery ?? ""}）`,
        usedUiSdk: true,
      }
    },

    setConfirmationHandler(handler) {
      confirmHandler = handler
    },

    getRecentHumanDeltas() {
      return [...humanDeltas]
    },

    consumeHumanDeltaContext() {
      const drained = humanDeltas.splice(0, humanDeltas.length)
      return {
        count: drained.length,
        deltas: drained,
        summaryText: formatDeltaSummary(drained),
      }
    },

    clearHumanDeltas() {
      humanDeltas.length = 0
    },

    dispose() {
      if (disposed) return
      disposed = true
      confirmHandler = null
      humanDeltas.length = 0
      unsubscribe()
    },
  }
}

let sharedStudioUiSdkAgent: StudioUiSdkAgentController | null = null

export function getStudioUiSdkAgent(): StudioUiSdkAgentController {
  if (!sharedStudioUiSdkAgent) {
    sharedStudioUiSdkAgent = createStudioUiSdkAgent()
  }
  return sharedStudioUiSdkAgent
}
