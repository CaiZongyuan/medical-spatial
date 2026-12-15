import {
  type ArtifactRef,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  DEFAULT_WINDOW_LEVEL_PRESETS,
  type FirstFrameEvent,
  type MprPlane,
  type MprReadyEvent,
  type PlaneLandmarkProbe,
  type ViewerController,
  type ViewerDataSource,
  type ViewerState,
  type VolumeDataIntegritySummary,
  mountViewer,
} from "@medical-spatial/imaging"
import { createClient } from "@medical-spatial/sdk"
import {
  createCoreViewerDataSource,
  createSyntheticViewerDataSource,
} from "./core-data-source.js"

export interface MprHostConnectionConfig {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly sessionToken?: string
  readonly token?: string
  readonly origin?: string
  readonly volumeRef?: ArtifactRef | null
  readonly segmentationRef?: ArtifactRef | null
  readonly landmarkVoxel?: readonly [number, number, number]
  readonly initialSliceIndex?: number
  readonly hydrateMpr?: boolean
  readonly enableBatchRangeHydration?: boolean
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly fetchImpl?: typeof globalThis.fetch
}

export interface MountMprHostViewOptions {
  readonly initialConfig?: Partial<MprHostConnectionConfig>
  readonly sourceMode?: "core" | "synthetic"
  readonly autoOpen?: boolean
  readonly onFirstFrame?: (event: FirstFrameEvent) => void
  readonly onMprReady?: (event: MprReadyEvent) => void
  readonly onStateChange?: (state: ViewerState | null) => void
}

export interface MprHostViewHandle {
  openCore(
    override?: Partial<MprHostConnectionConfig>,
  ): Promise<ViewerState | null>
  openSynthetic(options?: {
    readonly sliceDelayMs?: number
    readonly hydrateMpr?: boolean
    readonly initialCrosshairVoxel?: readonly [number, number, number]
  }): Promise<ViewerState | null>
  openWithDataSource(
    dataSource: ViewerDataSource,
    volumeRef: ArtifactRef,
    options?: {
      readonly segmentationRef?: ArtifactRef | null
      readonly initialCrosshairVoxel?: readonly [number, number, number]
      readonly initialSliceIndex?: number
      readonly hydrateMpr?: boolean
      readonly waitForMpr?: boolean
    },
  ): Promise<ViewerState | null>
  whenMprReady(): Promise<MprReadyEvent>
  getViewer(): ViewerController | null
  getState(): ViewerState | null
  getFirstFrameEvents(): readonly FirstFrameEvent[]
  getMprReadyEvents(): readonly MprReadyEvent[]
  probePlaneLandmarks(): Record<MprPlane, PlaneLandmarkProbe> | null
  getDataIntegrityDigest(): VolumeDataIntegritySummary | null
  abortHostSignal(): void
  unmount(): void
  dispose(): void
}

function rgbToHex(rgb: readonly [number, number, number]): string {
  return `#${rgb
    .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0"))
    .join("")}`
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "")
  if (clean.length !== 6) return [255, 86, 102]
  return [
    Number.parseInt(clean.slice(0, 2), 16) || 0,
    Number.parseInt(clean.slice(2, 4), 16) || 0,
    Number.parseInt(clean.slice(4, 6), 16) || 0,
  ]
}

function formatRef(ref: ArtifactRef | null | undefined): string {
  return ref ? `${ref.id}@${ref.revision}` : "none"
}

export function mountMprHostView(
  container: HTMLElement,
  options: MountMprHostViewOptions = {},
): MprHostViewHandle {
  const lifecycleAbort = new AbortController()
  const listenerOpts = { signal: lifecycleAbort.signal }

  let hostAbort: AbortController | null = null
  let viewer: ViewerController | null = null
  let lastState: ViewerState | null = null
  let disposed = false
  const firstFrameEvents: FirstFrameEvent[] = []
  const mprReadyEvents: MprReadyEvent[] = []

  const root = document.createElement("div")
  root.className = "ms-core-host ms-mpr-host"
  root.setAttribute("data-testid", "ms-mpr-host")

  // 1. Status & Lifecycle Timing Banner
  const banner = document.createElement("div")
  banner.className = "ms-quant-banner ms-core-loading"
  banner.setAttribute("data-testid", "mpr-status-banner")
  banner.setAttribute("data-stage", "idle")
  banner.setAttribute("data-interactive", "false")
  banner.textContent =
    "IDLE · Pure-vanilla 3-Plane MPR Host (injects authorized dataSource, AbortSignal, and DOM container)"

  // 2. Connection & Source Card
  const connCard = document.createElement("section")
  connCard.className = "ms-card"
  const connHeading = document.createElement("h2")
  connHeading.textContent =
    "M2 Native Host Source (First-Frame Axial -> Shared-Volume 3-Plane MPR)"

  const connGrid = document.createElement("div")
  connGrid.className = "ms-core-conn-grid"

  const makeInput = (
    labelText: string,
    testId: string,
    initialValue: string,
    inputType: "text" | "password" = "text",
  ): HTMLInputElement => {
    const wrap = document.createElement("label")
    wrap.className = "ms-control-row"
    wrap.textContent = labelText
    const input = document.createElement("input")
    input.type = inputType
    input.value = initialValue
    input.setAttribute("data-testid", testId)
    wrap.append(input)
    connGrid.append(wrap)
    return input
  }

  const baseUrlInput = makeInput(
    "Core Base URL",
    "mpr-input-base-url",
    options.initialConfig?.baseUrl ?? "http://127.0.0.1:45101",
  )
  const workspaceInput = makeInput(
    "Workspace ID",
    "mpr-input-workspace-id",
    options.initialConfig?.workspaceId ?? "",
  )
  const projectInput = makeInput(
    "Project ID",
    "mpr-input-project-id",
    options.initialConfig?.projectId ?? "",
  )
  const sessionInput = makeInput(
    "Browser Session Token",
    "mpr-input-session-token",
    options.initialConfig?.sessionToken ?? "",
    "password",
  )

  const connActions = document.createElement("div")
  connActions.className = "ms-core-actions"

  const connectBtn = document.createElement("button")
  connectBtn.type = "button"
  connectBtn.textContent = "Open Core MPR"
  connectBtn.setAttribute("data-testid", "mpr-open-core-btn")

  const syntheticBtn = document.createElement("button")
  syntheticBtn.type = "button"
  syntheticBtn.textContent = "Open Synthetic Phantom"
  syntheticBtn.setAttribute("data-testid", "mpr-open-synthetic-btn")

  const abortBtn = document.createElement("button")
  abortBtn.type = "button"
  abortBtn.textContent = "Abort Signal"
  abortBtn.setAttribute("data-testid", "mpr-abort-btn")

  const layoutBtn = document.createElement("button")
  layoutBtn.type = "button"
  layoutBtn.textContent = "Toggle Axial / 3-Plane"
  layoutBtn.setAttribute("data-testid", "mpr-layout-btn")

  connActions.append(connectBtn, syntheticBtn, abortBtn, layoutBtn)
  connCard.append(connHeading, connGrid, connActions)

  // 3. Main Workspace: Viewer Container + Inspector Sidebar
  const mainGrid = document.createElement("div")
  mainGrid.className = "ms-mpr-main-grid"

  const viewerCard = document.createElement("section")
  viewerCard.className = "ms-card"
  const viewerHeading = document.createElement("h2")
  viewerHeading.textContent =
    "Linked Orthogonal MPR Viewports (Single Shared Volume)"

  const viewerMountContainer = document.createElement("div")
  viewerMountContainer.className = "ms-mpr-viewer-target"
  viewerMountContainer.setAttribute("data-testid", "mpr-viewer-container")

  const sliceBar = document.createElement("div")
  sliceBar.className = "ms-mpr-slice-bar"

  const makePlaneSlider = (plane: MprPlane, labelPrefix: string) => {
    const wrap = document.createElement("label")
    wrap.className = "ms-control-row"
    const span = document.createElement("span")
    span.setAttribute("data-testid", `mpr-slider-label-${plane}`)
    span.textContent = `${labelPrefix}: -`
    const input = document.createElement("input")
    input.type = "range"
    input.min = "0"
    input.max = "0"
    input.value = "0"
    input.setAttribute("data-testid", `mpr-slider-${plane}`)
    wrap.append(span, input)
    sliceBar.append(wrap)
    return { span, input }
  }

  const sliders = {
    axial: makePlaneSlider("axial", "Axial Z"),
    coronal: makePlaneSlider("coronal", "Coronal Y"),
    sagittal: makePlaneSlider("sagittal", "Sagittal X"),
  }

  viewerCard.append(viewerHeading, viewerMountContainer, sliceBar)

  // Inspector Sidebar
  const sidebar = document.createElement("aside")
  sidebar.className = "ms-inspector"

  const makeDlCard = (
    title: string,
    testId: string,
    entries: ReadonlyArray<readonly [string, string]>,
  ) => {
    const card = document.createElement("section")
    card.className = "ms-card"
    card.setAttribute("data-testid", testId)
    const h2 = document.createElement("h2")
    h2.textContent = title
    const dl = document.createElement("dl")
    dl.className = "ms-readout-dl"
    const fields: Record<string, HTMLElement> = {}
    for (const [label, id] of entries) {
      const dt = document.createElement("dt")
      dt.textContent = label
      const dd = document.createElement("dd")
      dd.setAttribute("data-testid", id)
      dd.textContent = "-"
      dl.append(dt, dd)
      fields[id] = dd
    }
    card.append(h2, dl)
    return { card, fields }
  }

  // Timing & Stage Card
  const timingCard = makeDlCard("First-Frame & MPR Telemetry", "mpr-timing-card", [
    ["Lifecycle Stage", "mpr-stage"],
    ["Interactive", "mpr-interactive"],
    ["First Frame", "mpr-first-frame"],
    ["Full 3-Plane MPR", "mpr-full-mpr"],
    ["Shared Volumes", "mpr-shared-volumes"],
    ["Render Mode", "mpr-render-mode"],
    ["Fetch Scheduler", "mpr-fetch-metrics"],
  ])

  // Linked Crosshair & 3-Plane Parity Card
  const crosshairCard = makeDlCard(
    "Linked Crosshair & 3-Plane Parity",
    "mpr-crosshair-card",
    [
      ["Pinned Refs", "mpr-pinned-refs"],
      ["Voxel [x, y, z]", "mpr-voxel-xyz"],
      ["World LPS (mm)", "mpr-world-lps"],
      ["Calibrated HU", "mpr-hu"],
      ["Plane Indices", "mpr-plane-indices"],
      ["Orientations", "mpr-orientations"],
      ["Hit Segments", "mpr-hit-segments"],
    ],
  )

  const lmJumpRow = document.createElement("div")
  lmJumpRow.className = "ms-core-lm-jump"
  const lmInput = document.createElement("input")
  lmInput.type = "text"
  lmInput.value = (options.initialConfig?.landmarkVoxel ?? [124, 167, 87]).join(
    ",",
  )
  lmInput.setAttribute("data-testid", "mpr-landmark-input")
  const lmJumpBtn = document.createElement("button")
  lmJumpBtn.type = "button"
  lmJumpBtn.textContent = "Jump Voxel"
  lmJumpBtn.setAttribute("data-testid", "mpr-landmark-jump-btn")
  lmJumpRow.append(lmInput, lmJumpBtn)
  crosshairCard.card.append(lmJumpRow)

  // View Transform Controls Card (W/L, Zoom, Pan)
  const viewCard = document.createElement("section")
  viewCard.className = "ms-card"
  viewCard.setAttribute("data-testid", "mpr-view-controls")
  const viewH2 = document.createElement("h2")
  viewH2.textContent = "Non-Mutating View Controls (W/L · Zoom · Pan)"

  const wlSelect = document.createElement("select")
  wlSelect.setAttribute("data-testid", "mpr-wl-select")
  for (const preset of DEFAULT_WINDOW_LEVEL_PRESETS) {
    const opt = document.createElement("option")
    opt.value = preset.id
    opt.textContent = preset.label
    if (preset.id === "soft-tissue") opt.selected = true
    wlSelect.append(opt)
  }

  const transformRow = document.createElement("div")
  transformRow.className = "ms-core-actions"
  const zoomOutBtn = document.createElement("button")
  zoomOutBtn.type = "button"
  zoomOutBtn.textContent = "Zoom -"
  zoomOutBtn.setAttribute("data-testid", "mpr-zoom-out-btn")
  const zoomInBtn = document.createElement("button")
  zoomInBtn.type = "button"
  zoomInBtn.textContent = "Zoom +"
  zoomInBtn.setAttribute("data-testid", "mpr-zoom-in-btn")
  const panBtn = document.createElement("button")
  panBtn.type = "button"
  panBtn.textContent = "Pan (+16,-12)"
  panBtn.setAttribute("data-testid", "mpr-pan-btn")
  const resetViewBtn = document.createElement("button")
  resetViewBtn.type = "button"
  resetViewBtn.textContent = "Reset View"
  resetViewBtn.setAttribute("data-testid", "mpr-reset-view-btn")
  transformRow.append(zoomOutBtn, zoomInBtn, panBtn, resetViewBtn)

  const transformReadout = document.createElement("div")
  transformReadout.className = "ms-seg-metrics"
  transformReadout.setAttribute("data-testid", "mpr-transform-readout")
  transformReadout.textContent = "W/L=400/40 · Zoom=1.00x · Pan=[0,0]"

  viewCard.append(viewH2, wlSelect, transformRow, transformReadout)

  // Overlapping Segments Control Card
  const segCard = document.createElement("section")
  segCard.className = "ms-card"
  segCard.setAttribute("data-testid", "mpr-segments-card")
  const segH2 = document.createElement("h2")
  segH2.textContent =
    "Overlapping Segments (Independent Visibility · Color · Opacity · Selection)"
  const segList = document.createElement("div")
  segList.className = "ms-segments-list"
  segList.setAttribute("data-testid", "mpr-segments-list")
  segCard.append(segH2, segList)

  interface SegmentRowDom {
    readonly row: HTMLDivElement
    readonly cb: HTMLInputElement
    readonly title: HTMLElement
    readonly selectBtn: HTMLButtonElement
    readonly colorInput: HTMLInputElement
    readonly opacityInput: HTMLInputElement
    readonly opSpan: HTMLSpanElement
    readonly metrics: HTMLDivElement
  }
  const segmentRowDomById = new Map<string, SegmentRowDom>()
  let renderedSegmentIdsKey = ""

  sidebar.append(timingCard.card, crosshairCard.card, viewCard, segCard)
  mainGrid.append(viewerCard, sidebar)
  root.append(banner, connCard, mainGrid)
  container.replaceChildren(root)

  const renderStateToDom = (state: ViewerState | null, errorMsg?: string) => {
    if (disposed) return
    lastState = state

    if (errorMsg) {
      banner.className = "ms-quant-banner ms-quant-blocked"
      banner.setAttribute("data-stage", "error")
      banner.setAttribute("data-interactive", "false")
      banner.textContent = `ERROR · ${sanitizePublicMessage(errorMsg, "Viewer error.")}`
      options.onStateChange?.(state)
      return
    }

    if (!state) {
      banner.className = "ms-quant-banner ms-core-loading"
      banner.setAttribute("data-stage", "idle")
      banner.setAttribute("data-interactive", "false")
      banner.textContent = "IDLE · Ready to mount ViewerController"
      options.onStateChange?.(null)
      return
    }

    banner.setAttribute("data-stage", state.stage)
    banner.setAttribute("data-interactive", String(state.interactive))
    if (state.stage === "mpr-ready") {
      banner.className = "ms-quant-banner ms-quant-ready"
      banner.textContent = `MPR READY · INTERACTIVE · First Frame ${state.firstFrameMs ?? "-"} ms (count=${state.firstFrameCount}) · Full 3-Plane MPR ${state.mprReadyMs ?? "-"} ms · Shared Volumes=${state.telemetry.cachedVolumeCount}`
    } else if (state.stage === "first-frame-ready" || state.stage === "hydrating-mpr") {
      banner.className = "ms-quant-banner ms-core-loading"
      banner.textContent = `${state.stage.toUpperCase()} · INTERACTIVE · First Frame ${state.firstFrameMs ?? "-"} ms · Hydrated ${state.telemetry.hydratedSliceCount}/${state.telemetry.totalSliceCount} slices`
    } else if (state.stage === "error") {
      banner.className = "ms-quant-banner ms-quant-blocked"
      banner.textContent = `ERROR [${state.lastError?.code ?? "ERROR"}]: ${sanitizePublicMessage(state.lastError?.message ?? "Viewer failed.", "Viewer failed.")}`
    } else if (state.stage === "disposed") {
      banner.className = "ms-quant-banner ms-core-loading"
      banner.textContent = "DISPOSED · Caches & DOM cleanly released (0 volumes)"
    } else {
      banner.className = "ms-quant-banner ms-core-loading"
      banner.textContent = `LOADING FIRST AXIAL FRAME · ${formatRef(state.volumeRef)}`
    }

    // Timing & telemetry
    timingCard.fields["mpr-stage"].textContent = state.stage
    timingCard.fields["mpr-interactive"].textContent = state.interactive
      ? "YES (interactive)"
      : "NO"
    timingCard.fields["mpr-first-frame"].textContent =
      state.firstFrameMs !== null
        ? `${state.firstFrameMs.toFixed(2)} ms (fired ${state.firstFrameCount}x)`
        : `pending (fired ${state.firstFrameCount}x)`
    timingCard.fields["mpr-full-mpr"].textContent =
      state.mprReadyMs !== null
        ? `${state.mprReadyMs.toFixed(2)} ms (reused ${state.telemetry.reusedSliceCount} slice)`
        : `${state.telemetry.hydratedSliceCount}/${state.telemetry.totalSliceCount} slices`
    timingCard.fields["mpr-shared-volumes"].textContent =
      `cached=${state.telemetry.cachedVolumeCount} (cs=${state.telemetry.cornerstoneCachedVolumeCount}, shared=${state.telemetry.sharedVolumeCount})`
    timingCard.fields["mpr-render-mode"].textContent = state.telemetry.renderMode
    const fm = state.telemetry.fetchMetrics
    timingCard.fields["mpr-fetch-metrics"].textContent =
      `req=${fm.requestedCount} dedup=${fm.deduplicatedCount} abort=${fm.abortedCount} ok=${fm.completedCount} finalZ=${fm.finalDisplayedSlice ?? "-"}`

    // Crosshair & 3-plane parity
    crosshairCard.fields["mpr-pinned-refs"].textContent =
      `vol=${formatRef(state.volumeRef)} | seg=${formatRef(state.segmentationRef)}`
    const ch = state.crosshair
    if (ch) {
      crosshairCard.fields["mpr-voxel-xyz"].textContent = `[${ch.voxelXYZ.join(", ")}]`
      crosshairCard.fields["mpr-world-lps"].textContent =
        `[${ch.worldLPS[0].toFixed(3)}, ${ch.worldLPS[1].toFixed(3)}, ${ch.worldLPS[2].toFixed(3)}] mm`
      crosshairCard.fields["mpr-hu"].textContent =
        ch.hu !== null
          ? `${ch.hu} HU (raw=${ch.rawValue}, slope=${ch.rescaleSlope}, intercept=${ch.rescaleIntercept})`
          : "-"
      crosshairCard.fields["mpr-hit-segments"].textContent =
        ch.hitSegments.length > 0
          ? ch.hitSegments.map((s) => `#${s.segmentNumber} ${s.label}`).join(", ")
          : "(background)"
      lmInput.value = ch.voxelXYZ.join(",")
    } else {
      crosshairCard.fields["mpr-voxel-xyz"].textContent = "-"
      crosshairCard.fields["mpr-world-lps"].textContent = "-"
      crosshairCard.fields["mpr-hu"].textContent = "-"
      crosshairCard.fields["mpr-hit-segments"].textContent = "-"
    }

    crosshairCard.fields["mpr-plane-indices"].textContent =
      `Ax Z=${state.planes.axial.sliceIndex}/${Math.max(0, state.planes.axial.sliceCount - 1)} · Cor Y=${state.planes.coronal.sliceIndex}/${Math.max(0, state.planes.coronal.sliceCount - 1)} · Sag X=${state.planes.sagittal.sliceIndex}/${Math.max(0, state.planes.sagittal.sliceCount - 1)}`

    const axO = state.planes.axial.orientationLabels
    const coO = state.planes.coronal.orientationLabels
    const saO = state.planes.sagittal.orientationLabels
    crosshairCard.fields["mpr-orientations"].textContent =
      `Ax(${axO.top}/${axO.bottom}/${axO.left}/${axO.right}) Cor(${coO.top}/${coO.bottom}/${coO.left}/${coO.right}) Sag(${saO.top}/${saO.bottom}/${saO.left}/${saO.right})`

    // Plane sliders
    for (const plane of ["axial", "coronal", "sagittal"] as const) {
      const pStatus = state.planes[plane]
      const maxIdx = Math.max(0, pStatus.sliceCount - 1)
      sliders[plane].input.max = String(maxIdx)
      sliders[plane].input.value = String(pStatus.sliceIndex)
      sliders[plane].input.disabled = !pStatus.active
      const prefix =
        plane === "axial"
          ? "Axial Z"
          : plane === "coronal"
            ? "Coronal Y"
            : "Sagittal X"
      sliders[plane].span.textContent = `${prefix}: ${pStatus.sliceIndex}/${maxIdx}`
    }

    const axT = state.planes.axial.transform
    transformReadout.textContent = `W/L=${state.windowLevel.width}/${state.windowLevel.level} · Zoom=${axT.zoom.toFixed(2)}x · Pan=[${axT.pan[0]},${axT.pan[1]}]`
    if (
      DEFAULT_WINDOW_LEVEL_PRESETS.some(
        (p) => p.id === state.windowLevel.presetId,
      )
    ) {
      wlSelect.value = state.windowLevel.presetId
    }

    // Segments controls (update in-place when segment IDs match so active range/color drags stay intact)
    const nextIdsKey = state.segments.map((s) => s.segmentId).join("|")
    if (state.segments.length === 0) {
      if (renderedSegmentIdsKey !== "__empty__") {
        segmentRowDomById.clear()
        renderedSegmentIdsKey = "__empty__"
        const p = document.createElement("p")
        p.className = "ms-muted"
        p.textContent = "No segmentation loaded."
        segList.replaceChildren(p)
      }
    } else {
      if (renderedSegmentIdsKey !== nextIdsKey) {
        segmentRowDomById.clear()
        renderedSegmentIdsKey = nextIdsKey
        const rows: HTMLElement[] = []
        for (const seg of state.segments) {
          const segId = seg.segmentId
          const row = document.createElement("div")
          row.setAttribute("data-testid", `mpr-seg-row-${segId}`)

          const header = document.createElement("div")
          header.className = "ms-seg-header"

          const toggleLabel = document.createElement("label")
          toggleLabel.className = "ms-seg-toggle"
          const cb = document.createElement("input")
          cb.type = "checkbox"
          cb.setAttribute("data-testid", `mpr-seg-toggle-${segId}`)
          cb.addEventListener("change", () => {
            viewer?.setSegmentVisibility(segId, cb.checked)
          })

          const title = document.createElement("strong")
          toggleLabel.append(cb, title)

          const selectBtn = document.createElement("button")
          selectBtn.type = "button"
          selectBtn.className = "ms-lm-btn"
          selectBtn.setAttribute("data-testid", `mpr-seg-select-${segId}`)
          selectBtn.addEventListener("click", () => {
            const currentSelected = viewer?.snapshot().selectedSegmentId
            viewer?.setSelectedSegment(currentSelected === segId ? null : segId)
          })

          header.append(toggleLabel, selectBtn)

          const controls = document.createElement("div")
          controls.className = "ms-core-actions"

          const colorInput = document.createElement("input")
          colorInput.type = "color"
          colorInput.setAttribute("data-testid", `mpr-seg-color-${segId}`)
          colorInput.addEventListener("input", () => {
            viewer?.setSegmentColor(segId, hexToRgb(colorInput.value))
          })

          const opacityInput = document.createElement("input")
          opacityInput.type = "range"
          opacityInput.min = "0"
          opacityInput.max = "1"
          opacityInput.step = "0.05"
          opacityInput.setAttribute("data-testid", `mpr-seg-opacity-${segId}`)
          opacityInput.addEventListener("input", () => {
            viewer?.setSegmentOpacity(segId, Number(opacityInput.value))
          })

          const opSpan = document.createElement("span")
          opSpan.className = "ms-seg-metrics"

          controls.append(colorInput, opacityInput, opSpan)

          const metrics = document.createElement("div")
          metrics.className = "ms-seg-metrics"

          row.append(header, controls, metrics)
          segmentRowDomById.set(segId, {
            row,
            cb,
            title,
            selectBtn,
            colorInput,
            opacityInput,
            opSpan,
            metrics,
          })
          rows.push(row)
        }
        segList.replaceChildren(...rows)
      }

      for (const seg of state.segments) {
        const dom = segmentRowDomById.get(seg.segmentId)
        if (!dom) continue
        dom.row.className = seg.selected
          ? "ms-seg-row ms-row-selected"
          : "ms-seg-row"
        dom.cb.checked = seg.visible
        dom.title.textContent = `#${seg.segmentNumber} ${seg.label}${seg.hitAtCrosshair ? " [HIT]" : ""}`
        dom.selectBtn.textContent = seg.selected ? "Selected" : "Select"
        const hex = rgbToHex(seg.colorRgb)
        if (dom.colorInput.value !== hex) dom.colorInput.value = hex
        const opStr = String(seg.opacity)
        if (dom.opacityInput.value !== opStr) dom.opacityInput.value = opStr
        dom.opSpan.textContent = `${Math.round(seg.opacity * 100)}%`
        dom.metrics.textContent = `${seg.voxelCount.toLocaleString()} vox (${seg.volumeMl.toFixed(3)} mL) · 3D=${seg.maskLoaded3D ? "ready" : "slice"}`
      }
    }

    options.onStateChange?.(state)
  }

  const mountFreshViewer = (
    dataSource: ViewerDataSource,
    cfg?: { windowWidth?: number; windowLevel?: number; hydrateMpr?: boolean },
  ): ViewerController => {
    if (viewer) {
      viewer.dispose()
      viewer = null
    }
    firstFrameEvents.length = 0
    mprReadyEvents.length = 0
    hostAbort = new AbortController()

    const ctrl = mountViewer({
      container: viewerMountContainer,
      dataSource,
      signal: hostAbort.signal,
      layout: "mpr-3plane",
      autoHydrateMpr: cfg?.hydrateMpr ?? true,
      windowWidth: cfg?.windowWidth ?? options.initialConfig?.windowWidth ?? 400,
      windowLevel: cfg?.windowLevel ?? options.initialConfig?.windowLevel ?? 40,
      onFirstFrame: (ev) => {
        firstFrameEvents.push(ev)
        options.onFirstFrame?.(ev)
      },
      onMprReady: (ev) => {
        mprReadyEvents.push(ev)
        options.onMprReady?.(ev)
      },
      onStateChange: (next) => renderStateToDom(next),
    })
    viewer = ctrl
    return ctrl
  }

  const openWithDataSource = async (
    dataSource: ViewerDataSource,
    volumeRef: ArtifactRef,
    openOpts?: {
      readonly segmentationRef?: ArtifactRef | null
      readonly initialCrosshairVoxel?: readonly [number, number, number]
      readonly initialSliceIndex?: number
      readonly hydrateMpr?: boolean
      readonly waitForMpr?: boolean
      readonly windowWidth?: number
      readonly windowLevel?: number
    },
  ): Promise<ViewerState | null> => {
    if (disposed) return null
    const ctrl = mountFreshViewer(dataSource, {
      hydrateMpr: openOpts?.hydrateMpr ?? true,
      windowWidth: openOpts?.windowWidth,
      windowLevel: openOpts?.windowLevel,
    })
    try {
      const state = await ctrl.open(volumeRef, {
        segmentation: openOpts?.segmentationRef ?? null,
        initialCrosshairVoxel: openOpts?.initialCrosshairVoxel,
        initialSliceIndex: openOpts?.initialSliceIndex,
        hydrateMpr: openOpts?.hydrateMpr ?? true,
        waitForMpr: openOpts?.waitForMpr ?? false,
      })
      renderStateToDom(state)
      return state
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to open MPR."
      renderStateToDom(ctrl.snapshot(), msg)
      return ctrl.snapshot()
    }
  }

  const openCore = async (
    override?: Partial<MprHostConnectionConfig>,
  ): Promise<ViewerState | null> => {
    if (disposed) return null
    const cfg: MprHostConnectionConfig = {
      baseUrl: override?.baseUrl ?? baseUrlInput.value.trim(),
      workspaceId: override?.workspaceId ?? workspaceInput.value.trim(),
      projectId: override?.projectId ?? projectInput.value.trim(),
      sessionToken:
        override && "sessionToken" in override
          ? override.sessionToken
          : sessionInput.value.trim() || undefined,
      token:
        override && "token" in override
          ? override.token
          : options.initialConfig?.token,
      origin: override?.origin ?? options.initialConfig?.origin,
      volumeRef:
        override && "volumeRef" in override
          ? override.volumeRef
          : options.initialConfig?.volumeRef,
      segmentationRef:
        override && "segmentationRef" in override
          ? override.segmentationRef
          : options.initialConfig?.segmentationRef,
      landmarkVoxel:
        override?.landmarkVoxel ?? options.initialConfig?.landmarkVoxel,
      initialSliceIndex:
        override?.initialSliceIndex ?? options.initialConfig?.initialSliceIndex,
      hydrateMpr: override?.hydrateMpr ?? options.initialConfig?.hydrateMpr ?? true,
      enableBatchRangeHydration:
        override?.enableBatchRangeHydration ??
        options.initialConfig?.enableBatchRangeHydration ??
        true,
      windowWidth: override?.windowWidth ?? options.initialConfig?.windowWidth,
      windowLevel: override?.windowLevel ?? options.initialConfig?.windowLevel,
      fetchImpl: override?.fetchImpl ?? options.initialConfig?.fetchImpl,
    }

    try {
      const client = createClient({
        baseUrl: cfg.baseUrl,
        workspaceId: cfg.workspaceId,
        projectId: cfg.projectId,
        ...(cfg.token ? { token: cfg.token } : {}),
        ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}),
        ...(cfg.origin ? { origin: cfg.origin } : {}),
        ...(cfg.fetchImpl ? { fetch: cfg.fetchImpl } : {}),
      })
      const project = client.projects.open(cfg.projectId, {
        workspaceId: cfg.workspaceId,
      })

      let volRef = cfg.volumeRef ?? null
      let segRef = cfg.segmentationRef ?? null
      if (!volRef) {
        const listed = await project.artifacts.list({ limit: 200 })
        const volItem = listed.items.find((i) => i.kind === "volume")
        if (!volItem) {
          throw new Error(
            `No volume artifact found in project "${cfg.projectId}".`,
          )
        }
        volRef = { id: volItem.id, revision: volItem.latestRevision }
        if (cfg.segmentationRef === undefined) {
          const segItem = listed.items.find((i) => i.kind === "segmentation")
          if (segItem) {
            segRef = { id: segItem.id, revision: segItem.latestRevision }
          }
        }
      }

      const dataSource = createCoreViewerDataSource(project, {
        initialCrosshairVoxel: cfg.landmarkVoxel,
        enableBatchRangeHydration: cfg.enableBatchRangeHydration,
      })

      return await openWithDataSource(dataSource, volRef, {
        segmentationRef: segRef,
        initialCrosshairVoxel: cfg.landmarkVoxel,
        initialSliceIndex: cfg.initialSliceIndex,
        hydrateMpr: cfg.hydrateMpr,
        windowWidth: cfg.windowWidth,
        windowLevel: cfg.windowLevel,
      })
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to connect Core MPR."
      renderStateToDom(lastState, msg)
      return lastState
    }
  }

  const openSynthetic = async (synthOpts?: {
    readonly sliceDelayMs?: number
    readonly hydrateMpr?: boolean
    readonly initialCrosshairVoxel?: readonly [number, number, number]
  }): Promise<ViewerState | null> => {
    const { volumeRef, segmentationRef, dataSource } =
      createSyntheticViewerDataSource({
        sliceDelayMs: synthOpts?.sliceDelayMs ?? 0,
      })
    return openWithDataSource(dataSource, volumeRef, {
      segmentationRef,
      initialCrosshairVoxel: synthOpts?.initialCrosshairVoxel ?? [28, 30, 24],
      hydrateMpr: synthOpts?.hydrateMpr ?? true,
    })
  }

  // Event bindings
  connectBtn.addEventListener(
    "click",
    () => {
      void openCore()
    },
    listenerOpts,
  )
  syntheticBtn.addEventListener(
    "click",
    () => {
      void openSynthetic()
    },
    listenerOpts,
  )
  abortBtn.addEventListener(
    "click",
    () => {
      hostAbort?.abort()
    },
    listenerOpts,
  )
  layoutBtn.addEventListener(
    "click",
    () => {
      if (!viewer) return
      const cur = viewer.snapshot().layout
      viewer.setLayout(cur === "mpr-3plane" ? "axial" : "mpr-3plane")
    },
    listenerOpts,
  )

  for (const plane of ["axial", "coronal", "sagittal"] as const) {
    sliders[plane].input.addEventListener(
      "input",
      () => {
        void viewer
          ?.setSlice(plane, Number(sliders[plane].input.value))
          .catch((err) => {
            if (
              err instanceof Error &&
              (err.name === "AbortError" ||
                err.message.toLowerCase().includes("aborted"))
            ) {
              return
            }
            const msg =
              err instanceof Error ? err.message : "Failed to switch slice."
            renderStateToDom(viewer?.snapshot() ?? lastState, msg)
          })
      },
      listenerOpts,
    )
  }

  wlSelect.addEventListener(
    "change",
    () => {
      viewer?.setWindowPreset(wlSelect.value)
    },
    listenerOpts,
  )
  zoomInBtn.addEventListener(
    "click",
    () => {
      const cur = viewer?.snapshot().planes.axial.transform.zoom ?? 1
      viewer?.setZoom(cur * 1.25)
    },
    listenerOpts,
  )
  zoomOutBtn.addEventListener(
    "click",
    () => {
      const cur = viewer?.snapshot().planes.axial.transform.zoom ?? 1
      viewer?.setZoom(cur / 1.25)
    },
    listenerOpts,
  )
  panBtn.addEventListener(
    "click",
    () => {
      const cur = viewer?.snapshot().planes.axial.transform.pan ?? [0, 0]
      viewer?.setPan(cur[0] + 16, cur[1] - 12)
    },
    listenerOpts,
  )
  resetViewBtn.addEventListener(
    "click",
    () => {
      viewer?.resetView()
    },
    listenerOpts,
  )
  lmJumpBtn.addEventListener(
    "click",
    () => {
      const parts = lmInput.value.split(",").map((s) => Number(s.trim()))
      if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
        viewer?.setCrosshairVoxel([parts[0], parts[1], parts[2]])
      }
    },
    listenerOpts,
  )

  const unmount = () => {
    if (disposed) return
    disposed = true
    lifecycleAbort.abort()
    hostAbort?.abort()
    if (viewer) {
      viewer.dispose()
      viewer = null
    }
    container.replaceChildren()
  }

  if (options.autoOpen) {
    if (options.sourceMode === "synthetic") {
      void openSynthetic()
    } else if (
      options.initialConfig?.baseUrl &&
      options.initialConfig?.workspaceId &&
      options.initialConfig?.projectId
    ) {
      void openCore()
    } else {
      void openSynthetic()
    }
  }

  return {
    openCore,
    openSynthetic,
    openWithDataSource,
    whenMprReady: () => {
      if (!viewer) return Promise.reject(new Error("Viewer not mounted."))
      return viewer.whenMprReady()
    },
    getViewer: () => viewer,
    getState: () => viewer?.snapshot() ?? lastState,
    getFirstFrameEvents: () => [...firstFrameEvents],
    getMprReadyEvents: () => [...mprReadyEvents],
    probePlaneLandmarks: () => viewer?.probePlaneLandmarks() ?? null,
    getDataIntegrityDigest: () => viewer?.getDataIntegrityDigest() ?? null,
    abortHostSignal: () => {
      hostAbort?.abort()
    },
    unmount,
    dispose: unmount,
  }
}
