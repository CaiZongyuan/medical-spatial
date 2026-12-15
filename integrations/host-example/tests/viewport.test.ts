// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { mountDemoViewport } from "../src/viewport.js"

const MOCK_HEALTH_OK = {
  ok: true as const,
  operationId: "system.health" as const,
  data: {
    schemaVersion: 1 as const,
    status: "ok" as const,
    service: {
      name: "medical-spatial-core" as const,
      version: "0.1.0",
      runtime: "node" as const,
      nodeVersion: "v24.18.0",
    },
    sqlite: {
      driver: "node:sqlite" as const,
      status: "ok" as const,
      sqliteVersion: "3.53.1",
      journalMode: "wal",
      foreignKeysEnabled: true,
    },
    worker: {
      status: "ok" as const,
      protocolVersion: 1,
      expectedProtocolVersion: 1,
      engineVersion: "0.1.0",
      pythonVersion: "3.12.13",
      libraries: { numpy: "2.5.5", SimpleITK: "2.5.8", vtk: "9.7.2" },
    },
    checkedAt: "2026-12-15T11:00:00.000Z",
  },
}

function makeMockFetch(): typeof fetch {
  return async (input) => {
    const url = typeof input === "string" ? input : input.toString()
    if (url.endsWith("/v1/health") || url.endsWith("/v1/worker/recover")) {
      return new Response(JSON.stringify(MOCK_HEALTH_OK), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(
      JSON.stringify({
        ok: true,
        available: false,
        reasonCode: "QUANTITATIVE_BLOCKED_MISSING_INPUT",
        missingInputs: ["ctVolume", "segmentMasks"],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
}

describe("@medical-spatial/host-example native DOM M0 viewport", () => {
  it("mounts 3-plane MPR + 3D surface in native DOM, preserves HU & Tumor_1 count across W/L & Liver hide, and cleanly releases on unmount", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const handle = mountDemoViewport(container, {
      serverUrl: "http://127.0.0.1:43101",
      dataMode: "synthetic",
      fetchImpl: makeMockFetch(),
    })

    await handle.loadMode("synthetic")
    const result = await handle.refreshHealth()
    expect(result?.data.status).toBe("ok")
    expect(container.children.length).toBe(1)
    expect(
      container.querySelector('[data-testid="health-status-pill"]')?.textContent,
    ).toBe("ok")
    expect(
      container.querySelector('[data-testid="quantitative-status"]')?.getAttribute(
        "data-ready",
      ),
    ).toBe("true")

    const beforeToggle = handle.getState().viewerState
    expect(beforeToggle?.crosshair?.hu).toBe(77)
    const tumorBefore = beforeToggle?.segments.find(
      (s) => s.segmentNumber === 5,
    )?.voxelCount
    expect(tumorBefore).toBeGreaterThan(0)

    // Switch W/L and hide overlapping Liver (#1) -> Tumor_1 voxel count & HU must be identical
    handle.setWindowPreset("bone")
    handle.setSegmentVisibility(1, false)
    const afterToggle = handle.getState().viewerState
    expect(afterToggle?.crosshair?.hu).toBe(77)
    expect(
      afterToggle?.segments.find((s) => s.segmentNumber === 5)?.voxelCount,
    ).toBe(tumorBefore)

    handle.setSliceIndex(14)
    expect(handle.getState().sliceIndex).toBe(14)

    // Unmount & verify complete DOM & telemetry release
    handle.unmount()
    expect(handle.getState().disposed).toBe(true)
    expect(handle.getState().mounted).toBe(false)
    expect(container.children.length).toBe(0)
    const telAfter = handle.getTelemetry()
    expect(telAfter.cornerstoneCachedVolumeCount).toBe(0)
    expect(telAfter.surfaceGpuBytes).toBe(0)
    expect(telAfter.maskBufferBytes).toBe(0)

    // Post-dispose mutations and calls are safe no-ops
    handle.setSliceIndex(25)
    expect(handle.getState().sliceIndex).toBe(14)
    expect(await handle.refreshHealth()).toBeNull()

    container.remove()
  })

  it("blocks quantitative readout explicitly in missing-input mode", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const handle = mountDemoViewport(container, {
      serverUrl: "http://127.0.0.1:43101",
      dataMode: "missing",
      fetchImpl: makeMockFetch(),
    })

    await handle.loadMode("missing")
    const banner = container.querySelector('[data-testid="quantitative-status"]')
    expect(banner?.getAttribute("data-ready")).toBe("false")
    expect(banner?.getAttribute("data-reason-code")).toBe(
      "QUANTITATIVE_BLOCKED_MISSING_INPUT",
    )
    expect(
      container.querySelector('[data-testid="readout-hu"]')?.textContent,
    ).toBe("BLOCKED")

    handle.unmount()
    container.remove()
  })

  it("aborts in-flight requests when unmounted before completion", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    let abortedCount = 0
    const pendingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedCount += 1
          reject(new DOMException("Aborted", "AbortError"))
        })
      })

    const handle = mountDemoViewport(container, {
      serverUrl: "http://127.0.0.1:43101",
      dataMode: "m0",
      fetchImpl: pendingFetch,
    })

    handle.unmount()
    expect(abortedCount).toBeGreaterThanOrEqual(1)
    expect(handle.getState().disposed).toBe(true)
    expect(container.children.length).toBe(0)

    container.remove()
  })
})
