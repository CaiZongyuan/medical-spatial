import {
  HealthResponseSchema,
  type HealthResponse,
  type HuSample,
} from "@medical-spatial/contracts"
import {
  DEFAULT_WINDOW_LEVEL_PRESETS,
  M0ViewerController,
  type M0ViewerState,
  type ResourceTelemetrySnapshot,
} from "@medical-spatial/imaging"
import {
  createSyntheticHostDataset,
  loadM0DatasetFromServer,
} from "./m0-loader.js"

export type HostDataMode = "auto" | "m0" | "synthetic" | "missing"

export interface DemoViewportOptions {
  serverUrl: string
  dataMode?: HostDataMode
  initialSliceIndex?: number
  fetchImpl?: typeof fetch
  onStateChange?: (state: DemoViewportState) => void
}

export interface DemoViewportState {
  mounted: boolean
  disposed: boolean
  dataMode: HostDataMode
  activeSource: "loading" | "m0-real" | "synthetic" | "missing"
  sliceIndex: number
  windowPreset: string
  healthStatus: "loading" | "ok" | "degraded" | "error"
  health: HealthResponse | null
  errorMessage: string | null
  abortedRequests: number
  viewerState: M0ViewerState | null
}

export interface DemoViewportHandle {
  refreshHealth(): Promise<HealthResponse | null>
  recoverWorker(): Promise<HealthResponse | null>
  loadMode(mode: HostDataMode): Promise<void>
  setSliceIndex(index: number): void
  setCrosshairVoxel(voxelXYZ: [number, number, number]): void
  setWindowPreset(presetId: string): void
  setSegmentVisibility(segmentNumber: number, visible: boolean): void
  setSegmentOpacity(segmentNumber: number, opacity: number): void
  setSurfaceCameraOrbit(
    azimuthRad: number,
    elevationRad: number,
    zoomFactor?: number,
  ): void
  probeCornerstoneLandmarks(): ReturnType<
    M0ViewerController["probeCornerstoneViewportLandmarks"]
  >
  getTelemetry(): ResourceTelemetrySnapshot
  getState(): DemoViewportState
  unmount(): void
  dispose(): void
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function mountDemoViewport(
  container: HTMLElement,
  options: DemoViewportOptions,
): DemoViewportHandle {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const baseUrl = options.serverUrl.replace(/\/+$/, "")
  const lifecycleAbort = new AbortController()
  let healthAbort: AbortController | null = null
  let datasetAbort: AbortController | null = null

  const state: DemoViewportState = {
    mounted: true,
    disposed: false,
    dataMode: options.dataMode ?? "auto",
    activeSource: "loading",
    sliceIndex: options.initialSliceIndex ?? 0,
    windowPreset: DEFAULT_WINDOW_LEVEL_PRESETS[0].id,
    healthStatus: "loading",
    health: null,
    errorMessage: null,
    abortedRequests: 0,
    viewerState: null,
  }

  let activeLandmarks: HuSample[] = []
  let maxSliceZ = 140

  const emit = () => {
    options.onStateChange?.({ ...state })
  }

  // Build native DOM workspace (zero React, zero Studio)
  const root = document.createElement("div")
  root.className = "ms-demo-viewport"
  root.setAttribute("data-testid", "ms-demo-viewport")

  // 2x2 Viewport Grid: Axial, Coronal, Sagittal, 3D LPS Surface
  const viewportGrid = document.createElement("div")
  viewportGrid.className = "ms-viewport-grid"

  const makeViewportCell = (
    planeKey: string,
    title: string,
  ): { cell: HTMLDivElement; body: HTMLDivElement } => {
    const cell = document.createElement("div")
    cell.className = `ms-vp-cell ms-vp-cell-${planeKey}`
    cell.setAttribute("data-testid", `vp-cell-${planeKey}`)
    const body = document.createElement("div")
    body.className = "ms-vp-canvas-host"
    body.setAttribute("aria-label", title)
    cell.append(body)
    return { cell, body }
  }

  const axialCell = makeViewportCell("axial", "Axial MPR viewport")
  const coronalCell = makeViewportCell("coronal", "Coronal MPR viewport")
  const sagittalCell = makeViewportCell("sagittal", "Sagittal MPR viewport")
  const surfaceCell = makeViewportCell("surface3d", "3D LPS Surface viewport")

  viewportGrid.append(
    axialCell.cell,
    coronalCell.cell,
    sagittalCell.cell,
    surfaceCell.cell,
  )

  // Right-hand inspector sidebar
  const inspector = document.createElement("aside")
  inspector.className = "ms-inspector"

  // 1. Quantitative Guard Banner
  const quantBanner = document.createElement("div")
  quantBanner.className = "ms-quant-banner"
  quantBanner.setAttribute("data-testid", "quantitative-status")
  quantBanner.setAttribute("data-ready", "false")

  // 2. Data Mode & Window/Level Controls
  const controlsCard = document.createElement("section")
  controlsCard.className = "ms-card"

  const controlsHeading = document.createElement("h2")
  controlsHeading.textContent = "Dataset & Display"

  const modeRow = document.createElement("div")
  modeRow.className = "ms-control-row"
  const modeLabel = document.createElement("label")
  modeLabel.textContent = "Source Mode"
  const modeSelect = document.createElement("select")
  modeSelect.setAttribute("data-testid", "data-mode-select")
  for (const [val, text] of [
    ["auto", "Auto (Real M0 -> Synthetic)"],
    ["m0", "Real M0 CRLM-CT-1005 (Core HTTP)"],
    ["synthetic", "Synthetic Offline Phantom"],
    ["missing", "Missing Input (Quantitative Guard)"],
  ] as const) {
    const opt = document.createElement("option")
    opt.value = val
    opt.textContent = text
    opt.selected = val === state.dataMode
    modeSelect.append(opt)
  }
  modeRow.append(modeLabel, modeSelect)

  const presetRow = document.createElement("div")
  presetRow.className = "ms-control-row"
  const presetLabel = document.createElement("label")
  presetLabel.textContent = "Window / Level"
  const presetSelect = document.createElement("select")
  presetSelect.setAttribute("data-testid", "window-preset")
  for (const preset of DEFAULT_WINDOW_LEVEL_PRESETS) {
    const opt = document.createElement("option")
    opt.value = preset.id
    opt.textContent = preset.label
    opt.selected = preset.id === state.windowPreset
    presetSelect.append(opt)
  }
  presetRow.append(presetLabel, presetSelect)

  const sliceRow = document.createElement("div")
  sliceRow.className = "ms-control-row"
  const sliceLabel = document.createElement("label")
  sliceLabel.textContent = "Axial Z (0-based): 0"
  const sliceInput = document.createElement("input")
  sliceInput.type = "range"
  sliceInput.min = "0"
  sliceInput.max = String(maxSliceZ)
  sliceInput.value = "0"
  sliceInput.setAttribute("data-testid", "slice-slider")
  sliceRow.append(sliceLabel, sliceInput)

  controlsCard.append(controlsHeading, modeRow, presetRow, sliceRow)

  // 3. Crosshair, Landmark Jump & Raw HU Readout
  const readoutCard = document.createElement("section")
  readoutCard.className = "ms-card"
  const readoutHeading = document.createElement("h2")
  readoutHeading.textContent = "Crosshair & Quantitative Readout"

  const landmarkButtonsDiv = document.createElement("div")
  landmarkButtonsDiv.className = "ms-landmark-buttons"
  landmarkButtonsDiv.setAttribute("data-testid", "landmark-buttons")

  const readoutGrid = document.createElement("dl")
  readoutGrid.className = "ms-readout-dl"

  const makeReadoutField = (label: string, testId: string): HTMLElement => {
    const dt = document.createElement("dt")
    dt.textContent = label
    const dd = document.createElement("dd")
    dd.setAttribute("data-testid", testId)
    dd.textContent = "N/A"
    readoutGrid.append(dt, dd)
    return dd
  }

  const voxelValEl = makeReadoutField("Voxel [x, y, z]", "readout-voxel")
  const lpsValEl = makeReadoutField("World LPS (mm)", "readout-lps")
  const huValEl = makeReadoutField("Raw HU", "readout-hu")
  const hitSegEl = makeReadoutField("Hit Segments", "readout-hit-segments")
  const orientValEl = makeReadoutField("Orientations", "readout-orientations")

  readoutCard.append(readoutHeading, landmarkButtonsDiv, readoutGrid)

  // 4. Overlapping Segments & 3D Surfaces Controls
  const segmentsCard = document.createElement("section")
  segmentsCard.className = "ms-card"
  const segmentsHeading = document.createElement("h2")
  segmentsHeading.textContent = "Overlapping Segments & VTK Surfaces"
  const segmentsList = document.createElement("div")
  segmentsList.className = "ms-segments-list"
  segmentsList.setAttribute("data-testid", "segments-list")
  segmentsCard.append(segmentsHeading, segmentsList)

  // 5. Resource Telemetry Card
  const telemetryCard = document.createElement("section")
  telemetryCard.className = "ms-card"
  const telemetryHeading = document.createElement("h2")
  telemetryHeading.textContent = "Resource & GPU Telemetry"
  const telemetryPre = document.createElement("pre")
  telemetryPre.className = "ms-details"
  telemetryPre.setAttribute("data-testid", "telemetry-json")
  telemetryCard.append(telemetryHeading, telemetryPre)

  // 6. Core Health Card (preserved from MS-01 contract)
  const healthCard = document.createElement("section")
  healthCard.className = "ms-card ms-health-panel"
  const statusRow = document.createElement("div")
  statusRow.className = "ms-status-row"
  const statusPill = document.createElement("span")
  statusPill.className = "ms-pill"
  statusPill.setAttribute("data-testid", "health-status-pill")
  statusPill.setAttribute("data-status", "loading")
  statusPill.textContent = "loading"

  const refreshBtn = document.createElement("button")
  refreshBtn.type = "button"
  refreshBtn.textContent = "Refresh Health"
  refreshBtn.setAttribute("data-testid", "refresh-health-btn")

  const recoverBtn = document.createElement("button")
  recoverBtn.type = "button"
  recoverBtn.textContent = "Recover Worker"
  recoverBtn.setAttribute("data-testid", "recover-worker-btn")

  statusRow.append(statusPill, refreshBtn, recoverBtn)
  const summaryEl = document.createElement("div")
  summaryEl.className = "ms-health-summary"
  summaryEl.setAttribute("data-testid", "health-summary")
  const detailsPre = document.createElement("pre")
  detailsPre.className = "ms-details ms-health-pre"
  detailsPre.setAttribute("data-testid", "health-json")
  healthCard.append(statusRow, summaryEl, detailsPre)

  inspector.append(
    quantBanner,
    controlsCard,
    readoutCard,
    segmentsCard,
    telemetryCard,
    healthCard,
  )

  root.append(viewportGrid, inspector)
  container.replaceChildren(root)

  // Instantiate Pure Browser Imaging Controller (@medical-spatial/imaging)
  const controller = new M0ViewerController({
    axial: axialCell.body,
    coronal: coronalCell.body,
    sagittal: sagittalCell.body,
    surface3d: surfaceCell.body,
  })

  const renderSegmentControls = (vState: M0ViewerState) => {
    segmentsList.replaceChildren()
    if (!vState.quantitativeStatus.ready || vState.segments.length === 0) {
      const emptyNote = document.createElement("p")
      emptyNote.className = "ms-muted"
      emptyNote.textContent = "Quantitative segment metrics blocked (missing valid input)."
      segmentsList.append(emptyNote)
      return
    }

    for (const seg of vState.segments) {
      const surf = vState.surfaces.find(
        (s) => s.segmentNumber === seg.segmentNumber,
      )
      const row = document.createElement("div")
      row.className = "ms-seg-row"
      row.setAttribute("data-testid", `segment-row-${seg.segmentNumber}`)

      const header = document.createElement("div")
      header.className = "ms-seg-header"

      const checkLabel = document.createElement("label")
      checkLabel.className = "ms-seg-toggle"
      const checkbox = document.createElement("input")
      checkbox.type = "checkbox"
      checkbox.checked = seg.visible
      checkbox.setAttribute(
        "data-testid",
        `segment-toggle-${seg.segmentNumber}`,
      )
      checkbox.addEventListener("change", () => {
        controller.setSegmentVisibility(seg.segmentNumber, checkbox.checked)
      })

      const swatch = document.createElement("span")
      swatch.className = "ms-swatch"
      swatch.style.backgroundColor = `rgb(${seg.colorRgb[0]}, ${seg.colorRgb[1]}, ${seg.colorRgb[2]})`

      const nameSpan = document.createElement("strong")
      nameSpan.textContent = `#${seg.segmentNumber} ${seg.label}`
      checkLabel.append(checkbox, swatch, nameSpan)

      const opacityInput = document.createElement("input")
      opacityInput.type = "range"
      opacityInput.min = "0"
      opacityInput.max = "1"
      opacityInput.step = "0.05"
      opacityInput.value = String(seg.opacity)
      opacityInput.setAttribute(
        "data-testid",
        `segment-opacity-${seg.segmentNumber}`,
      )
      opacityInput.addEventListener("input", () => {
        controller.setSegmentOpacity(
          seg.segmentNumber,
          Number(opacityInput.value),
        )
      })
      header.append(checkLabel, opacityInput)

      const metrics = document.createElement("div")
      metrics.className = "ms-seg-metrics"
      metrics.setAttribute("data-testid", `segment-metrics-${seg.segmentNumber}`)
      const voxText =
        seg.voxelCount === null ? "BLOCKED" : seg.voxelCount.toLocaleString()
      const volText =
        seg.volumeMl === null ? "BLOCKED" : `${seg.volumeMl.toFixed(3)} mL`
      const surfText = surf
        ? ` · Mesh: ${surf.triangleCount.toLocaleString()} tris (enclosed ${(surf.surfaceEnclosedVolumeMm3 / 1000).toFixed(3)} mL)`
        : ""
      metrics.textContent = `Mask: ${voxText} voxels (${volText})${surfText}`

      row.append(header, metrics)
      segmentsList.append(row)
    }
  }

  const renderLandmarkButtons = () => {
    landmarkButtonsDiv.replaceChildren()
    for (const lm of activeLandmarks) {
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = "ms-lm-btn"
      btn.setAttribute("data-testid", `landmark-btn-${lm.id}`)
      btn.textContent = `${lm.id} [${lm.voxelXYZ.join(",")}]`
      btn.addEventListener("click", () => {
        controller.setCrosshairVoxel(lm.voxelXYZ)
      })
      landmarkButtonsDiv.append(btn)
    }
  }

  const updateViewerDom = (vState: M0ViewerState) => {
    if (state.disposed) return
    state.viewerState = vState
    state.windowPreset = vState.windowLevel.presetId
    if (vState.crosshair) {
      state.sliceIndex = vState.crosshair.voxelXYZ[2]
    }

    quantBanner.setAttribute("data-ready", String(vState.quantitativeStatus.ready))
    quantBanner.setAttribute(
      "data-reason-code",
      vState.quantitativeStatus.reasonCode ?? "READY",
    )
    if (vState.quantitativeStatus.ready) {
      quantBanner.className = "ms-quant-banner ms-quant-ready"
      quantBanner.textContent = `QUANTITATIVE READY · Case ${vState.caseId ?? "unknown"} · Mode ${vState.renderMode}`
    } else {
      quantBanner.className = "ms-quant-banner ms-quant-blocked"
      quantBanner.textContent = `${vState.quantitativeStatus.reasonCode ?? "QUANTITATIVE_BLOCKED"}: ${vState.quantitativeStatus.message ?? "Missing valid inputs."}`
    }

    if (vState.crosshair && vState.quantitativeStatus.ready) {
      const [vx, vy, vz] = vState.crosshair.voxelXYZ
      sliceLabel.textContent = `Axial Z (0-based): ${vz}/${maxSliceZ}`
      sliceInput.max = String(maxSliceZ)
      sliceInput.value = String(vz)
      voxelValEl.textContent = `[${vx}, ${vy}, ${vz}]`
      lpsValEl.textContent = `(${vState.crosshair.worldLPS[0].toFixed(3)}, ${vState.crosshair.worldLPS[1].toFixed(3)}, ${vState.crosshair.worldLPS[2].toFixed(3)}) mm`
      huValEl.textContent =
        vState.crosshair.hu === null
          ? "BLOCKED"
          : `${vState.crosshair.hu.toFixed(1)} HU (raw=${vState.crosshair.rawValue})`
      hitSegEl.textContent =
        vState.crosshair.hitSegments.length > 0
          ? vState.crosshair.hitSegments
              .map((s) => `#${s.segmentNumber} ${s.label}`)
              .join(", ")
          : "(background)"
    } else {
      voxelValEl.textContent = "BLOCKED"
      lpsValEl.textContent = "BLOCKED"
      huValEl.textContent = "BLOCKED"
      hitSegEl.textContent = "BLOCKED"
    }

    const o = vState.orientationLabels
    orientValEl.textContent = `Ax[${o.axial.top}/${o.axial.bottom}/${o.axial.left}/${o.axial.right}] Cor[${o.coronal.top}/${o.coronal.bottom}/${o.coronal.left}/${o.coronal.right}] Sag[${o.sagittal.top}/${o.sagittal.bottom}/${o.sagittal.left}/${o.sagittal.right}]`

    renderSegmentControls(vState)

    const t = vState.telemetry
    telemetryPre.textContent = JSON.stringify(
      {
        cornerstoneCachedVolumes: t.cornerstoneCachedVolumeCount,
        cornerstoneCache: formatMiB(t.cornerstoneCacheBytes),
        cornerstoneGpuLedger: formatMiB(t.cornerstoneGpuMemoryBytes),
        estimatedCt3DTexture: formatMiB(t.estimatedCtTextureBytes),
        maskBuffers: formatMiB(t.maskBufferBytes),
        surfaceGpuVboIbo: formatMiB(t.surfaceGpuBytes),
        activeViewports: t.activeViewportCount,
        jsHeapUsed:
          t.jsHeapUsedBytes === null ? "unavailable" : formatMiB(t.jsHeapUsedBytes),
        webgl2: {
          available: t.driverLimits.webgl2Available,
          renderer: t.driverLimits.renderer,
          max3DTextureSize: t.driverLimits.max3DTextureSize,
          norm16: t.driverLimits.extTextureNorm16,
          bytesPerVoxel: t.driverLimits.bytesPerVoxelEstimate,
        },
      },
      null,
      2,
    )

    emit()
  }

  controller.subscribe(updateViewerDom)

  const updateHealthDom = () => {
    if (state.disposed) return
    statusPill.setAttribute("data-status", state.healthStatus)
    statusPill.textContent = state.healthStatus

    if (state.health) {
      const { service, sqlite, worker } = state.health.data
      const reasonText = worker.degradedReason
        ? ` · Degraded (${worker.degradedReason.code}): ${worker.degradedReason.message}`
        : ""
      summaryEl.textContent = `Service ${service.version} (${service.nodeVersion}) · SQLite ${sqlite.driver} (${sqlite.status}) · Worker ${worker.status} (proto=${String(worker.protocolVersion)})${reasonText}`
      detailsPre.textContent = JSON.stringify(state.health, null, 2)
    } else if (state.errorMessage) {
      summaryEl.textContent = state.errorMessage
      detailsPre.textContent = JSON.stringify(
        { status: "error", message: state.errorMessage },
        null,
        2,
      )
    } else {
      summaryEl.textContent = "Querying Core Service /v1/health..."
      detailsPre.textContent = ""
    }
  }

  const callHealthEndpoint = async (
    path: "/v1/health" | "/v1/worker/recover",
    method: "GET" | "POST",
  ): Promise<HealthResponse | null> => {
    if (state.disposed) return null

    if (healthAbort) {
      healthAbort.abort()
      state.abortedRequests += 1
    }
    const reqCtrl = new AbortController()
    healthAbort = reqCtrl

    const onLifecycleAbort = () => {
      reqCtrl.abort()
      state.abortedRequests += 1
    }
    lifecycleAbort.signal.addEventListener("abort", onLifecycleAbort, {
      once: true,
    })

    state.healthStatus = "loading"
    state.errorMessage = null
    updateHealthDom()
    emit()

    try {
      const response = await fetchFn(`${baseUrl}${path}`, {
        method,
        signal: reqCtrl.signal,
      })
      if (state.disposed || reqCtrl.signal.aborted) return null
      if (!response.ok) {
        throw new Error(`Core Service returned HTTP ${response.status}`)
      }
      const parsed = HealthResponseSchema.parse(await response.json())
      if (state.disposed || reqCtrl.signal.aborted) return null
      state.health = parsed
      state.healthStatus = parsed.data.status
      state.errorMessage = null
      updateHealthDom()
      emit()
      return parsed
    } catch (err) {
      if (state.disposed || reqCtrl.signal.aborted) return null
      state.health = null
      state.healthStatus = "error"
      state.errorMessage =
        err instanceof Error ? err.message : "Failed to reach Core Service"
      updateHealthDom()
      emit()
      return null
    } finally {
      lifecycleAbort.signal.removeEventListener("abort", onLifecycleAbort)
      if (healthAbort === reqCtrl) healthAbort = null
    }
  }

  const loadMode = async (mode: HostDataMode): Promise<void> => {
    if (state.disposed) return
    state.dataMode = mode
    modeSelect.value = mode

    if (datasetAbort) {
      datasetAbort.abort()
      state.abortedRequests += 1
    }
    const reqCtrl = new AbortController()
    datasetAbort = reqCtrl

    const onLifecycleAbort = () => {
      reqCtrl.abort()
      state.abortedRequests += 1
    }
    lifecycleAbort.signal.addEventListener("abort", onLifecycleAbort, {
      once: true,
    })

    try {
      if (mode === "missing") {
        activeLandmarks = []
        renderLandmarkButtons()
        state.activeSource = "missing"
        controller.openMissingInput(
          ["ctVolume", "segmentMasks"],
          "Missing CT volume and mask inputs; quantitative HU and volume readouts are explicitly blocked.",
        )
        return
      }

      if (mode === "synthetic") {
        const synth = createSyntheticHostDataset()
        if (state.disposed || reqCtrl.signal.aborted) return
        activeLandmarks = synth.landmarks
        maxSliceZ = synth.dataset.grid.dimensionsXYZ[2] - 1
        renderLandmarkButtons()
        state.activeSource = "synthetic"
        await controller.openDataset(synth.dataset)
        return
      }

      // mode === "m0" or "auto"
      let loaded = null
      try {
        loaded = await loadM0DatasetFromServer(baseUrl, {
          fetchImpl: fetchFn,
          signal: reqCtrl.signal,
          segmentNumbers: [1, 5],
        })
      } catch {
        if (state.disposed || reqCtrl.signal.aborted) return
        loaded = {
          kind: "missing" as const,
          reasonCode: "QUANTITATIVE_BLOCKED_MISSING_INPUT" as const,
          missingInputs: ["ctVolume", "segmentMasks"],
          message: "Unable to reach Core Service M0 probe endpoint.",
        }
      }

      if (state.disposed || reqCtrl.signal.aborted) return

      if (loaded.kind === "loaded") {
        activeLandmarks = loaded.landmarks
        maxSliceZ = loaded.dataset.grid.dimensionsXYZ[2] - 1
        renderLandmarkButtons()
        state.activeSource = "m0-real"
        await controller.openDataset(loaded.dataset)
        return
      }

      if (mode === "auto") {
        const synth = createSyntheticHostDataset()
        activeLandmarks = synth.landmarks
        maxSliceZ = synth.dataset.grid.dimensionsXYZ[2] - 1
        renderLandmarkButtons()
        state.activeSource = "synthetic"
        await controller.openDataset(synth.dataset)
      } else {
        activeLandmarks = []
        renderLandmarkButtons()
        state.activeSource = "missing"
        controller.openMissingInput(
          loaded.missingInputs,
          loaded.message,
          loaded.reasonCode,
        )
      }
    } finally {
      lifecycleAbort.signal.removeEventListener("abort", onLifecycleAbort)
      if (datasetAbort === reqCtrl) datasetAbort = null
    }
  }

  const listenerOpts = { signal: lifecycleAbort.signal }

  modeSelect.addEventListener(
    "change",
    () => {
      const val = modeSelect.value as HostDataMode
      void loadMode(val)
    },
    listenerOpts,
  )

  presetSelect.addEventListener(
    "change",
    () => {
      controller.setWindowPreset(presetSelect.value)
    },
    listenerOpts,
  )

  sliceInput.addEventListener(
    "input",
    () => {
      const nextZ = Number(sliceInput.value)
      const cur = controller.snapshot().crosshair?.voxelXYZ ?? [0, 0, nextZ]
      controller.setCrosshairVoxel([cur[0], cur[1], nextZ])
    },
    listenerOpts,
  )

  refreshBtn.addEventListener(
    "click",
    () => {
      void callHealthEndpoint("/v1/health", "GET")
    },
    listenerOpts,
  )

  recoverBtn.addEventListener(
    "click",
    () => {
      void callHealthEndpoint("/v1/worker/recover", "POST")
    },
    listenerOpts,
  )

  const onWindowResize = () => controller.resize()
  window.addEventListener("resize", onWindowResize, listenerOpts)

  const dispose = () => {
    if (state.disposed) return
    state.disposed = true
    state.mounted = false
    lifecycleAbort.abort()
    if (healthAbort) {
      healthAbort.abort()
      healthAbort = null
    }
    if (datasetAbort) {
      datasetAbort.abort()
      datasetAbort = null
    }
    controller.dispose()
    state.viewerState = controller.snapshot()
    container.replaceChildren()
    emit()
  }

  updateHealthDom()
  updateViewerDom(controller.snapshot())
  void callHealthEndpoint("/v1/health", "GET")
  void loadMode(state.dataMode)

  return {
    refreshHealth: () => callHealthEndpoint("/v1/health", "GET"),
    recoverWorker: () => callHealthEndpoint("/v1/worker/recover", "POST"),
    loadMode,
    setSliceIndex: (index: number) => {
      if (state.disposed) return
      const clamped = Math.max(0, Math.min(maxSliceZ, Math.round(index)))
      state.sliceIndex = clamped
      const cur = controller.snapshot().crosshair?.voxelXYZ
      if (cur) {
        controller.setCrosshairVoxel([cur[0], cur[1], clamped])
      } else {
        emit()
      }
    },
    setCrosshairVoxel: (voxelXYZ) => controller.setCrosshairVoxel(voxelXYZ),
    setWindowPreset: (presetId) => {
      presetSelect.value = presetId
      controller.setWindowPreset(presetId)
    },
    setSegmentVisibility: (segmentNumber, visible) =>
      controller.setSegmentVisibility(segmentNumber, visible),
    setSegmentOpacity: (segmentNumber, opacity) =>
      controller.setSegmentOpacity(segmentNumber, opacity),
    setSurfaceCameraOrbit: (az, el, zoom) =>
      controller.setSurfaceCameraOrbit(az, el, zoom),
    probeCornerstoneLandmarks: () =>
      controller.probeCornerstoneViewportLandmarks(),
    getTelemetry: () => controller.getResourceSnapshot(),
    getState: () => ({ ...state }),
    unmount: dispose,
    dispose,
  }
}
