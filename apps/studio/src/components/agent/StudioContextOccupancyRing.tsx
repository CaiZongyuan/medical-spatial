/**
 * ClinMesh-parity circular SVG Context Window Occupancy Ring.
 * Placed inside the Agent Composer footer (and clickable in the header).
 * Surfaces a one-click manual `/compact` pill once occupancy reaches >= 75%.
 */
import { Minimize2Icon } from "lucide-react"
import type { StudioModelCallRecord } from "@/lib/studio-agent-orchestration"

export const CONTEXT_RING_WARN_THRESHOLD = 0.7
export const CONTEXT_RING_COMPACT_THRESHOLD = 0.75
export const CONTEXT_RING_CRITICAL_THRESHOLD = 0.9

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 100_000) return `${Math.round(tokens / 1000)}k`
  if (tokens >= 1_000) return `${(tokens / 1000).toFixed(1)}k`
  return String(Math.max(0, Math.round(tokens)))
}

export function computeStudioContextOccupancy(
  latestCall?: StudioModelCallRecord | null,
  fallbackUsedTokens = 0,
  defaultContextWindow = 128_000,
) {
  const contextWindow =
    latestCall && latestCall.contextWindow > 0
      ? latestCall.contextWindow
      : Math.max(1, defaultContextWindow)
  const usedTokens = latestCall
    ? Math.max(0, latestCall.usage.promptTokens)
    : Math.max(0, fallbackUsedTokens)
  const ratio = usedTokens > 0 ? Math.min(1, Math.max(0, usedTokens / contextWindow)) : 0
  const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)))
  const level: "normal" | "warn" | "critical" =
    ratio >= CONTEXT_RING_CRITICAL_THRESHOLD
      ? "critical"
      : ratio >= CONTEXT_RING_WARN_THRESHOLD
        ? "warn"
        : "normal"
  return {
    usedTokens,
    contextWindow,
    ratio,
    pct,
    level,
    suggestCompact: ratio >= CONTEXT_RING_COMPACT_THRESHOLD,
  }
}

export interface StudioContextOccupancyRingProps {
  readonly latestCall?: StudioModelCallRecord | null
  readonly fallbackUsedTokens?: number
  readonly defaultContextWindow?: number
  readonly open: boolean
  readonly onToggle: () => void
  readonly onCompact?: () => void
  readonly compactDisabled?: boolean
}

export function StudioContextOccupancyRing({
  latestCall,
  fallbackUsedTokens = 0,
  defaultContextWindow = 128_000,
  open,
  onToggle,
  onCompact,
  compactDisabled = false,
}: StudioContextOccupancyRingProps) {
  const { usedTokens, contextWindow, ratio, pct, level, suggestCompact } =
    computeStudioContextOccupancy(latestCall, fallbackUsedTokens, defaultContextWindow)

  const radius = 6.5
  const circumference = 2 * Math.PI * radius
  const dash = usedTokens > 0 ? Math.max(1.2, ratio * circumference) : 0
  const pctLabel = usedTokens > 0 && pct === 0 ? "<1%" : `${pct}%`

  const titleText = `上下文窗口 ${pctLabel} · ${usedTokens.toLocaleString("en-US")} / ${contextWindow.toLocaleString("en-US")} tokens（点击打开上下文检查器或输入 /context）`

  return (
    <div className="inline-flex items-center gap-0.5">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`上下文窗口占用 ${pctLabel}，查看上下文详情`}
        title={titleText}
        data-active={open ? "true" : "false"}
        data-level={level}
        data-pct={String(pct)}
        data-testid="context-occupancy-ring"
        onClick={onToggle}
        className="ms-context-ring-btn"
      >
        <svg aria-hidden="true" className="size-4 shrink-0" viewBox="0 0 18 18">
          <circle
            className="ms-context-ring-track"
            cx="9"
            cy="9"
            fill="none"
            r={radius}
            strokeWidth="2.2"
          />
          {dash > 0 ? (
            <circle
              className="ms-context-ring-value"
              cx="9"
              cy="9"
              fill="none"
              r={radius}
              strokeDasharray={`${dash} ${circumference}`}
              strokeLinecap="round"
              strokeWidth="2.2"
              transform="rotate(-90 9 9)"
            />
          ) : null}
        </svg>
        <span className="font-mono text-[10.5px] font-medium tabular-nums">
          {usedTokens > 0 ? `${formatCompactTokens(usedTokens)} · ${pctLabel}` : "0%"}
        </span>
      </button>

      {suggestCompact && onCompact ? (
        <button
          type="button"
          disabled={compactDisabled}
          onClick={onCompact}
          title="上下文占用较高，点击立即压缩历史 (/compact)"
          data-testid="context-ring-compact-btn"
          className="inline-flex h-6 items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-800 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
        >
          <Minimize2Icon className="size-3" aria-hidden="true" />
          <span>压缩</span>
        </button>
      ) : null}
    </div>
  )
}
