import * as React from "react"
import {
  ClockIcon,
  FolderIcon,
  ScanIcon,
  SearchIcon,
} from "lucide-react"
import type { ProjectSummary } from "@medical-spatial/contracts"
import { Badge } from "@/components/ui/badge"
import { StudioDialog } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  filterAuthorizedSearchResults,
  formatArtifactRef,
  studyStatusLabel,
} from "@/lib/studio-core"
import type {
  StudioRecentPosition,
  StudioStudyItem,
} from "@/lib/studio-types"

export interface GlobalSearchDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly authorizedProjects: readonly ProjectSummary[]
  readonly authorizedStudies: readonly StudioStudyItem[]
  readonly authorizedRecents: readonly StudioRecentPosition[]
  readonly onSelectProject: (projectId: string) => void
  readonly onSelectStudy: (study: StudioStudyItem, sliceIndex?: number) => void
  readonly onSelectRecent: (recent: StudioRecentPosition) => void
}

export function GlobalSearchDialog({
  open,
  onOpenChange,
  authorizedProjects,
  authorizedStudies,
  authorizedRecents,
  onSelectProject,
  onSelectStudy,
  onSelectRecent,
}: GlobalSearchDialogProps) {
  if (!open) return null
  return (
    <GlobalSearchDialogInner
      onOpenChange={onOpenChange}
      authorizedProjects={authorizedProjects}
      authorizedStudies={authorizedStudies}
      authorizedRecents={authorizedRecents}
      onSelectProject={onSelectProject}
      onSelectStudy={onSelectStudy}
      onSelectRecent={onSelectRecent}
    />
  )
}

function GlobalSearchDialogInner({
  onOpenChange,
  authorizedProjects,
  authorizedStudies,
  authorizedRecents,
  onSelectProject,
  onSelectStudy,
  onSelectRecent,
}: Omit<GlobalSearchDialogProps, "open">) {
  const [query, setQuery] = React.useState("")
  const inputRef = React.useRef<HTMLInputElement | null>(null)

  React.useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const results = React.useMemo(
    () =>
      filterAuthorizedSearchResults(
        query,
        authorizedProjects,
        authorizedStudies,
        authorizedRecents,
      ),
    [query, authorizedProjects, authorizedStudies, authorizedRecents],
  )

  const totalMatches =
    results.recents.length + results.projects.length + results.studies.length

  const triggerFirstResult = () => {
    if (results.recents.length > 0) {
      onSelectRecent(results.recents[0])
      onOpenChange(false)
      return
    }
    if (results.studies.length > 0) {
      onSelectStudy(results.studies[0])
      onOpenChange(false)
      return
    }
    if (results.projects.length > 0) {
      onSelectProject(results.projects[0].projectId)
      onOpenChange(false)
    }
  }

  return (
    <StudioDialog
      open
      onOpenChange={onOpenChange}
      title="搜索授权工作空间"
      description="仅检索当前授权身份可访问的研究项目、检查影像与最近位置。"
      testId="global-search-dialog"
      maxWidthClassName="max-w-xl"
    >
      <div className="flex flex-col gap-3">
        <div className="relative flex items-center">
          <SearchIcon className="pointer-events-none absolute left-3 size-4 text-muted-foreground" />
          <Input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                triggerFirstResult()
              }
            }}
            placeholder="输入项目名、检查名、修订 ID 或状态进行筛选…"
            aria-label="搜索授权项目与检查"
            data-testid="global-search-input"
            className="pl-9"
          />
        </div>

        <div
          className="flex max-h-[52vh] flex-col gap-3 overflow-y-auto pr-1"
          data-testid="global-search-results"
        >
          {results.recents.length > 0 ? (
            <section className="flex flex-col gap-1">
              <div className="px-2 text-[11px] font-medium text-muted-foreground">
                最近位置 ({results.recents.length})
              </div>
              {results.recents.map((item) => (
                <button
                  key={`recent-${item.projectId}-${item.volumeId}`}
                  type="button"
                  data-testid={`search-recent-${item.projectId}-${item.volumeId}`}
                  onClick={() => {
                    onSelectRecent(item)
                    onOpenChange(false)
                  }}
                  className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ClockIcon className="size-4 shrink-0 text-warm-clay" />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium">{item.volumeName}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {item.projectName} · 第 {item.sliceIndex + 1} / {item.sliceCount} 层
                      </span>
                    </div>
                  </div>
                  <Badge variant="outline" className="shrink-0 font-mono text-[11px]">
                    返回原位
                  </Badge>
                </button>
              ))}
            </section>
          ) : null}

          {results.projects.length > 0 ? (
            <section className="flex flex-col gap-1">
              <div className="px-2 text-[11px] font-medium text-muted-foreground">
                授权研究项目 ({results.projects.length})
              </div>
              {results.projects.map((proj) => (
                <button
                  key={`proj-${proj.projectId}`}
                  type="button"
                  data-testid={`search-project-${proj.projectId}`}
                  onClick={() => {
                    onSelectProject(proj.projectId)
                    onOpenChange(false)
                  }}
                  className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <FolderIcon className="size-4 shrink-0 text-warm-clay" />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium">{proj.name}</span>
                      <span className="truncate font-mono text-[11px] text-muted-foreground">
                        {proj.projectId}
                      </span>
                    </div>
                  </div>
                  <Badge variant="secondary" className="shrink-0">
                    {proj.artifactCount} 资源
                  </Badge>
                </button>
              ))}
            </section>
          ) : null}

          {results.studies.length > 0 ? (
            <section className="flex flex-col gap-1">
              <div className="px-2 text-[11px] font-medium text-muted-foreground">
                授权检查与影像 ({results.studies.length})
              </div>
              {results.studies.map((study) => (
                <button
                  key={`study-${study.key}`}
                  type="button"
                  data-testid={`search-study-${study.projectId}-${study.volumeRef.id}`}
                  onClick={() => {
                    onSelectStudy(study)
                    onOpenChange(false)
                  }}
                  className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ScanIcon className="size-4 shrink-0 text-warm-clay" />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium">{study.name}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {study.projectName} · {study.sliceCount} 层 ·{" "}
                        {formatArtifactRef(study.volumeRef)}
                      </span>
                    </div>
                  </div>
                  <Badge variant="secondary" className="shrink-0">
                    {studyStatusLabel(study.status)}
                  </Badge>
                </button>
              ))}
            </section>
          ) : null}

          {totalMatches === 0 ? (
            <div
              className="py-10 text-center text-xs text-muted-foreground"
              data-testid="global-search-empty"
            >
              没有匹配的授权项目或检查。
            </div>
          ) : null}
        </div>
      </div>
    </StudioDialog>
  )
}
