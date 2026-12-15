import {
  HealthResponseSchema,
  type HealthResponse,
} from "@medical-spatial/contracts"

export interface DemoViewportOptions {
  serverUrl: string
  initialSliceIndex?: number
  fetchImpl?: typeof fetch
  onStateChange?: (state: DemoViewportState) => void
}

export interface DemoViewportState {
  mounted: boolean
  disposed: boolean
  sliceIndex: number
  windowPreset: "soft-tissue" | "liver" | "bone"
  healthStatus: "loading" | "ok" | "degraded" | "error"
  health: HealthResponse | null
  errorMessage: string | null
  abortedRequests: number
}

export interface DemoViewportHandle {
  refreshHealth(): Promise<HealthResponse | null>
  recoverWorker(): Promise<HealthResponse | null>
  setSliceIndex(index: number): void
  getState(): DemoViewportState
  unmount(): void
  dispose(): void
}

const SLICE_COUNT = 64

function renderSyntheticPhantom(
  canvas: HTMLCanvasElement,
  sliceIndex: number,
  preset: DemoViewportState["windowPreset"],
): void {
  const ctx = canvas.getContext("2d")
  if (!ctx) return

  const width = canvas.width
  const height = canvas.height
  ctx.fillStyle = "#08090c"
  ctx.fillRect(0, 0, width, height)

  const contrastBoost = preset === "liver" ? 1.15 : preset === "bone" ? 0.75 : 1
  const centerX = width / 2
  const centerY = height / 2
  const zRatio = sliceIndex / (SLICE_COUNT - 1)
  const radius = Math.max(24, 92 - Math.abs(zRatio - 0.5) * 80)

  // Outer body contour (calibration phantom)
  ctx.beginPath()
  ctx.ellipse(centerX, centerY, radius, radius * 0.82, 0, 0, Math.PI * 2)
  ctx.fillStyle = `rgba(92, 102, 118, ${Math.min(1, 0.55 * contrastBoost)})`
  ctx.fill()
  ctx.strokeStyle = "#6c7a91"
  ctx.lineWidth = 1.5
  ctx.stroke()

  // Simulated target sphere inside phantom for slice progression feedback
  const targetRadius = Math.max(6, 26 * (1 - Math.abs(zRatio - 0.55) * 2.2))
  if (targetRadius > 6) {
    ctx.beginPath()
    ctx.arc(centerX - 24, centerY + 10, targetRadius, 0, Math.PI * 2)
    ctx.fillStyle = preset === "liver" ? "#c98b54" : "#8ea9c9"
    ctx.fill()
  }

  // Crosshair overlay (LPS center reference)
  ctx.strokeStyle = "rgba(126, 226, 184, 0.45)"
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(centerX, 0)
  ctx.lineTo(centerX, height)
  ctx.moveTo(0, centerY)
  ctx.lineTo(width, centerY)
  ctx.stroke()

  ctx.fillStyle = "#d7dee8"
  ctx.font = "11px monospace"
  ctx.fillText(`SLICE Z=${sliceIndex}/${SLICE_COUNT - 1}`, 8, 16)
  ctx.fillText(`LPS=(0.0, 0.0, ${(sliceIndex * 2.0).toFixed(1)}) mm`, 8, height - 10)
}

export function mountDemoViewport(
  container: HTMLElement,
  options: DemoViewportOptions,
): DemoViewportHandle {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const baseUrl = options.serverUrl.replace(/\/+$/, "")
  const lifecycleAbort = new AbortController()
  let requestAbort: AbortController | null = null

  const state: DemoViewportState = {
    mounted: true,
    disposed: false,
    sliceIndex: Math.max(0, Math.min(SLICE_COUNT - 1, options.initialSliceIndex ?? 32)),
    windowPreset: "liver",
    healthStatus: "loading",
    health: null,
    errorMessage: null,
    abortedRequests: 0,
  }

  const emit = () => {
    options.onStateChange?.({ ...state })
  }

  // Build native DOM tree
  const root = document.createElement("div")
  root.className = "ms-demo-viewport"
  root.setAttribute("data-testid", "ms-demo-viewport")

  const canvasPanel = document.createElement("div")
  canvasPanel.className = "ms-canvas-panel"

  const canvas = document.createElement("canvas")
  canvas.width = 256
  canvas.height = 256
  canvas.setAttribute("aria-label", "Synthetic calibration slice viewport")

  const controls = document.createElement("div")
  controls.className = "ms-controls"

  const sliceLabel = document.createElement("label")
  sliceLabel.textContent = `Axial Slice (0-based Z): ${state.sliceIndex}`
  const sliceInput = document.createElement("input")
  sliceInput.type = "range"
  sliceInput.min = "0"
  sliceInput.max = String(SLICE_COUNT - 1)
  sliceInput.value = String(state.sliceIndex)
  sliceInput.setAttribute("data-testid", "slice-slider")

  const presetSelect = document.createElement("select")
  presetSelect.setAttribute("data-testid", "window-preset")
  for (const [value, label] of [
    ["liver", "Liver (W:150 L:30)"],
    ["soft-tissue", "Soft Tissue (W:400 L:40)"],
    ["bone", "Bone (W:2000 L:300)"],
  ] as const) {
    const opt = document.createElement("option")
    opt.value = value
    opt.textContent = label
    opt.selected = value === state.windowPreset
    presetSelect.append(opt)
  }

  controls.append(sliceLabel, sliceInput, presetSelect)
  canvasPanel.append(canvas, controls)

  const healthPanel = document.createElement("div")
  healthPanel.className = "ms-health-panel"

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
  summaryEl.setAttribute("data-testid", "health-summary")

  const detailsPre = document.createElement("pre")
  detailsPre.className = "ms-details"
  detailsPre.setAttribute("data-testid", "health-json")

  healthPanel.append(statusRow, summaryEl, detailsPre)
  root.append(canvasPanel, healthPanel)
  container.replaceChildren(root)

  const redraw = () => {
    if (state.disposed) return
    sliceLabel.textContent = `Axial Slice (0-based Z): ${state.sliceIndex}`
    sliceInput.value = String(state.sliceIndex)
    renderSyntheticPhantom(canvas, state.sliceIndex, state.windowPreset)
  }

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

    if (requestAbort) {
      requestAbort.abort()
      state.abortedRequests += 1
    }
    const controller = new AbortController()
    requestAbort = controller

    const onLifecycleAbort = () => {
      controller.abort()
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
        signal: controller.signal,
      })
      if (state.disposed || controller.signal.aborted) {
        return null
      }
      if (!response.ok) {
        throw new Error(`Core Service returned HTTP ${response.status}`)
      }
      const parsed = HealthResponseSchema.parse(await response.json())
      if (state.disposed || controller.signal.aborted) {
        return null
      }
      state.health = parsed
      state.healthStatus = parsed.data.status
      state.errorMessage = null
      updateHealthDom()
      emit()
      return parsed
    } catch (err) {
      if (state.disposed || controller.signal.aborted) {
        return null
      }
      state.health = null
      state.healthStatus = "error"
      state.errorMessage =
        err instanceof Error ? err.message : "Failed to reach Core Service"
      updateHealthDom()
      emit()
      return null
    } finally {
      lifecycleAbort.signal.removeEventListener("abort", onLifecycleAbort)
      if (requestAbort === controller) {
        requestAbort = null
      }
    }
  }

  const listenerOpts = { signal: lifecycleAbort.signal }

  sliceInput.addEventListener(
    "input",
    () => {
      state.sliceIndex = Number(sliceInput.value)
      redraw()
      emit()
    },
    listenerOpts,
  )

  presetSelect.addEventListener(
    "change",
    () => {
      const val = presetSelect.value
      if (val === "liver" || val === "soft-tissue" || val === "bone") {
        state.windowPreset = val
        redraw()
        emit()
      }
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

  const dispose = () => {
    if (state.disposed) return
    state.disposed = true
    state.mounted = false
    lifecycleAbort.abort()
    if (requestAbort) {
      requestAbort.abort()
      requestAbort = null
    }
    canvas.width = 0
    canvas.height = 0
    container.replaceChildren()
    emit()
  }

  redraw()
  updateHealthDom()
  emit()
  void callHealthEndpoint("/v1/health", "GET")

  return {
    refreshHealth: () => callHealthEndpoint("/v1/health", "GET"),
    recoverWorker: () => callHealthEndpoint("/v1/worker/recover", "POST"),
    setSliceIndex: (index: number) => {
      if (state.disposed) return
      state.sliceIndex = Math.max(0, Math.min(SLICE_COUNT - 1, Math.round(index)))
      redraw()
      emit()
    },
    getState: () => ({ ...state }),
    unmount: dispose,
    dispose,
  }
}
