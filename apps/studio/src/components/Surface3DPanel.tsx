import * as React from "react"
import {
  AlertTriangleIcon,
  BoxIcon,
  HistoryIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react"
import type { ArtifactRef, SceneCamera3D, Vec3 } from "@medical-spatial/contracts"
import {
  type CameraOrbitState,
  type ParsedMsbgSurface,
  type SurfaceRenderStyle,
  Surface3DViewport,
} from "@medical-spatial/imaging/surface-viewport"
import type { ViewportSegmentLayer } from "@/components/MedicalMprViewport"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { formatArtifactRef } from "@/lib/studio-core"
import { parseHexColorRgb } from "@/lib/studio-mpr-geometry"
import {
  type StudioFormalMeshRecord,
  isArtifactRefHistorical,
} from "@/lib/studio-spatial-controller"
import type { SurfaceQueueItemState } from "@/lib/studio-surface-queue"

export interface Surface3DPanelProps {
  readonly activeSourceRef: ArtifactRef | null
  readonly displayedMesh: StudioFormalMeshRecord | null
  readonly allLoadedMeshes: readonly StudioFormalMeshRecord[]
  readonly meshGeometryByKey: Readonly<Record<string, ParsedMsbgSurface>>
  readonly segmentLayers: readonly ViewportSegmentLayer[]
  readonly crosshairWorldLPS: Vec3 | null
  readonly cameraOrbit: SceneCamera3D
  readonly isInspectedHistorical: boolean
  readonly isReconstructing: boolean
  readonly canReconstruct: boolean
  readonly onCameraOrbitChange: (orbit: SceneCamera3D) => void
  readonly onTriggerReconstruct: () => void
  readonly onReturnToCurrentMesh: () => void
  readonly surfaceStyle?: SurfaceRenderStyle
  readonly onSurfaceStyleChange?: (style: SurfaceRenderStyle) => void
  readonly shellOpacityPct?: number
  readonly onShellOpacityPctChange?: (pct: number) => void
  readonly queueItems?: readonly SurfaceQueueItemState[]
  readonly onRetryQueueSegment?: (segmentId: string) => void
  readonly meshHydrationError?: string | null
  readonly onRetryMeshHydration?: () => void
}

const CAMERA_PRESETS: ReadonlyArray<{
  readonly id: string
  readonly label: string
  readonly azimuthRad: number
  readonly elevationRad: number
  readonly zoomFactor: number
}> = [
  { id: "anterior", label: "前位", azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1.0 },
  { id: "posterior", label: "后位", azimuthRad: 2.49, elevationRad: 0.2, zoomFactor: 1.0 },
  { id: "lateral", label: "侧位", azimuthRad: 1.57, elevationRad: 0.12, zoomFactor: 1.15 },
  { id: "superior", label: "顶视", azimuthRad: -0.2, elevationRad: 1.15, zoomFactor: 1.05 },
]

const SURFACE_STYLES: ReadonlyArray<{
  readonly id: SurfaceRenderStyle
  readonly label: string
}> = [
  { id: "standard", label: "标准" },
  { id: "glacier", label: "冰川" },
  { id: "ivory", label: "象牙" },
  { id: "wireframe", label: "线框" },
]

const DEFAULT_SURFACE_RGB: readonly [number, number, number] = [214, 108, 72]

function resolveLayerColorRgb(
  layer: ViewportSegmentLayer | undefined,
): [number, number, number] {
  const parsedHex = parseHexColorRgb(layer?.color)
  if (parsedHex) return [parsedHex[0], parsedHex[1], parsedHex[2]]
  if (layer) return [layer.colorRgb[0], layer.colorRgb[1], layer.colorRgb[2]]
  return [DEFAULT_SURFACE_RGB[0], DEFAULT_SURFACE_RGB[1], DEFAULT_SURFACE_RGB[2]]
}

export function Surface3DPanel({
  activeSourceRef,
  displayedMesh,
  allLoadedMeshes,
  meshGeometryByKey,
  segmentLayers,
  crosshairWorldLPS,
  cameraOrbit,
  isInspectedHistorical,
  isReconstructing,
  canReconstruct,
  onCameraOrbitChange,
  onTriggerReconstruct,
  onReturnToCurrentMesh,
  surfaceStyle: controlledSurfaceStyle,
  onSurfaceStyleChange,
  shellOpacityPct: controlledShellOpacityPct,
  onShellOpacityPctChange,
  queueItems = [],
  onRetryQueueSegment,
  meshHydrationError = null,
  onRetryMeshHydration,
}: Surface3DPanelProps) {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const viewportRef = React.useRef<Surface3DViewport | null>(null)
  const onOrbitChangeRef = React.useRef(onCameraOrbitChange)
  const [webglActive, setWebglActive] = React.useState(false)
  const [webglProbeEpoch, setWebglProbeEpoch] = React.useState(0)
  const [gpuBytes, setGpuBytes] = React.useState(0)
  const [localSurfaceStyle, setLocalSurfaceStyle] =
    React.useState<SurfaceRenderStyle>("standard")
  const [localShellOpacityPct, setLocalShellOpacityPct] = React.useState<number>(100)
  const [hiddenSourceKeys, setHiddenSourceKeys] = React.useState<Record<string, boolean>>({})
  const surfaceStyle = controlledSurfaceStyle ?? localSurfaceStyle
  const shellOpacityPct = controlledShellOpacityPct ?? localShellOpacityPct
  const setSurfaceStyle = React.useCallback(
    (next: SurfaceRenderStyle) => {
      setLocalSurfaceStyle(next)
      onSurfaceStyleChange?.(next)
    },
    [onSurfaceStyleChange],
  )
  const setShellOpacityPct = React.useCallback(
    (next: number) => {
      setLocalShellOpacityPct(next)
      onShellOpacityPctChange?.(next)
    },
    [onShellOpacityPctChange],
  )

  React.useEffect(() => {
    onOrbitChangeRef.current = onCameraOrbitChange
  }, [onCameraOrbitChange])

  // Mount / unmount WebGL2 Surface3DViewport once per panel lifetime
  React.useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const vp = new Surface3DViewport(el)
    viewportRef.current = vp
    setWebglActive(vp.isWebGL2Active)
    vp.setOnCameraChange((nextOrbit: CameraOrbitState) => {
      onOrbitChangeRef.current({
        azimuthRad: Math.round(nextOrbit.azimuthRad * 1000) / 1000,
        elevationRad: Math.round(nextOrbit.elevationRad * 1000) / 1000,
        zoomFactor: Math.round(nextOrbit.zoomFactor * 1000) / 1000,
      })
    })

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            vp.resize()
          })
        : null
    ro?.observe(el)

    return () => {
      ro?.disconnect()
      vp.setOnCameraChange(null)
      vp.dispose()
      viewportRef.current = null
      setWebglActive(false)
      setGpuBytes(0)
    }
  }, [webglProbeEpoch])

  const layerById = React.useMemo(
    () => new Map(segmentLayers.map((l) => [l.segmentId, l])),
    [segmentLayers],
  )

  // Group available multi-source surfaces (different segmentation artifact IDs, e.g. Ref vs AI),
  // while strictly pinning same-ID meshes to activeSourceRef.revision so resuming @2 NEVER leaks @3!
  const sourceGroups = React.useMemo(() => {
    const groups = new Map<
      string,
      { readonly sourceKey: string; readonly ref: ArtifactRef; readonly count: number }
    >()
    for (const m of allLoadedMeshes) {
      if (!meshGeometryByKey[m.key]) continue
      if (
        activeSourceRef &&
        m.sourceSegmentation.id === activeSourceRef.id &&
        m.sourceSegmentation.revision !== activeSourceRef.revision
      ) {
        continue
      }
      const sourceKey = formatArtifactRef(m.sourceSegmentation)
      const prev = groups.get(sourceKey)
      groups.set(sourceKey, {
        sourceKey,
        ref: m.sourceSegmentation,
        count: (prev?.count ?? 0) + 1,
      })
    }
    return [...groups.values()]
  }, [allLoadedMeshes, meshGeometryByKey, activeSourceRef])

  // Build visible surface set: if inspecting a specific historical mesh, show it prominently;
  // otherwise pin activeSourceRef strictly to its exact revision (preferring queue-matched mesh
  // keys when present) while also allowing multi-source comparison surfaces from other segmentation IDs.
  const surfacesToRender = React.useMemo(() => {
    const selectedList: StudioFormalMeshRecord[] = []

    if (displayedMesh && isInspectedHistorical) {
      selectedList.push(displayedMesh)
    } else {
      const queueMeshKeyBySeg = new Map<string, string>()
      for (const item of queueItems) {
        if (item.status === "ready" && item.meshRef) {
          queueMeshKeyBySeg.set(
            item.segmentId,
            `${item.meshRef.id}@${item.meshRef.revision}`,
          )
        }
      }

      const bySourceAndSeg = new Map<string, StudioFormalMeshRecord>()
      let hasPrimarySurface = false
      for (const m of allLoadedMeshes) {
        if (!meshGeometryByKey[m.key]) continue
        const sourceKey = formatArtifactRef(m.sourceSegmentation)
        if (hiddenSourceKeys[sourceKey]) continue

        if (activeSourceRef && m.sourceSegmentation.id === activeSourceRef.id) {
          if (m.sourceSegmentation.revision !== activeSourceRef.revision) {
            continue
          }
          const compositeKey = `${sourceKey}::${m.segmentId}`
          const pinnedKey = queueMeshKeyBySeg.get(m.segmentId)
          const existing = bySourceAndSeg.get(compositeKey)
          if (pinnedKey) {
            if (m.key === pinnedKey || !existing) {
              bySourceAndSeg.set(compositeKey, m)
              hasPrimarySurface = true
            }
          } else if (!existing || m.computedAt > existing.computedAt) {
            bySourceAndSeg.set(compositeKey, m)
            hasPrimarySurface = true
          }
        } else if (activeSourceRef) {
          const compositeKey = `${sourceKey}::${m.segmentId}`
          const existing = bySourceAndSeg.get(compositeKey)
          if (!existing || m.computedAt > existing.computedAt) {
            bySourceAndSeg.set(compositeKey, m)
          }
        } else {
          const compositeKey = `${sourceKey}::${m.segmentId}`
          const existing = bySourceAndSeg.get(compositeKey)
          if (
            !existing ||
            m.sourceSegmentation.revision > existing.sourceSegmentation.revision ||
            (m.sourceSegmentation.revision === existing.sourceSegmentation.revision &&
              m.computedAt > existing.computedAt)
          ) {
            bySourceAndSeg.set(compositeKey, m)
          }
        }
      }

      if (displayedMesh && meshGeometryByKey[displayedMesh.key]) {
        const dispSourceKey = formatArtifactRef(displayedMesh.sourceSegmentation)
        if (!hiddenSourceKeys[dispSourceKey]) {
          if (!activeSourceRef) {
            bySourceAndSeg.set(`${dispSourceKey}::${displayedMesh.segmentId}`, displayedMesh)
          } else if (
            displayedMesh.sourceSegmentation.id === activeSourceRef.id &&
            displayedMesh.sourceSegmentation.revision === activeSourceRef.revision
          ) {
            bySourceAndSeg.set(`${dispSourceKey}::${displayedMesh.segmentId}`, displayedMesh)
          } else if (
            !hasPrimarySurface &&
            displayedMesh.sourceSegmentation.id === activeSourceRef.id &&
            displayedMesh.sourceSegmentation.revision < activeSourceRef.revision
          ) {
            // Historical fallback only when older revision < activeSourceRef (never newer > activeSourceRef)
            bySourceAndSeg.set(`${dispSourceKey}::${displayedMesh.segmentId}`, displayedMesh)
          } else if (displayedMesh.sourceSegmentation.id !== activeSourceRef.id) {
            bySourceAndSeg.set(`${dispSourceKey}::${displayedMesh.segmentId}`, displayedMesh)
          }
        }
      }
      selectedList.push(...bySourceAndSeg.values())
    }

    const SOURCE_PALETTE: readonly (readonly [number, number, number])[] = [
      [214, 108, 72],
      [34, 211, 238],
      [232, 121, 249],
      [250, 204, 21],
    ]
    const sourceIndexMap = new Map(sourceGroups.map((g, idx) => [g.sourceKey, idx]))

    return selectedList
      .map((rec) => {
        const geom = meshGeometryByKey[rec.key]
        if (!geom || geom.triangleCount === 0) return null
        const sourceKey = formatArtifactRef(rec.sourceSegmentation)
        const srcIdx = sourceIndexMap.get(sourceKey) ?? 0
        const layer = layerById.get(rec.segmentId)
        const isPrimarySource =
          activeSourceRef === null ||
          (rec.sourceSegmentation.id === activeSourceRef.id &&
            rec.sourceSegmentation.revision === activeSourceRef.revision)
        const fallbackRgb = SOURCE_PALETTE[srcIdx % SOURCE_PALETTE.length]!
        const rgb: [number, number, number] = isPrimarySource
          ? resolveLayerColorRgb(layer)
          : [fallbackRgb[0], fallbackRgb[1], fallbackRgb[2]]
        const visible3D = isPrimarySource
          ? layer
            ? (layer.visible3D ?? layer.visible)
            : true
          : true
        const opacity3D = isPrimarySource
          ? layer
            ? (layer.opacity3D ?? layer.opacity)
            : 0.45
          : 0.55
        const baseLabel = `${rec.label} (${rec.meshRef.id}@${rec.meshRef.revision})`
        return {
          segmentNumber: rec.segmentNumber,
          label: sourceGroups.length > 1 ? `${baseLabel} [${sourceKey}]` : baseLabel,
          colorRgb: rgb,
          visible: visible3D,
          opacity: opacity3D,
          vertices: geom.vertices,
          normals: geom.normals,
          indices: geom.indices,
          boundsLPS: rec.boundsLPS
            ? {
                minLPS: [...rec.boundsLPS.minLPS] as Vec3,
                maxLPS: [...rec.boundsLPS.maxLPS] as Vec3,
              }
            : null,
          surfaceEnclosedVolumeMm3: rec.meshEnclosedVolumeMm3,
          maskVolumeMm3: rec.sourceMaskVolumeMm3,
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
  }, [
    activeSourceRef,
    displayedMesh,
    isInspectedHistorical,
    allLoadedMeshes,
    meshGeometryByKey,
    layerById,
    queueItems,
    hiddenSourceKeys,
    sourceGroups,
  ])

  // Upload surfaces to WebGL2 viewport whenever geometry or layer visibility/opacity/color changes
  // (strictly decoupled from cameraOrbit so late-arriving meshes NEVER overwrite user camera orbit!)
  React.useEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    vp.setSurfaces(surfacesToRender)
    setGpuBytes(vp.getGpuBytes())
  }, [surfacesToRender, webglProbeEpoch])

  // Keep camera orbit in sync on mount, preset click, or external scene restore
  React.useEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    vp.setCameraOrbit(
      cameraOrbit.azimuthRad,
      cameraOrbit.elevationRad,
      cameraOrbit.zoomFactor,
    )
  }, [
    cameraOrbit.azimuthRad,
    cameraOrbit.elevationRad,
    cameraOrbit.zoomFactor,
    webglProbeEpoch,
  ])

  // Keep 3D LPS crosshair synchronized with MPR crosshair
  React.useEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    vp.setCrosshairLPS(crosshairWorldLPS)
  }, [crosshairWorldLPS, webglProbeEpoch])

  // Keep 3D Fresnel style & shell opacity synced with WebGL2 Core engine
  React.useEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    vp.setSurfaceStyle(surfaceStyle)
    vp.setShellOpacityScale(shellOpacityPct / 100)
  }, [surfaceStyle, shellOpacityPct, webglActive, webglProbeEpoch])

  const meshIsHistorical = displayedMesh
    ? isArtifactRefHistorical(displayedMesh.sourceSegmentation, activeSourceRef)
    : false
  const visible3DSurfaceCount = surfacesToRender.filter((s) => s.visible).length
  const queueBusy = queueItems.some(
    (item) => item.status === "running" || item.status === "queued",
  )

  return (
    <div
      className="relative flex min-h-[200px] flex-1 flex-col overflow-hidden rounded-lg border border-medical-canvas-border bg-medical-canvas"
      data-testid="surface-3d-panel"
      data-webgl2-active={webglActive ? "true" : "false"}
      data-mesh-ref={displayedMesh ? formatArtifactRef(displayedMesh.meshRef) : ""}
      data-mesh-source-ref={
        displayedMesh ? formatArtifactRef(displayedMesh.sourceSegmentation) : ""
      }
      data-mesh-role={displayedMesh ? displayedMesh.meshRole : ""}
      data-mesh-triangles={displayedMesh ? String(displayedMesh.triangleCount) : ""}
      data-mesh-source-mask-volume-mm3={
        displayedMesh ? String(displayedMesh.sourceMaskVolumeMm3) : ""
      }
      data-mesh-historical={meshIsHistorical ? "true" : "false"}
      data-camera-azimuth={cameraOrbit.azimuthRad.toFixed(3)}
      data-camera-elevation={cameraOrbit.elevationRad.toFixed(3)}
      data-camera-zoom={cameraOrbit.zoomFactor.toFixed(3)}
      data-rendered-surfaces={String(surfacesToRender.length)}
      data-visible-3d-surfaces={String(visible3DSurfaceCount)}
      data-source-count={String(sourceGroups.length)}
    >
      {/* Top Compact 3D Provenance & Camera Bar (outside WebGL canvas -> zero occlusion!) */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-medical-canvas-border bg-medical-canvas-elevated px-2.5 py-1 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <BoxIcon className="size-3.5 shrink-0 text-warm-clay" aria-hidden="true" />
          <span className="shrink-0 whitespace-nowrap font-semibold text-medical-canvas-fg">
            3D 正式表面
          </span>
          {displayedMesh ? (
            <>
              <span
                className="truncate font-mono text-[10px] text-medical-canvas-muted"
                data-testid="surface-3d-mesh-ref"
              >
                {formatArtifactRef(displayedMesh.meshRef)} · 源{" "}
                {formatArtifactRef(displayedMesh.sourceSegmentation)}
              </span>
              <Badge
                variant="outline"
                className="h-4 border-sky-500/40 bg-sky-500/15 px-1 text-[10px] text-sky-300"
                data-testid="surface-3d-role-badge"
              >
                {displayedMesh.meshRole === "formal" ? "正式表面" : "预览"}
              </Badge>
              {meshIsHistorical ? (
                <Badge
                  variant="outline"
                  className="h-4 border-amber-500/60 bg-amber-500/20 px-1 text-[10px] text-amber-300"
                  data-testid="surface-3d-historical-badge"
                >
                  <HistoryIcon className="mr-0.5 size-2.5" aria-hidden="true" />
                  历史版本
                </Badge>
              ) : (
                <Badge
                  variant="outline"
                  className="h-4 border-emerald-500/40 bg-emerald-500/15 px-1 text-[10px] text-emerald-300"
                  data-testid="surface-3d-current-badge"
                >
                  当前修订
                </Badge>
              )}
            </>
          ) : (
            <span className="text-[10px] text-medical-canvas-muted">
              尚未重建正式 VTK 表面
            </span>
          )}
          {sourceGroups.length > 1 ? (
            <div
              className="flex flex-wrap items-center gap-1"
              data-testid="surface-3d-source-chips"
            >
              {sourceGroups.map((grp) => {
                const visible = !hiddenSourceKeys[grp.sourceKey]
                return (
                  <button
                    key={grp.sourceKey}
                    type="button"
                    aria-pressed={visible}
                    data-testid={`surface-3d-source-chip-${grp.sourceKey}`}
                    onClick={() =>
                      setHiddenSourceKeys((prev) => ({
                        ...prev,
                        [grp.sourceKey]: !prev[grp.sourceKey],
                      }))
                    }
                    className={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] transition-colors ${
                      visible
                        ? "border-sky-400/50 bg-sky-500/20 text-sky-200"
                        : "border-white/10 bg-white/5 text-medical-canvas-muted line-through"
                    }`}
                  >
                    {grp.sourceKey} ({grp.count})
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {surfacesToRender.length > 0 ? (
            <div className="mr-1 flex items-center gap-0.5 border-r border-medical-canvas-border pr-1.5">
              {SURFACE_STYLES.map((st) => (
                <button
                  key={st.id}
                  type="button"
                  data-testid={`surface-style-${st.id}`}
                  onClick={() => setSurfaceStyle(st.id)}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                    surfaceStyle === st.id
                      ? "bg-brand-clay text-white"
                      : "text-medical-canvas-muted hover:bg-white/10 hover:text-white"
                  }`}
                >
                  {st.label}
                </button>
              ))}
              <input
                type="range"
                min={20}
                max={120}
                step={5}
                value={shellOpacityPct}
                aria-label="3D 外膜透明度比例"
                title={`3D 外膜透明度 (${shellOpacityPct}%)`}
                onChange={(e) => setShellOpacityPct(Number(e.target.value))}
                className="ml-1 h-1 w-12 cursor-pointer accent-brand-clay"
              />
            </div>
          ) : null}
          {CAMERA_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              data-testid={`camera3d-preset-${preset.id}`}
              onClick={() =>
                onCameraOrbitChange({
                  azimuthRad: preset.azimuthRad,
                  elevationRad: preset.elevationRad,
                  zoomFactor: preset.zoomFactor,
                })
              }
              className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-medical-canvas-muted hover:bg-white/15 hover:text-white"
            >
              {preset.label}
            </button>
          ))}
          {isInspectedHistorical ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onReturnToCurrentMesh}
              data-testid="surface-3d-return-current-btn"
              className="h-5 border-amber-500/40 bg-amber-500/15 px-1.5 text-[10px] text-amber-200 hover:bg-amber-500/25"
            >
              <RotateCcwIcon className="mr-0.5 size-2.5" aria-hidden="true" />
              返回当前
            </Button>
          ) : null}
        </div>
      </div>

      {/* WebGL2 Canvas Stage */}
      <div className="relative min-h-[160px] flex-1">
        <div
          ref={containerRef}
          className="h-full w-full"
          data-testid="surface-3d-viewport-host"
        />

        {!webglActive ? (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto absolute inset-0 flex flex-col items-center justify-center gap-2 bg-medical-canvas/95 p-4 text-center"
            data-testid="webgl-unavailable-banner"
          >
            <AlertTriangleIcon className="size-7 text-amber-400" aria-hidden="true" />
            <p className="text-xs font-semibold text-amber-200">
              WebGL2 不可用 — 3D 表面渲染已降级
            </p>
            <p className="max-w-[290px] text-[11px] leading-relaxed text-medical-canvas-muted">
              2D 三平面 MPR 阅片、分割编辑与定量体积计算可继续正常使用。如需查看 3D
              表面，请在浏览器设置中开启硬件加速 / WebGL2（或检查图形驱动）后重新检测。
            </p>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="webgl-retry-btn"
              onClick={() => setWebglProbeEpoch((n) => n + 1)}
              className="border-amber-500/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
            >
              <RotateCcwIcon className="mr-1 size-3" aria-hidden="true" />
              重新检测 WebGL2
            </Button>
          </div>
        ) : surfacesToRender.length === 0 ? (
          <div
            className="pointer-events-auto absolute inset-0 flex flex-col items-center justify-center gap-2 bg-medical-canvas/85 p-4 text-center"
            data-testid="surface-3d-empty-state"
          >
            <BoxIcon className="size-7 text-medical-canvas-muted/60" aria-hidden="true" />
            <p className="max-w-[240px] text-xs text-medical-canvas-muted">
              {canReconstruct
                ? "选择对象并点击“重建正式 3D 表面”，由 Core VTK Flying Edges 生成患者 LPS 空间网格。"
                : "导入参考分割后即可在三维区重建正式 VTK 表面。"}
            </p>
            {canReconstruct ? (
              <Button
                type="button"
                size="xs"
                disabled={isReconstructing || queueBusy}
                onClick={onTriggerReconstruct}
                data-testid="surface-3d-quick-reconstruct-btn"
              >
                {isReconstructing || queueBusy
                  ? "重建中…"
                  : "重建当前对象正式 3D 表面"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Transient mesh-inventory lookup failure banner (fail-closed: prevents redundant 3D rebuilds) */}
      {meshHydrationError ? (
        <div
          className="flex items-center justify-between gap-2 border-t border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[10px] text-amber-200"
          data-testid="surface-hydration-error-banner"
        >
          <span className="truncate">{meshHydrationError}</span>
          {onRetryMeshHydration ? (
            <button
              type="button"
              data-testid="surface-hydration-retry-btn"
              onClick={onRetryMeshHydration}
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-amber-300/40 bg-amber-500/20 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-100 hover:bg-amber-500/35"
            >
              <RefreshCwIcon className="size-2.5" aria-hidden="true" />
              重新检查
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Ordered Background 3D Surface Queue Status & Inline Retry Bar (outside WebGL canvas -> zero occlusion) */}
      {queueItems.length > 0 ? (
        <div
          className="flex flex-wrap items-center gap-1.5 border-t border-medical-canvas-border bg-medical-canvas-elevated/90 px-2.5 py-1 text-[10px]"
          data-testid="surface-3d-queue-strip"
        >
          {queueItems.map((item) => {
            const rgb = resolveLayerColorRgb(layerById.get(item.segmentId))
            const swatch = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`
            const statusText =
              item.status === "running"
                ? "重建中…"
                : item.status === "queued"
                  ? "排队中"
                  : item.status === "ready"
                    ? item.reused
                      ? "复用"
                      : "就绪"
                    : "失败"
            const statusClass =
              item.status === "failed"
                ? "border-destructive/50 bg-destructive/15 text-red-200"
                : item.status === "running"
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                  : item.status === "ready"
                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                    : "border-white/10 bg-white/5 text-medical-canvas-muted"

            return (
              <div
                key={item.segmentId}
                data-testid={`surface-queue-item-${item.segmentId}`}
                data-queue-status={item.status}
                data-queue-reused={item.reused ? "true" : "false"}
                className={`inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 ${statusClass}`}
              >
                <span
                  className="inline-block size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: swatch }}
                />
                <span className="truncate font-medium">
                  #{item.segmentNumber} {item.label}
                </span>
                <span className="shrink-0 opacity-85">{statusText}</span>
                {item.status === "failed" ? (
                  <>
                    {item.errorMessage ? (
                      <span
                        className="max-w-[180px] truncate text-[9.5px] text-red-200/90"
                        title={item.errorMessage}
                        data-testid={`surface-queue-error-${item.segmentId}`}
                      >
                        · {item.errorMessage}
                      </span>
                    ) : null}
                    {onRetryQueueSegment ? (
                      <button
                        type="button"
                        data-testid={`surface-queue-retry-${item.segmentId}`}
                        onClick={() => onRetryQueueSegment(item.segmentId)}
                        className="ml-0.5 inline-flex shrink-0 items-center gap-0.5 rounded border border-red-300/40 bg-red-500/20 px-1 py-0 text-[9.5px] font-medium text-red-100 hover:bg-red-500/35"
                      >
                        <RefreshCwIcon className="size-2.5" aria-hidden="true" />
                        重试
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}

      {/* Bottom Compact Provenance & Orbit Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-medical-canvas-border bg-medical-canvas-elevated px-2.5 py-1 font-mono text-[10px] text-medical-canvas-muted">
        {displayedMesh ? (
          <div className="flex flex-wrap items-center gap-2" data-testid="surface-3d-provenance-footer">
            <span>
              {displayedMesh.triangleCount.toLocaleString()} tris ·{" "}
              {displayedMesh.vertexCount.toLocaleString()} verts
            </span>
            <span>·</span>
            <span>
              smooth={displayedMesh.parameters.smoothingIterations} / dec=
              {displayedMesh.parameters.decimationTargetReduction}
            </span>
            <span>·</span>
            <span title="正式审核口径始终使用掩膜体积，非平滑网格近似体积">
              掩膜 {displayedMesh.sourceMaskVolumeMl.toFixed(3)} mL
            </span>
            {gpuBytes > 0 ? (
              <>
                <span>·</span>
                <span>GPU {(gpuBytes / 1024).toFixed(1)} KiB</span>
              </>
            ) : null}
          </div>
        ) : (
          <span className="flex items-center gap-1">
            {!webglActive ? (
              <>
                <AlertTriangleIcon className="size-3 text-amber-400" />
                WebGL2 不可用
              </>
            ) : (
              "WebGL2 就绪 · LPS mm"
            )}
          </span>
        )}
        <span data-testid="surface-3d-orbit-readout">
          az {cameraOrbit.azimuthRad.toFixed(2)} · el{" "}
          {cameraOrbit.elevationRad.toFixed(2)} · ×{cameraOrbit.zoomFactor.toFixed(2)}
        </span>
      </div>
    </div>
  )
}
