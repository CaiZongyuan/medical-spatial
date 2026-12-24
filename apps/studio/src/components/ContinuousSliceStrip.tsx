import * as React from "react"
import type { ArtifactRef } from "@medical-spatial/contracts"
import {
  type MprPlane,
  computeContinuousStripIndices,
  describePlaneGeometry,
} from "@/lib/studio-mpr-geometry"
import type { StudioVolumeStore } from "@/lib/studio-volume-store"

export interface StripSegmentLayer {
  readonly segmentId: string
  readonly visible: boolean
  readonly opacity: number
  readonly colorRgb: readonly [number, number, number]
}

export interface ContinuousSliceStripProps {
  readonly store: StudioVolumeStore
  readonly plane: MprPlane
  readonly currentSlice: number
  readonly sliceCount: number
  readonly windowWidth: number
  readonly windowLevel: number
  readonly segmentationRef: ArtifactRef | null
  readonly segmentLayers: readonly StripSegmentLayer[]
  readonly showOverlay: boolean
  readonly storeRevision: number
  readonly onSelectSlice: (sliceIndex: number) => void
}

function StripTile({
  store,
  plane,
  sliceIndex,
  offset,
  isCurrent,
  windowWidth,
  windowLevel,
  segmentationRef,
  segmentLayers,
  showOverlay,
  storeRevision,
  onSelect,
}: {
  readonly store: StudioVolumeStore
  readonly plane: MprPlane
  readonly sliceIndex: number | null
  readonly offset: number
  readonly isCurrent: boolean
  readonly windowWidth: number
  readonly windowLevel: number
  readonly segmentationRef: ArtifactRef | null
  readonly segmentLayers: readonly StripSegmentLayer[]
  readonly showOverlay: boolean
  readonly storeRevision: number
  readonly onSelect: (sliceIndex: number) => void
}) {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const planeDesc = React.useMemo(
    () => describePlaneGeometry(store.grid, plane),
    [store.grid, plane],
  )

  // Ensure neighboring axial slices & visible masks are fetched when entering strip view
  React.useEffect(() => {
    if (sliceIndex === null) return
    if (plane === "axial") {
      void store.ensureAxialSlice(sliceIndex)
      if (showOverlay && segmentationRef) {
        for (const layer of segmentLayers) {
          if (layer.visible) {
            void store.ensureAxialMaskSlice(segmentationRef, layer.segmentId, sliceIndex)
          }
        }
      }
    }
  }, [store, plane, sliceIndex, showOverlay, segmentationRef, segmentLayers])

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || sliceIndex === null) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    const hu = store.extractPlaneHu(plane, sliceIndex)
    const w = planeDesc.width
    const h = planeDesc.height
    canvas.width = w
    canvas.height = h

    if (!hu) {
      ctx.fillStyle = "#0b0d11"
      ctx.fillRect(0, 0, w, h)
      return
    }

    const img = ctx.createImageData(w, h)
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

    if (showOverlay && segmentationRef) {
      for (const layer of segmentLayers) {
        if (!layer.visible || layer.opacity <= 0) continue
        const mask = store.extractPlaneMask(
          segmentationRef,
          layer.segmentId,
          plane,
          sliceIndex,
        )
        if (!mask) continue
        const [r, g, b] = layer.colorRgb
        const alpha = Math.max(0.1, Math.min(0.9, layer.opacity))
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
    }

    ctx.putImageData(img, 0, 0)
  }, [
    store,
    plane,
    planeDesc.width,
    planeDesc.height,
    sliceIndex,
    windowWidth,
    windowLevel,
    segmentationRef,
    segmentLayers,
    showOverlay,
    storeRevision,
  ])

  const offsetText = offset === 0 ? "当前层" : offset > 0 ? `+${offset}` : `${offset}`

  if (sliceIndex === null) {
    return (
      <div
        className="flex h-[88px] flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-medical-canvas-border bg-black/25 text-[11px] text-medical-canvas-muted"
        data-testid={`slice-strip-empty-${offset}`}
      >
        <span>超出范围</span>
        <span className="font-mono text-[10px] opacity-60">{offsetText}</span>
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={() => onSelect(sliceIndex)}
      data-testid={`slice-strip-tile-${sliceIndex}`}
      data-strip-offset={String(offset)}
      data-active={isCurrent ? "true" : "false"}
      aria-pressed={isCurrent}
      aria-label={`切换到第 ${sliceIndex + 1} 层 (${offsetText})`}
      className={`group relative flex h-[88px] flex-1 flex-col overflow-hidden rounded-lg border bg-[#090b0f] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-clay ${
        isCurrent
          ? "border-brand-clay ring-1 ring-brand-clay"
          : "border-medical-canvas-border hover:border-white/35"
      }`}
    >
      <canvas
        ref={canvasRef}
        className="h-full w-full object-contain"
      />
      <div className="pointer-events-none absolute inset-x-1 bottom-1 flex items-center justify-between rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-medical-canvas-fg">
        <span>#{sliceIndex + 1}</span>
        <span className={isCurrent ? "font-semibold text-brand-clay" : "text-medical-canvas-muted"}>
          {offsetText}
        </span>
      </div>
    </button>
  )
}

export function ContinuousSliceStrip({
  store,
  plane,
  currentSlice,
  sliceCount,
  windowWidth,
  windowLevel,
  segmentationRef,
  segmentLayers,
  showOverlay,
  storeRevision,
  onSelectSlice,
}: ContinuousSliceStripProps) {
  const indices = React.useMemo(
    () => computeContinuousStripIndices(currentSlice, sliceCount, 2),
    [currentSlice, sliceCount],
  )

  return (
    <div
      className="flex flex-col gap-1.5 border-t border-medical-canvas-border bg-medical-canvas-elevated px-3 py-2"
      data-testid="continuous-slice-strip"
      data-plane={plane}
      data-center-slice={String(currentSlice)}
    >
      <div className="flex items-center justify-between text-[11px] text-medical-canvas-muted">
        <span className="font-medium text-medical-canvas-fg">
          连续切片带 ({Math.max(1, currentSlice - 1)}–{Math.min(sliceCount, currentSlice + 3)} 层 · z-2 至 z+2)
        </span>
        <span className="font-mono">
          点击任意相邻层快速切换并延续当前草稿
        </span>
      </div>
      <div className="flex items-center gap-2">
        {indices.map((sliceIdx, i) => {
          const offset = i - 2
          return (
            <StripTile
              key={`offset-${offset}`}
              store={store}
              plane={plane}
              sliceIndex={sliceIdx}
              offset={offset}
              isCurrent={sliceIdx === currentSlice}
              windowWidth={windowWidth}
              windowLevel={windowLevel}
              segmentationRef={segmentationRef}
              segmentLayers={segmentLayers}
              showOverlay={showOverlay}
              storeRevision={storeRevision}
              onSelect={onSelectSlice}
            />
          )
        })}
      </div>
    </div>
  )
}
