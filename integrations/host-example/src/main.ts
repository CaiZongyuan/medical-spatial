import "./styles.css"
import {
  mountDemoViewport,
  type DemoViewportHandle,
  type DemoViewportState,
  type HostDataMode,
} from "./viewport.js"

const mountTarget = document.getElementById("viewport-mount-target")
const mountBtn = document.getElementById("host-mount-btn") as HTMLButtonElement | null
const unmountBtn = document.getElementById("host-unmount-btn") as HTMLButtonElement | null
const reopenBtn = document.getElementById("host-reopen-btn") as HTMLButtonElement | null
const stateLabel = document.getElementById("host-state-label")
const childCountEl = document.getElementById("host-child-count")

const params = new URLSearchParams(window.location.search)
const serverUrl =
  params.get("serverUrl") ??
  (import.meta.env.VITE_CORE_API_URL as string | undefined) ??
  ""
const rawMode = params.get("mode")
const initialMode: HostDataMode =
  rawMode === "m0" || rawMode === "synthetic" || rawMode === "missing"
    ? rawMode
    : "auto"

let handle: DemoViewportHandle | null = null
let lastReleasedTelemetry: ReturnType<DemoViewportHandle["getTelemetry"]> | null =
  null

function updateHostMeta(viewportState?: DemoViewportState): void {
  if (!mountTarget || !stateLabel || !childCountEl) return
  childCountEl.textContent = String(mountTarget.children.length)
  if (!handle || viewportState?.disposed) {
    stateLabel.textContent = "unmounted (released)"
  } else {
    stateLabel.textContent = `mounted (source=${viewportState?.activeSource ?? "loading"}, health=${viewportState?.healthStatus ?? "loading"}, slice=${viewportState?.sliceIndex ?? 0})`
  }
  if (mountBtn) mountBtn.disabled = Boolean(handle)
  if (unmountBtn) unmountBtn.disabled = !handle
  if (reopenBtn) reopenBtn.disabled = false
}

function doMount(mode: HostDataMode = initialMode): void {
  if (!mountTarget || handle) return
  lastReleasedTelemetry = null
  handle = mountDemoViewport(mountTarget, {
    serverUrl,
    dataMode: mode,
    onStateChange: (next) => updateHostMeta(next),
  })
  updateHostMeta(handle.getState())
}

function doUnmount(): void {
  if (!handle) return
  const current = handle
  handle = null
  current.unmount()
  lastReleasedTelemetry = current.getTelemetry()
  updateHostMeta(current.getState())
}

function doReopen(): void {
  if (handle) {
    doUnmount()
  }
  doMount(initialMode)
}

mountBtn?.addEventListener("click", () => doMount(initialMode))
unmountBtn?.addEventListener("click", doUnmount)
reopenBtn?.addEventListener("click", doReopen)

// Expose clean diagnostic handle on window for automated Playwright E2E verification
;(window as unknown as Record<string, unknown>).__msHostDebug = {
  getState: () => handle?.getState() ?? null,
  getTelemetry: () => handle?.getTelemetry() ?? lastReleasedTelemetry,
  probeCornerstoneLandmarks: () => handle?.probeCornerstoneLandmarks() ?? null,
  loadMode: (mode: HostDataMode) => handle?.loadMode(mode),
  setCrosshairVoxel: (xyz: [number, number, number]) =>
    handle?.setCrosshairVoxel(xyz),
  setWindowPreset: (presetId: string) => handle?.setWindowPreset(presetId),
  setSegmentVisibility: (segNum: number, visible: boolean) =>
    handle?.setSegmentVisibility(segNum, visible),
  setSurfaceCameraOrbit: (az: number, el: number, zoom?: number) =>
    handle?.setSurfaceCameraOrbit(az, el, zoom),
  mount: (mode?: HostDataMode) => doMount(mode ?? initialMode),
  unmount: () => doUnmount(),
  reopen: () => doReopen(),
}

// Mount automatically on initial load so visitors immediately see live MPR + 3D surface.
doMount(initialMode)
