// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { App } from "../src/App.js"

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
      libraries: { numpy: "2.5.5" },
    },
    checkedAt: "2026-12-15T11:00:00.000Z",
  },
}

describe("@medical-spatial/studio shadcn UI SDK components", () => {
  let container: HTMLDivElement | null = null

  afterEach(() => {
    container?.remove()
    container = null
  })

  it("renders UI SDK Button, Badge, and Tabs and handles interactive clicks", async () => {
    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify(MOCK_HEALTH_OK), {
        status: 200,
        headers: { "content-type": "application/json" },
      })

    await act(async () => {
      root.render(<App apiBaseUrl="http://127.0.0.1:43101" fetchImpl={fakeFetch} />)
    })

    const badge = container.querySelector('[data-testid="studio-health-badge"]')
    const probeBtn = container.querySelector(
      '[data-testid="studio-probe-btn"]',
    ) as HTMLButtonElement | null
    const coordTab = container.querySelector(
      '[data-testid="tab-coordinates"]',
    ) as HTMLButtonElement | null

    expect(badge?.textContent?.trim()).toBe("idle")
    expect(probeBtn).not.toBeNull()
    expect(coordTab).not.toBeNull()

    // Click shadcn UI SDK Button to probe Core health
    await act(async () => {
      probeBtn?.click()
    })

    expect(badge?.textContent?.trim()).toBe("ok")
    expect(
      container.querySelector('[data-testid="studio-probe-count"]')?.textContent,
    ).toBe("1")

    // Switch shadcn UI SDK Tabs to Coordinate Rules
    await act(async () => {
      coordTab?.click()
    })

    expect(container.textContent).toContain("Zero-based voxel center indexing")

    await act(async () => {
      root.unmount()
    })
  })
})
