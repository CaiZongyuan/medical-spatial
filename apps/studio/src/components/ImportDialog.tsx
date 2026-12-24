import * as React from "react"
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckCircle2Icon,
  FileUpIcon,
  LayersIcon,
  RefreshCwIcon,
} from "lucide-react"
import { blankMaskFile } from "@/lib/blank-mask"
import type { ArtifactRef, ProjectSummary, RegularGrid } from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { StudioDialog } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  formatArtifactRef,
  streamUploadAndImport,
  toStudioDiagnosticError,
  type StreamingImportOutcome,
  type StreamingImportProgress,
} from "@/lib/studio-core"
import type { StudioDiagnosticError } from "@/lib/studio-types"

export interface ImportDialogProps {
  readonly targetGrid?: RegularGrid | undefined
  readonly initialFiles?: readonly File[] | undefined
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly client: MedicalSpatialClient | null
  readonly workspaceId: string
  readonly projects: readonly ProjectSummary[]
  readonly defaultProjectId: string | null
  readonly targetVolumeRef?: ArtifactRef | null
  readonly targetVolumeName?: string | null
  readonly onImportSuccess: (outcome: StreamingImportOutcome) => Promise<void>
  readonly onReturnToProject: (projectId: string) => void
}

export function ImportDialog({
  open,
  onOpenChange,
  client,
  workspaceId,
  projects,
  defaultProjectId,
  targetVolumeRef = null,
  targetVolumeName = null,
  targetGrid,
  initialFiles,
  onImportSuccess,
  onReturnToProject,
}: ImportDialogProps) {
  if (!open) return null
  return (
    <ImportDialogInner
      onOpenChange={onOpenChange}
      client={client}
      workspaceId={workspaceId}
      projects={projects}
      defaultProjectId={defaultProjectId}
      targetVolumeRef={targetVolumeRef}
      targetVolumeName={targetVolumeName}
      initialFiles={initialFiles}
      targetGrid={targetGrid}
      onImportSuccess={onImportSuccess}
      onReturnToProject={onReturnToProject}
    />
  )
}

function ImportDialogInner({
  onOpenChange,
  client,
  workspaceId,
  projects,
  defaultProjectId,
  targetVolumeRef = null,
  targetVolumeName = null,
  targetGrid,
  initialFiles,
  onImportSuccess,
  onReturnToProject,
}: Omit<ImportDialogProps, "open">) {
  const [selectedProjectId, setSelectedProjectId] = React.useState<string>(() =>
    defaultProjectId && projects.some((p) => p.projectId === defaultProjectId)
      ? defaultProjectId
      : (projects[0]?.projectId ?? ""),
  )
  const [studyName, setStudyName] = React.useState("")
  const [ctFiles, setCtFiles] = React.useState<File[]>(() => Array.from(initialFiles ?? []))
  const [blank, setBlank] = React.useState(false)
  const [segFile, setSegFile] = React.useState<File | null>(null)
  const [isImporting, setIsImporting] = React.useState(false)
  const [progress, setProgress] = React.useState<StreamingImportProgress | null>(null)
  const [error, setError] = React.useState<StudioDiagnosticError | null>(null)

  const abortRef = React.useRef<AbortController | null>(null)
  const importGenRef = React.useRef(0)

  React.useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  const segOnlyMode = Boolean(targetVolumeRef)

  const canSubmit =
    Boolean(client) &&
    Boolean(workspaceId) &&
    Boolean(selectedProjectId) &&
    !isImporting &&
    (segOnlyMode ? Boolean(segFile || (blank && targetGrid)) : ctFiles.length > 0)

  const runImport = async (event?: React.FormEvent) => {
    event?.preventDefault()
    if (!client || !workspaceId || !selectedProjectId) return

    const gen = ++importGenRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setIsImporting(true)
    setError(null)
    setProgress({
      phase: segOnlyMode ? "creating-seg-session" : "creating-ct-session",
      message: "正在初始化流式上传会话…",
    })

    try {
      const outcome = await streamUploadAndImport(client, {
        workspaceId,
        projectId: selectedProjectId,
        studyName: studyName.trim() || undefined,
        ctFiles: segOnlyMode ? [] : ctFiles,
        segFile: blank && segOnlyMode && targetGrid
          ? await blankMaskFile(targetGrid, controller.signal)
          : segFile,
        targetVolumeRef,
        signal: controller.signal,
        onProgress: (step) => {
          if (gen === importGenRef.current) {
            setProgress(step)
          }
        },
      })

      if (gen !== importGenRef.current || controller.signal.aborted) return

      await onImportSuccess(outcome)
      if (gen !== importGenRef.current) return

      setCtFiles([])
      setSegFile(null)
      setStudyName("")
      setProgress(null)
      setIsImporting(false)
      onOpenChange(false)
    } catch (err) {
      if (gen !== importGenRef.current || controller.signal.aborted) {
        setIsImporting(false)
        return
      }
      setError(
        toStudioDiagnosticError(
          err,
          "影像导入失败，原项目状态未被修改，可检查文件后重试或返回原项目。",
        ),
      )
      setIsImporting(false)
    }
  }

  const handleReturnToProject = () => {
    abortRef.current?.abort()
    setIsImporting(false)
    setError(null)
    const originProject = selectedProjectId || defaultProjectId
    onOpenChange(false)
    if (originProject) {
      onReturnToProject(originProject)
    }
  }

  return (
    <StudioDialog
      open
      onOpenChange={(next) => {
        if (!next && isImporting) {
          abortRef.current?.abort()
          setIsImporting(false)
        }
        onOpenChange(next)
      }}
      title={segOnlyMode ? "导入匹配分割 (SEG / NIfTI Mask)" : "流式上传并导入影像检查"}
      description={
        segOnlyMode && targetVolumeRef
          ? `为目标体数据 ${targetVolumeName ?? formatArtifactRef(targetVolumeRef)} (${formatArtifactRef(targetVolumeRef)}) 流式上传并配对分割。`
          : "通过 Core POST /v1/uploads 流式暂存 DICOM CT 序列（或 NIfTI）及可选匹配 DICOM SEG，随后由 Core 正式验证几何并入库。"
      }
      testId="import-dialog"
      maxWidthClassName="max-w-xl"
    >
      <form onSubmit={(e) => void runImport(e)} className="flex flex-col gap-4">
        {/* Project Scope Selector */}
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="import-project-select"
            className="text-xs font-medium text-foreground"
          >
            目标研究项目
          </label>
          <select
            id="import-project-select"
            data-testid="import-project-select"
            value={selectedProjectId}
            disabled={isImporting || segOnlyMode || projects.length === 0}
            onChange={(e) => setSelectedProjectId(e.target.value)}
            className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-60"
          >
            {projects.map((proj) => (
              <option key={proj.projectId} value={proj.projectId}>
                {proj.name} ({proj.projectId})
              </option>
            ))}
          </select>
        </div>

        {/* Study / Segmentation display name */}
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="import-study-name"
            className="text-xs font-medium text-foreground"
          >
            {segOnlyMode ? "分割名称（可选）" : "检查名称（可选）"}
          </label>
          <Input
            id="import-study-name"
            data-testid="import-study-name-input"
            placeholder={
              segOnlyMode
                ? "例如：CRLM-CT-1005 参考分割"
                : "例如：CRLM-CT-1005 肝脏 CT"
            }
            maxLength={120}
            value={studyName}
            onChange={(e) => setStudyName(e.target.value)}
            disabled={isImporting}
          />
        </div>

        {/* CT Files Input */}
        {!segOnlyMode ? (
          <div className="flex flex-col gap-2 rounded-xl border border-dashed border-border bg-muted/40 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                <FileUpIcon className="size-4 text-warm-clay" />
                <span>CT 序列文件（DICOM `.dcm` 多选 或 NIfTI `.nii/.nii.gz`）</span>
              </div>
              {ctFiles.length > 0 ? (
                <Badge variant="secondary" data-testid="import-ct-count">
                  已选 {ctFiles.length} 个文件
                </Badge>
              ) : null}
            </div>
            <input
              type="file"
              multiple
              accept=".dcm,.DCM,.nii,.nii.gz,.gz,application/dicom"
              disabled={isImporting}
              data-testid="import-ct-files-input"
              onChange={(event) => {
                const picked = Array.from(event.target.files ?? [])
                setCtFiles(picked)
                setError(null)
              }}
              className="block w-full cursor-pointer text-xs text-muted-foreground file:mr-3 file:rounded-md file:border file:border-border file:bg-background file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-foreground hover:file:bg-muted"
            />
          </div>
        ) : null}

        {/* Matching SEG File Input */}
        <div className="flex flex-col gap-2 rounded-xl border border-dashed border-border bg-muted/40 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <LayersIcon className="size-4 text-warm-clay" />
              <span>
                {segOnlyMode
                  ? "匹配分割文件（BINARY DICOM SEG `.dcm` 或 NIfTI 掩膜）"
                  : "匹配分割文件（可选：BINARY DICOM SEG `.dcm` 或 NIfTI 掩膜）"}
              </span>
            </div>
            {segFile && !blank ? (
              <Badge variant="secondary" data-testid="import-seg-selected">
                {segFile.name}
              </Badge>
            ) : null}
          </div>
          {segOnlyMode && targetGrid && (
            <Button type="button" variant={blank ? "default" : "outline"} size="sm"
              disabled={isImporting} aria-pressed={blank} data-testid="blank-mask-btn"
              onClick={() => { setBlank(!blank); setError(null) }}>
              {blank ? "已选空白分割 · 改用文件" : "按当前 CT 的网格创建空白分割"}
            </Button>
          )}
          <input
            hidden={blank}
            type="file"
            accept=".dcm,.DCM,.nii,.nii.gz,.gz,application/dicom"
            disabled={isImporting || blank}
            data-testid="import-seg-file-input"
            onChange={(event) => {
              const picked = event.target.files?.[0] ?? null
              setSegFile(picked)
              setError(null)
            }}
            className="block w-full cursor-pointer text-xs text-muted-foreground file:mr-3 file:rounded-md file:border file:border-border file:bg-background file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-foreground hover:file:bg-muted"
          />
        </div>

        {/* Live streaming upload / Core import progress */}
        {isImporting && progress ? (
          <div
            className="flex flex-col gap-2 rounded-xl border border-ring/30 bg-accent/60 px-4 py-3 text-xs text-accent-foreground"
            role="status"
            data-testid="import-progress"
          >
            <div className="flex items-center gap-2 font-medium">
              {progress.phase === "done" ? (
                <CheckCircle2Icon className="size-4" />
              ) : (
                <RefreshCwIcon className="size-4 animate-spin" />
              )}
              <span>{progress.message}</span>
            </div>
            {progress.totalCount ? (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-background/60">
                <div
                  className="h-full bg-brand-clay transition-all"
                  style={{
                    width: `${Math.round(((progress.uploadedCount ?? 0) / progress.totalCount) * 100)}%`,
                  }}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Explicit Failure Banner + Retry & Return to Project */}
        {error ? (
          <Alert variant="destructive" data-testid="import-error-alert">
            <div className="flex items-center gap-2">
              <AlertTriangleIcon className="size-4 shrink-0" />
              <AlertTitle>导入失败 ({error.code})</AlertTitle>
            </div>
            <AlertDescription className="mt-1">{error.message}</AlertDescription>
            {error.suggestions && error.suggestions.length > 0 ? (
              <p className="mt-1 text-[11px] opacity-85">
                建议：{error.suggestions[0]}
              </p>
            ) : null}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="default"
                onClick={() => void runImport()}
                data-testid="import-retry-btn"
              >
                <RefreshCwIcon data-icon="inline-start" />
                重试导入
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={handleReturnToProject}
                data-testid="import-return-project-btn"
              >
                <ArrowLeftIcon data-icon="inline-start" />
                返回原项目
              </Button>
            </div>
          </Alert>
        ) : null}

        <div className="flex items-center justify-between gap-2 pt-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleReturnToProject}
          >
            <ArrowLeftIcon data-icon="inline-start" />
            返回项目
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isImporting}
            >
              取消
            </Button>
            <Button
              type="submit"
              disabled={!canSubmit}
              data-agent-confirm="确认流式上传并导入选中的医学影像文件"
              data-testid="import-submit-btn"
            >
              {isImporting ? (
                <RefreshCwIcon data-icon="inline-start" className="animate-spin" />
              ) : (
                <FileUpIcon data-icon="inline-start" />
              )}
              {isImporting ? "正在流式导入…" : "开始流式上传并导入"}
            </Button>
          </div>
        </div>
      </form>
    </StudioDialog>
  )
}
