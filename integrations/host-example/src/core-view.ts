import type { ArtifactRef } from "@medical-spatial/contracts"
import {
  CoreHostController,
  type CoreHostConnectionConfig,
  type CoreHostState,
  type CoreReadOnlyProbeResult,
} from "./core-client.js"

export interface MountCoreHostViewOptions {
  readonly initialConfig?: Partial<CoreHostConnectionConfig>
  readonly autoConnect?: boolean
  readonly onStateChange?: (state: CoreHostState) => void
}

export interface CoreHostViewHandle {
  readonly controller: CoreHostController
  connect(config?: Partial<CoreHostConnectionConfig>): Promise<CoreHostState>
  reopenFromPinnedRefs(
    overrides?: Partial<CoreHostConnectionConfig>,
  ): Promise<CoreHostState>
  selectArtifacts(
    volumeRef: ArtifactRef | null,
    segmentationRef?: ArtifactRef | null,
  ): Promise<CoreHostState>
  setLandmarkVoxel(
    voxelXYZ: readonly [number, number, number],
  ): Promise<CoreHostState>
  setWindowLevel(windowWidth: number, windowLevel: number): void
  setSegmentVisibility(segmentNumber: number, visible: boolean): void
  updateAuthCredentials(creds: {
    readonly sessionToken?: string
    readonly token?: string
    readonly origin?: string
  }): void
  probeReadOnlyMutation(): Promise<CoreReadOnlyProbeResult>
  getCanvasPixelRgba(x: number, y: number): [number, number, number, number] | null
  getState(): CoreHostState
  unmount(): void
  dispose(): void
}

const OVERLAP_HIGHLIGHT_RGB: readonly [number, number, number] = [255, 214, 64]

function shortHex(hex: string | null | undefined, len = 12): string {
  if (!hex) return "-"
  return `${hex.slice(0, len)}...`
}

function formatRef(ref: ArtifactRef | null | undefined): string {
  return ref ? `${ref.id}@${ref.revision}` : "none"
}

function formatSourceTypeBadge(sourceType: string): string {
  switch (sourceType) {
    case "dicom-ct":
      return "DICOM CT"
    case "dicom-seg":
      return "DICOM BINARY SEG"
    case "dicom-study":
      return "DICOM Study"
    case "nifti-volume":
      return "NIfTI Volume"
    case "nifti-mask":
      return "NIfTI Reference Mask"
    default:
      return sourceType
  }
}

export function renderAxialSliceToRgba(
  state: CoreHostState,
): { width: number; height: number; rgba: Uint8ClampedArray } | null {
  const slice = state.slice
  if (!slice) return null
  const { width, height, huFloat32 } = slice
  const pixelCount = width * height
  const rgba = new Uint8ClampedArray(pixelCount * 4)

  const low = state.windowLevel - state.windowWidth / 2
  const invSpan = 1 / Math.max(1, state.windowWidth)

  const visibleMasks = state.activeMasks.filter((m) => m.visible)

  for (let i = 0; i < pixelCount; i += 1) {
    const normalized = Math.max(0, Math.min(1, (huFloat32[i] - low) * invSpan))
    let r = Math.round(normalized * 255)
    let g = r
    let b = r

    let hitCount = 0
    let accR = 0
    let accG = 0
    let accB = 0
    for (let m = 0; m < visibleMasks.length; m += 1) {
      if (visibleMasks[m].sliceMaskU8[i] !== 0) {
        hitCount += 1
        accR += visibleMasks[m].colorRgb[0]
        accG += visibleMasks[m].colorRgb[1]
        accB += visibleMasks[m].colorRgb[2]
      }
    }

    if (hitCount === 1) {
      const alpha = 0.42
      r = Math.round(r * (1 - alpha) + accR * alpha)
      g = Math.round(g * (1 - alpha) + accG * alpha)
      b = Math.round(b * (1 - alpha) + accB * alpha)
    } else if (hitCount >= 2) {
      // Highlight overlapping segments distinctly in warm gold blend
      const alpha = 0.62
      r = Math.round(r * (1 - alpha) + OVERLAP_HIGHLIGHT_RGB[0] * alpha)
      g = Math.round(g * (1 - alpha) + OVERLAP_HIGHLIGHT_RGB[1] * alpha)
      b = Math.round(b * (1 - alpha) + OVERLAP_HIGHLIGHT_RGB[2] * alpha)
    }

    const p = i * 4
    rgba[p] = r
    rgba[p + 1] = g
    rgba[p + 2] = b
    rgba[p + 3] = 255
  }

  return { width, height, rgba }
}

export function mountCoreHostView(
  container: HTMLElement,
  options: MountCoreHostViewOptions = {},
): CoreHostViewHandle {
  const controller = new CoreHostController(options.initialConfig)
  const lifecycleAbort = new AbortController()
  const listenerOpts = { signal: lifecycleAbort.signal }

  let lastRenderedRgba: {
    width: number
    height: number
    rgba: Uint8ClampedArray
  } | null = null

  // Root layout
  const root = document.createElement("div")
  root.className = "ms-core-host"
  root.setAttribute("data-testid", "ms-core-host")

  // 1. Status & Error Banner
  const banner = document.createElement("div")
  banner.className = "ms-quant-banner ms-core-banner"
  banner.setAttribute("data-testid", "core-status-banner")
  banner.setAttribute("data-status", "idle")
  banner.textContent = "IDLE · Ready to connect to public Core HTTP API"

  // 2. Connection Bar (Public Core API parameters only)
  const connCard = document.createElement("section")
  connCard.className = "ms-card ms-core-conn-card"

  const connHeading = document.createElement("h2")
  connHeading.textContent = "Public Core Connection (SDK + HTTP Only)"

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
    "core-input-base-url",
    options.initialConfig?.baseUrl ?? "http://127.0.0.1:44701",
  )
  const workspaceInput = makeInput(
    "Workspace ID",
    "core-input-workspace-id",
    options.initialConfig?.workspaceId ?? "",
  )
  const projectInput = makeInput(
    "Project ID",
    "core-input-project-id",
    options.initialConfig?.projectId ?? "",
  )
  const sessionInput = makeInput(
    "Browser Session Token (X-MS-Session)",
    "core-input-session-token",
    options.initialConfig?.sessionToken ?? "",
    "password",
  )

  const connActions = document.createElement("div")
  connActions.className = "ms-core-actions"

  const connectBtn = document.createElement("button")
  connectBtn.type = "button"
  connectBtn.textContent = "Connect & Inspect"
  connectBtn.setAttribute("data-testid", "core-connect-btn")

  const reopenBtn = document.createElement("button")
  reopenBtn.type = "button"
  reopenBtn.textContent = "Reopen Pinned Refs"
  reopenBtn.setAttribute("data-testid", "core-reopen-btn")

  const probeReadOnlyBtn = document.createElement("button")
  probeReadOnlyBtn.type = "button"
  probeReadOnlyBtn.textContent = "Verify Read-Only Guard"
  probeReadOnlyBtn.setAttribute("data-testid", "core-readonly-probe-btn")

  connActions.append(connectBtn, reopenBtn, probeReadOnlyBtn)
  connCard.append(connHeading, connGrid, connActions)

  // 3. Main 2-column grid: Left = Axial Slice Canvas + Manifest, Right = Landmark + Grid + Segments + Guard
  const mainGrid = document.createElement("div")
  mainGrid.className = "ms-core-main-grid"

  const leftCol = document.createElement("div")
  leftCol.className = "ms-core-col"

  // Axial Slice Canvas Card
  const canvasCard = document.createElement("section")
  canvasCard.className = "ms-card"
  const canvasHeading = document.createElement("h2")
  canvasHeading.textContent = "2D Axial Slice (HTTP 206 Range) + Overlapping Mask Overlay"

  const canvasToolbar = document.createElement("div")
  canvasToolbar.className = "ms-core-toolbar"

  const sliceZLabel = document.createElement("span")
  sliceZLabel.setAttribute("data-testid", "core-slice-label")
  sliceZLabel.textContent = "Z: -"

  const sliceZSlider = document.createElement("input")
  sliceZSlider.type = "range"
  sliceZSlider.min = "0"
  sliceZSlider.max = "0"
  sliceZSlider.value = "0"
  sliceZSlider.setAttribute("data-testid", "core-slice-slider")

  const wlSelect = document.createElement("select")
  wlSelect.setAttribute("data-testid", "core-wl-select")
  for (const [val, label] of [
    ["400,40", "Soft Tissue (W 400 / L 40)"],
    ["150,30", "Liver (W 150 / L 30)"],
    ["1500,-600", "Lung (W 1500 / L -600)"],
    ["2000,300", "Bone (W 2000 / L 300)"],
  ] as const) {
    const opt = document.createElement("option")
    opt.value = val
    opt.textContent = label
    wlSelect.append(opt)
  }

  canvasToolbar.append(sliceZLabel, sliceZSlider, wlSelect)

  const canvasStage = document.createElement("div")
  canvasStage.className = "ms-core-canvas-stage"
  const canvas = document.createElement("canvas")
  canvas.className = "ms-core-canvas"
  canvas.width = 512
  canvas.height = 512
  canvas.setAttribute("data-testid", "core-axial-canvas")
  canvasStage.append(canvas)

  const canvasMeta = document.createElement("div")
  canvasMeta.className = "ms-core-canvas-meta"
  canvasMeta.setAttribute("data-testid", "core-slice-meta")
  canvasMeta.textContent = "No slice loaded"

  canvasCard.append(canvasHeading, canvasToolbar, canvasStage, canvasMeta)

  // Project Artifact Manifest Table Card
  const manifestCard = document.createElement("section")
  manifestCard.className = "ms-card"
  manifestCard.setAttribute("data-testid", "core-manifest-card")
  const manifestHeading = document.createElement("h2")
  manifestHeading.textContent = "Pinned Project Artifact Manifest"

  const manifestTable = document.createElement("table")
  manifestTable.className = "ms-core-table"
  manifestTable.setAttribute("data-testid", "core-manifest-table")
  const thead = document.createElement("thead")
  const headRow = document.createElement("tr")
  for (const col of [
    "Pinned Ref",
    "Source Type",
    "Name",
    "Status / Approved Head",
    "Digest",
    "Inspect",
  ]) {
    const th = document.createElement("th")
    th.textContent = col
    headRow.append(th)
  }
  thead.append(headRow)
  const manifestBody = document.createElement("tbody")
  manifestBody.setAttribute("data-testid", "core-manifest-tbody")
  manifestTable.append(thead, manifestBody)
  manifestCard.append(manifestHeading, manifestTable)

  leftCol.append(canvasCard, manifestCard)

  // Right inspector column
  const rightCol = document.createElement("aside")
  rightCol.className = "ms-inspector"

  const makeDlCard = (
    title: string,
    cardTestId: string,
    fields: ReadonlyArray<readonly [string, string]>,
  ): { card: HTMLElement; fields: Record<string, HTMLElement> } => {
    const card = document.createElement("section")
    card.className = "ms-card"
    card.setAttribute("data-testid", cardTestId)
    const h2 = document.createElement("h2")
    h2.textContent = title
    const dl = document.createElement("dl")
    dl.className = "ms-readout-dl"
    const map: Record<string, HTMLElement> = {}
    for (const [label, testId] of fields) {
      const dt = document.createElement("dt")
      dt.textContent = label
      const dd = document.createElement("dd")
      dd.setAttribute("data-testid", testId)
      dd.textContent = "-"
      dl.append(dt, dd)
      map[testId] = dd
    }
    card.append(h2, dl)
    return { card, fields: map }
  }

  // Service & Project Summary Card
  const summaryCard = makeDlCard("Workspace & Core Summary", "core-summary-card", [
    ["Core Service", "core-version"],
    ["Workspace", "core-workspace-id"],
    ["Project", "core-project-id"],
    ["Pinned Pair", "core-pinned-pair"],
    ["Stale Guard", "core-stale-guard"],
  ])

  // Fixed Landmark Inspector Card
  const landmarkCard = makeDlCard("Fixed Landmark Inspector", "core-landmark-card", [
    ["Voxel [x, y, z]", "core-landmark-voxel"],
    ["World LPS (mm)", "core-landmark-lps"],
    ["Calibrated HU", "core-landmark-hu"],
    ["Active Labels", "core-landmark-labels"],
    ["Approved Head", "core-approved-head"],
    ["Slice SHA-256", "core-slice-sha256"],
    ["Collection Digest", "core-collection-sha256"],
  ])

  const lmJumpRow = document.createElement("div")
  lmJumpRow.className = "ms-core-lm-jump"
  const lmInput = document.createElement("input")
  lmInput.type = "text"
  lmInput.value = (options.initialConfig?.landmarkVoxel ?? [124, 167, 87]).join(",")
  lmInput.setAttribute("data-testid", "core-landmark-input")
  lmInput.placeholder = "x,y,z"
  const lmJumpBtn = document.createElement("button")
  lmJumpBtn.type = "button"
  lmJumpBtn.textContent = "Jump Landmark"
  lmJumpBtn.setAttribute("data-testid", "core-landmark-jump-btn")
  lmJumpRow.append(lmInput, lmJumpBtn)
  landmarkCard.card.append(lmJumpRow)

  // RegularGrid & Frame Card
  const gridCard = makeDlCard("RegularGrid & Spatial Frame", "core-grid-card", [
    ["Dimensions XYZ", "core-grid-dims"],
    ["Spacing (mm)", "core-grid-spacing"],
    ["Origin LPS (mm)", "core-grid-origin"],
    ["Spatial Frame", "core-grid-frame"],
    ["HTTP Range", "core-grid-range"],
  ])

  // Overlapping Segments Card
  const segCard = document.createElement("section")
  segCard.className = "ms-card"
  segCard.setAttribute("data-testid", "core-segments-card")
  const segHeading = document.createElement("h2")
  segHeading.textContent = "Overlapping Segments & Per-Slice Digests"
  const segList = document.createElement("div")
  segList.className = "ms-segments-list"
  segList.setAttribute("data-testid", "core-segments-list")
  const overlapSummaryPre = document.createElement("pre")
  overlapSummaryPre.className = "ms-details"
  overlapSummaryPre.setAttribute("data-testid", "core-overlap-summary")
  segCard.append(segHeading, segList, overlapSummaryPre)

  // Read-Only Guard & Error Log Card
  const guardCard = makeDlCard("Read-Only Isolation & Auth Guard", "core-guard-card", [
    ["Read-Only Probe", "core-readonly-status"],
    ["Error / Auth", "core-error-status"],
  ])

  rightCol.append(
    summaryCard.card,
    landmarkCard.card,
    gridCard.card,
    segCard,
    guardCard.card,
  )

  mainGrid.append(leftCol, rightCol)
  root.append(banner, connCard, mainGrid)
  container.replaceChildren(root)

  const paintCanvas = (state: CoreHostState) => {
    const rendered = renderAxialSliceToRgba(state)
    lastRenderedRgba = rendered
    if (!rendered) return

    canvas.width = rendered.width
    canvas.height = rendered.height
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    if (typeof ImageData !== "undefined") {
      const imgData = new ImageData(
        new Uint8ClampedArray(rendered.rgba),
        rendered.width,
        rendered.height,
      )
      ctx.putImageData(imgData, 0, 0)
    }

    // Draw crosshair marker at landmark (x, y)
    const [lx, ly] = state.landmarkVoxel
    ctx.strokeStyle = "#38f0c8"
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(Math.max(0, lx - 10), ly + 0.5)
    ctx.lineTo(Math.min(rendered.width, lx + 11), ly + 0.5)
    ctx.moveTo(lx + 0.5, Math.max(0, ly - 10))
    ctx.lineTo(lx + 0.5, Math.min(rendered.height, ly + 11))
    ctx.stroke()
  }

  const renderDom = (state: CoreHostState) => {
    if (state.disposed) return

    // Banner
    banner.setAttribute("data-status", state.status)
    if (state.status === "ready") {
      banner.className = "ms-quant-banner ms-quant-ready"
      banner.textContent = `CONNECTED · Core v${state.coreVersion ?? "?"} (proto v${state.protocolVersion ?? "?"}) · Workspace ${state.workspaceId} / Project ${state.projectId} · ${state.manifest.length} pinned artifact(s)`
    } else if (state.status === "auth-error") {
      banner.className = "ms-quant-banner ms-quant-blocked"
      banner.textContent = `AUTH ERROR [${state.lastError?.code ?? "UNAUTHORIZED"}]: ${state.lastError?.message ?? "Authentication failed"}`
    } else if (state.status === "error") {
      banner.className = "ms-quant-banner ms-quant-blocked"
      banner.textContent = `ERROR [${state.lastError?.code ?? "ERROR"}]: ${state.lastError?.message ?? "Request failed"}`
    } else if (state.status === "loading") {
      banner.className = "ms-quant-banner ms-core-loading"
      banner.textContent = `LOADING · gen=${state.loadGeneration} · fetching pinned revisions via public Core API...`
    } else {
      banner.className = "ms-quant-banner ms-core-loading"
      banner.textContent = "IDLE · Ready to connect to public Core HTTP API"
    }

    // Summary
    summaryCard.fields["core-version"].textContent = state.coreVersion
      ? `v${state.coreVersion} · proto v${state.protocolVersion ?? "?"} · worker=${state.workerStatus ?? "?"}`
      : "-"
    summaryCard.fields["core-workspace-id"].textContent = state.workspaceId || "-"
    summaryCard.fields["core-project-id"].textContent = state.projectSummary
      ? `${state.projectSummary.projectId} ("${state.projectSummary.name}", ${state.projectSummary.artifactCount} artifacts)`
      : state.projectId || "-"
    summaryCard.fields["core-pinned-pair"].textContent =
      `vol=${formatRef(state.selectedVolumeRef)} | seg=${formatRef(state.selectedSegmentationRef)}`
    summaryCard.fields["core-stale-guard"].textContent =
      `gen=${state.loadGeneration} · discarded=${state.discardedStaleResponses}`

    // Landmark
    const lm = state.landmarkReadout
    if (lm) {
      landmarkCard.fields["core-landmark-voxel"].textContent =
        `[${lm.voxelXYZ.join(", ")}]`
      landmarkCard.fields["core-landmark-lps"].textContent =
        `[${lm.worldLPS[0].toFixed(3)}, ${lm.worldLPS[1].toFixed(3)}, ${lm.worldLPS[2].toFixed(3)}] mm`
      landmarkCard.fields["core-landmark-hu"].textContent =
        `${lm.hu} HU (raw=${lm.rawValue}, slope=${lm.rescaleSlope}, intercept=${lm.rescaleIntercept})`
      landmarkCard.fields["core-landmark-labels"].textContent =
        lm.hitSegments.length > 0
          ? lm.hitSegments
              .map((s) => `#${s.segmentNumber} ${s.label}`)
              .join(", ")
          : "(background)"
      landmarkCard.fields["core-slice-sha256"].textContent = shortHex(
        lm.sliceSha256,
        16,
      )
      landmarkCard.fields["core-collection-sha256"].textContent = shortHex(
        lm.collectionDigestSha256,
        16,
      )
      lmInput.value = lm.voxelXYZ.join(",")
    } else {
      landmarkCard.fields["core-landmark-voxel"].textContent = "-"
      landmarkCard.fields["core-landmark-lps"].textContent = "-"
      landmarkCard.fields["core-landmark-hu"].textContent = "-"
      landmarkCard.fields["core-landmark-labels"].textContent = "-"
      landmarkCard.fields["core-slice-sha256"].textContent = "-"
      landmarkCard.fields["core-collection-sha256"].textContent = "-"
    }

    landmarkCard.fields["core-approved-head"].textContent = state.segmentation
      ? state.segmentation.approvedHead
        ? `${formatRef(state.segmentation.approvedHead)} (Approved)`
        : `null (${state.segmentation.referenceLabel})`
      : "-"

    // Grid
    if (state.volumeGrid && state.volumeSpacingMm && state.volumeOriginLPS) {
      const dims = state.volumeGrid.dimensionsXYZ
      gridCard.fields["core-grid-dims"].textContent = dims.join(" x ")
      gridCard.fields["core-grid-spacing"].textContent =
        `[${state.volumeSpacingMm.join(", ")}] mm`
      gridCard.fields["core-grid-origin"].textContent =
        `[${state.volumeOriginLPS.join(", ")}] mm`
      gridCard.fields["core-grid-frame"].textContent =
        state.volumeFrameLabel ?? "-"
      gridCard.fields["core-grid-range"].textContent = state.slice
        ? `HTTP ${state.slice.httpStatus} · ${state.slice.contentRange ?? "-"} (${state.slice.byteLength} B)`
        : "-"

      sliceZSlider.max = String(Math.max(0, dims[2] - 1))
      sliceZSlider.value = String(state.landmarkVoxel[2])
      sliceZLabel.textContent = `Z: ${state.landmarkVoxel[2]}/${dims[2] - 1}`
    } else {
      gridCard.fields["core-grid-dims"].textContent = "-"
      gridCard.fields["core-grid-spacing"].textContent = "-"
      gridCard.fields["core-grid-origin"].textContent = "-"
      gridCard.fields["core-grid-frame"].textContent = "-"
      gridCard.fields["core-grid-range"].textContent = "-"
    }

    canvasMeta.textContent = state.slice
      ? `Slice z=${state.slice.sliceIndex} (${state.slice.width}x${state.slice.height} ${state.slice.dtype}) · W/L=${state.windowWidth}/${state.windowLevel} · HTTP ${state.slice.httpStatus} · SHA-256 ${shortHex(state.slice.sliceSha256, 16)}`
      : "No slice loaded"

    // Manifest Table
    manifestBody.replaceChildren()
    for (const item of state.manifest) {
      const tr = document.createElement("tr")
      tr.setAttribute("data-testid", `manifest-row-${item.artifactId}`)
      const isSelected =
        (state.selectedVolumeRef?.id === item.artifactId &&
          state.selectedVolumeRef?.revision === item.revision) ||
        (state.selectedSegmentationRef?.id === item.artifactId &&
          state.selectedSegmentationRef?.revision === item.revision)
      if (isSelected) {
        tr.className = "ms-row-selected"
      }

      const cells = [
        `${item.artifactId}@${item.revision}`,
        formatSourceTypeBadge(item.sourceType),
        item.name,
        item.kind === "segmentation"
          ? `${item.referenceLabel} (approvedHead=${formatRef(item.approvedHead)})`
          : item.frameLabel ?? item.kind,
        shortHex(item.logicalDigestSha256 ?? item.contentSha256, 12),
      ]
      for (const text of cells) {
        const td = document.createElement("td")
        td.textContent = text
        tr.append(td)
      }

      const actionTd = document.createElement("td")
      if (item.kind === "volume") {
        const btn = document.createElement("button")
        btn.type = "button"
        btn.className = "ms-lm-btn"
        btn.textContent = "Open Vol"
        btn.setAttribute("data-testid", `select-vol-${item.artifactId}`)
        btn.addEventListener("click", () => {
          void controller.selectArtifacts({
            id: item.artifactId,
            revision: item.revision,
          })
        })
        actionTd.append(btn)
      } else if (item.kind === "segmentation") {
        const btn = document.createElement("button")
        btn.type = "button"
        btn.className = "ms-lm-btn"
        btn.textContent = "Open Seg"
        btn.setAttribute("data-testid", `select-seg-${item.artifactId}`)
        btn.addEventListener("click", () => {
          void controller.selectArtifacts(
            item.targetVolume ?? state.selectedVolumeRef,
            { id: item.artifactId, revision: item.revision },
          )
        })
        actionTd.append(btn)
      } else {
        actionTd.textContent = "-"
      }
      tr.append(actionTd)
      manifestBody.append(tr)
    }

    // Active Segments List
    segList.replaceChildren()
    if (state.activeMasks.length === 0) {
      const p = document.createElement("p")
      p.className = "ms-muted"
      p.textContent = "No segmentation selected."
      segList.append(p)
    } else {
      for (const mask of state.activeMasks) {
        const row = document.createElement("div")
        row.className = "ms-seg-row"
        row.setAttribute("data-testid", `core-seg-row-${mask.segmentNumber}`)

        const header = document.createElement("div")
        header.className = "ms-seg-header"

        const toggleLabel = document.createElement("label")
        toggleLabel.className = "ms-seg-toggle"
        const cb = document.createElement("input")
        cb.type = "checkbox"
        cb.checked = mask.visible
        cb.setAttribute("data-testid", `core-seg-toggle-${mask.segmentNumber}`)
        cb.addEventListener("change", () => {
          controller.setSegmentVisibility(mask.segmentNumber, cb.checked)
        })

        const swatch = document.createElement("span")
        swatch.className = "ms-swatch"
        swatch.style.backgroundColor = `rgb(${mask.colorRgb[0]}, ${mask.colorRgb[1]}, ${mask.colorRgb[2]})`

        const title = document.createElement("strong")
        title.textContent = `#${mask.segmentNumber} ${mask.label}${mask.hitAtLandmark ? " [HIT]" : ""}`
        toggleLabel.append(cb, swatch, title)
        header.append(toggleLabel)

        const metrics = document.createElement("div")
        metrics.className = "ms-seg-metrics"
        metrics.textContent =
          `${mask.voxelCount.toLocaleString()} vox (${mask.volumeMl.toFixed(3)} mL) · z-slice=${mask.nonEmptyVoxelCount} vox · chunks=[${mask.decodedChunkIndices.join(",")}] · sliceSHA=${shortHex(mask.fullSliceDigestSha256, 12)}`

        row.append(header, metrics)
        segList.append(row)
      }
    }

    overlapSummaryPre.textContent = state.segmentation
      ? state.segmentation.overlapSummary
          .filter((o) => o.overlapVoxelCount > 0)
          .map(
            (o) =>
              `${o.segmentLabels[0]} ∩ ${o.segmentLabels[1]}: ${o.overlapVoxelCount.toLocaleString()} vox (${o.relation})`,
          )
          .join("\n") || "(no non-zero overlaps)"
      : "(no segmentation)"

    // Read-only guard & error status
    if (state.readOnlyProbe) {
      const p = state.readOnlyProbe
      guardCard.fields["core-readonly-status"].textContent = p.rejected
        ? `REJECTED ${p.code} (HTTP ${p.httpStatus}) · artifacts ${p.artifactCountBefore}->${p.artifactCountAfter} (unchanged=${p.revisionsUnchanged})`
        : `UNEXPECTED WRITE ALLOWED (${p.artifactCountBefore}->${p.artifactCountAfter})`
    } else {
      guardCard.fields["core-readonly-status"].textContent = "Not probed yet"
    }

    guardCard.fields["core-error-status"].textContent = state.lastError
      ? `[${state.lastError.code}] (HTTP ${state.lastError.httpStatus ?? "-"}) ${state.lastError.message}`
      : "None"

    paintCanvas(state)
    options.onStateChange?.(state)
  }

  const unsubscribe = controller.subscribe(renderDom)

  const readFormConfig = (
    override?: Partial<CoreHostConnectionConfig>,
  ): CoreHostConnectionConfig => ({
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
    origin:
      override && "origin" in override
        ? override.origin
        : options.initialConfig?.origin,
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
    windowWidth: override?.windowWidth ?? controller.getState().windowWidth,
    windowLevel: override?.windowLevel ?? controller.getState().windowLevel,
    fetchImpl: override?.fetchImpl ?? options.initialConfig?.fetchImpl,
  })

  connectBtn.addEventListener(
    "click",
    () => {
      void controller.connectAndLoad(readFormConfig())
    },
    listenerOpts,
  )

  reopenBtn.addEventListener(
    "click",
    () => {
      void controller.reopenFromPinnedRefs({
        baseUrl: baseUrlInput.value.trim(),
        workspaceId: workspaceInput.value.trim(),
        projectId: projectInput.value.trim(),
        sessionToken: sessionInput.value.trim() || undefined,
      })
    },
    listenerOpts,
  )

  probeReadOnlyBtn.addEventListener(
    "click",
    () => {
      void controller.probeReadOnlyMutation()
    },
    listenerOpts,
  )

  sliceZSlider.addEventListener(
    "change",
    () => {
      const z = Number(sliceZSlider.value)
      const [x, y] = controller.getState().landmarkVoxel
      void controller.setLandmarkVoxel([x, y, z])
    },
    listenerOpts,
  )

  wlSelect.addEventListener(
    "change",
    () => {
      const [w, l] = wlSelect.value.split(",").map(Number)
      if (Number.isFinite(w) && Number.isFinite(l)) {
        controller.setWindowLevel(w, l)
      }
    },
    listenerOpts,
  )

  lmJumpBtn.addEventListener(
    "click",
    () => {
      const parts = lmInput.value.split(",").map((s) => Number(s.trim()))
      if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
        void controller.setLandmarkVoxel([parts[0], parts[1], parts[2]])
      }
    },
    listenerOpts,
  )

  canvas.addEventListener(
    "click",
    (ev) => {
      const st = controller.getState()
      if (!st.slice) return
      const rect = canvas.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const x = Math.floor(((ev.clientX - rect.left) / rect.width) * st.slice.width)
      const y = Math.floor(((ev.clientY - rect.top) / rect.height) * st.slice.height)
      void controller.setLandmarkVoxel([x, y, st.slice.sliceIndex])
    },
    listenerOpts,
  )

  renderDom(controller.getState())

  if (
    options.autoConnect &&
    options.initialConfig?.baseUrl &&
    options.initialConfig?.workspaceId &&
    options.initialConfig?.projectId
  ) {
    void controller.connectAndLoad(readFormConfig(options.initialConfig))
  }

  const dispose = () => {
    lifecycleAbort.abort()
    unsubscribe()
    controller.dispose()
    container.replaceChildren()
  }

  return {
    controller,
    connect: (override) => controller.connectAndLoad(readFormConfig(override)),
    reopenFromPinnedRefs: (overrides) =>
      controller.reopenFromPinnedRefs(overrides),
    selectArtifacts: (vol, seg) => controller.selectArtifacts(vol, seg),
    setLandmarkVoxel: (xyz) => controller.setLandmarkVoxel(xyz),
    setWindowLevel: (w, l) => controller.setWindowLevel(w, l),
    setSegmentVisibility: (segNum, vis) =>
      controller.setSegmentVisibility(segNum, vis),
    updateAuthCredentials: (creds) => {
      if (creds.sessionToken !== undefined) {
        sessionInput.value = creds.sessionToken
      }
      controller.updateAuthCredentials(creds)
    },
    probeReadOnlyMutation: () => controller.probeReadOnlyMutation(),
    getCanvasPixelRgba: (x, y) => {
      if (!lastRenderedRgba) return null
      if (
        x < 0 ||
        y < 0 ||
        x >= lastRenderedRgba.width ||
        y >= lastRenderedRgba.height
      ) {
        return null
      }
      const p = (x + lastRenderedRgba.width * y) * 4
      return [
        lastRenderedRgba.rgba[p],
        lastRenderedRgba.rgba[p + 1],
        lastRenderedRgba.rgba[p + 2],
        lastRenderedRgba.rgba[p + 3],
      ]
    },
    getState: () => controller.getState(),
    unmount: dispose,
    dispose,
  }
}
