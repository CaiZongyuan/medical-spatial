/**
 * ClinMesh-parity lightweight Agent Presence Overlay.
 * Highlights the exact DOM control/viewport the Agent is operating on, plus
 * shows a minimal floating bottom-center Activity HUD with an instant Stop button.
 * Strictly tagged `data-agent-hidden=""` so the UI bridge never inspects or clicks it.
 */
import { LoaderCircleIcon, SquareIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { StudioAgentPresenceState } from "@/lib/studio-agent-orchestration"

const PHASE_LABELS: Readonly<Record<StudioAgentPresenceState["phase"], string>> = {
  idle: "",
  perceive: "感知",
  navigate: "操控界面",
  compute: "空间分析",
  verify: "核验",
  approval: "等待审批",
}

export interface StudioAgentPresenceOverlayProps {
  readonly presence: StudioAgentPresenceState
  readonly onStop: () => void
}

export function StudioAgentPresenceOverlay({
  presence,
  onStop,
}: StudioAgentPresenceOverlayProps) {
  if (!presence.active && !presence.highlightRect) return null

  return (
    <div data-agent-hidden="" data-testid="studio-agent-presence-overlay">
      {/* Target Element Highlight Frame */}
      {presence.highlightRect ? (
        <div
          aria-hidden="true"
          className="ms-presence-highlight"
          data-testid="agent-presence-highlight-box"
          style={{
            transform: `translate3d(${Math.round(presence.highlightRect.left - 3)}px, ${Math.round(presence.highlightRect.top - 3)}px, 0)`,
            width: `${Math.round(presence.highlightRect.width + 6)}px`,
            height: `${Math.round(presence.highlightRect.height + 6)}px`,
          }}
        >
          {presence.highlightLabel ? (
            <span className="ms-presence-highlight-tag">
              助手 · {presence.highlightLabel}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Minimal Floating Activity HUD */}
      {presence.active ? (
        <div className="pointer-events-none fixed right-0 bottom-3 left-0 z-40 flex justify-center">
          <div
            role="status"
            aria-live="polite"
            data-testid="agent-presence-hud"
            className="pointer-events-auto flex items-center gap-2.5 rounded-full border border-brand-clay/45 bg-background/95 px-3.5 py-1.5 text-xs text-foreground shadow-lg backdrop-blur-md"
          >
            <LoaderCircleIcon className="size-3.5 animate-spin text-brand-clay" aria-hidden="true" />
            {presence.phase !== "idle" ? (
              <span className="rounded-full bg-selected-clay px-2 py-0.5 text-[10px] font-semibold text-warm-clay">
                {PHASE_LABELS[presence.phase]}
              </span>
            ) : null}
            <span className="max-w-[320px] truncate font-medium">{presence.headline}</span>
            {presence.sublabel ? (
              <span className="hidden font-mono text-[10.5px] text-muted-foreground sm:inline">
                {presence.sublabel}
              </span>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onStop}
              className="h-6 gap-1 rounded-full px-2 text-[11px] text-destructive hover:bg-destructive/10"
            >
              <SquareIcon className="size-2.5 fill-current" />
              停止
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
