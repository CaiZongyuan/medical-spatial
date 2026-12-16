import * as React from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileCheck2Icon,
  GitBranchIcon,
  Link2Icon,
  RefreshCwIcon,
  RotateCcwIcon,
  XCircleIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type {
  ActiveReviewDiffState,
  ReviewDiffOverlayMode,
  ReviewValidationPillarStatus,
} from "@/lib/studio-comment-review-controller"
import { formatArtifactRef } from "@/lib/studio-core"

export interface ReviewDiffBannerProps {
  readonly activeDiff: ActiveReviewDiffState
  readonly busy: boolean
  readonly onChangeOverlayMode: (mode: ReviewDiffOverlayMode) => void
  readonly onJumpToSlice: (sliceIndex: number) => void
  readonly onReturnToPreviousView: () => void
  readonly onApprove: (reviewId: string) => void
  readonly onReject: (reviewId: string) => void
  readonly onRecompare: (reviewId: string) => void
  readonly onAdoptToDraft: (reviewId: string) => void
}

function pillarStatusText(status: ReviewValidationPillarStatus): string {
  if (status === "passed") return "通过 ✓"
  if (status === "failed") return "失败 ✕"
  return "缺失"
}

export const ReviewDiffBanner = React.memo(function ReviewDiffBanner({
  activeDiff,
  busy,
  onChangeOverlayMode,
  onJumpToSlice,
  onReturnToPreviousView,
  onApprove,
  onReject,
  onRecompare,
  onAdoptToDraft,
}: ReviewDiffBannerProps) {
  const { item, overlayMode, activeChangedSlice, savedReturnView } = activeDiff
  const { review, validationSummary, citationChain, changedSlices } = item
  const currentSlicePos =
    activeChangedSlice !== null ? changedSlices.indexOf(activeChangedSlice) : -1

  return (
    <section
      aria-label="候选差异审核栏"
      data-testid="review-diff-banner"
      data-review-id={review.reviewId}
      data-first-changed-slice={
        item.firstChangedSlice !== null ? String(item.firstChangedSlice) : ""
      }
      data-baseline-stale={item.isBaselineStale ? "true" : "false"}
      data-overlay-mode={overlayMode}
      className="flex flex-col gap-2 rounded-xl border-2 border-warm-clay/50 bg-card px-3 py-2 text-xs shadow-xs"
    >
      {/* Top Bar: Title + Overlay Mode + Return to Previous View */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="flex items-center gap-1 font-semibold text-warm-clay">
            <FileCheck2Icon className="size-4" aria-hidden="true" />
            候选差异核对 · {review.reviewId}
          </span>
          <Badge variant="outline" className="h-5 font-mono text-[10px]">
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
              首个变化层：第 {item.firstChangedSlice + 1} 层 (z={item.firstChangedSlice})
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Diff Overlay Mode Selector */}
          <div
            role="group"
            aria-label="差异图层模式"
            className="flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5"
          >
            {(
              [
                ["diff", "差异叠加"],
                ["candidate", "候选"],
                ["baseline", "暂看基线"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                data-testid={`review-diff-mode-${mode}`}
                onClick={() => onChangeOverlayMode(mode)}
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                  overlayMode === mode
                    ? "bg-warm-clay text-white"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onReturnToPreviousView}
            data-testid="review-diff-return-btn"
          >
            <RotateCcwIcon className="mr-1 size-3" aria-hidden="true" />
            {savedReturnView
              ? `返回原视图 (z=${savedReturnView.sliceIndex})`
              : "关闭差异视图"}
          </Button>
        </div>
      </div>

      {/* Authoritative Metadata Grid: Object, Baseline, Candidate, Voxel/Volume Delta */}
      <div className="grid grid-cols-1 gap-2 rounded-lg border border-border/80 bg-muted/30 p-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] text-muted-foreground">目标对象</span>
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
          <span className="text-[10px] text-muted-foreground">体素与体积变化</span>
          <strong
            data-testid="review-diff-delta"
            className="font-mono text-[11px] text-foreground"
          >
            +{review.summary.totalAddedVoxels} / -{review.summary.totalRemovedVoxels} 体素 (
            {review.summary.netVolumeDeltaMl >= 0 ? "+" : ""}
            {review.summary.netVolumeDeltaMl.toFixed(3)} mL)
          </strong>
        </div>

        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] text-muted-foreground">
            变化层定位 ({changedSlices.length} 层)
          </span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              disabled={changedSlices.length === 0 || currentSlicePos <= 0}
              onClick={() => {
                if (currentSlicePos > 0) {
                  onJumpToSlice(changedSlices[currentSlicePos - 1])
                }
              }}
              aria-label="上一变化层"
              data-testid="review-diff-prev-slice-btn"
            >
              <ChevronLeftIcon className="size-3" />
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
              size="icon-xs"
              variant="outline"
              disabled={
                changedSlices.length === 0 ||
                currentSlicePos >= changedSlices.length - 1
              }
              onClick={() => {
                const nextIdx =
                  currentSlicePos < 0 ? 0 : currentSlicePos + 1
                if (nextIdx < changedSlices.length) {
                  onJumpToSlice(changedSlices[nextIdx])
                }
              }}
              aria-label="下一变化层"
              data-testid="review-diff-next-slice-btn"
            >
              <ChevronRightIcon className="size-3" />
            </Button>
          </div>
        </div>
      </div>

      {/* 4-Pillar Verification Summary + Legend + Complete Citation Chain */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
        <div
          data-testid="review-diff-validation-summary"
          data-validation-passed={validationSummary.passed ? "true" : "false"}
          className="flex flex-wrap items-center gap-1.5 font-mono"
        >
          <span className="font-semibold text-foreground">4 支柱校验摘要:</span>
          <span className="rounded bg-muted px-1.5 py-0.5">
            改动范围 {pillarStatusText(validationSummary.pillars.changeScope)}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5">
            空间映射 {pillarStatusText(validationSummary.pillars.spatialMapping)}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5">
            掩膜完整 {pillarStatusText(validationSummary.pillars.integrity)}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5">
            边界核查 {pillarStatusText(validationSummary.pillars.boundaryCheck)}
          </span>
          {validationSummary.outOfRoiVoxelCount !== null ? (
            <span className="rounded bg-muted px-1.5 py-0.5">
              越界体素={validationSummary.outOfRoiVoxelCount}
            </span>
          ) : null}
          <span className="text-muted-foreground">
            (Core 规则检查 {validationSummary.passedCheckCount}/
            {validationSummary.totalCheckCount})
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className="inline-block size-2 rounded-xs bg-cyan-500" aria-hidden="true" />
            新增
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block size-2 rounded-xs bg-orange-500" aria-hidden="true" />
            移除
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block size-2 rounded-xs bg-yellow-500" aria-hidden="true" />
            保留
          </span>
        </div>
      </div>

      {/* Complete Citation Chain (AC4) */}
      <div
        data-testid="review-diff-citation-chain"
        data-comment-id={citationChain.commentId ?? ""}
        data-delivery-id={citationChain.deliveryId ?? ""}
        data-run-id={citationChain.runId ?? ""}
        data-candidate-ref={formatArtifactRef(review.candidate)}
        data-review-id={review.reviewId}
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/25 px-2 py-1 font-mono text-[10px]"
      >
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

        {/* Adjudication / Stale Recompare Actions */}
        {review.status === "pending" ? (
          item.isBaselineStale ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={busy}
                onClick={() => onRecompare(review.reviewId)}
                data-testid="review-diff-recompare-btn"
              >
                <RefreshCwIcon className="mr-1 size-3" aria-hidden="true" />
                重新比较
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => onAdoptToDraft(review.reviewId)}
                data-testid="review-diff-adopt-btn"
              >
                <GitBranchIcon className="mr-1 size-3" aria-hidden="true" />
                基于最新基线另开草稿
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => onApprove(review.reviewId)}
                data-testid="review-diff-approve-btn"
              >
                <CheckCircle2Icon className="mr-1 size-3" aria-hidden="true" />
                批准候选修订
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => onReject(review.reviewId)}
                data-testid="review-diff-reject-btn"
              >
                <XCircleIcon className="mr-1 size-3" aria-hidden="true" />
                拒绝修订
              </Button>
            </div>
          )
        ) : null}
      </div>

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
              。已禁止直接批准，请点击「重新比较」核对最新差异。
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
