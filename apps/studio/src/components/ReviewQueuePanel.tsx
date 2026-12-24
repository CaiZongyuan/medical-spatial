import * as React from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  EyeIcon,
  FileCheck2Icon,
  Link2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
  XCircleIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type {
  ReviewValidationPillarStatus,
  StudioCommentReviewState,
  StudioReviewQueueItem,
} from "@/lib/studio-comment-review-controller"
import { formatArtifactRef } from "@/lib/studio-core"

export interface ReviewQueuePanelProps {
  readonly state: StudioCommentReviewState
  readonly onRefresh: () => void
  readonly onOpenReviewDiff: (reviewId: string) => void
  readonly onApproveReview: (reviewId: string) => void
  readonly onRejectReview: (reviewId: string) => void
  readonly onRecompareReview: (reviewId: string) => void
}

function pillarChipLabel(
  label: string,
  status: ReviewValidationPillarStatus,
): string {
  if (status === "passed") return `${label} ✓`
  if (status === "failed") return `${label} ✕`
  return `${label} ·`
}

function reviewStatusLabel(status: StudioReviewQueueItem["review"]["status"]): string {
  if (status === "pending") return "待审核"
  if (status === "approved") return "已批准"
  return "已拒绝"
}

export const ReviewQueuePanel = React.memo(function ReviewQueuePanel({
  state,
  onRefresh,
  onOpenReviewDiff,
  onApproveReview,
  onRejectReview,
  onRecompareReview,
}: ReviewQueuePanelProps) {
  const [filter, setFilter] = React.useState<"pending" | "all" | "approved" | "rejected">(
    "pending",
  )

  const filteredReviews = React.useMemo(() => {
    if (filter === "all") return state.reviews
    return state.reviews.filter((r) => r.review.status === filter)
  }, [state.reviews, filter])

  return (
    <section
      aria-label="项目审核队列"
      data-testid="review-queue-panel"
      data-project-id={state.projectId}
      data-pending-count={String(state.pendingReviewCount)}
      data-total-count={String(state.reviews.length)}
      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card/95 p-2.5 text-xs shadow-xs"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <FileCheck2Icon className="size-4 text-warm-clay" aria-hidden="true" />
            审核队列
          </h2>
          <Badge
            variant={state.pendingReviewCount > 0 ? "default" : "secondary"}
            data-testid="review-queue-pending-badge"
            className="h-4 px-1.5 font-mono text-[10px]"
          >
            待审 {state.pendingReviewCount}
          </Badge>
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={state.loading}
          onClick={onRefresh}
          data-testid="review-queue-refresh-btn"
          className="h-6 px-1.5 text-[10px]"
        >
          <RefreshCwIcon
            className={`mr-0.5 size-3 ${state.loading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          刷新队列
        </Button>
      </div>

      {/* Filter Tabs */}
      <div className="flex flex-wrap items-center gap-1">
        {(
          [
            ["pending", `待审核 (${state.pendingReviewCount})`],
            ["all", `全部 (${state.reviews.length})`],
            ["approved", "已批准"],
            ["rejected", "已拒绝"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            data-testid={`review-queue-filter-${key}`}
            onClick={() => setFilter(key)}
            className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
              filter === key
                ? "bg-selected-clay text-warm-clay"
                : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Queue List */}
      <div
        data-testid="review-queue-list"
        data-project-id={state.projectId}
        className="flex max-h-[300px] flex-col gap-2 overflow-y-auto"
      >
        {filteredReviews.length === 0 ? (
          <p
            data-testid="review-queue-empty"
            className="rounded-md border border-dashed border-border px-2 py-3 text-center text-[11px] text-muted-foreground"
          >
            {filter === "pending"
              ? "当前项目暂无待审核候选修订（纯文字/无变化回复不会创建待审项）。"
              : "当前项目暂无审核记录。"}
          </p>
        ) : (
          filteredReviews.map((item) => {
            const { review, validationSummary, citationChain } = item
            const isOpen = state.activeReviewDiff?.reviewId === review.reviewId
            const busy = state.busyActionKey !== null

            return (
              <div
                key={review.reviewId}
                data-testid={`review-queue-item-${review.reviewId}`}
                data-review-id={review.reviewId}
                data-project-id={review.projectId}
                data-status={review.status}
                data-stale={item.isBaselineStale ? "true" : "false"}
                data-first-changed-slice={
                  item.firstChangedSlice !== null
                    ? String(item.firstChangedSlice)
                    : ""
                }
                className={`flex flex-col gap-1.5 rounded-lg border p-2 text-[11px] transition-colors ${
                  isOpen
                    ? "border-warm-clay bg-selected-clay/30"
                    : "border-border bg-background"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="truncate font-mono font-semibold text-foreground">
                    {review.reviewId}
                  </span>
                  <div className="flex items-center gap-1">
                    {item.isBaselineStale ? (
                      <Badge
                        variant="outline"
                        data-testid={`review-queue-stale-badge-${review.reviewId}`}
                        className="h-4 border-amber-500/60 bg-amber-500/15 px-1 text-[9px] text-amber-900 dark:text-amber-200"
                      >
                        <AlertTriangleIcon className="mr-0.5 size-2.5" aria-hidden="true" />
                        基线已过期
                      </Badge>
                    ) : null}
                    <Badge
                      variant={
                        review.status === "pending"
                          ? "default"
                          : review.status === "approved"
                            ? "secondary"
                            : "outline"
                      }
                      className="h-4 px-1 text-[9px]"
                    >
                      {reviewStatusLabel(review.status)}
                    </Badge>
                  </div>
                </div>

                {/* Target Object, Baseline, Candidate, Delta & First Changed Slice */}
                <dl className="grid grid-cols-2 gap-1 font-mono text-[10px] text-muted-foreground">
                  <div className="col-span-2 truncate">
                    <dt className="inline">对象: </dt>
                    <dd className="inline font-semibold text-foreground">
                      {item.targetSegments.length > 0
                        ? item.targetSegments
                            .map((s) => `${s.label} (${s.segmentId})`)
                            .join(", ")
                        : "未变化"}
                    </dd>
                  </div>
                  <div className="truncate">
                    <dt className="inline">基线: </dt>
                    <dd className="inline text-foreground">
                      {formatArtifactRef(review.comparisonBaseline)}
                    </dd>
                  </div>
                  <div className="truncate">
                    <dt className="inline">候选: </dt>
                    <dd className="inline font-semibold text-foreground">
                      {formatArtifactRef(review.candidate)}
                    </dd>
                  </div>
                  <div className="truncate">
                    <dt className="inline">体素差: </dt>
                    <dd className="inline text-foreground">
                      +{review.summary.totalAddedVoxels}/-
                      {review.summary.totalRemovedVoxels} (
                      {review.summary.netVolumeDeltaMl >= 0 ? "+" : ""}
                      {review.summary.netVolumeDeltaMl.toFixed(3)} mL)
                    </dd>
                  </div>
                  <div className="truncate">
                    <dt className="inline">首个变化层: </dt>
                    <dd className="inline font-semibold text-warm-clay">
                      {item.firstChangedSlice !== null
                        ? `第 ${item.firstChangedSlice + 1} 层 (z=${item.firstChangedSlice})`
                        : "无变化"}
                    </dd>
                  </div>
                </dl>

                {/* 4-Pillar Validation Summary */}
                <div
                  data-testid={`review-queue-validation-${review.reviewId}`}
                  className="flex flex-wrap gap-1 font-mono text-[9px]"
                >
                  <span className="rounded bg-muted px-1 py-0.5">
                    {pillarChipLabel("改动范围", validationSummary.pillars.changeScope)}
                  </span>
                  <span className="rounded bg-muted px-1 py-0.5">
                    {pillarChipLabel("空间映射", validationSummary.pillars.spatialMapping)}
                  </span>
                  <span className="rounded bg-muted px-1 py-0.5">
                    {pillarChipLabel("掩膜完整", validationSummary.pillars.integrity)}
                  </span>
                  <span className="rounded bg-muted px-1 py-0.5">
                    {pillarChipLabel("边界核查", validationSummary.pillars.boundaryCheck)}
                  </span>
                </div>

                {/* Citation Chain */}
                <div
                  data-testid={`review-queue-citation-${review.reviewId}`}
                  data-comment-id={citationChain.commentId ?? ""}
                  data-delivery-id={citationChain.deliveryId ?? ""}
                  data-run-id={citationChain.runId ?? ""}
                  data-candidate-ref={
                    citationChain.candidateRef
                      ? formatArtifactRef(citationChain.candidateRef)
                      : ""
                  }
                  data-review-id={review.reviewId}
                  className="flex flex-wrap items-center gap-1 rounded border border-border/60 bg-muted/30 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground"
                >
                  <Link2Icon className="size-2.5 shrink-0 text-warm-clay" aria-hidden="true" />
                  <span>
                    {[
                      citationChain.commentId,
                      citationChain.deliveryId,
                      citationChain.runId,
                      citationChain.candidateRef
                        ? formatArtifactRef(citationChain.candidateRef)
                        : null,
                      review.reviewId,
                    ]
                      .filter(Boolean)
                      .join(" → ")}
                  </span>
                </div>

                {/* Stale Warning & Explicit Recompare OR Direct Actions */}
                {item.isBaselineStale && review.status === "pending" ? (
                  <div
                    data-testid={`review-queue-stale-warning-${review.reviewId}`}
                    className="flex flex-col gap-1 rounded border border-amber-500/60 bg-amber-500/15 p-1.5 text-[10px] text-amber-950 dark:text-amber-200"
                  >
                    <span className="flex items-center gap-1 font-medium">
                      <ShieldAlertIcon className="size-3 shrink-0" aria-hidden="true" />
                      当前认可版本已推进至{" "}
                      {item.currentApprovedHead
                        ? formatArtifactRef(item.currentApprovedHead)
                        : "新版本"}
                      ，禁止盲目批准，请先重新比较。
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => onOpenReviewDiff(review.reviewId)}
                        data-testid={`review-queue-open-diff-${review.reviewId}`}
                        className="h-5 px-1.5 text-[10px]"
                      >
                        <EyeIcon className="mr-0.5 size-3" aria-hidden="true" />
                        查看差异
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={busy}
                        onClick={() => onRecompareReview(review.reviewId)}
                        data-testid={`review-queue-recompare-${review.reviewId}`}
                        className="h-5 px-1.5 text-[10px]"
                      >
                        <RefreshCwIcon className="mr-0.5 size-3" aria-hidden="true" />
                        重新比较
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={busy}
                      onClick={() => onOpenReviewDiff(review.reviewId)}
                      data-testid={`review-queue-open-diff-${review.reviewId}`}
                      className="h-5 px-1.5 text-[10px]"
                    >
                      <EyeIcon className="mr-0.5 size-3" aria-hidden="true" />
                      查看差异
                    </Button>
                    {review.status === "pending" ? (
                      <span
                        data-agent-hidden=""
                        className="inline-flex flex-wrap items-center gap-1"
                      >
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => onApproveReview(review.reviewId)}
                          data-testid={`review-queue-approve-${review.reviewId}`}
                          className="h-5 px-1.5 text-[10px]"
                        >
                          <CheckCircle2Icon className="mr-0.5 size-3" aria-hidden="true" />
                          批准修订
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => onRejectReview(review.reviewId)}
                          data-testid={`review-queue-reject-${review.reviewId}`}
                          className="h-5 px-1.5 text-[10px] text-destructive"
                        >
                          <XCircleIcon className="mr-0.5 size-3" aria-hidden="true" />
                          拒绝
                        </Button>
                      </span>
                    ) : null}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </section>
  )
})
