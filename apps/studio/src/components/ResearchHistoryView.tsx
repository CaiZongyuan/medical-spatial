import * as React from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  EyeIcon,
  FileCheck2Icon,
  HistoryIcon,
  PlayCircleIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  XCircleIcon,
} from "lucide-react"
import type {
  ArtifactRef,
  ProjectSummary,
  ResearchRunRecord,
  ReviewEventRecord,
  ReviewGetApprovedHeadOutput,
  ReviewRequestRecord,
  RunInspectOutput,
  RunReplayOutput,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, type MedicalSpatialClient } from "@medical-spatial/sdk"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  formatArtifactRef,
  isAbortError,
  toStudioDiagnosticError,
} from "@/lib/studio-core"
import type {
  StudioDiagnosticError,
  StudioProjectDetail,
  StudioStudyItem,
} from "@/lib/studio-types"

export interface ResearchHistoryReviewEntry {
  readonly review: ReviewRequestRecord
  readonly currentApprovedHead: ArtifactRef | null
  readonly isBaselineStale: boolean
  readonly isCurrentApprovedHead: boolean
  readonly events: readonly ReviewEventRecord[]
  readonly firstChangedSlice: number | null
}

export interface ResearchHistoryViewProps {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly authorizedProjects: readonly ProjectSummary[]
  readonly activeProjectId: string | null
  readonly projectDetail: StudioProjectDetail | null
  readonly onSelectProject: (projectId: string | null) => void
  readonly onOpenReviewInStudy: (
    study: StudioStudyItem,
    reviewId: string,
    sliceIndex: number,
  ) => void
  readonly onOpenStudyAtSlice: (study: StudioStudyItem, sliceIndex?: number) => void
}

function runStatusLabel(status: ResearchRunRecord["status"]): string {
  switch (status) {
    case "running":
      return "运行中"
    case "cancelling":
      return "停止中"
    case "completed":
      return "已完成"
    case "completed_no_changes":
      return "已完成（无修改）"
    case "partial_failure":
      return "部分失败"
    case "cancelled":
      return "已停止"
    case "failed":
      return "失败"
    default:
      return status
  }
}

function reviewStatusLabel(status: ReviewRequestRecord["status"]): string {
  if (status === "approved") return "已批准"
  if (status === "rejected") return "已拒绝"
  return "待审核"
}

function formatTs(iso: string | null | undefined): string {
  if (!iso) return "—"
  try {
    const dt = new Date(iso)
    if (Number.isNaN(dt.getTime())) return iso
    return dt.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
  } catch {
    return iso
  }
}

export function ResearchHistoryView({
  client,
  workspaceId,
  authorizedProjects,
  activeProjectId,
  projectDetail,
  onSelectProject,
  onOpenReviewInStudy,
  onOpenStudyAtSlice,
}: ResearchHistoryViewProps) {
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<StudioDiagnosticError | null>(null)
  const [loadedProjectId, setLoadedProjectId] = React.useState<string | null>(null)
  const [runs, setRuns] = React.useState<readonly ResearchRunRecord[]>([])
  const [reviews, setReviews] = React.useState<readonly ResearchHistoryReviewEntry[]>([])
  const [approvedHeads, setApprovedHeads] = React.useState<
    readonly ReviewGetApprovedHeadOutput[]
  >([])
  const [verdictFilter, setVerdictFilter] = React.useState<
    "all" | "approved" | "rejected" | "pending"
  >("all")

  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null)
  const [inspectLoading, setInspectLoading] = React.useState(false)
  const [inspectError, setInspectError] = React.useState<StudioDiagnosticError | null>(null)
  const [replayError, setReplayError] = React.useState<StudioDiagnosticError | null>(null)
  const [inspectedRun, setInspectedRun] = React.useState<RunInspectOutput | null>(null)
  const [replayedRun, setReplayedRun] = React.useState<RunReplayOutput | null>(null)

  const genRef = React.useRef(0)
  const abortRef = React.useRef<AbortController | null>(null)
  const inspectGenRef = React.useRef(0)
  const inspectAbortRef = React.useRef<AbortController | null>(null)

  const segArtifactIds = React.useMemo(() => {
    const ids = new Set<string>()
    for (const st of projectDetail?.studies ?? []) {
      for (const seg of st.segmentations) {
        ids.add(seg.ref.id)
      }
    }
    return [...ids]
  }, [projectDetail])

  const refreshHistory = React.useCallback(async () => {
    const gen = ++genRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    // B4: Immediately cancel any in-flight run.inspect / run.replay from prior project/refresh!
    inspectGenRef.current += 1
    inspectAbortRef.current?.abort()
    inspectAbortRef.current = null

    // Immediately clear prior project's data so Project A never flashes under Project B
    setRuns([])
    setReviews([])
    setApprovedHeads([])
    setLoadedProjectId(activeProjectId)
    setError(null)
    setSelectedRunId(null)
    setInspectLoading(false)
    setInspectedRun(null)
    setReplayedRun(null)
    setInspectError(null)
    setReplayError(null)

    if (!workspaceId || !activeProjectId) {
      setLoading(false)
      return
    }

    setLoading(true)
    try {
      const pc = client.projects.open(activeProjectId, { workspaceId })
      const [runsRes, reviewsRes] = await Promise.all([
        pc.runs.list({ signal: controller.signal }).catch((err: unknown) => {
          if (err instanceof MedicalSpatialApiError && err.httpStatus === 404) {
            return {
              schemaVersion: 1 as const,
              workspaceId,
              projectId: activeProjectId,
              totalCount: 0,
              nextCursor: null,
              items: [],
            }
          }
          throw err
        }),
        pc.reviews.list({ signal: controller.signal }).catch((err: unknown) => {
          if (err instanceof MedicalSpatialApiError && err.httpStatus === 404) {
            return {
              schemaVersion: 1 as const,
              workspaceId,
              projectId: activeProjectId,
              totalCount: 0,
              items: [],
            }
          }
          throw err
        }),
      ])

      if (gen !== genRef.current || controller.signal.aborted) return

      const inspectedReviews = await Promise.all(
        reviewsRes.items
          .filter((r) => r.projectId === activeProjectId)
          .map(async (rev) => {
            try {
              const inspected = await pc.reviews.inspect(rev.reviewId, {
                includeSliceBreakdown: false,
                signal: controller.signal,
              })
              const slices = [...inspected.review.summary.changedSlices].sort(
                (a, b) => a - b,
              )
              return {
                review: inspected.review,
                currentApprovedHead: inspected.currentApprovedHead,
                isBaselineStale: inspected.isBaselineStale,
                isCurrentApprovedHead: inspected.isCurrentApprovedHead,
                events: inspected.events,
                firstChangedSlice: slices.length > 0 ? slices[0] : null,
              } satisfies ResearchHistoryReviewEntry
            } catch {
              const slices = [...rev.summary.changedSlices].sort((a, b) => a - b)
              return {
                review: rev,
                currentApprovedHead: null,
                isBaselineStale: false,
                isCurrentApprovedHead: false,
                events: [],
                firstChangedSlice: slices.length > 0 ? slices[0] : null,
              } satisfies ResearchHistoryReviewEntry
            }
          }),
      )

      const artifactIdsForHeads = new Set<string>(segArtifactIds)
      for (const entry of inspectedReviews) {
        artifactIdsForHeads.add(entry.review.artifactId)
      }

      const headResults = await Promise.all(
        [...artifactIdsForHeads].map(async (artifactId) => {
          try {
            return await pc.reviews.getApprovedHead(artifactId, {
              signal: controller.signal,
            })
          } catch {
            return null
          }
        }),
      )

      if (gen !== genRef.current || controller.signal.aborted) return

      const filteredRuns = runsRes.items
        .filter((r) => r.projectId === activeProjectId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))

      const sortedReviews = [...inspectedReviews].sort((a, b) =>
        b.review.updatedAt.localeCompare(a.review.updatedAt),
      )

      setRuns(filteredRuns)
      setReviews(sortedReviews)
      setApprovedHeads(
        headResults.filter(
          (item): item is ReviewGetApprovedHeadOutput => item !== null,
        ),
      )
      setLoadedProjectId(activeProjectId)
      setLoading(false)
    } catch (err) {
      if (gen !== genRef.current || controller.signal.aborted || isAbortError(err)) {
        return
      }
      setError(toStudioDiagnosticError(err, "加载研究记录与审核历史失败。"))
      setLoading(false)
    }
  }, [client, workspaceId, activeProjectId, segArtifactIds])

  React.useEffect(() => {
    void refreshHistory()
    return () => {
      abortRef.current?.abort()
      inspectAbortRef.current?.abort()
    }
  }, [refreshHistory])

  const handleInspectRun = React.useCallback(
    async (run: ResearchRunRecord) => {
      if (!workspaceId || !activeProjectId) return
      const targetProjectId = activeProjectId
      const gen = ++inspectGenRef.current
      inspectAbortRef.current?.abort()
      const controller = new AbortController()
      inspectAbortRef.current = controller

      setSelectedRunId(run.runId)
      setInspectLoading(true)
      setInspectError(null)
      setReplayError(null)
      setInspectedRun(null)
      setReplayedRun(null)

      try {
        const pc = client.projects.open(targetProjectId, { workspaceId })
        const inspected = await pc.runs.inspect(run.runId, {
          includeEvents: true,
          signal: controller.signal,
        })
        if (
          gen !== inspectGenRef.current ||
          controller.signal.aborted ||
          inspected.run.projectId !== targetProjectId
        ) {
          return
        }
        setInspectedRun(inspected)

        if (run.latestArchiveRef) {
          try {
            const replayed = await pc.runs.replay({
              runId: run.runId,
              signal: controller.signal,
            })
            if (
              gen === inspectGenRef.current &&
              !controller.signal.aborted &&
              replayed.projectId === targetProjectId
            ) {
              setReplayedRun(replayed)
            }
          } catch (replayErr) {
            if (
              gen === inspectGenRef.current &&
              !controller.signal.aborted &&
              !isAbortError(replayErr)
            ) {
              setReplayError(
                toStudioDiagnosticError(
                  replayErr,
                  "归档只读回放失败，已保留已加载的运行步骤列表。",
                ),
              )
            }
          }
        }
        if (gen === inspectGenRef.current && !controller.signal.aborted) {
          setInspectLoading(false)
        }
      } catch (err) {
        if (
          gen !== inspectGenRef.current ||
          controller.signal.aborted ||
          isAbortError(err)
        ) {
          return
        }
        setInspectError(toStudioDiagnosticError(err, "读取研究运行详情失败。"))
        setInspectLoading(false)
      }
    },
    [client, workspaceId, activeProjectId],
  )

  const selectedRunRecord = React.useMemo(
    () => (selectedRunId ? runs.find((r) => r.runId === selectedRunId) ?? null : null),
    [runs, selectedRunId],
  )

  const reviewById = React.useMemo(() => {
    const map = new Map<string, ResearchHistoryReviewEntry>()
    for (const entry of reviews) {
      map.set(entry.review.reviewId, entry)
    }
    return map
  }, [reviews])

  const filteredReviews = React.useMemo(() => {
    if (verdictFilter === "all") return reviews
    return reviews.filter((r) => r.review.status === verdictFilter)
  }, [reviews, verdictFilter])

  const findStudyForArtifact = (artifactId: string): StudioStudyItem | null => {
    const studies = projectDetail?.studies ?? []
    return (
      studies.find(
        (s) =>
          s.volumeRef.id === artifactId ||
          s.segmentations.some((seg) => seg.ref.id === artifactId),
      ) ??
      studies[0] ??
      null
    )
  }

  return (
    <div
      className="mx-auto flex w-full max-w-5xl flex-col gap-5 p-6"
      data-testid="research-history-view"
      data-project-id={loadedProjectId ?? activeProjectId ?? ""}
      data-run-count={String(runs.length)}
      data-review-count={String(reviews.length)}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <HistoryIcon className="size-5 text-warm-clay" aria-hidden="true" />
            研究记录（只读回看与裁决审计）
          </h1>
          <p className="text-sm text-muted-foreground">
            按项目展示权威认可头、历次人工裁决（批准 / 拒绝 / 部分采纳）及研究运行步骤证据，刷新重连后与 Core 严格一致。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label="选择研究记录所属项目"
            data-testid="history-project-select"
            value={activeProjectId ?? ""}
            onChange={(e) => onSelectProject(e.target.value || null)}
            className="h-8 rounded-md border border-input bg-background px-2.5 text-sm"
          >
            {authorizedProjects.map((proj) => (
              <option key={proj.projectId} value={proj.projectId}>
                {proj.name} ({proj.projectId})
              </option>
            ))}
          </select>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading || !activeProjectId}
            onClick={() => void refreshHistory()}
            data-testid="history-refresh-btn"
          >
            <RefreshCwIcon
              data-icon="inline-start"
              className={loading ? "animate-spin" : undefined}
            />
            刷新记录
          </Button>
        </div>
      </div>

      {error ? (
        <Alert variant="destructive" data-testid="history-error-alert">
          <div className="flex items-center gap-2">
            <AlertTriangleIcon className="size-4 shrink-0" />
            <AlertTitle>加载研究记录失败 ({error.code})</AlertTitle>
          </div>
          <AlertDescription>{error.message}</AlertDescription>
          <div className="mt-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void refreshHistory()}
              data-testid="history-retry-btn"
            >
              <RefreshCwIcon data-icon="inline-start" />
              重试
            </Button>
          </div>
        </Alert>
      ) : null}

      {/* Section 1: Authoritative Approved Heads */}
      <Card data-testid="history-approved-heads">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-1.5 text-base">
            <ShieldCheckIcon className="size-4 text-warm-clay" aria-hidden="true" />
            当前项目认可版本头 (Approved Heads)
          </CardTitle>
          <CardDescription>
            直接读取 Core `review.getApprovedHead`；批准后立即可见新认可头，拒绝或部分采纳新开稿绝不改动认可头。
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {approvedHeads.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              当前项目暂无分割资源记录。
            </p>
          ) : (
            approvedHeads.map((headInfo) => (
              <div
                key={headInfo.artifactId}
                data-testid={`history-approved-head-${headInfo.artifactId}`}
                data-approved-head={
                  headInfo.approvedHead
                    ? formatArtifactRef(headInfo.approvedHead)
                    : "null"
                }
                data-approval-status={headInfo.status}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2 font-mono">
                  <strong className="text-foreground">{headInfo.artifactId}</strong>
                  <Badge
                    variant={headInfo.status === "approved" ? "default" : "outline"}
                    className="text-[10px]"
                  >
                    {headInfo.status === "approved" ? "已认可" : "未认可参考分割"}
                  </Badge>
                  <span>
                    认可头:{" "}
                    <strong className="text-warm-clay">
                      {headInfo.approvedHead
                        ? formatArtifactRef(headInfo.approvedHead)
                        : "未认可 / null"}
                    </strong>
                  </span>
                  <span className="text-muted-foreground">
                    最新修订 @{headInfo.latestRevision} · 策略 {headInfo.policy.mode}
                  </span>
                </div>
                <span className="font-mono text-[10px] text-muted-foreground">
                  历史批准次数: {headInfo.approvalHistory.length}
                  {headInfo.approvedRecord
                    ? ` · 批准人 ${headInfo.approvedRecord.approvedBy} (${formatTs(headInfo.approvedRecord.approvedAt)})`
                    : ""}
                </span>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      {/* Section 2: Review Verdict Audit Records */}
      <Card data-testid="history-verdicts-section">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-1.5 text-base">
                <FileCheck2Icon className="size-4 text-warm-clay" aria-hidden="true" />
                审核裁决记录 ({reviews.length})
              </CardTitle>
              <CardDescription>
                完整保留待审、已批准与已拒绝候选的基线/候选引用、裁决人、理由与时间线。
              </CardDescription>
            </div>
            <div className="flex items-center gap-1">
              {(
                [
                  ["all", `全部 (${reviews.length})`],
                  [
                    "approved",
                    `已批准 (${reviews.filter((r) => r.review.status === "approved").length})`,
                  ],
                  [
                    "rejected",
                    `已拒绝 (${reviews.filter((r) => r.review.status === "rejected").length})`,
                  ],
                  [
                    "pending",
                    `待审核 (${reviews.filter((r) => r.review.status === "pending").length})`,
                  ],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  data-testid={`history-verdict-filter-${key}`}
                  onClick={() => setVerdictFilter(key)}
                  className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                    verdictFilter === key
                      ? "bg-selected-clay text-warm-clay"
                      : "bg-muted text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-2" data-testid="history-verdicts-list">
          {filteredReviews.length === 0 ? (
            <p
              data-testid="history-verdicts-empty"
              className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground"
            >
              当前筛选条件下暂无审核裁决记录。
            </p>
          ) : (
            filteredReviews.map((entry) => {
              const { review } = entry
              const matchedStudy = findStudyForArtifact(review.artifactId)
              return (
                <div
                  key={review.reviewId}
                  data-testid={`history-verdict-row-${review.reviewId}`}
                  data-review-id={review.reviewId}
                  data-status={review.status}
                  data-current-approved={entry.isCurrentApprovedHead ? "true" : "false"}
                  className="flex flex-col gap-1.5 rounded-lg border border-border bg-background p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {review.status === "approved" ? (
                        <CheckCircle2Icon className="size-3.5 text-emerald-600" aria-hidden="true" />
                      ) : review.status === "rejected" ? (
                        <XCircleIcon className="size-3.5 text-destructive" aria-hidden="true" />
                      ) : (
                        <ClockIcon className="size-3.5 text-warm-clay" aria-hidden="true" />
                      )}
                      <span className="font-mono font-semibold">{review.reviewId}</span>
                      <Badge
                        variant={
                          review.status === "approved"
                            ? "default"
                            : review.status === "rejected"
                              ? "destructive"
                              : "secondary"
                        }
                        className="h-4 px-1.5 text-[10px]"
                      >
                        {reviewStatusLabel(review.status)}
                      </Badge>
                      {entry.isCurrentApprovedHead ? (
                        <Badge
                          variant="outline"
                          className="h-4 border-emerald-500/50 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-800 dark:text-emerald-200"
                        >
                          当前认可头
                        </Badge>
                      ) : null}
                      {entry.isBaselineStale && review.status === "pending" ? (
                        <Badge
                          variant="outline"
                          className="h-4 border-amber-500/60 bg-amber-500/15 px-1.5 text-[10px] text-amber-900 dark:text-amber-200"
                        >
                          基线已过期
                        </Badge>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={!matchedStudy}
                      data-testid={`history-open-review-${review.reviewId}`}
                      onClick={() => {
                        if (!matchedStudy) return
                        onOpenReviewInStudy(
                          matchedStudy,
                          review.reviewId,
                          entry.firstChangedSlice ??
                            Math.floor(matchedStudy.sliceCount / 2),
                        )
                      }}
                    >
                      <EyeIcon className="mr-1 size-3" aria-hidden="true" />
                      定位差异视图
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                    <span>
                      {formatArtifactRef(review.comparisonBaseline)} →{" "}
                      <strong className="text-foreground">
                        {formatArtifactRef(review.candidate)}
                      </strong>
                    </span>
                    <span>
                      +{review.summary.totalAddedVoxels}/-
                      {review.summary.totalRemovedVoxels} 体素 (
                      {review.summary.netVolumeDeltaMl >= 0 ? "+" : ""}
                      {review.summary.netVolumeDeltaMl.toFixed(3)} mL)
                    </span>
                    <span>提交者 {review.submittedBy}</span>
                    {review.decidedBy ? (
                      <span className="text-foreground">
                        裁决者 {review.decidedBy} · {formatTs(review.decidedAt)}
                      </span>
                    ) : null}
                  </div>

                  {review.decisionReason ? (
                    <div
                      data-testid={`history-verdict-reason-${review.reviewId}`}
                      className="rounded bg-muted/40 px-2 py-1 text-[11px] text-foreground"
                    >
                      裁决说明：{review.decisionReason}
                    </div>
                  ) : null}
                </div>
              )
            })
          )}
        </CardContent>
      </Card>

      {/* Section 3: Research Runs & Read-Only Evidence Replay */}
      <Card data-testid="history-runs-section">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-1.5 text-base">
            <PlayCircleIcon className="size-4 text-warm-clay" aria-hidden="true" />
            研究运行记录 ({runs.length})
          </CardTitle>
          <CardDescription>
            只读查看每次研究运行的起点修订、步骤事件、关联审核裁决及归档证据（零副作用）。
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {runs.length === 0 ? (
            <p
              data-testid="history-runs-empty"
              className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground"
            >
              当前项目暂无研究运行记录。
            </p>
          ) : (
            <div className="flex flex-col gap-2" data-testid="history-runs-list">
              {runs.map((run) => {
                const isSelected = selectedRunId === run.runId
                const firstVolume = run.inputRevisions.find(
                  (inp) => inp.kind === "volume",
                )
                const matchedStudy = firstVolume
                  ? findStudyForArtifact(firstVolume.artifact.id)
                  : (projectDetail?.studies[0] ?? null)
                return (
                  <div
                    key={run.runId}
                    data-testid={`history-run-row-${run.runId}`}
                    data-run-id={run.runId}
                    data-run-status={run.status}
                    className={`flex flex-col gap-2 rounded-lg border p-3 text-xs transition-colors ${
                      isSelected
                        ? "border-warm-clay bg-selected-clay/20"
                        : "border-border bg-background"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold">{run.runId}</span>
                        <span className="font-medium text-foreground">{run.title}</span>
                        <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                          {runStatusLabel(run.status)}
                        </Badge>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant={isSelected ? "default" : "outline"}
                          data-testid={`history-run-inspect-${run.runId}`}
                          onClick={() => void handleInspectRun(run)}
                        >
                          查看步骤与证据
                        </Button>
                        {matchedStudy ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            data-testid={`history-run-open-study-${run.runId}`}
                            onClick={() => onOpenStudyAtSlice(matchedStudy)}
                          >
                            打开原检查
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                      <span>发起人 {run.initiatorActorId}</span>
                      <span>事件 {run.eventCount}</span>
                      <span>步骤 {run.budgetUsage.stepsUsed}</span>
                      <span>创建 {formatTs(run.createdAt)}</span>
                      {run.linkedReviewIds.length > 0 ? (
                        <span className="text-foreground">
                          关联审核:{" "}
                          {run.linkedReviewIds
                            .map((rid) => {
                              const rev = reviewById.get(rid)
                              return rev
                                ? `${rid} (${reviewStatusLabel(rev.review.status)})`
                                : rid
                            })
                            .join(", ")}
                        </span>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* Read-Only Inspected Run Detail & Replay Panel */}
          {selectedRunId ? (
            <div
              data-testid="history-run-detail-panel"
              data-run-id={selectedRunId}
              className="flex flex-col gap-2 rounded-lg border border-warm-clay/50 bg-muted/30 p-3 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono font-semibold text-warm-clay">
                  只读运行详情 · {selectedRunId}
                </span>
                {replayedRun ? (
                  <Badge
                    variant="secondary"
                    data-testid="history-run-replay-badge"
                    className="h-5 font-mono text-[10px]"
                  >
                    归档只读回放: {replayedRun.replayStatus} · 副作用=0
                  </Badge>
                ) : null}
              </div>

              {inspectLoading ? (
                <p className="text-muted-foreground">正在只读加载运行步骤与证据…</p>
              ) : inspectError ? (
                <Alert variant="destructive" data-testid="history-run-inspect-error">
                  <div className="flex items-center gap-2">
                    <AlertTriangleIcon className="size-4 shrink-0" aria-hidden="true" />
                    <AlertTitle>
                      读取研究运行详情失败 ({inspectError.code})
                    </AlertTitle>
                  </div>
                  <AlertDescription>{inspectError.message}</AlertDescription>
                  {selectedRunRecord ? (
                    <div className="mt-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid="history-run-inspect-retry-btn"
                        onClick={() => void handleInspectRun(selectedRunRecord)}
                      >
                        <RefreshCwIcon className="mr-1 size-3" aria-hidden="true" />
                        重试加载运行详情
                      </Button>
                    </div>
                  ) : null}
                </Alert>
              ) : inspectedRun ? (
                <div className="flex flex-col gap-2">
                  {replayError ? (
                    <Alert variant="destructive" data-testid="history-run-replay-error">
                      <div className="flex items-center gap-2">
                        <AlertTriangleIcon className="size-4 shrink-0" aria-hidden="true" />
                        <AlertTitle>
                          归档只读回放失败 ({replayError.code})
                        </AlertTitle>
                      </div>
                      <AlertDescription>{replayError.message}</AlertDescription>
                      {selectedRunRecord ? (
                        <div className="mt-2">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            data-testid="history-run-replay-retry-btn"
                            onClick={() => void handleInspectRun(selectedRunRecord)}
                          >
                            <RefreshCwIcon className="mr-1 size-3" aria-hidden="true" />
                            重试只读回放
                          </Button>
                        </div>
                      ) : null}
                    </Alert>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px]">
                    <span>状态: {runStatusLabel(inspectedRun.run.status)}</span>
                    <span>
                      待审 {inspectedRun.reviewSummary.pendingReviewIds.length} · 已批准{" "}
                      {inspectedRun.reviewSummary.approvedReviewIds.length} · 已拒绝{" "}
                      {inspectedRun.reviewSummary.rejectedReviewIds.length}
                    </span>
                    {inspectedRun.run.terminalReason ? (
                      <span className="text-muted-foreground">
                        说明: {inspectedRun.run.terminalReason}
                      </span>
                    ) : null}
                  </div>

                  <div
                    data-testid="history-run-events-list"
                    className="flex max-h-[220px] flex-col gap-1 overflow-y-auto"
                  >
                    {inspectedRun.events.map((ev) => (
                      <div
                        key={ev.eventId}
                        data-testid={`history-run-event-${ev.seq}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-background px-2 py-1 font-mono text-[10px]"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-muted-foreground">#{ev.seq}</span>
                          <span className="font-semibold text-foreground">
                            {ev.operationId}
                          </span>
                          <Badge variant="outline" className="h-4 px-1 text-[9px]">
                            {ev.stepStatus}
                          </Badge>
                          {ev.reviewId ? (
                            <span className="text-warm-clay">审核 {ev.reviewId}</span>
                          ) : null}
                          {ev.observationRef?.sliceIndex !== undefined ? (
                            <span className="text-muted-foreground">
                              观察 {ev.observationRef.plane ?? "axial"} z=
                              {ev.observationRef.sliceIndex}
                            </span>
                          ) : null}
                        </div>
                        <span className="text-muted-foreground">
                          {ev.actorId} · {formatTs(ev.createdAt)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}
