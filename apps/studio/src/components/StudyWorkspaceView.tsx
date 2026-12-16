import * as React from "react"
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  FilePlus2Icon,
  FolderIcon,
  GitBranchIcon,
  LayersIcon,
  RefreshCwIcon,
  UploadIcon,
} from "lucide-react"
import type { DraftRecord } from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { MedicalSliceCanvas } from "@/components/MedicalSliceCanvas"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import {
  formatArtifactRef,
  formatSpacingMm,
  studyStatusLabel,
  toStudioDiagnosticError,
} from "@/lib/studio-core"
import type {
  StudioDiagnosticError,
  StudioStudyItem,
} from "@/lib/studio-types"

export interface StudyWorkspaceViewProps {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly study: StudioStudyItem
  readonly sliceIndex: number
  readonly activeDraftId: string | null
  readonly onSliceChange: (
    projectId: string,
    volumeId: string,
    nextSlice: number,
  ) => void
  readonly onSelectDraft: (
    projectId: string,
    volumeId: string,
    draftId: string | null,
  ) => void
  readonly onCreateDraft: (
    study: StudioStudyItem,
    segId: string,
    segRevision: number,
  ) => Promise<DraftRecord>
  readonly onOpenImportSeg: (study: StudioStudyItem) => void
  readonly onReturnToProject: () => void
  readonly onRefreshStudy: () => Promise<void>
}

export function StudyWorkspaceView({
  client,
  workspaceId,
  study,
  sliceIndex,
  activeDraftId,
  onSliceChange,
  onSelectDraft,
  onCreateDraft,
  onOpenImportSeg,
  onReturnToProject,
  onRefreshStudy,
}: StudyWorkspaceViewProps) {
  const [isCreatingDraft, setIsCreatingDraft] = React.useState(false)
  const [draftError, setDraftError] = React.useState<StudioDiagnosticError | null>(null)
  const [isRefreshing, setIsRefreshing] = React.useState(false)
  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const activeSeg = study.segmentations[0] ?? null

  const activeDraft =
    study.drafts.find((d) => d.draftId === activeDraftId) ??
    study.drafts.find((d) => d.status === "open") ??
    null

  const handleCreateDraft = async () => {
    if (!activeSeg) return
    const ownerProjectId = study.projectId
    const ownerVolumeId = study.volumeRef.id
    setIsCreatingDraft(true)
    setDraftError(null)
    try {
      const created = await onCreateDraft(
        study,
        activeSeg.ref.id,
        activeSeg.ref.revision,
      )
      if (!mountedRef.current) return
      onSelectDraft(ownerProjectId, ownerVolumeId, created.draftId)
    } catch (err) {
      if (!mountedRef.current) return
      setDraftError(toStudioDiagnosticError(err, "创建独立草稿失败。"))
    } finally {
      if (mountedRef.current) {
        setIsCreatingDraft(false)
      }
    }
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-4 p-4 lg:flex-row"
      data-testid="study-workspace-view"
      data-project-id={study.projectId}
      data-volume-id={study.volumeRef.id}
    >
      {/* Left / Main Neutral Dark Medical Canvas */}
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onReturnToProject}
              data-testid="study-back-project-btn"
            >
              <ArrowLeftIcon data-icon="inline-start" />
              返回项目
            </Button>
            <Badge variant="secondary" className="bg-accent text-accent-foreground">
              <FolderIcon className="size-3" />
              <span data-testid="study-project-scope">{study.projectName}</span>
            </Badge>
            <h1 className="truncate text-base font-semibold" data-testid="study-title">
              {study.name}
            </h1>
            <Badge variant="outline" data-testid="study-status-badge">
              {studyStatusLabel(study.status)}
            </Badge>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isRefreshing}
              onClick={async () => {
                setIsRefreshing(true)
                try {
                  await onRefreshStudy()
                } finally {
                  setIsRefreshing(false)
                }
              }}
              data-testid="study-refresh-btn"
            >
              <RefreshCwIcon
                data-icon="inline-start"
                className={isRefreshing ? "animate-spin" : undefined}
              />
              同步状态
            </Button>
          </div>
        </div>

        <MedicalSliceCanvas
          key={`${study.projectId}:${study.volumeRef.id}@${study.volumeRef.revision}`}
          client={client}
          workspaceId={workspaceId}
          study={study}
          activeSegmentation={activeSeg}
          sliceIndex={sliceIndex}
          onSliceChange={(nextSlice) =>
            onSliceChange(study.projectId, study.volumeRef.id, nextSlice)
          }
          onReturnToProject={onReturnToProject}
        />
      </div>

      {/* Right Inspector Panel */}
      <aside
        className="flex w-full shrink-0 flex-col gap-4 rounded-xl border border-border bg-card p-4 text-card-foreground lg:w-[320px] lg:overflow-y-auto"
        data-testid="study-inspector"
      >
        {/* Spatial & Provenance Metadata */}
        <section className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">体数据与空间元数据</h2>
            <Badge variant="secondary">{study.modality}</Badge>
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
            <div>
              <dt className="text-muted-foreground">项目标识</dt>
              <dd className="truncate font-mono font-medium" data-testid="inspector-project-id">
                {study.projectId}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">来源修订</dt>
              <dd className="truncate font-mono font-medium" data-testid="inspector-volume-ref">
                {formatArtifactRef(study.volumeRef)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">实际层数</dt>
              <dd className="font-mono font-medium" data-testid="inspector-slice-count">
                {study.sliceCount} 层
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">体素矩阵</dt>
              <dd className="font-mono font-medium">
                {study.dimensionsXYZ.join(" × ")}
              </dd>
            </div>
            <div className="col-span-2">
              <dt className="text-muted-foreground">物理间距 (LPS)</dt>
              <dd className="font-mono font-medium" data-testid="inspector-spacing-mm">
                {formatSpacingMm(study.spacingMm)}
              </dd>
            </div>
            {study.huRange ? (
              <div className="col-span-2">
                <dt className="text-muted-foreground">HU 强度范围</dt>
                <dd className="font-mono font-medium">
                  {study.huRange.min} ~ {study.huRange.max} HU
                </dd>
              </div>
            ) : null}
          </dl>
        </section>

        <Separator />

        {/* Segmentation & Labels */}
        <section className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <LayersIcon className="size-4 text-warm-clay" />
              匹配分割 ({study.segmentations.length})
            </h2>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => onOpenImportSeg(study)}
              data-testid="study-import-seg-btn"
            >
              <UploadIcon data-icon="inline-start" />
              导入 SEG
            </Button>
          </div>

          {activeSeg ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between rounded-lg bg-muted/60 px-2.5 py-2 text-xs">
                <div className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{activeSeg.name}</span>
                  <span
                    className="truncate font-mono text-[11px] text-muted-foreground"
                    data-testid="inspector-seg-ref"
                  >
                    {formatArtifactRef(activeSeg.ref)}
                  </span>
                </div>
                <Badge
                  variant={activeSeg.approvedHead ? "default" : "secondary"}
                  className="shrink-0"
                >
                  {activeSeg.approvedHead ? "已批准" : "参考分割"}
                </Badge>
              </div>

              <div className="flex flex-col gap-1" data-testid="inspector-segments-list">
                {activeSeg.segments.map((seg) => (
                  <div
                    key={seg.segmentId}
                    className="flex items-center justify-between rounded-md border border-border/70 px-2.5 py-1.5 text-xs"
                  >
                    <span className="truncate font-medium">
                      #{seg.segmentNumber} {seg.label}
                    </span>
                    <span className="shrink-0 font-mono text-muted-foreground">
                      {seg.volumeMl.toFixed(2)} mL
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              当前 CT 尚未关联参考分割，可点击“导入 SEG”流式上传匹配的 DICOM SEG 或 NIfTI 掩膜。
            </p>
          )}
        </section>

        <Separator />

        {/* Drafts Section */}
        <section className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <GitBranchIcon className="size-4 text-warm-clay" />
              项目独立草稿 ({study.drafts.length})
            </h2>
            {activeSeg ? (
              <Button
                type="button"
                size="xs"
                disabled={isCreatingDraft}
                onClick={() => void handleCreateDraft()}
                data-testid="study-create-draft-btn"
              >
                {isCreatingDraft ? (
                  <RefreshCwIcon data-icon="inline-start" className="animate-spin" />
                ) : (
                  <FilePlus2Icon data-icon="inline-start" />
                )}
                新建草稿
              </Button>
            ) : null}
          </div>

          {draftError ? (
            <Alert variant="destructive" data-testid="draft-create-error">
              <div className="flex items-center gap-1.5">
                <AlertTriangleIcon className="size-3.5" />
                <AlertTitle className="text-xs">开稿失败 ({draftError.code})</AlertTitle>
              </div>
              <AlertDescription>{draftError.message}</AlertDescription>
            </Alert>
          ) : null}

          {study.drafts.length > 0 ? (
            <div className="flex flex-col gap-1.5" data-testid="study-drafts-list">
              {study.drafts.map((draft) => {
                const isSelected = activeDraft?.draftId === draft.draftId
                return (
                  <button
                    key={draft.draftId}
                    type="button"
                    data-testid={`draft-item-${draft.draftId}`}
                    onClick={() =>
                      onSelectDraft(study.projectId, study.volumeRef.id, draft.draftId)
                    }
                    className={`flex flex-col gap-0.5 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ${
                      isSelected
                        ? "border-ring bg-accent text-accent-foreground"
                        : "border-border bg-background hover:bg-muted"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono font-medium">
                        {draft.draftId}
                      </span>
                      <Badge variant="outline" className="text-[10px]">
                        {draft.status}
                      </Badge>
                    </div>
                    <span className="font-mono text-[11px] opacity-80">
                      基线 {formatArtifactRef(draft.base)} → 当前 {formatArtifactRef(draft.head)}
                    </span>
                  </button>
                )
              })}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {activeSeg
                ? "尚无草稿。点击“新建草稿”从固定参考修订在当前项目作用域内独立开稿。"
                : "导入参考分割后即可开启独立编辑草稿。"}
            </p>
          )}
        </section>
      </aside>
    </div>
  )
}
