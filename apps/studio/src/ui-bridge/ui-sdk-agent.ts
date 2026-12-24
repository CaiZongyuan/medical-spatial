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

function sanitizeDeltaText(raw: string, fallback: string): string {
  const withoutSecrets = redactSecrets(raw)
  const cleaned =
    withoutSecrets !== raw || containsLocalFilesystemPath(withoutSecrets)
      ? sanitizePublicMessage(withoutSecrets, fallback)
      : withoutSecrets
  return cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned
}

function sanitizeDeltaValue(value: unknown): {
  readonly skip: boolean
  readonly sanitized: unknown
} {
  if (value === "[redacted]") {
    return { skip: true, sanitized: "[redacted]" }
  }
  if (typeof value === "string") {
    return {
      skip: false,
      sanitized: sanitizeDeltaText(value, "[redacted]"),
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
    return {
      skip: false,
      sanitized: sanitizeDeltaText(raw, "[redacted]"),
    }
  } catch {
    return {
      skip: false,
      sanitized: sanitizeDeltaText(String(value), "[redacted]"),
    }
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

export function isElementHiddenFromAgent(el: HTMLElement): boolean {
  if (
    el.closest("[data-agent-hidden]") ||
    el.closest("[data-agent-secret]") ||
    el.closest('[aria-hidden="true"]') ||
    el.closest("[inert]") ||
    el.closest("[hidden]") ||
    el.closest(".hidden")
  ) {
    return true
  }
  // Controls inside a collapsed <details> (outside its <summary>) are not visible.
  let details = el.closest("details")
  while (details) {
    if (!details.open) {
      const summary = details.querySelector(":scope > summary")
      if (!summary || !summary.contains(el)) {
        return true
      }
    }
    details = details.parentElement?.closest("details") ?? null
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    let cur: HTMLElement | null = el
    while (cur) {
      const style = window.getComputedStyle(cur)
      if (style.display === "none" || style.visibility === "hidden") {
        return true
      }
      cur = cur.parentElement
    }
  }
  return false
}

export function isElementDisabledForAgent(el: HTMLElement): boolean {
  return (
    (el as HTMLButtonElement).disabled === true ||
    el.getAttribute("aria-disabled") === "true"
  )
}

export function extractElementAccessibleLabel(el: HTMLElement): string {
  return (
    el.getAttribute("aria-label") ||
    el.getAttribute("title") ||
    el.textContent ||
    el.getAttribute("data-testid") ||
    ""
  )
    .replace(/\s+/g, " ")
    .trim()
}

export type SafeNativeElementResolution =
  | {
      readonly ok: true
      readonly element: HTMLElement
      readonly ref: string
      readonly label: string
      readonly confirmText: string | null
    }
  | { readonly ok: false; readonly summary: string }

export function resolveSafeNativeElement(query: {
  readonly testId?: string
  readonly labelQuery?: string
}): SafeNativeElementResolution {
  if (typeof document === "undefined") {
    return { ok: false, summary: "DOM 不可用" }
  }

  if (query.testId !== undefined) {
    const trimmedTestId = query.testId.trim()
    if (!trimmedTestId) {
      return { ok: false, summary: "testId 不能为空" }
    }
    const el = document.querySelector<HTMLElement>(
      `[data-testid="${CSS.escape(trimmedTestId)}"]`,
    )
    if (!el) {
      return { ok: false, summary: `未找到控件 [${trimmedTestId}]` }
    }
    if (el.closest("[data-agent-hidden]") || el.closest("[data-agent-secret]")) {
      return {
        ok: false,
        summary: `控件 [${trimmedTestId}] 仅限人工操作（data-agent-hidden），已拒绝访问`,
      }
    }
    if (isElementHiddenFromAgent(el)) {
      return { ok: false, summary: `控件 [${trimmedTestId}] 当前不可见，已拒绝操作` }
    }
    if (isElementDisabledForAgent(el)) {
      return { ok: false, summary: `控件 [${trimmedTestId}] 当前已禁用，无法触发` }
    }
    const confirmHost = el.closest<HTMLElement>("[data-agent-confirm]")
    const confirmText = confirmHost
      ? confirmHost.getAttribute("data-agent-confirm")?.trim() ||
        `执行控件 [${trimmedTestId}]`
      : null
    return {
      ok: true,
      element: el,
      ref: trimmedTestId,
      label: extractElementAccessibleLabel(el) || trimmedTestId,
      confirmText,
    }
  }

  if (query.labelQuery !== undefined) {
    const trimmedQuery = query.labelQuery.trim()
    if (!trimmedQuery) {
      return { ok: false, summary: "控件标签查询不能为空，请提供明确名称、ref 或 testId" }
    }
    const qLower = trimmedQuery.toLowerCase()
    const main = document.querySelector("main") ?? document.body
    const nodes = main.querySelectorAll<HTMLElement>(
      'button, [role="tab"], [role="button"]',
    )
    const exactMatches: Array<{ readonly el: HTMLElement; readonly label: string }> = []
    const partialMatches: Array<{ readonly el: HTMLElement; readonly label: string }> = []
    for (const el of nodes) {
      if (isElementHiddenFromAgent(el) || isElementDisabledForAgent(el)) {
        continue
      }
      const label = extractElementAccessibleLabel(el)
      const haystack = `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
      if (!haystack) continue
      if (label.toLowerCase() === qLower) {
        exactMatches.push({ el, label })
      } else if (haystack.includes(qLower)) {
        partialMatches.push({ el, label })
      }
    }

    const candidates = exactMatches.length > 0 ? exactMatches : partialMatches
    if (candidates.length === 0) {
      return {
        ok: false,
        summary: `未找到匹配的安全可见控件（${trimmedQuery}）`,
      }
    }
    if (candidates.length > 1) {
      const choices = candidates
        .slice(0, 5)
        .map((c) => c.el.getAttribute("data-testid") || c.label)
        .join("、")
      return {
        ok: false,
        summary: `匹配到 ${candidates.length} 个同类控件（${choices}），存在歧义，请改用精确 ref 或 testId`,
      }
    }

    const picked = candidates[0]!
    const confirmHost = picked.el.closest<HTMLElement>("[data-agent-confirm]")
    const confirmText = confirmHost
      ? confirmHost.getAttribute("data-agent-confirm")?.trim() ||
        `执行控件「${picked.label}」`
      : null
    return {
      ok: true,
      element: picked.el,
      ref: picked.el.getAttribute("data-testid") ?? picked.label,
      label: picked.label.slice(0, 32),
      confirmText,
    }
  }

  return { ok: false, summary: "请提供有效的 ref、testId 或 labelQuery" }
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
  clickControlSync(
    query: { readonly ref?: string; readonly testId?: string; readonly labelQuery?: string },
    options?: { readonly allowConfirmed?: (confirmMessage: string) => boolean },
  ): StudioStructuredClickResult
  setConfirmationHandler(handler: UiSdkConfirmHandler | null): void
  getRecentHumanDeltas(): readonly StudioHumanUiDelta[]
  peekHumanDeltaContext(): StudioHumanDeltaContext
  consumeHumanDeltaContext(): StudioHumanDeltaContext
  clearHumanDeltas(count?: number): void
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
    const rawLabel = (change.label ?? change.component ?? change.ref).trim()
    if (SECRET_LABEL_PATTERN.test(rawLabel) || SECRET_LABEL_PATTERN.test(change.key)) {
      return
    }
    const nextCheck = sanitizeDeltaValue(change.value)
    const prevCheck = sanitizeDeltaValue(change.previous)
    if (nextCheck.skip || prevCheck.skip) return

    humanDeltas.push({
      ref: change.ref,
      component: change.component,
      label: sanitizeDeltaText(rawLabel, change.component),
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

  const matchActiveUiSdkControls = (labelQuery: string): AgentComponent[] => {
    const qLower = labelQuery.trim().toLowerCase()
    if (!qLower) return []
    const activeEntries = bridge
      .snapshot()
      .filter(
        (entry) =>
          !entry.offPage &&
          entry.component !== "more" &&
          entry.component !== "closed" &&
          entry.actions.includes("press"),
      )
    const exact = activeEntries.filter(
      (entry) =>
        typeof entry.label === "string" &&
        entry.label.trim().toLowerCase() === qLower,
    )
    if (exact.length > 0) return exact
    return activeEntries.filter(
      (entry) =>
        typeof entry.label === "string" &&
        entry.label.toLowerCase().includes(qLower),
    )
  }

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

      if (query.ref !== undefined) {
        const trimmedRef = query.ref.trim()
        if (!trimmedRef) {
          return { ok: false, summary: "ref 不能为空", usedUiSdk: true }
        }
        const res = await bridge.act(
          { steps: [{ ref: trimmedRef, action: "press" }] },
          actOpts,
        )
        return {
          ok: res.ok,
          summary: res.ok
            ? `已通过 UI SDK 操作控件「${trimmedRef}」`
            : res.error?.message ?? `控件「${trimmedRef}」操作被拒绝`,
          usedUiSdk: true,
        }
      }

      if (query.labelQuery !== undefined && query.testId === undefined) {
        const trimmedLabel = query.labelQuery.trim()
        if (!trimmedLabel) {
          return {
            ok: false,
            summary: "控件标签查询不能为空，请提供明确名称、ref 或 testId",
            usedUiSdk: true,
          }
        }
        const sdkMatches = matchActiveUiSdkControls(trimmedLabel)
        if (sdkMatches.length > 1) {
          const choices = sdkMatches
            .slice(0, 5)
            .map((m) => `${m.ref}(${m.label ?? m.component})`)
            .join("、")
          return {
            ok: false,
            summary: `匹配到 ${sdkMatches.length} 个 UI SDK 控件（${choices}），存在歧义，请指定 ref`,
            usedUiSdk: true,
          }
        }
        if (sdkMatches.length === 1) {
          const matched = sdkMatches[0]!
          const res = await bridge.act(
            { steps: [{ ref: matched.ref, action: "press" }] },
            actOpts,
          )
          return {
            ok: res.ok,
            summary: res.ok
              ? `已通过 UI SDK 操作控件「${matched.label ?? matched.ref}」`
              : res.error?.message ?? `操作「${matched.label ?? trimmedLabel}」被拒绝`,
            usedUiSdk: true,
            highlightLabel: matched.label ?? trimmedLabel,
          }
        }
      }

      const resolved = resolveSafeNativeElement(query)
      if (!resolved.ok) {
        return { ok: false, summary: resolved.summary, usedUiSdk: false }
      }
      if (resolved.confirmText) {
        const signal = actOpts?.signal ?? new AbortController().signal
        const allowed = await evaluateAllow(
          {
            ref: resolved.ref,
            component: resolved.element.tagName.toLowerCase(),
            label: resolved.label,
            action: "press",
            args: [],
            confirm: resolved.confirmText,
          },
          { signal },
        )
        if (!allowed) {
          return {
            ok: false,
            summary: `需要人工确认：「${resolved.confirmText}」`,
            usedUiSdk: true,
          }
        }
      }
      resolved.element.click()
      return {
        ok: true,
        summary: query.testId
          ? `已点击控件 [${resolved.ref}]`
          : `已操作界面控件「${resolved.label}」`,
        usedUiSdk: Boolean(resolved.confirmText),
        highlightTarget: resolved.element,
        highlightLabel: resolved.label,
      }
    },

    clickControlSync(query, syncOpts) {
      if (query.ref !== undefined && !query.testId && !query.labelQuery) {
        const trimmedRef = query.ref.trim()
        if (!trimmedRef) {
          return { ok: false, summary: "ref 不能为空", usedUiSdk: true }
        }
        const entry = bridge
          .snapshot()
          .find((c) => !c.offPage && (c.ref === trimmedRef || c.label === trimmedRef))
        if (!entry) {
          return { ok: false, summary: `未找到控件「${trimmedRef}」`, usedUiSdk: true }
        }
        if (entry.confirm && !syncOpts?.allowConfirmed?.(entry.confirm)) {
          return {
            ok: false,
            summary: `需要人工确认：「${entry.confirm}」`,
            usedUiSdk: true,
          }
        }
        void bridge.act({ steps: [{ ref: entry.ref, action: "press" }] })
        return {
          ok: true,
          summary: `已通过 UI SDK 操作控件「${entry.label ?? entry.ref}」`,
          usedUiSdk: true,
          highlightLabel: entry.label ?? entry.ref,
        }
      }

      if (query.labelQuery !== undefined && query.testId === undefined) {
        const trimmedLabel = query.labelQuery.trim()
        if (!trimmedLabel) {
          return {
            ok: false,
            summary: "控件标签查询不能为空，请提供明确名称、ref 或 testId",
            usedUiSdk: true,
          }
        }
        const sdkMatches = matchActiveUiSdkControls(trimmedLabel)
        if (sdkMatches.length > 1) {
          const choices = sdkMatches
            .slice(0, 5)
            .map((m) => `${m.ref}(${m.label ?? m.component})`)
            .join("、")
          return {
            ok: false,
            summary: `匹配到 ${sdkMatches.length} 个 UI SDK 控件（${choices}），存在歧义，请指定 ref`,
            usedUiSdk: true,
          }
        }
        if (sdkMatches.length === 1) {
          const matched = sdkMatches[0]!
          if (matched.confirm && !syncOpts?.allowConfirmed?.(matched.confirm)) {
            return {
              ok: false,
              summary: `需要人工确认：「${matched.confirm}」`,
              usedUiSdk: true,
            }
          }
          void bridge.act({ steps: [{ ref: matched.ref, action: "press" }] })
          return {
            ok: true,
            summary: `已通过 UI SDK 操作控件「${matched.label ?? matched.ref}」`,
            usedUiSdk: true,
            highlightLabel: matched.label ?? trimmedLabel,
          }
        }
      }

      const resolved = resolveSafeNativeElement(query)
      if (!resolved.ok) {
        return { ok: false, summary: resolved.summary, usedUiSdk: false }
      }
      if (resolved.confirmText && !syncOpts?.allowConfirmed?.(resolved.confirmText)) {
        return {
          ok: false,
          summary: `需要人工确认：「${resolved.confirmText}」`,
          usedUiSdk: true,
        }
      }
      resolved.element.click()
      return {
        ok: true,
        summary: query.testId
          ? `已点击控件 [${resolved.ref}]`
          : `已操作界面控件「${resolved.label}」`,
        usedUiSdk: false,
        highlightTarget: resolved.element,
        highlightLabel: resolved.label,
      }
    },

    setConfirmationHandler(handler) {
      confirmHandler = handler
    },

    getRecentHumanDeltas() {
      return [...humanDeltas]
    },

    peekHumanDeltaContext() {
      const copy = [...humanDeltas]
      return {
        count: copy.length,
        deltas: copy,
        summaryText: formatDeltaSummary(copy),
      }
    },

    consumeHumanDeltaContext() {
      const drained = humanDeltas.splice(0, humanDeltas.length)
      return {
        count: drained.length,
        deltas: drained,
        summaryText: formatDeltaSummary(drained),
      }
    },

    clearHumanDeltas(count?: number) {
      if (typeof count === "number") {
        if (count > 0) {
          humanDeltas.splice(0, Math.min(count, humanDeltas.length))
        }
        return
      }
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
