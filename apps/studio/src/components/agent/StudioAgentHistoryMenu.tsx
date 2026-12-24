import * as React from "react"
import type {
  StudioAgentSessionSearchMatch,
  StudioAgentSessionSummary,
} from "@medical-spatial/contracts"
import {
  BellRingIcon,
  CheckIcon,
  CornerDownRightIcon,
  DownloadIcon,
  GitForkIcon,
  MessageSquarePlusIcon,
  PencilIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

function formatRelativeTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ""
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000))
  if (diffMin < 1) return "刚刚"
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay} 天前`
}

interface SessionTreeNode {
  readonly session: StudioAgentSessionSummary
  readonly depth: number
}

function orderSessionsAsTree(
  sessions: readonly StudioAgentSessionSummary[],
): SessionTreeNode[] {
  const byId = new Map(sessions.map((item) => [item.sessionId, item]))
  const childrenByParent = new Map<string, StudioAgentSessionSummary[]>()
  const roots: StudioAgentSessionSummary[] = []

  for (const item of sessions) {
    const parentId = item.forkedFromSessionId
    if (parentId !== null && byId.has(parentId) && parentId !== item.sessionId) {
      const siblings = childrenByParent.get(parentId) ?? []
      siblings.push(item)
      childrenByParent.set(parentId, siblings)
    } else {
      roots.push(item)
    }
  }

  const ordered: SessionTreeNode[] = []
  const visited = new Set<string>()
  const visit = (item: StudioAgentSessionSummary, depth: number) => {
    if (visited.has(item.sessionId)) return
    visited.add(item.sessionId)
    ordered.push({ session: item, depth })
    for (const child of childrenByParent.get(item.sessionId) ?? []) {
      visit(child, Math.min(3, depth + 1))
    }
  }
  for (const root of roots) visit(root, 0)
  for (const item of sessions) {
    if (!visited.has(item.sessionId)) visit(item, 0)
  }
  return ordered
}

export interface StudioAgentHistoryMenuProps {
  readonly scopeSessions: readonly StudioAgentSessionSummary[]
  readonly allSessions: readonly StudioAgentSessionSummary[]
  readonly activeSessionId: string
  readonly isRunning: boolean
  readonly onSearch: (
    query: string,
    scopeMode: "scope" | "all",
  ) => Promise<readonly StudioAgentSessionSearchMatch[]>
  readonly onSelectSession: (sessionId: string) => void
  readonly onCreateSession: () => void
  readonly onRenameSession: (sessionId: string, title: string) => Promise<void> | void
  readonly onForkSession: (sessionId: string) => Promise<void> | void
  readonly onExportSession: (sessionId: string) => Promise<void> | void
  readonly onDeleteSession: (sessionId: string) => Promise<void> | void
  readonly onClose: () => void
}

/**
 * ClinMesh-aligned durable conversation history popover:
 * - Scope filter ("当前范围" vs "全部历史")
 * - Cross-session full-text search (title + message content)
 * - Parent/child branch tree indentation (`forkedFromSessionId`)
 * - Inline rename, fork, Markdown export, and non-blocking inline delete confirmation
 */
export function StudioAgentHistoryMenu({
  scopeSessions,
  allSessions,
  activeSessionId,
  isRunning,
  onSearch,
  onSelectSession,
  onCreateSession,
  onRenameSession,
  onForkSession,
  onExportSession,
  onDeleteSession,
  onClose,
}: StudioAgentHistoryMenuProps): React.JSX.Element {
  const [scopeMode, setScopeMode] = React.useState<"scope" | "all">("scope")
  const [searchInput, setSearchInput] = React.useState("")
  const [debouncedQuery, setDebouncedQuery] = React.useState("")
  const [searching, setSearching] = React.useState(false)
  const [searchHits, setSearchHits] = React.useState<
    readonly StudioAgentSessionSearchMatch[]
  >([])
  const [editingSessionId, setEditingSessionId] = React.useState<string | null>(null)
  const [renameDraft, setRenameDraft] = React.useState("")
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null)
  const [busyId, setBusyId] = React.useState<string | null>(null)

  React.useEffect(() => {
    const trimmed = searchInput.trim()
    if (!trimmed) {
      setDebouncedQuery("")
      setSearchHits([])
      setSearching(false)
      return
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 180)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  React.useEffect(() => {
    if (!debouncedQuery) return
    let cancelled = false
    setSearching(true)
    void onSearch(debouncedQuery, scopeMode)
      .then((hits) => {
        if (!cancelled) setSearchHits(hits)
      })
      .catch(() => {
        if (!cancelled) setSearchHits([])
      })
      .finally(() => {
        if (!cancelled) setSearching(false)
      })
    return () => {
      cancelled = true
    }
  }, [debouncedQuery, scopeMode, onSearch])

  const displayedSessions = scopeMode === "scope" ? scopeSessions : allSessions
  const treeNodes = React.useMemo(
    () => orderSessionsAsTree(displayedSessions),
    [displayedSessions],
  )

  const commitRename = async (sessionId: string) => {
    const clean = renameDraft.trim()
    setEditingSessionId(null)
    if (!clean) return
    setBusyId(sessionId)
    try {
      await onRenameSession(sessionId, clean)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div
      data-testid="agent-history-popover"
      className="absolute top-[46px] left-2 z-40 w-[332px] max-w-[calc(100%-16px)] rounded-xl border border-border bg-popover p-2 text-xs text-popover-foreground shadow-xl"
    >
      {/* Header */}
      <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-border/80 px-1 pb-2">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-foreground">历史对话与分支</span>
          <Badge variant="secondary" className="h-4 px-1.5 text-[10px] tabular-nums">
            {displayedSessions.length}
          </Badge>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={isRunning}
            data-testid="agent-history-new-btn"
            onClick={() => {
              onCreateSession()
              onClose()
            }}
            className="h-6 px-2 text-[11px]"
          >
            <MessageSquarePlusIcon className="mr-1 size-3" />
            新建
          </Button>
          <button
            type="button"
            aria-label="关闭历史菜单"
            onClick={onClose}
            className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Scope switcher */}
      <div className="mb-1.5 flex items-center gap-1 px-0.5">
        <button
          type="button"
          data-testid="agent-history-scope-current"
          onClick={() => setScopeMode("scope")}
          className={`flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
            scopeMode === "scope"
              ? "bg-selected-clay text-warm-clay"
              : "text-muted-foreground hover:bg-muted hover:text-foreground"
          }`}
        >
          当前范围 ({scopeSessions.length})
        </button>
        <button
          type="button"
          data-testid="agent-history-scope-all"
          onClick={() => setScopeMode("all")}
          className={`flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
            scopeMode === "all"
              ? "bg-selected-clay text-warm-clay"
              : "text-muted-foreground hover:bg-muted hover:text-foreground"
          }`}
        >
          全部历史 ({allSessions.length})
        </button>
      </div>

      {/* Full-text search input */}
      <div className="relative mb-1.5 flex items-center px-0.5">
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
        />
        <Input
          aria-label="跨会话全文检索历史对话"
          data-testid="agent-history-search-input"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          placeholder="搜索标题或历史对话内容…"
          className="h-7 pr-7 pl-7 text-xs"
        />
        {searchInput.length > 0 ? (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              setSearchInput("")
              setDebouncedQuery("")
              setSearchHits([])
            }}
            className="absolute right-2 rounded p-0.5 text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        ) : null}
      </div>

      {/* Search results or tree list */}
      {debouncedQuery.length > 0 ? (
        <div className="max-h-72 space-y-1 overflow-y-auto pr-0.5">
          {searching ? (
            <p className="px-2 py-5 text-center text-[11px] text-muted-foreground">
              正在检索历史对话…
            </p>
          ) : searchHits.length === 0 ? (
            <p className="px-2 py-5 text-center text-[11px] text-muted-foreground">
              未找到匹配的历史会话。
            </p>
          ) : (
            searchHits.map((hit) => (
              <button
                key={`${hit.session.sessionId}-${hit.matchedIn}`}
                type="button"
                data-testid="agent-history-search-hit"
                onClick={() => {
                  onSelectSession(hit.session.sessionId)
                  onClose()
                }}
                className="flex w-full flex-col items-start gap-0.5 rounded-lg border border-border/70 px-2.5 py-1.5 text-left transition-colors hover:bg-muted"
              >
                <span className="flex w-full items-center justify-between gap-1.5">
                  <span className="truncate text-xs font-medium text-foreground">
                    {hit.session.title}
                  </span>
                  <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9.5px]">
                    {hit.matchedIn === "title" ? "标题" : "内容"}
                  </Badge>
                </span>
                <span className="line-clamp-2 w-full text-[10.5px] text-muted-foreground">
                  {hit.snippet}
                </span>
              </button>
            ))
          )}
        </div>
      ) : treeNodes.length === 0 ? (
        <p className="px-2 py-5 text-center text-[11px] text-muted-foreground">
          暂无已保存的历史会话，发送消息后将自动持久化到服务端。
        </p>
      ) : (
        <div className="max-h-72 space-y-1 overflow-y-auto pr-0.5">
          {treeNodes.map(({ session, depth }) => {
            const isActive = session.sessionId === activeSessionId
            const isEditing = editingSessionId === session.sessionId
            const isConfirmingDelete = confirmDeleteId === session.sessionId
            const isBusy = busyId === session.sessionId
            return (
              <div
                key={session.sessionId}
                data-testid={`agent-history-item-${session.sessionId}`}
                style={{ paddingLeft: depth > 0 ? `${depth * 12}px` : undefined }}
                className="group"
              >
                <div
                  className={`flex flex-col gap-1 rounded-lg border px-2 py-1.5 transition-colors ${
                    isActive
                      ? "border-brand-clay/60 bg-selected-clay/70"
                      : "border-transparent hover:border-border/70 hover:bg-muted/60"
                  }`}
                >
                  {isEditing ? (
                    <div className="flex items-center gap-1">
                      <Input
                        autoFocus
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            void commitRename(session.sessionId)
                          } else if (e.key === "Escape") {
                            setEditingSessionId(null)
                          }
                        }}
                        className="h-6 flex-1 text-xs"
                      />
                      <button
                        type="button"
                        aria-label="保存标题"
                        onClick={() => void commitRename(session.sessionId)}
                        className="rounded p-1 text-emerald-600 hover:bg-muted"
                      >
                        <CheckIcon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="取消重命名"
                        onClick={() => setEditingSessionId(null)}
                        className="rounded p-1 text-muted-foreground hover:bg-muted"
                      >
                        <XIcon className="size-3.5" />
                      </button>
                    </div>
                  ) : isConfirmingDelete ? (
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="truncate text-destructive">确认删除该会话？</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setConfirmDeleteId(null)}
                          className="h-5 px-1.5 text-[10px]"
                        >
                          取消
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive"
                          disabled={isBusy}
                          data-testid={`agent-history-confirm-delete-${session.sessionId}`}
                          onClick={async () => {
                            setBusyId(session.sessionId)
                            try {
                              await onDeleteSession(session.sessionId)
                            } finally {
                              setBusyId(null)
                              setConfirmDeleteId(null)
                            }
                          }}
                          className="h-5 px-1.5 text-[10px]"
                        >
                          删除
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            onSelectSession(session.sessionId)
                            onClose()
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1 text-left"
                        >
                          {depth > 0 ? (
                            <CornerDownRightIcon className="size-3 shrink-0 text-muted-foreground" />
                          ) : null}
                          <span
                            className={`truncate text-[11.5px] ${
                              isActive
                                ? "font-semibold text-warm-clay"
                                : "font-medium text-foreground"
                            }`}
                          >
                            {session.title}
                          </span>
                        </button>
                        <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
                          {session.pendingWakeCount > 0 ? (
                            <Badge
                              variant="outline"
                              title="来自 Open Artifacts 的待处理评论/Ask"
                              className="mr-0.5 h-4 border-amber-500/50 bg-amber-500/15 px-1 text-[9.5px] text-amber-700 dark:text-amber-300"
                            >
                              <BellRingIcon className="mr-0.5 size-2.5" />
                              {session.pendingWakeCount}
                            </Badge>
                          ) : null}
                          <button
                            type="button"
                            title="重命名"
                            aria-label={`重命名 ${session.title}`}
                            disabled={isBusy}
                            onClick={() => {
                              setConfirmDeleteId(null)
                              setEditingSessionId(session.sessionId)
                              setRenameDraft(session.title)
                            }}
                            className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                          >
                            <PencilIcon className="size-3" />
                          </button>
                          <button
                            type="button"
                            title="从此处创建分支 (Fork)"
                            aria-label={`分支 ${session.title}`}
                            disabled={isBusy || isRunning || session.turnCount === 0}
                            onClick={async () => {
                              setBusyId(session.sessionId)
                              try {
                                await onForkSession(session.sessionId)
                                onClose()
                              } finally {
                                setBusyId(null)
                              }
                            }}
                            className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-35"
                          >
                            <GitForkIcon className="size-3" />
                          </button>
                          <button
                            type="button"
                            title="导出 Markdown"
                            aria-label={`导出 ${session.title}`}
                            disabled={isBusy}
                            onClick={async () => {
                              setBusyId(session.sessionId)
                              try {
                                await onExportSession(session.sessionId)
                              } finally {
                                setBusyId(null)
                              }
                            }}
                            className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                          >
                            <DownloadIcon className="size-3" />
                          </button>
                          <button
                            type="button"
                            title="删除会话"
                            aria-label={`删除 ${session.title}`}
                            disabled={isBusy || (isActive && isRunning)}
                            onClick={() => {
                              setEditingSessionId(null)
                              setConfirmDeleteId(session.sessionId)
                            }}
                            className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-35"
                          >
                            <Trash2Icon className="size-3" />
                          </button>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectSession(session.sessionId)
                          onClose()
                        }}
                        className="flex w-full items-center justify-between gap-2 text-left text-[10px] text-muted-foreground"
                      >
                        <span className="truncate">
                          {session.lastMessagePreview || "（空对话）"}
                        </span>
                        <span className="shrink-0 tabular-nums opacity-80">
                          {session.turnCount} 轮 · {formatRelativeTime(session.updatedAt)}
                        </span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
