import * as React from "react"
import { HandIcon, LoaderCircleIcon, RotateCcwIcon, SquareIcon } from "lucide-react"
import type { ViewShareAuthorizationBadge } from "@medical-spatial/contracts"
import { Button } from "@/components/ui/button"
import { usePersistentLayer } from "@/components/agent/use-persistent-layer"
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
  readonly canReturnToPreviousView?: boolean
  readonly savedReturnSliceIndex?: number | null
  readonly authorizationBadge?: ViewShareAuthorizationBadge
  readonly onReturnToPreviousView?: () => void
}

export function StudioAgentPresenceOverlay({
  presence,
  onStop,
  canReturnToPreviousView = false,
  savedReturnSliceIndex = null,
  authorizationBadge,
  onReturnToPreviousView,
}: StudioAgentPresenceOverlayProps) {
  const isManualTakeover = authorizationBadge === "manual_takeover"
  const showReturn = canReturnToPreviousView && Boolean(onReturnToPreviousView)
  const showHud = presence.active || showReturn || isManualTakeover
  const hudHostRef = React.useRef<HTMLDivElement | null>(null)

  usePersistentLayer(hudHostRef, { active: showHud, topLayer: true })

  if (!showHud && !presence.highlightRect) return null

  return (
    <div data-agent-hidden="" data-testid="studio-agent-presence-overlay">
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

      {showHud ? (
        <div
          ref={hudHostRef}
          popover="manual"
          data-persistent-layer="true"
          data-testid="agent-presence-persistent-host"
          className="ms-persistent-layer-host"
        >
          <div className="pointer-events-none fixed right-0 bottom-3 left-0 z-[60] flex justify-center">
            <div
              role="status"
              aria-live="polite"
              data-testid="agent-presence-hud"
              className="pointer-events-auto flex items-center gap-2 rounded-full border border-brand-clay/45 bg-background/95 px-3.5 py-1.5 text-xs text-foreground shadow-lg backdrop-blur-md"
            >
              {presence.active ? (
                <>
                  <LoaderCircleIcon
                    className="size-3.5 animate-spin text-brand-clay"
                    aria-hidden="true"
                  />
                  {presence.phase !== "idle" ? (
                    <span className="rounded-full bg-selected-clay px-2 py-0.5 text-[10px] font-semibold text-warm-clay">
                      {PHASE_LABELS[presence.phase]}
                    </span>
                  ) : null}
                  <span className="max-w-[320px] truncate font-medium">
                    {presence.headline}
                  </span>
                  {presence.sublabel ? (
                    <span className="hidden font-mono text-[10.5px] text-muted-foreground sm:inline">
                      {presence.sublabel}
                    </span>
                  ) : null}
                </>
              ) : null}

              {isManualTakeover ? (
                <span
                  data-testid="agent-presence-hud-takeover-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-amber-500/60 bg-amber-500/20 px-2 py-0.5 text-[10.5px] font-semibold text-amber-900 dark:text-amber-300"
                >
                  <HandIcon className="size-3" aria-hidden="true" />
                  已手动接管
                </span>
              ) : null}

              {showReturn ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={onReturnToPreviousView}
                  data-testid="agent-presence-hud-return-btn"
                  aria-label="返回原视图"
                  className="h-6 gap-1 rounded-full px-2 text-[11px]"
                >
                  <RotateCcwIcon className="size-3" aria-hidden="true" />
                  {savedReturnSliceIndex !== null
                    ? `返回原视图 (z=${savedReturnSliceIndex})`
                    : "返回原视图"}
                </Button>
              ) : null}

              {presence.active ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={onStop}
                  data-testid="agent-presence-hud-stop-btn"
                  aria-label="停止助手"
                  className="h-6 gap-1 rounded-full px-2 text-[11px] text-destructive hover:bg-destructive/10"
                >
                  <SquareIcon className="size-2.5 fill-current" aria-hidden="true" />
                  停止
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
