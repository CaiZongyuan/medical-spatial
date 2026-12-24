import {
  sanitizePublicMessage,
  type ArtifactRef,
  type RegularGrid,
} from "@medical-spatial/contracts"
import type { ViewerDataSource } from "@medical-spatial/imaging"
import {
  CLINMESH_CHEST_WINDOW_PRESETS,
  CLINMESH_READONLY_PERMISSIONS,
  createClinMeshTier2Viewer,
  type ClinMeshAuthorizationEpoch,
  type ClinMeshChestCtAdapter,
  type ClinMeshChestWindowPresetId,
  type ClinMeshFrameShownEvent,
  type ClinMeshFrameStackInput,
  type ClinMeshIsolatedLateEvent,
  type ClinMeshPublicError,
  type ClinMeshTier2Snapshot,
  type ClinMeshTier2Telemetry,
} from "@medical-spatial/imaging/clinmesh-adapter"
import { createClient } from "@medical-spatial/sdk"
import { createCoreViewerDataSource } from "./core-data-source.js"

export interface ClinMeshCoreEncounterParams {
  readonly mode: "core"
  readonly encounterId: string
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch
  readonly studyId: string
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly sessionToken?: string
  readonly token?: string
  readonly origin?: string
  readonly volumeRef: ArtifactRef
  readonly initialSliceIndex?: number
  readonly initialCrosshairVoxel?: readonly [number, number, number]
  readonly windowPreset?: ClinMeshChestWindowPresetId
  readonly has3DGeometry?: boolean
  readonly grid?: RegularGrid | null
  readonly sliceDelayMs?: number
  readonly ignoreAbortOnDelay?: boolean
  readonly fetchImpl?: typeof globalThis.fetch
  readonly signal?: AbortSignal
}

export interface ClinMeshFrameStackEncounterParams {
  readonly mode: "frame-stack"
  readonly encounterId: string
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch
  readonly studyId: string
  readonly frameStack: ClinMeshFrameStackInput
  readonly volumeRef?: ArtifactRef
  readonly initialSliceIndex?: number
  readonly initialCrosshairVoxel?: readonly [number, number, number]
  readonly windowPreset?: ClinMeshChestWindowPresetId
  readonly signal?: AbortSignal
}

export interface ClinMeshDataSourceEncounterParams {
  readonly mode: "data-source"
  readonly encounterId: string
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch
  readonly studyId: string
  readonly dataSource: ViewerDataSource
  readonly volumeRef: ArtifactRef
  readonly has3DGeometry?: boolean
  readonly grid?: RegularGrid | null
  readonly initialSliceIndex?: number
  readonly initialCrosshairVoxel?: readonly [number, number, number]
  readonly windowPreset?: ClinMeshChestWindowPresetId
  readonly signal?: AbortSignal
}

export type ClinMeshHostEncounterParams =
  | ClinMeshCoreEncounterParams
  | ClinMeshFrameStackEncounterParams
  | ClinMeshDataSourceEncounterParams

export interface MountClinMeshChestCtHostOptions {
  readonly axialSliceCacheBudgetBytes?: number
  readonly prefetchRadius?: number
  readonly signal?: AbortSignal
  readonly onFrameShown?: (event: ClinMeshFrameShownEvent) => void
  readonly onIsolatedLateEvent?: (event: ClinMeshIsolatedLateEvent) => void
  readonly onStateChange?: (snapshot: ClinMeshTier2Snapshot) => void
  readonly onError?: (error: ClinMeshPublicError) => void
}

export interface ClinMeshChestCtHostHandle {
  openEncounter(
    params: ClinMeshHostEncounterParams,
  ): Promise<ClinMeshTier2Snapshot>
  switchEncounter(
    params: ClinMeshHostEncounterParams,
  ): Promise<ClinMeshTier2Snapshot>
  revokeEpoch(reason?: string): ClinMeshTier2Snapshot
  applyWindowPreset(presetId: ClinMeshChestWindowPresetId): void
  setWindowLevel(width: number, level: number): void
  setSlice(index: number): Promise<void>
  getAdapter(): ClinMeshChestCtAdapter
  getSnapshot(): ClinMeshTier2Snapshot
  getState(): ClinMeshTier2Snapshot
  getTelemetry(): ClinMeshTier2Telemetry
  getFrameShownEvents(): readonly ClinMeshFrameShownEvent[]
  getIsolatedLateEvents(): readonly ClinMeshIsolatedLateEvent[]
  unmount(): void
  dispose(): void
}

const PRESET_BUTTON_LABELS: ReadonlyArray<{
  readonly id: ClinMeshChestWindowPresetId
  readonly label: string
}> = [
  { id: "lung", label: "肺窗" },
  { id: "mediastinum", label: "纵隔窗" },
  { id: "bone", label: "骨窗" },
]

function buildCoreReadOnlyDataSource(
  params: ClinMeshCoreEncounterParams,
): ViewerDataSource {
  const client = createClient({
    baseUrl: params.baseUrl,
    workspaceId: params.workspaceId,
    ...(params.sessionToken ? { sessionToken: params.sessionToken } : {}),
    ...(params.token ? { token: params.token } : {}),
    ...(params.origin ? { origin: params.origin } : {}),
    ...(params.fetchImpl ? { fetch: params.fetchImpl } : {}),
  })
  const project = client.projects.open(params.projectId)
  return createCoreViewerDataSource(project, {
    enableBatchRangeHydration: false,
    permissions: CLINMESH_READONLY_PERMISSIONS,
    authSessionId: `clinmesh-${params.encounterId}-${String(params.authorizationEpoch)}`,
    ...(params.initialCrosshairVoxel
      ? { initialCrosshairVoxel: params.initialCrosshairVoxel }
      : {}),
    ...(params.sliceDelayMs !== undefined
      ? { sliceDelayMs: params.sliceDelayMs }
      : {}),
    ...(params.ignoreAbortOnDelay !== undefined
      ? { ignoreAbortOnDelay: params.ignoreAbortOnDelay }
      : {}),
  })
}

/**
 * Minimal pure-vanilla (zero React, zero UI SDK, zero Studio internals)
 * ClinMesh Tier-2 controlled chest CT read-only host mount.
 */
export function mountClinMeshChestCtHost(
  container: HTMLElement,
  options: MountClinMeshChestCtHostOptions = {},
): ClinMeshChestCtHostHandle {
  const hostAbort = new AbortController()
  const listenerOpts = { signal: hostAbort.signal }
  let unmounted = false

  const root = document.createElement("section")
  root.className = "ms-clinmesh-host"
  root.setAttribute("data-testid", "clinmesh-tier2-host")
  root.setAttribute("data-readonly", "true")

  const header = document.createElement("header")
  header.className = "ms-clinmesh-header"

  const readOnlyBadge = document.createElement("span")
  readOnlyBadge.className = "ms-clinmesh-badge ms-clinmesh-badge-readonly"
  readOnlyBadge.setAttribute("data-testid", "clinmesh-readonly-badge")
  readOnlyBadge.textContent = "READ-ONLY · ClinMesh Tier-2 受控只读"

  const encounterBadge = document.createElement("span")
  encounterBadge.className = "ms-clinmesh-badge"
  encounterBadge.setAttribute("data-testid", "clinmesh-encounter-badge")
  encounterBadge.textContent = "IDLE"

  const geometryBadge = document.createElement("span")
  geometryBadge.className = "ms-clinmesh-badge"
  geometryBadge.setAttribute("data-testid", "clinmesh-geometry-indicator")
  geometryBadge.setAttribute("data-geometry-mode", "unknown")
  geometryBadge.textContent = "等待加载胸部 CT"

  header.append(readOnlyBadge, encounterBadge, geometryBadge)

  const toolbar = document.createElement("div")
  toolbar.className = "ms-clinmesh-toolbar"
  toolbar.setAttribute("data-testid", "clinmesh-window-presets")

  const presetButtons = new Map<ClinMeshChestWindowPresetId, HTMLButtonElement>()
  for (const preset of PRESET_BUTTON_LABELS) {
    const def = CLINMESH_CHEST_WINDOW_PRESETS[preset.id]
    const btn = document.createElement("button")
    btn.type = "button"
    btn.textContent = `${preset.label} (W${def.width}/L${def.level})`
    btn.setAttribute("data-testid", `clinmesh-preset-${preset.id}`)
    btn.setAttribute("aria-pressed", preset.id === "lung" ? "true" : "false")
    btn.addEventListener(
      "click",
      () => {
        if (unmounted) return
        adapter.applyWindowPreset(preset.id)
      },
      listenerOpts,
    )
    presetButtons.set(preset.id, btn)
    toolbar.append(btn)
  }

  const wlReadout = document.createElement("span")
  wlReadout.className = "ms-clinmesh-wl-readout"
  wlReadout.setAttribute("data-testid", "clinmesh-wl-readout")
  wlReadout.textContent = "W1500 / L-600"
  toolbar.append(wlReadout)

  const viewportContainer = document.createElement("div")
  viewportContainer.className = "ms-clinmesh-viewport"
  viewportContainer.setAttribute("data-testid", "clinmesh-viewport-container")

  const sliceBar = document.createElement("div")
  sliceBar.className = "ms-clinmesh-slice-bar"
  const sliceReadout = document.createElement("span")
  sliceReadout.setAttribute("data-testid", "clinmesh-slice-readout")
  sliceReadout.textContent = "Axial: -"
  const sliceSlider = document.createElement("input")
  sliceSlider.type = "range"
  sliceSlider.min = "0"
  sliceSlider.max = "0"
  sliceSlider.value = "0"
  sliceSlider.disabled = true
  sliceSlider.setAttribute("data-testid", "clinmesh-slice-slider")
  sliceSlider.addEventListener(
    "input",
    () => {
      if (unmounted) return
      const idx = Number(sliceSlider.value)
      if (Number.isInteger(idx)) {
        void adapter.setAxialSlice(idx).catch(() => {})
      }
    },
    listenerOpts,
  )
  sliceBar.append(sliceReadout, sliceSlider)

  const statusBanner = document.createElement("div")
  statusBanner.className = "ms-clinmesh-status"
  statusBanner.setAttribute("data-testid", "clinmesh-status-banner")
  statusBanner.textContent = "READY · 肺窗 W1500 / L-600"

  const telemetrySummary = document.createElement("div")
  telemetrySummary.className = "ms-clinmesh-telemetry"
  telemetrySummary.setAttribute("data-testid", "clinmesh-telemetry-summary")
  telemetrySummary.textContent = "backing=bounded-lazy-mpr · shown=0 · isolated=0"

  root.append(
    header,
    toolbar,
    viewportContainer,
    sliceBar,
    statusBanner,
    telemetrySummary,
  )
  container.replaceChildren(root)

  const renderSnapshot = (snap: ClinMeshTier2Snapshot): void => {
    if (unmounted) return

    encounterBadge.textContent = snap.encounterId
      ? `${snap.encounterId} · epoch=${String(snap.authorizationEpoch)} · ${snap.studyId ?? "-"} [${snap.status}]`
      : snap.status.toUpperCase()

    const labels = snap.orientationLabels
    if (snap.is2DOnly) {
      geometryBadge.setAttribute("data-geometry-mode", "2d-only")
      geometryBadge.setAttribute(
        "data-orientation-labels",
        `${labels.top},${labels.bottom},${labels.left},${labels.right}`,
      )
      geometryBadge.textContent = `2D-ONLY · ${labels.top}/${labels.bottom}/${labels.left}/${labels.right} · MISSING_3D_GEOMETRY`
    } else if (snap.geometryMode === "3d-regular-grid") {
      geometryBadge.setAttribute("data-geometry-mode", "3d-regular-grid")
      geometryBadge.setAttribute(
        "data-orientation-labels",
        `${labels.top},${labels.bottom},${labels.left},${labels.right}`,
      )
      geometryBadge.textContent = `3D RegularGrid (LPS) · ${snap.telemetry.volumeBackingMode}`
    } else {
      geometryBadge.setAttribute("data-geometry-mode", "idle")
      geometryBadge.removeAttribute("data-orientation-labels")
      geometryBadge.textContent = snap.revoked ? "EPOCH REVOKED" : "等待加载胸部 CT"
    }

    for (const [id, btn] of presetButtons) {
      btn.setAttribute(
        "aria-pressed",
        snap.windowLevel.presetId === id ? "true" : "false",
      )
    }
    wlReadout.textContent = `W${snap.windowLevel.width} / L${snap.windowLevel.level}`

    if (snap.sliceCount > 0 && snap.status === "ready") {
      sliceSlider.disabled = false
      sliceSlider.min = "0"
      sliceSlider.max = String(Math.max(0, snap.sliceCount - 1))
      sliceSlider.value = String(snap.sliceIndex)
      sliceReadout.textContent = `Axial Z=${snap.sliceIndex}/${snap.sliceCount - 1}`
    } else {
      sliceSlider.disabled = true
      sliceReadout.textContent = "Axial: -"
    }

    if (snap.lastError) {
      statusBanner.textContent = `ERROR [${snap.lastError.code}]: ${sanitizePublicMessage(snap.lastError.message, "ClinMesh viewer error.")}`
    } else if (snap.revoked) {
      statusBanner.textContent = `REVOKED · ${sanitizePublicMessage(snap.revocationReason ?? "Epoch revoked.", "Epoch revoked.")}`
    } else if (snap.is2DOnly) {
      statusBanner.textContent = `2D-ONLY READ-ONLY · ${labels.top}/${labels.bottom}/${labels.left}/${labels.right} · W${snap.windowLevel.width}/L${snap.windowLevel.level}`
    } else {
      statusBanner.textContent = `${snap.status.toUpperCase()} · READ-ONLY · W${snap.windowLevel.width} / L${snap.windowLevel.level}`
    }

    telemetrySummary.textContent = `backing=${snap.telemetry.volumeBackingMode}(${snap.telemetry.volumeBackingStage}) · shown=${snap.frameShownCount} · isolated=${snap.isolatedLateEventCount}`
    options.onStateChange?.(snap)
  }

  const adapter = createClinMeshTier2Viewer({
    container: viewportContainer,
    axialSliceCacheBudgetBytes: options.axialSliceCacheBudgetBytes,
    prefetchRadius: options.prefetchRadius,
    signal: options.signal,
    onFrameShown: options.onFrameShown,
    onIsolatedLateEvent: options.onIsolatedLateEvent,
    onError: (err) => {
      if (!unmounted) {
        statusBanner.textContent = `ERROR [${err.code}]: ${sanitizePublicMessage(err.message, "ClinMesh viewer error.")}`
      }
      options.onError?.(err)
    },
    onStateChange: renderSnapshot,
  })

  const unmount = (): void => {
    if (unmounted) return
    unmounted = true
    hostAbort.abort()
    adapter.dispose()
    container.replaceChildren()
  }

  if (options.signal) {
    if (options.signal.aborted) {
      unmount()
    } else {
      options.signal.addEventListener("abort", unmount, {
        once: true,
        signal: hostAbort.signal,
      })
    }
  }

  if (!unmounted) {
    renderSnapshot(adapter.getSnapshot())
  }

  const openInternal = async (
    params: ClinMeshHostEncounterParams,
  ): Promise<ClinMeshTier2Snapshot> => {
    if (unmounted) {
      throw new Error("ClinMesh Chest CT host has been unmounted.")
    }
    const common = {
      encounterId: params.encounterId,
      authorizationEpoch: params.authorizationEpoch,
      studyId: params.studyId,
      volumeRef: params.volumeRef,
      initialSliceIndex: params.initialSliceIndex,
      initialCrosshairVoxel: params.initialCrosshairVoxel,
      windowPreset: params.windowPreset,
      signal: params.signal,
    }
    try {
      if (params.mode === "frame-stack") {
        return await adapter.openEncounter({
          ...common,
          frameStack: params.frameStack,
        })
      }
      const dataSource =
        params.mode === "core"
          ? buildCoreReadOnlyDataSource(params)
          : params.dataSource
      return await adapter.openEncounter({
        ...common,
        dataSource,
        has3DGeometry: params.has3DGeometry,
        grid: params.grid,
      })
    } catch (err) {
      if (!unmounted && err instanceof Error && err.name !== "AbortError") {
        statusBanner.textContent = `ERROR: ${sanitizePublicMessage(err.message, "Failed to open ClinMesh encounter.")}`
      }
      throw err
    }
  }

  return {
    openEncounter: openInternal,
    switchEncounter: openInternal,
    revokeEpoch: (reason?: string) => {
      if (unmounted) return adapter.getSnapshot()
      return adapter.revokeEpoch(reason)
    },
    applyWindowPreset: (presetId) => {
      if (unmounted) return
      adapter.applyWindowPreset(presetId)
    },
    setWindowLevel: (width, level) => {
      if (unmounted) return
      adapter.setWindowLevel(width, level)
    },
    setSlice: (index) => {
      if (unmounted) return Promise.resolve()
      return adapter.setAxialSlice(index)
    },
    getAdapter: () => adapter,
    getSnapshot: () => adapter.getSnapshot(),
    getState: () => adapter.getSnapshot(),
    getTelemetry: () => adapter.getTelemetry(),
    getFrameShownEvents: () => adapter.getFrameShownEvents(),
    getIsolatedLateEvents: () => adapter.getIsolatedLateEvents(),
    unmount,
    dispose: unmount,
  }
}
