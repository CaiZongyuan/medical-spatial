import * as React from "react"
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  BotIcon,
  ChevronRightIcon,
  EyeIcon,
  FileCheck2Icon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  HistoryIcon,
  HomeIcon,
  LayersIcon,
  MoonIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  RefreshCwIcon,
  ScanIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  SunIcon,
  UploadIcon,
} from "lucide-react"
import {
  type ArtifactRef,
  type CasePackageSummary,
  type DraftRecord,
  type ProjectSummary,
  type ReviewRequestRecord,
  type WorkspaceResumeRecord,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { ConnectionDialog } from "@/components/ConnectionDialog"
import { CreateProjectDialog } from "@/components/CreateProjectDialog"
import { GlobalSearchDialog } from "@/components/GlobalSearchDialog"
import { ImportDialog } from "@/components/ImportDialog"
import {
  ProjectExchangePanel,
  ProjectImportDialog,
} from "@/components/ProjectExchangePanel"
import {
  type CaseStartMode,
  ResearchDirectoryView,
  type ResearchDirectoryFilter,
  findMatchingCaseProjects,
} from "@/components/ResearchDirectoryView"
import { ResearchHistoryView } from "@/components/ResearchHistoryView"
import {
  RecoveredCoreJobsBanner,
  WorkerRecoveryBanner,
} from "@/components/RuntimeDiagnosticsBanner"
import {
  StudyWorkspaceView,
  type StudyUnsavedGuardState,
} from "@/components/StudyWorkspaceView"
import {
  StudioClinMeshAgentSidebar,
  type StudioAgentExternalPrompt,
} from "@/components/StudioClinMeshAgentSidebar"
import { StudioAgentPresenceOverlay } from "@/components/agent/StudioAgentPresenceOverlay"
import type { OpenArtifactCardTarget } from "@/components/open-artifact/OpenArtifactCard"
import { OpenArtifactFrame } from "@/components/open-artifact/OpenArtifactFrame"
import { openOpenArtifact } from "@/lib/studio-open-artifact-api"
import { StudioSettingsView } from "@/components/settings/StudioSettingsView"
import type { StudioSettingsSectionId } from "@/components/settings/SettingsLayoutPrimitives"
import { useStudioSettings } from "@/lib/studio-settings-store"
import {
  applyBrandingToDocument,
  fetchStudioBranding,
  useStudioBranding,
} from "@/lib/studio-branding-store"
import { UnsavedLeaveDialog } from "@/components/UnsavedLeaveDialog"
import {
  type StudioAgentBridgeController,
  type StudioAgentPresenceState,
  type StudioAgentUiCommand,
  type StudioPlatformViewContext,
  type StudioUiCommandExecutionResult,
} from "@/lib/studio-agent-orchestration"
import { getStudioUiSdkAgent } from "@/ui-bridge/ui-sdk-agent"
import {
  ThemeProvider,
  useOptionalTheme,
  useTheme,
} from "@/components/theme-provider"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import {
  createStudioClient,
  formatArtifactRef,
  formatSpacingMm,
  isAbortError,
  loadAuthorizedWorkspaceSnapshot,
  loadProjectDetail,
  studyStatusLabel,
  toStudioDiagnosticError,
  type StreamingImportOutcome,
} from "@/lib/studio-core"
import {
  type EmbedCommentCreatedPayload,
  type EmbedCommentFocusedPayload,
  type EmbedFocusCommentPayload,
  type EmbedFrameShownPayload,
  type EmbedOpenPayload,
  type EmbedRevisionCommittedPayload,
  StudioEmbedBridge,
} from "@/lib/studio-embed-bridge"
import {
  StudioResumeSyncController,
  type StudioResumeSnapshot,
  mergeAuthoritativeResumeRecords,
} from "@/lib/studio-resume-sync"
import {
  createEmptyWorkspaceState,
  loadPersistedWorkspaceState,
  resolveAndScrubBootstrap,
  savePersistedWorkspaceState,
  saveSessionConnection,
  syncUrlRouteHint,
  upsertRecentPosition,
} from "@/lib/studio-storage"
import type {
  StudioConnectionConfig,
  StudioDiagnosticError,
  StudioProjectDetail,
  StudioRecentPosition,
  StudioStudyItem,
  StudioStudyStatus,
  StudioView,
  StudioWorkspaceSnapshot,
} from "@/lib/studio-types"

export interface StudioAppProps {
  readonly apiBaseUrl?: string
  readonly initialWorkspaceId?: string
  readonly initialToken?: string
  readonly initialSessionToken?: string
  readonly fetchImpl?: typeof globalThis.fetch
  readonly embedMode?: boolean
  readonly allowedParentOrigin?: string
  readonly embedParentWindow?: MessageEventSource | null
  readonly readOnly?: boolean
  readonly onStartCaseProject?: (
    casePkg: CasePackageSummary,
    mode: CaseStartMode,
  ) => Promise<void> | void
}

function statusBadgeVariant(
  status: StudioStudyStatus,
): "default" | "secondary" | "outline" {
  if (status === "approved") return "default"
  if (status === "draft") return "secondary"
  return "outline"
}

function generateClientKey(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `${prefix}-${rand}`
}

function StudioWorkbenchShell({
  apiBaseUrl,
  initialWorkspaceId,
  initialToken,
  initialSessionToken,
  fetchImpl,
  embedMode,
  allowedParentOrigin,
  embedParentWindow,
  readOnly,
  onStartCaseProject,
}: StudioAppProps) {
  const { theme, setTheme } = useTheme()
  const studioSettings = useStudioSettings()
  const studioBranding = useStudioBranding()

  React.useEffect(() => {
    applyBrandingToDocument(studioBranding)
  }, [studioBranding])

  React.useEffect(() => {
    if (typeof document === "undefined") return
    const root = document.documentElement
    root.style.fontSize = `${studioSettings.appearance.fontSizePx}px`
    if (studioSettings.appearance.reducedMotion) {
      root.setAttribute("data-reduced-motion", "true")
    } else {
      root.removeAttribute("data-reduced-motion")
    }
  }, [
    studioSettings.appearance.fontSizePx,
    studioSettings.appearance.reducedMotion,
  ])

  // Resolve URL bootstrap & scrub bearer/session tokens immediately before first paint.
  const [bootstrap] = React.useState(() =>
    resolveAndScrubBootstrap({
      apiBaseUrl,
      initialWorkspaceId,
      initialToken,
      initialSessionToken,
      embedMode,
      allowedParentOrigin,
      readOnly,
    }),
  )

  const [embedReadOnly, setEmbedReadOnly] = React.useState<boolean>(
    bootstrap.embed.readOnly,
  )
  const [explicitWorkerError, setExplicitWorkerError] = React.useState<string | null>(
    null,
  )
  const [isRecoveringWorker, setIsRecoveringWorker] = React.useState(false)
  const [focusCommentCommand, setFocusCommentCommand] = React.useState<{
    readonly commentId: string
    readonly nonce: number
    readonly requestId?: string
  } | null>(null)
  const embedBridgeRef = React.useRef<StudioEmbedBridge | null>(null)
  const embedSessionIdRef = React.useRef<string | null>(null)
  const embedOpenGenRef = React.useRef<number>(0)
  const studyOperation = React.useRef<import("@/lib/studio-embed-bridge").StudyOperation | null>(null)
  const allowStudyOperation = React.useRef(false)
  const embeddedView = React.useRef<((index?: number) => { sliceIndex: number; sliceCount: number } | null) | null>(null)
  const [embedSessionIdState, setEmbedSessionIdState] = React.useState<string | null>(
    null,
  )

  const [connection, setConnection] = React.useState<StudioConnectionConfig>(
    bootstrap.connection,
  )
  React.useEffect(() => {
    void fetchStudioBranding(connection, fetchImpl).catch(() => {
      // Non-fatal: keep cached/default branding when Core is offline
    })
  }, [connection, fetchImpl])
  const [snapshot, setSnapshot] = React.useState<StudioWorkspaceSnapshot | null>(
    null,
  )
  const [isLoadingWorkspace, setIsLoadingWorkspace] = React.useState(true)
  const [workspaceError, setWorkspaceError] =
    React.useState<StudioDiagnosticError | null>(null)
  const [isLoadingProjectDetail, setIsLoadingProjectDetail] =
    React.useState(false)
  const [projectDetailError, setProjectDetailError] =
    React.useState<StudioDiagnosticError | null>(null)

  const [activeView, setActiveView] = React.useState<StudioView>("workbench")
  const [directoryFilter, setDirectoryFilter] =
    React.useState<ResearchDirectoryFilter>(
      () => bootstrap.initialRouteHint?.directoryFilter ?? "all",
    )
  const [activeProjectId, setActiveProjectId] = React.useState<string | null>(
    null,
  )
  const [activeStudyTarget, setActiveStudyTarget] = React.useState<{
    readonly projectId: string
    readonly volumeId: string
    readonly volumeRevision: number
    readonly segmentationId: string | null
    readonly segmentationRevision: number | null
    readonly draftId: string | null
    readonly sliceIndex: number
    readonly initialReviewId?: string | null
    readonly initialCommentId?: string | null
  } | null>(null)
  const [projectPendingReviews, setProjectPendingReviews] = React.useState<
    Readonly<Record<string, number>>
  >({})
  const [projectReviewItems, setProjectReviewItems] = React.useState<
    ReadonlyArray<{
      readonly projectId: string
      readonly projectName: string
      readonly review: ReviewRequestRecord
      readonly isBaselineStale: boolean
      readonly currentApprovedHead: ArtifactRef | null
      readonly firstChangedSlice: number | null
    }>
  >([])
  const [isLoadingReviewQueue, setIsLoadingReviewQueue] = React.useState(false)
  const [reviewQueueError, setReviewQueueError] =
    React.useState<StudioDiagnosticError | null>(null)
  const [reviewQueueProjectId, setReviewQueueProjectId] = React.useState<
    string | null
  >(null)
  const reviewQueueGenRef = React.useRef(0)
  const reviewQueueAbortRef = React.useRef<AbortController | null>(null)
  const [recentStudies, setRecentStudies] = React.useState<
    StudioRecentPosition[]
  >([])
  const [resumeRecords, setResumeRecords] = React.useState<
    readonly WorkspaceResumeRecord[]
  >([])
  const [resumingSetupProjectId, setResumingSetupProjectId] = React.useState<
    string | null
  >(null)
  const [caseStartStatus, setCaseStartStatus] = React.useState<{
    readonly caseId: string
    readonly label: string
  } | null>(null)
  const pendingCaseRequestKeysRef = React.useRef<Map<string, string>>(new Map())
  const caseStartAbortRef = React.useRef<AbortController | null>(null)
  const [userSidebarCollapsed, setUserSidebarCollapsed] = React.useState(false)
  const [settingsInitialSection, setSettingsInitialSection] =
    React.useState<StudioSettingsSectionId>("agent-models")
  const [studyRailOverride, setStudyRailOverride] = React.useState<
    boolean | null
  >(null)
  const [agentSidebarOpen, setAgentSidebarOpen] = React.useState(false)
  const [agentSidebarRunning, setAgentSidebarRunning] = React.useState(false)
  const [agentExternalPrompt, setAgentExternalPrompt] =
    React.useState<StudioAgentExternalPrompt | null>(null)
  const [agentExternalSessionSelect, setAgentExternalSessionSelect] =
    React.useState<{ readonly sessionId: string; readonly nonce: number } | null>(null)
  const [activeOpenArtifact, setActiveOpenArtifact] = React.useState<{
    readonly target: OpenArtifactCardTarget
    readonly embedOrigins: readonly string[]
  } | null>(null)
  const [localAiSegSheetOpen, setLocalAiSegSheetOpen] = React.useState(false)
  const [agentPresence, setAgentPresence] = React.useState<StudioAgentPresenceState>({
    active: false,
    phase: "idle",
    headline: "",
    sublabel: null,
    highlightRect: null,
    highlightLabel: null,
  })
  const agentStopRef = React.useRef<(() => void) | null>(null)
  const [platformStudyContext, setPlatformStudyContext] =
    React.useState<StudioPlatformViewContext["study"]>(null)
  const [collabOverlay, setCollabOverlay] = React.useState<{
    readonly canReturnToPreviousView: boolean
    readonly savedReturnSliceIndex: number | null
    readonly authorizationBadge: import("@medical-spatial/contracts").ViewShareAuthorizationBadge
    readonly onReturnToPreviousView: () => void
  } | null>(null)
  const studyAgentBridgeRef =
    React.useRef<StudioAgentBridgeController | null>(null)

  // Filter states for Research Projects & Imaging Library
  const [projectsFilter, setProjectsFilter] = React.useState("")
  const [libraryFilter, setLibraryFilter] = React.useState("")
  const [libraryProjectFilter, setLibraryProjectFilter] = React.useState("all")

  // Dialog states
  const [createProjectOpen, setCreateProjectOpen] = React.useState(false)
  const [projectImportOpen, setProjectImportOpen] = React.useState(false)
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [connectionOpen, setConnectionOpen] = React.useState(false)
  const [importDialogState, setImportDialogState] = React.useState<{
    readonly importFiles?: readonly File[]
    readonly open: boolean
    readonly projectId: string | null
    readonly targetVolumeRef: ArtifactRef | null
    readonly targetVolumeName: string | null
  }>({
    open: false,
    projectId: null,
    targetVolumeRef: null,
    targetVolumeName: null,
  })

  // Monotonic generation counters + AbortControllers for race safety (AC3).
  const workspaceGenRef = React.useRef(0)
  const workspaceAbortRef = React.useRef<AbortController | null>(null)
  const projectGenRef = React.useRef(0)
  const projectAbortRef = React.useRef<AbortController | null>(null)
  const hasRestoredInitialStateRef = React.useRef(false)
  const activeStudyTargetRef = React.useRef<typeof activeStudyTarget>(null)

  // Unsaved-leave guard state for active Study edits (MS-25 AC2 & MS-63 AC2).
  const unsavedGuardRef = React.useRef<StudyUnsavedGuardState>({
    dirty: false,
    unconfirmedCount: 0,
    activeDraftId: null,
    commitLifecycle: "idle",
    discardPending: () => {},
  })
  const [pendingLeaveConfirm, setPendingLeaveConfirm] = React.useState<{
    readonly destinationLabel: string
    readonly unconfirmedCount: number
    readonly commitLifecycle: StudyUnsavedGuardState["commitLifecycle"]
    readonly proceed: () => void
  } | null>(null)

  const handleStudyUnsavedStateChange = React.useCallback(
    (next: StudyUnsavedGuardState) => {
      unsavedGuardRef.current = next
      embedBridgeRef.current?.emitDirtyChanged({
        projectId: activeStudyTargetRef.current?.projectId ?? null,
        dirty: next.dirty,
        pendingStrokeCount: next.unconfirmedCount,
        activeDraftId: next.activeDraftId,
        commitLifecycle: next.commitLifecycle,
      })
    },
    [],
  )

  const runWithUnsavedGuard = React.useCallback(
    (destinationLabel: string, proceed: () => void) => {
      const guard = unsavedGuardRef.current
      if (guard.dirty) {
        setPendingLeaveConfirm({
          destinationLabel,
          unconfirmedCount: guard.unconfirmedCount,
          commitLifecycle: guard.commitLifecycle,
          proceed,
        })
        return
      }
      proceed()
    },
    [],
  )

  const clearAuthenticatedScope = React.useCallback(() => {
    workspaceGenRef.current += 1
    workspaceAbortRef.current?.abort()
    projectGenRef.current += 1
    projectAbortRef.current?.abort()
    reviewQueueGenRef.current += 1
    reviewQueueAbortRef.current?.abort()
    caseStartAbortRef.current?.abort()
    caseStartAbortRef.current = null
    pendingCaseRequestKeysRef.current.clear()
    resumeSyncRef.current?.cancelAll()
    activeStudyTargetRef.current = null
    unsavedGuardRef.current = {
      dirty: false,
      unconfirmedCount: 0,
      activeDraftId: null,
      commitLifecycle: "idle",
      discardPending: () => {},
    }
    setPendingLeaveConfirm(null)
    setSnapshot(null)
    setActiveView("workbench")
    setActiveProjectId(null)
    setActiveStudyTarget(null)
    setRecentStudies([])
    setResumeRecords([])
    setResumingSetupProjectId(null)
    setCaseStartStatus(null)
    setProjectDetailError(null)
    setIsLoadingProjectDetail(false)
    setStudyRailOverride(null)
    setProjectPendingReviews({})
    setProjectReviewItems([])
    setReviewQueueProjectId(null)
    setReviewQueueError(null)
    setIsLoadingReviewQueue(false)
  }, [])

  const client = React.useMemo(
    () => createStudioClient(connection, fetchImpl),
    [connection, fetchImpl],
  )
  const clientRef = React.useRef(client)
  clientRef.current = client
  const embedReadOnlyRef = React.useRef(embedReadOnly)
  embedReadOnlyRef.current = embedReadOnly

  const resumeSync = React.useMemo(
    () =>
      new StudioResumeSyncController({
        debounceMs: 350,
        getClient: () => clientRef.current,
        isReadOnly: () => embedReadOnlyRef.current,
        getGeneration: () => workspaceGenRef.current,
        onPersisted: (saved) => {
          setResumeRecords((prev) => {
            const filtered = prev.filter(
              (r) =>
                !(
                  r.projectId === saved.projectId &&
                  r.volumeRef.id === saved.volumeRef.id
                ),
            )
            return [saved, ...filtered]
          })
        },
      }),
    [],
  )
  const resumeSyncRef = React.useRef<StudioResumeSyncController | null>(null)
  resumeSyncRef.current = resumeSync

  React.useEffect(() => {
    return () => {
      resumeSync.cancelAll()
      caseStartAbortRef.current?.abort()
      caseStartAbortRef.current = null
    }
  }, [resumeSync])

  const handleResumeSnapshotChange = React.useCallback(
    (snap: StudioResumeSnapshot) => {
      if (embedReadOnlyRef.current) return
      resumeSync.schedule(snap)
    },
    [resumeSync],
  )

  const resolvedWorkspaceId =
    snapshot?.workspaceId || connection.workspaceId || ""

  // Persist workspace navigation & recent studies per workspaceId cleanly.
  const persistState = React.useCallback(
    (
      wsId: string,
      next: {
        activeView: StudioView
        activeProjectId: string | null
        activeStudy: typeof activeStudyTarget
        recentStudies: readonly StudioRecentPosition[]
        sidebarCollapsed: boolean
      },
    ) => {
      if (!wsId) return
      savePersistedWorkspaceState(wsId, {
        schemaVersion: 1,
        activeView: next.activeView,
        activeProjectId: next.activeProjectId,
        activeStudy: next.activeStudy,
        recentStudies: next.recentStudies,
        sidebarCollapsed: next.sidebarCollapsed,
      })
    },
    [],
  )

  // Live Core workspace refresh
  const refreshWorkspace = React.useCallback(
    async (
      connOverride?: StudioConnectionConfig,
      options?: { readonly preserveCurrentRoute?: boolean },
    ): Promise<StudioWorkspaceSnapshot | null> => {
      const effectiveConn = connOverride ?? connection
      const effectiveClient = connOverride
        ? createStudioClient(connOverride, fetchImpl)
        : client

      const gen = ++workspaceGenRef.current
      workspaceAbortRef.current?.abort()
      const controller = new AbortController()
      workspaceAbortRef.current = controller

      setIsLoadingWorkspace(true)
      setWorkspaceError(null)

      try {
        const nextSnap = await loadAuthorizedWorkspaceSnapshot(
          effectiveClient,
          effectiveConn.workspaceId,
          controller.signal,
        )

        if (gen !== workspaceGenRef.current || controller.signal.aborted) {
          return null
        }

        if (nextSnap.workspaceId && nextSnap.workspaceId !== effectiveConn.workspaceId) {
          const updatedConn: StudioConnectionConfig = {
            ...effectiveConn,
            workspaceId: nextSnap.workspaceId,
          }
          setConnection(updatedConn)
          saveSessionConnection(updatedConn)
        }

        const authorizedProjectIds = new Set(
          nextSnap.projects.map((p) => p.projectId),
        )
        const studiesByKey = new Map(nextSnap.allStudies.map((s) => [s.key, s]))

        // Fetch authoritative cross-port resume records from Core (never clobbering stale generations!)
        const serverResumeRecords = nextSnap.workspaceId
          ? await effectiveClient.workspaces
              .listResumeRecords({
                workspaceId: nextSnap.workspaceId,
                signal: controller.signal,
              })
              .then((res) =>
                res.items.filter((rec) => authorizedProjectIds.has(rec.projectId)),
              )
              .catch((err) => {
                if (controller.signal.aborted || isAbortError(err)) throw err
                return [] as WorkspaceResumeRecord[]
              })
          : ([] as WorkspaceResumeRecord[])

        if (gen !== workspaceGenRef.current || controller.signal.aborted) {
          return null
        }

        setResumeRecords(serverResumeRecords)
        for (const rec of serverResumeRecords) {
          resumeSync.seedFromAuthoritativeRecord(rec)
        }

        setSnapshot(nextSnap)
        setIsLoadingWorkspace(false)

        if (!hasRestoredInitialStateRef.current) {
          hasRestoredInitialStateRef.current = true
          const persisted = nextSnap.workspaceId
            ? loadPersistedWorkspaceState(nextSnap.workspaceId)
            : createEmptyWorkspaceState()

          const prunedRecents = mergeAuthoritativeResumeRecords({
            workspaceId: nextSnap.workspaceId,
            records: serverResumeRecords,
            localRecents: persisted.recentStudies,
            authorizedProjectIds,
            authorizedStudiesByKey: studiesByKey,
          })
          setRecentStudies(prunedRecents)
          setUserSidebarCollapsed(persisted.sidebarCollapsed)

          // Resolve initial route: explicit authorized deep links or URL aliases take priority;
          // normal bootstrap ALWAYS lands on unified Research Directory ("workbench") without auto-jumping into a study.
          const hint = bootstrap.initialRouteHint
          let nextView: StudioView = "workbench"
          let nextProjId: string | null = null
          let nextStudy: typeof activeStudyTarget = null

          if (hint?.projectId && authorizedProjectIds.has(hint.projectId)) {
            nextProjId = hint.projectId
            const targetStudy = hint.volumeId
              ? studiesByKey.get(`${hint.projectId}:${hint.volumeId}`)
              : hint.commentId
                ? nextSnap.projectDetails[hint.projectId]?.studies[0]
                : undefined
            if (targetStudy) {
              nextView = "study"
              const defaultSlice = Math.min(
                hint.sliceIndex ?? Math.floor(targetStudy.sliceCount / 2),
                Math.max(0, targetStudy.sliceCount - 1),
              )
              nextStudy = {
                projectId: targetStudy.projectId,
                volumeId: targetStudy.volumeRef.id,
                volumeRevision: targetStudy.volumeRef.revision,
                segmentationId:
                  hint.segmentationRef?.id ??
                  targetStudy.segmentations[0]?.ref.id ??
                  null,
                segmentationRevision:
                  hint.segmentationRef?.revision ??
                  targetStudy.segmentations[0]?.ref.revision ??
                  null,
                draftId: targetStudy.drafts[0]?.draftId ?? null,
                sliceIndex: defaultSlice,
                ...(hint.commentId ? { initialCommentId: hint.commentId } : {}),
              }
            } else if (hint.view === "workbench" || hint.view === "cases") {
              nextView = "workbench"
              nextProjId = null
              setDirectoryFilter(
                hint.directoryFilter ?? (hint.view === "cases" ? "cases" : "all"),
              )
            } else if (hint.view === "settings") {
              nextView = "settings"
              nextProjId = null
            } else {
              nextView =
                hint.view === "library" ||
                hint.view === "projects" ||
                hint.view === "reviews" ||
                hint.view === "history"
                  ? hint.view
                  : "project"
            }
          } else if (hint?.view === "cases") {
            nextView = "workbench"
            setDirectoryFilter(hint.directoryFilter ?? "cases")
          } else if (
            hint?.view &&
            (hint.view === "workbench" ||
              hint.view === "projects" ||
              hint.view === "library" ||
              hint.view === "reviews" ||
              hint.view === "history" ||
              hint.view === "settings")
          ) {
            nextView = hint.view
            if (hint.view === "workbench") {
              setDirectoryFilter(hint.directoryFilter ?? "all")
            }
            if (hint.view === "reviews" || hint.view === "history") {
              nextProjId = nextSnap.projects[0]?.projectId ?? null
            }
          } else {
            nextView = "workbench"
            setDirectoryFilter(hint?.directoryFilter ?? "all")
          }

          activeStudyTargetRef.current = nextStudy
          setActiveView(nextView)
          setActiveProjectId(nextProjId)
          setActiveStudyTarget(nextStudy)

          if (nextSnap.workspaceId) {
            persistState(nextSnap.workspaceId, {
              activeView: nextView,
              activeProjectId: nextProjId,
              activeStudy: nextStudy,
              recentStudies: prunedRecents,
              sidebarCollapsed: persisted.sidebarCollapsed,
            })
          }
        } else if (!options?.preserveCurrentRoute) {
          setRecentStudies((prev) =>
            mergeAuthoritativeResumeRecords({
              workspaceId: nextSnap.workspaceId,
              records: serverResumeRecords,
              localRecents: prev,
              authorizedProjectIds,
              authorizedStudiesByKey: studiesByKey,
            }),
          )
        } else {
          // Prune recent studies & verify active scope remains authorized.
          setRecentStudies((prev) => {
            const pruned = mergeAuthoritativeResumeRecords({
              workspaceId: nextSnap.workspaceId,
              records: serverResumeRecords,
              localRecents: prev,
              authorizedProjectIds,
              authorizedStudiesByKey: studiesByKey,
            })
            if (nextSnap.workspaceId) {
              persistState(nextSnap.workspaceId, {
                activeView,
                activeProjectId,
                activeStudy: activeStudyTarget,
                recentStudies: pruned,
                sidebarCollapsed: userSidebarCollapsed,
              })
            }
            return pruned
          })
        }

        return nextSnap
      } catch (err) {
        if (gen !== workspaceGenRef.current || controller.signal.aborted || isAbortError(err)) {
          return null
        }
        const diag = toStudioDiagnosticError(
          err,
          "无法连接到 Medical Spatial Core 服务。",
        )
        if (
          diag.code === "UNAUTHORIZED" ||
          diag.code === "PERMISSION_DENIED"
        ) {
          clearAuthenticatedScope()
        }
        setWorkspaceError(diag)
        setIsLoadingWorkspace(false)
        return null
      }
    },
    [
      connection,
      client,
      fetchImpl,
      bootstrap.initialRouteHint,
      clearAuthenticatedScope,
      persistState,
      activeView,
      activeProjectId,
      activeStudyTarget,
      userSidebarCollapsed,
    ],
  )

  // Initial load on mount
  React.useEffect(() => {
    // In iframe embed mode with no initial token yet, wait for the host's `open` command!
    if (bootstrap.embed.enabled && !connection.token && !connection.sessionToken) {
      setIsLoadingWorkspace(false)
      return
    }
    let active = true
    queueMicrotask(() => {
      if (active) {
        void refreshWorkspace()
      }
    })
    return () => {
      active = false
      workspaceAbortRef.current?.abort()
      projectAbortRef.current?.abort()
      reviewQueueAbortRef.current?.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Global Ctrl+K / Cmd+K shortcut for permission-scoped search
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        setSearchOpen((prev) => !prev)
      } else if ((event.ctrlKey || event.metaKey) && event.key === ",") {
        event.preventDefault()
        navigateToTopViewRef.current?.("settings")
      } else if ((event.ctrlKey || event.metaKey) && event.key === ".") {
        event.preventDefault()
        if (!bootstrap.embed.enabled) {
          setAgentSidebarOpen((prev) => !prev)
        }
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "b") {
        const target = event.target
        if (
          target instanceof HTMLElement &&
          (target.isContentEditable || target.closest("input, textarea, select"))
        ) {
          return
        }
        event.preventDefault()
        setUserSidebarCollapsed((prev) => !prev)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [bootstrap.embed.enabled])

  // Fetch live project detail with monotonic guard + AbortController so late Project A never overwrites Project B
  const refreshSingleProject = React.useCallback(
    async (projectId: string, summaryOverride?: ProjectSummary) => {
      const wsId = snapshot?.workspaceId || connection.workspaceId
      if (!wsId) return
      const summary =
        summaryOverride ??
        snapshot?.projects.find((p) => p.projectId === projectId)
      if (!summary) return

      const gen = ++projectGenRef.current
      projectAbortRef.current?.abort()
      const controller = new AbortController()
      projectAbortRef.current = controller

      setIsLoadingProjectDetail(true)
      setProjectDetailError(null)

      try {
        const detail: StudioProjectDetail = await loadProjectDetail(
          client,
          wsId,
          summary,
          controller.signal,
        )
        if (gen !== projectGenRef.current || controller.signal.aborted) {
          return
        }
        setSnapshot((prev) => {
          if (!prev) return prev
          const nextProjectDetails = {
            ...prev.projectDetails,
            [projectId]: detail,
          }
          const nextAllStudies = Object.values(nextProjectDetails)
            .flatMap((d) => d.studies)
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          return {
            ...prev,
            projectDetails: nextProjectDetails,
            allStudies: nextAllStudies,
          }
        })
        setIsLoadingProjectDetail(false)
      } catch (err) {
        if (gen !== projectGenRef.current || controller.signal.aborted || isAbortError(err)) {
          return
        }
        setProjectDetailError(
          toStudioDiagnosticError(err, "加载项目详情失败，请重试。"),
        )
        setIsLoadingProjectDetail(false)
      }
    },
    [client, connection.workspaceId, snapshot?.projects, snapshot?.workspaceId],
  )

  // Strictly project-isolated Review Queue loader (AC3: monotonic generation + AbortController)
  const refreshProjectReviewQueue = React.useCallback(
    async (targetProjectId: string | null) => {
      const wsId = snapshot?.workspaceId || connection.workspaceId
      const gen = ++reviewQueueGenRef.current
      reviewQueueAbortRef.current?.abort()
      const controller = new AbortController()
      reviewQueueAbortRef.current = controller

      // Immediately clear prior project's list & error so Project A items NEVER flash under Project B!
      setProjectReviewItems([])
      setReviewQueueProjectId(targetProjectId)
      setReviewQueueError(null)

      if (!wsId || !targetProjectId) {
        setIsLoadingReviewQueue(false)
        return
      }
      const proj = snapshot?.projects.find((p) => p.projectId === targetProjectId)
      if (!proj) {
        setIsLoadingReviewQueue(false)
        return
      }

      setIsLoadingReviewQueue(true)
      try {
        const pc = client.projects.open(targetProjectId, { workspaceId: wsId })
        const listRes = await pc.reviews.list({ signal: controller.signal })
        if (
          gen !== reviewQueueGenRef.current ||
          controller.signal.aborted ||
          listRes.projectId !== targetProjectId
        ) {
          return
        }
        const inspectedList = await Promise.all(
          listRes.items.map(async (rev) => {
            try {
              return await pc.reviews.inspect(rev.reviewId, {
                includeSliceBreakdown: true,
                signal: controller.signal,
              })
            } catch {
              return null
            }
          }),
        )
        if (gen !== reviewQueueGenRef.current || controller.signal.aborted) {
          return
        }
        const items = listRes.items
          .filter((rev) => rev.projectId === targetProjectId)
          .map((rev, idx) => {
            const inspected = inspectedList[idx]
            const resolved = inspected?.review ?? rev
            const slices = [...resolved.summary.changedSlices].sort(
              (a, b) => a - b,
            )
            return {
              projectId: targetProjectId,
              projectName: proj.name,
              review: resolved,
              isBaselineStale: inspected?.isBaselineStale ?? false,
              currentApprovedHead: inspected?.currentApprovedHead ?? null,
              firstChangedSlice: slices.length > 0 ? slices[0] : null,
            }
          })
        const pendingCount = items.filter(
          (i) => i.review.status === "pending",
        ).length
        setProjectReviewItems(items)
        setProjectPendingReviews((prev) => ({
          ...prev,
          [targetProjectId]: pendingCount,
        }))
        setReviewQueueError(null)
        setIsLoadingReviewQueue(false)
      } catch (err) {
        if (
          gen !== reviewQueueGenRef.current ||
          controller.signal.aborted ||
          isAbortError(err)
        ) {
          return
        }
        setReviewQueueError(
          toStudioDiagnosticError(err, "加载项目审核队列失败，请检查权限或重试。"),
        )
        setIsLoadingReviewQueue(false)
      }
    },
    [client, connection.workspaceId, snapshot?.projects, snapshot?.workspaceId],
  )

  const handlePendingReviewCountChange = React.useCallback(
    (projId: string, count: number) => {
      setProjectPendingReviews((prev) => {
        const cur = prev[projId] ?? 0
        if (cur === count) return prev
        return { ...prev, [projId]: count }
      })
    },
    [],
  )

  const projectDetailsRef = React.useRef(snapshot?.projectDetails)
  projectDetailsRef.current = snapshot?.projectDetails

  // Strictly project-isolated top-level Review Queue hydration ONLY when on "reviews" view (B1)
  React.useEffect(() => {
    if (activeView !== "reviews" || !snapshot?.workspaceId || !activeProjectId) {
      reviewQueueGenRef.current += 1
      reviewQueueAbortRef.current?.abort()
      setProjectReviewItems((prev) => (prev.length === 0 ? prev : []))
      setReviewQueueProjectId((prev) => (prev === null ? prev : null))
      setReviewQueueError((prev) => (prev === null ? prev : null))
      setIsLoadingReviewQueue((prev) => (prev ? false : prev))
      return
    }
    void refreshProjectReviewQueue(activeProjectId)
    if (!projectDetailsRef.current?.[activeProjectId]) {
      void refreshSingleProject(activeProjectId)
    }
  }, [
    snapshot?.workspaceId,
    activeProjectId,
    activeView,
    refreshProjectReviewQueue,
    refreshSingleProject,
  ])

  const navigateToTopViewRef = React.useRef<
    ((view: "cases" | "workbench" | "projects" | "library" | "reviews" | "history" | "settings") => void) | null
  >(null)

  // Navigation helpers (cancel stale project/study loads immediately & guard unconfirmed edits)
  const navigateToTopView = React.useCallback(
    (view: "cases" | "workbench" | "projects" | "library" | "reviews" | "history" | "settings") => {
      const targetView = view === "cases" ? "workbench" : view
      const label =
        view === "cases" || view === "workbench"
          ? "研究目录"
          : view === "projects"
            ? "研究项目"
            : view === "library"
              ? "影像库"
              : view === "reviews"
                ? "审核队列"
                : view === "settings"
                  ? "设置"
                  : "研究记录"
      runWithUnsavedGuard(label, () => {
        void resumeSync.flush()
        projectGenRef.current += 1
        projectAbortRef.current?.abort()
        setIsLoadingProjectDetail(false)
        setProjectDetailError(null)
        setStudyRailOverride(null)
        if (view === "cases") {
          setDirectoryFilter("cases")
        } else if (view === "workbench") {
          setDirectoryFilter("all")
        }
        setActiveView(targetView)
        if (targetView !== "settings") {
          activeStudyTargetRef.current = null
          setActiveStudyTarget(null)
        }
        const scopedProj =
          targetView === "reviews" || targetView === "history"
            ? activeProjectId ?? snapshot?.projects[0]?.projectId ?? null
            : activeProjectId
        if ((targetView === "reviews" || targetView === "history") && scopedProj) {
          setActiveProjectId(scopedProj)
          if (!projectDetailsRef.current?.[scopedProj]) {
            void refreshSingleProject(scopedProj)
          }
        }
        if (resolvedWorkspaceId) {
          persistState(resolvedWorkspaceId, {
            activeView: targetView,
            activeProjectId: scopedProj,
            activeStudy: null,
            recentStudies,
            sidebarCollapsed: userSidebarCollapsed,
          })
        }
        syncUrlRouteHint({
          view: targetView,
          filter: view === "cases" ? "cases" : null,
          projectId:
            targetView === "reviews" || targetView === "history"
              ? scopedProj
              : null,
          volumeId: null,
          sliceIndex: null,
        })
      })
    },
    [
      activeProjectId,
      persistState,
      recentStudies,
      refreshSingleProject,
      resolvedWorkspaceId,
      runWithUnsavedGuard,
      snapshot?.projects,
      userSidebarCollapsed,
    ],
  )

  navigateToTopViewRef.current = navigateToTopView

  const navigateToProject = React.useCallback(
    (projectId: string, summaryOverride?: ProjectSummary) => {
      const destLabel = summaryOverride?.name
        ? `项目「${summaryOverride.name}」`
        : `项目 (${projectId})`
      runWithUnsavedGuard(destLabel, () => {
        void resumeSync.flush()
        projectGenRef.current += 1
        projectAbortRef.current?.abort()
        activeStudyTargetRef.current = null
        setStudyRailOverride(null)
        setActiveProjectId(projectId)
        setActiveStudyTarget(null)
        setActiveView("project")
        setProjectDetailError(null)
        if (resolvedWorkspaceId) {
          persistState(resolvedWorkspaceId, {
            activeView: "project",
            activeProjectId: projectId,
            activeStudy: null,
            recentStudies,
            sidebarCollapsed: userSidebarCollapsed,
          })
        }
        void refreshSingleProject(projectId, summaryOverride)
      })
    },
    [
      persistState,
      recentStudies,
      refreshSingleProject,
      resolvedWorkspaceId,
      runWithUnsavedGuard,
      userSidebarCollapsed,
    ],
  )

  const openStudy = React.useCallback(
    (
      study: StudioStudyItem,
      options?: {
        readonly sliceIndex?: number
        readonly draftId?: string | null
        readonly initialReviewId?: string | null
      },
    ) => {
      const current = activeStudyTargetRef.current
      const isSwitchingAway =
        current !== null &&
        (current.projectId !== study.projectId || current.volumeId !== study.volumeRef.id)

      const performOpen = () => {
        if (isSwitchingAway) {
          void resumeSync.flush()
        }
        projectGenRef.current += 1
        projectAbortRef.current?.abort()
        setIsLoadingProjectDetail(false)
        setProjectDetailError(null)

        const existingRecent = recentStudies.find(
          (r) =>
            r.projectId === study.projectId && r.volumeId === study.volumeRef.id,
        )
        const resolvedSlice = Math.min(
          Math.max(
            0,
            options?.sliceIndex ??
              existingRecent?.sliceIndex ??
              Math.floor(study.sliceCount / 2),
          ),
          Math.max(0, study.sliceCount - 1),
        )
        const primarySeg = study.segmentations[0] ?? null
        const resolvedDraftId =
          options?.draftId !== undefined
            ? options.draftId
            : (existingRecent?.draftId ?? study.drafts[0]?.draftId ?? null)

        const nextTarget = {
          projectId: study.projectId,
          volumeId: study.volumeRef.id,
          volumeRevision: study.volumeRef.revision,
          segmentationId: primarySeg?.ref.id ?? null,
          segmentationRevision: primarySeg?.ref.revision ?? null,
          draftId: resolvedDraftId,
          sliceIndex: resolvedSlice,
          initialReviewId: options?.initialReviewId ?? null,
        }

        const recentEntry: StudioRecentPosition = {
          workspaceId: resolvedWorkspaceId,
          projectId: study.projectId,
          projectName: study.projectName,
          volumeId: study.volumeRef.id,
          volumeRevision: study.volumeRef.revision,
          volumeName: study.name,
          segmentationId: primarySeg?.ref.id ?? null,
          segmentationRevision: primarySeg?.ref.revision ?? null,
          draftId: resolvedDraftId,
          sliceIndex: resolvedSlice,
          sliceCount: study.sliceCount,
          spacingMm: study.spacingMm,
          status: study.status,
          visitedAt: new Date().toISOString(),
        }
        const nextRecents = upsertRecentPosition(recentStudies, recentEntry)

        activeStudyTargetRef.current = nextTarget
        setStudyRailOverride(null)
        setActiveProjectId(study.projectId)
        setActiveStudyTarget(nextTarget)
        setActiveView("study")
        setRecentStudies(nextRecents)

        if (resolvedWorkspaceId) {
          persistState(resolvedWorkspaceId, {
            activeView: "study",
            activeProjectId: study.projectId,
            activeStudy: nextTarget,
            recentStudies: nextRecents,
            sidebarCollapsed: userSidebarCollapsed,
          })
        }
      }

      if (isSwitchingAway) {
        runWithUnsavedGuard(`检查「${study.name}」`, performOpen)
      } else {
        performOpen()
      }
    },
    [
      persistState,
      recentStudies,
      resolvedWorkspaceId,
      runWithUnsavedGuard,
      userSidebarCollapsed,
    ],
  )

  const handleOpenRecent = React.useCallback(
    (recent: StudioRecentPosition) => {
      const liveStudy = snapshot?.allStudies.find(
        (s) =>
          s.projectId === recent.projectId &&
          s.volumeRef.id === recent.volumeId,
      )
      if (liveStudy) {
        openStudy(liveStudy, {
          sliceIndex: recent.sliceIndex,
          draftId: recent.draftId,
        })
      } else if (
        snapshot?.projects.some((p) => p.projectId === recent.projectId)
      ) {
        navigateToProject(recent.projectId)
      }
    },
    [navigateToProject, openStudy, snapshot?.allStudies, snapshot?.projects],
  )

  const openInstantiatedCaseProject = React.useCallback(
    async (
      result: { readonly projectId: string; readonly volumeRef: ArtifactRef | null },
      fallbackProject?: ProjectSummary,
    ) => {
      const refreshed = await refreshWorkspace(undefined, {
        preserveCurrentRoute: true,
      })
      if (!refreshed) return
      const readyStudy =
        (result.volumeRef
          ? refreshed.allStudies.find(
              (s) =>
                s.projectId === result.projectId &&
                s.volumeRef.id === result.volumeRef!.id,
            )
          : null) ??
        refreshed.projectDetails[result.projectId]?.studies[0] ??
        null
      if (readyStudy) {
        openStudy(readyStudy)
        return
      }
      const summary = refreshed.projects.find(
        (p) => p.projectId === result.projectId,
      )
      if (summary ?? fallbackProject) {
        navigateToProject(result.projectId, summary ?? fallbackProject)
      }
    },
    [navigateToProject, openStudy, refreshWorkspace],
  )

  const handleResumeCaseSetup = React.useCallback(
    async (project: ProjectSummary) => {
      const origin = project.caseOrigin
      if (!origin || !resolvedWorkspaceId) {
        navigateToProject(project.projectId, project)
        return
      }
      const startWsGen = workspaceGenRef.current
      setResumingSetupProjectId(project.projectId)
      try {
        const result = await client.casePackages.instantiate(
          origin.caseId,
          origin.caseVersion,
          {
            workspaceId: resolvedWorkspaceId,
            creationRequestKey: origin.creationRequestKey,
            resumeProjectId: project.projectId,
          },
        )
        if (workspaceGenRef.current !== startWsGen) return
        await openInstantiatedCaseProject(result, project)
      } catch (err) {
        if (workspaceGenRef.current === startWsGen) {
          try {
            await refreshWorkspace(undefined, { preserveCurrentRoute: true })
          } catch {
            // preserve original instantiation error
          }
        }
        throw err
      } finally {
        setResumingSetupProjectId((cur) =>
          cur === project.projectId ? null : cur,
        )
      }
    },
    [
      client,
      navigateToProject,
      openInstantiatedCaseProject,
      refreshWorkspace,
      resolvedWorkspaceId,
    ],
  )

  const handleResumeProject = React.useCallback(
    (project: ProjectSummary) => {
      if (project.caseOrigin && project.caseOrigin.setupStatus !== "ready") {
        void handleResumeCaseSetup(project).catch(() => {})
        return
      }
      const authoritativeResume = resumeRecords.find(
        (r) => r.projectId === project.projectId,
      )
      if (authoritativeResume) {
        const liveResumedStudy = snapshot?.allStudies.find(
          (s) =>
            s.projectId === authoritativeResume.projectId &&
            s.volumeRef.id === authoritativeResume.volumeRef.id,
        )
        if (liveResumedStudy) {
          openStudy(liveResumedStudy, {
            sliceIndex: authoritativeResume.viewportState?.crosshairVoxel?.[2],
            draftId: authoritativeResume.draftId,
          })
          return
        }
      }
      const recent = recentStudies.find((r) => r.projectId === project.projectId)
      if (recent) {
        const liveRecentStudy = snapshot?.allStudies.find(
          (s) =>
            s.projectId === recent.projectId &&
            s.volumeRef.id === recent.volumeId,
        )
        if (liveRecentStudy) {
          openStudy(liveRecentStudy, {
            sliceIndex: recent.sliceIndex,
            draftId: recent.draftId,
          })
          return
        }
      }
      const firstStudy =
        snapshot?.projectDetails[project.projectId]?.studies[0] ?? null
      if (firstStudy) {
        openStudy(firstStudy)
        return
      }
      navigateToProject(project.projectId, project)
    },
    [
      handleResumeCaseSetup,
      navigateToProject,
      openStudy,
      recentStudies,
      resumeRecords,
      snapshot?.allStudies,
      snapshot?.projectDetails,
    ],
  )

  const handleOpenCaseStudy = React.useCallback(
    async (projectId: string, volumeId?: string | null) => {
      const refreshed = await refreshWorkspace(undefined, {
        preserveCurrentRoute: true,
      })
      if (!refreshed) return
      const postRefreshGen = workspaceGenRef.current
      const projSummary = refreshed.projects.find(
        (p) => p.projectId === projectId,
      )
      if (!projSummary) return
      try {
        const detail = await loadProjectDetail(
          client,
          refreshed.workspaceId || resolvedWorkspaceId,
          projSummary,
        )
        if (workspaceGenRef.current !== postRefreshGen) return
        const study =
          (volumeId
            ? detail.studies.find((s) => s.volumeRef.id === volumeId)
            : undefined) ?? detail.studies[0]
        if (study) {
          openStudy(study)
          return
        }
      } catch {
        if (workspaceGenRef.current !== postRefreshGen) return
      }
      navigateToProject(projectId, projSummary)
    },
    [
      client,
      navigateToProject,
      openStudy,
      refreshWorkspace,
      resolvedWorkspaceId,
    ],
  )

  const handleStartCaseProject = React.useCallback(
    async (
      casePkg: CasePackageSummary,
      mode: CaseStartMode,
      options?: { readonly forceNewRequestKey?: boolean },
    ) => {
      if (onStartCaseProject) {
        await onStartCaseProject(casePkg, mode)
        return
      }
      const currentProjects = snapshot?.projects ?? []
      const currentDetails = snapshot?.projectDetails ?? {}
      if (mode === "open-or-choose") {
        const matches = findMatchingCaseProjects(
          casePkg,
          currentProjects,
          currentDetails,
        )
        if (matches.length > 0) {
          handleResumeProject(matches[0])
          return
        }
      }
      if (!resolvedWorkspaceId) {
        throw new Error("尚未连接到 Core 工作空间，请先检查连接。")
      }

      const startWsGen = workspaceGenRef.current
      caseStartAbortRef.current?.abort()
      const controller = new AbortController()
      caseStartAbortRef.current = controller
      const signal = controller.signal

      const waitAbortable = (ms: number): Promise<void> =>
        new Promise((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort)
            resolve()
          }, ms)
          const onAbort = () => {
            clearTimeout(timer)
            resolve()
          }
          signal.addEventListener("abort", onAbort, { once: true })
        })

      try {
        // A1: When selecting a non-synthetic case that is not yet cached/ready, trigger prepare and
        // await verification until cacheStatus === "ready" (keeping home operable and cancellable).
        if (!casePkg.isSynthetic && casePkg.cacheStatus !== "ready") {
          if (
            casePkg.cacheStatus === "failed" ||
            casePkg.cacheStatus === "corrupt"
          ) {
            throw new Error(
              sanitizePublicMessage(
                casePkg.lastError?.message ?? "",
                "案例包缓存异常或未完成，请先重试下载。",
              ),
            )
          }

          let latestPkg: CasePackageSummary = casePkg
          setCaseStartStatus({
            caseId: casePkg.caseId,
            label: "正在准备案例包…",
          })

          if (
            casePkg.cacheStatus === "not_cached" ||
            casePkg.cacheStatus === "paused"
          ) {
            const prep = await client.casePackages.prepare(
              casePkg.caseId,
              casePkg.caseVersion,
              { signal },
            )
            if (signal.aborted || workspaceGenRef.current !== startWsGen) return
            latestPkg = prep.casePackage
          }

          while (latestPkg.cacheStatus !== "ready") {
            if (
              latestPkg.cacheStatus === "failed" ||
              latestPkg.cacheStatus === "corrupt"
            ) {
              throw new Error(
                sanitizePublicMessage(
                  latestPkg.lastError?.message ?? "",
                  "案例包下载或校验失败，请重试下载。",
                ),
              )
            }
            if (latestPkg.cacheStatus === "paused") {
              // User paused download: stop waiting cleanly without error or orphan project
              return
            }
            if (latestPkg.cacheStatus === "not_cached") {
              throw new Error("案例包尚未进入下载状态，请重试准备下载。")
            }
            setCaseStartStatus({
              caseId: casePkg.caseId,
              label:
                latestPkg.cacheStatus === "verifying"
                  ? "正在校验案例包完整性…"
                  : `正在下载案例包 (${Math.round(latestPkg.progress.percent)}%)…`,
            })
            await waitAbortable(200)
            if (signal.aborted || workspaceGenRef.current !== startWsGen) return
            const detail = await client.casePackages.get(
              casePkg.caseId,
              casePkg.caseVersion,
              { signal },
            )
            if (signal.aborted || workspaceGenRef.current !== startWsGen) return
            latestPkg = detail
            if (detail.cacheStatus === "ready" && !detail.publishedAvailable) {
              throw new Error("案例包尚未发布到本地可用缓存，请重试校验。")
            }
          }
        }

        const existingMatches = findMatchingCaseProjects(
          casePkg,
          currentProjects,
          currentDetails,
        )
        const suffix =
          existingMatches.length > 0 ? ` #${existingMatches.length + 1}` : ""
        const projectName = `${casePkg.displayName} (${casePkg.patientId})${suffix}`

        // HV-8: Reuse stable pending creationRequestKey on transient retries; generate fresh key on explicit new research
        const attemptKey = `${resolvedWorkspaceId}::${casePkg.caseId}::${casePkg.caseVersion}`
        const existingPendingKey = pendingCaseRequestKeysRef.current.get(attemptKey)
        const pendingAlreadyBound =
          existingPendingKey !== undefined &&
          currentProjects.some(
            (p) => p.caseOrigin?.creationRequestKey === existingPendingKey,
          )
        let creationRequestKey: string
        if (
          options?.forceNewRequestKey ||
          !existingPendingKey ||
          pendingAlreadyBound
        ) {
          creationRequestKey = generateClientKey(`case-inst-${casePkg.caseId}`)
          pendingCaseRequestKeysRef.current.set(attemptKey, creationRequestKey)
        } else {
          creationRequestKey = existingPendingKey
        }

        setCaseStartStatus({
          caseId: casePkg.caseId,
          label: "正在创建研究项目…",
        })

        const instantiated = await client.casePackages.instantiate(
          casePkg.caseId,
          casePkg.caseVersion,
          {
            workspaceId: resolvedWorkspaceId,
            creationRequestKey,
            projectName,
          },
          { signal },
        )
        pendingCaseRequestKeysRef.current.delete(attemptKey)
        if (signal.aborted || workspaceGenRef.current !== startWsGen) return
        await openInstantiatedCaseProject(instantiated)
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return
        if (workspaceGenRef.current === startWsGen) {
          try {
            await refreshWorkspace(undefined, { preserveCurrentRoute: true })
          } catch {
            // preserve original instantiation error
          }
        }
        throw err
      } finally {
        if (caseStartAbortRef.current === controller) {
          caseStartAbortRef.current = null
        }
        setCaseStartStatus((cur) =>
          cur?.caseId === casePkg.caseId ? null : cur,
        )
      }
    },
    [
      client,
      handleResumeProject,
      onStartCaseProject,
      openInstantiatedCaseProject,
      refreshWorkspace,
      resolvedWorkspaceId,
      snapshot?.projectDetails,
      snapshot?.projects,
    ],
  )

  const handleStudySliceChange = React.useCallback(
    (projectId: string, volumeId: string, nextSlice: number) => {
      const current = activeStudyTargetRef.current
      if (
        !current ||
        current.projectId !== projectId ||
        current.volumeId !== volumeId
      ) {
        return
      }
      const updatedTarget = { ...current, sliceIndex: nextSlice }
      activeStudyTargetRef.current = updatedTarget
      setActiveStudyTarget((prev) =>
        prev && prev.projectId === projectId && prev.volumeId === volumeId
          ? { ...prev, sliceIndex: nextSlice }
          : prev,
      )
      setRecentStudies((prev) => {
        const nextRecents = prev.map((item) =>
          item.projectId === projectId && item.volumeId === volumeId
            ? {
                ...item,
                sliceIndex: nextSlice,
                visitedAt: new Date().toISOString(),
              }
            : item,
        )
        if (resolvedWorkspaceId) {
          persistState(resolvedWorkspaceId, {
            activeView: "study",
            activeProjectId: projectId,
            activeStudy: updatedTarget,
            recentStudies: nextRecents,
            sidebarCollapsed: userSidebarCollapsed,
          })
        }
        return nextRecents
      })
    },
    [persistState, resolvedWorkspaceId, userSidebarCollapsed],
  )

  const handleSelectDraft = React.useCallback(
    (projectId: string, volumeId: string, draftId: string | null) => {
      const current = activeStudyTargetRef.current
      if (
        !current ||
        current.projectId !== projectId ||
        current.volumeId !== volumeId
      ) {
        return
      }
      const updatedTarget = { ...current, draftId }
      activeStudyTargetRef.current = updatedTarget
      setActiveStudyTarget((prev) =>
        prev && prev.projectId === projectId && prev.volumeId === volumeId
          ? { ...prev, draftId }
          : prev,
      )
      setRecentStudies((prev) => {
        const nextRecents = prev.map((item) =>
          item.projectId === projectId && item.volumeId === volumeId
            ? { ...item, draftId }
            : item,
        )
        if (resolvedWorkspaceId) {
          persistState(resolvedWorkspaceId, {
            activeView: "study",
            activeProjectId: projectId,
            activeStudy: updatedTarget,
            recentStudies: nextRecents,
            sidebarCollapsed: userSidebarCollapsed,
          })
        }
        return nextRecents
      })
    },
    [persistState, resolvedWorkspaceId, userSidebarCollapsed],
  )

  const handleCreateProject = React.useCallback(
    async (params: { readonly name: string; readonly projectId?: string }) => {
      if (!resolvedWorkspaceId) {
        throw {
          code: "SERVICE_UNREACHABLE",
          message: "尚未连接到 Core 工作空间，请先配置或重试连接。",
          retryable: true,
        } satisfies StudioDiagnosticError
      }
      try {
        const created = await client.projects.create({
          workspaceId: resolvedWorkspaceId,
          name: params.name,
          ...(params.projectId ? { projectId: params.projectId } : {}),
          idempotencyKey: generateClientKey("studio-project-create"),
        })
        const refreshed = await refreshWorkspace(undefined, {
          preserveCurrentRoute: true,
        })
        const summary = refreshed?.projects.find(
          (p) => p.projectId === created.projectId,
        )
        navigateToProject(created.projectId, summary)
      } catch (err) {
        throw toStudioDiagnosticError(err, "创建研究项目失败。")
      }
    },
    [client, navigateToProject, refreshWorkspace, resolvedWorkspaceId],
  )

  const handleCreateDraft = React.useCallback(
    async (
      study: StudioStudyItem,
      segId: string,
      segRevision: number,
    ): Promise<DraftRecord> => {
      const wsId = resolvedWorkspaceId
      const capturedWsGen = workspaceGenRef.current
      const summary = snapshot?.projects.find(
        (p) => p.projectId === study.projectId,
      )
      const projectClient = client.projects.open(study.projectId, {
        workspaceId: wsId,
      })
      const created = await projectClient.drafts.create({
        base: { id: segId, revision: segRevision },
        idempotencyKey: generateClientKey(`studio-draft-${study.projectId}`),
      })

      // Refresh ONLY the owning project in the background without touching active navigation
      // or aborting another project's in-flight load.
      if (summary && wsId) {
        try {
          const detail = await loadProjectDetail(client, wsId, summary)
          if (capturedWsGen === workspaceGenRef.current) {
            setSnapshot((prev) => {
              if (!prev || prev.workspaceId !== wsId) return prev
              const nextProjectDetails = {
                ...prev.projectDetails,
                [study.projectId]: detail,
              }
              const nextAllStudies = Object.values(nextProjectDetails)
                .flatMap((d) => d.studies)
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
              return {
                ...prev,
                projectDetails: nextProjectDetails,
                allStudies: nextAllStudies,
              }
            })
          }
        } catch {
          // Non-fatal background refresh error; draft was already persisted in Core.
        }
      }
      return created.draft
    },
    [client, resolvedWorkspaceId, snapshot?.projects],
  )

  const handleDraftHeadUpdated = React.useCallback(
    (info: {
      readonly projectId: string
      readonly volumeId: string
      readonly draftId: string
      readonly head: ArtifactRef
      readonly approvedHead: ArtifactRef | null
    }) => {
      setSnapshot((prev) => {
        if (!prev) return prev
        const detail = prev.projectDetails[info.projectId]
        if (!detail) return prev
        const nextStudies = detail.studies.map((st) => {
          if (st.volumeRef.id !== info.volumeId) return st
          const hasDraft = st.drafts.some((d) => d.draftId === info.draftId)
          const nextDrafts = hasDraft
            ? st.drafts.map((d) =>
                d.draftId === info.draftId
                  ? {
                      ...d,
                      head: info.head,
                      baseApproved: info.approvedHead,
                      updatedAt: new Date().toISOString(),
                    }
                  : d,
              )
            : st.drafts
          return {
            ...st,
            drafts: nextDrafts,
            status: "draft" as const,
          }
        })
        const nextProjectDetails = {
          ...prev.projectDetails,
          [info.projectId]: {
            ...detail,
            studies: nextStudies,
          },
        }
        const nextAllStudies = Object.values(nextProjectDetails)
          .flatMap((d) => d.studies)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        return {
          ...prev,
          projectDetails: nextProjectDetails,
          allStudies: nextAllStudies,
        }
      })
    },
    [],
  )

  const handleImportSuccess = React.useCallback(
    async (outcome: StreamingImportOutcome) => {
      const refreshed = await refreshWorkspace(undefined, {
        preserveCurrentRoute: true,
      })
      const liveStudy = refreshed?.allStudies.find(
        (s) =>
          s.projectId === outcome.projectId &&
          s.volumeRef.id === outcome.volumeRef.id,
      )
      if (liveStudy) {
        openStudy(liveStudy)
      } else {
        navigateToProject(outcome.projectId)
      }
    },
    [navigateToProject, openStudy, refreshWorkspace],
  )

  const handleApplyConnection = React.useCallback(
    async (next: StudioConnectionConfig) => {
      hasRestoredInitialStateRef.current = false
      clearAuthenticatedScope()
      setWorkspaceError(null)
      saveSessionConnection(next)
      setConnection(next)
      await refreshWorkspace(next)
    },
    [clearAuthenticatedScope, refreshWorkspace],
  )

  const handleRecoverWorker = React.useCallback(async () => {
    setIsRecoveringWorker(true)
    try {
      const fetchFn = fetchImpl ?? globalThis.fetch
      const base = connection.baseUrl.replace(/\/+$/, "")
      const headers: Record<string, string> = {}
      if (connection.sessionToken) {
        headers["X-MS-Session"] = connection.sessionToken
      } else if (connection.token) {
        headers["Authorization"] = `Bearer ${connection.token}`
      }
      await fetchFn(`${base}/v1/worker/recover`, {
        method: "POST",
        headers,
      })
      setExplicitWorkerError(null)
      await refreshWorkspace(undefined, { preserveCurrentRoute: true })
    } catch {
      await refreshWorkspace(undefined, { preserveCurrentRoute: true })
    } finally {
      setIsRecoveringWorker(false)
    }
  }, [connection, fetchImpl, refreshWorkspace])

  const snapshotRef = React.useRef<StudioWorkspaceSnapshot | null>(snapshot)
  snapshotRef.current = snapshot
  const connectionRef = React.useRef<StudioConnectionConfig>(connection)
  connectionRef.current = connection
  const refreshWorkspaceRef = React.useRef(refreshWorkspace)
  refreshWorkspaceRef.current = refreshWorkspace
  const openStudyRef = React.useRef(openStudy)
  openStudyRef.current = openStudy
  const clearAuthenticatedScopeRef = React.useRef(clearAuthenticatedScope)
  clearAuthenticatedScopeRef.current = clearAuthenticatedScope

  const handleEmbedOpen = React.useCallback(
    async (
      payload: EmbedOpenPayload,
      ctx: { readonly sessionId: string; readonly requestId?: string },
    ) => {
      if (embedSessionIdRef.current !== ctx.sessionId) return
      const openGen = ++embedOpenGenRef.current
      if (payload.readOnly !== undefined) {
        setEmbedReadOnly(payload.readOnly)
        embedBridgeRef.current?.setReadOnly(payload.readOnly)
      }

      // Strictly isolate prior project state before switching projects or credentials.
      const prevStudyTarget = activeStudyTargetRef.current
      if (prevStudyTarget && prevStudyTarget.projectId !== payload.projectId) {
        unsavedGuardRef.current.discardPending()
        activeStudyTargetRef.current = null
        setActiveStudyTarget(null)
        setActiveProjectId(null)
      }

      // Apply optional auth credential / workspace override in memory (NEVER into URL!)
      let effectiveSnap = snapshotRef.current
      const curConn = connectionRef.current
      const authChanged = Boolean(
        payload.authToken ||
          payload.sessionToken ||
          (payload.workspaceId && payload.workspaceId !== curConn.workspaceId),
      )

      if (authChanged || !effectiveSnap) {
        let nextToken = curConn.token
        let nextSessionToken = curConn.sessionToken
        if (payload.sessionToken) {
          nextSessionToken = payload.sessionToken
          nextToken = undefined
        } else if (payload.authToken) {
          if (payload.authToken.startsWith("ms_browser_")) {
            nextSessionToken = payload.authToken
            nextToken = undefined
          } else {
            nextToken = payload.authToken
            nextSessionToken = undefined
          }
        }
        const nextConn: StudioConnectionConfig = {
          baseUrl: curConn.baseUrl,
          workspaceId: payload.workspaceId ?? curConn.workspaceId,
          ...(nextToken ? { token: nextToken } : {}),
          ...(nextSessionToken ? { sessionToken: nextSessionToken } : {}),
        }
        if (authChanged) {
          clearAuthenticatedScopeRef.current()
          setConnection(nextConn)
          saveSessionConnection(nextConn)
        }
        hasRestoredInitialStateRef.current = true
        effectiveSnap = await refreshWorkspaceRef.current(nextConn, {
          preserveCurrentRoute: true,
        })
        if (
          embedSessionIdRef.current !== ctx.sessionId ||
          openGen !== embedOpenGenRef.current
        ) {
          return
        }
        if (!effectiveSnap) {
          embedBridgeRef.current?.emitError(
            {
              code: "UNAUTHORIZED",
              message:
                "Core rejected the session credential or workspace access during embed open.",
              retryable: false,
              commandType: "open",
            },
            ctx.requestId,
          )
          return
        }
      }

      const detail = effectiveSnap.projectDetails[payload.projectId]
      if (!detail) {
        // Empty authorized workspace (0 projects, no explicit volume/seg/comment pin):
        // boot cleanly into the Studio workspace shell instead of failing closed.
        const isEmptyWorkspaceShellOpen =
          effectiveSnap.projects.length === 0 &&
          !payload.volumeRef &&
          !payload.segmentationRef &&
          !payload.commentId
        if (isEmptyWorkspaceShellOpen) {
          activeStudyTargetRef.current = null
          setActiveProjectId(null)
          setActiveStudyTarget(null)
          setActiveView("cases")
          embedBridgeRef.current?.emitFrameShown({
            mode: "workspace-shell",
            projectId: payload.projectId,
            volumeRef: null,
            segmentationRef: null,
            plane: "axial",
            sliceIndex: 0,
            widthPx: typeof window !== "undefined" ? window.innerWidth : 0,
            heightPx: typeof window !== "undefined" ? window.innerHeight : 0,
          })
          return
        }
        embedBridgeRef.current?.emitError(
          {
            code: "PERMISSION_DENIED",
            message: `Project "${payload.projectId}" is not authorized or does not exist in this workspace.`,
            retryable: false,
            commandType: "open",
          },
          ctx.requestId,
        )
        return
      }

      if (payload.importFiles?.length) {
        setImportDialogState({
          open: true,
          projectId: payload.projectId,
          targetVolumeRef: null,
          targetVolumeName: null,
          importFiles: payload.importFiles,
        })
      }
      const matchedStudy = payload.volumeRef
        ? detail.studies.find(
            (s) =>
              s.volumeRef.id === payload.volumeRef?.id &&
              (payload.volumeRef.revision === s.volumeRef.revision ||
                payload.volumeRef.revision >= 1),
          )
        : detail.studies[0]

      if (!matchedStudy) {
        if (payload.volumeRef) {
          embedBridgeRef.current?.emitError(
            {
              code: "RESOURCE_NOT_FOUND",
              message: `Pinned volume "${payload.volumeRef.id}@${payload.volumeRef.revision}" was not found in project "${payload.projectId}".`,
              retryable: false,
              commandType: "open",
            },
            ctx.requestId,
          )
          return
        }
        activeStudyTargetRef.current = null
        setActiveProjectId(payload.projectId)
        setActiveStudyTarget(null)
        setActiveView("project")
        embedBridgeRef.current?.emitFrameShown({
          mode: "workspace-shell",
          projectId: payload.projectId,
          volumeRef: null,
          segmentationRef: null,
          plane: "axial",
          sliceIndex: 0,
          widthPx: typeof window !== "undefined" ? window.innerWidth : 0,
          heightPx: typeof window !== "undefined" ? window.innerHeight : 0,
        })
        return
      }

      const pinnedSeg = payload.segmentationRef
        ? matchedStudy.segmentations.find(
            (seg) => seg.ref.id === payload.segmentationRef?.id,
          ) ?? matchedStudy.segmentations[0]
        : matchedStudy.segmentations[0]

      const nextTarget = {
        projectId: matchedStudy.projectId,
        volumeId: matchedStudy.volumeRef.id,
        volumeRevision: payload.volumeRef?.revision ?? matchedStudy.volumeRef.revision,
        segmentationId: payload.segmentationRef?.id ?? pinnedSeg?.ref.id ?? null,
        segmentationRevision:
          payload.segmentationRef?.revision ?? pinnedSeg?.ref.revision ?? null,
        draftId: matchedStudy.drafts[0]?.draftId ?? null,
        sliceIndex: Math.floor(matchedStudy.sliceCount / 2),
        initialReviewId: null,
        initialCommentId: null,
      }
      activeStudyTargetRef.current = nextTarget
      setStudyRailOverride(true)
      setActiveProjectId(matchedStudy.projectId)
      setActiveStudyTarget(nextTarget)
      setActiveView("study")

      if (payload.commentId) {
        setFocusCommentCommand({
          commentId: payload.commentId,
          nonce: Date.now() + Math.random(),
          requestId: ctx.requestId,
        })
      }
    },
    [],
  )

  const handleEmbedFocusComment = React.useCallback(
    async (
      payload: EmbedFocusCommentPayload,
      ctx: { readonly sessionId: string; readonly requestId?: string },
    ) => {
      if (embedSessionIdRef.current !== ctx.sessionId) return
      const snap = snapshotRef.current
      if (!snap || !snap.projectDetails[payload.projectId]) {
        embedBridgeRef.current?.emitError(
          {
            code: "PERMISSION_DENIED",
            message: `Project "${payload.projectId}" is not authorized in this session.`,
            retryable: false,
            commandType: "focusComment",
          },
          ctx.requestId,
        )
        return
      }
      const curTarget = activeStudyTargetRef.current
      if (!curTarget || curTarget.projectId !== payload.projectId) {
        const firstStudy = snap.projectDetails[payload.projectId].studies[0]
        if (!firstStudy) {
          embedBridgeRef.current?.emitError(
            {
              code: "RESOURCE_NOT_FOUND",
              message: `No study found in project "${payload.projectId}" to focus comment "${payload.commentId}".`,
              retryable: false,
              commandType: "focusComment",
            },
            ctx.requestId,
          )
          return
        }
        openStudyRef.current(firstStudy)
      }
      setFocusCommentCommand({
        commentId: payload.commentId,
        nonce: Date.now() + Math.random(),
        requestId: ctx.requestId,
      })
    },
    [],
  )

  // Mount / unmount StudioEmbedBridge cleanly with fresh per-mount sessionId & zero listener leaks!
  React.useEffect(() => {
    if (!bootstrap.embed.enabled || !bootstrap.embed.allowedParentOrigin) {
      return
    }
    const bridge = new StudioEmbedBridge({
      allowedParentOrigin: bootstrap.embed.allowedParentOrigin,
      readOnly: bootstrap.embed.readOnly,
      ...(embedParentWindow !== undefined ? { parentWindow: embedParentWindow } : {}),
      handlers: {
        onOpen: handleEmbedOpen,
        operate: async action => allowStudyOperation.current ? studyOperation.current?.(action) ?? null : null,
        view: index => embeddedView.current?.(index) ?? null,
        onFocusComment: handleEmbedFocusComment,
        getUnsavedState: () => ({
          projectId: activeStudyTargetRef.current?.projectId ?? null,
          dirty: unsavedGuardRef.current.dirty,
          pendingStrokeCount: unsavedGuardRef.current.unconfirmedCount,
          activeDraftId: unsavedGuardRef.current.activeDraftId,
          commitLifecycle: unsavedGuardRef.current.commitLifecycle,
        }),
        onCloseTeardown: () => {
          embedOpenGenRef.current += 1
          clearAuthenticatedScopeRef.current()
        },
      },
    })
    embedBridgeRef.current = bridge
    embedSessionIdRef.current = bridge.sessionId
    setEmbedSessionIdState(bridge.sessionId)
    bridge.emitReady()

    return () => {
      embedOpenGenRef.current += 1
      bridge.dispose()
      if (embedBridgeRef.current === bridge) {
        embedBridgeRef.current = null
        embedSessionIdRef.current = null
      }
    }
  }, [
    bootstrap.embed.enabled,
    bootstrap.embed.allowedParentOrigin,
    bootstrap.embed.readOnly,
    embedParentWindow,
    handleEmbedOpen,
    handleEmbedFocusComment,
  ])

  const handleEmbedFrameShown = React.useCallback(
    (payload: EmbedFrameShownPayload) => {
      embedBridgeRef.current?.emitFrameShown(payload)
    },
    [],
  )

  const handleEmbedRevisionCommitted = React.useCallback(
    (payload: EmbedRevisionCommittedPayload) => {
      embedBridgeRef.current?.emitRevisionCommitted(payload)
    },
    [],
  )

  const handleEmbedCommentCreated = React.useCallback(
    (payload: EmbedCommentCreatedPayload) => {
      embedBridgeRef.current?.emitCommentCreated(payload)
    },
    [],
  )

  const handleEmbedCommentFocused = React.useCallback(
    (payload: EmbedCommentFocusedPayload, requestId?: string) => {
      embedBridgeRef.current?.emitCommentFocused(payload, requestId)
    },
    [],
  )

  const handleEmbedCommentFocusError = React.useCallback(
    (info: { readonly code: string; readonly message: string }, requestId?: string) => {
      embedBridgeRef.current?.emitError(
        {
          code: info.code,
          message: info.message,
          retryable: false,
          commandType: "focusComment",
        },
        requestId,
      )
    },
    [],
  )

  const handleEmbedWriteRejected = React.useCallback(
    (info: { readonly code: string; readonly message: string }) => {
      embedBridgeRef.current?.emitError({
        code: info.code,
        message: info.message,
        retryable: false,
      })
    },
    [],
  )

  const authorizedProjects = React.useMemo(
    () => snapshot?.projects ?? [],
    [snapshot],
  )
  const authorizedStudies = React.useMemo(
    () => snapshot?.allStudies ?? [],
    [snapshot],
  )
  const authorizedProjectIds = React.useMemo(
    () => new Set(authorizedProjects.map((p) => p.projectId)),
    [authorizedProjects],
  )
  const authorizedRecents = React.useMemo(
    () =>
      recentStudies.filter((r) => authorizedProjectIds.has(r.projectId)),
    [recentStudies, authorizedProjectIds],
  )

  const activeProjectDetail: StudioProjectDetail | null =
    activeProjectId && snapshot?.projectDetails[activeProjectId]
      ? snapshot.projectDetails[activeProjectId]
      : null

  const activeStudy: StudioStudyItem | null = React.useMemo(() => {
    if (!activeStudyTarget) return null
    return (
      authorizedStudies.find(
        (s) =>
          s.projectId === activeStudyTarget.projectId &&
          s.volumeRef.id === activeStudyTarget.volumeId,
      ) ?? null
    )
  }, [activeStudyTarget, authorizedStudies])

  const effectiveView: StudioView =
    activeView === "study" && (!activeStudy || !activeStudyTarget)
      ? activeProjectId && activeProjectDetail
        ? "project"
        : "workbench"
      : activeView

  React.useLayoutEffect(() => {
    if (!bootstrap.embed.enabled || effectiveView !== "study" || !activeStudy || importDialogState.open) return
    allowStudyOperation.current = true
    embeddedView.current = index => {
      const target = activeStudyTargetRef.current
      const { projectId, volumeRef, sliceCount } = activeStudy
      if (!target || target.volumeId !== volumeRef.id || target.projectId !== projectId) return null
      if (index !== undefined) {
        if (index >= sliceCount || unsavedGuardRef.current.dirty) return null
        handleStudySliceChange(projectId, volumeRef.id, index)
      }
      return { sliceIndex: index ?? target.sliceIndex, sliceCount }
    }
    return () => {
      allowStudyOperation.current = false
      embeddedView.current = null
    }
  }, [activeStudy, bootstrap.embed.enabled, effectiveView, handleStudySliceChange, importDialogState.open])

  const railCollapsed =
    effectiveView === "study"
      ? (studyRailOverride ?? true)
      : userSidebarCollapsed

  const toggleRail = () => {
    if (effectiveView === "study") {
      setStudyRailOverride((prev) => !(prev ?? true))
      return
    }
    const next = !userSidebarCollapsed
    setUserSidebarCollapsed(next)
    if (resolvedWorkspaceId) {
      persistState(resolvedWorkspaceId, {
        activeView,
        activeProjectId,
        activeStudy: activeStudyTarget,
        recentStudies,
        sidebarCollapsed: next,
      })
    }
  }

  const isDark =
    theme === "dark" ||
    (theme === "system" &&
      typeof document !== "undefined" &&
      document.documentElement.classList.contains("dark"))

  const toggleTheme = () => {
    setTheme(isDark ? "light" : "dark")
  }

  const filteredProjects = React.useMemo(() => {
    const q = projectsFilter.trim().toLowerCase()
    if (!q) return authorizedProjects
    return authorizedProjects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.projectId.toLowerCase().includes(q),
    )
  }, [authorizedProjects, projectsFilter])

  const filteredLibraryStudies = React.useMemo(() => {
    const q = libraryFilter.trim().toLowerCase()
    return authorizedStudies.filter((study) => {
      if (
        libraryProjectFilter !== "all" &&
        study.projectId !== libraryProjectFilter
      ) {
        return false
      }
      if (!q) return true
      const hay = [
        study.name,
        study.projectName,
        study.projectId,
        formatArtifactRef(study.volumeRef),
        studyStatusLabel(study.status),
        ...study.segmentations.map((s) => `${s.name} ${formatArtifactRef(s.ref)}`),
      ]
        .join(" ")
        .toLowerCase()
      return hay.includes(q)
    })
  }, [authorizedStudies, libraryFilter, libraryProjectFilter])

  const healthStatus = snapshot?.health?.data.status
    ? snapshot.health.data.status
    : workspaceError
      ? "unreachable"
      : isLoadingWorkspace
        ? "connecting"
        : "idle"

  return (
    <div
      className="flex h-dvh min-h-[600px] w-full overflow-hidden bg-sidebar text-foreground"
      data-testid="studio-shell"
      data-theme-mode={isDark ? "dark" : "light"}
      data-embed-mode={bootstrap.embed.enabled ? "true" : "false"}
      data-embed-session-id={embedSessionIdState ?? ""}
      data-readonly={embedReadOnly ? "true" : "false"}
    >
      {/* Collapsible Left Navigation Rail (Auto-hides to 0px in Study mode; opens as clean 228px slide-over overlay!) */}
      {effectiveView === "study" && !bootstrap.embed.enabled && !railCollapsed ? (
        <div
          aria-hidden="true"
          onClick={() => toggleRail()}
          className="fixed inset-0 z-30 bg-black/25 backdrop-blur-[1px]"
        />
      ) : null}
      <nav
        aria-label="主导航"
        data-testid="studio-rail"
        data-collapsed={railCollapsed ? "true" : "false"}
        className={
          effectiveView === "study" && !bootstrap.embed.enabled
            ? railCollapsed
              ? "flex w-0 shrink-0 flex-col gap-1 overflow-hidden border-0 px-0 py-0 transition-[width] duration-150"
              : "fixed inset-y-0 left-0 z-40 flex w-[228px] shrink-0 flex-col gap-1 overflow-hidden border-r border-sidebar-border bg-sidebar px-3 py-3 shadow-2xl"
            : `flex shrink-0 flex-col gap-1 overflow-hidden py-3 transition-[width] duration-150 ${
                railCollapsed ? "w-[60px] px-2" : "w-[228px] px-3"
              }`
        }
      >
        {/* Brand */}
        <button
          type="button"
          data-testid="studio-brand-header"
          onClick={() => navigateToTopView("workbench")}
          title={
            studioBranding.subtitle
              ? `${studioBranding.productName} · ${studioBranding.subtitle}`
              : `${studioBranding.productName} · 研究目录`
          }
          className={`mb-3 flex min-h-9 items-center gap-2.5 rounded-lg text-left font-semibold tracking-tight transition-colors hover:bg-sidebar-accent/70 ${
            railCollapsed ? "justify-center px-0 py-1" : "px-2 py-1"
          }`}
        >
          {studioBranding.logoDataUrl ? (
            <img
              src={studioBranding.logoDataUrl}
              alt={studioBranding.productName}
              data-testid="studio-brand-logo-img"
              className="size-7 shrink-0 rounded-lg object-contain"
            />
          ) : (
            <span className="studio-logo-mark shrink-0" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
          {!railCollapsed ? (
            <div className="min-w-0 flex-1">
              <div
                className="truncate text-[15px] leading-tight"
                data-testid="studio-brand-name"
              >
                {studioBranding.productName}
              </div>
              {studioBranding.subtitle ? (
                <div
                  className="mt-0.5 truncate text-[10.5px] font-normal text-muted-foreground"
                  data-testid="studio-brand-subtitle"
                >
                  {studioBranding.subtitle}
                </div>
              ) : null}
            </div>
          ) : null}
        </button>

        {/* Global Ctrl+K Search Trigger */}
        <button
          type="button"
          data-testid="rail-search-btn"
          title="搜索授权项目与检查 (Ctrl+K)"
          onClick={() => setSearchOpen(true)}
          className={`mb-2 flex h-9 items-center gap-2.5 rounded-lg border border-sidebar-border bg-background text-sm text-muted-foreground transition-colors hover:text-foreground ${
            railCollapsed ? "justify-center px-0" : "px-3"
          }`}
        >
          <SearchIcon className="size-4 shrink-0" />
          {!railCollapsed ? (
            <>
              <span className="truncate">搜索</span>
              <kbd className="ml-auto rounded border border-border px-1.5 py-0.5 font-sans text-[11px] text-muted-foreground">
                Ctrl K
              </kbd>
            </>
          ) : null}
        </button>

        {/* Primary Navigation Links (capped at <= 6 destinations including Settings) */}
        <button
          type="button"
          data-testid="nav-workbench"
          data-nav-primary="true"
          title="研究目录"
          onClick={() => navigateToTopView("workbench")}
          className={`flex h-9 items-center gap-2.5 rounded-lg text-sm transition-colors ${
            railCollapsed ? "justify-center px-0" : "px-3"
          } ${
            effectiveView === "workbench"
              ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground shadow-xs"
              : "text-sidebar-foreground hover:bg-sidebar-accent/70"
          }`}
        >
          <HomeIcon className="size-4 shrink-0" />
          {!railCollapsed ? <span className="truncate">研究目录</span> : null}
        </button>

        <button
          type="button"
          data-testid="nav-projects"
          data-nav-primary="true"
          title="研究项目"
          onClick={() => navigateToTopView("projects")}
          className={`flex h-9 items-center gap-2.5 rounded-lg text-sm transition-colors ${
            railCollapsed ? "justify-center px-0" : "px-3"
          } ${
            effectiveView === "projects"
              ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground shadow-xs"
              : "text-sidebar-foreground hover:bg-sidebar-accent/70"
          }`}
        >
          <FolderOpenIcon className="size-4 shrink-0" />
          {!railCollapsed ? (
            <>
              <span className="truncate">研究项目</span>
              <span className="ml-auto text-xs text-muted-foreground">
                {authorizedProjects.length}
              </span>
            </>
          ) : null}
        </button>

        <button
          type="button"
          data-testid="nav-library"
          data-nav-primary="true"
          title="影像库"
          onClick={() => navigateToTopView("library")}
          className={`flex h-9 items-center gap-2.5 rounded-lg text-sm transition-colors ${
            railCollapsed ? "justify-center px-0" : "px-3"
          } ${
            effectiveView === "library"
              ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground shadow-xs"
              : "text-sidebar-foreground hover:bg-sidebar-accent/70"
          }`}
        >
          <LayersIcon className="size-4 shrink-0" />
          {!railCollapsed ? (
            <>
              <span className="truncate">影像库</span>
              <span className="ml-auto text-xs text-muted-foreground">
                {authorizedStudies.length}
              </span>
            </>
          ) : null}
        </button>

        <button
          type="button"
          data-testid="nav-reviews"
          data-nav-primary="true"
          title="审核队列"
          onClick={() => navigateToTopView("reviews")}
          className={`flex h-9 items-center gap-2.5 rounded-lg text-sm transition-colors ${
            railCollapsed ? "justify-center px-0" : "px-3"
          } ${
            effectiveView === "reviews"
              ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground shadow-xs"
              : "text-sidebar-foreground hover:bg-sidebar-accent/70"
          }`}
        >
          <FileCheck2Icon className="size-4 shrink-0" />
          {!railCollapsed ? (
            <>
              <span className="truncate">审核队列</span>
              <span
                data-testid="nav-reviews-badge"
                data-project-id={activeProjectId ?? ""}
                className="ml-auto font-mono text-xs text-warm-clay"
              >
                {activeProjectId
                  ? (projectPendingReviews[activeProjectId] ?? 0)
                  : 0}
              </span>
            </>
          ) : null}
        </button>

        <button
          type="button"
          data-testid="nav-history"
          data-nav-primary="true"
          title="研究记录"
          onClick={() => navigateToTopView("history")}
          className={`flex h-9 items-center gap-2.5 rounded-lg text-sm transition-colors ${
            railCollapsed ? "justify-center px-0" : "px-3"
          } ${
            effectiveView === "history"
              ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground shadow-xs"
              : "text-sidebar-foreground hover:bg-sidebar-accent/70"
          }`}
        >
          <HistoryIcon className="size-4 shrink-0" />
          {!railCollapsed ? <span className="truncate">研究记录</span> : null}
        </button>

        {/* Authorized Research Projects Quick Rail */}
        {!railCollapsed ? (
          <section className="mt-4 flex min-h-0 flex-1 flex-col gap-1 border-t border-sidebar-border pt-3">
            <div className="flex items-center justify-between px-2.5 pb-1">
              <span className="text-xs font-medium text-muted-foreground">
                研究项目
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                title="新建研究项目"
                aria-label="新建研究项目"
                data-testid="rail-create-project-btn"
                onClick={() => setCreateProjectOpen(true)}
              >
                <PlusIcon />
              </Button>
            </div>
            <div
              className="flex flex-1 flex-col gap-0.5 overflow-y-auto"
              data-testid="rail-projects-list"
            >
              {authorizedProjects.map((proj) => {
                const isSelected =
                  (effectiveView === "project" || effectiveView === "study") &&
                  activeProjectId === proj.projectId
                return (
                  <button
                    key={proj.projectId}
                    type="button"
                    title={proj.name}
                    data-testid={`rail-project-${proj.projectId}`}
                    onClick={() => navigateToProject(proj.projectId, proj)}
                    className={`flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] transition-colors ${
                      isSelected
                        ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground shadow-xs"
                        : "text-sidebar-foreground hover:bg-sidebar-accent/70"
                    }`}
                  >
                    <FolderIcon className="size-3.5 shrink-0 text-warm-clay" />
                    <span className="truncate">{proj.name}</span>
                  </button>
                )
              })}
              {authorizedProjects.length === 0 && !isLoadingWorkspace ? (
                <span className="px-2.5 py-2 text-xs text-muted-foreground">
                  暂无项目
                </span>
              ) : null}
            </div>
          </section>
        ) : (
          <div className="flex-1" />
        )}

        {/* Rail Footer: Theme Toggle, Settings & Core Connection */}
        <div className="flex flex-col gap-1 border-t border-sidebar-border pt-2">
          <button
            type="button"
            data-testid="nav-settings"
            data-nav-primary="true"
            title="设置中心 (Ctrl+,)"
            onClick={() => navigateToTopView("settings")}
            className={`flex h-9 items-center gap-2.5 rounded-lg text-sm transition-colors ${
              railCollapsed ? "justify-center px-0" : "px-3"
            } ${
              effectiveView === "settings"
                ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground shadow-xs"
                : "text-sidebar-foreground hover:bg-sidebar-accent/70"
            }`}
          >
            <SettingsIcon className="size-4 shrink-0" />
            {!railCollapsed ? (
              <>
                <span className="truncate">设置</span>
                <kbd className="ml-auto rounded border border-border px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                  Ctrl ,
                </kbd>
              </>
            ) : null}
          </button>

          <button
            type="button"
            data-testid="theme-toggle"
            title={isDark ? "切换为浅色模式" : "切换为深色模式"}
            onClick={toggleTheme}
            className={`flex h-9 items-center gap-2.5 rounded-lg text-sm text-sidebar-foreground transition-colors hover:bg-sidebar-accent/70 ${
              railCollapsed ? "justify-center px-0" : "px-3"
            }`}
          >
            {isDark ? (
              <SunIcon className="size-4 shrink-0 text-warm-clay" />
            ) : (
              <MoonIcon className="size-4 shrink-0" />
            )}
            {!railCollapsed ? (
              <span className="truncate">
                {isDark ? "浅色模式" : "深色模式"}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            data-testid="connection-btn"
            title="Core 服务连接设置"
            onClick={() => setConnectionOpen(true)}
            className={`flex h-9 items-center gap-2.5 rounded-lg text-sm text-sidebar-foreground transition-colors hover:bg-sidebar-accent/70 ${
              railCollapsed ? "justify-center px-0" : "px-3"
            }`}
          >
            <ServerIcon className="size-4 shrink-0" />
            {!railCollapsed ? (
              <span className="truncate">Core 连接</span>
            ) : null}
          </button>
        </div>
      </nav>

      {/* Main Elevated Warm Atelier Paper Shell */}
      <div
        className={`m-1.5 flex min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-border bg-background shadow-xs ${
          effectiveView === "study" && !bootstrap.embed.enabled ? "" : "ml-0"
        }`}
      >
        {/* Top Sticky Header (suppressed in full-Studio Study mode where StudyWorkspaceView owns the single unified 48px header!) */}
        {effectiveView === "study" && !bootstrap.embed.enabled ? null : (
        <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border px-4">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="收起或展开导航栏"
              aria-expanded={!railCollapsed}
              data-testid="sidebar-toggle"
              onClick={toggleRail}
            >
              {railCollapsed ? <PanelLeftOpenIcon /> : <PanelLeftCloseIcon />}
            </Button>

            <Separator orientation="vertical" className="h-4" />

            {/* Breadcrumb */}
            <nav
              aria-label="当前位置"
              data-testid="studio-breadcrumb"
              className="flex min-w-0 items-center gap-1.5 text-sm font-medium"
            >
              <button
                type="button"
                onClick={() => navigateToTopView("workbench")}
                className="truncate text-muted-foreground transition-colors hover:text-warm-clay"
              >
                研究目录
              </button>
              {effectiveView === "projects" ? (
                <>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">研究项目</span>
                </>
              ) : null}
              {effectiveView === "library" ? (
                <>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">影像库</span>
                </>
              ) : null}
              {effectiveView === "reviews" ? (
                <>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">审核队列</span>
                </>
              ) : null}
              {effectiveView === "history" ? (
                <>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">研究记录</span>
                </>
              ) : null}
              {effectiveView === "settings" ? (
                <>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">设置中心</span>
                </>
              ) : null}
              {(effectiveView === "project" || effectiveView === "study") &&
              activeProjectDetail ? (
                <>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <button
                    type="button"
                    onClick={() =>
                      navigateToProject(activeProjectDetail.summary.projectId)
                    }
                    className={`max-w-[200px] truncate transition-colors hover:text-warm-clay ${
                      effectiveView === "study" ? "text-muted-foreground" : "text-foreground"
                    }`}
                  >
                    {activeProjectDetail.summary.name}
                  </button>
                </>
              ) : null}
              {effectiveView === "study" && activeStudy ? (
                <>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="max-w-[220px] truncate text-foreground">
                    {activeStudy.name}
                  </span>
                </>
              ) : null}
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Badge
              variant={
                healthStatus === "ok"
                  ? "secondary"
                  : healthStatus === "unreachable"
                    ? "destructive"
                    : "outline"
              }
              data-testid="studio-health-badge"
              className="gap-1.5"
            >
              <span
                className={`size-2 rounded-full ${
                  healthStatus === "ok"
                    ? "bg-emerald-500"
                    : healthStatus === "unreachable"
                      ? "bg-destructive"
                      : "bg-brand-clay"
                }`}
              />
              {healthStatus === "ok"
                ? `Core · ${resolvedWorkspaceId || "已连接"}`
                : healthStatus}
            </Badge>

            {!bootstrap.embed.enabled ? (
              <Button
                type="button"
                variant={agentSidebarOpen ? "default" : "outline"}
                size="xs"
                aria-pressed={agentSidebarOpen}
                data-testid="header-agent-sidebar-toggle"
                onClick={() => setAgentSidebarOpen((v) => !v)}
                className="gap-1.5"
              >
                <BotIcon className="size-3.5" aria-hidden="true" />
                <span>AI 助手</span>
                {agentSidebarRunning ? (
                  <span className="size-1.5 animate-pulse rounded-full bg-brand-clay" />
                ) : null}
              </Button>
            ) : null}

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="刷新工作空间"
              title="刷新工作空间"
              disabled={isLoadingWorkspace}
              data-testid="studio-refresh-btn"
              onClick={() =>
                void refreshWorkspace(undefined, { preserveCurrentRoute: true })
              }
            >
              <RefreshCwIcon
                className={isLoadingWorkspace ? "animate-spin" : undefined}
              />
            </Button>
          </div>
        </header>
        )}

        {/* Main Content Surface */}
        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {/* MS-63 Runtime Diagnostics: Worker Recovery & Reloaded Active Core Jobs */}
          {(snapshot?.health && snapshot.health.data.worker.status !== "ok") ||
          explicitWorkerError ||
          (snapshot?.activeJobs && snapshot.activeJobs.length > 0) ? (
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-4 pt-3">
              <WorkerRecoveryBanner
                health={snapshot?.health ?? null}
                explicitWorkerError={explicitWorkerError}
                isRecovering={isRecoveringWorker}
                isRechecking={isLoadingWorkspace}
                onRecoverWorker={() => void handleRecoverWorker()}
                onRecheckHealth={() =>
                  void refreshWorkspace(undefined, { preserveCurrentRoute: true })
                }
              />
              {snapshot?.activeJobs && snapshot.activeJobs.length > 0 ? (
                <RecoveredCoreJobsBanner
                  activeJobs={snapshot.activeJobs}
                  isRefreshing={isLoadingWorkspace}
                  onRefreshJobs={() =>
                    void refreshWorkspace(undefined, { preserveCurrentRoute: true })
                  }
                />
              ) : null}
            </div>
          ) : null}

          {/* Global Workspace Error Banner */}
          {workspaceError ? (
            <div className="mx-auto w-full max-w-5xl px-6 pt-6">
              <Alert variant="destructive" data-testid="workspace-error-alert">
                <div className="flex items-center gap-2">
                  <AlertTriangleIcon className="size-4 shrink-0" />
                  <AlertTitle>
                    Core 工作空间连接异常 ({workspaceError.code})
                  </AlertTitle>
                </div>
                <AlertDescription className="mt-1">
                  {workspaceError.message}
                </AlertDescription>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    data-testid="workspace-retry-btn"
                    onClick={() =>
                      void refreshWorkspace(undefined, {
                        preserveCurrentRoute: true,
                      })
                    }
                  >
                    <RefreshCwIcon data-icon="inline-start" />
                    重试连接
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setConnectionOpen(true)}
                  >
                    配置 Core 连接
                  </Button>
                </div>
              </Alert>
            </div>
          ) : null}

          {/* Initial Loading State */}
          {isLoadingWorkspace && !snapshot ? (
            <div
              className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-8"
              data-testid="workspace-loading"
            >
              <div className="flex items-center justify-between">
                <Skeleton className="h-8 w-44" />
                <Skeleton className="h-8 w-28" />
              </div>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <Skeleton className="h-44 rounded-xl" />
                <Skeleton className="h-44 rounded-xl" />
                <Skeleton className="h-44 rounded-xl" />
              </div>
              <Skeleton className="h-32 rounded-xl" />
            </div>
          ) : null}

          {/* VIEW SETTINGS: CLINMESH-STYLE SETTINGS CENTER */}
          {effectiveView === "settings" ? (
            <StudioSettingsView
              connection={connection}
              snapshot={snapshot}
              sidebarCollapsed={userSidebarCollapsed}
              initialSection={settingsInitialSection}
              fetchImpl={fetchImpl}
              onBackToWorkspace={() => {
                if (activeStudyTarget && activeStudy) {
                  setActiveView("study")
                } else {
                  navigateToTopView("workbench")
                }
              }}
              onToggleSidebarDefault={(nextCollapsed) => {
                setUserSidebarCollapsed(nextCollapsed)
                if (resolvedWorkspaceId) {
                  persistState(resolvedWorkspaceId, {
                    activeView,
                    activeProjectId,
                    activeStudy: activeStudyTarget,
                    recentStudies,
                    sidebarCollapsed: nextCollapsed,
                  })
                }
              }}
              onOpenConnectionDialog={() => setConnectionOpen(true)}
              onOpenAgentSidebar={() => setAgentSidebarOpen(true)}
              onOpenCasesDirectory={() => navigateToTopView("cases")}
              onRefreshWorkspace={() =>
                void refreshWorkspace(undefined, { preserveCurrentRoute: true })
              }
              onOpenArtifactTarget={(target, embedOrigins) => {
                if (target.viewUrl) {
                  setActiveOpenArtifact({ target, embedOrigins })
                }
              }}
              onPromptInAgent={(promptText) => {
                setAgentSidebarOpen(true)
                setAgentExternalPrompt({
                  nonce: Date.now(),
                  text: promptText,
                  attachSlice: false,
                })
              }}
            />
          ) : null}

          {/* VIEW 1: UNIFIED RESEARCH DIRECTORY HOME (Prototype C: Projects + Case Packages + AI Scripts) */}
          {snapshot && effectiveView === "workbench" ? (
            <ResearchDirectoryView
              client={client}
              connection={connection}
              workspaceId={resolvedWorkspaceId}
              workspaceName={snapshot.workspaceName}
              projects={authorizedProjects}
              projectDetails={snapshot.projectDetails}
              recentStudies={authorizedRecents}
              readOnly={embedReadOnly}
              fetchImpl={fetchImpl}
              activeFilter={directoryFilter}
              onFilterChange={setDirectoryFilter}
              onResumeProject={handleResumeProject}
              onResumeCaseSetup={handleResumeCaseSetup}
              resumingSetupProjectId={resumingSetupProjectId}
              caseStartStatus={caseStartStatus}
              onInspectProject={(proj) => navigateToProject(proj.projectId, proj)}
              onStartCaseProject={handleStartCaseProject}
              onOpenCreateProject={() => setCreateProjectOpen(true)}
              onOpenImportData={() =>
                setImportDialogState({
                  open: true,
                  projectId: activeProjectId ?? authorizedProjects[0]?.projectId ?? null,
                  targetVolumeRef: null,
                  targetVolumeName: null,
                })
              }
              onOpenImportBundle={() => setProjectImportOpen(true)}
              onOpenAiModelsSettings={() => {
                setSettingsInitialSection("ai-segmentation")
                navigateToTopView("settings")
              }}
              onWorkspaceMutated={async () => {
                await refreshWorkspace(undefined, { preserveCurrentRoute: true })
              }}
              onOpenCaseStudy={handleOpenCaseStudy}
            />
          ) : null}

          {/* VIEW 2: RESEARCH PROJECTS (研究项目目录) */}
          {snapshot && effectiveView === "projects" ? (
            <div
              className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-8"
              data-testid="projects-view"
            >
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h1 className="text-2xl font-semibold tracking-tight">
                    研究项目
                  </h1>
                  <p className="text-xs text-muted-foreground">
                    每个研究项目拥有独立的资源修订与草稿作用域，可安全导入同一源检查。
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="projects-import-bundle-btn"
                    onClick={() => setProjectImportOpen(true)}
                  >
                    <UploadIcon data-icon="inline-start" />
                    导入项目包 (.msproj.tar)
                  </Button>
                  <Button
                    type="button"
                    data-testid="projects-create-btn"
                    onClick={() => setCreateProjectOpen(true)}
                  >
                    <FolderPlusIcon data-icon="inline-start" />
                    新建项目
                  </Button>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <Input
                  type="search"
                  placeholder="按项目名称或 ID 筛选…"
                  value={projectsFilter}
                  onChange={(e) => setProjectsFilter(e.target.value)}
                  data-testid="projects-filter-input"
                  className="max-w-sm"
                />
                <span className="text-xs text-muted-foreground">
                  共 {filteredProjects.length} 个授权项目
                </span>
              </div>

              {filteredProjects.length > 0 ? (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {filteredProjects.map((proj) => {
                    const detail = snapshot.projectDetails[proj.projectId]
                    return (
                      <Card
                        key={proj.projectId}
                        data-testid={`project-card-${proj.projectId}`}
                      >
                        <CardHeader>
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground">
                                <FolderIcon className="size-4" />
                              </span>
                              <div className="flex min-w-0 flex-col">
                                <CardTitle className="truncate">
                                  {proj.name}
                                </CardTitle>
                                <CardDescription className="truncate font-mono">
                                  {proj.projectId}
                                </CardDescription>
                              </div>
                            </div>
                            <Badge variant="secondary">
                              {detail?.studies.length ?? 0} 项检查
                            </Badge>
                          </div>
                        </CardHeader>
                        <CardContent className="flex items-center gap-4 text-xs text-muted-foreground">
                          <span>总资源：{proj.artifactCount}</span>
                          <span>
                            打开草稿：{detail?.openDraftCount ?? 0}
                          </span>
                        </CardContent>
                        <CardFooter>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              setImportDialogState({
                                open: true,
                                projectId: proj.projectId,
                                targetVolumeRef: null,
                                targetVolumeName: null,
                              })
                            }
                          >
                            <UploadIcon data-icon="inline-start" />
                            导入影像
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            onClick={() => navigateToProject(proj.projectId, proj)}
                            data-testid={`open-project-${proj.projectId}`}
                          >
                            打开项目
                            <ArrowRightIcon data-icon="inline-end" />
                          </Button>
                        </CardFooter>
                      </Card>
                    )
                  })}
                </div>
              ) : (
                <Card className="border-dashed">
                  <CardHeader>
                    <CardTitle>没有匹配的研究项目</CardTitle>
                    <CardDescription>
                      调整筛选关键词或新建一个研究项目。
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <Button
                      type="button"
                      onClick={() => setCreateProjectOpen(true)}
                    >
                      <FolderPlusIcon data-icon="inline-start" />
                      新建研究项目
                    </Button>
                  </CardContent>
                </Card>
              )}
            </div>
          ) : null}

          {/* VIEW 3: IMAGING LIBRARY (跨项目影像库) */}
          {snapshot && effectiveView === "library" ? (
            <div
              className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-8"
              data-testid="library-view"
            >
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h1 className="text-2xl font-semibold tracking-tight">
                    影像库
                  </h1>
                  <p className="text-xs text-muted-foreground">
                    跨所有已授权项目检索 CT 体数据、实际层数、物理间距、来源修订与分割草稿状态。
                  </p>
                </div>
                {authorizedProjects.length > 0 ? (
                  <Button
                    type="button"
                    onClick={() =>
                      setImportDialogState({
                        open: true,
                        projectId:
                          libraryProjectFilter !== "all"
                            ? libraryProjectFilter
                            : authorizedProjects[0].projectId,
                        targetVolumeRef: null,
                        targetVolumeName: null,
                      })
                    }
                  >
                    <UploadIcon data-icon="inline-start" />
                    导入检查
                  </Button>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <Input
                  type="search"
                  placeholder="搜索检查名称、项目、修订 ID 或状态…"
                  value={libraryFilter}
                  onChange={(e) => setLibraryFilter(e.target.value)}
                  data-testid="library-filter-input"
                  className="max-w-sm"
                />
                <select
                  aria-label="按项目筛选"
                  data-testid="library-project-filter"
                  value={libraryProjectFilter}
                  onChange={(e) => setLibraryProjectFilter(e.target.value)}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40"
                >
                  <option value="all">全部授权项目</option>
                  {authorizedProjects.map((proj) => (
                    <option key={proj.projectId} value={proj.projectId}>
                      {proj.name}
                    </option>
                  ))}
                </select>
                <span className="text-xs text-muted-foreground">
                  {filteredLibraryStudies.length} 项检查
                </span>
              </div>

              {filteredLibraryStudies.length > 0 ? (
                <div
                  className="overflow-hidden rounded-xl border border-border bg-card"
                  data-testid="library-studies-list"
                >
                  {filteredLibraryStudies.map((study, idx) => (
                    <div
                      key={study.key}
                      data-testid={`library-study-row-${study.projectId}-${study.volumeRef.id}`}
                      className={`flex flex-wrap items-center justify-between gap-4 px-4 py-3.5 transition-colors hover:bg-muted/50 ${
                        idx > 0 ? "border-t border-border" : ""
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <div className="flex h-11 w-14 shrink-0 items-center justify-center rounded-lg bg-medical-canvas text-brand-clay">
                          <ScanIcon className="size-5" />
                        </div>
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-semibold">
                              {study.name}
                            </span>
                            <Badge variant="outline" className="text-[11px]">
                              {study.projectName}
                            </Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                            <span>{study.sliceCount} 层</span>
                            <span>{formatSpacingMm(study.spacingMm)}</span>
                            <span>{formatArtifactRef(study.volumeRef)}</span>
                            {study.segmentations[0] ? (
                              <span>
                                SEG {formatArtifactRef(study.segmentations[0].ref)}
                              </span>
                            ) : null}
                            {study.drafts.length > 0 ? (
                              <span className="text-warm-clay">
                                {study.drafts.length} 份草稿
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2.5">
                        <Badge variant={statusBadgeVariant(study.status)}>
                          {studyStatusLabel(study.status)}
                        </Badge>
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => openStudy(study)}
                          data-testid={`library-open-study-${study.projectId}-${study.volumeRef.id}`}
                        >
                          打开检查
                          <ArrowRightIcon data-icon="inline-end" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <Card className="border-dashed" data-testid="library-empty">
                  <CardHeader>
                    <CardTitle>暂无匹配的检查</CardTitle>
                    <CardDescription>
                      {authorizedProjects.length === 0
                        ? "请先创建研究项目并流式导入 CT 与对应分割。"
                        : "请调整筛选条件，或向项目导入新的 CT 与分割检查。"}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => navigateToTopView("workbench")}
                    >
                      返回研究目录
                    </Button>
                  </CardContent>
                </Card>
              )}
            </div>
          ) : null}

          {/* VIEW 4: PROJECT DETAIL (单项目检查列表与导入入口) */}
          {snapshot && effectiveView === "project" && activeProjectId ? (
            <div
              className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-8"
              data-testid="project-detail-view"
              data-project-id={activeProjectId}
            >
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <h1
                      className="text-2xl font-semibold tracking-tight"
                      data-testid="project-detail-title"
                    >
                      {activeProjectDetail?.summary.name ?? activeProjectId}
                    </h1>
                    <Badge variant="outline" className="font-mono text-xs">
                      {activeProjectId}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    项目独立作用域 · 导入的 CT、分割与草稿均与其他项目完全隔离
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={isLoadingProjectDetail}
                    onClick={() => void refreshSingleProject(activeProjectId)}
                  >
                    <RefreshCwIcon
                      data-icon="inline-start"
                      className={isLoadingProjectDetail ? "animate-spin" : undefined}
                    />
                    刷新项目
                  </Button>
                  <Button
                    type="button"
                    data-testid="project-import-btn"
                    onClick={() =>
                      setImportDialogState({
                        open: true,
                        projectId: activeProjectId,
                        targetVolumeRef: null,
                        targetVolumeName: null,
                      })
                    }
                  >
                    <UploadIcon data-icon="inline-start" />
                    流式上传并导入 CT / 分割
                  </Button>
                </div>
              </div>

              {projectDetailError ? (
                <Alert variant="destructive" data-testid="project-detail-error">
                  <div className="flex items-center gap-2">
                    <AlertTriangleIcon className="size-4 shrink-0" />
                    <AlertTitle>
                      加载项目失败 ({projectDetailError.code})
                    </AlertTitle>
                  </div>
                  <AlertDescription>{projectDetailError.message}</AlertDescription>
                  <div className="mt-3 flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void refreshSingleProject(activeProjectId)}
                    >
                      <RefreshCwIcon data-icon="inline-start" />
                      重试
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => navigateToTopView("workbench")}
                    >
                      返回研究目录
                    </Button>
                  </div>
                </Alert>
              ) : null}

              {isLoadingProjectDetail && !activeProjectDetail ? (
                <div className="flex flex-col gap-3">
                  <Skeleton className="h-24 rounded-xl" />
                  <Skeleton className="h-24 rounded-xl" />
                </div>
              ) : activeProjectDetail && activeProjectDetail.studies.length > 0 ? (
                <div
                  className="flex flex-col gap-3"
                  data-testid="project-studies-list"
                >
                  {activeProjectDetail.studies.map((study) => (
                    <Card
                      key={study.key}
                      data-testid={`project-study-card-${study.volumeRef.id}`}
                    >
                      <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-5">
                        <div className="flex min-w-0 flex-1 items-center gap-3.5">
                          <div className="flex h-12 w-16 shrink-0 items-center justify-center rounded-lg bg-medical-canvas text-brand-clay">
                            <ScanIcon className="size-5" />
                          </div>
                          <div className="flex min-w-0 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-base font-semibold">
                                {study.name}
                              </span>
                              <Badge variant={statusBadgeVariant(study.status)}>
                                {studyStatusLabel(study.status)}
                              </Badge>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-muted-foreground">
                              <span>{study.sliceCount} 层</span>
                              <span>{formatSpacingMm(study.spacingMm)}</span>
                              <span>来源 {formatArtifactRef(study.volumeRef)}</span>
                              {study.segmentations[0] ? (
                                <span>
                                  分割 {formatArtifactRef(study.segmentations[0].ref)} (
                                  {study.segmentations[0].segmentCount} 对象)
                                </span>
                              ) : null}
                              {study.drafts.length > 0 ? (
                                <span className="font-medium text-warm-clay">
                                  草稿 {study.drafts[0].draftId}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setImportDialogState({
                                open: true,
                                projectId: activeProjectId,
                                targetVolumeRef: study.volumeRef,
                                targetVolumeName: study.name,
                              })
                            }
                          >
                            <UploadIcon data-icon="inline-start" />
                            导入 SEG
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            data-testid={`open-study-${study.volumeRef.id}`}
                            onClick={() => openStudy(study)}
                          >
                            打开检查
                            <ArrowRightIcon data-icon="inline-end" />
                          </Button>
                        </div>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              ) : (
                <Card
                  className="border-dashed"
                  data-testid="project-empty-state"
                >
                  <CardHeader>
                    <CardTitle>该项目尚未导入影像检查</CardTitle>
                    <CardDescription>
                      点击下方按钮流式上传并导入 DICOM CT 序列（支持多文件选择）或 NIfTI 体数据，以及匹配的 DICOM SEG 分割。
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <Button
                      type="button"
                      data-testid="project-empty-import-btn"
                      onClick={() =>
                        setImportDialogState({
                          open: true,
                          projectId: activeProjectId,
                          targetVolumeRef: null,
                          targetVolumeName: null,
                        })
                      }
                    >
                      <UploadIcon data-icon="inline-start" />
                      流式上传并导入 CT 与分割
                    </Button>
                  </CardContent>
                </Card>
              )}

              {/* MS-62 (WEB-01.a) Project Migration, Provenance & Restricted Exchange */}
              {activeProjectDetail ? (
                <ProjectExchangePanel
                  key={`${resolvedWorkspaceId}:${activeProjectId}`}
                  mode="project"
                  client={client}
                  workspaceId={resolvedWorkspaceId}
                  projectId={activeProjectId}
                  projectName={activeProjectDetail.summary.name}
                  initialProvenance={activeProjectDetail.importProvenance ?? null}
                  segmentations={activeProjectDetail.studies.flatMap(
                    (s) => s.segmentations,
                  )}
                  onOpenRestrictedImport={() =>
                    setImportDialogState({
                      open: true,
                      projectId: activeProjectId,
                      targetVolumeRef: null,
                      targetVolumeName: null,
                    })
                  }
                  onOpenProject={(pid) => navigateToProject(pid)}
                  onProjectImported={async (out) => {
                    await refreshWorkspace(undefined, {
                      preserveCurrentRoute: true,
                    })
                    await refreshSingleProject(out.projectId)
                  }}
                  onSubmittedAsIsReview={async () => {
                    await refreshSingleProject(activeProjectId)
                    await refreshProjectReviewQueue(activeProjectId)
                  }}
                />
              ) : null}
            </div>
          ) : null}

          {/* VIEW 4B: PROJECT-ISOLATED REVIEW QUEUE (MS-45 AC2 & AC3) */}
          {snapshot && effectiveView === "reviews" ? (
            <div
              className="mx-auto flex w-full max-w-5xl flex-col gap-5 p-6"
              data-testid="top-review-queue-view"
              data-project-id={activeProjectId ?? ""}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h1 className="text-xl font-semibold tracking-tight">
                    审核队列（项目隔离）
                  </h1>
                  <p className="text-sm text-muted-foreground">
                    仅展示当前选定项目的待审核候选修订；点击“查看差异”直接定位首个变化层。
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    aria-label="选择审核队列所属项目"
                    data-testid="review-queue-project-select"
                    value={activeProjectId ?? ""}
                    onChange={(e) => {
                      const nextPid = e.target.value || null
                      setActiveProjectId(nextPid)
                      if (nextPid && !snapshot.projectDetails[nextPid]) {
                        void refreshSingleProject(nextPid)
                      }
                    }}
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
                    disabled={isLoadingReviewQueue || !activeProjectId}
                    onClick={() => void refreshProjectReviewQueue(activeProjectId)}
                    data-testid="top-review-queue-refresh-btn"
                  >
                    <RefreshCwIcon
                      data-icon="inline-start"
                      className={isLoadingReviewQueue ? "animate-spin" : undefined}
                    />
                    刷新队列
                  </Button>
                </div>
              </div>

              {reviewQueueError ? (
                <Alert variant="destructive" data-testid="top-review-queue-error">
                  <div className="flex items-center gap-2">
                    <AlertTriangleIcon className="size-4 shrink-0" />
                    <AlertTitle>
                      加载审核队列失败 ({reviewQueueError.code})
                    </AlertTitle>
                  </div>
                  <AlertDescription>{reviewQueueError.message}</AlertDescription>
                  <div className="mt-3">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isLoadingReviewQueue || !activeProjectId}
                      onClick={() => void refreshProjectReviewQueue(activeProjectId)}
                      data-testid="top-review-queue-retry-btn"
                    >
                      <RefreshCwIcon data-icon="inline-start" />
                      重试加载
                    </Button>
                  </div>
                </Alert>
              ) : projectReviewItems.filter(
                (i) => i.projectId === (activeProjectId ?? reviewQueueProjectId),
              ).length === 0 ? (
                <Card className="border-dashed" data-testid="top-review-queue-empty">
                  <CardHeader>
                    <CardTitle>当前项目暂无审核候选</CardTitle>
                    <CardDescription>
                      纯留言与无修改回复不会生成待审项；仅提交真实候选修订后进入队列。
                    </CardDescription>
                  </CardHeader>
                </Card>
              ) : (
                <div className="flex flex-col gap-3" data-testid="top-review-queue-list">
                  {projectReviewItems
                    .filter(
                      (i) =>
                        i.projectId === (activeProjectId ?? reviewQueueProjectId),
                    )
                    .map((entry) => {
                      const matchedStudy =
                        snapshot.projectDetails[entry.projectId]?.studies.find((s) =>
                          s.segmentations.some(
                            (seg) => seg.ref.id === entry.review.artifactId,
                          ),
                        ) ??
                        snapshot.projectDetails[entry.projectId]?.studies[0] ??
                        null
                      return (
                        <Card
                          key={entry.review.reviewId}
                          data-testid={`top-review-card-${entry.review.reviewId}`}
                          data-project-id={entry.projectId}
                          data-stale={entry.isBaselineStale ? "true" : "false"}
                        >
                          <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-5">
                            <div className="flex min-w-0 flex-1 flex-col gap-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono text-sm font-semibold">
                                  {entry.review.reviewId}
                                </span>
                                <Badge variant="secondary">{entry.projectName}</Badge>
                                <Badge
                                  variant={
                                    entry.review.status === "pending"
                                      ? "default"
                                      : "outline"
                                  }
                                >
                                  {entry.review.status === "pending"
                                    ? "待审核"
                                    : entry.review.status === "approved"
                                      ? "已批准"
                                      : "已拒绝"}
                                </Badge>
                                {entry.isBaselineStale ? (
                                  <Badge
                                    variant="outline"
                                    className="border-amber-500/60 bg-amber-500/15 text-amber-900 dark:text-amber-200"
                                  >
                                    基线已过期 · 需重新比较
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-muted-foreground">
                                <span>
                                  {formatArtifactRef(entry.review.comparisonBaseline)} →{" "}
                                  {formatArtifactRef(entry.review.candidate)}
                                </span>
                                <span>
                                  +{entry.review.summary.totalAddedVoxels}/-
                                  {entry.review.summary.totalRemovedVoxels} 体素 (
                                  {entry.review.summary.netVolumeDeltaMl >= 0 ? "+" : ""}
                                  {entry.review.summary.netVolumeDeltaMl.toFixed(3)} mL)
                                </span>
                                <span className="font-semibold text-warm-clay">
                                  首个变化层:{" "}
                                  {entry.firstChangedSlice !== null
                                    ? `第 ${entry.firstChangedSlice + 1} 层 (z=${entry.firstChangedSlice})`
                                    : "无变化"}
                                </span>
                                {entry.review.decidedBy ? (
                                  <span>
                                    裁决人 {entry.review.decidedBy}
                                    {entry.review.decisionReason
                                      ? ` · ${entry.review.decisionReason}`
                                      : ""}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              disabled={!matchedStudy}
                              data-testid={`top-review-open-${entry.review.reviewId}`}
                              onClick={() => {
                                if (!matchedStudy) return
                                openStudy(matchedStudy, {
                                  sliceIndex:
                                    entry.firstChangedSlice ??
                                    Math.floor(matchedStudy.sliceCount / 2),
                                  initialReviewId: entry.review.reviewId,
                                })
                              }}
                            >
                              <EyeIcon data-icon="inline-start" />
                              {entry.isBaselineStale ? "重新比较与查看" : "查看差异"}
                            </Button>
                          </CardContent>
                        </Card>
                      )
                    })}
                </div>
              )}
            </div>
          ) : null}

          {/* VIEW 4C: PROJECT-ISOLATED RESEARCH HISTORY & VERDICT AUDIT (MS-46 AC3) */}
          {snapshot && effectiveView === "history" ? (
            <ResearchHistoryView
              client={client}
              workspaceId={resolvedWorkspaceId}
              authorizedProjects={authorizedProjects}
              activeProjectId={activeProjectId}
              projectDetail={activeProjectDetail}
              onSelectProject={(nextPid) => {
                setActiveProjectId(nextPid)
                if (nextPid && !snapshot.projectDetails[nextPid]) {
                  void refreshSingleProject(nextPid)
                }
                if (resolvedWorkspaceId) {
                  persistState(resolvedWorkspaceId, {
                    activeView: "history",
                    activeProjectId: nextPid,
                    activeStudy: null,
                    recentStudies,
                    sidebarCollapsed: userSidebarCollapsed,
                  })
                }
                syncUrlRouteHint({
                  view: "history",
                  projectId: nextPid,
                  volumeId: null,
                  sliceIndex: null,
                })
              }}
              onOpenReviewInStudy={(study, reviewId, targetSlice) => {
                openStudy(study, {
                  sliceIndex: targetSlice,
                  initialReviewId: reviewId,
                })
              }}
              onOpenStudyAtSlice={(study, targetSlice) => {
                openStudy(study, {
                  ...(targetSlice !== undefined ? { sliceIndex: targetSlice } : {}),
                })
              }}
            />
          ) : null}

          {/* VIEW 5: STUDY WORKSPACE (中性深色医学画布 + 三平面 MPR 与单层精修) */}
          {snapshot && effectiveView === "study" && activeStudy && activeStudyTarget ? (
            <StudyWorkspaceView
              key={activeStudy.key}
              client={client}
              workspaceId={resolvedWorkspaceId}
              study={activeStudy}
              sliceIndex={activeStudyTarget.sliceIndex}
              activeDraftId={activeStudyTarget.draftId}
              readOnly={embedReadOnly}
              availableOperationIds={activeProjectDetail?.availableOperationIds}
              initialReviewId={activeStudyTarget.initialReviewId ?? null}
              initialCommentId={activeStudyTarget.initialCommentId ?? null}
              focusCommentCommand={focusCommentCommand}
              onPendingReviewCountChange={handlePendingReviewCountChange}
              onSliceChange={handleStudySliceChange}
              onSelectDraft={handleSelectDraft}
              onCreateDraft={handleCreateDraft}
              onDraftHeadUpdated={handleDraftHeadUpdated}
              onFrameShown={handleEmbedFrameShown}
              operationRef={bootstrap.embed.enabled ? studyOperation : undefined}
              onRevisionCommitted={handleEmbedRevisionCommitted}
              onCommentCreated={handleEmbedCommentCreated}
              onCommentFocused={handleEmbedCommentFocused}
              onCommentFocusError={handleEmbedCommentFocusError}
              onWriteRejected={handleEmbedWriteRejected}
              onWorkerUnavailable={(msg) => setExplicitWorkerError(msg)}
              onUnsavedStateChange={handleStudyUnsavedStateChange}
              onOpenImportSeg={(study) =>
                setImportDialogState({
                  open: true,
                  projectId: study.projectId,
                  targetVolumeRef: study.volumeRef,
                  targetVolumeName: study.name,
                })
              }
              onReturnToProject={() => navigateToProject(activeStudy.projectId)}
              onRefreshStudy={() => refreshSingleProject(activeStudy.projectId)}
              onUnauthorized={() => setConnectionOpen(true)}
              projectImportProvenance={activeProjectDetail?.importProvenance ?? null}
              onOpenProject={(pid) => navigateToProject(pid)}
              embedMode={bootstrap.embed.enabled}
              connection={connection}
              fetchImpl={fetchImpl}
              agentSidebarOpen={agentSidebarOpen}
              agentSidebarRunning={agentSidebarRunning}
              healthStatus={healthStatus}
              railCollapsed={railCollapsed}
              onToggleAppRail={toggleRail}
              onToggleAgentSidebar={() => setAgentSidebarOpen((v) => !v)}
              onOpenInspector={() => {
                if (typeof window === "undefined" || window.innerWidth < 1680) {
                  setAgentSidebarOpen(false)
                }
              }}
              localAiSegSheetOpen={localAiSegSheetOpen}
              onLocalAiSegSheetOpenChange={setLocalAiSegSheetOpen}
              onSendPromptToAgent={(prompt) => {
                setAgentSidebarOpen(true)
                setAgentExternalPrompt({
                  nonce: Date.now() + Math.random(),
                  text: prompt.text,
                  attachSlice: prompt.attachSlice ?? true,
                })
              }}
              onNavigateCases={() => navigateToTopView("cases")}
              onOpenAiModelsSettings={() => {
                setSettingsInitialSection("ai-segmentation")
                navigateToTopView("settings")
              }}
              onPublishPlatformStudyContext={setPlatformStudyContext}
              onCollaborationOverlayChange={setCollabOverlay}
              agentBridgeRef={studyAgentBridgeRef}
              initialResumeRecord={
                resumeRecords.find(
                  (r) =>
                    r.projectId === activeStudy.projectId &&
                    r.volumeRef.id === activeStudy.volumeRef.id,
                ) ?? null
              }
              initialEntrySceneRef={activeProjectDetail?.summary.entrySceneRef ?? null}
              onResumeSnapshotChange={handleResumeSnapshotChange}
            />
          ) : null}
        </main>
      </div>

      {/* Independent Collapsible Right-Sidebar Agent (ClinMesh feat/platform-agent-orchestration, Warm Atelier Palette) */}
      {!bootstrap.embed.enabled ? (
        <>
          <StudioAgentPresenceOverlay
            presence={agentPresence}
            canReturnToPreviousView={collabOverlay?.canReturnToPreviousView ?? false}
            savedReturnSliceIndex={collabOverlay?.savedReturnSliceIndex ?? null}
            authorizationBadge={collabOverlay?.authorizationBadge}
            onReturnToPreviousView={collabOverlay?.onReturnToPreviousView}
            onStop={() => agentStopRef.current?.()}
          />
          <StudioClinMeshAgentSidebar
            open={agentSidebarOpen}
            connection={connection}
            fetchImpl={fetchImpl}
            externalPrompt={agentExternalPrompt}
            externalSessionSelect={agentExternalSessionSelect}
            activeOpenArtifactId={activeOpenArtifact?.target.artifactId ?? null}
            onOpenArtifact={(target, embedOrigins) => {
              if (target.viewUrl) {
                setActiveOpenArtifact({ target, embedOrigins })
                return
              }
              void openOpenArtifact(connection, target.artifactId, { fetchImpl })
                .then((opened) => {
                  setActiveOpenArtifact({
                    target: {
                      artifactId: opened.artifact.id,
                      url: opened.artifact.url,
                      viewUrl: opened.viewUrl,
                      title: opened.artifact.title,
                      artifactType: opened.artifact.type,
                    },
                    embedOrigins: opened.embedOrigins,
                  })
                })
                .catch(() => undefined)
            }}
            onOpenSettings={(section) => {
              if (section) setSettingsInitialSection(section)
              navigateToTopView("settings")
            }}
            onOpenLocalAiSegSheet={() => setLocalAiSegSheetOpen(true)}
            onStudyMutated={async () => {
              if (activeStudy) {
                await refreshSingleProject(activeStudy.projectId)
              }
            }}
            viewContext={{
              workspaceId: resolvedWorkspaceId,
              workspaceName: snapshot?.workspaceName ?? studioBranding.productName,
              theme: isDark ? "dark" : "light",
              activeView: effectiveView,
              activeProjectId,
              activeProjectName: activeProjectDetail?.summary.name ?? null,
              projects: authorizedProjects.map((p) => ({
                projectId: p.projectId,
                name: p.name,
                studyCount: snapshot?.projectDetails[p.projectId]?.studies.length ?? 0,
              })),
              studies: authorizedStudies.map((s) => ({
                key: s.key,
                projectId: s.projectId,
                projectName: s.projectName,
                volumeId: s.volumeRef.id,
                name: s.name,
                sliceCount: s.sliceCount,
              })),
              study: effectiveView === "study" ? platformStudyContext : null,
            }}
            onCollapse={() => setAgentSidebarOpen(false)}
            onExpand={() => setAgentSidebarOpen(true)}
            onRunningStateChange={setAgentSidebarRunning}
            onPresenceChange={setAgentPresence}
            stopRef={agentStopRef}
            onCaptureViewport={() =>
              studyAgentBridgeRef.current?.captureActiveViewportPng() ?? null
            }
            onInspectSlice={(params) =>
              studyAgentBridgeRef.current?.inspectSlice
                ? studyAgentBridgeRef.current.inspectSlice(params)
                : Promise.resolve(null)
            }
            onInspectMultiSlice={(params) =>
              studyAgentBridgeRef.current?.inspectMultiSlice
                ? studyAgentBridgeRef.current.inspectMultiSlice(params)
                : Promise.resolve([])
            }
            onDispatchCommand={(cmd: StudioAgentUiCommand): StudioUiCommandExecutionResult => {
              const queryEl = (testId: string): HTMLElement | null =>
                typeof document !== "undefined"
                  ? document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
                  : null

              if (cmd.type === "navigate-view") {
                navigateToTopView(cmd.view)
                const navTestId =
                  cmd.view === "cases" ? "nav-workbench" : `nav-${cmd.view}`
                return {
                  ok: true,
                  summary: `已导航至顶层视图「${cmd.view === "cases" ? "研究目录 · 案例包" : cmd.view}」`,
                  highlightTarget: queryEl(navTestId),
                  highlightLabel: cmd.view,
                }
              }
              if (cmd.type === "open-project") {
                const proj = authorizedProjects.find((p) => p.projectId === cmd.projectId)
                if (!proj) {
                  return { ok: false, summary: `未找到项目 ${cmd.projectId}` }
                }
                navigateToProject(proj.projectId, proj)
                return {
                  ok: true,
                  summary: `已打开研究项目「${proj.name}」`,
                  highlightTarget: queryEl(`rail-project-${proj.projectId}`),
                  highlightLabel: proj.name,
                }
              }
              if (cmd.type === "open-study") {
                const q = (cmd.query ?? "").trim().toLowerCase()
                const matched =
                  authorizedStudies.find(
                    (s) =>
                      (cmd.projectId && s.projectId === cmd.projectId && (!cmd.volumeId || s.volumeRef.id === cmd.volumeId)) ||
                      (cmd.volumeId && s.volumeRef.id === cmd.volumeId),
                  ) ??
                  authorizedStudies.find(
                    (s) =>
                      q.length > 0 &&
                      (`${s.name} ${s.projectName} ${s.projectId} ${s.volumeRef.id}`
                        .toLowerCase()
                        .includes(q)),
                  ) ??
                  authorizedStudies[0]
                if (!matched) {
                  return { ok: false, summary: "当前工作空间暂无可打开的影像检查" }
                }
                openStudy(matched)
                return {
                  ok: true,
                  summary: `已打开检查「${matched.name}」(${matched.sliceCount} 层)`,
                  highlightLabel: matched.name,
                }
              }
              if (cmd.type === "set-theme") {
                const nextTheme =
                  cmd.theme === "toggle" ? (isDark ? "light" : "dark") : cmd.theme
                setTheme(nextTheme)
                return {
                  ok: true,
                  summary: `已切换外观为${nextTheme === "dark" ? "深色模式" : "浅色模式"}`,
                  highlightTarget: queryEl("theme-toggle"),
                  highlightLabel: nextTheme === "dark" ? "深色模式" : "浅色模式",
                }
              }
              if (cmd.type === "toggle-nav-rail") {
                if (cmd.collapsed === undefined) {
                  toggleRail()
                } else {
                  setUserSidebarCollapsed(cmd.collapsed)
                }
                return {
                  ok: true,
                  summary: "已切换左侧导航栏展开状态",
                  highlightTarget: queryEl("sidebar-toggle"),
                  highlightLabel: "导航栏",
                }
              }
              if (cmd.type === "open-dialog") {
                if (cmd.dialog === "search") setSearchOpen(true)
                else if (cmd.dialog === "create-project") setCreateProjectOpen(true)
                else if (cmd.dialog === "project-import") setProjectImportOpen(true)
                else if (cmd.dialog === "connection") setConnectionOpen(true)
                else if (cmd.dialog === "import") {
                  setImportDialogState({
                    open: true,
                    projectId: activeProjectId ?? authorizedProjects[0]?.projectId ?? null,
                    targetVolumeRef: null,
                    targetVolumeName: null,
                  })
                }
                return {
                  ok: true,
                  summary: `已打开弹窗：${cmd.dialog}`,
                  highlightLabel: cmd.dialog,
                }
              }
              if (cmd.type === "refresh-workspace") {
                void refreshWorkspace(undefined, { preserveCurrentRoute: true })
                return {
                  ok: true,
                  summary: "正在刷新 Core 工作空间状态",
                  highlightTarget: queryEl("studio-refresh-btn"),
                  highlightLabel: "刷新工作空间",
                }
              }
              if (studyAgentBridgeRef.current) {
                return studyAgentBridgeRef.current.dispatchCommand(cmd)
              }
              if (cmd.type === "click-ui-control") {
                return getStudioUiSdkAgent().clickControlSync(cmd)
              }
              return {
                ok: false,
                summary: "该操作需要先打开一项影像检查（可让我先帮你打开某个病例）",
              }
            }}
          />
          {activeOpenArtifact?.target.viewUrl ? (
            <OpenArtifactFrame
              artifactId={activeOpenArtifact.target.artifactId}
              url={activeOpenArtifact.target.url}
              viewUrl={activeOpenArtifact.target.viewUrl}
              title={activeOpenArtifact.target.title}
              artifactType={activeOpenArtifact.target.artifactType}
              embedOrigins={activeOpenArtifact.embedOrigins}
              agentName={studioBranding.productName}
              onClose={() => setActiveOpenArtifact(null)}
              onRefreshUrl={() => {
                const targetId = activeOpenArtifact.target.artifactId
                void openOpenArtifact(connection, targetId, { fetchImpl })
                  .then((opened) => {
                    setActiveOpenArtifact({
                      target: {
                        artifactId: opened.artifact.id,
                        url: opened.artifact.url,
                        viewUrl: opened.viewUrl,
                        title: opened.artifact.title,
                        artifactType: opened.artifact.type,
                      },
                      embedOrigins: opened.embedOrigins,
                    })
                  })
                  .catch(() => undefined)
              }}
              onNewSession={(prompt) => {
                setAgentSidebarOpen(true)
                setAgentExternalPrompt({
                  nonce: Date.now(),
                  text: prompt,
                  attachSlice: false,
                })
              }}
              onOpenSession={(sessionId) => {
                setAgentSidebarOpen(true)
                setAgentExternalSessionSelect({
                  sessionId,
                  nonce: Date.now(),
                })
              }}
              onCommentSent={(text) => {
                if (!text.trim()) return
                setAgentSidebarOpen(true)
              }}
            />
          ) : null}
        </>
      ) : null}

      {/* Dialogs */}
      <UnsavedLeaveDialog
        open={pendingLeaveConfirm !== null}
        unconfirmedCount={pendingLeaveConfirm?.unconfirmedCount ?? 0}
        commitLifecycle={pendingLeaveConfirm?.commitLifecycle ?? "submitting"}
        destinationLabel={pendingLeaveConfirm?.destinationLabel ?? ""}
        onStay={() => setPendingLeaveConfirm(null)}
        onDiscardAndLeave={() => {
          const pending = pendingLeaveConfirm
          setPendingLeaveConfirm(null)
          unsavedGuardRef.current.discardPending()
          unsavedGuardRef.current = {
            dirty: false,
            unconfirmedCount: 0,
            activeDraftId: null,
            commitLifecycle: "idle",
            discardPending: () => {},
          }
          pending?.proceed()
        }}
      />
      <CreateProjectDialog
        open={createProjectOpen}
        onOpenChange={setCreateProjectOpen}
        onCreateProject={handleCreateProject}
      />

      <ProjectImportDialog
        open={projectImportOpen}
        onOpenChange={setProjectImportOpen}
        client={client}
        workspaceId={resolvedWorkspaceId}
        onOpenProject={(pid) => navigateToProject(pid)}
        onProjectImported={async () => {
          await refreshWorkspace(undefined, { preserveCurrentRoute: true })
        }}
      />

      <ImportDialog
        open={importDialogState.open}
        initialFiles={importDialogState.importFiles}
        targetGrid={authorizedStudies.find(study =>
          study.projectId === importDialogState.projectId &&
          study.volumeRef.id === importDialogState.targetVolumeRef?.id &&
          study.volumeRef.revision === importDialogState.targetVolumeRef.revision
        )?.regularGrid}
        onOpenChange={(open) =>
          setImportDialogState((prev) => open ? { ...prev, open } : {
            open: false, projectId: null, targetVolumeRef: null, targetVolumeName: null,
          })
        }
        client={client}
        workspaceId={resolvedWorkspaceId}
        projects={authorizedProjects}
        defaultProjectId={importDialogState.projectId ?? activeProjectId}
        targetVolumeRef={importDialogState.targetVolumeRef}
        targetVolumeName={importDialogState.targetVolumeName}
        onImportSuccess={handleImportSuccess}
        onReturnToProject={(projId) => navigateToProject(projId)}
      />

      <GlobalSearchDialog
        open={searchOpen}
        onOpenChange={setSearchOpen}
        authorizedProjects={authorizedProjects}
        authorizedStudies={authorizedStudies}
        authorizedRecents={authorizedRecents}
        onSelectProject={(projId) => navigateToProject(projId)}
        onSelectStudy={(study) => openStudy(study)}
        onSelectRecent={handleOpenRecent}
      />

      <ConnectionDialog
        open={connectionOpen}
        onOpenChange={setConnectionOpen}
        connection={connection}
        health={snapshot?.health ?? null}
        isConnecting={isLoadingWorkspace}
        onApplyConnection={handleApplyConnection}
      />
    </div>
  )
}

export function App(props: StudioAppProps = {}) {
  const existingTheme = useOptionalTheme()
  if (existingTheme) {
    return <StudioWorkbenchShell {...props} />
  }
  return (
    <ThemeProvider defaultTheme="light" storageKey="medical-spatial-studio-theme">
      <StudioWorkbenchShell {...props} />
    </ThemeProvider>
  )
}

export default App
