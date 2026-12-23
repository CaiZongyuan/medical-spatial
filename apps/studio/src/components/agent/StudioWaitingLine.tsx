import * as React from "react"

export type StudioWaitingPhase =
  | "connecting"
  | "thinking"
  | "tools"
  | "streaming"
  | "approval"

export interface StudioWaitingLineProps {
  readonly phase: StudioWaitingPhase
  readonly detailLabel?: string | null
  readonly startedAtMs?: number | null
  readonly thinkingText?: string | null
}

const DEFAULT_PHASE_LABELS: Readonly<Record<StudioWaitingPhase, string>> = {
  connecting: "正在连接模型并同步空间切片上下文…",
  thinking: "正在深度推理与影像分析…",
  tools: "正在操控阅片界面并核查空间数据…",
  streaming: "正在流式生成结构化回复…",
  approval: "正在等待人工审批确认…",
}

export function extractLiveThinkingPhrase(
  thinkingText: string | null | undefined,
): string | null {
  if (!thinkingText) return null
  const lines = thinkingText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-*#>`=_~|]+$/.test(line))
  if (lines.length === 0) return null
  const rawLast = lines[lines.length - 1] ?? ""
  const cleaned = rawLast
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .replace(/^>\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
  if (cleaned.length < 3) return null
  const clauses = cleaned
    .split(/[。！？；;]|\.\s+/)
    .map((c) => c.trim())
    .filter((c) => c.length >= 4)
  const candidate = clauses.length > 0 ? clauses[clauses.length - 1]! : cleaned
  if (candidate.length < 3) return null
  return candidate.length > 44 ? `${candidate.slice(0, 43)}…` : candidate
}

function ElapsedClock({ startedAtMs }: { readonly startedAtMs?: number | null }) {
  const [now, setNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    if (!startedAtMs || typeof window === "undefined") return
    setNow(Date.now())
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return
      setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [startedAtMs])

  if (!startedAtMs) return null
  const sec = Math.max(0, Math.floor((now - startedAtMs) / 1000))
  if (sec < 2) return null
  const overtime = sec >= 15
  return (
    <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px] text-muted-foreground tabular-nums">
      <span>{sec} 秒</span>
      {overtime ? <span className="text-amber-600 dark:text-amber-400">· 响应较慢</span> : null}
    </span>
  )
}

export function StudioWaitingLine({
  phase,
  detailLabel,
  startedAtMs,
  thinkingText,
}: StudioWaitingLineProps) {
  const livePhrase = React.useMemo(
    () => (phase === "thinking" ? extractLiveThinkingPhrase(thinkingText) : null),
    [phase, thinkingText],
  )
  const targetText =
    (detailLabel && detailLabel.trim().length > 0 ? detailLabel.trim() : null) ??
    livePhrase ??
    DEFAULT_PHASE_LABELS[phase]

  const [displayText, setDisplayText] = React.useState(targetText)

  React.useEffect(() => {
    if (phase !== "thinking" || !livePhrase) {
      setDisplayText(targetText)
      return
    }
    const timer = window.setTimeout(() => setDisplayText(targetText), 450)
    return () => window.clearTimeout(timer)
  }, [livePhrase, phase, targetText])

  return (
    <div
      className="ms-waiting-line"
      data-phase={phase}
      data-testid="studio-waiting-line"
      role="status"
    >
      <span aria-hidden="true" className="ms-waiting-dots" data-phase={phase}>
        <span className="ms-waiting-dot" />
        <span className="ms-waiting-dot" />
        <span className="ms-waiting-dot" />
      </span>
      <span className="min-w-0 flex-1 truncate">{displayText}</span>
      <ElapsedClock startedAtMs={startedAtMs} />
    </div>
  )
}
