import {
  type ArtifactRef,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import type {
  EmbedAnnotationEditor,
  EmbedApplyStrokeRequest,
  EmbedDraftRecordState,
  EmbedEditorEvent,
  EmbedEditorState,
  EmbedStrokeTool,
  FlushActionKind,
} from "@medical-spatial/imaging/embed-editor"
import {
  type EmbedAnnotationToolsModule,
  loadEmbedAnnotationTools,
} from "@medical-spatial/imaging/embed-loader"
import { createClient } from "@medical-spatial/sdk"
import {
  type ControllableEmbedAdapter,
  createCoreEmbedEditorAdapter,
  createSyntheticEmbedEditorAdapter,
} from "./embed-core-adapter.js"

export interface EmbedHostConnectionConfig {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly sessionToken?: string
  readonly token?: string
  readonly origin?: string
  readonly volumeRef?: ArtifactRef | null
  readonly segmentationRef?: ArtifactRef | null
  readonly draftId?: string
  readonly draftHead?: ArtifactRef
  readonly autoCreateDraft?: boolean
  readonly segmentId?: string
  readonly sliceIndex?: number
  readonly studySessionId?: string
  readonly commitDelayMs?: number
  readonly disconnectMode?: boolean
  readonly readOnly?: boolean
  readonly permissions?: readonly string[]
  readonly maxUnconfirmedStrokes?: number
  readonly maxUnconfirmedBytes?: number
  readonly commitTimeoutMs?: number
  readonly fetchImpl?: typeof globalThis.fetch
}

export interface MountEmbedHostViewOptions {
  readonly initialConfig?: Partial<EmbedHostConnectionConfig>
  readonly autoLoad?: boolean
  readonly autoOpen?: boolean
  readonly sourceMode?: "core" | "synthetic"
  readonly onStateChange?: (state: EmbedHostSummaryState) => void
  readonly onEvent?: (event: EmbedEditorEvent) => void
}

export interface EmbedHostSummaryState {
  readonly toolsLoaded: boolean
  readonly toolsLoadMs: number | null
  readonly commitDelayMs: number
  readonly disconnected: boolean
  readonly readOnly: boolean
  readonly disposed: boolean
  readonly editor: EmbedEditorState | null
  readonly lastFlushAction: {
    readonly action: FlushActionKind
    readonly ok: boolean
    readonly head: ArtifactRef | null
    readonly errorCode: string | null
    readonly timestampMs: number
  } | null
}

export interface EmbedHostViewHandle {
  loadToolsOnDemand(): Promise<{ readonly toolsLoaded: true; readonly toolsLoadMs: number }>
  openCore(
    override?: Partial<EmbedHostConnectionConfig>,
  ): Promise<EmbedHostSummaryState>
  switchStudyCore(
    override: Partial<EmbedHostConnectionConfig>,
  ): Promise<EmbedHostSummaryState>
  openSynthetic(options?: {
    readonly volumeRef?: ArtifactRef
    readonly segmentationRef?: ArtifactRef
    readonly name?: string
    readonly commitDelayMs?: number
    readonly disconnectMode?: boolean
    readonly readOnly?: boolean
    readonly studySessionId?: string
    readonly reuseEditor?: boolean
    readonly maxUnconfirmedStrokes?: number
    readonly maxUnconfirmedBytes?: number
  }): Promise<EmbedHostSummaryState>
  setCommitDelayMs(ms: number): void
  setDisconnectMode(disconnected: boolean): void
  setTool(tool: EmbedStrokeTool): void
  setRadiusMm(radiusMm: number): void
  setSelectedSegment(segmentId: string): void
  setSlice(sliceIndex: number): Promise<EmbedEditorState | null>
  beginStroke(
    pixelXY: readonly [number, number],
    options?: { readonly payloadBytesOverride?: number },
  ): boolean
  moveStroke(pixelXY: readonly [number, number]): boolean
  endStroke(options?: {
    readonly payloadBytesOverride?: number
    readonly commandId?: string
    readonly idempotencyKey?: string
  }): ReturnType<EmbedAnnotationEditor["endStroke"]>
  performStroke(
    pointsPixel: ReadonlyArray<readonly [number, number]>,
    options?: {
      readonly tool?: EmbedStrokeTool
      readonly radiusMm?: number
      readonly payloadBytesOverride?: number
      readonly commandId?: string
      readonly idempotencyKey?: string
    },
  ): ReturnType<EmbedAnnotationEditor["performStroke"]>
  retryPending(): boolean
  rebaseAndRetryPending(serverHead?: ArtifactRef): Promise<boolean>
  discardPending(): number
  flushBeforeAction(action: FlushActionKind): Promise<EmbedHostSummaryState>
  waitForPendingCommits(draftId?: string): Promise<void>
  undo(): Promise<EmbedHostSummaryState>
  redo(): Promise<EmbedHostSummaryState>
  getEditor(): EmbedAnnotationEditor | null
  getState(): EmbedHostSummaryState
  getDraftRecord(draftId: string): EmbedDraftRecordState | null
  getEventLog(): readonly EmbedEditorEvent[]
  getAppliedCommitRequests(): readonly EmbedApplyStrokeRequest[]
  abortHostSignal(): void
  unmount(): void
  dispose(): void
}

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? Math.round(performance.now() * 100) / 100
    : Date.now()
}

function formatRef(ref: ArtifactRef | null | undefined): string {
  return ref ? `${ref.id}@${ref.revision}` : "none"
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function mountEmbedHostView(
  container: HTMLElement,
  options: MountEmbedHostViewOptions = {},
): EmbedHostViewHandle {
  const lifecycleAbort = new AbortController()
  const listenerOpts = { signal: lifecycleAbort.signal }

  let toolsMod: EmbedAnnotationToolsModule | null = null
  let toolsLoadMs: number | null = null
  let editor: EmbedAnnotationEditor | null = null
  let editorAbort: AbortController | null = null
  let activeAdapterCtrl: ControllableEmbedAdapter | null = null
  let commitDelayMs = Math.max(0, options.initialConfig?.commitDelayMs ?? 0)
  let disconnected = Boolean(options.initialConfig?.disconnectMode)
  let readOnly = Boolean(options.initialConfig?.readOnly)
  let lastFlushAction: EmbedHostSummaryState["lastFlushAction"] = null
  let disposed = false

  const root = document.createElement("div")
  root.className = "ms-core-host ms-embed-host"
  root.setAttribute("data-testid", "ms-embed-host")

  // 1. Save / Preview / Submitting / Error Status Banner
  const statusBanner = document.createElement("div")
  statusBanner.className = "ms-quant-banner ms-core-loading"
  statusBanner.setAttribute("data-testid", "embed-status-banner")
  statusBanner.setAttribute("data-status", "idle")
  statusBanner.setAttribute("data-detailed-status", "idle")
  statusBanner.setAttribute("data-tools-loaded", "false")
  statusBanner.textContent =
    "BLANK HOST · Annotation engine NOT YET LOADED (click 'Load Editor On-Demand' to dynamically import)"

  // 2. Connection & On-Demand Control Card
  const connCard = document.createElement("section")
  connCard.className = "ms-card"
  const connTitle = document.createElement("h2")
  connTitle.textContent =
    "Third-Party Minimal Host (On-Demand Embeddable Annotation Editor · Zero React / Zero Studio)"

  const connGrid = document.createElement("div")
  connGrid.className = "ms-core-conn-grid"

  const makeInput = (
    labelText: string,
    testId: string,
    initialValue: string,
    inputType: "text" | "password" | "number" = "text",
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
    "embed-input-base-url",
    options.initialConfig?.baseUrl ?? "http://127.0.0.1:46301",
  )
  const workspaceInput = makeInput(
    "Workspace ID",
    "embed-input-workspace-id",
    options.initialConfig?.workspaceId ?? "",
  )
  const projectInput = makeInput(
    "Project ID",
    "embed-input-project-id",
    options.initialConfig?.projectId ?? "",
  )
  const sessionInput = makeInput(
    "Session Token",
    "embed-input-session-token",
    options.initialConfig?.sessionToken ?? "",
    "password",
  )

  const connActions = document.createElement("div")
  connActions.className = "ms-core-actions"

  const loadToolsBtn = document.createElement("button")
  loadToolsBtn.type = "button"
  loadToolsBtn.textContent = "Load Editor On-Demand"
  loadToolsBtn.setAttribute("data-testid", "embed-load-tools-btn")

  const openCoreBtn = document.createElement("button")
  openCoreBtn.type = "button"
  openCoreBtn.textContent = "Open Core Study"
  openCoreBtn.setAttribute("data-testid", "embed-open-core-btn")

  const openSynthBtn = document.createElement("button")
  openSynthBtn.type = "button"
  openSynthBtn.textContent = "Open Synthetic Study"
  openSynthBtn.setAttribute("data-testid", "embed-open-synthetic-btn")

  const toggleOfflineBtn = document.createElement("button")
  toggleOfflineBtn.type = "button"
  toggleOfflineBtn.textContent = "Network: Online"
  toggleOfflineBtn.setAttribute("data-testid", "embed-toggle-offline-btn")

  const delayWrap = document.createElement("label")
  delayWrap.className = "ms-embed-inline-label"
  delayWrap.textContent = "Commit Delay (ms): "
  const delayInput = document.createElement("input")
  delayInput.type = "number"
  delayInput.min = "0"
  delayInput.max = "30000"
  delayInput.step = "100"
  delayInput.value = String(commitDelayMs)
  delayInput.setAttribute("data-testid", "embed-delay-input")
  delayWrap.append(delayInput)

  const abortBtn = document.createElement("button")
  abortBtn.type = "button"
  abortBtn.textContent = "Abort & Unmount"
  abortBtn.setAttribute("data-testid", "embed-abort-btn")

  connActions.append(
    loadToolsBtn,
    openCoreBtn,
    openSynthBtn,
    toggleOfflineBtn,
    delayWrap,
    abortBtn,
  )
  connCard.append(connTitle, connGrid, connActions)

  // 3. Main Grid: Editor Canvas + Tools | Status & Event Timeline Sidebar
  const mainGrid = document.createElement("div")
  mainGrid.className = "ms-core-main-grid"

  const canvasCard = document.createElement("section")
  canvasCard.className = "ms-card"
  const canvasHeading = document.createElement("h2")
  canvasHeading.textContent =
    "Embedded Annotation Canvas (pointerdown pins obs -> pointermove local preview -> pointerup serial commit)"

  // Tool & Action Bar
  const toolBar = document.createElement("div")
  toolBar.className = "ms-core-toolbar"

  const brushBtn = document.createElement("button")
  brushBtn.type = "button"
  brushBtn.textContent = "Tool: Brush"
  brushBtn.setAttribute("data-testid", "embed-tool-brush-btn")

  const eraseBtn = document.createElement("button")
  eraseBtn.type = "button"
  eraseBtn.textContent = "Tool: Erase"
  eraseBtn.setAttribute("data-testid", "embed-tool-erase-btn")

  const segmentSelect = document.createElement("select")
  segmentSelect.setAttribute("data-testid", "embed-segment-select")

  const radiusWrap = document.createElement("label")
  radiusWrap.className = "ms-embed-inline-label"
  const radiusLabel = document.createElement("span")
  radiusLabel.textContent = "Radius: 6 mm"
  const radiusInput = document.createElement("input")
  radiusInput.type = "range"
  radiusInput.min = "1"
  radiusInput.max = "24"
  radiusInput.step = "0.5"
  radiusInput.value = "6"
  radiusInput.setAttribute("data-testid", "embed-radius-slider")
  radiusWrap.append(radiusLabel, radiusInput)

  const sliceWrap = document.createElement("label")
  sliceWrap.className = "ms-embed-inline-label"
  const sliceLabel = document.createElement("span")
  sliceLabel.setAttribute("data-testid", "embed-slice-label")
  sliceLabel.textContent = "Slice Z: -"
  const sliceInput = document.createElement("input")
  sliceInput.type = "range"
  sliceInput.min = "0"
  sliceInput.max = "0"
  sliceInput.value = "0"
  sliceInput.setAttribute("data-testid", "embed-slice-slider")
  sliceWrap.append(sliceLabel, sliceInput)

  toolBar.append(brushBtn, eraseBtn, segmentSelect, radiusWrap, sliceWrap)

  // Recovery, History & Flush Action Bar
  const actionBar = document.createElement("div")
  actionBar.className = "ms-core-actions"

  const undoBtn = document.createElement("button")
  undoBtn.type = "button"
  undoBtn.textContent = "Undo"
  undoBtn.setAttribute("data-testid", "embed-undo-btn")

  const redoBtn = document.createElement("button")
  redoBtn.type = "button"
  redoBtn.textContent = "Redo"
  redoBtn.setAttribute("data-testid", "embed-redo-btn")

  const retryBtn = document.createElement("button")
  retryBtn.type = "button"
  retryBtn.textContent = "Retry (Same Key)"
  retryBtn.setAttribute("data-testid", "embed-retry-btn")

  const rebaseBtn = document.createElement("button")
  rebaseBtn.type = "button"
  rebaseBtn.textContent = "Rebase & Retry"
  rebaseBtn.setAttribute("data-testid", "embed-rebase-btn")

  const discardBtn = document.createElement("button")
  discardBtn.type = "button"
  discardBtn.textContent = "Discard Pending"
  discardBtn.setAttribute("data-testid", "embed-discard-btn")

  const saveFlushBtn = document.createElement("button")
  saveFlushBtn.type = "button"
  saveFlushBtn.textContent = "Save (Wait Receipts)"
  saveFlushBtn.setAttribute("data-testid", "embed-save-btn")

  const exportFlushBtn = document.createElement("button")
  exportFlushBtn.type = "button"
  exportFlushBtn.textContent = "Export (Wait Receipts)"
  exportFlushBtn.setAttribute("data-testid", "embed-export-btn")

  const submitReviewBtn = document.createElement("button")
  submitReviewBtn.type = "button"
  submitReviewBtn.textContent = "Submit Review (Wait Receipts)"
  submitReviewBtn.setAttribute("data-testid", "embed-submit-review-btn")

  actionBar.append(
    undoBtn,
    redoBtn,
    retryBtn,
    rebaseBtn,
    discardBtn,
    saveFlushBtn,
    exportFlushBtn,
    submitReviewBtn,
  )

  const editorStage = document.createElement("div")
  editorStage.className = "ms-core-canvas-stage"
  const editorMountContainer = document.createElement("div")
  editorMountContainer.className = "ms-embed-mount-target"
  editorMountContainer.setAttribute("data-testid", "embed-editor-container")
  editorStage.append(editorMountContainer)

  const queueBar = document.createElement("div")
  queueBar.className = "ms-core-canvas-meta"
  queueBar.setAttribute("data-testid", "embed-queue-status")
  queueBar.textContent =
    "Queue: 0 / 8 unconfirmed strokes · 0 B / 8.00 MiB · Backpressure: OK"

  canvasCard.append(canvasHeading, toolBar, actionBar, editorStage, queueBar)

  // Sidebar: State Readout + Event Timeline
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

  const telemetryCard = makeDlCard(
    "Host Observable State & Receipt Reconciliation",
    "embed-telemetry-card",
    [
      ["Lazy Module", "embed-tel-module"],
      ["Save Status", "embed-tel-status"],
      ["Dirty / Preview", "embed-tel-dirty"],
      ["Study / Draft", "embed-tel-draft"],
      ["Draft Head", "embed-tel-head"],
      ["Last Receipt", "embed-tel-receipt"],
      ["Digest SHA-256", "embed-tel-digest"],
      ["Backpressure", "embed-tel-backpressure"],
      ["Isolated Late", "embed-tel-isolated"],
      ["Last Error", "embed-tel-error"],
    ],
  )

  const timelineCard = document.createElement("section")
  timelineCard.className = "ms-card"
  timelineCard.setAttribute("data-testid", "embed-timeline-card")
  const timelineHeading = document.createElement("h2")
  timelineHeading.textContent = "Event Timeline (Preview -> Commit -> Receipt)"
  const timelinePre = document.createElement("pre")
  timelinePre.className = "ms-details"
  timelinePre.setAttribute("data-testid", "embed-timeline-log")
  timelinePre.textContent = "(waiting for on-demand load)"
  timelineCard.append(timelineHeading, timelinePre)

  sidebar.append(telemetryCard.card, timelineCard)
  mainGrid.append(canvasCard, sidebar)
  root.append(statusBanner, connCard, mainGrid)
  container.replaceChildren(root)

  const buildSummaryState = (): EmbedHostSummaryState => ({
    toolsLoaded: toolsMod !== null,
    toolsLoadMs,
    commitDelayMs,
    disconnected,
    readOnly,
    disposed,
    editor: editor ? editor.getEditorState() : null,
    lastFlushAction,
  })

  const renderDom = () => {
    if (disposed) return
    const summary = buildSummaryState()
    const st = summary.editor

    statusBanner.setAttribute("data-tools-loaded", String(summary.toolsLoaded))
    toggleOfflineBtn.textContent = disconnected
      ? "Network: OFFLINE (Simulated)"
      : "Network: Online"

    if (!summary.toolsLoaded) {
      statusBanner.className = "ms-quant-banner ms-core-loading"
      statusBanner.setAttribute("data-status", "idle")
      statusBanner.setAttribute("data-detailed-status", "idle")
      statusBanner.textContent =
        "BLANK HOST · Annotation engine NOT YET LOADED (click 'Load Editor On-Demand')"
    } else if (!st || st.disposed) {
      statusBanner.className = "ms-quant-banner ms-core-loading"
      statusBanner.setAttribute("data-status", "idle")
      statusBanner.setAttribute("data-detailed-status", "idle")
      statusBanner.textContent = `TOOLS LOADED (${toolsLoadMs?.toFixed(2) ?? "-"} ms) · Ready to open study`
    } else {
      statusBanner.setAttribute("data-status", st.status)
      statusBanner.setAttribute("data-detailed-status", st.detailedStatus)
      const roTag = st.readOnly ? " [READ-ONLY]" : ""
      if (st.status === "error") {
        statusBanner.className = "ms-quant-banner ms-quant-blocked"
        const errCode = st.lastError?.code ?? "ERROR"
        const errMsg = sanitizePublicMessage(
          st.lastError?.message ?? "Commit failed.",
          "Commit failed.",
        )
        statusBanner.textContent = `${st.detailedStatus.toUpperCase()}${roTag} [${errCode}] · Preview preserved (${st.previewPixelCount} px) · ${errMsg}`
      } else if (st.status === "submitting") {
        statusBanner.className = "ms-quant-banner ms-quant-warn"
        statusBanner.textContent = `SUBMITTING${roTag} · ${st.unconfirmedCount}/${st.maxUnconfirmedStrokes} pending (${formatBytes(st.unconfirmedBytes)}) · Local preview visible (${st.previewPixelCount} px)`
      } else if (st.status === "dirty") {
        statusBanner.className = "ms-quant-banner ms-quant-warn"
        statusBanner.textContent = `PREVIEW (DIRTY)${roTag} · Local overlay only (0 HTTP during drag, ${st.previewPixelCount} px)`
      } else if (st.status === "saved") {
        statusBanner.className = "ms-quant-banner ms-quant-ready"
        statusBanner.textContent = `SAVED${roTag} · Draft ${st.draftId ?? "-"} @ ${formatRef(st.draftHead)} · Reconciled with authoritative Core mask`
      } else {
        statusBanner.className = "ms-quant-banner ms-core-loading"
        statusBanner.textContent = `IDLE${roTag} · Open study & draft to annotate`
      }
    }

    telemetryCard.fields["embed-tel-module"].textContent = summary.toolsLoaded
      ? `loaded on-demand in ${toolsLoadMs?.toFixed(2) ?? "-"} ms`
      : "not loaded"
    telemetryCard.fields["embed-tel-status"].textContent = st
      ? `${st.status} (${st.detailedStatus})${st.readOnly ? " · READ-ONLY" : ""}`
      : "idle"
    telemetryCard.fields["embed-tel-dirty"].textContent = st
      ? `dirty=${st.dirty} · previewPx=${st.previewPixelCount} · unconfirmedPreviews=${st.unconfirmedPreviewCount}`
      : "-"
    telemetryCard.fields["embed-tel-draft"].textContent = st
      ? `${st.studySessionId ?? "-"} / ${st.draftId ?? "-"}`
      : "-"
    telemetryCard.fields["embed-tel-head"].textContent = st
      ? `${formatRef(st.draftHead)} (base=${formatRef(st.draftBase)})`
      : "-"
    telemetryCard.fields["embed-tel-receipt"].textContent = st?.lastReceipt
      ? `cmd=${st.lastReceipt.commandId} (+${st.lastReceipt.addedVoxels}/-${st.lastReceipt.removedVoxels}, total=${st.lastReceipt.voxelCountAfter}, replayed=${Boolean(st.lastReceipt.replayed)})`
      : "-"
    telemetryCard.fields["embed-tel-digest"].textContent = st?.lastReceipt
      ? `${st.lastReceipt.contentDigestSha256.slice(0, 16)}...`
      : "-"
    telemetryCard.fields["embed-tel-backpressure"].textContent = st
      ? `${st.unconfirmedCount}/${st.maxUnconfirmedStrokes} · ${formatBytes(st.unconfirmedBytes)}/${formatBytes(st.maxUnconfirmedBytes)} · paused=${st.backpressurePaused} (${st.backpressureReason ?? "ok"}) · oversized=${st.oversizedStaging}`
      : "-"
    telemetryCard.fields["embed-tel-isolated"].textContent = st
      ? `${st.isolatedDraftReceiptCount}`
      : "0"
    telemetryCard.fields["embed-tel-error"].textContent = st?.lastError
      ? `[${st.lastError.code}] ${st.lastError.message} (key=${st.lastError.idempotencyKey}, latest=${formatRef(st.lastError.latestServerHead)})`
      : "none"

    queueBar.textContent = st
      ? `Queue: ${st.unconfirmedCount} / ${st.maxUnconfirmedStrokes} unconfirmed strokes · ${formatBytes(st.unconfirmedBytes)} / ${formatBytes(st.maxUnconfirmedBytes)} · Backpressure: ${st.backpressurePaused ? `PAUSED (${st.backpressureReason})` : "OK"}`
      : "Queue: 0 / 8 unconfirmed strokes · 0 B / 8.00 MiB · Backpressure: OK"

    if (st) {
      brushBtn.disabled = st.tool === "brush"
      eraseBtn.disabled = st.tool === "erase"
      radiusLabel.textContent = `Radius: ${st.radiusMm} mm`
      radiusInput.value = String(st.radiusMm)
      sliceInput.max = String(Math.max(0, st.sliceCount - 1))
      sliceInput.value = String(st.sliceIndex)
      sliceLabel.textContent = `Slice Z: ${st.sliceIndex}/${Math.max(0, st.sliceCount - 1)}`

      const segKey = st.segments.map((s) => s.segmentId).join("|")
      if (segmentSelect.getAttribute("data-seg-key") !== segKey) {
        segmentSelect.setAttribute("data-seg-key", segKey)
        segmentSelect.replaceChildren()
        for (const seg of st.segments) {
          const opt = document.createElement("option")
          opt.value = seg.segmentId
          opt.textContent = `#${seg.segmentNumber} ${seg.label} (${seg.voxelCount} vox)`
          if (seg.segmentId === st.selectedSegmentId) opt.selected = true
          segmentSelect.append(opt)
        }
      } else {
        for (let i = 0; i < st.segments.length; i += 1) {
          const seg = st.segments[i]
          const opt = segmentSelect.options[i]
          if (opt && opt.value === seg.segmentId) {
            opt.textContent = `#${seg.segmentNumber} ${seg.label} (${seg.voxelCount} vox)`
          }
        }
        if (st.selectedSegmentId) {
          segmentSelect.value = st.selectedSegmentId
        }
      }

      const hasErr = st.status === "error"
      retryBtn.disabled = !hasErr
      rebaseBtn.disabled = st.detailedStatus !== "conflict"
      discardBtn.disabled = st.unconfirmedCount === 0 && !hasErr
    }

    if (editor) {
      const log = editor.getEventLog().slice(-14)
      timelinePre.textContent =
        log.length > 0
          ? log
              .map(
                (ev) =>
                  `[${ev.timestampMs.toFixed(1)}ms] ${ev.type} draft=${ev.draftId ?? "-"}${ev.head ? ` head=@${ev.head.revision}` : ""}${ev.isolatedToBackgroundDraft ? " [ISOLATED]" : ""}${ev.error ? ` err=${ev.error.code}` : ""}`,
              )
              .join("\n")
          : "(no events yet)"
    }

    options.onStateChange?.(summary)
  }

  const ensureToolsLoaded = async () => {
    if (toolsMod) {
      return { toolsLoaded: true as const, toolsLoadMs: toolsLoadMs ?? 0 }
    }
    const t0 = nowMs()
    toolsMod = await loadEmbedAnnotationTools()
    toolsLoadMs = Math.max(0.01, Math.round((nowMs() - t0) * 100) / 100)
    renderDom()
    return { toolsLoaded: true as const, toolsLoadMs }
  }

  const ensureEditorMounted = async (
    adapterCtrl: ControllableEmbedAdapter,
    cfg?: {
      readonly reuseEditor?: boolean
      readonly maxUnconfirmedStrokes?: number
      readonly maxUnconfirmedBytes?: number
      readonly commitTimeoutMs?: number
    },
  ): Promise<EmbedAnnotationEditor> => {
    await ensureToolsLoaded()
    activeAdapterCtrl = adapterCtrl

    if (editor && !editor.getEditorState().disposed && cfg?.reuseEditor !== false) {
      return editor
    }

    if (editor) {
      editor.dispose()
      editor = null
    }
    if (editorAbort) {
      editorAbort.abort()
    }
    editorAbort = new AbortController()

    editor = toolsMod!.mountEmbedAnnotationEditor({
      container: editorMountContainer,
      adapter: adapterCtrl.adapter,
      signal: editorAbort.signal,
      maxUnconfirmedStrokes:
        cfg?.maxUnconfirmedStrokes ??
        options.initialConfig?.maxUnconfirmedStrokes,
      maxUnconfirmedBytes:
        cfg?.maxUnconfirmedBytes ?? options.initialConfig?.maxUnconfirmedBytes,
      commitTimeoutMs:
        cfg?.commitTimeoutMs ?? options.initialConfig?.commitTimeoutMs,
      onStateChange: () => renderDom(),
      onEvent: (ev) => {
        options.onEvent?.(ev)
        renderDom()
      },
    })
    return editor
  }

  const resolveCoreConfig = (
    override?: Partial<EmbedHostConnectionConfig>,
  ): EmbedHostConnectionConfig => ({
    baseUrl:
      override?.baseUrl ??
      baseUrlInput.value.trim() ??
      options.initialConfig?.baseUrl ??
      "http://127.0.0.1:46301",
    workspaceId:
      override?.workspaceId ??
      workspaceInput.value.trim() ??
      options.initialConfig?.workspaceId ??
      "",
    projectId:
      override?.projectId ??
      projectInput.value.trim() ??
      options.initialConfig?.projectId ??
      "",
    sessionToken:
      override?.sessionToken ??
      (sessionInput.value.trim() || options.initialConfig?.sessionToken),
    token: override?.token ?? options.initialConfig?.token,
    origin: override?.origin ?? options.initialConfig?.origin,
    volumeRef: override?.volumeRef ?? options.initialConfig?.volumeRef,
    segmentationRef:
      override?.segmentationRef ?? options.initialConfig?.segmentationRef,
    draftId: override?.draftId ?? options.initialConfig?.draftId,
    draftHead: override?.draftHead ?? options.initialConfig?.draftHead,
    autoCreateDraft: override?.autoCreateDraft ?? true,
    segmentId: override?.segmentId ?? options.initialConfig?.segmentId,
    sliceIndex: override?.sliceIndex ?? options.initialConfig?.sliceIndex,
    studySessionId:
      override?.studySessionId ?? options.initialConfig?.studySessionId,
    commitDelayMs: override?.commitDelayMs ?? commitDelayMs,
    disconnectMode: override?.disconnectMode ?? disconnected,
    readOnly: override?.readOnly ?? options.initialConfig?.readOnly ?? false,
    permissions: override?.permissions ?? options.initialConfig?.permissions,
    maxUnconfirmedStrokes:
      override?.maxUnconfirmedStrokes ??
      options.initialConfig?.maxUnconfirmedStrokes,
    maxUnconfirmedBytes:
      override?.maxUnconfirmedBytes ??
      options.initialConfig?.maxUnconfirmedBytes,
    commitTimeoutMs:
      override?.commitTimeoutMs ?? options.initialConfig?.commitTimeoutMs,
    fetchImpl: override?.fetchImpl ?? options.initialConfig?.fetchImpl,
  })

  const openCoreInternal = async (
    override: Partial<EmbedHostConnectionConfig> | undefined,
    reuseEditor: boolean,
  ): Promise<EmbedHostSummaryState> => {
    const cfg = resolveCoreConfig(override)
    baseUrlInput.value = cfg.baseUrl
    workspaceInput.value = cfg.workspaceId
    projectInput.value = cfg.projectId
    if (cfg.sessionToken) sessionInput.value = cfg.sessionToken
    commitDelayMs = Math.max(0, cfg.commitDelayMs ?? 0)
    delayInput.value = String(commitDelayMs)
    disconnected = Boolean(cfg.disconnectMode)
    readOnly = Boolean(cfg.readOnly)

    const client = createClient({
      baseUrl: cfg.baseUrl,
      workspaceId: cfg.workspaceId,
      projectId: cfg.projectId,
      ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}),
      ...(cfg.token ? { token: cfg.token } : {}),
      ...(cfg.origin ? { origin: cfg.origin } : {}),
      ...(cfg.fetchImpl ? { fetch: cfg.fetchImpl } : {}),
    })
    const project = client.projects.open(cfg.projectId, {
      workspaceId: cfg.workspaceId,
    })

    let volumeRef = cfg.volumeRef ?? null
    let segRef = cfg.segmentationRef ?? null
    if (!volumeRef || !segRef) {
      const listed = await project.artifacts.list({ limit: 200 })
      if (!volumeRef) {
        const vol = listed.items.find((a) => a.kind === "volume")
        if (vol) volumeRef = { id: vol.id, revision: vol.latestRevision }
      }
      if (!segRef) {
        const seg = listed.items.find((a) => a.kind === "segmentation")
        if (seg) segRef = { id: seg.id, revision: seg.latestRevision }
      }
    }
    if (!volumeRef || !segRef) {
      throw new Error(
        "Project must contain a volume and segmentation artifact to open the embedded annotation editor.",
      )
    }

    const adapterCtrl = createCoreEmbedEditorAdapter(project, {
      commitDelayMs,
      disconnectMode: disconnected,
      readOnly,
      permissions: cfg.permissions,
      ignoreAbortOnDelay: true,
    })

    const ed = await ensureEditorMounted(adapterCtrl, {
      reuseEditor,
      maxUnconfirmedStrokes: cfg.maxUnconfirmedStrokes,
      maxUnconfirmedBytes: cfg.maxUnconfirmedBytes,
      commitTimeoutMs: cfg.commitTimeoutMs,
    })

    await ed.openStudy({
      volume: volumeRef,
      segmentation: segRef,
      draftId: cfg.draftId,
      draftHead: cfg.draftHead,
      autoCreateDraft: cfg.readOnly ? false : cfg.autoCreateDraft,
      segmentId: cfg.segmentId,
      sliceIndex: cfg.sliceIndex,
      studySessionId: cfg.studySessionId,
      adapter: adapterCtrl.adapter,
    })
    renderDom()
    return buildSummaryState()
  }

  const openSyntheticInternal: EmbedHostViewHandle["openSynthetic"] = async (
    opts = {},
  ) => {
    commitDelayMs = Math.max(0, opts.commitDelayMs ?? commitDelayMs)
    delayInput.value = String(commitDelayMs)
    disconnected = Boolean(opts.disconnectMode ?? disconnected)
    readOnly = Boolean(opts.readOnly)

    const synthCtrl = createSyntheticEmbedEditorAdapter({
      volumeRef: opts.volumeRef,
      segmentationRef: opts.segmentationRef,
      name: opts.name,
      commitDelayMs,
      disconnectMode: disconnected,
      readOnly,
    })

    const ed = await ensureEditorMounted(synthCtrl, {
      reuseEditor: opts.reuseEditor ?? false,
      maxUnconfirmedStrokes: opts.maxUnconfirmedStrokes,
      maxUnconfirmedBytes: opts.maxUnconfirmedBytes,
    })

    await ed.openStudy({
      volume: synthCtrl.volumeRef,
      segmentation: synthCtrl.segmentationRef,
      autoCreateDraft: !readOnly,
      ...(readOnly
        ? {
            draftId: `draft-ro-${synthCtrl.volumeRef.id}`,
            draftHead: synthCtrl.segmentationRef,
          }
        : {}),
      sliceIndex: 24,
      studySessionId: opts.studySessionId,
      adapter: synthCtrl.adapter,
    })
    renderDom()
    return buildSummaryState()
  }

  // Wire UI buttons
  loadToolsBtn.addEventListener(
    "click",
    () => {
      void ensureToolsLoaded()
    },
    listenerOpts,
  )
  openCoreBtn.addEventListener(
    "click",
    () => {
      void openCoreInternal(undefined, false).catch((err) => {
        statusBanner.className = "ms-quant-banner ms-quant-blocked"
        statusBanner.textContent = `ERROR · ${sanitizePublicMessage(err instanceof Error ? err.message : String(err), "Failed to open Core study.")}`
      })
    },
    listenerOpts,
  )
  openSynthBtn.addEventListener(
    "click",
    () => {
      void openSyntheticInternal()
    },
    listenerOpts,
  )
  toggleOfflineBtn.addEventListener(
    "click",
    () => {
      disconnected = !disconnected
      activeAdapterCtrl?.setDisconnectMode(disconnected)
      renderDom()
    },
    listenerOpts,
  )
  delayInput.addEventListener(
    "change",
    () => {
      const v = Number(delayInput.value)
      commitDelayMs = Number.isFinite(v) && v >= 0 ? v : 0
      activeAdapterCtrl?.setCommitDelayMs(commitDelayMs)
      renderDom()
    },
    listenerOpts,
  )
  brushBtn.addEventListener("click", () => editor?.setTool("brush"), listenerOpts)
  eraseBtn.addEventListener("click", () => editor?.setTool("erase"), listenerOpts)
  segmentSelect.addEventListener(
    "change",
    () => editor?.setSelectedSegment(segmentSelect.value),
    listenerOpts,
  )
  radiusInput.addEventListener(
    "input",
    () => editor?.setRadiusMm(Number(radiusInput.value)),
    listenerOpts,
  )
  sliceInput.addEventListener(
    "input",
    () => {
      void editor?.setSlice(Number(sliceInput.value))
    },
    listenerOpts,
  )
  undoBtn.addEventListener(
    "click",
    () => {
      void handle.undo().catch(() => renderDom())
    },
    listenerOpts,
  )
  redoBtn.addEventListener(
    "click",
    () => {
      void handle.redo().catch(() => renderDom())
    },
    listenerOpts,
  )
  retryBtn.addEventListener("click", () => editor?.retryPending(), listenerOpts)
  rebaseBtn.addEventListener(
    "click",
    () => {
      void editor?.rebaseAndRetryPending()
    },
    listenerOpts,
  )
  discardBtn.addEventListener(
    "click",
    () => editor?.discardPending(),
    listenerOpts,
  )
  saveFlushBtn.addEventListener(
    "click",
    () => {
      void handle.flushBeforeAction("save").catch(() => renderDom())
    },
    listenerOpts,
  )
  exportFlushBtn.addEventListener(
    "click",
    () => {
      void handle.flushBeforeAction("export").catch(() => renderDom())
    },
    listenerOpts,
  )
  submitReviewBtn.addEventListener(
    "click",
    () => {
      void handle.flushBeforeAction("submitReview").catch(() => renderDom())
    },
    listenerOpts,
  )
  abortBtn.addEventListener("click", () => handle.abortHostSignal(), listenerOpts)

  const handle: EmbedHostViewHandle = {
    loadToolsOnDemand: ensureToolsLoaded,
    openCore: (override) => openCoreInternal(override, false),
    switchStudyCore: (override) => openCoreInternal(override, true),
    openSynthetic: openSyntheticInternal,
    setCommitDelayMs(ms: number) {
      commitDelayMs = Math.max(0, ms)
      delayInput.value = String(commitDelayMs)
      activeAdapterCtrl?.setCommitDelayMs(commitDelayMs)
      renderDom()
    },
    setDisconnectMode(next: boolean) {
      disconnected = next
      activeAdapterCtrl?.setDisconnectMode(next)
      renderDom()
    },
    setTool(tool: EmbedStrokeTool) {
      editor?.setTool(tool)
    },
    setRadiusMm(radiusMm: number) {
      editor?.setRadiusMm(radiusMm)
    },
    setSelectedSegment(segmentId: string) {
      editor?.setSelectedSegment(segmentId)
    },
    async setSlice(sliceIndex: number) {
      if (!editor) return null
      return editor.setSlice(sliceIndex)
    },
    beginStroke(pixelXY, opts) {
      return editor ? editor.beginStroke(pixelXY, opts) : false
    },
    moveStroke(pixelXY) {
      return editor ? editor.moveStroke(pixelXY) : false
    },
    endStroke(opts) {
      return editor ? editor.endStroke(opts) : null
    },
    performStroke(pointsPixel, opts) {
      return editor ? editor.performStroke(pointsPixel, opts) : null
    },
    retryPending() {
      return editor ? editor.retryPending() : false
    },
    async rebaseAndRetryPending(serverHead?: ArtifactRef) {
      return editor
        ? editor.rebaseAndRetryPending(undefined, serverHead)
        : false
    },
    discardPending() {
      return editor ? editor.discardPending() : 0
    },
    async flushBeforeAction(action: FlushActionKind) {
      if (!editor) return buildSummaryState()
      try {
        const snap = await editor.flushBeforeAction(action)
        lastFlushAction = {
          action,
          ok: true,
          head: snap.confirmedHead,
          errorCode: null,
          timestampMs: nowMs(),
        }
        renderDom()
        return buildSummaryState()
      } catch (err) {
        const code =
          err && typeof err === "object" && "code" in err
            ? String((err as { code: unknown }).code)
            : "FLUSH_BLOCKED"
        lastFlushAction = {
          action,
          ok: false,
          head: editor.getEditorState().draftHead,
          errorCode: code,
          timestampMs: nowMs(),
        }
        renderDom()
        throw err
      }
    },
    async waitForPendingCommits(draftId?: string) {
      if (!editor) return
      await editor.waitForPendingCommits(draftId)
      renderDom()
    },
    async undo() {
      if (editor) {
        await editor.undo()
      }
      renderDom()
      return buildSummaryState()
    },
    async redo() {
      if (editor) {
        await editor.redo()
      }
      renderDom()
      return buildSummaryState()
    },
    getEditor() {
      return editor
    },
    getState: buildSummaryState,
    getDraftRecord(draftId: string) {
      return editor ? editor.getDraftRecord(draftId) : null
    },
    getEventLog() {
      return editor ? editor.getEventLog() : []
    },
    getAppliedCommitRequests() {
      return activeAdapterCtrl ? activeAdapterCtrl.getAppliedRequests() : []
    },
    abortHostSignal() {
      editorAbort?.abort()
      renderDom()
    },
    unmount() {
      handle.dispose()
    },
    dispose() {
      if (disposed) return
      disposed = true
      lifecycleAbort.abort()
      if (editorAbort) {
        editorAbort.abort()
        editorAbort = null
      }
      if (editor) {
        editor.dispose()
        editor = null
      }
      activeAdapterCtrl = null
      container.replaceChildren()
    },
  }

  renderDom()

  if (options.autoOpen) {
    if (options.sourceMode === "synthetic") {
      void openSyntheticInternal()
    } else if (
      options.initialConfig?.baseUrl &&
      options.initialConfig?.workspaceId &&
      options.initialConfig?.projectId
    ) {
      void openCoreInternal(undefined, false).catch(() => renderDom())
    }
  } else if (options.autoLoad) {
    void ensureToolsLoaded()
  }

  return handle
}
