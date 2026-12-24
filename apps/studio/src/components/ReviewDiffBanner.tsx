import * as React from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Columns2Icon,
  EyeIcon,
  FileCheck2Icon,
  GitBranchIcon,
  LayersIcon,
  Link2Icon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  XCircleIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type {
  ActiveReviewDiffState,
  ReviewActionDiagnostic,
  ReviewDiffOverlayMode,
  ReviewDiffViewLayout,
  ReviewValidationPillarStatus,
} from "@/lib/studio-comment-review-controller"
import { formatArtifactRef } from "@/lib/studio-core"

export interface ReviewDiffBannerProps {
  readonly activeDiff: ActiveReviewDiffState
  readonly busy: boolean
  readonly actionDiagnostic?: ReviewActionDiagnostic | null
  readonly feedbackMessage?: string | null
  readonly onChangeViewLayout: (layout: ReviewDiffViewLayout) => void
  readonly onChangeOverlayMode: (mode: ReviewDiffOverlayMode) => void
  readonly onToggleSpacePeek: (peeking: boolean) => void
  readonly onJumpToSlice: (sliceIndex: number) => void
  readonly onReturnToPreviousView: () => void
  readonly onApprove: (reviewId: string, reason?: string) => Promise<boolean> | void
  readonly onReject: (reviewId: string, reason: string) => Promise<boolean> | void
  readonly onRecompare: (reviewId: string) => void
  readonly onAdoptToDraft: (
    reviewId: string,
    options?: {
      readonly adoptedSegmentIds?: readonly string[]
      readonly note?: string
    },
  ) => void
  readonly onOpenConnection?: () => void
}

function pillarStatusText(status: ReviewValidationPillarStatus): string {
  if (status === "passed") return "通过 ✓"
  if (status === "failed") return "失败 ✕"
  return "缺失 !"
}

function pillarBadgeClass(status: ReviewValidationPillarStatus): string {
  if (status === "passed") {
    return "border border-emerald-500/40 bg-emerald-500/10 text-emerald-900 dark:text-emerald-200"
  }
  if (status === "failed") {
    return "border border-destructive/60 bg-destructive/15 font-semibold text-destructive"
  }
  return "border border-amber-500/60 bg-amber-500/15 font-semibold text-amber-900 dark:text-amber-200"
}

const PILLAR_LABEL_ZH: Readonly<Record<string, string>> = {
  changeScope: "改动范围",
  spatialMapping: "空间映射",
  integrity: "掩膜完整",
  boundaryCheck: "边界核查",
}

export const ReviewDiffBanner = React.memo(function ReviewDiffBanner({
  activeDiff,
  busy,
  actionDiagnostic = null,
  feedbackMessage = null,
  onChangeViewLayout,
  onChangeOverlayMode,
  onToggleSpacePeek,
  onJumpToSlice,
  onReturnToPreviousView,
  onApprove,
  onReject,
  onRecompare,
  onAdoptToDraft,
  onOpenConnection,
}: ReviewDiffBannerProps) {
  const {
    item,
    viewLayout,
    overlayMode,
    spacePeekingBaseline,
    activeChangedSlice,
    savedReturnView,
  } = activeDiff
  const { review, validationSummary, citationChain, changedSlices } = item
  const currentSlicePos =
    activeChangedSlice !== null ? changedSlices.indexOf(activeChangedSlice) : -1

  const [verdictReason, setVerdictReason] = React.useState("")
  const [selectedAdoptSegments, setSelectedAdoptSegments] = React.useState<string[]>([])
  const [lastReviewId, setLastReviewId] = React.useState(review.reviewId)
  const pointerPeekHeldRef = React.useRef(false)

  if (lastReviewId !== review.reviewId) {
    setLastReviewId(review.reviewId)
    setVerdictReason("")
    setSelectedAdoptSegments([])
  }

  const effectiveOverlayMode: ReviewDiffOverlayMode = spacePeekingBaseline
    ? "baseline"
    : overlayMode
  const isDiagnosticForThisReview =
    actionDiagnostic !== null && actionDiagnostic.reviewId === review.reviewId
  const hasValidationWarning =
    !validationSummary.passed ||
    validationSummary.missingPillars.length > 0 ||
    validationSummary.failedPillars.length > 0

  const toggleAdoptSegment = (segmentId: string) => {
    setSelectedAdoptSegments((prev) =>
      prev.includes(segmentId)
        ? prev.filter((id) => id !== segmentId)
        : [...prev, segmentId],
    )
  }

  const handleApproveClick = async () => {
    if (busy || item.isBaselineStale) return
    const ok = await onApprove(review.reviewId, verdictReason.trim() || undefined)
    if (ok === true) {
      setVerdictReason("")
    }
  }

  const handleRejectClick = async () => {
    if (busy) return
    const reason =
      verdictReason.trim() || "研究人员在差异审核工作台拒绝该候选修订"
    const ok = await onReject(review.reviewId, reason)
    if (ok === true) {
      setVerdictReason("")
    }
  }

  const handleAdoptClick = () => {
    if (busy) return
    const adoptedSegmentIds =
      selectedAdoptSegments.length > 0
        ? selectedAdoptSegments
        : item.targetSegments.map((s) => s.segmentId)
    onAdoptToDraft(review.reviewId, {
      adoptedSegmentIds: adoptedSegmentIds.length > 0 ? adoptedSegmentIds : undefined,
      note: verdictReason.trim() || undefined,
    })
  }

  return (
    <section
      aria-label="候选差异审核栏"
      tabIndex={-1}
      data-testid="review-diff-banner"
      data-review-id={review.reviewId}
      data-review-status={review.status}
      data-first-changed-slice={
        item.firstChangedSlice !== null ? String(item.firstChangedSlice) : ""
      }
      data-baseline-stale={item.isBaselineStale ? "true" : "false"}
      data-view-layout={viewLayout}
      data-overlay-mode={effectiveOverlayMode}
      data-space-peeking={spacePeekingBaseline ? "true" : "false"}
      className="flex flex-col gap-2 rounded-xl border-2 border-warm-clay/50 bg-card px-3 py-2.5 text-xs shadow-xs focus:outline-none"
    >
      {/* Top Bar: Title + Layout Switch (Overlay vs Side-by-Side) + Overlay Mode + Hold-Space Peek + Pause/Return */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="flex items-center gap-1 font-semibold text-warm-clay">
            <FileCheck2Icon className="size-4" aria-hidden="true" />
            候选差异核对 · {review.reviewId}
          </span>
          <Badge
            variant={
              review.status === "approved"
                ? "default"
                : review.status === "rejected"
                  ? "destructive"
                  : "outline"
            }
            data-testid="review-diff-status-badge"
            className="h-5 font-mono text-[10px]"
          >
            {review.status === "pending"
              ? "待人工裁决"
              : review.status === "approved"
                ? "已批准"
                : "已拒绝"}
          </Badge>
          {item.firstChangedSlice !== null ? (
            <Badge
              variant="secondary"
              data-testid="review-diff-first-slice-badge"
              className="h-5 font-mono text-[10px]"
            >
              首处变化：第 {item.firstChangedSlice + 1} 层 (z={item.firstChangedSlice})
            </Badge>
          ) : null}
          {spacePeekingBaseline ? (
            <Badge
              variant="outline"
              data-testid="review-diff-space-peek-badge"
              className="h-5 border-amber-500/70 bg-amber-500/20 font-mono text-[10px] text-amber-900 dark:text-amber-200"
            >
              正在暂看基线 (松开 Space 恢复差异)
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Primary View Layout Switch: Single-Slice Overlay (Default) vs Synced Side-by-Side */}
          <div
            role="group"
            aria-label="差异对比视图方式"
            data-testid="review-view-layout-group"
            className="flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5"
          >
            <button
              type="button"
              aria-pressed={viewLayout === "overlay"}
              data-testid="review-layout-overlay"
              onClick={() => onChangeViewLayout("overlay")}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                viewLayout === "overlay"
                  ? "bg-warm-clay text-white"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <LayersIcon className="size-3" aria-hidden="true" />
              单层叠加
            </button>
            <button
              type="button"
              aria-pressed={viewLayout === "side-by-side"}
              data-testid="review-layout-side-by-side"
              onClick={() => onChangeViewLayout("side-by-side")}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                viewLayout === "side-by-side"
                  ? "bg-warm-clay text-white"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Columns2Icon className="size-3" aria-hidden="true" />
              同步并排
            </button>
          </div>

          {/* Diff Overlay Sub-Mode Selector + Hold-Space Baseline Peek (Overlay layout) */}
          {viewLayout === "overlay" ? (
            <div
              role="group"
              aria-label="差异图层模式"
              className="flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5"
            >
              {(
                [
                  ["diff", "差异叠加"],
                  ["candidate", "仅候选"],
                  ["baseline", "基线"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={effectiveOverlayMode === mode}
                  data-testid={`review-diff-mode-${mode}`}
                  onClick={() => onChangeOverlayMode(mode)}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                    effectiveOverlayMode === mode
                      ? "bg-warm-clay text-white"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={spacePeekingBaseline}
                data-testid="review-peek-baseline-btn"
                title="按住空格键 (Space) 或按住此按钮暂看纯基线，松开即恢复差异叠加；键盘聚焦此按钮按 Enter/Space 可切换"
                onPointerDown={(e) => {
                  if (e.button !== 0) return
                  pointerPeekHeldRef.current = true
                  onToggleSpacePeek(true)
                }}
                onPointerUp={() => {
                  if (pointerPeekHeldRef.current) {
                    onToggleSpacePeek(false)
                  }
                }}
                onPointerCancel={() => {
                  if (pointerPeekHeldRef.current) {
                    pointerPeekHeldRef.current = false
                    onToggleSpacePeek(false)
                  }
                }}
                onPointerLeave={() => {
                  if (pointerPeekHeldRef.current) {
                    pointerPeekHeldRef.current = false
                    onToggleSpacePeek(false)
                  }
                }}
                onClick={(e) => {
                  if (pointerPeekHeldRef.current) {
                    pointerPeekHeldRef.current = false
                    return
                  }
                  if (e.detail === 0) {
                    onToggleSpacePeek(!spacePeekingBaseline)
                  }
                }}
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                  spacePeekingBaseline
                    ? "bg-amber-600 text-white"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <EyeIcon className="size-3" aria-hidden="true" />
                暂看基线 (Space)
              </button>
            </div>
          ) : (
            <span
              data-testid="review-sbs-sync-pill"
              className="rounded-md border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 font-mono text-[10px] text-sky-900 dark:text-sky-200"
            >
              左基线 / 右候选 · 切片、窗宽窗位、缩放与平移实时同步
            </span>
          )}

          {/* Pause & Return to Reading (preserves pending review in queue!) */}
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onReturnToPreviousView}
            data-testid="review-diff-return-btn"
            title="暂离审核并返回原阅片位置，待审核请求将继续保留在审核队列中"
          >
            <RotateCcwIcon className="mr-1 size-3" aria-hidden="true" />
            {savedReturnView
              ? `返回阅片 (z=${savedReturnView.sliceIndex})`
              : "返回阅片"}
          </Button>
        </div>
      </div>

      {/* Authoritative Whole-Set Metadata Grid & Step-by-Step Changed Slice Navigation */}
      <div className="grid grid-cols-1 gap-2 rounded-lg border border-border/80 bg-muted/30 p-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] text-muted-foreground">
            整体分割集合 ({review.summary.changedSegmentCount}/{review.summary.totalSegmentCount} 对象变化)
          </span>
          <strong
            data-testid="review-diff-target-objects"
            className="truncate font-mono text-[11px] text-foreground"
          >
            {item.targetSegments.length > 0
              ? item.targetSegments
                  .map((s) => `${s.label} (${s.segmentId})`)
                  .join(", ")
              : "无变化对象"}
          </strong>
        </div>

        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] text-muted-foreground">基线 → 候选修订</span>
          <div className="font-mono text-[11px] font-semibold">
            <span data-testid="review-diff-baseline-ref">
              {formatArtifactRef(review.comparisonBaseline)}
            </span>
            {" → "}
            <span data-testid="review-diff-candidate-ref" className="text-warm-clay">
              {formatArtifactRef(review.candidate)}
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] text-muted-foreground">整体体素与体积变化</span>
          <strong
            data-testid="review-diff-delta"
            className="font-mono text-[11px] text-foreground"
          >
            +{review.summary.totalAddedVoxels} / -{review.summary.totalRemovedVoxels} / 保留{" "}
            {item.totalRetainedVoxels} 体素 (
            {review.summary.netVolumeDeltaMl >= 0 ? "+" : ""}
            {review.summary.netVolumeDeltaMl.toFixed(3)} mL)
          </strong>
        </div>

        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] text-muted-foreground">
            逐处定位 ({currentSlicePos >= 0 ? `${currentSlicePos + 1}/` : ""}
            {changedSlices.length} 变化层)
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={changedSlices.length === 0 || currentSlicePos <= 0}
              onClick={() => {
                if (currentSlicePos > 0) {
                  onJumpToSlice(changedSlices[currentSlicePos - 1])
                }
              }}
              aria-label="上一处变化层"
              data-testid="review-diff-prev-slice-btn"
              className="h-5 px-1.5 text-[10px]"
            >
              <ChevronLeftIcon className="mr-0.5 size-3" aria-hidden="true" />
              上一处
            </Button>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={item.firstChangedSlice === null}
              onClick={() => {
                if (item.firstChangedSlice !== null) {
                  onJumpToSlice(item.firstChangedSlice)
                }
              }}
              data-testid="review-diff-first-slice-btn"
              className="h-5 px-1.5 font-mono text-[10px]"
            >
              首层 z={item.firstChangedSlice ?? "—"}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={
                changedSlices.length === 0 ||
                currentSlicePos >= changedSlices.length - 1
              }
              onClick={() => {
                const nextIdx = currentSlicePos < 0 ? 0 : currentSlicePos + 1
                if (nextIdx < changedSlices.length) {
                  onJumpToSlice(changedSlices[nextIdx])
                }
              }}
              aria-label="下一处变化层"
              data-testid="review-diff-next-slice-btn"
              className="h-5 px-1.5 text-[10px]"
            >
              下一处
              <ChevronRightIcon className="ml-0.5 size-3" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>

      {/* Changed-Slice Quick Chips */}
      {changedSlices.length > 0 ? (
        <div
          data-testid="review-diff-slice-chips"
          className="flex flex-wrap items-center gap-1 text-[10px]"
        >
          <span className="text-muted-foreground">变化层快跳:</span>
          {changedSlices.slice(0, 16).map((z) => {
            const isCurrent = activeChangedSlice === z
            return (
              <button
                key={z}
                type="button"
                aria-pressed={isCurrent}
                data-testid={`review-diff-slice-chip-${z}`}
                onClick={() => onJumpToSlice(z)}
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                  isCurrent
                    ? "border-warm-clay bg-warm-clay font-semibold text-white"
                    : "border-border bg-background text-foreground hover:bg-muted"
                }`}
              >
                z={z}
              </button>
            )
          })}
          {changedSlices.length > 16 ? (
            <span className="font-mono text-muted-foreground">
              … 共 {changedSlices.length} 层
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Per-Segment Breakdown Table (Full Segmentation Set + Selective Partial Adopt Checkboxes) */}
      {item.allSegments.length > 0 ? (
        <div
          data-testid="review-diff-segment-breakdown"
          className="flex flex-col gap-1 rounded-lg border border-border/80 bg-background/80 p-2 text-[10px]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              每对象体素与体积变化明细（共 {item.allSegments.length} 对象，{review.summary.changedSegmentCount} 变更）
            </span>
            <span className="text-muted-foreground">
              勾选对象用于「部分采纳新开稿」（不勾选则默认采纳全部变更对象）
            </span>
          </div>
          <div className="flex flex-col gap-1">
            {item.allSegments.map((seg) => {
              const checked = selectedAdoptSegments.includes(seg.segmentId)
              const sliceRangeLabel =
                seg.changedSlices.length === 0
                  ? "无变化"
                  : seg.changedSlices.length === 1
                    ? `z=${seg.changedSlices[0]}`
                    : `z=${seg.changedSlices[0]}..${seg.changedSlices[seg.changedSlices.length - 1]} (${seg.changedSlices.length}层)`
              return (
                <div
                  key={seg.segmentId}
                  data-testid={`review-diff-segment-row-${seg.segmentId}`}
                  data-unchanged={seg.unchanged ? "true" : "false"}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 bg-muted/25 px-2 py-1 font-mono"
                >
                  <label className="flex items-center gap-1.5">
                    {review.status === "pending" ? (
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        data-testid={`review-adopt-segment-${seg.segmentId}`}
                        aria-label={`选择部分采纳对象 ${seg.label}`}
                        onChange={() => toggleAdoptSegment(seg.segmentId)}
                        className="size-3 accent-warm-clay"
                      />
                    ) : null}
                    <span className="font-semibold text-foreground">
                      #{seg.segmentNumber} {seg.label} ({seg.segmentId})
                    </span>
                    <Badge
                      variant={seg.unchanged ? "outline" : "secondary"}
                      className="h-4 px-1 text-[9px]"
                    >
                      {seg.unchanged ? "未改动" : "已变更"}
                    </Badge>
                  </label>
                  <div className="flex flex-wrap items-center gap-2.5 text-[10px]">
                    <span className="text-cyan-700 dark:text-cyan-300">
                      +{seg.addedVoxels}
                    </span>
                    <span className="text-orange-700 dark:text-orange-300">
                      -{seg.removedVoxels}
                    </span>
                    <span className="text-amber-700 dark:text-amber-300">
                      保留 {seg.retainedVoxels}
                    </span>
                    <span className="text-muted-foreground">
                      {seg.volumeBeforeMl.toFixed(3)} → {seg.volumeAfterMl.toFixed(3)} mL (
                      {seg.volumeDeltaMl >= 0 ? "+" : ""}
                      {seg.volumeDeltaMl.toFixed(3)} mL)
                    </span>
                    {seg.changedSlices.length > 0 ? (
                      <button
                        type="button"
                        data-testid={`review-diff-segment-jump-${seg.segmentId}`}
                        onClick={() => onJumpToSlice(seg.changedSlices[0])}
                        className="rounded border border-border bg-background px-1.5 py-0.5 text-warm-clay hover:bg-muted"
                      >
                        {sliceRangeLabel}
                      </button>
                    ) : (
                      <span className="text-muted-foreground">{sliceRangeLabel}</span>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      {/* 4-Pillar Verification Completeness + Accessible Color & Line-Pattern Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
        <div
          data-testid="review-diff-validation-summary"
          data-validation-passed={validationSummary.passed ? "true" : "false"}
          data-missing-pillars={validationSummary.missingPillars.join(",")}
          data-failed-pillars={validationSummary.failedPillars.join(",")}
          className="flex flex-wrap items-center gap-1.5 font-mono"
        >
          <span className="font-semibold text-foreground">4 支柱校验:</span>
          <span
            data-testid="review-pillar-changeScope"
            data-pillar-status={validationSummary.pillars.changeScope}
            className={`rounded px-1.5 py-0.5 ${pillarBadgeClass(validationSummary.pillars.changeScope)}`}
          >
            改动范围 {pillarStatusText(validationSummary.pillars.changeScope)}
          </span>
          <span
            data-testid="review-pillar-spatialMapping"
            data-pillar-status={validationSummary.pillars.spatialMapping}
            className={`rounded px-1.5 py-0.5 ${pillarBadgeClass(validationSummary.pillars.spatialMapping)}`}
          >
            空间映射 {pillarStatusText(validationSummary.pillars.spatialMapping)}
          </span>
          <span
            data-testid="review-pillar-integrity"
            data-pillar-status={validationSummary.pillars.integrity}
            className={`rounded px-1.5 py-0.5 ${pillarBadgeClass(validationSummary.pillars.integrity)}`}
          >
            掩膜完整 {pillarStatusText(validationSummary.pillars.integrity)}
          </span>
          <span
            data-testid="review-pillar-boundaryCheck"
            data-pillar-status={validationSummary.pillars.boundaryCheck}
            className={`rounded px-1.5 py-0.5 ${pillarBadgeClass(validationSummary.pillars.boundaryCheck)}`}
          >
            边界核查 {pillarStatusText(validationSummary.pillars.boundaryCheck)}
          </span>
          {validationSummary.outOfRoiVoxelCount !== null ? (
            <span
              data-testid="review-pillar-out-of-roi"
              className="rounded border border-border bg-muted px-1.5 py-0.5"
            >
              越界体素={validationSummary.outOfRoiVoxelCount}
            </span>
          ) : null}
          <span className="text-muted-foreground">
            (Core 规则 {validationSummary.passedCheckCount}/
            {validationSummary.totalCheckCount})
          </span>
        </div>

        {/* Accessible Color + Line-Pattern + Text Legend (AC1) */}
        <div
          data-testid="review-diff-legend"
          aria-label="差异颜色与线型图例"
          className="flex flex-wrap items-center gap-2.5 rounded border border-border/70 bg-muted/30 px-2 py-0.5 text-[10px] text-foreground"
        >
          <span className="inline-flex items-center gap-1" data-testid="legend-added">
            <svg width="18" height="8" aria-hidden="true" className="shrink-0">
              <line
                x1="0"
                y1="4"
                x2="18"
                y2="4"
                stroke="#06b6d4"
                strokeWidth="2.5"
              />
            </svg>
            <span>青色新增（实线）</span>
          </span>
          <span className="inline-flex items-center gap-1" data-testid="legend-removed">
            <svg width="18" height="8" aria-hidden="true" className="shrink-0">
              <line
                x1="0"
                y1="4"
                x2="18"
                y2="4"
                stroke="#f97316"
                strokeWidth="2.5"
                strokeDasharray="5 2.5"
              />
            </svg>
            <span>橙色移除（虚线）</span>
          </span>
          <span className="inline-flex items-center gap-1" data-testid="legend-retained">
            <svg width="18" height="8" aria-hidden="true" className="shrink-0">
              <line
                x1="0"
                y1="4"
                x2="18"
                y2="4"
                stroke="#eab308"
                strokeWidth="2.5"
                strokeDasharray="2 2"
              />
            </svg>
            <span>黄色保留（点线）</span>
          </span>
        </div>
      </div>

      {/* Explicit Incomplete / Failed Validation Pillar Alert (AC2: Zero Missed Checks!) */}
      {hasValidationWarning ? (
        <div
          role="alert"
          data-testid="review-diff-incomplete-validation-warning"
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-destructive/60 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            校验项不完整或存在失败项：
            {validationSummary.missingPillars.length > 0
              ? ` 缺失支柱 [${validationSummary.missingPillars.map((p) => PILLAR_LABEL_ZH[p] ?? p).join("、")}]`
              : ""}
            {validationSummary.failedPillars.length > 0
              ? ` 失败支柱 [${validationSummary.failedPillars.map((p) => PILLAR_LABEL_ZH[p] ?? p).join("、")}]`
              : ""}
            。请逐项核对后再裁决，切勿遗漏校验项。
          </span>
        </div>
      ) : null}

      {/* Complete Citation Chain + Human Verdict Controls (Keyboard-Operable & Duplicate-Submit Locked) */}
      <div
        data-testid="review-diff-citation-chain"
        data-comment-id={citationChain.commentId ?? ""}
        data-delivery-id={citationChain.deliveryId ?? ""}
        data-run-id={citationChain.runId ?? ""}
        data-candidate-ref={formatArtifactRef(review.candidate)}
        data-review-id={review.reviewId}
        className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/25 px-2.5 py-2 font-mono text-[10px]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex flex-wrap items-center gap-1 text-muted-foreground">
            <Link2Icon className="size-3 text-warm-clay" aria-hidden="true" />
            <span>引用链:</span>
            {citationChain.commentId ? (
              <strong className="text-foreground">{citationChain.commentId}</strong>
            ) : (
              <span>无关联评论</span>
            )}
            {citationChain.deliveryId ? (
              <span>→ {citationChain.deliveryId}</span>
            ) : null}
            {citationChain.runId ? <span>→ {citationChain.runId}</span> : null}
            <span>→ {formatArtifactRef(review.candidate)}</span>
            <span>→ {review.reviewId}</span>
          </span>
          <span className="text-[10px] text-muted-foreground">
            快捷键：按住 Space 暂看基线 · Alt+←/→ 逐处定位 · S 切换并排
          </span>
        </div>

        {review.status === "pending" ? (
          <div className="flex flex-wrap items-center gap-1.5 font-sans">
            <span
              data-agent-hidden=""
              className="flex min-w-[210px] flex-1 items-center"
            >
              <Input
                type="text"
                value={verdictReason}
                onChange={(e) => setVerdictReason(e.target.value)}
                disabled={busy}
                aria-label="裁决备注或拒绝理由"
                placeholder="输入批准备注或拒绝理由（提交失败时自动保留）…"
                data-testid="review-verdict-reason-input"
                className="h-7 w-full bg-background text-xs"
              />
            </span>
            {item.isBaselineStale ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={busy}
                  onClick={() => onRecompare(review.reviewId)}
                  data-testid="review-diff-recompare-btn"
                >
                  <RefreshCwIcon
                    className={`mr-1 size-3 ${busy ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  重新比较
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={handleAdoptClick}
                  data-testid="review-diff-adopt-btn"
                >
                  <GitBranchIcon className="mr-1 size-3" aria-hidden="true" />
                  部分采纳新开稿
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleRejectClick()}
                  data-agent-hidden=""
                  data-testid="review-diff-reject-btn"
                >
                  <XCircleIcon className="mr-1 size-3" aria-hidden="true" />
                  拒绝修订
                </Button>
              </>
            ) : (
              <>
                <span
                  data-agent-hidden=""
                  className="inline-flex flex-wrap items-center gap-1.5"
                >
                  <Button
                    type="button"
                    size="xs"
                    disabled={busy}
                    onClick={() => void handleApproveClick()}
                    data-testid="review-diff-approve-btn"
                  >
                    <CheckCircle2Icon className="mr-1 size-3" aria-hidden="true" />
                    {busy ? "提交中…" : "批准候选修订"}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleRejectClick()}
                    data-testid="review-diff-reject-btn"
                  >
                    <XCircleIcon className="mr-1 size-3" aria-hidden="true" />
                    拒绝修订
                  </Button>
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busy}
                  onClick={handleAdoptClick}
                  data-testid="review-diff-adopt-btn"
                >
                  <GitBranchIcon className="mr-1 size-3" aria-hidden="true" />
                  部分采纳新开稿
                </Button>
              </>
            )}
          </div>
        ) : (
          <div
            data-testid="review-diff-resolved-summary"
            className="flex flex-wrap items-center justify-between gap-2 rounded bg-background/70 px-2 py-1 font-sans text-[11px]"
          >
            <span>
              裁决结果：
              <strong className="font-semibold">
                {review.status === "approved" ? "已批准" : "已拒绝"}
              </strong>
              {review.decidedBy ? ` · 审核者 ${review.decidedBy}` : ""}
              {review.decisionReason ? ` · 说明：${review.decisionReason}` : ""}
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
              当前认可头：
              {item.currentApprovedHead
                ? formatArtifactRef(item.currentApprovedHead)
                : "未认可 / null"}
            </span>
          </div>
        )}
      </div>

      {/* Live Verdict / Recompare Feedback */}
      {feedbackMessage ? (
        <div
          role="status"
          data-testid="review-diff-feedback"
          className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-900 dark:text-emerald-200"
        >
          {feedbackMessage}
        </div>
      ) : null}

      {/* Actionable 403 Permission Denied / 409 Stale Conflict Diagnostic + Recovery Actions */}
      {isDiagnosticForThisReview && actionDiagnostic ? (
        <div
          role="alert"
          data-testid="review-diff-action-diagnostic"
          data-diagnostic-kind={actionDiagnostic.kind}
          data-diagnostic-code={actionDiagnostic.code}
          data-diagnostic-reason={actionDiagnostic.reason ?? ""}
          className={`flex flex-col gap-1.5 rounded-md border px-2.5 py-2 text-[11px] ${
            actionDiagnostic.kind === "revision_conflict"
              ? "border-amber-500/70 bg-amber-500/15 text-amber-950 dark:text-amber-200"
              : "border-destructive/70 bg-destructive/15 text-destructive"
          }`}
        >
          <div className="flex items-start gap-1.5 font-semibold">
            <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>
              {actionDiagnostic.kind === "permission_denied"
                ? `权限不足 (${actionDiagnostic.code}${actionDiagnostic.reason ? ` · ${actionDiagnostic.reason}` : ""})`
                : actionDiagnostic.kind === "revision_conflict"
                  ? `旧基线冲突 (${actionDiagnostic.code})`
                  : `审核操作失败 (${actionDiagnostic.code})`}
              ：{actionDiagnostic.message}
            </span>
          </div>
          <p className="text-[11px] opacity-90">{actionDiagnostic.recoveryHint}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {actionDiagnostic.kind === "revision_conflict" ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={busy}
                  onClick={() => onRecompare(review.reviewId)}
                  data-testid="review-diagnostic-recompare-btn"
                >
                  <RefreshCwIcon className="mr-1 size-3" aria-hidden="true" />
                  重新比较最新基线
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={handleAdoptClick}
                  data-testid="review-diagnostic-adopt-btn"
                >
                  <GitBranchIcon className="mr-1 size-3" aria-hidden="true" />
                  部分采纳新开稿
                </Button>
              </>
            ) : null}
            {actionDiagnostic.kind === "permission_denied" && onOpenConnection ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={onOpenConnection}
                data-testid="review-diagnostic-switch-auth-btn"
              >
                切换审核者账号 / 连接设置
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onReturnToPreviousView}
              data-testid="review-diagnostic-return-btn"
            >
              返回阅片
            </Button>
          </div>
        </div>
      ) : null}

      {/* Stale Candidate Explicit Warning & Live Recompare Output */}
      {item.isBaselineStale && review.status === "pending" ? (
        <div
          data-testid="review-diff-stale-alert"
          className="flex flex-col gap-1 rounded-md border border-amber-500/60 bg-amber-500/15 px-2.5 py-1.5 text-[11px] text-amber-950 dark:text-amber-200"
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>
              过期候选警告：提交时认可基线为{" "}
              {review.baseApproved ? formatArtifactRef(review.baseApproved) : "null"}
              ，当前项目认可版本已推进至{" "}
              {item.currentApprovedHead
                ? formatArtifactRef(item.currentApprovedHead)
                : "新版本"}
              。已禁止直接批准，请点击「重新比较」核对最新差异或「部分采纳新开稿」。
            </span>
          </div>
          {item.liveRecompareDiff ? (
            <div
              data-testid="review-diff-live-recompare-result"
              className="font-mono text-[10px]"
            >
              最新重新比较结果 ({formatArtifactRef(item.liveRecompareDiff.from)} →{" "}
              {formatArtifactRef(item.liveRecompareDiff.to)}): +
              {item.liveRecompareDiff.totals.addedVoxels} / -
              {item.liveRecompareDiff.totals.removedVoxels} 体素 · 变化层 [
              {[
                ...new Set(
                  item.liveRecompareDiff.segments.flatMap((s) => s.changedSlices),
                ),
              ]
                .sort((a, b) => a - b)
                .join(", ")}
              ]
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
})
