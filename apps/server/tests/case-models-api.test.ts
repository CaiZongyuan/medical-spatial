import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import { createServerRuntime, type ServerRuntime } from "../src/app.js"

describe("Built-in uv AI runtime & multi-organ model registry API", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  function issueAdminHeaders(runtime: ServerRuntime): Record<string, string> {
    const issued = runtime.authManager.issueCredential({
      principal: {
        actorId: "test-ai-operator",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: ["*"],
        allowedProjects: ["*"],
        permissions: Object.values(SERVICE_PERMISSIONS),
      },
    })
    return {
      Host: "127.0.0.1:43101",
      Authorization: `Bearer ${issued.token}`,
      "Content-Type": "application/json",
    }
  }

  it("auto-discovers built-in uv AI runtime by default and exposes multi-organ models without leaking local paths", async () => {
    const bundlesDir = mkdtempSync(join(tmpdir(), "ms-case-bundles-"))
    cleanups.push(() => rmSync(bundlesDir, { recursive: true, force: true }))

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseBundlesDir: bundlesDir,
    })
    cleanups.push(() => runtime.close())

    const headers = issueAdminHeaders(runtime)
    const resp = await runtime.app.request("/v1/cases/models", {
      method: "GET",
      headers,
    })
    expect(resp.status).toBe(200)
    const rawText = await resp.text()
    expect(containsLocalFilesystemPath(rawText)).toBe(false)

    const body = JSON.parse(rawText) as {
      ok: boolean
      data: {
        config: { backend: string; task: string; device: string }
        runtime: {
          torchInstalled: boolean
          totalsegmentatorInstalled: boolean
          cudaAvailable: boolean
          gpuName: string | null
          installAiHint: string
        }
        models: Array<{
          id: string
          category: string
          organLabel: string
          modality: string
          weightsReady: boolean
          runtimeReady: boolean
        }>
      }
    }
    expect(body.ok).toBe(true)
    const ids = body.data.models.map((m) => m.id)
    expect(ids).toEqual([
      "liver_vessels",
      "liver_fast",
      "liver_segments",
      "lung_nodules",
      "total_fast",
    ])
    expect(body.data.models.find((m) => m.id === "lung_nodules")?.category).toBe("thorax")
    expect(body.data.models.find((m) => m.id === "total_fast")?.category).toBe("abdomen")
    expect(typeof body.data.runtime.torchInstalled).toBe("boolean")
    expect(typeof body.data.runtime.totalsegmentatorInstalled).toBe("boolean")
    expect(typeof body.data.runtime.cudaAvailable).toBe("boolean")

    // Updating model config + custom display aliases (e.g. 模型 BaselineA) persists cleanly
    const cfgResp = await runtime.app.request("/v1/cases/models/config", {
      method: "POST",
      headers,
      body: JSON.stringify({
        backend: "totalsegmentator",
        task: "lung_nodules",
        device: "auto",
        defaultModelId: "total_fast",
        autoReconstruct3d: true,
        modelPresets: {
          total_fast: {
            displayName: "模型 BaselineA",
            enabled: true,
            note: "胸腹多器官基线分割模型",
          },
          lung_nodules: {
            enabled: false,
          },
        },
        backendLabels: {
          totalsegmentator: "协和本地 GPU 引擎",
          http: "院内 PACS 推理网关",
        },
      }),
    })
    expect(cfgResp.status).toBe(200)
    const cfgBody = (await cfgResp.json()) as {
      ok: boolean
      data: {
        config: {
          task: string
          defaultModelId: string
          autoReconstruct3d: boolean
          backendLabels: Record<string, string>
        }
        backends: Array<{ id: string; label: string; customLabel: string }>
        models: Array<{
          id: string
          label: string
          displayName: string
          customAlias: string
          enabled: boolean
          isDefault: boolean
        }>
      }
    }
    expect(cfgBody.ok).toBe(true)
    expect(cfgBody.data.config.task).toBe("lung_nodules")
    expect(cfgBody.data.config.defaultModelId).toBe("total_fast")
    const baselineA = cfgBody.data.models.find((m) => m.id === "total_fast")
    expect(baselineA?.displayName).toBe("模型 BaselineA")
    expect(baselineA?.label).toBe("模型 BaselineA")
    expect(baselineA?.isDefault).toBe(true)
    expect(cfgBody.data.models.find((m) => m.id === "lung_nodules")?.enabled).toBe(false)
    expect(cfgBody.data.backends.find((b) => b.id === "totalsegmentator")?.label).toBe(
      "协和本地 GPU 引擎",
    )
    expect(cfgBody.data.backends.find((b) => b.id === "http")?.label).toBe("院内 PACS 推理网关")
  })

  it("persists hospital branding (productName, subtitle, logo) and blocks unsafe SVG scripts", async () => {
    const brandingDir = mkdtempSync(join(tmpdir(), "ms-branding-test-"))
    cleanups.push(() => rmSync(brandingDir, { recursive: true, force: true }))

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
      brandingStateDir: brandingDir,
    })
    cleanups.push(() => runtime.close())

    // Public GET works even before auth on loopback web bootstrap
    const initialResp = await runtime.app.request("/v1/branding", {
      method: "GET",
      headers: { Host: "127.0.0.1:43101" },
    })
    expect(initialResp.status).toBe(200)
    const initialBody = (await initialResp.json()) as {
      ok: boolean
      data: { productName: string; subtitle: string; logoDataUrl: string }
    }
    expect(initialBody.data.productName).toBe("Medical Spatial")

    const headers = issueAdminHeaders(runtime)
    const safeSvg =
      "data:image/svg+xml;base64," +
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#0d9488"/></svg>').toString("base64")

    const putResp = await runtime.app.request("/v1/branding", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        productName: "协和肝胆智能影像平台",
        subtitle: "北京协和医院 · 肝胆外科",
        logoDataUrl: safeSvg,
      }),
    })
    expect(putResp.status).toBe(200)
    const putText = await putResp.text()
    expect(containsLocalFilesystemPath(putText)).toBe(false)
    const putBody = JSON.parse(putText) as {
      ok: boolean
      data: { productName: string; subtitle: string; logoDataUrl: string }
    }
    expect(putBody.data.productName).toBe("协和肝胆智能影像平台")
    expect(putBody.data.subtitle).toBe("北京协和医院 · 肝胆外科")
    expect(putBody.data.logoDataUrl).toBe(safeSvg)

    // Reject XSS script inside SVG
    const badSvg =
      "data:image/svg+xml;base64," +
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64")
    const xssResp = await runtime.app.request("/v1/branding", {
      method: "PUT",
      headers,
      body: JSON.stringify({ logoDataUrl: badSvg }),
    })
    expect(xssResp.status).toBe(400)
  })

  it("allows explicitly disabling built-in case runner with caseRoots: []", async () => {
    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [],
    })
    cleanups.push(() => runtime.close())

    const headers = issueAdminHeaders(runtime)
    const resp = await runtime.app.request("/v1/cases/models", {
      method: "GET",
      headers,
    })
    expect(resp.status).toBe(404)
  })
})
