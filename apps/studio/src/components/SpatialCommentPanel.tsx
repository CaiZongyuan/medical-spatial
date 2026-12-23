import * as React from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CrosshairIcon,
  EyeIcon,
  Link2Icon,
  MapPinIcon,
  MessageSquareIcon,
  PentagonIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SendIcon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareIcon,
  XCircleIcon,
} from "lucide-react"
import type {
  ArtifactRef,
  CommentDeliveryRecord,
  CommentGrantRecord,
  CommentIntent,
} from "@medical-spatial/contracts"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type {
  StagedSpatialAnchor,
  StudioCommentReviewState,
  StudioCommentThreadItem,
} from "@/lib/studio-comment-review-controller"
import { formatArtifactRef } from "@/lib/studio-core"
import type { StudioToolId } from "@/lib/studio-mpr-geometry"

export interface SpatialCommentPanelProps {
  readonly state: StudioCommentReviewState
  readonly activeTool: StudioToolId
  readonly stagedAnchor: StagedSpatialAnchor | null
  readonly activeRoiVertexCount: number
  readonly availableSegments: readonly {
    readonly segmentId: string
    readonly label: string
  }[]
  readonly selectedSegmentId: string | null
  readonly activeSegmentationRef: ArtifactRef | null
  readonly onSelectAnchorTool: (tool: "comment-point" | "comment-roi") => void
  readonly onQuickStageCrosshairRoi: () => void
  readonly onFinalizeRoi: () => void
  readonly onClearAnchor: () => void
  readonly onSubmitComment: (params: {
    readonly action: CommentIntent
    readonly message: string
    readonly segmentId: string | null
    readonly targetSessionId: string | null
  }) => Promise<boolean>
  readonly onRefresh: () => void
  readonly onSelectComment: (commentId: string | null) => void
  readonly onRelocateComment: (commentId: string) => void
  readonly onReturnFromRelocate: () => void
  readonly onRecoverDelivery: (
    commentId: string,
    delivery: CommentDeliveryRecord,
    grant: CommentGrantRecord | null,
    originalSessionId: string | null,
  ) => void
  readonly onReassignDelivery: (
    deliveryId: string,
    nextSessionId: string | null,
    expectedSessionId: string | null,
  ) => Promise<boolean>
  readonly onCancelDelivery: (deliveryId: string) => void
  readonly onReplyComment: (
    commentId: string,
    message: string,
    noChangeNeeded?: boolean,
  ) => Promise<boolean>
  readonly onResolveComment: (
    commentId: string,
    status: "open" | "resolved",
  ) => void
  readonly onOpenReviewDiff: (reviewId: string) => void
  /**
   * When true, the unified Right-Sidebar Agent is present in Studio, so we avoid
   * duplicating the old "询问 Agent" / raw `sess-agent-1` form and instead offer
   * direct handoff to the Right-Sidebar Agent (with live CT slice + anchor context).
   */
  readonly unifiedAgentMode?: boolean
  readonly onAskUnifiedAgent?: (params: {
    readonly message: string
    readonly anchorSummary: string
  }) => void
}

const ACTION_META: Readonly<
  Record<
    CommentIntent,
    {
      readonly title: string
      readonly badge: string
      readonly scopeSummary: string
      readonly submitLabel: string
    }
  >
> = {
  note: {
    title: "留下评论",
    badge: "note · 仅讨论",
    scopeSummary: "仅项目内保存空间讨论 · 零投递 · 零运行 · 零掩膜修改",
    submitLabel: "保存评论（零运行）",
  },
  ask: {
    title: "询问 Agent",
    badge: "ask · 只读",
    scopeSummary: "仅授权只读观察与回复 · 草稿与掩膜写入将被 Core 拒绝",
    submitLabel: "发送只读询问",
  },
  edit: {
    title: "请求修改",
    badge: "edit · 限定 ROI",
    scopeSummary:
      "固定影像、分割、对象与 ROI · 允许有界候选草稿与提审 · 批准权归人",
    submitLabel: "发送限定修改请求",
  },
}

function deliveryStatusLabel(status: CommentDeliveryRecord["deliveryStatus"]): string {
  switch (status) {
    case "pending":
      return "未送达 / 待认领"
    case "claimed":
      return "已认领处理中"
    case "replied":
      return "已回复"
    case "cancelled":
      return "已取消 / 已停止"
  }
}

function deliveryBadgeClass(status: CommentDeliveryRecord["deliveryStatus"]): string {
  switch (status) {
    case "pending":
      return "border-amber-500/60 bg-amber-500/15 text-amber-900 dark:text-amber-200"
    case "claimed":
      return "border-sky-500/50 bg-sky-500/15 text-sky-900 dark:text-sky-200"
    case "replied":
      return "border-emerald-500/50 bg-emerald-500/15 text-emerald-900 dark:text-emerald-200"
    case "cancelled":
      return "border-destructive/50 bg-destructive/15 text-destructive"
  }
}

function intentBadgeLabel(intent: CommentIntent): string {
  if (intent === "note") return "留言 · 零运行"
  if (intent === "ask") return "询问 · 只读"
  return "请求修改 · 限定 ROI"
}

function formatAnchorSummary(item: StudioCommentThreadItem): string {
  const { anchor } = item.comment
  if (anchor.kind === "point") {
    return `点锚点体素 [${anchor.voxelIjk.join(", ")}] · LPS (${anchor.pointLPS[0].toFixed(1)}, ${anchor.pointLPS[1].toFixed(1)}, ${anchor.pointLPS[2].toFixed(1)}) mm`
  }
  const sliceStr =
    anchor.sliceIndex !== undefined
      ? `第 ${anchor.sliceIndex + 1} 层 (z=${anchor.sliceIndex})`
      : `bbox z=[${anchor.bboxIjk[4]}..${anchor.bboxIjk[5]})`
  return `ROI 选区 ${anchor.plane ?? "axial"} ${sliceStr} · ${anchor.polygonLPS.length} 顶点 · ${anchor.areaMm2.toFixed(1)} mm²`
}

export const SpatialCommentPanel = React.memo(function SpatialCommentPanel({
  state,
  activeTool,
  stagedAnchor,
  activeRoiVertexCount,
  availableSegments,
  selectedSegmentId,
  activeSegmentationRef,
  onSelectAnchorTool,
  onQuickStageCrosshairRoi,
  onFinalizeRoi,
  onClearAnchor,
  onSubmitComment,
  onRefresh,
  onSelectComment,
  onRelocateComment,
  onReturnFromRelocate,
  onRecoverDelivery,
  onReassignDelivery,
  onCancelDelivery,
  onReplyComment,
  onResolveComment,
  onOpenReviewDiff,
  unifiedAgentMode = false,
  onAskUnifiedAgent,
}: SpatialCommentPanelProps) {
  const [selectedAction, setSelectedAction] = React.useState<CommentIntent>(() =>
    unifiedAgentMode ? "note" : "edit",
  )
  const [messageInput, setMessageInput] = React.useState("")
  const [targetSessionInput, setTargetSessionInput] = React.useState("")
  const [segmentOverride, setSegmentOverride] = React.useState<string | null>(null)
  const [intentFilter, setIntentFilter] = React.useState<"all" | CommentIntent>("all")
  const [reassignDrafts, setReassignDrafts] = React.useState<Record<string, string>>({})
  const [replyDrafts, setReplyDrafts] = React.useState<Record<string, string>>({})
  const [advancedEditOpen, setAdvancedEditOpen] = React.useState(false)

  const effectiveSegmentId =
    segmentOverride && availableSegments.some((s) => s.segmentId === segmentOverride)
      ? segmentOverride
      : selectedSegmentId ?? availableSegments[0]?.segmentId ?? null

  const filteredComments = React.useMemo(() => {
    if (intentFilter === "all") return state.comments
    return state.comments.filter((c) => c.comment.intent === intentFilter)
  }, [state.comments, intentFilter])

  const canSubmit =
    !state.submitting &&
    stagedAnchor !== null &&
    messageInput.trim().length > 0 &&
    (selectedAction !== "edit" ||
      (activeSegmentationRef !== null && effectiveSegmentId !== null))

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    const ok = await onSubmitComment({
      action: selectedAction,
      message: messageInput,
      segmentId: effectiveSegmentId,
      targetSessionId: targetSessionInput.trim() || null,
    })
    if (ok) {
      setMessageInput("")
    }
  }

  return (
    <section
      aria-label="空间评论与投递生命周期"
      data-testid="spatial-comment-panel"
      data-project-id={state.projectId}
      data-comment-count={String(state.comments.length)}
      data-unread-replies={String(state.unreadReplyCount)}
      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card/95 p-2.5 text-xs shadow-xs"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <MessageSquareIcon className="size-4 text-warm-clay" aria-hidden="true" />
            空间评论与协作 ({state.comments.length})
          </h2>
          {state.unreadReplyCount > 0 ? (
            <Badge
              variant="default"
              data-testid="comments-unread-badge"
              className="h-4 px-1.5 text-[10px]"
            >
              新回复 {state.unreadReplyCount}
            </Badge>
          ) : null}
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={state.loading}
          onClick={onRefresh}
          data-testid="comments-refresh-btn"
          className="h-6 px-1.5 text-[10px]"
        >
          <RefreshCwIcon
            className={`mr-0.5 size-3 ${state.loading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          刷新
        </Button>
      </div>

      {/* Relocated Anchor Verification Banner */}
      {state.relocatedAnchor ? (
        <div
          data-testid="relocated-anchor-banner"
          data-comment-id={state.relocatedAnchor.commentId}
          data-voxel-parity={
            state.relocatedAnchor.voxelParityVerified ? "true" : "false"
          }
          data-target-voxel={state.relocatedAnchor.targetVoxel.join(",")}
          className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-sky-500/50 bg-sky-500/10 px-2 py-1.5 text-[11px] text-sky-950 dark:text-sky-200"
        >
          <div className="flex flex-col gap-0.5">
            <span className="font-semibold">
              已定位锚点 {state.relocatedAnchor.commentId} ·{" "}
              {state.relocatedAnchor.targetPlane} z=
              {state.relocatedAnchor.targetSlice} · 体素 [
              {state.relocatedAnchor.targetVoxel.join(", ")}]
            </span>
            <span className="font-mono text-[10px]">
              LPS→IJK 校验：
              {state.relocatedAnchor.voxelParityVerified
                ? "体素一致 ✓"
                : "校验异常 ✕"}
            </span>
          </div>
          {state.relocatedAnchor.savedReturnView ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onReturnFromRelocate}
              data-testid="relocate-return-previous-btn"
              className="h-6 px-1.5 text-[10px]"
            >
              <RotateCcwIcon className="mr-0.5 size-3" aria-hidden="true" />
              返回原视图 (z={state.relocatedAnchor.savedReturnView.sliceIndex})
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Composer: Anchor Selection + 3 Explicit Actions */}
      <form
        onSubmit={(e) => void handleSubmit(e)}
        data-testid="spatial-comment-composer"
        className="flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/35 p-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span className="text-[11px] font-semibold text-foreground">
            1. 选定空间锚点
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant={activeTool === "comment-point" ? "default" : "outline"}
              onClick={() => onSelectAnchorTool("comment-point")}
              data-testid="comment-place-point-btn"
              className="h-6 px-1.5 text-[10px]"
            >
              <MapPinIcon className="mr-0.5 size-3" aria-hidden="true" />
              点锚点
            </Button>
            <Button
              type="button"
              size="xs"
              variant={activeTool === "comment-roi" ? "default" : "outline"}
              onClick={() => onSelectAnchorTool("comment-roi")}
              data-testid="comment-place-roi-btn"
              className="h-6 px-1.5 text-[10px]"
            >
              <PentagonIcon className="mr-0.5 size-3" aria-hidden="true" />
              圈选 ROI
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onQuickStageCrosshairRoi}
              data-testid="comment-quick-roi-btn"
              title="在当前切片以十字线为中心快速框选 4 顶点共面 ROI 多边形"
              className="h-6 px-1.5 text-[10px]"
            >
              <SquareIcon className="mr-0.5 size-3" aria-hidden="true" />
              当前层框选 ROI
            </Button>
          </div>
        </div>

        {/* Active in-progress ROI vertex indicator */}
        {activeTool === "comment-roi" && activeRoiVertexCount > 0 ? (
          <div
            className="flex items-center justify-between gap-1.5 rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-950 dark:text-amber-200"
            data-testid="comment-roi-progress-banner"
          >
            <span>已点击 {activeRoiVertexCount} 个 ROI 顶点（至少 3 点）</span>
            <Button
              type="button"
              size="xs"
              disabled={activeRoiVertexCount < 3}
              onClick={onFinalizeRoi}
              data-testid="comment-finish-roi-btn"
              className="h-5 px-1.5 text-[10px]"
            >
              完成选区
            </Button>
          </div>
        ) : null}

        {/* Staged Anchor Summary */}
        {stagedAnchor ? (
          <div
            data-testid="staged-comment-anchor"
            data-anchor-kind={stagedAnchor.kind}
            data-anchor-plane={stagedAnchor.plane}
            data-anchor-slice={String(stagedAnchor.sliceIndex)}
            className="flex items-start justify-between gap-1.5 rounded border border-warm-clay/50 bg-selected-clay/45 px-2 py-1 text-[10px]"
          >
            <div className="min-w-0 flex-1 font-mono">
              <div className="font-semibold text-warm-clay">
                {stagedAnchor.kind === "point"
                  ? `点锚点 · ${stagedAnchor.plane} 第 ${stagedAnchor.sliceIndex + 1} 层 (z=${stagedAnchor.sliceIndex}) · 体素 [${stagedAnchor.voxelIjk.join(", ")}]`
                  : `sliceROI 多边形 · ${stagedAnchor.plane} 第 ${stagedAnchor.sliceIndex + 1} 层 (z=${stagedAnchor.sliceIndex}) · ${stagedAnchor.polygonLPS.length} 顶点`}
              </div>
              <div className="truncate text-muted-foreground">
                ROI LPS: [{stagedAnchor.derivedRoiBoundsLPS.minLPS.map((n) => n.toFixed(1)).join(",")}] → [
                {stagedAnchor.derivedRoiBoundsLPS.maxLPS.map((n) => n.toFixed(1)).join(",")}] mm
              </div>
            </div>
            <button
              type="button"
              onClick={onClearAnchor}
              data-testid="comment-clear-anchor-btn"
              className="shrink-0 text-[10px] text-muted-foreground underline hover:text-foreground"
            >
              清除
            </button>
          </div>
        ) : (
          <p className="text-[10px] text-muted-foreground">
            请点击“点锚点”或“圈选 ROI”在影像上标注位置，或点击“当前层框选 ROI”。
          </p>
        )}

        {/* Action selection: streamlined in unifiedAgentMode, full 3-action matrix in standalone Core mode */}
        {unifiedAgentMode ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-semibold text-foreground">
                2. 批注或发给右侧 AI 助手
              </span>
              {selectedAction === "edit" ? (
                <Badge variant="outline" className="h-4 px-1.5 font-mono text-[9.5px]">
                  高级：限定 ROI 修订请求
                </Badge>
              ) : null}
            </div>

            {/* Comment Message */}
            <textarea
              rows={2}
              value={messageInput}
              onChange={(e) => setMessageInput(e.target.value)}
              placeholder={
                selectedAction === "edit"
                  ? "描述需要修正的边界问题（仅在选定 ROI 内生成候选）…"
                  : "输入空间批注，或输入问题一键发给右侧 AI 助手结合当前切片分析…"
              }
              aria-label="空间评论内容"
              data-testid="comment-message-input"
              className="w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />

            <div className="flex flex-wrap items-center justify-between gap-1.5">
              {onAskUnifiedAgent ? (
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={!stagedAnchor && messageInput.trim().length === 0}
                  data-testid="comment-send-to-unified-agent-btn"
                  onClick={() => {
                    const anchorSummary = stagedAnchor
                      ? stagedAnchor.kind === "point"
                        ? `点锚点 ${stagedAnchor.plane} 第 ${stagedAnchor.sliceIndex + 1} 层，体素 [${stagedAnchor.voxelIjk.join(", ")}]，LPS (${stagedAnchor.pointLPS.map((n) => n.toFixed(1)).join(", ")}) mm`
                        : `ROI 选区 ${stagedAnchor.plane} 第 ${stagedAnchor.sliceIndex + 1} 层（${stagedAnchor.polygonLPS.length} 顶点），LPS 范围 [${stagedAnchor.derivedRoiBoundsLPS.minLPS.map((n) => n.toFixed(1)).join(",")}]→[${stagedAnchor.derivedRoiBoundsLPS.maxLPS.map((n) => n.toFixed(1)).join(",")}] mm`
                      : "当前切片视口"
                    onAskUnifiedAgent({
                      message:
                        messageInput.trim() ||
                        "请结合附带的实时 CT 切片，重点分析我标注的空间区域影像表现与边界特征。",
                      anchorSummary,
                    })
                    setMessageInput("")
                  }}
                >
                  <SparklesIcon className="mr-1 size-3" aria-hidden="true" />
                  发给右侧 AI 助手分析
                </Button>
              ) : null}
              <Button
                type="submit"
                size="xs"
                variant="outline"
                disabled={!canSubmit}
                data-testid="comment-submit-btn"
              >
                <SendIcon className="mr-1 size-3" aria-hidden="true" />
                {state.submitting
                  ? "提交中…"
                  : selectedAction === "edit"
                    ? "提交限定修改请求"
                    : "保存空间批注"}
              </Button>
            </div>

            {/* Optional Advanced Core ROI Edit Request (hidden by default so everyday review stays crisp!) */}
            {availableSegments.length > 0 ? (
              <details
                open={advancedEditOpen}
                onToggle={(e) => {
                  const isOpen = (e.currentTarget as HTMLDetailsElement).open
                  setAdvancedEditOpen(isOpen)
                  if (!isOpen && selectedAction === "edit") {
                    setSelectedAction("note")
                  }
                }}
                className="rounded-md border border-border/70 bg-background/70 px-2 py-1"
              >
                <summary className="cursor-pointer select-none text-[10.5px] font-medium text-muted-foreground hover:text-foreground">
                  高级：创建限定 ROI 修订请求 / 指定外部 Core 会话
                </summary>
                <div className="mt-2 flex flex-col gap-1.5">
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant={selectedAction === "note" ? "secondary" : "outline"}
                      onClick={() => setSelectedAction("note")}
                      data-testid="comment-action-note"
                      className="h-6 px-2 text-[10px]"
                    >
                      仅批注 (note)
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={selectedAction === "edit" ? "default" : "outline"}
                      onClick={() => setSelectedAction("edit")}
                      data-testid="comment-action-edit"
                      className="h-6 px-2 text-[10px]"
                    >
                      限定 ROI 修订 (edit)
                    </Button>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
                      <span>目标分割对象</span>
                      <select
                        value={effectiveSegmentId ?? ""}
                        onChange={(e) => setSegmentOverride(e.target.value || null)}
                        data-testid="comment-segment-select"
                        className="h-7 rounded-md border border-input bg-background px-1.5 font-mono text-[11px] text-foreground"
                      >
                        {availableSegments.map((seg) => (
                          <option key={seg.segmentId} value={seg.segmentId}>
                            {seg.label} ({seg.segmentId})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
                      <span>外部会话 ID（可选）</span>
                      <Input
                        value={targetSessionInput}
                        onChange={(e) => setTargetSessionInput(e.target.value)}
                        placeholder="留空则待认领"
                        data-testid="comment-target-session-input"
                        className="h-7 font-mono text-[11px]"
                      />
                    </label>
                  </div>
                </div>
              </details>
            ) : null}
          </div>
        ) : (
          <>
        {/* 3 Distinct Explicit Actions with Scope Labels (AC1) */}
        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-semibold text-foreground">
            2. 选择动作与权限范围
          </span>
          <div
            role="radiogroup"
            aria-label="空间评论动作类型"
            className="grid grid-cols-3 gap-1"
          >
            {(["note", "ask", "edit"] as const).map((action) => {
              const meta = ACTION_META[action]
              const isSelected = selectedAction === action
              return (
                <button
                  key={action}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  data-testid={`comment-action-${action}`}
                  data-selected={isSelected ? "true" : "false"}
                  onClick={() => setSelectedAction(action)}
                  className={`flex flex-col items-start gap-0.5 rounded-md border px-1.5 py-1 text-left transition-colors ${
                    isSelected
                      ? "border-warm-clay bg-selected-clay text-foreground shadow-xs"
                      : "border-border bg-background text-muted-foreground hover:bg-muted"
                  }`}
                >
                  <span className="text-[11px] font-semibold text-foreground">
                    {meta.title}
                  </span>
                  <span className="font-mono text-[9px] leading-tight">
                    {meta.badge}
                  </span>
                </button>
              )
            })}
          </div>
          <div
            data-testid="comment-action-scope-label"
            data-action={selectedAction}
            className={`rounded border px-2 py-1 text-[10px] font-medium ${
              selectedAction === "note"
                ? "border-border bg-background text-muted-foreground"
                : selectedAction === "ask"
                  ? "border-sky-500/40 bg-sky-500/10 text-sky-950 dark:text-sky-200"
                  : "border-warm-clay/50 bg-selected-clay/50 text-warm-clay"
            }`}
          >
            生效范围：{ACTION_META[selectedAction].scopeSummary}
          </div>
        </div>

        {/* Target Object & Optional Recipient Session */}
        <div className="grid grid-cols-2 gap-1.5">
          <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
            <span>目标对象 (segmentId)</span>
            <select
              value={effectiveSegmentId ?? ""}
              onChange={(e) => setSegmentOverride(e.target.value || null)}
              data-testid="comment-segment-select"
              className="h-7 rounded-md border border-input bg-background px-1.5 font-mono text-[11px] text-foreground"
            >
              {availableSegments.length === 0 ? (
                <option value="">无可用分割对象</option>
              ) : (
                availableSegments.map((seg) => (
                  <option key={seg.segmentId} value={seg.segmentId}>
                    {seg.label} ({seg.segmentId})
                  </option>
                ))
              )}
            </select>
          </label>

          {selectedAction !== "note" ? (
            <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
              <span>接收会话（留空则待认领）</span>
              <Input
                value={targetSessionInput}
                onChange={(e) => setTargetSessionInput(e.target.value)}
                placeholder="如 sess-agent-1"
                data-testid="comment-target-session-input"
                className="h-7 font-mono text-[11px]"
              />
            </label>
          ) : (
            <div className="flex flex-col justify-end text-[10px] text-muted-foreground">
              <span>固定分割: {activeSegmentationRef ? formatArtifactRef(activeSegmentationRef) : "无"}</span>
            </div>
          )}
        </div>

        {/* Comment Message */}
        <textarea
          rows={2}
          value={messageInput}
          onChange={(e) => setMessageInput(e.target.value)}
          placeholder={
            selectedAction === "note"
              ? "输入空间讨论备注（不触发 Agent 运行）…"
              : selectedAction === "ask"
                ? "向 Agent 提问该区域影像表现（只读观察）…"
                : "描述需要修正的边界问题（仅在选定 ROI 内生成候选）…"
          }
          aria-label="空间评论内容"
          data-testid="comment-message-input"
          className="w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />

        <div className="flex items-center justify-between gap-2">
          <span className="truncate font-mono text-[10px] text-muted-foreground">
            {activeSegmentationRef
              ? `基线 ${formatArtifactRef(activeSegmentationRef)}`
              : "仅 CT 影像"}
          </span>
          <Button
            type="submit"
            size="xs"
            disabled={!canSubmit}
            data-testid="comment-submit-btn"
          >
            <SendIcon className="mr-1 size-3" aria-hidden="true" />
            {state.submitting
              ? "提交中…"
              : ACTION_META[selectedAction].submitLabel}
          </Button>
        </div>
          </>
        )}
      </form>

      {/* Error & Feedback */}
      {state.error ? (
        <div
          role="alert"
          data-testid="comment-panel-error"
          className="flex items-start gap-1.5 rounded-md border border-destructive/50 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive"
        >
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {state.error.code}: {state.error.message}
          </span>
        </div>
      ) : null}

      {state.feedbackMessage ? (
        <div
          role="status"
          data-testid="comment-panel-feedback"
          className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[10px] text-emerald-950 dark:text-emerald-200"
        >
          {state.feedbackMessage}
        </div>
      ) : null}

      {/* Filter Pills */}
      <div className="flex flex-wrap items-center gap-1">
        {(
          [
            ["all", `全部 (${state.comments.length})`],
            ["note", "留言"],
            ["ask", "询问"],
            ["edit", "修改请求"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            data-testid={`comment-filter-${key}`}
            onClick={() => setIntentFilter(key)}
            className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
              intentFilter === key
                ? "bg-selected-clay text-warm-clay"
                : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Spatial Comments List */}
      <div
        data-testid="spatial-comments-list"
        data-project-id={state.projectId}
        className="flex max-h-[340px] flex-col gap-2 overflow-y-auto"
      >
        {filteredComments.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-2 py-3 text-center text-[11px] text-muted-foreground">
            当前项目暂无符合条件的空间评论。
          </p>
        ) : (
          filteredComments.map((item) => {
            const { comment, deliveries, grants, replies, linkedRuns, citationChain } =
              item
            const isSelected = state.activeCommentId === comment.commentId
            const latestDelivery = deliveries[0] ?? null
            const latestGrant = grants[grants.length - 1] ?? null
            const latestRun = linkedRuns[0] ?? null
            const originalSessionId =
              latestDelivery?.previousSessionIds[0] ??
              latestDelivery?.targetSessionId ??
              null
            const reassignVal =
              reassignDrafts[latestDelivery?.deliveryId ?? ""] ?? ""
            const replyVal = replyDrafts[comment.commentId] ?? ""

            return (
              <div
                key={comment.commentId}
                data-testid={`comment-card-${comment.commentId}`}
                data-comment-id={comment.commentId}
                data-project-id={comment.projectId}
                data-intent={comment.intent}
                data-status={comment.status}
                className={`flex flex-col gap-1.5 rounded-lg border p-2 text-[11px] transition-colors ${
                  isSelected
                    ? "border-warm-clay bg-selected-clay/25"
                    : "border-border bg-background"
                }`}
              >
                {/* Card Top Row */}
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge
                      variant={comment.intent === "edit" ? "default" : "secondary"}
                      className="h-4 px-1 text-[9px]"
                    >
                      {intentBadgeLabel(comment.intent)}
                    </Badge>
                    <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
                      {comment.status === "resolved" ? "已解决" : "开放中"}
                    </Badge>
                    {item.unreadReplyCount > 0 ? (
                      <Badge
                        variant="default"
                        className="h-4 bg-warm-clay px-1 text-[9px] text-white"
                      >
                        +{item.unreadReplyCount} 回复
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={state.busyActionKey !== null}
                      onClick={() => onRelocateComment(comment.commentId)}
                      data-testid={`comment-relocate-btn-${comment.commentId}`}
                      className="h-5 px-1.5 text-[10px]"
                    >
                      <CrosshairIcon className="mr-0.5 size-3" aria-hidden="true" />
                      定位锚点
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={state.busyActionKey !== null}
                      onClick={() =>
                        onResolveComment(
                          comment.commentId,
                          comment.status === "resolved" ? "open" : "resolved",
                        )
                      }
                      data-testid={`comment-resolve-btn-${comment.commentId}`}
                      className="h-5 px-1 text-[10px]"
                    >
                      {comment.status === "resolved" ? "重开" : "解决"}
                    </Button>
                  </div>
                </div>

                {/* Message & Anchor Metadata */}
                <button
                  type="button"
                  onClick={() =>
                    onSelectComment(isSelected ? null : comment.commentId)
                  }
                  className="text-left"
                >
                  <p className="font-medium text-foreground">{comment.message}</p>
                  <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                    {formatAnchorSummary(item)}
                  </p>
                  <p className="font-mono text-[10px] text-muted-foreground">
                    对象: {comment.segmentId ?? "未指定"} · 目标修订:{" "}
                    {comment.target ? formatArtifactRef(comment.target) : "仅 CT"} · 作者:{" "}
                    {comment.authorId}
                  </p>
                </button>

                {/* Zero Side-Effect Proof for plain Note */}
                {comment.intent === "note" ? (
                  <div
                    data-testid={`comment-note-zero-effects-${comment.commentId}`}
                    className="rounded border border-border/70 bg-muted/40 px-1.5 py-1 font-mono text-[10px] text-muted-foreground"
                  >
                    零投递 ({item.sideEffects.dispatchCount}) · 零运行 (0) · 零掩膜修改 (
                    {item.sideEffects.maskWriteCount})
                  </div>
                ) : null}

                {/* Delivery Lifecycle & Controls (AC1) */}
                {latestDelivery ? (
                  <div
                    data-testid={`comment-delivery-${latestDelivery.deliveryId}`}
                    data-delivery-id={latestDelivery.deliveryId}
                    data-delivery-status={latestDelivery.deliveryStatus}
                    data-target-session={latestDelivery.targetSessionId ?? ""}
                    className="flex flex-col gap-1.5 rounded-md border border-border/80 bg-muted/40 p-1.5 text-[10px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span
                        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-semibold ${deliveryBadgeClass(latestDelivery.deliveryStatus)}`}
                      >
                        {deliveryStatusLabel(latestDelivery.deliveryStatus)}
                      </span>
                      <span className="font-mono text-muted-foreground">
                        目标会话: {latestDelivery.targetSessionId ?? "未指定（待认领）"}
                      </span>
                    </div>

                    {latestDelivery.claimedBySessionId ? (
                      <div className="font-mono text-muted-foreground">
                        已认领会话: {latestDelivery.claimedBySessionId} (
                        {latestDelivery.claimedByActorId ?? "agent"}) · 回执{" "}
                        {latestDelivery.claimOperationId ?? "—"}
                      </div>
                    ) : null}

                    {latestDelivery.previousSessionIds.length > 0 ? (
                      <div
                        data-testid={`delivery-previous-sessions-${latestDelivery.deliveryId}`}
                        className="font-mono text-amber-800 dark:text-amber-300"
                      >
                        历史已改派会话（禁止认领）:{" "}
                        {latestDelivery.previousSessionIds.join(", ")}
                      </div>
                    ) : null}

                    {latestDelivery.cancelReason ? (
                      <div className="text-destructive">
                        取消原因: {latestDelivery.cancelReason}
                      </div>
                    ) : null}

                    {latestRun ? (
                      <div
                        data-testid={`comment-linked-run-${latestRun.runId}`}
                        data-run-status={latestRun.status}
                        className="flex flex-wrap items-center justify-between gap-1 rounded border border-border/60 bg-background px-1.5 py-0.5 font-mono"
                      >
                        <span>
                          研究运行 {latestRun.runId} · 状态:{" "}
                          <strong>
                            {latestRun.status === "cancelled"
                              ? "已停止"
                              : latestRun.status}
                          </strong>
                        </span>
                        {latestRun.terminalReason ? (
                          <span className="text-muted-foreground">
                            原因: {latestRun.terminalReason}
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Delivery Lifecycle Actions: Recover Original Session, Reassign, Cancel */}
                    {latestDelivery.deliveryStatus === "pending" ||
                    latestDelivery.deliveryStatus === "cancelled" ? (
                      <div className="flex flex-col gap-1 pt-0.5">
                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={state.busyActionKey !== null}
                            onClick={() =>
                              onRecoverDelivery(
                                comment.commentId,
                                latestDelivery,
                                latestGrant,
                                originalSessionId,
                              )
                            }
                            data-testid={`delivery-recover-btn-${latestDelivery.deliveryId}`}
                            className="h-5 px-1.5 text-[10px]"
                          >
                            <RotateCcwIcon className="mr-0.5 size-3" aria-hidden="true" />
                            {latestDelivery.deliveryStatus === "cancelled"
                              ? "重试原会话"
                              : "恢复原会话"}
                          </Button>
                          {latestDelivery.deliveryStatus === "pending" ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={state.busyActionKey !== null}
                              onClick={() =>
                                onCancelDelivery(latestDelivery.deliveryId)
                              }
                              data-testid={`delivery-cancel-btn-${latestDelivery.deliveryId}`}
                              className="h-5 px-1.5 text-[10px] text-destructive"
                            >
                              <XCircleIcon className="mr-0.5 size-3" aria-hidden="true" />
                              取消投递
                            </Button>
                          ) : null}
                        </div>

                        {latestDelivery.deliveryStatus === "pending" ? (
                          <div className="flex items-center gap-1">
                            <Input
                              value={reassignVal}
                              onChange={(e) =>
                                setReassignDrafts((prev) => ({
                                  ...prev,
                                  [latestDelivery.deliveryId]: e.target.value,
                                }))
                              }
                              placeholder="改派目标会话 ID（如 sess-agent-2）"
                              aria-label="改派目标会话 ID"
                              data-testid={`delivery-reassign-input-${latestDelivery.deliveryId}`}
                              className="h-6 font-mono text-[10px]"
                            />
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={
                                state.busyActionKey !== null ||
                                reassignVal.trim().length === 0
                              }
                              onClick={() => {
                                void onReassignDelivery(
                                  latestDelivery.deliveryId,
                                  reassignVal.trim(),
                                  latestDelivery.targetSessionId,
                                ).then((ok) => {
                                  if (ok) {
                                    setReassignDrafts((prev) => ({
                                      ...prev,
                                      [latestDelivery.deliveryId]: "",
                                    }))
                                  }
                                })
                              }}
                              data-testid={`delivery-reassign-btn-${latestDelivery.deliveryId}`}
                              className="h-6 shrink-0 px-1.5 text-[10px]"
                            >
                              改派会话
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Complete End-to-End Citation Chain (AC4) */}
                {(citationChain.deliveryId ||
                  citationChain.runId ||
                  citationChain.reviewId) ? (
                  <div
                    data-testid={`comment-citation-chain-${comment.commentId}`}
                    data-comment-id={citationChain.commentId ?? ""}
                    data-delivery-id={citationChain.deliveryId ?? ""}
                    data-run-id={citationChain.runId ?? ""}
                    data-candidate-ref={
                      citationChain.candidateRef
                        ? formatArtifactRef(citationChain.candidateRef)
                        : ""
                    }
                    data-review-id={citationChain.reviewId ?? ""}
                    className="flex flex-wrap items-center gap-1 rounded border border-border/70 bg-muted/25 px-1.5 py-1 font-mono text-[9px] text-muted-foreground"
                  >
                    <Link2Icon className="size-3 shrink-0 text-warm-clay" aria-hidden="true" />
                    <span>{citationChain.commentId}</span>
                    {citationChain.deliveryId ? (
                      <span>→ {citationChain.deliveryId}</span>
                    ) : null}
                    {citationChain.runId ? (
                      <span>→ {citationChain.runId}</span>
                    ) : null}
                    {citationChain.candidateRef ? (
                      <span>→ {formatArtifactRef(citationChain.candidateRef)}</span>
                    ) : null}
                    {citationChain.reviewId ? (
                      <span>→ {citationChain.reviewId}</span>
                    ) : null}
                  </div>
                ) : null}

                {/* Threaded Replies (AC1 & AC2: Non-Hijacking, View Diff on Candidate, No Fake Review on No-Change) */}
                {replies.length > 0 ? (
                  <div
                    data-testid={`comment-replies-${comment.commentId}`}
                    className="flex flex-col gap-1 border-l-2 border-warm-clay/40 pl-2"
                  >
                    {replies.map((reply) => {
                      const hasCandidateOrReview = Boolean(
                        reply.reviewId || reply.candidate,
                      )
                      return (
                        <div
                          key={reply.replyId}
                          data-testid={`comment-reply-${reply.replyId}`}
                          data-no-change={
                            reply.noChangeNeeded || !hasCandidateOrReview
                              ? "true"
                              : "false"
                          }
                          data-review-id={reply.reviewId ?? ""}
                          className="flex flex-col gap-1 rounded border border-border/70 bg-muted/30 p-1.5 text-[10px]"
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-mono font-semibold text-foreground">
                              {reply.authorId}
                            </span>
                            {reply.noChangeNeeded || !hasCandidateOrReview ? (
                              <Badge
                                variant="outline"
                                data-testid={`comment-reply-no-change-${reply.replyId}`}
                                className="h-4 px-1 text-[9px]"
                              >
                                无变化回复 · 不创建待审项
                              </Badge>
                            ) : (
                              <Badge
                                variant="default"
                                className="h-4 bg-warm-clay px-1 text-[9px] text-white"
                              >
                                含候选修订
                              </Badge>
                            )}
                          </div>
                          <p className="text-foreground">{reply.message}</p>
                          {reply.observationIds.length > 0 ? (
                            <span className="font-mono text-[9px] text-muted-foreground">
                              观察证据: {reply.observationIds.join(", ")}
                            </span>
                          ) : null}
                          {reply.candidate || reply.reviewId ? (
                            <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5">
                              <span className="font-mono text-[9px] text-muted-foreground">
                                {reply.candidate
                                  ? `候选 ${formatArtifactRef(reply.candidate)}`
                                  : ""}
                                {reply.reviewId ? ` · 审核 ${reply.reviewId}` : ""}
                              </span>
                              {reply.reviewId ? (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="default"
                                  disabled={state.busyActionKey !== null}
                                  onClick={() => onOpenReviewDiff(reply.reviewId!)}
                                  data-testid={`comment-reply-view-diff-${reply.replyId}`}
                                  className="h-5 px-2 text-[10px]"
                                >
                                  <EyeIcon className="mr-1 size-3" aria-hidden="true" />
                                  查看差异
                                </Button>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                {/* Quick Threaded Reply Input */}
                <div className="flex items-center gap-1 pt-0.5">
                  <Input
                    value={replyVal}
                    onChange={(e) =>
                      setReplyDrafts((prev) => ({
                        ...prev,
                        [comment.commentId]: e.target.value,
                      }))
                    }
                    placeholder="添加线程回复…"
                    aria-label={`回复评论 ${comment.commentId}`}
                    data-testid={`comment-reply-input-${comment.commentId}`}
                    className="h-6 text-[10px]"
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={
                      state.busyActionKey !== null ||
                      replyVal.trim().length === 0
                    }
                    onClick={() => {
                      void onReplyComment(comment.commentId, replyVal).then((ok) => {
                        if (ok) {
                          setReplyDrafts((prev) => ({
                            ...prev,
                            [comment.commentId]: "",
                          }))
                        }
                      })
                    }}
                    data-testid={`comment-reply-submit-${comment.commentId}`}
                    className="h-6 shrink-0 px-1.5 text-[10px]"
                  >
                    回复
                  </Button>
                </div>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
})

export { CheckCircle2Icon, ShieldAlertIcon, SparklesIcon }
