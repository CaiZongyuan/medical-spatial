import * as React from "react"
import {
  AlertTriangleIcon,
  ArrowLeftRightIcon,
  CheckCircle2Icon,
  CrosshairIcon,
  EyeIcon,
  EyeOffIcon,
  HistoryIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "lucide-react"
import type {
  ArtifactRef,
  RegularGrid,
  Vec3,
} from "@medical-spatial/contracts"
import {
  type MedicalSpatialClient,
  MedicalSpatialApiError,
} from "@medical-spatial/sdk"
import {
  LIVER_REMNANT_AB_MANIFEST,
  LIVER_REMNANT_AB_MODULE_ID,
  type LiverRemnantAbRunInput,
  type LiverRemnantAbRunRecord,
  type LiverRemnantPlanMetrics,
  type LiverRemnantPlanSpec,
  type StalenessCheckResult,
  autoSuggestRoleBindings,
  buildLiverRemnantRecomputeInput,
  buildLiverRemnantSwapInput,
  checkStaleness,
  listStudyModuleRuns,
  runLiverRemnantAb,
} from "@medical-spatial/study-modules"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { formatArtifactRef } from "@/lib/studio-core"
import {
  type GeometrySplitPlanePreviewSpec,
  normalizeVector3,
  parseStrictFiniteNumber,
  voxelCenterToLps,
} from "@/lib/studio-geometry-controller"
import type { StudioStudyItem } from "@/lib/studio-types"

export interface StudyModuleStalenessBannerState {
  readonly moduleId: string
  readonly record: LiverRemnantAbRunRecord
  readonly staleness: StalenessCheckResult
  readonly dismissed: boolean
  readonly isRecomputing: boolean
  readonly readOnly: boolean
  readonly onKeepHistorical: () => void
  readonly onRecomputeWithLatest: () => void
}

export interface LiverRemnantModulePanelProps {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly study: StudioStudyItem
  readonly activeSegmentationRef: ArtifactRef | null
  readonly crosshairVoxel: readonly [number, number, number]
  readonly readOnly: boolean
  readonly currentHeads: Readonly<Record<string, ArtifactRef>>
  readonly onResectionPlanePreviewChange: (
    preview: GeometrySplitPlanePreviewSpec | null,
  ) => void
  readonly onStalenessStateChange: (
    state: StudyModuleStalenessBannerState | null,
  ) => void
  readonly onRunCompleted?: (record: LiverRemnantAbRunRecord) => void
}

function formatSigned(value: number, digits = 2, unit = ""): string {
  const normalized = Object.is(value, -0) || value === 0 ? 0 : value
  const prefix = normalized > 0 ? "+" : ""
  return `${prefix}${normalized.toFixed(digits)}${unit}`
}

function parseVec3Inputs(
  inputs: readonly [string, string, string],
): Vec3 | null {
  const x = parseStrictFiniteNumber(inputs[0])
  const y = parseStrictFiniteNumber(inputs[1])
  const z = parseStrictFiniteNumber(inputs[2])
  if (x === null || y === null || z === null) return null
  return [x, y, z]
}

function recordKey(record: LiverRemnantAbRunRecord): string {
  if (record.recordArtifactRef) {
    return `${record.recordArtifactRef.id}@${record.recordArtifactRef.revision}`
  }
  return `${record.moduleId}:${record.createdAt}`
}

function computeDefaultOriginLps(
  grid: RegularGrid,
  crosshairVoxel: readonly [number, number, number],
): [string, string, string] {
  const lps = voxelCenterToLps(grid, crosshairVoxel)
  return [lps[0].toFixed(2), lps[1].toFixed(2), lps[2].toFixed(2)]
}

function PlanMetricsBox({
  slotLabel,
  testId,
  metrics,
}: {
  readonly slotLabel: string
  readonly testId: string
  readonly metrics: LiverRemnantPlanMetrics
}) {
  return (
    <div
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/35 p-2.5 text-xs"
      data-testid={testId}
      data-plan-kind={metrics.kind}
      data-remnant-ml={metrics.remnantVolumeMl.toFixed(6)}
      data-remnant-pct={metrics.remnantFractionPct.toFixed(6)}
      data-functional-ml={metrics.functionalRemnantVolumeMl.toFixed(6)}
      data-functional-pct={metrics.functionalRemnantFractionPct.toFixed(6)}
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="font-semibold text-foreground">{slotLabel}</span>
        <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
          {metrics.kind === "reference-mask" ? "参考掩膜" : "LPS 平面"}
        </Badge>
      </div>
      <div
        className="truncate text-[11px] text-muted-foreground"
        title={metrics.label}
      >
        {metrics.label}
      </div>
      <div className="grid grid-cols-2 gap-1.5 pt-0.5 font-mono text-[11px]">
        <div className="rounded bg-background/80 px-1.5 py-1">
          <div className="text-[10px] text-muted-foreground">总保留区</div>
          <div className="font-semibold text-foreground">
            {metrics.remnantVolumeMl.toFixed(3)} mL
          </div>
          <div className="text-[10px] text-muted-foreground">
            {metrics.remnantFractionPct.toFixed(2)}%
          </div>
        </div>
        <div className="rounded bg-background/80 px-1.5 py-1">
          <div className="text-[10px] text-muted-foreground">无病灶保留</div>
          <div className="font-semibold text-foreground">
            {metrics.functionalRemnantVolumeMl.toFixed(3)} mL
          </div>
          <div className="text-[10px] text-muted-foreground">
            {metrics.functionalRemnantFractionPct.toFixed(2)}%
          </div>
        </div>
      </div>
      {metrics.lesionInRemnantVolumeMl > 0 ? (
        <div className="text-[10px] text-muted-foreground">
          保留区内病灶：{metrics.lesionInRemnantVolumeMl.toFixed(3)} mL (
          {metrics.lesionInRemnantVoxelCount} vx)
        </div>
      ) : null}
    </div>
  )
}

export default function LiverRemnantModulePanel({
  client,
  workspaceId,
  study,
  activeSegmentationRef,
  crosshairVoxel,
  readOnly,
  currentHeads,
  onResectionPlanePreviewChange,
  onStalenessStateChange,
  onRunCompleted,
}: LiverRemnantModulePanelProps) {
  const projectClient = React.useMemo(
    () => client.projects.open(study.projectId, { workspaceId }),
    [client, study.projectId, workspaceId],
  )

  const [selectedSegId, setSelectedSegId] = React.useState<string>(
    () => activeSegmentationRef?.id ?? study.segmentations[0]?.ref.id ?? "",
  )

  // Preserve B3 pinned-revision WYSIWYG: when `activeSegmentationRef` matches the selected
  // segmentation artifact, run against that pinned revision rather than silently jumping to `currentHeads`.
  const boundSegmentation = React.useMemo(() => {
    const found =
      study.segmentations.find((s) => s.ref.id === selectedSegId) ??
      (activeSegmentationRef
        ? study.segmentations.find((s) => s.ref.id === activeSegmentationRef.id)
        : null) ??
      study.segmentations[0] ??
      null
    if (!found) return null
    const effectiveRef: ArtifactRef =
      activeSegmentationRef && found.ref.id === activeSegmentationRef.id
        ? {
            id: activeSegmentationRef.id,
            revision: activeSegmentationRef.revision,
          }
        : { id: found.ref.id, revision: found.ref.revision }
    return {
      ...found,
      effectiveRef,
    }
  }, [study.segmentations, selectedSegId, activeSegmentationRef])

  // Role binding segment IDs
  const [wholeLiverIds, setWholeLiverIds] = React.useState<string[]>([])
  const [refRemnantIds, setRefRemnantIds] = React.useState<string[]>([])
  const [lesionIds, setLesionIds] = React.useState<string[]>([])

  // Plan B resection plane controls
  const [planeOriginInputs, setPlaneOriginInputs] = React.useState<
    [string, string, string]
  >(() => computeDefaultOriginLps(study.regularGrid, crosshairVoxel))
  const [planeNormalInputs, setPlaneNormalInputs] = React.useState<
    [string, string, string]
  >(["-1", "0", "0"])
  const [remnantSide, setRemnantSide] = React.useState<"positive" | "negative">(
    "positive",
  )
  const [showPlanePreview, setShowPlanePreview] = React.useState<boolean>(true)
  const [planOrder, setPlanOrder] = React.useState<
    "ref-vs-plane" | "plane-vs-ref"
  >("ref-vs-plane")
  const [isFormDirty, setIsFormDirty] = React.useState<boolean>(false)

  // Execution & persisted runs state
  const [historyRuns, setHistoryRuns] = React.useState<LiverRemnantAbRunRecord[]>(
    [],
  )
  const [loadingHistory, setLoadingHistory] = React.useState<boolean>(false)
  const [selectedRun, setSelectedRun] =
    React.useState<LiverRemnantAbRunRecord | null>(null)
  const [dismissedRecordKeys, setDismissedRecordKeys] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  const [isRunning, setIsRunning] = React.useState<boolean>(false)
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null)

  // Component-scoped lifecycle & abort guards
  const mountedRef = React.useRef<boolean>(true)
  const historyAbortRef = React.useRef<AbortController | null>(null)
  const runAbortRef = React.useRef<AbortController | null>(null)
  const inFlightRef = React.useRef<boolean>(false)

  const applyAutoSuggest = React.useCallback(
    (markDirty = false) => {
      if (!boundSegmentation) return
      const suggested = autoSuggestRoleBindings(
        LIVER_REMNANT_AB_MANIFEST,
        boundSegmentation.segments,
        boundSegmentation.effectiveRef,
      )
      const whole =
        suggested.find((b) => b.roleId === "whole_liver")?.segmentIds ?? []
      const ref =
        suggested.find((b) => b.roleId === "reference_remnant")?.segmentIds ??
        []
      const les = suggested.find((b) => b.roleId === "lesions")?.segmentIds ?? []
      setWholeLiverIds(
        whole.length > 0
          ? [...whole]
          : boundSegmentation.segments[0]
            ? [boundSegmentation.segments[0].segmentId]
            : [],
      )
      setRefRemnantIds([...ref])
      setLesionIds([...les])
      if (markDirty) setIsFormDirty(true)
    },
    [boundSegmentation],
  )

  // Auto-suggest roles whenever bound segmentation artifact changes
  const lastSuggestedSegIdRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!boundSegmentation) return
    if (lastSuggestedSegIdRef.current === boundSegmentation.ref.id) return
    lastSuggestedSegIdRef.current = boundSegmentation.ref.id
    applyAutoSuggest(false)
  }, [boundSegmentation, applyAutoSuggest])

  // Load persisted runs from Core with component-scoped AbortController & cross-study guard
  const refreshHistory = React.useCallback(async () => {
    historyAbortRef.current?.abort()
    const controller = new AbortController()
    historyAbortRef.current = controller
    const targetVolumeId = study.volumeRef.id

    setLoadingHistory(true)
    try {
      const runs = (await listStudyModuleRuns(projectClient, {
        moduleId: LIVER_REMNANT_AB_MODULE_ID,
        volumeId: targetVolumeId,
        signal: controller.signal,
      })) as LiverRemnantAbRunRecord[]
      if (controller.signal.aborted || !mountedRef.current) return
      setHistoryRuns(runs)
      setSelectedRun((prev) => {
        if (prev && prev.volumeRef.id === targetVolumeId) {
          const prevK = recordKey(prev)
          const matched = runs.find((r) => recordKey(r) === prevK)
          if (matched) return matched
          return prev
        }
        return runs[0] ?? null
      })
    } catch {
      // Non-fatal if measurement listing fails in a degraded or restricted scope
    } finally {
      if (historyAbortRef.current === controller) {
        historyAbortRef.current = null
      }
      if (!controller.signal.aborted && mountedRef.current) {
        setLoadingHistory(false)
      }
    }
  }, [projectClient, study.volumeRef.id])

  React.useEffect(() => {
    void refreshHistory()
    return () => {
      historyAbortRef.current?.abort()
      historyAbortRef.current = null
    }
  }, [refreshHistory])

  // Compute validated plane preview & wire directly to MedicalMprViewport
  const parsedPlane = React.useMemo(() => {
    const origin = parseVec3Inputs(planeOriginInputs)
    const rawNormal = parseVec3Inputs(planeNormalInputs)
    if (!origin || !rawNormal) return null
    const unitNormal = normalizeVector3(rawNormal)
    if (!unitNormal) return null
    return { originLPS: origin, unitNormalLPS: unitNormal }
  }, [planeOriginInputs, planeNormalInputs])

  React.useEffect(() => {
    if (!showPlanePreview || !parsedPlane) {
      onResectionPlanePreviewChange(null)
      return
    }
    onResectionPlanePreviewChange({
      originLPS: parsedPlane.originLPS,
      normalLPS: parsedPlane.unitNormalLPS,
      onPlaneSide: "positive",
      isFormal: false,
    })
  }, [showPlanePreview, parsedPlane, onResectionPlanePreviewChange])

  // Unmount cleanup: abort in-flight runs/history requests and clear parent visual state
  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      historyAbortRef.current?.abort()
      historyAbortRef.current = null
      runAbortRef.current?.abort()
      runAbortRef.current = null
      inFlightRef.current = false
      onResectionPlanePreviewChange(null)
      onStalenessStateChange(null)
    }
  }, [onResectionPlanePreviewChange, onStalenessStateChange])

  const buildInputFromForm = React.useCallback(
    (order: "ref-vs-plane" | "plane-vs-ref"): LiverRemnantAbRunInput | null => {
      if (!boundSegmentation || wholeLiverIds.length === 0) return null
      if (refRemnantIds.length === 0 || !parsedPlane) return null

      const segRef = boundSegmentation.effectiveRef
      const refPlan: LiverRemnantPlanSpec = {
        kind: "reference-mask",
        label:
          refRemnantIds.length > 1
            ? `参考肝段并集 (${refRemnantIds.length})`
            : "参考保留区掩膜",
        segmentation: segRef,
        segmentIds: refRemnantIds,
      }
      const planePlan: LiverRemnantPlanSpec = {
        kind: "plane",
        label: `LPS 平面 (${remnantSide === "positive" ? "正侧" : "负侧"})`,
        planeOriginLPS: parsedPlane.originLPS,
        planeNormalLPS: parsedPlane.unitNormalLPS,
        remnantSide,
        frameId: study.regularGrid.spatial.frameId,
      }

      const planA = order === "ref-vs-plane" ? refPlan : planePlan
      const planB = order === "ref-vs-plane" ? planePlan : refPlan

      return {
        volumeRef: study.volumeRef,
        wholeLiver: {
          segmentation: segRef,
          segmentIds: wholeLiverIds,
        },
        ...(lesionIds.length > 0
          ? {
              lesions: {
                segmentation: segRef,
                segmentIds: lesionIds,
              },
            }
          : {}),
        planA,
        planB,
        persist: true,
      }
    },
    [
      boundSegmentation,
      wholeLiverIds,
      refRemnantIds,
      lesionIds,
      parsedPlane,
      remnantSide,
      study.regularGrid.spatial.frameId,
      study.volumeRef,
    ],
  )

  const onRunCompletedRef = React.useRef(onRunCompleted)
  onRunCompletedRef.current = onRunCompleted

  const executeRun = React.useCallback(
    async (input: LiverRemnantAbRunInput) => {
      if (readOnly || inFlightRef.current) return
      inFlightRef.current = true
      const controller = new AbortController()
      runAbortRef.current = controller
      setIsRunning(true)
      setErrorMessage(null)
      try {
        const record = await runLiverRemnantAb(projectClient, {
          ...input,
          signal: controller.signal,
        })
        if (controller.signal.aborted || !mountedRef.current) return
        setSelectedRun(record)
        setIsFormDirty(false)
        setHistoryRuns((prev) => {
          const k = recordKey(record)
          return [record, ...prev.filter((r) => recordKey(r) !== k)]
        })
        onRunCompletedRef.current?.(record)
      } catch (err) {
        if (controller.signal.aborted || !mountedRef.current) return
        if (err instanceof MedicalSpatialApiError) {
          setErrorMessage(`${err.code}: ${err.message}`)
        } else if (err instanceof Error) {
          setErrorMessage(err.message)
        } else {
          setErrorMessage("肝脏保留区 A/B 计算失败。")
        }
      } finally {
        if (runAbortRef.current === controller) {
          runAbortRef.current = null
        }
        inFlightRef.current = false
        if (mountedRef.current) {
          setIsRunning(false)
        }
      }
    },
    [projectClient, readOnly],
  )

  // Staleness detection via @medical-spatial/study-modules `checkStaleness()`
  const activeStaleness = React.useMemo(() => {
    if (!selectedRun) return null
    return checkStaleness(selectedRun, currentHeads)
  }, [selectedRun, currentHeads])

  const handleRunClick = React.useCallback(() => {
    const input = buildInputFromForm(planOrder)
    if (!input) {
      setErrorMessage("请先绑定全肝、参考保留区/肝段，并填写有效的 LPS 平面法向量。")
      return
    }
    void executeRun(input)
  }, [buildInputFromForm, planOrder, executeRun])

  const handleSwapAB = React.useCallback(() => {
    if (inFlightRef.current) return
    const nextOrder =
      planOrder === "ref-vs-plane" ? "plane-vs-ref" : "ref-vs-plane"
    setPlanOrder(nextOrder)

    if (readOnly) return

    const selectedMatchesActiveSeg =
      selectedRun !== null &&
      boundSegmentation !== null &&
      selectedRun.roleBindings.every(
        (b) =>
          b.segmentation.id !== boundSegmentation.effectiveRef.id ||
          b.segmentation.revision === boundSegmentation.effectiveRef.revision,
      )
    const canReuseSelected =
      selectedRun !== null &&
      !isFormDirty &&
      selectedMatchesActiveSeg &&
      !(activeStaleness?.isStale ?? false)

    if (canReuseSelected) {
      const swappedInput = buildLiverRemnantSwapInput(selectedRun)
      if (swappedInput) {
        void executeRun(swappedInput)
        return
      }
    }

    const formInput = buildInputFromForm(nextOrder)
    if (formInput) {
      void executeRun(formInput)
    } else if (isFormDirty) {
      setErrorMessage("请先绑定全肝、参考保留区/肝段，并填写有效的 LPS 平面法向量。")
    }
  }, [
    planOrder,
    readOnly,
    selectedRun,
    boundSegmentation,
    isFormDirty,
    activeStaleness,
    buildInputFromForm,
    executeRun,
  ])

  const handleKeepHistorical = React.useCallback(() => {
    if (!selectedRun) return
    const key = recordKey(selectedRun)
    setDismissedRecordKeys((prev) => {
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }, [selectedRun])

  const handleRecomputeWithLatest = React.useCallback(() => {
    if (!selectedRun || readOnly) return
    const updatedInput = buildLiverRemnantRecomputeInput(
      selectedRun,
      currentHeads,
    )
    if (updatedInput) void executeRun(updatedInput)
  }, [selectedRun, readOnly, currentHeads, executeRun])

  const keepHistoricalRef = React.useRef(handleKeepHistorical)
  keepHistoricalRef.current = handleKeepHistorical
  const recomputeLatestRef = React.useRef(handleRecomputeWithLatest)
  recomputeLatestRef.current = handleRecomputeWithLatest

  const stableKeepHistorical = React.useCallback(() => {
    keepHistoricalRef.current()
  }, [])

  const stableRecomputeWithLatest = React.useCallback(() => {
    recomputeLatestRef.current()
  }, [])

  // Report staleness state up to StudyWorkspaceView so the banner renders OUTSIDE #0f1115 canvas!
  React.useEffect(() => {
    if (!selectedRun || !activeStaleness || !activeStaleness.isStale) {
      onStalenessStateChange(null)
      return
    }
    const key = recordKey(selectedRun)
    onStalenessStateChange({
      moduleId: LIVER_REMNANT_AB_MODULE_ID,
      record: selectedRun,
      staleness: activeStaleness,
      dismissed: dismissedRecordKeys.has(key),
      isRecomputing: isRunning,
      readOnly,
      onKeepHistorical: stableKeepHistorical,
      onRecomputeWithLatest: stableRecomputeWithLatest,
    })
  }, [
    selectedRun,
    activeStaleness,
    dismissedRecordKeys,
    isRunning,
    readOnly,
    stableKeepHistorical,
    stableRecomputeWithLatest,
    onStalenessStateChange,
  ])

  const toggleIdInList = (
    setter: React.Dispatch<React.SetStateAction<string[]>>,
    segId: string,
  ) => {
    setIsFormDirty(true)
    setter((prev) =>
      prev.includes(segId)
        ? prev.filter((id) => id !== segId)
        : [...prev, segId],
    )
  }

  const canRun =
    !readOnly &&
    !isRunning &&
    Boolean(boundSegmentation) &&
    wholeLiverIds.length > 0 &&
    refRemnantIds.length > 0 &&
    parsedPlane !== null

  const activePlaneConservation =
    selectedRun?.results.planB.conservation ??
    selectedRun?.results.planA.conservation ??
    null

  return (
    <div
      className="flex flex-col gap-3 text-xs"
      data-testid="liver-remnant-module-panel"
      data-module-id={LIVER_REMNANT_AB_MODULE_ID}
      data-plan-order={planOrder}
      data-effective-seg-ref={
        boundSegmentation ? formatArtifactRef(boundSegmentation.effectiveRef) : ""
      }
    >
      {/* Header summary */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-foreground">
              {LIVER_REMNANT_AB_MANIFEST.title}
            </span>
            <Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px]">
              v{LIVER_REMNANT_AB_MANIFEST.version}
            </Badge>
          </div>
          <span className="text-[11px] text-muted-foreground">
            按需专科工作流 · 仅调用 Core 公开空间算子
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="liver-module-autosuggest-btn"
          disabled={!boundSegmentation}
          onClick={() => applyAutoSuggest(true)}
          title="根据对象标签自动推荐角色绑定"
        >
          <SparklesIcon data-icon="inline-start" aria-hidden="true" />
          自动推荐
        </Button>
      </div>

      {readOnly ? (
        <Alert data-testid="liver-module-readonly-notice">
          <AlertTitle className="text-xs">只读模式</AlertTitle>
          <AlertDescription className="text-[11px]">
            当前会话为只读权限，已禁用新建计算与落库；仍可查看历史持久化结果与版本状态。
          </AlertDescription>
        </Alert>
      ) : null}

      {!boundSegmentation ? (
        <Alert>
          <AlertTriangleIcon className="size-4" aria-hidden="true" />
          <AlertTitle className="text-xs">尚无可用分割对象</AlertTitle>
          <AlertDescription className="text-[11px]">
            请先导入 DICOM SEG / NIfTI 掩膜或运行本地 AI 分割，再绑定肝脏结构角色。
          </AlertDescription>
        </Alert>
      ) : (
        <>
          {/* Source segmentation picker when multiple exist */}
          {study.segmentations.length > 1 ? (
            <div className="flex flex-col gap-1">
              <label
                htmlFor="liver-mod-seg-select"
                className="text-[11px] font-medium text-muted-foreground"
              >
                绑定分割版本
              </label>
              <select
                id="liver-mod-seg-select"
                data-testid="liver-module-seg-select"
                value={boundSegmentation.ref.id}
                onChange={(e) => {
                  lastSuggestedSegIdRef.current = null
                  setIsFormDirty(true)
                  setSelectedSegId(e.target.value)
                }}
                className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              >
                {study.segmentations.map((s) => {
                  const eff =
                    activeSegmentationRef && s.ref.id === activeSegmentationRef.id
                      ? activeSegmentationRef
                      : s.ref
                  return (
                    <option key={s.ref.id} value={s.ref.id}>
                      {s.name} ({formatArtifactRef(eff)})
                    </option>
                  )
                })}
              </select>
            </div>
          ) : null}

          {/* Role 1: Whole Liver */}
          <fieldset className="flex flex-col gap-1.5 rounded-lg border border-border p-2.5">
            <legend className="px-1 text-[11px] font-semibold text-foreground">
              全肝 (Whole Liver) *
            </legend>
            <div
              className="flex flex-wrap gap-1.5"
              data-testid="liver-role-whole-liver"
            >
              {boundSegmentation.segments.map((seg) => {
                const checked = wholeLiverIds.includes(seg.segmentId)
                return (
                  <button
                    key={seg.segmentId}
                    type="button"
                    aria-pressed={checked}
                    data-testid={`liver-role-whole-${seg.segmentId}`}
                    onClick={() => toggleIdInList(setWholeLiverIds, seg.segmentId)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                      checked
                        ? "border-primary bg-primary/15 font-medium text-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    #{seg.segmentNumber} {seg.label}
                  </button>
                )
              })}
            </div>
          </fieldset>

          {/* Role 2: Reference Remnant / Couinaud Multi-Select */}
          <fieldset className="flex flex-col gap-1.5 rounded-lg border border-border p-2.5">
            <legend className="px-1 text-[11px] font-semibold text-foreground">
              {planOrder === "ref-vs-plane" ? "方案 A" : "方案 B"} · 参考保留区 / Couinaud 肝段 *
            </legend>
            <p className="text-[10px] text-muted-foreground">
              可单选参考保留区或多选肝段（自动先并集再与全肝求交）
            </p>
            <div
              className="flex flex-wrap gap-1.5"
              data-testid="liver-role-reference-remnant"
            >
              {boundSegmentation.segments.map((seg) => {
                const checked = refRemnantIds.includes(seg.segmentId)
                return (
                  <button
                    key={seg.segmentId}
                    type="button"
                    aria-pressed={checked}
                    data-testid={`liver-role-ref-${seg.segmentId}`}
                    onClick={() => toggleIdInList(setRefRemnantIds, seg.segmentId)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                      checked
                        ? "border-primary bg-primary/15 font-medium text-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    #{seg.segmentNumber} {seg.label}
                  </button>
                )
              })}
            </div>
          </fieldset>

          {/* Role 3: Lesions (Optional, Union First) */}
          <fieldset className="flex flex-col gap-1.5 rounded-lg border border-border p-2.5">
            <legend className="px-1 text-[11px] font-semibold text-foreground">
              病灶 / 肿瘤 (可选)
            </legend>
            <p className="text-[10px] text-muted-foreground">
              多病灶先执行并集去重，绝不重复计入重叠体素
            </p>
            <div
              className="flex flex-wrap gap-1.5"
              data-testid="liver-role-lesions"
            >
              {boundSegmentation.segments.map((seg) => {
                const checked = lesionIds.includes(seg.segmentId)
                return (
                  <button
                    key={seg.segmentId}
                    type="button"
                    aria-pressed={checked}
                    data-testid={`liver-role-lesion-${seg.segmentId}`}
                    onClick={() => toggleIdInList(setLesionIds, seg.segmentId)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                      checked
                        ? "border-destructive/60 bg-destructive/15 font-medium text-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    #{seg.segmentNumber} {seg.label}
                  </button>
                )
              })}
            </div>
          </fieldset>

          {/* Plan B Resection Plane Controls (<legend> as direct first child of <fieldset> for valid HTML semantics) */}
          <fieldset className="flex flex-col gap-2 rounded-lg border border-border p-2.5">
            <legend className="px-1 text-[11px] font-semibold text-foreground">
              {planOrder === "ref-vs-plane" ? "方案 B" : "方案 A"} · LPS 切除平面
            </legend>
            <div className="flex items-center justify-end gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="liver-plane-use-crosshair-btn"
                onClick={() => {
                  setIsFormDirty(true)
                  setPlaneOriginInputs(
                    computeDefaultOriginLps(study.regularGrid, crosshairVoxel),
                  )
                }}
                title="将平面原点设为当前十字线 LPS 坐标"
              >
                <CrosshairIcon data-icon="inline-start" aria-hidden="true" />
                十字线
              </Button>
              <Button
                type="button"
                variant={showPlanePreview ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={showPlanePreview}
                data-testid="liver-plane-preview-toggle-btn"
                onClick={() => setShowPlanePreview((v) => !v)}
                title="在 2D MPR 画布实时预览切除平面"
              >
                {showPlanePreview ? (
                  <EyeIcon data-icon="inline-start" aria-hidden="true" />
                ) : (
                  <EyeOffIcon data-icon="inline-start" aria-hidden="true" />
                )}
                预览
              </Button>
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-[10px] text-muted-foreground">
                原点 Origin LPS (mm)
              </span>
              <div className="grid grid-cols-3 gap-1">
                {(["X", "Y", "Z"] as const).map((axis, idx) => (
                  <Input
                    key={axis}
                    aria-label={`切除平面原点 ${axis} (mm)`}
                    data-testid={`liver-plane-origin-${axis.toLowerCase()}`}
                    value={planeOriginInputs[idx]}
                    onChange={(e) => {
                      const next: [string, string, string] = [
                        ...planeOriginInputs,
                      ]
                      next[idx] = e.target.value
                      setIsFormDirty(true)
                      setPlaneOriginInputs(next)
                    }}
                    className="h-7 px-1.5 font-mono text-[11px]"
                  />
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[10px] text-muted-foreground">
                  单位法向量 Normal LPS
                </span>
                <div className="flex items-center gap-0.5">
                  {(
                    [
                      {
                        label: "-L",
                        v: ["-1", "0", "0"] as [string, string, string],
                      },
                      {
                        label: "+L",
                        v: ["1", "0", "0"] as [string, string, string],
                      },
                      {
                        label: "+P",
                        v: ["0", "1", "0"] as [string, string, string],
                      },
                      {
                        label: "+S",
                        v: ["0", "0", "1"] as [string, string, string],
                      },
                    ] as const
                  ).map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        setIsFormDirty(true)
                        setPlaneNormalInputs([...preset.v])
                      }}
                      className="rounded border border-border px-1 py-0.5 font-mono text-[10px] text-muted-foreground hover:text-foreground"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-3 gap-1">
                {(["NX", "NY", "NZ"] as const).map((axis, idx) => (
                  <Input
                    key={axis}
                    aria-label={`切除平面法向量 ${axis}`}
                    data-testid={`liver-plane-normal-${axis.toLowerCase()}`}
                    value={planeNormalInputs[idx]}
                    onChange={(e) => {
                      const next: [string, string, string] = [
                        ...planeNormalInputs,
                      ]
                      next[idx] = e.target.value
                      setIsFormDirty(true)
                      setPlaneNormalInputs(next)
                    }}
                    className="h-7 px-1.5 font-mono text-[11px]"
                  />
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-muted-foreground">
                保留侧 Remnant Side
              </span>
              <div className="grid grid-cols-2 gap-1 rounded-md bg-muted/60 p-0.5">
                <button
                  type="button"
                  aria-pressed={remnantSide === "positive"}
                  data-testid="liver-plane-side-positive"
                  onClick={() => {
                    setIsFormDirty(true)
                    setRemnantSide("positive")
                  }}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                    remnantSide === "positive"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  正侧 (+)
                </button>
                <button
                  type="button"
                  aria-pressed={remnantSide === "negative"}
                  data-testid="liver-plane-side-negative"
                  onClick={() => {
                    setIsFormDirty(true)
                    setRemnantSide("negative")
                  }}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                    remnantSide === "negative"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  负侧 (-)
                </button>
              </div>
            </div>
          </fieldset>

          {/* Action Buttons */}
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              className="flex-1"
              disabled={!canRun}
              data-testid="liver-module-run-btn"
              data-agent-confirm="运行肝脏保留区 A/B 定量计算并持久化至 Core"
              onClick={handleRunClick}
            >
              {isRunning ? (
                <RefreshCwIcon
                  data-icon="inline-start"
                  className="animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <PlayIcon data-icon="inline-start" aria-hidden="true" />
              )}
              {isRunning ? "计算中…" : "运行 A/B 对比"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isRunning || (readOnly && Boolean(selectedRun))}
              data-testid="liver-module-swap-btn"
              data-agent-confirm="互换肝脏保留区方案 A 与方案 B 并重新计算持久化"
              onClick={handleSwapAB}
              title="互换方案 A 与方案 B（差值 B - A 严格反号）"
            >
              <ArrowLeftRightIcon data-icon="inline-start" aria-hidden="true" />
              互换 A/B
            </Button>
          </div>
        </>
      )}

      {errorMessage ? (
        <Alert variant="destructive" data-testid="liver-module-error">
          <AlertTriangleIcon className="size-4" aria-hidden="true" />
          <AlertTitle className="text-xs">计算失败</AlertTitle>
          <AlertDescription className="text-[11px]">
            {errorMessage}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Comparison Result Card */}
      {selectedRun ? (
        <div
          className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-2.5"
          data-testid="liver-module-result-card"
          data-record-ref={
            selectedRun.recordArtifactRef
              ? formatArtifactRef(selectedRun.recordArtifactRef)
              : ""
          }
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="font-semibold text-foreground">
              A/B 定量对比结果
            </span>
            <div className="flex items-center gap-1">
              {activeStaleness?.isStale ? (
                <Badge
                  variant="outline"
                  className="h-5 border-amber-500/50 bg-amber-500/10 px-1.5 text-[10px] text-amber-700"
                  data-testid="liver-result-stale-badge"
                >
                  基于旧修订
                </Badge>
              ) : (
                <Badge
                  variant="outline"
                  className="h-5 px-1.5 text-[10px]"
                  data-testid="liver-result-fresh-badge"
                >
                  当前修订
                </Badge>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-1 rounded bg-muted/40 px-2 py-1 font-mono text-[11px]">
            <span>
              全肝：{selectedRun.results.wholeLiverVolumeMl.toFixed(3)} mL
            </span>
            {selectedRun.results.lesionBound ? (
              <span className="text-muted-foreground">
                病灶并集：{selectedRun.results.lesionTotalVolumeMl.toFixed(3)} mL
              </span>
            ) : (
              <span className="text-muted-foreground">未绑定病灶</span>
            )}
          </div>

          <PlanMetricsBox
            slotLabel="方案 A"
            testId="liver-plan-a-card"
            metrics={selectedRun.results.planA}
          />
          <PlanMetricsBox
            slotLabel="方案 B"
            testId="liver-plan-b-card"
            metrics={selectedRun.results.planB}
          />

          {/* Exact Signed Delta B - A */}
          <div
            className="flex flex-col gap-1.5 rounded-lg border border-primary/30 bg-primary/5 p-2.5"
            data-testid="liver-delta-summary"
            data-delta-remnant-ml={selectedRun.results.deltaBMinusA.remnantVolumeMl.toFixed(6)}
            data-delta-remnant-pct={selectedRun.results.deltaBMinusA.remnantFractionPct.toFixed(6)}
            data-delta-functional-ml={selectedRun.results.deltaBMinusA.functionalRemnantVolumeMl.toFixed(6)}
            data-delta-functional-pct={selectedRun.results.deltaBMinusA.functionalRemnantFractionPct.toFixed(6)}
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-foreground">
                有符号差值 (B − A)
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">
                {formatSigned(
                  selectedRun.results.deltaBMinusA.remnantVoxelCount,
                  0,
                  " vx",
                )}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
              <div className="rounded bg-background/85 px-1.5 py-1">
                <div className="text-[10px] text-muted-foreground">
                  总保留区 Δ
                </div>
                <div className="font-semibold text-foreground">
                  {formatSigned(
                    selectedRun.results.deltaBMinusA.remnantVolumeMl,
                    3,
                    " mL",
                  )}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {formatSigned(
                    selectedRun.results.deltaBMinusA.remnantFractionPct,
                    2,
                    "%",
                  )}
                </div>
              </div>
              <div className="rounded bg-background/85 px-1.5 py-1">
                <div className="text-[10px] text-muted-foreground">无病灶 Δ</div>
                <div className="font-semibold text-foreground">
                  {formatSigned(
                    selectedRun.results.deltaBMinusA.functionalRemnantVolumeMl,
                    3,
                    " mL",
                  )}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {formatSigned(
                    selectedRun.results.deltaBMinusA.functionalRemnantFractionPct,
                    2,
                    "%",
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Split Conservation Status */}
          {activePlaneConservation ? (
            <div
              className="flex items-start gap-1.5 rounded-md border border-border bg-muted/30 px-2 py-1.5 text-[10px] text-muted-foreground"
              data-testid="liver-conservation-badge"
            >
              <ShieldCheckIcon
                className="mt-0.5 size-3.5 shrink-0 text-emerald-600"
                aria-hidden="true"
              />
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">
                  平面分割守恒校验通过（交集 ={" "}
                  {activePlaneConservation.intersectionVoxelCount} vx， 正侧{" "}
                  {activePlaneConservation.positiveVoxelCount} + 负侧{" "}
                  {activePlaneConservation.negativeVoxelCount} ={" "}
                  {activePlaneConservation.sourceVoxelCount} vx）
                </span>
                <span>{activePlaneConservation.clinicalDisclaimer}</span>
              </div>
            </div>
          ) : null}

          {selectedRun.recordArtifactRef ? (
            <div className="flex items-center justify-between text-[10px] text-muted-foreground">
              <span className="flex items-center gap-1">
                <CheckCircle2Icon
                  className="size-3 text-emerald-600"
                  aria-hidden="true"
                />
                Core 持久化记录
              </span>
              <span className="font-mono">
                {formatArtifactRef(selectedRun.recordArtifactRef)}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      <Separator />

      {/* Persisted Historical Runs */}
      <div className="flex flex-col gap-1.5" data-testid="liver-history-list">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
            <HistoryIcon className="size-3.5" aria-hidden="true" />
            历史持久化记录 ({historyRuns.length})
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={loadingHistory}
            onClick={() => void refreshHistory()}
            data-testid="liver-history-refresh-btn"
          >
            <RefreshCwIcon
              data-icon="inline-start"
              className={loadingHistory ? "animate-spin" : undefined}
              aria-hidden="true"
            />
            刷新
          </Button>
        </div>
        {historyRuns.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">
            {loadingHistory
              ? "正在加载历史记录…"
              : "暂无已保存的肝脏 A/B 运行记录。"}
          </p>
        ) : (
          <div className="flex flex-col gap-1">
            {historyRuns.map((run) => {
              const key = recordKey(run)
              const active = selectedRun ? recordKey(selectedRun) === key : false
              const st = checkStaleness(run, currentHeads)
              return (
                <button
                  key={key}
                  type="button"
                  data-testid={`liver-history-item-${key}`}
                  onClick={() => setSelectedRun(run)}
                  className={`flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left text-[11px] transition-colors ${
                    active
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border bg-background text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate font-mono font-medium">
                      Δ{" "}
                      {formatSigned(
                        run.results.deltaBMinusA.remnantVolumeMl,
                        3,
                        " mL",
                      )}{" "}
                      (
                      {formatSigned(
                        run.results.deltaBMinusA.remnantFractionPct,
                        2,
                        "%",
                      )}
                      )
                    </span>
                    <span className="truncate text-[10px] text-muted-foreground">
                      {run.recordArtifactRef
                        ? formatArtifactRef(run.recordArtifactRef)
                        : run.createdAt}
                    </span>
                  </div>
                  {st.isStale ? (
                    <Badge
                      variant="outline"
                      className="h-4 shrink-0 border-amber-500/40 px-1 text-[9px] text-amber-700"
                    >
                      旧修订
                    </Badge>
                  ) : null}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
