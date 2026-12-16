import * as React from "react"
import {
  AlertTriangleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EyeIcon,
  EyeOffIcon,
  LayersIcon,
  RefreshCwIcon,
} from "lucide-react"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  formatArtifactRef,
  formatSpacingMm,
  isAbortError,
  toStudioDiagnosticError,
} from "@/lib/studio-core"
import type {
  StudioDiagnosticError,
  StudioSegmentationSummary,
  StudioStudyItem,
} from "@/lib/studio-types"

const WINDOW_PRESETS = [
  { id: "abdomen", label: "腹部 / 肝脏", width: 400, level: 40 },
  { id: "liver-narrow", label: "肝脏精细", width: 150, level: 30 },
  { id: "lung", label: "肺窗", width: 1500, level: -600 },
  { id: "bone", label: "骨窗", width: 1800, level: 400 },
] as const

const SEGMENT_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [217, 119, 87], // clay terracotta (Liver)
  [255, 203, 90], // amber gold (Tumor / Lesion)
  [44, 248, 204], // cyan teal (Vessels)
  [124, 179, 255], // sky blue
  [226, 134, 255], // violet
]

export interface MedicalSliceCanvasProps {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly study: StudioStudyItem
  readonly activeSegmentation: StudioSegmentationSummary | null
  readonly sliceIndex: number
  readonly onSliceChange: (nextSlice: number) => void
  readonly onReturnToProject: () => void
  readonly onSliceLoaded?: (info: {
    readonly projectId: string
    readonly volumeId: string
    readonly sliceIndex: number
    readonly width: number
    readonly height: number
  }) => void
}

export function MedicalSliceCanvas({
  client,
  workspaceId,
  study,
  activeSegmentation,
  sliceIndex,
  onSliceChange,
  onReturnToProject,
  onSliceLoaded,
}: MedicalSliceCanvasProps) {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const requestGenRef = React.useRef(0)
  const abortRef = React.useRef<AbortController | null>(null)

  const [presetId, setPresetId] = React.useState<string>("abdomen")
  const [showOverlay, setShowOverlay] = React.useState(true)
  const [retryTick, setRetryTick] = React.useState(0)
  const [loadState, setLoadState] = React.useState<{
    readonly requestKey: string
    readonly error: StudioDiagnosticError | null
    readonly meta: {
      readonly projectId: string
      readonly volumeId: string
      readonly revision: number
      readonly sliceIndex: number
      readonly width: number
      readonly height: number
      readonly sliceOriginLPS: readonly [number, number, number]
      readonly overlayNonZeroCount: number
    } | null
  }>({
    requestKey: "",
    error: null,
    meta: null,
  })

  const preset =
    WINDOW_PRESETS.find((item) => item.id === presetId) ?? WINDOW_PRESETS[0]

  const clampedSlice = Math.min(
    Math.max(0, Math.trunc(sliceIndex)),
    Math.max(0, study.sliceCount - 1),
  )

  const currentRequestKey = `${study.projectId}:${study.volumeRef.id}@${study.volumeRef.revision}:${clampedSlice}:${preset.id}:${showOverlay ? "ov" : "no"}:${activeSegmentation?.ref.id ?? "none"}@${activeSegmentation?.ref.revision ?? 0}:${retryTick}`
  const isLoading = loadState.requestKey !== currentRequestKey
  const error = isLoading ? null : loadState.error
  const loadedMeta = isLoading ? null : loadState.meta

  React.useEffect(() => {
    const gen = ++requestGenRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    const projectClient = client.projects.open(study.projectId, { workspaceId })

    const run = async () => {
      try {
        const sliceData = await projectClient.volumes.readAxialSlice(
          study.volumeRef.id,
          study.volumeRef.revision,
          clampedSlice,
          { signal: controller.signal },
        )

        if (gen !== requestGenRef.current || controller.signal.aborted) return

        const overlayMasks: Array<{
          readonly color: readonly [number, number, number]
          readonly mask: Uint8Array
        }> = []
        let overlayNonZeroCount = 0

        if (showOverlay && activeSegmentation && activeSegmentation.segments.length > 0) {
          const segmentsToLoad = activeSegmentation.segments.slice(0, 6)
          const loaded = await Promise.all(
            segmentsToLoad.map(async (seg, idx) => {
              try {
                const res = await projectClient.segmentations.readMask(
                  activeSegmentation.ref.id,
                  activeSegmentation.ref.revision,
                  {
                    segmentId: seg.segmentId,
                    zSlice: clampedSlice,
                    signal: controller.signal,
                  },
                )
                return {
                  color: SEGMENT_PALETTE[idx % SEGMENT_PALETTE.length],
                  nonEmptyVoxelCount: res.nonEmptyVoxelCount,
                  mask: res.empty ? null : res.unpackSlice(0),
                }
              } catch (segErr) {
                if (isAbortError(segErr)) throw segErr
                return null
              }
            }),
          )

          if (gen !== requestGenRef.current || controller.signal.aborted) return

          for (const item of loaded) {
            if (item && item.mask) {
              overlayMasks.push({ color: item.color, mask: item.mask })
              overlayNonZeroCount += item.nonEmptyVoxelCount
            }
          }
        }

        if (gen !== requestGenRef.current || controller.signal.aborted) return

        const canvas = canvasRef.current
        if (canvas) {
          canvas.width = sliceData.width
          canvas.height = sliceData.height
          const ctx = canvas.getContext("2d")
          if (ctx) {
            const imgData = ctx.createImageData(sliceData.width, sliceData.height)
            const rgba = imgData.data
            const hu = sliceData.huFloat32
            const low = preset.level - preset.width / 2
            const invWidth = 255 / Math.max(1, preset.width)

            for (let i = 0; i < hu.length; i += 1) {
              const raw = (hu[i] - low) * invWidth
              const v = raw <= 0 ? 0 : raw >= 255 ? 255 : raw | 0
              const p = i * 4
              rgba[p] = v
              rgba[p + 1] = v
              rgba[p + 2] = v
              rgba[p + 3] = 255
            }

            const alpha = 0.42
            const invAlpha = 1 - alpha
            for (const layer of overlayMasks) {
              const [r, g, b] = layer.color
              const mask = layer.mask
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

            ctx.putImageData(imgData, 0, 0)
          }
        }

        setLoadState({
          requestKey: currentRequestKey,
          error: null,
          meta: {
            projectId: study.projectId,
            volumeId: study.volumeRef.id,
            revision: study.volumeRef.revision,
            sliceIndex: clampedSlice,
            width: sliceData.width,
            height: sliceData.height,
            sliceOriginLPS: sliceData.sliceOriginLPS,
            overlayNonZeroCount,
          },
        })
        onSliceLoaded?.({
          projectId: study.projectId,
          volumeId: study.volumeRef.id,
          sliceIndex: clampedSlice,
          width: sliceData.width,
          height: sliceData.height,
        })
      } catch (err) {
        if (gen !== requestGenRef.current || controller.signal.aborted || isAbortError(err)) {
          return
        }
        setLoadState({
          requestKey: currentRequestKey,
          error: toStudioDiagnosticError(err, "无法从 Core 读取当前轴位切片。"),
          meta: null,
        })
      }
    }

    void run()

    return () => {
      controller.abort()
    }
  }, [
    client,
    workspaceId,
    study.projectId,
    study.volumeRef.id,
    study.volumeRef.revision,
    activeSegmentation,
    clampedSlice,
    preset.width,
    preset.level,
    showOverlay,
    currentRequestKey,
    onSliceLoaded,
  ])

  return (
    <div
      className="flex min-h-[460px] flex-1 flex-col overflow-hidden rounded-xl border border-medical-canvas-border bg-medical-canvas text-medical-canvas-fg"
      data-testid="medical-canvas"
      data-project-id={study.projectId}
      data-volume-id={study.volumeRef.id}
    >
      {/* Top medical viewport overlay toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-medical-canvas-border bg-medical-canvas-elevated px-3.5 py-2 text-xs">
        <div className="flex items-center gap-2">
          <span className="inline-block size-2 rounded-xs bg-brand-clay" />
          <span className="font-medium tracking-wide">AXIAL · 轴位</span>
          <span className="font-mono text-medical-canvas-muted" data-testid="canvas-source-ref">
            {formatArtifactRef(study.volumeRef)}
          </span>
          {loadedMeta ? (
            <span className="font-mono text-medical-canvas-muted" data-testid="canvas-loaded-scope">
              · {loadedMeta.width}×{loadedMeta.height}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {WINDOW_PRESETS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setPresetId(item.id)}
              className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                preset.id === item.id
                  ? "bg-brand-clay text-white"
                  : "bg-white/5 text-medical-canvas-muted hover:bg-white/10 hover:text-medical-canvas-fg"
              }`}
            >
              {item.label}
            </button>
          ))}
          {activeSegmentation ? (
            <button
              type="button"
              onClick={() => setShowOverlay((v) => !v)}
              data-testid="canvas-toggle-overlay"
              className="ml-1 inline-flex items-center gap-1 rounded-md border border-medical-canvas-border bg-white/5 px-2 py-1 text-[11px] font-medium text-medical-canvas-fg hover:bg-white/10"
            >
              {showOverlay ? <EyeIcon className="size-3.5" /> : <EyeOffIcon className="size-3.5" />}
              分割叠加
            </button>
          ) : null}
        </div>
      </div>

      {/* Central neutral dark medical canvas */}
      <div className="relative flex flex-1 items-center justify-center bg-medical-canvas p-4">
        <canvas
          ref={canvasRef}
          data-testid="axial-slice-canvas"
          aria-label={`${study.name} 轴位切片 ${clampedSlice + 1}`}
          className="max-h-[520px] max-w-full rounded-sm object-contain"
        />

        {/* Top-left HUD */}
        <div className="pointer-events-none absolute top-3 left-3 flex flex-col gap-0.5 rounded-md bg-black/55 px-2.5 py-1.5 font-mono text-[11px] text-medical-canvas-fg">
          <div>
            W/L: {preset.width} / {preset.level} HU
          </div>
          <div className="text-medical-canvas-muted">
            间距: {formatSpacingMm(study.spacingMm)}
          </div>
          {loadedMeta ? (
            <div className="text-medical-canvas-muted">
              LPS Z: {loadedMeta.sliceOriginLPS[2].toFixed(2)} mm
            </div>
          ) : null}
        </div>

        {/* Top-right HUD */}
        <div className="pointer-events-none absolute top-3 right-3 flex items-center gap-1.5">
          {activeSegmentation ? (
            <Badge variant="secondary" className="bg-black/60 text-medical-canvas-fg">
              <LayersIcon className="size-3" />
              {activeSegmentation.segmentCount} 分割对象
              {loadedMeta && loadedMeta.overlayNonZeroCount > 0
                ? ` · 当前层 ${loadedMeta.overlayNonZeroCount.toLocaleString()} 体素`
                : ""}
            </Badge>
          ) : null}
        </div>

        {/* Loading overlay */}
        {isLoading ? (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-medical-canvas/75"
            data-testid="canvas-loading"
          >
            <RefreshCwIcon className="size-5 animate-spin text-brand-clay" />
            <span className="text-xs text-medical-canvas-muted">
              正在从 Core 读取第 {clampedSlice + 1} / {study.sliceCount} 层真实切片…
            </span>
          </div>
        ) : null}

        {/* Failure overlay with explicit Retry & Return to Project */}
        {error ? (
          <div
            className="absolute inset-0 flex items-center justify-center bg-medical-canvas/90 p-6"
            data-testid="canvas-error"
          >
            <Alert variant="destructive" className="max-w-md bg-background text-foreground">
              <div className="flex items-center gap-2">
                <AlertTriangleIcon className="size-4 text-destructive" />
                <AlertTitle>切片读取失败 ({error.code})</AlertTitle>
              </div>
              <AlertDescription className="mt-1">{error.message}</AlertDescription>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setRetryTick((tick) => tick + 1)}
                  data-testid="canvas-retry-btn"
                >
                  <RefreshCwIcon data-icon="inline-start" />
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
        ) : null}
      </div>

      {/* Bottom axial slice navigation bar */}
      <div className="flex items-center gap-3 border-t border-medical-canvas-border bg-medical-canvas-elevated px-4 py-2.5 text-xs">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={clampedSlice <= 0}
          aria-label="上一层"
          data-testid="slice-prev-btn"
          className="text-medical-canvas-fg hover:bg-white/10 hover:text-white"
          onClick={() => onSliceChange(Math.max(0, clampedSlice - 1))}
        >
          <ChevronLeftIcon />
        </Button>

        <input
          type="range"
          min={0}
          max={Math.max(0, study.sliceCount - 1)}
          value={clampedSlice}
          aria-label="轴位切片层号"
          data-testid="slice-slider"
          onChange={(event) => onSliceChange(Number(event.target.value))}
          className="h-1.5 flex-1 cursor-pointer accent-brand-clay"
        />

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={clampedSlice >= study.sliceCount - 1}
          aria-label="下一层"
          data-testid="slice-next-btn"
          className="text-medical-canvas-fg hover:bg-white/10 hover:text-white"
          onClick={() =>
            onSliceChange(Math.min(study.sliceCount - 1, clampedSlice + 1))
          }
        >
          <ChevronRightIcon />
        </Button>

        <span
          className="min-w-[108px] text-right font-mono text-medical-canvas-fg"
          data-testid="slice-indicator"
        >
          层 {clampedSlice + 1} / {study.sliceCount}
        </span>
      </div>
    </div>
  )
}
