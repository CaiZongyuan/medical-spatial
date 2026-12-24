import * as React from "react"
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  BookmarkIcon,
  BotIcon,
  BoxIcon,
  BrushIcon,
  CalculatorIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Columns2Icon,
  CpuIcon,
  CrosshairIcon,
  EraserIcon,
  EyeIcon,
  EyeOffIcon,
  FilePlus2Icon,
  FolderIcon,
  GitBranchIcon,
  Grid2x2Icon,
  HandIcon,
  HistoryIcon,
  LayersIcon,
  MapPinIcon,
  MessageSquareIcon,
  MinusIcon,
  PanelLeftOpenIcon,
  PanelRightCloseIcon,
  PentagonIcon,
  PlusIcon,
  Redo2Icon,
  RefreshCwIcon,
  RotateCcwIcon,
  RulerIcon,
  SaveIcon,
  ScanSearchIcon,
  ScissorsIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  Undo2Icon,
  UploadIcon,
  XCircleIcon,
  ZoomInIcon,
} from "lucide-react"
import type {
  ArtifactRef,
  DraftRecord,
  ExecDecision,
  HistoryDiffOutput,
  ProjectImportProvenanceRecord,
  SceneCamera3D,
  SceneSegmentAppearance,
  Vec2,
  WorkspaceResumeRecord,
} from "@medical-spatial/contracts"
import {
  type SurfaceRenderStyle,
  ViewCollaborationController,
  type ViewCollaborationState,
} from "@medical-spatial/imaging"
import {
  MedicalSpatialApiError,
  type MedicalSpatialClient,
} from "@medical-spatial/sdk"
import { worldLPSToVoxel } from "@medical-spatial/spatial"
import {
  getStudyModule,
  listStudyModules,
} from "@medical-spatial/study-modules/manifests"
import { readStudioSettings } from "@/lib/studio-settings-store"
import { AgentPresencePanel } from "@/components/AgentPresencePanel"
import { CollapsedAgentStatusBar } from "@/components/CollapsedAgentStatusBar"
import { ContinuousSliceStrip } from "@/components/ContinuousSliceStrip"
import { StudioAssistantHostPanel } from "@/components/StudioAssistantHostPanel"
import {
  type ComparisonLineStyle,
  type ComparisonOverlayEntry,
  type ComparisonOverlaySpec,
  type ContourCommitPayload,
  type EphemeralLocalDistanceRecord,
  MedicalMprViewport,
  type MprOverlayRenderMode,
  type ReviewDiffOverlaySpec,
  type StrokeCommitPayload,
  type ViewportSegmentLayer,
} from "@/components/MedicalMprViewport"
import {
  type InspectedSliceResult,
  type StudioAgentBridgeController,
  type StudioPlatformViewContext,
  type StudyHangingLayout,
} from "@/lib/studio-agent-orchestration"
import { getStudioUiSdkAgent } from "@/ui-bridge/ui-sdk-agent"
import {
  type AiRunCompletedOutcome,
  LocalAiSegmentationSheet,
  type LocalAiActiveJobSummary,
} from "@/components/LocalAiSegmentationSheet"
import { computeSegmentationComparisonMetrics } from "@/lib/studio-ai-comparison"
import { ReviewDiffBanner } from "@/components/ReviewDiffBanner"
import { ReviewQueuePanel } from "@/components/ReviewQueuePanel"
import { SpatialCommentPanel } from "@/components/SpatialCommentPanel"
import { Surface3DPanel } from "@/components/Surface3DPanel"
import { ViewCollaborationPanel } from "@/components/ViewCollaborationPanel"
import { GeometryWorkbenchPanel } from "@/components/GeometryWorkbenchPanel"
import { ProjectExchangePanel } from "@/components/ProjectExchangePanel"
import {
  AgentPresenceStore,
  type AgentPresenceState,
  type ComputeAuthorizationPendingItem,
  type MedicalReviewPendingItem,
  type ObservedSliceThumbnail,
} from "@/lib/agent-presence-store"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import {
  type SavedReturnViewportSnapshot,
  type StagedSpatialAnchor,
  StudioCommentReviewController,
  type StudioCommentReviewState,
} from "@/lib/studio-comment-review-controller"
import type { StudioResumeSnapshot } from "@/lib/studio-resume-sync"
import {
  formatArtifactRef,
  formatSpacingMm,
  isAbortError,
  studyStatusLabel,
  toStudioDiagnosticError,
} from "@/lib/studio-core"
import {
  type StudioCommitLifecycle,
  StudioDraftController,
  type StudioDraftControllerState,
} from "@/lib/studio-draft-controller"
import type {
  EmbedCommentCreatedPayload,
  EmbedCommentFocusedPayload,
  EmbedFrameShownPayload,
  EmbedRevisionCommittedPayload,
} from "@/lib/studio-embed-bridge"
import {
  type MprPlane,
  type PickedPlanePointLPS,
  STUDIO_WINDOW_PRESETS,
  formatIntensityReadout,
  getWindowPresetsForStudy,
  isHuIntensityStudy,
  type StudioToolId,
  type StudioViewMode,
  clampVoxel,
  computeDistance3DLPSMm,
  computePhysicalBoundsFromPolygonLPS,
  computePlaneObservationMapping,
  describePlaneGeometry,
  getSegmentColorRgb,
  getSliceIndexForPlane,
  isContourTool,
  isDistanceTool,
  isEditingTool,
  parseHexColorRgb,
  planePixelToWorldLPS,
  validateSliceRoiPolygonPixels,
  voxelToPlanePixel,
  withSliceIndexForPlane,
} from "@/lib/studio-mpr-geometry"
import {
  type StudioFormalMeshRecord,
  StudioSpatialController,
  type StudioSpatialControllerState,
  isArtifactRefHistorical,
} from "@/lib/studio-spatial-controller"
import {
  StudioSurfaceReconstructionQueue,
  type SurfaceQueueReconstructParams,
} from "@/lib/studio-surface-queue"
import {
  type GeometrySplitPlanePreviewSpec,
  StudioGeometryController,
  type StudioGeometryControllerState,
} from "@/lib/studio-geometry-controller"
import type { StudyModuleStalenessBannerState } from "@/components/modules/LiverRemnantModulePanel"
import type {
  StudioConnectionConfig,
  StudioDiagnosticError,
  StudioStudyItem,
} from "@/lib/studio-types"
import { StudioVolumeStore } from "@/lib/studio-volume-store"

const LazyLiverRemnantModulePanel = React.lazy(
  () => import("@/components/modules/LiverRemnantModulePanel"),
)

interface StudyModuleErrorBoundaryProps {
  readonly moduleId: string
  readonly onExitModule: () => void
  readonly children: React.ReactNode
}

interface StudyModuleErrorBoundaryState {
  readonly hasError: boolean
}

class StudyModuleErrorBoundary extends React.Component<
  StudyModuleErrorBoundaryProps,
  StudyModuleErrorBoundaryState
> {
  override state: StudyModuleErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): StudyModuleErrorBoundaryState {
    return { hasError: true }
  }

  override componentDidUpdate(prevProps: StudyModuleErrorBoundaryProps) {
    if (prevProps.moduleId !== this.props.moduleId && this.state.hasError) {
      this.setState({ hasError: false })
    }
  }

  override render() {
    if (this.state.hasError) {
      return (
        <Alert variant="destructive" data-testid="study-module-error-boundary">
          <AlertTriangleIcon className="size-4" aria-hidden="true" />
          <AlertTitle className="text-xs">研究模块加载异常</AlertTitle>
          <AlertDescription className="flex flex-col gap-2 text-[11px]">
            <span>当前专科研究模块未能正常渲染，基础 2D/3D 阅片未受影响。</span>
            <div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="study-module-error-exit-btn"
                onClick={() => {
                  this.setState({ hasError: false })
                  this.props.onExitModule()
                }}
              >
                返回通用阅片
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )
    }
    return this.props.children
  }
}

const EMPTY_ARTIFACT_REFS: readonly ArtifactRef[] = []

type InspectorModuleTab = "layers" | "analysis" | "review" | "drafts"

function isKnownInspectorTab(
  mod: string | null | undefined,
): mod is InspectorModuleTab {
  return (
    mod === "layers" ||
    mod === "analysis" ||
    mod === "review" ||
    mod === "drafts"
  )
}

function isKnownStudyModule(mod: string | null | undefined): mod is string {
  return Boolean(mod && getStudyModule(mod))
}

export interface StudyUnsavedGuardState {
  readonly dirty: boolean
  readonly unconfirmedCount: number
  readonly activeDraftId: string | null
  readonly commitLifecycle: StudioCommitLifecycle
  readonly discardPending: () => void
}

export interface StudyWorkspaceViewProps {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly study: StudioStudyItem
  readonly sliceIndex: number
  readonly activeDraftId: string | null
  readonly readOnly?: boolean
  readonly availableOperationIds?: readonly string[]
  readonly initialCommentId?: string | null
  readonly focusCommentCommand?: {
    readonly commentId: string
    readonly nonce: number
    readonly requestId?: string
  } | null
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
  readonly onDraftHeadUpdated?: (info: {
    readonly projectId: string
    readonly volumeId: string
    readonly draftId: string
    readonly head: ArtifactRef
    readonly approvedHead: ArtifactRef | null
  }) => void
  readonly operationRef?: React.RefObject<import("@/lib/studio-embed-bridge").StudyOperation | null>
  readonly onFrameShown?: (payload: EmbedFrameShownPayload) => void
  readonly onRevisionCommitted?: (payload: EmbedRevisionCommittedPayload) => void
  readonly onCommentCreated?: (payload: EmbedCommentCreatedPayload) => void
  readonly onCommentFocused?: (
    payload: EmbedCommentFocusedPayload,
    requestId?: string,
  ) => void
  readonly onCommentFocusError?: (
    info: { readonly code: string; readonly message: string },
    requestId?: string,
  ) => void
  readonly onWriteRejected?: (info: {
    readonly code: string
    readonly message: string
  }) => void
  readonly onWorkerUnavailable?: (message: string) => void
  readonly onUnsavedStateChange?: (state: StudyUnsavedGuardState) => void
  readonly onOpenImportSeg: (study: StudioStudyItem) => void
  readonly onReturnToProject: () => void
  readonly onRefreshStudy: () => Promise<void>
  readonly onUnauthorized?: () => void
  readonly initialReviewId?: string | null
  readonly onPendingReviewCountChange?: (projectId: string, count: number) => void
  readonly onUnreadReplyCountChange?: (projectId: string, count: number) => void
  readonly projectImportProvenance?: ProjectImportProvenanceRecord | null
  readonly onOpenProject?: (projectId: string) => void
  readonly embedMode?: boolean
  readonly connection?: StudioConnectionConfig
  readonly fetchImpl?: typeof globalThis.fetch
  readonly agentSidebarOpen?: boolean
  readonly agentSidebarRunning?: boolean
  readonly healthStatus?: string
  readonly railCollapsed?: boolean
  readonly onToggleAppRail?: () => void
  readonly onToggleAgentSidebar?: () => void
  readonly onOpenInspector?: () => void
  readonly localAiSegSheetOpen?: boolean
  readonly onLocalAiSegSheetOpenChange?: (open: boolean) => void
  readonly onSendPromptToAgent?: (prompt: {
    readonly text: string
    readonly attachSlice?: boolean
  }) => void
  readonly onNavigateCases?: () => void
  readonly onOpenAiModelsSettings?: () => void
  readonly onPublishPlatformStudyContext?: (
    ctx: StudioPlatformViewContext["study"],
  ) => void
  readonly onCollaborationOverlayChange?: (info: {
    readonly canReturnToPreviousView: boolean
    readonly savedReturnSliceIndex: number | null
    readonly authorizationBadge: ViewCollaborationState["authorizationBadge"]
    readonly onReturnToPreviousView: () => void
  } | null) => void
  readonly agentBridgeRef?: React.MutableRefObject<StudioAgentBridgeController | null>
  readonly initialResumeRecord?: WorkspaceResumeRecord | null
  readonly initialEntrySceneRef?: ArtifactRef | null
  readonly onResumeSnapshotChange?: (snapshot: StudioResumeSnapshot) => void
  readonly surfaceQueueParams?: Partial<SurfaceQueueReconstructParams>
  readonly surfaceReconstructionOrder?: readonly number[]
}

interface SegmentLayerPref {
  readonly visible: boolean
  readonly opacity: number
  readonly visible3D?: boolean
  readonly opacity3D?: number
  readonly colorHex?: string
}

function buildInitialLayerPrefs(
  seg: StudioStudyItem["segmentations"][number] | null,
  appearance?: readonly SceneSegmentAppearance[],
): Record<string, SegmentLayerPref> {
  const initial: Record<string, SegmentLayerPref> = {}
  if (seg) {
    for (const item of seg.segments) {
      initial[item.segmentId] = {
        visible: true,
        opacity: item.segmentNumber === 1 ? 0.36 : 0.72,
      }
    }
  }
  if (appearance) {
    for (const item of appearance) {
      initial[item.segmentId] = {
        visible: item.visible,
        opacity: item.opacity,
        ...(item.color !== undefined ? { colorHex: item.color } : {}),
        ...(item.visible3D !== undefined ? { visible3D: item.visible3D } : {}),
        ...(item.opacity3D !== undefined ? { opacity3D: item.opacity3D } : {}),
      }
    }
  }
  return initial
}

function serializeSegmentAppearance(
  layers: readonly ViewportSegmentLayer[],
): SceneSegmentAppearance[] {
  return layers.map((l) => ({
    segmentId: l.segmentId,
    visible: l.visible,
    opacity: l.opacity,
    ...(l.color !== undefined ? { color: l.color } : {}),
    ...(l.visible3D !== undefined ? { visible3D: l.visible3D } : {}),
    ...(l.opacity3D !== undefined ? { opacity3D: l.opacity3D } : {}),
  }))
}

function commitLifecycleLabel(
  lifecycle: StudioCommitLifecycle,
  unconfirmedCount: number,
): string {
  switch (lifecycle) {
    case "submitting":
      return `提交中 (${Math.max(1, unconfirmedCount)})`
    case "saved":
      return "已保存"
    case "conflict":
      return "版本冲突"
    case "retry":
      return "失败重试"
    case "idle":
    default:
      return "就绪"
  }
}

function commitBadgeClassName(lifecycle: StudioCommitLifecycle): string {
  switch (lifecycle) {
    case "submitting":
      return "border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300"
    case "saved":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
    case "conflict":
      return "border-amber-500/50 bg-amber-500/20 text-amber-800 dark:text-amber-300"
    case "retry":
      return "border-destructive/50 bg-destructive/15 text-destructive"
    case "idle":
    default:
      return "border-border bg-muted text-muted-foreground"
  }
}

const EMPTY_VEC2_LIST: readonly Vec2[] = []

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  if (target.isContentEditable) return true
  return false
}

const INTERACTIVE_SPACE_SELECTOR =
  'button, a[href], summary, [role="button"], [role="checkbox"], [role="switch"], [role="radio"], [role="tab"], [role="menuitem"], [role="option"], [role="slider"], [role="combobox"]'

function isSpaceConsumingInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest(INTERACTIVE_SPACE_SELECTOR))
}

export function StudyWorkspaceView({
  client,
  workspaceId,
  study,
  sliceIndex,
  activeDraftId,
  readOnly = false,
  availableOperationIds,
  initialCommentId = null,
  focusCommentCommand = null,
  onSliceChange,
  onSelectDraft,
  onCreateDraft,
  onDraftHeadUpdated,
  operationRef,
  onFrameShown,
  onRevisionCommitted,
  onCommentCreated,
  onCommentFocused,
  onCommentFocusError,
  onWriteRejected,
  onWorkerUnavailable,
  onUnsavedStateChange,
  onOpenImportSeg,
  onReturnToProject,
  onRefreshStudy,
  onUnauthorized,
  initialReviewId = null,
  onPendingReviewCountChange,
  onUnreadReplyCountChange,
  projectImportProvenance = null,
  onOpenProject,
  embedMode = false,
  connection,
  fetchImpl,
  agentSidebarOpen = false,
  agentSidebarRunning = false,
  healthStatus = "ok",
  railCollapsed = true,
  onToggleAppRail,
  onToggleAgentSidebar,
  onOpenInspector,
  localAiSegSheetOpen,
  onLocalAiSegSheetOpenChange,
  onSendPromptToAgent,
  onNavigateCases,
  onOpenAiModelsSettings,
  onPublishPlatformStudyContext,
  onCollaborationOverlayChange,
  agentBridgeRef,
  initialResumeRecord = null,
  initialEntrySceneRef = null,
  onResumeSnapshotChange,
  surfaceQueueParams,
  surfaceReconstructionOrder,
}: StudyWorkspaceViewProps) {
  // Latch the authoritative resume record for this mounted study session so subsequent
  // background resume-record PUT saves never clear the initial draft notice, stale banner,
  // or historical @2 linked references before the user explicitly acts on them.
  const studyIdentity = `${study.projectId}:${study.volumeRef.id}`
  const computeMatchedResumeRecord = (
    rec: WorkspaceResumeRecord | null,
    projId: string,
    volId: string,
  ): WorkspaceResumeRecord | null =>
    rec && rec.projectId === projId && rec.volumeRef.id === volId ? rec : null

  const [latchedStudyIdentity, setLatchedStudyIdentity] =
    React.useState<string>(studyIdentity)
  const [matchedResumeRecord, setMatchedResumeRecord] =
    React.useState<WorkspaceResumeRecord | null>(() =>
      computeMatchedResumeRecord(
        initialResumeRecord,
        study.projectId,
        study.volumeRef.id,
      ),
    )
  const resumedViewport = matchedResumeRecord?.viewportState ?? null

  const [nx, ny, nz] = study.dimensionsXYZ
  const initialClampedZ = Math.max(
    0,
    Math.min(
      Math.max(0, nz - 1),
      Math.trunc(resumedViewport?.crosshairVoxel?.[2] ?? sliceIndex),
    ),
  )

  const [viewMode, setViewMode] = React.useState<StudioViewMode>(
    () => resumedViewport?.layout ?? "mpr",
  )
  const [activePlane, setActivePlane] = React.useState<MprPlane>(
    () => resumedViewport?.activePlane ?? "axial",
  )
  const [activeTool, setActiveTool] = React.useState<StudioToolId>("crosshair")
  const [activeDistanceStart, setActiveDistanceStart] =
    React.useState<PickedPlanePointLPS | null>(null)
  const [ephemeralLocalDistances, setEphemeralLocalDistances] = React.useState<
    EphemeralLocalDistanceRecord[]
  >([])
  const [crosshairVoxel, setCrosshairVoxel] = React.useState<[number, number, number]>(() =>
    resumedViewport?.crosshairVoxel
      ? clampVoxel(study.regularGrid, [
          resumedViewport.crosshairVoxel[0],
          resumedViewport.crosshairVoxel[1],
          resumedViewport.crosshairVoxel[2],
        ])
      : [Math.floor(nx / 2), Math.floor(ny / 2), initialClampedZ],
  )
  const crosshairVoxelRef = React.useRef<[number, number, number]>(crosshairVoxel)
  crosshairVoxelRef.current = crosshairVoxel
  const [zoom, setZoom] = React.useState<number>(() => resumedViewport?.zoom ?? 1)
  const [pan, setPan] = React.useState<[number, number]>(() =>
    resumedViewport?.pan ? [resumedViewport.pan[0], resumedViewport.pan[1]] : [0, 0],
  )
  const studyWindowPresets = React.useMemo(
    () => getWindowPresetsForStudy(study),
    [study],
  )
  const defaultWindowPreset = studyWindowPresets[0] ?? STUDIO_WINDOW_PRESETS[0]
  const [windowWidth, setWindowWidth] = React.useState<number>(
    () => resumedViewport?.windowWidth ?? defaultWindowPreset.width,
  )
  const [windowLevel, setWindowLevel] = React.useState<number>(
    () => resumedViewport?.windowLevel ?? defaultWindowPreset.level,
  )
  const [brushRadiusMm, setBrushRadiusMm] = React.useState<number>(6)
  const [showOverlay, setShowOverlay] = React.useState<boolean>(
    () => resumedViewport?.showOverlay ?? true,
  )
  const [overlayRenderMode, setOverlayRenderMode] =
    React.useState<MprOverlayRenderMode>(
      () => readStudioSettings().appearance.defaultOverlayMode,
    )
  const [hangingLayout, setHangingLayout] = React.useState<StudyHangingLayout>(
    () => {
      const pref = readStudioSettings().appearance.defaultHangingLayout
      if (!study.segmentations[0] && pref === "2x2") return "1+2"
      return pref
    },
  )
  const hasUnifiedAgentSidebar = Boolean(onToggleAgentSidebar)
  const [inspectorTab, setInspectorTab] = React.useState<InspectorModuleTab>(
    () => {
      const mod = matchedResumeRecord?.activeModuleId
      return isKnownInspectorTab(mod) ? mod : "layers"
    },
  )
  const [activeStudyModuleId, setActiveStudyModuleId] = React.useState<
    string | null
  >(() => {
    const mod = matchedResumeRecord?.activeModuleId?.trim() ?? ""
    return isKnownStudyModule(mod) ? mod : null
  })
  const [studyModuleMenuOpen, setStudyModuleMenuOpen] =
    React.useState<boolean>(false)
  const [moduleResectionPlanePreview, setModuleResectionPlanePreview] =
    React.useState<GeometrySplitPlanePreviewSpec | null>(null)
  const [moduleStalenessBanner, setModuleStalenessBanner] =
    React.useState<StudyModuleStalenessBannerState | null>(null)
  const registeredStudyModules = React.useMemo(() => listStudyModules(), [])
  const activeStudyModuleManifest = React.useMemo(
    () => (activeStudyModuleId ? getStudyModule(activeStudyModuleId) ?? null : null),
    [activeStudyModuleId],
  )
  const resumedMissingModuleId = React.useMemo(() => {
    const mod = matchedResumeRecord?.activeModuleId?.trim() ?? ""
    if (!mod || isKnownInspectorTab(mod) || isKnownStudyModule(mod)) return null
    return mod
  }, [matchedResumeRecord])
  const [missingModuleNoticeDismissed, setMissingModuleNoticeDismissed] =
    React.useState(false)
  const [statusPopoverOpen, setStatusPopoverOpen] = React.useState(false)
  const [internalLocalAiSegOpen, setInternalLocalAiSegOpen] = React.useState(false)
  const isLocalAiSegOpen =
    localAiSegSheetOpen !== undefined ? localAiSegSheetOpen : internalLocalAiSegOpen
  const setLocalAiSegOpen = React.useCallback(
    (next: boolean) => {
      if (onLocalAiSegSheetOpenChange) {
        onLocalAiSegSheetOpenChange(next)
      } else {
        setInternalLocalAiSegOpen(next)
      }
    },
    [onLocalAiSegSheetOpenChange],
  )
  const [localAiSegJob, setLocalAiSegJob] =
    React.useState<LocalAiActiveJobSummary | null>(null)
  const [localAiInitialModelId, setLocalAiInitialModelId] = React.useState<
    string | null
  >(null)
  const [lastAiRunOutcome, setLastAiRunOutcome] =
    React.useState<AiRunCompletedOutcome | null>(null)
  const [emptyPredictionBannerDismissed, setEmptyPredictionBannerDismissed] =
    React.useState<boolean>(false)
  const [pinnedComparisonIds, setPinnedComparisonIds] = React.useState<
    readonly string[]
  >([])
  const [comparisonPopoverOpen, setComparisonPopoverOpen] =
    React.useState<boolean>(false)
  const [comparisonPeekHidden, setComparisonPeekHidden] =
    React.useState<boolean>(false)
  const [comparisonSideBySide, setComparisonSideBySide] =
    React.useState<boolean>(false)
  const [segmentReviewTags, setSegmentReviewTags] = React.useState<
    Record<string, "confirmed" | "pending">
  >({})
  const [viewportRevision, setViewportRevision] = React.useState<number>(1)
  const [activeContourPoints, setActiveContourPoints] = React.useState<Vec2[]>([])
  const [stagedCommentAnchor, setStagedCommentAnchor] =
    React.useState<StagedSpatialAnchor | null>(null)
  const [activeCommentRoiPoints, setActiveCommentRoiPoints] = React.useState<Vec2[]>([])
  const [activeCommentRoiPlane, setActiveCommentRoiPlane] =
    React.useState<MprPlane | null>(null)
  const [activeCommentRoiSlice, setActiveCommentRoiSlice] =
    React.useState<number | null>(null)
  const [liveAnnouncement, setLiveAnnouncement] = React.useState<string>("")

  const [isCreatingDraft, setIsCreatingDraft] = React.useState(false)
  const [draftError, setDraftError] = React.useState<StudioDiagnosticError | null>(null)
  const [isRefreshing, setIsRefreshing] = React.useState(false)

  // Support multiple segmentations on the same CT volume (newest-first default, auto-activates newly generated AI segs!)
  const [selectedSegIdPref, setSelectedSegIdPref] = React.useState<string | null>(
    () => matchedResumeRecord?.segmentationRef?.id ?? null,
  )
  const prevTopSegIdRef = React.useRef<string | null>(study.segmentations[0]?.ref.id ?? null)
  React.useEffect(() => {
    const newestId = study.segmentations[0]?.ref.id ?? null
    if (newestId && newestId !== prevTopSegIdRef.current) {
      // A newer segmentation just arrived (e.g. from AI auto-segmentation): activate it immediately!
      setResumedPinnedSegRef(null)
      setSwitchedLatestSegRef(null)
      setSelectedSegIdPref(newestId)
    }
    prevTopSegIdRef.current = newestId
  }, [study.segmentations])

  const activeSeg =
    (selectedSegIdPref
      ? study.segmentations.find((s) => s.ref.id === selectedSegIdPref)
      : null) ??
    study.segmentations[0] ??
    null
  const isReadOnly = React.useMemo(() => {
    if (readOnly) return true
    if (
      Array.isArray(availableOperationIds) &&
      availableOperationIds.length > 0
    ) {
      const canWriteOps =
        availableOperationIds.includes("annotation.applyStroke") ||
        availableOperationIds.includes("draft.create") ||
        availableOperationIds.includes("segmentation.applyContour")
      if (!canWriteOps) return true
    }
    return false
  }, [readOnly, availableOperationIds])
  const [show3DPanel, setShow3DPanel] = React.useState<boolean>(
    () => resumedViewport?.show3DPanel ?? Boolean(activeSeg),
  )
  const [camera3D, setCamera3D] = React.useState<SceneCamera3D>(() =>
    resumedViewport?.camera3D
      ? {
          azimuthRad: resumedViewport.camera3D.azimuthRad,
          elevationRad: resumedViewport.camera3D.elevationRad,
          zoomFactor: resumedViewport.camera3D.zoomFactor,
        }
      : {
          azimuthRad: -0.65,
          elevationRad: 0.25,
          zoomFactor: 1.0,
        },
  )
  const [surfaceStyle, setSurfaceStyle] =
    React.useState<SurfaceRenderStyle>("standard")
  const [surfaceShellOpacityPct, setSurfaceShellOpacityPct] =
    React.useState<number>(100)
  const [smoothingIterations, setSmoothingIterations] = React.useState<number>(0)
  const [sceneNameInput, setSceneNameInput] = React.useState<string>("")
  const [landmarkLabelInput, setLandmarkLabelInput] = React.useState<string>("")
  const [pinnedSceneSegRef, setPinnedSceneSegRef] = React.useState<ArtifactRef | null>(null)

  // Cross-revision resume state (B3): pin @2 first when Core already has @3, never silently jumping revisions!
  const initialStaleResume = React.useMemo(() => {
    const pinned = matchedResumeRecord?.segmentationRef ?? null
    if (!pinned) return null
    const liveSeg = study.segmentations.find((s) => s.ref.id === pinned.id)
    const latestRev = Math.max(
      matchedResumeRecord?.latestSegmentationRevision ?? 0,
      liveSeg?.ref.revision ?? 0,
    )
    if (
      latestRev > pinned.revision ||
      (matchedResumeRecord?.revisionStale && latestRev >= pinned.revision)
    ) {
      return {
        pinnedRef: { id: pinned.id, revision: pinned.revision } as ArtifactRef,
        latestRef: {
          id: pinned.id,
          revision: Math.max(latestRev, pinned.revision + 1),
        } as ArtifactRef,
      }
    }
    return null
  }, [matchedResumeRecord, study.segmentations])

  // ONLY pin resumedPinnedSegRef when genuinely resuming a STALE revision (@2 while @3 exists).
  // Normal non-stale resumes leave resumedPinnedSegRef = null so edits & layer switches stay live!
  const [resumedPinnedSegRef, setResumedPinnedSegRef] =
    React.useState<ArtifactRef | null>(() =>
      initialStaleResume ? { ...initialStaleResume.pinnedRef } : null,
    )
  const [switchedLatestSegRef, setSwitchedLatestSegRef] =
    React.useState<ArtifactRef | null>(null)
  const [staleBannerDismissed, setStaleBannerDismissed] =
    React.useState<boolean>(false)
  const [staleRevisionDiff, setStaleRevisionDiff] = React.useState<{
    readonly from: ArtifactRef
    readonly to: ArtifactRef
    readonly loading: boolean
    readonly error: string | null
    readonly result: HistoryDiffOutput | null
    readonly changedSlices: readonly number[]
  } | null>(null)
  const staleDiffAbortRef = React.useRef<AbortController | null>(null)
  const [draftHeadMismatchResolved, setDraftHeadMismatchResolved] =
    React.useState(false)
  const [unreadableResumedRevision, setUnreadableResumedRevision] =
    React.useState<{
      readonly ref: ArtifactRef
      readonly status: number
      readonly message: string
    } | null>(null)
  const [entryScenePending, setEntryScenePending] = React.useState<boolean>(() =>
    Boolean(!matchedResumeRecord && initialEntrySceneRef),
  )

  React.useEffect(() => {
    return () => {
      staleDiffAbortRef.current?.abort()
    }
  }, [])

  const resumedLinkedMeshRefs =
    matchedResumeRecord?.linkedMeshRefs ?? EMPTY_ARTIFACT_REFS
  const resumedLinkedMeasurementRefs =
    matchedResumeRecord?.linkedMeasurementRefs ?? EMPTY_ARTIFACT_REFS
  const resumedBaselineSegRef = matchedResumeRecord?.segmentationRef ?? null

  const resumedDraftStatusNotice = React.useMemo(() => {
    const recDraftId = matchedResumeRecord?.draftId
    if (!recDraftId) return null
    const liveDraft = study.drafts.find((d) => d.draftId === recDraftId)
    const status =
      matchedResumeRecord?.draftStatus ??
      (liveDraft ? liveDraft.status : "missing")
    if (status === "open") return null
    return { draftId: recDraftId, status }
  }, [matchedResumeRecord, study.drafts])
  const [resumedDraftNoticeDismissed, setResumedDraftNoticeDismissed] =
    React.useState(false)

  // A2: Verify saved draftHeadRevision against live open draft head so we never silently edit @3 while viewing @2!
  const resumedDraftHeadMismatch = React.useMemo(() => {
    const recDraftId = matchedResumeRecord?.draftId
    const savedHeadRev = matchedResumeRecord?.draftHeadRevision
    if (!recDraftId || savedHeadRev == null) return null
    const liveDraft = study.drafts.find((d) => d.draftId === recDraftId)
    if (!liveDraft || liveDraft.status !== "open") return null
    if (liveDraft.head.revision === savedHeadRev) return null
    return {
      draftId: recDraftId,
      savedHeadRevision: savedHeadRev,
      liveHeadRevision: liveDraft.head.revision,
      liveHead: liveDraft.head,
    }
  }, [matchedResumeRecord, study.drafts])

  // A4: Verify pinned resumed segmentation revision is readable (surface calm notice on 403/404)
  React.useEffect(() => {
    const pinnedSeg = matchedResumeRecord?.segmentationRef ?? null
    if (!pinnedSeg) {
      setUnreadableResumedRevision(null)
      return
    }
    const controller = new AbortController()
    setUnreadableResumedRevision(null)
    void client.artifacts
      .getRevision(pinnedSeg.id, pinnedSeg.revision, {
        projectId: study.projectId,
        workspaceId,
        signal: controller.signal,
      })
      .catch((err) => {
        if (controller.signal.aborted || !mountedRef.current || isAbortError(err)) {
          return
        }
        const status =
          err instanceof MedicalSpatialApiError ? err.httpStatus : 0
        if (status === 403 || status === 404) {
          setUnreadableResumedRevision({
            ref: pinnedSeg,
            status,
            message:
              status === 403
                ? "当前会话无权读取上次保存的分割修订，请返回研究目录或重新选择项目。"
                : "上次保存的分割修订已不存在或不可读取，请返回研究目录或项目重新打开。",
          })
        }
      })
    return () => {
      controller.abort()
    }
  }, [client, matchedResumeRecord, study.projectId, workspaceId])

  const [allowModelPixelAccess, setAllowModelPixelAccess] = React.useState<boolean>(false)
  const [shareFeedback, setShareFeedback] = React.useState<string | null>(null)
  const [inspectorCollapsed, setInspectorCollapsed] = React.useState<boolean>(() => {
    const mod = matchedResumeRecord?.activeModuleId
    if (
      mod === "analysis" ||
      mod === "review" ||
      mod === "drafts" ||
      isKnownStudyModule(mod)
    ) {
      return false
    }
    return hasUnifiedAgentSidebar && !embedMode
  })
  const [assistantEnabled, setAssistantEnabled] = React.useState<boolean>(false)
  const piAuthorizationEpochRef = React.useRef<string>("studio-pi-epoch-1")
  const [busyApprovalIds, setBusyApprovalIds] = React.useState<readonly string[]>([])
  const inFlightApprovalsRef = React.useRef<Set<string>>(new Set())
  const presenceStoreRef = React.useRef<AgentPresenceStore | null>(null)
  const approvedHeadRef = React.useRef<ArtifactRef | null>(null)
  const renderLayerCapturersRef = React.useRef<
    Partial<
      Record<
        MprPlane,
        () => {
          readonly imagePngBase64?: string
          readonly widthPx: number
          readonly heightPx: number
          readonly renderLayerOnly: true
        } | null
      >
    >
  >({})
  const applyingFromCollabRef = React.useRef(false)
  const isDraftHeadMismatchActive = Boolean(
    resumedDraftHeadMismatch && !draftHeadMismatchResolved,
  )
  const activeDraft = React.useMemo(() => {
    if (resumedDraftStatusNotice && activeDraftId === resumedDraftStatusNotice.draftId) {
      return null
    }
    if (
      isDraftHeadMismatchActive &&
      resumedDraftHeadMismatch &&
      (!activeDraftId || activeDraftId === resumedDraftHeadMismatch.draftId)
    ) {
      return null
    }
    if (activeDraftId) {
      const found = study.drafts.find((d) => d.draftId === activeDraftId) ?? null
      return found && found.status === "open" ? found : null
    }
    return study.drafts.find((d) => d.status === "open") ?? null
  }, [
    activeDraftId,
    isDraftHeadMismatchActive,
    resumedDraftHeadMismatch,
    resumedDraftStatusNotice,
    study.drafts,
  ])

  const [selectedSegmentPref, setSelectedSegmentPref] = React.useState<string | null>(
    () => resumedViewport?.selectedSegmentId ?? activeSeg?.segments[0]?.segmentId ?? null,
  )
  const selectedSegmentId: string | null = activeSeg
    ? selectedSegmentPref && activeSeg.segments.some((s) => s.segmentId === selectedSegmentPref)
      ? selectedSegmentPref
      : (activeSeg.segments[0]?.segmentId ?? null)
    : null

  const userEditedCamera3DRef = React.useRef(false)
  const userEditedSegmentIdsRef = React.useRef<Set<string>>(new Set())

  const [layerPrefs, setLayerPrefs] = React.useState<Record<string, SegmentLayerPref>>(() =>
    buildInitialLayerPrefs(activeSeg, resumedViewport?.segmentAppearance),
  )
  const [sceneReconstructionOrder, setSceneReconstructionOrder] =
    React.useState<readonly number[] | undefined>(
      () => resumedViewport?.reconstructionOrder,
    )

  // Auto-populate layerPrefs & switch CT-only view into 2x2 MPR + 3D whenever a brand-new AI segmentation arrives!
  const prevActiveSegIdRef = React.useRef<string | null>(activeSeg?.ref.id ?? null)
  React.useEffect(() => {
    const nextSegId = activeSeg?.ref.id ?? null
    if (activeSeg) {
      setLayerPrefs((prev) => {
        let changed = false
        const next = { ...prev }
        for (const seg of activeSeg.segments) {
          if (!next[seg.segmentId]) {
            changed = true
            next[seg.segmentId] = {
              visible: true,
              opacity: /liver/i.test(seg.label) && !/vessel|tumor|lesion/i.test(seg.label) ? 0.36 : 0.78,
            }
          }
        }
        return changed ? next : prev
      })
      if (prevActiveSegIdRef.current === null) {
        setShowOverlay(true)
        setShow3DPanel(true)
        setHangingLayout((cur) => (cur === "1+2" ? "2x2" : cur))
      }
    }
    prevActiveSegIdRef.current = nextSegId
  }, [activeSeg])

  // Track external sliceIndex prop adjustments without calling setState inside an effect
  const [prevPropSlice, setPrevPropSlice] = React.useState(initialClampedZ)
  if (initialClampedZ !== prevPropSlice) {
    setPrevPropSlice(initialClampedZ)
    if (crosshairVoxel[2] !== initialClampedZ) {
      setCrosshairVoxel([crosshairVoxel[0], crosshairVoxel[1], initialClampedZ])
    }
  }

  // Single shared 3D CT volume & mask cache for this pinned study
  const volumeStore = React.useMemo(
    () =>
      new StudioVolumeStore({
        client,
        workspaceId,
        projectId: study.projectId,
        volumeRef: study.volumeRef,
        grid: study.regularGrid,
      }),
    [client, workspaceId, study.projectId, study.volumeRef, study.regularGrid],
  )

  const storeSnap = React.useSyncExternalStore(
    React.useCallback((onChange) => volumeStore.subscribe(onChange), [volumeStore]),
    React.useCallback(() => volumeStore.getSnapshot(), [volumeStore]),
  )
  const storeRevision =
    storeSnap.hydratedSlices * 100000 +
    storeSnap.maskVersion * 10 +
    (storeSnap.volumeReady ? 1 : 0)

  React.useEffect(() => {
    volumeStore.ensureActive()
    void volumeStore.startHydration(initialClampedZ)
    return () => {
      volumeStore.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volumeStore])

  const mountedRef = React.useRef(true)
  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Authoritative per-study draft & StrokeCommitQueue controller
  const draftController = React.useMemo(() => {
    const sessionId = `studio-study:${study.projectId}:${study.volumeRef.id}@${study.volumeRef.revision}`
    return new StudioDraftController({
      client,
      workspaceId,
      projectId: study.projectId,
      studySessionId: sessionId,
      grid: study.regularGrid,
      initialSegmentationRef: activeDraft?.head ?? activeSeg?.ref ?? null,
      initialApprovedHead: activeSeg?.approvedHead ?? null,
      initialSegmentStats:
        activeSeg?.segments.map((s) => ({
          segmentId: s.segmentId,
          voxelCount: s.voxelCount,
          volumeMl: s.volumeMl,
        })) ?? [],
    })
    // Recreate when study OR active base segmentation switches (without active draft) so newly generated AI segmentations hydrate cleanly!
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    client,
    workspaceId,
    study.projectId,
    study.volumeRef.id,
    study.volumeRef.revision,
    activeDraft?.draftId,
    activeSeg?.ref.id,
    volumeStore,
  ])

  const draftState: StudioDraftControllerState = React.useSyncExternalStore(
    React.useCallback((onChange) => draftController.subscribe(onChange), [draftController]),
    React.useCallback(() => draftController.getState(), [draftController]),
  )

  React.useEffect(() => {
    const allSegmentIds = activeSeg?.segments.map((s) => s.segmentId) ?? []
    draftController.setCallbacks({
      onDraftCreated: (createdDraft) => {
        setResumedPinnedSegRef(null)
        setSwitchedLatestSegRef(null)
        setDraftHeadMismatchResolved(true)
        onSelectDraft(study.projectId, study.volumeRef.id, createdDraft.draftId)
      },
      onHeadCommitted: (info) => {
        // C1/HV-4: Any committed edit unpins stale/switched overrides immediately so effectiveSegRef tracks live head!
        setResumedPinnedSegRef(null)
        setSwitchedLatestSegRef(null)
        setDraftHeadMismatchResolved(true)
        const modifiedSet = new Set(info.modifiedSegmentIds)
        volumeStore.carryForwardUnmodifiedMasks(
          info.previousHead,
          info.head,
          allSegmentIds,
          modifiedSet,
        )
        const reconcilePromises = info.modifiedSegmentIds.map((segId) =>
          volumeStore.reconcileModifiedSegment(
            info.previousHead,
            info.head,
            segId,
            info.recomputedSlices,
          ),
        )
        void Promise.all(reconcilePromises).finally(() => {
          if (info.commandId) {
            draftController.releaseReconciledPreview(info.commandId)
          }
        })
        onDraftHeadUpdated?.({
          projectId: study.projectId,
          volumeId: study.volumeRef.id,
          draftId: info.draftId,
          head: info.head,
          approvedHead: info.approvedHead,
        })
        onRevisionCommitted?.({
          projectId: study.projectId,
          artifactRef: info.head,
          revision: info.head.revision,
          previousRef: info.previousHead,
          draftId: info.draftId,
          operationId: info.operationId,
          commandId: info.commandId,
          approvedHead: info.approvedHead,
        })
      },
    })
  }, [
    draftController,
    volumeStore,
    activeSeg,
    onSelectDraft,
    onDraftHeadUpdated,
    onRevisionCommitted,
    study.projectId,
    study.volumeRef.id,
  ])

  React.useEffect(() => {
    return () => {
      draftController.dispose()
    }
  }, [draftController])

  // Bind active draft whenever selected draft changes
  React.useEffect(() => {
    if (activeDraft) {
      draftController.bindDraft(activeDraft)
    }
  }, [draftController, activeDraft])

  // Notify App.tsx of unsaved/unconfirmed changes & install beforeunload guard (AC2)
  React.useEffect(() => {
    onUnsavedStateChange?.({
      dirty: draftState.hasUnconfirmedChanges,
      unconfirmedCount: draftState.unconfirmedCount,
      activeDraftId: draftState.draftId,
      commitLifecycle: draftState.commitLifecycle,
      discardPending: () => {
        draftController.discardPending()
      },
    })
  }, [
    onUnsavedStateChange,
    draftState.hasUnconfirmedChanges,
    draftState.unconfirmedCount,
    draftState.draftId,
    draftState.commitLifecycle,
    draftController,
  ])

  React.useEffect(() => {
    return () => {
      onUnsavedStateChange?.({
        dirty: false,
        unconfirmedCount: 0,
        activeDraftId: null,
        commitLifecycle: "idle",
        discardPending: () => {},
      })
    }
  }, [onUnsavedStateChange])

  React.useEffect(() => {
    if (!draftState.hasUnconfirmedChanges) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = "有未确认的医学分割编辑尚未保存。"
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => window.removeEventListener("beforeunload", handleBeforeUnload)
  }, [draftState.hasUnconfirmedChanges])

  // Release temporary switchedLatestSegRef as soon as activeSeg or confirmedHead catches up (C1/HV-4)
  React.useEffect(() => {
    if (!switchedLatestSegRef) return
    const liveHead = activeDraft
      ? (draftState.confirmedHead ?? activeDraft.head)
      : (activeSeg?.ref ?? draftState.confirmedHead ?? null)
    if (
      liveHead &&
      liveHead.id === switchedLatestSegRef.id &&
      liveHead.revision >= switchedLatestSegRef.revision
    ) {
      setSwitchedLatestSegRef(null)
    }
  }, [
    activeDraft,
    activeSeg?.ref,
    draftState.confirmedHead,
    switchedLatestSegRef,
  ])

  // Reset latched resume & stale revision state cleanly if StudyWorkspaceView stays mounted across study changes
  React.useEffect(() => {
    if (studyIdentity === latchedStudyIdentity) return
    setLatchedStudyIdentity(studyIdentity)
    const nextMatched = computeMatchedResumeRecord(
      initialResumeRecord,
      study.projectId,
      study.volumeRef.id,
    )
    setMatchedResumeRecord(nextMatched)
    const nextPinned = nextMatched?.segmentationRef ?? null
    const nextLiveSeg = nextPinned
      ? study.segmentations.find((s) => s.ref.id === nextPinned.id)
      : null
    const nextLatestRev = nextPinned
      ? Math.max(
          nextMatched?.latestSegmentationRevision ?? 0,
          nextLiveSeg?.ref.revision ?? 0,
        )
      : 0
    const isNextStale = Boolean(
      nextPinned &&
        (nextLatestRev > nextPinned.revision ||
          (nextMatched?.revisionStale && nextLatestRev >= nextPinned.revision)),
    )
    setResumedPinnedSegRef(isNextStale && nextPinned ? { ...nextPinned } : null)
    setSwitchedLatestSegRef(null)
    setPinnedSceneSegRef(null)
    setStaleBannerDismissed(false)
    staleDiffAbortRef.current?.abort()
    setStaleRevisionDiff(null)
    setResumedDraftNoticeDismissed(false)
    setMissingModuleNoticeDismissed(false)
    setDraftHeadMismatchResolved(false)
    setUnreadableResumedRevision(null)
    setSelectedSegIdPref(nextPinned?.id ?? null)
    const nextMod = nextMatched?.activeModuleId
    setInspectorTab(isKnownInspectorTab(nextMod) ? nextMod : "layers")
    setActiveStudyModuleId(isKnownStudyModule(nextMod) ? nextMod : null)
    setStudyModuleMenuOpen(false)
    setModuleResectionPlanePreview(null)
    setModuleStalenessBanner(null)
    if (
      nextMod === "analysis" ||
      nextMod === "review" ||
      nextMod === "drafts" ||
      isKnownStudyModule(nextMod)
    ) {
      setInspectorCollapsed(false)
    }
    const nextSeg =
      (nextPinned?.id
        ? study.segmentations.find((s) => s.ref.id === nextPinned.id)
        : null) ??
      study.segmentations[0] ??
      null
    userEditedCamera3DRef.current = false
    userEditedSegmentIdsRef.current.clear()
    setLayerPrefs(
      buildInitialLayerPrefs(
        nextSeg,
        nextMatched?.viewportState?.segmentAppearance,
      ),
    )
    setSceneReconstructionOrder(nextMatched?.viewportState?.reconstructionOrder)
    setShow3DPanel(
      nextMatched?.viewportState?.show3DPanel ?? Boolean(nextSeg),
    )
    setCamera3D(
      nextMatched?.viewportState?.camera3D
        ? {
            azimuthRad: nextMatched.viewportState.camera3D.azimuthRad,
            elevationRad: nextMatched.viewportState.camera3D.elevationRad,
            zoomFactor: nextMatched.viewportState.camera3D.zoomFactor,
          }
        : { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1.0 },
    )
    appliedEntrySceneRef.current = null
    appliedEntrySceneDoneRef.current = null
    setEntryScenePending(Boolean(!nextMatched && initialEntrySceneRef))
  }, [
    initialEntrySceneRef,
    initialResumeRecord,
    latchedStudyIdentity,
    study.projectId,
    study.segmentations,
    study.volumeRef.id,
    studyIdentity,
  ])

  // Active segmentation reference respects resumed stale pin (@2 before switching to @3),
  // brief transition override until live activeSeg/draft catches up, latest confirmed draft head, or selected activeSeg!
  const effectiveSegRef: ArtifactRef | null = resumedPinnedSegRef
    ? resumedPinnedSegRef
    : switchedLatestSegRef
      ? switchedLatestSegRef
      : activeDraft
        ? (draftState.confirmedHead ?? activeDraft.head)
        : (activeSeg?.ref ?? draftState.confirmedHead ?? null)

  // Display segmentation reference may show a pinned historical scene revision without mutating the active draft!
  const displayedSegRef: ArtifactRef | null = pinnedSceneSegRef ?? effectiveSegRef

  const resumedLinkedBaselineIsHistorical = Boolean(
    resumedBaselineSegRef &&
      effectiveSegRef &&
      isArtifactRefHistorical(resumedBaselineSegRef, effectiveSegRef) &&
      (resumedLinkedMeshRefs.length > 0 ||
        resumedLinkedMeasurementRefs.length > 0),
  )

  // MS-31 Spatial Quantitative Volume, Formal 3D Surface & Saved Scenes Controller
  const spatialController = React.useMemo(
    () =>
      new StudioSpatialController({
        client,
        workspaceId,
        projectId: study.projectId,
        volumeRef: study.volumeRef,
        grid: study.regularGrid,
        initialSourceRef:
        resumedPinnedSegRef ?? activeDraft?.head ?? activeSeg?.ref ?? null,
      }),
    // Recreate ONLY when study / client / workspaceId changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, workspaceId, study.projectId, study.volumeRef.id, study.volumeRef.revision],
  )

  const spatialState: StudioSpatialControllerState = React.useSyncExternalStore(
    React.useCallback((onChange) => spatialController.subscribe(onChange), [spatialController]),
    React.useCallback(() => spatialController.getState(), [spatialController]),
  )

  React.useEffect(() => {
    spatialController.ensureActive()
    if (!effectiveSegRef) {
      void spatialController.hydrateFromCore()
    }
    return () => {
      spatialController.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spatialController])

  React.useEffect(() => {
    spatialController.ensureActive()
    spatialController.setActiveSourceRef(effectiveSegRef)
    if (effectiveSegRef) {
      void spatialController.hydrateFromCore()
    }
  }, [spatialController, effectiveSegRef?.id, effectiveSegRef?.revision])

  // B4: Ordered concurrency=1 background 3D reconstruction queue with strict mesh reuse & lifecycle isolation
  const surfaceQueue = React.useMemo(
    () =>
      new StudioSurfaceReconstructionQueue<StudioFormalMeshRecord>({
        findMatchingMesh: (criteria) => spatialController.findReusableMesh(criteria),
        ensureGeometryLoaded: (record, signal) =>
          spatialController.prepareReusedMeshForDisplay(record, signal),
        reconstruct: (req) =>
          spatialController.reconstructSurfaceForQueue({
            segmentationRef: req.sourceSegmentation,
            segmentId: req.segmentId,
            segmentLabel: req.segmentLabel,
            algorithm: req.algorithm,
            smoothingIterations: req.smoothingIterations,
            smoothingPassBand: req.smoothingPassBand,
            decimationTargetReduction: req.decimationTargetReduction,
            attempt: req.attempt,
            retryNonce: req.retryNonce,
            signal: req.signal,
          }),
      }),
    [spatialController],
  )

  const surfaceQueueState = React.useSyncExternalStore(
    React.useCallback((onChange) => surfaceQueue.subscribe(onChange), [surfaceQueue]),
    React.useCallback(() => surfaceQueue.getState(), [surfaceQueue]),
  )

  // Use cancel() instead of irreversible dispose() so React 19 <StrictMode> mount -> cleanup -> remount never bricks the queue
  React.useEffect(() => {
    return () => {
      surfaceQueue.cancel()
    }
  }, [surfaceQueue])

  const canAutoReconstruct3D =
    !isReadOnly &&
    (!availableOperationIds ||
      availableOperationIds.length === 0 ||
      availableOperationIds.includes("spatial.reconstruct"))

  const effectiveReconstructionOrder =
    surfaceReconstructionOrder ?? sceneReconstructionOrder

  const activeSegSegmentsKey = activeSeg
    ? activeSeg.segments
        .map((s) => `${s.segmentNumber}:${s.segmentId}:${s.label}`)
        .join("|")
    : ""
  const effectiveSegKey = effectiveSegRef
    ? `${effectiveSegRef.id}@${effectiveSegRef.revision}`
    : null
  const reconstructionOrderKey = effectiveReconstructionOrder
    ? effectiveReconstructionOrder.join(",")
    : ""

  React.useEffect(() => {
    if (
      !show3DPanel ||
      !activeSeg ||
      !effectiveSegRef ||
      entryScenePending ||
      unreadableResumedRevision
    ) {
      surfaceQueue.cancel()
      return
    }
    if (spatialState.hydratedSourceKey !== effectiveSegKey) {
      // Cancel any in-flight older revision queue immediately while the new revision hydrates
      surfaceQueue.cancel()
      return
    }
    surfaceQueue.startBatch({
      projectId: study.projectId,
      sourceSegmentation: effectiveSegRef,
      segments: activeSeg.segments.map((s) => ({
        segmentId: s.segmentId,
        segmentNumber: s.segmentNumber,
        label: s.label,
      })),
      params: surfaceQueueParams,
      reconstructionOrder: effectiveReconstructionOrder,
      readOnly: !canAutoReconstruct3D,
    })
  }, [
    show3DPanel,
    activeSeg,
    activeSegSegmentsKey,
    effectiveSegRef?.id,
    effectiveSegRef?.revision,
    effectiveSegKey,
    entryScenePending,
    unreadableResumedRevision,
    spatialState.hydratedSourceKey,
    study.projectId,
    canAutoReconstruct3D,
    surfaceQueue,
    surfaceQueueParams,
    effectiveReconstructionOrder,
    reconstructionOrderKey,
  ])

  React.useEffect(() => {
    for (const mesh of spatialState.meshes) {
      surfaceQueue.syncExternalMesh(mesh)
    }
  }, [spatialState.meshes, surfaceQueue])

  // MS-62 (WEB-01.a) Per-Study Geometry Workbench Controller (disposed on study switch for late-result isolation)
  const geometryController = React.useMemo(
    () =>
      new StudioGeometryController({
        client,
        workspaceId,
        projectId: study.projectId,
        studySessionId: `studio-geom:${study.projectId}:${study.volumeRef.id}@${study.volumeRef.revision}`,
        volumeRef: study.volumeRef,
        grid: study.regularGrid,
        onArtifactCreated: () => {
          void onRefreshStudy()
        },
      }),
    // Recreate ONLY when study / client / workspaceId changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, workspaceId, study.projectId, study.volumeRef.id, study.volumeRef.revision],
  )

  const geometryState: StudioGeometryControllerState = React.useSyncExternalStore(
    React.useCallback((onChange) => geometryController.subscribe(onChange), [geometryController]),
    React.useCallback(() => geometryController.getState(), [geometryController]),
  )

  React.useEffect(() => {
    void geometryController.hydratePersistedDistances()
    setActiveDistanceStart(null)
    setEphemeralLocalDistances([])
    return () => {
      geometryController.dispose()
    }
  }, [geometryController])

  // Notify host on 401 UNAUTHORIZED from draft controller (MS-25 polish)
  const lastUnauthorizedRef = React.useRef<number | null>(null)
  React.useEffect(() => {
    const err = draftState.lastError
    if (
      err &&
      (err.httpStatus === 401 || err.code === "UNAUTHORIZED") &&
      lastUnauthorizedRef.current !== err.occurredAtMs
    ) {
      lastUnauthorizedRef.current = err.occurredAtMs
      onUnauthorized?.()
    }
  }, [draftState.lastError, onUnauthorized])

  const segmentLayers = React.useMemo<ViewportSegmentLayer[]>(() => {
    if (!activeSeg) return []
    return activeSeg.segments.map((seg, idx) => {
      const pref = layerPrefs[seg.segmentId]
      const parsedHex = parseHexColorRgb(pref?.colorHex)
      return {
        segmentId: seg.segmentId,
        segmentNumber: seg.segmentNumber,
        label: seg.label,
        visible: pref?.visible ?? true,
        opacity: pref?.opacity ?? (seg.segmentNumber === 1 ? 0.36 : 0.72),
        colorRgb: parsedHex ?? getSegmentColorRgb(seg.segmentNumber, idx),
        ...(pref?.colorHex !== undefined ? { color: pref.colorHex } : {}),
        ...(pref?.visible3D !== undefined ? { visible3D: pref.visible3D } : {}),
        ...(pref?.opacity3D !== undefined ? { opacity3D: pref.opacity3D } : {}),
      }
    })
  }, [activeSeg, layerPrefs])

  const handleUserCamera3DChange = React.useCallback((next: SceneCamera3D) => {
    userEditedCamera3DRef.current = true
    setCamera3D(next)
  }, [])

  const updateLayerPref = React.useCallback(
    (
      layer: ViewportSegmentLayer,
      patch: (existing: SegmentLayerPref | undefined) => Partial<SegmentLayerPref>,
    ) => {
      userEditedSegmentIdsRef.current.add(layer.segmentId)
      setLayerPrefs((prev) => {
        const existing = prev[layer.segmentId]
        return {
          ...prev,
          [layer.segmentId]: {
            ...existing,
            visible: existing?.visible ?? layer.visible,
            opacity: existing?.opacity ?? layer.opacity,
            ...patch(existing),
          },
        }
      })
    },
    [],
  )

  const handleToggleSegment2D = React.useCallback(
    (layer: ViewportSegmentLayer) =>
      updateLayerPref(layer, (existing) => ({
        visible: !(existing?.visible ?? layer.visible),
      })),
    [updateLayerPref],
  )

  const handleChangeSegmentOpacity2D = React.useCallback(
    (layer: ViewportSegmentLayer, nextOpacity: number) =>
      updateLayerPref(layer, () => ({ opacity: nextOpacity })),
    [updateLayerPref],
  )

  const handleToggleSegment3D = React.useCallback(
    (layer: ViewportSegmentLayer) =>
      updateLayerPref(layer, (existing) => ({
        visible3D: !(existing?.visible3D ?? existing?.visible ?? layer.visible),
      })),
    [updateLayerPref],
  )

  const handleChangeSegmentOpacity3D = React.useCallback(
    (layer: ViewportSegmentLayer, nextOpacity3D: number) =>
      updateLayerPref(layer, () => ({ opacity3D: nextOpacity3D })),
    [updateLayerPref],
  )

  // Load 3D masks for visible segments so Coronal & Sagittal viewports display real overlays
  React.useEffect(() => {
    if (!showOverlay || !displayedSegRef) return
    for (const layer of segmentLayers) {
      if (layer.visible) {
        void volumeStore.ensureFullSegmentMask(displayedSegRef, layer.segmentId)
      }
    }
  }, [volumeStore, showOverlay, displayedSegRef, segmentLayers])

  // Keep pinned comparison segmentation IDs valid (max 2, never matching activeSeg)
  const activeSegId = activeSeg?.ref.id ?? null
  React.useEffect(() => {
    setPinnedComparisonIds((prev) => {
      const validIds = new Set(study.segmentations.map((s) => s.ref.id))
      const filtered = prev
        .filter((id) => validIds.has(id) && id !== activeSegId)
        .slice(0, 2)
      return filtered.length === prev.length &&
        filtered.every((id, idx) => id === prev[idx])
        ? prev
        : filtered
    })
  }, [study.segmentations, activeSegId])

  const pinnedComparisonSegs = React.useMemo(
    () =>
      pinnedComparisonIds
        .map((id) => study.segmentations.find((s) => s.ref.id === id) ?? null)
        .filter((s): s is NonNullable<typeof s> => s !== null && s.ref.id !== activeSegId)
        .slice(0, 2),
    [pinnedComparisonIds, study.segmentations, activeSegId],
  )

  // Hydrate masks for pinned multi-model comparison overlays
  React.useEffect(() => {
    if (!showOverlay || pinnedComparisonSegs.length === 0) return
    const z = crosshairVoxel[2]
    for (const compSeg of pinnedComparisonSegs) {
      for (const seg of compSeg.segments) {
        void volumeStore.ensureAxialMaskSlice(compSeg.ref, seg.segmentId, z)
        void volumeStore.ensureFullSegmentMask(compSeg.ref, seg.segmentId)
      }
    }
  }, [volumeStore, showOverlay, pinnedComparisonSegs, crosshairVoxel[2]])

  const comparisonOverlaySpec = React.useMemo<ComparisonOverlaySpec | null>(() => {
    if (pinnedComparisonSegs.length === 0) return null
    const slotStyles: readonly {
      readonly lineStyle: ComparisonLineStyle
      readonly colorRgb: readonly [number, number, number]
    }[] = [
      { lineStyle: "dashed", colorRgb: [56, 189, 248] },
      { lineStyle: "dotted", colorRgb: [245, 158, 11] },
    ]
    const entries: ComparisonOverlayEntry[] = pinnedComparisonSegs.map(
      (compSeg, idx) => {
        const slot = slotStyles[idx] ?? slotStyles[0]!
        return {
          id: compSeg.ref.id,
          label: compSeg.name,
          segmentationRef: compSeg.ref,
          segmentIds: compSeg.segments.map((s) => s.segmentId),
          colorRgb: slot.colorRgb,
          lineStyle: slot.lineStyle,
          opacity: 0.92,
        }
      },
    )
    return {
      entries,
      peekHidden: comparisonPeekHidden,
    }
  }, [pinnedComparisonSegs, comparisonPeekHidden])

  const comparisonMetricsList = React.useMemo(() => {
    if (!activeSeg || pinnedComparisonSegs.length === 0) return []
    const z = crosshairVoxel[2]
    const [dimX, dimY] = study.dimensionsXYZ
    const sliceLen = dimX * dimY
    const buildUnionSlice = (
      segItem: typeof activeSeg,
      segRef: ArtifactRef,
    ): Uint8Array | null => {
      if (segItem.segments.length === 0) {
        return new Uint8Array(sliceLen)
      }
      let anyHydrated = false
      const union = new Uint8Array(sliceLen)
      for (const s of segItem.segments) {
        const sliceMask = volumeStore.extractPlaneMask(
          segRef,
          s.segmentId,
          "axial",
          z,
        )
        if (sliceMask && sliceMask.length === sliceLen) {
          anyHydrated = true
          for (let i = 0; i < sliceLen; i += 1) {
            if (sliceMask[i]) union[i] = 1
          }
        }
      }
      return anyHydrated ? union : null
    }

    const primaryRef = displayedSegRef ?? activeSeg.ref
    const primarySlice = buildUnionSlice(activeSeg, primaryRef)
    return pinnedComparisonSegs.map((compSeg) => {
      const compSlice = buildUnionSlice(compSeg, compSeg.ref)
      return computeSegmentationComparisonMetrics({
        primarySeg: activeSeg,
        comparedSeg: compSeg,
        primarySliceUnionMask: primarySlice,
        comparedSliceUnionMask: compSlice,
        sliceWidth: dimX,
        sliceHeight: dimY,
      })
    })
  }, [
    activeSeg,
    displayedSegRef,
    pinnedComparisonSegs,
    crosshairVoxel[2],
    study.dimensionsXYZ,
    volumeStore,
    storeRevision,
  ])

  const togglePinnedComparisonSeg = React.useCallback(
    (segId: string) => {
      setPinnedComparisonIds((prev) => {
        if (prev.includes(segId)) {
          return prev.filter((id) => id !== segId)
        }
        if (prev.length >= 2) {
          return prev
        }
        return [...prev, segId]
      })
    },
    [],
  )

  // MS-43 (UX-01.a) View Collaboration Controller: Independent Observation, One-Shot Share, Focus Once, Follow & Manual Takeover
  const viewSessionId = React.useMemo(
    () => `studio-vs-${study.projectId}-${study.volumeRef.id}-r${study.volumeRef.revision}`,
    [study.projectId, study.volumeRef.id, study.volumeRef.revision],
  )

  const collabController = React.useMemo(() => {
    const initMapping = computePlaneObservationMapping(
      study.regularGrid,
      "axial",
      initialClampedZ,
      1,
      activeDraft?.head ?? activeSeg?.ref ?? null,
    )
    const initWorldLPS = planePixelToWorldLPS(
      study.regularGrid,
      "axial",
      initialClampedZ,
      Math.floor(nx / 2),
      Math.floor(ny / 2),
    )
    return new ViewCollaborationController({
      workspaceId,
      projectId: study.projectId,
      studyId: study.volumeRef.id,
      sessionId: viewSessionId,
      availableViewportIds: ["main-axial", "coronal", "sagittal"],
      initialUserView: {
        viewportId: "main-axial",
        plane: "axial",
        sliceIndex: initialClampedZ,
        worldCrosshairLPS: initWorldLPS,
        windowWidth: defaultWindowPreset.width,
        windowLevel: defaultWindowPreset.level,
        zoom: 1,
        panPx: [0, 0],
        viewportRevision: 1,
        volume: study.volumeRef,
        segmentation: activeDraft?.head ?? activeSeg?.ref ?? null,
        visibleSegmentIds: activeSeg?.segments.map((s) => s.segmentId) ?? [],
        frameId: initMapping.frameId,
        originLPS: initMapping.originLPS,
        stepULPS: initMapping.stepULPS,
        stepVLPS: initMapping.stepVLPS,
        widthPx: initMapping.widthPx ?? nx,
        heightPx: initMapping.heightPx ?? ny,
      },
      captureRenderLayer: (viewportId) => {
        const plane: MprPlane =
          viewportId === "coronal"
            ? "coronal"
            : viewportId === "sagittal"
              ? "sagittal"
              : "axial"
        return renderLayerCapturersRef.current[plane]?.() ?? { renderLayerOnly: true }
      },
      onApplyViewport: (_viewportId, nextView, reason) => {
        applyingFromCollabRef.current = true
        try {
          activePlaneRef.current = nextView.plane
          setActivePlane(nextView.plane)
          const projected = worldLPSToVoxel(
            study.regularGrid,
            nextView.worldCrosshairLPS,
          )
          const baseVoxel = clampVoxel(study.regularGrid, [
            Math.round(projected[0]),
            Math.round(projected[1]),
            Math.round(projected[2]),
          ])
          const nextVoxel = withSliceIndexForPlane(
            study.regularGrid,
            baseVoxel,
            nextView.plane,
            nextView.sliceIndex,
          )
          crosshairVoxelRef.current = nextVoxel
          windowWidthRef.current = nextView.windowWidth
          windowLevelRef.current = nextView.windowLevel
          zoomRef.current = nextView.zoom
          panRef.current = [nextView.panPx[0], nextView.panPx[1]]
          setCrosshairVoxel(nextVoxel)
          setWindowWidth(nextView.windowWidth)
          setWindowLevel(nextView.windowLevel)
          setZoom(nextView.zoom)
          setPan([nextView.panPx[0], nextView.panPx[1]])
          setViewportRevision(nextView.viewportRevision)
          if (reason === "historical_focus" && nextView.segmentation) {
            setPinnedSceneSegRef({ ...nextView.segmentation })
          } else if (reason === "return_previous") {
            setPinnedSceneSegRef(null)
          }
          onSliceChange(study.projectId, study.volumeRef.id, nextVoxel[2])
        } finally {
          queueMicrotask(() => {
            applyingFromCollabRef.current = false
          })
        }
      },
    })
    // Recreate cleanly on study / project / workspace change (automatically isolates old study/project follow bindings!)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, study.projectId, study.volumeRef.id, study.volumeRef.revision, viewSessionId])

  const collabState: ViewCollaborationState = React.useSyncExternalStore(
    React.useCallback((onChange) => collabController.subscribe(onChange), [collabController]),
    React.useCallback(() => collabController.getState(), [collabController]),
  )

  // Register live view session with Core on mount, send periodic heartbeats, and disconnect cleanly on unmount
  React.useEffect(() => {
    if (isReadOnly) return
    const projectClient = client.projects.open(study.projectId, { workspaceId })
    void projectClient.viewSessions
      .register(viewSessionId, {
        studyId: study.volumeRef.id,
        viewportIds: ["main-axial", "coronal", "sagittal"],
        activeViewportId: "main-axial",
      })
      .catch(() => {
        // Non-fatal in offline/mock harnesses that do not mount /v1/view-sessions/*
      })
    const heartbeatTimer = window.setInterval(() => {
      const uv = collabController.getState().userView
      const vpId =
        uv.plane === "coronal"
          ? "coronal"
          : uv.plane === "sagittal"
            ? "sagittal"
            : "main-axial"
      const snapshot = collabController.buildCurrentSnapshot(vpId)
      void projectClient.viewSessions
        .heartbeat(viewSessionId, {
          studyId: study.volumeRef.id,
          activeViewportId: vpId,
          snapshot,
        })
        .catch(() => {})
    }, 15_000)
    return () => {
      window.clearInterval(heartbeatTimer)
      void projectClient.viewSessions
        .disconnect(viewSessionId, { reason: "study_switched" })
        .catch(() => {})
    }
  }, [client, workspaceId, study.projectId, study.volumeRef.id, viewSessionId, isReadOnly, collabController])

  // Expose live controller bridge for MS-44 Agent Presence & Playwright E2E verification
  React.useEffect(() => {
    const win = window as unknown as {
      __MS_STUDIO_VIEW_COLLAB__?: ViewCollaborationController
    }
    win.__MS_STUDIO_VIEW_COLLAB__ = collabController
    return () => {
      if (win.__MS_STUDIO_VIEW_COLLAB__ === collabController) {
        delete win.__MS_STUDIO_VIEW_COLLAB__
      }
    }
  }, [collabController])

  // MS-44 (UX-01.b) Real-Time Agent Presence, Activity Timeline, Pending Approvals, Two-Phase Stop & Reconnect Store
  const presenceStore = React.useMemo(() => {
    const osReduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    let savedOverride: boolean | null = null
    try {
      const raw = window.localStorage.getItem("medical-spatial:reduced-motion")
      if (raw === "true") savedOverride = true
      else if (raw === "false") savedOverride = false
    } catch {
      // localStorage may be unavailable in restricted contexts
    }

    const projectClient = client.projects.open(study.projectId, { workspaceId })

    return new AgentPresenceStore({
      initialOsReducedMotion: osReduced,
      initialUserReducedMotionOverride: savedOverride,
      onStopRequested: () => {
        collabController.handleRunStopped()
      },
      onDisconnect: () => {
        collabController.handleDisconnect()
      },
      onReconnect: () => {
        collabController.handleReconnect()
      },
      onObservationEvent: (event) => {
        const obs = event.observationRef
        if (!obs) return
        const plane = obs.plane ?? "axial"
        const covered = obs.coveredSliceIndices ?? []
        const slice =
          obs.sliceIndex ?? (covered.length > 0 ? covered[Math.floor(covered.length / 2)] : 0)
        const anchorLPS = obs.spatialMapping?.originLPS ?? [0, 0, 0]
        collabController.receiveAgentObservation({
          observationId: obs.observationId,
          runId: event.runId,
          workspaceId: event.workspaceId,
          projectId: event.projectId,
          studyId: study.volumeRef.id,
          viewportId: "main-axial",
          sequence: event.seq,
          status: event.stepStatus === "started" ? "in_progress" : "completed",
          plane,
          sliceIndex: slice,
          coveredSliceIndices: covered,
          label: obs.label,
          worldAnchorLPS: [anchorLPS[0], anchorLPS[1], anchorLPS[2]],
          volume: study.volumeRef,
          segmentation: effectiveSegRef,
          capturedAt: event.createdAt,
        })
      },
      onCancelRun: async (runId, reason) => {
        const res = await projectClient.runs.cancel({
          runId,
          reason,
          idempotencyKey: `studio-stop-${runId}-${Date.now()}`,
        })
        return {
          run: res.run,
          cancelledJobIds: res.cancelledJobIds,
          linkedJobs: res.linkedJobs,
          preservedOutputs: res.preservedOutputs,
        }
      },
      onRequestResync: async (runId) => {
        const snapshot = await projectClient.runs.inspect(runId, {
          includeEvents: true,
        })
        const [execRes, reviewRes] = await Promise.all([
          projectClient.exec.listAuthorizations({ runId, status: "pending" }).catch(() => null),
          projectClient.reviews.list({ status: "pending" }).catch(() => null),
        ])
        let pendingReviews:
          | readonly {
              readonly review: import("@medical-spatial/contracts").ReviewRequestRecord
              readonly isBaselineStale?: boolean
              readonly staleReason?: string | null
            }[]
          | undefined
        if (reviewRes) {
          const existingApprovals = presenceStoreRef.current?.getState().pendingApprovals ?? []
          pendingReviews = await Promise.all(
            reviewRes.items.map(async (review) => {
              try {
                const inspected = await projectClient.reviews.inspect(review.reviewId)
                return {
                  review: inspected.review,
                  isBaselineStale: inspected.isBaselineStale,
                }
              } catch {
                const prevItem = existingApprovals.find(
                  (a): a is MedicalReviewPendingItem =>
                    a.kind === "medical_review" && a.reviewId === review.reviewId,
                )
                const curApproved = approvedHeadRef.current
                const approvedMismatch =
                  curApproved !== null &&
                  curApproved.id === review.artifactId &&
                  (review.baseApproved === null ||
                    review.baseApproved.id !== curApproved.id ||
                    review.baseApproved.revision !== curApproved.revision)
                const isBaselineStale = Boolean(prevItem?.isBaselineStale || approvedMismatch)
                return {
                  review,
                  isBaselineStale,
                  staleReason: prevItem?.staleReason ?? null,
                }
              }
            }),
          )
        }
        return {
          snapshot,
          execAuthorizations: execRes?.items,
          pendingReviews,
        }
      },
    })
    // Recreate cleanly when study / project / workspace / collabController changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, study.projectId, study.volumeRef.id, collabController])

  React.useEffect(() => {
    approvedHeadRef.current = draftState.approvedHead
  }, [draftState.approvedHead])

  React.useEffect(() => {
    presenceStoreRef.current = presenceStore
    inFlightApprovalsRef.current.clear()
    setBusyApprovalIds([])
    return () => {
      presenceStore.dispose()
      if (presenceStoreRef.current === presenceStore) {
        presenceStoreRef.current = null
      }
    }
  }, [presenceStore])

  const presenceState: AgentPresenceState = React.useSyncExternalStore(
    React.useCallback((onChange) => presenceStore.subscribe(onChange), [presenceStore]),
    React.useCallback(() => presenceStore.getState(), [presenceStore]),
  )

  // Listen to OS prefers-reduced-motion changes dynamically
  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    presenceStore.setOsPrefersReducedMotion(mq.matches)
    const onChange = (ev: MediaQueryListEvent) => {
      presenceStore.setOsPrefersReducedMotion(ev.matches)
    }
    mq.addEventListener?.("change", onChange)
    return () => {
      mq.removeEventListener?.("change", onChange)
    }
  }, [presenceStore])

  // Real wall-clock elapsed ticker ONLY while a run is actively running or stopping (zero fake progress!)
  const isPresenceRunActive =
    presenceState.runStatus === "running" ||
    presenceState.runStatus === "cancelling" ||
    presenceState.stopLifecycle === "stopping"
  React.useEffect(() => {
    if (!isPresenceRunActive) return
    const timer = window.setInterval(() => {
      presenceStore.tick()
    }, 500)
    return () => {
      window.clearInterval(timer)
    }
  }, [presenceStore, isPresenceRunActive])

  // Expose live AgentPresenceStore for host / Playwright E2E / MS-45 wiring
  React.useEffect(() => {
    const win = window as unknown as {
      __MS_STUDIO_AGENT_PRESENCE__?: AgentPresenceStore
    }
    win.__MS_STUDIO_AGENT_PRESENCE__ = presenceStore
    return () => {
      if (win.__MS_STUDIO_AGENT_PRESENCE__ === presenceStore) {
        delete win.__MS_STUDIO_AGENT_PRESENCE__
      }
    }
  }, [presenceStore])

  // MS-45 (UI-02.a) Project-Scoped Spatial Comments, Delivery Lifecycle & Review Queue Controller
  const commentReviewController = React.useMemo(
    () =>
      new StudioCommentReviewController({
        client,
        workspaceId,
        projectId: study.projectId,
        volumeRef: study.volumeRef,
        grid: study.regularGrid,
        onReviewsSynced: (items) => {
          const pStore = presenceStoreRef.current
          if (!pStore) return
          for (const item of items) {
            if (item.review.status === "pending") {
              pStore.upsertMedicalReview(item.review, {
                isBaselineStale: item.isBaselineStale,
              })
            } else {
              pStore.resolveMedicalReviewLocally(
                item.review.reviewId,
                item.review.status,
              )
            }
          }
        },
        onReviewResolved: (reviewId, status) => {
          presenceStoreRef.current?.resolveMedicalReviewLocally(reviewId, status)
        },
        onReviewMarkedStale: (reviewId, reason) => {
          presenceStoreRef.current?.markReviewStale(reviewId, reason)
        },
        onApprovedHeadAdvanced: () => {
          void draftController.syncFromServer()
          void onRefreshStudy()
        },
        onDraftAdopted: (adopted) => {
          draftController.bindDraft(adopted.draft)
          onSelectDraft(study.projectId, study.volumeRef.id, adopted.draft.draftId)
          void onRefreshStudy()
          setLiveAnnouncement(
            `已部分采纳并基于 ${formatArtifactRef(adopted.base)} 开立新草稿 ${adopted.draft.draftId}（认可版本保持不变）。`,
          )
        },
      }),
    // Recreate cleanly on project / study / workspace switch for strict project isolation!
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, workspaceId, study.projectId, study.volumeRef.id, study.volumeRef.revision],
  )

  const commentReviewState: StudioCommentReviewState = React.useSyncExternalStore(
    React.useCallback(
      (onChange) => commentReviewController.subscribe(onChange),
      [commentReviewController],
    ),
    React.useCallback(
      () => commentReviewController.getState(),
      [commentReviewController],
    ),
  )

  React.useEffect(() => {
    setStagedCommentAnchor((prev) => (prev === null ? prev : null))
    setActiveCommentRoiPoints((prev) => (prev.length === 0 ? prev : []))
    setActiveCommentRoiPlane((prev) => (prev === null ? prev : null))
    setActiveCommentRoiSlice((prev) => (prev === null ? prev : null))
    void commentReviewController.refresh({ silent: true })
    return () => {
      commentReviewController.dispose()
    }
  }, [commentReviewController])

  React.useEffect(() => {
    if (commentReviewState.lastSyncedAt === null && commentReviewState.pendingReviewCount === 0) {
      return
    }
    onPendingReviewCountChange?.(
      commentReviewState.projectId,
      commentReviewState.pendingReviewCount,
    )
  }, [
    onPendingReviewCountChange,
    commentReviewState.projectId,
    commentReviewState.pendingReviewCount,
    commentReviewState.lastSyncedAt,
  ])

  React.useEffect(() => {
    if (commentReviewState.lastSyncedAt === null && commentReviewState.unreadReplyCount === 0) {
      return
    }
    onUnreadReplyCountChange?.(
      commentReviewState.projectId,
      commentReviewState.unreadReplyCount,
    )
  }, [
    onUnreadReplyCountChange,
    commentReviewState.projectId,
    commentReviewState.unreadReplyCount,
    commentReviewState.lastSyncedAt,
  ])

  // Expose live Comment/Review controller bridge for Playwright E2E & downstream MS-46/MS-67
  React.useEffect(() => {
    const win = window as unknown as {
      __MS_STUDIO_COMMENT_REVIEW__?: StudioCommentReviewController
    }
    win.__MS_STUDIO_COMMENT_REVIEW__ = commentReviewController
    return () => {
      if (win.__MS_STUDIO_COMMENT_REVIEW__ === commentReviewController) {
        delete win.__MS_STUDIO_COMMENT_REVIEW__
      }
    }
  }, [commentReviewController])

  const handleToggleReducedMotion = React.useCallback(() => {
    const next = presenceStore.toggleReducedMotion()
    try {
      window.localStorage.setItem("medical-spatial:reduced-motion", next ? "true" : "false")
    } catch {
      // ignore storage errors
    }
  }, [presenceStore])

  const handleStopAgentRun = React.useCallback(() => {
    void presenceStore.requestStop("用户在 Studio 工作台请求停止运行")
  }, [presenceStore])

  const handleTriggerPresenceResync = React.useCallback(() => {
    void presenceStore.reconnectAndResync()
  }, [presenceStore])

  const handleFocusObservedThumbnail = React.useCallback(
    (thumb: ObservedSliceThumbnail) => {
      const worldLPS =
        thumb.worldAnchorLPS ??
        planePixelToWorldLPS(
          study.regularGrid,
          thumb.plane,
          thumb.sliceIndex,
          Math.floor(nx / 2),
          Math.floor(ny / 2),
        )
      collabController.focusObservationAnchor({
        anchorId: thumb.id,
        observationId: thumb.observationId,
        label: thumb.label,
        plane: thumb.plane,
        sliceIndex: thumb.sliceIndex,
        worldLPS,
        pinnedVolume: study.volumeRef,
        pinnedSegmentation: effectiveSegRef,
        targetViewportId: "main-axial",
      })
    },
    [collabController, study.regularGrid, study.volumeRef, effectiveSegRef, nx, ny],
  )

  const formatApprovalActionError = React.useCallback(
    (prefix: string, err: unknown): string => {
      if (err instanceof MedicalSpatialApiError) {
        return `${prefix} (${err.code}): ${err.message}`
      }
      const diag = toStudioDiagnosticError(err, prefix)
      return `${prefix} (${diag.code}): ${diag.message}`
    },
    [],
  )

  const beginApprovalFlight = React.useCallback((itemId: string): boolean => {
    if (inFlightApprovalsRef.current.has(itemId)) return false
    inFlightApprovalsRef.current.add(itemId)
    setBusyApprovalIds([...inFlightApprovalsRef.current])
    return true
  }, [])

  const endApprovalFlight = React.useCallback((itemId: string): void => {
    if (!inFlightApprovalsRef.current.delete(itemId)) return
    if (mountedRef.current) {
      setBusyApprovalIds([...inFlightApprovalsRef.current])
    }
  }, [])

  const handleDecideComputeAuth = React.useCallback(
    (item: ComputeAuthorizationPendingItem, decision: ExecDecision) => {
      const targetStore = presenceStore
      if (targetStore.getState().mutatingActionsDisabled) return
      if (!beginApprovalFlight(item.id)) return
      const projectClient = client.projects.open(study.projectId, { workspaceId })
      void projectClient.exec
        .decideAuthorization({
          authorizationId: item.authorizationId,
          decision,
          expectedBindingDigestSha256: item.card.bindingDigestSha256,
          idempotencyKey: `studio-exec-decide-${item.authorizationId}-${decision}-${Date.now()}`,
        })
        .then(() => {
          if (!mountedRef.current || presenceStoreRef.current !== targetStore) return
          targetStore.resolveComputeAuthorizationLocally(item.authorizationId, decision)
        })
        .catch((err: unknown) => {
          if (!mountedRef.current || presenceStoreRef.current !== targetStore) return
          targetStore.reportError(formatApprovalActionError("计算许可处理失败", err))
        })
        .finally(() => {
          endApprovalFlight(item.id)
        })
    },
    [
      presenceStore,
      client,
      study.projectId,
      workspaceId,
      beginApprovalFlight,
      endApprovalFlight,
      formatApprovalActionError,
    ],
  )

  const handleApproveMedicalReview = React.useCallback(
    (item: MedicalReviewPendingItem) => {
      const targetStore = presenceStore
      if (targetStore.getState().mutatingActionsDisabled || item.isBaselineStale) return
      if (!beginApprovalFlight(item.id)) return
      void commentReviewController
        .approveReview(item.reviewId, undefined, {
          fallbackTarget: {
            candidateRef: item.candidateRef,
            baseApprovedRef: item.baseApprovedRef,
            contentHash: item.contentHash,
            validationId: item.validationId,
            isBaselineStale: item.isBaselineStale,
          },
          onError: (err) => {
            if (!mountedRef.current || presenceStoreRef.current !== targetStore) return
            targetStore.reportError(formatApprovalActionError("批准医学修订失败", err))
          },
        })
        .finally(() => {
          endApprovalFlight(item.id)
        })
    },
    [
      presenceStore,
      commentReviewController,
      beginApprovalFlight,
      endApprovalFlight,
      formatApprovalActionError,
    ],
  )

  const handleRejectMedicalReview = React.useCallback(
    (item: MedicalReviewPendingItem) => {
      const targetStore = presenceStore
      if (targetStore.getState().mutatingActionsDisabled || item.isBaselineStale) return
      if (!beginApprovalFlight(item.id)) return
      void commentReviewController
        .rejectReview(item.reviewId, "审核者在工作台拒绝候选修订", {
          fallbackTarget: {
            candidateRef: item.candidateRef,
            baseApprovedRef: item.baseApprovedRef,
            contentHash: item.contentHash,
            validationId: item.validationId,
            isBaselineStale: item.isBaselineStale,
          },
          onError: (err) => {
            if (!mountedRef.current || presenceStoreRef.current !== targetStore) return
            targetStore.reportError(formatApprovalActionError("拒绝医学修订失败", err))
          },
        })
        .finally(() => {
          endApprovalFlight(item.id)
        })
    },
    [
      presenceStore,
      commentReviewController,
      beginApprovalFlight,
      endApprovalFlight,
      formatApprovalActionError,
    ],
  )

  const handleRecompareMedicalReview = React.useCallback(
    (item: MedicalReviewPendingItem) => {
      const targetStore = presenceStore
      if (targetStore.getState().mutatingActionsDisabled) return
      if (!beginApprovalFlight(item.id)) return
      void commentReviewController
        .recompareStaleReview(item.reviewId, {
          onError: (err) => {
            if (!mountedRef.current || presenceStoreRef.current !== targetStore) return
            targetStore.reportError(formatApprovalActionError("重新比较审核失败", err))
          },
        })
        .then((updated) => {
          if (!updated || !mountedRef.current || presenceStoreRef.current !== targetStore) return
          setLiveAnnouncement(
            `已重新比较审核请求 ${item.reviewId}（当前基线${updated.isBaselineStale ? "仍已变更" : "已对齐"}）。`,
          )
        })
        .finally(() => {
          endApprovalFlight(item.id)
        })
    },
    [
      presenceStore,
      commentReviewController,
      beginApprovalFlight,
      endApprovalFlight,
      formatApprovalActionError,
    ],
  )

  // Keep controller's camera & revision metadata aligned with Studio state
  React.useEffect(() => {
    if (applyingFromCollabRef.current) return
    const curSlice = getSliceIndexForPlane(crosshairVoxel, activePlane)
    const mapping = computePlaneObservationMapping(
      study.regularGrid,
      activePlane,
      curSlice,
      viewportRevision,
      displayedSegRef,
    )
    const worldLPS = planePixelToWorldLPS(
      study.regularGrid,
      "axial",
      crosshairVoxel[2],
      crosshairVoxel[0],
      crosshairVoxel[1],
    )
    const vpId =
      activePlane === "coronal"
        ? "coronal"
        : activePlane === "sagittal"
          ? "sagittal"
          : "main-axial"
    collabController.syncUserView(
      {
        viewportId: vpId,
        plane: activePlane,
        sliceIndex: curSlice,
        worldCrosshairLPS: worldLPS,
        windowWidth,
        windowLevel,
        zoom,
        panPx: [pan[0], pan[1]],
        volume: study.volumeRef,
        segmentation: displayedSegRef,
        visibleSegmentIds: segmentLayers.filter((l) => l.visible).map((l) => l.segmentId),
        frameId: mapping.frameId,
        originLPS: mapping.originLPS,
        stepULPS: mapping.stepULPS,
        stepVLPS: mapping.stepVLPS,
        widthPx: mapping.widthPx ?? nx,
        heightPx: mapping.heightPx ?? ny,
      },
      { incrementRevision: false },
    )
  }, [
    collabController,
    crosshairVoxel,
    activePlane,
    viewportRevision,
    displayedSegRef,
    study.regularGrid,
    study.volumeRef,
    windowWidth,
    windowLevel,
    zoom,
    pan,
    segmentLayers,
  ])

  const handleRegisterRenderLayerCapture = React.useCallback(
    (
      plane: MprPlane,
      capture:
        | (() => {
            readonly imagePngBase64?: string
            readonly widthPx: number
            readonly heightPx: number
            readonly renderLayerOnly: true
          } | null)
        | null,
    ) => {
      if (capture) {
        renderLayerCapturersRef.current[plane] = capture
      } else {
        delete renderLayerCapturersRef.current[plane]
      }
    },
    [],
  )

  const handleShareViewOnce = React.useCallback(() => {
    const res = collabController.shareCurrentViewOnce({
      viewportId: "main-axial",
      modelPixelAccessAuthorized: allowModelPixelAccess,
    })
    if (!res.ok) {
      setShareFeedback(`分享失败 (${res.code}): ${res.message}`)
      return
    }
    setShareFeedback(
      `已单次分享 ${res.snapshot.viewportId} · z=${res.snapshot.sliceIndex} · rev=${res.snapshot.viewportRevision} · 模型取图=${allowModelPixelAccess ? "允许" : "拒绝"}`,
    )
    const projectClient = client.projects.open(study.projectId, { workspaceId })
    void projectClient.viewSessions
      .share(viewSessionId, {
        studyId: study.volumeRef.id,
        viewportId: res.snapshot.viewportId,
        mode: "share_once",
        modelPixelAccessAuthorized: allowModelPixelAccess,
        snapshot: res.snapshot,
      })
      .catch(() => {
        // Local share state remains authoritative when mock fetch does not mount view-sessions
      })
  }, [
    collabController,
    allowModelPixelAccess,
    client,
    study.projectId,
    study.volumeRef.id,
    workspaceId,
    viewSessionId,
  ])

  const handleFocusAgentAnchor = React.useCallback(() => {
    const obs = collabController.getState().agentIndependentObservation
    if (!obs.worldAnchorLPS) return
    collabController.focusObservationAnchor({
      anchorId: obs.observationId ?? `agent-obs-${obs.sequence}`,
      observationId: obs.observationId ?? undefined,
      label: obs.label,
      plane: obs.plane,
      sliceIndex: obs.sliceIndex,
      worldLPS: obs.worldAnchorLPS,
      pinnedVolume: obs.pinnedVolume ?? study.volumeRef,
      pinnedSegmentation: obs.pinnedSegmentation,
      targetViewportId: "main-axial",
    })
  }, [collabController, study.volumeRef])

  // B4: Centralized transition watcher — whenever Follow mode exits for ANY reason
  // (manual takeover via scroll/drag/draw/pan/WL/zoom, returnToPreviousView, stopFollow,
  // run_stopped, authorization_revoked, authorization_expired, disconnect), immediately
  // revoke Core's active follow_bound grant!
  React.useEffect(() => {
    let prevMode = collabController.getState().mode
    const projectClient = client.projects.open(study.projectId, { workspaceId })
    return collabController.subscribe((next) => {
      if (prevMode === "following" && next.mode !== "following") {
        const reason = next.lastUnbindReason ?? "user_stopped"
        void projectClient.viewSessions
          .revoke(viewSessionId, { reason })
          .catch(() => {})
      }
      prevMode = next.mode
    })
  }, [collabController, client, study.projectId, workspaceId, viewSessionId])

  const handleToggleFollow = React.useCallback(() => {
    const cur = collabController.getState()
    const projectClient = client.projects.open(study.projectId, { workspaceId })
    if (cur.mode === "following") {
      collabController.stopFollow("user_stopped")
      return
    }
    const started = collabController.startFollow({
      authorizedViewportIds: ["main-axial"],
      modelPixelAccessAuthorized: allowModelPixelAccess,
    })
    if (started.ok) {
      const snapshot = collabController.buildCurrentSnapshot("main-axial")
      void projectClient.viewSessions
        .share(viewSessionId, {
          studyId: study.volumeRef.id,
          viewportId: "main-axial",
          authorizedViewportIds: ["main-axial"],
          mode: "follow_bound",
          modelPixelAccessAuthorized: allowModelPixelAccess,
          snapshot,
        })
        .catch(() => {})
    }
  }, [
    collabController,
    client,
    study.projectId,
    study.volumeRef.id,
    workspaceId,
    viewSessionId,
    allowModelPixelAccess,
  ])

  const handleReturnToPreviousView = React.useCallback(() => {
    collabController.returnToPreviousView()
  }, [collabController])

  React.useEffect(() => {
    if (!onCollaborationOverlayChange) return
    onCollaborationOverlayChange({
      canReturnToPreviousView: Boolean(collabState.savedReturnView),
      savedReturnSliceIndex: collabState.savedReturnView?.view.sliceIndex ?? null,
      authorizationBadge: collabState.authorizationBadge,
      onReturnToPreviousView: handleReturnToPreviousView,
    })
  }, [
    onCollaborationOverlayChange,
    collabState.savedReturnView,
    collabState.authorizationBadge,
    handleReturnToPreviousView,
  ])

  React.useEffect(() => {
    return () => {
      onCollaborationOverlayChange?.(null)
    }
  }, [onCollaborationOverlayChange])

  const handleRevokeViewAuthorization = React.useCallback(() => {
    const wasFollowing = collabController.getState().mode === "following"
    collabController.revokeAuthorization()
    setShareFeedback("已撤回当前视图共享授权。")
    // Follow-mode revocation is dispatched automatically by the transition watcher above;
    // when revoking a share_once grant in independent mode, revoke on Core directly here.
    if (!wasFollowing) {
      const projectClient = client.projects.open(study.projectId, { workspaceId })
      void projectClient.viewSessions
        .revoke(viewSessionId, { reason: "authorization_revoked" })
        .catch(() => {})
    }
  }, [collabController, client, study.projectId, workspaceId, viewSessionId])

  const updateCrosshair = React.useCallback(
    (nextVoxelRaw: [number, number, number]) => {
      const clamped = clampVoxel(study.regularGrid, nextVoxelRaw)
      setCrosshairVoxel((prev) => {
        if (prev[0] === clamped[0] && prev[1] === clamped[1] && prev[2] === clamped[2]) {
          return prev
        }
        return clamped
      })
      setViewportRevision((r) => r + 1)
      collabController.handleManualUserInteraction("manual_drag", {
        sliceIndex: getSliceIndexForPlane(clamped, activePlane),
        worldCrosshairLPS: planePixelToWorldLPS(
          study.regularGrid,
          "axial",
          clamped[2],
          clamped[0],
          clamped[1],
        ),
      })
      if (clamped[2] !== sliceIndex) {
        onSliceChange(study.projectId, study.volumeRef.id, clamped[2])
      }
    },
    [
      study.regularGrid,
      study.projectId,
      study.volumeRef.id,
      sliceIndex,
      onSliceChange,
      collabController,
      activePlane,
    ],
  )

  const stepPlaneSlice = React.useCallback(
    (plane: MprPlane, delta: number) => {
      const prev = crosshairVoxelRef.current
      const cur = getSliceIndexForPlane(prev, plane)
      const next = withSliceIndexForPlane(study.regularGrid, prev, plane, cur + delta)
      crosshairVoxelRef.current = next
      setCrosshairVoxel(next)
      setViewportRevision((r) => r + 1)
      collabController.handleManualUserInteraction("manual_scroll", {
        plane,
        sliceIndex: getSliceIndexForPlane(next, plane),
        worldCrosshairLPS: planePixelToWorldLPS(
          study.regularGrid,
          "axial",
          next[2],
          next[0],
          next[1],
        ),
      })
      if (next[2] !== prev[2]) {
        onSliceChange(study.projectId, study.volumeRef.id, next[2])
      }
    },
    [study.regularGrid, study.projectId, study.volumeRef.id, onSliceChange, collabController],
  )

  const selectTool = React.useCallback((nextTool: StudioToolId) => {
    setActiveTool(nextTool)
    if (!isContourTool(nextTool)) {
      setActiveContourPoints([])
    }
    if (!isDistanceTool(nextTool)) {
      setActiveDistanceStart(null)
    }
    if (isEditingTool(nextTool)) {
      setViewMode("refine")
      setHangingLayout("refine")
      setLiveAnnouncement("已自动切换至单层与连续切片带精修模式")
    }
  }, [])

  const handlePickDistancePoint = React.useCallback(
    (picked: PickedPlanePointLPS) => {
      if (!isReadOnly && geometryState.inFlightFamilies.includes("distance")) {
        setLiveAnnouncement("上一条测距正在提交 Core，请稍候完成后再选取下一条。")
        return
      }
      if (!activeDistanceStart) {
        setActiveDistanceStart(picked)
        setLiveAnnouncement(
          `已选取测距点 A (${picked.plane} 层 ${picked.sliceIndex + 1}, LPS ${picked.pointLPS.map((v) => v.toFixed(2)).join(", ")} mm)，请点击点 B 完成或按 Esc 取消。`,
        )
        return
      }

      const startPoint = activeDistanceStart
      setActiveDistanceStart(null)
      const previewMm = computeDistance3DLPSMm(startPoint.pointLPS, picked.pointLPS)
      const isOblique3D =
        startPoint.plane !== picked.plane ||
        startPoint.sliceIndex !== picked.sliceIndex

      if (isReadOnly) {
        const localRec: EphemeralLocalDistanceRecord = {
          id: `ro-dist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          pointALps: startPoint.pointLPS,
          pointBLps: picked.pointLPS,
          distanceMm: previewMm,
        }
        setEphemeralLocalDistances((prev) => [localRec, ...prev.slice(0, 19)])
        geometryController.setPreviewOverlay({
          kind: "distance",
          badgeKind: "preview",
          label: `只读本地预览 · ${previewMm.toFixed(2)} mm`,
          distance: {
            pointALps: startPoint.pointLPS,
            pointBLps: picked.pointLPS,
            labelA: "Point A",
            labelB: "Point B",
            distanceMm: previewMm,
            isFormal: false,
            isOblique3D,
          },
        })
        setLiveAnnouncement(
          `只读模式本地测距预览 ${previewMm.toFixed(2)} mm（未写入 Core）。`,
        )
        return
      }

      geometryController.setPreviewOverlay({
        kind: "distance",
        badgeKind: "preview",
        label: `提交中预览 · ${previewMm.toFixed(2)} mm`,
        distance: {
          pointALps: startPoint.pointLPS,
          pointBLps: picked.pointLPS,
          labelA: "Point A",
          labelB: "Point B",
          distanceMm: previewMm,
          isFormal: false,
          isOblique3D,
        },
      })

      void geometryController
        .commitInteractivePointDistance({
          pointALps: startPoint.pointLPS,
          pointBLps: picked.pointLPS,
          planeA: startPoint.plane,
          sliceA: startPoint.sliceIndex,
          planeB: picked.plane,
          sliceB: picked.sliceIndex,
        })
        .then((committed) => {
          if (!mountedRef.current) return
          if (committed) {
            void spatialController.refreshLandmarks()
            setLiveAnnouncement(
              `已提交 Core 正式 3D 测距 ${committed.output.distanceMm.toFixed(2)} mm (${committed.measurementRef.id}@${committed.measurementRef.revision})。`,
            )
          }
        })
    },
    [
      activeDistanceStart,
      isReadOnly,
      geometryState.inFlightFamilies,
      geometryController,
      spatialController,
    ],
  )

  const applyHangingLayout = React.useCallback(
    (layout: StudyHangingLayout) => {
      setHangingLayout(layout)
      setActiveContourPoints([])
      if (layout === "refine") {
        setViewMode("refine")
        setLiveAnnouncement("已切换至单层与连续切片带精修模式")
        return
      }
      setViewMode("mpr")
      if (isEditingTool(activeTool)) {
        setActiveTool("crosshair")
      }
      if (layout === "1+2") {
        setShow3DPanel(false)
        setLiveAnnouncement("已切换至 1+2 轴位主控三平面布局")
      } else if (layout === "3d-full") {
        setShow3DPanel(true)
        setLiveAnnouncement("已切换至全屏 3D 表面总览")
      } else if (layout === "focus") {
        setShow3DPanel(true)
        setLiveAnnouncement("已切换至 2×2 病灶放大精查模式")
      } else {
        setShow3DPanel(true)
        setLiveAnnouncement("已切换至 2×2 三平面与 3D 联合挂片布局")
      }
    },
    [activeTool],
  )

  const selectMode = React.useCallback((nextMode: StudioViewMode) => {
    setViewMode(nextMode)
    setHangingLayout(nextMode === "refine" ? "refine" : show3DPanel ? "2x2" : "1+2")
    setActiveContourPoints([])
    if (nextMode === "mpr" && isEditingTool(activeTool)) {
      setActiveTool("crosshair")
    }
    setLiveAnnouncement(
      nextMode === "mpr"
        ? "已切换至三平面正交 MPR 阅片模式"
        : "已切换至单层与连续切片带精修模式",
    )
  }, [activeTool, show3DPanel])

  const handleCommitStroke = React.useCallback(
    (payload: StrokeCommitPayload) => {
      if (isReadOnly) {
        setDraftError({
          code: "PERMISSION_DENIED",
          message: "当前处于只读模式，禁止执行分割笔划写入。",
          retryable: false,
        })
        onWriteRejected?.({
          code: "PERMISSION_DENIED",
          message: "Read-only session cannot apply segmentation strokes.",
        })
        return
      }
      if (!activeSeg || !selectedSegmentId) return
      if (isDraftHeadMismatchActive && resumedDraftHeadMismatch) {
        setDraftError({
          code: "REVISION_CONFLICT",
          message: `草稿头已从 @${resumedDraftHeadMismatch.savedHeadRevision} 更新至 @${resumedDraftHeadMismatch.liveHeadRevision}，请先切换至最新修订或新建草稿后再编辑。`,
          retryable: false,
        })
        return
      }
      void draftController.enqueueStroke({
        baseSegmentation: effectiveSegRef ?? activeSeg.ref,
        segmentId: selectedSegmentId,
        operation: payload.operation,
        plane: payload.plane,
        sliceIndex: payload.sliceIndex,
        pointsLPS: payload.pointsLPS,
        pointsPixel: payload.pointsPixel,
        observation: payload.observation,
        radiusMm: payload.radiusMm,
        previewWidth: payload.previewWidth,
        previewHeight: payload.previewHeight,
        previewMask: payload.previewMask,
      })
    },
    [
      isReadOnly,
      onWriteRejected,
      activeSeg,
      selectedSegmentId,
      isDraftHeadMismatchActive,
      resumedDraftHeadMismatch,
      effectiveSegRef,
      draftController,
    ],
  )

  const handleCommitContour = React.useCallback(
    (payload: ContourCommitPayload) => {
      if (isReadOnly) {
        setDraftError({
          code: "PERMISSION_DENIED",
          message: "当前处于只读模式，禁止执行矢量轮廓写入。",
          retryable: false,
        })
        onWriteRejected?.({
          code: "PERMISSION_DENIED",
          message: "Read-only session cannot apply segmentation contours.",
        })
        return
      }
      if (!activeSeg || !selectedSegmentId) return
      if (isDraftHeadMismatchActive && resumedDraftHeadMismatch) {
        setDraftError({
          code: "REVISION_CONFLICT",
          message: `草稿头已从 @${resumedDraftHeadMismatch.savedHeadRevision} 更新至 @${resumedDraftHeadMismatch.liveHeadRevision}，请先切换至最新修订或新建草稿后再编辑。`,
          retryable: false,
        })
        return
      }
      setActiveContourPoints([])
      const hiddenSegmentIds = segmentLayers
        .filter((l) => !l.visible)
        .map((l) => l.segmentId)
      void draftController.applyContour({
        baseSegmentation: effectiveSegRef ?? activeSeg.ref,
        segmentId: selectedSegmentId,
        action: payload.action,
        plane: payload.plane,
        sliceIndex: payload.sliceIndex,
        polygonPixel: payload.polygonPixel,
        polygonLPS: payload.polygonLPS,
        normalLPS: payload.normalLPS,
        hiddenSegmentIds,
      })
    },
    [
      isReadOnly,
      onWriteRejected,
      activeSeg,
      selectedSegmentId,
      isDraftHeadMismatchActive,
      resumedDraftHeadMismatch,
      effectiveSegRef,
      segmentLayers,
      draftController,
    ],
  )

  const commitActiveContourPoints = React.useCallback(() => {
    if (!isContourTool(activeTool) || activeContourPoints.length < 3) return
    const desc = describePlaneGeometry(study.regularGrid, activePlane)
    const curSlice = getSliceIndexForPlane(crosshairVoxel, activePlane)
    const polygonLPS = activeContourPoints.map((pt) =>
      planePixelToWorldLPS(study.regularGrid, activePlane, curSlice, pt[0], pt[1]),
    )
    const action =
      activeTool === "scissors-cut"
        ? "scissors-cut-inside"
        : activeTool === "scissors-keep"
          ? "scissors-keep-inside"
          : "fill"
    handleCommitContour({
      plane: activePlane,
      sliceIndex: curSlice,
      action,
      polygonPixel: activeContourPoints,
      polygonLPS,
      normalLPS: desc.normalLPS,
    })
  }, [activeTool, activeContourPoints, study.regularGrid, activePlane, crosshairVoxel, handleCommitContour])

  const handleCreateDraft = async (overrideBaseRef?: ArtifactRef | null) => {
    if (isReadOnly) {
      setDraftError({
        code: "PERMISSION_DENIED",
        message: "当前处于只读模式，禁止创建独立草稿。",
        retryable: false,
      })
      onWriteRejected?.({
        code: "PERMISSION_DENIED",
        message: "Read-only session cannot create a segmentation draft.",
      })
      return
    }
    const baseRef = overrideBaseRef ?? activeSeg?.ref ?? null
    if (!baseRef) return
    const ownerProjectId = study.projectId
    const ownerVolumeId = study.volumeRef.id
    setIsCreatingDraft(true)
    setDraftError(null)
    try {
      const created = await onCreateDraft(
        study,
        baseRef.id,
        baseRef.revision,
      )
      if (!mountedRef.current) return
      setResumedPinnedSegRef(null)
      setSwitchedLatestSegRef(null)
      setDraftHeadMismatchResolved(true)
      draftController.bindDraft(created)
      onSelectDraft(ownerProjectId, ownerVolumeId, created.draftId)
    } catch (err) {
      if (!mountedRef.current) return
      const diag = toStudioDiagnosticError(err, "创建独立草稿失败。")
      setDraftError(diag)
      if (diag.code === "PERMISSION_DENIED" || diag.code === "UNAUTHORIZED") {
        onWriteRejected?.({ code: diag.code, message: diag.message })
      }
    } finally {
      if (mountedRef.current) {
        setIsCreatingDraft(false)
      }
    }
  }

  const activePlaneRef = React.useRef<MprPlane>(activePlane)
  activePlaneRef.current = activePlane
  const windowWidthRef = React.useRef<number>(windowWidth)
  windowWidthRef.current = windowWidth
  const windowLevelRef = React.useRef<number>(windowLevel)
  windowLevelRef.current = windowLevel
  const zoomRef = React.useRef<number>(zoom)
  zoomRef.current = zoom
  const panRef = React.useRef<[number, number]>(pan)
  panRef.current = pan

  const handleViewportZoomChange = React.useCallback(
    (nextZoom: number) => {
      zoomRef.current = nextZoom
      setZoom(nextZoom)
      setViewportRevision((r) => r + 1)
      collabController.handleManualUserInteraction("manual_zoom", { zoom: nextZoom })
    },
    [collabController],
  )

  const handleViewportPanChange = React.useCallback(
    (nextPan: [number, number]) => {
      panRef.current = nextPan
      setPan(nextPan)
      setViewportRevision((r) => r + 1)
      collabController.handleManualUserInteraction("manual_pan", {
        panPx: [nextPan[0], nextPan[1]],
      })
    },
    [collabController],
  )

  const handleViewportWindowLevelChange = React.useCallback(
    (w: number, l: number) => {
      windowWidthRef.current = w
      windowLevelRef.current = l
      setWindowWidth(w)
      setWindowLevel(l)
      setViewportRevision((r) => r + 1)
      collabController.handleManualUserInteraction("manual_wl", {
        windowWidth: w,
        windowLevel: l,
      })
    },
    [collabController],
  )

  // Global Study keyboard shortcuts (safe under rapid repeated presses!)
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isEditableKeyboardTarget(event.target)) return
      if (document.querySelector('[role="dialog"]')) return

      const key = event.key
      const lower = key.toLowerCase()

      if ((event.ctrlKey || event.metaKey) && lower === "z") {
        event.preventDefault()
        if (event.shiftKey) {
          void draftController.redo()
        } else {
          void draftController.undo()
        }
        return
      }
      if ((event.ctrlKey || event.metaKey) && lower === "y") {
        event.preventDefault()
        void draftController.redo()
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return

      if (lower === "m") {
        event.preventDefault()
        selectMode(viewMode === "mpr" ? "refine" : "mpr")
      } else if (lower === "v") {
        event.preventDefault()
        selectTool("crosshair")
      } else if (lower === "h") {
        event.preventDefault()
        selectTool("pan")
      } else if (lower === "z") {
        event.preventDefault()
        selectTool("zoom")
      } else if (lower === "w") {
        event.preventDefault()
        selectTool("window-level")
      } else if (lower === "r") {
        event.preventDefault()
        selectTool("measure-distance")
      } else if (lower === "b" && activeSeg) {
        event.preventDefault()
        selectTool("brush")
      } else if (lower === "e" && activeSeg) {
        event.preventDefault()
        selectTool("erase")
      } else if (lower === "c" && activeSeg) {
        event.preventDefault()
        selectTool("contour-fill")
      } else if (lower === "k" && activeSeg) {
        event.preventDefault()
        selectTool("scissors-keep")
      } else if (lower === "x" && activeSeg) {
        event.preventDefault()
        selectTool("scissors-cut")
      } else if (key === "[") {
        event.preventDefault()
        setBrushRadiusMm((r) => Math.max(1, Math.round((r - 1) * 10) / 10))
      } else if (key === "]") {
        event.preventDefault()
        setBrushRadiusMm((r) => Math.min(50, Math.round((r + 1) * 10) / 10))
      } else if (key === "+" || key === "=") {
        event.preventDefault()
        const nextZ = Math.min(8, Math.round(zoomRef.current * 1.25 * 100) / 100)
        handleViewportZoomChange(nextZ)
      } else if (key === "-") {
        event.preventDefault()
        const nextZ = Math.max(0.25, Math.round(zoomRef.current * 0.8 * 100) / 100)
        handleViewportZoomChange(nextZ)
      } else if (key === "0") {
        event.preventDefault()
        handleViewportZoomChange(1)
        handleViewportPanChange([0, 0])
      } else if (key === "ArrowUp" || key === "PageUp") {
        event.preventDefault()
        stepPlaneSlice(activePlane, 1)
      } else if (key === "ArrowDown" || key === "PageDown") {
        event.preventDefault()
        stepPlaneSlice(activePlane, -1)
      } else if (key === "Enter" && isContourTool(activeTool) && activeContourPoints.length >= 3) {
        event.preventDefault()
        commitActiveContourPoints()
      } else if (key === "Escape" && activeDistanceStart !== null) {
        event.preventDefault()
        setActiveDistanceStart(null)
        setLiveAnnouncement("已取消当前测距起点拾取")
      } else if (key === "Escape" && activeContourPoints.length > 0) {
        event.preventDefault()
        setActiveContourPoints([])
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [
    draftController,
    selectMode,
    viewMode,
    selectTool,
    activeSeg,
    stepPlaneSlice,
    activePlane,
    activeTool,
    activeDistanceStart,
    activeContourPoints.length,
    commitActiveContourPoints,
    handleViewportZoomChange,
    handleViewportPanChange,
  ])

  // MS-46 AC1/AC2: Hold-Space baseline peek, changed-slice stepping & side-by-side keyboard toggle
  // Strictly NEVER hijacks Space when focus is inside <input>, <textarea>, <select>, or [contenteditable]!
  const hasActiveReviewDiff = commentReviewState.activeReviewDiff !== null
  React.useEffect(() => {
    if (!hasActiveReviewDiff) return

    const handleReviewKeyDown = (event: KeyboardEvent) => {
      if (isEditableKeyboardTarget(event.target)) return
      if (document.querySelector('[role="dialog"]')) return

      const isSpace = event.code === "Space" || event.key === " "
      if (isSpace && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (isSpaceConsumingInteractiveTarget(event.target)) return
        const curDiff = commentReviewController.getState().activeReviewDiff
        if (!curDiff || curDiff.viewLayout !== "overlay") return
        event.preventDefault()
        if (!event.repeat) {
          commentReviewController.setSpacePeekingBaseline(true)
        }
        return
      }

      if (event.altKey && !event.ctrlKey && !event.metaKey) {
        if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          event.preventDefault()
          const targetSlice = commentReviewController.stepChangedSlice(-1)
          if (targetSlice !== null) {
            const nextVoxel = withSliceIndexForPlane(
              study.regularGrid,
              crosshairVoxelRef.current,
              "axial",
              targetSlice,
            )
            setActivePlane("axial")
            setCrosshairVoxel(nextVoxel)
            onSliceChange(study.projectId, study.volumeRef.id, nextVoxel[2])
          }
          return
        }
        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          event.preventDefault()
          const targetSlice = commentReviewController.stepChangedSlice(1)
          if (targetSlice !== null) {
            const nextVoxel = withSliceIndexForPlane(
              study.regularGrid,
              crosshairVoxelRef.current,
              "axial",
              targetSlice,
            )
            setActivePlane("axial")
            setCrosshairVoxel(nextVoxel)
            onSliceChange(study.projectId, study.volumeRef.id, nextVoxel[2])
          }
          return
        }
      }

      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault()
        const cur = commentReviewController.getState().activeReviewDiff
        if (cur) {
          const nextLayout = cur.viewLayout === "overlay" ? "side-by-side" : "overlay"
          commentReviewController.setDiffViewLayout(nextLayout)
          setLiveAnnouncement(
            nextLayout === "side-by-side"
              ? "已切换至同步并排比较视图（左基线 / 右候选）"
              : "已切换至单层差异叠加视图",
          )
        }
      }
    }

    const handleReviewKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space" || event.key === " ") {
        commentReviewController.setSpacePeekingBaseline(false)
      }
    }

    const handleWindowBlur = () => {
      commentReviewController.setSpacePeekingBaseline(false)
    }

    window.addEventListener("keydown", handleReviewKeyDown)
    window.addEventListener("keyup", handleReviewKeyUp)
    window.addEventListener("blur", handleWindowBlur)
    return () => {
      window.removeEventListener("keydown", handleReviewKeyDown)
      window.removeEventListener("keyup", handleReviewKeyUp)
      window.removeEventListener("blur", handleWindowBlur)
      commentReviewController.setSpacePeekingBaseline(false)
    }
  }, [
    hasActiveReviewDiff,
    commentReviewController,
    study.regularGrid,
    study.projectId,
    study.volumeRef.id,
    onSliceChange,
  ])

  // B5: Hold-Space quick-peek toggle for multi-model comparison overlays (never hijacks inputs/buttons/dialogs)
  const hasPinnedComparisons = pinnedComparisonSegs.length > 0
  React.useEffect(() => {
    if (!hasPinnedComparisons || hasActiveReviewDiff) {
      setComparisonPeekHidden(false)
      return
    }
    const handleCompSpaceDown = (event: KeyboardEvent) => {
      if (isEditableKeyboardTarget(event.target)) return
      if (document.querySelector('[role="dialog"]')) return
      const isSpace = event.code === "Space" || event.key === " "
      if (!isSpace || event.ctrlKey || event.metaKey || event.altKey) return
      if (isSpaceConsumingInteractiveTarget(event.target)) return
      event.preventDefault()
      if (!event.repeat) {
        setComparisonPeekHidden(true)
      }
    }
    const handleCompSpaceUp = (event: KeyboardEvent) => {
      if (event.code === "Space" || event.key === " ") {
        setComparisonPeekHidden(false)
      }
    }
    const handleBlur = () => {
      setComparisonPeekHidden(false)
    }
    window.addEventListener("keydown", handleCompSpaceDown)
    window.addEventListener("keyup", handleCompSpaceUp)
    window.addEventListener("blur", handleBlur)
    return () => {
      window.removeEventListener("keydown", handleCompSpaceDown)
      window.removeEventListener("keyup", handleCompSpaceUp)
      window.removeEventListener("blur", handleBlur)
      setComparisonPeekHidden(false)
    }
  }, [hasPinnedComparisons, hasActiveReviewDiff])

  const activePlaneDesc = React.useMemo(
    () => describePlaneGeometry(study.regularGrid, activePlane),
    [study.regularGrid, activePlane],
  )
  const activePlaneSlice = getSliceIndexForPlane(crosshairVoxel, activePlane)
  const crosshairWorldLPS = React.useMemo(
    () =>
      planePixelToWorldLPS(
        study.regularGrid,
        "axial",
        crosshairVoxel[2],
        crosshairVoxel[0],
        crosshairVoxel[1],
      ),
    [study.regularGrid, crosshairVoxel],
  )
  const crosshairHu = volumeStore.sampleHuAtVoxel(
    crosshairVoxel[0],
    crosshairVoxel[1],
    crosshairVoxel[2],
  )

  const canEdit = Boolean(activeSeg && selectedSegmentId && !isReadOnly)

  React.useEffect(() => {
    if (spatialState.lastNotice?.code === "WORKER_UNAVAILABLE") {
      onWorkerUnavailable?.(spatialState.lastNotice.message)
    }
  }, [spatialState.lastNotice, onWorkerUnavailable])

  React.useEffect(() => {
    if (draftState.lastError?.kind === "permission-denied") {
      onWriteRejected?.({
        code: draftState.lastError.code,
        message: draftState.lastError.message,
      })
    }
  }, [draftState.lastError, onWriteRejected])

  const selectedSegmentMeta = React.useMemo(
    () => activeSeg?.segments.find((s) => s.segmentId === selectedSegmentId) ?? null,
    [activeSeg, selectedSegmentId],
  )

  const activeMeasurementKey = selectedSegmentId
    ? spatialState.activeMeasurementKeyBySegment[selectedSegmentId] ?? null
    : null
  const displayedMeasurement = React.useMemo(() => {
    const inspected = spatialState.inspectedMeasurementKey
      ? spatialState.measurements.find((m) => m.key === spatialState.inspectedMeasurementKey)
      : undefined
    if (inspected) return inspected
    if (activeMeasurementKey) {
      return spatialState.measurements.find((m) => m.key === activeMeasurementKey) ?? null
    }
    return null
  }, [spatialState.inspectedMeasurementKey, spatialState.measurements, activeMeasurementKey])

  const activeMeshKey = selectedSegmentId
    ? spatialState.activeMeshKeyBySegment[selectedSegmentId] ?? null
    : null
  const displayedMesh = React.useMemo(() => {
    const inspected = spatialState.inspectedMeshKey
      ? spatialState.meshes.find((m) => m.key === spatialState.inspectedMeshKey)
      : undefined
    if (inspected) return inspected
    if (activeMeshKey) {
      return spatialState.meshes.find((m) => m.key === activeMeshKey) ?? null
    }
    return spatialState.meshes[0] ?? null
  }, [spatialState.inspectedMeshKey, spatialState.meshes, activeMeshKey])

  const activeDelta = selectedSegmentId
    ? spatialState.deltaBySegment[selectedSegmentId] ?? null
    : null

  const isReconstructingAny = spatialState.activeJobs.some(
    (j) => j.operationId === "spatial.reconstruct",
  )

  const handleComputeVolume = React.useCallback(() => {
    if (!effectiveSegRef || !selectedSegmentId || !selectedSegmentMeta) return
    void spatialController.computeSegmentVolume({
      segmentationRef: effectiveSegRef,
      segmentId: selectedSegmentId,
      segmentLabel: selectedSegmentMeta.label,
    })
  }, [effectiveSegRef, selectedSegmentId, selectedSegmentMeta, spatialController])

  const handleReconstructFormal = React.useCallback(() => {
    if (!effectiveSegRef || !selectedSegmentId || !selectedSegmentMeta) return
    setShow3DPanel(true)
    void spatialController.reconstructFormalSurface({
      segmentationRef: effectiveSegRef,
      segmentId: selectedSegmentId,
      segmentLabel: selectedSegmentMeta.label,
      smoothingIterations,
    })
  }, [
    effectiveSegRef,
    selectedSegmentId,
    selectedSegmentMeta,
    spatialController,
    smoothingIterations,
  ])

  const handleSaveScene = React.useCallback(async () => {
    const fallbackName = `场景 ${spatialState.scenes.length + 1} · ${viewMode === "mpr" ? "MPR" : "精修"}`
    const name = sceneNameInput.trim() || fallbackName
    const meshRefs = displayedMesh ? [displayedMesh.meshRef] : []
    const measurementRefs = displayedMeasurement
      ? [displayedMeasurement.measurementRef]
      : []
    const saved = await spatialController.saveScene({
      name,
      segmentationRef: displayedSegRef,
      meshRefs,
      measurementRefs,
      draftId: draftState.draftId,
      viewport: {
        layout: viewMode,
        show3DPanel,
        activePlane,
        crosshairVoxel: [crosshairVoxel[0], crosshairVoxel[1], crosshairVoxel[2]],
        zoom,
        pan: [pan[0], pan[1]],
        windowWidth,
        windowLevel,
        showOverlay,
        selectedSegmentId,
        camera3D: { ...camera3D },
        segmentAppearance: serializeSegmentAppearance(segmentLayers),
        ...(effectiveReconstructionOrder
          ? { reconstructionOrder: [...effectiveReconstructionOrder] }
          : {}),
      },
    })
    if (saved) {
      setSceneNameInput("")
      setLiveAnnouncement(`已独立保存场景 ${saved.name}`)
    }
  }, [
    spatialState.scenes.length,
    viewMode,
    sceneNameInput,
    displayedMesh,
    displayedMeasurement,
    spatialController,
    displayedSegRef,
    draftState.draftId,
    show3DPanel,
    activePlane,
    crosshairVoxel,
    zoom,
    pan,
    windowWidth,
    windowLevel,
    showOverlay,
    selectedSegmentId,
    camera3D,
    segmentLayers,
    effectiveReconstructionOrder,
  ])

  const handleSaveLandmark = React.useCallback(async () => {
    const label =
      landmarkLabelInput.trim() ||
      `LPS 标志点 #${spatialState.landmarks.length + 1}`
    const saved = await spatialController.savePointLandmark({
      label,
      pointLPS: [crosshairWorldLPS[0], crosshairWorldLPS[1], crosshairWorldLPS[2]],
      referenceArtifact: effectiveSegRef ?? study.volumeRef,
      segmentId: selectedSegmentId,
    })
    if (saved) {
      setLandmarkLabelInput("")
      setLiveAnnouncement(`已保存物理标志点 ${saved.label}`)
    }
  }, [
    landmarkLabelInput,
    spatialState.landmarks.length,
    spatialController,
    crosshairWorldLPS,
    effectiveSegRef,
    study.volumeRef,
    selectedSegmentId,
  ])

  const handleReopenScene = React.useCallback(
    async (
      sceneRef: ArtifactRef,
      options?: { readonly respectManualEdits?: boolean },
    ) => {
      const inspected = await spatialController.reopenScene(sceneRef)
      if (!inspected) return
      const respectManualEdits = options?.respectManualEdits === true
      if (!respectManualEdits) {
        userEditedCamera3DRef.current = false
        userEditedSegmentIdsRef.current.clear()
      }
      const vp = inspected.viewport
      setViewMode(vp.layout)
      setShow3DPanel(vp.show3DPanel)
      setActivePlane(vp.activePlane)
      updateCrosshair([vp.crosshairVoxel[0], vp.crosshairVoxel[1], vp.crosshairVoxel[2]])
      setZoom(vp.zoom)
      setPan([vp.pan[0], vp.pan[1]])
      setWindowWidth(vp.windowWidth)
      setWindowLevel(vp.windowLevel)
      setShowOverlay(vp.showOverlay)
      if (vp.selectedSegmentId) {
        setSelectedSegmentPref(vp.selectedSegmentId)
      }
      setSceneReconstructionOrder(vp.reconstructionOrder)
      if (vp.camera3D && (!respectManualEdits || !userEditedCamera3DRef.current)) {
        setCamera3D({
          azimuthRad: vp.camera3D.azimuthRad,
          elevationRad: vp.camera3D.elevationRad,
          zoomFactor: vp.camera3D.zoomFactor,
        })
      }
      if (vp.segmentAppearance.length > 0) {
        setLayerPrefs((prev) => {
          const next = { ...prev }
          for (const item of vp.segmentAppearance) {
            if (
              respectManualEdits &&
              userEditedSegmentIdsRef.current.has(item.segmentId)
            ) {
              continue
            }
            next[item.segmentId] = {
              visible: item.visible,
              opacity: item.opacity,
              ...(item.color !== undefined ? { colorHex: item.color } : {}),
              ...(item.visible3D !== undefined
                ? { visible3D: item.visible3D }
                : {}),
              ...(item.opacity3D !== undefined
                ? { opacity3D: item.opacity3D }
                : {}),
            }
          }
          return next
        })
      }
      if (
        inspected.segmentationRef &&
        effectiveSegRef &&
        (inspected.segmentationRef.id !== effectiveSegRef.id ||
          inspected.segmentationRef.revision !== effectiveSegRef.revision)
      ) {
        setPinnedSceneSegRef({ ...inspected.segmentationRef })
      } else {
        setPinnedSceneSegRef(null)
      }
      setLiveAnnouncement(`已恢复场景 ${inspected.name}`)
    },
    [spatialController, updateCrosshair, effectiveSegRef],
  )

  // Auto-apply initial display scene on first open of an instantiated case project (when no resume record exists yet).
  // C3: Hold off resume snapshot persistence until initialEntrySceneRef finishes applying so default W400/L40
  // never overwrites the case's initial display scene (W150/L30, crosshair) in workspace_resume_records!
  const handleReopenSceneRef = React.useRef(handleReopenScene)
  handleReopenSceneRef.current = handleReopenScene
  const appliedEntrySceneRef = React.useRef<string | null>(null)
  const appliedEntrySceneDoneRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (matchedResumeRecord || !initialEntrySceneRef) {
      setEntryScenePending(false)
      return
    }
    const key = `${initialEntrySceneRef.id}@${initialEntrySceneRef.revision}`
    if (appliedEntrySceneDoneRef.current === key) {
      setEntryScenePending(false)
      return
    }
    if (appliedEntrySceneRef.current === key) {
      // Still in-flight from mount: keep entryScenePending=true until it resolves!
      return
    }
    let cancelled = false
    appliedEntrySceneRef.current = key
    setEntryScenePending(true)
    void handleReopenSceneRef
      .current(initialEntrySceneRef, { respectManualEdits: true })
      .finally(() => {
        if (cancelled) return
        appliedEntrySceneDoneRef.current = key
        if (mountedRef.current) {
          setEntryScenePending(false)
        }
      })
    return () => {
      cancelled = true
      if (
        appliedEntrySceneDoneRef.current !== key &&
        appliedEntrySceneRef.current === key
      ) {
        appliedEntrySceneRef.current = null
      }
    }
  }, [
    initialEntrySceneRef?.id,
    initialEntrySceneRef?.revision,
    matchedResumeRecord,
  ])

  // Report authoritative resume snapshot changes to parent (debounced & skipped in readOnly by App.tsx)
  React.useEffect(() => {
    if (!onResumeSnapshotChange || isReadOnly || entryScenePending) return
    const mergeUniqueRefs = (
      primary: readonly ArtifactRef[],
      secondary: readonly ArtifactRef[],
    ): ArtifactRef[] => {
      const merged: ArtifactRef[] = []
      const seen = new Set<string>()
      for (const ref of [...primary, ...secondary]) {
        const key = `${ref.id}@${ref.revision}`
        if (!seen.has(key)) {
          seen.add(key)
          merged.push(ref)
        }
      }
      return merged
    }
    const mergedMeshRefs = mergeUniqueRefs(
      spatialState.meshes.map((m) => m.meshRef),
      resumedLinkedMeshRefs,
    )
    const mergedMeasRefs = mergeUniqueRefs(
      spatialState.measurements.map((m) => m.measurementRef),
      resumedLinkedMeasurementRefs,
    )

    onResumeSnapshotChange({
      workspaceId,
      projectId: study.projectId,
      volumeRef: study.volumeRef,
      segmentationRef: displayedSegRef,
      draftId: draftState.draftId ?? activeDraft?.draftId ?? null,
      draftHeadRevision:
        draftState.confirmedHead?.revision ?? activeDraft?.head.revision ?? null,
      activeModuleId: activeStudyModuleId ?? inspectorTab,
      viewportState: {
        layout: viewMode,
        show3DPanel,
        activePlane,
        crosshairVoxel: [
          crosshairVoxel[0],
          crosshairVoxel[1],
          crosshairVoxel[2],
        ],
        zoom,
        pan: [pan[0], pan[1]],
        windowWidth,
        windowLevel,
        showOverlay,
        selectedSegmentId,
        camera3D: { ...camera3D },
        segmentAppearance: serializeSegmentAppearance(segmentLayers),
        ...(effectiveReconstructionOrder
          ? { reconstructionOrder: [...effectiveReconstructionOrder] }
          : {}),
      },
      linkedMeshRefs: mergedMeshRefs,
      linkedMeasurementRefs: mergedMeasRefs,
    })
  }, [
    activeDraft?.draftId,
    activeDraft?.head.revision,
    activePlane,
    activeStudyModuleId,
    camera3D,
    crosshairVoxel,
    displayedSegRef,
    draftState.confirmedHead?.revision,
    draftState.draftId,
    effectiveReconstructionOrder,
    entryScenePending,
    inspectorTab,
    isReadOnly,
    onResumeSnapshotChange,
    pan,
    resumedLinkedMeasurementRefs,
    resumedLinkedMeshRefs,
    segmentLayers,
    selectedSegmentId,
    show3DPanel,
    showOverlay,
    spatialState.measurements,
    spatialState.meshes,
    study.projectId,
    study.volumeRef,
    viewMode,
    windowLevel,
    windowWidth,
    workspaceId,
    zoom,
  ])

  const activePresetId =
    studyWindowPresets.find((p) => p.width === windowWidth && p.level === windowLevel)?.id ??
    "custom"

  const captureCurrentViewSnapshot =
    React.useCallback((): SavedReturnViewportSnapshot => {
      const curSlice = getSliceIndexForPlane(crosshairVoxel, activePlane)
      return {
        plane: activePlane,
        sliceIndex: curSlice,
        crosshairVoxel: [crosshairVoxel[0], crosshairVoxel[1], crosshairVoxel[2]],
        windowWidth,
        windowLevel,
        zoom,
        pan: [pan[0], pan[1]],
      }
    }, [activePlane, crosshairVoxel, windowWidth, windowLevel, zoom, pan])

  const restoreSavedViewportSnapshot = React.useCallback(
    (saved: SavedReturnViewportSnapshot | null) => {
      if (!saved) return
      setActivePlane(saved.plane)
      const nextVoxel = clampVoxel(study.regularGrid, saved.crosshairVoxel)
      setCrosshairVoxel(nextVoxel)
      setWindowWidth(saved.windowWidth)
      setWindowLevel(saved.windowLevel)
      setZoom(saved.zoom)
      setPan([saved.pan[0], saved.pan[1]])
      setViewportRevision((r) => r + 1)
      onSliceChange(study.projectId, study.volumeRef.id, nextVoxel[2])
    },
    [study.regularGrid, study.projectId, study.volumeRef.id, onSliceChange],
  )

  const finalizeCommentRoi = React.useCallback(
    (plane: MprPlane, sliceIdx: number) => {
      const roiValidation = validateSliceRoiPolygonPixels(activeCommentRoiPoints)
      if (!roiValidation.ok) {
        commentReviewController.reportClientError(roiValidation.message)
        setLiveAnnouncement(roiValidation.message)
        return
      }
      const desc = describePlaneGeometry(study.regularGrid, plane)
      const obs = computePlaneObservationMapping(
        study.regularGrid,
        plane,
        sliceIdx,
        viewportRevision,
        displayedSegRef,
      )
      const polygonLPS = activeCommentRoiPoints.map((pt) =>
        planePixelToWorldLPS(study.regularGrid, plane, sliceIdx, pt[0], pt[1]),
      )
      const derivedRoiBoundsLPS = computePhysicalBoundsFromPolygonLPS(polygonLPS)
      if (!derivedRoiBoundsLPS) {
        commentReviewController.reportClientError(
          "ROI 选区物理边界计算失败，请重新框选非退化区域。",
        )
        return
      }
      setStagedCommentAnchor({
        kind: "sliceROI",
        plane,
        sliceIndex: sliceIdx,
        polygonPixel: [...activeCommentRoiPoints],
        polygonLPS,
        normalLPS: desc.normalLPS,
        planeOriginLPS: obs.originLPS,
        observation: {
          observationId: obs.observationId,
          plane,
          sliceIndex: sliceIdx,
          widthPx: desc.width,
          heightPx: desc.height,
          pixelConvention: "zero-based pixel center",
          originLPS: obs.originLPS,
          stepULPS: obs.stepULPS,
          stepVLPS: obs.stepVLPS,
          frameId: obs.frameId,
          sourceViewportRevision: viewportRevision,
          windowWidth,
          windowLevel,
        },
        derivedRoiBoundsLPS,
      })
      setActiveCommentRoiPoints([])
      setActiveCommentRoiPlane(null)
      setActiveCommentRoiSlice(null)
      setActiveTool("crosshair")
      setLiveAnnouncement(
        `已完成 ${plane} 第 ${sliceIdx + 1} 层 (z=${sliceIdx}) 空间评论 ROI 选区。`,
      )
    },
    [
      activeCommentRoiPoints,
      commentReviewController,
      study.regularGrid,
      viewportRevision,
      displayedSegRef,
      windowWidth,
      windowLevel,
    ],
  )

  const handleQuickStageCrosshairRoi = React.useCallback(() => {
    const plane = activePlane
    const sliceIdx = getSliceIndexForPlane(crosshairVoxel, plane)
    const desc = describePlaneGeometry(study.regularGrid, plane)
    const centerPx = voxelToPlanePixel(study.regularGrid, plane, crosshairVoxel)
    const halfU = Math.max(2, Math.min(4, Math.floor(desc.width / 8)))
    const halfV = Math.max(2, Math.min(4, Math.floor(desc.height / 8)))
    const u0 = Math.max(0, Math.min(desc.width - 3, Math.round(centerPx[0]) - halfU))
    const u1 = Math.max(u0 + 2, Math.min(desc.width - 1, Math.round(centerPx[0]) + halfU))
    const v0 = Math.max(0, Math.min(desc.height - 3, Math.round(centerPx[1]) - halfV))
    const v1 = Math.max(v0 + 2, Math.min(desc.height - 1, Math.round(centerPx[1]) + halfV))
    const polygonPixel: Vec2[] = [
      [u0, v0],
      [u1, v0],
      [u1, v1],
      [u0, v1],
    ]
    const obs = computePlaneObservationMapping(
      study.regularGrid,
      plane,
      sliceIdx,
      viewportRevision,
      displayedSegRef,
    )
    const polygonLPS = polygonPixel.map((pt) =>
      planePixelToWorldLPS(study.regularGrid, plane, sliceIdx, pt[0], pt[1]),
    )
    const derivedRoiBoundsLPS = computePhysicalBoundsFromPolygonLPS(polygonLPS)
    if (!derivedRoiBoundsLPS) return
    setStagedCommentAnchor({
      kind: "sliceROI",
      plane,
      sliceIndex: sliceIdx,
      polygonPixel,
      polygonLPS,
      normalLPS: desc.normalLPS,
      planeOriginLPS: obs.originLPS,
      observation: {
        observationId: obs.observationId,
        plane,
        sliceIndex: sliceIdx,
        widthPx: desc.width,
        heightPx: desc.height,
        pixelConvention: "zero-based pixel center",
        originLPS: obs.originLPS,
        stepULPS: obs.stepULPS,
        stepVLPS: obs.stepVLPS,
        frameId: obs.frameId,
        sourceViewportRevision: viewportRevision,
        windowWidth,
        windowLevel,
      },
      derivedRoiBoundsLPS,
    })
    setActiveCommentRoiPoints([])
    setActiveCommentRoiPlane(null)
    setActiveCommentRoiSlice(null)
    setLiveAnnouncement(
      `已框选 ${plane} 第 ${sliceIdx + 1} 层 (z=${sliceIdx}) 空间评论 ROI。`,
    )
  }, [
    activePlane,
    crosshairVoxel,
    study.regularGrid,
    viewportRevision,
    displayedSegRef,
    windowWidth,
    windowLevel,
  ])

  const handleOpenReviewDiff = React.useCallback(
    async (reviewId: string) => {
      const opened = await commentReviewController.openReviewDiff({
        reviewId,
        currentViewSnapshot: captureCurrentViewSnapshot(),
      })
      if (!opened) return
      const targetVoxel = clampVoxel(study.regularGrid, opened.targetVoxel)
      setActivePlane("axial")
      setCrosshairVoxel(targetVoxel)
      setViewportRevision((r) => r + 1)
      onSliceChange(study.projectId, study.volumeRef.id, targetVoxel[2])

      // Preload baseline & candidate masks for ALL segments in the segmentation set
      const segIds =
        opened.item.allSegments.length > 0
          ? opened.item.allSegments.map((s) => s.segmentId)
          : opened.item.targetSegments.length > 0
            ? opened.item.targetSegments.map((s) => s.segmentId)
            : activeSeg?.segments.map((s) => s.segmentId) ?? []
      for (const segId of segIds) {
        void volumeStore.ensureAxialMaskSlice(
          opened.item.review.comparisonBaseline,
          segId,
          targetVoxel[2],
        )
        void volumeStore.ensureAxialMaskSlice(
          opened.item.review.candidate,
          segId,
          targetVoxel[2],
        )
        void volumeStore.ensureFullSegmentMask(
          opened.item.review.comparisonBaseline,
          segId,
        )
        void volumeStore.ensureFullSegmentMask(opened.item.review.candidate, segId)
      }
      setLiveAnnouncement(
        `已定位审核 ${reviewId} 首个变化层 z=${opened.firstChangedSlice ?? targetVoxel[2]}。`,
      )
      queueMicrotask(() => {
        document
          .querySelector<HTMLElement>('[data-testid="review-diff-banner"]')
          ?.focus({ preventScroll: true })
      })
    },
    [
      commentReviewController,
      captureCurrentViewSnapshot,
      study.regularGrid,
      study.projectId,
      study.volumeRef.id,
      onSliceChange,
      activeSeg,
      volumeStore,
    ],
  )

  // Auto-open review diff when navigated directly from top-level Review Queue
  const openedInitialReviewRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!initialReviewId || openedInitialReviewRef.current === initialReviewId) return
    openedInitialReviewRef.current = initialReviewId
    void handleOpenReviewDiff(initialReviewId)
  }, [initialReviewId, handleOpenReviewDiff])

  const handleRelocateComment = React.useCallback(
    async (commentId: string, requestId?: string): Promise<boolean> => {
      const curSlice = getSliceIndexForPlane(crosshairVoxel, activePlane)
      const obs = computePlaneObservationMapping(
        study.regularGrid,
        activePlane,
        curSlice,
        viewportRevision,
        displayedSegRef,
      )
      const desc = describePlaneGeometry(study.regularGrid, activePlane)
      const relocated = await commentReviewController.relocateComment({
        commentId,
        observation: {
          observationId: obs.observationId,
          plane: activePlane,
          sliceIndex: curSlice,
          widthPx: desc.width,
          heightPx: desc.height,
          pixelConvention: "zero-based pixel center",
          originLPS: obs.originLPS,
          stepULPS: obs.stepULPS,
          stepVLPS: obs.stepVLPS,
          frameId: obs.frameId,
          sourceViewportRevision: viewportRevision,
          windowWidth,
          windowLevel,
        },
        currentViewSnapshot: captureCurrentViewSnapshot(),
      })
      if (!mountedRef.current) return false
      if (!relocated) {
        onCommentFocusError?.(
          {
            code: "RESOURCE_NOT_FOUND",
            message: `Spatial comment "${commentId}" could not be located in project "${study.projectId}".`,
          },
          requestId,
        )
        return false
      }
      const targetVoxel = clampVoxel(study.regularGrid, relocated.targetVoxel)
      setActivePlane(relocated.targetPlane)
      setCrosshairVoxel(targetVoxel)
      setViewportRevision((r) => r + 1)
      onSliceChange(study.projectId, study.volumeRef.id, targetVoxel[2])
      setLiveAnnouncement(
        `已定位空间评论 ${commentId} 到 ${relocated.targetPlane} z=${relocated.targetSlice}。`,
      )
      onCommentFocused?.(
        {
          projectId: study.projectId,
          commentId,
          targetPlane: relocated.targetPlane,
          targetSlice: relocated.targetSlice,
          targetVoxel,
        },
        requestId,
      )
      return true
    },
    [
      crosshairVoxel,
      activePlane,
      study.regularGrid,
      study.projectId,
      study.volumeRef.id,
      viewportRevision,
      displayedSegRef,
      windowWidth,
      windowLevel,
      commentReviewController,
      captureCurrentViewSnapshot,
      onSliceChange,
      onCommentFocused,
      onCommentFocusError,
    ],
  )

  const focusedInitialCommentRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!initialCommentId || focusedInitialCommentRef.current === initialCommentId) {
      return
    }
    focusedInitialCommentRef.current = initialCommentId
    void handleRelocateComment(initialCommentId)
  }, [initialCommentId, handleRelocateComment])

  const lastFocusNonceRef = React.useRef<number>(0)
  React.useEffect(() => {
    if (!focusCommentCommand || focusCommentCommand.nonce === lastFocusNonceRef.current) {
      return
    }
    lastFocusNonceRef.current = focusCommentCommand.nonce
    void handleRelocateComment(
      focusCommentCommand.commentId,
      focusCommentCommand.requestId,
    )
  }, [focusCommentCommand, handleRelocateComment])

  const availableCommentSegments = React.useMemo(
    () =>
      activeSeg?.segments.map((s) => ({
        segmentId: s.segmentId,
        label: s.label,
      })) ?? [],
    [activeSeg],
  )

  const handleSelectAnchorTool = React.useCallback(
    (tool: "comment-point" | "comment-roi") => {
      setActiveCommentRoiPoints((prev) => (prev.length === 0 ? prev : []))
      selectTool(tool)
    },
    [selectTool],
  )

  const handleFinalizeActiveCommentRoi = React.useCallback(() => {
    const targetPlane = activeCommentRoiPlane ?? activePlane
    const targetSlice =
      activeCommentRoiSlice ??
      getSliceIndexForPlane(crosshairVoxelRef.current, targetPlane)
    finalizeCommentRoi(targetPlane, targetSlice)
  }, [activeCommentRoiPlane, activePlane, activeCommentRoiSlice, finalizeCommentRoi])

  const handleClearCommentAnchor = React.useCallback(() => {
    setStagedCommentAnchor(null)
    setActiveCommentRoiPoints((prev) => (prev.length === 0 ? prev : []))
  }, [])

  const handleSubmitSpatialComment = React.useCallback(
    async ({
      action,
      message,
      segmentId,
      targetSessionId,
    }: {
      readonly action: import("@medical-spatial/contracts").CommentIntent
      readonly message: string
      readonly segmentId: string | null
      readonly targetSessionId: string | null
    }): Promise<boolean> => {
      if (!stagedCommentAnchor) return false
      const result = await commentReviewController.submitSpatialComment({
        action,
        anchor: stagedCommentAnchor,
        message,
        targetSegmentation: effectiveSegRef,
        segmentId,
        targetSessionId,
      })
      if (!mountedRef.current) return false
      if (result) {
        setStagedCommentAnchor(null)
        setLiveAnnouncement(
          action === "note"
            ? `已保存空间留言 ${result.comment.commentId}（零运行）。`
            : action === "ask"
              ? `已发送只读询问 ${result.comment.commentId}。`
              : `已发送限定 ROI 修改请求 ${result.comment.commentId}。`,
        )
        onCommentCreated?.({
          projectId: study.projectId,
          commentId: result.comment.commentId,
          intent: action,
          targetVolume: study.volumeRef,
          targetSegmentation: effectiveSegRef,
          anchorKind: stagedCommentAnchor.kind,
          createdAt: result.comment.createdAt,
        })
        return true
      }
      return false
    },
    [
      stagedCommentAnchor,
      commentReviewController,
      effectiveSegRef,
      onCommentCreated,
      study.projectId,
      study.volumeRef,
    ],
  )

  const handleRefreshCommentsAndReviews = React.useCallback(() => {
    void commentReviewController.refresh()
  }, [commentReviewController])

  const handleSelectCommentId = React.useCallback(
    (cid: string | null) => {
      commentReviewController.setActiveCommentId(cid)
    },
    [commentReviewController],
  )

  const handleRelocateCommentClick = React.useCallback(
    (cid: string) => {
      void handleRelocateComment(cid)
    },
    [handleRelocateComment],
  )

  const handleReturnFromRelocate = React.useCallback(() => {
    const saved = commentReviewController.clearRelocatedAnchor()
    restoreSavedViewportSnapshot(saved)
  }, [commentReviewController, restoreSavedViewportSnapshot])

  const handleRecoverDelivery = React.useCallback(
    (
      cid: string,
      del: import("@medical-spatial/contracts").CommentDeliveryRecord,
      grant: import("@medical-spatial/contracts").CommentGrantRecord | null,
      origSess: string | null,
    ) => {
      void commentReviewController.recoverOrRetryDelivery({
        commentId: cid,
        delivery: del,
        grant,
        originalSessionId: origSess,
      })
    },
    [commentReviewController],
  )

  const handleReassignDelivery = React.useCallback(
    async (
      delId: string,
      nextSess: string | null,
      expectedSess: string | null,
    ): Promise<boolean> => {
      const res = await commentReviewController.reassignDelivery({
        deliveryId: delId,
        targetSessionId: nextSess,
        expectedTargetSessionId: expectedSess,
        reason: "研究人员在 Studio 改派投递会话",
      })
      return res !== null
    },
    [commentReviewController],
  )

  const handleCancelDelivery = React.useCallback(
    (delId: string) => {
      void commentReviewController.cancelDelivery({ deliveryId: delId })
    },
    [commentReviewController],
  )

  const handleReplyComment = React.useCallback(
    async (
      cid: string,
      msg: string,
      noChange?: boolean,
    ): Promise<boolean> => {
      const reply = await commentReviewController.replyToComment({
        commentId: cid,
        message: msg,
        noChangeNeeded: noChange,
      })
      return reply !== null
    },
    [commentReviewController],
  )

  const handleResolveComment = React.useCallback(
    (cid: string, status: "open" | "resolved") => {
      void commentReviewController.resolveComment({
        commentId: cid,
        status,
      })
    },
    [commentReviewController],
  )

  const handleOpenReviewDiffClick = React.useCallback(
    (reviewId: string) => {
      void handleOpenReviewDiff(reviewId)
    },
    [handleOpenReviewDiff],
  )

  const handleApproveQueueReview = React.useCallback(
    (reviewId: string) => {
      void commentReviewController.approveReview(reviewId)
    },
    [commentReviewController],
  )

  const handleRejectQueueReview = React.useCallback(
    (reviewId: string) => {
      void commentReviewController.rejectReview(
        reviewId,
        "研究人员在审核队列拒绝候选修订",
      )
    },
    [commentReviewController],
  )

  const handleRecompareQueueReview = React.useCallback(
    (reviewId: string) => {
      void commentReviewController.recompareStaleReview(reviewId)
    },
    [commentReviewController],
  )

  const handleOpenStaleRevisionDiff = React.useCallback(async () => {
    if (!initialStaleResume) return
    staleDiffAbortRef.current?.abort()
    const controller = new AbortController()
    staleDiffAbortRef.current = controller
    const { pinnedRef, latestRef } = initialStaleResume
    setStaleRevisionDiff({
      from: pinnedRef,
      to: latestRef,
      loading: true,
      error: null,
      result: null,
      changedSlices: [],
    })
    try {
      const pc = client.projects.open(study.projectId, { workspaceId })
      const diff = await pc.history.diff({
        from: pinnedRef,
        to: latestRef,
        signal: controller.signal,
      })
      if (controller.signal.aborted || !mountedRef.current) return
      const changedSlices = Array.from(
        new Set(diff.segments.flatMap((s) => s.changedSlices)),
      ).sort((a, b) => a - b)
      setStaleRevisionDiff({
        from: pinnedRef,
        to: latestRef,
        loading: false,
        error: null,
        result: diff,
        changedSlices,
      })
      if (changedSlices.length > 0) {
        const firstSlice = changedSlices[0]!
        const nextVoxel = withSliceIndexForPlane(
          study.regularGrid,
          crosshairVoxelRef.current,
          "axial",
          firstSlice,
        )
        setActivePlane("axial")
        setCrosshairVoxel(nextVoxel)
        onSliceChange(study.projectId, study.volumeRef.id, nextVoxel[2])
      }
      setLiveAnnouncement(
        `已加载修订差异 ${formatArtifactRef(pinnedRef)} → ${formatArtifactRef(latestRef)}`,
      )
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current) return
      setStaleRevisionDiff({
        from: pinnedRef,
        to: latestRef,
        loading: false,
        error: toStudioDiagnosticError(err, "加载修订差异失败。").message,
        result: null,
        changedSlices: [],
      })
    }
  }, [
    client,
    initialStaleResume,
    onSliceChange,
    study.projectId,
    study.regularGrid,
    study.volumeRef.id,
    workspaceId,
  ])

  const handleSwitchToLatestRevision = React.useCallback(() => {
    if (!initialStaleResume) return
    const { latestRef } = initialStaleResume
    staleDiffAbortRef.current?.abort()
    setStaleRevisionDiff(null)
    setResumedPinnedSegRef(null)
    setPinnedSceneSegRef(null)
    setSelectedSegIdPref(latestRef.id)
    setStaleBannerDismissed(true)
    if (
      resumedDraftHeadMismatch &&
      resumedDraftHeadMismatch.liveHead.id === latestRef.id &&
      resumedDraftHeadMismatch.liveHeadRevision === latestRef.revision
    ) {
      setDraftHeadMismatchResolved(true)
    }
    const matchingLiveSeg = study.segmentations.find(
      (s) => s.ref.id === latestRef.id,
    )
    const liveMatchesLatest = Boolean(
      matchingLiveSeg && matchingLiveSeg.ref.revision >= latestRef.revision,
    )
    setSwitchedLatestSegRef(liveMatchesLatest ? null : { ...latestRef })
    setLiveAnnouncement(`已切换至最新修订 ${formatArtifactRef(latestRef)}`)
  }, [initialStaleResume, resumedDraftHeadMismatch, study.segmentations])

  const handleKeepPinnedRevision = React.useCallback(() => {
    setStaleBannerDismissed(true)
    if (initialStaleResume) {
      setLiveAnnouncement(
        `继续查看修订 ${formatArtifactRef(initialStaleResume.pinnedRef)}`,
      )
    }
  }, [initialStaleResume])

  const reviewDiffOverlaySpec = React.useMemo<ReviewDiffOverlaySpec | null>(() => {
    const activeDiff = commentReviewState.activeReviewDiff
    if (activeDiff) {
      const segIds =
        activeDiff.item.allSegments.length > 0
          ? activeDiff.item.allSegments.map((s) => s.segmentId)
          : activeDiff.item.targetSegments.length > 0
            ? activeDiff.item.targetSegments.map((s) => s.segmentId)
            : activeSeg?.segments.map((s) => s.segmentId) ?? []
      return {
        baselineRef: activeDiff.item.review.comparisonBaseline,
        candidateRef: activeDiff.item.review.candidate,
        segmentIds: segIds,
        mode: activeDiff.spacePeekingBaseline ? "baseline" : activeDiff.overlayMode,
      }
    }
    if (staleRevisionDiff) {
      const segIds =
        staleRevisionDiff.result?.segments.map((s) => s.segmentId) ??
        activeSeg?.segments.map((s) => s.segmentId) ??
        []
      return {
        baselineRef: staleRevisionDiff.from,
        candidateRef: staleRevisionDiff.to,
        segmentIds: segIds,
        mode: "diff",
      }
    }
    return null
  }, [commentReviewState.activeReviewDiff, staleRevisionDiff, activeSeg])

  const sideBySideBaselineOverlaySpec = React.useMemo<ReviewDiffOverlaySpec | null>(() => {
    if (!reviewDiffOverlaySpec) return null
    return {
      ...reviewDiffOverlaySpec,
      mode: "baseline",
    }
  }, [reviewDiffOverlaySpec])

  const sideBySideCandidateOverlaySpec = React.useMemo<ReviewDiffOverlaySpec | null>(() => {
    if (!reviewDiffOverlaySpec) return null
    return {
      ...reviewDiffOverlaySpec,
      mode: "candidate",
    }
  }, [reviewDiffOverlaySpec])

  const isReviewSideBySideActive =
    commentReviewState.activeReviewDiff?.viewLayout === "side-by-side" &&
    sideBySideBaselineOverlaySpec !== null &&
    sideBySideCandidateOverlaySpec !== null

  const computing = React.useRef(false)
  React.useLayoutEffect(() => {
    if (!operationRef) return
    operationRef.current = async (action): Promise<Record<string, number> | null> => {
      const preset = studyWindowPresets.find(item => item.id === action)
      if (preset) {
        handleViewportWindowLevelChange(preset.width, preset.level)
        return { width: preset.width, level: preset.level }
      }
      if (action === "axial" || action === "coronal" || action === "sagittal" || action === "mpr") {
        setViewMode(action === "mpr" ? "mpr" : "refine")
        if (action !== "mpr") setActivePlane(action)
        return { applied: 1 }
      }
      if (action !== "volume" && action !== "reconstruct") return null
      if (isReadOnly || !selectedSegmentMeta || !selectedSegmentId || !effectiveSegRef ||
          computing.current || spatialState.activeJobs.length) return null
      const target = { segmentationRef: effectiveSegRef, segmentId: selectedSegmentId, segmentLabel: selectedSegmentMeta.label }
      computing.current = true
      try {
        if (action === "volume") {
          const result = await spatialController.computeSegmentVolume(target)
          return result && mountedRef.current ? { volumeMl: result.volumeMl, voxelCount: result.voxelCount } : null
        }
        setViewMode("mpr")
        setShow3DPanel(true)
        const result = await spatialController.reconstructFormalSurface({ ...target, smoothingIterations })
        return result && mountedRef.current ? { triangles: result.triangleCount, vertices: result.vertexCount } : null
      } finally {
        computing.current = false
      }
    }
    return () => { operationRef.current = null }
  }, [operationRef, handleViewportWindowLevelChange, isReadOnly, selectedSegmentMeta, selectedSegmentId,
      effectiveSegRef, spatialState.activeJobs, spatialController, smoothingIterations])

  const focusSegmentInWorkspace = React.useCallback(
    (segmentId: string, enterFocus = false) => {
      setSelectedSegmentPref(segmentId)
      const matchingMesh = spatialState.meshes.find(
        (m) => m.segmentId === segmentId && m.boundsLPS !== null,
      )
      if (matchingMesh?.boundsLPS) {
        const { minLPS, maxLPS } = matchingMesh.boundsLPS
        const centerLPS: [number, number, number] = [
          (minLPS[0] + maxLPS[0]) * 0.5,
          (minLPS[1] + maxLPS[1]) * 0.5,
          (minLPS[2] + maxLPS[2]) * 0.5,
        ]
        const vox = clampVoxel(
          study.regularGrid,
          worldLPSToVoxel(study.regularGrid, centerLPS),
        )
        updateCrosshair(vox)
      }
      if (enterFocus) {
        applyHangingLayout("focus")
      }
    },
    [spatialState.meshes, study.regularGrid, updateCrosshair, applyHangingLayout],
  )

  // Publish live PlatformViewContext to Studio's independent ClinMesh Agent Sidebar
  React.useEffect(() => {
    if (!onPublishPlatformStudyContext) return
    onPublishPlatformStudyContext({
      projectId: study.projectId,
      volumeId: study.volumeRef.id,
      volumeRevision: study.volumeRef.revision,
      name: study.name,
      volumeRefLabel: formatArtifactRef(study.volumeRef),
      segmentationRefLabel: effectiveSegRef ? formatArtifactRef(effectiveSegRef) : null,
      sliceIndex: crosshairVoxel[2],
      sliceCount: study.sliceCount,
      activePlane,
      activeTool,
      brushRadiusMm,
      zoom,
      windowWidth,
      windowLevel,
      hangingLayout,
      overlayMode: overlayRenderMode,
      showOverlay,
      leftBrowserOpen: false,
      inspectorCollapsed,
      inspectorTab,
      surfaceStyle,
      surfaceShellOpacityPct,
      selectedSegmentId,
      selectedSegmentLabel: selectedSegmentMeta?.label ?? null,
      segments: segmentLayers.map((layer) => ({
        segmentId: layer.segmentId,
        segmentNumber: layer.segmentNumber,
        label: layer.label,
        visible: layer.visible,
        opacity: layer.opacity,
        voxelCount:
          draftState.segmentVoxelCounts[layer.segmentId] ??
          activeSeg?.segments.find((s) => s.segmentId === layer.segmentId)?.voxelCount ??
          0,
        volumeMl:
          draftState.segmentVolumeMl[layer.segmentId] ??
          activeSeg?.segments.find((s) => s.segmentId === layer.segmentId)?.volumeMl ??
          0,
        colorRgb: layer.colorRgb,
      })),
      segmentations: study.segmentations.map((seg) => ({
        id: seg.ref.id,
        revision: seg.ref.revision,
        name: seg.name,
        segmentCount: seg.segments.length,
        updatedAt: seg.updatedAt,
      })),
      loadedMeshCount: spatialState.meshes.length,
      pendingReviewCount: commentReviewState.pendingReviewCount,
      spacingMm: study.spacingMm,
      modelPixelAccessAuthorized: (() => {
        if (allowModelPixelAccess) return true
        const activeGrant = collabState.activeShareGrant
        if (
          !activeGrant ||
          activeGrant.modelPixelAccessAuthorized !== true ||
          activeGrant.revoked ||
          activeGrant.consumed
        ) {
          return false
        }
        if (activeGrant.expiresAt) {
          const expiresMs = Date.parse(activeGrant.expiresAt)
          if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
            return false
          }
        }
        return true
      })(),
    })
  }, [
    onPublishPlatformStudyContext,
    study.projectId,
    study.name,
    study.volumeRef,
    study.sliceCount,
    study.spacingMm,
    study.segmentations,
    effectiveSegRef,
    crosshairVoxel,
    activePlane,
    activeTool,
    brushRadiusMm,
    zoom,
    windowWidth,
    windowLevel,
    hangingLayout,
    overlayRenderMode,
    showOverlay,
    inspectorCollapsed,
    inspectorTab,
    surfaceStyle,
    surfaceShellOpacityPct,
    selectedSegmentId,
    selectedSegmentMeta?.label,
    segmentLayers,
    draftState.segmentVoxelCounts,
    draftState.segmentVolumeMl,
    activeSeg,
    spatialState.meshes.length,
    commentReviewState.pendingReviewCount,
    allowModelPixelAccess,
    collabState.activeShareGrant,
  ])

  const agentObservationSeqRef = React.useRef(0)

  const viewportIdForPlane = (plane: MprPlane): string =>
    plane === "coronal" ? "coronal" : plane === "sagittal" ? "sagittal" : "main-axial"

  const nextAgentObservationSeq = React.useCallback((): number => {
    const cur = collabController.getState()
    const floor = Math.max(
      agentObservationSeqRef.current,
      cur.agentIndependentObservation.sequence,
      cur.lastAppliedFollowSequence,
    )
    agentObservationSeqRef.current = floor + 1
    return agentObservationSeqRef.current
  }, [collabController])

  const renderOffscreenSlicePng = React.useCallback(
    async (params: {
      readonly plane: MprPlane
      readonly sliceIndex: number
      readonly windowWidth: number
      readonly windowLevel: number
      readonly showOverlay?: boolean
    }): Promise<string | null> => {
      if (params.plane === "axial") {
        await volumeStore.ensureAxialSlice(params.sliceIndex).catch(() => {})
      }
      const hu = volumeStore.extractPlaneHu(params.plane, params.sliceIndex)
      if (!hu || typeof document === "undefined") {
        return null
      }
      const desc = describePlaneGeometry(study.regularGrid, params.plane)
      const off = document.createElement("canvas")
      off.width = desc.width
      off.height = desc.height
      const ctx = off.getContext("2d")
      if (!ctx) return null
      try {
        const img = ctx.createImageData(desc.width, desc.height)
        const rgba = img.data
        const low = params.windowLevel - params.windowWidth / 2
        const invW = 255 / Math.max(1e-6, params.windowWidth)
        for (let i = 0; i < hu.length; i += 1) {
          const raw = (hu[i] - low) * invW
          const v = raw <= 0 ? 0 : raw >= 255 ? 255 : raw | 0
          const p = i * 4
          rgba[p] = v
          rgba[p + 1] = v
          rgba[p + 2] = v
          rgba[p + 3] = 255
        }
        const drawOverlay = params.showOverlay ?? showOverlay
        if (drawOverlay && displayedSegRef) {
          for (const layer of segmentLayers) {
            if (!layer.visible || layer.opacity <= 0) continue
            const mask = volumeStore.extractPlaneMask(
              displayedSegRef,
              layer.segmentId,
              params.plane,
              params.sliceIndex,
            )
            if (!mask) continue
            const [r, g, b] = layer.colorRgb
            const alpha = Math.max(0.15, Math.min(0.6, layer.opacity * 0.6))
            const invA = 1 - alpha
            const len = Math.min(mask.length, hu.length)
            for (let i = 0; i < len; i += 1) {
              if (!mask[i]) continue
              const p = i * 4
              rgba[p] = Math.round(rgba[p] * invA + r * alpha)
              rgba[p + 1] = Math.round(rgba[p + 1] * invA + g * alpha)
              rgba[p + 2] = Math.round(rgba[p + 2] * invA + b * alpha)
            }
          }
        }
        ctx.putImageData(img, 0, 0)
        const dataUrl = off.toDataURL("image/png")
        return dataUrl.startsWith("data:image/") ? dataUrl : null
      } catch {
        return null
      } finally {
        off.width = 0
        off.height = 0
      }
    },
    [volumeStore, study.regularGrid, showOverlay, displayedSegRef, segmentLayers],
  )

  const routeAgentViewportNavigation = React.useCallback(
    (params: {
      readonly anchorId: string
      readonly label: string
      readonly mode: "observe" | "navigate"
      readonly plane?: MprPlane
      readonly sliceIndex?: number
      readonly coveredSliceIndices?: readonly number[]
      readonly worldLPS?: [number, number, number]
      readonly windowWidth?: number
      readonly windowLevel?: number
      readonly zoom?: number
      readonly panPx?: readonly [number, number]
    }) => {
      const targetPlane = params.plane ?? activePlaneRef.current
      const desc = describePlaneGeometry(study.regularGrid, targetPlane)
      const currentIdx = getSliceIndexForPlane(crosshairVoxelRef.current, targetPlane)
      const targetIdx =
        typeof params.sliceIndex === "number"
          ? Math.max(0, Math.min(desc.sliceCount - 1, Math.round(params.sliceIndex)))
          : currentIdx
      const targetVoxel = withSliceIndexForPlane(
        study.regularGrid,
        crosshairVoxelRef.current,
        targetPlane,
        targetIdx,
      )
      const targetWorldLPS: [number, number, number] = params.worldLPS ?? [
        ...planePixelToWorldLPS(
          study.regularGrid,
          "axial",
          targetVoxel[2],
          targetVoxel[0],
          targetVoxel[1],
        ),
      ]
      const targetWW = params.windowWidth ?? windowWidthRef.current
      const targetWL = params.windowLevel ?? windowLevelRef.current
      const targetZoom = params.zoom ?? zoomRef.current
      const targetPan: readonly [number, number] = params.panPx ?? [
        panRef.current[0],
        panRef.current[1],
      ]
      const targetViewportId = viewportIdForPlane(targetPlane)
      const seq = nextAgentObservationSeq()

      const obsResult = collabController.receiveAgentObservation({
        observationId: params.anchorId,
        workspaceId,
        projectId: study.projectId,
        studyId: study.volumeRef.id,
        sessionId: viewSessionId,
        viewportId: targetViewportId,
        sequence: seq,
        status: "completed",
        plane: targetPlane,
        sliceIndex: targetIdx,
        coveredSliceIndices: params.coveredSliceIndices ?? [targetIdx],
        label: params.label,
        worldAnchorLPS: targetWorldLPS,
        windowWidth: targetWW,
        windowLevel: targetWL,
        zoom: targetZoom,
        panPx: targetPan,
        volume: study.volumeRef,
        segmentation: displayedSegRef,
      })

      if (params.mode === "observe") {
        return {
          plane: targetPlane,
          sliceIndex: targetIdx,
          sliceCount: desc.sliceCount,
          targetVoxel,
          worldLPS: targetWorldLPS,
          windowWidth: targetWW,
          windowLevel: targetWL,
          appliedToViewport: obsResult.applied,
          deferred: !obsResult.applied && obsResult.reason === "ACTIVE_STROKE_PROTECTED",
          rejectedReason: obsResult.applied ? null : obsResult.reason,
        }
      }

      if (obsResult.applied) {
        return {
          plane: targetPlane,
          sliceIndex: targetIdx,
          sliceCount: desc.sliceCount,
          targetVoxel,
          worldLPS: targetWorldLPS,
          windowWidth: targetWW,
          windowLevel: targetWL,
          appliedToViewport: true,
          deferred: false,
          rejectedReason: null,
        }
      }

      if (obsResult.reason !== "INDEPENDENT_MODE") {
        return {
          plane: targetPlane,
          sliceIndex: targetIdx,
          sliceCount: desc.sliceCount,
          targetVoxel,
          worldLPS: targetWorldLPS,
          windowWidth: targetWW,
          windowLevel: targetWL,
          appliedToViewport: false,
          deferred: obsResult.reason === "ACTIVE_STROKE_PROTECTED",
          rejectedReason: obsResult.reason,
        }
      }

      const collabSnapshot = collabController.getState()
      if (!collabSnapshot.sessionConnected) {
        return {
          plane: targetPlane,
          sliceIndex: targetIdx,
          sliceCount: desc.sliceCount,
          targetVoxel,
          worldLPS: targetWorldLPS,
          windowWidth: targetWW,
          windowLevel: targetWL,
          appliedToViewport: false,
          deferred: false,
          rejectedReason: "SESSION_DISCONNECTED" as const,
        }
      }
      if (collabSnapshot.authorizationBadge === "manual_takeover") {
        return {
          plane: targetPlane,
          sliceIndex: targetIdx,
          sliceCount: desc.sliceCount,
          targetVoxel,
          worldLPS: targetWorldLPS,
          windowWidth: targetWW,
          windowLevel: targetWL,
          appliedToViewport: false,
          deferred: false,
          rejectedReason: "MANUAL_TAKEOVER_ACTIVE" as const,
        }
      }

      const focusRes = collabController.focusObservationAnchor({
        anchorId: params.anchorId,
        observationId: params.anchorId,
        label: params.label,
        plane: targetPlane,
        sliceIndex: targetIdx,
        worldLPS: targetWorldLPS,
        windowWidth: targetWW,
        windowLevel: targetWL,
        zoom: targetZoom,
        panPx: targetPan,
        pinnedVolume: study.volumeRef,
        pinnedSegmentation: displayedSegRef,
        targetViewportId,
      })

      return {
        plane: targetPlane,
        sliceIndex: targetIdx,
        sliceCount: desc.sliceCount,
        targetVoxel,
        worldLPS: targetWorldLPS,
        windowWidth: targetWW,
        windowLevel: targetWL,
        appliedToViewport: focusRes.status === "focused",
        deferred: focusRes.status === "deferred_during_stroke",
        rejectedReason:
          focusRes.status === "focused" || focusRes.status === "deferred_during_stroke"
            ? null
            : focusRes.status,
      }
    },
    [
      collabController,
      displayedSegRef,
      nextAgentObservationSeq,
      study.projectId,
      study.regularGrid,
      study.volumeRef,
      viewSessionId,
      workspaceId,
    ],
  )

  const captureRenderedViewportPng = React.useCallback(
    (override?: {
      readonly plane?: MprPlane
      readonly sliceIndex?: number
      readonly sliceCount?: number
      readonly windowWidth?: number
      readonly windowLevel?: number
    }): string | null => {
      const targetPlane = override?.plane ?? activePlaneRef.current
      const targetSlice =
        override?.sliceIndex ??
        getSliceIndexForPlane(crosshairVoxelRef.current, targetPlane)
      const targetSliceCount =
        override?.sliceCount ??
        describePlaneGeometry(study.regularGrid, targetPlane).sliceCount
      const targetWW = override?.windowWidth ?? windowWidthRef.current
      const targetWL = override?.windowLevel ?? windowLevelRef.current

      if (typeof document !== "undefined") {
        try {
          const selector =
            targetPlane === "axial"
              ? '[data-testid="axial-slice-canvas"]'
              : `[data-testid="mpr-canvas-${targetPlane}"]`
          const srcCanvas =
            document.querySelector<HTMLCanvasElement>(selector) ??
            document.querySelector<HTMLCanvasElement>(
              '[data-testid="axial-slice-canvas"]',
            )
          if (srcCanvas && srcCanvas.width > 16 && srcCanvas.height > 16) {
            const maxDim = 768
            const scale = Math.min(
              1,
              maxDim / Math.max(srcCanvas.width, srcCanvas.height),
            )
            const outW = Math.max(1, Math.round(srcCanvas.width * scale))
            const outH = Math.max(1, Math.round(srcCanvas.height * scale))
            const outCanvas = document.createElement("canvas")
            outCanvas.width = outW
            outCanvas.height = outH
            const ctx = outCanvas.getContext("2d")
            if (ctx) {
              ctx.fillStyle = "#0f1115"
              ctx.fillRect(0, 0, outW, outH)
              ctx.drawImage(srcCanvas, 0, 0, outW, outH)
              const caption = `${targetPlane.toUpperCase()}  Slice ${targetSlice + 1}/${targetSliceCount}  W/L ${Math.round(targetWW)}/${Math.round(targetWL)}`
              ctx.font = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace"
              const textW = ctx.measureText(caption).width
              ctx.fillStyle = "rgba(15, 17, 21, 0.78)"
              ctx.fillRect(8, 8, Math.min(outW - 16, textW + 14), 22)
              ctx.fillStyle = "#f4f4f5"
              ctx.fillText(caption, 15, 23)
              const dataUrl = outCanvas.toDataURL("image/png")
              if (dataUrl.startsWith("data:image/") && dataUrl.length > 120) {
                return dataUrl
              }
            }
          }
        } catch {
          // Fall through to raw render-layer capturer below
        }
      }

      const cap =
        renderLayerCapturersRef.current[targetPlane] ??
        renderLayerCapturersRef.current.axial
      const out = cap?.()
      if (out?.imagePngBase64) {
        return `data:image/png;base64,${out.imagePngBase64}`
      }
      return null
    },
    [study.regularGrid],
  )

  const waitForCanvasRender = React.useCallback(async () => {
    if (typeof window === "undefined") return
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          window.setTimeout(resolve, 45)
        })
      })
    })
  }, [])

  const resolvePresetWL = React.useCallback(
    (
      preset?: "abdomen" | "liver" | "lung" | "bone" | "current",
      customW?: number,
      customL?: number,
    ): { width: number; level: number } => {
      if (typeof customW === "number" && typeof customL === "number") {
        return { width: customW, level: customL }
      }
      if (preset === "abdomen") return { width: 400, level: 40 }
      if (preset === "liver") return { width: 180, level: 55 }
      if (preset === "lung") return { width: 1500, level: -600 }
      if (preset === "bone") return { width: 1800, level: 400 }
      return { width: windowWidthRef.current, level: windowLevelRef.current }
    },
    [],
  )

  const inspectSliceAutonomous = React.useCallback(
    async (params: {
      readonly plane?: MprPlane
      readonly sliceIndex?: number
      readonly windowPreset?: "abdomen" | "liver" | "lung" | "bone" | "current"
      readonly windowWidth?: number
      readonly windowLevel?: number
      readonly showOverlay?: boolean
    }): Promise<InspectedSliceResult | null> => {
      const targetPlane = params.plane ?? activePlaneRef.current
      const desc = describePlaneGeometry(study.regularGrid, targetPlane)
      const currentIdx = getSliceIndexForPlane(crosshairVoxelRef.current, targetPlane)
      const targetIdx =
        typeof params.sliceIndex === "number"
          ? Math.max(0, Math.min(desc.sliceCount - 1, Math.round(params.sliceIndex)))
          : currentIdx
      const wl = resolvePresetWL(
        params.windowPreset,
        params.windowWidth,
        params.windowLevel,
      )

      const routed = routeAgentViewportNavigation({
        anchorId: `agent-vision-${targetPlane}-${targetIdx}-${Date.now()}`,
        label: `vision_inspect_slice ${targetPlane} z=${targetIdx}`,
        mode: "observe",
        plane: targetPlane,
        sliceIndex: targetIdx,
        windowWidth: wl.width,
        windowLevel: wl.level,
      })

      if (routed.appliedToViewport) {
        if (typeof params.showOverlay === "boolean") {
          setShowOverlay(params.showOverlay)
        }
        await waitForCanvasRender()
      }

      const offscreenDataUrl = await renderOffscreenSlicePng({
        plane: routed.plane,
        sliceIndex: routed.sliceIndex,
        windowWidth: wl.width,
        windowLevel: wl.level,
        showOverlay: params.showOverlay,
      })
      const liveCanvasMatchesTarget =
        routed.appliedToViewport ||
        (routed.plane === activePlaneRef.current &&
          routed.sliceIndex ===
            getSliceIndexForPlane(crosshairVoxelRef.current, routed.plane) &&
          Math.round(wl.width) === Math.round(windowWidthRef.current) &&
          Math.round(wl.level) === Math.round(windowLevelRef.current))
      const dataUrl =
        offscreenDataUrl ??
        (liveCanvasMatchesTarget
          ? captureRenderedViewportPng({
              plane: routed.plane,
              sliceIndex: routed.sliceIndex,
              sliceCount: desc.sliceCount,
              windowWidth: wl.width,
              windowLevel: wl.level,
            })
          : null)
      if (!dataUrl) return null

      let targetHu: number | null = null
      const huSlice = volumeStore.extractPlaneHu(routed.plane, routed.sliceIndex)
      if (huSlice) {
        const px = voxelToPlanePixel(
          study.regularGrid,
          routed.plane,
          routed.targetVoxel,
        )
        const u = Math.max(0, Math.min(desc.width - 1, Math.round(px[0])))
        const v = Math.max(0, Math.min(desc.height - 1, Math.round(px[1])))
        const rawHu = huSlice[v * desc.width + u]
        if (typeof rawHu === "number" && Number.isFinite(rawHu)) {
          targetHu = Math.round(rawHu)
        }
      }

      const planeZh =
        routed.plane === "axial"
          ? "轴位"
          : routed.plane === "coronal"
            ? "冠状位"
            : "矢状位"
      const caption = `${planeZh}第 ${routed.sliceIndex + 1}/${desc.sliceCount} 层 · W/L ${Math.round(wl.width)}/${Math.round(wl.level)}`
      return {
        dataUrl,
        plane: routed.plane,
        sliceIndex: routed.sliceIndex,
        sliceCount: desc.sliceCount,
        windowWidth: wl.width,
        windowLevel: wl.level,
        crosshairLPS: routed.worldLPS,
        huAtCrosshair: targetHu,
        caption,
      }
    },
    [
      study.regularGrid,
      resolvePresetWL,
      routeAgentViewportNavigation,
      waitForCanvasRender,
      renderOffscreenSlicePng,
      captureRenderedViewportPng,
      volumeStore,
    ],
  )

  const inspectMultiSliceAutonomous = React.useCallback(
    async (params: {
      readonly plane?: MprPlane
      readonly sliceIndices: readonly number[]
      readonly windowPreset?: "abdomen" | "liver" | "lung" | "bone" | "current"
      readonly windowWidth?: number
      readonly windowLevel?: number
      readonly showOverlay?: boolean
    }): Promise<readonly InspectedSliceResult[]> => {
      const targetPlane = params.plane ?? activePlaneRef.current
      const desc = describePlaneGeometry(study.regularGrid, targetPlane)
      const uniqueClamped = Array.from(
        new Set(
          params.sliceIndices
            .slice(0, 5)
            .map((n) => Math.max(0, Math.min(desc.sliceCount - 1, Math.round(n)))),
        ),
      )
      const results: InspectedSliceResult[] = []
      for (const idx of uniqueClamped) {
        const frame = await inspectSliceAutonomous({
          plane: targetPlane,
          sliceIndex: idx,
          windowPreset: params.windowPreset,
          windowWidth: params.windowWidth,
          windowLevel: params.windowLevel,
          showOverlay: params.showOverlay,
        })
        if (frame) results.push(frame)
      }
      if (uniqueClamped.length >= 2) {
        const midIdx = uniqueClamped[Math.floor(uniqueClamped.length / 2)]!
        const wl = resolvePresetWL(
          params.windowPreset,
          params.windowWidth,
          params.windowLevel,
        )
        routeAgentViewportNavigation({
          anchorId: `agent-multislice-${targetPlane}-${midIdx}-${Date.now()}`,
          label: `vision_inspect_multislice ${targetPlane} z=${Math.min(...uniqueClamped)}–${Math.max(...uniqueClamped)}`,
          mode: "observe",
          plane: targetPlane,
          sliceIndex: midIdx,
          coveredSliceIndices: uniqueClamped,
          windowWidth: wl.width,
          windowLevel: wl.level,
        })
      }
      return results
    },
    [study.regularGrid, inspectSliceAutonomous, resolvePresetWL, routeAgentViewportNavigation],
  )

  // Wire StudioAgentBridgeController so the top-level ClinMesh Agent Sidebar can orchestrate ALL Study UI & Core functions
  React.useEffect(() => {
    if (!agentBridgeRef) return
    const queryEl = (testId: string): HTMLElement | null =>
      typeof document !== "undefined"
        ? document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
        : null

    agentBridgeRef.current = {
      dispatchCommand: (cmd) => {
        switch (cmd.type) {
          case "set-hanging-layout": {
            applyHangingLayout(cmd.layout)
            return {
              ok: true,
              summary: `已切换挂片布局至 ${cmd.layout.toUpperCase()}`,
              highlightTarget: queryEl("medical-canvas"),
              highlightLabel: `布局 ${cmd.layout.toUpperCase()}`,
            }
          }
          case "set-active-plane": {
            const routed = routeAgentViewportNavigation({
              anchorId: `agent-plane-${cmd.plane}-${Date.now()}`,
              label: `切换 ${cmd.plane} 切面`,
              mode: "navigate",
              plane: cmd.plane,
            })
            if (routed.rejectedReason && !routed.deferred) {
              return {
                ok: false,
                summary: `视口协同拒绝切换至 ${cmd.plane} 切面（${routed.rejectedReason}）`,
              }
            }
            return {
              ok: true,
              summary: routed.deferred
                ? `检测到正在绘制，已延后切换至 ${cmd.plane} 切面`
                : `已激活 ${cmd.plane} 切面`,
              highlightTarget: queryEl(`mpr-viewport-${cmd.plane}`),
              highlightLabel: cmd.plane.toUpperCase(),
            }
          }
          case "set-active-tool": {
            selectTool(cmd.tool)
            return {
              ok: true,
              summary: `已切换交互工具为 ${cmd.tool}`,
              highlightTarget: queryEl("study-toolbar"),
              highlightLabel: `工具 ${cmd.tool}`,
            }
          }
          case "set-brush-radius": {
            const clamped = Math.max(1, Math.min(50, Math.round(cmd.radiusMm * 10) / 10))
            setBrushRadiusMm(clamped)
            return {
              ok: true,
              summary: `已调整画笔半径为 ${clamped.toFixed(1)} mm`,
              highlightTarget: queryEl("brush-radius-readout"),
              highlightLabel: `半径 ${clamped.toFixed(1)}mm`,
            }
          }
          case "set-zoom": {
            const clamped = Math.max(0.25, Math.min(8, Math.round(cmd.zoom * 100) / 100))
            const routed = routeAgentViewportNavigation({
              anchorId: `agent-zoom-${clamped}-${Date.now()}`,
              label: `缩放 ${Math.round(clamped * 100)}%`,
              mode: "navigate",
              zoom: clamped,
            })
            if (routed.rejectedReason && !routed.deferred) {
              return {
                ok: false,
                summary: `视口协同拒绝缩放操作（${routed.rejectedReason}）`,
              }
            }
            return {
              ok: true,
              summary: routed.deferred
                ? "检测到正在绘制，已延后缩放调整"
                : `已调整缩放比例为 ${Math.round(clamped * 100)}%`,
              highlightTarget: queryEl("medical-canvas"),
              highlightLabel: `缩放 ${Math.round(clamped * 100)}%`,
            }
          }
          case "reset-view": {
            const routed = routeAgentViewportNavigation({
              anchorId: `agent-reset-${Date.now()}`,
              label: "重置视口参数",
              mode: "navigate",
              zoom: 1,
              panPx: [0, 0],
              windowWidth: defaultWindowPreset.width,
              windowLevel: defaultWindowPreset.level,
            })
            if (routed.rejectedReason && !routed.deferred) {
              return {
                ok: false,
                summary: `视口协同拒绝重置视图（${routed.rejectedReason}）`,
              }
            }
            return {
              ok: true,
              summary: routed.deferred
                ? "检测到正在绘制，已延后重置视图"
                : "已重置缩放、平移与默认窗宽窗位",
              highlightTarget: queryEl("medical-canvas"),
              highlightLabel: "重置视图",
            }
          }
          case "set-slice": {
            const targetPlane = cmd.plane ?? activePlaneRef.current
            const routed = routeAgentViewportNavigation({
              anchorId: `agent-slice-${targetPlane}-${cmd.sliceIndex}-${Date.now()}`,
              label: `${targetPlane} 第 ${cmd.sliceIndex + 1} 层`,
              mode: "navigate",
              plane: targetPlane,
              sliceIndex: cmd.sliceIndex,
            })
            if (routed.rejectedReason && !routed.deferred) {
              return {
                ok: false,
                summary: `视口协同拒绝跳转至 ${targetPlane} 第 ${routed.sliceIndex + 1} 层（${routed.rejectedReason}）`,
              }
            }
            return {
              ok: true,
              summary: routed.deferred
                ? `检测到正在绘制，已延后跳转至 ${targetPlane} 第 ${routed.sliceIndex + 1} 层`
                : `已跳转至 ${targetPlane} 第 ${routed.sliceIndex + 1} 层`,
              highlightTarget: queryEl(`mpr-viewport-${targetPlane}`) ?? queryEl("medical-canvas"),
              highlightLabel: `层 ${routed.sliceIndex + 1}`,
            }
          }
          case "step-slice": {
            const targetPlane = cmd.plane ?? activePlaneRef.current
            const currentIdx = getSliceIndexForPlane(crosshairVoxelRef.current, targetPlane)
            const routed = routeAgentViewportNavigation({
              anchorId: `agent-step-${targetPlane}-${currentIdx + cmd.delta}-${Date.now()}`,
              label: `步进切层 ${cmd.delta > 0 ? "+" : ""}${cmd.delta}`,
              mode: "navigate",
              plane: targetPlane,
              sliceIndex: currentIdx + cmd.delta,
            })
            if (routed.rejectedReason && !routed.deferred) {
              return {
                ok: false,
                summary: `视口协同拒绝步进切层（${routed.rejectedReason}）`,
              }
            }
            return {
              ok: true,
              summary: routed.deferred
                ? "检测到正在绘制，已延后步进切层"
                : `已${cmd.delta > 0 ? "向前" : "向后"}步进 ${Math.abs(cmd.delta)} 层 (${targetPlane})`,
              highlightTarget: queryEl(`mpr-viewport-${targetPlane}`),
              highlightLabel: `翻层 ${cmd.delta > 0 ? "+" : ""}${cmd.delta}`,
            }
          }
          case "set-window-level": {
            const routed = routeAgentViewportNavigation({
              anchorId: `agent-wl-${cmd.width}-${cmd.level}-${Date.now()}`,
              label: `W/L ${cmd.width}/${cmd.level}`,
              mode: "navigate",
              windowWidth: cmd.width,
              windowLevel: cmd.level,
            })
            if (routed.rejectedReason && !routed.deferred) {
              return {
                ok: false,
                summary: `视口协同拒绝调整窗宽窗位（${routed.rejectedReason}）`,
              }
            }
            return {
              ok: true,
              summary: routed.deferred
                ? "检测到正在绘制，已延后窗宽窗位调整"
                : `已设置窗宽窗位 W/L ${cmd.width}/${cmd.level}`,
              highlightTarget: queryEl("medical-canvas"),
              highlightLabel: `W/L ${cmd.width}/${cmd.level}`,
            }
          }
          case "set-overlay-mode": {
            setShowOverlay(cmd.showOverlay)
            if (cmd.mode) setOverlayRenderMode(cmd.mode)
            return {
              ok: true,
              summary: cmd.showOverlay
                ? `已开启分割叠加（${cmd.mode === "contour" ? "纯净灰阶·仅轮廓" : cmd.mode === "fill" ? "色块填充" : "轮廓+填充"}）`
                : "已隐藏分割叠加，仅显示纯 CT 灰阶",
              highlightTarget: queryEl("toolbar-overlay-mode-btn") ?? queryEl("medical-canvas"),
              highlightLabel: cmd.showOverlay ? (cmd.mode ?? "叠加") : "纯灰阶",
            }
          }
          case "select-segmentation": {
            const q = cmd.segmentationId.trim().toLowerCase()
            const target = study.segmentations.find(
              (s) =>
                s.ref.id.toLowerCase() === q ||
                formatArtifactRef(s.ref).toLowerCase() === q ||
                s.name.toLowerCase().includes(q),
            )
            if (!target) {
              return {
                ok: false,
                summary: `当前检查下未找到匹配「${cmd.segmentationId}」的分割版本`,
              }
            }
            setSelectedSegIdPref(target.ref.id)
            return {
              ok: true,
              summary: `已切换当前分割版本至「${target.name}」(${formatArtifactRef(target.ref)}，共 ${target.segments.length} 个结构)`,
              highlightTarget: queryEl("study-inspector") ?? queryEl("medical-canvas"),
              highlightLabel: target.name,
            }
          }
          case "focus-segment": {
            setSelectedSegmentPref(cmd.segmentId)
            const segLabel =
              segmentLayers.find((s) => s.segmentId === cmd.segmentId)?.label ?? cmd.segmentId
            const matchingMesh = spatialState.meshes.find(
              (m) => m.segmentId === cmd.segmentId && m.boundsLPS !== null,
            )
            let deferred = false
            if (matchingMesh?.boundsLPS) {
              const { minLPS, maxLPS } = matchingMesh.boundsLPS
              const centerLPS: [number, number, number] = [
                (minLPS[0] + maxLPS[0]) * 0.5,
                (minLPS[1] + maxLPS[1]) * 0.5,
                (minLPS[2] + maxLPS[2]) * 0.5,
              ]
              const vox = clampVoxel(
                study.regularGrid,
                worldLPSToVoxel(study.regularGrid, centerLPS),
              )
              const routed = routeAgentViewportNavigation({
                anchorId: `agent-seg-${cmd.segmentId}-${Date.now()}`,
                label: `定位结构 ${segLabel}`,
                mode: "navigate",
                plane: "axial",
                sliceIndex: vox[2],
                worldLPS: centerLPS,
              })
              if (routed.rejectedReason && !routed.deferred) {
                return {
                  ok: false,
                  summary: `视口协同拒绝定位结构「${segLabel}」（${routed.rejectedReason}）`,
                }
              }
              deferred = routed.deferred
            }
            if (cmd.enterFocus && !deferred) {
              applyHangingLayout("focus")
            }
            return {
              ok: true,
              summary: deferred
                ? `检测到正在绘制，已延后定位结构「${segLabel}」`
                : `已定位结构「${segLabel}」${cmd.enterFocus ? "并切入 2×2 病灶放大精查" : ""}`,
              highlightTarget: queryEl("medical-canvas"),
              highlightLabel: `聚焦 ${segLabel}`,
            }
          }
          case "set-segment-visibility": {
            userEditedSegmentIdsRef.current.add(cmd.segmentId)
            setLayerPrefs((prev) => ({
              ...prev,
              [cmd.segmentId]: {
                ...prev[cmd.segmentId],
                visible: cmd.visible,
                opacity: prev[cmd.segmentId]?.opacity ?? 0.65,
              },
            }))
            return {
              ok: true,
              summary: `已${cmd.visible ? "显示" : "隐藏"}结构图层 ${cmd.segmentId}`,
              highlightTarget: queryEl(`segment-row-${cmd.segmentId}`) ?? queryEl("medical-canvas"),
              highlightLabel: cmd.visible ? "显示图层" : "隐藏图层",
            }
          }
          case "set-segment-opacity": {
            const clamped = Math.max(0.05, Math.min(1, cmd.opacity))
            userEditedSegmentIdsRef.current.add(cmd.segmentId)
            setLayerPrefs((prev) => ({
              ...prev,
              [cmd.segmentId]: {
                ...prev[cmd.segmentId],
                visible: prev[cmd.segmentId]?.visible ?? true,
                opacity: clamped,
              },
            }))
            return {
              ok: true,
              summary: `已将结构 ${cmd.segmentId} 不透明度调整为 ${Math.round(clamped * 100)}%`,
              highlightTarget: queryEl(`segment-row-${cmd.segmentId}`) ?? queryEl("medical-canvas"),
              highlightLabel: `透明度 ${Math.round(clamped * 100)}%`,
            }
          }
          case "set-segment-review-tag": {
            setSegmentReviewTags((prev) => ({ ...prev, [cmd.segmentId]: cmd.tag }))
            return {
              ok: true,
              summary: `已标记结构 ${cmd.segmentId} 为「${cmd.tag === "confirmed" ? "已复核 ✓" : "待复核"}」`,
              highlightTarget: queryEl("study-left-browser"),
              highlightLabel: cmd.tag === "confirmed" ? "已复核" : "待复核",
            }
          }
          case "set-left-browser": {
            // Left Browser is now merged cleanly into Inspector -> layers
            setInspectorCollapsed(!cmd.open)
            if (cmd.open) {
              setInspectorTab("layers")
              onOpenInspector?.()
            }
            return {
              ok: true,
              summary: `${cmd.open ? "已展开" : "已收起"}结构与图层检查器`,
              highlightTarget: queryEl("study-inspector"),
              highlightLabel: cmd.open ? "展开图层" : "收起检查器",
            }
          }
          case "set-inspector": {
            setInspectorCollapsed(!cmd.open)
            if (cmd.open) onOpenInspector?.()
            if (cmd.tab) setInspectorTab(cmd.tab)
            return {
              ok: true,
              summary: `${cmd.open ? "已展开" : "已收起"}右侧检查器${cmd.tab ? ` -> ${cmd.tab}` : ""}`,
              highlightTarget: queryEl("study-inspector"),
              highlightLabel: cmd.tab ?? (cmd.open ? "展开检查器" : "收起检查器"),
            }
          }
          case "set-3d-style": {
            setSurfaceStyle(cmd.style)
            if (cmd.shellOpacityPct !== undefined) {
              setSurfaceShellOpacityPct(Math.max(20, Math.min(120, Math.round(cmd.shellOpacityPct))))
            }
            if (!show3DPanel) {
              setShow3DPanel(true)
              setHangingLayout("2x2")
            }
            return {
              ok: true,
              summary: `已切换 3D 渲染样式为 ${cmd.style}${cmd.shellOpacityPct !== undefined ? ` (外膜 ${cmd.shellOpacityPct}%)` : ""}`,
              highlightTarget: queryEl("surface-3d-panel"),
              highlightLabel: `3D · ${cmd.style}`,
            }
          }
          case "set-3d-camera": {
            const presetMap = {
              anterior: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1.0 },
              posterior: { azimuthRad: 2.49, elevationRad: 0.2, zoomFactor: 1.0 },
              lateral: { azimuthRad: 1.57, elevationRad: 0.12, zoomFactor: 1.15 },
              superior: { azimuthRad: -0.2, elevationRad: 1.15, zoomFactor: 1.05 },
            } as const
            setCamera3D(presetMap[cmd.preset])
            return {
              ok: true,
              summary: `已切换 3D 相机视角为 ${cmd.preset}`,
              highlightTarget: queryEl("surface-3d-panel"),
              highlightLabel: `3D 视角 · ${cmd.preset}`,
            }
          }
          case "trigger-compute-volume": {
            setInspectorTab("analysis")
            setInspectorCollapsed(false)
            handleComputeVolume()
            return {
              ok: true,
              summary: "已发起 Core 权威掩膜体积计算任务",
              highlightTarget: queryEl("spatial-analysis-section"),
              highlightLabel: "计算体积",
            }
          }
          case "trigger-reconstruct-3d": {
            setInspectorTab("analysis")
            setInspectorCollapsed(false)
            if (!show3DPanel) {
              setShow3DPanel(true)
              setHangingLayout("2x2")
            }
            handleReconstructFormal()
            return {
              ok: true,
              summary: "已人工批准并发起 Core 正式 3D VTK 表面重建",
              highlightTarget: queryEl("surface-3d-panel") ?? queryEl("spatial-analysis-section"),
              highlightLabel: "3D 重建",
            }
          }
          case "trigger-save-scene": {
            setInspectorTab("drafts")
            setInspectorCollapsed(false)
            if (cmd.name) setSceneNameInput(cmd.name)
            void handleSaveScene()
            return {
              ok: true,
              summary: `已保存当前视口独立场景${cmd.name ? `「${cmd.name}」` : ""}`,
              highlightTarget: queryEl("saved-scenes-section"),
              highlightLabel: "保存场景",
            }
          }
          case "trigger-save-landmark": {
            setInspectorTab("drafts")
            setInspectorCollapsed(false)
            if (cmd.label) setLandmarkLabelInput(cmd.label)
            void handleSaveLandmark()
            return {
              ok: true,
              summary: `已保存当前十字线 LPS 物理标志点${cmd.label ? `「${cmd.label}」` : ""}`,
              highlightTarget: queryEl("landmarks-section"),
              highlightLabel: "保存标志点",
            }
          }
          case "trigger-create-draft": {
            setInspectorTab("drafts")
            setInspectorCollapsed(false)
            void handleCreateDraft()
            return {
              ok: true,
              summary: "已在当前项目新建独立编辑草稿",
              highlightTarget: queryEl("study-drafts-list"),
              highlightLabel: "新建草稿",
            }
          }
          case "trigger-undo": {
            void draftController.undo()
            return {
              ok: true,
              summary: "已触发撤销上一步编辑",
              highlightTarget: queryEl("tool-undo-btn"),
              highlightLabel: "撤销",
            }
          }
          case "trigger-redo": {
            void draftController.redo()
            return {
              ok: true,
              summary: "已触发重做编辑",
              highlightTarget: queryEl("tool-redo-btn"),
              highlightLabel: "重做",
            }
          }
          case "click-ui-control":
            return getStudioUiSdkAgent().clickControlSync(cmd)
          default:
            return { ok: false, summary: `当前阅片工作区未处理命令 ${cmd.type}` }
        }
      },
      captureActiveViewportPng: () => captureRenderedViewportPng(),
      inspectSlice: inspectSliceAutonomous,
      inspectMultiSlice: inspectMultiSliceAutonomous,
    }
    return () => {
      agentBridgeRef.current = null
    }
  }, [
    agentBridgeRef,
    applyHangingLayout,
    selectTool,
    routeAgentViewportNavigation,
    spatialState.meshes,
    study.regularGrid,
    study.segmentations,
    handleComputeVolume,
    handleReconstructFormal,
    handleSaveScene,
    handleSaveLandmark,
    handleCreateDraft,
    draftController,
    segmentLayers,
    show3DPanel,
    captureRenderedViewportPng,
    inspectSliceAutonomous,
    inspectMultiSliceAutonomous,
    onOpenInspector,
  ])

  const studyModuleCurrentHeads = React.useMemo(() => {
    const heads: Record<string, ArtifactRef> = {}
    const recordHead = (ref: ArtifactRef | null | undefined) => {
      if (!ref) return
      const existing = heads[ref.id]
      if (!existing || ref.revision > existing.revision) {
        heads[ref.id] = { id: ref.id, revision: ref.revision }
      }
    }
    for (const seg of study.segmentations) {
      recordHead(seg.ref)
    }
    for (const draft of study.drafts) {
      if (draft.status !== "closed") {
        recordHead(draft.head)
      }
    }
    recordHead(effectiveSegRef)
    recordHead(displayedSegRef)
    return heads
  }, [study.segmentations, study.drafts, effectiveSegRef, displayedSegRef])

  const studyModuleSwitcherRef = React.useRef<HTMLDivElement | null>(null)
  React.useEffect(() => {
    if (!studyModuleMenuOpen) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        setStudyModuleMenuOpen(false)
      }
    }
    const handlePointerDown = (event: PointerEvent | MouseEvent) => {
      const container = studyModuleSwitcherRef.current
      if (
        container &&
        event.target instanceof Node &&
        !container.contains(event.target)
      ) {
        setStudyModuleMenuOpen(false)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    window.addEventListener("pointerdown", handlePointerDown)
    window.addEventListener("mousedown", handlePointerDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
      window.removeEventListener("pointerdown", handlePointerDown)
      window.removeEventListener("mousedown", handlePointerDown)
    }
  }, [studyModuleMenuOpen])

  const handleActivateStudyModule = React.useCallback(
    (moduleId: string) => {
      setActiveStudyModuleId(moduleId)
      setStudyModuleMenuOpen(false)
      setInspectorCollapsed(false)
      onOpenInspector?.()
      const manifest = getStudyModule(moduleId)
      setLiveAnnouncement(
        `已进入研究模块：${manifest?.title ?? moduleId}（已保留当前切片与空间位置）`,
      )
    },
    [onOpenInspector],
  )

  const handleExitStudyModule = React.useCallback(() => {
    setActiveStudyModuleId(null)
    setStudyModuleMenuOpen(false)
    setModuleResectionPlanePreview(null)
    setModuleStalenessBanner(null)
    setLiveAnnouncement("已退出研究模块，返回通用阅片模式")
  }, [])

  const handleStudyModuleRunCompleted = React.useCallback(
    (rec: { readonly results: { readonly deltaBMinusA: { readonly remnantVolumeMl: number } } }) => {
      setLiveAnnouncement(
        `肝脏保留区 A/B 计算完成：Δ=${rec.results.deltaBMinusA.remnantVolumeMl.toFixed(3)} mL`,
      )
    },
    [],
  )

  const renderMprViewport = (plane: MprPlane, isPrimary = false, zoomBoost = 1) => (
    <MedicalMprViewport
      store={volumeStore}
      plane={plane}
      isPrimary={isPrimary}
      isActivePane={activePlane === plane}
      activeTool={activeTool}
      crosshairVoxel={crosshairVoxel}
      zoom={zoomBoost === 1 ? zoom : Math.min(8, Math.round(zoom * zoomBoost * 100) / 100)}
      pan={pan}
      windowWidth={windowWidth}
      windowLevel={windowLevel}
      modality={study.modality}
      intensityUnit={study.intensityUnit}
      brushRadiusMm={brushRadiusMm}
      segmentationRef={displayedSegRef}
      selectedSegmentId={selectedSegmentId}
      segmentLayers={segmentLayers}
      showOverlay={showOverlay}
      overlayRenderMode={overlayRenderMode}
      canEdit={canEdit}
      unconfirmedPreviews={draftState.unconfirmedPreviews}
      pendingContour={draftState.pendingContour}
      activeContourPoints={activePlane === plane ? activeContourPoints : EMPTY_VEC2_LIST}
      stagedCommentAnchor={stagedCommentAnchor}
      activeCommentRoiPoints={
        activeCommentRoiPlane === plane ? activeCommentRoiPoints : EMPTY_VEC2_LIST
      }
      relocatedCommentAnchor={commentReviewState.relocatedAnchor}
      reviewDiffOverlay={reviewDiffOverlaySpec}
      comparisonOverlay={comparisonOverlaySpec}
      geometryPreviewOverlay={geometryState.previewOverlay}
      resectionPlanePreview={
        activeStudyModuleId ? moduleResectionPlanePreview : null
      }
      activeDistanceStart={activeDistanceStart}
      committedDistances={geometryState.distanceHistory}
      ephemeralLocalDistances={ephemeralLocalDistances}
      storeRevision={storeRevision}
      viewportRevision={viewportRevision}
      presenceEdgeHighlight={isPrimary ? presenceState.edgeHighlightPhase : "none"}
      onActivatePlane={setActivePlane}
      onCrosshairChange={updateCrosshair}
      onSliceStep={stepPlaneSlice}
      onZoomChange={handleViewportZoomChange}
      onPanChange={handleViewportPanChange}
      onWindowLevelChange={handleViewportWindowLevelChange}
      onManualInteractionStart={(reason) => {
        collabController.handleManualUserInteraction(reason)
      }}
      onActiveStrokeChange={(active) => {
        draftController.setActiveStrokeLocal(active)
        collabController.setActivelyDrawing(active)
      }}
      onCommitStroke={handleCommitStroke}
      onAddContourPoint={(p, pt) => {
        setActivePlane(p)
        setActiveContourPoints((prev) => [...prev, pt])
      }}
      onCommitContour={handleCommitContour}
      onPlaceCommentPoint={(payload) => {
        setStagedCommentAnchor(payload)
        setActiveTool("crosshair")
        setLiveAnnouncement(
          `已放置空间点锚点 ${payload.plane} z=${payload.sliceIndex} 体素 [${payload.voxelIjk.join(", ")}]。`,
        )
      }}
      onAddCommentRoiPoint={(p, sIdx, pt) => {
        setActivePlane(p)
        if (activeCommentRoiPlane !== p || activeCommentRoiSlice !== sIdx) {
          setActiveCommentRoiPlane(p)
          setActiveCommentRoiSlice(sIdx)
          setActiveCommentRoiPoints([pt])
        } else {
          setActiveCommentRoiPoints((prev) => [...prev, pt])
        }
      }}
      onFinalizeCommentRoi={finalizeCommentRoi}
      onPickDistancePoint={handlePickDistancePoint}
      onRegisterRenderLayerCapture={handleRegisterRenderLayerCapture}
      onFrameRendered={(frameInfo) => {
        onFrameShown?.({
          projectId: study.projectId,
          volumeRef: study.volumeRef,
          segmentationRef: displayedSegRef,
          plane: frameInfo.plane,
          sliceIndex: frameInfo.sliceIndex,
          widthPx: frameInfo.widthPx,
          heightPx: frameInfo.heightPx,
        })
      }}
    />
  )

  const renderSurface3DPanel = () => (
    <Surface3DPanel
      activeSourceRef={effectiveSegRef}
      displayedMesh={displayedMesh}
      allLoadedMeshes={spatialState.meshes}
      meshGeometryByKey={spatialState.meshGeometryByKey}
      segmentLayers={segmentLayers}
      crosshairWorldLPS={crosshairWorldLPS}
      cameraOrbit={camera3D}
      isInspectedHistorical={Boolean(spatialState.inspectedMeshKey)}
      isReconstructing={
        isReconstructingAny || surfaceQueueState.inFlightSegmentId !== null
      }
      canReconstruct={Boolean(effectiveSegRef && selectedSegmentId && !isReadOnly)}
      onCameraOrbitChange={handleUserCamera3DChange}
      onTriggerReconstruct={handleReconstructFormal}
      onReturnToCurrentMesh={() => void spatialController.inspectMeshRecord(null)}
      surfaceStyle={surfaceStyle}
      onSurfaceStyleChange={setSurfaceStyle}
      shellOpacityPct={surfaceShellOpacityPct}
      onShellOpacityPctChange={setSurfaceShellOpacityPct}
      queueItems={surfaceQueueState.items}
      onRetryQueueSegment={
        canAutoReconstruct3D
          ? (segId) => surfaceQueue.retrySegment(segId)
          : undefined
      }
      meshHydrationError={spatialState.meshHydrationError}
      onRetryMeshHydration={() => void spatialController.retryMeshHydration()}
    />
  )

  // Auto-yield Inspector when the independent ClinMesh right Agent sidebar opens on < 1680px (max 1 right dock!)
  const prevAgentSidebarOpenRef = React.useRef(agentSidebarOpen)
  React.useEffect(() => {
    const wasOpen = prevAgentSidebarOpenRef.current
    prevAgentSidebarOpenRef.current = agentSidebarOpen
    if (
      agentSidebarOpen &&
      !wasOpen &&
      (typeof window === "undefined" || window.innerWidth < 1680)
    ) {
      setInspectorCollapsed(true)
    }
  }, [agentSidebarOpen])

  const overlayModeLabel =
    overlayRenderMode === "contour"
      ? "纯轮廓"
      : overlayRenderMode === "fill"
        ? "色块填充"
        : "轮廓+填充"

  const cycleOverlayRenderMode = () => {
    if (!showOverlay) {
      setShowOverlay(true)
      setOverlayRenderMode("contour")
      return
    }
    if (overlayRenderMode === "both") setOverlayRenderMode("contour")
    else if (overlayRenderMode === "contour") setOverlayRenderMode("fill")
    else setOverlayRenderMode("both")
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-2 p-2 lg:flex-row"
      data-testid="study-workspace-view"
      data-project-id={study.projectId}
      data-volume-id={study.volumeRef.id}
      data-view-mode={viewMode}
      data-hanging-layout={hangingLayout}
      data-show-3d-panel={show3DPanel ? "true" : "false"}
      data-active-plane={activePlane}
      data-active-tool={activeTool}
      data-actively-drawing={collabState.isActivelyDrawing ? "true" : "false"}
      data-active-segment={selectedSegmentId ?? ""}
      data-draft-id={draftState.draftId ?? ""}
      data-confirmed-head={effectiveSegRef ? formatArtifactRef(effectiveSegRef) : ""}
      data-displayed-seg-ref={displayedSegRef ? formatArtifactRef(displayedSegRef) : ""}
      data-commit-state={draftState.commitLifecycle}
      data-isolated-late-receipts={String(draftState.isolatedLateReceiptCount)}
      data-guarded-late-completions={String(spatialState.guardedLateCompletionCount)}
      data-reduced-motion={presenceState.reducedMotion ? "true" : "false"}
      data-inspector-collapsed={inspectorCollapsed ? "true" : "false"}
      data-assistant-enabled={assistantEnabled ? "true" : "false"}
      data-active-scene-ref={
        spatialState.activeSceneRef ? formatArtifactRef(spatialState.activeSceneRef) : ""
      }
    >
      {/* Main Spatial-First Stage: Single-Row 48px Unified Header + Full-Bleed Medical Canvas */}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        {/* MS-44 Collapsed Status Bar: ONLY shown when an external Core run/approval is active (or in standalone unit tests) */}
        {inspectorCollapsed &&
        (!hasUnifiedAgentSidebar ||
          presenceState.displayPhase !== "idle" ||
          presenceState.pendingComputeApprovalCount > 0 ||
          presenceState.pendingMedicalReviewCount > 0) ? (
          <CollapsedAgentStatusBar
            state={presenceState}
            canReturnToPreviousView={Boolean(collabState.savedReturnView)}
            savedReturnSliceIndex={collabState.savedReturnView?.view.sliceIndex ?? null}
            authorizationBadge={collabState.authorizationBadge}
            onReturnToPreviousView={handleReturnToPreviousView}
            onExpandPanel={() => {
              setInspectorCollapsed(false)
              onOpenInspector?.()
            }}
            onStopRun={handleStopAgentRun}
            onToggleReducedMotion={handleToggleReducedMotion}
            onTriggerResync={handleTriggerPresenceResync}
          />
        ) : null}

        {/* Unified Single-Row 48px Study Header & Progressive-Disclosure Toolbar (Zero Wrapping, Zero Stacked Chrome!) */}
        <div
          role="toolbar"
          aria-label="阅片与精修工具栏"
          data-testid="study-toolbar"
          className="relative flex h-12 shrink-0 flex-nowrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-2.5 text-xs"
        >
          {/* Left Identity & Clickable Status Pill */}
          <div className="flex min-w-0 items-center gap-1.5">
            {!embedMode && hasUnifiedAgentSidebar && onToggleAppRail ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="展开主导航栏"
                aria-expanded={!railCollapsed}
                data-testid="sidebar-toggle"
                onClick={onToggleAppRail}
                title="导航菜单 (Ctrl+B)"
              >
                <PanelLeftOpenIcon className="size-4" />
              </Button>
            ) : null}
            {!embedMode ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={onReturnToProject}
                data-testid="study-back-project-btn"
                aria-label={`返回项目 ${study.projectName}`}
                title={`返回项目：${study.projectName}`}
              >
                <ArrowLeftIcon className="size-3.5" />
              </Button>
            ) : null}
            <h1
              className="max-w-[164px] truncate text-[13px] font-semibold text-foreground"
              data-testid="study-title"
              title={`${study.projectName} / ${study.name}`}
            >
              {study.name}
            </h1>

            {/* Compact Clickable Revision / Status Pill -> opens calm Study Metadata Popover */}
            <button
              type="button"
              data-testid="status-commit-badge"
              data-commit-state={draftState.commitLifecycle}
              onClick={() => setStatusPopoverOpen((v) => !v)}
              aria-expanded={statusPopoverOpen}
              title="查看检查修订、认可状态与同步操作"
              className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors hover:brightness-95 ${commitBadgeClassName(draftState.commitLifecycle)}`}
            >
              {draftState.commitLifecycle === "submitting" ? (
                <RefreshCwIcon className="size-3 animate-spin" aria-hidden="true" />
              ) : draftState.commitLifecycle === "saved" ? (
                <CheckCircle2Icon className="size-3" aria-hidden="true" />
              ) : draftState.commitLifecycle === "conflict" ||
                draftState.commitLifecycle === "retry" ? (
                <AlertTriangleIcon className="size-3" aria-hidden="true" />
              ) : null}
              <span>
                {isReadOnly
                  ? "只读"
                  : !activeSeg
                    ? `仅 CT · ${commitLifecycleLabel(draftState.commitLifecycle, draftState.unconfirmedCount)}`
                    : commitLifecycleLabel(draftState.commitLifecycle, draftState.unconfirmedCount)}
              </span>
              <ChevronDownIcon className="size-3 opacity-70" aria-hidden="true" />
            </button>

            {isReadOnly ? (
              <Badge
                variant="outline"
                data-testid="studio-readonly-badge"
                className="hidden h-5 border-amber-500/50 bg-amber-500/15 px-1.5 text-[10px] text-amber-800 sm:inline-flex dark:text-amber-300"
              >
                只读模式 (Read-Only)
              </Badge>
            ) : null}

            {/* Screen-reader / unit-test live mirror when metadata popover is closed */}
            {!statusPopoverOpen ? (
              <span className="sr-only">
                <span data-testid="study-project-scope">{study.projectName}</span>
                <span data-testid="study-status-badge">{studyStatusLabel(study.status)}</span>
                <span data-testid="status-current-revision">
                  {effectiveSegRef ? formatArtifactRef(effectiveSegRef) : "无分割"}
                </span>
                <span
                  data-testid="status-approved-head"
                  data-approved-null={draftState.approvedHead === null ? "true" : "false"}
                >
                  {draftState.approvedHead
                    ? formatArtifactRef(draftState.approvedHead)
                    : "未认可 / null"}
                </span>
                <span data-testid="studio-health-badge">{healthStatus}</span>
              </span>
            ) : null}

            {/* Study Metadata, Revision & Sync Popover */}
            {statusPopoverOpen ? (
              <div
                data-testid="study-metadata-popover"
                className="absolute top-[52px] left-2 z-40 w-72 rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-xl"
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-semibold">
                    <FolderIcon className="size-3.5 text-warm-clay" />
                    <span data-testid="study-project-scope">{study.projectName}</span>
                  </span>
                  <Badge variant="outline" className="h-5 text-[10px]" data-testid="study-status-badge">
                    {studyStatusLabel(study.status)}
                  </Badge>
                </div>
                <dl className="space-y-1.5 font-mono text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">当前修订</dt>
                    <dd className="font-semibold text-foreground" data-testid="status-current-revision">
                      {effectiveSegRef ? formatArtifactRef(effectiveSegRef) : "无分割"}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">认可版本</dt>
                    <dd
                      className="font-semibold text-foreground"
                      data-testid="status-approved-head"
                      data-approved-null={draftState.approvedHead === null ? "true" : "false"}
                    >
                      {draftState.approvedHead
                        ? formatArtifactRef(draftState.approvedHead)
                        : "未认可 / null"}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">Core 状态</dt>
                    <dd data-testid="studio-health-badge" className="text-emerald-600 dark:text-emerald-400">
                      {healthStatus === "ok" ? `已连接 · ${workspaceId}` : healthStatus}
                    </dd>
                  </div>
                </dl>
                <div className="mt-2.5 flex items-center justify-between border-t border-border pt-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={isRefreshing}
                    onClick={async () => {
                      setIsRefreshing(true)
                      try {
                        await onRefreshStudy()
                        await draftController.syncFromServer()
                        await commentReviewController.refresh({ silent: true })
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
                  <button
                    type="button"
                    onClick={() => setStatusPopoverOpen(false)}
                    className="text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    关闭
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {/* Center Primary Toolbar (Single-Row, Progressive Disclosure for Edit Tools!) */}
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
            {/* Hanging Protocol Segmented Control */}
            <div role="group" aria-label="挂片布局模式" className="flex shrink-0 items-center gap-0.5 rounded-lg bg-muted/70 p-0.5">
              <Button
                type="button"
                variant={hangingLayout === "2x2" ? "default" : "ghost"}
                size="xs"
                aria-pressed={viewMode === "mpr"}
                onClick={() => applyHangingLayout("2x2")}
                data-testid="mode-mpr-btn"
                title="2×2 三平面正交 MPR + 3D 联合挂片 (M)"
              >
                <Grid2x2Icon data-icon="inline-start" aria-hidden="true" />
                2×2
              </Button>
              <Button
                type="button"
                variant={hangingLayout === "1+2" ? "default" : "ghost"}
                size="xs"
                aria-pressed={hangingLayout === "1+2"}
                onClick={() => applyHangingLayout("1+2")}
                data-testid="mode-1plus2-btn"
                title="1+2 轴位主图 + 冠矢定位布局"
              >
                <Columns2Icon data-icon="inline-start" aria-hidden="true" />
                1+2
              </Button>
              <Button
                type="button"
                variant={viewMode === "refine" ? "default" : "ghost"}
                size="xs"
                aria-pressed={viewMode === "refine"}
                onClick={() => selectMode("refine")}
                data-testid="mode-refine-btn"
                title="单层精修 + 连续切片带 (M)"
              >
                <SquareIcon data-icon="inline-start" aria-hidden="true" />
                单层
              </Button>
              <Button
                type="button"
                variant={hangingLayout === "3d-full" ? "default" : show3DPanel ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={show3DPanel}
                onClick={() => {
                  if (hangingLayout === "3d-full") {
                    applyHangingLayout("2x2")
                  } else if (show3DPanel && hangingLayout === "2x2") {
                    setShow3DPanel(false)
                    setHangingLayout("1+2")
                  } else {
                    setShow3DPanel(true)
                    setHangingLayout("2x2")
                  }
                }}
                data-testid="toggle-3d-panel-btn"
                title="切换 3D 正式表面视口"
              >
                <BoxIcon data-icon="inline-start" aria-hidden="true" />
                3D
              </Button>
              {activeSeg ? (
                <Button
                  type="button"
                  variant={hangingLayout === "focus" ? "default" : "ghost"}
                  size="icon-xs"
                  aria-label="病灶放大精查"
                  aria-pressed={hangingLayout === "focus"}
                  onClick={() => applyHangingLayout(hangingLayout === "focus" ? "2x2" : "focus")}
                  data-testid="mode-focus-btn"
                  title="2×2 病灶放大精查模式（3D + 2.2x 正交 ROI）"
                >
                  <ScanSearchIcon className="size-3.5" aria-hidden="true" />
                </Button>
              ) : null}
            </div>

            <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px shrink-0 bg-border" />

            {/* 4 Core Navigation Tools */}
            <div role="group" aria-label="阅片导航工具" className="flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant={activeTool === "crosshair" ? "secondary" : "ghost"}
                size="icon-xs"
                aria-label="定位"
                aria-pressed={activeTool === "crosshair"}
                onClick={() => selectTool("crosshair")}
                data-testid="tool-crosshair-btn"
                title="定位 / 联动十字线 (V)"
              >
                <CrosshairIcon className="size-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant={activeTool === "pan" ? "secondary" : "ghost"}
                size="icon-xs"
                aria-label="平移"
                aria-pressed={activeTool === "pan"}
                onClick={() => selectTool("pan")}
                data-testid="tool-pan-btn"
                title="平移视口 (H)"
              >
                <HandIcon className="size-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant={activeTool === "zoom" ? "secondary" : "ghost"}
                size="icon-xs"
                aria-label="缩放"
                aria-pressed={activeTool === "zoom"}
                onClick={() => selectTool("zoom")}
                data-testid="tool-zoom-btn"
                title="缩放视口 (Z)"
              >
                <ZoomInIcon className="size-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant={activeTool === "window-level" ? "secondary" : "ghost"}
                size="icon-xs"
                aria-label="调窗"
                aria-pressed={activeTool === "window-level"}
                onClick={() => selectTool("window-level")}
                data-testid="tool-wl-btn"
                title="拖拽调窗 W/L (W，或任意工具右键拖拽)"
              >
                <SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant={activeTool === "measure-distance" ? "secondary" : "ghost"}
                size="icon-xs"
                aria-label="两点测距"
                aria-pressed={activeTool === "measure-distance"}
                onClick={() => selectTool("measure-distance")}
                data-testid="tool-measure-distance-btn"
                title="两点 3D 物理测距 (R · 支持同层及跨层/跨平面斜距，Esc 取消)"
              >
                <RulerIcon className="size-3.5" aria-hidden="true" />
              </Button>
            </div>

            {/* Progressive Disclosure: Segmentation Edit Tools ONLY shown when a segmentation exists (or in standalone component / embed tests) */}
            {activeSeg || !hasUnifiedAgentSidebar || embedMode ? (
              <>
                <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px shrink-0 bg-border" />
                <div role="group" aria-label="精修编辑工具" className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant={activeTool === "brush" ? "default" : "ghost"}
                    size="icon-xs"
                    disabled={!canEdit}
                    aria-label="画笔"
                    aria-pressed={activeTool === "brush"}
                    onClick={() => selectTool("brush")}
                    data-testid="tool-brush-btn"
                    title="物理毫米画笔 — 自动进入单层精修 (B)"
                  >
                    <BrushIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant={activeTool === "erase" ? "default" : "ghost"}
                    size="icon-xs"
                    disabled={!canEdit}
                    aria-label="擦除"
                    aria-pressed={activeTool === "erase"}
                    onClick={() => selectTool("erase")}
                    data-testid="tool-erase-btn"
                    title="物理毫米擦除 — 自动进入单层精修 (E)"
                  >
                    <EraserIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant={activeTool === "contour-fill" ? "default" : "ghost"}
                    size="icon-xs"
                    disabled={!canEdit}
                    aria-label="轮廓填充"
                    aria-pressed={activeTool === "contour-fill"}
                    onClick={() => selectTool("contour-fill")}
                    data-testid="tool-contour-btn"
                    title="闭合矢量轮廓填充 (C)"
                  >
                    <PentagonIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant={activeTool === "scissors-cut" ? "default" : "ghost"}
                    size="icon-xs"
                    disabled={!canEdit}
                    aria-label="剪切移除"
                    aria-pressed={activeTool === "scissors-cut"}
                    onClick={() => selectTool("scissors-cut")}
                    data-testid="tool-scissors-cut-btn"
                    title="剪切移除内部 (X)"
                  >
                    <ScissorsIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant={activeTool === "scissors-keep" ? "default" : "ghost"}
                    size="icon-xs"
                    disabled={!canEdit}
                    aria-label="剪切保留"
                    aria-pressed={activeTool === "scissors-keep"}
                    onClick={() => selectTool("scissors-keep")}
                    data-testid="tool-scissors-keep-btn"
                    title="剪切保留内部 (K)"
                  >
                    <ScissorsIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  </Button>
                </div>
                <div role="group" aria-label="撤销与重做" className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="撤销"
                    disabled={isReadOnly || !draftState.draftId || draftState.undoBusy}
                    onClick={() => void draftController.undo()}
                    data-testid="tool-undo-btn"
                    title="撤销上一笔已确认编辑 (Ctrl+Z)"
                  >
                    <Undo2Icon className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="重做"
                    disabled={isReadOnly || !draftState.draftId || draftState.undoBusy}
                    onClick={() => void draftController.redo()}
                    data-testid="tool-redo-btn"
                    title="重做 (Ctrl+Y / Ctrl+Shift+Z)"
                  >
                    <Redo2Icon className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </>
            ) : null}

            <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px shrink-0 bg-border" />

            {/* Compact Spatial Annotation Anchors */}
            <div role="group" aria-label="空间评论锚点工具" className="flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant={activeTool === "comment-point" ? "default" : "ghost"}
                size="icon-xs"
                aria-label="点评论"
                aria-pressed={activeTool === "comment-point"}
                onClick={() => {
                  if (activeStudyModuleId) {
                    handleExitStudyModule()
                  }
                  selectTool("comment-point")
                  setInspectorCollapsed(false)
                  onOpenInspector?.()
                  setInspectorTab("review")
                }}
                data-testid="tool-comment-point-btn"
                title="在当前层放置空间点批注锚点"
              >
                <MapPinIcon className="size-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant={activeTool === "comment-roi" ? "default" : "ghost"}
                size="icon-xs"
                aria-label="圈选评论"
                aria-pressed={activeTool === "comment-roi"}
                onClick={() => {
                  if (activeStudyModuleId) {
                    handleExitStudyModule()
                  }
                  selectTool("comment-roi")
                  setInspectorCollapsed(false)
                  onOpenInspector?.()
                  setInspectorTab("review")
                }}
                data-testid="tool-comment-roi-btn"
                title="在当前层圈选 ROI 多边形并批注或发给 AI 分析"
              >
                <MessageSquareIcon className="size-3.5" aria-hidden="true" />
              </Button>
            </div>

            {/* Contour Polygon Apply/Cancel actions when vertices placed */}
            {isContourTool(activeTool) && activeContourPoints.length > 0 ? (
              <>
                <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px shrink-0 bg-border" />
                <div role="group" aria-label="轮廓确认" className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    disabled={activeContourPoints.length < 3}
                    onClick={commitActiveContourPoints}
                    data-testid="contour-apply-btn"
                  >
                    应用 ({activeContourPoints.length})
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setActiveContourPoints([])}
                    data-testid="contour-cancel-btn"
                  >
                    取消
                  </Button>
                </div>
              </>
            ) : null}
          </div>

          {/* Right Calm Action Pills: Study Module + Local AI Segmentation + Inspector + AI Agent (strict mutual exclusion!) */}
          <div className="flex shrink-0 items-center gap-1.5">
            {!embedMode ? (
              <div
                ref={studyModuleSwitcherRef}
                className="relative inline-flex items-center gap-1"
              >
                <Button
                  type="button"
                  variant={activeStudyModuleManifest ? "secondary" : "outline"}
                  size="xs"
                  aria-expanded={studyModuleMenuOpen}
                  aria-haspopup="menu"
                  data-testid="study-module-switcher-btn"
                  data-active-module-id={activeStudyModuleId ?? ""}
                  onClick={() => setStudyModuleMenuOpen((open) => !open)}
                  title="切换按需专科研究模块（保持当前切片与视角）"
                  className={
                    activeStudyModuleManifest
                      ? "h-7 max-w-[168px] gap-1 border border-primary/35 px-2.5"
                      : "h-7 gap-1 px-2.5"
                  }
                >
                  <CalculatorIcon className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">
                    {activeStudyModuleManifest
                      ? activeStudyModuleManifest.title
                      : "通用阅片"}
                  </span>
                  <ChevronDownIcon className="size-3 shrink-0 opacity-70" aria-hidden="true" />
                </Button>
                {activeStudyModuleManifest ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="study-module-exit-btn"
                    onClick={handleExitStudyModule}
                    title="退出专科研究模块，返回通用阅片"
                    className="h-7 px-2 text-muted-foreground hover:text-foreground"
                  >
                    退出模块
                  </Button>
                ) : null}
                {studyModuleMenuOpen ? (
                  <div
                    role="menu"
                    aria-label="研究模块切换"
                    data-testid="study-module-switcher-menu"
                    className="absolute top-8 right-0 z-30 flex w-64 flex-col gap-1 rounded-lg border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-lg"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="study-module-option-general"
                      onClick={handleExitStudyModule}
                      className={`flex items-center justify-between rounded-md px-2.5 py-1.5 text-left transition-colors ${
                        !activeStudyModuleId
                          ? "bg-muted font-medium text-foreground"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      }`}
                    >
                      <span>通用阅片</span>
                      {!activeStudyModuleId ? (
                        <CheckCircle2Icon className="size-3.5 text-primary" aria-hidden="true" />
                      ) : null}
                    </button>
                    <Separator className="my-0.5" />
                    {registeredStudyModules.map((mod) => {
                      const isActive = activeStudyModuleId === mod.moduleId
                      return (
                        <button
                          key={mod.moduleId}
                          type="button"
                          role="menuitem"
                          data-testid={`study-module-option-${mod.moduleId}`}
                          onClick={() => handleActivateStudyModule(mod.moduleId)}
                          className={`flex flex-col gap-0.5 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                            isActive
                              ? "bg-primary/10 font-medium text-foreground"
                              : "text-foreground hover:bg-muted/60"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate">{mod.title}</span>
                            <span className="font-mono text-[10px] text-muted-foreground">
                              v{mod.version}
                            </span>
                          </div>
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {mod.moduleId}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}

            {!embedMode ? (
              <div className="inline-flex items-center gap-1">
                <Button
                  type="button"
                  variant={!activeSeg ? "secondary" : "outline"}
                  size="xs"
                  data-testid="study-local-ai-seg-btn"
                  onClick={() => setLocalAiSegOpen(true)}
                  title="打开本地 AI 自动分割模型面板"
                  className={
                    !activeSeg
                      ? "h-7 border border-brand-clay/35 bg-selected-clay/70 px-2.5 text-warm-clay hover:bg-selected-clay"
                      : "h-7 px-2.5"
                  }
                >
                  {localAiSegJob &&
                  (localAiSegJob.status === "queued" ||
                    localAiSegJob.status === "running" ||
                    localAiSegJob.status === "validating" ||
                    localAiSegJob.status === "cancelling") ? (
                    <>
                      <RefreshCwIcon className="mr-1 size-3 animate-spin" aria-hidden="true" />
                      <span>
                        {localAiSegJob.status === "cancelling"
                          ? "AI 取消中…"
                          : `AI 分割 ${Math.round(localAiSegJob.progress)}%`}
                      </span>
                    </>
                  ) : (
                    <>
                      <SparklesIcon className="mr-1 size-3" aria-hidden="true" />
                      <span>AI 分割</span>
                    </>
                  )}
                </Button>
                {localAiSegJob &&
                (localAiSegJob.status === "queued" ||
                  localAiSegJob.status === "running" ||
                  localAiSegJob.status === "validating") ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="study-local-ai-cancel-btn"
                    onClick={() => {
                      void client
                        .cancelJob(localAiSegJob.jobId, { workspaceId })
                        .then((cancelled) => {
                          setLocalAiSegJob((prev) =>
                            prev && prev.jobId === localAiSegJob.jobId
                              ? {
                                  ...prev,
                                  status: cancelled.status,
                                  phase: "cancelled",
                                  message: "已请求终止 AI 推理进程树…",
                                }
                              : prev,
                          )
                        })
                        .catch(() => {})
                    }}
                    title="终止后台 AI 推理进程树"
                    className="h-7 border-destructive/40 px-2 text-destructive hover:bg-destructive/10"
                  >
                    取消
                  </Button>
                ) : null}
              </div>
            ) : null}

            {!embedMode && !hasUnifiedAgentSidebar ? (
              <Button
                type="button"
                variant={assistantEnabled ? "default" : "outline"}
                size="xs"
                aria-pressed={assistantEnabled}
                onClick={() => {
                  setAssistantEnabled((prev) => {
                    const next = !prev
                    if (next) {
                      setInspectorCollapsed(false)
                      setInspectorTab("review")
                    }
                    return next
                  })
                }}
                data-testid="studio-assistant-toggle-btn"
                title="切换 Pi 助手任务与审批主机面板"
              >
                <BotIcon data-icon="inline-start" aria-hidden="true" />
                {assistantEnabled ? "关闭助手" : "启用助手"}
              </Button>
            ) : null}

            {!embedMode ? (
              <Button
                type="button"
                variant={!inspectorCollapsed ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={!inspectorCollapsed}
                data-testid="study-inspector-toggle-btn"
                onClick={() => {
                  setInspectorCollapsed((wasCollapsed) => {
                    const nextCollapsed = !wasCollapsed
                    if (!nextCollapsed) {
                      onOpenInspector?.()
                    }
                    return nextCollapsed
                  })
                }}
                title="切换临床检查器（图层 / 定量 3D / 批注 / 草稿）"
                className="relative h-7 gap-1 px-2"
              >
                <LayersIcon className="size-3.5" aria-hidden="true" />
                <span className="hidden xl:inline">检查器</span>
                {commentReviewState.pendingReviewCount > 0 ? (
                  <span className="flex size-4 items-center justify-center rounded-full bg-brand-clay text-[9px] font-bold text-white">
                    {commentReviewState.pendingReviewCount}
                  </span>
                ) : null}
              </Button>
            ) : null}

            {!embedMode && hasUnifiedAgentSidebar ? (
              <Button
                type="button"
                variant={agentSidebarOpen ? "default" : "outline"}
                size="xs"
                aria-pressed={agentSidebarOpen}
                data-testid="header-agent-sidebar-toggle"
                onClick={onToggleAgentSidebar}
                className="h-7 gap-1.5 px-2.5"
              >
                <BotIcon className="size-3.5" aria-hidden="true" />
                <span>AI 助手</span>
                {agentSidebarRunning ? (
                  <span className="size-1.5 animate-pulse rounded-full bg-brand-clay" />
                ) : null}
              </Button>
            ) : null}
          </div>
        </div>

        {/* Live Status Announcement for Assistive Tech (outside toolbar per Modern Web Guidance) */}
        <p role="status" className="sr-only" data-testid="study-live-status">
          {liveAnnouncement || draftState.lastReceiptSummary || ""}
        </p>

        {/* Conflict / Failure Recovery Banner (placed cleanly outside canvas -> zero HUD occlusion!) */}
        {(draftState.commitLifecycle === "conflict" ||
          draftState.commitLifecycle === "retry") &&
        draftState.lastError ? (
          <Alert
            variant={draftState.commitLifecycle === "conflict" ? "default" : "destructive"}
            className={
              draftState.commitLifecycle === "conflict"
                ? "border-amber-500/50 bg-amber-500/10"
                : undefined
            }
            data-testid="commit-recovery-banner"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                <div className="flex flex-col gap-0.5 text-xs">
                  <AlertTitle className="text-xs">
                    {draftState.commitLifecycle === "conflict"
                      ? `版本冲突 (${draftState.lastError.code}) — 已保留未确认预览`
                      : `提交失败待重试 (${draftState.lastError.code}) — 已保留本地预览`}
                  </AlertTitle>
                  <AlertDescription className="text-xs">
                    {draftState.lastError.message}
                    {draftState.lastError.expectedHead && draftState.lastError.latestServerHead
                      ? `（本地基线 ${formatArtifactRef(draftState.lastError.expectedHead)} → 服务端最新 ${formatArtifactRef(draftState.lastError.latestServerHead)}）`
                      : ""}
                  </AlertDescription>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {draftState.commitLifecycle === "conflict" ? (
                  <Button
                    type="button"
                    size="xs"
                    onClick={() => void draftController.rebaseAndRetryPending()}
                    data-testid="commit-rebase-retry-btn"
                  >
                    基于最新修订重试
                  </Button>
                ) : draftState.lastError.retryable ? (
                  <Button
                    type="button"
                    size="xs"
                    onClick={() => void draftController.retryPending()}
                    data-testid="commit-retry-btn"
                  >
                    同键重试
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => draftController.discardPending()}
                  data-agent-confirm="放弃当前未确认的本地草稿编辑预览"
                  data-testid="commit-discard-btn"
                >
                  放弃待提交
                </Button>
              </div>
            </div>
          </Alert>
        ) : null}

        {/* Resumed Unreadable Revision Notice (A4: 403/404 when restoring pinned revision, outside canvas) */}
        {unreadableResumedRevision ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
            data-testid="resume-revision-unreadable-notice"
            data-http-status={String(unreadableResumedRevision.status)}
          >
            <div className="flex items-center gap-2">
              <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>
                无法读取恢复修订{" "}
                <strong className="font-mono">
                  {formatArtifactRef(unreadableResumedRevision.ref)}
                </strong>
                （HTTP {unreadableResumedRevision.status}）：
                {unreadableResumedRevision.message}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {onNavigateCases ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="resume-unreadable-return-directory-btn"
                  onClick={onNavigateCases}
                >
                  返回研究目录
                </Button>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="resume-unreadable-return-project-btn"
                onClick={onReturnToProject}
              >
                返回项目
              </Button>
            </div>
          </div>
        ) : null}

        {/* Resumed Missing Tool Module Notice (A3: falls back cleanly to layers without persisting unknown ID) */}
        {resumedMissingModuleId && !missingModuleNoticeDismissed ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs"
            data-testid="resume-missing-module-notice"
            data-missing-module-id={resumedMissingModuleId}
          >
            <div className="flex items-center gap-2">
              <AlertTriangleIcon className="size-3.5 text-sky-600 dark:text-sky-400" aria-hidden="true" />
              <span>
                上次使用的工具模块{" "}
                <strong className="font-mono">{resumedMissingModuleId}</strong>{" "}
                当前不可用，已回退到默认阅片图层工具。
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setMissingModuleNoticeDismissed(true)}
            >
              知道了
            </Button>
          </div>
        ) : null}

        {/* Study Module Staleness Banner (placed cleanly OUTSIDE #0f1115 canvas -> zero canvas pixel occlusion!) */}
        {activeStudyModuleId &&
        moduleStalenessBanner &&
        moduleStalenessBanner.staleness.isStale &&
        !moduleStalenessBanner.dismissed ? (
          <Alert
            className="border-amber-500/50 bg-amber-500/10 py-2"
            data-testid="study-module-staleness-banner"
            data-stale-count={String(
              moduleStalenessBanner.staleness.staleBindings.length,
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangleIcon
                  className="mt-0.5 size-4 shrink-0 text-amber-600"
                  aria-hidden="true"
                />
                <div className="flex flex-col gap-0.5 text-xs">
                  <AlertTitle className="text-xs">
                    研究模块结果基于旧分割修订（原结果已不可变保留）
                  </AlertTitle>
                  <AlertDescription className="text-[11px]">
                    {moduleStalenessBanner.staleness.staleBindings
                      .map((b) =>
                        b.reason === "missing"
                          ? `${b.roleId} (${formatArtifactRef(b.recordedRef)} 缺失)`
                          : `${b.roleId} (${formatArtifactRef(b.recordedRef)} → ${formatArtifactRef(b.currentRef)})`,
                      )
                      .join("；")}
                  </AlertDescription>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="study-module-keep-old-btn"
                  onClick={moduleStalenessBanner.onKeepHistorical}
                >
                  保留旧结果
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={
                    moduleStalenessBanner.readOnly ||
                    moduleStalenessBanner.isRecomputing
                  }
                  data-testid="study-module-recompute-btn"
                  data-agent-confirm="基于最新分割修订重算研究模块并持久化新记录"
                  onClick={moduleStalenessBanner.onRecomputeWithLatest}
                >
                  {moduleStalenessBanner.isRecomputing
                    ? "重算中…"
                    : "基于新版重算"}
                </Button>
              </div>
            </div>
          </Alert>
        ) : null}

        {/* Resumed Open Draft Head Mismatch Notice (A2: never silently bind/edit @3 while displaying @2) */}
        {isDraftHeadMismatchActive && resumedDraftHeadMismatch ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-1.5 text-xs"
            data-testid="resume-draft-head-mismatch-notice"
            data-saved-head={String(resumedDraftHeadMismatch.savedHeadRevision)}
            data-live-head={String(resumedDraftHeadMismatch.liveHeadRevision)}
          >
            <div className="flex items-center gap-2">
              <AlertTriangleIcon className="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span>
                草稿 <strong className="font-mono">{resumedDraftHeadMismatch.draftId}</strong>{" "}
                的草稿头已从{" "}
                <strong className="font-mono">
                  @{resumedDraftHeadMismatch.savedHeadRevision}
                </strong>{" "}
                更新至{" "}
                <strong className="font-mono">
                  @{resumedDraftHeadMismatch.liveHeadRevision}
                </strong>
                ，已暂停直接写入以避免基于旧视图误编辑。
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="resume-draft-head-switch-btn"
              onClick={() => {
                staleDiffAbortRef.current?.abort()
                setStaleRevisionDiff(null)
                setResumedPinnedSegRef(null)
                setSwitchedLatestSegRef(null)
                setPinnedSceneSegRef(null)
                setStaleBannerDismissed(true)
                setSelectedSegIdPref(resumedDraftHeadMismatch.liveHead.id)
                setDraftHeadMismatchResolved(true)
                setLiveAnnouncement(
                  `已切换至最新草稿头 ${formatArtifactRef(resumedDraftHeadMismatch.liveHead)}`,
                )
              }}
            >
              切换到草稿头 @{resumedDraftHeadMismatch.liveHeadRevision}
            </Button>
          </div>
        ) : null}

        {/* Resumed Non-Open Draft Notice (placed cleanly outside canvas) */}
        {resumedDraftStatusNotice && !resumedDraftNoticeDismissed ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs"
            data-testid="resume-draft-status-notice"
            data-draft-status={resumedDraftStatusNotice.status}
          >
            <div className="flex items-center gap-2">
              <AlertTriangleIcon className="size-3.5 text-sky-600 dark:text-sky-400" aria-hidden="true" />
              <span>
                上次关联草稿 <strong className="font-mono">{resumedDraftStatusNotice.draftId}</strong>{" "}
                {resumedDraftStatusNotice.status === "submitted"
                  ? "已提交审核，当前为只读查看；如需继续编辑请创建新草稿。"
                  : resumedDraftStatusNotice.status === "closed"
                    ? "已关闭，当前为只读查看；如需继续编辑请创建新草稿。"
                    : "已不存在，当前已切换为只读查看基线。"}
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setResumedDraftNoticeDismissed(true)}
            >
              知道了
            </Button>
          </div>
        ) : null}

        {/* Cross-Revision Stale Resume Banner (B3: opens @2 first, placed cleanly OUTSIDE canvas!) */}
        {initialStaleResume && !staleBannerDismissed && resumedPinnedSegRef ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-1.5 text-xs"
            data-testid="stale-revision-resume-banner"
          >
            <div className="flex items-center gap-2">
              <HistoryIcon className="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span>
                当前正在查看修订{" "}
                <strong className="font-mono">@{initialStaleResume.pinnedRef.revision}</strong>
                ，已有更新修订{" "}
                <strong className="font-mono">@{initialStaleResume.latestRef.revision}</strong>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={staleRevisionDiff?.loading === true}
                onClick={() => void handleOpenStaleRevisionDiff()}
                data-testid="stale-revision-diff-btn"
              >
                {staleRevisionDiff?.loading ? "加载差异中…" : "查看差异"}
              </Button>
              <Button
                type="button"
                size="xs"
                onClick={handleSwitchToLatestRevision}
                data-testid="stale-revision-switch-latest-btn"
              >
                切换到 @{initialStaleResume.latestRef.revision}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={handleKeepPinnedRevision}
                data-testid="stale-revision-keep-btn"
              >
                继续使用 @{initialStaleResume.pinnedRef.revision}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Cross-Revision Diff Comparison Strip (outside canvas) */}
        {staleRevisionDiff ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs"
            data-testid="stale-revision-diff-panel"
          >
            <div className="flex flex-wrap items-center gap-2">
              <GitBranchIcon className="size-3.5 text-sky-600 dark:text-sky-400" aria-hidden="true" />
              <span className="font-medium">
                修订差异对照：
                <strong className="font-mono">
                  {formatArtifactRef(staleRevisionDiff.from)} → {formatArtifactRef(staleRevisionDiff.to)}
                </strong>
              </span>
              {staleRevisionDiff.loading ? (
                <span className="text-muted-foreground">正在计算差异…</span>
              ) : staleRevisionDiff.error ? (
                <span className="text-destructive">{staleRevisionDiff.error}</span>
              ) : staleRevisionDiff.result ? (
                <span className="font-mono text-[11px] text-muted-foreground">
                  变更切片 {staleRevisionDiff.changedSlices.length} 层 · 新增 +
                  {staleRevisionDiff.result.totals.addedVoxels} / 移除 -
                  {staleRevisionDiff.result.totals.removedVoxels} 体素
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              {staleRevisionDiff.changedSlices.slice(0, 4).map((z) => (
                <Button
                  key={z}
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-5 px-1.5 font-mono text-[10px]"
                  onClick={() => {
                    const nextVoxel = withSliceIndexForPlane(
                      study.regularGrid,
                      crosshairVoxelRef.current,
                      "axial",
                      z,
                    )
                    setActivePlane("axial")
                    setCrosshairVoxel(nextVoxel)
                    onSliceChange(study.projectId, study.volumeRef.id, nextVoxel[2])
                  }}
                >
                  Z={z + 1}
                </Button>
              ))}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="stale-revision-diff-close-btn"
                onClick={() => {
                  staleDiffAbortRef.current?.abort()
                  setStaleRevisionDiff(null)
                }}
              >
                关闭对比
              </Button>
            </div>
          </div>
        ) : null}

        {/* Historical Linked Baseline Notice when switched to newer revision (@3) with @2-bound measurements/surfaces */}
        {resumedLinkedBaselineIsHistorical && resumedBaselineSegRef ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-1.5 text-xs"
            data-testid="resumed-historical-artifacts-strip"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className="h-4 border-amber-500/60 bg-amber-500/20 px-1.5 text-[10px] text-amber-800 dark:text-amber-300"
                data-testid="historical-revision-badge"
              >
                历史版本
              </Badge>
              <span>
                以下关联成果仍基于旧修订{" "}
                <strong className="font-mono">{formatArtifactRef(resumedBaselineSegRef)}</strong>：
                {resumedLinkedMeasurementRefs.length > 0
                  ? ` 测量 ${resumedLinkedMeasurementRefs.map(formatArtifactRef).join(", ")}`
                  : ""}
                {resumedLinkedMeshRefs.length > 0
                  ? ` 3D 表面 ${resumedLinkedMeshRefs.map(formatArtifactRef).join(", ")}`
                  : ""}
              </span>
            </div>
          </div>
        ) : null}

        {/* Reopened Historical Scene Banner (if viewing pinned older revision from Scene without mutating live draft) */}
        {pinnedSceneSegRef && spatialState.activeSceneRestoredInfo ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-1.5 text-xs"
            data-testid="pinned-scene-revision-banner"
          >
            <div className="flex items-center gap-2">
              <HistoryIcon className="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span>
                正在查看已恢复场景「{spatialState.activeSceneRestoredInfo.name}」的固定修订{" "}
                <strong className="font-mono">{formatArtifactRef(pinnedSceneSegRef)}</strong>
                （历史版本；当前草稿仍为{" "}
                <strong className="font-mono">
                  {effectiveSegRef ? formatArtifactRef(effectiveSegRef) : "—"}
                </strong>
                ）
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                setPinnedSceneSegRef(null)
                void spatialController.inspectMeshRecord(null)
              }}
              data-testid="pinned-scene-return-live-btn"
            >
              返回当前修订
            </Button>
          </div>
        ) : null}

        {/* B5 Calm Empty-Prediction Notice (placed cleanly OUTSIDE medical canvas -> zero occlusion!) */}
        {lastAiRunOutcome &&
        lastAiRunOutcome.predictionStatus === "empty" &&
        !emptyPredictionBannerDismissed ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-1.5 text-xs"
            data-testid="ai-empty-prediction-banner"
            data-model-id={lastAiRunOutcome.modelId}
            data-prediction-status={lastAiRunOutcome.predictionStatus}
          >
            <div className="flex flex-wrap items-center gap-2">
              <AlertTriangleIcon
                className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                aria-hidden="true"
              />
              <span className="font-medium text-foreground">
                AI {lastAiRunOutcome.displayName} 未检出病灶 · 已记录来源
              </span>
              <span className="font-mono text-[10.5px] text-muted-foreground">
                {formatArtifactRef(lastAiRunOutcome.segmentationRef)}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="ai-empty-try-591-chip"
                onClick={() => {
                  setLocalAiInitialModelId("liver_lesions")
                  setLocalAiSegOpen(true)
                }}
              >
                尝试 591 病灶模型
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="ai-empty-compare-chip"
                onClick={() => {
                  setInspectorCollapsed(false)
                  setInspectorTab("layers")
                  setComparisonPopoverOpen(true)
                }}
              >
                叠加对比
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isReadOnly || isCreatingDraft}
                data-testid="ai-empty-create-draft-chip"
                onClick={() => {
                  void handleCreateDraft(lastAiRunOutcome.segmentationRef)
                }}
              >
                新建草稿
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label="关闭空检出提示"
                onClick={() => setEmptyPredictionBannerDismissed(true)}
              >
                知道了
              </Button>
            </div>
          </div>
        ) : null}

        {/* Persistent Multi-Model Comparison Strip OUTSIDE canvas when comparison segs are pinned */}
        {pinnedComparisonSegs.length > 0 && !commentReviewState.activeReviewDiff ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs"
            data-testid="multi-model-comparison-strip"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-foreground">
                多模型对比 ({pinnedComparisonSegs.length}/2)
              </span>
              {comparisonMetricsList.map((m) => (
                <span
                  key={m.comparedRef.id}
                  data-testid={`comparison-strip-metric-${m.comparedRef.id}`}
                  className="inline-flex items-center gap-1.5 rounded bg-background/80 px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                >
                  <strong className="font-sans font-medium text-foreground">
                    {m.comparedLabel}
                  </strong>
                  <span>
                    Dice{" "}
                    {m.unionDice !== null
                      ? m.unionDice.toFixed(3)
                      : m.sliceBothEmpty
                        ? "本层均无标注"
                        : "—"}
                  </span>
                  <span>
                    Δ{m.volumeDeltaMl >= 0 ? "+" : ""}
                    {m.volumeDeltaMl.toFixed(2)} mL
                  </span>
                  <span>
                    漏检 {m.missedConnectedComponents !== null ? m.missedConnectedComponents : "—"}
                  </span>
                </span>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant={comparisonSideBySide ? "default" : "outline"}
                data-testid="comparison-side-by-side-toggle"
                onClick={() => setComparisonSideBySide((v) => !v)}
              >
                <Columns2Icon className="mr-1 size-3" aria-hidden="true" />
                {comparisonSideBySide ? "切换叠加视图" : "同步并排对比"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setPinnedComparisonIds([])
                  setComparisonSideBySide(false)
                }}
              >
                退出对比
              </Button>
            </div>
          </div>
        ) : null}

        {/* MS-45/MS-46 Review Diff Banner (rendered cleanly outside medical canvas when viewing candidate diff!) */}
        {commentReviewState.activeReviewDiff ? (
          <ReviewDiffBanner
            activeDiff={commentReviewState.activeReviewDiff}
            busy={commentReviewState.busyActionKey !== null}
            actionDiagnostic={commentReviewState.reviewActionDiagnostic}
            feedbackMessage={commentReviewState.feedbackMessage}
            onChangeViewLayout={(layout) => {
              commentReviewController.setDiffViewLayout(layout)
              setLiveAnnouncement(
                layout === "side-by-side"
                  ? "已切换至同步并排比较视图（左基线 / 右候选）"
                  : "已切换至单层差异叠加视图",
              )
            }}
            onChangeOverlayMode={(mode) => {
              commentReviewController.setSpacePeekingBaseline(false)
              commentReviewController.setDiffOverlayMode(mode)
            }}
            onToggleSpacePeek={(peeking) =>
              commentReviewController.setSpacePeekingBaseline(peeking)
            }
            onJumpToSlice={(z) => {
              const nextVoxel = withSliceIndexForPlane(
                study.regularGrid,
                crosshairVoxel,
                "axial",
                z,
              )
              setActivePlane("axial")
              setCrosshairVoxel(nextVoxel)
              commentReviewController.setActiveDiffSlice(z)
              onSliceChange(study.projectId, study.volumeRef.id, nextVoxel[2])
              const active = commentReviewController.getState().activeReviewDiff
              if (active) {
                for (const seg of active.item.allSegments) {
                  void volumeStore.ensureAxialMaskSlice(
                    active.item.review.comparisonBaseline,
                    seg.segmentId,
                    z,
                  )
                  void volumeStore.ensureAxialMaskSlice(
                    active.item.review.candidate,
                    seg.segmentId,
                    z,
                  )
                }
              }
            }}
            onReturnToPreviousView={() => {
              const saved = commentReviewController.closeReviewDiff()
              restoreSavedViewportSnapshot(saved)
            }}
            onApprove={(reviewId, reason) =>
              commentReviewController.approveReview(reviewId, reason)
            }
            onReject={(reviewId, reason) =>
              commentReviewController.rejectReview(reviewId, reason)
            }
            onRecompare={(reviewId) => {
              void commentReviewController.recompareStaleReview(reviewId)
            }}
            onAdoptToDraft={(reviewId, options) => {
              void commentReviewController
                .adoptReviewToDraft(reviewId, options)
                .then((adopted) => {
                  if (adopted) {
                    commentReviewController.closeReviewDiff({ silent: true })
                  }
                })
            }}
            onOpenConnection={onUnauthorized}
          />
        ) : null}

        {/* Main Neutral Dark Medical Canvas Container (#0F1115) */}
        <div
          className="flex min-h-[480px] flex-1 flex-col overflow-hidden rounded-xl border border-medical-canvas-border bg-medical-canvas text-medical-canvas-fg"
          data-testid="medical-canvas"
          data-project-id={study.projectId}
          data-volume-id={study.volumeRef.id}
        >
          {/* Compact 32px In-Canvas Dark Utility Strip (Status + Overlay + Contextual Brush + W/L + Zoom) */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-medical-canvas-border bg-medical-canvas-elevated px-3 py-1 text-xs">
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-medical-canvas-muted">
              <span
                data-testid={storeSnap.firstSliceReady ? "canvas-loaded-scope" : "canvas-source-ref"}
                data-project-id={study.projectId}
                data-volume-ref={formatArtifactRef(study.volumeRef)}
              >
                {formatArtifactRef(study.volumeRef)}
              </span>
              <span>·</span>
              <span data-testid="canvas-hydration-status">
                {storeSnap.volumeReady
                  ? `3D MPR 就绪 (${storeSnap.totalSlices}层)`
                  : `加载切片 ${storeSnap.hydratedSlices}/${storeSnap.totalSlices}`}
              </span>
              {draftState.lastReceiptSummary ? (
                <>
                  <span>·</span>
                  <span
                    className="text-emerald-400"
                    data-testid="canvas-last-receipt"
                  >
                    {draftState.lastReceiptSummary}
                  </span>
                </>
              ) : null}

              {/* Contextual Physical Brush Radius Slider (ONLY visible while painting/erasing, or in standalone unit tests!) */}
              {activeTool === "brush" || activeTool === "erase" || !hasUnifiedAgentSidebar ? (
                <div
                  role="group"
                  aria-label="画笔物理半径"
                  className="ml-1 flex items-center gap-1 rounded-md border border-medical-canvas-border bg-white/5 px-1.5 py-0.5 text-medical-canvas-fg"
                >
                  <button
                    type="button"
                    aria-label="减小画笔半径"
                    data-testid="brush-radius-dec-btn"
                    title="减小半径 ([)"
                    onClick={() =>
                      setBrushRadiusMm((r) => Math.max(1, Math.round((r - 1) * 10) / 10))
                    }
                    className="rounded p-0.5 hover:bg-white/10"
                  >
                    <MinusIcon className="size-3" aria-hidden="true" />
                  </button>
                  <input
                    type="range"
                    min={1}
                    max={30}
                    step={0.5}
                    value={brushRadiusMm}
                    aria-label="画笔物理半径（毫米）"
                    data-testid="brush-radius-slider"
                    onChange={(e) => setBrushRadiusMm(Number(e.target.value))}
                    className="h-1 w-14 cursor-pointer accent-brand-clay"
                  />
                  <button
                    type="button"
                    aria-label="增大画笔半径"
                    data-testid="brush-radius-inc-btn"
                    title="增大半径 (])"
                    onClick={() =>
                      setBrushRadiusMm((r) => Math.min(50, Math.round((r + 1) * 10) / 10))
                    }
                    className="rounded p-0.5 hover:bg-white/10"
                  >
                    <PlusIcon className="size-3" aria-hidden="true" />
                  </button>
                  <span
                    className="min-w-[38px] text-right font-mono text-[10px]"
                    data-testid="brush-radius-readout"
                  >
                    {brushRadiusMm.toFixed(1)}mm
                  </span>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {studyWindowPresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`wl-preset-${preset.id}`}
                  onClick={() => {
                    handleViewportWindowLevelChange(preset.width, preset.level)
                  }}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    activePresetId === preset.id
                      ? "bg-brand-clay text-white"
                      : "bg-white/5 text-medical-canvas-muted hover:bg-white/10 hover:text-medical-canvas-fg"
                  }`}
                >
                  {preset.label}
                </button>
              ))}
              {activeSeg ? (
                <>
                  <button
                    type="button"
                    onClick={cycleOverlayRenderMode}
                    data-testid="toolbar-overlay-mode-btn"
                    title="切换叠加样式：轮廓+填充 / 纯净灰阶·仅轮廓 / 色块填充"
                    className="ml-1 inline-flex items-center gap-1 rounded-md border border-medical-canvas-border bg-white/5 px-2 py-0.5 text-[11px] font-medium text-medical-canvas-fg hover:bg-white/10"
                  >
                    {showOverlay ? overlayModeLabel : "已隐藏"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowOverlay((v) => !v)}
                    data-testid="canvas-toggle-overlay"
                    aria-label="开关分割叠加"
                    title="显示/隐藏分割叠加"
                    className="inline-flex items-center gap-1 rounded-md border border-medical-canvas-border bg-white/5 px-1.5 py-0.5 text-[11px] font-medium text-medical-canvas-fg hover:bg-white/10"
                  >
                    {showOverlay ? (
                      <EyeIcon className="size-3" aria-hidden="true" />
                    ) : (
                      <EyeOffIcon className="size-3" aria-hidden="true" />
                    )}
                  </button>
                </>
              ) : null}

              <span className="mx-1 h-3.5 w-px bg-medical-canvas-border" />

              {/* Compact Zoom & Reset inside Canvas Utility Strip */}
              <div className="flex items-center gap-0.5 font-mono text-[10.5px] text-medical-canvas-muted">
                <button
                  type="button"
                  onClick={() =>
                    handleViewportZoomChange(
                      Math.max(0.25, Math.round(zoomRef.current * 0.8 * 100) / 100),
                    )
                  }
                  data-testid="zoom-out-btn"
                  title="缩小 (-)"
                  className="rounded px-1.5 py-0.5 hover:bg-white/10 hover:text-white"
                >
                  -
                </button>
                <span className="min-w-[36px] text-center text-medical-canvas-fg" data-testid="zoom-readout">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  onClick={() =>
                    handleViewportZoomChange(
                      Math.min(8, Math.round(zoomRef.current * 1.25 * 100) / 100),
                    )
                  }
                  data-testid="zoom-in-btn"
                  title="放大 (+)"
                  className="rounded px-1.5 py-0.5 hover:bg-white/10 hover:text-white"
                >
                  +
                </button>
                <button
                  type="button"
                  aria-label="重置缩放和平移"
                  title="重置视图 (0)"
                  data-testid="view-reset-btn"
                  onClick={() => {
                    handleViewportZoomChange(1)
                    handleViewportPanChange([0, 0])
                  }}
                  className="rounded p-1 hover:bg-white/10 hover:text-white"
                >
                  <RotateCcwIcon className="size-3" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          {/* Viewport Stage: Default 3-Plane Orthogonal MPR OR Single-Slice + Continuous Slice-Strip Refinement */}
          {storeSnap.error ? (
            <div
              className="flex flex-1 items-center justify-center bg-medical-canvas p-6"
              data-testid="canvas-error"
            >
              <Alert variant="destructive" className="max-w-md bg-background text-foreground">
                <div className="flex items-center gap-2">
                  <AlertTriangleIcon className="size-4 text-destructive" />
                  <AlertTitle>切片读取失败</AlertTitle>
                </div>
                <AlertDescription className="mt-1">
                  {toStudioDiagnosticError(storeSnap.error, "无法从 Core 读取影像切片。").message}
                </AlertDescription>
                <div className="mt-3 flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void volumeStore.startHydration(crosshairVoxel[2])}
                    data-testid="canvas-retry-btn"
                  >
                    重试加载
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onReturnToProject}
                    data-testid="canvas-return-project-btn"
                  >
                    返回项目
                  </Button>
                </div>
              </Alert>
            </div>
          ) : isReviewSideBySideActive && commentReviewState.activeReviewDiff ? (
            <div
              className="grid min-h-[320px] flex-1 grid-cols-1 gap-2 p-2 md:grid-cols-2"
              data-testid="review-side-by-side-stage"
              data-review-id={commentReviewState.activeReviewDiff.reviewId}
              data-sync-slice={String(crosshairVoxel[2])}
              data-sync-zoom={zoom.toFixed(2)}
              data-sync-pan-x={String(pan[0])}
              data-sync-pan-y={String(pan[1])}
              data-sync-wl={`${windowWidth}/${windowLevel}`}
            >
              <div className="flex min-h-[260px] flex-col gap-1">
                <MedicalMprViewport
                  store={volumeStore}
                  plane="axial"
                  isPrimary
                  activeTool={activeTool}
                  crosshairVoxel={crosshairVoxel}
                  zoom={zoom}
                  pan={pan}
                  windowWidth={windowWidth}
                  windowLevel={windowLevel}
                  modality={study.modality}
                  intensityUnit={study.intensityUnit}
                  brushRadiusMm={brushRadiusMm}
                  segmentationRef={displayedSegRef}
                  selectedSegmentId={selectedSegmentId}
                  segmentLayers={segmentLayers}
                  showOverlay={showOverlay}
                  canEdit={false}
                  disableEditing
                  unconfirmedPreviews={draftState.unconfirmedPreviews}
                  pendingContour={draftState.pendingContour}
                  activeContourPoints={EMPTY_VEC2_LIST}
                  reviewDiffOverlay={sideBySideBaselineOverlaySpec}
                  storeRevision={storeRevision}
                  viewportRevision={viewportRevision}
                  testIdOverride="review-sbs-baseline-viewport"
                  canvasTestIdOverride="review-sbs-baseline-canvas"
                  paneTitleBadge={`基线修订 Baseline · ${formatArtifactRef(commentReviewState.activeReviewDiff.item.review.comparisonBaseline)}`}
                  onActivatePlane={setActivePlane}
                  onCrosshairChange={updateCrosshair}
                  onSliceStep={stepPlaneSlice}
                  onZoomChange={handleViewportZoomChange}
                  onPanChange={handleViewportPanChange}
                  onWindowLevelChange={handleViewportWindowLevelChange}
                  onManualInteractionStart={(reason) => {
                    collabController.handleManualUserInteraction(reason)
                  }}
                  onRegisterRenderLayerCapture={handleRegisterRenderLayerCapture}
                />
              </div>
              <div className="flex min-h-[260px] flex-col gap-1">
                <MedicalMprViewport
                  store={volumeStore}
                  plane="axial"
                  isPrimary={false}
                  activeTool={activeTool}
                  crosshairVoxel={crosshairVoxel}
                  zoom={zoom}
                  pan={pan}
                  windowWidth={windowWidth}
                  windowLevel={windowLevel}
                  modality={study.modality}
                  intensityUnit={study.intensityUnit}
                  brushRadiusMm={brushRadiusMm}
                  segmentationRef={displayedSegRef}
                  selectedSegmentId={selectedSegmentId}
                  segmentLayers={segmentLayers}
                  showOverlay={showOverlay}
                  canEdit={false}
                  disableEditing
                  unconfirmedPreviews={draftState.unconfirmedPreviews}
                  pendingContour={draftState.pendingContour}
                  activeContourPoints={EMPTY_VEC2_LIST}
                  reviewDiffOverlay={sideBySideCandidateOverlaySpec}
                  storeRevision={storeRevision}
                  viewportRevision={viewportRevision}
                  testIdOverride="review-sbs-candidate-viewport"
                  canvasTestIdOverride="review-sbs-candidate-canvas"
                  paneTitleBadge={`候选修订 Candidate · ${formatArtifactRef(commentReviewState.activeReviewDiff.item.review.candidate)}`}
                  onActivatePlane={setActivePlane}
                  onCrosshairChange={updateCrosshair}
                  onSliceStep={stepPlaneSlice}
                  onZoomChange={handleViewportZoomChange}
                  onPanChange={handleViewportPanChange}
                  onWindowLevelChange={handleViewportWindowLevelChange}
                  onManualInteractionStart={(reason) => {
                    collabController.handleManualUserInteraction(reason)
                  }}
                />
              </div>
            </div>
          ) : comparisonSideBySide && pinnedComparisonSegs.length > 0 && activeSeg ? (
            <div
              className="grid min-h-[320px] flex-1 grid-cols-1 gap-2 p-2 md:grid-cols-2"
              data-testid="comparison-side-by-side-stage"
              data-primary-seg={activeSeg.ref.id}
              data-compared-seg={pinnedComparisonSegs[0]!.ref.id}
              data-sync-slice={String(crosshairVoxel[2])}
              data-sync-zoom={zoom.toFixed(2)}
            >
              <div className="flex min-h-[260px] flex-col gap-1">
                <MedicalMprViewport
                  store={volumeStore}
                  plane={activePlane}
                  isPrimary
                  activeTool={activeTool}
                  crosshairVoxel={crosshairVoxel}
                  zoom={zoom}
                  pan={pan}
                  windowWidth={windowWidth}
                  windowLevel={windowLevel}
                  modality={study.modality}
                  intensityUnit={study.intensityUnit}
                  brushRadiusMm={brushRadiusMm}
                  segmentationRef={displayedSegRef}
                  selectedSegmentId={selectedSegmentId}
                  segmentLayers={segmentLayers}
                  showOverlay={showOverlay}
                  overlayRenderMode={overlayRenderMode}
                  canEdit={false}
                  disableEditing
                  unconfirmedPreviews={draftState.unconfirmedPreviews}
                  pendingContour={draftState.pendingContour}
                  activeContourPoints={EMPTY_VEC2_LIST}
                  storeRevision={storeRevision}
                  viewportRevision={viewportRevision}
                  testIdOverride="comparison-sbs-primary-viewport"
                  canvasTestIdOverride="comparison-sbs-primary-canvas"
                  paneTitleBadge={`主层 · ${activeSeg.name}`}
                  onActivatePlane={setActivePlane}
                  onCrosshairChange={updateCrosshair}
                  onSliceStep={stepPlaneSlice}
                  onZoomChange={handleViewportZoomChange}
                  onPanChange={handleViewportPanChange}
                  onWindowLevelChange={handleViewportWindowLevelChange}
                  onRegisterRenderLayerCapture={handleRegisterRenderLayerCapture}
                />
              </div>
              <div className="flex min-h-[260px] flex-col gap-1">
                <MedicalMprViewport
                  store={volumeStore}
                  plane={activePlane}
                  isPrimary={false}
                  activeTool={activeTool}
                  crosshairVoxel={crosshairVoxel}
                  zoom={zoom}
                  pan={pan}
                  windowWidth={windowWidth}
                  windowLevel={windowLevel}
                  modality={study.modality}
                  intensityUnit={study.intensityUnit}
                  brushRadiusMm={brushRadiusMm}
                  segmentationRef={pinnedComparisonSegs[0]!.ref}
                  selectedSegmentId={pinnedComparisonSegs[0]!.segments[0]?.segmentId ?? null}
                  segmentLayers={pinnedComparisonSegs[0]!.segments.map((s, idx) => ({
                    segmentId: s.segmentId,
                    segmentNumber: s.segmentNumber,
                    label: s.label,
                    visible: true,
                    opacity: 0.72,
                    colorRgb: getSegmentColorRgb(s.segmentNumber, idx),
                  }))}
                  showOverlay={showOverlay}
                  overlayRenderMode={overlayRenderMode}
                  canEdit={false}
                  disableEditing
                  unconfirmedPreviews={[]}
                  pendingContour={null}
                  activeContourPoints={EMPTY_VEC2_LIST}
                  storeRevision={storeRevision}
                  viewportRevision={viewportRevision}
                  testIdOverride="comparison-sbs-compared-viewport"
                  canvasTestIdOverride="comparison-sbs-compared-canvas"
                  paneTitleBadge={`对比 · ${pinnedComparisonSegs[0]!.name}`}
                  onActivatePlane={setActivePlane}
                  onCrosshairChange={updateCrosshair}
                  onSliceStep={stepPlaneSlice}
                  onZoomChange={handleViewportZoomChange}
                  onPanChange={handleViewportPanChange}
                  onWindowLevelChange={handleViewportWindowLevelChange}
                />
              </div>
            </div>
          ) : viewMode === "mpr" && hangingLayout === "3d-full" ? (
            <div className="flex min-h-[320px] flex-1 p-2" data-testid="mpr-3plane-grid">
              {renderSurface3DPanel()}
            </div>
          ) : viewMode === "mpr" && hangingLayout === "focus" ? (
            <div
              className="grid min-h-0 flex-1 grid-cols-1 gap-2 p-2 md:grid-cols-2 md:grid-rows-2"
              data-testid="mpr-3plane-grid"
            >
              <div className="flex min-h-[220px]">{renderSurface3DPanel()}</div>
              <div className="flex min-h-[220px]">{renderMprViewport("axial", true, 2.2)}</div>
              <div className="flex min-h-[220px]">{renderMprViewport("coronal", false, 2.2)}</div>
              <div className="flex min-h-[220px]">{renderMprViewport("sagittal", false, 2.2)}</div>
            </div>
          ) : viewMode === "mpr" ? (
            <div
              className={
                show3DPanel
                  ? "grid min-h-0 flex-1 grid-cols-1 gap-2 p-2 md:grid-cols-2 md:grid-rows-2"
                  : "grid min-h-0 flex-1 grid-cols-1 gap-2 p-2 md:grid-cols-12"
              }
              data-testid="mpr-3plane-grid"
            >
              <div className={show3DPanel ? "flex min-h-[220px]" : "flex min-h-[300px] md:col-span-7"}>
                {renderMprViewport("axial", true)}
              </div>

              {show3DPanel ? (
                <>
                  <div className="flex min-h-[220px]">{renderMprViewport("coronal")}</div>
                  <div className="flex min-h-[220px]">{renderMprViewport("sagittal")}</div>
                  <div className="flex min-h-[220px]">{renderSurface3DPanel()}</div>
                </>
              ) : (
                <div className="flex min-h-0 flex-col gap-2 md:col-span-5">
                  {renderMprViewport("coronal")}
                  {renderMprViewport("sagittal")}
                </div>
              )}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col" data-testid="single-slice-refine-view">
              <div
                className={
                  show3DPanel
                    ? "grid min-h-[320px] flex-1 grid-cols-1 gap-2 p-2 md:grid-cols-12"
                    : "flex min-h-[320px] flex-1 p-2"
                }
              >
                <div className={show3DPanel ? "flex min-h-[280px] md:col-span-8" : "flex min-h-[280px] flex-1"}>
                  {renderMprViewport(activePlane, true)}
                </div>
                {show3DPanel ? (
                  <div className="flex min-h-[220px] md:col-span-4">{renderSurface3DPanel()}</div>
                ) : null}
              </div>

              <ContinuousSliceStrip
                store={volumeStore}
                plane={activePlane}
                currentSlice={activePlaneSlice}
                sliceCount={activePlaneDesc.sliceCount}
                windowWidth={windowWidth}
                windowLevel={windowLevel}
                segmentationRef={displayedSegRef}
                segmentLayers={segmentLayers}
                showOverlay={showOverlay}
                storeRevision={storeRevision}
                onSelectSlice={(nextSlice) => {
                  const nextVoxel = withSliceIndexForPlane(
                    study.regularGrid,
                    crosshairVoxel,
                    activePlane,
                    nextSlice,
                  )
                  updateCrosshair(nextVoxel)
                }}
              />
            </div>
          )}

          {/* Bottom Slice Navigation Bar (preserves MS-24 testids!) */}
          <div className="flex items-center gap-3 border-t border-medical-canvas-border bg-medical-canvas-elevated px-4 py-2 text-xs">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={activePlaneSlice <= 0}
              aria-label="上一层"
              data-testid="slice-prev-btn"
              className="text-medical-canvas-fg hover:bg-white/10 hover:text-white"
              onClick={() => stepPlaneSlice(activePlane, -1)}
            >
              <ChevronLeftIcon />
            </Button>

            <input
              type="range"
              min={0}
              max={Math.max(0, activePlaneDesc.sliceCount - 1)}
              value={activePlaneSlice}
              aria-label="当前平面切片层号"
              data-testid="slice-slider"
              onChange={(event) => {
                const nextVoxel = withSliceIndexForPlane(
                  study.regularGrid,
                  crosshairVoxel,
                  activePlane,
                  Number(event.target.value),
                )
                updateCrosshair(nextVoxel)
              }}
              className="h-1.5 flex-1 cursor-pointer accent-brand-clay"
            />

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={activePlaneSlice >= activePlaneDesc.sliceCount - 1}
              aria-label="下一层"
              data-testid="slice-next-btn"
              className="text-medical-canvas-fg hover:bg-white/10 hover:text-white"
              onClick={() => stepPlaneSlice(activePlane, 1)}
            >
              <ChevronRightIcon />
            </Button>

            <span
              className="min-w-[108px] text-right font-mono text-medical-canvas-fg"
              data-testid="slice-indicator"
            >
              层 {activePlaneSlice + 1} / {activePlaneDesc.sliceCount}
            </span>
          </div>
        </div>
      </div>

      {/* Sleek 328px Right Clinical Inspector (Zero Vertical Icon Rail, Compact 4-Segment Horizontal Tabs, 0px when collapsed!) */}
      {!inspectorCollapsed || hasUnifiedAgentSidebar ? (
      <aside
        className={
          inspectorCollapsed
            ? "hidden"
            : "flex w-full shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground lg:w-[328px]"
        }
        data-testid="study-inspector"
      >
        {/* Compact 4-Segment Horizontal Tab Bar OR Active Specialty Study Module Header (Zero New Sidebar!) */}
        <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-border px-2.5 py-2">
          {activeStudyModuleManifest ? (
            <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <CalculatorIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span className="truncate text-xs font-semibold text-foreground">
                  {activeStudyModuleManifest.title}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="inspector-study-module-exit-btn"
                onClick={handleExitStudyModule}
                className="h-6 px-2 text-[11px]"
              >
                退出模块
              </Button>
            </div>
          ) : (
          <div
            role="tablist"
            aria-label="检查器功能切换"
            className="grid flex-1 grid-cols-4 gap-0.5 rounded-lg bg-muted/70 p-0.5 text-[11px]"
          >
            {(
              [
                { id: "layers" as const, label: "图层", title: "图层与显示操控", badge: 0 },
                { id: "analysis" as const, label: "测量与 3D", title: "距离测量、几何算子、定量体积与 3D 表面", badge: 0 },
                {
                  id: "review" as const,
                  label: "批注",
                  title: "批注与审核队列",
                  badge: commentReviewState.pendingReviewCount,
                },
                { id: "drafts" as const, label: "草稿", title: "草稿、场景与元数据", badge: 0 },
              ] as const
            ).map((tab) => {
              const active = inspectorTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={tab.title}
                  title={tab.title}
                  data-testid={`inspector-rail-tab-${tab.id}`}
                  onClick={() => {
                    setInspectorTab(tab.id)
                  }}
                  className={`relative flex items-center justify-center gap-1 rounded-md py-1 font-medium transition-colors ${
                    active
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <span className="truncate">{tab.label}</span>
                  {tab.badge > 0 ? (
                    <span className="flex size-3.5 items-center justify-center rounded-full bg-brand-clay text-[8.5px] font-bold text-white">
                      {tab.badge}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="收起右侧检查栏"
            title="收起检查栏"
            onClick={() => setInspectorCollapsed(true)}
          >
            <PanelRightCloseIcon className="size-3.5" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3">

        {/* Lazy On-Demand Specialty Study Module Panel (replaces generic inspector tabs cleanly, zero new column!) */}
        {activeStudyModuleId === "liver.remnant-ab" ? (
          <StudyModuleErrorBoundary
            key={`${study.projectId}:${study.volumeRef.id}:${activeStudyModuleId}`}
            moduleId={activeStudyModuleId}
            onExitModule={handleExitStudyModule}
          >
            <React.Suspense
              fallback={
                <div
                  className="flex items-center gap-2 py-6 text-xs text-muted-foreground"
                  data-testid="study-module-lazy-fallback"
                >
                  <RefreshCwIcon className="size-3.5 animate-spin" aria-hidden="true" />
                  正在按需加载研究模块…
                </div>
              }
            >
              <LazyLiverRemnantModulePanel
                key={`${study.projectId}:${study.volumeRef.id}`}
                client={client}
                workspaceId={workspaceId}
                study={study}
                activeSegmentationRef={displayedSegRef ?? effectiveSegRef}
                crosshairVoxel={crosshairVoxel}
                readOnly={isReadOnly}
                currentHeads={studyModuleCurrentHeads}
                onResectionPlanePreviewChange={setModuleResectionPlanePreview}
                onStalenessStateChange={setModuleStalenessBanner}
                onRunCompleted={handleStudyModuleRunCompleted}
              />
            </React.Suspense>
          </StudyModuleErrorBoundary>
        ) : null}

        <div className={activeStudyModuleId ? "hidden" : "flex flex-col"}>
        {/* TAB 3: Collaboration, Spatial Comments, Review Queue & Pi Assistant Runtime (kept mounted via CSS hidden for test parity!) */}
        <div className={inspectorTab === "review" ? "flex flex-col gap-3.5" : "hidden"}>
        {/* MS-67 (SDK-01.b) & MS-68 (PI-01) Optional Shared Assistant Host Panel — strictly lazy-mounted ONLY when user enables assistant */}
        {assistantEnabled ? (
          <StudioAssistantHostPanel
            workspaceId={workspaceId}
            projectId={study.projectId}
            studyName={study.name}
            volumeRefLabel={formatArtifactRef(study.volumeRef)}
            segmentationRefLabel={
              effectiveSegRef ? formatArtifactRef(effectiveSegRef) : null
            }
            approvedHeadLabel={
              draftState.approvedHead
                ? formatArtifactRef(draftState.approvedHead)
                : null
            }
            activeSliceIndex={crosshairVoxel[2]}
            reducedMotion={presenceState.reducedMotion}
            client={client}
            volumeRef={study.volumeRef}
            segmentationRef={effectiveSegRef}
            viewSessionId={viewSessionId}
            onAuthorizationEpochChange={(nextEpoch) => {
              piAuthorizationEpochRef.current = nextEpoch
            }}
            liveUiAdapter={{
              getBinding: () => {
                const st = collabController.getState()
                return {
                  connected: st.sessionConnected,
                  sessionId: viewSessionId,
                  workspaceId,
                  projectId: study.projectId,
                  authorizationEpoch: piAuthorizationEpochRef.current,
                  activeViewportId: st.userView.viewportId,
                  isUserDrawing: st.isActivelyDrawing,
                }
              },
              getViewState: () => {
                const st = collabController.getState()
                const uv = st.userView
                return {
                  sessionId: viewSessionId,
                  workspaceId,
                  projectId: study.projectId,
                  activeViewportId: uv.viewportId,
                  plane: uv.plane,
                  sliceIndex: uv.sliceIndex,
                  windowWidth: uv.windowWidth,
                  windowLevel: uv.windowLevel,
                  crosshairVoxel: crosshairVoxelRef.current,
                  viewportRevision: uv.viewportRevision,
                  followModeActive: st.mode === "following",
                }
              },
              captureViewerSnapshot: () => {
                const st = collabController.getState()
                const uv = st.userView
                const desc = describePlaneGeometry(study.regularGrid, uv.plane)
                return {
                  sessionId: viewSessionId,
                  workspaceId,
                  projectId: study.projectId,
                  viewportId: uv.viewportId,
                  viewportRevision: uv.viewportRevision,
                  plane: uv.plane,
                  sliceIndex: uv.sliceIndex,
                  windowWidth: uv.windowWidth,
                  windowLevel: uv.windowLevel,
                  pixelWidth: desc.width,
                  pixelHeight: desc.height,
                  imageDigestSha256: study.sourceSeriesDigestSha256 ?? "0".repeat(64),
                  excludesOverlays: true,
                }
              },
              focusAnchor: (req) => {
                handleFocusObservedThumbnail({
                  id: req.anchorId,
                  observationId: req.anchorId,
                  plane: req.plane,
                  sliceIndex: req.sliceIndex,
                  coveredSliceIndices: [req.sliceIndex],
                  imageAssetId: null,
                  label: req.label,
                  worldAnchorLPS: req.worldLPS ?? null,
                  isCurrent: true,
                  capturedAt: new Date().toISOString(),
                  sequence: 1,
                })
                return {
                  focused: true,
                  plane: req.plane,
                  sliceIndex: req.sliceIndex,
                  preservedUserReturnView: true,
                }
              },
            }}
            onWorkflowUpdated={handleRefreshCommentsAndReviews}
            onDisableAssistant={() => setAssistantEnabled(false)}
            onToggleReducedMotion={handleToggleReducedMotion}
          />
        ) : null}

        {hasUnifiedAgentSidebar ? (
          <>
            {/* Streamlined Clinical Review Flow: Spatial Annotation (integrated with Right-Sidebar Agent) + Review Queue */}
            <SpatialCommentPanel
              state={commentReviewState}
              activeTool={activeTool}
              stagedAnchor={stagedCommentAnchor}
              activeRoiVertexCount={activeCommentRoiPoints.length}
              availableSegments={availableCommentSegments}
              selectedSegmentId={selectedSegmentId}
              activeSegmentationRef={effectiveSegRef}
              unifiedAgentMode
              onAskUnifiedAgent={({ message, anchorSummary }) => {
                onSendPromptToAgent?.({
                  text: `【空间锚点分析 · ${anchorSummary}】\n${message}`,
                  attachSlice: true,
                })
              }}
              onSelectAnchorTool={handleSelectAnchorTool}
              onQuickStageCrosshairRoi={handleQuickStageCrosshairRoi}
              onFinalizeRoi={handleFinalizeActiveCommentRoi}
              onClearAnchor={handleClearCommentAnchor}
              onSubmitComment={handleSubmitSpatialComment}
              onRefresh={handleRefreshCommentsAndReviews}
              onSelectComment={handleSelectCommentId}
              onRelocateComment={handleRelocateCommentClick}
              onReturnFromRelocate={handleReturnFromRelocate}
              onRecoverDelivery={handleRecoverDelivery}
              onReassignDelivery={handleReassignDelivery}
              onCancelDelivery={handleCancelDelivery}
              onReplyComment={handleReplyComment}
              onResolveComment={handleResolveComment}
              onOpenReviewDiff={handleOpenReviewDiffClick}
            />

            <ReviewQueuePanel
              state={commentReviewState}
              onRefresh={handleRefreshCommentsAndReviews}
              onOpenReviewDiff={handleOpenReviewDiffClick}
              onApproveReview={handleApproveQueueReview}
              onRejectReview={handleRejectQueueReview}
              onRecompareReview={handleRecompareQueueReview}
            />

            {/* External Core Agent Runtime & Multi-Session View Share: collapsed when idle so users aren't drowned in idle developer telemetry */}
            <details
              open={
                presenceState.displayPhase !== "idle" ||
                presenceState.pendingComputeApprovalCount > 0 ||
                presenceState.pendingMedicalReviewCount > 0 ||
                collabState.authorizationBadge !== "independent"
              }
              data-testid="review-advanced-external-core-details"
              className="rounded-xl border border-border/80 bg-muted/25 p-2 text-xs"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
                <span>高级：外部 Core Agent 活动与多端视图共享</span>
                <Badge variant="outline" className="h-4 px-1.5 text-[9.5px]">
                  {presenceState.displayPhase === "idle" ? "空闲" : "运行中"}
                </Badge>
              </summary>
              <div className="mt-2.5 flex flex-col gap-3">
                <AgentPresencePanel
                  state={presenceState}
                  busyApprovalIds={busyApprovalIds}
                  onCollapsePanel={() => setInspectorCollapsed(true)}
                  onStopRun={handleStopAgentRun}
                  onToggleReducedMotion={handleToggleReducedMotion}
                  onTriggerResync={handleTriggerPresenceResync}
                  onFocusThumbnail={handleFocusObservedThumbnail}
                  onDecideComputeAuth={handleDecideComputeAuth}
                  onInspectReviewDiff={(item) => {
                    void handleOpenReviewDiff(item.reviewId)
                  }}
                  onApproveMedicalReview={handleApproveMedicalReview}
                  onRejectMedicalReview={handleRejectMedicalReview}
                  onRecompareMedicalReview={handleRecompareMedicalReview}
                  onOpenRevertCompare={() => {
                    setLiveAnnouncement("已打开恢复前后修订对照。")
                  }}
                />

                <ViewCollaborationPanel
                  state={collabState}
                  allowModelPixelAccess={allowModelPixelAccess}
                  shareFeedback={shareFeedback}
                  onToggleModelPixelAccess={setAllowModelPixelAccess}
                  onShareOnce={handleShareViewOnce}
                  onFocusAgentAnchor={handleFocusAgentAnchor}
                  onToggleFollow={handleToggleFollow}
                  onReturnToPreviousView={handleReturnToPreviousView}
                  onConfirmHistoricalFocus={() => {
                    collabController.confirmHistoricalFocus()
                  }}
                  onDismissStaleRevisionPrompt={() => {
                    collabController.dismissStaleRevisionPrompt()
                  }}
                  onRevokeAuthorization={handleRevokeViewAuthorization}
                />
              </div>
            </details>
          </>
        ) : (
          <>
            {/* MS-44 (UX-01.b) Real-Time Agent Presence, Activity Timeline, Pending Approvals, Stop & Reconnect */}
            <AgentPresencePanel
              state={presenceState}
              busyApprovalIds={busyApprovalIds}
              onCollapsePanel={() => setInspectorCollapsed(true)}
              onStopRun={handleStopAgentRun}
              onToggleReducedMotion={handleToggleReducedMotion}
              onTriggerResync={handleTriggerPresenceResync}
              onFocusThumbnail={handleFocusObservedThumbnail}
              onDecideComputeAuth={handleDecideComputeAuth}
              onInspectReviewDiff={(item) => {
                void handleOpenReviewDiff(item.reviewId)
              }}
              onApproveMedicalReview={handleApproveMedicalReview}
              onRejectMedicalReview={handleRejectMedicalReview}
              onRecompareMedicalReview={handleRecompareMedicalReview}
              onOpenRevertCompare={() => {
                setLiveAnnouncement("已打开恢复前后修订对照。")
              }}
            />

            {/* MS-45 (UI-02.a) Spatial Comment Entry, 3 Explicit Actions & Delivery Lifecycle */}
            <SpatialCommentPanel
              state={commentReviewState}
              activeTool={activeTool}
              stagedAnchor={stagedCommentAnchor}
              activeRoiVertexCount={activeCommentRoiPoints.length}
              availableSegments={availableCommentSegments}
              selectedSegmentId={selectedSegmentId}
              activeSegmentationRef={effectiveSegRef}
              onSelectAnchorTool={handleSelectAnchorTool}
              onQuickStageCrosshairRoi={handleQuickStageCrosshairRoi}
              onFinalizeRoi={handleFinalizeActiveCommentRoi}
              onClearAnchor={handleClearCommentAnchor}
              onSubmitComment={handleSubmitSpatialComment}
              onRefresh={handleRefreshCommentsAndReviews}
              onSelectComment={handleSelectCommentId}
              onRelocateComment={handleRelocateCommentClick}
              onReturnFromRelocate={handleReturnFromRelocate}
              onRecoverDelivery={handleRecoverDelivery}
              onReassignDelivery={handleReassignDelivery}
              onCancelDelivery={handleCancelDelivery}
              onReplyComment={handleReplyComment}
              onResolveComment={handleResolveComment}
              onOpenReviewDiff={handleOpenReviewDiffClick}
            />

            {/* MS-45 (UI-02.a) Project-Scoped Review Queue & First-Diff Jump */}
            <ReviewQueuePanel
              state={commentReviewState}
              onRefresh={handleRefreshCommentsAndReviews}
              onOpenReviewDiff={handleOpenReviewDiffClick}
              onApproveReview={handleApproveQueueReview}
              onRejectReview={handleRejectQueueReview}
              onRecompareReview={handleRecompareQueueReview}
            />

            {/* MS-43 (UX-01.a) Independent Observation, One-Shot View Share, Focus Once, Follow & Manual Takeover */}
            <ViewCollaborationPanel
              state={collabState}
              allowModelPixelAccess={allowModelPixelAccess}
              shareFeedback={shareFeedback}
              onToggleModelPixelAccess={setAllowModelPixelAccess}
              onShareOnce={handleShareViewOnce}
              onFocusAgentAnchor={handleFocusAgentAnchor}
              onToggleFollow={handleToggleFollow}
              onReturnToPreviousView={handleReturnToPreviousView}
              onConfirmHistoricalFocus={() => {
                collabController.confirmHistoricalFocus()
              }}
              onDismissStaleRevisionPrompt={() => {
                collabController.dismissStaleRevisionPrompt()
              }}
              onRevokeAuthorization={handleRevokeViewAuthorization}
            />
          </>
        )}

        {/* TAB 1: Layers, Overlay Mode & Content Origins */}
        </div>
        <div className={inspectorTab === "layers" ? "flex flex-col gap-3.5" : "hidden"}>
        {/* MS-32 Explicit Content Origin Classification (Original / Reference / Initial Scene / Manual Draft / No Model Prediction) */}
        <section
          className="flex flex-col gap-1.5 rounded-lg border border-border/80 bg-muted/40 p-2.5"
          data-testid="content-origin-section"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-foreground">
              内容来源区分
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
              Alpha 1 离线确定性
            </span>
          </div>
          <div className="flex flex-wrap gap-1">
            <Badge
              variant="secondary"
              className="h-5 gap-1 px-1.5 text-[10px]"
              data-testid="origin-tag-original-imaging"
              data-origin-category="original-imaging"
              data-origin-ref={formatArtifactRef(study.volumeRef)}
            >
              原始影像 · {formatArtifactRef(study.volumeRef)}
            </Badge>
            <Badge
              variant="secondary"
              className="h-5 gap-1 px-1.5 text-[10px]"
              data-testid="origin-tag-reference-segmentation"
              data-origin-category="reference-segmentation"
              data-origin-ref={activeSeg ? `${activeSeg.ref.id}@1` : "none"}
            >
              参考分割 · {activeSeg ? `${activeSeg.ref.id}@1` : "未导入"}
            </Badge>
            <Badge
              variant="outline"
              className="h-5 gap-1 px-1.5 text-[10px]"
              data-testid="origin-tag-initial-scene"
              data-origin-category="initial-display-scene"
              data-scene-count={String(spatialState.scenes.length)}
            >
              初始场景 · {spatialState.scenes.length > 0 ? `已存 ${spatialState.scenes.length}` : "默认视图"}
            </Badge>
            <Badge
              variant={
                effectiveSegRef && effectiveSegRef.revision > 1
                  ? "default"
                  : "outline"
              }
              className="h-5 gap-1 px-1.5 text-[10px]"
              data-testid="origin-tag-manual-edit"
              data-origin-category="manual-human-edit"
              data-has-manual-edit={
                effectiveSegRef && effectiveSegRef.revision > 1 ? "true" : "false"
              }
            >
              人工草稿 ·{" "}
              {effectiveSegRef && effectiveSegRef.revision > 1
                ? `已修订 @${effectiveSegRef.revision}`
                : draftState.draftId
                  ? "已开稿 (@1)"
                  : "未修改"}
            </Badge>
            <Badge
              variant="outline"
              className="h-5 gap-1 border-emerald-500/40 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-800 dark:text-emerald-300"
              data-testid="origin-tag-prediction"
              data-origin-category="prediction"
              data-prediction-status="none"
            >
              无模型预测
            </Badge>
          </div>
        </section>

        {/* Segmentation Target & Layer Manager (AC1 & AC3 Hidden Segment Invariance) */}
        <section className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <LayersIcon className="size-4 text-warm-clay" />
              目标对象与图层 ({activeSeg?.segments.length ?? 0})
            </h2>
            <div className="flex items-center gap-1">
              {activeSeg ? (
                <Button
                  type="button"
                  variant={
                    pinnedComparisonSegs.length > 0 || comparisonPopoverOpen
                      ? "secondary"
                      : "outline"
                  }
                  size="xs"
                  aria-expanded={comparisonPopoverOpen}
                  data-testid="comparison-overlay-trigger"
                  onClick={() => setComparisonPopoverOpen((v) => !v)}
                >
                  <PlusIcon className="size-3" aria-hidden="true" />
                  叠加对比
                  {pinnedComparisonSegs.length > 0
                    ? ` (${pinnedComparisonSegs.length}/2)`
                    : ""}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={isReadOnly}
                onClick={() => onOpenImportSeg(study)}
                data-testid="study-import-seg-btn"
              >
                <UploadIcon data-icon="inline-start" />
                {activeSeg ? "导入 SEG" : "新建或导入分割"}
              </Button>
            </div>
          </div>

          {activeSeg ? (
            <div className="flex flex-col gap-2">
              {comparisonPopoverOpen ? (
                <div
                  className="flex flex-col gap-2 rounded-lg border border-sky-500/40 bg-sky-500/8 p-2.5 text-xs"
                  data-testid="comparison-overlay-popover"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">
                      多模型轻量叠加对比（最多 2 份）
                    </span>
                    <div className="flex items-center gap-1">
                      {pinnedComparisonSegs.length > 0 ? (
                        <Button
                          type="button"
                          size="xs"
                          variant={comparisonPeekHidden ? "default" : "outline"}
                          data-testid="comparison-peek-toggle-btn"
                          className="h-5 px-1.5 text-[10px]"
                          onClick={() => setComparisonPeekHidden((v) => !v)}
                          title="按住 Space 临时隐藏对比轮廓，松开恢复"
                        >
                          {comparisonPeekHidden ? "已窥视原图" : "Space 窥视"}
                        </Button>
                      ) : null}
                      {pinnedComparisonSegs.length > 0 ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="h-5 px-1.5 text-[10px]"
                          onClick={() => setPinnedComparisonIds([])}
                        >
                          清除
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {/* Line-style legend */}
                  <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block w-3 border-t-2 border-solid border-emerald-500" />
                      当前主层 (实线)
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block w-3 border-t-2 border-dashed border-sky-400" />
                      对比 #1 (虚线)
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block w-3 border-t-2 border-dotted border-amber-400" />
                      对比 #2 (点线)
                    </span>
                  </div>

                  {study.segmentations.filter((s) => s.ref.id !== activeSeg.ref.id)
                    .length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">
                      当前研究仅有 1 份分割。运行其他 AI 模型或导入参考 SEG 后即可在此勾选叠加对比。
                    </p>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {study.segmentations
                        .filter((s) => s.ref.id !== activeSeg.ref.id)
                        .map((cand) => {
                          const slotIdx = pinnedComparisonIds.indexOf(cand.ref.id)
                          const isPinned = slotIdx >= 0
                          const atMax = !isPinned && pinnedComparisonIds.length >= 2
                          const styleLabel =
                            slotIdx === 0
                              ? "虚线 #1"
                              : slotIdx === 1
                                ? "点线 #2"
                                : "未叠加"
                          return (
                            <button
                              key={cand.ref.id}
                              type="button"
                              disabled={atMax}
                              data-testid={`comparison-option-${cand.ref.id}`}
                              data-pinned={isPinned ? "true" : "false"}
                              onClick={() => togglePinnedComparisonSeg(cand.ref.id)}
                              className={`flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-left text-[11px] transition-colors ${
                                isPinned
                                  ? "border-sky-500/60 bg-sky-500/15 text-foreground"
                                  : atMax
                                    ? "cursor-not-allowed border-border/50 bg-muted/30 text-muted-foreground opacity-60"
                                    : "border-border/80 bg-background hover:bg-muted/50"
                              }`}
                            >
                              <span className="min-w-0 flex-1 truncate font-medium">
                                {cand.name} ({cand.segments.length} 结构)
                              </span>
                              <Badge
                                variant={isPinned ? "default" : "outline"}
                                className="h-4 shrink-0 px-1 text-[9.5px]"
                              >
                                {atMax ? "已满 2 份" : styleLabel}
                              </Badge>
                            </button>
                          )
                        })}
                    </div>
                  )}

                  {comparisonMetricsList.length > 0 ? (
                    <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
                      {comparisonMetricsList.map((m) => (
                        <div
                          key={m.comparedRef.id}
                          data-testid={`comparison-metrics-${m.comparedRef.id}`}
                          className="flex flex-col gap-0.5 rounded-md bg-background/80 px-2 py-1 text-[10.5px]"
                        >
                          <span className="truncate font-medium text-foreground">
                            {m.comparedLabel}
                          </span>
                          <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground">
                            <span data-testid={`comparison-dice-${m.comparedRef.id}`}>
                              Union Dice:{" "}
                              {m.unionDice !== null
                                ? m.unionDice.toFixed(3)
                                : m.sliceBothEmpty
                                  ? "本层均无标注"
                                  : "载入中"}
                            </span>
                            <span data-testid={`comparison-vol-delta-${m.comparedRef.id}`}>
                              体积差: {m.volumeDeltaMl >= 0 ? "+" : ""}
                              {m.volumeDeltaMl.toFixed(2)} mL
                            </span>
                            <span data-testid={`comparison-missed-${m.comparedRef.id}`}>
                              漏检连通域:{" "}
                              {m.missedConnectedComponents !== null
                                ? `${m.missedConnectedComponents}`
                                : "—"}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {study.segmentations.length > 1 ? (
                <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                  <span>切换分割版本（共 {study.segmentations.length} 份）</span>
                  <select
                    value={activeSeg.ref.id}
                    data-testid="inspector-seg-selector"
                    onChange={(e) => {
                      setResumedPinnedSegRef(null)
                      setSwitchedLatestSegRef(null)
                      setSelectedSegIdPref(e.target.value)
                    }}
                    className="h-8 rounded-lg border border-input bg-background px-2 text-xs text-foreground"
                  >
                    {study.segmentations.map((seg, idx) => (
                      <option key={seg.ref.id} value={seg.ref.id}>
                        {idx === 0 ? "最新 · " : ""}
                        {seg.name}（{seg.segments.length} 结构）
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <div className="flex items-center justify-between rounded-lg bg-muted/60 px-2.5 py-1.5 text-xs">
                <div className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{activeSeg.name}</span>
                  <span
                    className="truncate font-mono text-[11px] text-muted-foreground"
                    data-testid="inspector-seg-ref"
                  >
                    {effectiveSegRef ? formatArtifactRef(effectiveSegRef) : formatArtifactRef(activeSeg.ref)}
                  </span>
                </div>
                <Badge
                  variant={draftState.approvedHead ? "default" : "secondary"}
                  className="shrink-0"
                >
                  {draftState.approvedHead ? "已认可" : "参考分割"}
                </Badge>
              </div>

              {spatialState.activeSegmentationLogicalDigestSha256 ? (
                <div
                  className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-muted/40 px-2 py-1 font-mono text-[10px] text-muted-foreground"
                  data-testid="inspector-mask-digest"
                  data-seg-logical-digest={spatialState.activeSegmentationLogicalDigestSha256}
                  data-segment-mask-digest={
                    selectedSegmentId
                      ? (spatialState.activeSegmentLogicalMaskSha256ById[selectedSegmentId] ?? "")
                      : ""
                  }
                >
                  <span className="truncate">
                    分割摘要: {spatialState.activeSegmentationLogicalDigestSha256.slice(0, 16)}…
                  </span>
                  {selectedSegmentId &&
                  spatialState.activeSegmentLogicalMaskSha256ById[selectedSegmentId] ? (
                    <span className="truncate">
                      对象掩膜: {spatialState.activeSegmentLogicalMaskSha256ById[selectedSegmentId].slice(0, 16)}…
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-col gap-1.5" data-testid="inspector-segments-list">
                {segmentLayers.map((layer) => {
                  const isTarget = selectedSegmentId === layer.segmentId
                  const liveVoxels =
                    draftState.segmentVoxelCounts[layer.segmentId] ??
                    activeSeg.segments.find((s) => s.segmentId === layer.segmentId)?.voxelCount ??
                    0
                  const liveVolMl =
                    draftState.segmentVolumeMl[layer.segmentId] ??
                    activeSeg.segments.find((s) => s.segmentId === layer.segmentId)?.volumeMl ??
                    0
                  const swatch = `rgb(${layer.colorRgb[0]}, ${layer.colorRgb[1]}, ${layer.colorRgb[2]})`
                  const effectiveVisible3D = layer.visible3D ?? layer.visible
                  const effectiveOpacity3D = layer.opacity3D ?? layer.opacity
                  const queueItem =
                    surfaceQueueState.itemsBySegmentId[layer.segmentId] ?? null

                  return (
                    <div
                      key={layer.segmentId}
                      data-testid={`segment-row-${layer.segmentId}`}
                      data-selected={isTarget ? "true" : "false"}
                      data-visible={layer.visible ? "true" : "false"}
                      data-visible-3d={effectiveVisible3D ? "true" : "false"}
                      data-opacity-3d={effectiveOpacity3D.toFixed(2)}
                      className={`flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-xs transition-colors ${
                        isTarget
                          ? "border-ring bg-accent/60"
                          : "border-border/80 bg-background"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedSegmentPref(layer.segmentId)
                            focusSegmentInWorkspace(layer.segmentId, false)
                          }}
                          onDoubleClick={() => focusSegmentInWorkspace(layer.segmentId, true)}
                          data-testid={`segment-select-${layer.segmentId}`}
                          title="单击定位，双击进入 2×2 病灶放大精查"
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          <span
                            className="inline-block size-2.5 shrink-0 rounded-xs"
                            style={{ backgroundColor: swatch }}
                          />
                          <span className="truncate font-medium">
                            #{layer.segmentNumber} {layer.label}
                          </span>
                          {isTarget ? (
                            <Badge variant="default" className="h-4 px-1 text-[10px]">
                              目标
                            </Badge>
                          ) : null}
                        </button>

                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            const cur = segmentReviewTags[layer.segmentId] ?? "pending"
                            setSegmentReviewTags((prev) => ({
                              ...prev,
                              [layer.segmentId]: cur === "confirmed" ? "pending" : "confirmed",
                            }))
                          }}
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium transition-colors ${
                            (segmentReviewTags[layer.segmentId] ?? "pending") === "confirmed"
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : "border border-border bg-muted text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {(segmentReviewTags[layer.segmentId] ?? "pending") === "confirmed"
                            ? "已复核 ✓"
                            : "待复核"}
                        </button>

                        <button
                          type="button"
                          aria-label={`${layer.visible ? "隐藏" : "显示"} ${layer.label}`}
                          aria-pressed={layer.visible}
                          title={`2D 叠加：${layer.visible ? "开" : "关"}`}
                          data-testid={`segment-vis-${layer.segmentId}`}
                          onClick={() => handleToggleSegment2D(layer)}
                          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          {layer.visible ? (
                            <EyeIcon className="size-3.5" />
                          ) : (
                            <EyeOffIcon className="size-3.5 opacity-60" />
                          )}
                        </button>

                        <button
                          type="button"
                          aria-label={`${effectiveVisible3D ? "隐藏 3D" : "显示 3D"} ${layer.label}`}
                          aria-pressed={effectiveVisible3D}
                          title={`3D 表面：${effectiveVisible3D ? "开" : "关"}`}
                          data-testid={`segment-3d-toggle-${layer.segmentId}`}
                          onClick={() => handleToggleSegment3D(layer)}
                          className={`inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 font-mono text-[10px] font-medium transition-colors ${
                            effectiveVisible3D
                              ? "bg-sky-500/15 text-sky-700 hover:bg-sky-500/25 dark:text-sky-300"
                              : "border border-dashed border-border text-muted-foreground/75 hover:bg-muted hover:text-foreground"
                          }`}
                        >
                          <BoxIcon className="size-2.5" aria-hidden="true" />
                          3D
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <span className="font-mono" data-testid={`segment-voxels-${layer.segmentId}`}>
                          {liveVoxels.toLocaleString()} 体素 · {liveVolMl.toFixed(2)} mL
                        </span>
                        <div className="flex items-center gap-1">
                          <span className="font-mono text-[9.5px] opacity-75">2D</span>
                          <input
                            type="range"
                            min={10}
                            max={100}
                            step={5}
                            value={Math.round(layer.opacity * 100)}
                            aria-label={`${layer.label} 图层不透明度`}
                            data-testid={`segment-opacity-${layer.segmentId}`}
                            onChange={(e) => {
                              handleChangeSegmentOpacity2D(
                                layer,
                                Number(e.target.value) / 100,
                              )
                            }}
                            className="h-1 w-14 cursor-pointer accent-brand-clay"
                          />
                          <span className="w-7 text-right font-mono text-[10px]">
                            {Math.round(layer.opacity * 100)}%
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
                        <div className="flex min-w-0 items-center gap-1">
                          {queueItem ? (
                            <>
                              <span
                                data-testid={`layer-3d-queue-status-${layer.segmentId}`}
                                data-queue-status={queueItem.status}
                                className={`rounded px-1 py-0 text-[9.5px] font-medium ${
                                  queueItem.status === "failed"
                                    ? "bg-destructive/15 text-destructive"
                                    : queueItem.status === "running"
                                      ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                                      : queueItem.status === "ready"
                                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                        : "bg-muted text-muted-foreground"
                                }`}
                              >
                                {queueItem.status === "running"
                                  ? "3D 重建中"
                                  : queueItem.status === "queued"
                                    ? "3D 排队"
                                    : queueItem.status === "ready"
                                      ? queueItem.reused
                                        ? "3D 复用"
                                        : "3D 就绪"
                                      : "3D 失败"}
                              </span>
                              {queueItem.status === "failed" && canAutoReconstruct3D ? (
                                <button
                                  type="button"
                                  data-testid={`layer-queue-retry-${layer.segmentId}`}
                                  onClick={() => surfaceQueue.retrySegment(layer.segmentId)}
                                  className="inline-flex items-center gap-0.5 rounded border border-destructive/40 px-1 py-0 text-[9.5px] text-destructive hover:bg-destructive/10"
                                >
                                  <RefreshCwIcon className="size-2.5" aria-hidden="true" />
                                  重试
                                </button>
                              ) : null}
                            </>
                          ) : (
                            <span className="text-[9.5px] opacity-70">
                              {effectiveVisible3D ? "3D 可见" : "3D 隐藏"}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1">
                          <span className="font-mono text-[9.5px] opacity-75">3D</span>
                          <input
                            type="range"
                            min={0}
                            max={100}
                            step={1}
                            value={Math.round(effectiveOpacity3D * 100)}
                            aria-label={`${layer.label} 3D 表面不透明度`}
                            data-testid={`segment-opacity-3d-${layer.segmentId}`}
                            onChange={(e) => {
                              handleChangeSegmentOpacity3D(
                                layer,
                                Number(e.target.value) / 100,
                              )
                            }}
                            className="h-1 w-14 cursor-pointer accent-sky-500"
                          />
                          <span className="w-7 text-right font-mono text-[10px]">
                            {Math.round(effectiveOpacity3D * 100)}%
                          </span>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-2.5 rounded-xl border border-dashed border-border bg-muted/25 p-3 text-xs">
              <p className="leading-relaxed text-muted-foreground">
                当前检查仅含 CT 影像，尚未关联分割掩膜。可运行本地 AI 模型自动分割并重建 3D，或导入已有 DICOM-SEG / NIfTI。
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                {!embedMode ? (
                  <Button
                    type="button"
                    size="xs"
                    onClick={() => setLocalAiSegOpen(true)}
                  >
                    <CpuIcon className="mr-1 size-3" />
                    运行本地 AI 分割
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={isReadOnly}
                  onClick={() => onOpenImportSeg(study)}
                >
                  <UploadIcon className="mr-1 size-3" />
                  导入 SEG
                </Button>
              </div>
            </div>
          )}
        </section>

        </div>

        {/* TAB 2: Quantitative Mask Volume, 3D Surface Provenance & Geometry Research */}
        <div className={inspectorTab === "analysis" ? "flex flex-col gap-3.5" : "hidden"}>

        {/* MS-31 Quantitative Volume, Before/After Delta & Formal 3D Surface Section */}
        <section
          className="flex flex-col gap-2"
          data-testid="spatial-analysis-section"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <CalculatorIcon className="size-4 text-warm-clay" aria-hidden="true" />
              体积定量与正式 3D 表面
            </h2>
            {effectiveSegRef ? (
              <span
                className="font-mono text-[10px] text-muted-foreground"
                data-testid="spatial-active-source-ref"
              >
                源 {formatArtifactRef(effectiveSegRef)}
              </span>
            ) : null}
          </div>

          {activeSeg && selectedSegmentMeta ? (
            <div className="flex flex-col gap-2">
              {/* Actions: Compute Volume & Formal 3D Surface Reconstruct */}
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!effectiveSegRef}
                  onClick={handleComputeVolume}
                  data-testid="spatial-compute-volume-btn"
                >
                  <CalculatorIcon data-icon="inline-start" aria-hidden="true" />
                  计算体积
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={!effectiveSegRef}
                  onClick={handleReconstructFormal}
                  data-testid="spatial-reconstruct-btn"
                >
                  <BoxIcon data-icon="inline-start" aria-hidden="true" />
                  重建正式 3D
                </Button>
                <select
                  aria-label="网格平滑迭代次数"
                  value={smoothingIterations}
                  onChange={(e) => setSmoothingIterations(Number(e.target.value))}
                  data-testid="spatial-smoothing-select"
                  className="h-6 rounded-md border border-border bg-background px-1.5 text-[11px]"
                >
                  <option value={0}>平滑 0次 (原体素)</option>
                  <option value={10}>平滑 10次 (仅显示)</option>
                </select>
              </div>

              {/* Active Background Spatial Jobs with Live Progress & Real Cancel (jobs.cancel) */}
              {spatialState.activeJobs.length > 0 ? (
                <div
                  className="flex flex-col gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 p-2 text-xs"
                  data-testid="spatial-active-jobs"
                >
                  {spatialState.activeJobs.map((job) => (
                    <div
                      key={job.jobId}
                      className="flex flex-col gap-1"
                      data-testid={`spatial-job-${job.jobId}`}
                      data-job-op={job.operationId}
                      data-job-status={job.status}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium">
                          {job.operationId === "spatial.reconstruct"
                            ? "3D 表面重建"
                            : "掩膜体积计算"}
                          {" · "}
                          {job.segmentLabel} ({formatArtifactRef(job.targetSourceRef)})
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={job.cancelRequested}
                          onClick={() => void spatialController.cancelJob(job.jobId)}
                          data-testid="spatial-cancel-job-btn"
                          className="h-5 px-1.5 text-[10px]"
                        >
                          <XCircleIcon className="mr-0.5 size-3" aria-hidden="true" />
                          {job.cancelRequested ? "取消中…" : "取消"}
                        </Button>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full bg-sky-500 transition-all"
                          style={{ width: `${Math.max(8, Math.min(100, job.percent ?? 15))}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                        <span className="truncate">
                          {job.phase} · {job.percent !== null ? `${Math.round(job.percent)}%` : "处理中"}
                        </span>
                        <span>{(job.elapsedMs / 1000).toFixed(1)}s</span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {/* Spatial Diagnostic Notice (cancel confirmation, stale-completion guard, errors) */}
              {spatialState.lastNotice ? (
                <div
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
                    spatialState.lastNotice.kind === "error"
                      ? "border-destructive/50 bg-destructive/10 text-destructive"
                      : spatialState.lastNotice.kind === "warning"
                        ? "border-amber-500/50 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                        : "border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
                  }`}
                  data-testid="spatial-notice-banner"
                  data-notice-code={spatialState.lastNotice.code ?? ""}
                >
                  {spatialState.lastNotice.message}
                </div>
              ) : null}

              {/* Authoritative Mask-Based Volume Measurement Card */}
              {displayedMeasurement ? (
                (() => {
                  const measHistorical = isArtifactRefHistorical(
                    displayedMeasurement.sourceSegmentation,
                    effectiveSegRef,
                  )
                  return (
                    <div
                      className={`flex flex-col gap-1.5 rounded-lg border p-2.5 text-xs ${
                        measHistorical
                          ? "border-amber-500/50 bg-amber-500/5"
                          : "border-border bg-muted/40"
                      }`}
                      data-testid="spatial-volume-card"
                      data-source-ref={formatArtifactRef(displayedMeasurement.sourceSegmentation)}
                      data-measurement-ref={formatArtifactRef(displayedMeasurement.measurementRef)}
                      data-historical={measHistorical ? "true" : "false"}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="font-semibold">
                          {displayedMeasurement.label}
                        </span>
                        <div className="flex items-center gap-1">
                          <Badge
                            variant="outline"
                            className="h-4 border-emerald-500/40 bg-emerald-500/10 px-1 text-[10px]"
                            data-testid="volume-audit-basis"
                          >
                            掩膜口径
                          </Badge>
                          {measHistorical ? (
                            <Badge
                              variant="outline"
                              className="h-4 border-amber-500/60 bg-amber-500/20 px-1 text-[10px] text-amber-800 dark:text-amber-300"
                              data-testid="volume-historical-badge"
                              data-historical-revision="true"
                            >
                              历史版本
                            </Badge>
                          ) : (
                            <Badge
                              variant="secondary"
                              className="h-4 px-1 text-[10px]"
                              data-testid="volume-current-badge"
                            >
                              当前修订
                            </Badge>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-x-2 gap-y-1 font-mono text-[11px]">
                        <div>
                          <span className="text-muted-foreground">体积 (mL): </span>
                          <strong data-testid="volume-value-ml">
                            {displayedMeasurement.volumeMl.toFixed(4)} mL
                          </strong>
                        </div>
                        <div>
                          <span className="text-muted-foreground">体积 (mm³): </span>
                          <strong data-testid="volume-value-mm3">
                            {displayedMeasurement.volumeMm3.toFixed(2)} mm³
                          </strong>
                        </div>
                        <div>
                          <span className="text-muted-foreground">体素数: </span>
                          <strong data-testid="volume-voxel-count">
                            {displayedMeasurement.voxelCount.toLocaleString()}
                          </strong>
                        </div>
                        <div>
                          <span className="text-muted-foreground">单位体素: </span>
                          <span data-testid="volume-voxel-unit">
                            {displayedMeasurement.voxelVolumeMm3.toFixed(4)} mm³
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                        <span data-testid="volume-pinned-source">
                          输入 {formatArtifactRef(displayedMeasurement.sourceSegmentation)} · 成果{" "}
                          {formatArtifactRef(displayedMeasurement.measurementRef)}
                        </span>
                        {spatialState.inspectedMeasurementKey ? (
                          <button
                            type="button"
                            onClick={() => spatialController.inspectMeasurementRecord(null)}
                            className="underline hover:text-foreground"
                            data-testid="volume-return-current-btn"
                          >
                            回到当前
                          </button>
                        ) : null}
                      </div>
                    </div>
                  )
                })()
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  点击“计算体积”由 Core 按掩膜体素计数口径计算当前修订的精确物理体积（mm³ / mL）。
                </p>
              )}

              {/* Before / After Volume Delta Comparison Card (Explicit netVoxelDelta * voxelVolumeMm3 Cross-Check!) */}
              {activeDelta ? (
                <div
                  className="flex flex-col gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/5 p-2.5 text-xs"
                  data-testid="spatial-volume-delta-card"
                  data-from-ref={formatArtifactRef(activeDelta.fromRef)}
                  data-to-ref={formatArtifactRef(activeDelta.toRef)}
                  data-parity-ok={activeDelta.deltaParityOk ? "true" : "false"}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-semibold">前后体积变化对照 (掩膜口径)</span>
                    <Badge
                      variant="outline"
                      className="h-4 border-emerald-500/50 bg-emerald-500/15 px-1 text-[10px] text-emerald-700 dark:text-emerald-300"
                      data-testid="delta-parity-status"
                    >
                      {activeDelta.deltaParityOk ? "ΔN×单位体积 一致 ✓" : "待复核"}
                    </Badge>
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground">
                    {formatArtifactRef(activeDelta.fromRef)} ({activeDelta.fromVolumeMl.toFixed(4)} mL)
                    {" → "}
                    {formatArtifactRef(activeDelta.toRef)} ({activeDelta.toVolumeMl.toFixed(4)} mL)
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 font-mono text-[11px]">
                    <div className="rounded bg-emerald-500/10 px-1.5 py-1 text-emerald-700 dark:text-emerald-300">
                      新增{" "}
                      <strong data-testid="delta-added-voxels">
                        +{activeDelta.addedVoxels}
                      </strong>
                    </div>
                    <div className="rounded bg-amber-500/10 px-1.5 py-1 text-amber-700 dark:text-amber-300">
                      移除{" "}
                      <strong data-testid="delta-removed-voxels">
                        -{activeDelta.removedVoxels}
                      </strong>
                    </div>
                    <div className="rounded bg-muted px-1.5 py-1">
                      净变{" "}
                      <strong data-testid="delta-net-voxels">
                        {activeDelta.netDeltaVoxels >= 0 ? "+" : ""}
                        {activeDelta.netDeltaVoxels}
                      </strong>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px]">
                    <span>
                      显示体积差:{" "}
                      <strong data-testid="delta-volume-mm3">
                        {activeDelta.displayedDeltaMm3 >= 0 ? "+" : ""}
                        {activeDelta.displayedDeltaMm3.toFixed(3)} mm³
                      </strong>{" "}
                      (
                      <span data-testid="delta-volume-ml">
                        {activeDelta.displayedDeltaMl >= 0 ? "+" : ""}
                        {activeDelta.displayedDeltaMl.toFixed(5)} mL
                      </span>
                      )
                    </span>
                    <span
                      className="text-[10px] text-muted-foreground"
                      data-testid="delta-expected-mm3"
                    >
                      净变×单位: {activeDelta.expectedDeltaFromNetVoxelsMm3 >= 0 ? "+" : ""}
                      {activeDelta.expectedDeltaFromNetVoxelsMm3.toFixed(3)} mm³
                    </span>
                  </div>
                </div>
              ) : null}

              {/* Formal 3D Surface Provenance & Historical Inspection List */}
              {spatialState.meshes.length > 0 ? (
                <div
                  className="flex flex-col gap-1"
                  data-testid="spatial-mesh-history-list"
                >
                  <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                    <span>正式 3D 表面记录 ({spatialState.meshes.length})</span>
                    <span>点击可核查历史表面</span>
                  </div>
                  <div className="flex max-h-[130px] flex-col gap-1 overflow-y-auto">
                    {spatialState.meshes.map((mesh) => {
                      const hist = isArtifactRefHistorical(
                        mesh.sourceSegmentation,
                        effectiveSegRef,
                      )
                      const isActiveDisplay = displayedMesh?.key === mesh.key
                      return (
                        <button
                          key={mesh.key}
                          type="button"
                          onClick={() => void spatialController.inspectMeshRecord(mesh.key)}
                          data-testid={`mesh-history-item-${mesh.meshRef.id}-r${mesh.meshRef.revision}`}
                          data-source-ref={formatArtifactRef(mesh.sourceSegmentation)}
                          data-historical={hist ? "true" : "false"}
                          className={`flex flex-col gap-0.5 rounded-md border px-2 py-1 text-left text-[11px] transition-colors ${
                            isActiveDisplay
                              ? "border-ring bg-accent/60"
                              : "border-border/70 bg-background hover:bg-muted"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="truncate font-mono font-medium">
                              {mesh.label} · {formatArtifactRef(mesh.meshRef)}
                            </span>
                            {hist ? (
                              <Badge
                                variant="outline"
                                className="h-4 border-amber-500/60 bg-amber-500/20 px-1 text-[9px] text-amber-800 dark:text-amber-300"
                                data-testid="historical-revision-badge"
                              >
                                历史版本
                              </Badge>
                            ) : (
                              <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                                当前
                              </Badge>
                            )}
                          </div>
                          <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                            <span>源 {formatArtifactRef(mesh.sourceSegmentation)}</span>
                            <span>
                              {mesh.triangleCount.toLocaleString()} tris · 掩膜{" "}
                              {mesh.sourceMaskVolumeMl.toFixed(3)} mL
                            </span>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}

              {/* Historical & Current Measurements List */}
              {spatialState.measurements.length > 1 ? (
                <div
                  className="flex flex-col gap-1"
                  data-testid="spatial-measurement-history-list"
                >
                  <div className="text-[11px] font-medium text-muted-foreground">
                    体积测量历史 ({spatialState.measurements.length})
                  </div>
                  <div className="flex max-h-[110px] flex-col gap-1 overflow-y-auto">
                    {spatialState.measurements.map((meas) => {
                      const hist = isArtifactRefHistorical(
                        meas.sourceSegmentation,
                        effectiveSegRef,
                      )
                      const isSelected = displayedMeasurement?.key === meas.key
                      return (
                        <button
                          key={meas.key}
                          type="button"
                          onClick={() => spatialController.inspectMeasurementRecord(meas.key)}
                          data-testid={`meas-history-item-${meas.measurementRef.id}-r${meas.measurementRef.revision}`}
                          data-source-ref={formatArtifactRef(meas.sourceSegmentation)}
                          data-historical={hist ? "true" : "false"}
                          className={`flex items-center justify-between rounded-md border px-2 py-1 font-mono text-[10px] transition-colors ${
                            isSelected
                              ? "border-ring bg-accent/60"
                              : "border-border/70 bg-background hover:bg-muted"
                          }`}
                        >
                          <span className="truncate">
                            {meas.label} · {formatArtifactRef(meas.sourceSegmentation)} ·{" "}
                            {meas.volumeMl.toFixed(3)} mL
                          </span>
                          <Badge
                            variant={hist ? "outline" : "secondary"}
                            data-testid={hist ? "historical-revision-badge" : undefined}
                            className={`h-4 px-1 text-[9px] ${
                              hist
                                ? "border-amber-500/60 bg-amber-500/20 text-amber-800 dark:text-amber-300"
                                : ""
                            }`}
                          >
                            {hist ? "历史版本" : "当前"}
                          </Badge>
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              导入分割并选择目标对象后可计算掩膜体积与正式 3D 表面。
            </p>
          )}
        </section>

        <Separator />

        {/* MS-62 / Phase 3 C1: Geometry Research Workbench (Distance History, Components, Boolean, Resample & Plane Split) in Tab 2 (测量与 3D) */}
        <GeometryWorkbenchPanel
          key={geometryState.studySessionId}
          controller={geometryController}
          state={geometryState}
          volumeRef={study.volumeRef}
          grid={study.regularGrid}
          crosshairVoxel={crosshairVoxel}
          activeSegmentationRef={effectiveSegRef}
          activeDraftId={
            activeDraft?.status === "open"
              ? (draftState.draftId ?? activeDraft.draftId)
              : null
          }
          activeDraftHead={
            activeDraft?.status === "open"
              ? (draftState.confirmedHead ?? activeDraft.head)
              : null
          }
          segmentations={study.segmentations}
          selectedSegmentId={selectedSegmentId}
          formalMeshes={spatialState.meshes}
          landmarks={spatialState.landmarks}
          onFocusPointLPS={(ptLps) => {
            const vox = clampVoxel(
              study.regularGrid,
              worldLPSToVoxel(study.regularGrid, ptLps),
            )
            updateCrosshair(vox)
          }}
        />

        </div>

        {/* TAB 4: Saved Scenes, Drafts & History, LPS Metadata & Exchange */}
        <div className={inspectorTab === "drafts" ? "flex flex-col gap-3.5" : "hidden"}>

        {/* MS-31 Independent Saved Scenes Section (Stored Separately from Medical Revisions!) */}
        <section
          className="flex flex-col gap-2"
          data-testid="saved-scenes-section"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <BookmarkIcon className="size-4 text-warm-clay" aria-hidden="true" />
              独立保存场景 ({spatialState.scenes.length})
            </h2>
            <span className="text-[10px] text-muted-foreground">
              与医学修订单独保存
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <Input
              value={sceneNameInput}
              onChange={(e) => setSceneNameInput(e.target.value)}
              placeholder="输入场景名称（如：场景 1 · 肝脏全景）"
              aria-label="场景名称"
              data-testid="scene-name-input"
              className="h-7 text-xs"
            />
            <Button
              type="button"
              size="xs"
              disabled={isReadOnly || spatialState.sceneSaving}
              onClick={() => void handleSaveScene()}
              data-agent-confirm="保存当前视口状态为独立场景"
              data-testid="scene-save-btn"
              className="shrink-0"
            >
              <SaveIcon data-icon="inline-start" aria-hidden="true" />
              {spatialState.sceneSaving ? "保存中…" : "保存场景"}
            </Button>
          </div>

          {spatialState.activeSceneRestoredInfo ? (
            <div
              className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 font-mono text-[10px] text-emerald-800 dark:text-emerald-300"
              data-testid="active-restored-scene-banner"
              data-scene-ref={formatArtifactRef(spatialState.activeSceneRestoredInfo.scene)}
              data-digest-unchanged={
                spatialState.activeSceneRestoredInfo.medicalDigestUnchanged ? "true" : "false"
              }
            >
              当前场景: {spatialState.activeSceneRestoredInfo.name} (
              {formatArtifactRef(spatialState.activeSceneRestoredInfo.scene)}) · 原始影像与掩膜摘要
              {spatialState.activeSceneRestoredInfo.medicalDigestUnchanged ? "未变更 ✓" : "异常"}
            </div>
          ) : null}

          {spatialState.scenes.length > 0 ? (
            <div
              className="flex max-h-[160px] flex-col gap-1.5 overflow-y-auto"
              data-testid="saved-scenes-list"
            >
              {spatialState.scenes.map((sceneItem) => {
                const isActive =
                  spatialState.activeSceneRef?.id === sceneItem.scene.id &&
                  spatialState.activeSceneRef?.revision === sceneItem.scene.revision
                const visibleCount = sceneItem.viewport.segmentAppearance.filter(
                  (s) => s.visible,
                ).length
                return (
                  <div
                    key={formatArtifactRef(sceneItem.scene)}
                    data-testid={`scene-item-${sceneItem.scene.id}`}
                    data-scene-ref={formatArtifactRef(sceneItem.scene)}
                    data-scene-layout={sceneItem.viewport.layout}
                    data-scene-ww={String(sceneItem.viewport.windowWidth)}
                    data-scene-wl={String(sceneItem.viewport.windowLevel)}
                    className={`flex flex-col gap-1 rounded-lg border px-2.5 py-1.5 text-xs ${
                      isActive
                        ? "border-ring bg-accent/60"
                        : "border-border bg-background"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-medium">{sceneItem.name}</span>
                      <div className="flex items-center gap-1">
                        {sceneItem.isHistorical ? (
                          <Badge
                            variant="outline"
                            className="h-4 border-amber-500/60 bg-amber-500/20 px-1 text-[9px] text-amber-800 dark:text-amber-300"
                          >
                            历史
                          </Badge>
                        ) : null}
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => void handleReopenScene(sceneItem.scene)}
                          data-testid={`scene-reopen-${sceneItem.scene.id}`}
                          className="h-5 px-1.5 text-[10px]"
                        >
                          重开
                        </Button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-muted-foreground">
                      <span>
                        {sceneItem.viewport.layout === "mpr" ? "MPR" : "精修"} · W/L{" "}
                        {Math.round(sceneItem.viewport.windowWidth)}/
                        {Math.round(sceneItem.viewport.windowLevel)} · 显{visibleCount}
                      </span>
                      <span>
                        {sceneItem.segmentationRef
                          ? formatArtifactRef(sceneItem.segmentationRef)
                          : formatArtifactRef(sceneItem.volumeRef)}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <p className="text-[11px] text-muted-foreground">
              调整布局、窗宽窗位、图层显隐或 3D 视角后点击“保存场景”，可保存多套独立取景并分别重开。
            </p>
          )}
        </section>

        <Separator />

        {/* Drafts & Same-Draft History Section */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <GitBranchIcon className="size-4 text-warm-clay" />
              项目独立草稿 ({study.drafts.length})
            </h2>
            {activeSeg ? (
              <Button
                type="button"
                size="xs"
                disabled={isCreatingDraft || isReadOnly}
                onClick={() => void handleCreateDraft()}
                data-agent-confirm="基于当前分割新建独立编辑草稿分支"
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
                const isSelected = (draftState.draftId ?? activeDraft?.draftId) === draft.draftId
                const displayHead =
                  isSelected && draftState.confirmedHead ? draftState.confirmedHead : draft.head
                return (
                  <button
                    key={draft.draftId}
                    type="button"
                    data-testid={`draft-item-${draft.draftId}`}
                    onClick={() => {
                      setResumedPinnedSegRef(null)
                      setSwitchedLatestSegRef(null)
                      setDraftHeadMismatchResolved(true)
                      draftController.bindDraft(draft)
                      onSelectDraft(study.projectId, study.volumeRef.id, draft.draftId)
                    }}
                    className={`flex flex-col gap-0.5 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors ${
                      isSelected
                        ? "border-ring bg-accent text-accent-foreground"
                        : "border-border bg-background hover:bg-muted"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono font-medium">{draft.draftId}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {draft.status}
                      </Badge>
                    </div>
                    <span className="font-mono text-[11px] opacity-80">
                      基线 {formatArtifactRef(draft.base)} → 当前 {formatArtifactRef(displayHead)}
                    </span>
                  </button>
                )
              })}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {activeSeg
                ? "尚无草稿。选择画笔/擦除时将自动在当前项目内独立开稿，或点击“新建草稿”。"
                : "导入参考分割后即可开启独立编辑草稿。"}
            </p>
          )}

          {/* Recent Confirmed History Trail */}
          {draftState.history.length > 0 ? (
            <div className="mt-1 flex flex-col gap-1" data-testid="draft-history-list">
              <div className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                <HistoryIcon className="size-3" />
                本稿已确认操作 ({draftState.history.length})
              </div>
              <div className="flex max-h-[120px] flex-col gap-1 overflow-y-auto">
                {draftState.history.slice(0, 8).map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between rounded border border-border/60 bg-muted/40 px-2 py-1 font-mono text-[10px]"
                  >
                    <span className="truncate">
                      {item.label} → {formatArtifactRef(item.head)}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      +{item.addedVoxels}/-{item.removedVoxels}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>

        <Separator />

        {/* Crosshair, Spatial & Provenance Metadata */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">十字线与空间元数据</h2>
            <Badge variant="secondary">{study.modality}</Badge>
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
            <div>
              <dt className="text-muted-foreground">体素 [x, y, z]</dt>
              <dd className="font-mono font-medium" data-testid="inspector-crosshair-voxel">
                [{crosshairVoxel[0]}, {crosshairVoxel[1]}, {crosshairVoxel[2]}]
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {isHuIntensityStudy(study.intensityUnit, study.modality)
                  ? "强度 HU"
                  : "信号强度"}
              </dt>
              <dd className="font-mono font-medium" data-testid="inspector-crosshair-hu">
                {crosshairHu !== null
                  ? formatIntensityReadout(
                      crosshairHu,
                      study.intensityUnit,
                      study.modality,
                    )
                  : "—"}
              </dd>
            </div>
            <div className="col-span-2">
              <dt className="text-muted-foreground">世界坐标 LPS (mm)</dt>
              <dd className="font-mono font-medium" data-testid="inspector-crosshair-lps">
                ({crosshairWorldLPS[0].toFixed(1)}, {crosshairWorldLPS[1].toFixed(1)},{" "}
                {crosshairWorldLPS[2].toFixed(1)})
              </dd>
            </div>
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
              <dd className="font-mono font-medium">{study.dimensionsXYZ.join(" × ")}</dd>
            </div>
            <div className="col-span-2">
              <dt className="text-muted-foreground">物理间距 (LPS)</dt>
              <dd className="font-mono font-medium" data-testid="inspector-spacing-mm">
                {formatSpacingMm(study.spacingMm)}
              </dd>
            </div>
          </dl>

          {/* MS-32 Physical LPS Point Landmarks (annotation.createPoint) */}
          <div
            className="mt-2 flex flex-col gap-1.5 border-t border-border/70 pt-2"
            data-testid="landmarks-section"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                物理标志点 LPS ({spatialState.landmarks.length})
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">
                annotation.createPoint
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <Input
                value={landmarkLabelInput}
                onChange={(e) => setLandmarkLabelInput(e.target.value)}
                placeholder="标志点名称（如：Tumor_1_Center）"
                aria-label="标志点名称"
                data-testid="landmark-label-input"
                className="h-7 text-xs"
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isReadOnly || spatialState.landmarkSaving}
                onClick={() => void handleSaveLandmark()}
                data-testid="landmark-save-btn"
                className="shrink-0"
              >
                {spatialState.landmarkSaving ? "保存中…" : "保存标志点"}
              </Button>
            </div>
            {spatialState.landmarks.length > 0 ? (
              <div
                className="flex max-h-[120px] flex-col gap-1 overflow-y-auto"
                data-testid="landmarks-list"
              >
                {spatialState.landmarks.map((lm) => (
                  <div
                    key={lm.key}
                    data-testid={`landmark-item-${lm.landmarkRef.id}`}
                    data-landmark-ref={formatArtifactRef(lm.landmarkRef)}
                    data-landmark-label={lm.label}
                    data-point-lps={`${lm.pointLPS[0]},${lm.pointLPS[1]},${lm.pointLPS[2]}`}
                    className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-muted/40 px-2 py-1 text-[10px]"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate font-medium text-foreground">{lm.label}</span>
                      <span className="shrink-0 font-mono text-muted-foreground">
                        {formatArtifactRef(lm.landmarkRef)}
                      </span>
                    </div>
                    <span className="font-mono text-muted-foreground">
                      LPS ({lm.pointLPS[0].toFixed(3)}, {lm.pointLPS[1].toFixed(3)},{" "}
                      {lm.pointLPS[2].toFixed(3)}) mm
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                将十字线定位到目标解剖点后点击“保存标志点”，可在 CLI / SDK / Web 重启后复核同一 LPS 坐标。
              </p>
            )}
          </div>
        </section>

        <Separator />

        {/* MS-62 (WEB-01.a) Restricted Export, Project Snapshot & Imported Provenance */}
        <ProjectExchangePanel
          key={`${workspaceId}:${study.projectId}`}
          mode="study"
          client={client}
          workspaceId={workspaceId}
          projectId={study.projectId}
          projectName={study.projectName}
          initialProvenance={projectImportProvenance}
          segmentations={study.segmentations}
          activeSegmentationRef={effectiveSegRef}
          formalMeshes={spatialState.meshes}
          onOpenRestrictedImport={() => onOpenImportSeg(study)}
          onOpenProject={onOpenProject}
          onSubmittedAsIsReview={async () => {
            await commentReviewController.refresh()
            await onRefreshStudy()
          }}
        />
        </div>
        </div>
        </div>
      </aside>
      ) : null}

      {/* Calm On-Demand Local AI Auto-Segmentation Sheet (Zero Permanent Sidebar Footprint!) */}
      {!embedMode ? (
        <LocalAiSegmentationSheet
          open={isLocalAiSegOpen}
          onClose={() => {
            setLocalAiSegOpen(false)
            setLocalAiInitialModelId(null)
          }}
          study={study}
          workspaceId={workspaceId}
          connection={connection}
          fetchImpl={fetchImpl}
          readOnly={isReadOnly}
          initialModelId={localAiInitialModelId}
          onJobStateChange={setLocalAiSegJob}
          onSegmentationCompleted={async (outcome) => {
            if (outcome) {
              setLastAiRunOutcome(outcome)
              setEmptyPredictionBannerDismissed(false)
            }
            await onRefreshStudy()
          }}
          onAdoptCandidateToDraft={async (segRef) => {
            const created = await onCreateDraft(
              study,
              segRef.id,
              segRef.revision,
            )
            if (!mountedRef.current) return
            setResumedPinnedSegRef(null)
            setSwitchedLatestSegRef(null)
            setDraftHeadMismatchResolved(true)
            setSelectedSegIdPref(segRef.id)
            draftController.bindDraft(created)
            onSelectDraft(study.projectId, study.volumeRef.id, created.draftId)
            setLocalAiSegOpen(false)
            setLiveAnnouncement(
              `已采用 AI 候选分割 ${formatArtifactRef(segRef)} 到草稿 ${created.draftId} 进行精修。`,
            )
          }}
          onSubmitCandidateForReview={async (segRef, modelLabel) => {
            const pc = client.projects.open(study.projectId, { workspaceId })
            await pc.reviews.validateCandidate({ candidate: segRef })
            await pc.submitReviewAsIs({
              candidate: segRef,
              note: `AI 候选分割 (${modelLabel}) 提交人工审核`,
            })
            await commentReviewController.refresh()
            await onRefreshStudy()
            if (!mountedRef.current) return
            setInspectorCollapsed(false)
            setInspectorTab("review")
            setLiveAnnouncement(
              `已将 AI 候选分割 ${formatArtifactRef(segRef)} 提交至人工审核队列。`,
            )
          }}
          onOpenImportSeg={() => onOpenImportSeg(study)}
          onNavigateCases={onNavigateCases}
          onOpenAiModelsSettings={onOpenAiModelsSettings}
        />
      ) : null}
    </div>
  )
}
