import * as React from "react"
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  BrushIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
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
  MinusIcon,
  PentagonIcon,
  PlusIcon,
  Redo2Icon,
  RefreshCwIcon,
  RotateCcwIcon,
  ScissorsIcon,
  SlidersHorizontalIcon,
  SquareIcon,
  Undo2Icon,
  UploadIcon,
  ZoomInIcon,
} from "lucide-react"
import type { ArtifactRef, DraftRecord, Vec2 } from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { ContinuousSliceStrip } from "@/components/ContinuousSliceStrip"
import {
  type ContourCommitPayload,
  MedicalMprViewport,
  type StrokeCommitPayload,
  type ViewportSegmentLayer,
} from "@/components/MedicalMprViewport"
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
import {
  type StudioCommitLifecycle,
  StudioDraftController,
  type StudioDraftControllerState,
} from "@/lib/studio-draft-controller"
import {
  type MprPlane,
  STUDIO_WINDOW_PRESETS,
  type StudioToolId,
  type StudioViewMode,
  clampVoxel,
  describePlaneGeometry,
  getSegmentColorRgb,
  getSliceIndexForPlane,
  isContourTool,
  isEditingTool,
  planePixelToWorldLPS,
  withSliceIndexForPlane,
} from "@/lib/studio-mpr-geometry"
import type {
  StudioDiagnosticError,
  StudioStudyItem,
} from "@/lib/studio-types"
import { StudioVolumeStore } from "@/lib/studio-volume-store"

export interface StudyUnsavedGuardState {
  readonly dirty: boolean
  readonly unconfirmedCount: number
  readonly commitLifecycle: StudioCommitLifecycle
  readonly discardPending: () => void
}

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
  readonly onDraftHeadUpdated?: (info: {
    readonly projectId: string
    readonly volumeId: string
    readonly draftId: string
    readonly head: ArtifactRef
    readonly approvedHead: ArtifactRef | null
  }) => void
  readonly onUnsavedStateChange?: (state: StudyUnsavedGuardState) => void
  readonly onOpenImportSeg: (study: StudioStudyItem) => void
  readonly onReturnToProject: () => void
  readonly onRefreshStudy: () => Promise<void>
}

interface SegmentLayerPref {
  readonly visible: boolean
  readonly opacity: number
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

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  if (target.isContentEditable) return true
  return false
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
  onDraftHeadUpdated,
  onUnsavedStateChange,
  onOpenImportSeg,
  onReturnToProject,
  onRefreshStudy,
}: StudyWorkspaceViewProps) {
  const [nx, ny, nz] = study.dimensionsXYZ
  const initialClampedZ = Math.max(0, Math.min(Math.max(0, nz - 1), Math.trunc(sliceIndex)))

  const [viewMode, setViewMode] = React.useState<StudioViewMode>("mpr")
  const [activePlane, setActivePlane] = React.useState<MprPlane>("axial")
  const [activeTool, setActiveTool] = React.useState<StudioToolId>("crosshair")
  const [crosshairVoxel, setCrosshairVoxel] = React.useState<[number, number, number]>(() => [
    Math.floor(nx / 2),
    Math.floor(ny / 2),
    initialClampedZ,
  ])
  const [zoom, setZoom] = React.useState<number>(1)
  const [pan, setPan] = React.useState<[number, number]>([0, 0])
  const [windowWidth, setWindowWidth] = React.useState<number>(STUDIO_WINDOW_PRESETS[0].width)
  const [windowLevel, setWindowLevel] = React.useState<number>(STUDIO_WINDOW_PRESETS[0].level)
  const [brushRadiusMm, setBrushRadiusMm] = React.useState<number>(6)
  const [showOverlay, setShowOverlay] = React.useState<boolean>(true)
  const [viewportRevision, setViewportRevision] = React.useState<number>(1)
  const [activeContourPoints, setActiveContourPoints] = React.useState<Vec2[]>([])
  const [liveAnnouncement, setLiveAnnouncement] = React.useState<string>("")

  const [isCreatingDraft, setIsCreatingDraft] = React.useState(false)
  const [draftError, setDraftError] = React.useState<StudioDiagnosticError | null>(null)
  const [isRefreshing, setIsRefreshing] = React.useState(false)

  const activeSeg = study.segmentations[0] ?? null
  const activeDraft =
    study.drafts.find((d) => d.draftId === activeDraftId) ??
    study.drafts.find((d) => d.status === "open") ??
    null

  const [selectedSegmentPref, setSelectedSegmentPref] = React.useState<string | null>(
    () => activeSeg?.segments[0]?.segmentId ?? null,
  )
  const selectedSegmentId: string | null = activeSeg
    ? selectedSegmentPref && activeSeg.segments.some((s) => s.segmentId === selectedSegmentPref)
      ? selectedSegmentPref
      : (activeSeg.segments[0]?.segmentId ?? null)
    : null

  const [layerPrefs, setLayerPrefs] = React.useState<Record<string, SegmentLayerPref>>(() => {
    const initial: Record<string, SegmentLayerPref> = {}
    if (activeSeg) {
      for (const seg of activeSeg.segments) {
        initial[seg.segmentId] = {
          visible: true,
          opacity: seg.segmentNumber === 1 ? 0.36 : 0.72,
        }
      }
    }
    return initial
  })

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
    // Recreate ONLY when study / client / workspaceId changes (preserved across mode switches!)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, study.projectId, study.volumeRef.id, study.volumeRef.revision, volumeStore])

  const draftState: StudioDraftControllerState = React.useSyncExternalStore(
    React.useCallback((onChange) => draftController.subscribe(onChange), [draftController]),
    React.useCallback(() => draftController.getState(), [draftController]),
  )

  React.useEffect(() => {
    const allSegmentIds = activeSeg?.segments.map((s) => s.segmentId) ?? []
    draftController.setCallbacks({
      onDraftCreated: (createdDraft) => {
        onSelectDraft(study.projectId, study.volumeRef.id, createdDraft.draftId)
      },
      onHeadCommitted: (info) => {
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
      },
    })
  }, [
    draftController,
    volumeStore,
    activeSeg,
    onSelectDraft,
    onDraftHeadUpdated,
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
      commitLifecycle: draftState.commitLifecycle,
      discardPending: () => {
        draftController.discardPending()
      },
    })
  }, [
    onUnsavedStateChange,
    draftState.hasUnconfirmedChanges,
    draftState.unconfirmedCount,
    draftState.commitLifecycle,
    draftController,
  ])

  React.useEffect(() => {
    return () => {
      onUnsavedStateChange?.({
        dirty: false,
        unconfirmedCount: 0,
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

  // Active segmentation reference reflects latest confirmed draft head!
  const effectiveSegRef: ArtifactRef | null =
    draftState.confirmedHead ?? activeDraft?.head ?? activeSeg?.ref ?? null

  const segmentLayers = React.useMemo<ViewportSegmentLayer[]>(() => {
    if (!activeSeg) return []
    return activeSeg.segments.map((seg, idx) => {
      const pref = layerPrefs[seg.segmentId]
      return {
        segmentId: seg.segmentId,
        segmentNumber: seg.segmentNumber,
        label: seg.label,
        visible: pref?.visible ?? true,
        opacity: pref?.opacity ?? (seg.segmentNumber === 1 ? 0.36 : 0.72),
        colorRgb: getSegmentColorRgb(seg.segmentNumber, idx),
      }
    })
  }, [activeSeg, layerPrefs])

  // Load 3D masks for visible segments so Coronal & Sagittal viewports display real overlays
  React.useEffect(() => {
    if (!showOverlay || !effectiveSegRef) return
    for (const layer of segmentLayers) {
      if (layer.visible) {
        void volumeStore.ensureFullSegmentMask(effectiveSegRef, layer.segmentId)
      }
    }
  }, [volumeStore, showOverlay, effectiveSegRef, segmentLayers])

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
      if (clamped[2] !== sliceIndex) {
        onSliceChange(study.projectId, study.volumeRef.id, clamped[2])
      }
    },
    [study.regularGrid, study.projectId, study.volumeRef.id, sliceIndex, onSliceChange],
  )

  const stepPlaneSlice = React.useCallback(
    (plane: MprPlane, delta: number) => {
      setCrosshairVoxel((prev) => {
        const cur = getSliceIndexForPlane(prev, plane)
        const next = withSliceIndexForPlane(study.regularGrid, prev, plane, cur + delta)
        if (next[2] !== prev[2]) {
          queueMicrotask(() => {
            onSliceChange(study.projectId, study.volumeRef.id, next[2])
          })
        }
        return next
      })
      setViewportRevision((r) => r + 1)
    },
    [study.regularGrid, study.projectId, study.volumeRef.id, onSliceChange],
  )

  const selectTool = React.useCallback((nextTool: StudioToolId) => {
    setActiveTool(nextTool)
    if (!isContourTool(nextTool)) {
      setActiveContourPoints([])
    }
    if (isEditingTool(nextTool)) {
      setViewMode("refine")
      setLiveAnnouncement("已自动切换至单层与连续切片带精修模式")
    }
  }, [])

  const selectMode = React.useCallback((nextMode: StudioViewMode) => {
    setViewMode(nextMode)
    setActiveContourPoints([])
    if (nextMode === "mpr" && isEditingTool(activeTool)) {
      setActiveTool("crosshair")
    }
    setLiveAnnouncement(
      nextMode === "mpr"
        ? "已切换至三平面正交 MPR 阅片模式"
        : "已切换至单层与连续切片带精修模式",
    )
  }, [activeTool])

  const handleCommitStroke = React.useCallback(
    (payload: StrokeCommitPayload) => {
      if (!activeSeg || !selectedSegmentId) return
      void draftController.enqueueStroke({
        baseSegmentation: activeSeg.ref,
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
    [activeSeg, selectedSegmentId, draftController],
  )

  const handleCommitContour = React.useCallback(
    (payload: ContourCommitPayload) => {
      if (!activeSeg || !selectedSegmentId) return
      setActiveContourPoints([])
      const hiddenSegmentIds = segmentLayers
        .filter((l) => !l.visible)
        .map((l) => l.segmentId)
      void draftController.applyContour({
        baseSegmentation: activeSeg.ref,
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
    [activeSeg, selectedSegmentId, segmentLayers, draftController],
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
      draftController.bindDraft(created)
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
        setZoom((z) => Math.min(8, Math.round(z * 1.25 * 100) / 100))
      } else if (key === "-") {
        event.preventDefault()
        setZoom((z) => Math.max(0.25, Math.round(z * 0.8 * 100) / 100))
      } else if (key === "0") {
        event.preventDefault()
        setZoom(1)
        setPan([0, 0])
      } else if (key === "ArrowUp" || key === "PageUp") {
        event.preventDefault()
        stepPlaneSlice(activePlane, 1)
      } else if (key === "ArrowDown" || key === "PageDown") {
        event.preventDefault()
        stepPlaneSlice(activePlane, -1)
      } else if (key === "Enter" && isContourTool(activeTool) && activeContourPoints.length >= 3) {
        event.preventDefault()
        commitActiveContourPoints()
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
    activeContourPoints.length,
    commitActiveContourPoints,
  ])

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

  const canEdit = Boolean(activeSeg && selectedSegmentId)

  const activePresetId =
    STUDIO_WINDOW_PRESETS.find((p) => p.width === windowWidth && p.level === windowLevel)?.id ??
    "custom"

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-3 p-3 lg:flex-row"
      data-testid="study-workspace-view"
      data-project-id={study.projectId}
      data-volume-id={study.volumeRef.id}
      data-view-mode={viewMode}
      data-active-plane={activePlane}
      data-active-tool={activeTool}
      data-active-segment={selectedSegmentId ?? ""}
      data-draft-id={draftState.draftId ?? ""}
      data-confirmed-head={effectiveSegRef ? formatArtifactRef(effectiveSegRef) : ""}
      data-commit-state={draftState.commitLifecycle}
      data-isolated-late-receipts={String(draftState.isolatedLateReceiptCount)}
    >
      {/* Left / Main Neutral Dark Medical Canvas + Unified Toolbar */}
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        {/* Top Study Scope & Authoritative Revision / Approval / Commit Status Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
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
            <h1 className="truncate text-sm font-semibold" data-testid="study-title">
              {study.name}
            </h1>
            <Badge variant="outline" data-testid="study-status-badge">
              {studyStatusLabel(study.status)}
            </Badge>
          </div>

          {/* Authoritative Status Pills (AC2): Current Revision, Approved Head (or null), Commit Lifecycle */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px]"
              data-testid="status-current-revision"
              title="Core 权威当前修订"
            >
              <span className="text-muted-foreground">当前修订:</span>
              <span className="font-semibold text-foreground">
                {effectiveSegRef ? formatArtifactRef(effectiveSegRef) : "无分割"}
              </span>
            </span>

            <span
              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px]"
              data-testid="status-approved-head"
              data-approved-null={draftState.approvedHead === null ? "true" : "false"}
              title="当前本地认可版本（未批准时显式为空值）"
            >
              <span className="text-muted-foreground">认可版本:</span>
              <span className="font-semibold text-foreground">
                {draftState.approvedHead
                  ? formatArtifactRef(draftState.approvedHead)
                  : "未认可 / null"}
              </span>
            </span>

            <span
              data-testid="status-commit-badge"
              data-commit-state={draftState.commitLifecycle}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${commitBadgeClassName(draftState.commitLifecycle)}`}
            >
              {draftState.commitLifecycle === "submitting" ? (
                <RefreshCwIcon className="size-3 animate-spin" aria-hidden="true" />
              ) : draftState.commitLifecycle === "saved" ? (
                <CheckCircle2Icon className="size-3" aria-hidden="true" />
              ) : draftState.commitLifecycle === "conflict" ||
                draftState.commitLifecycle === "retry" ? (
                <AlertTriangleIcon className="size-3" aria-hidden="true" />
              ) : null}
              {commitLifecycleLabel(draftState.commitLifecycle, draftState.unconfirmedCount)}
            </span>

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

        {/* Accessible Medical Viewer & Refinement Toolbar (outside image canvas -> zero occlusion!) */}
        <div
          role="toolbar"
          aria-label="阅片与精修工具栏"
          data-testid="study-toolbar"
          className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 py-1.5 text-xs"
        >
          {/* Mode Switcher */}
          <div role="group" aria-label="视图模式" className="flex items-center gap-1">
            <Button
              type="button"
              variant={viewMode === "mpr" ? "default" : "ghost"}
              size="xs"
              aria-pressed={viewMode === "mpr"}
              onClick={() => selectMode("mpr")}
              data-testid="mode-mpr-btn"
              title="三平面正交 MPR 阅片 (M)"
            >
              <Grid2x2Icon data-icon="inline-start" aria-hidden="true" />
              三平面 MPR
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
              单层精修
            </Button>
          </div>

          <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px bg-border" />

          {/* Navigation Tools */}
          <div role="group" aria-label="阅片导航工具" className="flex items-center gap-1">
            <Button
              type="button"
              variant={activeTool === "crosshair" ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={activeTool === "crosshair"}
              onClick={() => selectTool("crosshair")}
              data-testid="tool-crosshair-btn"
              title="定位 / 联动十字线 (V)"
            >
              <CrosshairIcon data-icon="inline-start" aria-hidden="true" />
              定位
            </Button>
            <Button
              type="button"
              variant={activeTool === "pan" ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={activeTool === "pan"}
              onClick={() => selectTool("pan")}
              data-testid="tool-pan-btn"
              title="平移视口 (H)"
            >
              <HandIcon data-icon="inline-start" aria-hidden="true" />
              平移
            </Button>
            <Button
              type="button"
              variant={activeTool === "zoom" ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={activeTool === "zoom"}
              onClick={() => selectTool("zoom")}
              data-testid="tool-zoom-btn"
              title="缩放视口 (Z)"
            >
              <ZoomInIcon data-icon="inline-start" aria-hidden="true" />
              缩放
            </Button>
            <Button
              type="button"
              variant={activeTool === "window-level" ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={activeTool === "window-level"}
              onClick={() => selectTool("window-level")}
              data-testid="tool-wl-btn"
              title="拖拽调窗 W/L (W)"
            >
              <SlidersHorizontalIcon data-icon="inline-start" aria-hidden="true" />
              调窗
            </Button>
          </div>

          <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px bg-border" />

          {/* Refinement Tools (auto-enter Single-Slice + Continuous Slice-Strip Refinement Mode!) */}
          <div role="group" aria-label="精修编辑工具" className="flex items-center gap-1">
            <Button
              type="button"
              variant={activeTool === "brush" ? "default" : "ghost"}
              size="xs"
              disabled={!canEdit}
              aria-pressed={activeTool === "brush"}
              onClick={() => selectTool("brush")}
              data-testid="tool-brush-btn"
              title="物理毫米画笔 — 自动进入单层精修 (B)"
            >
              <BrushIcon data-icon="inline-start" aria-hidden="true" />
              画笔 (B)
            </Button>
            <Button
              type="button"
              variant={activeTool === "erase" ? "default" : "ghost"}
              size="xs"
              disabled={!canEdit}
              aria-pressed={activeTool === "erase"}
              onClick={() => selectTool("erase")}
              data-testid="tool-erase-btn"
              title="物理毫米擦除 — 自动进入单层精修 (E)"
            >
              <EraserIcon data-icon="inline-start" aria-hidden="true" />
              擦除 (E)
            </Button>
            <Button
              type="button"
              variant={activeTool === "contour-fill" ? "default" : "ghost"}
              size="xs"
              disabled={!canEdit}
              aria-pressed={activeTool === "contour-fill"}
              onClick={() => selectTool("contour-fill")}
              data-testid="tool-contour-btn"
              title="闭合矢量轮廓填充 (C)"
            >
              <PentagonIcon data-icon="inline-start" aria-hidden="true" />
              轮廓 (C)
            </Button>
            <Button
              type="button"
              variant={activeTool === "scissors-cut" ? "default" : "ghost"}
              size="xs"
              disabled={!canEdit}
              aria-pressed={activeTool === "scissors-cut"}
              onClick={() => selectTool("scissors-cut")}
              data-testid="tool-scissors-cut-btn"
              title="剪切移除内部 (X)"
            >
              <ScissorsIcon data-icon="inline-start" aria-hidden="true" />
              剪切移除 (X)
            </Button>
            <Button
              type="button"
              variant={activeTool === "scissors-keep" ? "default" : "ghost"}
              size="xs"
              disabled={!canEdit}
              aria-pressed={activeTool === "scissors-keep"}
              onClick={() => selectTool("scissors-keep")}
              data-testid="tool-scissors-keep-btn"
              title="剪切保留内部 (K)"
            >
              <ScissorsIcon data-icon="inline-start" aria-hidden="true" />
              剪切保留 (K)
            </Button>
          </div>

          <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px bg-border" />

          {/* Physical Brush Radius (mm) */}
          <div role="group" aria-label="画笔物理半径" className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="减小画笔半径"
              data-testid="brush-radius-dec-btn"
              title="减小半径 ([)"
              onClick={() => setBrushRadiusMm((r) => Math.max(1, Math.round((r - 1) * 10) / 10))}
            >
              <MinusIcon aria-hidden="true" />
            </Button>
            <input
              type="range"
              min={1}
              max={30}
              step={0.5}
              value={brushRadiusMm}
              aria-label="画笔物理半径（毫米）"
              data-testid="brush-radius-slider"
              onChange={(e) => setBrushRadiusMm(Number(e.target.value))}
              className="h-1.5 w-16 cursor-pointer accent-brand-clay"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="增大画笔半径"
              data-testid="brush-radius-inc-btn"
              title="增大半径 (])"
              onClick={() => setBrushRadiusMm((r) => Math.min(50, Math.round((r + 1) * 10) / 10))}
            >
              <PlusIcon aria-hidden="true" />
            </Button>
            <span
              className="min-w-[46px] font-mono text-[11px] text-muted-foreground"
              data-testid="brush-radius-readout"
            >
              {brushRadiusMm.toFixed(1)}mm
            </span>
          </div>

          <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px bg-border" />

          {/* Undo / Redo */}
          <div role="group" aria-label="撤销与重做" className="flex items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!draftState.draftId || draftState.undoBusy}
              onClick={() => void draftController.undo()}
              data-testid="tool-undo-btn"
              title="撤销上一笔已确认编辑 (Ctrl+Z)"
            >
              <Undo2Icon data-icon="inline-start" aria-hidden="true" />
              撤销
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!draftState.draftId || draftState.undoBusy}
              onClick={() => void draftController.redo()}
              data-testid="tool-redo-btn"
              title="重做 (Ctrl+Y / Ctrl+Shift+Z)"
            >
              <Redo2Icon data-icon="inline-start" aria-hidden="true" />
              重做
            </Button>
          </div>

          {/* Contour Polygon Apply/Cancel actions when vertices placed */}
          {isContourTool(activeTool) && activeContourPoints.length > 0 ? (
            <>
              <span role="separator" aria-orientation="vertical" className="mx-0.5 h-4 w-px bg-border" />
              <div role="group" aria-label="轮廓确认" className="flex items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  disabled={activeContourPoints.length < 3}
                  onClick={commitActiveContourPoints}
                  data-testid="contour-apply-btn"
                >
                  应用轮廓 ({activeContourPoints.length} 点)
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

          {/* Quick Zoom & View Reset */}
          <div className="ml-auto flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setZoom((z) => Math.max(0.25, Math.round(z * 0.8 * 100) / 100))}
              data-testid="zoom-out-btn"
              title="缩小 (-)"
            >
              -
            </Button>
            <span className="min-w-[40px] text-center font-mono text-[11px]" data-testid="zoom-readout">
              {Math.round(zoom * 100)}%
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setZoom((z) => Math.min(8, Math.round(z * 1.25 * 100) / 100))}
              data-testid="zoom-in-btn"
              title="放大 (+)"
            >
              +
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="重置缩放和平移"
              title="重置视图 (0)"
              data-testid="view-reset-btn"
              onClick={() => {
                setZoom(1)
                setPan([0, 0])
              }}
            >
              <RotateCcwIcon aria-hidden="true" />
            </Button>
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
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    onClick={() => void draftController.retryPending()}
                    data-testid="commit-retry-btn"
                  >
                    同键重试
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => draftController.discardPending()}
                  data-testid="commit-discard-btn"
                >
                  放弃待提交
                </Button>
              </div>
            </div>
          </Alert>
        ) : null}

        {/* Main Neutral Dark Medical Canvas Container (#0F1115) */}
        <div
          className="flex min-h-[480px] flex-1 flex-col overflow-hidden rounded-xl border border-medical-canvas-border bg-medical-canvas text-medical-canvas-fg"
          data-testid="medical-canvas"
          data-project-id={study.projectId}
          data-volume-id={study.volumeRef.id}
        >
          {/* Compact Window/Level & Overlay Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-medical-canvas-border bg-medical-canvas-elevated px-3 py-1.5 text-xs">
            <div className="flex items-center gap-2 font-mono text-[11px] text-medical-canvas-muted">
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
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {STUDIO_WINDOW_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`wl-preset-${preset.id}`}
                  onClick={() => {
                    setWindowWidth(preset.width)
                    setWindowLevel(preset.level)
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
                <button
                  type="button"
                  onClick={() => setShowOverlay((v) => !v)}
                  data-testid="canvas-toggle-overlay"
                  className="ml-1 inline-flex items-center gap-1 rounded-md border border-medical-canvas-border bg-white/5 px-2 py-0.5 text-[11px] font-medium text-medical-canvas-fg hover:bg-white/10"
                >
                  {showOverlay ? (
                    <EyeIcon className="size-3" aria-hidden="true" />
                  ) : (
                    <EyeOffIcon className="size-3" aria-hidden="true" />
                  )}
                  分割叠加
                </button>
              ) : null}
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
          ) : viewMode === "mpr" ? (
            <div
              className="grid min-h-0 flex-1 grid-cols-1 gap-2 p-2 md:grid-cols-12"
              data-testid="mpr-3plane-grid"
            >
              <div className="flex min-h-[300px] md:col-span-7">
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
                  brushRadiusMm={brushRadiusMm}
                  segmentationRef={effectiveSegRef}
                  selectedSegmentId={selectedSegmentId}
                  segmentLayers={segmentLayers}
                  showOverlay={showOverlay}
                  canEdit={canEdit}
                  unconfirmedPreviews={draftState.unconfirmedPreviews}
                  pendingContour={draftState.pendingContour}
                  activeContourPoints={activePlane === "axial" ? activeContourPoints : []}
                  storeRevision={storeRevision}
                  viewportRevision={viewportRevision}
                  onActivatePlane={setActivePlane}
                  onCrosshairChange={updateCrosshair}
                  onSliceStep={stepPlaneSlice}
                  onZoomChange={setZoom}
                  onPanChange={setPan}
                  onWindowLevelChange={(w, l) => {
                    setWindowWidth(w)
                    setWindowLevel(l)
                  }}
                  onActiveStrokeChange={(active) => draftController.setActiveStrokeLocal(active)}
                  onCommitStroke={handleCommitStroke}
                  onAddContourPoint={(p, pt) => {
                    setActivePlane(p)
                    setActiveContourPoints((prev) => [...prev, pt])
                  }}
                  onCommitContour={handleCommitContour}
                />
              </div>

              <div className="flex min-h-0 flex-col gap-2 md:col-span-5">
                <MedicalMprViewport
                  store={volumeStore}
                  plane="coronal"
                  activeTool={activeTool}
                  crosshairVoxel={crosshairVoxel}
                  zoom={zoom}
                  pan={pan}
                  windowWidth={windowWidth}
                  windowLevel={windowLevel}
                  brushRadiusMm={brushRadiusMm}
                  segmentationRef={effectiveSegRef}
                  selectedSegmentId={selectedSegmentId}
                  segmentLayers={segmentLayers}
                  showOverlay={showOverlay}
                  canEdit={canEdit}
                  unconfirmedPreviews={draftState.unconfirmedPreviews}
                  pendingContour={draftState.pendingContour}
                  activeContourPoints={activePlane === "coronal" ? activeContourPoints : []}
                  storeRevision={storeRevision}
                  viewportRevision={viewportRevision}
                  onActivatePlane={setActivePlane}
                  onCrosshairChange={updateCrosshair}
                  onSliceStep={stepPlaneSlice}
                  onZoomChange={setZoom}
                  onPanChange={setPan}
                  onWindowLevelChange={(w, l) => {
                    setWindowWidth(w)
                    setWindowLevel(l)
                  }}
                  onActiveStrokeChange={(active) => draftController.setActiveStrokeLocal(active)}
                  onCommitStroke={handleCommitStroke}
                  onAddContourPoint={(p, pt) => {
                    setActivePlane(p)
                    setActiveContourPoints((prev) => [...prev, pt])
                  }}
                  onCommitContour={handleCommitContour}
                />
                <MedicalMprViewport
                  store={volumeStore}
                  plane="sagittal"
                  activeTool={activeTool}
                  crosshairVoxel={crosshairVoxel}
                  zoom={zoom}
                  pan={pan}
                  windowWidth={windowWidth}
                  windowLevel={windowLevel}
                  brushRadiusMm={brushRadiusMm}
                  segmentationRef={effectiveSegRef}
                  selectedSegmentId={selectedSegmentId}
                  segmentLayers={segmentLayers}
                  showOverlay={showOverlay}
                  canEdit={canEdit}
                  unconfirmedPreviews={draftState.unconfirmedPreviews}
                  pendingContour={draftState.pendingContour}
                  activeContourPoints={activePlane === "sagittal" ? activeContourPoints : []}
                  storeRevision={storeRevision}
                  viewportRevision={viewportRevision}
                  onActivatePlane={setActivePlane}
                  onCrosshairChange={updateCrosshair}
                  onSliceStep={stepPlaneSlice}
                  onZoomChange={setZoom}
                  onPanChange={setPan}
                  onWindowLevelChange={(w, l) => {
                    setWindowWidth(w)
                    setWindowLevel(l)
                  }}
                  onActiveStrokeChange={(active) => draftController.setActiveStrokeLocal(active)}
                  onCommitStroke={handleCommitStroke}
                  onAddContourPoint={(p, pt) => {
                    setActivePlane(p)
                    setActiveContourPoints((prev) => [...prev, pt])
                  }}
                  onCommitContour={handleCommitContour}
                />
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col" data-testid="single-slice-refine-view">
              <div className="flex min-h-[320px] flex-1 p-2">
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
                  brushRadiusMm={brushRadiusMm}
                  segmentationRef={effectiveSegRef}
                  selectedSegmentId={selectedSegmentId}
                  segmentLayers={segmentLayers}
                  showOverlay={showOverlay}
                  canEdit={canEdit}
                  unconfirmedPreviews={draftState.unconfirmedPreviews}
                  pendingContour={draftState.pendingContour}
                  activeContourPoints={activeContourPoints}
                  storeRevision={storeRevision}
                  viewportRevision={viewportRevision}
                  onActivatePlane={setActivePlane}
                  onCrosshairChange={updateCrosshair}
                  onSliceStep={stepPlaneSlice}
                  onZoomChange={setZoom}
                  onPanChange={setPan}
                  onWindowLevelChange={(w, l) => {
                    setWindowWidth(w)
                    setWindowLevel(l)
                  }}
                  onActiveStrokeChange={(active) => draftController.setActiveStrokeLocal(active)}
                  onCommitStroke={handleCommitStroke}
                  onAddContourPoint={(_p, pt) => {
                    setActiveContourPoints((prev) => [...prev, pt])
                  }}
                  onCommitContour={handleCommitContour}
                />
              </div>

              <ContinuousSliceStrip
                store={volumeStore}
                plane={activePlane}
                currentSlice={activePlaneSlice}
                sliceCount={activePlaneDesc.sliceCount}
                windowWidth={windowWidth}
                windowLevel={windowLevel}
                segmentationRef={effectiveSegRef}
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

      {/* Right Inspector Panel: Target Segment & Layers, Draft & History, Spatial Metadata */}
      <aside
        className="flex w-full shrink-0 flex-col gap-3.5 rounded-xl border border-border bg-card p-3.5 text-card-foreground lg:w-[320px] lg:overflow-y-auto"
        data-testid="study-inspector"
      >
        {/* Segmentation Target & Layer Manager (AC1 & AC3 Hidden Segment Invariance) */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <LayersIcon className="size-4 text-warm-clay" />
              目标对象与图层 ({activeSeg?.segments.length ?? 0})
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

                  return (
                    <div
                      key={layer.segmentId}
                      data-testid={`segment-row-${layer.segmentId}`}
                      data-selected={isTarget ? "true" : "false"}
                      data-visible={layer.visible ? "true" : "false"}
                      className={`flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-xs transition-colors ${
                        isTarget
                          ? "border-ring bg-accent/60"
                          : "border-border/80 bg-background"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <button
                          type="button"
                          onClick={() => setSelectedSegmentPref(layer.segmentId)}
                          data-testid={`segment-select-${layer.segmentId}`}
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
                          aria-label={`${layer.visible ? "隐藏" : "显示"} ${layer.label}`}
                          aria-pressed={layer.visible}
                          data-testid={`segment-vis-${layer.segmentId}`}
                          onClick={() => {
                            setLayerPrefs((prev) => ({
                              ...prev,
                              [layer.segmentId]: {
                                visible: !(prev[layer.segmentId]?.visible ?? true),
                                opacity: prev[layer.segmentId]?.opacity ?? layer.opacity,
                              },
                            }))
                          }}
                          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          {layer.visible ? (
                            <EyeIcon className="size-3.5" />
                          ) : (
                            <EyeOffIcon className="size-3.5 opacity-60" />
                          )}
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <span className="font-mono" data-testid={`segment-voxels-${layer.segmentId}`}>
                          {liveVoxels.toLocaleString()} 体素 · {liveVolMl.toFixed(2)} mL
                        </span>
                        <div className="flex items-center gap-1">
                          <input
                            type="range"
                            min={10}
                            max={100}
                            step={5}
                            value={Math.round(layer.opacity * 100)}
                            aria-label={`${layer.label} 图层不透明度`}
                            data-testid={`segment-opacity-${layer.segmentId}`}
                            onChange={(e) => {
                              const nextOpacity = Number(e.target.value) / 100
                              setLayerPrefs((prev) => ({
                                ...prev,
                                [layer.segmentId]: {
                                  visible: prev[layer.segmentId]?.visible ?? true,
                                  opacity: nextOpacity,
                                },
                              }))
                            }}
                            className="h-1 w-14 cursor-pointer accent-brand-clay"
                          />
                          <span className="w-7 text-right font-mono text-[10px]">
                            {Math.round(layer.opacity * 100)}%
                          </span>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              当前 CT 尚未关联参考分割，可点击“导入 SEG”流式上传匹配的 DICOM SEG 或 NIfTI 掩膜。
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
                const isSelected = (draftState.draftId ?? activeDraft?.draftId) === draft.draftId
                const displayHead =
                  isSelected && draftState.confirmedHead ? draftState.confirmedHead : draft.head
                return (
                  <button
                    key={draft.draftId}
                    type="button"
                    data-testid={`draft-item-${draft.draftId}`}
                    onClick={() => {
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
              <dt className="text-muted-foreground">强度 HU</dt>
              <dd className="font-mono font-medium" data-testid="inspector-crosshair-hu">
                {crosshairHu !== null ? `${Math.round(crosshairHu)} HU` : "—"}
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
        </section>
      </aside>
    </div>
  )
}
