import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createServerRuntime, type ServerRuntime } from "../src/app.js"

describe("Built-in uv AI runtime & multi-organ model registry API", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  function issueAdminHeaders(
    runtime: ServerRuntime,
    allowedWorkspaces: string[] = ["*"],
  ): Record<string, string> {
    const issued = runtime.authManager.issueCredential({
      principal: {
        actorId: "test-ai-operator",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces,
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

  it("never leaks local filesystem paths in GET /v1/cases/models, POST /v1/cases/models/config, or job messages while validating inputs and preserving internal weights resolution", async () => {
    const bundlesDir = mkdtempSync(join(tmpdir(), "ms-case-bundles-leak-"))
    const weightsDir = mkdtempSync(join(tmpdir(), "ms-case-weights-leak-"))
    const caseRoot = mkdtempSync(join(tmpdir(), "ms-case-models-msg-"))
    cleanups.push(() => rmSync(bundlesDir, { recursive: true, force: true }))
    cleanups.push(() => rmSync(weightsDir, { recursive: true, force: true }))
    cleanups.push(() => rmSync(caseRoot, { recursive: true, force: true }))

    mkdirSync(join(caseRoot, "scripts"), { recursive: true })
    writeFileSync(
      join(caseRoot, "registry.json"),
      JSON.stringify({
        cases: [
          {
            id: "msg-case",
            title: "Msg Case",
            organ: "Liver",
            modality: "CT",
            source: "synthetic",
            summary: "Test stub",
            scripts: [],
          },
        ],
      }),
      "utf8",
    )
    writeFileSync(
      join(caseRoot, "scripts", "download_model_weights.py"),
      "import sys\nsys.exit(0)\n",
      "utf8",
    )

    // Place a sentinel weights file inside weightsDir to prove internal resolution still uses it
    const dsDir = join(weightsDir, "Dataset008_HepaticVessel", "fold_0")
    mkdirSync(dsDir, { recursive: true })
    writeFileSync(join(dsDir, "checkpoint_final.pth"), "stub", "utf8")

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [caseRoot],
      caseBundlesDir: bundlesDir,
    })
    cleanups.push(() => runtime.close())

    const headers = issueAdminHeaders(runtime)
    const winAtlasDir = "C:\\Users\\clinician\\datasets\\liver-atlas"
    const postResp = await runtime.app.request("/v1/cases/models/config", {
      method: "POST",
      headers,
      body: JSON.stringify({
        atlasDir: winAtlasDir,
        weightsDir,
      }),
    })
    expect(postResp.status).toBe(200)
    const postRaw = await postResp.text()
    expect(containsLocalFilesystemPath(postRaw)).toBe(false)
    expect(postRaw).not.toContain("clinician")
    expect(postRaw).not.toContain("liver-atlas")
    expect(postRaw).not.toContain(weightsDir)

    const postBody = JSON.parse(postRaw) as {
      ok: boolean
      data: {
        config: Record<string, unknown>
        models: Array<{ id: string; weightsReady: boolean }>
      }
    }
    expect(postBody.ok).toBe(true)
    expect(postBody.data.config.atlasDir).toBeUndefined()
    expect(postBody.data.config.weightsDir).toBeUndefined()
    expect(postBody.data.config.atlasDirConfigured).toBe(true)
    expect(postBody.data.config.weightsDirConfigured).toBe(true)
    expect(
      postBody.data.models.find((m) => m.id === "liver_vessels")?.weightsReady,
    ).toBe(true)

    // Reject invalid backend/device/defaultModelId and local-path modelEndpoint / preset strings
    const invalidPayloads: Array<Record<string, unknown>> = [
      { backend: "C:\\Users\\evil\\backend" },
      { device: "tpu" },
      { defaultModelId: "nonexistent_model" },
      { modelEndpoint: "C:\\Users\\clinician\\secret-endpoint" },
      { modelEndpoint: "D:/datasets/endpoint" },
      { modelEndpoint: "file:///D:/weights/model.pth" },
      { modelEndpoint: "http://127.0.0.1:8080/infer?dir=D:\\weights" },
      { modelEndpoint: "http://127.0.0.1:8080/infer?dir=/Volumes/Secret/weights" },
      { modelPresets: { liver_vessels: { note: "Local override at /Users/clinician/notes.txt" } } },
      { modelPresets: { liver_vessels: { displayName: "Model at /mnt/c/Users/secret" } } },
      { backendLabels: { totalsegmentator: "Engine D:/local/weights" } },
    ]
    for (const payload of invalidPayloads) {
      const badResp = await runtime.app.request("/v1/cases/models/config", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      })
      expect(badResp.status, `Expected 400 for ${JSON.stringify(payload)}`).toBe(400)
      const badRaw = await badResp.text()
      expect(containsLocalFilesystemPath(badRaw)).toBe(false)
    }

    // Subsequent GET /v1/cases/models must also remain leak-free and keep weightsReady: true
    const getResp = await runtime.app.request("/v1/cases/models", {
      method: "GET",
      headers,
    })
    expect(getResp.status).toBe(200)
    const getRaw = await getResp.text()
    expect(containsLocalFilesystemPath(getRaw)).toBe(false)
    expect(getRaw).not.toContain("clinician")
    expect(getRaw).not.toContain(weightsDir)
    const getBody = JSON.parse(getRaw) as {
      ok: boolean
      data: {
        config: Record<string, unknown>
        models: Array<{ id: string; weightsReady: boolean }>
      }
    }
    expect(getBody.data.config.atlasDir).toBeUndefined()
    expect(getBody.data.config.weightsDir).toBeUndefined()
    expect(getBody.data.config.atlasDirConfigured).toBe(true)
    expect(getBody.data.config.weightsDirConfigured).toBe(true)
    expect(
      getBody.data.models.find((m) => m.id === "liver_vessels")?.weightsReady,
    ).toBe(true)

    // Pre-existing dirty workbench-config.json on disk with local paths (forward-slash, file://, /Volumes, /mnt)
    // must be redacted across GET /v1/cases/models AND job messages (HTTP 202 + GET /v1/cases/jobs)
    writeFileSync(
      join(bundlesDir, "workbench-config.json"),
      JSON.stringify({
        backend: "totalsegmentator",
        task: "liver_and_lesions",
        device: "auto",
        defaultModelId: "liver_vessels",
        autoReconstruct3d: true,
        modelEndpoint: "file:///D:/secret/endpoint",
        atlasDir: "/Volumes/ClinicalDrive/liver-atlas",
        weightsDir: "/mnt/c/Users/researcher/weights",
        backendLabels: {
          totalsegmentator: "GPU Engine D:/secret/gpu",
        },
        modelPresets: {
          liver_vessels: {
            displayName: "Liver Model /mnt/secret/weights",
            note: "Path at ?dir=D:\\secret\\notes",
          },
        },
      }),
      "utf8",
    )

    const dirtyGetResp = await runtime.app.request("/v1/cases/models", {
      method: "GET",
      headers,
    })
    expect(dirtyGetResp.status).toBe(200)
    const dirtyGetRaw = await dirtyGetResp.text()
    expect(containsLocalFilesystemPath(dirtyGetRaw)).toBe(false)
    expect(dirtyGetRaw).not.toContain("/Volumes/ClinicalDrive")
    expect(dirtyGetRaw).not.toContain("/mnt/secret")
    expect(dirtyGetRaw).not.toContain("D:/secret")

    // Download job message MUST NOT leak the dirty displayName from disk
    const dlResp = await runtime.app.request("/v1/cases/models/download", {
      method: "POST",
      headers,
      body: JSON.stringify({ modelId: "liver_vessels" }),
    })
    expect(dlResp.status).toBe(202)
    const dlRaw = await dlResp.text()
    expect(containsLocalFilesystemPath(dlRaw)).toBe(false)
    expect(dlRaw).not.toContain("/mnt/secret")
    const dlBody = JSON.parse(dlRaw) as { data: { jobId: string } }
    await runtime.app.request(`/v1/cases/jobs/${dlBody.data.jobId}/cancel`, {
      method: "POST",
      headers,
    })

    const jobsResp = await runtime.app.request("/v1/cases/jobs", {
      method: "GET",
      headers,
    })
    expect(jobsResp.status).toBe(200)
    const jobsRaw = await jobsResp.text()
    expect(containsLocalFilesystemPath(jobsRaw)).toBe(false)
    expect(jobsRaw).not.toContain("/mnt/secret")
  })

  it("enforces project authorization, permission completeness, scoped-principal denial, wildcard rejection, TTL, revocation, and narrowed child token on POST /v1/cases/models/segment", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "ms-seg-auth-ws-"))
    const bundlesDir = mkdtempSync(join(tmpdir(), "ms-seg-auth-bundles-"))
    const caseRoot = mkdtempSync(join(tmpdir(), "ms-seg-auth-cases-"))
    cleanups.push(() => rmSync(wsDir, { recursive: true, force: true }))
    cleanups.push(() => rmSync(bundlesDir, { recursive: true, force: true }))
    cleanups.push(() => rmSync(caseRoot, { recursive: true, force: true }))

    mkdirSync(join(caseRoot, "scripts"), { recursive: true })
    writeFileSync(
      join(caseRoot, "registry.json"),
      JSON.stringify({
        cases: [
          {
            id: "stub-case",
            title: "Stub Case",
            organ: "Liver",
            modality: "CT",
            source: "synthetic",
            summary: "Test stub",
            scripts: [],
          },
        ],
      }),
      "utf8",
    )
    writeFileSync(
      join(caseRoot, "scripts", "run_study_segment.py"),
      "import sys\nsys.exit(0)\n",
      "utf8",
    )

    const runtime = createServerRuntime({
      persistentWorker: false,
      caseRoots: [caseRoot],
      caseBundlesDir: bundlesDir,
    })
    cleanups.push(() => runtime.close())

    const mounted = await runtime.workspaceRegistry.mountWorkspace({
      workspaceDir: wsDir,
      workspaceId: "ws-seg-auth",
    })

    const adminHeaders = issueAdminHeaders(runtime, [mounted.workspaceId])
    const volumeAssetIds: Record<string, string> = {}
    for (const [projId, volId] of [
      ["proj-a", "vol-a"],
      ["proj-b", "vol-b"],
    ] as const) {
      const pResp = await runtime.app.request(
        `/v1/workspaces/${mounted.workspaceId}/projects`,
        {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ projectId: projId, name: `Project ${projId}` }),
        },
      )
      expect(pResp.status).toBe(201)

      const vResp = await runtime.app.request(
        `/v1/workspaces/${mounted.workspaceId}/projects/${projId}/volumes`,
        {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            artifactId: volId,
            name: `Volume ${volId}`,
            idempotencyKey: `put-${volId}`,
            grid: {
              schemaVersion: SCHEMA_VERSION,
              dimensionsXYZ: [2, 2, 2],
              dtype: "int16",
              storageOrder: "x-fastest",
              voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
              spatial: {
                kind: "patient",
                frameId: `frame-${projId}`,
                coordinateSystem: "LPS",
                unit: "mm",
              },
            },
            dataBase64: Buffer.alloc(2 * 2 * 2 * 2).toString("base64"),
          }),
        },
      )
      expect(vResp.status).toBe(201)
      const vBody = (await vResp.json()) as {
        data: { asset?: { assetId: string } }
      }
      if (vBody.data.asset?.assetId) {
        volumeAssetIds[projId] = vBody.data.asset.assetId
      }
    }

    // Also enqueue one Core job on proj-a so we can prove the narrowed child token can poll GET /v1/jobs/:jobId
    const coreJobResp = await runtime.app.request("/v1/operations/probe.asyncCompute", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: mounted.workspaceId,
        projectId: "proj-a",
        idempotencyKey: "k-probe-job-a",
        input: { seed: "seg-auth-job", byteCount: 32, delayMs: 0 },
      }),
    })
    expect(coreJobResp.status).toBe(202)
    const coreJobBody = (await coreJobResp.json()) as { jobId: string }

    const scopedCred = runtime.authManager.issueCredential({
      principal: {
        actorId: "operator-proj-a",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [mounted.workspaceId],
        allowedProjects: ["proj-a"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    })
    const scopedHeaders = {
      Host: "127.0.0.1:43101",
      Authorization: `Bearer ${scopedCred.token}`,
      "Content-Type": "application/json",
    }

    // Issue callers missing ARTIFACT_READ, missing ASSET_READ, carrying commentGrantId (with FULL_PERMS), and carrying allowedSegments
    const missingArtifactRead = runtime.authManager.issueCredential({
      principal: {
        actorId: "write-only-no-art-read",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [mounted.workspaceId],
        allowedProjects: ["proj-a"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      },
    })
    const missingAssetRead = runtime.authManager.issueCredential({
      principal: {
        actorId: "write-only-no-asset-read",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [mounted.workspaceId],
        allowedProjects: ["proj-a"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        ],
      },
    })
    const grantScopedCaller = runtime.authManager.issueCredential({
      principal: {
        actorId: "agent-ask-fullperms",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: [mounted.workspaceId],
        allowedProjects: ["proj-a"],
        permissions: Object.values(SERVICE_PERMISSIONS),
        commentGrantId: "cgrant-ask-1",
      },
    })
    const segmentScopedCaller = runtime.authManager.issueCredential({
      principal: {
        actorId: "agent-seg-scoped",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: [mounted.workspaceId],
        allowedProjects: ["proj-a"],
        permissions: Object.values(SERVICE_PERMISSIONS),
        allowedSegments: ["seg-tumor"],
      },
    })

    const mintedChildren: Array<{ token: string; principal: AuthPrincipal }> = []
    const origIssue = runtime.authManager.issueCredential.bind(runtime.authManager)
    const issueSpy = vi
      .spyOn(runtime.authManager, "issueCredential")
      .mockImplementation((input) => {
        const res = origIssue(input)
        mintedChildren.push(res)
        return res
      })
    cleanups.push(() => issueSpy.mockRestore())

    // 1. Cross-project request MUST fail closed with 403 PERMISSION_DENIED before minting any child token or job
    const crossResp = await runtime.app.request("/v1/cases/models/segment", {
      method: "POST",
      headers: scopedHeaders,
      body: JSON.stringify({
        workspaceId: mounted.workspaceId,
        projectId: "proj-b",
        volumeId: "vol-b",
        modelId: "liver_vessels",
        backend: "heuristic-smoke",
      }),
    })
    expect(crossResp.status).toBe(403)
    expect(((await crossResp.json()) as { error: { code: string } }).error.code).toBe("PERMISSION_DENIED")

    // 2. Callers missing ARTIFACT_READ / ASSET_READ or carrying commentGrantId / allowedSegments MUST get 403
    for (const [label, token] of [
      ["missing ARTIFACT_READ", missingArtifactRead.token],
      ["missing ASSET_READ", missingAssetRead.token],
      ["commentGrantId", grantScopedCaller.token],
      ["allowedSegments", segmentScopedCaller.token],
    ] as const) {
      const r = await runtime.app.request("/v1/cases/models/segment", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:43101",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: mounted.workspaceId,
          projectId: "proj-a",
          volumeId: "vol-a",
          modelId: "liver_vessels",
          backend: "heuristic-smoke",
        }),
      })
      expect(r.status, `Expected 403 for ${label}`).toBe(403)
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("PERMISSION_DENIED")
    }

    // 3. Wildcard / selector projectId MUST be rejected with 400; non-existent project MUST return 404
    for (const badProjectId of ["*", `${mounted.workspaceId}:*`, "__workspace__"]) {
      const r = await runtime.app.request("/v1/cases/models/segment", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          workspaceId: mounted.workspaceId,
          projectId: badProjectId,
          volumeId: "vol-a",
          modelId: "liver_vessels",
          backend: "heuristic-smoke",
        }),
      })
      expect(r.status, `Expected 400 for projectId=${badProjectId}`).toBe(400)
    }

    const missingProjResp = await runtime.app.request("/v1/cases/models/segment", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        workspaceId: mounted.workspaceId,
        projectId: "proj-does-not-exist",
        volumeId: "vol-a",
        modelId: "liver_vessels",
        backend: "heuristic-smoke",
      }),
    })
    expect(missingProjResp.status).toBe(404)
    expect(mintedChildren).toHaveLength(0)

    const jobsAfterDenied = await runtime.app.request("/v1/cases/jobs", {
      method: "GET",
      headers: adminHeaders,
    })
    const jobsBody = (await jobsAfterDenied.json()) as {
      ok: boolean
      data: { jobs: unknown[] }
    }
    expect(jobsBody.data.jobs).toHaveLength(0)

    // 4. Synchronous failure (unknown modelId) MUST revoke the minted child token immediately
    const badModelResp = await runtime.app.request("/v1/cases/models/segment", {
      method: "POST",
      headers: scopedHeaders,
      body: JSON.stringify({
        workspaceId: mounted.workspaceId,
        projectId: "proj-a",
        volumeId: "vol-a",
        modelId: "nonexistent-model-id",
        backend: "heuristic-smoke",
      }),
    })
    expect(badModelResp.status).toBe(400)
    expect(mintedChildren).toHaveLength(1)
    const revokedToken = mintedChildren.pop()!.token
    const afterSyncFailRead = await runtime.app.request(
      `/v1/artifacts/vol-a/revisions/1?workspaceId=${mounted.workspaceId}&projectId=proj-a`,
      {
        method: "GET",
        headers: {
          Host: "127.0.0.1:43101",
          Authorization: `Bearer ${revokedToken}`,
        },
      },
    )
    expect(afterSyncFailRead.status).toBe(401)

    // 5. Authorized project launches segmentation with strictly narrowed, bounded-TTL, single-project child token
    const origRevoke = runtime.authManager.revokeToken.bind(runtime.authManager)
    const revokedTokens: string[] = []
    const revokeSpy = vi
      .spyOn(runtime.authManager, "revokeToken")
      .mockImplementation((tok) => {
        revokedTokens.push(tok)
        return true
      })
    cleanups.push(() => {
      revokeSpy.mockRestore()
      for (const child of mintedChildren) {
        origRevoke(child.token)
      }
    })

    const beforeLaunchMs = Date.now()
    const okResp = await runtime.app.request("/v1/cases/models/segment", {
      method: "POST",
      headers: scopedHeaders,
      body: JSON.stringify({
        workspaceId: mounted.workspaceId,
        projectId: "proj-a",
        volumeId: "vol-a",
        modelId: "liver_vessels",
        backend: "heuristic-smoke",
      }),
    })
    expect(okResp.status).toBe(202)
    const okBody = (await okResp.json()) as {
      ok: boolean
      data: { jobId: string }
    }
    await runtime.app.request(`/v1/cases/jobs/${okBody.data.jobId}/cancel`, {
      method: "POST",
      headers: adminHeaders,
    })

    expect(mintedChildren).toHaveLength(1)
    const child = mintedChildren[0]!
    expect(revokedTokens).toContain(child.token)
    expect(child.principal.actorType).toBe("service")
    expect(child.principal.allowedWorkspaces).toEqual([mounted.workspaceId])
    expect(child.principal.allowedProjects).toEqual(["proj-a"])
    expect(child.principal.expiresAt).toBeDefined()
    const ttlMs = Date.parse(child.principal.expiresAt!) - beforeLaunchMs
    expect(ttlMs).toBeGreaterThan(0)
    expect(ttlMs).toBeLessThanOrEqual(30 * 60 * 1000 + 5000)
    expect(child.principal.permissions).not.toContain(SERVICE_PERMISSIONS.REVIEW_APPROVE)
    expect(child.principal.permissions).not.toContain(SERVICE_PERMISSIONS.REVIEW_REJECT)
    expect(child.principal.permissions).not.toContain(SERVICE_PERMISSIONS.WORKSPACE_ADMIN)
    expect(child.principal.permissions).not.toContain(SERVICE_PERMISSIONS.ARTIFACT_EXPORT)
    expect(child.principal.permissions).not.toContain(SERVICE_PERMISSIONS.PROJECT_WRITE)

    const childHeaders = {
      Host: "127.0.0.1:43101",
      Authorization: `Bearer ${child.token}`,
      "Content-Type": "application/json",
    }

    // Child token MUST be denied privileged operations AND recursive /v1/cases/models/segment
    const deniedCalls: Array<{ path: string; body: Record<string, unknown> }> = [
      {
        path: "/v1/operations/review.approve",
        body: {
          workspaceId: mounted.workspaceId,
          projectId: "proj-a",
          idempotencyKey: "k-child-approve",
          input: { reviewId: "rev-1", comment: "escalate" },
        },
      },
      {
        path: "/v1/operations/review.reject",
        body: {
          workspaceId: mounted.workspaceId,
          projectId: "proj-a",
          idempotencyKey: "k-child-reject",
          input: { reviewId: "rev-1", reason: "escalate" },
        },
      },
      {
        path: "/v1/operations/exec.decideAuthorization",
        body: {
          workspaceId: mounted.workspaceId,
          projectId: "proj-a",
          idempotencyKey: "k-child-exec-decide",
          input: { authorizationId: "auth-1", decision: "approved" },
        },
      },
      {
        path: "/v1/operations/export.nifti",
        body: {
          workspaceId: mounted.workspaceId,
          projectId: "proj-a",
          idempotencyKey: "k-child-export",
          input: { segmentation: { id: "seg-1", revision: 1 } },
        },
      },
      {
        path: "/v1/operations/workspace.backup",
        body: {
          workspaceId: mounted.workspaceId,
          idempotencyKey: "k-child-backup",
          input: { includeProvenance: true },
        },
      },
      {
        path: `/v1/workspaces/${mounted.workspaceId}/projects`,
        body: { projectId: "proj-c", name: "Unauthorized Project" },
      },
      {
        path: "/v1/cases/models/segment",
        body: {
          workspaceId: mounted.workspaceId,
          projectId: "proj-a",
          volumeId: "vol-a",
          modelId: "liver_vessels",
        },
      },
    ]

    for (const call of deniedCalls) {
      const r = await runtime.app.request(call.path, {
        method: "POST",
        headers: childHeaders,
        body: JSON.stringify(call.body),
      })
      expect(r.status, `Expected 403 for ${call.path}`).toBe(403)
      const b = (await r.json()) as { error: { code: string } }
      expect(b.error.code).toBe("PERMISSION_DENIED")
    }

    // Child token MUST NOT read or write sibling project proj-b
    const siblingRead = await runtime.app.request(
      `/v1/artifacts/vol-b/revisions/1?workspaceId=${mounted.workspaceId}&projectId=proj-b`,
      { method: "GET", headers: childHeaders },
    )
    expect(siblingRead.status).toBe(403)

    const siblingUpload = await runtime.app.request("/v1/uploads", {
      method: "POST",
      headers: childHeaders,
      body: JSON.stringify({
        workspaceId: mounted.workspaceId,
        projectId: "proj-b",
      }),
    })
    expect(siblingUpload.status).toBe(403)

    // Child token CAN read volume metadata, read volume asset bytes, poll Core jobs, and stage uploads for proj-a
    const ownRead = await runtime.app.request(
      `/v1/artifacts/vol-a/revisions/1?workspaceId=${mounted.workspaceId}&projectId=proj-a`,
      { method: "GET", headers: childHeaders },
    )
    expect(ownRead.status).toBe(200)
    const ownReadBody = (await ownRead.json()) as {
      data: { assets: Array<{ assetId: string }> }
    }
    const volAAssetId = volumeAssetIds["proj-a"] ?? ownReadBody.data.assets[0]?.assetId
    expect(volAAssetId).toBeTruthy()

    const ownAssetRead = await runtime.app.request(
      `/v1/assets/${encodeURIComponent(volAAssetId!)}?workspaceId=${mounted.workspaceId}&projectId=proj-a`,
      { method: "GET", headers: childHeaders },
    )
    expect(ownAssetRead.status).toBe(200)

    const ownJobPoll = await runtime.app.request(
      `/v1/jobs/${encodeURIComponent(coreJobBody.jobId)}?workspaceId=${mounted.workspaceId}`,
      { method: "GET", headers: childHeaders },
    )
    expect(ownJobPoll.status).toBe(200)

    const ownUpload = await runtime.app.request("/v1/uploads", {
      method: "POST",
      headers: childHeaders,
      body: JSON.stringify({
        workspaceId: mounted.workspaceId,
        projectId: "proj-a",
      }),
    })
    expect(ownUpload.status).toBe(201)
  })
})
