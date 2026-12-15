// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { mountEmbedHostView } from "../src/embed-host-view.js"

async function flushAsync(ms = 15): Promise<void> {
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, ms))
}

describe("MS-23 Minimal Vanilla Third-Party Embed Host", () => {
  it("renders blank host first, loads annotation tools strictly on demand, and runs slow preview -> submitting -> saved", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const host = mountEmbedHostView(container, {
      autoLoad: false,
      autoOpen: false,
    })

    // Initially tools are NOT loaded yet (on-demand boundary)
    const beforeLoad = host.getState()
    expect(beforeLoad.toolsLoaded).toBe(false)
    expect(beforeLoad.editor).toBeNull()
    const banner = container.querySelector(
      '[data-testid="embed-status-banner"]',
    ) as HTMLElement
    expect(banner.getAttribute("data-tools-loaded")).toBe("false")

    // Load tools on demand
    const loaded = await host.loadToolsOnDemand()
    expect(loaded.toolsLoaded).toBe(true)
    expect(loaded.toolsLoadMs).toBeGreaterThan(0)
    expect(banner.getAttribute("data-tools-loaded")).toBe("true")

    // Open synthetic study with slow 60ms commit delay
    await host.openSynthetic({ commitDelayMs: 60 })
    expect(host.getState().editor?.status).toBe("saved")

    // pointerdown -> pointermove (local preview only, dirty, 0 commits)
    expect(host.beginStroke([20, 20])).toBe(true)
    expect(host.moveStroke([24, 20])).toBe(true)
    const dirtyState = host.getState().editor!
    expect(dirtyState.status).toBe("dirty")
    expect(dirtyState.dirty).toBe(true)
    expect(dirtyState.previewPixelCount).toBeGreaterThan(0)
    expect(host.getAppliedCommitRequests().length).toBe(0)

    // pointerup -> submitting while preview stays visible
    const enq = host.endStroke()
    expect(enq?.accepted).toBe(true)
    await flushAsync(10)
    expect(host.getState().editor?.status).toBe("submitting")
    expect(banner.getAttribute("data-status")).toBe("submitting")

    // Wait for official receipt -> reconciled & saved
    await host.waitForPendingCommits()
    await flushAsync(20)
    const savedState = host.getState().editor!
    expect(savedState.status).toBe("saved")
    expect(savedState.dirty).toBe(false)
    expect(savedState.draftHead?.revision).toBe(2)
    expect(savedState.previewPixelCount).toBe(0)
    expect(banner.getAttribute("data-status")).toBe("saved")

    host.unmount()
    expect(container.children.length).toBe(0)
    container.remove()
  })

  it("handles disconnect -> preserves preview -> reconnect same-key retry, read-only rejection, and clean unmount", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const host = mountEmbedHostView(container, {
      autoLoad: false,
      autoOpen: false,
    })

    await host.openSynthetic({ commitDelayMs: 0, disconnectMode: true })
    host.performStroke([[28, 28], [30, 28]])
    await flushAsync(20)

    // Offline failure preserves preview
    const errState = host.getState().editor!
    expect(errState.status).toBe("error")
    expect(errState.detailedStatus).toBe("offline-paused")
    expect(errState.previewPixelCount).toBeGreaterThan(0)

    // Reconnect and retry with EXACT same idempotencyKey
    host.setDisconnectMode(false)
    expect(host.retryPending()).toBe(true)
    await host.waitForPendingCommits()
    await flushAsync(20)

    const reqs = host.getAppliedCommitRequests()
    expect(reqs.length).toBe(2)
    expect(reqs[1].idempotencyKey).toBe(reqs[0].idempotencyKey)
    expect(host.getState().editor?.status).toBe("saved")
    expect(host.getState().editor?.draftHead?.revision).toBe(2)

    // Save/export/submitReview flush succeeds cleanly
    const flushed = await host.flushBeforeAction("submitReview")
    expect(flushed.lastFlushAction?.action).toBe("submitReview")
    expect(flushed.lastFlushAction?.ok).toBe(true)

    // Switch to read-only synthetic study and verify 403 PERMISSION_DENIED
    await host.openSynthetic({
      readOnly: true,
      reuseEditor: false,
      studySessionId: "study-ro",
    })
    host.performStroke([[18, 18]])
    await flushAsync(20)
    expect(host.getState().editor?.readOnly).toBe(true)
    expect(host.getState().editor?.status).toBe("error")
    expect(host.getState().editor?.lastError?.code).toBe("PERMISSION_DENIED")

    // AbortSignal / unmount cleans up all DOM children and listeners
    host.abortHostSignal()
    expect(host.getState().editor?.disposed).toBe(true)
    expect(host.getState().editor?.activeListenerCount).toBe(0)
    host.unmount()
    expect(container.children.length).toBe(0)
    container.remove()
  })
})
