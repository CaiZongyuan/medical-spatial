import * as React from "react"
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  DatabaseIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderIcon,
  FolderPlusIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  ScanIcon,
  SearchIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TerminalIcon,
  UploadIcon,
} from "lucide-react"
import {
  type CasePackageCacheStatus,
  type CasePackageError,
  type CasePackageSummary,
  type ProjectCaseOrigin,
  type ProjectCaseSetupStatus,
  type ProjectSummary,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { cn } from "cn"
import {
  AiScriptDrawer,
  type AiScriptCaseItem,
  buildStudioAuthHeaders,
} from "@/components/AiScriptDrawer"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { StudioDialog } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import {
  formatArtifactRef,
  formatSpacingMm,
  isAbortError,
  studyStatusLabel,
} from "@/lib/studio-core"
import type {
  StudioConnectionConfig,
  StudioProjectDetail,
  StudioRecentPosition,
} from "@/lib/studio-types"

const DEFAULT_CASE_ID = "default-case-crlm-ct-1005"
const SYNTHETIC_CASE_ID = "synthetic-liver-phantom"

export type ResearchDirectoryFilter = "all" | "projects" | "cases" | "scripts"
export type CaseStartMode = "open-or-choose" | "create-new"

export interface ProjectCaseOriginMeta {
  readonly caseId: string
  readonly caseVersion: string | null
  readonly setupStatus: ProjectCaseSetupStatus | null
  readonly origin: ProjectCaseOrigin | null
}

type DirectorySelection =
  | { readonly kind: "project"; readonly id: string }
  | { readonly kind: "case"; readonly id: string }
  | { readonly kind: "script"; readonly id: string }

function readExplicitCaseOrigin(
  project: ProjectSummary,
): ProjectCaseOriginMeta | null {
  const origin = project.caseOrigin ?? null
  if (!origin) return null
  return {
    caseId: origin.caseId,
    caseVersion: origin.caseVersion,
    setupStatus: origin.setupStatus,
    origin,
  }
}

function isCaseSetupIncomplete(origin: ProjectCaseOrigin | null | undefined): boolean {
  return Boolean(origin && origin.setupStatus !== "ready")
}

function summarizeCompletedSetupSteps(origin: ProjectCaseOrigin): readonly string[] {
  const steps: string[] = ["项目已创建"]
  if (origin.volumeRef) steps.push("CT 已导入")
  if (origin.segmentationRef) steps.push("分割已导入")
  if (origin.sceneRef) steps.push("初始场景已保存")
  return steps
}

function caseSetupStatusLabel(status: ProjectCaseSetupStatus): string {
  switch (status) {
    case "failed":
      return "准备未完成"
    case "creating_project":
      return "正在创建项目"
    case "importing_ct":
      return "正在导入 CT"
    case "importing_seg":
      return "正在导入分割"
    case "initializing_scene":
      return "正在初始化场景"
    case "ready":
      return "已就绪"
  }
}

function projectMatchesCaseHeuristic(
  casePkg: CasePackageSummary,
  project: ProjectSummary,
  detail?: StudioProjectDetail | null,
): boolean {
  const haystack = [
    project.projectId,
    project.name,
    ...(detail?.studies.map((s) => s.name) ?? []),
  ]
    .join(" ")
    .toLowerCase()

  if (haystack.includes(casePkg.caseId.toLowerCase())) return true
  if (
    casePkg.patientId.length >= 6 &&
    haystack.includes(casePkg.patientId.toLowerCase())
  ) {
    return true
  }
  if (casePkg.isSynthetic && haystack.includes("合成体模")) return true
  return false
}

export function extractProjectCaseOrigin(
  project: ProjectSummary,
  detail?: StudioProjectDetail | null,
  knownCases: readonly CasePackageSummary[] = [],
): ProjectCaseOriginMeta | null {
  const explicit = readExplicitCaseOrigin(project)
  if (explicit) return explicit
  for (const pkg of knownCases) {
    if (projectMatchesCaseHeuristic(pkg, project, detail)) {
      return {
        caseId: pkg.caseId,
        caseVersion: pkg.caseVersion,
        setupStatus: null,
        origin: null,
      }
    }
  }
  return null
}

export function findMatchingCaseProjects(
  casePkg: CasePackageSummary,
  projects: readonly ProjectSummary[],
  projectDetails: Readonly<Record<string, StudioProjectDetail>>,
): readonly ProjectSummary[] {
  return projects.filter((project) => {
    const explicit = readExplicitCaseOrigin(project)
    if (explicit) {
      return explicit.caseId === casePkg.caseId
    }
    return projectMatchesCaseHeuristic(
      casePkg,
      project,
      projectDetails[project.projectId],
    )
  })
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`
  }
  return `${bytes} B`
}

function formatShortTimestamp(iso: string): string {
  try {
    const dt = new Date(iso)
    if (Number.isNaN(dt.getTime())) return iso
    return dt.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
  } catch {
    return iso
  }
}

function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href
    }
    return null
  } catch {
    return null
  }
}

function caseStatusBadge(pkg: CasePackageSummary): {
  readonly label: string
  readonly variant: "default" | "secondary" | "outline" | "destructive"
} {
  switch (pkg.cacheStatus) {
    case "ready":
      return {
        label: pkg.isSynthetic ? "离线可用" : "已就绪",
        variant: pkg.isSynthetic ? "secondary" : "default",
      }
    case "downloading":
      return {
        label: `下载中 ${Math.round(pkg.progress.percent)}%`,
        variant: "secondary",
      }
    case "verifying":
      return {
        label: `校验中 ${Math.round(pkg.progress.percent)}%`,
        variant: "secondary",
      }
    case "paused":
      return { label: "已暂停", variant: "outline" }
    case "corrupt":
      return { label: "缓存异常", variant: "destructive" }
    case "failed":
      return { label: "下载失败", variant: "destructive" }
    case "not_cached":
      return { label: "待准备", variant: "outline" }
  }
}

function seriesStepLabel(status: string): string {
  switch (status) {
    case "verified":
      return "已校验"
    case "verifying":
      return "校验中"
    case "downloading":
      return "下载中"
    case "downloaded":
      return "已下载"
    case "corrupt":
      return "校验异常"
    case "failed":
      return "失败"
    default:
      return "待处理"
  }
}

function sourceLabel(pkg: CasePackageSummary): string {
  if (pkg.isSynthetic || pkg.sourceKind === "synthetic-offline") {
    return "离线合成"
  }
  if (pkg.sourceKind === "bundled-offline-pack") {
    return "离线内置包"
  }
  return "TCIA 公开案例"
}

export interface CaseProjectChooserDialogProps {
  readonly open: boolean
  readonly casePkg: CasePackageSummary | null
  readonly matchingProjects: readonly ProjectSummary[]
  readonly projectDetails: Readonly<Record<string, StudioProjectDetail>>
  readonly readOnly?: boolean
  readonly starting?: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onContinueProject: (project: ProjectSummary) => void
  readonly onResumeCaseSetup?: (project: ProjectSummary) => void
  readonly onCreateNewResearch: (casePkg: CasePackageSummary) => void
}

export function CaseProjectChooserDialog({
  open,
  casePkg,
  matchingProjects,
  projectDetails,
  readOnly = false,
  starting = false,
  onOpenChange,
  onContinueProject,
  onResumeCaseSetup,
  onCreateNewResearch,
}: CaseProjectChooserDialogProps) {
  if (!open || !casePkg) return null

  const cacheUnavailable =
    !casePkg.isSynthetic &&
    (casePkg.cacheStatus === "failed" || casePkg.cacheStatus === "corrupt")
  const disableCreateNew = readOnly || starting || cacheUnavailable

  return (
    <StudioDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`${casePkg.patientId} · 已有研究项目`}
      description={`当前工作空间已有 ${matchingProjects.length} 个关联此案例的研究项目，可直接继续或基于原始案例新建独立研究。`}
      testId="case-project-chooser-dialog"
      maxWidthClassName="max-w-xl"
    >
      <div className="flex flex-col gap-2">
        <div
          className="overflow-hidden rounded-xl border border-border bg-card"
          data-testid="case-chooser-projects-list"
        >
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-muted-foreground">
                <th scope="col" className="px-3.5 py-2 font-medium">
                  名称
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  版本
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  最近修改
                </th>
                <th scope="col" className="px-3.5 py-2 text-right font-medium">
                  操作
                </th>
              </tr>
            </thead>
            <tbody>
              {matchingProjects.map((proj) => {
                const origin = extractProjectCaseOrigin(
                  proj,
                  projectDetails[proj.projectId],
                  [casePkg],
                )
                const versionLabel = origin?.caseVersion
                  ? `v${origin.caseVersion}`
                  : `v${casePkg.caseVersion}`
                const typedOrigin = proj.caseOrigin ?? null
                const incompleteSetup = isCaseSetupIncomplete(typedOrigin)
                return (
                  <tr
                    key={proj.projectId}
                    data-testid={`case-chooser-row-${proj.projectId}`}
                    className="border-t border-border first:border-t-0"
                  >
                    <td className="px-3.5 py-2.5 font-medium text-foreground">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <FolderIcon className="size-3.5 shrink-0 text-warm-clay" />
                        <span className="truncate">{proj.name}</span>
                        {incompleteSetup && typedOrigin ? (
                          <Badge
                            variant={
                              typedOrigin.setupStatus === "failed"
                                ? "destructive"
                                : "secondary"
                            }
                            className="text-[10px]"
                            data-testid={`case-chooser-incomplete-badge-${proj.projectId}`}
                          >
                            {caseSetupStatusLabel(typedOrigin.setupStatus)}
                          </Badge>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-muted-foreground">
                      {versionLabel}
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground">
                      {formatShortTimestamp(proj.updatedAt)}
                    </td>
                    <td className="px-3.5 py-2.5 text-right">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={incompleteSetup && readOnly}
                        data-testid={`case-chooser-continue-${proj.projectId}`}
                        data-incomplete-setup={incompleteSetup ? "true" : "false"}
                        onClick={() => {
                          onOpenChange(false)
                          if (incompleteSetup && onResumeCaseSetup) {
                            onResumeCaseSetup(proj)
                          } else {
                            onContinueProject(proj)
                          }
                        }}
                      >
                        {incompleteSetup ? "继续准备" : "继续"}
                        <ChevronRightIcon data-icon="inline-end" />
                      </Button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {cacheUnavailable ? (
          <p className="text-xs text-destructive" data-testid="case-chooser-cache-warning">
            原始案例缓存异常或未就绪，请先在详情栏重试下载，或直接继续上述已有研究。
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onOpenChange(false)}
        >
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={disableCreateNew}
          data-testid="case-chooser-create-new"
          onClick={() => {
            onOpenChange(false)
            onCreateNewResearch(casePkg)
          }}
        >
          <PlusIcon data-icon="inline-start" />
          从原始案例创建新研究
        </Button>
      </div>
    </StudioDialog>
  )
}

function DirectoryTableRow({
  rowRef,
  selected,
  testId,
  onSelect,
  onArrowMove,
  children,
}: {
  readonly rowRef: React.Ref<HTMLTableRowElement>
  readonly selected: boolean
  readonly testId: string
  readonly onSelect: () => void
  readonly onArrowMove: (direction: "up" | "down") => void
  readonly children: React.ReactNode
}) {
  return (
    <tr
      ref={rowRef}
      tabIndex={0}
      aria-current={selected ? "true" : undefined}
      data-selected={selected ? "true" : "false"}
      data-testid={testId}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === "ArrowDown") {
          event.preventDefault()
          onArrowMove("down")
        } else if (event.key === "ArrowUp") {
          event.preventDefault()
          onArrowMove("up")
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onSelect()
        }
      }}
      className={cn(
        "cursor-pointer border-t border-border transition-colors first:border-t-0 outline-none focus-visible:bg-selected-clay/70",
        selected ? "bg-selected-clay/80 text-foreground" : "hover:bg-muted/45",
      )}
    >
      {children}
    </tr>
  )
}

export interface ResearchDirectoryViewProps {
  readonly client: MedicalSpatialClient
  readonly connection: StudioConnectionConfig
  readonly workspaceId: string
  readonly workspaceName: string
  readonly projects: readonly ProjectSummary[]
  readonly projectDetails: Readonly<Record<string, StudioProjectDetail>>
  readonly recentStudies: readonly StudioRecentPosition[]
  readonly readOnly: boolean
  readonly fetchImpl?: typeof globalThis.fetch
  readonly activeFilter: ResearchDirectoryFilter
  readonly onFilterChange: (filter: ResearchDirectoryFilter) => void
  readonly onResumeProject: (project: ProjectSummary) => void
  readonly onResumeCaseSetup?: (project: ProjectSummary) => Promise<void> | void
  readonly resumingSetupProjectId?: string | null
  readonly caseStartStatus?: {
    readonly caseId: string
    readonly label: string
  } | null
  readonly onInspectProject: (project: ProjectSummary) => void
  readonly onStartCaseProject: (
    casePkg: CasePackageSummary,
    mode: CaseStartMode,
    options?: { readonly forceNewRequestKey?: boolean },
  ) => Promise<void> | void
  readonly onOpenCreateProject: () => void
  readonly onOpenImportData: () => void
  readonly onOpenImportBundle: () => void
  readonly onOpenAiModelsSettings: () => void
  readonly onOpenCaseStudy: (
    projectId: string,
    volumeId?: string | null,
  ) => Promise<void>
  readonly onWorkspaceMutated: () => Promise<void>
}

export function ResearchDirectoryView({
  client,
  connection,
  workspaceId,
  workspaceName,
  projects,
  projectDetails,
  recentStudies,
  readOnly,
  fetchImpl,
  activeFilter,
  onFilterChange,
  onResumeProject,
  onResumeCaseSetup,
  resumingSetupProjectId = null,
  caseStartStatus = null,
  onInspectProject,
  onStartCaseProject,
  onOpenCreateProject,
  onOpenImportData,
  onOpenImportBundle,
  onOpenAiModelsSettings,
  onOpenCaseStudy,
  onWorkspaceMutated,
}: ResearchDirectoryViewProps) {
  const fetchFn: typeof globalThis.fetch = React.useMemo(
    () => fetchImpl ?? ((...args) => globalThis.fetch(...args)),
    [fetchImpl],
  )
  const baseUrl = connection.baseUrl.replace(/\/+$/, "")
  const projectsHeadingId = React.useId()
  const casesHeadingId = React.useId()
  const scriptsHeadingId = React.useId()

  const [query, setQuery] = React.useState("")
  const [userSelection, setUserSelection] =
    React.useState<DirectorySelection | null>(null)
  const [casePackages, setCasePackages] = React.useState<
    readonly CasePackageSummary[]
  >([])
  const [loadingCases, setLoadingCases] = React.useState(true)
  const [aiScriptCases, setAiScriptCases] = React.useState<
    readonly AiScriptCaseItem[]
  >([])
  const [scriptsExpandedInAll, setScriptsExpandedInAll] = React.useState(false)
  const [drawerCaseId, setDrawerCaseId] = React.useState<string | null>(null)
  const [chooserCaseId, setChooserCaseId] = React.useState<string | null>(null)

  const [busyActionByCaseId, setBusyActionByCaseId] = React.useState<
    Readonly<Record<string, string>>
  >({})
  const [startingCaseId, setStartingCaseId] = React.useState<string | null>(
    null,
  )
  const [caseActionMessage, setCaseActionMessage] = React.useState<{
    readonly caseId: string
    readonly text: string
    readonly tone: "info" | "error"
  } | null>(null)
  const [projectActionError, setProjectActionError] = React.useState<{
    readonly projectId: string
    readonly text: string
  } | null>(null)
  const [localResumingProjectId, setLocalResumingProjectId] = React.useState<
    string | null
  >(null)
  const [verifyIssuesByCase, setVerifyIssuesByCase] = React.useState<
    Readonly<Record<string, readonly CasePackageError[]>>
  >({})

  const [previewObjectUrl, setPreviewObjectUrl] = React.useState<string | null>(
    null,
  )
  const [previewLoading, setPreviewLoading] = React.useState(false)
  const rowRefs = React.useRef<Map<string, HTMLTableRowElement>>(new Map())
  const casePollGenRef = React.useRef(0)
  const startingCaseRef = React.useRef<string | null>(null)
  const activeCaseActionsRef = React.useRef<Set<string>>(new Set())
  const activeResumeProjectsRef = React.useRef<Set<string>>(new Set())
  const actionAbortRef = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    const controller = new AbortController()
    actionAbortRef.current = controller
    const activeActions = activeCaseActionsRef.current
    const activeResumes = activeResumeProjectsRef.current
    return () => {
      controller.abort()
      activeActions.clear()
      activeResumes.clear()
      startingCaseRef.current = null
    }
  }, [client])

  const registerRowRef = React.useCallback(
    (key: string) => (el: HTMLTableRowElement | null) => {
      if (el) {
        rowRefs.current.set(key, el)
      } else {
        rowRefs.current.delete(key)
      }
    },
    [],
  )

  const clearVerifyIssues = React.useCallback((caseIds: readonly string[]) => {
    if (caseIds.length === 0) return
    setVerifyIssuesByCase((prev) => {
      let changed = false
      const next = { ...prev }
      for (const id of caseIds) {
        if (id in next) {
          delete next[id]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [])

  const loadCasePackages = React.useCallback(
    async (
      signal?: AbortSignal,
      options?: { readonly isBackgroundPoll?: boolean },
    ) => {
      const gen = ++casePollGenRef.current
      try {
        const res = await client.casePackages.list({ signal })
        if (signal?.aborted || gen !== casePollGenRef.current) return
        setCasePackages(res.items)
        const readyIds = res.items
          .filter((item) => item.cacheStatus === "ready")
          .map((item) => item.caseId)
        clearVerifyIssues(readyIds)
      } catch (err) {
        if (
          signal?.aborted ||
          isAbortError(err) ||
          gen !== casePollGenRef.current
        ) {
          return
        }
        // Preserve already-loaded catalog during transient poll failures instead of wiping the list
        if (!options?.isBackgroundPoll) {
          setCasePackages((prev) => (prev.length > 0 ? prev : []))
        }
      } finally {
        if (!signal?.aborted && gen === casePollGenRef.current) {
          setLoadingCases(false)
        }
      }
    },
    [clearVerifyIssues, client],
  )

  const loadAiScripts = React.useCallback(
    async (signal?: AbortSignal) => {
      try {
        const qs = workspaceId
          ? `?workspaceId=${encodeURIComponent(workspaceId)}`
          : ""
        const res = await fetchFn(`${baseUrl}/v1/cases/directory${qs}`, {
          headers: buildStudioAuthHeaders(connection),
          signal,
        })
        if (signal?.aborted) return
        if (!res.ok) {
          setAiScriptCases([])
          return
        }
        const body = (await res.json()) as {
          ok?: boolean
          data?: { enabled?: boolean; cases?: AiScriptCaseItem[] }
        }
        if (signal?.aborted) return
        if (body.ok && body.data?.enabled && Array.isArray(body.data.cases)) {
          setAiScriptCases(body.data.cases)
        } else {
          setAiScriptCases([])
        }
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) return
        // Optional script directory; never block the home view
      }
    },
    [baseUrl, connection, fetchFn, workspaceId],
  )

  React.useEffect(() => {
    const controller = new AbortController()
    setLoadingCases(true)
    void loadCasePackages(controller.signal, { isBackgroundPoll: false })
    void loadAiScripts(controller.signal)
    return () => controller.abort()
  }, [loadCasePackages, loadAiScripts])

  const hasActiveCaseTransfer = React.useMemo(
    () =>
      casePackages.some(
        (pkg) =>
          pkg.cacheStatus === "downloading" || pkg.cacheStatus === "verifying",
      ),
    [casePackages],
  )

  // Serialized background poll (next tick schedules only after previous fetch settles)
  React.useEffect(() => {
    if (!hasActiveCaseTransfer) return
    const controller = new AbortController()
    let timerId: number | null = null

    const scheduleNext = () => {
      if (controller.signal.aborted) return
      timerId = window.setTimeout(() => {
        void loadCasePackages(controller.signal, {
          isBackgroundPoll: true,
        }).finally(() => {
          scheduleNext()
        })
      }, 1200)
    }

    scheduleNext()
    return () => {
      controller.abort()
      if (timerId !== null) window.clearTimeout(timerId)
    }
  }, [hasActiveCaseTransfer, loadCasePackages])

  // Most recent accessible projects first (recent visit timestamp takes precedence over updatedAt)
  const recentByProjectId = React.useMemo(() => {
    const map = new Map<string, StudioRecentPosition>()
    for (const entry of recentStudies) {
      if (!map.has(entry.projectId)) {
        map.set(entry.projectId, entry)
      }
    }
    return map
  }, [recentStudies])

  const sortedProjects = React.useMemo(() => {
    return [...projects].sort((a, b) => {
      const aRecent = recentByProjectId.get(a.projectId)?.visitedAt ?? ""
      const bRecent = recentByProjectId.get(b.projectId)?.visitedAt ?? ""
      const aStamp = aRecent > a.updatedAt ? aRecent : a.updatedAt
      const bStamp = bRecent > b.updatedAt ? bRecent : b.updatedAt
      return bStamp.localeCompare(aStamp)
    })
  }, [projects, recentByProjectId])

  const projectOriginById = React.useMemo(() => {
    const map = new Map<string, ProjectCaseOriginMeta | null>()
    for (const proj of sortedProjects) {
      map.set(
        proj.projectId,
        extractProjectCaseOrigin(proj, projectDetails[proj.projectId], casePackages),
      )
    }
    return map
  }, [casePackages, projectDetails, sortedProjects])

  const matchingProjectsByCaseId = React.useMemo(() => {
    const map = new Map<string, readonly ProjectSummary[]>()
    for (const pkg of casePackages) {
      map.set(
        pkg.caseId,
        findMatchingCaseProjects(pkg, sortedProjects, projectDetails),
      )
    }
    return map
  }, [casePackages, projectDetails, sortedProjects])

  const normalizedQuery = query.trim().toLowerCase()

  const filteredProjects = React.useMemo(() => {
    if (!normalizedQuery) return sortedProjects
    return sortedProjects.filter((proj) => {
      const detail = projectDetails[proj.projectId]
      const origin = projectOriginById.get(proj.projectId) ?? null
      const haystack = [
        proj.name,
        proj.projectId,
        origin?.caseId ?? "",
        ...(detail?.studies.map((s) => `${s.name} ${s.modality}`) ?? []),
      ]
        .join(" ")
        .toLowerCase()
      return haystack.includes(normalizedQuery)
    })
  }, [normalizedQuery, projectDetails, projectOriginById, sortedProjects])

  const filteredCases = React.useMemo(() => {
    if (!normalizedQuery) return casePackages
    return casePackages.filter((pkg) => {
      const haystack = [
        pkg.displayName,
        pkg.caseId,
        pkg.patientId,
        pkg.organ,
        pkg.modality,
        pkg.attribution,
        pkg.licenseId,
        sourceLabel(pkg),
      ]
        .join(" ")
        .toLowerCase()
      return haystack.includes(normalizedQuery)
    })
  }, [casePackages, normalizedQuery])

  const filteredScripts = React.useMemo(() => {
    if (!normalizedQuery) return aiScriptCases
    return aiScriptCases.filter((item) => {
      const haystack = [
        item.title,
        item.id,
        item.organ,
        item.modality,
        item.source,
        item.summary,
        item.uvEnv,
      ]
        .join(" ")
        .toLowerCase()
      return haystack.includes(normalizedQuery)
    })
  }, [aiScriptCases, normalizedQuery])

  const showProjectsSection =
    activeFilter === "all" || activeFilter === "projects"
  const showCasesSection = activeFilter === "all" || activeFilter === "cases"
  const showScriptsSection =
    activeFilter === "scripts" ||
    (activeFilter === "all" && filteredScripts.length > 0)

  const scriptsOpen =
    activeFilter === "scripts" ||
    scriptsExpandedInAll ||
    (normalizedQuery.length > 0 &&
      filteredProjects.length === 0 &&
      filteredCases.length === 0 &&
      filteredScripts.length > 0)

  const visibleRowKeys = React.useMemo<readonly DirectorySelection[]>(() => {
    const rows: DirectorySelection[] = []
    if (showProjectsSection) {
      for (const p of filteredProjects) {
        rows.push({ kind: "project", id: p.projectId })
      }
    }
    if (showCasesSection) {
      for (const c of filteredCases) {
        rows.push({ kind: "case", id: c.caseId })
      }
    }
    if (showScriptsSection && scriptsOpen) {
      for (const s of filteredScripts) {
        rows.push({ kind: "script", id: s.id })
      }
    }
    return rows
  }, [
    filteredCases,
    filteredProjects,
    filteredScripts,
    scriptsOpen,
    showCasesSection,
    showProjectsSection,
    showScriptsSection,
  ])

  // Pure derived selection: respects explicit user selection when visible; otherwise selects most recent project or default CRLM-CT-1005.
  const effectiveSelection = React.useMemo<DirectorySelection | null>(() => {
    if (
      userSelection &&
      visibleRowKeys.some(
        (r) => r.kind === userSelection.kind && r.id === userSelection.id,
      )
    ) {
      return userSelection
    }
    if (showProjectsSection && filteredProjects.length > 0) {
      return { kind: "project", id: filteredProjects[0].projectId }
    }
    if (showCasesSection && filteredCases.length > 0) {
      const preferred =
        filteredCases.find((c) => c.caseId === DEFAULT_CASE_ID) ??
        filteredCases.find((c) => c.isDefault) ??
        filteredCases[0]
      return { kind: "case", id: preferred.caseId }
    }
    if (showScriptsSection && filteredScripts.length > 0) {
      return { kind: "script", id: filteredScripts[0].id }
    }
    return null
  }, [
    filteredCases,
    filteredProjects,
    filteredScripts,
    showCasesSection,
    showProjectsSection,
    showScriptsSection,
    userSelection,
    visibleRowKeys,
  ])

  const selectedProject =
    effectiveSelection?.kind === "project"
      ? (sortedProjects.find((p) => p.projectId === effectiveSelection.id) ??
        null)
      : null
  const selectedCase =
    effectiveSelection?.kind === "case"
      ? (casePackages.find((c) => c.caseId === effectiveSelection.id) ?? null)
      : null
  const selectedScript =
    effectiveSelection?.kind === "script"
      ? (aiScriptCases.find((s) => s.id === effectiveSelection.id) ?? null)
      : null

  // Fetch authenticated PNG preview via SDK whenever a CasePackage is selected, revoking previous object URL cleanly.
  React.useEffect(() => {
    if (!selectedCase) {
      setPreviewObjectUrl(null)
      setPreviewLoading(false)
      return
    }
    const controller = new AbortController()
    let createdUrl: string | null = null
    setPreviewLoading(true)
    setPreviewObjectUrl(null)

    void (async () => {
      try {
        const bytes = await client.casePackages.getPreview(
          selectedCase.caseId,
          selectedCase.caseVersion,
          { signal: controller.signal },
        )
        if (controller.signal.aborted || bytes.byteLength === 0) return
        if (typeof URL.createObjectURL === "function") {
          const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" })
          createdUrl = URL.createObjectURL(blob)
          setPreviewObjectUrl(createdUrl)
        }
      } catch {
        // Fallback placeholder handles missing or unauthorized previews cleanly
      } finally {
        if (!controller.signal.aborted) {
          setPreviewLoading(false)
        }
      }
    })()

    return () => {
      controller.abort()
      if (createdUrl && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(createdUrl)
      }
    }
  }, [client, selectedCase?.caseId, selectedCase?.caseVersion])

  const syntheticCase = React.useMemo(
    () =>
      casePackages.find((c) => c.caseId === SYNTHETIC_CASE_ID) ??
      casePackages.find((c) => c.isSynthetic) ??
      null,
    [casePackages],
  )

  const handleCaseAction = React.useCallback(
    async (
      pkg: CasePackageSummary,
      action: "prepare" | "pause" | "retry" | "verify",
    ) => {
      if (activeCaseActionsRef.current.has(pkg.caseId)) return
      const signal = actionAbortRef.current?.signal
      activeCaseActionsRef.current.add(pkg.caseId)
      setBusyActionByCaseId((prev) => ({ ...prev, [pkg.caseId]: action }))
      setCaseActionMessage(null)
      if (action === "prepare" || action === "retry") {
        clearVerifyIssues([pkg.caseId])
      }
      try {
        const out =
          action === "prepare"
            ? await client.casePackages.prepare(pkg.caseId, pkg.caseVersion, {
                signal,
              })
            : action === "pause"
              ? await client.casePackages.pause(pkg.caseId, pkg.caseVersion, {
                  signal,
                })
              : action === "retry"
                ? await client.casePackages.retry(pkg.caseId, pkg.caseVersion, {
                    ...(pkg.cacheStatus === "corrupt" ? { clean: true } : {}),
                    signal,
                  })
                : await client.casePackages.verify(
                    pkg.caseId,
                    pkg.caseVersion,
                    { signal },
                  )

        if (signal?.aborted) return
        casePollGenRef.current += 1
        setCasePackages((prev) =>
          prev.map((item) =>
            item.caseId === out.casePackage.caseId &&
            item.caseVersion === out.casePackage.caseVersion
              ? out.casePackage
              : item,
          ),
        )
        if (action === "verify") {
          const issues = out.verificationIssues ?? []
          setVerifyIssuesByCase((prev) => ({
            ...prev,
            [pkg.caseId]: issues,
          }))
          setCaseActionMessage({
            caseId: pkg.caseId,
            text:
              issues.length === 0
                ? "案例包文件与完整性校验通过。"
                : `校验发现 ${issues.length} 项异常，请重试下载。`,
            tone: issues.length === 0 ? "info" : "error",
          })
        } else if (out.casePackage.cacheStatus === "ready") {
          clearVerifyIssues([pkg.caseId])
        }
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) return
        setCaseActionMessage({
          caseId: pkg.caseId,
          text: sanitizePublicMessage(
            err instanceof Error ? err.message : String(err),
            "案例包操作失败，请稍后重试。",
          ),
          tone: "error",
        })
      } finally {
        activeCaseActionsRef.current.delete(pkg.caseId)
        if (!signal?.aborted) {
          setBusyActionByCaseId((prev) => {
            if (!(pkg.caseId in prev)) return prev
            const next = { ...prev }
            delete next[pkg.caseId]
            return next
          })
        }
      }
    },
    [clearVerifyIssues, client],
  )

  const runStartCaseProject = React.useCallback(
    async (
      pkg: CasePackageSummary,
      mode: CaseStartMode,
      options?: { readonly forceNewRequestKey?: boolean },
    ) => {
      if (startingCaseRef.current !== null) return
      const signal = actionAbortRef.current?.signal
      startingCaseRef.current = pkg.caseId
      setStartingCaseId(pkg.caseId)
      setCaseActionMessage(null)
      try {
        await onStartCaseProject(pkg, mode, options)
      } catch (err) {
        if (!signal?.aborted && !isAbortError(err)) {
          setCaseActionMessage({
            caseId: pkg.caseId,
            text: sanitizePublicMessage(
              err instanceof Error ? err.message : String(err),
              "创建研究项目失败，请稍后重试。",
            ),
            tone: "error",
          })
        }
      } finally {
        startingCaseRef.current = null
        if (!signal?.aborted) {
          setStartingCaseId(null)
        }
      }
    },
    [onStartCaseProject],
  )

  const runResumeCaseSetup = React.useCallback(
    async (proj: ProjectSummary) => {
      if (activeResumeProjectsRef.current.has(proj.projectId)) return
      const signal = actionAbortRef.current?.signal
      activeResumeProjectsRef.current.add(proj.projectId)
      setLocalResumingProjectId(proj.projectId)
      setProjectActionError((prev) =>
        prev?.projectId === proj.projectId ? null : prev,
      )
      setCaseActionMessage(null)
      try {
        if (onResumeCaseSetup) {
          await onResumeCaseSetup(proj)
        } else {
          onResumeProject(proj)
        }
      } catch (err) {
        if (!signal?.aborted && !isAbortError(err)) {
          const safeText = sanitizePublicMessage(
            err instanceof Error ? err.message : String(err),
            "继续准备失败，请检查案例状态后重试。",
          )
          setProjectActionError({
            projectId: proj.projectId,
            text: safeText,
          })
          if (proj.caseOrigin) {
            setCaseActionMessage({
              caseId: proj.caseOrigin.caseId,
              text: safeText,
              tone: "error",
            })
          }
        }
      } finally {
        activeResumeProjectsRef.current.delete(proj.projectId)
        if (!signal?.aborted) {
          setLocalResumingProjectId((cur) =>
            cur === proj.projectId ? null : cur,
          )
        }
      }
    },
    [onResumeCaseSetup, onResumeProject],
  )

  const handleSelectCaseCta = React.useCallback(
    async (pkg: CasePackageSummary) => {
      const matches = matchingProjectsByCaseId.get(pkg.caseId) ?? []
      if (matches.length > 0) {
        setChooserCaseId(pkg.caseId)
        return
      }
      await runStartCaseProject(pkg, "create-new")
    },
    [matchingProjectsByCaseId, runStartCaseProject],
  )

  const moveRowSelection = React.useCallback(
    (current: DirectorySelection, direction: "up" | "down") => {
      const idx = visibleRowKeys.findIndex(
        (r) => r.kind === current.kind && r.id === current.id,
      )
      if (idx < 0) return
      const nextIdx =
        direction === "down"
          ? Math.min(visibleRowKeys.length - 1, idx + 1)
          : Math.max(0, idx - 1)
      const next = visibleRowKeys[nextIdx]
      setUserSelection(next)
      rowRefs.current.get(`${next.kind}:${next.id}`)?.focus()
    },
    [visibleRowKeys],
  )

  const chooserCase = chooserCaseId
    ? (casePackages.find((c) => c.caseId === chooserCaseId) ?? null)
    : null
  const chooserMatchingProjects = chooserCase
    ? (matchingProjectsByCaseId.get(chooserCase.caseId) ?? [])
    : []
  const drawerCase = drawerCaseId
    ? (aiScriptCases.find((s) => s.id === drawerCaseId) ?? null)
    : null

  const filterPills: ReadonlyArray<{
    readonly id: ResearchDirectoryFilter
    readonly label: string
    readonly count: number
  }> = [
    {
      id: "all",
      label: "全部",
      count: projects.length + casePackages.length + aiScriptCases.length,
    },
    { id: "projects", label: "我的项目", count: projects.length },
    { id: "cases", label: "案例包", count: casePackages.length },
    { id: "scripts", label: "AI 脚本", count: aiScriptCases.length },
  ]

  const isSelected = (kind: DirectorySelection["kind"], id: string) =>
    effectiveSelection?.kind === kind && effectiveSelection.id === id

  const noSearchMatches =
    normalizedQuery.length > 0 &&
    filteredProjects.length === 0 &&
    filteredCases.length === 0 &&
    filteredScripts.length === 0

  return (
    <div
      className="mx-auto flex w-full max-w-[1220px] flex-col gap-5 px-6 py-6"
      data-testid="workbench-view"
    >
      <div
        className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(310px,34%)]"
        data-testid="research-directory-view"
      >
        {/* Left Column (1fr): Header, Search/Filter, Projects + Case Packages + AI Scripts */}
        <div className="flex min-w-0 flex-col gap-5">
          {/* Header + Compact Top-Right Actions */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <h1 className="text-2xl font-semibold tracking-tight">
                研究目录
              </h1>
              <p className="truncate text-xs text-muted-foreground">
                本地 Core 权威工作空间 · {workspaceName}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {projects.length > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={readOnly}
                  data-testid="workbench-import-btn"
                  onClick={onOpenImportData}
                >
                  <UploadIcon data-icon="inline-start" />
                  导入影像
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={readOnly}
                data-testid="workbench-import-bundle-btn"
                onClick={onOpenImportBundle}
              >
                <UploadIcon data-icon="inline-start" />
                导入项目包
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={readOnly}
                data-testid="workbench-create-project-btn"
                onClick={onOpenCreateProject}
              >
                <FolderPlusIcon data-icon="inline-start" />
                新建项目
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="directory-ai-settings-btn"
                onClick={onOpenAiModelsSettings}
              >
                <SettingsIcon data-icon="inline-start" />
                AI 模型设置
              </Button>
            </div>
          </div>

          {/* Search Bar + Filter Pills */}
          <div className="flex flex-col gap-3">
            <div className="relative flex items-center">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute left-3 size-4 text-muted-foreground"
              />
              <Input
                type="search"
                aria-label="搜索研究目录"
                placeholder="搜索项目名称、案例编号、部位或来源…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                data-testid="directory-search-input"
                className="pl-9"
              />
            </div>

            <div
              role="group"
              aria-label="目录筛选"
              className="flex flex-wrap items-center gap-1.5"
            >
              {filterPills.map((pill) => {
                const active = activeFilter === pill.id
                return (
                  <button
                    key={pill.id}
                    type="button"
                    aria-pressed={active}
                    data-testid={`directory-filter-${pill.id}`}
                    onClick={() => onFilterChange(pill.id)}
                    className={cn(
                      "inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs transition-colors outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40",
                      active
                        ? "border-brand-clay/45 bg-selected-clay font-semibold text-warm-clay"
                        : "border-border bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <span>{pill.label}</span>
                    <span className="font-mono text-[11px] opacity-75">
                      {pill.count}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {noSearchMatches ? (
            <div
              className="flex flex-col items-start gap-2 rounded-xl border border-dashed border-border bg-card px-5 py-6 text-sm"
              data-testid="directory-no-matches"
            >
              <span className="font-medium">没有匹配的研究项目或案例</span>
              <span className="text-xs text-muted-foreground">
                请尝试更换搜索词或切换上方筛选分类。
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  setQuery("")
                  onFilterChange("all")
                }}
              >
                清空筛选
              </Button>
            </div>
          ) : null}

          {/* Section 1: 我的研究项目 / 继续研究 */}
          {showProjectsSection && !noSearchMatches ? (
            <section
              className="flex flex-col gap-2.5"
              aria-labelledby={projectsHeadingId}
              data-testid="directory-projects-section"
            >
              <div className="flex items-center justify-between">
                <h2
                  id={projectsHeadingId}
                  className="text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                >
                  我的研究项目 / 继续研究
                </h2>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {filteredProjects.length} 项
                </span>
              </div>

              {projectActionError &&
              selectedProject?.projectId !== projectActionError.projectId ? (
                <p
                  data-testid="project-resume-setup-error"
                  className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-1.5 text-xs text-destructive"
                >
                  {projectActionError.text}
                </p>
              ) : null}

              {projects.length === 0 ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border bg-card px-4 py-3.5"
                  data-testid="workbench-empty-state"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-medium">
                      当前工作空间尚无研究项目
                    </span>
                    <span className="text-xs text-muted-foreground">
                      可从下方标准案例包开始独立研究，或直接新建项目 / 导入项目包。
                    </span>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="xs"
                      disabled={readOnly}
                      data-testid="empty-create-project-btn"
                      onClick={onOpenCreateProject}
                    >
                      <FolderPlusIcon data-icon="inline-start" />
                      新建项目
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={readOnly}
                      data-testid="empty-import-bundle-btn"
                      onClick={onOpenImportBundle}
                    >
                      <UploadIcon data-icon="inline-start" />
                      导入项目包
                    </Button>
                  </div>
                </div>
              ) : filteredProjects.length > 0 ? (
                <div
                  className="overflow-x-auto rounded-xl border border-border bg-card"
                  data-testid="workbench-projects-list"
                >
                  <table className="w-full border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
                        <th scope="col" className="px-4 py-2.5 font-medium">
                          项目名称
                        </th>
                        <th scope="col" className="px-3 py-2.5 font-medium">
                          状态与来源
                        </th>
                        <th
                          scope="col"
                          className="hidden px-3 py-2.5 font-medium sm:table-cell"
                        >
                          最近更新
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-2.5 text-right font-medium"
                        >
                          操作
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredProjects.map((proj) => {
                        const detail = projectDetails[proj.projectId]
                        const recent = recentByProjectId.get(proj.projectId)
                        const origin = projectOriginById.get(proj.projectId) ?? null
                        const typedOrigin = proj.caseOrigin ?? null
                        const incompleteSetup = isCaseSetupIncomplete(typedOrigin)
                        const isResumingThis = resumingSetupProjectId === proj.projectId
                        const studyCount = detail?.studies.length ?? 0
                        const draftCount = detail?.openDraftCount ?? 0
                        const primaryStudy = detail?.studies[0] ?? null
                        const selected = isSelected("project", proj.projectId)
                        return (
                          <DirectoryTableRow
                            key={proj.projectId}
                            rowRef={registerRowRef(`project:${proj.projectId}`)}
                            selected={selected}
                            testId={`directory-project-row-${proj.projectId}`}
                            onSelect={() =>
                              setUserSelection({
                                kind: "project",
                                id: proj.projectId,
                              })
                            }
                            onArrowMove={(dir) =>
                              moveRowSelection(
                                { kind: "project", id: proj.projectId },
                                dir,
                              )
                            }
                          >
                            <td className="max-w-[240px] px-4 py-3">
                              <div className="flex items-center gap-2.5">
                                <FolderIcon
                                  className={cn(
                                    "size-4 shrink-0",
                                    selected
                                      ? "text-warm-clay"
                                      : "text-muted-foreground",
                                  )}
                                />
                                <div className="flex min-w-0 flex-col">
                                  <span
                                    className="truncate font-medium"
                                    title={proj.name}
                                  >
                                    {proj.name}
                                  </span>
                                  <span className="truncate font-mono text-[11px] text-muted-foreground">
                                    {proj.projectId}
                                  </span>
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-3 text-xs">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {incompleteSetup && typedOrigin ? (
                                  <>
                                    <Badge
                                      variant={
                                        typedOrigin.setupStatus === "failed"
                                          ? "destructive"
                                          : "secondary"
                                      }
                                      className="text-[11px]"
                                      data-testid={`project-setup-status-${proj.projectId}`}
                                    >
                                      {caseSetupStatusLabel(typedOrigin.setupStatus)}
                                    </Badge>
                                    <span className="text-[11px] text-muted-foreground">
                                      {summarizeCompletedSetupSteps(typedOrigin).join(" · ")}
                                    </span>
                                  </>
                                ) : recent ? (
                                  <Badge variant="secondary" className="font-mono text-[11px]">
                                    第 {recent.sliceIndex + 1}/{recent.sliceCount} 层
                                  </Badge>
                                ) : primaryStudy ? (
                                  <Badge variant="outline" className="text-[11px]">
                                    {studyStatusLabel(primaryStudy.status)}
                                  </Badge>
                                ) : (
                                  <span className="text-muted-foreground">
                                    {studyCount} 项检查
                                  </span>
                                )}
                                {!incompleteSetup && draftCount > 0 ? (
                                  <Badge variant="outline" className="border-brand-clay/40 text-[11px] text-warm-clay">
                                    {draftCount} 草稿
                                  </Badge>
                                ) : null}
                                {origin ? (
                                  <Badge
                                    variant="outline"
                                    className="font-mono text-[10px]"
                                    data-testid={`project-origin-badge-${proj.projectId}`}
                                  >
                                    {origin.caseId === DEFAULT_CASE_ID
                                      ? "CRLM-CT-1005"
                                      : origin.caseId}
                                  </Badge>
                                ) : null}
                              </div>
                            </td>
                            <td className="hidden px-3 py-3 font-mono text-xs text-muted-foreground sm:table-cell">
                              {formatShortTimestamp(
                                recent?.visitedAt && recent.visitedAt > proj.updatedAt
                                  ? recent.visitedAt
                                  : proj.updatedAt,
                              )}
                            </td>
                            <td className="px-4 py-3 text-right">
                              {incompleteSetup ? (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant={selected ? "default" : "outline"}
                                  disabled={
                                    readOnly ||
                                    isResumingThis ||
                                    localResumingProjectId === proj.projectId
                                  }
                                  data-testid={`directory-project-resume-setup-${proj.projectId}`}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void runResumeCaseSetup(proj)
                                  }}
                                >
                                  {isResumingThis ||
                                  localResumingProjectId === proj.projectId
                                    ? "准备中…"
                                    : "继续准备"}
                                </Button>
                              ) : (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant={selected ? "default" : "outline"}
                                  data-testid={`directory-project-continue-${proj.projectId}`}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    onResumeProject(proj)
                                  }}
                                >
                                  继续
                                </Button>
                              )}
                            </td>
                          </DirectoryTableRow>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Section 2: 版本化标准案例包 */}
          {showCasesSection && !noSearchMatches ? (
            <section
              className="flex flex-col gap-2.5"
              aria-labelledby={casesHeadingId}
              data-testid="directory-cases-section"
            >
              <div className="flex items-center justify-between">
                <h2
                  id={casesHeadingId}
                  className="text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                >
                  版本化标准案例包
                </h2>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {filteredCases.length} 项
                </span>
              </div>

              {loadingCases && casePackages.length === 0 ? (
                <div className="flex flex-col gap-2">
                  <Skeleton className="h-14 rounded-xl" />
                  <Skeleton className="h-14 rounded-xl" />
                </div>
              ) : filteredCases.length > 0 ? (
                <div className="overflow-x-auto rounded-xl border border-border bg-card">
                  <table className="w-full border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
                        <th scope="col" className="px-4 py-2.5 font-medium">
                          案例名称
                        </th>
                        <th scope="col" className="px-3 py-2.5 font-medium">
                          规格与来源
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-2.5 text-right font-medium"
                        >
                          缓存状态
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredCases.map((pkg) => {
                        const selected = isSelected("case", pkg.caseId)
                        const badge = caseStatusBadge(pkg)
                        const matchedCount =
                          matchingProjectsByCaseId.get(pkg.caseId)?.length ?? 0
                        return (
                          <DirectoryTableRow
                            key={`${pkg.caseId}@${pkg.caseVersion}`}
                            rowRef={registerRowRef(`case:${pkg.caseId}`)}
                            selected={selected}
                            testId={`directory-case-row-${pkg.caseId}`}
                            onSelect={() =>
                              setUserSelection({ kind: "case", id: pkg.caseId })
                            }
                            onArrowMove={(dir) =>
                              moveRowSelection(
                                { kind: "case", id: pkg.caseId },
                                dir,
                              )
                            }
                          >
                            <td className="max-w-[260px] px-4 py-3">
                              <div className="flex items-center gap-2.5">
                                <DatabaseIcon
                                  className={cn(
                                    "size-4 shrink-0",
                                    selected
                                      ? "text-warm-clay"
                                      : "text-muted-foreground",
                                  )}
                                />
                                <div className="flex min-w-0 flex-col">
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className="truncate font-medium"
                                      title={pkg.displayName}
                                    >
                                      {pkg.displayName}
                                    </span>
                                    {pkg.isDefault ? (
                                      <Badge variant="outline" className="text-[10px]">
                                        默认
                                      </Badge>
                                    ) : null}
                                  </div>
                                  <span className="truncate font-mono text-[11px] text-muted-foreground">
                                    {pkg.patientId} · v{pkg.caseVersion}
                                  </span>
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-3 text-xs text-muted-foreground">
                              <div className="flex flex-col gap-0.5">
                                <span className="font-mono text-foreground">
                                  {pkg.counts.ctFiles} 层 · {pkg.counts.segmentCount} 对象 ·{" "}
                                  {formatByteSize(pkg.counts.totalBytes)}
                                </span>
                                <span className="truncate">
                                  {sourceLabel(pkg)} · {pkg.licenseId}
                                  {matchedCount > 0 ? ` · ${matchedCount} 个已有研究` : ""}
                                </span>
                              </div>
                            </td>
                            <td className="px-4 py-3 text-right">
                              <Badge
                                variant={badge.variant}
                                data-testid={`case-status-badge-${pkg.caseId}`}
                              >
                                {badge.label}
                              </Badge>
                            </td>
                          </DirectoryTableRow>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-border bg-card px-4 py-4 text-xs text-muted-foreground">
                  当前服务未返回版本化标准案例包。
                </div>
              )}
            </section>
          ) : null}

          {/* Section 3: AI 脚本案例 (from /v1/cases/directory; collapsible under 全部, direct under AI 脚本) */}
          {showScriptsSection && !noSearchMatches ? (
            <section
              className="flex flex-col gap-2.5"
              aria-labelledby={scriptsHeadingId}
              data-testid="directory-scripts-section"
            >
              {activeFilter === "all" ? (
                <h2 id={scriptsHeadingId} className="m-0">
                  <button
                    type="button"
                    aria-expanded={scriptsOpen}
                    data-testid="directory-scripts-collapse-toggle"
                    onClick={() => setScriptsExpandedInAll((prev) => !prev)}
                    className="flex w-full items-center justify-between rounded-lg px-1 py-1 text-left transition-colors hover:text-foreground"
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                      {scriptsOpen ? (
                        <ChevronDownIcon className="size-3.5" />
                      ) : (
                        <ChevronRightIcon className="size-3.5" />
                      )}
                      AI 脚本案例（按需运行）
                    </span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {filteredScripts.length} 项
                    </span>
                  </button>
                </h2>
              ) : (
                <div className="flex items-center justify-between">
                  <h2
                    id={scriptsHeadingId}
                    className="text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                  >
                    AI 脚本案例
                  </h2>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {filteredScripts.length} 项
                  </span>
                </div>
              )}

              {scriptsOpen ? (
                filteredScripts.length > 0 ? (
                  <div className="overflow-x-auto rounded-xl border border-border bg-card">
                    <table className="w-full border-collapse text-left text-sm">
                      <thead>
                        <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
                          <th scope="col" className="px-4 py-2.5 font-medium">
                            脚本案例
                          </th>
                          <th scope="col" className="px-3 py-2.5 font-medium">
                            环境与脚本
                          </th>
                          <th
                            scope="col"
                            className="px-4 py-2.5 text-right font-medium"
                          >
                            操作
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredScripts.map((item) => {
                          const selected = isSelected("script", item.id)
                          return (
                            <DirectoryTableRow
                              key={item.id}
                              rowRef={registerRowRef(`script:${item.id}`)}
                              selected={selected}
                              testId={`directory-script-row-${item.id}`}
                              onSelect={() =>
                                setUserSelection({ kind: "script", id: item.id })
                              }
                              onArrowMove={(dir) =>
                                moveRowSelection(
                                  { kind: "script", id: item.id },
                                  dir,
                                )
                              }
                            >
                              <td className="max-w-[260px] px-4 py-3">
                                <div className="flex items-center gap-2.5">
                                  <TerminalIcon
                                    className={cn(
                                      "size-4 shrink-0",
                                      selected
                                        ? "text-warm-clay"
                                        : "text-muted-foreground",
                                    )}
                                  />
                                  <div className="flex min-w-0 flex-col">
                                    <span
                                      className="truncate font-medium"
                                      title={item.title}
                                    >
                                      {item.title}
                                    </span>
                                    <span className="truncate text-xs text-muted-foreground">
                                      {item.organ} · {item.modality}
                                    </span>
                                  </div>
                                </div>
                              </td>
                              <td className="px-3 py-3 text-xs text-muted-foreground">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge variant="outline" className="font-mono text-[10px]">
                                    {item.uvEnv}
                                  </Badge>
                                  <span>{item.scripts.length} 个脚本</span>
                                  <Badge
                                    variant={item.studyReady ? "secondary" : "outline"}
                                    className="text-[10px]"
                                  >
                                    {item.studyReady ? "已就绪" : "待运行"}
                                  </Badge>
                                </div>
                              </td>
                              <td className="px-4 py-3 text-right">
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  data-testid={`directory-script-open-drawer-${item.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setUserSelection({
                                      kind: "script",
                                      id: item.id,
                                    })
                                    setDrawerCaseId(item.id)
                                  }}
                                >
                                  运行 / 查看
                                </Button>
                              </td>
                            </DirectoryTableRow>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-border bg-card px-4 py-4 text-xs text-muted-foreground">
                    当前服务未配置本地 AI 脚本目录（uv scripts）。
                  </div>
                )
              ) : null}
            </section>
          ) : null}
        </div>

        {/* Right Sticky Detail Panel (~34% width) */}
        <aside
          aria-label="条目详情"
          data-testid="directory-detail-panel"
          className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-xs lg:sticky lg:top-6"
        >
          {selectedCase ? (
            <CaseDetailContent
              pkg={selectedCase}
              previewObjectUrl={previewObjectUrl}
              previewLoading={previewLoading}
              matchingProjectCount={
                matchingProjectsByCaseId.get(selectedCase.caseId)?.length ?? 0
              }
              syntheticCase={syntheticCase}
              isBusy={Boolean(busyActionByCaseId[selectedCase.caseId])}
              starting={startingCaseId === selectedCase.caseId}
              startingLabel={
                caseStartStatus?.caseId === selectedCase.caseId
                  ? caseStartStatus.label
                  : null
              }
              readOnly={readOnly}
              actionMessage={
                caseActionMessage?.caseId === selectedCase.caseId
                  ? caseActionMessage
                  : null
              }
              verifyIssues={verifyIssuesByCase[selectedCase.caseId] ?? []}
              onCaseAction={handleCaseAction}
              onSelectSyntheticFallback={(fallbackPkg) => {
                setQuery("")
                if (activeFilter === "projects" || activeFilter === "scripts") {
                  onFilterChange("cases")
                }
                setUserSelection({ kind: "case", id: fallbackPkg.caseId })
              }}
              onStartCase={() => void handleSelectCaseCta(selectedCase)}
            />
          ) : selectedProject ? (
            <ProjectDetailContent
              project={selectedProject}
              detail={projectDetails[selectedProject.projectId] ?? null}
              recent={recentByProjectId.get(selectedProject.projectId) ?? null}
              origin={projectOriginById.get(selectedProject.projectId) ?? null}
              readOnly={readOnly}
              resumingSetup={
                resumingSetupProjectId === selectedProject.projectId ||
                localResumingProjectId === selectedProject.projectId
              }
              resumeSetupError={
                projectActionError?.projectId === selectedProject.projectId
                  ? projectActionError.text
                  : null
              }
              onResume={() => onResumeProject(selectedProject)}
              onResumeCaseSetup={() => void runResumeCaseSetup(selectedProject)}
              onInspect={() => onInspectProject(selectedProject)}
            />
          ) : selectedScript ? (
            <ScriptDetailContent
              item={selectedScript}
              onOpenDrawer={() => setDrawerCaseId(selectedScript.id)}
              onOpenStudy={() => {
                if (selectedScript.studioProjectId) {
                  void onOpenCaseStudy(
                    selectedScript.studioProjectId,
                    selectedScript.studioVolumeId,
                  )
                }
              }}
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-xs text-muted-foreground">
              <ScanIcon className="size-7 text-muted-foreground/60" />
              <span>选择左侧项目或案例查看详情</span>
            </div>
          )}
        </aside>
      </div>

      {/* Re-Select Case Modal */}
      <CaseProjectChooserDialog
        open={chooserCase !== null}
        casePkg={chooserCase}
        matchingProjects={chooserMatchingProjects}
        projectDetails={projectDetails}
        readOnly={readOnly}
        starting={chooserCase !== null && startingCaseId === chooserCase.caseId}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setChooserCaseId(null)
        }}
        onContinueProject={(proj) => onResumeProject(proj)}
        onResumeCaseSetup={(proj) => {
          void runResumeCaseSetup(proj)
        }}
        onCreateNewResearch={(pkg) => {
          void runStartCaseProject(pkg, "create-new", {
            forceNewRequestKey: true,
          })
        }}
      />

      {/* On-Demand Calm Slide-Over Drawer for AI uv Scripts & Logs */}
      <AiScriptDrawer
        open={drawerCase !== null}
        caseItem={drawerCase}
        connection={connection}
        workspaceId={workspaceId}
        readOnly={readOnly}
        fetchImpl={fetchImpl}
        onClose={() => setDrawerCaseId(null)}
        onOpenAiModelsSettings={onOpenAiModelsSettings}
        onOpenCaseStudy={onOpenCaseStudy}
        onWorkspaceMutated={onWorkspaceMutated}
        onScriptCompleted={() => loadAiScripts()}
      />
    </div>
  )
}

function CaseDetailContent({
  pkg,
  previewObjectUrl,
  previewLoading,
  matchingProjectCount,
  syntheticCase,
  isBusy,
  starting,
  startingLabel,
  readOnly,
  actionMessage,
  verifyIssues,
  onCaseAction,
  onSelectSyntheticFallback,
  onStartCase,
}: {
  readonly pkg: CasePackageSummary
  readonly previewObjectUrl: string | null
  readonly previewLoading: boolean
  readonly matchingProjectCount: number
  readonly syntheticCase: CasePackageSummary | null
  readonly isBusy: boolean
  readonly starting: boolean
  readonly startingLabel?: string | null
  readonly readOnly: boolean
  readonly actionMessage: {
    readonly text: string
    readonly tone: "info" | "error"
  } | null
  readonly verifyIssues: readonly CasePackageError[]
  readonly onCaseAction: (
    pkg: CasePackageSummary,
    action: "prepare" | "pause" | "retry" | "verify",
  ) => Promise<void>
  readonly onSelectSyntheticFallback: (fallbackPkg: CasePackageSummary) => void
  readonly onStartCase: () => void
}) {
  const badge = caseStatusBadge(pkg)
  const doiHref = safeHttpsUrl(pkg.doiUrl)
  const isErrorState: boolean =
    pkg.cacheStatus === "failed" || pkg.cacheStatus === "corrupt"
  const canStartCase =
    !readOnly &&
    !starting &&
    (matchingProjectCount > 0 || !isErrorState)

  return (
    <>
      {/* Neutral-dark (#0f1115) Preview Card */}
      <div className="relative flex h-[204px] w-full items-center justify-center overflow-hidden rounded-lg border border-medical-canvas-border bg-medical-canvas text-medical-canvas-fg">
        {previewObjectUrl ? (
          <img
            src={previewObjectUrl}
            alt={`${pkg.displayName} 预览`}
            data-testid="case-preview-image"
            className="h-full w-full object-contain"
          />
        ) : (
          <div
            className="flex flex-col items-center gap-2 px-4 text-center"
            data-testid="case-preview-placeholder"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 120 76"
              className="h-16 w-28 text-brand-clay/70"
            >
              <rect
                x="6"
                y="6"
                width="108"
                height="64"
                rx="8"
                fill="none"
                stroke="currentColor"
                strokeOpacity="0.3"
              />
              <ellipse
                cx="56"
                cy="40"
                rx="32"
                ry="21"
                fill="currentColor"
                fillOpacity="0.16"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <circle
                cx="66"
                cy="36"
                r="7"
                fill="#eab308"
                fillOpacity="0.65"
              />
            </svg>
            <span className="font-mono text-[11px] text-medical-canvas-muted">
              {previewLoading
                ? "正在加载预览…"
                : `${pkg.patientId} · ${pkg.modality}`}
            </span>
          </div>
        )}
        <span className="absolute top-2.5 left-2.5 rounded-md border border-white/15 bg-black/70 px-2 py-0.5 text-[11px] font-medium text-white">
          {pkg.isSynthetic ? "离线合成体模" : pkg.isDefault ? "默认标准案例" : `v${pkg.caseVersion}`}
        </span>
        <span className="absolute right-2.5 bottom-2.5 rounded-md bg-black/70 px-2 py-0.5 font-mono text-[11px] text-medical-canvas-fg">
          {pkg.counts.ctFiles} 层 · {pkg.counts.segmentCount} 对象
        </span>
      </div>

      {/* Title, Attribution & License */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-lg font-semibold tracking-tight">
              {pkg.displayName}
            </h2>
            <p className="font-mono text-xs text-muted-foreground">
              {pkg.patientId} · {pkg.modality} · {pkg.organ}
            </p>
          </div>
          <Badge variant={badge.variant}>{badge.label}</Badge>
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>{pkg.attribution}</span>
          <Badge variant="outline" className="font-mono text-[10px]">
            {pkg.licenseId}
          </Badge>
          {doiHref ? (
            <a
              href={doiHref}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-0.5 text-warm-clay underline underline-offset-2 hover:opacity-80"
            >
              DOI
              <ExternalLinkIcon className="size-3" />
            </a>
          ) : null}
        </div>

        <div
          className="flex flex-col gap-0.5 pt-1 text-xs"
          data-testid="case-available-tools"
        >
          <span className="font-medium text-muted-foreground">可用工具</span>
          <span className="text-foreground">
            联动阅片 · 三维重建预览 · 两点测距 · 分割统计
          </span>
        </div>
      </div>

      {/* Reference Metrics Summary */}
      {pkg.referenceMetrics.length > 0 ? (
        <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3">
          <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
            <span>参考分割指标（{pkg.referenceMetrics.length} 对象）</span>
            <span className="font-mono">
              {formatByteSize(pkg.counts.totalBytes)}
            </span>
          </div>
          <div
            className="grid grid-cols-1 gap-1 text-xs"
            data-testid="case-reference-metrics"
          >
            {pkg.referenceMetrics.map((metric) => (
              <div
                key={metric.segmentNumber}
                className="flex items-center justify-between gap-2"
              >
                <span className="truncate text-foreground">
                  #{metric.segmentNumber} {metric.label}
                </span>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {metric.volumeMl.toFixed(2)} mL
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Verified Series Progress & Lifecycle Controls */}
      <div
        className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/20 p-3"
        data-testid="case-series-progress"
      >
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium">缓存校验进度</span>
          <span className="font-mono text-muted-foreground">
            {Math.round(pkg.progress.percent)}% ({pkg.progress.verifiedFiles}/
            {pkg.progress.totalFiles})
          </span>
        </div>
        <div
          role="progressbar"
          aria-label="案例缓存进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pkg.progress.percent)}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-200",
              isErrorState ? "bg-destructive" : "bg-brand-clay",
            )}
            style={{
              width: `${Math.max(0, Math.min(100, pkg.progress.percent))}%`,
            }}
          />
        </div>

        <div className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          {pkg.progress.series.map((s) => (
            <div
              key={s.seriesKey}
              data-testid={`case-series-${s.seriesKey}`}
              className="flex items-center justify-between gap-2 font-mono"
            >
              <span className="uppercase">{s.seriesKey}</span>
              <span>
                {s.verifiedFileCount}/{s.expectedFileCount} ·{" "}
                {seriesStepLabel(s.status)}
              </span>
            </div>
          ))}
        </div>

        {!pkg.isSynthetic ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {renderLifecycleButtons(
              pkg.cacheStatus,
              isBusy || readOnly,
              (action) => void onCaseAction(pkg, action),
            )}
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <CheckCircle2Icon className="size-3.5 text-chart-3" />
            <span>本地确定性合成体模，断网环境立即可用。</span>
          </div>
        )}
      </div>

      {/* Offline / Corrupt Error Diagnostic + Synthetic Fallback */}
      {!pkg.isSynthetic && isErrorState ? (
        <Alert variant="destructive" data-testid="case-error-alert">
          <div className="flex items-center gap-1.5">
            <AlertTriangleIcon className="size-4 shrink-0" />
            <AlertTitle>
              {pkg.cacheStatus === "corrupt" ? "案例缓存校验异常" : "案例下载未完成"}
            </AlertTitle>
          </div>
          <AlertDescription className="mt-1 text-xs">
            {sanitizePublicMessage(
              pkg.lastError?.message ?? "",
              "无法获取或校验案例数据，请检查网络连接后重试，或切换离线合成体模体验。",
            )}
          </AlertDescription>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={isBusy || readOnly}
              data-testid="case-error-retry-btn"
              onClick={() => void onCaseAction(pkg, "retry")}
            >
              <RefreshCwIcon data-icon="inline-start" />
              重试下载
            </Button>
            {syntheticCase ? (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-testid="case-fallback-synthetic-btn"
                onClick={() => onSelectSyntheticFallback(syntheticCase)}
              >
                <SparklesIcon data-icon="inline-start" />
                使用离线合成体模开始体验
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}

      {actionMessage ? (
        <p
          data-testid="case-action-feedback"
          className={cn(
            "text-xs",
            actionMessage.tone === "error"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
        >
          {actionMessage.text}
        </p>
      ) : null}

      {verifyIssues.length > 0 ? (
        <div
          className="rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive"
          data-testid="case-verify-issues"
        >
          {verifyIssues.slice(0, 3).map((issue, idx) => (
            <div key={`${issue.code}-${idx}`}>
              {sanitizePublicMessage(issue.message, "缓存文件完整性不匹配")}
            </div>
          ))}
        </div>
      ) : null}

      <Separator />

      {/* Single Clear Primary CTA */}
      <Button
        type="button"
        size="lg"
        disabled={!canStartCase}
        data-testid="directory-primary-cta"
        className="w-full"
        onClick={onStartCase}
      >
        {starting ? (startingLabel ?? "正在准备研究项目…") : "选择案例"}
        <ArrowRightIcon data-icon="inline-end" />
      </Button>
    </>
  )
}

function renderLifecycleButtons(
  status: CasePackageCacheStatus,
  disabled: boolean,
  onAction: (action: "prepare" | "pause" | "retry" | "verify") => void,
) {
  switch (status) {
    case "not_cached":
      return (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          data-testid="case-action-prepare"
          onClick={() => onAction("prepare")}
        >
          <DownloadIcon data-icon="inline-start" />
          准备下载
        </Button>
      )
    case "downloading":
    case "verifying":
      return (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          data-testid="case-action-pause"
          onClick={() => onAction("pause")}
        >
          <PauseIcon data-icon="inline-start" />
          暂停
        </Button>
      )
    case "paused":
      return (
        <>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={disabled}
            data-testid="case-action-prepare"
            onClick={() => onAction("prepare")}
          >
            <PlayIcon data-icon="inline-start" />
            继续下载
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            data-testid="case-action-retry"
            onClick={() => onAction("retry")}
          >
            <RefreshCwIcon data-icon="inline-start" />
            重试
          </Button>
        </>
      )
    case "failed":
    case "corrupt":
      return (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          data-testid="case-action-retry"
          onClick={() => onAction("retry")}
        >
          <RefreshCwIcon data-icon="inline-start" />
          重试
        </Button>
      )
    case "ready":
      return (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={disabled}
          data-testid="case-action-verify"
          onClick={() => onAction("verify")}
        >
          <ShieldCheckIcon data-icon="inline-start" />
          校验
        </Button>
      )
  }
}

function ProjectDetailContent({
  project,
  detail,
  recent,
  origin,
  readOnly,
  resumingSetup,
  resumeSetupError,
  onResume,
  onResumeCaseSetup,
  onInspect,
}: {
  readonly project: ProjectSummary
  readonly detail: StudioProjectDetail | null
  readonly recent: StudioRecentPosition | null
  readonly origin: ProjectCaseOriginMeta | null
  readonly readOnly: boolean
  readonly resumingSetup: boolean
  readonly resumeSetupError?: string | null
  readonly onResume: () => void
  readonly onResumeCaseSetup?: () => void
  readonly onInspect: () => void
}) {
  const latestStudy =
    (recent
      ? detail?.studies.find((s) => s.volumeRef.id === recent.volumeId)
      : null) ??
    detail?.studies[0] ??
    null
  const typedOrigin = project.caseOrigin ?? null
  const incompleteSetup = isCaseSetupIncomplete(typedOrigin)

  return (
    <>
      <div className="relative flex h-[204px] w-full flex-col items-center justify-center gap-2 overflow-hidden rounded-lg border border-medical-canvas-border bg-medical-canvas px-4 text-center text-medical-canvas-fg">
        <ScanIcon className="size-8 text-brand-clay/85" />
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">
            {recent?.volumeName ?? latestStudy?.name ?? "尚未导入影像检查"}
          </span>
          <span className="font-mono text-[11px] text-medical-canvas-muted">
            {recent
              ? `${recent.volumeId}@${recent.volumeRevision} · 第 ${recent.sliceIndex + 1} / ${recent.sliceCount} 层`
              : latestStudy
                ? `${formatArtifactRef(latestStudy.volumeRef)} · ${latestStudy.sliceCount} 层`
                : `${project.artifactCount} 项项目资源`}
          </span>
        </div>
        <span className="absolute top-2.5 left-2.5 rounded-md border border-white/15 bg-black/70 px-2 py-0.5 text-[11px] text-white">
          研究项目
        </span>
      </div>

      <div className="flex flex-col gap-1">
        <h2 className="truncate text-lg font-semibold tracking-tight">
          {project.name}
        </h2>
        <p className="font-mono text-xs text-muted-foreground">
          {project.projectId} · 更新于 {formatShortTimestamp(project.updatedAt)}
        </p>
      </div>

      <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3 text-xs">
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground">检查数量</span>
          <span className="font-mono">{detail?.studies.length ?? 0} 项</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground">进行中草稿</span>
          <span className="font-mono">{detail?.openDraftCount ?? 0} 份</span>
        </div>
        {latestStudy ? (
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">体素间距</span>
            <span className="font-mono">
              {formatSpacingMm(latestStudy.spacingMm)}
            </span>
          </div>
        ) : null}
        {origin ? (
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">案例来源</span>
            <span className="font-mono">
              {origin.caseId}
              {origin.caseVersion ? ` v${origin.caseVersion}` : ""}
            </span>
          </div>
        ) : null}
      </div>

      {incompleteSetup && typedOrigin ? (
        <Alert
          variant={typedOrigin.setupStatus === "failed" ? "destructive" : "default"}
          data-testid={`project-setup-incomplete-alert-${project.projectId}`}
        >
          <div className="flex items-center gap-1.5">
            <AlertTriangleIcon className="size-4 shrink-0" />
            <AlertTitle className="text-xs">
              {caseSetupStatusLabel(typedOrigin.setupStatus)}
            </AlertTitle>
          </div>
          <AlertDescription className="mt-1 flex flex-col gap-1 text-xs">
            <span>
              已完成：{summarizeCompletedSetupSteps(typedOrigin).join(" → ")}
            </span>
            {typedOrigin.lastError ? (
              <span data-testid={`project-setup-error-${project.projectId}`}>
                {sanitizePublicMessage(
                  typedOrigin.lastError.message,
                  "上次案例导入未完成，请点击继续准备以复用已完成步骤。",
                )}
              </span>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {resumeSetupError ? (
        <p
          data-testid="project-resume-setup-error"
          className="text-xs text-destructive"
        >
          {resumeSetupError}
        </p>
      ) : null}

      <Separator />

      <div className="flex flex-col gap-2">
        {incompleteSetup ? (
          <Button
            type="button"
            size="lg"
            disabled={readOnly || resumingSetup}
            data-testid="directory-primary-cta"
            className="w-full"
            onClick={() => {
              if (onResumeCaseSetup) {
                onResumeCaseSetup()
              } else {
                onResume()
              }
            }}
          >
            {resumingSetup ? "正在继续准备…" : "继续准备"}
            <ArrowRightIcon data-icon="inline-end" />
          </Button>
        ) : (
          <Button
            type="button"
            size="lg"
            data-testid="directory-primary-cta"
            className="w-full"
            onClick={onResume}
          >
            继续研究
            <ArrowRightIcon data-icon="inline-end" />
          </Button>
        )}
        {latestStudy ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="directory-inspect-project-btn"
            className="w-full"
            onClick={onInspect}
          >
            查看项目详情
          </Button>
        ) : null}
      </div>
    </>
  )
}

function ScriptDetailContent({
  item,
  onOpenDrawer,
  onOpenStudy,
}: {
  readonly item: AiScriptCaseItem
  readonly onOpenDrawer: () => void
  readonly onOpenStudy: () => void
}) {
  return (
    <>
      <div className="relative flex h-[204px] w-full flex-col items-center justify-center gap-2 overflow-hidden rounded-lg border border-medical-canvas-border bg-medical-canvas px-4 text-center text-medical-canvas-fg">
        <TerminalIcon className="size-8 text-brand-clay/85" />
        <span className="text-sm font-medium">{item.title}</span>
        <span className="font-mono text-[11px] text-medical-canvas-muted">
          {item.uvEnv} · {item.scripts.length} 个按需 uv 脚本
        </span>
        <span className="absolute top-2.5 left-2.5 rounded-md border border-white/15 bg-black/70 px-2 py-0.5 text-[11px] text-white">
          AI 脚本案例
        </span>
      </div>

      <div className="flex flex-col gap-1">
        <h2 className="truncate text-lg font-semibold tracking-tight">
          {item.title}
        </h2>
        <p className="text-xs text-muted-foreground">
          {item.modality} · {item.organ} · {item.source}
        </p>
        <p className="pt-1 text-xs leading-relaxed text-muted-foreground">
          {item.summary}
        </p>
      </div>

      <div className="flex flex-col gap-1 rounded-lg border border-border bg-muted/30 p-3 text-xs">
        <span className="font-medium text-muted-foreground">包含脚本</span>
        {item.scripts.map((s) => (
          <div
            key={s.id}
            className="flex items-center justify-between gap-2 text-xs"
          >
            <span className="truncate">{s.label}</span>
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
              {s.stage}
            </span>
          </div>
        ))}
      </div>

      <Separator />

      <div className="flex flex-col gap-2">
        <Button
          type="button"
          size="lg"
          data-testid="directory-primary-cta"
          className="w-full"
          onClick={onOpenDrawer}
        >
          打开脚本与日志抽屉
          <ArrowRightIcon data-icon="inline-end" />
        </Button>
        {item.studyReady && item.studioProjectId ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full"
            onClick={onOpenStudy}
          >
            直接进入阅片与 3D
          </Button>
        ) : null}
      </div>
    </>
  )
}
