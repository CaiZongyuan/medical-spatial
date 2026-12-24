// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CasePackageActionData,
  CasePackageDetail,
  CasePackageSummary,
} from "@medical-spatial/contracts"
import { App } from "../src/App.js"
import {
  STUDIO_EMBED_PROTOCOL,
  STUDIO_EMBED_PROTOCOL_VERSION,
} from "../src/lib/studio-embed-bridge.js"
import { savePersistedWorkspaceState } from "../src/lib/studio-storage.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA = "a".repeat(64)
const MOCK_TIME_OLD = "2026-12-20T08:00:00.000Z"
const MOCK_TIME_NEW = "2026-12-23T10:30:00.000Z"

// Minimal valid 1x1 PNG bytes for authenticated preview test
const MOCK_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
])

function makeGrid(nz = 141) {
  return {
    schemaVersion: 1 as const,
    spatial: {
      schemaVersion: 1 as const,
      kind: "patient" as const,
      frameId: "frame-crlm-1005",
      dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.1005",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [8, 8, nz] as [number, number, number],
    voxelToWorld: [
      0.8, 0, 0, -100,
      0, 0.8, 0, -100,
      0, 0, 1.5, -300,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function makeArrayDescriptor(nz = 141) {
  return {
    schemaVersion: 1 as const,
    dtype: "int16" as const,
    endianness: "little" as const,
    memoryOrder: "zyx" as const,
    storageOrder: "x-fastest" as const,
    shapeZYX: [nz, 8, 8] as [number, number, number],
    byteOffset: 0,
    byteLength: 8 * 8 * nz * 2,
  }
}

function makeCrlmCasePackage(
  overrides: Partial<CasePackageSummary> = {},
): CasePackageSummary {
  return {
    schemaVersion: 1,
    caseId: "default-case-crlm-ct-1005",
    caseVersion: "1.0.0",
    manifestSha256: MOCK_SHA,
    displayName: "结直肠癌肝转移标准 CT 案例",
    patientId: "CRLM-CT-1005",
    modality: "CT",
    organ: "肝脏 / 肝转移瘤",
    sourceKind: "remote-tcia-nbia",
    isSynthetic: false,
    isDefault: true,
    licenseId: "CC-BY-4.0",
    attribution: "Simpson et al. (2023), Colorectal-Liver-Metastases v2, TCIA",
    doiUrl: "https://doi.org/10.7937/QXK2-QG03",
    previewUrl: "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/preview",
    counts: {
      ctFiles: 141,
      segFiles: 1,
      totalFiles: 142,
      segmentCount: 5,
      ctBytes: 74_300_964,
      segBytes: 12_811_090,
      totalBytes: 87_112_054,
    },
    referenceMetrics: [
      { segmentNumber: 1, label: "Liver", voxelCount: 1450000, volumeMl: 1261.79 },
      { segmentNumber: 2, label: "Liver Remnant", voxelCount: 1070000, volumeMl: 931.98 },
      { segmentNumber: 3, label: "Hepatic", voxelCount: 38000, volumeMl: 33.12 },
      { segmentNumber: 4, label: "Portal", voxelCount: 42000, volumeMl: 36.45 },
      { segmentNumber: 5, label: "Tumor_1", voxelCount: 53500, volumeMl: 46.59 },
    ],
    cacheStatus: "ready",
    lastKnownGoodVersion: "1.0.0",
    progress: {
      totalFiles: 142,
      verifiedFiles: 142,
      totalBytes: 87_112_054,
      downloadedBytes: 87_112_054,
      verifiedBytes: 87_112_054,
      percent: 100,
      currentStep: null,
      series: [
        {
          seriesKey: "ct",
          status: "verified",
          expectedFileCount: 141,
          verifiedFileCount: 141,
          expectedBytes: 74_300_964,
          downloadedBytes: 74_300_964,
          verifiedBytes: 74_300_964,
          verifiedAt: MOCK_TIME_NEW,
          error: null,
        },
        {
          seriesKey: "seg",
          status: "verified",
          expectedFileCount: 1,
          verifiedFileCount: 1,
          expectedBytes: 12_811_090,
          downloadedBytes: 12_811_090,
          verifiedBytes: 12_811_090,
          verifiedAt: MOCK_TIME_NEW,
          error: null,
        },
      ],
      updatedAt: MOCK_TIME_NEW,
    },
    lastError: null,
    associatedProjectCount: 0,
    ...overrides,
  }
}

function makeSyntheticCasePackage(
  overrides: Partial<CasePackageSummary> = {},
): CasePackageSummary {
  return {
    schemaVersion: 1,
    caseId: "synthetic-liver-phantom",
    caseVersion: "1.0.0",
    manifestSha256: "b".repeat(64),
    displayName: "离线合成体模",
    patientId: "PHANTOM-LIVER-001",
    modality: "CT",
    organ: "合成肝脏体模",
    sourceKind: "synthetic-offline",
    isSynthetic: true,
    isDefault: false,
    licenseId: "MIT-Synthetic",
    attribution: "Medical Spatial Deterministic Synthetic Phantom",
    doiUrl: null,
    previewUrl: "/v1/case-packages/synthetic-liver-phantom/1.0.0/preview",
    counts: {
      ctFiles: 64,
      segFiles: 1,
      totalFiles: 65,
      segmentCount: 3,
      ctBytes: 524_288,
      segBytes: 65_536,
      totalBytes: 589_824,
    },
    referenceMetrics: [
      { segmentNumber: 1, label: "Synthetic Liver", voxelCount: 12000, volumeMl: 960.0 },
      { segmentNumber: 2, label: "Synthetic Lesion", voxelCount: 1200, volumeMl: 28.4 },
    ],
    cacheStatus: "ready",
    lastKnownGoodVersion: "1.0.0",
    progress: {
      totalFiles: 65,
      verifiedFiles: 65,
      totalBytes: 589_824,
      downloadedBytes: 589_824,
      verifiedBytes: 589_824,
      percent: 100,
      currentStep: null,
      series: [
        {
          seriesKey: "ct",
          status: "verified",
          expectedFileCount: 64,
          verifiedFileCount: 64,
          expectedBytes: 524_288,
          downloadedBytes: 524_288,
          verifiedBytes: 524_288,
          verifiedAt: MOCK_TIME_NEW,
          error: null,
        },
        {
          seriesKey: "seg",
          status: "verified",
          expectedFileCount: 1,
          verifiedFileCount: 1,
          expectedBytes: 65_536,
          downloadedBytes: 65_536,
          verifiedBytes: 65_536,
          verifiedAt: MOCK_TIME_NEW,
          error: null,
        },
      ],
      updatedAt: MOCK_TIME_NEW,
    },
    lastError: null,
    associatedProjectCount: 0,
    ...overrides,
  }
}

function toDetail(summary: CasePackageSummary): CasePackageDetail {
  return {
    ...summary,
    publishedAvailable: summary.cacheStatus === "ready",
    licenseNoticeText: `${summary.attribution} (${summary.licenseId})`,
    initialDisplayScene: {
      schemaVersion: 1,
      originCategory: "initial-display-scene",
      name: `${summary.patientId} Initial Display`,
      layout: "mpr",
      windowWidth: 150,
      windowLevel: 30,
      crosshairVoxel: [124, 167, 87],
      camera3D: {
        azimuthRad: 0.35,
        elevationRad: 0.25,
        zoomFactor: 1.0,
      },
      segmentAppearance: [
        { segmentNumber: 1, segmentLabel: "Liver", visible: true, opacity: 0.34 },
      ],
    },
  }
}

interface MockProjectConfig {
  readonly projectId: string
  readonly name: string
  readonly updatedAt?: string
  readonly caseOrigin?: {
    readonly caseId: string
    readonly caseVersion: string
  } | null
  readonly studies?: ReadonlyArray<{
    readonly volumeId: string
    readonly volumeName: string
    readonly nz?: number
  }>
}

function createDirectoryMockFetch(options: {
  workspaceId?: string
  projects?: MockProjectConfig[]
  casePackages?: CasePackageSummary[]
  aiScripts?: Array<{
    id: string
    title: string
    organ: string
    modality: string
    source: string
    summary: string
    uvEnv: string
    studyReady: boolean
    studioProjectId: string | null
    studioVolumeId: string | null
    meshCount: number
    scripts: Array<{
      id: string
      stage: string
      label: string
      description: string
      scriptFile: string
      cliPreview: string
    }>
  }>
  onCaseAction?: (
    action: "prepare" | "pause" | "retry" | "verify",
    caseId: string,
    version: string,
    body: Record<string, unknown>,
  ) => CasePackageActionData
}) {
  const workspaceId = options.workspaceId ?? "ws-b1-test"
  const projects = structuredClone(options.projects ?? [])
  const packages = structuredClone(
    options.casePackages ?? [makeCrlmCasePackage(), makeSyntheticCasePackage()],
  )
  const aiScripts = structuredClone(options.aiScripts ?? [])
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  let createProjectCount = 0
  let previewRequestCount = 0

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    })

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:43221")
    const method = (init?.method ?? "GET").toUpperCase()
    const parsedBody =
      typeof init?.body === "string" && init.body.trim().startsWith("{")
        ? JSON.parse(init.body)
        : undefined
    calls.push({ method, path: url.pathname, body: parsedBody })

    if (method === "GET" && url.pathname === "/v1/health") {
      return json({
        ok: true,
        operationId: "system.health",
        data: {
          schemaVersion: 1,
          status: "ok",
          service: {
            name: "medical-spatial-core",
            version: "0.1.0",
            runtime: "node",
            nodeVersion: "v24.18.0",
            workspaces: [workspaceId],
          },
          sqlite: {
            driver: "node:sqlite",
            status: "ok",
            sqliteVersion: "3.53.1",
            journalMode: "wal",
            foreignKeysEnabled: true,
          },
          worker: {
            status: "ok",
            protocolVersion: 1,
            expectedProtocolVersion: 1,
            engineVersion: "0.1.0",
            pythonVersion: "3.12.13",
            libraries: { numpy: "2.5.5" },
          },
          checkedAt: MOCK_TIME_NEW,
        },
      })
    }

    if (method === "GET" && url.pathname === "/v1/case-packages") {
      return json({
        ok: true,
        operationId: "casePackages.list",
        data: {
          schemaVersion: 1,
          items: packages,
          totalCount: packages.length,
        },
      })
    }

    const previewMatch = /^\/v1\/case-packages\/([^/]+)\/([^/]+)\/preview$/.exec(
      url.pathname,
    )
    if (method === "GET" && previewMatch) {
      previewRequestCount += 1
      return new Response(MOCK_PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" },
      })
    }

    const caseActionMatch =
      /^\/v1\/case-packages\/([^/]+)\/([^/]+)\/(prepare|pause|retry|verify)$/.exec(
        url.pathname,
      )
    if (method === "POST" && caseActionMatch) {
      const caseId = decodeURIComponent(caseActionMatch[1])
      const version = decodeURIComponent(caseActionMatch[2])
      const action = caseActionMatch[3] as "prepare" | "pause" | "retry" | "verify"
      const idx = packages.findIndex(
        (p) => p.caseId === caseId && p.caseVersion === version,
      )
      const existing = packages[idx]
      if (!existing) {
        return json(
          {
            ok: false,
            error: { code: "RESOURCE_NOT_FOUND", message: "Not found", retryable: false },
          },
          404,
        )
      }
      const actionData = options.onCaseAction
        ? options.onCaseAction(
            action,
            caseId,
            version,
            (parsedBody as Record<string, unknown> | undefined) ?? {},
          )
        : {
            schemaVersion: 1 as const,
            action,
            accepted: true,
            casePackage: toDetail(existing),
          }
      packages[idx] = actionData.casePackage
      return json({
        ok: true,
        operationId: `casePackages.${action}`,
        data: actionData,
      })
    }

    if (method === "GET" && url.pathname === "/v1/cases/directory") {
      return json({
        ok: true,
        data: {
          enabled: aiScripts.length > 0,
          cases: aiScripts,
        },
      })
    }

    const scriptSourceMatch =
      /^\/v1\/cases\/directory\/([^/]+)\/scripts\/([^/]+)\/source$/.exec(
        url.pathname,
      )
    if (method === "GET" && scriptSourceMatch) {
      return json({
        ok: true,
        data: {
          source: "#!/usr/bin/env python3\nprint('hello liver workbench')\n",
        },
      })
    }

    const scriptRunMatch =
      /^\/v1\/cases\/directory\/([^/]+)\/scripts\/([^/]+)\/run$/.exec(
        url.pathname,
      )
    if (method === "POST" && scriptRunMatch) {
      return json({
        ok: true,
        data: {
          jobId: "uv-job-1",
          kind: "case-script",
          caseId: decodeURIComponent(scriptRunMatch[1]),
          scriptId: decodeURIComponent(scriptRunMatch[2]),
          status: "succeeded",
          progress: 100,
          phase: "completed",
          message: "Completed",
          logs: ["[uv] running script...", "[uv] done"],
          result: null,
          error: null,
        },
      })
    }

    if (method === "GET" && url.pathname.startsWith("/v1/assets/")) {
      const bytes = new Uint8Array(8 * 8 * 2)
      return new Response(bytes, {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength * 10}`,
        },
      })
    }

    const revMatch = /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.exec(
      url.pathname,
    )
    if (method === "GET" && revMatch) {
      const artifactId = decodeURIComponent(revMatch[1])
      const rev = Number(revMatch[2])
      const projectId = url.searchParams.get("projectId") ?? ""
      const proj = projects.find((p) => p.projectId === projectId)
      const study = proj?.studies?.find((s) => s.volumeId === artifactId)
      if (!proj || !study) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Not found", retryable: false } },
          404,
        )
      }
      const nz = study.nz ?? 141
      const grid = makeGrid(nz)
      return json({
        ok: true,
        operationId: "artifacts.getRevision",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId,
          artifactRef: { id: artifactId, revision: rev },
          artifact: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: artifactId,
            kind: "volume",
            name: study.volumeName,
            latestRevision: rev,
            approvedRevision: null,
            createdAt: proj.updatedAt ?? MOCK_TIME_NEW,
            updatedAt: proj.updatedAt ?? MOCK_TIME_NEW,
          },
          revision: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: artifactId,
            artifactId,
            kind: "volume",
            name: study.volumeName,
            revision: rev,
            parentRevision: null,
            restoredFrom: null,
            contentSha256: MOCK_SHA,
            payload: {
              schemaVersion: 1,
              kind: "volume",
              grid,
              arrayDescriptor: makeArrayDescriptor(nz),
              rescaleSlope: 1,
              rescaleIntercept: -1024,
            },
            assets: [
              {
                assetId: `asset-${projectId}-${artifactId}`,
                sha256: MOCK_SHA,
                mediaType: "application/octet-stream",
                byteLength: 8 * 8 * nz * 2,
              },
            ],
            assetBindings: [
              {
                role: "volume-data",
                asset: {
                  assetId: `asset-${projectId}-${artifactId}`,
                  sha256: MOCK_SHA,
                  mediaType: "application/octet-stream",
                  byteLength: 8 * 8 * nz * 2,
                },
              },
            ],
            sources: [],
            provenance: {
              operationId: "study.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: MOCK_SHA,
              actorId: "tester",
              createdAt: MOCK_TIME_NEW,
            },
            createdAt: MOCK_TIME_NEW,
          },
          assets: [
            {
              assetId: `asset-${projectId}-${artifactId}`,
              sha256: MOCK_SHA,
              mediaType: "application/octet-stream",
              byteLength: 8 * 8 * nz * 2,
            },
          ],
          sources: [],
          provenance: {
            operationId: "study.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: MOCK_SHA,
            actorId: "tester",
            createdAt: MOCK_TIME_NEW,
          },
          payload: {
            schemaVersion: 1,
            kind: "volume",
            grid,
            arrayDescriptor: makeArrayDescriptor(nz),
            rescaleSlope: 1,
            rescaleIntercept: -1024,
          },
        },
      })
    }

    const opMatch = /^\/v1\/operations\/([^/]+)$/.exec(url.pathname)
    if (method === "POST" && opMatch) {
      const opId = opMatch[1]
      const body = (parsedBody as { projectId?: string; input?: Record<string, unknown> }) ?? {}

      if (opId === "workspace.inspect") {
        return json({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            protocolVersion: 1,
            workspaceId,
            workspace: {
              schemaVersion: 1,
              workspaceId,
              createdAt: MOCK_TIME_OLD,
              sqlite: {
                driver: "node:sqlite",
                sqliteVersion: "3.53.1",
                schemaUserVersion: 10,
                foreignKeysEnabled: true,
                journalMode: "wal",
                synchronousMode: "NORMAL",
                busyTimeoutMs: 5000,
              },
              appliedMigrations: [{ version: 1, name: "init", appliedAt: MOCK_TIME_OLD }],
              layout: {
                databaseFile: "core.sqlite",
                assetsDir: "assets/sha256",
                stagingDir: "staging",
                cacheDir: "cache/derived",
                exportsDir: "exports",
              },
            },
            projects: projects.map((p) => ({
              schemaVersion: 1,
              workspaceId,
              projectId: p.projectId,
              name: p.name,
              artifactCount: p.studies?.length ?? 0,
              entrySceneRef: null,
              createdAt: p.updatedAt ?? MOCK_TIME_OLD,
              updatedAt: p.updatedAt ?? MOCK_TIME_OLD,
              ...(p.caseOrigin ? { caseOrigin: p.caseOrigin } : {}),
            })),
            totalProjectCount: projects.length,
            nextProjectCursor: null,
            activeJobs: [],
            availableOperationIds: ["project.create", "project.list", "project.inspect"],
            latestEventSequence: 1,
          },
        })
      }

      if (opId === "project.create") {
        createProjectCount += 1
        const input = (body.input ?? {}) as { name?: string; projectId?: string }
        const projectId = input.projectId ?? `proj-created-${createProjectCount}`
        projects.push({
          projectId,
          name: input.name ?? "新研究",
          updatedAt: MOCK_TIME_NEW,
          studies: [],
        })
        return json({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            project: {
              schemaVersion: 1,
              workspaceId,
              projectId,
              name: input.name ?? "新研究",
              createdAt: MOCK_TIME_NEW,
              updatedAt: MOCK_TIME_NEW,
            },
          },
          receipt: {
            schemaVersion: 1,
            operationId: opId,
            operationName: opId,
            operationVersion: "1.0.0",
            workspaceId,
            projectId,
            actorId: "tester",
            idempotencyKey: "k",
            inputHash: MOCK_SHA,
            status: "succeeded",
            artifactRef: null,
            result: {},
            error: null,
            createdAt: MOCK_TIME_NEW,
            completedAt: MOCK_TIME_NEW,
          },
          replayed: false,
        })
      }

      if (opId === "project.inspect") {
        const projectId = body.projectId ?? ""
        const proj = projects.find((p) => p.projectId === projectId)
        if (!proj) {
          return json(
            { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Project not found", retryable: false } },
            404,
          )
        }
        const artifacts = (proj.studies ?? []).map((s) => ({
          schemaVersion: 1,
          artifact: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: s.volumeId,
            kind: "volume",
            name: s.volumeName,
            latestRevision: 1,
            approvedRevision: null,
            createdAt: proj.updatedAt ?? MOCK_TIME_NEW,
            updatedAt: proj.updatedAt ?? MOCK_TIME_NEW,
          },
          pinnedRef: { id: s.volumeId, revision: 1 },
          latestContentSha256: MOCK_SHA,
          sources: [],
          assets: [],
          provenance: {
            operationId: "study.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: MOCK_SHA,
            actorId: "tester",
            createdAt: MOCK_TIME_NEW,
          },
        }))
        return json({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            project: {
              schemaVersion: 1,
              workspaceId,
              projectId,
              name: proj.name,
              createdAt: proj.updatedAt ?? MOCK_TIME_OLD,
              updatedAt: proj.updatedAt ?? MOCK_TIME_NEW,
            },
            entrySceneRef: null,
            artifacts,
            totalArtifactCount: artifacts.length,
            nextCursor: null,
            availableOperationIds: ["study.import", "segmentation.import"],
          },
        })
      }

      if (opId === "draft.list") {
        return json({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: body.projectId ?? "",
            totalCount: 0,
            items: [],
          },
        })
      }
    }

    return json(
      { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: `Unhandled ${method} ${url.pathname}`, retryable: false } },
      404,
    )
  }

  return {
    fetchImpl,
    calls,
    getCreateProjectCount: () => createProjectCount,
    getPreviewRequestCount: () => previewRequestCount,
  }
}

async function flushUi(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
}

describe("B1 Unified Research Directory Home (Prototype C) & Launcher Alignment", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    window.history.replaceState(null, "", "/")
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    window.localStorage.clear()
    window.sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it("lands on Research Directory on empty workspace, pre-selects CRLM-CT-1005, keeps rail <= 6 items, and creates 0 projects automatically", async () => {
    const mock = createDirectoryMockFetch({ projects: [] })
    const createObjUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-preview-1")
    const revokeObjUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    // Rail merges workbench + cases into single "研究目录" (<= 6 primary destinations, zero nav-cases)
    expect(container.querySelector('[data-testid="nav-cases"]')).toBeNull()
    const navHome = container.querySelector('[data-testid="nav-workbench"]')
    expect(navHome?.textContent).toContain("研究目录")
    const primaryNavButtons = container.querySelectorAll(
      '[data-testid="studio-rail"] [data-nav-primary="true"]',
    )
    expect(primaryNavButtons.length).toBeLessThanOrEqual(6)
    expect(primaryNavButtons.length).toBeGreaterThanOrEqual(5)

    // Unified Research Directory home renders with calm empty prompt & 0 projects created
    expect(
      container.querySelector('[data-testid="research-directory-view"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="workbench-empty-state"]'),
    ).not.toBeNull()
    expect(mock.getCreateProjectCount()).toBe(0)

    // Default selection is CRLM-CT-1005 waiting for explicit click
    const detailPanel = container.querySelector('[data-testid="directory-detail-panel"]')
    expect(detailPanel?.textContent).toContain("CRLM-CT-1005")
    expect(detailPanel?.textContent).toContain("CC-BY-4.0")
    expect(detailPanel?.textContent).toContain("Liver")
    expect(detailPanel?.textContent).toContain("1261.79")
    expect(
      container.querySelector('[data-testid="directory-primary-cta"]')?.textContent,
    ).toContain("选择案例")

    // Authenticated PNG preview loaded via SDK
    expect(mock.getPreviewRequestCount()).toBeGreaterThanOrEqual(1)
    expect(createObjUrlSpy).toHaveBeenCalled()
    expect(
      container.querySelector('[data-testid="case-preview-image"]')?.getAttribute("src"),
    ).toBe("blob:mock-preview-1")

    // Zero permanent developer terminal boxes on home
    expect(container.querySelector('[data-testid="case-script-terminal"]')).toBeNull()

    // Unmount cleans up object URL
    await act(async () => {
      root.unmount()
    })
    expect(revokeObjUrlSpy).toHaveBeenCalledWith("blob:mock-preview-1")
    root = createRoot(container)
  })

  it("lands on Research Directory on normal launch with prior projects (even if study was previously persisted), pre-selects most recent project for 1-click resume, while authorized deep links bypass home", async () => {
    savePersistedWorkspaceState("ws-b1-test", {
      schemaVersion: 1,
      activeView: "study",
      activeProjectId: "proj-recent",
      activeStudy: {
        projectId: "proj-recent",
        volumeId: "vol-recent",
        volumeRevision: 1,
        segmentationId: null,
        segmentationRevision: null,
        draftId: null,
        sliceIndex: 42,
      },
      recentStudies: [
        {
          workspaceId: "ws-b1-test",
          projectId: "proj-recent",
          projectName: "最近肝转移研究",
          volumeId: "vol-recent",
          volumeRevision: 1,
          volumeName: "CT-Recent",
          segmentationId: null,
          segmentationRevision: null,
          draftId: null,
          sliceIndex: 42,
          sliceCount: 141,
          spacingMm: [0.8, 0.8, 1.5],
          status: "volume-only",
          visitedAt: MOCK_TIME_NEW,
        },
      ],
      sidebarCollapsed: false,
    })

    const mock = createDirectoryMockFetch({
      projects: [
        {
          projectId: "proj-old",
          name: "早期肝段研究",
          updatedAt: MOCK_TIME_OLD,
          studies: [{ volumeId: "vol-old", volumeName: "CT-Old", nz: 64 }],
        },
        {
          projectId: "proj-recent",
          name: "最近肝转移研究",
          updatedAt: MOCK_TIME_NEW,
          studies: [{ volumeId: "vol-recent", volumeName: "CT-Recent", nz: 141 }],
        },
      ],
    })

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    // MUST stay on Research Directory (NOT auto-jump into study)
    expect(
      container.querySelector('[data-testid="research-directory-view"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="study-workspace-view"]'),
    ).toBeNull()

    // Pre-selects most recent accessible project with 1-click "继续研究"
    const detailPanel = container.querySelector('[data-testid="directory-detail-panel"]')
    expect(detailPanel?.textContent).toContain("最近肝转移研究")
    const primaryCta = container.querySelector<HTMLButtonElement>(
      '[data-testid="directory-primary-cta"]',
    )
    expect(primaryCta?.textContent).toContain("继续研究")

    // Clicking "继续研究" enters the target study at saved slice 42 (display 43 / 141)
    await act(async () => {
      primaryCta?.click()
    })
    await flushUi()

    expect(
      container.querySelector('[data-testid="study-workspace-view"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="slice-indicator"]')?.textContent,
    ).toContain("43 / 141")

    // Now test explicit authorized deep link (?projectId=proj-old&volumeId=vol-old) bypasses home directly to study
    await act(async () => {
      root.unmount()
    })
    window.history.replaceState(
      null,
      "",
      "/?projectId=proj-old&volumeId=vol-old&slice=12",
    )
    root = createRoot(container)
    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    const studyView = container.querySelector('[data-testid="study-workspace-view"]')
    expect(studyView).not.toBeNull()
    expect(studyView?.getAttribute("data-project-id")).toBe("proj-old")
    expect(studyView?.getAttribute("data-volume-id")).toBe("vol-old")
  })

  it("supports ?view=cases URL alias, instant search & filter pills, keyboard selection, on-demand AI script slide-over drawer, and 1-click AI settings shortcut", async () => {
    window.history.replaceState(null, "", "/?view=cases")
    const mock = createDirectoryMockFetch({
      projects: [
        {
          projectId: "proj-alpha",
          name: "肝右叶切除评估",
          updatedAt: MOCK_TIME_NEW,
          studies: [{ volumeId: "vol-alpha", volumeName: "CT-Alpha", nz: 80 }],
        },
      ],
      aiScripts: [
        {
          id: "liver-ai-workbench",
          title: "肝脏 AI 分割工作流",
          organ: "肝脏",
          modality: "CT",
          source: "examples/liver-ai-workbench",
          summary: "按需运行 TotalSegmentator 肝段与病灶分割脚本。",
          uvEnv: "examples/liver-ai-workbench",
          studyReady: false,
          studioProjectId: null,
          studioVolumeId: null,
          meshCount: 0,
          scripts: [
            {
              id: "segment-liver",
              stage: "predict",
              label: "运行肝脏自动分割",
              description: "执行 uv Python 脚本预测肝脏与肿瘤掩膜。",
              scriptFile: "run_study_segment.py",
              cliPreview: "uv run python run_study_segment.py",
            },
          ],
        },
      ],
    })

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    // ?view=cases opens unified Research Directory with "案例包" filter active
    expect(
      container.querySelector('[data-testid="research-directory-view"]'),
    ).not.toBeNull()
    expect(
      container
        .querySelector('[data-testid="directory-filter-cases"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true")
    expect(
      container.querySelector('[data-testid="directory-projects-section"]'),
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="directory-case-row-default-case-crlm-ct-1005"]'),
    ).not.toBeNull()

    // Keyboard ArrowDown moves selection from CRLM-CT-1005 to synthetic-liver-phantom
    const crlmRow = container.querySelector<HTMLTableRowElement>(
      '[data-testid="directory-case-row-default-case-crlm-ct-1005"]',
    )
    await act(async () => {
      crlmRow?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      )
    })
    expect(
      container.querySelector('[data-testid="directory-detail-panel"]')?.textContent,
    ).toContain("离线合成体模")

    // Switch filter to "全部", search for "右叶" -> filters to matching project
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="directory-filter-all"]')
        ?.click()
    })
    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-testid="directory-search-input"]',
    )
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set
    await act(async () => {
      setter?.call(searchInput, "右叶")
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(
      container.querySelector('[data-testid="directory-project-row-proj-alpha"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="directory-case-row-default-case-crlm-ct-1005"]'),
    ).toBeNull()

    // Clear search and switch to "全部" -> AI scripts appear in collapsible bottom section (collapsed by default)
    await act(async () => {
      setter?.call(searchInput, "")
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const collapseToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="directory-scripts-collapse-toggle"]',
    )
    expect(collapseToggle?.getAttribute("aria-expanded")).toBe("false")
    expect(
      container.querySelector('[data-testid="directory-script-row-liver-ai-workbench"]'),
    ).toBeNull()
    await act(async () => {
      collapseToggle?.click()
    })
    expect(collapseToggle?.getAttribute("aria-expanded")).toBe("true")
    expect(
      container.querySelector('[data-testid="directory-script-row-liver-ai-workbench"]'),
    ).not.toBeNull()

    // Switch to "AI 脚本" filter -> shown directly
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="directory-filter-scripts"]')
        ?.click()
    })

    // Still zero permanent terminal boxes on home before opening slide-over drawer
    expect(container.querySelector('[data-testid="ai-script-drawer"]')).toBeNull()
    expect(container.querySelector('[data-testid="ai-script-drawer-logs"]')).toBeNull()

    // Open on-demand calm slide-over drawer for AI script case
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="directory-script-open-drawer-liver-ai-workbench"]',
        )
        ?.click()
    })
    await flushUi(3)

    expect(container.querySelector('[data-testid="ai-script-drawer"]')).not.toBeNull()

    // View Python source inside drawer
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="ai-script-source-toggle-segment-liver"]',
        )
        ?.click()
    })
    await flushUi(4)
    expect(
      container.querySelector('[data-testid="ai-script-source-segment-liver"]')
        ?.textContent,
    ).toContain("hello liver workbench")

    // Run uv script inside drawer -> logs render inside drawer
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="ai-script-run-segment-liver"]',
        )
        ?.click()
    })
    await flushUi(4)
    expect(
      container.querySelector('[data-testid="ai-script-drawer-logs"]')?.textContent,
    ).toContain("[uv] done")

    // Close drawer via Escape
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(container.querySelector('[data-testid="ai-script-drawer"]')).toBeNull()

    // 1-click shortcut button navigates to StudioSettingsView (ai-segmentation)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="directory-ai-settings-btn"]')
        ?.click()
    })
    await flushUi(4)
    expect(
      container.querySelector('[data-testid="studio-settings-view"]'),
    ).not.toBeNull()
    expect(
      container
        .querySelector('[data-testid="settings-nav-ai-segmentation"]')
        ?.getAttribute("aria-current"),
    ).toBe("page")
  })

  it("wires CasePackage lifecycle actions (prepare, pause, retry, verify), shows ct/seg progress, and offers synthetic-liver-phantom offline fallback on failed/corrupt state", async () => {
    const actionLog: Array<{
      action: string
      caseId: string
      body: Record<string, unknown>
    }> = []

    const notCachedCrlm = makeCrlmCasePackage({
      cacheStatus: "not_cached",
      lastKnownGoodVersion: null,
      progress: {
        totalFiles: 142,
        verifiedFiles: 0,
        totalBytes: 87_112_054,
        downloadedBytes: 0,
        verifiedBytes: 0,
        percent: 0,
        currentStep: null,
        series: [
          {
            seriesKey: "ct",
            status: "pending",
            expectedFileCount: 141,
            verifiedFileCount: 0,
            expectedBytes: 74_300_964,
            downloadedBytes: 0,
            verifiedBytes: 0,
            verifiedAt: null,
            error: null,
          },
          {
            seriesKey: "seg",
            status: "pending",
            expectedFileCount: 1,
            verifiedFileCount: 0,
            expectedBytes: 12_811_090,
            downloadedBytes: 0,
            verifiedBytes: 0,
            verifiedAt: null,
            error: null,
          },
        ],
        updatedAt: null,
      },
    })

    const mock = createDirectoryMockFetch({
      projects: [],
      casePackages: [notCachedCrlm, makeSyntheticCasePackage()],
      onCaseAction: (action, caseId, _version, body) => {
        actionLog.push({ action, caseId, body })
        if (action === "prepare") {
          return {
            schemaVersion: 1,
            action,
            accepted: true,
            casePackage: toDetail(
              makeCrlmCasePackage({
                cacheStatus: "downloading",
                progress: {
                  ...notCachedCrlm.progress,
                  verifiedFiles: 141,
                  downloadedBytes: 74_300_964,
                  verifiedBytes: 74_300_964,
                  percent: 85,
                  currentStep: "seg",
                  series: [
                    {
                      seriesKey: "ct",
                      status: "verified",
                      expectedFileCount: 141,
                      verifiedFileCount: 141,
                      expectedBytes: 74_300_964,
                      downloadedBytes: 74_300_964,
                      verifiedBytes: 74_300_964,
                      verifiedAt: MOCK_TIME_NEW,
                      error: null,
                    },
                    {
                      seriesKey: "seg",
                      status: "downloading",
                      expectedFileCount: 1,
                      verifiedFileCount: 0,
                      expectedBytes: 12_811_090,
                      downloadedBytes: 4_000_000,
                      verifiedBytes: 0,
                      verifiedAt: null,
                      error: null,
                    },
                  ],
                },
              }),
            ),
          }
        }
        if (action === "pause") {
          return {
            schemaVersion: 1,
            action,
            accepted: true,
            casePackage: toDetail(
              makeCrlmCasePackage({
                cacheStatus: "corrupt",
                lastError: {
                  code: "CORRUPT_ARCHIVE",
                  message: "SEG digest mismatch during cache verification.",
                  canRetry: true,
                },
                progress: {
                  ...notCachedCrlm.progress,
                  verifiedFiles: 141,
                  percent: 85,
                },
              }),
            ),
          }
        }
        if (action === "retry") {
          return {
            schemaVersion: 1,
            action,
            accepted: true,
            casePackage: toDetail(makeCrlmCasePackage({ cacheStatus: "ready" })),
          }
        }
        return {
          schemaVersion: 1,
          action: "verify",
          accepted: true,
          casePackage: toDetail(makeCrlmCasePackage({ cacheStatus: "ready" })),
          verificationIssues: [],
        }
      },
    })

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    // 1. Prepare
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="case-action-prepare"]')
        ?.click()
    })
    await flushUi(4)
    expect(actionLog[0]?.action).toBe("prepare")
    expect(
      container.querySelector('[data-testid="case-status-badge-default-case-crlm-ct-1005"]')
        ?.textContent,
    ).toContain("下载中 85%")
    expect(
      container.querySelector('[data-testid="case-series-ct"]')?.textContent,
    ).toContain("141/141")
    expect(
      container.querySelector('[data-testid="case-series-seg"]')?.textContent,
    ).toContain("0/1")

    // 2. Pause -> mock transitions to corrupt state to exercise error + offline fallback + clean retry
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="case-action-pause"]')
        ?.click()
    })
    await flushUi(4)
    expect(actionLog[1]?.action).toBe("pause")

    const errAlert = container.querySelector('[data-testid="case-error-alert"]')
    expect(errAlert).not.toBeNull()
    expect(errAlert?.textContent).toContain("SEG digest mismatch")

    // Offline fallback shortcut selects synthetic-liver-phantom immediately
    const fallbackBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="case-fallback-synthetic-btn"]',
    )
    expect(fallbackBtn?.textContent).toContain("使用离线合成体模开始体验")
    await act(async () => {
      fallbackBtn?.click()
    })
    await flushUi(3)
    expect(
      container.querySelector('[data-testid="directory-detail-panel"]')?.textContent,
    ).toContain("离线合成体模")
    expect(
      container.querySelector('[data-testid="directory-detail-panel"]')?.textContent,
    ).toContain("MIT-Synthetic")

    // Switch back to CRLM-CT-1005 and click retry (clean: true on corrupt) -> transitions to ready
    await act(async () => {
      container
        .querySelector<HTMLTableRowElement>(
          '[data-testid="directory-case-row-default-case-crlm-ct-1005"]',
        )
        ?.click()
    })
    await flushUi(2)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="case-error-retry-btn"]')
        ?.click()
    })
    await flushUi(4)
    expect(actionLog[2]).toMatchObject({
      action: "retry",
      caseId: "default-case-crlm-ct-1005",
      body: { clean: true },
    })

    // 4. Verify when ready
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="case-action-verify"]')
        ?.click()
    })
    await flushUi(4)
    expect(actionLog[3]?.action).toBe("verify")
    expect(
      container.querySelector('[data-testid="case-action-feedback"]')?.textContent,
    ).toContain("校验通过")
  })

  it("opens Re-Select Case modal when >= 1 associated project exists (including renamed project matched by caseOrigin), letting user continue or create new research", async () => {
    const startCalls: Array<{ caseId: string; mode: string }> = []
    const mock = createDirectoryMockFetch({
      projects: [
        {
          projectId: "proj-renamed-crlm",
          name: "术后复查计划（已改名）",
          updatedAt: MOCK_TIME_NEW,
          caseOrigin: {
            caseId: "default-case-crlm-ct-1005",
            caseVersion: "1.0.0",
          },
          studies: [{ volumeId: "vol-crlm-1", volumeName: "CRLM Study", nz: 141 }],
        },
        {
          projectId: "proj-unrelated",
          name: "肺结节队列",
          updatedAt: MOCK_TIME_OLD,
          studies: [{ volumeId: "vol-lung", volumeName: "Chest CT", nz: 64 }],
        },
      ],
    })

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={mock.fetchImpl}
          onStartCaseProject={(pkg, mode) => {
            startCalls.push({ caseId: pkg.caseId, mode })
          }}
        />,
      )
    })
    await flushUi()

    // Click CRLM-CT-1005 row, then click primary CTA "选择案例" -> opens CaseProjectChooserDialog
    await act(async () => {
      container
        .querySelector<HTMLTableRowElement>(
          '[data-testid="directory-case-row-default-case-crlm-ct-1005"]',
        )
        ?.click()
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')
        ?.click()
    })
    await flushUi(2)

    const modal = container.querySelector(
      '[data-testid="case-project-chooser-dialog"]',
    )
    expect(modal).not.toBeNull()
    expect(modal?.textContent).toContain("术后复查计划（已改名）")
    expect(modal?.textContent).toContain("v1.0.0")
    expect(modal?.textContent).not.toContain("肺结节队列")

    // Clicking "从原始案例创建新研究" triggers create-new callback cleanly
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="case-chooser-create-new"]')
        ?.click()
    })
    expect(startCalls).toEqual([
      { caseId: "default-case-crlm-ct-1005", mode: "create-new" },
    ])

    // Re-open chooser and click "继续" on matching project -> enters that project's study
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')
        ?.click()
    })
    await flushUi(2)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="case-chooser-continue-proj-renamed-crlm"]',
        )
        ?.click()
    })
    await flushUi()

    const studyView = container.querySelector('[data-testid="study-workspace-view"]')
    expect(studyView).not.toBeNull()
    expect(studyView?.getAttribute("data-project-id")).toBe("proj-renamed-crlm")
  })

  it("creates an independent new project (without hardcoded singleton ID) when starting a case with default App handler, and preserves embedMode open bypass", async () => {
    const mock = createDirectoryMockFetch({ projects: [] })

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    // Explicit click on "选择案例" for CRLM-CT-1005 creates a new independent project (no hardcoded projectId)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')
        ?.click()
    })
    await flushUi()

    expect(mock.getCreateProjectCount()).toBe(1)
    const createCall = mock.calls.find((c) => c.path === "/v1/operations/project.create")
    const createInput = (createCall?.body as { input?: Record<string, unknown> })?.input
    expect(createInput?.projectId).toBeUndefined()
    expect(
      container.querySelector('[data-testid="project-detail-view"]'),
    ).not.toBeNull()

    // Verify embedMode open command bypasses home directly to target study
    await act(async () => {
      root.unmount()
    })
    const embedMock = createDirectoryMockFetch({
      projects: [
        {
          projectId: "proj-embed",
          name: "Embed Target",
          updatedAt: MOCK_TIME_NEW,
          studies: [{ volumeId: "vol-embed", volumeName: "Embed CT", nz: 40 }],
        },
      ],
    })
    const parentOrigin = "http://127.0.0.1:43222"
    const posted: unknown[] = []
    const fakeParent = {
      postMessage(msg: unknown) {
        posted.push(msg)
      },
    } as unknown as MessageEventSource

    root = createRoot(container)
    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          embedMode
          allowedParentOrigin={parentOrigin}
          embedParentWindow={fakeParent}
          fetchImpl={embedMock.fetchImpl}
        />,
      )
    })
    await flushUi(3)

    const readyEnv = posted[0] as { sessionId?: string } | undefined
    expect(readyEnv?.sessionId).toBeTruthy()

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: parentOrigin,
          source: fakeParent as Window,
          data: {
            protocol: STUDIO_EMBED_PROTOCOL,
            protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
            sessionId: readyEnv?.sessionId,
            requestId: "req-embed-open-1",
            type: "open",
            payload: {
              workspaceId: "ws-b1-test",
              projectId: "proj-embed",
              volumeRef: "vol-embed@1",
              authToken: "tok-embed",
            },
          },
        }),
      )
    })
    await flushUi()

    const embedStudy = container.querySelector('[data-testid="study-workspace-view"]')
    expect(embedStudy).not.toBeNull()
    expect(embedStudy?.getAttribute("data-project-id")).toBe("proj-embed")
    expect(
      container.querySelector('[data-testid="research-directory-view"]'),
    ).toBeNull()
  })

  it("preserves verified checkpoints on failed (non-corrupt) retry, sanitizes error text, and bypasses home for ?projectId&commentId deep link", async () => {
    const retryBodies: Array<Record<string, unknown>> = []
    const failedCrlm = makeCrlmCasePackage({
      cacheStatus: "failed",
      lastKnownGoodVersion: null,
      lastError: {
        code: "NETWORK_OFFLINE",
        message: "Offline while fetching TCIA series; retry when connected.",
        canRetry: true,
      },
      progress: {
        totalFiles: 142,
        verifiedFiles: 141,
        totalBytes: 87_112_054,
        downloadedBytes: 74_300_964,
        verifiedBytes: 74_300_964,
        percent: 85,
        currentStep: "seg",
        series: [
          {
            seriesKey: "ct",
            status: "verified",
            expectedFileCount: 141,
            verifiedFileCount: 141,
            expectedBytes: 74_300_964,
            downloadedBytes: 74_300_964,
            verifiedBytes: 74_300_964,
            verifiedAt: MOCK_TIME_NEW,
            error: null,
          },
          {
            seriesKey: "seg",
            status: "failed",
            expectedFileCount: 1,
            verifiedFileCount: 0,
            expectedBytes: 12_811_090,
            downloadedBytes: 0,
            verifiedBytes: 0,
            verifiedAt: null,
            error: {
              code: "NETWORK_OFFLINE",
              message: "Network offline",
              canRetry: true,
            },
          },
        ],
        updatedAt: MOCK_TIME_NEW,
      },
    })

    const mock = createDirectoryMockFetch({
      projects: [],
      casePackages: [failedCrlm, makeSyntheticCasePackage()],
      onCaseAction: (action, _caseId, _version, body) => {
        if (action === "retry") retryBodies.push(body)
        return {
          schemaVersion: 1,
          action,
          accepted: true,
          casePackage: toDetail(makeCrlmCasePackage({ cacheStatus: "downloading" })),
        }
      },
    })

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    expect(
      container.querySelector('[data-testid="case-error-alert"]')?.textContent,
    ).toContain("Offline while fetching TCIA series")
    expect(
      container.querySelector('[data-testid="case-fallback-synthetic-btn"]'),
    ).not.toBeNull()

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="case-error-retry-btn"]')
        ?.click()
    })
    await flushUi(3)

    // Retry from "failed" must NOT wipe verified series checkpoints (clean is omitted)
    expect(retryBodies).toEqual([{}])

    // Verify ?projectId=...&commentId=... authorized deep link bypasses home directly to study
    await act(async () => {
      root.unmount()
    })
    window.history.replaceState(
      null,
      "",
      "/?projectId=proj-comment&commentId=cmt-1",
    )
    const commentMock = createDirectoryMockFetch({
      projects: [
        {
          projectId: "proj-comment",
          name: "评论定位项目",
          updatedAt: MOCK_TIME_NEW,
          studies: [{ volumeId: "vol-comment", volumeName: "CT-Comment", nz: 48 }],
        },
      ],
    })
    root = createRoot(container)
    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:43221"
          initialWorkspaceId="ws-b1-test"
          initialToken="tok-b1"
          fetchImpl={commentMock.fetchImpl}
        />,
      )
    })
    await flushUi()

    expect(
      container.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-project-id"),
    ).toBe("proj-comment")
    expect(
      container.querySelector('[data-testid="research-directory-view"]'),
    ).toBeNull()
  })

  it("ensures start-studio launcher opens unified Research Directory home without forcing ?view=cases", () => {
    const launcherPath = resolve(process.cwd(), "..", "..", "scripts", "start-studio.mjs")
    const launcherSource = readFileSync(launcherPath, "utf8")
    expect(launcherSource).not.toContain('url.search = "view=cases"')
    expect(launcherSource).toContain('url.hash = "sessionToken=" + token')
  })
})
