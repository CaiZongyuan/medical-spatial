import type { ArtifactRef, Vec3 } from "@medical-spatial/contracts"
import type {
  FrameQuality,
  MprPlane,
  QuantitativeActionKind,
  ResourceBudgetLimits,
  ViewerState,
} from "@medical-spatial/imaging"
import type {
  EmbedStrokeTool,
  FlushActionKind,
} from "@medical-spatial/imaging/embed-editor"
import "./styles.css"
import {
  mountCoreHostView,
  type CoreHostViewHandle,
} from "./core-view.js"
import type { CoreHostConnectionConfig, CoreHostState } from "./core-client.js"
import type {
  EmbedHostConnectionConfig,
  EmbedHostSummaryState,
  EmbedHostViewHandle,
} from "./embed-host-view.js"
import {
  mountMprHostView,
  type MprHostConnectionConfig,
  type MprHostViewHandle,
} from "./mpr-host-view.js"
import {
  mountDemoViewport,
  type DemoViewportHandle,
  type DemoViewportState,
  type HostDataMode,
} from "./viewport.js"

const mountTarget = document.getElementById("viewport-mount-target")
const modeEmbedBtn = document.getElementById(
  "host-mode-embed-btn",
) as HTMLButtonElement | null
const modeMprBtn = document.getElementById(
  "host-mode-mpr-btn",
) as HTMLButtonElement | null
const modeCoreBtn = document.getElementById(
  "host-mode-core-btn",
) as HTMLButtonElement | null
const modeM0Btn = document.getElementById(
  "host-mode-m0-btn",
) as HTMLButtonElement | null
const mountBtn = document.getElementById(
  "host-mount-btn",
) as HTMLButtonElement | null
const unmountBtn = document.getElementById(
  "host-unmount-btn",
) as HTMLButtonElement | null
const reopenBtn = document.getElementById(
  "host-reopen-btn",
) as HTMLButtonElement | null
const stateLabel = document.getElementById("host-state-label")
const childCountEl = document.getElementById("host-child-count")

function parseRefParam(raw: string | null): ArtifactRef | undefined {
  if (!raw) return undefined
  const at = raw.lastIndexOf("@")
  if (at <= 0 || at === raw.length - 1) return undefined
  const id = raw.slice(0, at).trim()
  const rev = Number(raw.slice(at + 1).trim())
  if (!id || !Number.isInteger(rev) || rev < 1) return undefined
  return { id, revision: rev }
}

function parseLandmarkParam(
  raw: string | null,
): readonly [number, number, number] | undefined {
  if (!raw) return undefined
  const parts = raw.split(",").map((s) => Number(s.trim()))
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return undefined
  }
  return [parts[0], parts[1], parts[2]]
}

const params = new URLSearchParams(window.location.search)
const rawMode = params.get("mode")
const isEmbedModeInitial = rawMode === "embed"
const isCoreModeInitial = rawMode === "core"
const isMprModeInitial = rawMode === "mpr"
const mprSourceParam = params.get("source") === "synthetic" ? "synthetic" : "core"
const mprHydrateParam = params.get("hydrateMpr") !== "false"
const mprLayoutParam =
  params.get("layout") === "axial" || params.get("layout") === "mpr-3plane"
    ? (params.get("layout") as "axial" | "mpr-3plane")
    : undefined
const mprBackingModeParam =
  params.get("volumeBackingMode") === "bounded-lazy-mpr" ||
  params.get("volumeBackingMode") === "eager-shared"
    ? (params.get("volumeBackingMode") as "bounded-lazy-mpr" | "eager-shared")
    : undefined
const mprAxialBudgetParam = params.get("axialSliceCacheBudgetBytes")
  ? Number(params.get("axialSliceCacheBudgetBytes"))
  : undefined
const embedLazyParam = params.get("lazy") === "true"
const embedAutoOpenParam =
  params.get("autoOpen") === "true" ||
  (!embedLazyParam &&
    Boolean(
      params.get("workspaceId") &&
        params.get("projectId") &&
        (params.get("sessionToken") || params.get("token")),
    ))
const embedCommitDelayParam = Number(params.get("commitDelayMs") ?? 0)
const embedReadOnlyParam = params.get("readOnly") === "true"
const embedSliceParam = params.get("sliceIndex")
  ? Number(params.get("sliceIndex"))
  : undefined

const serverUrl =
  params.get("baseUrl") ??
  params.get("serverUrl") ??
  (import.meta.env.VITE_CORE_API_URL as string | undefined) ??
  ""

const initialM0Mode: HostDataMode =
  rawMode === "m0" || rawMode === "synthetic" || rawMode === "missing"
    ? rawMode
    : "auto"

const initialCoreConfig: Partial<CoreHostConnectionConfig> = {
  baseUrl: serverUrl || "http://127.0.0.1:44701",
  workspaceId: params.get("workspaceId") ?? "",
  projectId: params.get("projectId") ?? "",
  sessionToken: params.get("sessionToken") ?? undefined,
  token: params.get("token") ?? undefined,
  volumeRef: parseRefParam(params.get("volumeRef")),
  segmentationRef: parseRefParam(params.get("segRef")),
  landmarkVoxel: parseLandmarkParam(params.get("landmark")) ?? [124, 167, 87],
}

const initialMprConfig: Partial<MprHostConnectionConfig> = {
  ...initialCoreConfig,
  hydrateMpr: mprHydrateParam,
  ...(mprLayoutParam ? { layout: mprLayoutParam } : {}),
  ...(mprBackingModeParam ? { volumeBackingMode: mprBackingModeParam } : {}),
  ...(mprAxialBudgetParam !== undefined &&
  Number.isFinite(mprAxialBudgetParam) &&
  mprAxialBudgetParam > 0
    ? { axialSliceCacheBudgetBytes: mprAxialBudgetParam }
    : {}),
}

const initialEmbedConfig: Partial<EmbedHostConnectionConfig> = {
  ...initialCoreConfig,
  draftId: params.get("draftId") ?? undefined,
  segmentId: params.get("segmentId") ?? undefined,
  sliceIndex:
    embedSliceParam !== undefined && Number.isInteger(embedSliceParam)
      ? embedSliceParam
      : undefined,
  commitDelayMs:
    Number.isFinite(embedCommitDelayParam) && embedCommitDelayParam >= 0
      ? embedCommitDelayParam
      : 0,
  readOnly: embedReadOnlyParam,
}

// Scrub sensitive credential query parameters from browser history/URL bar after reading on boot
if (params.has("sessionToken") || params.has("token")) {
  const cleanParams = new URLSearchParams(params)
  cleanParams.delete("sessionToken")
  cleanParams.delete("token")
  const nextSearch = cleanParams.toString()
  const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`
  window.history.replaceState(null, "", cleanUrl)
}

let activeViewKind: "embed" | "mpr" | "core" | "m0" = isEmbedModeInitial
  ? "embed"
  : isMprModeInitial
    ? "mpr"
    : isCoreModeInitial
      ? "core"
      : "m0"
let m0Handle: DemoViewportHandle | null = null
let coreHandle: CoreHostViewHandle | null = null
let mprHandle: MprHostViewHandle | null = null
let embedHandle: EmbedHostViewHandle | null = null
let embedMountPromise: Promise<EmbedHostViewHandle | null> | null = null
let lastReleasedTelemetry: ReturnType<DemoViewportHandle["getTelemetry"]> | null =
  null
let lastReleasedMprState: ViewerState | null = null
let lastReleasedEmbedState: EmbedHostSummaryState | null = null

function updateHostMeta(
  m0State?: DemoViewportState,
  coreState?: CoreHostState,
  mprState?: ViewerState | null,
  embedState?: EmbedHostSummaryState | null,
): void {
  if (!mountTarget || !stateLabel || !childCountEl) return
  childCountEl.textContent = String(mountTarget.children.length)

  if (modeEmbedBtn) {
    modeEmbedBtn.disabled = activeViewKind === "embed" && Boolean(embedHandle)
  }
  if (modeMprBtn) modeMprBtn.disabled = activeViewKind === "mpr" && Boolean(mprHandle)
  if (modeCoreBtn) modeCoreBtn.disabled = activeViewKind === "core" && Boolean(coreHandle)
  if (modeM0Btn) modeM0Btn.disabled = activeViewKind === "m0" && Boolean(m0Handle)

  if (activeViewKind === "embed") {
    const st =
      embedState !== undefined ? embedState : (embedHandle?.getState() ?? null)
    if (!embedHandle || st?.disposed) {
      stateLabel.textContent = "unmounted (embed released)"
    } else if (st?.editor) {
      stateLabel.textContent = `embed-editor (loaded=${st.toolsLoaded}, status=${st.editor.status}, draft=${st.editor.draftId ?? "-"}, rev=${st.editor.draftHead?.revision ?? "-"})`
    } else if (st) {
      stateLabel.textContent = `embed-editor (loaded=${st.toolsLoaded}, idle)`
    } else {
      stateLabel.textContent = "embed-editor (loading host)"
    }
    if (mountBtn) mountBtn.disabled = Boolean(embedHandle)
    if (unmountBtn) unmountBtn.disabled = !embedHandle
  } else if (activeViewKind === "mpr") {
    const st = mprState !== undefined ? mprState : (mprHandle?.getState() ?? null)
    if (!mprHandle || st?.disposed) {
      stateLabel.textContent = "unmounted (mpr released)"
    } else if (st) {
      stateLabel.textContent = `mpr-host (stage=${st.stage}, interactive=${st.interactive}, volumes=${st.telemetry.cachedVolumeCount}, z=${st.planes.axial.sliceIndex})`
    } else {
      stateLabel.textContent = "mpr-host (idle)"
    }
    if (mountBtn) mountBtn.disabled = Boolean(mprHandle)
    if (unmountBtn) unmountBtn.disabled = !mprHandle
  } else if (activeViewKind === "core") {
    if (!coreHandle || coreState?.disposed) {
      stateLabel.textContent = "unmounted (core released)"
    } else {
      const st = coreState ?? coreHandle.getState()
      stateLabel.textContent = `core-client (status=${st.status}, workspace=${st.workspaceId || "-"}, project=${st.projectId || "-"}, gen=${st.loadGeneration})`
    }
    if (mountBtn) mountBtn.disabled = Boolean(coreHandle)
    if (unmountBtn) unmountBtn.disabled = !coreHandle
  } else {
    if (!m0Handle || m0State?.disposed) {
      stateLabel.textContent = "unmounted (released)"
    } else {
      const st = m0State ?? m0Handle.getState()
      stateLabel.textContent = `mounted (source=${st.activeSource}, health=${st.healthStatus}, slice=${st.sliceIndex})`
    }
    if (mountBtn) mountBtn.disabled = Boolean(m0Handle)
    if (unmountBtn) unmountBtn.disabled = !m0Handle
  }
  if (reopenBtn) reopenBtn.disabled = false
}

function doUnmount(): void {
  if (m0Handle) {
    const current = m0Handle
    m0Handle = null
    current.unmount()
    lastReleasedTelemetry = current.getTelemetry()
    updateHostMeta(current.getState(), undefined, undefined)
  }
  if (coreHandle) {
    const current = coreHandle
    coreHandle = null
    current.unmount()
    updateHostMeta(undefined, current.getState(), undefined)
  }
  if (mprHandle) {
    const current = mprHandle
    mprHandle = null
    current.unmount()
    lastReleasedMprState = current.getState()
    updateHostMeta(undefined, undefined, lastReleasedMprState)
  }
  if (embedHandle) {
    const current = embedHandle
    embedHandle = null
    current.unmount()
    lastReleasedEmbedState = current.getState()
    updateHostMeta(undefined, undefined, undefined, lastReleasedEmbedState)
  }
}

function doMountM0(mode: HostDataMode = initialM0Mode): void {
  if (!mountTarget) return
  if (coreHandle || mprHandle || embedHandle) doUnmount()
  if (m0Handle) return
  activeViewKind = "m0"
  lastReleasedTelemetry = null
  m0Handle = mountDemoViewport(mountTarget, {
    serverUrl,
    dataMode: mode,
    onStateChange: (next) => updateHostMeta(next, undefined, undefined),
  })
  updateHostMeta(m0Handle.getState(), undefined, undefined)
}

function doMountCore(
  cfgOverride?: Partial<CoreHostConnectionConfig>,
  autoConnect = true,
): void {
  if (!mountTarget) return
  if (m0Handle || mprHandle || embedHandle) doUnmount()
  if (coreHandle) return
  activeViewKind = "core"
  const mergedCfg: Partial<CoreHostConnectionConfig> = {
    ...initialCoreConfig,
    ...cfgOverride,
  }
  coreHandle = mountCoreHostView(mountTarget, {
    initialConfig: mergedCfg,
    autoConnect:
      autoConnect &&
      Boolean(mergedCfg.baseUrl && mergedCfg.workspaceId && mergedCfg.projectId),
    onStateChange: (next) => updateHostMeta(undefined, next, undefined),
  })
  updateHostMeta(undefined, coreHandle.getState(), undefined)
}

function doMountMpr(
  cfgOverride?: Partial<MprHostConnectionConfig>,
  sourceMode: "core" | "synthetic" = mprSourceParam,
  autoOpen = true,
): void {
  if (!mountTarget) return
  if (m0Handle || coreHandle || embedHandle) doUnmount()
  if (mprHandle) return
  activeViewKind = "mpr"
  lastReleasedMprState = null
  const mergedCfg: Partial<MprHostConnectionConfig> = {
    ...initialMprConfig,
    ...cfgOverride,
  }
  mprHandle = mountMprHostView(mountTarget, {
    initialConfig: mergedCfg,
    sourceMode,
    autoOpen,
    onStateChange: (next) => updateHostMeta(undefined, undefined, next),
  })
  updateHostMeta(undefined, undefined, mprHandle.getState())
}

async function doMountEmbed(
  cfgOverride?: Partial<EmbedHostConnectionConfig>,
  opts?: {
    readonly autoLoad?: boolean
    readonly autoOpen?: boolean
    readonly sourceMode?: "core" | "synthetic"
  },
): Promise<EmbedHostViewHandle | null> {
  if (!mountTarget) return null
  if (m0Handle || coreHandle || mprHandle) doUnmount()
  if (embedHandle) return embedHandle
  activeViewKind = "embed"
  lastReleasedEmbedState = null
  const mergedCfg: Partial<EmbedHostConnectionConfig> = {
    ...initialEmbedConfig,
    ...cfgOverride,
  }
  const p = import("./embed-host-view.js").then((mod) => {
    if (activeViewKind !== "embed") return null
    embedHandle = mod.mountEmbedHostView(mountTarget, {
      initialConfig: mergedCfg,
      autoLoad: opts?.autoLoad ?? false,
      autoOpen: opts?.autoOpen ?? embedAutoOpenParam,
      sourceMode: opts?.sourceMode ?? mprSourceParam,
      onStateChange: (next) =>
        updateHostMeta(undefined, undefined, undefined, next),
    })
    updateHostMeta(undefined, undefined, undefined, embedHandle.getState())
    return embedHandle
  })
  embedMountPromise = p
  return p
}

function doReopen(): void {
  if (activeViewKind === "embed") {
    doUnmount()
    void doMountEmbed(initialEmbedConfig, {
      autoLoad: false,
      autoOpen: embedAutoOpenParam,
      sourceMode: mprSourceParam,
    })
    return
  }
  if (activeViewKind === "mpr") {
    doUnmount()
    doMountMpr(initialMprConfig, mprSourceParam, true)
    return
  }
  if (activeViewKind === "core") {
    const prevState = coreHandle?.getState()
    doUnmount()
    doMountCore(
      prevState
        ? {
            baseUrl: prevState.baseUrl,
            workspaceId: prevState.workspaceId,
            projectId: prevState.projectId,
            volumeRef: prevState.selectedVolumeRef,
            segmentationRef: prevState.selectedSegmentationRef,
            landmarkVoxel: prevState.landmarkVoxel,
          }
        : undefined,
      true,
    )
    return
  }
  doUnmount()
  doMountM0(initialM0Mode)
}

modeEmbedBtn?.addEventListener("click", () => {
  void doMountEmbed(undefined, { autoLoad: false, autoOpen: false })
})
modeMprBtn?.addEventListener("click", () =>
  doMountMpr(undefined, "synthetic", true),
)
modeCoreBtn?.addEventListener("click", () => doMountCore(undefined, false))
modeM0Btn?.addEventListener("click", () => doMountM0(initialM0Mode))
mountBtn?.addEventListener("click", () => {
  if (activeViewKind === "embed") {
    void doMountEmbed(undefined, { autoLoad: false, autoOpen: false })
  } else if (activeViewKind === "mpr") {
    doMountMpr(undefined, mprSourceParam, true)
  } else if (activeViewKind === "core") {
    doMountCore()
  } else {
    doMountM0(initialM0Mode)
  }
})
unmountBtn?.addEventListener("click", doUnmount)
reopenBtn?.addEventListener("click", doReopen)

// Preserve M0 debug handle for existing M0 tests
;(window as unknown as Record<string, unknown>).__msHostDebug = {
  getState: () => m0Handle?.getState() ?? null,
  getTelemetry: () => m0Handle?.getTelemetry() ?? lastReleasedTelemetry,
  probeCornerstoneLandmarks: () =>
    m0Handle?.probeCornerstoneLandmarks() ?? null,
  loadMode: (mode: HostDataMode) => m0Handle?.loadMode(mode),
  setCrosshairVoxel: (xyz: [number, number, number]) =>
    m0Handle?.setCrosshairVoxel(xyz),
  setWindowPreset: (presetId: string) => m0Handle?.setWindowPreset(presetId),
  setSegmentVisibility: (segNum: number, visible: boolean) =>
    m0Handle?.setSegmentVisibility(segNum, visible),
  setSurfaceCameraOrbit: (az: number, el: number, zoom?: number) =>
    m0Handle?.setSurfaceCameraOrbit(az, el, zoom),
  mount: (mode?: HostDataMode) => doMountM0(mode ?? initialM0Mode),
  unmount: () => doUnmount(),
  reopen: () => doReopen(),
}

// Expose deterministic M1 Public Core Client handle for Playwright E2E & M1 Ship
;(window as unknown as Record<string, unknown>).__MS_HOST_CORE__ = {
  getState: () => {
    const st = coreHandle?.getState() ?? null
    if (!st) return null
    // Return JSON-serializable snapshot (omit large typed array payloads for fast IPC)
    return {
      ...st,
      slice: st.slice
        ? {
            sliceIndex: st.slice.sliceIndex,
            width: st.slice.width,
            height: st.slice.height,
            dtype: st.slice.dtype,
            httpStatus: st.slice.httpStatus,
            contentRange: st.slice.contentRange,
            byteLength: st.slice.byteLength,
            rescaleSlope: st.slice.rescaleSlope,
            rescaleIntercept: st.slice.rescaleIntercept,
            sliceSha256: st.slice.sliceSha256,
          }
        : null,
      activeMasks: st.activeMasks.map((m) => ({
        segmentId: m.segmentId,
        segmentNumber: m.segmentNumber,
        label: m.label,
        colorRgb: m.colorRgb,
        visible: m.visible,
        voxelCount: m.voxelCount,
        volumeMl: m.volumeMl,
        nonEmptyVoxelCount: m.nonEmptyVoxelCount,
        decodedChunkIndices: m.decodedChunkIndices,
        fullSliceDigestSha256: m.fullSliceDigestSha256,
        roiDigestSha256: m.roiDigestSha256,
        logicalMaskSha256: m.logicalMaskSha256,
        hitAtLandmark: m.hitAtLandmark,
      })),
    }
  },
  connect: (cfg?: Partial<CoreHostConnectionConfig>) =>
    coreHandle?.connect(cfg) ?? null,
  reopenFromPinnedRefs: (overrides?: Partial<CoreHostConnectionConfig>) =>
    coreHandle?.reopenFromPinnedRefs(overrides) ?? null,
  selectArtifacts: (
    vol: ArtifactRef | null,
    seg?: ArtifactRef | null,
  ) => coreHandle?.selectArtifacts(vol, seg) ?? null,
  setLandmarkVoxel: (xyz: [number, number, number]) =>
    coreHandle?.setLandmarkVoxel(xyz) ?? null,
  setWindowLevel: (w: number, l: number) =>
    coreHandle?.setWindowLevel(w, l),
  setSegmentVisibility: (segNum: number, visible: boolean) =>
    coreHandle?.setSegmentVisibility(segNum, visible),
  updateAuthCredentials: (creds: {
    sessionToken?: string
    token?: string
    origin?: string
  }) => coreHandle?.updateAuthCredentials(creds),
  probeReadOnlyMutation: () =>
    coreHandle?.probeReadOnlyMutation() ?? null,
  getCanvasPixelRgba: (x: number, y: number) =>
    coreHandle?.getCanvasPixelRgba(x, y) ?? null,
  mountCore: (cfg?: Partial<CoreHostConnectionConfig>) =>
    doMountCore(cfg, true),
  unmount: () => doUnmount(),
}

// Expose deterministic M2 3-Plane MPR Native Host handle for Chromium E2E & M2 Ship
;(window as unknown as Record<string, unknown>).__MS_HOST_MPR__ = {
  getState: () => mprHandle?.getState() ?? lastReleasedMprState,
  getFirstFrameEvents: () => mprHandle?.getFirstFrameEvents() ?? [],
  getMprReadyEvents: () => mprHandle?.getMprReadyEvents() ?? [],
  getProgressEvents: () => mprHandle?.getProgressEvents() ?? [],
  getErrorEvents: () => mprHandle?.getErrorEvents() ?? [],
  getIsolatedLateEvents: () => mprHandle?.getIsolatedLateEvents() ?? [],
  probePlaneLandmarks: () => mprHandle?.probePlaneLandmarks() ?? null,
  getDataIntegrityDigest: () => mprHandle?.getDataIntegrityDigest() ?? null,
  openCore: (cfg?: Partial<MprHostConnectionConfig>) =>
    mprHandle?.openCore(cfg) ?? null,
  switchStudyCore: (cfg: Partial<MprHostConnectionConfig>) =>
    mprHandle?.switchStudyCore(cfg) ?? null,
  openSynthetic: (opts?: {
    sliceDelayMs?: number
    ignoreAbortOnDelay?: boolean
    hydrateMpr?: boolean
    initialCrosshairVoxel?: [number, number, number]
    reuseViewer?: boolean
    volumeRef?: ArtifactRef
    segmentationRef?: ArtifactRef
    name?: string
    projectId?: string
    permissions?: readonly string[]
    authSessionId?: string
    studySessionId?: string
    tumorHu?: number
    waitForMpr?: boolean
  }) => mprHandle?.openSynthetic(opts) ?? null,
  openTwoDOnly: (opts?: { reuseViewer?: boolean }) =>
    mprHandle?.openTwoDOnly(opts) ?? null,
  runSlowStudySwitchDemo: (opts?: {
    studyADelayMs?: number
    targetCoreConfig?: Partial<MprHostConnectionConfig>
  }) => mprHandle?.runSlowStudySwitchDemo(opts) ?? null,
  simulateLowVram: (overrides?: Partial<ResourceBudgetLimits>) =>
    mprHandle?.simulateLowVram(overrides) ?? null,
  recoverFromDegradation: () => mprHandle?.recoverFromDegradation() ?? null,
  setBudgetLimits: (overrides: Partial<ResourceBudgetLimits>) =>
    mprHandle?.setBudgetLimits(overrides) ?? null,
  simulateContextLoss: () => mprHandle?.simulateContextLoss(),
  restoreContext: () => mprHandle?.restoreContext() ?? null,
  setDocumentHidden: (hidden: boolean) => mprHandle?.setDocumentHidden(hidden),
  setFrameQuality: (quality: FrameQuality, reason?: string | null) =>
    mprHandle?.setFrameQuality(quality, reason),
  invalidateSpatialMapping: (reason?: string) =>
    mprHandle?.invalidateSpatialMapping(reason),
  revalidateSpatialMapping: () => mprHandle?.revalidateSpatialMapping(),
  tryQuantitativeAction: (action: QuantitativeActionKind) =>
    mprHandle?.tryQuantitativeAction(action) ?? null,
  whenMprReady: () => mprHandle?.whenMprReady() ?? null,
  setCrosshair: (lps: Vec3) => mprHandle?.getViewer()?.setCrosshair(lps),
  setCrosshairVoxel: (xyz: [number, number, number]) =>
    mprHandle?.getViewer()?.setCrosshairVoxel(xyz),
  setSlice: (plane: MprPlane, index: number) =>
    mprHandle?.getViewer()?.setSlice(plane, index) ?? null,
  setWindowLevel: (w: number, l: number) =>
    mprHandle?.getViewer()?.setWindowLevel(w, l),
  setWindowPreset: (presetId: string) =>
    mprHandle?.getViewer()?.setWindowPreset(presetId),
  setZoom: (factor: number, plane?: MprPlane) =>
    mprHandle?.getViewer()?.setZoom(factor, plane),
  setPan: (dx: number, dy: number, plane?: MprPlane) =>
    mprHandle?.getViewer()?.setPan(dx, dy, plane),
  resetView: (plane?: MprPlane) => mprHandle?.getViewer()?.resetView(plane),
  setLayout: (layout: "axial" | "mpr-3plane") =>
    mprHandle?.getViewer()?.setLayout(layout),
  setSegmentVisibility: (segId: string, visible: boolean) =>
    mprHandle?.getViewer()?.setSegmentVisibility(segId, visible),
  setSegmentColor: (segId: string, rgb: [number, number, number]) =>
    mprHandle?.getViewer()?.setSegmentColor(segId, rgb),
  setSegmentOpacity: (segId: string, opacity: number) =>
    mprHandle?.getViewer()?.setSegmentOpacity(segId, opacity),
  setSelectedSegment: (segId: string | null) =>
    mprHandle?.getViewer()?.setSelectedSegment(segId),
  loadSurfaceMeshFromCore: (
    meshRef: ArtifactRef,
    override?: Partial<MprHostConnectionConfig>,
  ) => mprHandle?.loadSurfaceMeshFromCore(meshRef, override) ?? null,
  setSurfaceCameraOrbit: (
    azimuthRad: number,
    elevationRad: number,
    zoomFactor?: number,
  ) => mprHandle?.setSurfaceCameraOrbit(azimuthRad, elevationRad, zoomFactor),
  clearSurfaceMesh: () => mprHandle?.clearSurfaceMesh(),
  getSurfaceTelemetry: () => mprHandle?.getSurfaceTelemetry() ?? null,
  abortHostSignal: () => mprHandle?.abortHostSignal(),
  mountMpr: (
    cfg?: Partial<MprHostConnectionConfig>,
    sourceMode: "core" | "synthetic" = "core",
    autoOpen = true,
  ) => doMountMpr(cfg, sourceMode, autoOpen),
  unmount: () => doUnmount(),
}

// Expose deterministic M2 On-Demand Embeddable Annotation Editor handle for Chromium E2E & M2 Ship
;(window as unknown as Record<string, unknown>).__MS_HOST_EMBED__ = {
  whenReady: () => embedMountPromise ?? Promise.resolve(embedHandle),
  getState: () => embedHandle?.getState() ?? lastReleasedEmbedState,
  getEventLog: () => embedHandle?.getEventLog() ?? [],
  getDraftRecord: (draftId: string) =>
    embedHandle?.getDraftRecord(draftId) ?? null,
  getAppliedCommitRequests: () =>
    embedHandle?.getAppliedCommitRequests() ?? [],
  loadToolsOnDemand: () => embedHandle?.loadToolsOnDemand() ?? null,
  openCore: (cfg?: Partial<EmbedHostConnectionConfig>) =>
    embedHandle?.openCore(cfg) ?? null,
  switchStudyCore: (cfg: Partial<EmbedHostConnectionConfig>) =>
    embedHandle?.switchStudyCore(cfg) ?? null,
  openSynthetic: (opts?: Parameters<EmbedHostViewHandle["openSynthetic"]>[0]) =>
    embedHandle?.openSynthetic(opts) ?? null,
  setCommitDelayMs: (ms: number) => embedHandle?.setCommitDelayMs(ms),
  setDisconnectMode: (disconnected: boolean) =>
    embedHandle?.setDisconnectMode(disconnected),
  setTool: (tool: EmbedStrokeTool) => embedHandle?.setTool(tool),
  setRadiusMm: (radiusMm: number) => embedHandle?.setRadiusMm(radiusMm),
  setSelectedSegment: (segId: string) => embedHandle?.setSelectedSegment(segId),
  setSlice: (sliceIndex: number) => embedHandle?.setSlice(sliceIndex) ?? null,
  beginStroke: (
    px: [number, number],
    opts?: { payloadBytesOverride?: number },
  ) => embedHandle?.beginStroke(px, opts) ?? false,
  moveStroke: (px: [number, number]) => embedHandle?.moveStroke(px) ?? false,
  endStroke: (opts?: {
    payloadBytesOverride?: number
    commandId?: string
    idempotencyKey?: string
  }) => embedHandle?.endStroke(opts) ?? null,
  performStroke: (
    pts: Array<[number, number]>,
    opts?: {
      tool?: EmbedStrokeTool
      radiusMm?: number
      payloadBytesOverride?: number
      commandId?: string
      idempotencyKey?: string
    },
  ) => embedHandle?.performStroke(pts, opts) ?? null,
  retryPending: () => embedHandle?.retryPending() ?? false,
  rebaseAndRetryPending: (serverHead?: ArtifactRef) =>
    embedHandle?.rebaseAndRetryPending(serverHead) ?? false,
  discardPending: () => embedHandle?.discardPending() ?? 0,
  flushBeforeAction: (action: FlushActionKind) =>
    embedHandle?.flushBeforeAction(action) ?? null,
  waitForPendingCommits: (draftId?: string) =>
    embedHandle?.waitForPendingCommits(draftId) ?? null,
  undo: () => embedHandle?.undo() ?? null,
  redo: () => embedHandle?.redo() ?? null,
  abortHostSignal: () => embedHandle?.abortHostSignal(),
  mountEmbed: (
    cfg?: Partial<EmbedHostConnectionConfig>,
    opts?: {
      autoLoad?: boolean
      autoOpen?: boolean
      sourceMode?: "core" | "synthetic"
    },
  ) => doMountEmbed(cfg, opts),
  unmount: () => doUnmount(),
}

if (isEmbedModeInitial) {
  void doMountEmbed(initialEmbedConfig, {
    autoLoad: false,
    autoOpen: embedAutoOpenParam,
    sourceMode: mprSourceParam,
  })
} else if (isMprModeInitial) {
  doMountMpr(initialMprConfig, mprSourceParam, true)
} else if (isCoreModeInitial) {
  doMountCore(initialCoreConfig, true)
} else {
  doMountM0(initialM0Mode)
}
