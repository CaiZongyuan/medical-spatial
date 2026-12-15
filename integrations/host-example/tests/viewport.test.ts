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

describe("@medical-spatial/host-example native DOM viewport", () => {
  it("mounts into native DOM, displays validated health, updates slices, and cleanly releases on unmount", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify(MOCK_HEALTH_OK), {
        status: 200,
        headers: { "content-type": "application/json" },
      })

    const handle = mountDemoViewport(container, {
      serverUrl: "http://127.0.0.1:43101",
      fetchImpl: fakeFetch,
    })

    const result = await handle.refreshHealth()
    expect(result?.data.status).toBe("ok")
    expect(container.children.length).toBe(1)
    expect(
      container.querySelector('[data-testid="health-status-pill"]')?.textContent,
    ).toBe("ok")

    handle.setSliceIndex(14)
    expect(handle.getState().sliceIndex).toBe(14)

    // Unmount & verify complete DOM & state release
    handle.unmount()
    expect(handle.getState().disposed).toBe(true)
    expect(handle.getState().mounted).toBe(false)
    expect(container.children.length).toBe(0)

    // Post-dispose mutations and calls are safe no-ops
    handle.setSliceIndex(50)
    expect(handle.getState().sliceIndex).toBe(14)
    expect(await handle.refreshHealth()).toBeNull()

    container.remove()
  })

  it("aborts in-flight health requests when unmounted before completion", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    let aborted = false
    const pendingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true
          reject(new DOMException("Aborted", "AbortError"))
        })
      })

    const handle = mountDemoViewport(container, {
      serverUrl: "http://127.0.0.1:43101",
      fetchImpl: pendingFetch,
    })

    handle.unmount()
    expect(aborted).toBe(true)
    expect(handle.getState().disposed).toBe(true)
    expect(container.children.length).toBe(0)

    container.remove()
  })
})
