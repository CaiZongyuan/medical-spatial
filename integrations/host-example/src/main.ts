import "./styles.css"
import {
  mountDemoViewport,
  type DemoViewportHandle,
  type DemoViewportState,
} from "./viewport.js"

const mountTarget = document.getElementById("viewport-mount-target")
const mountBtn = document.getElementById("host-mount-btn") as HTMLButtonElement | null
const unmountBtn = document.getElementById("host-unmount-btn") as HTMLButtonElement | null
const stateLabel = document.getElementById("host-state-label")
const childCountEl = document.getElementById("host-child-count")

const params = new URLSearchParams(window.location.search)
const serverUrl =
  params.get("serverUrl") ??
  (import.meta.env.VITE_CORE_API_URL as string | undefined) ??
  ""

let handle: DemoViewportHandle | null = null

function updateHostMeta(viewportState?: DemoViewportState): void {
  if (!mountTarget || !stateLabel || !childCountEl) return
  childCountEl.textContent = String(mountTarget.children.length)
  if (!handle || viewportState?.disposed) {
    stateLabel.textContent = "unmounted (released)"
  } else {
    stateLabel.textContent = `mounted (health=${viewportState?.healthStatus ?? "loading"}, slice=${viewportState?.sliceIndex ?? 0})`
  }
  if (mountBtn) mountBtn.disabled = Boolean(handle)
  if (unmountBtn) unmountBtn.disabled = !handle
}

function doMount(): void {
  if (!mountTarget || handle) return
  handle = mountDemoViewport(mountTarget, {
    serverUrl,
    onStateChange: (next) => updateHostMeta(next),
  })
  updateHostMeta(handle.getState())
}

function doUnmount(): void {
  if (!handle) return
  const current = handle
  handle = null
  current.unmount()
  updateHostMeta(current.getState())
}

mountBtn?.addEventListener("click", doMount)
unmountBtn?.addEventListener("click", doUnmount)

// Mount automatically on initial load so visitors immediately see live health & viewport.
doMount()
