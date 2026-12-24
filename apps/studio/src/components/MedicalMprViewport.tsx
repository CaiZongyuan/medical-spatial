import * as React from "react"
import type {
  ArtifactRef,
  ContourAction,
  ManualTakeoverReason,
  StrokeObservationMapping,
  StrokeOperation,
  Vec2,
  Vec3,
} from "@medical-spatial/contracts"
import { worldLPSToVoxel } from "@medical-spatial/spatial"
import type {
  ActiveRelocatedAnchorState,
  ReviewDiffOverlayMode,
  StagedPointSpatialAnchor,
  StagedSpatialAnchor,
} from "@/lib/studio-comment-review-controller"
import type {
  StudioContourPreview,
  StudioUnconfirmedPreview,
} from "@/lib/studio-draft-controller"
import type {
  GeometryPreviewOverlaySpec,
  GeometrySplitPlanePreviewSpec,
  StudioGeometryFormalDistanceRecord,
} from "@/lib/studio-geometry-controller"
import {
  type MprPlane,
  PLANE_ACCENT_HEX,
  PLANE_LABEL_ZH,
  type PickedPlanePointLPS,
  type StudioToolId,
  clampVoxel,
  computeDistance3DLPSMm,
  computePhysicalScaleBar,
  computePlaneObservationMapping,
  computePointRoiBoundsLPS,
  computeViewportDrawRect,
  describePlaneGeometry,
  formatIntensityReadout,
  getSliceIndexForPlane,
  isCommentAnchorTool,
  isContourTool,
  isDistanceTool,
  isHuIntensityStudy,
  mapImagePixelToLocalPoint,
  mapLocalPointToImagePixel,
  parseHexColorRgb,
  pickPointLPSOnPlane,
  planePixelToVoxel,
  planePixelToWorldLPS,
  projectDistanceSegmentToPlane,
  rasterizeStrokeSegmentPreviewMm,
  voxelToPlanePixel,
} from "@/lib/studio-mpr-geometry"
import type { StudioVolumeStore } from "@/lib/studio-volume-store"

export interface ViewportSegmentLayer {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly visible: boolean
  readonly opacity: number
  readonly colorRgb: readonly [number, number, number]
  readonly color?: string
  readonly visible3D?: boolean
  readonly opacity3D?: number
}

export interface StrokeCommitPayload {
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly operation: StrokeOperation
  readonly pointsPixel: readonly Vec2[]
  readonly pointsLPS: readonly Vec3[]
  readonly observation: StrokeObservationMapping
  readonly radiusMm: number
  readonly previewWidth: number
  readonly previewHeight: number
  readonly previewMask: Uint8Array
}

export interface ContourCommitPayload {
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly action: ContourAction
  readonly polygonPixel: readonly Vec2[]
  readonly polygonLPS: readonly Vec3[]
  readonly normalLPS: Vec3
}

export interface ReviewDiffOverlaySpec {
  readonly baselineRef: ArtifactRef
  readonly candidateRef: ArtifactRef
  readonly segmentIds: readonly string[]
  readonly mode: ReviewDiffOverlayMode
}

export interface EphemeralLocalDistanceRecord {
  readonly id: string
  readonly pointALps: Vec3
  readonly pointBLps: Vec3
  readonly distanceMm: number
}

export type ComparisonLineStyle = "solid" | "dashed" | "dotted"

export interface ComparisonOverlayEntry {
  readonly id: string
  readonly label: string
  readonly segmentationRef: ArtifactRef
  readonly segmentIds: readonly string[]
  readonly colorRgb: readonly [number, number, number]
  readonly lineStyle: ComparisonLineStyle
  readonly opacity?: number
}

export interface ComparisonOverlaySpec {
  readonly entries: readonly ComparisonOverlayEntry[]
  readonly peekHidden?: boolean
}

export type MprOverlayRenderMode = "both" | "contour" | "fill"

export interface MedicalMprViewportProps {
  readonly store: StudioVolumeStore
  readonly plane: MprPlane
  readonly isPrimary?: boolean
  readonly isActivePane?: boolean
  readonly activeTool: StudioToolId
  readonly crosshairVoxel: readonly [number, number, number]
  readonly zoom: number
  readonly pan: readonly [number, number]
  readonly windowWidth: number
  readonly windowLevel: number
  readonly modality?: string | null
  readonly intensityUnit?: string | null
  readonly brushRadiusMm: number
  readonly segmentationRef: ArtifactRef | null
  readonly selectedSegmentId: string | null
  readonly segmentLayers: readonly ViewportSegmentLayer[]
  readonly showOverlay: boolean
  readonly overlayRenderMode?: MprOverlayRenderMode
  readonly canEdit: boolean
  readonly unconfirmedPreviews: readonly StudioUnconfirmedPreview[]
  readonly pendingContour: StudioContourPreview | null
  readonly activeContourPoints: readonly Vec2[]
  readonly stagedCommentAnchor?: StagedSpatialAnchor | null
  readonly activeCommentRoiPoints?: readonly Vec2[]
  readonly relocatedCommentAnchor?: ActiveRelocatedAnchorState | null
  readonly reviewDiffOverlay?: ReviewDiffOverlaySpec | null
  readonly comparisonOverlay?: ComparisonOverlaySpec | null
  readonly geometryPreviewOverlay?: GeometryPreviewOverlaySpec | null
  readonly resectionPlanePreview?: GeometrySplitPlanePreviewSpec | null
  readonly activeDistanceStart?: PickedPlanePointLPS | null
  readonly committedDistances?: readonly StudioGeometryFormalDistanceRecord[]
  readonly ephemeralLocalDistances?: readonly EphemeralLocalDistanceRecord[]
  readonly storeRevision: number
  readonly viewportRevision: number
  readonly presenceEdgeHighlight?: "none" | "navigate"
  readonly testIdOverride?: string
  readonly canvasTestIdOverride?: string
  readonly paneTitleBadge?: string
  readonly disableEditing?: boolean
  readonly onActivatePlane?: (plane: MprPlane) => void
  readonly onCrosshairChange: (nextVoxel: [number, number, number]) => void
  readonly onSliceStep: (plane: MprPlane, delta: number) => void
  readonly onZoomChange: (nextZoom: number) => void
  readonly onPanChange: (nextPan: [number, number]) => void
  readonly onWindowLevelChange: (width: number, level: number) => void
  readonly onManualInteractionStart?: (reason: ManualTakeoverReason) => void
  readonly onActiveStrokeChange?: (active: boolean) => void
  readonly onCommitStroke?: (payload: StrokeCommitPayload) => void
  readonly onAddContourPoint?: (plane: MprPlane, pointPixel: Vec2) => void
  readonly onCommitContour?: (payload: ContourCommitPayload) => void
  readonly onPlaceCommentPoint?: (payload: StagedPointSpatialAnchor) => void
  readonly onAddCommentRoiPoint?: (
    plane: MprPlane,
    sliceIndex: number,
    pointPixel: Vec2,
  ) => void
  readonly onFinalizeCommentRoi?: (plane: MprPlane, sliceIndex: number) => void
  readonly onPickDistancePoint?: (payload: PickedPlanePointLPS) => void
  readonly onRegisterRenderLayerCapture?: (
    plane: MprPlane,
    capture:
      | (() => {
          readonly imagePngBase64?: string
          readonly widthPx: number
          readonly heightPx: number
          readonly renderLayerOnly: true
        } | null)
      | null,
  ) => void
  readonly onFrameRendered?: (info: {
    readonly plane: MprPlane
    readonly sliceIndex: number
    readonly widthPx: number
    readonly heightPx: number
  }) => void
}

interface ActiveStrokeState {
  readonly pointerId: number
  readonly operation: StrokeOperation
  readonly sliceIndex: number
  readonly observation: StrokeObservationMapping
  readonly radiusMm: number
  readonly pointsPixel: Vec2[]
  readonly pointsLPS: Vec3[]
  readonly mask: Uint8Array
}

interface DragState {
  readonly pointerId: number
  readonly mode: "crosshair" | "pan" | "zoom" | "window-level"
  readonly startClientX: number
  readonly startClientY: number
  readonly startPan: readonly [number, number]
  readonly startZoom: number
  readonly startWW: number
  readonly startWL: number
}

function contourActionForTool(tool: StudioToolId): ContourAction {
  if (tool === "scissors-cut") return "scissors-cut-inside"
  if (tool === "scissors-keep") return "scissors-keep-inside"
  return "fill"
}

export function MedicalMprViewport({
  store,
  plane,
  isPrimary = false,
  isActivePane = false,
  activeTool,
  crosshairVoxel,
  zoom,
  pan,
  windowWidth,
  windowLevel,
  modality = "CT",
  intensityUnit,
  brushRadiusMm,
  segmentationRef,
  selectedSegmentId,
  segmentLayers,
  showOverlay,
  overlayRenderMode = "both",
  canEdit,
  unconfirmedPreviews,
  pendingContour,
  activeContourPoints,
  stagedCommentAnchor = null,
  activeCommentRoiPoints = [],
  relocatedCommentAnchor = null,
  reviewDiffOverlay = null,
  comparisonOverlay = null,
  geometryPreviewOverlay = null,
  resectionPlanePreview = null,
  activeDistanceStart = null,
  committedDistances = [],
  ephemeralLocalDistances = [],
  storeRevision,
  viewportRevision,
  presenceEdgeHighlight = "none",
  testIdOverride,
  canvasTestIdOverride,
  paneTitleBadge,
  disableEditing = false,
  onActivatePlane,
  onCrosshairChange,
  onSliceStep,
  onZoomChange,
  onPanChange,
  onWindowLevelChange,
  onManualInteractionStart,
  onActiveStrokeChange,
  onCommitStroke,
  onAddContourPoint,
  onCommitContour,
  onPlaceCommentPoint,
  onAddCommentRoiPoint,
  onFinalizeCommentRoi,
  onPickDistancePoint,
  onRegisterRenderLayerCapture,
  onFrameRendered,
}: MedicalMprViewportProps) {
  const onFrameRenderedRef = React.useRef(onFrameRendered)
  onFrameRenderedRef.current = onFrameRendered
  const stageRef = React.useRef<HTMLDivElement | null>(null)
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const offscreenRef = React.useRef<HTMLCanvasElement | null>(null)
  const diffOffscreenRef = React.useRef<HTMLCanvasElement | null>(null)

  const [stageSize, setStageSize] = React.useState<{ width: number; height: number }>({
    width: isPrimary ? 640 : 420,
    height: isPrimary ? 520 : 320,
  })
  const [hoverPixel, setHoverPixel] = React.useState<Vec2 | null>(null)
  const [activeStrokeTick, setActiveStrokeTick] = React.useState(0)

  const activeStrokeRef = React.useRef<ActiveStrokeState | null>(null)
  const dragRef = React.useRef<DragState | null>(null)
  const onActiveStrokeChangeRef = React.useRef(onActiveStrokeChange)
  onActiveStrokeChangeRef.current = onActiveStrokeChange

  const safeSetPointerCapture = (
    el: HTMLCanvasElement | null,
    pointerId: number,
  ) => {
    if (!el || typeof el.setPointerCapture !== "function") return
    try {
      el.setPointerCapture(pointerId)
    } catch {
      // Synthetic pointer events or detached elements reject setPointerCapture.
    }
  }

  const safeReleasePointerCapture = (
    el: HTMLCanvasElement | null,
    pointerId: number,
  ) => {
    if (!el || typeof el.releasePointerCapture !== "function") return
    try {
      if (
        typeof el.hasPointerCapture !== "function" ||
        el.hasPointerCapture(pointerId)
      ) {
        el.releasePointerCapture(pointerId)
      }
    } catch {
    }
  }

  const clearInterruptedPointerState = React.useCallback(() => {
    if (activeStrokeRef.current) {
      activeStrokeRef.current = null
      onActiveStrokeChangeRef.current?.(false)
      setActiveStrokeTick((t) => t + 1)
    }
    if (dragRef.current) {
      dragRef.current = null
    }
  }, [])

  React.useEffect(() => {
    if (
      activeStrokeRef.current &&
      ((activeTool !== "brush" && activeTool !== "erase") ||
        !canEdit ||
        disableEditing ||
        !selectedSegmentId)
    ) {
      clearInterruptedPointerState()
    }
  }, [activeTool, canEdit, disableEditing, selectedSegmentId, clearInterruptedPointerState])

  React.useEffect(() => {
    if (typeof window === "undefined") return
    const handleWindowPointerEnd = (ev: PointerEvent) => {
      const stroke = activeStrokeRef.current
      if (stroke && stroke.pointerId === ev.pointerId) {
        clearInterruptedPointerState()
        return
      }
      const drag = dragRef.current
      if (drag && drag.pointerId === ev.pointerId) {
        dragRef.current = null
      }
    }
    const handleWindowBlur = () => {
      clearInterruptedPointerState()
    }
    window.addEventListener("pointerup", handleWindowPointerEnd)
    window.addEventListener("pointercancel", handleWindowPointerEnd)
    window.addEventListener("blur", handleWindowBlur)
    return () => {
      window.removeEventListener("pointerup", handleWindowPointerEnd)
      window.removeEventListener("pointercancel", handleWindowPointerEnd)
      window.removeEventListener("blur", handleWindowBlur)
    }
  }, [clearInterruptedPointerState])

  React.useEffect(() => {
    return () => {
      if (activeStrokeRef.current) {
        activeStrokeRef.current = null
        onActiveStrokeChangeRef.current?.(false)
      }
    }
  }, [])

  const planeDesc = React.useMemo(
    () => describePlaneGeometry(store.grid, plane),
    [store.grid, plane],
  )

  // Register pure render-layer capture (CT + authorized masks only — excludes activity bar, virtual cursor, hover tooltips!)
  React.useEffect(() => {
    if (!onRegisterRenderLayerCapture) return
    onRegisterRenderLayerCapture(plane, () => {
      const off = offscreenRef.current
      if (!off || off.width < 1 || off.height < 1) {
        return {
          widthPx: planeDesc.width,
          heightPx: planeDesc.height,
          renderLayerOnly: true,
        }
      }
      let imagePngBase64: string | undefined
      try {
        const dataUrl = off.toDataURL("image/png")
        if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/png;base64,")) {
          imagePngBase64 = dataUrl.slice("data:image/png;base64,".length)
        }
      } catch {
        // happy-dom or canvas without PNG encoder falls back cleanly without imagePngBase64
      }
      return {
        ...(imagePngBase64 ? { imagePngBase64 } : {}),
        widthPx: off.width,
        heightPx: off.height,
        renderLayerOnly: true,
      }
    })
    return () => {
      onRegisterRenderLayerCapture(plane, null)
    }
  }, [onRegisterRenderLayerCapture, plane, planeDesc.width, planeDesc.height])

  const sliceIndex = getSliceIndexForPlane(crosshairVoxel, plane)

  // Observe stage container dimensions for crisp high-DPI rendering & accurate physical scale bar
  React.useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const updateSize = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width >= 40 && rect.height >= 40) {
        setStageSize({
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        })
      }
    }
    updateSize()
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => updateSize())
      ro.observe(el)
      return () => ro.disconnect()
    }
    return undefined
  }, [])

  // Ensure axial slice & visible masks are loaded when viewing/stepping
  React.useEffect(() => {
    if (plane === "axial") {
      void store.ensureAxialSlice(sliceIndex)
      if (reviewDiffOverlay) {
        for (const segId of reviewDiffOverlay.segmentIds) {
          void store.ensureAxialMaskSlice(reviewDiffOverlay.baselineRef, segId, sliceIndex)
          void store.ensureAxialMaskSlice(reviewDiffOverlay.candidateRef, segId, sliceIndex)
        }
      } else if (showOverlay && segmentationRef) {
        for (const layer of segmentLayers) {
          if (layer.visible) {
            void store.ensureAxialMaskSlice(segmentationRef, layer.segmentId, sliceIndex)
          }
        }
      }
      if (comparisonOverlay && !comparisonOverlay.peekHidden) {
        for (const entry of comparisonOverlay.entries.slice(0, 2)) {
          for (const segId of entry.segmentIds) {
            void store.ensureAxialMaskSlice(entry.segmentationRef, segId, sliceIndex)
          }
        }
      }
    }
  }, [store, plane, sliceIndex, showOverlay, segmentationRef, segmentLayers, reviewDiffOverlay, comparisonOverlay])

  const drawRect = React.useMemo(
    () => computeViewportDrawRect(stageSize.width, stageSize.height, planeDesc, zoom, pan, 28),
    [stageSize.width, stageSize.height, planeDesc, zoom, pan],
  )

  const scaleBar = React.useMemo(
    () => computePhysicalScaleBar(drawRect.pxPerMmU),
    [drawRect.pxPerMmU],
  )

  const crosshairPx = React.useMemo(
    () => voxelToPlanePixel(store.grid, plane, crosshairVoxel),
    [store.grid, plane, crosshairVoxel],
  )

  const crosshairLPS = React.useMemo(
    () => planePixelToWorldLPS(store.grid, plane, sliceIndex, crosshairPx[0], crosshairPx[1]),
    [store.grid, plane, sliceIndex, crosshairPx],
  )

  // Render CT slice + masks + unconfirmed previews + live stroke/contour + crosshairs + brush ring
  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    const cw = Math.max(40, stageSize.width)
    const ch = Math.max(40, stageSize.height)
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw
      canvas.height = ch
    }

    ctx.fillStyle = "#0f1115"
    ctx.fillRect(0, 0, cw, ch)

    const hu = store.extractPlaneHu(plane, sliceIndex)
    if (hu) {
      let off = offscreenRef.current
      if (!off) {
        off = document.createElement("canvas")
        offscreenRef.current = off
      }
      if (off.width !== planeDesc.width || off.height !== planeDesc.height) {
        off.width = planeDesc.width
        off.height = planeDesc.height
      }
      const offCtx = off.getContext("2d")
      if (offCtx) {
        const img = offCtx.createImageData(planeDesc.width, planeDesc.height)
        const rgba = img.data
        const low = windowLevel - windowWidth / 2
        const invW = 255 / Math.max(1e-6, windowWidth)

        for (let i = 0; i < hu.length; i += 1) {
          const raw = (hu[i] - low) * invW
          const v = raw <= 0 ? 0 : raw >= 255 ? 255 : raw | 0
          const p = i * 4
          rgba[p] = v
          rgba[p + 1] = v
          rgba[p + 2] = v
          rgba[p + 3] = 255
        }

        // Keep offscreenRef strictly pure CT + authoritative segmentLayers (NEVER mutated by reviewDiffOverlay -> bit-exact viewer.snapshot parity!)
        if (showOverlay && segmentationRef) {
          const pw = planeDesc.width
          const ph = planeDesc.height
          for (const layer of segmentLayers) {
            if (!layer.visible || layer.opacity <= 0) continue
            const mask = store.extractPlaneMask(
              segmentationRef,
              layer.segmentId,
              plane,
              sliceIndex,
            )
            if (!mask) continue
            const [r, g, b] = parseHexColorRgb(layer.color) ?? layer.colorRgb
            const isSelected = layer.segmentId === selectedSegmentId
            const fillAlpha =
              overlayRenderMode === "contour"
                ? 0
                : overlayRenderMode === "both"
                  ? Math.max(0.05, Math.min(0.45, layer.opacity * 0.55))
                  : Math.max(0.05, Math.min(0.95, layer.opacity))
            const edgeAlpha = isSelected ? 0.96 : Math.max(0.75, Math.min(0.95, layer.opacity + 0.35))
            const invFill = 1 - fillAlpha
            const invEdge = 1 - edgeAlpha
            const len = Math.min(mask.length, hu.length)
            for (let i = 0; i < len; i += 1) {
              if (!mask[i]) continue
              const p = i * 4
              if (overlayRenderMode === "fill") {
                rgba[p] = Math.round(rgba[p] * invFill + r * fillAlpha)
                rgba[p + 1] = Math.round(rgba[p + 1] * invFill + g * fillAlpha)
                rgba[p + 2] = Math.round(rgba[p + 2] * invFill + b * fillAlpha)
                continue
              }
              const u = i % pw
              const v = (i - u) / pw
              const isEdge =
                u === 0 ||
                u === pw - 1 ||
                v === 0 ||
                v === ph - 1 ||
                !mask[i - 1] ||
                !mask[i + 1] ||
                !mask[i - pw] ||
                !mask[i + pw]
              if (isEdge) {
                rgba[p] = Math.round(rgba[p] * invEdge + r * edgeAlpha)
                rgba[p + 1] = Math.round(rgba[p + 1] * invEdge + g * edgeAlpha)
                rgba[p + 2] = Math.round(rgba[p + 2] * invEdge + b * edgeAlpha)
              } else if (fillAlpha > 0) {
                rgba[p] = Math.round(rgba[p] * invFill + r * fillAlpha)
                rgba[p + 1] = Math.round(rgba[p + 1] * invFill + g * fillAlpha)
                rgba[p + 2] = Math.round(rgba[p + 2] * invFill + b * fillAlpha)
              }
            }
          }
        }

        // Blend queued/unconfirmed stroke previews (distinct preview tint until Core receipt!)
        const blendPreviewMask = (
          mask: Uint8Array,
          operation: StrokeOperation,
          isActiveDrag: boolean,
        ) => {
          const [r, g, b] =
            operation === "paint"
              ? isActiveDrag
                ? [56, 224, 196]
                : [245, 166, 35]
              : [239, 68, 68]
          const alpha = isActiveDrag ? 0.58 : 0.48
          const invAlpha = 1 - alpha
          const len = Math.min(mask.length, hu.length)
          for (let i = 0; i < len; i += 1) {
            if (mask[i]) {
              const p = i * 4
              rgba[p] = Math.round(rgba[p] * invAlpha + r * alpha)
              rgba[p + 1] = Math.round(rgba[p + 1] * invAlpha + g * alpha)
              rgba[p + 2] = Math.round(rgba[p + 2] * invAlpha + b * alpha)
            }
          }
        }

        for (const item of unconfirmedPreviews) {
          if (item.plane === plane && item.sliceIndex === sliceIndex) {
            blendPreviewMask(item.mask, item.operation, false)
          }
        }

        const activeStroke = activeStrokeRef.current
        if (activeStroke && activeStroke.sliceIndex === sliceIndex) {
          blendPreviewMask(activeStroke.mask, activeStroke.operation, true)
        }

        offCtx.putImageData(img, 0, 0)

        // Display-only review diff overlay canvas (Cyan=Added, Orange=Removed, Yellow=Retained) composited onto canvasRef without touching offscreenRef
        let displaySource: HTMLCanvasElement = off
        let diffClassMap: Uint8Array | null = null
        if (reviewDiffOverlay && showOverlay) {
          let diffOff = diffOffscreenRef.current
          if (!diffOff) {
            diffOff = document.createElement("canvas")
            diffOffscreenRef.current = diffOff
          }
          if (diffOff.width !== planeDesc.width || diffOff.height !== planeDesc.height) {
            diffOff.width = planeDesc.width
            diffOff.height = planeDesc.height
          }
          const diffCtx = diffOff.getContext("2d")
          if (diffCtx) {
            const diffImg = diffCtx.createImageData(planeDesc.width, planeDesc.height)
            const drgba = diffImg.data
            for (let i = 0; i < hu.length; i += 1) {
              const raw = (hu[i] - low) * invW
              const v = raw <= 0 ? 0 : raw >= 255 ? 255 : raw | 0
              const p = i * 4
              drgba[p] = v
              drgba[p + 1] = v
              drgba[p + 2] = v
              drgba[p + 3] = 255
            }
            if (reviewDiffOverlay.mode === "diff") {
              diffClassMap = new Uint8Array(planeDesc.width * planeDesc.height)
            }
            const blendDiff = (
              baseMask: Uint8Array | null,
              candMask: Uint8Array | null,
            ) => {
              const len = hu.length
              for (let i = 0; i < len; i += 1) {
                const b = baseMask ? baseMask[i] !== 0 : false
                const c = candMask ? candMask[i] !== 0 : false
                if (reviewDiffOverlay.mode === "baseline") {
                  if (!b) continue
                  const p = i * 4
                  drgba[p] = Math.round(drgba[p] * 0.45 + 234 * 0.55)
                  drgba[p + 1] = Math.round(drgba[p + 1] * 0.45 + 179 * 0.55)
                  drgba[p + 2] = Math.round(drgba[p + 2] * 0.45 + 8 * 0.55)
                } else if (reviewDiffOverlay.mode === "candidate") {
                  if (!c) continue
                  const p = i * 4
                  drgba[p] = Math.round(drgba[p] * 0.45 + 6 * 0.55)
                  drgba[p + 1] = Math.round(drgba[p + 1] * 0.45 + 182 * 0.55)
                  drgba[p + 2] = Math.round(drgba[p + 2] * 0.45 + 212 * 0.55)
                } else {
                  if (!b && !c) continue
                  const p = i * 4
                  const cls = c && !b ? 1 : b && !c ? 2 : 3
                  if (diffClassMap && (diffClassMap[i] === 0 || cls < diffClassMap[i])) {
                    diffClassMap[i] = cls
                  }
                  const [r, g, bl, alpha] =
                    cls === 1
                      ? [6, 182, 212, 0.62]
                      : cls === 2
                        ? [249, 115, 22, 0.62]
                        : [234, 179, 8, 0.28]
                  const invAlpha = 1 - alpha
                  drgba[p] = Math.round(drgba[p] * invAlpha + r * alpha)
                  drgba[p + 1] = Math.round(drgba[p + 1] * invAlpha + g * alpha)
                  drgba[p + 2] = Math.round(drgba[p + 2] * invAlpha + bl * alpha)
                }
              }
            }
            for (const segId of reviewDiffOverlay.segmentIds) {
              const baseMask = store.extractPlaneMask(
                reviewDiffOverlay.baselineRef,
                segId,
                plane,
                sliceIndex,
              )
              const candMask = store.extractPlaneMask(
                reviewDiffOverlay.candidateRef,
                segId,
                plane,
                sliceIndex,
              )
              if (baseMask || candMask) {
                blendDiff(baseMask, candMask)
              }
            }
            diffCtx.putImageData(diffImg, 0, 0)
            displaySource = diffOff
          }
        }

        ctx.imageSmoothingEnabled = zoom < 2.5
        ctx.drawImage(
          displaySource,
          drawRect.drawX,
          drawRect.drawY,
          drawRect.drawW,
          drawRect.drawH,
        )

        // Emit frameShown callback STRICTLY AFTER real medical pixels are drawn on canvas!
        onFrameRenderedRef.current?.({
          plane,
          sliceIndex,
          widthPx: planeDesc.width,
          heightPx: planeDesc.height,
        })

        // Display-only accessible contour line styles on canvasRef (Cyan solid=Added, Orange dashed=Removed, Yellow dotted=Retained)
        if (diffClassMap) {
          const w = planeDesc.width
          const h = planeDesc.height
          const cellW = drawRect.drawW / Math.max(1, w)
          const cellH = drawRect.drawH / Math.max(1, h)
          const drawClassContours = (
            targetCls: number,
            strokeStyle: string,
            lineDash: number[],
            lineWidth: number,
          ) => {
            ctx.save()
            ctx.strokeStyle = strokeStyle
            ctx.lineWidth = lineWidth
            ctx.setLineDash(lineDash)
            ctx.beginPath()
            let hasEdge = false
            for (let v = 0; v < h; v += 1) {
              const rowOff = v * w
              const y0 = drawRect.drawY + v * cellH
              const y1 = y0 + cellH
              for (let u = 0; u < w; u += 1) {
                if (diffClassMap![rowOff + u] !== targetCls) continue
                const x0 = drawRect.drawX + u * cellW
                const x1 = x0 + cellW
                if (v === 0 || diffClassMap![(v - 1) * w + u] !== targetCls) {
                  ctx.moveTo(x0, y0)
                  ctx.lineTo(x1, y0)
                  hasEdge = true
                }
                if (v === h - 1 || diffClassMap![(v + 1) * w + u] !== targetCls) {
                  ctx.moveTo(x0, y1)
                  ctx.lineTo(x1, y1)
                  hasEdge = true
                }
                if (u === 0 || diffClassMap![rowOff + u - 1] !== targetCls) {
                  ctx.moveTo(x0, y0)
                  ctx.lineTo(x0, y1)
                  hasEdge = true
                }
                if (u === w - 1 || diffClassMap![rowOff + u + 1] !== targetCls) {
                  ctx.moveTo(x1, y0)
                  ctx.lineTo(x1, y1)
                  hasEdge = true
                }
              }
            }
            if (hasEdge) {
              ctx.stroke()
            }
            ctx.restore()
          }
          drawClassContours(3, "#facc15", [2, 2], 1.25)
          drawClassContours(2, "#fb923c", [6, 3], 2)
          drawClassContours(1, "#22d3ee", [], 2)
        }

        // Display-only Multi-Model Comparison Overlays (up to 2 pinned segmentations, distinct solid/dashed/dotted contours, Space quick-peek toggle; NEVER mutates offscreenRef!)
        if (
          comparisonOverlay &&
          !comparisonOverlay.peekHidden &&
          comparisonOverlay.entries.length > 0 &&
          showOverlay
        ) {
          const w = planeDesc.width
          const h = planeDesc.height
          const cellW = drawRect.drawW / Math.max(1, w)
          const cellH = drawRect.drawH / Math.max(1, h)
          for (const entry of comparisonOverlay.entries.slice(0, 2)) {
            const unionMask = new Uint8Array(w * h)
            let anyFg = false
            for (const segId of entry.segmentIds) {
              const m = store.extractPlaneMask(
                entry.segmentationRef,
                segId,
                plane,
                sliceIndex,
              )
              if (!m) continue
              const len = Math.min(m.length, unionMask.length)
              for (let i = 0; i < len; i += 1) {
                if (m[i]) {
                  unionMask[i] = 1
                  anyFg = true
                }
              }
            }
            if (!anyFg) continue
            const [r, g, b] = entry.colorRgb
            const dash =
              entry.lineStyle === "dashed"
                ? [6, 4]
                : entry.lineStyle === "dotted"
                  ? [2, 3]
                  : []
            ctx.save()
            ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${entry.opacity ?? 0.92})`
            ctx.lineWidth = entry.lineStyle === "solid" ? 2 : 1.75
            ctx.setLineDash(dash)
            ctx.beginPath()
            for (let v = 0; v < h; v += 1) {
              const rowOff = v * w
              const y0 = drawRect.drawY + v * cellH
              const y1 = y0 + cellH
              for (let u = 0; u < w; u += 1) {
                if (!unionMask[rowOff + u]) continue
                const x0 = drawRect.drawX + u * cellW
                const x1 = x0 + cellW
                if (v === 0 || !unionMask[(v - 1) * w + u]) {
                  ctx.moveTo(x0, y0)
                  ctx.lineTo(x1, y0)
                }
                if (v === h - 1 || !unionMask[(v + 1) * w + u]) {
                  ctx.moveTo(x0, y1)
                  ctx.lineTo(x1, y1)
                }
                if (u === 0 || !unionMask[rowOff + u - 1]) {
                  ctx.moveTo(x0, y0)
                  ctx.lineTo(x0, y1)
                }
                if (u === w - 1 || !unionMask[rowOff + u + 1]) {
                  ctx.moveTo(x1, y0)
                  ctx.lineTo(x1, y1)
                }
              }
            }
            ctx.stroke()
            ctx.restore()
          }
        }
      }
    }

    // Draw linked orthogonal crosshairs
    const [cx, cy] = mapImagePixelToLocalPoint(
      crosshairPx[0],
      crosshairPx[1],
      drawRect,
      planeDesc,
    )
    const hColor = plane === "axial" ? PLANE_ACCENT_HEX.coronal : PLANE_ACCENT_HEX.axial
    const vColor = plane === "sagittal" ? PLANE_ACCENT_HEX.coronal : PLANE_ACCENT_HEX.sagittal

    ctx.save()
    ctx.lineWidth = 1
    ctx.setLineDash([4, 3])
    ctx.globalAlpha = 0.72

    // Horizontal crosshair line
    ctx.strokeStyle = hColor
    ctx.beginPath()
    ctx.moveTo(drawRect.drawX, cy)
    ctx.lineTo(drawRect.drawX + drawRect.drawW, cy)
    ctx.stroke()

    // Vertical crosshair line
    ctx.strokeStyle = vColor
    ctx.beginPath()
    ctx.moveTo(cx, drawRect.drawY)
    ctx.lineTo(cx, drawRect.drawY + drawRect.drawH)
    ctx.stroke()

    // Small center reticle
    ctx.setLineDash([])
    ctx.globalAlpha = 0.9
    ctx.strokeStyle = PLANE_ACCENT_HEX[plane]
    ctx.beginPath()
    ctx.arc(cx, cy, 4, 0, Math.PI * 2)
    ctx.stroke()
    ctx.restore()

    // Draw pending unconfirmed contour preview (e.g. during retry/conflict)
    if (
      pendingContour &&
      pendingContour.plane === plane &&
      pendingContour.sliceIndex === sliceIndex &&
      pendingContour.polygonPixel.length >= 3
    ) {
      ctx.save()
      ctx.beginPath()
      pendingContour.polygonPixel.forEach((pt, idx) => {
        const [px, py] = mapImagePixelToLocalPoint(pt[0], pt[1], drawRect, planeDesc)
        if (idx === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      })
      ctx.closePath()
      ctx.fillStyle = "rgba(245, 166, 35, 0.22)"
      ctx.strokeStyle = "#f5a623"
      ctx.lineWidth = 2
      ctx.setLineDash([5, 3])
      ctx.fill()
      ctx.stroke()
      ctx.restore()
    }

    // Draw active in-progress vector contour / scissors polygon
    if (isContourTool(activeTool) && activeContourPoints.length > 0) {
      ctx.save()
      const strokeHex =
        activeTool === "scissors-cut"
          ? "#f87171"
          : activeTool === "scissors-keep"
            ? "#34d399"
            : "#38bdf8"
      ctx.strokeStyle = strokeHex
      ctx.fillStyle =
        activeTool === "scissors-cut"
          ? "rgba(248, 113, 113, 0.18)"
          : activeTool === "scissors-keep"
            ? "rgba(52, 211, 153, 0.18)"
            : "rgba(56, 189, 248, 0.18)"
      ctx.lineWidth = 1.75
      ctx.beginPath()
      activeContourPoints.forEach((pt, idx) => {
        const [px, py] = mapImagePixelToLocalPoint(pt[0], pt[1], drawRect, planeDesc)
        if (idx === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      })
      if (hoverPixel) {
        const [hx, hy] = mapImagePixelToLocalPoint(
          hoverPixel[0],
          hoverPixel[1],
          drawRect,
          planeDesc,
        )
        ctx.lineTo(hx, hy)
      }
      if (activeContourPoints.length >= 3) {
        ctx.closePath()
        ctx.fill()
      }
      ctx.stroke()

      // Draw vertex handles
      for (let i = 0; i < activeContourPoints.length; i += 1) {
        const [px, py] = mapImagePixelToLocalPoint(
          activeContourPoints[i][0],
          activeContourPoints[i][1],
          drawRect,
          planeDesc,
        )
        ctx.fillStyle = i === 0 ? "#ffffff" : strokeHex
        ctx.beginPath()
        ctx.arc(px, py, i === 0 ? 4.5 : 3, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.restore()
    }

    // Draw in-progress spatial comment ROI polygon vertices (canvasRef only, never offscreenRef)
    if (activeTool === "comment-roi" && activeCommentRoiPoints.length > 0) {
      ctx.save()
      ctx.strokeStyle = "#f59e0b"
      ctx.fillStyle = "rgba(245, 158, 11, 0.16)"
      ctx.lineWidth = 2
      ctx.setLineDash([5, 3])
      ctx.beginPath()
      activeCommentRoiPoints.forEach((pt, idx) => {
        const [px, py] = mapImagePixelToLocalPoint(pt[0], pt[1], drawRect, planeDesc)
        if (idx === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      })
      if (hoverPixel) {
        const [hx, hy] = mapImagePixelToLocalPoint(
          hoverPixel[0],
          hoverPixel[1],
          drawRect,
          planeDesc,
        )
        ctx.lineTo(hx, hy)
      }
      if (activeCommentRoiPoints.length >= 3) {
        ctx.closePath()
        ctx.fill()
      }
      ctx.stroke()
      ctx.setLineDash([])
      for (let i = 0; i < activeCommentRoiPoints.length; i += 1) {
        const [px, py] = mapImagePixelToLocalPoint(
          activeCommentRoiPoints[i][0],
          activeCommentRoiPoints[i][1],
          drawRect,
          planeDesc,
        )
        ctx.fillStyle = i === 0 ? "#ffffff" : "#f59e0b"
        ctx.beginPath()
        ctx.arc(px, py, i === 0 ? 4.5 : 3, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.restore()
    }

    // Draw staged spatial comment anchor (point corner-brackets or sliceROI polygon)
    if (
      stagedCommentAnchor &&
      stagedCommentAnchor.plane === plane &&
      stagedCommentAnchor.sliceIndex === sliceIndex
    ) {
      ctx.save()
      ctx.strokeStyle = "#d97757"
      ctx.lineWidth = 2
      if (stagedCommentAnchor.kind === "point") {
        const [px, py] = mapImagePixelToLocalPoint(
          stagedCommentAnchor.pointPixel[0],
          stagedCommentAnchor.pointPixel[1],
          drawRect,
          planeDesc,
        )
        const s = 10
        const k = 4
        ctx.beginPath()
        // 4-corner reticle frame (plan.md §11.4)
        ctx.moveTo(px - s, py - s + k)
        ctx.lineTo(px - s, py - s)
        ctx.lineTo(px - s + k, py - s)
        ctx.moveTo(px + s - k, py - s)
        ctx.lineTo(px + s, py - s)
        ctx.lineTo(px + s, py - s + k)
        ctx.moveTo(px + s, py + s - k)
        ctx.lineTo(px + s, py + s)
        ctx.lineTo(px + s - k, py + s)
        ctx.moveTo(px - s + k, py + s)
        ctx.lineTo(px - s, py + s)
        ctx.lineTo(px - s, py + s - k)
        ctx.stroke()
      } else if (stagedCommentAnchor.polygonPixel.length >= 3) {
        ctx.fillStyle = "rgba(217, 119, 87, 0.2)"
        ctx.beginPath()
        stagedCommentAnchor.polygonPixel.forEach((pt, idx) => {
          const [px, py] = mapImagePixelToLocalPoint(pt[0], pt[1], drawRect, planeDesc)
          if (idx === 0) ctx.moveTo(px, py)
          else ctx.lineTo(px, py)
        })
        ctx.closePath()
        ctx.fill()
        ctx.stroke()
      }
      ctx.restore()
    }

    // Draw relocated persisted comment anchor on matching slice
    if (
      relocatedCommentAnchor &&
      relocatedCommentAnchor.targetPlane === plane &&
      relocatedCommentAnchor.targetSlice === sliceIndex
    ) {
      ctx.save()
      ctx.strokeStyle = "#38bdf8"
      ctx.lineWidth = 2
      if (relocatedCommentAnchor.anchor.kind === "point") {
        const pxCoord = voxelToPlanePixel(
          store.grid,
          plane,
          relocatedCommentAnchor.anchor.voxelIjk,
        )
        const [px, py] = mapImagePixelToLocalPoint(
          pxCoord[0],
          pxCoord[1],
          drawRect,
          planeDesc,
        )
        const s = 12
        const k = 5
        ctx.beginPath()
        ctx.moveTo(px - s, py - s + k)
        ctx.lineTo(px - s, py - s)
        ctx.lineTo(px - s + k, py - s)
        ctx.moveTo(px + s - k, py - s)
        ctx.lineTo(px + s, py - s)
        ctx.lineTo(px + s, py - s + k)
        ctx.moveTo(px + s, py + s - k)
        ctx.lineTo(px + s, py + s)
        ctx.lineTo(px + s - k, py + s)
        ctx.moveTo(px - s + k, py + s)
        ctx.lineTo(px - s, py + s)
        ctx.lineTo(px - s, py + s - k)
        ctx.stroke()
      } else if (relocatedCommentAnchor.anchor.polygonLPS.length >= 3) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.16)"
        ctx.beginPath()
        relocatedCommentAnchor.anchor.polygonLPS.forEach((ptLps, idx) => {
          const vox = worldLPSToVoxel(store.grid, ptLps)
          const pxCoord = voxelToPlanePixel(store.grid, plane, vox)
          const [px, py] = mapImagePixelToLocalPoint(
            pxCoord[0],
            pxCoord[1],
            drawRect,
            planeDesc,
          )
          if (idx === 0) ctx.moveTo(px, py)
          else ctx.lineTo(px, py)
        })
        ctx.closePath()
        ctx.fill()
        ctx.stroke()
      }
      ctx.restore()
    }

    const drawProjectedDistanceSegment = (params: {
      readonly pointALps: Vec3
      readonly pointBLps: Vec3
      readonly color: string
      readonly dashed: boolean
      readonly labelText: string
      readonly endpointRadius?: number
    }) => {
      const proj = projectDistanceSegmentToPlane(
        store.grid,
        plane,
        sliceIndex,
        params.pointALps,
        params.pointBLps,
      )
      const [ax, ay] = mapImagePixelToLocalPoint(
        proj.pixelA[0],
        proj.pixelA[1],
        drawRect,
        planeDesc,
      )
      const [bx, by] = mapImagePixelToLocalPoint(
        proj.pixelB[0],
        proj.pixelB[1],
        drawRect,
        planeDesc,
      )
      const r = params.endpointRadius ?? 3.5
      ctx.save()
      ctx.strokeStyle = params.color
      ctx.fillStyle = params.color
      ctx.lineWidth = 2
      ctx.setLineDash(params.dashed ? [6, 4] : [])
      ctx.beginPath()
      ctx.moveTo(ax, ay)
      ctx.lineTo(bx, by)
      ctx.stroke()
      ctx.setLineDash([])
      for (const [px, py, onSlice] of [
        [ax, ay, proj.endpointAOnCurrentSlice],
        [bx, by, proj.endpointBOnCurrentSlice],
      ] as const) {
        ctx.beginPath()
        ctx.arc(px, py, r, 0, Math.PI * 2)
        if (onSlice) ctx.fill()
        else ctx.stroke()
      }
      ctx.font = "11px ui-monospace, monospace"
      ctx.fillText(params.labelText, (ax + bx) / 2 + 6, (ay + by) / 2 - 6)
      ctx.restore()
    }

    const effectiveGeometryPreview: GeometryPreviewOverlaySpec | null =
      resectionPlanePreview
        ? {
            kind: "split-plane",
            badgeKind: resectionPlanePreview.isFormal ? "formal" : "preview",
            label: "Resection plane preview",
            splitPlane: resectionPlanePreview,
          }
        : geometryPreviewOverlay

    // Draw MS-62 display-only Geometry Workbench spatial previews (STRICTLY canvasRef only, NEVER offscreenRef!)
    if (effectiveGeometryPreview && effectiveGeometryPreview.kind !== "none") {
      ctx.save()
      const accentColor =
        effectiveGeometryPreview.badgeKind === "formal" ? "#34d399" : "#f59e0b"
      ctx.strokeStyle = accentColor
      ctx.fillStyle = accentColor

      if (
        effectiveGeometryPreview.kind === "distance" &&
        effectiveGeometryPreview.distance
      ) {
        const { pointALps, pointBLps, distanceMm, measurementRef } =
          effectiveGeometryPreview.distance
        const badgeText =
          effectiveGeometryPreview.badgeKind === "formal" && measurementRef
            ? `Core [${measurementRef.id}@${measurementRef.revision}] · ${distanceMm.toFixed(2)} mm`
            : `${effectiveGeometryPreview.badgeKind === "formal" ? "正式" : "预览"} ${distanceMm.toFixed(2)} mm`
        drawProjectedDistanceSegment({
          pointALps,
          pointBLps,
          color: accentColor,
          dashed: effectiveGeometryPreview.badgeKind !== "formal",
          labelText: badgeText,
          endpointRadius: 4,
        })
      } else if (
        effectiveGeometryPreview.kind === "components" &&
        effectiveGeometryPreview.component
      ) {
        const comp = effectiveGeometryPreview.component
        const voxC = worldLPSToVoxel(store.grid, comp.centroidLPS)
        const pxC = voxelToPlanePixel(store.grid, plane, voxC)
        const [cxC, cyC] = mapImagePixelToLocalPoint(
          pxC[0],
          pxC[1],
          drawRect,
          planeDesc,
        )
        const [x0, y0, z0, x1, y1, z1] = comp.bboxIjk
        const pxMin = voxelToPlanePixel(store.grid, plane, [x0, y0, z0])
        const pxMax = voxelToPlanePixel(store.grid, plane, [
          Math.max(x0, x1 - 1),
          Math.max(y0, y1 - 1),
          Math.max(z0, z1 - 1),
        ])
        const [rx0, ry0] = mapImagePixelToLocalPoint(
          pxMin[0],
          pxMin[1],
          drawRect,
          planeDesc,
        )
        const [rx1, ry1] = mapImagePixelToLocalPoint(
          pxMax[0],
          pxMax[1],
          drawRect,
          planeDesc,
        )
        ctx.lineWidth = 1.75
        ctx.setLineDash([4, 3])
        ctx.strokeRect(
          Math.min(rx0, rx1),
          Math.min(ry0, ry1),
          Math.max(4, Math.abs(rx1 - rx0)),
          Math.max(4, Math.abs(ry1 - ry0)),
        )
        ctx.setLineDash([])
        ctx.beginPath()
        ctx.arc(cxC, cyC, 4.5, 0, Math.PI * 2)
        ctx.stroke()
      } else if (
        effectiveGeometryPreview.kind === "split-plane" &&
        effectiveGeometryPreview.splitPlane
      ) {
        const { originLPS, normalLPS } = effectiveGeometryPreview.splitPlane
        const mapping = computePlaneObservationMapping(
          store.grid,
          plane,
          sliceIndex,
          viewportRevision,
          segmentationRef,
        )
        const sU = mapping.stepULPS
        const sV = mapping.stepVLPS
        const oS = mapping.originLPS
        // Plane equation on this slice: a*u + b*v + c = 0
        const a =
          sU[0] * normalLPS[0] + sU[1] * normalLPS[1] + sU[2] * normalLPS[2]
        const b =
          sV[0] * normalLPS[0] + sV[1] * normalLPS[1] + sV[2] * normalLPS[2]
        const c =
          (oS[0] - originLPS[0]) * normalLPS[0] +
          (oS[1] - originLPS[1]) * normalLPS[1] +
          (oS[2] - originLPS[2]) * normalLPS[2]
        const w = planeDesc.width
        const h = planeDesc.height
        const pts: Array<[number, number]> = []
        if (Math.abs(b) > 1e-6) {
          const vAt0 = -c / b
          if (vAt0 >= 0 && vAt0 <= h) pts.push([0, vAt0])
          const vAtW = -(a * w + c) / b
          if (vAtW >= 0 && vAtW <= h) pts.push([w, vAtW])
        }
        if (Math.abs(a) > 1e-6) {
          const uAt0 = -c / a
          if (uAt0 >= 0 && uAt0 <= w) pts.push([uAt0, 0])
          const uAtH = -(b * h + c) / a
          if (uAtH >= 0 && uAtH <= w) pts.push([uAtH, h])
        }
        if (pts.length >= 2) {
          const [p0x, p0y] = mapImagePixelToLocalPoint(
            pts[0][0],
            pts[0][1],
            drawRect,
            planeDesc,
          )
          const [p1x, p1y] = mapImagePixelToLocalPoint(
            pts[1][0],
            pts[1][1],
            drawRect,
            planeDesc,
          )
          ctx.lineWidth = 2
          ctx.setLineDash(
            effectiveGeometryPreview.badgeKind === "formal" ? [] : [7, 4],
          )
          ctx.beginPath()
          ctx.moveTo(p0x, p0y)
          ctx.lineTo(p1x, p1y)
          ctx.stroke()
          ctx.setLineDash([])
          ctx.font = "11px ui-monospace, monospace"
          ctx.fillText(
            effectiveGeometryPreview.badgeKind === "formal"
              ? "正式切面"
              : "预览切面（非正式）",
            (p0x + p1x) / 2 + 6,
            (p0y + p1y) / 2 - 6,
          )
        }
      }
      ctx.restore()
    }

    // Draw all persisted / committed Core distance measurements (solid emerald, canvasRef ONLY, NEVER offscreenRef!)
    const overlayFormalRefKey =
      geometryPreviewOverlay?.kind === "distance" &&
      geometryPreviewOverlay.badgeKind === "formal" &&
      geometryPreviewOverlay.distance?.measurementRef
        ? `${geometryPreviewOverlay.distance.measurementRef.id}@${geometryPreviewOverlay.distance.measurementRef.revision}`
        : null
    for (const rec of committedDistances) {
      if (rec.output.definition !== "point-to-point" || rec.key === overlayFormalRefKey) {
        continue
      }
      drawProjectedDistanceSegment({
        pointALps: rec.output.pointA,
        pointBLps: rec.output.pointB,
        color: "#34d399",
        dashed: false,
        labelText: `Core [${rec.measurementRef.id}@${rec.measurementRef.revision}] · ${rec.output.distanceMm.toFixed(2)} mm`,
      })
    }

    // Draw Read-Only ephemeral local distance previews (dashed amber, canvasRef ONLY!)
    for (const item of ephemeralLocalDistances) {
      drawProjectedDistanceSegment({
        pointALps: item.pointALps,
        pointBLps: item.pointBLps,
        color: "#f59e0b",
        dashed: true,
        labelText: `Preview (RO) · ${item.distanceMm.toFixed(2)} mm`,
      })
    }

    // Draw in-progress interactive 2-point distance pick (Point A -> live hover amber dashed preview strictly on canvasRef!)
    if (isDistanceTool(activeTool) && activeDistanceStart) {
      const hoverLPS = hoverPixel
        ? planePixelToWorldLPS(store.grid, plane, sliceIndex, hoverPixel[0], hoverPixel[1])
        : activeDistanceStart.pointLPS
      const proj = projectDistanceSegmentToPlane(
        store.grid,
        plane,
        sliceIndex,
        activeDistanceStart.pointLPS,
        hoverLPS,
      )
      const [ax, ay] = mapImagePixelToLocalPoint(
        proj.pixelA[0],
        proj.pixelA[1],
        drawRect,
        planeDesc,
      )
      ctx.save()
      ctx.strokeStyle = "#f59e0b"
      ctx.fillStyle = "#f59e0b"
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.arc(ax, ay, 4.5, 0, Math.PI * 2)
      if (proj.endpointAOnCurrentSlice) ctx.fill()
      else ctx.stroke()

      if (hoverPixel) {
        const [bx, by] = mapImagePixelToLocalPoint(
          hoverPixel[0],
          hoverPixel[1],
          drawRect,
          planeDesc,
        )
        const liveMm = computeDistance3DLPSMm(activeDistanceStart.pointLPS, hoverLPS)
        ctx.setLineDash([6, 4])
        ctx.beginPath()
        ctx.moveTo(ax, ay)
        ctx.lineTo(bx, by)
        ctx.stroke()
        ctx.setLineDash([])
        ctx.beginPath()
        ctx.arc(bx, by, 3.5, 0, Math.PI * 2)
        ctx.fill()
        ctx.font = "11px ui-monospace, monospace"
        ctx.fillText(
          `Preview · ${liveMm.toFixed(2)} mm`,
          (ax + bx) / 2 + 6,
          (ay + by) / 2 - 6,
        )
      }
      ctx.restore()
    }

    // Draw physical-mm brush / erase cursor ring on canvas (never occludes edge markers)
    if (
      hoverPixel &&
      (activeTool === "brush" || activeTool === "erase") &&
      canEdit
    ) {
      const [hx, hy] = mapImagePixelToLocalPoint(
        hoverPixel[0],
        hoverPixel[1],
        drawRect,
        planeDesc,
      )
      const rx = Math.max(2, brushRadiusMm * drawRect.pxPerMmU)
      const ry = Math.max(2, brushRadiusMm * drawRect.pxPerMmV)
      ctx.save()
      ctx.strokeStyle = activeTool === "brush" ? "#38e0c4" : "#f87171"
      ctx.lineWidth = 1.5
      ctx.setLineDash(activeTool === "erase" ? [4, 2] : [])
      ctx.beginPath()
      ctx.ellipse(hx, hy, rx, ry, 0, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
    }
  }, [
    store,
    plane,
    planeDesc,
    sliceIndex,
    stageSize.width,
    stageSize.height,
    drawRect,
    zoom,
    windowWidth,
    windowLevel,
    segmentationRef,
    selectedSegmentId,
    segmentLayers,
    showOverlay,
    overlayRenderMode,
    unconfirmedPreviews,
    pendingContour,
    activeContourPoints,
    stagedCommentAnchor,
    activeCommentRoiPoints,
    relocatedCommentAnchor,
    reviewDiffOverlay,
    comparisonOverlay,
    geometryPreviewOverlay,
    resectionPlanePreview,
    activeDistanceStart,
    committedDistances,
    ephemeralLocalDistances,
    activeTool,
    hoverPixel,
    brushRadiusMm,
    canEdit,
    crosshairPx,
    storeRevision,
    activeStrokeTick,
  ])

  const getLocalCoords = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    if (!canvas) return { localX: 0, localY: 0, pixel: [0, 0] as Vec2 }
    const rect = canvas.getBoundingClientRect()
    const scaleX = rect.width > 0 ? stageSize.width / rect.width : 1
    const scaleY = rect.height > 0 ? stageSize.height / rect.height : 1
    const localX = (event.clientX - rect.left) * scaleX
    const localY = (event.clientY - rect.top) * scaleY
    const pixel = mapLocalPointToImagePixel(localX, localY, drawRect, planeDesc)
    return { localX, localY, pixel }
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    onActivatePlane?.(plane)
    const { pixel } = getLocalCoords(event)
    setHoverPixel(pixel)

    // Middle click -> pan, Right click -> native radiology Window/Level drag (PulmoSpec/PACS standard)
    if (event.button === 1) {
      event.preventDefault()
      onManualInteractionStart?.("manual_pan")
      dragRef.current = {
        pointerId: event.pointerId,
        mode: "pan",
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPan: pan,
        startZoom: zoom,
        startWW: windowWidth,
        startWL: windowLevel,
      }
      safeSetPointerCapture(event.currentTarget, event.pointerId)
      return
    }

    if (event.button === 2) {
      event.preventDefault()
      onManualInteractionStart?.("manual_wl")
      dragRef.current = {
        pointerId: event.pointerId,
        mode: "window-level",
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPan: pan,
        startZoom: zoom,
        startWW: windowWidth,
        startWL: windowLevel,
      }
      safeSetPointerCapture(event.currentTarget, event.pointerId)
      return
    }

    if (event.button !== 0) return

    if (activeTool === "pan" || activeTool === "zoom" || activeTool === "window-level") {
      onManualInteractionStart?.(
        activeTool === "pan"
          ? "manual_pan"
          : activeTool === "zoom"
            ? "manual_zoom"
            : "manual_wl",
      )
      dragRef.current = {
        pointerId: event.pointerId,
        mode: activeTool,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPan: pan,
        startZoom: zoom,
        startWW: windowWidth,
        startWL: windowLevel,
      }
      safeSetPointerCapture(event.currentTarget, event.pointerId)
      return
    }

    if (activeTool === "crosshair") {
      const nextVoxel = planePixelToVoxel(store.grid, plane, sliceIndex, pixel[0], pixel[1])
      onCrosshairChange([
        Math.round(nextVoxel[0]),
        Math.round(nextVoxel[1]),
        Math.round(nextVoxel[2]),
      ])
      dragRef.current = {
        pointerId: event.pointerId,
        mode: "crosshair",
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPan: pan,
        startZoom: zoom,
        startWW: windowWidth,
        startWL: windowLevel,
      }
      safeSetPointerCapture(event.currentTarget, event.pointerId)
      return
    }

    if (activeTool === "measure-distance") {
      const picked = pickPointLPSOnPlane(store.grid, plane, sliceIndex, pixel)
      onPickDistancePoint?.(picked)
      return
    }

    if (activeTool === "comment-point") {
      const obs = computePlaneObservationMapping(
        store.grid,
        plane,
        sliceIndex,
        viewportRevision,
        segmentationRef,
      )
      const pointLPS = planePixelToWorldLPS(
        store.grid,
        plane,
        sliceIndex,
        pixel[0],
        pixel[1],
      )
      const rawVox = planePixelToVoxel(store.grid, plane, sliceIndex, pixel[0], pixel[1])
      const voxelIjk = clampVoxel(store.grid, rawVox)
      onPlaceCommentPoint?.({
        kind: "point",
        plane,
        sliceIndex,
        pointPixel: pixel,
        pointLPS,
        voxelIjk,
        observation: {
          observationId: obs.observationId,
          plane,
          sliceIndex,
          widthPx: planeDesc.width,
          heightPx: planeDesc.height,
          pixelConvention: "zero-based pixel center",
          originLPS: obs.originLPS,
          stepULPS: obs.stepULPS,
          stepVLPS: obs.stepVLPS,
          frameId: obs.frameId,
          sourceViewportRevision: viewportRevision,
          windowWidth,
          windowLevel,
        },
        derivedRoiBoundsLPS: computePointRoiBoundsLPS(store.grid, voxelIjk, 2),
      })
      return
    }

    if (activeTool === "comment-roi") {
      if (activeCommentRoiPoints.length >= 3) {
        const [firstX, firstY] = mapImagePixelToLocalPoint(
          activeCommentRoiPoints[0][0],
          activeCommentRoiPoints[0][1],
          drawRect,
          planeDesc,
        )
        const [curX, curY] = mapImagePixelToLocalPoint(
          pixel[0],
          pixel[1],
          drawRect,
          planeDesc,
        )
        if (Math.hypot(curX - firstX, curY - firstY) <= 10) {
          onFinalizeCommentRoi?.(plane, sliceIndex)
          return
        }
      }
      onAddCommentRoiPoint?.(plane, sliceIndex, pixel)
      return
    }

    if (!disableEditing && (activeTool === "brush" || activeTool === "erase") && canEdit && selectedSegmentId) {
      const obs = computePlaneObservationMapping(
        store.grid,
        plane,
        sliceIndex,
        viewportRevision,
        segmentationRef,
      )
      const mask = new Uint8Array(planeDesc.width * planeDesc.height)
      rasterizeStrokeSegmentPreviewMm(mask, planeDesc, obs, pixel, pixel, brushRadiusMm)
      const lps = planePixelToWorldLPS(store.grid, plane, sliceIndex, pixel[0], pixel[1])

      activeStrokeRef.current = {
        pointerId: event.pointerId,
        operation: activeTool === "brush" ? "paint" : "erase",
        sliceIndex,
        observation: obs,
        radiusMm: brushRadiusMm,
        pointsPixel: [pixel],
        pointsLPS: [lps],
        mask,
      }
      onActiveStrokeChange?.(true)
      setActiveStrokeTick((t) => t + 1)
      safeSetPointerCapture(event.currentTarget, event.pointerId)
      return
    }

    if (!disableEditing && isContourTool(activeTool) && canEdit && selectedSegmentId) {
      onManualInteractionStart?.("manual_draw")
      onActiveStrokeChange?.(false)
      if (activeContourPoints.length >= 3) {
        const [firstX, firstY] = mapImagePixelToLocalPoint(
          activeContourPoints[0][0],
          activeContourPoints[0][1],
          drawRect,
          planeDesc,
        )
        const [curX, curY] = mapImagePixelToLocalPoint(
          pixel[0],
          pixel[1],
          drawRect,
          planeDesc,
        )
        if (Math.hypot(curX - firstX, curY - firstY) <= 10) {
          const polygonLPS = activeContourPoints.map((pt) =>
            planePixelToWorldLPS(store.grid, plane, sliceIndex, pt[0], pt[1]),
          )
          onCommitContour?.({
            plane,
            sliceIndex,
            action: contourActionForTool(activeTool),
            polygonPixel: activeContourPoints,
            polygonLPS,
            normalLPS: planeDesc.normalLPS,
          })
          return
        }
      }
      onAddContourPoint?.(plane, pixel)
    }
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const { pixel } = getLocalCoords(event)
    setHoverPixel(pixel)

    const stroke = activeStrokeRef.current
    if (stroke && stroke.pointerId === event.pointerId) {
      const prevPx = stroke.pointsPixel[stroke.pointsPixel.length - 1]
      if (Math.hypot(pixel[0] - prevPx[0], pixel[1] - prevPx[1]) >= 0.35) {
        rasterizeStrokeSegmentPreviewMm(
          stroke.mask,
          planeDesc,
          stroke.observation,
          prevPx,
          pixel,
          stroke.radiusMm,
        )
        stroke.pointsPixel.push(pixel)
        stroke.pointsLPS.push(
          planePixelToWorldLPS(store.grid, plane, stroke.sliceIndex, pixel[0], pixel[1]),
        )
        setActiveStrokeTick((t) => t + 1)
      }
      return
    }

    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return

    const dx = event.clientX - drag.startClientX
    const dy = event.clientY - drag.startClientY

    if (drag.mode === "pan") {
      onPanChange([Math.round(drag.startPan[0] + dx), Math.round(drag.startPan[1] + dy)])
      return
    }
    if (drag.mode === "zoom") {
      const factor = Math.pow(1.006, -dy)
      const nextZoom = Math.max(0.25, Math.min(8, Math.round(drag.startZoom * factor * 100) / 100))
      onZoomChange(nextZoom)
      return
    }
    if (drag.mode === "window-level") {
      if (isHuIntensityStudy(intensityUnit, modality)) {
        const nextWW = Math.max(10, Math.min(4000, Math.round(drag.startWW + dx * 2)))
        const nextWL = Math.max(-1000, Math.min(2000, Math.round(drag.startWL - dy * 2)))
        onWindowLevelChange(nextWW, nextWL)
      } else {
        const step = Math.max(1e-4, Math.abs(drag.startWW) / 200)
        const nextWW = Math.max(1e-6, drag.startWW + dx * 2 * step)
        const nextWL = drag.startWL - dy * 2 * step
        onWindowLevelChange(nextWW, nextWL)
      }
      return
    }
    if (drag.mode === "crosshair") {
      const nextVoxel = planePixelToVoxel(store.grid, plane, sliceIndex, pixel[0], pixel[1])
      onCrosshairChange([
        Math.round(nextVoxel[0]),
        Math.round(nextVoxel[1]),
        Math.round(nextVoxel[2]),
      ])
    }
  }

  const finalizePointer = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const stroke = activeStrokeRef.current
    if (stroke && stroke.pointerId === event.pointerId) {
      activeStrokeRef.current = null
      onActiveStrokeChange?.(false)
      setActiveStrokeTick((t) => t + 1)
      safeReleasePointerCapture(event.currentTarget, event.pointerId)
      onCommitStroke?.({
        plane,
        sliceIndex: stroke.sliceIndex,
        operation: stroke.operation,
        pointsPixel: stroke.pointsPixel,
        pointsLPS: stroke.pointsLPS,
        observation: stroke.observation,
        radiusMm: stroke.radiusMm,
        previewWidth: planeDesc.width,
        previewHeight: planeDesc.height,
        previewMask: stroke.mask,
      })
      return
    }

    const drag = dragRef.current
    if (drag && drag.pointerId === event.pointerId) {
      dragRef.current = null
      safeReleasePointerCapture(event.currentTarget, event.pointerId)
    }
  }

  const handleLostPointerCapture = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const stroke = activeStrokeRef.current
    if (stroke && stroke.pointerId === event.pointerId) {
      clearInterruptedPointerState()
      return
    }
    const drag = dragRef.current
    if (drag && drag.pointerId === event.pointerId) {
      dragRef.current = null
    }
  }

  const handleDoubleClick = () => {
    if (disableEditing) return
    if (activeTool === "comment-roi" && activeCommentRoiPoints.length >= 3) {
      onFinalizeCommentRoi?.(plane, sliceIndex)
      return
    }
    if (!isContourTool(activeTool) || !canEdit || activeContourPoints.length < 3) return
    const polygonLPS = activeContourPoints.map((pt) =>
      planePixelToWorldLPS(store.grid, plane, sliceIndex, pt[0], pt[1]),
    )
    onCommitContour?.({
      plane,
      sliceIndex,
      action: contourActionForTool(activeTool),
      polygonPixel: activeContourPoints,
      polygonLPS,
      normalLPS: planeDesc.normalLPS,
    })
  }

  const handleWheel = (event: React.WheelEvent<HTMLCanvasElement>) => {
    event.preventDefault()
    onActivatePlane?.(plane)
    if (event.ctrlKey) {
      const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15
      const nextZoom = Math.max(0.25, Math.min(8, Math.round(zoom * factor * 100) / 100))
      onZoomChange(nextZoom)
      return
    }
    const delta = event.deltaY > 0 ? 1 : -1
    onSliceStep(plane, delta)
  }

  const cursorClass =
    activeTool === "pan"
      ? "cursor-grab active:cursor-grabbing"
      : activeTool === "zoom"
        ? "cursor-ns-resize"
        : activeTool === "window-level"
          ? "cursor-ew-resize"
          : activeTool === "brush" || activeTool === "erase"
            ? "cursor-none"
            : "cursor-crosshair"

  const sliceAxisCoordMm =
    plane === "axial"
      ? crosshairLPS[2]
      : plane === "coronal"
        ? crosshairLPS[1]
        : crosshairLPS[0]
  const sliceAxisLetter = plane === "axial" ? "Z" : plane === "coronal" ? "Y" : "X"

  const isVolumeHydrated = store.isVolumeReady()
  const isSliceAvailable = store.extractPlaneHu(plane, sliceIndex) !== null

  // Real-time hover calibrated intensity + LPS mm readout (HU for CT, modality unit for MRI/non-HU)
  const hoverTelemetry = React.useMemo(() => {
    if (!hoverPixel) return null
    const huSlice = store.extractPlaneHu(plane, sliceIndex)
    if (!huSlice) return null
    const u = Math.max(0, Math.min(planeDesc.width - 1, Math.round(hoverPixel[0])))
    const v = Math.max(0, Math.min(planeDesc.height - 1, Math.round(hoverPixel[1])))
    const rawVal = huSlice[v * planeDesc.width + u]
    if (!Number.isFinite(rawVal)) return null
    const lps = planePixelToWorldLPS(store.grid, plane, sliceIndex, u, v)
    return {
      hu: Math.round(rawVal),
      value: rawVal,
      formattedValue: formatIntensityReadout(rawVal, intensityUnit, modality),
      lps,
    }
  }, [hoverPixel, store, plane, sliceIndex, planeDesc.width, planeDesc.height, intensityUnit, modality])

  return (
    <div
      ref={stageRef}
      data-testid={testIdOverride ?? `mpr-viewport-${plane}`}
      data-plane={plane}
      data-slice-index={String(sliceIndex)}
      data-zoom={zoom.toFixed(2)}
      data-pan-x={String(pan[0])}
      data-pan-y={String(pan[1])}
      data-wl-width={String(windowWidth)}
      data-wl-level={String(windowLevel)}
      data-diff-mode={reviewDiffOverlay?.mode ?? ""}
      data-comparison-count={String(comparisonOverlay?.entries.slice(0, 2).length ?? 0)}
      data-comparison-peek-hidden={comparisonOverlay?.peekHidden ? "true" : "false"}
      data-draw-x={drawRect.drawX.toFixed(3)}
      data-draw-y={drawRect.drawY.toFixed(3)}
      data-draw-w={drawRect.drawW.toFixed(3)}
      data-draw-h={drawRect.drawH.toFixed(3)}
      data-img-w={String(planeDesc.width)}
      data-img-h={String(planeDesc.height)}
      data-presence-edge={presenceEdgeHighlight}
      data-resection-plane-preview={
        resectionPlanePreview || geometryPreviewOverlay?.kind === "split-plane"
          ? "active"
          : "none"
      }
      className={`relative flex min-h-[220px] flex-1 overflow-hidden rounded-lg border bg-[#0f1115] select-none transition-colors ${
        presenceEdgeHighlight === "navigate"
          ? "border-warm-clay ring-2 ring-warm-clay/50"
          : isActivePane
            ? "border-brand-clay/80 ring-1 ring-brand-clay/40"
            : "border-medical-canvas-border"
      }`}
    >
      <canvas
        ref={canvasRef}
        data-testid={
          canvasTestIdOverride ??
          (plane === "axial" ? "axial-slice-canvas" : `mpr-canvas-${plane}`)
        }
        aria-label={`${PLANE_LABEL_ZH[plane]} 第 ${sliceIndex + 1} / ${planeDesc.sliceCount} 层`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finalizePointer}
        onPointerCancel={finalizePointer}
        onLostPointerCapture={handleLostPointerCapture}
        onPointerLeave={() => setHoverPixel(null)}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
        onContextMenu={(e) => e.preventDefault()}
        className={`h-full w-full touch-none ${cursorClass}`}
      />

      {/* Non-occluding Top-Left Plane & Slice Readout (strictly left of top orientation marker) */}
      <div
        className="pointer-events-none absolute top-2 left-2 flex max-w-[42%] flex-col gap-0.5 rounded bg-black/65 px-2 py-1 font-mono text-[10px] leading-tight text-medical-canvas-fg"
        data-testid={`hud-topleft-${plane}`}
      >
        <div className="flex items-center gap-1.5">
          <span
            className="inline-block size-2 shrink-0 rounded-xs"
            style={{ backgroundColor: PLANE_ACCENT_HEX[plane] }}
          />
          <span className="truncate font-semibold tracking-wide">
            {paneTitleBadge ?? PLANE_LABEL_ZH[plane]}
          </span>
        </div>
        <div className="text-medical-canvas-muted">
          层 {sliceIndex + 1}/{planeDesc.sliceCount} · {sliceAxisLetter}={sliceAxisCoordMm.toFixed(1)}mm
        </div>
      </div>

      {/* Non-occluding Top-Right Zoom & W/L Readout (strictly right of top orientation marker) */}
      <div
        className="pointer-events-none absolute top-2 right-2 flex flex-col items-end gap-0.5 rounded bg-black/65 px-2 py-1 font-mono text-[10px] leading-tight text-medical-canvas-fg"
        data-testid={`hud-topright-${plane}`}
      >
        <div>
          W/L {Math.abs(windowWidth) < 10 ? windowWidth.toFixed(2) : Math.round(windowWidth)}/
          {Math.abs(windowWidth) < 10 ? windowLevel.toFixed(2) : Math.round(windowLevel)}
        </div>
        <div className="text-medical-canvas-muted">{Math.round(zoom * 100)}%</div>
      </div>

      {/* Non-occluding Bottom-Left Compact Tool Feedback OR Live Hover HU/LPS Readout */}
      {isPrimary &&
      (activeTool === "brush" ||
        activeTool === "erase" ||
        isDistanceTool(activeTool) ||
        isContourTool(activeTool) ||
        isCommentAnchorTool(activeTool)) ? (
        <div
          className="pointer-events-none absolute bottom-2 left-2 rounded bg-black/65 px-2 py-1 font-mono text-[10px] text-medical-canvas-fg"
          data-testid={`hud-tool-feedback-${plane}`}
        >
          {activeTool === "brush"
            ? `画笔 · R=${brushRadiusMm.toFixed(1)}mm`
            : activeTool === "erase"
              ? `擦除 · R=${brushRadiusMm.toFixed(1)}mm`
              : activeTool === "measure-distance"
                ? activeDistanceStart
                  ? `测距 (R) · 点 A 已选，点击点 B 完成 (Esc 取消)`
                  : `测距 (R) · 点击放置点 A（支持跨层/跨平面 3D 斜距）`
                : activeTool === "comment-point"
                ? "空间评论 · 点击放置点锚点"
                : activeTool === "comment-roi"
                  ? `空间评论 ROI · ${activeCommentRoiPoints.length} 点`
                  : activeTool === "contour-fill"
                    ? `轮廓填充 · ${activeContourPoints.length} 点`
                    : activeTool === "scissors-keep"
                      ? `剪切保留 · ${activeContourPoints.length} 点`
                      : `剪切移除 · ${activeContourPoints.length} 点`}
        </div>
      ) : hoverTelemetry ? (
        <div
          className="pointer-events-none absolute bottom-2 left-2 max-w-[46%] truncate rounded bg-black/70 px-2 py-1 font-mono text-[10px] text-medical-canvas-fg"
          data-testid={`hud-hover-hu-${plane}`}
        >
          <span className="font-semibold text-warm-clay">{hoverTelemetry.formattedValue}</span>
          <span className="ml-1.5 text-medical-canvas-muted">
            ({hoverTelemetry.lps[0].toFixed(0)}, {hoverTelemetry.lps[1].toFixed(0)}, {hoverTelemetry.lps[2].toFixed(0)})
          </span>
        </div>
      ) : null}

      {/* Anatomical Orientation Markers at exact 4 edge midpoints (NEVER occluded!) */}
      <span
        data-testid={`orient-${plane}-top`}
        className="pointer-events-none absolute top-1 left-1/2 -translate-x-1/2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] font-bold text-amber-200"
      >
        {planeDesc.orientationLabels.top}
      </span>
      <span
        data-testid={`orient-${plane}-bottom`}
        className="pointer-events-none absolute bottom-1 left-1/2 -translate-x-1/2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] font-bold text-amber-200"
      >
        {planeDesc.orientationLabels.bottom}
      </span>
      <span
        data-testid={`orient-${plane}-left`}
        className="pointer-events-none absolute top-1/2 left-1 -translate-y-1/2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] font-bold text-amber-200"
      >
        {planeDesc.orientationLabels.left}
      </span>
      <span
        data-testid={`orient-${plane}-right`}
        className="pointer-events-none absolute top-1/2 right-1 -translate-y-1/2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] font-bold text-amber-200"
      >
        {planeDesc.orientationLabels.right}
      </span>

      {/* Physical mm Scale Bar in dedicated bottom-right safe zone (NEVER occluded!) */}
      <div
        data-testid={`scale-bar-${plane}`}
        data-scale-mm={String(scaleBar.lengthMm)}
        data-scale-px={String(scaleBar.lengthPx)}
        className="pointer-events-none absolute right-2 bottom-2 flex flex-col items-end gap-0.5 rounded bg-black/65 px-2 py-1"
      >
        <span className="font-mono text-[10px] leading-none text-medical-canvas-fg">
          {scaleBar.label}
        </span>
        <div
          className="h-1.5 border-x border-b border-medical-canvas-fg"
          style={{ width: `${scaleBar.lengthPx}px` }}
        />
      </div>

      {/* Subtle hydrating pill for Coronal / Sagittal while shared volume loads */}
      {!isSliceAvailable && !isVolumeHydrated ? (
        <div
          className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/45 text-xs text-medical-canvas-muted"
          data-testid={`mpr-loading-${plane}`}
        >
          正在加载共享三维体数据 ({PLANE_LABEL_ZH[plane]})…
        </div>
      ) : null}
    </div>
  )
}
