import * as React from "react"
import {
  AlertTriangleIcon,
  CameraIcon,
  CrosshairIcon,
  EyeIcon,
  HandIcon,
  HistoryIcon,
  Link2Icon,
  Link2OffIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  WifiOffIcon,
} from "lucide-react"
import type { ViewShareAuthorizationBadge } from "@medical-spatial/contracts"
import type { ViewCollaborationState } from "@medical-spatial/imaging"
import { usePersistentLayer } from "@/components/agent/use-persistent-layer"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

export interface ViewCollaborationPanelProps {
  readonly state: ViewCollaborationState
  readonly allowModelPixelAccess: boolean
  readonly shareFeedback?: string | null
  readonly onToggleModelPixelAccess: (allowed: boolean) => void
  readonly onShareOnce: () => void
  readonly onFocusAgentAnchor: () => void
  readonly onToggleFollow: () => void
  readonly onReturnToPreviousView: () => void
  readonly onConfirmHistoricalFocus: () => void
  readonly onDismissStaleRevisionPrompt: () => void
  readonly onRevokeAuthorization: () => void
}

function authBadgeLabel(badge: ViewShareAuthorizationBadge): string {
  switch (badge) {
    case "independent":
      return "独立观察"
    case "shared_once":
      return "已单次分享"
    case "following_agent":
      return "正在跟随助手"
    case "manual_takeover":
      return "已手动接管"
    case "session_disconnected":
      return "会话断线 · 独立读取可用"
  }
}

function authBadgeClassName(badge: ViewShareAuthorizationBadge): string {
  switch (badge) {
    case "following_agent":
      return "border-sky-500/50 bg-sky-500/15 text-sky-800 dark:text-sky-300"
    case "shared_once":
      return "border-emerald-500/50 bg-emerald-500/15 text-emerald-800 dark:text-emerald-300"
    case "manual_takeover":
      return "border-amber-500/60 bg-amber-500/20 text-amber-900 dark:text-amber-300"
    case "session_disconnected":
      return "border-destructive/50 bg-destructive/15 text-destructive"
    case "independent":
    default:
      return "border-border bg-muted/70 text-foreground"
  }
}

function planeLabelZh(plane: "axial" | "coronal" | "sagittal"): string {
  switch (plane) {
    case "axial":
      return "轴位 Axial"
    case "coronal":
      return "冠位 Coronal"
    case "sagittal":
      return "矢位 Sagittal"
  }
}

export function ViewCollaborationPanel({
  state,
  allowModelPixelAccess,
  shareFeedback,
  onToggleModelPixelAccess,
  onShareOnce,
  onFocusAgentAnchor,
  onToggleFollow,
  onReturnToPreviousView,
  onConfirmHistoricalFocus,
  onDismissStaleRevisionPrompt,
  onRevokeAuthorization,
}: ViewCollaborationPanelProps) {
  const actionControlsRef = React.useRef<HTMLDivElement | null>(null)
  usePersistentLayer(actionControlsRef, { active: true })
  const isFollowing = state.mode === "following"
  const canFocusAgent = Boolean(state.agentIndependentObservation.worldAnchorLPS)
  const canReturnPrevious = Boolean(state.savedReturnView)
  const agentCovered = state.agentIndependentObservation.coveredSliceIndices
  const agentSliceText =
    state.agentIndependentObservation.active
      ? agentCovered.length > 1
        ? `${planeLabelZh(state.agentIndependentObservation.plane)} z=${Math.min(...agentCovered)}–${Math.max(...agentCovered)}`
        : `${planeLabelZh(state.agentIndependentObservation.plane)} z=${state.agentIndependentObservation.sliceIndex}`
      : "空闲（独立观察未启动）"

  return (
    <section
      className="flex flex-col gap-2 rounded-xl border border-border bg-card/95 p-2.5 text-xs shadow-xs"
      data-testid="view-collaboration-panel"
      data-collab-mode={state.mode}
      data-auth-badge={state.authorizationBadge}
      data-binding-epoch={String(state.bindingEpoch)}
      data-session-connected={state.sessionConnected ? "true" : "false"}
      data-dropped-late-frames={String(state.droppedLateFrameCount)}
    >
      {/* Header + Live Authorization State Badge */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <EyeIcon className="size-4 text-warm-clay" aria-hidden="true" />
          视图协同与授权
        </h2>
        <span
          data-testid="collab-auth-badge"
          data-auth-state={state.authorizationBadge}
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${authBadgeClassName(state.authorizationBadge)}`}
        >
          {state.authorizationBadge === "following_agent" ? (
            <Link2Icon className="size-3" aria-hidden="true" />
          ) : state.authorizationBadge === "manual_takeover" ? (
            <HandIcon className="size-3" aria-hidden="true" />
          ) : state.authorizationBadge === "session_disconnected" ? (
            <WifiOffIcon className="size-3" aria-hidden="true" />
          ) : (
            <ShieldCheckIcon className="size-3" aria-hidden="true" />
          )}
          {authBadgeLabel(state.authorizationBadge)}
        </span>
      </div>

      {/* Side-by-Side User Viewport vs Agent Independent Observation Readout (Outside Medical Canvas) */}
      <div className="grid grid-cols-1 gap-1.5 rounded-lg border border-border/80 bg-muted/40 p-2">
        <div
          className="flex items-center justify-between gap-2"
          data-testid="collab-user-viewport-status"
          data-viewport-id={state.userView.viewportId}
          data-plane={state.userView.plane}
          data-slice-index={String(state.userView.sliceIndex)}
          data-viewport-revision={String(state.userView.viewportRevision)}
        >
          <span className="text-[11px] text-muted-foreground">主视口（您的视图）</span>
          <span className="font-mono text-[11px] font-semibold text-foreground">
            {planeLabelZh(state.userView.plane)} z={state.userView.sliceIndex} · rev{" "}
            {state.userView.viewportRevision}
          </span>
        </div>

        <div
          className="flex items-center justify-between gap-2 border-t border-border/60 pt-1.5"
          data-testid="collab-agent-observation-status"
          data-agent-active={state.agentIndependentObservation.active ? "true" : "false"}
          data-agent-plane={state.agentIndependentObservation.plane}
          data-agent-slice-index={String(state.agentIndependentObservation.sliceIndex)}
          data-agent-covered-slices={agentCovered.join(",")}
        >
          <span className="text-[11px] text-muted-foreground">助手独立观察</span>
          <span className="font-mono text-[11px] font-semibold text-warm-clay">
            {agentSliceText}
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1 border-t border-border/60 pt-1 text-[10px] text-muted-foreground">
          <span>
            获准视口: <code className="font-mono">{state.authorizedViewportIds.join(", ")}</code>
          </span>
          <span>共享 ≠ 修改权限</span>
        </div>
      </div>

      <label
        data-agent-hidden=""
        className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-border/70 bg-background px-2 py-1 text-[11px]"
      >
        <span className="text-muted-foreground">允许模型读取本次分享像素（独立核对）</span>
        <input
          type="checkbox"
          data-agent-hidden=""
          checked={allowModelPixelAccess}
          onChange={(e) => onToggleModelPixelAccess(e.target.checked)}
          data-testid="collab-model-pixel-toggle"
          className="size-3.5 accent-warm-clay"
        />
      </label>

      <div
        ref={actionControlsRef}
        data-persistent-layer="true"
        className="grid grid-cols-2 gap-1.5"
      >
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={!state.sessionConnected}
          onClick={onShareOnce}
          data-agent-hidden=""
          data-testid="collab-share-once-btn"
          title="仅采集获准视口渲染层（排除活动条、虚拟光标和悬浮提示）的单次版本"
        >
          <CameraIcon data-icon="inline-start" aria-hidden="true" />
          分享当前视图
        </Button>

        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={!canFocusAgent}
          onClick={onFocusAgentAnchor}
          data-testid="collab-focus-once-btn"
          title="单次定位到助手观察锚点，绘制中将延后，可随时返回原视图"
        >
          <CrosshairIcon data-icon="inline-start" aria-hidden="true" />
          定位到此处
        </Button>

        <Button
          type="button"
          size="xs"
          variant={isFollowing ? "default" : "outline"}
          aria-pressed={isFollowing}
          disabled={!state.sessionConnected && !isFollowing}
          onClick={onToggleFollow}
          data-agent-hidden=""
          data-testid="collab-follow-toggle-btn"
          title="仅联动获准视口的已完成观察；手动滚动、拖动或绘制立即接管"
        >
          {isFollowing ? (
            <Link2OffIcon data-icon="inline-start" aria-hidden="true" />
          ) : (
            <Link2Icon data-icon="inline-start" aria-hidden="true" />
          )}
          {isFollowing ? "停止跟随" : "跟随助手"}
        </Button>

        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={!canReturnPrevious}
          onClick={onReturnToPreviousView}
          data-testid="collab-return-previous-btn"
          title="恢复进入定位或跟随前保存的原始视图（手动接管后仍可返回）"
        >
          <RotateCcwIcon data-icon="inline-start" aria-hidden="true" />
          {state.savedReturnView
            ? `返回原视图 (z=${state.savedReturnView.view.sliceIndex})`
            : "返回原视图"}
        </Button>
      </div>

      {/* Active Grant / Share Feedback */}
      {state.activeShareGrant && !state.activeShareGrant.revoked && !state.activeShareGrant.consumed ? (
        <div
          className="flex items-center justify-between gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[10px] text-emerald-900 dark:text-emerald-200"
          data-testid="collab-active-grant-banner"
          data-grant-mode={state.activeShareGrant.mode}
          data-grant-rev={
            state.activeShareGrant.allowedViewportRevision !== null
              ? String(state.activeShareGrant.allowedViewportRevision)
              : ""
          }
          data-model-pixel-authorized={
            state.activeShareGrant.modelPixelAccessAuthorized ? "true" : "false"
          }
        >
          <span className="truncate font-mono">
            {state.activeShareGrant.mode === "share_once"
              ? `单次分享就绪 · rev=${state.activeShareGrant.allowedViewportRevision} · 仅渲染层`
              : `跟随授权生效 · 仅联动 ${state.activeShareGrant.authorizedViewportIds.join(",")}`}
          </span>
          <button
            type="button"
            onClick={onRevokeAuthorization}
            data-agent-hidden=""
            data-testid="collab-revoke-auth-btn"
            className="shrink-0 underline hover:opacity-80"
          >
            撤回
          </button>
        </div>
      ) : null}

      {shareFeedback ? (
        <div
          className="rounded-md border border-border bg-muted/50 px-2 py-1 font-mono text-[10px] text-muted-foreground"
          data-testid="collab-share-feedback"
        >
          {shareFeedback}
        </div>
      ) : null}

      {/* Deferred Focus During Active Stroke Banner */}
      {state.pendingFocusTarget ? (
        <div
          className="flex items-center gap-1.5 rounded-md border border-amber-500/50 bg-amber-500/15 px-2 py-1.5 text-[11px] text-amber-900 dark:text-amber-200"
          data-testid="collab-deferred-focus-banner"
        >
          <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            正在绘制笔划，已延后跳转至 {state.pendingFocusTarget.anchor.plane} z=
            {state.pendingFocusTarget.anchor.sliceIndex}，抬笔后自动定位。
          </span>
        </div>
      ) : null}

      {/* Stale Pinned Revision Historical Prompt */}
      {state.staleRevisionPrompt ? (
        <div
          className="flex flex-col gap-1.5 rounded-md border border-amber-500/60 bg-amber-500/15 p-2 text-[11px] text-amber-950 dark:text-amber-200"
          data-testid="collab-stale-revision-prompt"
          data-anchor-revision={String(state.staleRevisionPrompt.anchorRevision)}
          data-current-revision={String(state.staleRevisionPrompt.currentRevision)}
        >
          <div className="flex items-start gap-1.5">
            <HistoryIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{state.staleRevisionPrompt.message}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="default"
              onClick={onConfirmHistoricalFocus}
              data-testid="collab-view-historical-btn"
            >
              查看历史版本 (@{state.staleRevisionPrompt.anchorRevision})
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onDismissStaleRevisionPrompt}
              data-testid="collab-dismiss-stale-btn"
            >
              留在当前修订
            </Button>
          </div>
        </div>
      ) : null}

      {/* Historical Inspection Pill */}
      {state.historicalInspectionRef ? (
        <div
          className="flex items-center justify-between gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-2 py-1 font-mono text-[10px] text-amber-900 dark:text-amber-300"
          data-testid="collab-historical-mode-banner"
        >
          <span>
            历史修订查看中: {state.historicalInspectionRef.id}@
            {state.historicalInspectionRef.revision}
          </span>
          <Badge variant="outline" className="h-4 px-1 text-[9px]">
            只读历史
          </Badge>
        </div>
      ) : null}

      {/* Non-intrusive ARIA status announcement (NEVER steals keyboard focus!) */}
      <div
        role="status"
        aria-live="polite"
        data-testid="collab-status-live"
        className="rounded-md bg-muted/35 px-2 py-1 text-[10px] text-muted-foreground"
      >
        {state.statusAnnouncement}
      </div>
    </section>
  )
}
