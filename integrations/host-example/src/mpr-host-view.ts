import {
  type ArtifactRef,
  DistanceMeasurementPayloadSchema,
  MeshPayloadSchema,
  type Vec3,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  type CoreDistanceMeasurementInput,
  DEFAULT_WINDOW_LEVEL_PRESETS,
  type DistanceCommitRequest,
  type DistanceCommitResult,
  type FirstFrameEvent,
  type FrameQuality,
  type IsolatedLateEvent,
  type MprPlane,
  type MprReadyEvent,
  type PlaneLandmarkProbe,
  type QuantitativeActionKind,
  type QuantitativeActionResult,
  type ResourceBudgetLimits,
  type ResourceBudgetSnapshot,
  Surface3DViewport,
  type SurfaceMeshInput,
  type ViewerController,
  type ViewerDataSource,
  type ViewerDistanceMeasurementRecord,
  type ViewerErrorEvent,
  type ViewerInteractionMode,
  type ViewerLayout,
  type ViewerProgressEvent,
  type ViewerState,
  type VolumeBackingMode,
  type VolumeDataIntegritySummary,
  mountViewer,
} from "@medical-spatial/imaging"
import {
  type ProjectClient,
  createClient,
  decodeSurfaceBinaryGeometry,
} from "@medical-spatial/sdk"
import {
  createCoreViewerDataSource,
  createSyntheticViewerDataSource,
  createTwoDOnlyViewerDataSource,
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
  readonly layout?: ViewerLayout
  readonly volumeBackingMode?: VolumeBackingMode
  readonly axialSliceCacheBudgetBytes?: number
  readonly enableBatchRangeHydration?: boolean
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly permissions?: readonly string[]
  readonly authSessionId?: string
  readonly studySessionId?: string
  readonly sliceDelayMs?: number
  readonly ignoreAbortOnDelay?: boolean
  readonly reuseViewer?: boolean
  readonly waitForMpr?: boolean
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

export interface MprSurfaceTelemetry {
  readonly active: boolean
  readonly webgl2Active: boolean
  readonly meshRef: ArtifactRef | null
  readonly vertexCount: number
  readonly triangleCount: number
  readonly gpuBytes: number
  readonly renderCount: number
}

export interface MprHostViewHandle {
  loadSurfaceMeshFromCore(
    meshRef: ArtifactRef,
    override?: Partial<MprHostConnectionConfig>,
  ): Promise<MprSurfaceTelemetry>
  setSurfaceCameraOrbit(
    azimuthRad: number,
    elevationRad: number,
    zoomFactor?: number,
  ): void
  clearSurfaceMesh(): void
  getSurfaceTelemetry(): MprSurfaceTelemetry
  openCore(
    override?: Partial<MprHostConnectionConfig>,
  ): Promise<ViewerState | null>
  switchStudyCore(
    override: Partial<MprHostConnectionConfig>,
  ): Promise<ViewerState | null>
  openSynthetic(options?: {
    readonly sliceDelayMs?: number
    readonly ignoreAbortOnDelay?: boolean
    readonly hydrateMpr?: boolean
    readonly initialCrosshairVoxel?: readonly [number, number, number]
    readonly reuseViewer?: boolean
    readonly volumeRef?: ArtifactRef
    readonly segmentationRef?: ArtifactRef
    readonly name?: string
    readonly projectId?: string
    readonly permissions?: readonly string[]
    readonly authSessionId?: string
    readonly studySessionId?: string
    readonly tumorHu?: number
    readonly waitForMpr?: boolean
  }): Promise<ViewerState | null>
  openTwoDOnly(options?: { readonly reuseViewer?: boolean }): Promise<ViewerState | null>
  runSlowStudySwitchDemo(options?: {
    readonly studyADelayMs?: number
    readonly targetCoreConfig?: Partial<MprHostConnectionConfig>
  }): Promise<{
    readonly studyASessionId: string
    readonly studyBSessionId: string | null
    readonly stateAfterSwitch: ViewerState | null
    readonly isolatedLateEvents: readonly IsolatedLateEvent[]
  }>
  openWithDataSource(
    dataSource: ViewerDataSource,
    volumeRef: ArtifactRef,
    options?: {
      readonly segmentationRef?: ArtifactRef | null
      readonly initialCrosshairVoxel?: readonly [number, number, number]
      readonly initialSliceIndex?: number
      readonly hydrateMpr?: boolean
      readonly waitForMpr?: boolean
      readonly layout?: ViewerLayout
      readonly volumeBackingMode?: VolumeBackingMode
      readonly axialSliceCacheBudgetBytes?: number
      readonly reuseViewer?: boolean
      readonly studySessionId?: string
      readonly projectId?: string | null
      readonly workspaceId?: string | null
      readonly permissions?: readonly string[]
      readonly authSessionId?: string | null
    },
  ): Promise<ViewerState | null>
  simulateLowVram(
    overrides?: Partial<ResourceBudgetLimits>,
  ): Promise<ResourceBudgetSnapshot | null>
  recoverFromDegradation(): Promise<ResourceBudgetSnapshot | null>
  setBudgetLimits(
    overrides: Partial<ResourceBudgetLimits>,
  ): Promise<ResourceBudgetSnapshot | null>
  simulateContextLoss(): void
  restoreContext(): Promise<ViewerState | null>
  setDocumentHidden(hidden: boolean): void
  setFrameQuality(quality: FrameQuality, reason?: string | null): void
  invalidateSpatialMapping(reason?: string): void
  revalidateSpatialMapping(): void
  tryQuantitativeAction(action: QuantitativeActionKind): QuantitativeActionResult
  setInteractionMode(mode: ViewerInteractionMode): void
  getInteractionMode(): ViewerInteractionMode
  hydrateCoreDistanceMeasurements(
    measurements: readonly CoreDistanceMeasurementInput[],
  ): readonly ViewerDistanceMeasurementRecord[]
  loadCoreDistanceMeasurements(
    override?: Partial<MprHostConnectionConfig>,
  ): Promise<readonly ViewerDistanceMeasurementRecord[]>
  createCoreDistanceMeasurement(
    pointALps: Vec3,
    pointBLps: Vec3,
    options?: {
      readonly labelA?: string
      readonly labelB?: string
      readonly idempotencyKey?: string
    },
  ): Promise<ViewerDistanceMeasurementRecord | null>
  whenMprReady(): Promise<MprReadyEvent>
  getViewer(): ViewerController | null
  getState(): ViewerState | null
  getFirstFrameEvents(): readonly FirstFrameEvent[]
  getMprReadyEvents(): readonly MprReadyEvent[]
  getProgressEvents(): readonly ViewerProgressEvent[]
  getErrorEvents(): readonly ViewerErrorEvent[]
  getIsolatedLateEvents(): readonly IsolatedLateEvent[]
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

function formatBytesMiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function mountMprHostView(
  container: HTMLElement,
  options: MountMprHostViewOptions = {},
): MprHostViewHandle {
  const lifecycleAbort = new AbortController()
  const listenerOpts = { signal: lifecycleAbort.signal }

  let hostAbort: AbortController | null = null
  let studyOpsAbort: AbortController | null = null
  let viewer: ViewerController | null = null
  let activeProjectClient: ProjectClient | null = null
  const hostMountNonce =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  let distanceCommitSeq = 0
  let surfaceViewport: Surface3DViewport | null = null
  let surfacePaneEl: HTMLDivElement | null = null
  let surfaceMeshRef: ArtifactRef | null = null
  let surfaceVertexCount = 0
  let surfaceTriangleCount = 0
  let surfaceRenderCount = 0
  let lastState: ViewerState | null = null
  let disposed = false
  const firstFrameEvents: FirstFrameEvent[] = []
  const mprReadyEvents: MprReadyEvent[] = []
  const progressEvents: ViewerProgressEvent[] = []
  const errorEvents: ViewerErrorEvent[] = []
  const isolatedLateEvents: IsolatedLateEvent[] = []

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

  const twoDOnlyBtn = document.createElement("button")
  twoDOnlyBtn.type = "button"
  twoDOnlyBtn.textContent = "Open 2D-Only Source"
  twoDOnlyBtn.setAttribute("data-testid", "mpr-open-2d-btn")

  const studySwitchBtn = document.createElement("button")
  studySwitchBtn.type = "button"
  studySwitchBtn.textContent = "Switch Study A (Slow) -> B (Fast)"
  studySwitchBtn.setAttribute("data-testid", "mpr-study-switch-btn")

  connActions.append(
    connectBtn,
    syntheticBtn,
    twoDOnlyBtn,
    studySwitchBtn,
    abortBtn,
    layoutBtn,
  )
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

  const interactionModeRow = document.createElement("div")
  interactionModeRow.className = "ms-core-actions"
  const crosshairModeBtn = document.createElement("button")
  crosshairModeBtn.type = "button"
  crosshairModeBtn.textContent = "Crosshair"
  crosshairModeBtn.setAttribute("data-testid", "mpr-mode-crosshair-btn")
  crosshairModeBtn.setAttribute("aria-pressed", "true")
  const lengthModeBtn = document.createElement("button")
  lengthModeBtn.type = "button"
  lengthModeBtn.textContent = "Length (R)"
  lengthModeBtn.setAttribute("data-testid", "mpr-mode-length-btn")
  lengthModeBtn.setAttribute("aria-pressed", "false")
  interactionModeRow.append(crosshairModeBtn, lengthModeBtn)

  const distanceCard = document.createElement("section")
  distanceCard.className = "ms-card"
  distanceCard.setAttribute("data-testid", "mpr-distance-card")
  const distanceH2 = document.createElement("h2")
  distanceH2.textContent = "3D Distance Measurements (Core [meas@rev])"
  const distanceList = document.createElement("div")
  distanceList.className = "ms-segments-list"
  distanceList.setAttribute("data-testid", "mpr-distance-list")
  distanceCard.append(distanceH2, distanceList)

  const transformReadout = document.createElement("div")
  transformReadout.className = "ms-seg-metrics"
  transformReadout.setAttribute("data-testid", "mpr-transform-readout")
  transformReadout.textContent = "W/L=400/40 · Zoom=1.00x · Pan=[0,0]"

  viewCard.append(viewH2, wlSelect, transformRow, interactionModeRow, transformReadout)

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

  // Frame Quality, Geometry Capability & Study Isolation Card (MS-18)
  const qualityCard = makeDlCard(
    "Frame Quality · Geometry · Study Isolation",
    "mpr-quality-card",
    [
      ["Geometry Mode", "mpr-geometry-capability"],
      ["Frame Quality", "mpr-frame-quality"],
      ["Capability Gate", "mpr-capability-gate"],
      ["Study Session", "mpr-study-session"],
      ["Permissions", "mpr-study-permissions"],
      ["Isolated Late Events", "mpr-isolated-late-count"],
    ],
  )

  const qualityBadge = document.createElement("div")
  qualityBadge.className = "ms-quant-banner ms-core-loading"
  qualityBadge.setAttribute("data-testid", "mpr-quality-badge")
  qualityBadge.setAttribute("data-quality", "verified-lossless")
  qualityBadge.textContent = "QUALITY: IDLE"
  qualityCard.card.insertBefore(qualityBadge, qualityCard.card.children[1])

  const quantToolsRow = document.createElement("div")
  quantToolsRow.className = "ms-core-actions"
  const editToolBtn = document.createElement("button")
  editToolBtn.type = "button"
  editToolBtn.textContent = "Edit Mask"
  editToolBtn.setAttribute("data-testid", "mpr-tool-edit")
  const measureToolBtn = document.createElement("button")
  measureToolBtn.type = "button"
  measureToolBtn.textContent = "3D Measure"
  measureToolBtn.setAttribute("data-testid", "mpr-tool-measure3d")
  const observeToolBtn = document.createElement("button")
  observeToolBtn.type = "button"
  observeToolBtn.textContent = "Quantitative Observe"
  observeToolBtn.setAttribute("data-testid", "mpr-tool-observe")
  quantToolsRow.append(editToolBtn, measureToolBtn, observeToolBtn)

  const qualityToggleRow = document.createElement("div")
  qualityToggleRow.className = "ms-core-actions"
  const markLossyBtn = document.createElement("button")
  markLossyBtn.type = "button"
  markLossyBtn.className = "ms-lm-btn"
  markLossyBtn.textContent = "Lossy"
  markLossyBtn.setAttribute("data-testid", "mpr-quality-lossy-btn")
  const markIncompleteBtn = document.createElement("button")
  markIncompleteBtn.type = "button"
  markIncompleteBtn.className = "ms-lm-btn"
  markIncompleteBtn.textContent = "Incomplete"
  markIncompleteBtn.setAttribute("data-testid", "mpr-quality-incomplete-btn")
  const markStaleBtn = document.createElement("button")
  markStaleBtn.type = "button"
  markStaleBtn.className = "ms-lm-btn"
  markStaleBtn.textContent = "Stale Map"
  markStaleBtn.setAttribute("data-testid", "mpr-quality-stale-btn")
  const revalidateBtn = document.createElement("button")
  revalidateBtn.type = "button"
  revalidateBtn.className = "ms-lm-btn"
  revalidateBtn.textContent = "Verified"
  revalidateBtn.setAttribute("data-testid", "mpr-quality-verified-btn")
  qualityToggleRow.append(
    markIncompleteBtn,
    markLossyBtn,
    markStaleBtn,
    revalidateBtn,
  )

  const toolGuardReadout = document.createElement("div")
  toolGuardReadout.className = "ms-seg-metrics"
  toolGuardReadout.setAttribute("data-testid", "mpr-tool-guard-result")
  toolGuardReadout.textContent = "Quantitative tools gated by verified 3D geometry & frame quality."

  qualityCard.card.append(quantToolsRow, qualityToggleRow, toolGuardReadout)

  // Resource Budget, Staged Degradation & Lifecycle HUD Card (MS-18)
  const budgetCard = makeDlCard(
    "Resource Budget · VRAM Degradation · Recovery",
    "mpr-budget-card",
    [
      ["Image Cache", "mpr-tel-image-cache"],
      ["Extra Arrays", "mpr-tel-extra-arrays"],
      ["GPU Textures", "mpr-tel-gpu-textures"],
      ["Preview Mesh", "mpr-tel-preview-mesh"],
      ["Pinned / Unpinned", "mpr-tel-pinned-unpinned"],
      ["Degradation", "mpr-tel-degradation"],
      ["Lifecycle / GPU", "mpr-tel-lifecycle"],
    ],
  )

  const degradationBanner = document.createElement("div")
  degradationBanner.className = "ms-quant-banner ms-quant-ready"
  degradationBanner.setAttribute("data-testid", "mpr-degradation-banner")
  degradationBanner.setAttribute("data-level", "0")
  degradationBanner.textContent =
    "BUDGET OK (L0) · shared-volume-mpr · Prefetch Active · Mesh LOD=full"
  budgetCard.card.insertBefore(degradationBanner, budgetCard.card.children[1])

  const budgetActions = document.createElement("div")
  budgetActions.className = "ms-core-actions"
  const simLowVramBtn = document.createElement("button")
  simLowVramBtn.type = "button"
  simLowVramBtn.textContent = "Simulate Low VRAM"
  simLowVramBtn.setAttribute("data-testid", "mpr-sim-low-vram-btn")
  const restoreBudgetBtn = document.createElement("button")
  restoreBudgetBtn.type = "button"
  restoreBudgetBtn.textContent = "Restore Budget"
  restoreBudgetBtn.setAttribute("data-testid", "mpr-restore-budget-btn")
  const simContextLossBtn = document.createElement("button")
  simContextLossBtn.type = "button"
  simContextLossBtn.textContent = "Simulate Context Loss"
  simContextLossBtn.setAttribute("data-testid", "mpr-sim-context-loss-btn")
  const restoreContextBtn = document.createElement("button")
  restoreContextBtn.type = "button"
  restoreContextBtn.textContent = "Restore Context"
  restoreContextBtn.setAttribute("data-testid", "mpr-restore-context-btn")
  const toggleHiddenBtn = document.createElement("button")
  toggleHiddenBtn.type = "button"
  toggleHiddenBtn.textContent = "Toggle Tab Hidden"
  toggleHiddenBtn.setAttribute("data-testid", "mpr-toggle-hidden-btn")

  budgetActions.append(
    simLowVramBtn,
    restoreBudgetBtn,
    simContextLossBtn,
    restoreContextBtn,
    toggleHiddenBtn,
  )
  budgetCard.card.append(budgetActions)

  sidebar.append(
    qualityCard.card,
    budgetCard.card,
    timingCard.card,
    crosshairCard.card,
    viewCard,
    distanceCard,
    segCard,
  )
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
      banner.textContent = `MPR READY · INTERACTIVE · First Frame ${state.firstFrameMs ?? "-"} ms (count=${state.firstFrameCount}) · Full 3-Plane MPR ${state.mprReadyMs ?? "-"} ms · Shared Volumes=${state.telemetry.cachedVolumeCount} · Strategy=${state.telemetry.renderStrategy}`
    } else if (state.stage === "context-lost") {
      banner.className = "ms-quant-banner ms-quant-blocked"
      banner.textContent = `WEBGL CONTEXT LOST · Pinned ${formatRef(state.volumeRef)} ready for recovery (loss=${state.telemetry.contextLossCount}, recovered=${state.telemetry.contextRecoveryCount})`
    } else if (state.stage === "first-frame-ready" || state.stage === "hydrating-mpr") {
      banner.className =
        state.geometryCapability === "2d-only"
          ? "ms-quant-banner ms-quant-warn"
          : "ms-quant-banner ms-core-loading"
      banner.textContent =
        state.geometryCapability === "2d-only"
          ? `2D Only — 3D Quantitative Disabled · INTERACTIVE · First Frame ${state.firstFrameMs ?? "-"} ms`
          : `${state.stage.toUpperCase()} · INTERACTIVE · First Frame ${state.firstFrameMs ?? "-"} ms · Hydrated ${state.telemetry.hydratedSliceCount}/${state.telemetry.totalSliceCount} slices`
    } else if (state.stage === "error") {
      banner.className = "ms-quant-banner ms-quant-blocked"
      banner.textContent = `ERROR [${state.lastError?.code ?? "ERROR"}]: ${sanitizePublicMessage(state.lastError?.message ?? "Viewer failed.", "Viewer failed.")}`
    } else if (state.stage === "disposed") {
      banner.className = "ms-quant-banner ms-core-loading"
      banner.textContent = "DISPOSED · Caches & DOM cleanly released (0 volumes, 0 listeners)"
    } else {
      banner.className = "ms-quant-banner ms-core-loading"
      banner.textContent = `LOADING FIRST AXIAL FRAME · ${formatRef(state.volumeRef)}`
    }

    // MS-18 Quality, Geometry Capability & Study Isolation HUD
    const caps = state.capabilities
    qualityBadge.setAttribute("data-quality", state.frameQuality)
    qualityBadge.setAttribute(
      "data-geometry",
      state.geometryCapability ?? "unknown",
    )
    if (state.contextLost) {
      qualityBadge.className = "ms-quant-banner ms-quant-blocked"
      qualityBadge.textContent = "CONTEXT LOST · Quantitative Disabled"
    } else if (state.geometryCapability === "2d-only") {
      qualityBadge.className = "ms-quant-banner ms-quant-warn"
      qualityBadge.textContent =
        "2D Only — 3D Quantitative Disabled (MISSING_3D_GEOMETRY)"
    } else if (state.frameQuality !== "verified-lossless") {
      qualityBadge.className = "ms-quant-banner ms-quant-blocked"
      qualityBadge.textContent = `QUALITY: ${state.frameQuality.toUpperCase()} — Quantitative Disabled (${caps.blockReasonCode ?? "FRAME_QUALITY_BLOCKED"})`
    } else {
      qualityBadge.className = "ms-quant-banner ms-quant-ready"
      qualityBadge.textContent =
        "QUALITY: VERIFIED LOSSLESS · 3D Quantitative Ready"
    }

    qualityCard.fields["mpr-geometry-capability"].textContent =
      state.geometryCapability === "2d-only"
        ? `2d-only (missing: ${state.missingGeometryFields.join(", ")})`
        : (state.geometryCapability ?? "-")
    qualityCard.fields["mpr-frame-quality"].textContent =
      state.frameQualityReason
        ? `${state.frameQuality} (${state.frameQualityReason})`
        : state.frameQuality
    qualityCard.fields["mpr-capability-gate"].textContent =
      `2D=${caps.canView2D} 3D=${caps.canViewMpr3D} Edit=${caps.canEdit} Measure=${caps.canMeasure3D} Obs=${caps.canObserveQuantitative}${caps.blockReasonCode ? ` [${caps.blockReasonCode}]` : ""}`
    qualityCard.fields["mpr-study-session"].textContent =
      `${state.studySessionId ?? "-"} (gen=${state.openGeneration}, proj=${state.projectId ?? "-"})`
    qualityCard.fields["mpr-study-permissions"].textContent =
      state.activeStudyPermissions.length > 0
        ? state.activeStudyPermissions.join(", ")
        : "(unrestricted)"
    const lastLate = state.isolatedLateEvents[state.isolatedLateEvents.length - 1]
    qualityCard.fields["mpr-isolated-late-count"].textContent =
      lastLate
        ? `${state.isolatedLateEventCount} (last: ${lastLate.kind} from ${lastLate.studySessionId}/${lastLate.volumeRefKey ?? "-"})`
        : `${state.isolatedLateEventCount}`

    editToolBtn.disabled = !caps.canEdit
    measureToolBtn.disabled = !caps.canMeasure3D
    observeToolBtn.disabled = !caps.canObserveQuantitative
    lengthModeBtn.disabled = !caps.canMeasure3D
    crosshairModeBtn.setAttribute(
      "aria-pressed",
      String(state.interactionMode === "crosshair"),
    )
    lengthModeBtn.setAttribute(
      "aria-pressed",
      String(state.interactionMode === "length"),
    )

    if (state.distanceMeasurements.length === 0) {
      const empty = document.createElement("p")
      empty.className = "ms-muted"
      empty.textContent = "No 3D distance measurements."
      distanceList.replaceChildren(empty)
    } else {
      const rows = state.distanceMeasurements.map((m) => {
        const row = document.createElement("div")
        row.className = "ms-seg-row"
        row.setAttribute("data-testid", `mpr-distance-row-${m.uid}`)
        row.setAttribute("data-distance-status", m.status)
        row.setAttribute("data-distance-mm", m.distanceMm.toFixed(6))
        if (m.measurementRef) {
          row.setAttribute("data-measurement-ref", formatRef(m.measurementRef))
        }
        const tag =
          m.status === "committed" && m.measurementRef
            ? `Core [${formatRef(m.measurementRef)}]`
            : "Preview"
        row.textContent = `${tag} · ${m.distanceMm.toFixed(6)} ${m.unit} · A(${m.pointALps.map((v) => v.toFixed(2)).join(",")}) -> B(${m.pointBLps.map((v) => v.toFixed(2)).join(",")})`
        return row
      })
      distanceList.replaceChildren(...rows)
    }

    // MS-18 Resource Budget & Staged Degradation HUD
    const tel = state.telemetry
    degradationBanner.setAttribute("data-level", String(tel.degradationLevel))
    degradationBanner.setAttribute("data-strategy", tel.renderStrategy)
    if (tel.degradationLevel >= 4) {
      degradationBanner.className = "ms-quant-banner ms-quant-warn"
      degradationBanner.textContent = `DEGRADED L${tel.degradationLevel} · ${tel.renderStrategy} · Reasons: ${tel.degradationReasons.join(" -> ") || "LOW_VRAM"}`
    } else if (tel.degradationLevel > 0) {
      degradationBanner.className = "ms-quant-banner ms-quant-warn"
      degradationBanner.textContent = `WATERMARK L${tel.degradationLevel} · ${tel.renderStrategy} · Reasons: ${tel.degradationReasons.join(" -> ")}`
    } else if (state.visibilityPaused) {
      degradationBanner.className = "ms-quant-banner ms-core-loading"
      degradationBanner.textContent =
        "TAB HIDDEN · Rendering & Prefetch Paused"
    } else {
      degradationBanner.className = "ms-quant-banner ms-quant-ready"
      degradationBanner.textContent = `BUDGET OK (L0) · ${tel.renderStrategy} · Prefetch ${tel.prefetchPaused ? "Paused" : "Active"} · Mesh LOD=${tel.previewMeshLod}`
    }

    budgetCard.fields["mpr-tel-image-cache"].textContent =
      `${formatBytesMiB(tel.imageCacheBytes)} / ${formatBytesMiB(tel.budgetLimits.imageCacheBudgetBytes)} (${tel.fetchMetrics.cachedSliceCount} slices)`
    budgetCard.fields["mpr-tel-extra-arrays"].textContent =
      `${formatBytesMiB(tel.extraArrayBytes)} (vol=${formatBytesMiB(tel.sharedVolumeBytes)}, mask=${formatBytesMiB(tel.maskBufferBytes)}, stage=${formatBytesMiB(tel.stagingArrayBytes)})`
    budgetCard.fields["mpr-tel-gpu-textures"].textContent =
      `${formatBytesMiB(tel.gpuTextureBytes)} / ${formatBytesMiB(tel.budgetLimits.gpuBudgetBytes)} (${tel.driverLimits.bytesPerVoxelEstimate * 8}-bit tex)`
    budgetCard.fields["mpr-tel-preview-mesh"].textContent =
      `${formatBytesMiB(tel.previewMeshBytes)} (LOD=${tel.previewMeshLod})`
    budgetCard.fields["mpr-tel-pinned-unpinned"].textContent =
      `pinned=${tel.pinnedResourceCount} · unpinned=${tel.unpinnedResourceCount} · evicted=${tel.evictedUnpinnedCount}`
    budgetCard.fields["mpr-tel-degradation"].textContent =
      `L${tel.degradationLevel} · ${tel.renderStrategy} · prefetchPaused=${tel.prefetchPaused}`
    budgetCard.fields["mpr-tel-lifecycle"].textContent =
      `hidden=${state.visibilityPaused} · ctxLoss=${tel.contextLossCount}/${tel.contextRecoveryCount} · listeners=${tel.activeListenerCount} · toolAnns=${tel.activeToolAnnotationCount} · toolGroups=${tel.activeToolGroupCount}`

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
      crosshairCard.fields["mpr-world-lps"].textContent = ch.worldLPS
        ? `[${ch.worldLPS[0].toFixed(3)}, ${ch.worldLPS[1].toFixed(3)}, ${ch.worldLPS[2].toFixed(3)}] mm`
        : "(N/A — 2D Only)"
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
          cb.addEventListener(
            "change",
            () => {
              viewer?.setSegmentVisibility(segId, cb.checked)
            },
            listenerOpts,
          )

          const title = document.createElement("strong")
          toggleLabel.append(cb, title)

          const selectBtn = document.createElement("button")
          selectBtn.type = "button"
          selectBtn.className = "ms-lm-btn"
          selectBtn.setAttribute("data-testid", `mpr-seg-select-${segId}`)
          selectBtn.addEventListener(
            "click",
            () => {
              const currentSelected = viewer?.snapshot().selectedSegmentId
              viewer?.setSelectedSegment(currentSelected === segId ? null : segId)
            },
            listenerOpts,
          )

          header.append(toggleLabel, selectBtn)

          const controls = document.createElement("div")
          controls.className = "ms-core-actions"

          const colorInput = document.createElement("input")
          colorInput.type = "color"
          colorInput.setAttribute("data-testid", `mpr-seg-color-${segId}`)
          colorInput.addEventListener(
            "input",
            () => {
              viewer?.setSegmentColor(segId, hexToRgb(colorInput.value))
            },
            listenerOpts,
          )

          const opacityInput = document.createElement("input")
          opacityInput.type = "range"
          opacityInput.min = "0"
          opacityInput.max = "1"
          opacityInput.step = "0.05"
          opacityInput.setAttribute("data-testid", `mpr-seg-opacity-${segId}`)
          opacityInput.addEventListener(
            "input",
            () => {
              viewer?.setSegmentOpacity(segId, Number(opacityInput.value))
            },
            listenerOpts,
          )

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

  const formatCoordKey6 = (pt: Vec3): string =>
    pt.map((n) => (Number.isFinite(n) ? n.toFixed(6) : "0.000000")).join("_")

  const resetStudyOpsAbort = (): AbortController => {
    studyOpsAbort?.abort()
    studyOpsAbort = new AbortController()
    return studyOpsAbort
  }

  const submitCorePointDistance = async (params: {
    readonly pointALps: Vec3
    readonly pointBLps: Vec3
    readonly frameId: string
    readonly volumeRef: ArtifactRef
    readonly labelA: string
    readonly labelB: string
    readonly idempotencyKeyBase: string
  }): Promise<DistanceCommitResult | null> => {
    const project = activeProjectClient
    const activeViewer = viewer
    if (disposed || !project || !activeViewer) return null
    const startGen = activeViewer.snapshot().openGeneration
    const signal = studyOpsAbort?.signal
    const isStillCurrent = (): boolean =>
      !disposed &&
      !signal?.aborted &&
      viewer === activeViewer &&
      activeViewer.snapshot().openGeneration === startGen

    const lmA = await project.annotations.createPoint({
      label: params.labelA,
      pointLPS: params.pointALps,
      frameId: params.frameId,
      referenceArtifact: params.volumeRef,
      idempotencyKey: `${params.idempotencyKeyBase}:pt-a`,
      signal,
    })
    if (!isStillCurrent()) return null

    const lmB = await project.annotations.createPoint({
      label: params.labelB,
      pointLPS: params.pointBLps,
      frameId: params.frameId,
      referenceArtifact: params.volumeRef,
      idempotencyKey: `${params.idempotencyKeyBase}:pt-b`,
      signal,
    })
    if (!isStillCurrent()) return null

    const handle = await project.spatial.distance({
      definition: "point-to-point",
      pointA: { kind: "landmark", annotation: lmA.annotation },
      pointB: { kind: "landmark", annotation: lmB.annotation },
      idempotencyKey: `${params.idempotencyKeyBase}:dist`,
      signal,
    })
    if (!isStillCurrent()) return null

    const res = await handle.waitForResult({ signal })
    if (!isStillCurrent()) return null

    return {
      measurementRef: { ...res.measurement },
      distanceMm: res.distanceMm,
      pointALps: [...res.pointA],
      pointBLps: [...res.pointB],
      frameId: res.output.frameId,
      unit: res.output.unit,
      labelA: res.output.endpointA.label,
      labelB: res.output.endpointB.label,
    }
  }

  const commitDistanceViaCore = async (
    req: DistanceCommitRequest,
  ): Promise<DistanceCommitResult | null> => {
    const seq = ++distanceCommitSeq
    return submitCorePointDistance({
      pointALps: req.pointALps,
      pointBLps: req.pointBLps,
      frameId: req.frameId,
      volumeRef: req.volumeRef,
      labelA: `Host_A_${seq}`,
      labelB: `Host_B_${seq}`,
      idempotencyKeyBase: `host-dist:${hostMountNonce}:${req.volumeRef.id}@${req.volumeRef.revision}:${formatCoordKey6(req.pointALps)}:${formatCoordKey6(req.pointBLps)}:s${seq}`,
    })
  }

  const mountFreshViewer = (
    dataSource: ViewerDataSource,
    cfg?: {
      windowWidth?: number
      windowLevel?: number
      hydrateMpr?: boolean
      layout?: ViewerLayout
      volumeBackingMode?: VolumeBackingMode
      axialSliceCacheBudgetBytes?: number
    },
  ): ViewerController => {
    if (viewer) {
      viewer.dispose()
      viewer = null
    }
    firstFrameEvents.length = 0
    mprReadyEvents.length = 0
    progressEvents.length = 0
    errorEvents.length = 0
    isolatedLateEvents.length = 0
    hostAbort = new AbortController()

    const ctrl = mountViewer({
      container: viewerMountContainer,
      dataSource,
      signal: hostAbort.signal,
      layout: cfg?.layout ?? options.initialConfig?.layout ?? "mpr-3plane",
      autoHydrateMpr: cfg?.hydrateMpr ?? true,
      volumeBackingMode:
        cfg?.volumeBackingMode ?? options.initialConfig?.volumeBackingMode,
      axialSliceCacheBudgetBytes:
        cfg?.axialSliceCacheBudgetBytes ??
        options.initialConfig?.axialSliceCacheBudgetBytes,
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
      onProgress: (ev) => {
        progressEvents.push(ev)
      },
      onError: (ev) => {
        errorEvents.push(ev)
      },
      onIsolatedLateEvent: (ev) => {
        isolatedLateEvents.push(ev)
      },
      onCommitDistance: commitDistanceViaCore,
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
      readonly layout?: ViewerLayout
      readonly volumeBackingMode?: VolumeBackingMode
      readonly axialSliceCacheBudgetBytes?: number
      readonly windowWidth?: number
      readonly windowLevel?: number
      readonly reuseViewer?: boolean
      readonly studySessionId?: string
      readonly projectId?: string | null
      readonly workspaceId?: string | null
      readonly permissions?: readonly string[]
      readonly authSessionId?: string | null
    },
  ): Promise<ViewerState | null> => {
    if (disposed) return null
    resetStudyOpsAbort()
    const ctrl =
      openOpts?.reuseViewer && viewer && !viewer.snapshot().disposed
        ? viewer
        : mountFreshViewer(dataSource, {
            hydrateMpr: openOpts?.hydrateMpr ?? true,
            layout: openOpts?.layout,
            volumeBackingMode: openOpts?.volumeBackingMode,
            axialSliceCacheBudgetBytes: openOpts?.axialSliceCacheBudgetBytes,
            windowWidth: openOpts?.windowWidth,
            windowLevel: openOpts?.windowLevel,
          })
    try {
      const state = await ctrl.open(volumeRef, {
        dataSource,
        studySessionId: openOpts?.studySessionId,
        projectId: openOpts?.projectId,
        workspaceId: openOpts?.workspaceId,
        permissions: openOpts?.permissions,
        authSessionId: openOpts?.authSessionId,
        segmentation: openOpts?.segmentationRef ?? null,
        initialCrosshairVoxel: openOpts?.initialCrosshairVoxel,
        initialSliceIndex: openOpts?.initialSliceIndex,
        hydrateMpr: openOpts?.hydrateMpr ?? true,
        waitForMpr: openOpts?.waitForMpr ?? false,
        volumeBackingMode: openOpts?.volumeBackingMode,
        axialSliceCacheBudgetBytes: openOpts?.axialSliceCacheBudgetBytes,
      })
      renderStateToDom(state)
      return state
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === "AbortError" ||
          err.message.toLowerCase().includes("aborted"))
      ) {
        return ctrl.snapshot()
      }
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
      layout: override?.layout ?? options.initialConfig?.layout,
      volumeBackingMode:
        override?.volumeBackingMode ?? options.initialConfig?.volumeBackingMode,
      axialSliceCacheBudgetBytes:
        override?.axialSliceCacheBudgetBytes ??
        options.initialConfig?.axialSliceCacheBudgetBytes,
      enableBatchRangeHydration:
        override?.enableBatchRangeHydration ??
        options.initialConfig?.enableBatchRangeHydration ??
        true,
      windowWidth: override?.windowWidth ?? options.initialConfig?.windowWidth,
      windowLevel: override?.windowLevel ?? options.initialConfig?.windowLevel,
      permissions: override?.permissions ?? options.initialConfig?.permissions,
      authSessionId:
        override?.authSessionId ?? options.initialConfig?.authSessionId,
      studySessionId:
        override?.studySessionId ?? options.initialConfig?.studySessionId,
      sliceDelayMs: override?.sliceDelayMs ?? options.initialConfig?.sliceDelayMs,
      ignoreAbortOnDelay:
        override?.ignoreAbortOnDelay ??
        options.initialConfig?.ignoreAbortOnDelay,
      reuseViewer: override?.reuseViewer ?? options.initialConfig?.reuseViewer,
      waitForMpr: override?.waitForMpr ?? options.initialConfig?.waitForMpr,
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
      activeProjectClient = project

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
        permissions: cfg.permissions,
        authSessionId: cfg.authSessionId,
        sliceDelayMs: cfg.sliceDelayMs,
        ignoreAbortOnDelay: cfg.ignoreAbortOnDelay,
      })

      const openedState = await openWithDataSource(dataSource, volRef, {
        segmentationRef: segRef,
        initialCrosshairVoxel: cfg.landmarkVoxel,
        initialSliceIndex: cfg.initialSliceIndex,
        hydrateMpr: cfg.hydrateMpr,
        waitForMpr: cfg.waitForMpr,
        layout: cfg.layout,
        volumeBackingMode: cfg.volumeBackingMode,
        axialSliceCacheBudgetBytes: cfg.axialSliceCacheBudgetBytes,
        windowWidth: cfg.windowWidth,
        windowLevel: cfg.windowLevel,
        reuseViewer: cfg.reuseViewer,
        studySessionId: cfg.studySessionId,
        projectId: cfg.projectId,
        workspaceId: cfg.workspaceId,
        permissions: cfg.permissions,
        authSessionId: cfg.authSessionId,
      })
      if (
        !disposed &&
        openedState &&
        openedState.capabilities.canMeasure3D &&
        openedState.grid
      ) {
        try {
          await loadCoreDistanceMeasurements()
        } catch {
          // Non-fatal: study remains usable even if listing historical measurements fails
        }
      }
      return viewer?.snapshot() ?? openedState
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to connect Core MPR."
      renderStateToDom(lastState, msg)
      return lastState
    }
  }

  const getSurfaceTelemetry = (): MprSurfaceTelemetry => ({
    active: surfaceViewport !== null && surfaceMeshRef !== null,
    webgl2Active: surfaceViewport?.isWebGL2Active ?? false,
    meshRef: surfaceMeshRef ? { ...surfaceMeshRef } : null,
    vertexCount: surfaceVertexCount,
    triangleCount: surfaceTriangleCount,
    gpuBytes: surfaceViewport?.getGpuBytes() ?? 0,
    renderCount: surfaceRenderCount,
  })

  const clearSurfaceMesh = (): void => {
    if (surfaceViewport) {
      surfaceViewport.dispose()
      surfaceViewport = null
    }
    if (surfacePaneEl) {
      surfacePaneEl.remove()
      surfacePaneEl = null
    }
    surfaceMeshRef = null
    surfaceVertexCount = 0
    surfaceTriangleCount = 0
    surfaceRenderCount = 0
  }

  const loadSurfaceMeshFromCore = async (
    meshRef: ArtifactRef,
    override?: Partial<MprHostConnectionConfig>,
  ): Promise<MprSurfaceTelemetry> => {
    if (disposed) return getSurfaceTelemetry()
    const baseUrl = override?.baseUrl ?? baseUrlInput.value.trim()
    const workspaceId = override?.workspaceId ?? workspaceInput.value.trim()
    const projectId = override?.projectId ?? projectInput.value.trim()
    const sessionToken =
      override && "sessionToken" in override
        ? override.sessionToken
        : sessionInput.value.trim() || undefined
    const token =
      override && "token" in override
        ? override.token
        : options.initialConfig?.token
    const client = createClient({
      baseUrl,
      workspaceId,
      projectId,
      ...(token ? { token } : {}),
      ...(sessionToken ? { sessionToken } : {}),
      ...(override?.origin ? { origin: override.origin } : {}),
      ...(override?.fetchImpl ? { fetch: override.fetchImpl } : {}),
    })
    const project = client.projects.open(projectId, { workspaceId })
    const rev = await project.artifacts.getRevision(meshRef.id, meshRef.revision)
    const meshPayload = MeshPayloadSchema.parse(rev.revision.payload)
    if (!meshPayload.binaryGeometryAssetRef) {
      throw new Error(
        `Mesh ${meshRef.id}@${meshRef.revision} has no binaryGeometryAssetRef.`,
      )
    }
    const binRead = await project.assets.read(
      meshPayload.binaryGeometryAssetRef.assetId,
    )
    if (disposed) return getSurfaceTelemetry()
    const decoded = decodeSurfaceBinaryGeometry(binRead.bytes)

    if (!surfacePaneEl) {
      surfacePaneEl = document.createElement("div")
      surfacePaneEl.className = "ms-mpr-surface-pane"
      surfacePaneEl.setAttribute("data-testid", "mpr-surface-3d-container")
      surfacePaneEl.style.width = "100%"
      surfacePaneEl.style.height = "320px"
      surfacePaneEl.style.marginTop = "8px"
      viewerCard.append(surfacePaneEl)
    }
    if (!surfaceViewport) {
      surfaceViewport = new Surface3DViewport(surfacePaneEl)
    }

    const input: SurfaceMeshInput = {
      segmentNumber: meshPayload.segmentNumber,
      label: meshPayload.label,
      colorRgb: [54, 199, 134],
      visible: true,
      opacity: 0.72,
      vertices: decoded.vertices,
      normals: decoded.normals,
      indices: decoded.indices,
      surfaceEnclosedVolumeMm3: meshPayload.meshEnclosedVolumeMm3,
      maskVolumeMm3: meshPayload.sourceMaskVolumeMm3,
      boundsLPS: meshPayload.boundsLPS
        ? {
            minLPS: [
              meshPayload.boundsLPS[0],
              meshPayload.boundsLPS[2],
              meshPayload.boundsLPS[4],
            ],
            maxLPS: [
              meshPayload.boundsLPS[1],
              meshPayload.boundsLPS[3],
              meshPayload.boundsLPS[5],
            ],
          }
        : null,
    }
    surfaceViewport.setSurfaces([input])
    surfaceMeshRef = { id: meshRef.id, revision: meshRef.revision }
    surfaceVertexCount = decoded.vertexCount
    surfaceTriangleCount = decoded.triangleCount
    surfaceRenderCount = 1
    return getSurfaceTelemetry()
  }

  const setSurfaceCameraOrbit = (
    azimuthRad: number,
    elevationRad: number,
    zoomFactor = 1.0,
  ): void => {
    if (disposed || !surfaceViewport) return
    surfaceViewport.setCameraOrbit(azimuthRad, elevationRad, zoomFactor)
    surfaceRenderCount += 1
  }

  const switchStudyCore = (
    override: Partial<MprHostConnectionConfig>,
  ): Promise<ViewerState | null> => {
    studyOpsAbort?.abort()
    clearSurfaceMesh()
    return openCore({ ...override, reuseViewer: true })
  }

  const openSynthetic = async (synthOpts?: {
    readonly sliceDelayMs?: number
    readonly ignoreAbortOnDelay?: boolean
    readonly hydrateMpr?: boolean
    readonly initialCrosshairVoxel?: readonly [number, number, number]
    readonly reuseViewer?: boolean
    readonly volumeRef?: ArtifactRef
    readonly segmentationRef?: ArtifactRef
    readonly name?: string
    readonly projectId?: string
    readonly permissions?: readonly string[]
    readonly authSessionId?: string
    readonly studySessionId?: string
    readonly tumorHu?: number
    readonly waitForMpr?: boolean
  }): Promise<ViewerState | null> => {
    const { volumeRef, segmentationRef, dataSource } =
      createSyntheticViewerDataSource({
        sliceDelayMs: synthOpts?.sliceDelayMs ?? 0,
        ignoreAbortOnDelay: synthOpts?.ignoreAbortOnDelay ?? false,
        volumeRef: synthOpts?.volumeRef,
        segmentationRef: synthOpts?.segmentationRef,
        name: synthOpts?.name,
        projectId: synthOpts?.projectId,
        permissions: synthOpts?.permissions,
        authSessionId: synthOpts?.authSessionId,
        tumorHu: synthOpts?.tumorHu,
      })
    return openWithDataSource(dataSource, volumeRef, {
      segmentationRef,
      initialCrosshairVoxel: synthOpts?.initialCrosshairVoxel ?? [28, 30, 24],
      hydrateMpr: synthOpts?.hydrateMpr ?? true,
      waitForMpr: synthOpts?.waitForMpr ?? false,
      reuseViewer: synthOpts?.reuseViewer ?? false,
      studySessionId: synthOpts?.studySessionId,
      projectId: synthOpts?.projectId ?? "proj-synthetic",
      permissions: synthOpts?.permissions,
      authSessionId: synthOpts?.authSessionId,
    })
  }

  const openTwoDOnly = async (twoDOpts?: {
    readonly reuseViewer?: boolean
  }): Promise<ViewerState | null> => {
    const { volumeRef, dataSource } = createTwoDOnlyViewerDataSource()
    return openWithDataSource(dataSource, volumeRef, {
      hydrateMpr: false,
      reuseViewer: twoDOpts?.reuseViewer ?? Boolean(viewer),
      studySessionId: `study-2d-only-${Date.now()}`,
      projectId: "proj-2d-only",
      permissions: ["artifact:read", "artifact:write"],
      authSessionId: "auth-2d-only",
    })
  }

  const runSlowStudySwitchDemo = async (demoOpts?: {
    readonly studyADelayMs?: number
    readonly targetCoreConfig?: Partial<MprHostConnectionConfig>
  }) => {
    const delayMs = demoOpts?.studyADelayMs ?? 250
    const studyASessionId = `study-a-slow-${Date.now()}`
    const studyBSessionId =
      demoOpts?.targetCoreConfig?.studySessionId ?? `study-b-fast-${Date.now()}`

    const slowA = createSyntheticViewerDataSource({
      sliceDelayMs: delayMs,
      ignoreAbortOnDelay: true,
      volumeRef: { id: "vol-study-a-slow", revision: 1 },
      segmentationRef: { id: "seg-study-a-slow", revision: 1 },
      name: "Study A (Slow Stalled)",
      projectId: "proj-study-a",
      permissions: ["artifact:read", "artifact:write", "study-a:restricted"],
      authSessionId: "auth-token-study-a",
      tumorHu: 350,
    })

    // Ensure a mounted viewer exists, start slow Study A without awaiting it
    const ctrl =
      viewer && !viewer.snapshot().disposed
        ? viewer
        : mountFreshViewer(slowA.dataSource, { hydrateMpr: true })
    firstFrameEvents.length = 0
    mprReadyEvents.length = 0
    progressEvents.length = 0
    errorEvents.length = 0

    const openAPromise = ctrl.open(slowA.volumeRef, {
      dataSource: slowA.dataSource,
      studySessionId: studyASessionId,
      projectId: "proj-study-a",
      workspaceId: "ws-study-a",
      permissions: ["artifact:read", "artifact:write", "study-a:restricted"],
      authSessionId: "auth-token-study-a",
      segmentation: slowA.segmentationRef,
      initialCrosshairVoxel: [28, 30, 24],
      hydrateMpr: true,
    })
    openAPromise.catch(() => {})

    // Wait briefly so Study A's slow slice fetch is genuinely in-flight, then switch immediately to Study B
    await new Promise((r) => setTimeout(r, 25))

    if (demoOpts?.targetCoreConfig) {
      await openCore({
        ...demoOpts.targetCoreConfig,
        reuseViewer: true,
        studySessionId: studyBSessionId,
        waitForMpr: true,
      })
    } else {
      await openSynthetic({
        reuseViewer: true,
        volumeRef: { id: "vol-study-b-fast", revision: 2 },
        segmentationRef: { id: "seg-study-b-fast", revision: 2 },
        name: "Study B (Fast Active)",
        projectId: "proj-study-b",
        permissions: ["artifact:read", "observation:read"],
        authSessionId: "auth-token-study-b",
        studySessionId: studyBSessionId,
        tumorHu: 77,
        waitForMpr: true,
      })
    }

    // Wait past Study A's delay so its late-resolving response fires and is strictly isolated to Study A
    await new Promise((r) => setTimeout(r, delayMs + 80))

    const stateAfterSwitch = viewer?.snapshot() ?? lastState
    if (stateAfterSwitch) renderStateToDom(stateAfterSwitch)
    return {
      studyASessionId,
      studyBSessionId: stateAfterSwitch?.studySessionId ?? null,
      stateAfterSwitch,
      isolatedLateEvents: [...isolatedLateEvents],
    }
  }

  const simulateLowVram = async (
    overrides?: Partial<ResourceBudgetLimits>,
  ): Promise<ResourceBudgetSnapshot | null> => {
    if (!viewer) return null
    // Tight budget triggers full 4-step degradation:
    // Step 1 evict unpinned -> Step 2 pause prefetch -> Step 3 reduce/disable preview mesh -> Step 4 local-fullres-reslice
    return viewer.setBudgetLimits({
      cpuDataBudgetBytes: 8 * 1024 * 1024,
      imageCacheBudgetBytes: 1 * 1024 * 1024,
      gpuBudgetBytes: 4 * 1024 * 1024,
      watermarkHighRatio: 0.8,
      watermarkCriticalRatio: 1.0,
      ...overrides,
    })
  }

  const recoverFromDegradation = async (): Promise<ResourceBudgetSnapshot | null> => {
    if (!viewer) return null
    return viewer.recoverFromDegradation()
  }

  const setBudgetLimits = async (
    overrides: Partial<ResourceBudgetLimits>,
  ): Promise<ResourceBudgetSnapshot | null> => {
    if (!viewer) return null
    return viewer.setBudgetLimits(overrides)
  }

  const simulateContextLoss = () => {
    viewer?.simulateContextLoss()
  }

  const restoreContext = async (): Promise<ViewerState | null> => {
    if (!viewer) return null
    const st = await viewer.restoreContext()
    toolGuardReadout.textContent =
      "Context recovered from pinned revision — quantitative tools re-enabled."
    return st
  }

  const setDocumentHidden = (hidden: boolean) => {
    viewer?.setDocumentHidden(hidden)
  }

  const setFrameQuality = (quality: FrameQuality, reason?: string | null) => {
    viewer?.setFrameQuality(quality, reason)
  }

  const invalidateSpatialMapping = (reason?: string) => {
    viewer?.invalidateSpatialMapping(reason)
  }

  const revalidateSpatialMapping = () => {
    viewer?.revalidateSpatialMapping()
  }

  const setInteractionMode = (mode: ViewerInteractionMode): void => {
    if (!viewer) return
    if (mode === "length" && !viewer.snapshot().capabilities.canMeasure3D) {
      tryQuantitativeAction("measure-3d")
      return
    }
    viewer.setInteractionMode(mode)
  }

  const getInteractionMode = (): ViewerInteractionMode =>
    viewer?.getInteractionMode() ?? "crosshair"

  const hydrateCoreDistanceMeasurements = (
    measurements: readonly CoreDistanceMeasurementInput[],
  ): readonly ViewerDistanceMeasurementRecord[] => {
    if (!viewer) return []
    const hydrated = viewer.hydrateCoreDistanceMeasurements(measurements)
    renderStateToDom(viewer.snapshot())
    return hydrated
  }

  const loadCoreDistanceMeasurements = async (
    override?: Partial<MprHostConnectionConfig>,
  ): Promise<readonly ViewerDistanceMeasurementRecord[]> => {
    const activeViewer = viewer
    if (disposed || !activeViewer) return []
    const state = activeViewer.snapshot()
    const startGen = state.openGeneration
    const frameId = state.grid?.spatial.frameId
    if (!frameId || !state.capabilities.canMeasure3D) return []
    const signal = studyOpsAbort?.signal
    const isStillCurrent = (): boolean =>
      !disposed &&
      !signal?.aborted &&
      viewer === activeViewer &&
      activeViewer.snapshot().openGeneration === startGen

    let project = activeProjectClient
    if (!project || override) {
      const baseUrl = override?.baseUrl ?? baseUrlInput.value.trim()
      const workspaceId = override?.workspaceId ?? workspaceInput.value.trim()
      const projectId = override?.projectId ?? projectInput.value.trim()
      if (!baseUrl || !workspaceId || !projectId) return []
      const sessionToken =
        override && "sessionToken" in override
          ? override.sessionToken
          : sessionInput.value.trim() || undefined
      const token =
        override && "token" in override
          ? override.token
          : options.initialConfig?.token
      const client = createClient({
        baseUrl,
        workspaceId,
        projectId,
        ...(token ? { token } : {}),
        ...(sessionToken ? { sessionToken } : {}),
        ...(override?.origin ? { origin: override.origin } : {}),
        ...(override?.fetchImpl ? { fetch: override.fetchImpl } : {}),
      })
      project = client.projects.open(projectId, { workspaceId })
      if (!override) {
        activeProjectClient = project
      }
    }

    const toHydrate: CoreDistanceMeasurementInput[] = []
    let cursor: string | undefined
    const maxPages = 10
    for (let page = 0; page < maxPages; page += 1) {
      if (!isStillCurrent()) return []
      const listed = await project.artifacts.list({
        kind: "measurement",
        limit: 100,
        ...(cursor ? { cursor } : {}),
        signal,
      })
      if (!isStillCurrent()) return []
      for (const item of listed.items) {
        if (!isStillCurrent()) return []
        try {
          const rev = await project.artifacts.getRevision(
            item.id,
            item.latestRevision,
            { signal },
          )
          if (!isStillCurrent()) return []
          const parsed = DistanceMeasurementPayloadSchema.safeParse(
            rev.payload ?? rev.revision?.payload,
          )
          if (!parsed.success || parsed.data.frameId !== frameId) continue
          toHydrate.push({
            measurementRef: { id: item.id, revision: item.latestRevision },
            pointALps: parsed.data.pointA,
            pointBLps: parsed.data.pointB,
            distanceMm: parsed.data.distanceMm,
            unit: parsed.data.unit,
            frameId: parsed.data.frameId,
            labelA: parsed.data.endpointA.label,
            labelB: parsed.data.endpointB.label,
          })
        } catch {
          // Ignore non-distance or unreadable measurement artifacts
        }
      }
      if (!listed.nextCursor) break
      cursor = listed.nextCursor
    }
    if (!isStillCurrent() || toHydrate.length === 0) return []
    return hydrateCoreDistanceMeasurements(toHydrate)
  }

  const createCoreDistanceMeasurement = async (
    pointALps: Vec3,
    pointBLps: Vec3,
    opts?: {
      readonly labelA?: string
      readonly labelB?: string
      readonly idempotencyKey?: string
    },
  ): Promise<ViewerDistanceMeasurementRecord | null> => {
    const activeViewer = viewer
    if (disposed || !activeViewer || !activeProjectClient) return null
    activeViewer.assertQuantitativeActionAllowed("measure-3d")
    const state = activeViewer.snapshot()
    if (!state.grid || !state.volumeRef) return null
    const startGen = state.openGeneration
    const seq = ++distanceCommitSeq
    const committed = await submitCorePointDistance({
      pointALps,
      pointBLps,
      frameId: state.grid.spatial.frameId,
      volumeRef: state.volumeRef,
      labelA: opts?.labelA ?? `Host_A_${seq}`,
      labelB: opts?.labelB ?? `Host_B_${seq}`,
      idempotencyKeyBase:
        opts?.idempotencyKey ??
        `host-create-dist:${hostMountNonce}:${state.volumeRef.id}@${state.volumeRef.revision}:${formatCoordKey6(pointALps)}:${formatCoordKey6(pointBLps)}:s${seq}`,
    })
    if (
      !committed ||
      disposed ||
      viewer !== activeViewer ||
      activeViewer.snapshot().openGeneration !== startGen
    ) {
      return null
    }
    const hydrated = hydrateCoreDistanceMeasurements([committed])
    return hydrated[0] ?? null
  }

  const tryQuantitativeAction = (
    action: QuantitativeActionKind,
  ): QuantitativeActionResult => {
    if (!viewer) {
      return {
        ok: false,
        code: "VIEWER_NOT_READY",
        message: "Viewer is not mounted.",
      }
    }
    const res = viewer.tryQuantitativeAction(action, () => ({
      action,
      voxelXYZ: viewer?.snapshot().crosshair?.voxelXYZ ?? null,
      worldLPS: viewer?.snapshot().crosshair?.worldLPS ?? null,
    }))
    toolGuardReadout.textContent = res.ok
      ? `ALLOWED: ${action} succeeded on verified lossless 3D geometry.`
      : `BLOCKED [${res.code}]: ${res.message}`
    return res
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
  twoDOnlyBtn.addEventListener(
    "click",
    () => {
      void openTwoDOnly()
    },
    listenerOpts,
  )
  studySwitchBtn.addEventListener(
    "click",
    () => {
      void runSlowStudySwitchDemo()
    },
    listenerOpts,
  )
  editToolBtn.addEventListener(
    "click",
    () => {
      tryQuantitativeAction("edit")
    },
    listenerOpts,
  )
  measureToolBtn.addEventListener(
    "click",
    () => {
      tryQuantitativeAction("measure-3d")
    },
    listenerOpts,
  )
  observeToolBtn.addEventListener(
    "click",
    () => {
      tryQuantitativeAction("observe-quantitative")
    },
    listenerOpts,
  )
  markIncompleteBtn.addEventListener(
    "click",
    () => setFrameQuality("incomplete-frames", "Simulated missing slice gap"),
    listenerOpts,
  )
  markLossyBtn.addEventListener(
    "click",
    () => setFrameQuality("lossy-placeholder", "Simulated lossy preview frame"),
    listenerOpts,
  )
  markStaleBtn.addEventListener(
    "click",
    () => invalidateSpatialMapping("Simulated stale spatial transform mapping"),
    listenerOpts,
  )
  revalidateBtn.addEventListener(
    "click",
    () => setFrameQuality("verified-lossless"),
    listenerOpts,
  )
  simLowVramBtn.addEventListener(
    "click",
    () => {
      void simulateLowVram()
    },
    listenerOpts,
  )
  restoreBudgetBtn.addEventListener(
    "click",
    () => {
      void recoverFromDegradation()
    },
    listenerOpts,
  )
  simContextLossBtn.addEventListener(
    "click",
    () => simulateContextLoss(),
    listenerOpts,
  )
  restoreContextBtn.addEventListener(
    "click",
    () => {
      void restoreContext()
    },
    listenerOpts,
  )
  toggleHiddenBtn.addEventListener(
    "click",
    () => {
      const cur = viewer?.snapshot().visibilityPaused ?? false
      setDocumentHidden(!cur)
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
  crosshairModeBtn.addEventListener(
    "click",
    () => {
      setInteractionMode("crosshair")
    },
    listenerOpts,
  )
  lengthModeBtn.addEventListener(
    "click",
    () => {
      setInteractionMode("length")
    },
    listenerOpts,
  )
  root.addEventListener(
    "keydown",
    (ev) => {
      const target = ev.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return
      }
      if (ev.key.toLowerCase() === "r" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        if (!viewer?.snapshot().capabilities.canMeasure3D) return
        ev.preventDefault()
        setInteractionMode("length")
      } else if (ev.key === "Escape") {
        viewer?.cancelActiveDistancePick()
      }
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
    studyOpsAbort?.abort()
    studyOpsAbort = null
    activeProjectClient = null
    lifecycleAbort.abort()
    hostAbort?.abort()
    if (viewer) {
      viewer.dispose()
      lastState = viewer.snapshot()
      viewer = null
    }
    clearSurfaceMesh()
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
    loadSurfaceMeshFromCore,
    setSurfaceCameraOrbit,
    clearSurfaceMesh,
    getSurfaceTelemetry,
    openCore,
    switchStudyCore,
    openSynthetic,
    openTwoDOnly,
    runSlowStudySwitchDemo,
    openWithDataSource,
    simulateLowVram,
    recoverFromDegradation,
    setBudgetLimits,
    simulateContextLoss,
    restoreContext,
    setDocumentHidden,
    setFrameQuality,
    invalidateSpatialMapping,
    revalidateSpatialMapping,
    tryQuantitativeAction,
    setInteractionMode,
    getInteractionMode,
    hydrateCoreDistanceMeasurements,
    loadCoreDistanceMeasurements,
    createCoreDistanceMeasurement,
    whenMprReady: () => {
      if (!viewer) return Promise.reject(new Error("Viewer not mounted."))
      return viewer.whenMprReady()
    },
    getViewer: () => viewer,
    getState: () => viewer?.snapshot() ?? lastState,
    getFirstFrameEvents: () => [...firstFrameEvents],
    getMprReadyEvents: () => [...mprReadyEvents],
    getProgressEvents: () => [...progressEvents],
    getErrorEvents: () => [...errorEvents],
    getIsolatedLateEvents: () => [...isolatedLateEvents],
    probePlaneLandmarks: () => viewer?.probePlaneLandmarks() ?? null,
    getDataIntegrityDigest: () => viewer?.getDataIntegrityDigest() ?? null,
    abortHostSignal: () => {
      hostAbort?.abort()
    },
    unmount,
    dispose: unmount,
  }
}
