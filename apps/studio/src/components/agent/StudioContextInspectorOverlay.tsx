/**
 * ClinMesh-parity Wide Two-Column Context Inspector Overlay.
 *
 * Anchored over ONLY the left Studio workspace (`style={{ right: sidebarWidth }}`)
 * so the conversation in the right Agent Sidebar remains readable side-by-side!
 *
 * Left Column:
 *  - 8-category ContextCompositionBar (stacked bar + sorted token breakdown + delta vs prev)
 *  - Interactive ModelCallTimeline (cumulative stacked bars vs delta bars; click any call to time-travel)
 *  - Filterable ContextEventsList (ALL / COMPACT / RESET / RETRY_OMIT with reclaimed tokens)
 * Right Column:
 *  - Searchable ContextBrowser inspecting EVERY exact item sent to the model
 *    (System Prompt, live PlatformViewContext JSON, Tool Definitions, Compacted Summary,
 *    User/Assistant messages, Reasoning, Tool Calls, Tool Results, Model Response) with one-click Copy!
 */
import * as React from "react"
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  Minimize2Icon,
  RotateCcwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type {
  ContextCompositionSegmentKey,
  ContextItemKind,
  StudioContextEventRecord,
  StudioContextItem,
  StudioModelCallRecord,
} from "@/lib/studio-agent-orchestration"

function formatTokenCount(tokens: number): string {
  return Math.max(0, Math.round(tokens)).toLocaleString("en-US")
}

function formatSignedTokenDelta(delta: number): string {
  const rounded = Math.round(delta)
  if (rounded === 0) return "±0"
  return rounded > 0 ? `+${rounded.toLocaleString("en-US")}` : `−${Math.abs(rounded).toLocaleString("en-US")}`
}

function formatWindowPct(tokens: number, windowSize: number): string {
  if (windowSize <= 0 || tokens <= 0) return "0%"
  const pct = (tokens / windowSize) * 100
  if (pct < 0.1) return "<0.1%"
  if (pct < 10) return `${pct.toFixed(1)}%`
  return `${Math.round(pct)}%`
}

function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  return safe < 1000 ? `${safe}ms` : `${(safe / 1000).toFixed(1)}s`
}

function formatClock(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ""
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`
}

type UsedSegmentKey = Exclude<ContextCompositionSegmentKey, "remaining">

const SEGMENT_LABELS: Readonly<Record<ContextCompositionSegmentKey, string>> = {
  system_prompt: "System Prompt（系统指令）",
  tool_definitions: "工具定义（Platform UI / Core）",
  spatial_context: "空间与影像实时上下文",
  compacted_summary: "历史压缩摘要",
  messages: "对话消息（用户 / 助手）",
  tool_calls: "工具调用参数",
  tool_results: "工具执行回执",
  thinking: "推理与思考链",
  remaining: "剩余可用窗口",
}

const USED_KEYS: readonly UsedSegmentKey[] = [
  "system_prompt",
  "tool_definitions",
  "spatial_context",
  "compacted_summary",
  "messages",
  "tool_calls",
  "tool_results",
  "thinking",
]

const KIND_ORDER: readonly ContextItemKind[] = [
  "INSTRUCTIONS",
  "SPATIAL_CONTEXT",
  "TOOL_DEFINITION",
  "COMPACTED_SUMMARY",
  "USER_MESSAGE",
  "ASSISTANT_MESSAGE",
  "REASONING",
  "TOOL_CALL",
  "TOOL_RESULT",
]

function kindLabel(kind: ContextItemKind | "RESPONSE"): string {
  switch (kind) {
    case "INSTRUCTIONS":
      return "System Prompt"
    case "SPATIAL_CONTEXT":
      return "空间与影像实时上下文"
    case "TOOL_DEFINITION":
      return "平台工具定义"
    case "COMPACTED_SUMMARY":
      return "历史压缩摘要"
    case "USER_MESSAGE":
      return "用户消息"
    case "ASSISTANT_MESSAGE":
      return "助手回复"
    case "REASONING":
      return "思考过程"
    case "TOOL_CALL":
      return "工具调用"
    case "TOOL_RESULT":
      return "工具执行结果"
    case "RESPONSE":
      return "本次输出"
  }
}

function kindSwatch(kind: ContextItemKind | "RESPONSE"): UsedSegmentKey {
  switch (kind) {
    case "INSTRUCTIONS":
      return "system_prompt"
    case "TOOL_DEFINITION":
      return "tool_definitions"
    case "SPATIAL_CONTEXT":
      return "spatial_context"
    case "COMPACTED_SUMMARY":
      return "compacted_summary"
    case "REASONING":
      return "thinking"
    case "TOOL_CALL":
      return "tool_calls"
    case "TOOL_RESULT":
      return "tool_results"
    default:
      return "messages"
  }
}

function rawBucketsForCall(call: StudioModelCallRecord): Record<UsedSegmentKey, number> {
  const b = call.byKind
  return {
    system_prompt: b.INSTRUCTIONS ?? 0,
    tool_definitions: b.TOOL_DEFINITION ?? 0,
    spatial_context: b.SPATIAL_CONTEXT ?? 0,
    compacted_summary: b.COMPACTED_SUMMARY ?? 0,
    messages: (b.USER_MESSAGE ?? 0) + (b.ASSISTANT_MESSAGE ?? 0),
    tool_calls: b.TOOL_CALL ?? 0,
    tool_results: b.TOOL_RESULT ?? 0,
    thinking: b.REASONING ?? 0,
  }
}

function BrowserItemRow({
  item,
  showKindBadge,
}: {
  readonly item: StudioContextItem
  readonly showKindBadge: boolean
}) {
  const [expanded, setExpanded] = React.useState(false)
  const [copied, setCopied] = React.useState(false)

  const preview = React.useMemo(() => {
    if (item.label) return item.label
    const line = item.content.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim()
    if (!line) return "（空内容）"
    return line.length > 70 ? `${line.slice(0, 69)}…` : line
  }, [item.label, item.content])

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(item.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch {
      // clipboard unavailable
    }
  }

  return (
    <div
      data-testid="context-browser-item"
      data-item-kind={item.kind}
      className="overflow-hidden rounded-lg border border-border/80 bg-card"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        data-testid="context-browser-item-toggle"
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-muted/60"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? "rotate-90" : ""}`}
        />
        {showKindBadge ? (
          <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px]">
            {kindLabel(item.kind)}
          </Badge>
        ) : null}
        <span className={`min-w-0 flex-1 truncate ${item.label ? "font-mono text-[11px]" : ""}`}>
          {preview}
        </span>
        {item.source ? (
          <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9.5px]">
            {item.source === "UI_BRIDGE"
              ? "UI桥"
              : item.source === "CORE"
                ? "Core"
                : item.source === "LLM"
                  ? "模型"
                  : "内置"}
          </Badge>
        ) : null}
        <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
          ≈{formatTokenCount(item.tokens)}
        </span>
      </button>

      {expanded ? (
        <div className="border-t border-border/70">
          <div className="flex items-center justify-end bg-muted/50 px-2 py-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => void handleCopy()}
              className="h-6 gap-1 px-1.5 text-[10.5px]"
            >
              {copied ? (
                <>
                  <CheckIcon className="size-3 text-emerald-600" />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <CopyIcon className="size-3" />
                  <span>复制原文</span>
                </>
              )}
            </Button>
          </div>
          <pre
            data-testid="context-browser-item-content"
            className="m-0 max-h-60 overflow-auto bg-muted/35 p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground"
          >
            {item.content}
          </pre>
        </div>
      ) : null}
    </div>
  )
}

export interface StudioContextInspectorOverlayProps {
  readonly open: boolean
  readonly sessionTitle: string
  readonly sidebarWidth: number
  readonly modelCalls: readonly StudioModelCallRecord[]
  readonly livePreviewCall: StudioModelCallRecord
  readonly contextEvents: readonly StudioContextEventRecord[]
  readonly autoCompact: boolean
  readonly onToggleAutoCompact: (enabled: boolean) => void
  readonly onCompact: () => void
  readonly onReset: () => void
  readonly onClose: () => void
}

export function StudioContextInspectorOverlay({
  open,
  sessionTitle,
  sidebarWidth,
  modelCalls,
  livePreviewCall,
  contextEvents,
  autoCompact,
  onToggleAutoCompact,
  onCompact,
  onReset,
  onClose,
}: StudioContextInspectorOverlayProps) {
  const [selectedCallId, setSelectedCallId] = React.useState<string | null>(null)
  const [timelineMode, setTimelineMode] = React.useState<"cumulative" | "delta">("cumulative")
  const [eventFilter, setEventFilter] = React.useState<"ALL" | "COMPACT" | "RESET" | "RETRY_OMIT">("ALL")
  const [searchQuery, setSearchQuery] = React.useState("")
  const [collapsedGroups, setCollapsedGroups] = React.useState<Record<string, boolean>>({})

  React.useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, onClose])

  const effectiveCalls = modelCalls.length > 0 ? modelCalls : [livePreviewCall]
  const resolvedCall = React.useMemo(() => {
    if (selectedCallId) {
      const hit = effectiveCalls.find((c) => c.id === selectedCallId)
      if (hit) return hit
    }
    return effectiveCalls[effectiveCalls.length - 1]
  }, [effectiveCalls, selectedCallId])

  const previousCall = React.useMemo(() => {
    const idx = effectiveCalls.findIndex((c) => c.id === resolvedCall.id)
    return idx > 0 ? effectiveCalls[idx - 1] : null
  }, [effectiveCalls, resolvedCall.id])

  // 8-category composition segments sorted descending by token share
  const composition = React.useMemo(() => {
    const contextWindow = Math.max(1, resolvedCall.contextWindow)
    const usedTokens = Math.max(0, resolvedCall.usage.promptTokens)
    const remainingTokens = Math.max(0, contextWindow - usedTokens)
    const raw = rawBucketsForCall(resolvedCall)
    const rawTotal = USED_KEYS.reduce((sum, k) => sum + raw[k], 0)
    const scale = rawTotal > 0 ? usedTokens / rawTotal : 1

    const usedSegments = USED_KEYS.map((key, order) => {
      const tokens = Math.round(raw[key] * scale)
      return {
        key: key as ContextCompositionSegmentKey,
        order,
        label: SEGMENT_LABELS[key],
        tokens,
        ratio: Math.min(1, tokens / contextWindow),
        pctLabel: formatWindowPct(tokens, contextWindow),
      }
    }).sort((a, b) => b.tokens - a.tokens || a.order - b.order)

    return {
      usedTokens,
      contextWindow,
      pct: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
      deltaFromPrev: previousCall
        ? resolvedCall.usage.promptTokens - previousCall.usage.promptTokens
        : null,
      segments: [
        ...usedSegments,
        {
          key: "remaining" as ContextCompositionSegmentKey,
          order: USED_KEYS.length,
          label: SEGMENT_LABELS.remaining,
          tokens: remainingTokens,
          ratio: Math.min(1, remainingTokens / contextWindow),
          pctLabel: formatWindowPct(remainingTokens, contextWindow),
        },
      ],
    }
  }, [resolvedCall, previousCall])

  // Timeline bar view model
  const timelineBars = React.useMemo(() => {
    const maxPrompt = effectiveCalls.reduce(
      (max, c) => Math.max(max, Math.max(0, c.usage.promptTokens)),
      0,
    )
    const eventSeqSet = new Set(contextEvents.map((e) => e.afterCallSeq))
    let prev = 0
    const rawMetas = effectiveCalls.map((call, idx) => {
      const prompt = Math.max(0, call.usage.promptTokens)
      const delta = idx === 0 ? prompt : prompt - prev
      const prevCall = idx > 0 ? effectiveCalls[idx - 1] : undefined
      const hasEvent = prevCall !== undefined && eventSeqSet.has(prevCall.seq)
      prev = prompt
      return { delta, hasEvent }
    })
    const maxAbsDelta = rawMetas.reduce((m, item) => Math.max(m, Math.abs(item.delta)), 0)
    return effectiveCalls.map((call, idx) => {
      const meta = rawMetas[idx]
      const buckets = rawBucketsForCall(call)
      const slices = USED_KEYS.filter((k) => buckets[k] > 0).map((k) => ({
        key: k,
        weight: buckets[k],
      }))
      return {
        call,
        cumulativeRatio: maxPrompt > 0 ? Math.min(1, call.usage.promptTokens / maxPrompt) : 0,
        delta: meta.delta,
        deltaRatio: maxAbsDelta > 0 ? Math.min(1, Math.abs(meta.delta) / maxAbsDelta) : 0,
        hasEvent: meta.hasEvent,
        slices,
      }
    })
  }, [effectiveCalls, contextEvents])

  // Filtered browser items grouped by kind
  const browserGroups = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const match = (item: StudioContextItem) =>
      !q ||
      (item.label ?? "").toLowerCase().includes(q) ||
      item.content.toLowerCase().includes(q) ||
      kindLabel(item.kind).toLowerCase().includes(q)

    const groups: Array<{
      readonly kind: ContextItemKind | "RESPONSE"
      readonly items: readonly StudioContextItem[]
      readonly totalTokens: number
    }> = []

    for (const kind of KIND_ORDER) {
      const matched = resolvedCall.includedItems.filter((it) => it.kind === kind && match(it))
      if (matched.length > 0) {
        groups.push({
          kind,
          items: matched,
          totalTokens: matched.reduce((s, it) => s + it.tokens, 0),
        })
      }
    }

    const respMatched = resolvedCall.responseItems.filter(match)
    if (respMatched.length > 0) {
      groups.push({
        kind: "RESPONSE",
        items: respMatched,
        totalTokens: respMatched.reduce((s, it) => s + it.tokens, 0),
      })
    }
    return groups
  }, [resolvedCall, searchQuery])

  const filteredEvents = React.useMemo(
    () =>
      eventFilter === "ALL"
        ? contextEvents
        : contextEvents.filter((ev) => ev.kind === eventFilter),
    [contextEvents, eventFilter],
  )

  if (!open) return null

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label="上下文检查器"
      data-agent-hidden=""
      data-testid="context-inspector-overlay"
      className="ms-ctx-overlay-root"
      style={{ right: `${Math.max(0, sidebarWidth + 6)}px` }}
    >
      <div className="ms-ctx-overlay-panel" data-testid="context-inspector-panel">
        {/* Clean Minimalist Header (Pioneer / Warm Atelier style) */}
        <header className="flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-4 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">上下文检查器</h2>
            <span className="max-w-52 truncate text-xs text-muted-foreground">
              {sessionTitle}
            </span>
            <Badge variant="secondary" className="font-mono text-[10.5px]">
              {resolvedCall.model}
            </Badge>
            <Badge variant="outline" className="font-mono text-[10px]">
              #{resolvedCall.seq} · {resolvedCall.usage.source === "provider" ? "模型实测" : "本地估算"}
            </Badge>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <label className="mr-1 inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <span>自动压缩</span>
              <input
                type="checkbox"
                checked={autoCompact}
                onChange={(e) => onToggleAutoCompact(e.target.checked)}
                data-testid="context-auto-compact-switch"
                className="accent-brand-clay"
              />
            </label>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="context-compact-now-btn"
              onClick={onCompact}
            >
              <Minimize2Icon data-icon="inline-start" aria-hidden="true" />
              立即压缩
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="context-reset-btn"
              onClick={onReset}
            >
              <RotateCcwIcon data-icon="inline-start" aria-hidden="true" />
              重置
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="关闭上下文检查器"
              title="关闭 (Esc)"
              data-testid="context-inspector-close"
              onClick={onClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </header>

        {/* Two-Column Body */}
        <div className="ms-ctx-body">
          {/* LEFT COLUMN: Composition Bar + Call Timeline + Events */}
          <div className="ms-ctx-left-col" data-testid="context-inspector-left-col">
            {/* 1. 8-Category Context Composition Bar */}
            <section className="border-b border-border pb-3.5" data-testid="context-composition-bar">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-semibold text-foreground">当前上下文构成</h3>
                  {composition.deltaFromPrev !== null ? (
                    <Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px]">
                      较上次 {formatSignedTokenDelta(composition.deltaFromPrev)}
                    </Badge>
                  ) : null}
                </div>
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {formatTokenCount(composition.usedTokens)} / {formatTokenCount(composition.contextWindow)} ·{" "}
                  {composition.usedTokens > 0 && composition.pct === 0 ? "<1%" : `${composition.pct}%`}
                </span>
              </div>

              <div
                role="img"
                aria-label={`上下文窗口已用 ${composition.pct}%`}
                className="ms-ctx-stackbar"
              >
                {composition.segments.map((seg) => {
                  if (seg.key === "remaining") {
                    return (
                      <span
                        key={seg.key}
                        className="ms-ctx-seg is-remaining"
                        style={{ flex: 1 }}
                        title={`${seg.label}: ${formatTokenCount(seg.tokens)} (${seg.pctLabel})`}
                      />
                    )
                  }
                  if (seg.tokens <= 0) return null
                  return (
                    <span
                      key={seg.key}
                      className={`ms-ctx-seg is-${seg.key}`}
                      style={{ width: `${Math.min(100, seg.ratio * 100)}%` }}
                      title={`${seg.label}: ${formatTokenCount(seg.tokens)} (${seg.pctLabel})`}
                    />
                  )
                })}
              </div>

              <ul className="mt-2.5 grid grid-cols-1 gap-1 text-[11.5px]">
                {composition.segments.map((seg) => (
                  <li
                    key={seg.key}
                    data-testid="context-composition-segment"
                    data-segment-key={seg.key}
                    className="flex items-center gap-2 py-0.5 text-foreground/85"
                  >
                    <span aria-hidden="true" className={`ms-ctx-swatch is-${seg.key}`} />
                    <span className="truncate">{seg.label}</span>
                    <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                      {formatTokenCount(seg.tokens)} · {seg.pctLabel}
                    </span>
                  </li>
                ))}
              </ul>
            </section>

            {/* 2. Interactive Model Call Timeline */}
            <section className="border-b border-border py-3.5" data-testid="context-call-timeline">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">
                  调用时间线 ({effectiveCalls.length})
                </h3>
                <div className="inline-flex rounded-md border border-border bg-muted/50 p-0.5 text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => setTimelineMode("cumulative")}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      timelineMode === "cumulative"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    累计占用
                  </button>
                  <button
                    type="button"
                    onClick={() => setTimelineMode("delta")}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      timelineMode === "delta"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    单次增量
                  </button>
                </div>
              </div>

              <div className="ms-ctx-timeline-scroll">
                <div className="ms-ctx-timeline-track" data-mode={timelineMode}>
                  {timelineMode === "delta" ? <div className="ms-ctx-timeline-zero" /> : null}
                  {timelineBars.map((bar) => {
                    const isSelected = bar.call.id === resolvedCall.id
                    return (
                      <button
                        key={bar.call.id}
                        type="button"
                        data-selected={isSelected ? "true" : "false"}
                        data-testid={`timeline-bar-${bar.call.seq}`}
                        onClick={() => setSelectedCallId(bar.call.id)}
                        title={`#${bar.call.seq} · ${formatTokenCount(bar.call.usage.promptTokens)} tokens (${formatDuration(bar.call.durationMs)})`}
                        className="ms-ctx-bar-btn"
                      >
                        {bar.hasEvent ? <span className="ms-ctx-event-flag" /> : null}
                        <div className="ms-ctx-bar-plot">
                          {timelineMode === "cumulative" ? (
                            <div
                              className="ms-ctx-bar-stack"
                              style={{ height: `${Math.max(8, Math.round(bar.cumulativeRatio * 100))}%` }}
                            >
                              {bar.slices.map((sl) => (
                                <span
                                  key={sl.key}
                                  className={`ms-ctx-seg is-${sl.key}`}
                                  style={{ flex: sl.weight }}
                                />
                              ))}
                            </div>
                          ) : (
                            <div
                              className={`ms-ctx-bar-delta ${
                                bar.delta < 0 ? "is-negative" : bar.delta === 0 ? "is-zero" : ""
                              }`}
                              style={{ height: `${Math.max(6, Math.round(bar.deltaRatio * 48))}%` }}
                            />
                          )}
                        </div>
                        <span className="mt-1 font-mono text-[9.5px] text-muted-foreground">
                          #{bar.call.seq}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5 font-mono text-[10.5px] text-muted-foreground">
                <span>
                  #{resolvedCall.seq} · {resolvedCall.purpose === "COMPACTION" ? "压缩摘要" : "对话调用"} ·{" "}
                  {formatClock(resolvedCall.startedAt)}
                </span>
                <span>
                  输入 {formatTokenCount(resolvedCall.usage.promptTokens)} · 输出{" "}
                  {formatTokenCount(resolvedCall.usage.completionTokens)} · {formatDuration(resolvedCall.durationMs)}
                </span>
              </div>
            </section>

            {/* 3. Context Events List */}
            <section className="py-3.5" data-testid="context-events-section">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-xs font-semibold text-foreground">上下文事件</h3>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {contextEvents.length} 条
                </span>
              </div>

              <div className="mb-2 flex flex-wrap gap-1">
                {(
                  [
                    ["ALL", "全部"],
                    ["COMPACT", "历史压缩"],
                    ["RESET", "上下文重置"],
                    ["RETRY_OMIT", "重试移出"],
                  ] as const
                ).map(([k, lbl]) => (
                  <Button
                    key={k}
                    type="button"
                    size="xs"
                    variant={eventFilter === k ? "secondary" : "ghost"}
                    onClick={() => setEventFilter(k)}
                    className="h-6 px-2 text-[11px]"
                  >
                    {lbl}
                  </Button>
                ))}
              </div>

              {filteredEvents.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  暂无历史压缩或重置事件，当前会话全部上下文均完整保留。
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {filteredEvents.map((ev) => (
                    <div
                      key={ev.id}
                      data-testid="context-event-item"
                      className="rounded-lg border border-border bg-card px-2.5 py-2 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2 font-medium">
                        <span>
                          {ev.kind === "COMPACT"
                            ? `历史压缩 · 概括 ${ev.removedCount} 条消息`
                            : ev.kind === "RESET"
                              ? `上下文重置 · 清空 ${ev.removedCount} 条记录`
                              : `重试移出 · 移出 ${ev.removedCount} 条旧回复`}
                        </span>
                        <span className="font-mono text-warm-clay">
                          {formatSignedTokenDelta(-Math.abs(ev.reclaimedTokens))}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[10px] text-muted-foreground">
                        {ev.summarizedByModel ? "模型概括" : "结构化摘要"} · 关联调用 #{ev.afterCallSeq}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* RIGHT COLUMN: Searchable Full Context Browser */}
          <div className="ms-ctx-right-col" data-testid="context-inspector-right-col">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-foreground">
                  上下文明细浏览器（#{resolvedCall.seq} 实际注入内容）
                </h3>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  展开任意条目可检查完整 System Prompt、实时影像上下文 JSON、平台工具 Schema 与工具回执。
                </p>
              </div>
            </div>

            <div className="relative mb-3">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="筛选 System Prompt、工具名、影像字段或消息内容…"
                data-testid="context-browser-search"
                className="h-8 pl-8 text-xs"
              />
            </div>

            <div className="space-y-3">
              {browserGroups.map((group) => {
                const isCollapsed = collapsedGroups[group.kind] === true
                return (
                  <div key={group.kind} className="space-y-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedGroups((prev) => ({
                          ...prev,
                          [group.kind]: !prev[group.kind],
                        }))
                      }
                      className="flex w-full items-center gap-2 text-left text-xs font-semibold text-foreground hover:text-warm-clay"
                    >
                      <ChevronRightIcon
                        className={`size-3.5 text-muted-foreground transition-transform ${
                          isCollapsed ? "" : "rotate-90"
                        }`}
                      />
                      <span className={`ms-ctx-swatch is-${kindSwatch(group.kind)}`} />
                      <span>{kindLabel(group.kind)}</span>
                      <Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px]">
                        {group.items.length}
                      </Badge>
                      <span className="ml-auto font-mono text-[10.5px] font-normal text-muted-foreground">
                        ≈{formatTokenCount(group.totalTokens)} tok
                      </span>
                    </button>

                    {!isCollapsed ? (
                      <div className="space-y-1.5 pl-2">
                        {group.items.map((item) => (
                          <BrowserItemRow
                            key={item.id}
                            item={item}
                            showKindBadge={group.kind === "RESPONSE"}
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>
                )
              })}

              {browserGroups.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  没有匹配「{searchQuery}」的上下文条目。
                </p>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {/* Clickable backdrop over remaining left edge */}
      <div
        aria-hidden="true"
        className="ms-ctx-overlay-backdrop"
        onClick={onClose}
      />
    </div>
  )
}
