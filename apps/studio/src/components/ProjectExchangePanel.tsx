import * as React from "react"
import {
  AlertTriangleIcon,
  ArchiveIcon,
  CheckCircle2Icon,
  DownloadIcon,
  ExternalLinkIcon,
  FileArchiveIcon,
  FileCheck2Icon,
  FolderUpIcon,
  PackageCheckIcon,
  ShieldAlertIcon,
  UploadIcon,
} from "lucide-react"
import type {
  ArtifactRef,
  ProjectImportOutput,
  ProjectImportProvenanceRecord,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { StudioDialog } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { formatArtifactRef } from "@/lib/studio-core"
import {
  type StudioExchangeError,
  type StudioExportHistoryItem,
  classifyExchangeError,
  downloadAuthorizedAssetFile,
  loadProjectImportProvenance,
  runProjectBundleImport,
  runProjectSnapshotExport,
  runRestrictedMeshExport,
  runRestrictedNiftiExport,
  runRestrictedSegExport,
  runSubmitImportedReferenceAsIs,
} from "@/lib/studio-exchange-controller"
import type { StudioFormalMeshRecord } from "@/lib/studio-spatial-controller"
import type { StudioSegmentationSummary } from "@/lib/studio-types"

export interface ProjectExchangePanelProps {
  readonly mode: "project" | "study"
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly projectName: string
  readonly initialProvenance?: ProjectImportProvenanceRecord | null
  readonly segmentations?: readonly StudioSegmentationSummary[]
  readonly activeSegmentationRef?: ArtifactRef | null
  readonly formalMeshes?: readonly StudioFormalMeshRecord[]
  readonly onOpenRestrictedImport?: () => void
  readonly onOpenProject?: (projectId: string) => void
  readonly onProjectImported?: (output: ProjectImportOutput) => Promise<void> | void
  readonly onSubmittedAsIsReview?: (reviewId: string) => Promise<void> | void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

/**
 * Reusable Imported Provenance Banner displaying BOTH `sourceApproved` AND `localPending`
 * clearly and simultaneously, with direct `review.submitAsIs` entry (MS-62 AC3).
 */
export function ImportedProjectProvenanceBanner({
  provenance,
  client,
  workspaceId,
  projectId,
  onSubmittedAsIsReview,
}: {
  readonly provenance: ProjectImportProvenanceRecord
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly onSubmittedAsIsReview?: (reviewId: string) => Promise<void> | void
}) {
  const [submittingRefKey, setSubmittingRefKey] = React.useState<string | null>(
    null,
  )
  const [submitSuccess, setSubmitSuccess] = React.useState<{
    readonly reviewId: string
    readonly candidateLabel: string
  } | null>(null)
  const [submitError, setSubmitError] = React.useState<StudioExchangeError | null>(
    null,
  )

  // B2 & B4: Per-project generation guard + AbortController + synchronous double-submit lock
  const scopeGenRef = React.useRef(0)
  const abortRef = React.useRef<AbortController | null>(null)
  const submittingLockRef = React.useRef<Set<string>>(new Set())

  React.useEffect(() => {
    const nextGen = ++scopeGenRef.current
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    submittingLockRef.current.clear()
    setSubmittingRefKey(null)
    setSubmitSuccess(null)
    setSubmitError(null)
    return () => {
      if (scopeGenRef.current === nextGen) {
        scopeGenRef.current += 1
      }
      ctrl.abort()
      submittingLockRef.current.clear()
    }
  }, [workspaceId, projectId])

  const sourceRefs = provenance.sourceReferenceRevisions
  const hasSourceApproved = sourceRefs.some((r) => r.sourceApprovedOnly)
  const hasLocalPending = sourceRefs.some(
    (r) => r.localApprovedHead === null,
  )

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 p-2.5 text-xs"
      data-testid="imported-provenance-banner"
      data-source-project-id={provenance.sourceProjectId}
      data-source-snapshot-id={provenance.sourceSnapshotId}
      data-source-approved={hasSourceApproved ? "true" : "false"}
      data-local-pending={hasLocalPending ? "true" : "false"}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <PackageCheckIcon className="size-4 text-warm-clay" />
          <span className="font-semibold text-foreground">
            离线导入项目副本
          </span>
          {hasSourceApproved ? (
            <Badge
              variant="secondary"
              className="h-5 border border-sky-500/40 bg-sky-500/15 px-1.5 text-[10px] text-sky-900 dark:text-sky-200"
              data-testid="provenance-source-approved-badge"
              data-provenance-status="sourceApproved"
            >
              来源已审 (sourceApproved)
            </Badge>
          ) : null}
          {hasLocalPending ? (
            <Badge
              variant="outline"
              className="h-5 border-amber-600/60 bg-amber-500/20 px-1.5 text-[10px] text-amber-950 dark:text-amber-200"
              data-testid="provenance-local-pending-badge"
              data-local-status="localPending"
              data-approved-head="null"
            >
              本地待认可 (localPending · approvedHead=null)
            </Badge>
          ) : (
            <Badge
              variant="default"
              className="h-5 px-1.5 text-[10px]"
              data-testid="provenance-local-approved-badge"
              data-local-status="localApproved"
            >
              本地已认可
            </Badge>
          )}
        </div>
        <span className="font-mono text-[10px] text-muted-foreground">
          来源 {provenance.sourceProjectId} · 快照 {provenance.sourceSnapshotId}
        </span>
      </div>

      <div className="font-mono text-[10px] text-muted-foreground">
        来源工作空间：{provenance.sourceWorkspaceId} · 清单摘要：
        {provenance.manifestDigestSha256.slice(0, 16)}… · 历史审核记录：
        {provenance.sourceReviews.length} 条（只读血缘）
      </div>

      {sourceRefs.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {sourceRefs.map((refItem) => {
            const localRef: ArtifactRef = {
              id: refItem.localArtifactId,
              revision: refItem.localRevision,
            }
            const refKey = formatArtifactRef(localRef)
            const isPendingLocal = refItem.localApprovedHead === null
            return (
              <div
                key={refItem.pkgRef}
                data-testid={`provenance-ref-row-${refItem.localArtifactId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-background/85 px-2 py-1.5"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-mono text-[11px] font-medium">
                    本地 {refKey} ← 来源 {refItem.sourceArtifactId}@
                    {refItem.sourceRevision}
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    来源审核人：{refItem.approvedBy} · 状态：{refItem.statusBadge}
                  </span>
                </div>
                {isPendingLocal ? (
                  <Button
                    type="button"
                    size="xs"
                    disabled={submittingRefKey === refKey}
                    data-agent-confirm="将导入的参考分割原样提交至本地人工审核队列"
                    data-testid="submit-as-is-review-btn"
                    onClick={async () => {
                      if (submittingLockRef.current.has(refKey)) return
                      submittingLockRef.current.add(refKey)
                      const reqGen = scopeGenRef.current
                      const signal = abortRef.current?.signal
                      setSubmittingRefKey(refKey)
                      setSubmitError(null)
                      try {
                        const out = await runSubmitImportedReferenceAsIs({
                          client,
                          workspaceId,
                          projectId,
                          candidate: localRef,
                          note: `原样提交本地审核 (${refKey})`,
                          signal,
                        })
                        if (reqGen !== scopeGenRef.current || signal?.aborted) {
                          return
                        }
                        setSubmitSuccess({
                          reviewId: out.reviewId,
                          candidateLabel: refKey,
                        })
                        await onSubmittedAsIsReview?.(out.reviewId)
                      } catch (err) {
                        if (reqGen !== scopeGenRef.current || signal?.aborted) {
                          return
                        }
                        setSubmitError(classifyExchangeError(err))
                      } finally {
                        submittingLockRef.current.delete(refKey)
                        if (reqGen === scopeGenRef.current && !signal?.aborted) {
                          setSubmittingRefKey(null)
                        }
                      }
                    }}
                  >
                    <FileCheck2Icon data-icon="inline-start" />
                    {submittingRefKey === refKey
                      ? "提交中…"
                      : "原样提交本地审核"}
                  </Button>
                ) : (
                  <Badge variant="default" className="h-5 text-[10px]">
                    已本地认可 ({formatArtifactRef(refItem.localApprovedHead!)})
                  </Badge>
                )}
              </div>
            )
          })}
        </div>
      ) : null}

      {submitSuccess ? (
        <div
          className="flex items-center gap-1.5 rounded bg-emerald-500/15 px-2 py-1 text-[11px] text-emerald-900 dark:text-emerald-200"
          data-testid="submit-as-is-success"
        >
          <CheckCircle2Icon className="size-3.5 shrink-0" />
          已提交本地待审请求 {submitSuccess.reviewId} ({submitSuccess.candidateLabel})，请在审核队列完成本地人工裁决。
        </div>
      ) : null}

      {submitError ? (
        <Alert variant="destructive" className="p-2 text-[11px]">
          <AlertTitle className="text-xs">{submitError.code}</AlertTitle>
          <AlertDescription>{submitError.message}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}

/**
 * Reusable `.msproj.tar` Project Bundle Import Form with duplicate-source prompt,
 * explicit `create_new_copy` repeat import, and safe corrupt-bundle rejection.
 */
export function ProjectBundleImporter({
  client,
  workspaceId,
  onOpenProject,
  onProjectImported,
}: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly onOpenProject?: (projectId: string) => void
  readonly onProjectImported?: (output: ProjectImportOutput) => Promise<void> | void
}) {
  const [selectedFile, setSelectedFile] = React.useState<File | null>(null)
  const [customProjectName, setCustomProjectName] = React.useState<string>("")
  const [isImporting, setIsImporting] = React.useState(false)
  const [importError, setImportError] = React.useState<StudioExchangeError | null>(
    null,
  )
  const [importSuccess, setImportSuccess] =
    React.useState<ProjectImportOutput | null>(null)

  // B2 & B4: Per-workspace generation guard + AbortController + synchronous double-submit lock
  const scopeGenRef = React.useRef(0)
  const abortRef = React.useRef<AbortController | null>(null)
  const importingLockRef = React.useRef(false)

  React.useEffect(() => {
    const nextGen = ++scopeGenRef.current
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    importingLockRef.current = false
    setSelectedFile(null)
    setCustomProjectName("")
    setIsImporting(false)
    setImportError(null)
    setImportSuccess(null)
    return () => {
      if (scopeGenRef.current === nextGen) {
        scopeGenRef.current += 1
      }
      ctrl.abort()
      importingLockRef.current = false
    }
  }, [workspaceId])

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null
    setSelectedFile(file)
    setImportError(null)
    setImportSuccess(null)
  }

  const executeImport = async (strategy: "prompt" | "create_new_copy") => {
    if (!selectedFile || importingLockRef.current) return
    importingLockRef.current = true
    const reqGen = scopeGenRef.current
    const signal = abortRef.current?.signal
    setIsImporting(true)
    setImportError(null)
    try {
      const out = await runProjectBundleImport({
        client,
        workspaceId,
        bundleBytes: selectedFile,
        ...(customProjectName.trim()
          ? { projectName: customProjectName.trim() }
          : {}),
        duplicateStrategy: strategy,
        signal,
      })
      if (reqGen !== scopeGenRef.current || signal?.aborted) {
        return
      }
      setImportSuccess(out)
      await onProjectImported?.(out)
    } catch (err) {
      if (reqGen !== scopeGenRef.current || signal?.aborted) {
        return
      }
      setImportError(classifyExchangeError(err))
    } finally {
      if (reqGen === scopeGenRef.current && !signal?.aborted) {
        importingLockRef.current = false
        setIsImporting(false)
      }
    }
  }

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border/80 bg-muted/30 p-2.5 text-xs"
      data-testid="project-bundle-importer"
    >
      <div className="flex items-center gap-1.5 font-semibold">
        <FolderUpIcon className="size-3.5 text-warm-clay" />
        导入离线项目包 (.msproj.tar)
      </div>
      <div className="flex flex-col gap-1.5">
        <input
          type="file"
          accept=".tar,.msproj.tar,application/x-msproj+tar"
          aria-label="选择项目包文件 (.msproj.tar)"
          data-testid="project-import-file-input"
          onChange={(e) => void handleFileChange(e)}
          className="block w-full cursor-pointer text-[11px] file:mr-2 file:rounded file:border file:border-border file:bg-background file:px-2 file:py-1 file:text-[11px]"
        />
        <Input
          aria-label="本地副本名称（可选）"
          data-testid="project-import-name-input"
          placeholder="可选：自定义本地副本名称"
          value={customProjectName}
          onChange={(e) => setCustomProjectName(e.target.value)}
          className="h-7 text-xs"
        />
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            disabled={!selectedFile || isImporting}
            data-agent-confirm="导入离线项目快照并在当前工作空间创建本地副本"
            data-testid="project-import-submit-btn"
            onClick={() => void executeImport("prompt")}
          >
            <UploadIcon data-icon="inline-start" />
            {isImporting ? "校验并导入中…" : "导入项目快照"}
          </Button>
          {selectedFile ? (
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {selectedFile.name} ({formatBytes(selectedFile.size)})
            </span>
          ) : null}
        </div>
      </div>

      {/* Duplicate Import Source Prompt -> Open existing OR Create independent new copy */}
      {importError?.duplicateDetected ? (
        <Alert
          className="border-amber-500/60 bg-amber-500/15 p-2.5 text-xs"
          data-testid="project-import-duplicate-banner"
        >
          <div className="flex items-center gap-1.5">
            <AlertTriangleIcon className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
            <AlertTitle className="text-xs font-semibold">
              检测到重复来源快照 ({importError.code})
            </AlertTitle>
          </div>
          <AlertDescription className="mt-1 flex flex-col gap-2 text-[11px]">
            <span>{importError.message}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {importError.existingProjectId && onOpenProject ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="project-import-open-existing-btn"
                  onClick={() => onOpenProject(importError.existingProjectId!)}
                >
                  <ExternalLinkIcon data-icon="inline-start" />
                  打开已有副本 ({importError.existingProjectId})
                </Button>
              ) : null}
              <Button
                type="button"
                size="xs"
                disabled={isImporting}
                data-agent-confirm="忽略重复检测并创建独立的本地项目副本"
                data-testid="project-import-create-new-copy-btn"
                onClick={() => void executeImport("create_new_copy")}
              >
                <FileArchiveIcon data-icon="inline-start" />
                显式另建独立副本
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Corrupt/Tampered or Other Error — Explicit Safe Preservation */}
      {importError && !importError.duplicateDetected ? (
        <Alert
          variant="destructive"
          className="p-2.5 text-xs"
          data-testid="project-import-error"
          data-error-code={importError.code}
        >
          <div className="flex items-center gap-1.5">
            <ShieldAlertIcon className="size-4 shrink-0" />
            <AlertTitle className="text-xs font-semibold">
              项目包导入已中止 ({importError.code})
            </AlertTitle>
          </div>
          <AlertDescription className="mt-1 text-[11px]">
            <div>{importError.message}</div>
            {importError.suggestions.length > 0 ? (
              <ul className="mt-1 list-disc pl-4 text-[10px]">
                {importError.suggestions.map((s, idx) => (
                  <li key={idx}>{s}</li>
                ))}
              </ul>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Import Success Card */}
      {importSuccess ? (
        <div
          className="flex flex-col gap-1.5 rounded-md border border-emerald-500/50 bg-emerald-500/10 p-2 text-[11px]"
          data-testid="project-import-success"
          data-imported-project-id={importSuccess.projectId}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1 font-semibold text-emerald-900 dark:text-emerald-200">
              <CheckCircle2Icon className="size-3.5 shrink-0" />
              导入副本已创建：{importSuccess.projectName}
            </span>
            {onOpenProject ? (
              <Button
                type="button"
                size="xs"
                data-testid="project-import-open-new-btn"
                onClick={() => onOpenProject(importSuccess.projectId)}
              >
                打开导入副本
              </Button>
            ) : null}
          </div>
          <div className="font-mono text-[10px] text-muted-foreground">
            本地 ID：{importSuccess.projectId} ← 来源 {importSuccess.sourceProjectId} ·{" "}
            {importSuccess.counts.artifacts} 资源 / {importSuccess.counts.revisions} 修订 /{" "}
            {importSuccess.counts.comments} 空间评论
          </div>
          <div className="flex flex-wrap gap-1">
            {importSuccess.counts.sourceApprovedHeads > 0 ? (
              <Badge
                variant="secondary"
                className="h-5 px-1.5 text-[10px]"
                data-testid="import-result-source-approved"
              >
                来源已审 ({importSuccess.counts.sourceApprovedHeads})
              </Badge>
            ) : null}
            <Badge
              variant="outline"
              className="h-5 border-amber-500/60 bg-amber-500/15 px-1.5 text-[10px]"
              data-testid="import-result-local-pending"
            >
              本地待认可 (approvedHead=null)
            </Badge>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function ProjectImportDialog({
  open,
  onOpenChange,
  client,
  workspaceId,
  onOpenProject,
  onProjectImported,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly onOpenProject?: (projectId: string) => void
  readonly onProjectImported?: (output: ProjectImportOutput) => Promise<void> | void
}) {
  return (
    <StudioDialog
      open={open}
      onOpenChange={onOpenChange}
      title="导入离线项目快照 (.msproj.tar)"
      description="支持离线往返与重复导入。导入副本保留历史空间锚点与来源审核血缘，本地认可状态独立初始化为待认可。"
      testId="project-import-dialog"
    >
      <ProjectBundleImporter
        client={client}
        workspaceId={workspaceId}
        onOpenProject={(pid) => {
          onOpenChange(false)
          onOpenProject?.(pid)
        }}
        onProjectImported={onProjectImported}
      />
    </StudioDialog>
  )
}

export function ProjectExchangePanel({
  mode,
  client,
  workspaceId,
  projectId,
  projectName,
  initialProvenance = null,
  segmentations = [],
  activeSegmentationRef = null,
  formalMeshes = [],
  onOpenRestrictedImport,
  onOpenProject,
  onProjectImported,
  onSubmittedAsIsReview,
}: ProjectExchangePanelProps) {
  const [provenance, setProvenance] =
    React.useState<ProjectImportProvenanceRecord | null>(initialProvenance)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [exchangeError, setExchangeError] =
    React.useState<StudioExchangeError | null>(null)
  const [exportsHistory, setExportsHistory] = React.useState<
    readonly StudioExportHistoryItem[]
  >([])
  const [downloadingAssetId, setDownloadingAssetId] = React.useState<
    string | null
  >(null)

  const [selectedSegKey, setSelectedSegKey] = React.useState<string>("")
  const [selectedMeshKey, setSelectedMeshKey] = React.useState<string>("")

  // B2 & B4: Per-project generation guard + AbortController + synchronous action/download locks
  const scopeGenRef = React.useRef(0)
  const abortRef = React.useRef<AbortController | null>(null)
  const actionLockRef = React.useRef(false)
  const downloadLockRef = React.useRef<Set<string>>(new Set())

  React.useEffect(() => {
    const nextGen = ++scopeGenRef.current
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    actionLockRef.current = false
    downloadLockRef.current.clear()
    setBusyAction(null)
    setExchangeError(null)
    setExportsHistory([])
    setDownloadingAssetId(null)
    setSelectedSegKey("")
    setSelectedMeshKey("")
    return () => {
      if (scopeGenRef.current === nextGen) {
        scopeGenRef.current += 1
      }
      ctrl.abort()
      actionLockRef.current = false
      downloadLockRef.current.clear()
    }
  }, [workspaceId, projectId])

  // Sync provenance when prop updates or hydrate from Core if missing
  React.useEffect(() => {
    setProvenance(initialProvenance)
    const abort = new AbortController()
    void loadProjectImportProvenance({
      client,
      workspaceId,
      projectId,
      signal: abort.signal,
    }).then((loaded) => {
      if (!abort.signal.aborted && loaded !== null) {
        setProvenance(loaded)
      }
    })
    return () => abort.abort()
  }, [client, workspaceId, projectId, initialProvenance])

  const effectiveSegRef: ArtifactRef | null = React.useMemo(() => {
    if (selectedSegKey) {
      const matched = segmentations.find(
        (s) => formatArtifactRef(s.ref) === selectedSegKey,
      )
      if (matched) return matched.ref
    }
    return activeSegmentationRef ?? segmentations[0]?.ref ?? null
  }, [selectedSegKey, segmentations, activeSegmentationRef])

  const effectiveMeshRef: ArtifactRef | null = React.useMemo(() => {
    if (selectedMeshKey) {
      const matched = formalMeshes.find((m) => m.key === selectedMeshKey)
      if (matched) return matched.meshRef
    }
    return formalMeshes[0]?.meshRef ?? null
  }, [selectedMeshKey, formalMeshes])

  const runAction = async (
    actionKey: string,
    fn: (signal: AbortSignal | undefined) => Promise<StudioExportHistoryItem>,
  ) => {
    if (actionLockRef.current) return
    actionLockRef.current = true
    const reqGen = scopeGenRef.current
    const signal = abortRef.current?.signal
    setBusyAction(actionKey)
    setExchangeError(null)
    try {
      const item = await fn(signal)
      if (reqGen !== scopeGenRef.current || signal?.aborted) {
        return
      }
      setExportsHistory((prev) => [
        item,
        ...prev.filter((existing) => existing.key !== item.key),
      ])
    } catch (err) {
      if (reqGen !== scopeGenRef.current || signal?.aborted) {
        return
      }
      setExchangeError(classifyExchangeError(err))
    } finally {
      if (reqGen === scopeGenRef.current && !signal?.aborted) {
        actionLockRef.current = false
        setBusyAction(null)
      }
    }
  }

  return (
    <section
      className="flex flex-col gap-2.5 rounded-lg border border-border/80 bg-card p-3"
      data-testid="project-exchange-panel"
      data-exchange-mode={mode}
      data-project-id={projectId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ArchiveIcon className="size-4 text-warm-clay" />
          <h2 className="text-sm font-semibold">
            {mode === "project" ? "项目迁移与受限交换" : "受限导出与项目快照"}
          </h2>
        </div>
        <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
          仅限科研用途 · 授权引用
        </Badge>
      </div>

      {/* Imported Project Provenance (sourceApproved + localPending simultaneously) */}
      {provenance ? (
        <ImportedProjectProvenanceBanner
          provenance={provenance}
          client={client}
          workspaceId={workspaceId}
          projectId={projectId}
          onSubmittedAsIsReview={onSubmittedAsIsReview}
        />
      ) : null}

      {/* Exchange Error Alert */}
      {exchangeError ? (
        <Alert
          variant="destructive"
          className="p-2.5 text-xs"
          data-testid="exchange-error-alert"
          data-error-code={exchangeError.code}
        >
          <div className="flex items-center gap-1.5">
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <AlertTitle className="text-xs font-semibold">
              {exchangeError.code}
            </AlertTitle>
          </div>
          <AlertDescription className="mt-1 text-[11px]">
            {exchangeError.message}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Restricted Segmentation / Mesh Export & Import */}
      <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">受限导出与导入</span>
          {onOpenRestrictedImport ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="exchange-restricted-import-btn"
              onClick={onOpenRestrictedImport}
            >
              <UploadIcon data-icon="inline-start" />
              受限导入影像/SEG
            </Button>
          ) : null}
        </div>

        {segmentations.length > 0 ? (
          <div className="flex flex-col gap-1">
            <label className="text-[10px] text-muted-foreground">
              导出分割修订 (segmentation@rev)
            </label>
            <select
              aria-label="选择导出分割修订"
              data-testid="exchange-seg-select"
              value={effectiveSegRef ? formatArtifactRef(effectiveSegRef) : ""}
              onChange={(e) => setSelectedSegKey(e.target.value)}
              className="h-7 rounded-md border border-input bg-background px-1.5 font-mono text-[11px]"
            >
              {activeSegmentationRef &&
              !segmentations.some(
                (s) =>
                  s.ref.id === activeSegmentationRef.id &&
                  s.ref.revision === activeSegmentationRef.revision,
              ) ? (
                <option value={formatArtifactRef(activeSegmentationRef)}>
                  当前修订 ({formatArtifactRef(activeSegmentationRef)})
                </option>
              ) : null}
              {segmentations.map((s) => (
                <option
                  key={formatArtifactRef(s.ref)}
                  value={formatArtifactRef(s.ref)}
                >
                  {s.name} ({formatArtifactRef(s.ref)})
                </option>
              ))}
            </select>
          </div>
        ) : null}

        {formalMeshes.length > 0 ? (
          <div className="flex flex-col gap-1">
            <label className="text-[10px] text-muted-foreground">
              导出正式 3D 表面 (mesh@rev)
            </label>
            <select
              aria-label="选择导出正式网格"
              data-testid="exchange-mesh-select"
              value={
                selectedMeshKey || (formalMeshes[0]?.key ?? "")
              }
              onChange={(e) => setSelectedMeshKey(e.target.value)}
              className="h-7 rounded-md border border-input bg-background px-1.5 font-mono text-[11px]"
            >
              {formalMeshes.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label} ({formatArtifactRef(m.meshRef)})
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div className="flex flex-wrap gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!effectiveSegRef || busyAction !== null}
            data-testid="export-nifti-btn"
            onClick={() => {
              if (!effectiveSegRef) return
              void runAction("nifti", (signal) =>
                runRestrictedNiftiExport({
                  client,
                  workspaceId,
                  projectId,
                  segmentation: effectiveSegRef,
                  compression: "gzip",
                  signal,
                }),
              )
            }}
          >
            <DownloadIcon data-icon="inline-start" />
            {busyAction === "nifti" ? "导出中…" : "导出 NIfTI"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!effectiveSegRef || busyAction !== null}
            data-testid="export-seg-btn"
            onClick={() => {
              if (!effectiveSegRef) return
              void runAction("seg", (signal) =>
                runRestrictedSegExport({
                  client,
                  workspaceId,
                  projectId,
                  segmentation: effectiveSegRef,
                  signal,
                }),
              )
            }}
          >
            <DownloadIcon data-icon="inline-start" />
            {busyAction === "seg" ? "导出中…" : "导出 DICOM-SEG"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!effectiveMeshRef || busyAction !== null}
            data-testid="export-mesh-btn"
            onClick={() => {
              if (!effectiveMeshRef) return
              void runAction("mesh", (signal) =>
                runRestrictedMeshExport({
                  client,
                  workspaceId,
                  projectId,
                  mesh: effectiveMeshRef,
                  signal,
                }),
              )
            }}
          >
            <DownloadIcon data-icon="inline-start" />
            {busyAction === "mesh" ? "导出中…" : "导出 3D 网格 (VTP)"}
          </Button>
        </div>
      </div>

      {/* Project Snapshot Export (.msproj.tar) */}
      <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col">
            <span className="font-semibold">项目完整快照导出 (.msproj.tar)</span>
            <span className="text-[10px] text-muted-foreground">
              打包项目「{projectName}」的全部固定修订、空间锚点、测量与来源血缘（不含凭据与在途任务）。
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={busyAction !== null}
            data-testid="project-export-snapshot-btn"
            onClick={() => {
              void runAction("project-snapshot", (signal) =>
                runProjectSnapshotExport({
                  client,
                  workspaceId,
                  projectId,
                  signal,
                }),
              )
            }}
          >
            <FileArchiveIcon data-icon="inline-start" />
            {busyAction === "project-snapshot" ? "打包快照中…" : "导出项目快照"}
          </Button>
        </div>
      </div>

      {/* Export Results & Authorized Downloads */}
      {exportsHistory.length > 0 ? (
        <div
          className="flex flex-col gap-2"
          data-testid="exchange-exports-list"
        >
          {exportsHistory.map((item) => (
            <div
              key={item.key}
              data-testid={`export-result-${item.kind}`}
              data-export-id={item.exportId}
              className="flex flex-col gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2 text-[11px]"
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-semibold text-foreground">
                  {item.summary}
                </span>
                {item.approvalStatusLabel ? (
                  <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                    {item.approvalStatusLabel}
                  </Badge>
                ) : null}
              </div>
              <div className="text-[10px] text-amber-900 dark:text-amber-300">
                {item.nonClinicalNotice}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {item.files.map((file) => (
                  <Button
                    key={file.assetId}
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={downloadingAssetId === file.assetId}
                    data-testid={`download-export-asset-${file.assetId}`}
                    data-export-filename={file.fileName}
                    onClick={async () => {
                      if (downloadLockRef.current.has(file.assetId)) return
                      downloadLockRef.current.add(file.assetId)
                      const reqGen = scopeGenRef.current
                      const signal = abortRef.current?.signal
                      setDownloadingAssetId(file.assetId)
                      try {
                        await downloadAuthorizedAssetFile({
                          client,
                          workspaceId,
                          projectId,
                          assetId: file.assetId,
                          fileName: file.fileName,
                          mediaType: file.mediaType,
                          signal,
                        })
                      } catch (err) {
                        if (reqGen !== scopeGenRef.current || signal?.aborted) {
                          return
                        }
                        setExchangeError(classifyExchangeError(err))
                      } finally {
                        downloadLockRef.current.delete(file.assetId)
                        if (reqGen === scopeGenRef.current && !signal?.aborted) {
                          setDownloadingAssetId(null)
                        }
                      }
                    }}
                  >
                    <DownloadIcon data-icon="inline-start" />
                    {file.fileName} ({formatBytes(file.byteLength)})
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {/* Offline Import & Repeat Duplicate Import (shown directly in Project Detail mode) */}
      {mode === "project" ? (
        <ProjectBundleImporter
          client={client}
          workspaceId={workspaceId}
          onOpenProject={onOpenProject}
          onProjectImported={onProjectImported}
        />
      ) : null}
    </section>
  )
}
