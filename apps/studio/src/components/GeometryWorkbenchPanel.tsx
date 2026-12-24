import * as React from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CompassIcon,
  EyeIcon,
  EyeOffIcon,
  Grid3x3Icon,
  LayersIcon,
  PlayIcon,
  RulerIcon,
  ScissorsIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "lucide-react"
import type {
  ArtifactRef,
  BooleanOperationKind,
  BooleanOutputMode,
  ConnectivityRule,
  DistanceDefinition,
  PlaneOnPlaneSide,
  RegularGrid,
  ResampleInterpolation,
  SplitByPlaneOutputMode,
  SurfaceDistanceApproximationMode,
  Vec3,
} from "@medical-spatial/contracts"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { formatArtifactRef } from "@/lib/studio-core"
import {
  type GeometryPreviewOverlaySpec,
  type GeometryWorkbenchTab,
  type StudioGeometryController,
  type StudioGeometryControllerState,
  buildTargetGridForResample,
  computeEuclideanDistancePreviewMm,
  computeSplitPlanePreset,
  gridSpacingMmFromGrid,
  normalizeVector3,
  parseStrictFiniteNumber,
  validateResampleSpacingMm,
  validateSplitPlaneInputs,
  voxelCenterToLps,
} from "@/lib/studio-geometry-controller"
import type {
  StudioFormalMeshRecord,
  StudioPointLandmarkRecord,
} from "@/lib/studio-spatial-controller"
import type { StudioSegmentationSummary } from "@/lib/studio-types"

export interface GeometryWorkbenchPanelProps {
  readonly controller: StudioGeometryController
  readonly state: StudioGeometryControllerState
  readonly volumeRef: ArtifactRef
  readonly grid: RegularGrid
  readonly crosshairVoxel: readonly [number, number, number]
  readonly activeSegmentationRef: ArtifactRef | null
  readonly activeDraftId: string | null
  readonly activeDraftHead: ArtifactRef | null
  readonly segmentations: readonly StudioSegmentationSummary[]
  readonly selectedSegmentId: string | null
  readonly formalMeshes: readonly StudioFormalMeshRecord[]
  readonly landmarks: readonly StudioPointLandmarkRecord[]
  readonly onFocusPointLPS?: (pointLPS: Vec3) => void
}

function parseStrictVec3(
  inputs: readonly [string, string, string],
): Vec3 | null {
  const x = parseStrictFiniteNumber(inputs[0])
  const y = parseStrictFiniteNumber(inputs[1])
  const z = parseStrictFiniteNumber(inputs[2])
  if (x === null || y === null || z === null) return null
  return [x, y, z]
}

function formatVec3Mm(v: Vec3): string {
  return `(${v[0].toFixed(2)}, ${v[1].toFixed(2)}, ${v[2].toFixed(2)}) mm`
}

const TAB_ITEMS: ReadonlyArray<{
  readonly id: GeometryWorkbenchTab
  readonly label: string
}> = [
  { id: "distance", label: "距离" },
  { id: "components", label: "连通域" },
  { id: "boolean", label: "并交差" },
  { id: "resample", label: "重采样" },
  { id: "split", label: "平面划分" },
]

export function GeometryWorkbenchPanel({
  controller,
  state,
  volumeRef,
  grid,
  crosshairVoxel,
  activeSegmentationRef,
  activeDraftId,
  activeDraftHead,
  segmentations,
  selectedSegmentId,
  formalMeshes,
  landmarks,
  onFocusPointLPS,
}: GeometryWorkbenchPanelProps) {
  const [activeTab, setActiveTab] =
    React.useState<GeometryWorkbenchTab>("distance")

  const initialSpacing = React.useMemo(() => gridSpacingMmFromGrid(grid), [grid])
  const defaultOrigin = React.useMemo(
    () => voxelCenterToLps(grid, crosshairVoxel),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [grid],
  )

  // --- Tab 1: Distance state ---
  const [distanceDef, setDistanceDef] =
    React.useState<DistanceDefinition>("point-to-point")
  const [pointASource, setPointASource] = React.useState<string>("inline")
  const [pointBSource, setPointBSource] = React.useState<string>("inline")
  const [pointAInputs, setPointAInputs] = React.useState<[string, string, string]>(
    () => [
      defaultOrigin[0].toFixed(2),
      defaultOrigin[1].toFixed(2),
      defaultOrigin[2].toFixed(2),
    ],
  )
  const [pointBInputs, setPointBInputs] = React.useState<[string, string, string]>(
    () => [
      (defaultOrigin[0] + 10).toFixed(2),
      defaultOrigin[1].toFixed(2),
      defaultOrigin[2].toFixed(2),
    ],
  )
  const [meshAKey, setMeshAKey] = React.useState<string>("")
  const [meshBKey, setMeshBKey] = React.useState<string>("")
  const [surfaceApproxMode, setSurfaceApproxMode] =
    React.useState<SurfaceDistanceApproximationMode>("exact-continuous-triangle")

  // --- Tab 2: Connected Components state ---
  const [compConnectivity, setCompConnectivity] =
    React.useState<ConnectivityRule>("6-face")
  const [compMinVoxels, setCompMinVoxels] = React.useState<string>("1")
  const [compSegmentId, setCompSegmentId] = React.useState<string>(
    () => selectedSegmentId ?? segmentations[0]?.segments[0]?.segmentId ?? "",
  )

  // --- Tab 3: Boolean state ---
  const [boolOp, setBoolOp] = React.useState<BooleanOperationKind>("union")
  const [boolOutputMode, setBoolOutputMode] =
    React.useState<BooleanOutputMode>("derived-segmentation")
  const [boolOutputLabel, setBoolOutputLabel] = React.useState<string>("")
  const [leftSegKey, setLeftSegKey] = React.useState<string>("")
  const [rightSegKey, setRightSegKey] = React.useState<string>("")

  // --- Tab 4: Resample state ---
  const [resampleSourceKind, setResampleSourceKind] = React.useState<
    "volume" | "segmentation"
  >("segmentation")
  const [resampleSpacingInputs, setResampleSpacingInputs] = React.useState<
    [string, string, string]
  >(() => [
    Math.max(1, Number((initialSpacing[0] * 2).toFixed(2))).toFixed(2),
    Math.max(1, Number((initialSpacing[1] * 2).toFixed(2))).toFixed(2),
    Math.max(1, Number((initialSpacing[2]).toFixed(2))).toFixed(2),
  ])
  const [resampleInterp, setResampleInterp] =
    React.useState<ResampleInterpolation>("nearest")

  // --- Tab 5: Split By Plane state ---
  const [splitSegmentId, setSplitSegmentId] = React.useState<string>(
    () => selectedSegmentId ?? segmentations[0]?.segments[0]?.segmentId ?? "",
  )
  const [splitOriginInputs, setSplitOriginInputs] = React.useState<
    [string, string, string]
  >(() => [
    defaultOrigin[0].toFixed(2),
    defaultOrigin[1].toFixed(2),
    defaultOrigin[2].toFixed(2),
  ])
  const [splitNormalInputs, setSplitNormalInputs] = React.useState<
    [string, string, string]
  >(["1", "0", "0"])
  const [splitOnPlaneSide, setSplitOnPlaneSide] =
    React.useState<PlaneOnPlaneSide>("positive")
  const [splitOutputMode, setSplitOutputMode] =
    React.useState<SplitByPlaneOutputMode>("derived-segmentation")
  const [splitFrameOverride, setSplitFrameOverride] = React.useState<string>("")

  // Polish #1: Reset local form input states cleanly whenever studySessionId changes
  const prevStudySessionIdRef = React.useRef(state.studySessionId)
  React.useEffect(() => {
    if (prevStudySessionIdRef.current === state.studySessionId) return
    prevStudySessionIdRef.current = state.studySessionId
    const nextSpacing = gridSpacingMmFromGrid(grid)
    const nextOrigin = voxelCenterToLps(grid, crosshairVoxel)
    setPointASource("inline")
    setPointBSource("inline")
    setPointAInputs([
      nextOrigin[0].toFixed(2),
      nextOrigin[1].toFixed(2),
      nextOrigin[2].toFixed(2),
    ])
    setPointBInputs([
      (nextOrigin[0] + 10).toFixed(2),
      nextOrigin[1].toFixed(2),
      nextOrigin[2].toFixed(2),
    ])
    setMeshAKey("")
    setMeshBKey("")
    setCompMinVoxels("1")
    setCompSegmentId(selectedSegmentId ?? segmentations[0]?.segments[0]?.segmentId ?? "")
    setBoolOutputLabel("")
    setLeftSegKey("")
    setRightSegKey("")
    setResampleSpacingInputs([
      Math.max(1, Number((nextSpacing[0] * 2).toFixed(2))).toFixed(2),
      Math.max(1, Number((nextSpacing[1] * 2).toFixed(2))).toFixed(2),
      Math.max(1, Number(nextSpacing[2].toFixed(2))).toFixed(2),
    ])
    setSplitSegmentId(selectedSegmentId ?? segmentations[0]?.segments[0]?.segmentId ?? "")
    setSplitOriginInputs([
      nextOrigin[0].toFixed(2),
      nextOrigin[1].toFixed(2),
      nextOrigin[2].toFixed(2),
    ])
    setSplitNormalInputs(["1", "0", "0"])
    setSplitFrameOverride("")
  }, [state.studySessionId, grid, crosshairVoxel, selectedSegmentId, segmentations])

  // Build flat operand catalog across all segmentations in this study (including derived/resampled!)
  const allOperandOptions = React.useMemo(() => {
    const opts: Array<{
      readonly key: string
      readonly ref: ArtifactRef
      readonly segmentId: string
      readonly label: string
      readonly segName: string
    }> = []
    for (const seg of segmentations) {
      const effectiveRef =
        activeSegmentationRef && activeSegmentationRef.id === seg.ref.id
          ? activeSegmentationRef
          : seg.ref
      for (const item of seg.segments) {
        opts.push({
          key: `${effectiveRef.id}@${effectiveRef.revision}::${item.segmentId}`,
          ref: effectiveRef,
          segmentId: item.segmentId,
          label: item.label,
          segName: seg.name,
        })
      }
    }
    return opts
  }, [segmentations, activeSegmentationRef])

  const effectiveLeftOption =
    allOperandOptions.find((o) => o.key === leftSegKey) ??
    allOperandOptions[0] ??
    null
  const effectiveRightOption =
    allOperandOptions.find((o) => o.key === rightSegKey) ??
    allOperandOptions[1] ??
    allOperandOptions[0] ??
    null

  const primarySeg = segmentations[0] ?? null
  const primarySegRef = activeSegmentationRef ?? primarySeg?.ref ?? null
  const effectiveCompSegId =
    compSegmentId &&
    primarySeg?.segments.some((s) => s.segmentId === compSegmentId)
      ? compSegmentId
      : (selectedSegmentId ?? primarySeg?.segments[0]?.segmentId ?? "")
  const effectiveSplitSegId =
    splitSegmentId &&
    primarySeg?.segments.some((s) => s.segmentId === splitSegmentId)
      ? splitSegmentId
      : (selectedSegmentId ?? primarySeg?.segments[0]?.segmentId ?? "")

  const effectiveMeshA =
    formalMeshes.find((m) => m.key === meshAKey) ?? formalMeshes[0] ?? null
  const effectiveMeshB =
    formalMeshes.find((m) => m.key === meshBKey) ??
    formalMeshes[1] ??
    formalMeshes[0] ??
    null

  const parsedPointA: Vec3 | null = React.useMemo(() => {
    if (pointASource !== "inline") {
      const lm = landmarks.find((l) => l.key === pointASource)
      if (lm) return lm.pointLPS
    }
    return parseStrictVec3(pointAInputs)
  }, [pointASource, landmarks, pointAInputs])

  const parsedPointB: Vec3 | null = React.useMemo(() => {
    if (pointBSource !== "inline") {
      const lm = landmarks.find((l) => l.key === pointBSource)
      if (lm) return lm.pointLPS
    }
    return parseStrictVec3(pointBInputs)
  }, [pointBSource, landmarks, pointBInputs])

  const previewPointDistanceMm = React.useMemo(
    () =>
      parsedPointA && parsedPointB
        ? computeEuclideanDistancePreviewMm(parsedPointA, parsedPointB)
        : null,
    [parsedPointA, parsedPointB],
  )

  const parsedResampleSpacing: readonly [number, number, number] | null =
    React.useMemo(() => {
      const parsed = parseStrictVec3(resampleSpacingInputs)
      if (!parsed) return null
      if (validateResampleSpacingMm(parsed) !== null) return null
      return parsed
    }, [resampleSpacingInputs])

  const resamplePreviewGrid = React.useMemo(
    () =>
      parsedResampleSpacing
        ? buildTargetGridForResample(
            grid,
            parsedResampleSpacing,
            resampleSourceKind === "segmentation" ? "uint8" : grid.dtype,
          )
        : null,
    [grid, parsedResampleSpacing, resampleSourceKind],
  )

  const parsedSplitOrigin: Vec3 | null = React.useMemo(
    () => parseStrictVec3(splitOriginInputs),
    [splitOriginInputs],
  )

  const parsedSplitNormalRaw: Vec3 | null = React.useMemo(
    () => parseStrictVec3(splitNormalInputs),
    [splitNormalInputs],
  )

  const parsedSplitNormalUnit = React.useMemo(
    () => (parsedSplitNormalRaw ? normalizeVector3(parsedSplitNormalRaw) : null),
    [parsedSplitNormalRaw],
  )

  const isBusy = (tab: GeometryWorkbenchTab) =>
    state.inFlightFamilies.includes(tab)

  const handleToggleDistancePreview = () => {
    if (!parsedPointA || !parsedPointB || previewPointDistanceMm === null) {
      controller.reportValidationError(
        "distance",
        "端点 A / B 的 LPS 坐标必须均为有限数值（mm），无法生成空间预览。",
      )
      return
    }
    const nextOverlay: GeometryPreviewOverlaySpec = {
      kind: "distance",
      badgeKind: "preview",
      label: `预览（非正式结果）· ${previewPointDistanceMm.toFixed(2)} mm`,
      distance: {
        pointALps: parsedPointA,
        pointBLps: parsedPointB,
        labelA: "点 A",
        labelB: "点 B",
        distanceMm: previewPointDistanceMm,
        isFormal: false,
      },
    }
    controller.setPreviewOverlay(nextOverlay)
  }

  const handleApplySplitPreset = (preset: "axial" | "coronal" | "sagittal") => {
    const { originLPS, normalLPS } = computeSplitPlanePreset(
      grid,
      preset,
      crosshairVoxel,
    )
    setSplitOriginInputs([
      originLPS[0].toFixed(2),
      originLPS[1].toFixed(2),
      originLPS[2].toFixed(2),
    ])
    setSplitNormalInputs([
      normalLPS[0].toFixed(4),
      normalLPS[1].toFixed(4),
      normalLPS[2].toFixed(4),
    ])
    controller.setPreviewOverlay({
      kind: "split-plane",
      badgeKind: "preview",
      label: `预览（非正式结果）· ${preset} LPS 平面`,
      splitPlane: {
        originLPS,
        normalLPS,
        onPlaneSide: splitOnPlaneSide,
        isFormal: false,
      },
    })
  }

  const handlePreviewSplitPlane = () => {
    if (!parsedSplitOrigin || !parsedSplitNormalRaw) {
      controller.reportValidationError(
        "split",
        "平面原点与法向量必须均为有限数值（mm），无法预览平面。",
      )
      return
    }
    const validation = validateSplitPlaneInputs(
      parsedSplitOrigin,
      parsedSplitNormalRaw,
    )
    if (!validation.ok) {
      controller.reportValidationError("split", validation.message)
      return
    }
    controller.setPreviewOverlay({
      kind: "split-plane",
      badgeKind: "preview",
      label: "预览（非正式结果）· 切割平面",
      splitPlane: {
        originLPS: parsedSplitOrigin,
        normalLPS: validation.unitNormal,
        onPlaneSide: splitOnPlaneSide,
        isFormal: false,
      },
    })
  }

  const handlePreviewResampleGrid = () => {
    if (!parsedResampleSpacing || !resamplePreviewGrid) {
      controller.reportValidationError(
        "resample",
        "目标物理间距 X/Y/Z 必须均为严格大于 0 的有限数值（mm），无法预览目标网格。",
      )
      return
    }
    controller.setPreviewOverlay({
      kind: "resample",
      badgeKind: "preview",
      label: `预览（非正式结果）· ${resamplePreviewGrid.dimensionsXYZ.join("×")}`,
      resample: {
        sourceDimensionsXYZ: grid.dimensionsXYZ,
        sourceSpacingMm: initialSpacing,
        targetDimensionsXYZ: resamplePreviewGrid.dimensionsXYZ,
        targetSpacingMm: parsedResampleSpacing,
        interpolation: resampleInterp,
      },
    })
  }

  return (
    <section
      className="flex flex-col gap-2.5 rounded-lg border border-border/80 bg-card p-2.5"
      data-testid="geometry-workbench-panel"
      data-study-session-id={state.studySessionId}
      data-discarded-late-count={String(state.discardedLateResultCount)}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <CompassIcon className="size-4 text-warm-clay" />
          几何研究工作台
        </h2>
        <div className="flex items-center gap-1">
          {state.previewOverlay ? (
            <Badge
              variant={
                state.previewOverlay.badgeKind === "formal"
                  ? "default"
                  : "outline"
              }
              className="h-5 px-1.5 text-[10px]"
              data-testid="geometry-overlay-status-badge"
              data-result-kind={state.previewOverlay.badgeKind}
            >
              {state.previewOverlay.badgeKind === "formal"
                ? "正式结果"
                : "预览（非正式结果）"}
            </Badge>
          ) : null}
          {state.previewOverlay ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title="清除空间预览"
              aria-label="清除空间预览"
              data-testid="geometry-clear-preview-btn"
              onClick={() => controller.setPreviewOverlay(null)}
            >
              <EyeOffIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      {/* 5 Geometry Family Tabs */}
      <div
        className="grid grid-cols-5 gap-1 rounded-md bg-muted/60 p-0.5"
        role="tablist"
        aria-label="几何算子类别"
        data-testid="geometry-tabs"
      >
        {TAB_ITEMS.map((tab) => {
          const selected = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`geometry-tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`rounded px-1 py-1 text-[11px] font-medium transition-colors ${
                selected
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          )
        })}
      </div>

      {/* Active Error Diagnostic (SPATIAL_MISMATCH, PERMISSION_DENIED, INVALID_ARGUMENT, etc.) */}
      {state.lastError ? (
        <Alert
          variant="destructive"
          role="alert"
          className="p-2.5 text-xs"
          data-testid="geometry-error-alert"
          data-error-code={state.lastError.code}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <AlertTriangleIcon className="size-3.5 shrink-0" />
              <AlertTitle className="text-xs font-semibold">
                {state.lastError.code}
                {state.lastError.operationId
                  ? ` · ${state.lastError.operationId}`
                  : ""}
              </AlertTitle>
            </div>
            <button
              type="button"
              className="text-[10px] underline"
              onClick={() => controller.clearError()}
            >
              关闭
            </button>
          </div>
          <AlertDescription className="mt-1 text-[11px]">
            <div>{state.lastError.message}</div>
            {state.lastError.suggestions.length > 0 ? (
              <ul className="mt-1 list-disc pl-4 text-[10px]">
                {state.lastError.suggestions.map((s, idx) => (
                  <li key={idx}>{s}</li>
                ))}
              </ul>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Active Progress Line */}
      {state.activeProgress[activeTab] ? (
        <div
          className="flex items-center justify-between rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-1.5 text-[11px] text-sky-900 dark:text-sky-200"
          role="status"
          data-testid="geometry-active-progress"
        >
          <span className="truncate">
            {state.activeProgress[activeTab]?.message}
          </span>
          {state.activeProgress[activeTab]?.percent !== null &&
          state.activeProgress[activeTab]?.percent !== undefined ? (
            <span className="ml-2 shrink-0 font-mono text-[10px]">
              {Math.round(state.activeProgress[activeTab]?.percent ?? 0)}%
            </span>
          ) : null}
        </div>
      ) : null}

      {/* TAB 1: POINT & SURFACE DISTANCE (spatial.distance) */}
      {activeTab === "distance" ? (
        <div className="flex flex-col gap-2 text-xs" data-testid="geometry-panel-distance">
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] text-muted-foreground">测量定义</label>
            <select
              aria-label="距离测量定义"
              data-testid="distance-definition-select"
              value={distanceDef}
              onChange={(e) =>
                setDistanceDef(e.target.value as DistanceDefinition)
              }
              className="h-7 flex-1 rounded-md border border-input bg-background px-2 text-xs"
            >
              <option value="point-to-point">点到点欧氏距离 (LPS mm)</option>
              <option value="surface-to-surface">表面最小距离 (mm)</option>
            </select>
          </div>

          {distanceDef === "point-to-point" ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-1 rounded-md border border-border/70 bg-muted/30 p-2">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-medium">端点 A (LPS mm)</span>
                  <div className="flex items-center gap-1">
                    {landmarks.length > 0 ? (
                      <select
                        aria-label="端点 A 来源"
                        data-testid="distance-point-a-source"
                        value={pointASource}
                        onChange={(e) => setPointASource(e.target.value)}
                        className="h-6 rounded border border-input bg-background px-1 text-[10px]"
                      >
                        <option value="inline">手动输入</option>
                        {landmarks.map((lm) => (
                          <option key={lm.key} value={lm.key}>
                            {lm.label}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="distance-pick-a-crosshair"
                      onClick={() => {
                        setPointASource("inline")
                        const pt = voxelCenterToLps(grid, crosshairVoxel)
                        setPointAInputs([
                          pt[0].toFixed(2),
                          pt[1].toFixed(2),
                          pt[2].toFixed(2),
                        ])
                      }}
                    >
                      取十字线
                    </Button>
                  </div>
                </div>
                {pointASource === "inline" ? (
                  <div className="grid grid-cols-3 gap-1">
                    {(["X", "Y", "Z"] as const).map((axis, i) => (
                      <Input
                        key={axis}
                        aria-label={`点 A ${axis} (mm)`}
                        data-testid={`distance-point-a-${axis.toLowerCase()}`}
                        value={pointAInputs[i]}
                        onChange={(e) => {
                          const next: [string, string, string] = [...pointAInputs]
                          next[i] = e.target.value
                          setPointAInputs(next)
                        }}
                        className="h-7 px-1.5 font-mono text-[11px]"
                      />
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="flex flex-col gap-1 rounded-md border border-border/70 bg-muted/30 p-2">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-medium">端点 B (LPS mm)</span>
                  <div className="flex items-center gap-1">
                    {landmarks.length > 0 ? (
                      <select
                        aria-label="端点 B 来源"
                        data-testid="distance-point-b-source"
                        value={pointBSource}
                        onChange={(e) => setPointBSource(e.target.value)}
                        className="h-6 rounded border border-input bg-background px-1 text-[10px]"
                      >
                        <option value="inline">手动输入</option>
                        {landmarks.map((lm) => (
                          <option key={lm.key} value={lm.key}>
                            {lm.label}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="distance-pick-b-crosshair"
                      onClick={() => {
                        setPointBSource("inline")
                        const pt = voxelCenterToLps(grid, crosshairVoxel)
                        setPointBInputs([
                          pt[0].toFixed(2),
                          pt[1].toFixed(2),
                          pt[2].toFixed(2),
                        ])
                      }}
                    >
                      取十字线
                    </Button>
                  </div>
                </div>
                {pointBSource === "inline" ? (
                  <div className="grid grid-cols-3 gap-1">
                    {(["X", "Y", "Z"] as const).map((axis, i) => (
                      <Input
                        key={axis}
                        aria-label={`点 B ${axis} (mm)`}
                        data-testid={`distance-point-b-${axis.toLowerCase()}`}
                        value={pointBInputs[i]}
                        onChange={(e) => {
                          const next: [string, string, string] = [...pointBInputs]
                          next[i] = e.target.value
                          setPointBInputs(next)
                        }}
                        className="h-7 px-1.5 font-mono text-[11px]"
                      />
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Instant Preview Banner */}
              <div
                className="flex items-center justify-between rounded-md border border-dashed border-amber-500/50 bg-amber-500/10 px-2 py-1.5 text-[11px]"
                data-testid="distance-preview-card"
                data-result-kind="preview"
              >
                <div className="flex flex-col">
                  <span className="font-semibold text-amber-900 dark:text-amber-200">
                    预览（非正式结果）
                  </span>
                  <span className="font-mono text-[11px]">
                    {previewPointDistanceMm !== null
                      ? `估算欧氏距: ${previewPointDistanceMm.toFixed(2)} mm`
                      : "坐标参数无效（需有限数值 mm）"}
                  </span>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="distance-preview-overlay-btn"
                  onClick={handleToggleDistancePreview}
                >
                  <EyeIcon data-icon="inline-start" />
                  空间预览
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {formalMeshes.length === 0 ? (
                <p className="rounded-md border border-dashed border-border px-2 py-2 text-[11px] text-muted-foreground">
                  尚无正式 3D 表面网格。请先在上方「3D 表面重建」生成至少 2 份正式网格，再执行表面最小距离计算。
                </p>
              ) : (
                <>
                  <div className="flex flex-col gap-1">
                    <label className="text-[11px] text-muted-foreground">表面 A (mesh@rev)</label>
                    <select
                      aria-label="表面网格 A"
                      data-testid="distance-mesh-a-select"
                      value={effectiveMeshA?.key ?? ""}
                      onChange={(e) => setMeshAKey(e.target.value)}
                      className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                    >
                      {formalMeshes.map((m) => (
                        <option key={m.key} value={m.key}>
                          {m.label} ({formatArtifactRef(m.meshRef)})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-[11px] text-muted-foreground">表面 B (mesh@rev)</label>
                    <select
                      aria-label="表面网格 B"
                      data-testid="distance-mesh-b-select"
                      value={effectiveMeshB?.key ?? ""}
                      onChange={(e) => setMeshBKey(e.target.value)}
                      className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                    >
                      {formalMeshes.map((m) => (
                        <option key={m.key} value={m.key}>
                          {m.label} ({formatArtifactRef(m.meshRef)})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-[11px] text-muted-foreground">网格近似策略</label>
                    <select
                      aria-label="表面距离计算精度"
                      data-testid="distance-approx-mode-select"
                      value={surfaceApproxMode}
                      onChange={(e) =>
                        setSurfaceApproxMode(
                          e.target.value as SurfaceDistanceApproximationMode,
                        )
                      }
                      className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                    >
                      <option value="exact-continuous-triangle">
                        连续三角面精确最小距离 (exact)
                      </option>
                      <option value="vertex-sampled-approx">
                        顶点采样近似上界 (vertex-sampled)
                      </option>
                    </select>
                  </div>
                </>
              )}
            </div>
          )}

          <Button
            type="button"
            size="sm"
            disabled={
              isBusy("distance") ||
              (distanceDef === "surface-to-surface" &&
                (!effectiveMeshA || !effectiveMeshB))
            }
            data-testid="geometry-run-distance-btn"
            onClick={() => {
              if (distanceDef === "point-to-point") {
                const lmA =
                  pointASource !== "inline"
                    ? landmarks.find((l) => l.key === pointASource)
                    : null
                const lmB =
                  pointBSource !== "inline"
                    ? landmarks.find((l) => l.key === pointBSource)
                    : null
                if (!lmA && !parsedPointA) {
                  controller.reportValidationError(
                    "distance",
                    "端点 A 的 LPS 坐标包含无效或非有限数值，拒绝提交。",
                  )
                  return
                }
                if (!lmB && !parsedPointB) {
                  controller.reportValidationError(
                    "distance",
                    "端点 B 的 LPS 坐标包含无效或非有限数值，拒绝提交。",
                  )
                  return
                }
                void controller.runDistance({
                  definition: "point-to-point",
                  pointA: lmA
                    ? { kind: "landmark", annotation: lmA.landmarkRef }
                    : {
                        kind: "inline",
                        pointLPS: parsedPointA!,
                        frameId: grid.spatial.frameId,
                        label: "Point A",
                      },
                  pointB: lmB
                    ? { kind: "landmark", annotation: lmB.landmarkRef }
                    : {
                        kind: "inline",
                        pointLPS: parsedPointB!,
                        frameId: grid.spatial.frameId,
                        label: "Point B",
                      },
                })
              } else if (effectiveMeshA && effectiveMeshB) {
                void controller.runDistance({
                  definition: "surface-to-surface",
                  meshA: effectiveMeshA.meshRef,
                  meshB: effectiveMeshB.meshRef,
                  approximationMode: surfaceApproxMode,
                })
              }
            }}
          >
            <RulerIcon data-icon="inline-start" />
            {isBusy("distance") ? "计算中…" : "执行正式距离计算"}
          </Button>

          {state.latestDistance ? (
            <div
              className="flex flex-col gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2 text-[11px]"
              data-testid="geometry-formal-distance-result"
              data-result-kind="formal"
              data-measurement-ref={formatArtifactRef(
                state.latestDistance.measurementRef,
              )}
            >
              <div className="flex items-center justify-between gap-1">
                <Badge
                  variant="default"
                  className="h-5 px-1.5 text-[10px]"
                  data-testid="distance-formal-badge"
                >
                  正式结果
                </Badge>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {formatArtifactRef(state.latestDistance.measurementRef)}
                </span>
              </div>
              <div className="font-mono text-sm font-semibold text-foreground">
                {state.latestDistance.output.distanceMm.toFixed(3)} mm
              </div>
              <div className="text-[10px] text-muted-foreground">
                定义：{state.latestDistance.output.definitionDescription}
              </div>
              <div className="font-mono text-[10px] text-muted-foreground">
                误差上界：±{state.latestDistance.output.maxErrorBoundMm.toExponential(2)} mm ·{" "}
                {state.latestDistance.output.approximationSemantics}
              </div>
              <div className="font-mono text-[10px] text-muted-foreground">
                A: {formatVec3Mm(state.latestDistance.output.pointA)} → B:{" "}
                {formatVec3Mm(state.latestDistance.output.pointB)}
              </div>
              <div className="truncate font-mono text-[10px] text-muted-foreground">
                摘要：{state.latestDistance.output.resultDigestSha256.slice(0, 16)}…
              </div>
            </div>
          ) : null}

          {state.distanceHistory.length > 0 ? (
            <div
              className="flex flex-col gap-1"
              data-testid="geometry-distance-history"
            >
              <div className="text-[10px] font-medium text-muted-foreground">
                已持久化距离测量 ({state.distanceHistory.length})
              </div>
              <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {state.distanceHistory.map((rec) => {
                  const refLabel = formatArtifactRef(rec.measurementRef)
                  return (
                    <button
                      key={rec.key}
                      type="button"
                      data-testid={`distance-history-item-${rec.measurementRef.id}`}
                      data-measurement-ref={refLabel}
                      data-distance-mm={rec.output.distanceMm.toFixed(6)}
                      data-point-a-lps={rec.output.pointA.join(",")}
                      data-point-b-lps={rec.output.pointB.join(",")}
                      onClick={() => {
                        controller.setPreviewOverlay({
                          kind: "distance",
                          badgeKind: "formal",
                          label: `Core [${refLabel}] · ${rec.output.distanceMm.toFixed(2)} mm`,
                          distance: {
                            pointALps: rec.output.pointA,
                            pointBLps: rec.output.pointB,
                            labelA: rec.output.endpointA.label,
                            labelB: rec.output.endpointB.label,
                            distanceMm: rec.output.distanceMm,
                            isFormal: true,
                            measurementRef: rec.measurementRef,
                          },
                        })
                        onFocusPointLPS?.(rec.output.midpointLPS)
                      }}
                      className="flex flex-col gap-0.5 rounded border border-emerald-500/30 bg-background/80 px-2 py-1 text-left text-[10px] transition-colors hover:bg-emerald-500/10"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-mono font-semibold text-foreground">
                          {rec.output.distanceMm.toFixed(2)} {rec.output.unit}
                        </span>
                        <span className="truncate font-mono text-muted-foreground">
                          Core [{refLabel}]
                        </span>
                      </div>
                      <div className="truncate font-mono text-[9.5px] text-muted-foreground">
                        {formatVec3Mm(rec.output.pointA)} → {formatVec3Mm(rec.output.pointB)}
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* TAB 2: CONNECTED COMPONENTS (segmentation.components) */}
      {activeTab === "components" ? (
        <div
          className="flex flex-col gap-2 text-xs"
          data-testid="geometry-panel-components"
        >
          {!primarySegRef ? (
            <p className="text-[11px] text-muted-foreground">
              请先导入分割掩膜以执行连通区域分析。
            </p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-1.5">
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-muted-foreground">目标对象</label>
                  <select
                    aria-label="连通域目标对象"
                    data-testid="components-segment-select"
                    value={effectiveCompSegId}
                    onChange={(e) => setCompSegmentId(e.target.value)}
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                  >
                    {(primarySeg?.segments ?? []).map((seg) => (
                      <option key={seg.segmentId} value={seg.segmentId}>
                        {seg.label} ({seg.segmentId})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-muted-foreground">邻接规则</label>
                  <select
                    aria-label="连通域邻接规则"
                    data-testid="components-connectivity-select"
                    value={compConnectivity}
                    onChange={(e) =>
                      setCompConnectivity(e.target.value as ConnectivityRule)
                    }
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                  >
                    <option value="6-face">6-面连通 (6-face)</option>
                    <option value="18-edge">18-棱连通 (18-edge)</option>
                    <option value="26-corner">26-角连通 (26-corner)</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <label className="text-[11px] text-muted-foreground">
                  最小体素阈值
                </label>
                <Input
                  type="number"
                  min={1}
                  aria-label="最小体素阈值"
                  data-testid="components-min-voxels-input"
                  value={compMinVoxels}
                  onChange={(e) => setCompMinVoxels(e.target.value)}
                  className="h-7 w-24 font-mono text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  className="flex-1"
                  disabled={isBusy("components") || !effectiveCompSegId}
                  data-testid="geometry-run-components-btn"
                  onClick={() => {
                    const parsedMin = parseStrictFiniteNumber(compMinVoxels)
                    if (
                      parsedMin === null ||
                      !Number.isInteger(parsedMin) ||
                      parsedMin < 1
                    ) {
                      controller.reportValidationError(
                        "components",
                        "最小体素阈值必须为 >= 1 的整数。",
                      )
                      return
                    }
                    void controller.runComponents({
                      segmentation: primarySegRef,
                      segmentId: effectiveCompSegId,
                      connectivity: compConnectivity,
                      minVoxels: parsedMin,
                    })
                  }}
                >
                  <SparklesIcon data-icon="inline-start" />
                  {isBusy("components") ? "分析中…" : "统计连通域"}
                </Button>
              </div>

              {state.latestComponents ? (
                <div
                  className="flex flex-col gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2 text-[11px]"
                  data-testid="geometry-formal-components-result"
                  data-result-kind="formal"
                  data-measurement-ref={formatArtifactRef(
                    state.latestComponents.measurementRef,
                  )}
                >
                  <div className="flex items-center justify-between">
                    <Badge variant="default" className="h-5 px-1.5 text-[10px]">
                      正式结果 · {state.latestComponents.output.connectivity}
                    </Badge>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      共 {state.latestComponents.output.totalComponentCount} 区域 ·{" "}
                      {formatArtifactRef(state.latestComponents.measurementRef)}
                    </span>
                  </div>
                  <div className="flex max-h-44 flex-col gap-1 overflow-y-auto">
                    {state.latestComponents.output.components.slice(0, 8).map((c) => (
                      <div
                        key={c.componentId}
                        data-testid={`component-row-${c.rank}`}
                        className="flex flex-col gap-1 rounded border border-border/70 bg-background/80 p-1.5"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono font-semibold">
                            #{c.rank} · {c.volumeMl.toFixed(3)} mL ({c.voxelCount} 体素)
                          </span>
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              data-testid={`component-preview-btn-${c.rank}`}
                              onClick={() => {
                                controller.setPreviewOverlay({
                                  kind: "components",
                                  badgeKind: "preview",
                                  label: `预览（非正式结果）· 连通域 #${c.rank}`,
                                  component: {
                                    componentId: c.componentId,
                                    rank: c.rank,
                                    voxelCount: c.voxelCount,
                                    volumeMl: c.volumeMl,
                                    centroidLPS: c.centroidLPS,
                                    bboxIjk: c.bboxIjk,
                                    isFormal: false,
                                  },
                                })
                                onFocusPointLPS?.(c.centroidLPS)
                              }}
                            >
                              定位预览
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={isBusy("components")}
                              data-testid={`component-promote-btn-${c.rank}`}
                              onClick={() => {
                                const parsedMin = parseStrictFiniteNumber(compMinVoxels)
                                if (
                                  parsedMin === null ||
                                  !Number.isInteger(parsedMin) ||
                                  parsedMin < 1
                                ) {
                                  controller.reportValidationError(
                                    "components",
                                    "最小体素阈值必须为 >= 1 的整数。",
                                  )
                                  return
                                }
                                void controller.runComponents({
                                  segmentation: primarySegRef,
                                  segmentId: effectiveCompSegId,
                                  connectivity: compConnectivity,
                                  minVoxels: parsedMin,
                                  createDraftFromComponentRank: c.rank,
                                  ...(activeDraftId && activeDraftHead
                                    ? {
                                        draftId: activeDraftId,
                                        expectedHead: activeDraftHead,
                                      }
                                    : {}),
                                  componentSegmentLabel: `CC #${c.rank} (${compConnectivity})`,
                                })
                              }}
                            >
                              提升为草稿
                            </Button>
                          </div>
                        </div>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          质心 {formatVec3Mm(c.centroidLPS)} · 包围盒 [
                          {c.bboxIjk.join(",")}]
                        </span>
                      </div>
                    ))}
                  </div>
                  {state.latestComponents.output.componentSegmentation ? (
                    <div
                      className="rounded bg-emerald-500/15 px-1.5 py-1 font-mono text-[10px]"
                      data-testid="component-promoted-ref"
                    >
                      已提升至{" "}
                      {formatArtifactRef(
                        state.latestComponents.output.componentSegmentation,
                      )}
                      {state.latestComponents.output.draft
                        ? ` (草稿 ${state.latestComponents.output.draft.draftId})`
                        : ""}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {/* TAB 3: BOOLEAN SET OPERATIONS (union / intersect / subtract) */}
      {activeTab === "boolean" ? (
        <div
          className="flex flex-col gap-2 text-xs"
          data-testid="geometry-panel-boolean"
        >
          {allOperandOptions.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              请先导入分割对象以执行并、交、差集合运算。
            </p>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { id: "union", label: "并集 A ∪ B" },
                    { id: "intersect", label: "交集 A ∩ B" },
                    { id: "subtract", label: "差集 A \\ B" },
                  ] as const
                ).map((item) => (
                  <Button
                    key={item.id}
                    type="button"
                    size="xs"
                    variant={boolOp === item.id ? "default" : "outline"}
                    data-testid={`boolean-op-${item.id}`}
                    onClick={() => setBoolOp(item.id)}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-[11px] text-muted-foreground">操作数 A (Left)</label>
                <select
                  aria-label="布尔操作数 A"
                  data-testid="boolean-left-select"
                  value={effectiveLeftOption?.key ?? ""}
                  onChange={(e) => setLeftSegKey(e.target.value)}
                  className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                >
                  {allOperandOptions.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label} ({formatArtifactRef(o.ref)} · {o.segmentId})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-[11px] text-muted-foreground">操作数 B (Right)</label>
                <select
                  aria-label="布尔操作数 B"
                  data-testid="boolean-right-select"
                  value={effectiveRightOption?.key ?? ""}
                  onChange={(e) => setRightSegKey(e.target.value)}
                  className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                >
                  {allOperandOptions.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label} ({formatArtifactRef(o.ref)} · {o.segmentId})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-muted-foreground">输出模式（非破坏性）</label>
                  <select
                    aria-label="布尔输出模式"
                    data-testid="boolean-output-mode-select"
                    value={boolOutputMode}
                    onChange={(e) =>
                      setBoolOutputMode(e.target.value as BooleanOutputMode)
                    }
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                  >
                    <option value="derived-segmentation">新建派生分割 (@1)</option>
                    <option
                      value="draft-segment"
                      disabled={!activeDraftId || !activeDraftHead}
                    >
                      写入当前草稿{activeDraftId ? "" : " (需先开稿)"}
                    </option>
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-muted-foreground">结果标签（可选）</label>
                  <Input
                    aria-label="布尔结果标签"
                    data-testid="boolean-output-label-input"
                    placeholder="如 Liver-Tumor-Diff"
                    value={boolOutputLabel}
                    onChange={(e) => setBoolOutputLabel(e.target.value)}
                    className="h-7 px-2 text-xs"
                  />
                </div>
              </div>

              <Button
                type="button"
                size="sm"
                disabled={
                  isBusy("boolean") ||
                  !effectiveLeftOption ||
                  !effectiveRightOption
                }
                data-testid="geometry-run-boolean-btn"
                onClick={() => {
                  if (!effectiveLeftOption || !effectiveRightOption) return
                  void controller.runBooleanOp({
                    operation: boolOp,
                    leftSegmentation: effectiveLeftOption.ref,
                    leftSegmentId: effectiveLeftOption.segmentId,
                    rightSegmentation: effectiveRightOption.ref,
                    rightSegmentId: effectiveRightOption.segmentId,
                    outputMode: boolOutputMode,
                    ...(boolOutputLabel.trim()
                      ? { outputSegmentLabel: boolOutputLabel.trim() }
                      : {}),
                    ...(boolOutputMode === "draft-segment" &&
                    activeDraftId &&
                    activeDraftHead
                      ? {
                          draftId: activeDraftId,
                          expectedHead: activeDraftHead,
                        }
                      : {}),
                  })
                }}
              >
                <LayersIcon data-icon="inline-start" />
                {isBusy("boolean") ? "计算中…" : `执行正式 ${boolOp} 运算`}
              </Button>

              {state.latestBoolean ? (
                <div
                  className="flex flex-col gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2 text-[11px]"
                  data-testid="geometry-formal-boolean-result"
                  data-result-kind="formal"
                  data-segmentation-ref={formatArtifactRef(
                    state.latestBoolean.segmentationRef,
                  )}
                >
                  <div className="flex items-center justify-between">
                    <Badge variant="default" className="h-5 px-1.5 text-[10px]">
                      正式结果 · {state.latestBoolean.output.operation}
                    </Badge>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {formatArtifactRef(state.latestBoolean.segmentationRef)}
                    </span>
                  </div>
                  <div className="font-mono font-semibold">
                    {state.latestBoolean.output.resultVolumeMl.toFixed(3)} mL (
                    {state.latestBoolean.output.resultVolumeMm3.toFixed(1)} mm³ ·{" "}
                    {state.latestBoolean.output.resultVoxelCount.toLocaleString()} 体素)
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground">
                    输出对象：{state.latestBoolean.output.outputSegment.label} · 模式{" "}
                    {state.latestBoolean.output.outputMode}
                  </div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                    掩膜摘要：{state.latestBoolean.output.resultLogicalMaskSha256.slice(0, 16)}…
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {/* TAB 4: EXPLICIT RESAMPLE (spatial.resample) */}
      {activeTab === "resample" ? (
        <div
          className="flex flex-col gap-2 text-xs"
          data-testid="geometry-panel-resample"
        >
          <div className="grid grid-cols-2 gap-1.5">
            <div className="flex flex-col gap-1">
              <label className="text-[11px] text-muted-foreground">重采样源</label>
              <select
                aria-label="重采样源资源"
                data-testid="resample-source-kind-select"
                value={resampleSourceKind}
                onChange={(e) => {
                  const next = e.target.value as "volume" | "segmentation"
                  setResampleSourceKind(next)
                  if (next === "segmentation") setResampleInterp("nearest")
                }}
                className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
              >
                <option value="segmentation" disabled={!primarySegRef}>
                  分割掩膜 ({primarySegRef ? formatArtifactRef(primarySegRef) : "无"})
                </option>
                <option value="volume">
                  CT 体数据 ({formatArtifactRef(volumeRef)})
                </option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[11px] text-muted-foreground">插值方式</label>
              <select
                aria-label="重采样插值方式"
                data-testid="resample-interpolation-select"
                value={resampleInterp}
                onChange={(e) =>
                  setResampleInterp(e.target.value as ResampleInterpolation)
                }
                className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
              >
                <option value="nearest">最近邻 (nearest · 二值掩膜必选)</option>
                <option value="linear">线性插值 (linear · CT 连续值)</option>
                <option value="bspline">B-Spline (bspline · CT 平滑)</option>
              </select>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-muted-foreground">
              目标物理间距 X / Y / Z (mm)
            </label>
            <div className="grid grid-cols-3 gap-1">
              {(["X", "Y", "Z"] as const).map((axis, i) => (
                <Input
                  key={axis}
                  aria-label={`目标间距 ${axis} (mm)`}
                  data-testid={`resample-spacing-${axis.toLowerCase()}`}
                  value={resampleSpacingInputs[i]}
                  onChange={(e) => {
                    const next: [string, string, string] = [
                      ...resampleSpacingInputs,
                    ]
                    next[i] = e.target.value
                    setResampleSpacingInputs(next)
                  }}
                  className="h-7 px-1.5 font-mono text-[11px]"
                />
              ))}
            </div>
          </div>

          {/* Explicit Grid Preview */}
          <div
            className="flex flex-col gap-1 rounded-md border border-dashed border-amber-500/50 bg-amber-500/10 p-2 text-[10px]"
            data-testid="resample-preview-card"
            data-result-kind="preview"
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-amber-900 dark:text-amber-200">
                预览（非正式结果）· 目标网格元数据
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="resample-preview-btn"
                onClick={handlePreviewResampleGrid}
              >
                <EyeIcon data-icon="inline-start" />
                预览网格
              </Button>
            </div>
            <div className="font-mono">
              源网格：{grid.dimensionsXYZ.join("×")} @{" "}
              {initialSpacing.map((v) => v.toFixed(2)).join("×")} mm
            </div>
            <div className="font-mono font-medium">
              {resamplePreviewGrid && parsedResampleSpacing
                ? `目标网格：${resamplePreviewGrid.dimensionsXYZ.join("×")} @ ${parsedResampleSpacing.map((v) => v.toFixed(2)).join("×")} mm (${resampleInterp})`
                : "目标物理间距无效（需严格 > 0 的有限数值 mm）"}
            </div>
          </div>

          <Button
            type="button"
            size="sm"
            disabled={
              isBusy("resample") ||
              (resampleSourceKind === "segmentation" && !primarySegRef)
            }
            data-testid="geometry-run-resample-btn"
            onClick={() => {
              const rawVec = parseStrictVec3(resampleSpacingInputs)
              if (!rawVec) {
                controller.reportValidationError(
                  "resample",
                  "重采样目标物理间距 X/Y/Z 必须均为有限数值（mm），拒绝静默修正。",
                )
                return
              }
              const spacingErr = validateResampleSpacingMm(rawVec)
              if (spacingErr) {
                controller.reportValidationError("resample", spacingErr)
                return
              }
              const source =
                resampleSourceKind === "segmentation" && primarySegRef
                  ? primarySegRef
                  : volumeRef
              void controller.runResample({
                source,
                sourceKind: resampleSourceKind,
                targetSpacingMm: rawVec,
                interpolation: resampleInterp,
              })
            }}
          >
            <Grid3x3Icon data-icon="inline-start" />
            {isBusy("resample") ? "重采样中…" : "执行正式显式重采样"}
          </Button>

          {state.latestResample ? (
            <div
              className="flex flex-col gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2 text-[11px]"
              data-testid="geometry-formal-resample-result"
              data-result-kind="formal"
              data-artifact-ref={formatArtifactRef(
                state.latestResample.artifactRef,
              )}
            >
              <div className="flex items-center justify-between">
                <Badge variant="default" className="h-5 px-1.5 text-[10px]">
                  正式结果 · {state.latestResample.output.interpolation}
                </Badge>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {formatArtifactRef(state.latestResample.artifactRef)}
                </span>
              </div>
              <div className="font-mono text-[10px]">
                新网格：{state.latestResample.output.targetGrid.dimensionsXYZ.join("×")} @{" "}
                {gridSpacingMmFromGrid(state.latestResample.output.targetGrid)
                  .map((v) => v.toFixed(2))
                  .join("×")}{" "}
                mm
              </div>
              <div className="truncate font-mono text-[10px] text-muted-foreground">
                输出摘要：{state.latestResample.output.outputContentSha256.slice(0, 16)}…
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* TAB 5: SPLIT BY PLANE (spatial.splitByPlane) */}
      {activeTab === "split" ? (
        <div
          className="flex flex-col gap-2 text-xs"
          data-testid="geometry-panel-split"
        >
          {!primarySegRef ? (
            <p className="text-[11px] text-muted-foreground">
              请先导入分割掩膜以执行 LPS 平面划分。
            </p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-1.5">
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-muted-foreground">目标对象</label>
                  <select
                    aria-label="平面划分目标对象"
                    data-testid="split-segment-select"
                    value={effectiveSplitSegId}
                    onChange={(e) => setSplitSegmentId(e.target.value)}
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                  >
                    {(primarySeg?.segments ?? []).map((seg) => (
                      <option key={seg.segmentId} value={seg.segmentId}>
                        {seg.label} ({seg.segmentId})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-muted-foreground">边界体素归属</label>
                  <select
                    aria-label="平面上体素归属规则"
                    data-testid="split-on-plane-side-select"
                    value={splitOnPlaneSide}
                    onChange={(e) =>
                      setSplitOnPlaneSide(e.target.value as PlaneOnPlaneSide)
                    }
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                  >
                    <option value="positive">归入 Part A (positive)</option>
                    <option value="negative">归入 Part B (negative)</option>
                  </select>
                </div>
              </div>

              {/* Preset Orthogonal LPS Planes */}
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="split-preset-sagittal"
                  onClick={() => handleApplySplitPreset("sagittal")}
                >
                  矢状切面 (X)
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="split-preset-coronal"
                  onClick={() => handleApplySplitPreset("coronal")}
                >
                  冠状切面 (Y)
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="split-preset-axial"
                  onClick={() => handleApplySplitPreset("axial")}
                >
                  轴位切面 (Z)
                </Button>
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-[11px] text-muted-foreground">
                  平面原点 originLPS (X / Y / Z mm)
                </label>
                <div className="grid grid-cols-3 gap-1">
                  {(["X", "Y", "Z"] as const).map((axis, i) => (
                    <Input
                      key={axis}
                      aria-label={`平面原点 ${axis} (mm)`}
                      data-testid={`split-origin-${axis.toLowerCase()}`}
                      value={splitOriginInputs[i]}
                      onChange={(e) => {
                        const next: [string, string, string] = [
                          ...splitOriginInputs,
                        ]
                        next[i] = e.target.value
                        setSplitOriginInputs(next)
                      }}
                      className="h-7 px-1.5 font-mono text-[11px]"
                    />
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-[11px] text-muted-foreground">
                  单位法向量 normalLPS (nx / ny / nz)
                </label>
                <div className="grid grid-cols-3 gap-1">
                  {(["X", "Y", "Z"] as const).map((axis, i) => (
                    <Input
                      key={axis}
                      aria-label={`法向量 ${axis}`}
                      data-testid={`split-normal-${axis.toLowerCase()}`}
                      value={splitNormalInputs[i]}
                      onChange={(e) => {
                        const next: [string, string, string] = [
                          ...splitNormalInputs,
                        ]
                        next[i] = e.target.value
                        setSplitNormalInputs(next)
                      }}
                      className="h-7 px-1.5 font-mono text-[11px]"
                    />
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-muted-foreground">输出模式</label>
                  <select
                    aria-label="平面划分输出模式"
                    data-testid="split-output-mode-select"
                    value={splitOutputMode}
                    onChange={(e) =>
                      setSplitOutputMode(
                        e.target.value as SplitByPlaneOutputMode,
                      )
                    }
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                  >
                    <option value="derived-segmentation">新建派生分割 (@1)</option>
                    <option
                      value="draft-segment"
                      disabled={!activeDraftId || !activeDraftHead}
                    >
                      写入当前草稿{activeDraftId ? "" : " (需先开稿)"}
                    </option>
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-muted-foreground">
                    参考系 frameId（默认当前网格）
                  </label>
                  <Input
                    aria-label="参考系 frameId"
                    data-testid="split-frame-id-input"
                    placeholder={grid.spatial.frameId}
                    value={splitFrameOverride}
                    onChange={(e) => setSplitFrameOverride(e.target.value)}
                    className="h-7 px-1.5 font-mono text-[10px]"
                  />
                </div>
              </div>

              {/* Preview Banner — Explicitly marked Preview (Non-formal) */}
              <div
                className="flex items-center justify-between gap-2 rounded-md border border-dashed border-amber-500/50 bg-amber-500/10 p-2 text-[11px]"
                data-testid="split-preview-banner"
                data-result-kind="preview"
              >
                <div className="flex flex-col">
                  <span className="font-semibold text-amber-900 dark:text-amber-200">
                    预览（非正式结果）
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    仅在显示层绘制交互式切割平面；正式体积须在权威体素网格执行。
                  </span>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!parsedSplitNormalUnit || !parsedSplitOrigin}
                  data-testid="split-preview-plane-btn"
                  onClick={handlePreviewSplitPlane}
                >
                  <EyeIcon data-icon="inline-start" />
                  预览平面
                </Button>
              </div>

              <Button
                type="button"
                size="sm"
                disabled={isBusy("split") || !effectiveSplitSegId}
                data-testid="geometry-run-split-btn"
                onClick={() => {
                  if (!parsedSplitOrigin) {
                    controller.reportValidationError(
                      "split",
                      "平面原点 originLPS 必须包含 3 个有限数值（mm），拒绝静默回退。",
                    )
                    return
                  }
                  if (!parsedSplitNormalRaw) {
                    controller.reportValidationError(
                      "split",
                      "平面法向量 normalLPS 必须包含 3 个有限数值，拒绝静默回退。",
                    )
                    return
                  }
                  const validation = validateSplitPlaneInputs(
                    parsedSplitOrigin,
                    parsedSplitNormalRaw,
                  )
                  if (!validation.ok) {
                    controller.reportValidationError("split", validation.message)
                    return
                  }
                  void controller.runSplitByPlane({
                    segmentation: primarySegRef,
                    segmentId: effectiveSplitSegId,
                    planeOriginLPS: parsedSplitOrigin,
                    planeNormalLPS: validation.unitNormal,
                    frameId: splitFrameOverride.trim() || grid.spatial.frameId,
                    onPlaneSide: splitOnPlaneSide,
                    outputMode: splitOutputMode,
                    ...(splitOutputMode === "draft-segment" &&
                    activeDraftId &&
                    activeDraftHead
                      ? {
                          draftId: activeDraftId,
                          expectedHead: activeDraftHead,
                        }
                      : {}),
                  })
                }}
              >
                <ScissorsIcon data-icon="inline-start" />
                {isBusy("split") ? "权威划分中…" : "执行正式平面划分"}
              </Button>

              {/* Formal Split Result: Complementary Regions + Exact Volume Conservation + Independent Verification */}
              {state.latestSplit ? (
                <div
                  className="flex flex-col gap-2 rounded-md border border-emerald-500/50 bg-emerald-500/10 p-2 text-[11px]"
                  data-testid="geometry-formal-split-result"
                  data-result-kind="formal"
                  data-segmentation-ref={formatArtifactRef(
                    state.latestSplit.segmentationRef,
                  )}
                  data-measurement-ref={formatArtifactRef(
                    state.latestSplit.measurementRef,
                  )}
                  data-volume-conserved={
                    state.latestSplit.verification.volumeConserved
                      ? "true"
                      : "false"
                  }
                >
                  <div className="flex items-center justify-between gap-1">
                    <Badge
                      variant="default"
                      className="h-5 px-1.5 text-[10px]"
                      data-testid="split-formal-badge"
                    >
                      正式结果 · 权威体素网格
                    </Badge>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {formatArtifactRef(state.latestSplit.segmentationRef)}
                    </span>
                  </div>

                  {/* Complementary Regions A & B */}
                  <div className="grid grid-cols-2 gap-1.5">
                    <div
                      className="rounded border border-sky-500/40 bg-background/80 p-1.5"
                      data-testid="split-part-a-card"
                    >
                      <div className="text-[10px] font-semibold text-sky-700 dark:text-sky-300">
                        Part A（正侧 · {state.latestSplit.output.positive.label}）
                      </div>
                      <div className="font-mono text-xs font-semibold">
                        {state.latestSplit.output.positive.volumeMl.toFixed(3)} mL
                      </div>
                      <div className="font-mono text-[10px] text-muted-foreground">
                        {state.latestSplit.output.positive.voxelCount.toLocaleString()} 体素 ·{" "}
                        {(state.latestSplit.output.positive.geometricPercent ?? 0).toFixed(1)}%
                      </div>
                    </div>
                    <div
                      className="rounded border border-amber-500/40 bg-background/80 p-1.5"
                      data-testid="split-part-b-card"
                    >
                      <div className="text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                        Part B（负侧 · {state.latestSplit.output.negative.label}）
                      </div>
                      <div className="font-mono text-xs font-semibold">
                        {state.latestSplit.output.negative.volumeMl.toFixed(3)} mL
                      </div>
                      <div className="font-mono text-[10px] text-muted-foreground">
                        {state.latestSplit.output.negative.voxelCount.toLocaleString()} 体素 ·{" "}
                        {(state.latestSplit.output.negative.geometricPercent ?? 0).toFixed(1)}%
                      </div>
                    </div>
                  </div>

                  {/* Exact Volume Conservation Verification */}
                  <div
                    className="flex flex-col gap-0.5 rounded border border-emerald-500/40 bg-background/80 p-1.5 font-mono text-[10px]"
                    data-testid="split-conservation-check"
                  >
                    <div className="flex items-center gap-1 font-sans text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                      <CheckCircle2Icon className="size-3.5 shrink-0" />
                      体积守恒校验：
                      {state.latestSplit.verification.volumeConserved
                        ? "通过 (Vol(A)+Vol(B) === Vol(orig))"
                        : "异常"}
                    </div>
                    <div>
                      原体素 {state.latestSplit.verification.sourceVoxelCount.toLocaleString()} ={" "}
                      {state.latestSplit.verification.positiveVoxelCount.toLocaleString()} +{" "}
                      {state.latestSplit.verification.negativeVoxelCount.toLocaleString()} · 交集 ={" "}
                      {state.latestSplit.verification.intersectionVoxelCount} · 误差 Δ ={" "}
                      {state.latestSplit.verification.volumeSumDeltaMm3.toFixed(4)} mm³
                    </div>
                    <div>
                      并集等于原掩膜：
                      {state.latestSplit.verification.unionEqualsSource
                        ? "是"
                        : "否"}{" "}
                      · 平面上体素：{state.latestSplit.verification.onPlaneVoxelCount}
                    </div>
                  </div>

                  {/* Independent Verification Metadata */}
                  <div
                    className="flex flex-col gap-0.5 rounded border border-border/70 bg-muted/40 p-1.5 font-mono text-[10px] text-muted-foreground"
                    data-testid="split-independent-verification"
                  >
                    <div className="flex items-center gap-1 font-sans text-[10px] font-semibold text-foreground">
                      <ShieldCheckIcon className="size-3.5 shrink-0 text-warm-clay" />
                      独立核验信息 (Measurement{" "}
                      {formatArtifactRef(state.latestSplit.measurementRef)})
                    </div>
                    <div className="truncate">
                      核验摘要：{state.latestSplit.verification.verificationDigest}
                    </div>
                    <div>
                      算法：{state.latestSplit.verification.algorithmId}@
                      {state.latestSplit.verification.algorithmVersion} · 仅显示裁剪平面：
                      {String(state.latestSplit.verification.displayClipPlaneUsed)}
                    </div>
                    <div>边界规则：{state.latestSplit.verification.onPlaneOwnershipRule}</div>
                    <div className="font-sans text-[10px] text-amber-800 dark:text-amber-300">
                      {state.latestSplit.verification.clinicalDisclaimer}
                    </div>
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {/* Quick indicator if any family is running */}
      {state.inFlightFamilies.length > 0 ? (
        <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
          <PlayIcon className="size-3 animate-pulse text-warm-clay" />
          正在执行：{state.inFlightFamilies.join(", ")}（重复提交已锁定）
        </div>
      ) : null}
    </section>
  )
}
