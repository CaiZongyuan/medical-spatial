// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CasePackageSummary,
  ProjectCaseOrigin,
  WorkspaceResumeRecord,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import { App } from "../src/App.js"
import { StudioResumeSyncController } from "../src/lib/studio-resume-sync.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA = "a".repeat(64)
const TIME_OLD = "2026-12-20T08:00:00.000Z"
const TIME_NEW = "2026-12-24T02:00:00.000Z"
const MOCK_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
])

function makeGrid(nz = 20) {
  return {
    schemaVersion: 1 as const,
    spatial: {
      schemaVersion: 1 as const,
      kind: "patient" as const,
      frameId: "frame-b3-studio",
      dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.1005",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [8, 8, nz] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, -4,
      0, 1, 0, -4,
      0, 0, 1.5, -15,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function makeArrayDescriptor(nz = 20) {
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

function makeCrlmCasePkg(): CasePackageSummary {
  return {
    schemaVersion: 1,
    caseId: "default-case-crlm-ct-1005",
    caseVersion: "1.0.0",
    manifestSha256: MOCK_SHA,
    displayName: "结直肠癌肝转移标准 CT 案例",
    patientId: "CRLM-CT-1005",
    modality: "CT",
    organ: "肝脏",
    sourceKind: "remote-tcia-nbia",
    isSynthetic: false,
    isDefault: true,
    licenseId: "CC-BY-4.0",
    attribution: "Simpson et al. (2023), TCIA",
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
      { segmentNumber: 5, label: "Tumor_1", voxelCount: 52187, volumeMl: 46.59 },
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
          verifiedAt: TIME_NEW,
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
          verifiedAt: TIME_NEW,
          error: null,
        },
      ],
      updatedAt: TIME_NEW,
    },
    lastError: null,
    associatedProjectCount: 1,
  }
}

interface MockStudioProject {
  projectId: string
  name: string
  updatedAt?: string
  caseOrigin?: ProjectCaseOrigin | null
  volumeId?: string
  volumeName?: string
  nz?: number
  segmentationId?: string
  segmentationLatestRevision?: number
  drafts?: Array<{
    draftId: string
    artifactId: string
    baseRevision: number
    headRevision: number
    status: "open" | "submitted" | "closed"
  }>
}

function createStudioB3MockFetch(options: {
  workspaceId?: string
  projects: MockStudioProject[]
  resumeRecords?: WorkspaceResumeRecord[]
  casePackages?: CasePackageSummary[]
  onInstantiate?: (
    caseId: string,
    version: string,
    body: Record<string, unknown>,
  ) => Response | Promise<Response>
  onListResumeRecords?: (
    callIndex: number,
    signal?: AbortSignal | null,
  ) => Response | Promise<Response> | null | undefined
  onSaveResumeRecord?: (
    projectId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal | null,
  ) => Response | Promise<Response> | null | undefined
}) {
  const workspaceId = options.workspaceId ?? "ws-b3-studio"
  const projects = structuredClone(options.projects)
  const resumeRecords = structuredClone(options.resumeRecords ?? [])
  const casePackages = structuredClone(options.casePackages ?? [makeCrlmCasePkg()])

  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  let listResumeCalls = 0

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    })

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:43255")
    const method = (init?.method ?? "GET").toUpperCase()
    const parsedBody =
      typeof init?.body === "string" && init.body.trim().startsWith("{")
        ? (JSON.parse(init.body) as Record<string, unknown>)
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
          checkedAt: TIME_NEW,
        },
      })
    }

    if (method === "GET" && url.pathname === "/v1/branding") {
      return json({ ok: true, data: { productName: "Medical Spatial", subtitle: "" } })
    }

    if (method === "GET" && url.pathname === "/v1/case-packages") {
      return json({
        ok: true,
        operationId: "casePackages.list",
        data: { schemaVersion: 1, items: casePackages, totalCount: casePackages.length },
      })
    }

    if (method === "GET" && /^\/v1\/case-packages\/[^/]+\/[^/]+\/preview$/.test(url.pathname)) {
      return new Response(MOCK_PNG, { status: 200, headers: { "content-type": "image/png" } })
    }

    if (method === "GET" && url.pathname === "/v1/cases/directory") {
      return json({ ok: true, data: { enabled: false, cases: [] } })
    }

    const instMatch = /^\/v1\/case-packages\/([^/]+)\/([^/]+)\/instantiate$/.exec(
      url.pathname,
    )
    if (method === "POST" && instMatch) {
      const caseId = decodeURIComponent(instMatch[1])
      const version = decodeURIComponent(instMatch[2])
      if (options.onInstantiate) {
        return options.onInstantiate(caseId, version, parsedBody ?? {})
      }
      const resumeProjectId =
        typeof parsedBody?.resumeProjectId === "string"
          ? parsedBody.resumeProjectId
          : null
      const targetProj =
        (resumeProjectId
          ? projects.find((p) => p.projectId === resumeProjectId)
          : null) ?? projects[0]!
      const readyOrigin: ProjectCaseOrigin = {
        schemaVersion: 1,
        workspaceId,
        projectId: targetProj.projectId,
        caseId,
        caseVersion: version,
        manifestSha256: MOCK_SHA,
        creationRequestKey: String(parsedBody?.creationRequestKey ?? "req-1"),
        setupStatus: "ready",
        ctImportIdempotencyKey: "req-1:import-ct",
        segImportIdempotencyKey: "req-1:import-seg",
        sceneInitIdempotencyKey: "req-1:init-scene",
        studyRef: { id: "study-1", revision: 1 },
        volumeRef: { id: targetProj.volumeId ?? "vol-1", revision: 1 },
        segmentationRef: { id: targetProj.segmentationId ?? "seg-1", revision: 1 },
        sceneRef: { id: "scene-1", revision: 1 },
        segmentNumberMap: { "1": "seg-liver", "5": "seg-tumor-1" },
        lastError: null,
        createdAt: TIME_OLD,
        updatedAt: TIME_NEW,
      }
      targetProj.caseOrigin = readyOrigin
      targetProj.volumeId = targetProj.volumeId ?? "vol-1"
      targetProj.segmentationId = targetProj.segmentationId ?? "seg-1"
      targetProj.segmentationLatestRevision = targetProj.segmentationLatestRevision ?? 1
      return json({
        ok: true,
        operationId: "casePackages.instantiate",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId: targetProj.projectId,
          replayed: false,
          resumed: Boolean(resumeProjectId),
          project: {
            schemaVersion: 1,
            workspaceId,
            projectId: targetProj.projectId,
            name: targetProj.name,
            caseOrigin: readyOrigin,
            createdAt: TIME_OLD,
            updatedAt: TIME_NEW,
          },
          caseOrigin: readyOrigin,
          studyRef: readyOrigin.studyRef,
          volumeRef: readyOrigin.volumeRef,
          segmentationRef: readyOrigin.segmentationRef,
          sceneRef: readyOrigin.sceneRef,
        },
      })
    }

    const listResumeMatch = /^\/v1\/workspaces\/([^/]+)\/resume-records$/.exec(
      url.pathname,
    )
    if (method === "GET" && listResumeMatch) {
      listResumeCalls += 1
      if (options.onListResumeRecords) {
        const custom = await options.onListResumeRecords(
          listResumeCalls,
          init?.signal ?? null,
        )
        if (custom) return custom
      }
      return json({
        ok: true,
        operationId: "workspaces.listResumeRecords",
        data: {
          schemaVersion: 1,
          workspaceId,
          items: resumeRecords,
          totalCount: resumeRecords.length,
        },
      })
    }

    const putResumeMatch =
      /^\/v1\/workspaces\/([^/]+)\/projects\/([^/]+)\/resume-record$/.exec(
        url.pathname,
      )
    if (method === "PUT" && putResumeMatch) {
      const projectId = decodeURIComponent(putResumeMatch[2])
      if (options.onSaveResumeRecord) {
        const custom = await options.onSaveResumeRecord(
          projectId,
          parsedBody ?? {},
          init?.signal ?? null,
        )
        if (custom) return custom
      }
      const saved: WorkspaceResumeRecord = {
        schemaVersion: 1,
        workspaceId,
        actorId: "tester",
        projectId,
        volumeRef: (parsedBody?.volumeRef as { id: string; revision: number }) ?? {
          id: "vol-1",
          revision: 1,
        },
        segmentationRef:
          (parsedBody?.segmentationRef as { id: string; revision: number } | null) ??
          null,
        draftId: (parsedBody?.draftId as string | null) ?? null,
        draftHeadRevision: (parsedBody?.draftHeadRevision as number | null) ?? null,
        draftStatus: parsedBody?.draftId ? "open" : null,
        activeModuleId: (parsedBody?.activeModuleId as string | null) ?? null,
        viewportState: (parsedBody?.viewportState as WorkspaceResumeRecord["viewportState"]) ?? null,
        linkedMeshRefs: (parsedBody?.linkedMeshRefs as WorkspaceResumeRecord["linkedMeshRefs"]) ?? [],
        linkedMeasurementRefs:
          (parsedBody?.linkedMeasurementRefs as WorkspaceResumeRecord["linkedMeasurementRefs"]) ?? [],
        latestSegmentationRevision: null,
        revisionStale: false,
        updatedAt: TIME_NEW,
      }
      return json({
        ok: true,
        operationId: "projects.saveResumeRecord",
        data: saved,
      })
    }

    if (method === "POST" && url.pathname === "/v1/operations/workspace.inspect") {
      return json({
        ok: true,
        operationId: "workspace.inspect",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          protocolVersion: 1,
          workspaceId,
          workspace: {
            schemaVersion: 1,
            workspaceId,
            createdAt: TIME_OLD,
            sqlite: {
              driver: "node:sqlite",
              sqliteVersion: "3.53.1",
              schemaUserVersion: 11,
              foreignKeysEnabled: true,
              journalMode: "wal",
              synchronousMode: "FULL",
              busyTimeoutMs: 5000,
            },
            appliedMigrations: [],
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
            artifactCount: (p.volumeId ? 1 : 0) + (p.segmentationId ? 1 : 0),
            entrySceneRef: null,
            caseOrigin: p.caseOrigin ?? null,
            createdAt: TIME_OLD,
            updatedAt: p.updatedAt ?? TIME_NEW,
          })),
          totalProjectCount: projects.length,
          nextProjectCursor: null,
          activeJobs: [],
          availableOperationIds: [
            "workspace.inspect",
            "project.inspect",
            "annotation.applyStroke",
            "draft.create",
            "history.diff",
            "scene.list",
            "scene.inspect",
          ],
          latestEventSequence: 1,
        },
      })
    }

    if (method === "POST" && url.pathname === "/v1/operations/project.inspect") {
      const projectId = String(parsedBody?.projectId ?? "")
      const proj = projects.find((p) => p.projectId === projectId)
      if (!proj) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Project not found", retryable: false } },
          404,
        )
      }
      const artifacts: unknown[] = []
      if (proj.volumeId) {
        artifacts.push({
          schemaVersion: 1,
          artifact: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: proj.volumeId,
            kind: "volume",
            name: proj.volumeName ?? "CT Volume",
            latestRevision: 1,
            approvedRevision: null,
            createdAt: TIME_OLD,
            updatedAt: proj.updatedAt ?? TIME_NEW,
          },
          pinnedRef: { id: proj.volumeId, revision: 1 },
          latestContentSha256: MOCK_SHA,
          sources: [],
          assets: [],
          provenance: {
            operationId: "study.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: MOCK_SHA,
            actorId: "tester",
            createdAt: TIME_NEW,
          },
        })
      }
      if (proj.segmentationId) {
        const latestRev = proj.segmentationLatestRevision ?? 1
        artifacts.push({
          schemaVersion: 1,
          artifact: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: proj.segmentationId,
            kind: "segmentation",
            name: "Reference SEG",
            latestRevision: latestRev,
            approvedRevision: null,
            createdAt: TIME_OLD,
            updatedAt: proj.updatedAt ?? TIME_NEW,
          },
          pinnedRef: { id: proj.segmentationId, revision: latestRev },
          latestContentSha256: MOCK_SHA,
          sources: proj.volumeId ? [{ id: proj.volumeId, revision: 1 }] : [],
          assets: [],
          provenance: {
            operationId: "segmentation.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: MOCK_SHA,
            actorId: "tester",
            createdAt: TIME_NEW,
          },
        })
      }
      return json({
        ok: true,
        operationId: "project.inspect",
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
            caseOrigin: proj.caseOrigin ?? null,
            createdAt: TIME_OLD,
            updatedAt: proj.updatedAt ?? TIME_NEW,
          },
          entrySceneRef: null,
          artifacts,
          totalArtifactCount: artifacts.length,
          nextCursor: null,
          availableOperationIds: [
            "annotation.applyStroke",
            "draft.create",
            "history.diff",
            "scene.list",
          ],
          importProvenance: null,
        },
      })
    }

    if (method === "POST" && url.pathname === "/v1/operations/draft.list") {
      const projectId = String(parsedBody?.projectId ?? "")
      const proj = projects.find((p) => p.projectId === projectId)
      const items = (proj?.drafts ?? []).map((d) => ({
        schemaVersion: 1,
        workspaceId,
        projectId,
        draftId: d.draftId,
        artifactId: d.artifactId,
        base: { id: d.artifactId, revision: d.baseRevision },
        baseApproved: null,
        head: { id: d.artifactId, revision: d.headRevision },
        authorId: "tester",
        status: d.status,
        createdAt: TIME_OLD,
        updatedAt: TIME_NEW,
      }))
      return json({
        ok: true,
        operationId: "draft.list",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId,
          items,
          totalCount: items.length,
        },
      })
    }

    if (method === "POST" && url.pathname === "/v1/operations/history.diff") {
      const projectId = String(parsedBody?.projectId ?? "")
      const inp = (parsedBody?.input as {
        from: { id: string; revision: number }
        to: { id: string; revision: number }
      }) ?? {
        from: { id: "seg-1", revision: 2 },
        to: { id: "seg-1", revision: 3 },
      }
      return json({
        ok: true,
        operationId: "history.diff",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId,
          from: inp.from,
          to: inp.to,
          unchanged: false,
          fromContentDigestSha256: MOCK_SHA,
          toContentDigestSha256: "b".repeat(64),
          totals: {
            changedSegmentCount: 1,
            addedVoxels: 42,
            removedVoxels: 7,
            netDeltaVoxels: 35,
            volumeDeltaMm3: 52.5,
            volumeDeltaMl: 0.0525,
          },
          segments: [
            {
              segmentId: "seg-tumor-1",
              segmentNumber: 5,
              label: "Tumor_1",
              unchanged: false,
              voxelCountBefore: 1000,
              voxelCountAfter: 1035,
              addedVoxels: 42,
              removedVoxels: 7,
              netDeltaVoxels: 35,
              volumeBeforeMm3: 1500,
              volumeAfterMm3: 1552.5,
              volumeDeltaMm3: 52.5,
              volumeDeltaMl: 0.0525,
              changedSlices: [8, 9],
              changedBboxIjk: [2, 6, 2, 6, 8, 10],
              beforeDigestSha256: MOCK_SHA,
              afterDigestSha256: "b".repeat(64),
              beforeObjectDigestSha256: MOCK_SHA,
              afterObjectDigestSha256: "b".repeat(64),
            },
          ],
          recoveryDiagnostics: [],
        },
      })
    }

    // Empty lists for secondary study panels so StudyWorkspaceView mounts cleanly
    if (
      method === "POST" &&
      (url.pathname === "/v1/operations/scene.list" ||
        url.pathname === "/v1/operations/comment.list" ||
        url.pathname === "/v1/operations/review.list" ||
        url.pathname === "/v1/operations/run.list")
    ) {
      const opId = url.pathname.split("/").pop() ?? "list"
      return json({
        ok: true,
        operationId: opId,
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId: String(parsedBody?.projectId ?? ""),
          items: [],
          totalCount: 0,
        },
      })
    }

    if (method === "GET" && url.pathname === "/v1/artifacts") {
      return json({
        ok: true,
        operationId: "artifacts.list",
        data: {
          schemaVersion: 1,
          workspaceId,
          items: [],
          totalCount: 0,
          nextCursor: null,
        },
      })
    }

    if (method === "GET" && url.pathname.startsWith("/v1/assets/")) {
      const bytes = new Uint8Array(8 * 8 * 2)
      return new Response(bytes, {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength * 20}`,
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
      if (!proj) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Not found", retryable: false } },
          404,
        )
      }
      const nz = proj.nz ?? 20
      const grid = makeGrid(nz)
      if (artifactId === proj.volumeId) {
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
              name: proj.volumeName ?? "CT Volume",
              latestRevision: 1,
              approvedRevision: null,
              createdAt: TIME_OLD,
              updatedAt: TIME_NEW,
            },
            revision: {
              schemaVersion: 1,
              workspaceId,
              projectId,
              id: artifactId,
              revision: rev,
              kind: "volume",
              name: proj.volumeName ?? "CT Volume",
              parentRevision: null,
              restoredFrom: null,
              sources: [],
              assets: [
                {
                  assetId: `asset-${artifactId}`,
                  sha256: MOCK_SHA,
                  mediaType: "application/octet-stream",
                  byteLength: 8 * 8 * nz * 2,
                },
              ],
              assetBindings: [
                {
                  role: "volume-data",
                  asset: {
                    assetId: `asset-${artifactId}`,
                    sha256: MOCK_SHA,
                    mediaType: "application/octet-stream",
                    byteLength: 8 * 8 * nz * 2,
                  },
                },
              ],
              provenance: {
                operationId: "study.import",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: MOCK_SHA,
                actorId: "tester",
                createdAt: TIME_NEW,
              },
              payload: {
                schemaVersion: 1,
                kind: "volume",
                grid,
                arrayDescriptor: makeArrayDescriptor(nz),
                rescaleSlope: 1,
                rescaleIntercept: -1024,
              },
              contentSha256: MOCK_SHA,
            },
            assets: [
              {
                assetId: `asset-${artifactId}`,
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
              createdAt: TIME_NEW,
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

      if (artifactId === proj.segmentationId) {
        const segPayload = {
          schemaVersion: 1,
          kind: "segmentation",
          sourceFormat: "dicom-seg",
          targetVolume: { id: proj.volumeId ?? "vol-1", revision: 1 },
          grid,
          regularGrid: grid,
          overlapPolicy: "allow-overlap",
          approvedHead: null,
          referenceStatus: "unapproved-reference",
          sourceSeg: null,
          segmentCount: 1,
          segments: [
            {
              segmentId: "seg-tumor-1",
              segmentNumber: 5,
              label: "Tumor_1",
              voxelCount: 0,
              volumeMm3: 0,
              volumeMl: 0,
              bboxIjk: null,
              nonEmptySlices: [],
              nonEmptySliceCount: 0,
              referencedFrameCount: 0,
              zeroFilledSliceCount: nz,
              sliceDigestsSha256: Array.from({ length: nz }, () => MOCK_SHA),
              logicalMaskSha256: MOCK_SHA,
              objectDigestSha256: MOCK_SHA,
              checkpointAssetId: null,
              checkpointAsset: null,
              checkpointIndex: {
                schemaVersion: 1,
                encodingVersion: 1,
                codec: "zstd",
                compressionLevel: 1,
                chunkDepthZ: 8,
                segmentNumber: 5,
                segmentLabel: "Tumor_1",
                referenceGrid: grid,
                empty: true,
                bboxXYZ: null,
                localDimsXYZ: [0, 0, 0],
                rowStrideBytes: 0,
                voxelCount: 0,
                logicalMaskSha256: MOCK_SHA,
                payloadByteLength: 0,
                indexByteLength: 0,
                chunks: [],
              },
              sourceFrameCount: 0,
              sourceSopReferences: [],
            },
          ],
          overlapSummary: [],
          contentDigestSha256: MOCK_SHA,
          segmentationLogicalDigestSha256: MOCK_SHA,
        }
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
              kind: "segmentation",
              name: "Reference SEG",
              latestRevision: proj.segmentationLatestRevision ?? rev,
              approvedRevision: null,
              createdAt: TIME_OLD,
              updatedAt: TIME_NEW,
            },
            revision: {
              schemaVersion: 1,
              workspaceId,
              projectId,
              id: artifactId,
              revision: rev,
              kind: "segmentation",
              name: "Reference SEG",
              parentRevision: rev > 1 ? rev - 1 : null,
              restoredFrom: null,
              sources: proj.volumeId ? [{ id: proj.volumeId, revision: 1 }] : [],
              assets: [],
              assetBindings: [],
              provenance: {
                operationId: "segmentation.import",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: MOCK_SHA,
                actorId: "tester",
                createdAt: TIME_NEW,
              },
              payload: segPayload,
              contentSha256: MOCK_SHA,
            },
            assets: [],
            sources: proj.volumeId ? [{ id: proj.volumeId, revision: 1 }] : [],
            provenance: {
              operationId: "segmentation.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: MOCK_SHA,
              actorId: "tester",
              createdAt: TIME_NEW,
            },
            payload: segPayload,
          },
        })
      }
    }

    return json(
      { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: `Unhandled ${method} ${url.pathname}`, retryable: false } },
      404,
    )
  }

  return { fetchImpl, calls, projects, resumeRecords }
}

async function flushUi(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

describe("B3 Studio: Case Instantiation Resume, Typed Rename Origin, Cross-Port & Cross-Revision Stale Resume", () => {
  let container: HTMLDivElement | null = null
  let root: Root | null = null

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    window.history.replaceState({}, "", "/")
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    container?.remove()
    container = null
    vi.restoreAllMocks()
  })

  it("shows completed steps, sanitized error, and '继续准备' CTA for failed partial setup and resumes with original creationRequestKey + resumeProjectId", async () => {
    const partialOrigin: ProjectCaseOrigin = {
      schemaVersion: 1,
      workspaceId: "ws-b3-studio",
      projectId: "proj-partial",
      caseId: "default-case-crlm-ct-1005",
      caseVersion: "1.0.0",
      manifestSha256: MOCK_SHA,
      creationRequestKey: "req-orig-partial-99",
      setupStatus: "failed",
      ctImportIdempotencyKey: "req-orig-partial-99:import-ct",
      segImportIdempotencyKey: "req-orig-partial-99:import-seg",
      sceneInitIdempotencyKey: "req-orig-partial-99:init-scene",
      studyRef: { id: "study-p1", revision: 1 },
      volumeRef: { id: "vol-p1", revision: 1 },
      segmentationRef: null,
      sceneRef: null,
      segmentNumberMap: {},
      lastError: {
        code: "WORKER_FAILED",
        message: "SEG 掩膜导入中断，已保留 CT 体积",
      },
      createdAt: TIME_OLD,
      updatedAt: TIME_NEW,
    }

    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-partial",
          name: "完全改名的临床研究队列",
          caseOrigin: partialOrigin,
          volumeId: "vol-p1",
          volumeName: "CRLM-CT-1005 CT",
        },
      ],
    })

    await act(async () => {
      root!.render(
        <App
          apiBaseUrl="http://127.0.0.1:43255"
          initialWorkspaceId="ws-b3-studio"
          initialToken="tok-studio-b3-test"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    // 1. Renamed project still shows typed caseOrigin badge & incomplete setup alert + "继续准备"
    const originBadge = container!.querySelector(
      '[data-testid="project-origin-badge-proj-partial"]',
    )
    expect(originBadge?.textContent).toContain("CRLM-CT-1005")

    const errorEl = container!.querySelector(
      '[data-testid="project-setup-error-proj-partial"]',
    )
    expect(errorEl?.textContent).toContain("SEG 掩膜导入中断")

    const resumeSetupBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="directory-project-resume-setup-proj-partial"]',
    )
    expect(resumeSetupBtn).not.toBeNull()
    expect(resumeSetupBtn!.textContent).toContain("继续准备")

    // Also verify typed rename matching in CaseProjectChooserDialog
    const caseRow = container!.querySelector<HTMLElement>(
      '[data-testid="directory-case-row-default-case-crlm-ct-1005"]',
    )
    await act(async () => {
      caseRow!.click()
    })
    await flushUi(3)
    const selectCaseCta = container!.querySelector<HTMLButtonElement>(
      '[data-testid="directory-primary-cta"]',
    )
    await act(async () => {
      selectCaseCta!.click()
    })
    await flushUi(3)
    const chooserRow = container!.querySelector(
      '[data-testid="case-chooser-row-proj-partial"]',
    )
    expect(chooserRow?.textContent).toContain("完全改名的临床研究队列")

    // Close dialog & click "继续准备" on the failed project row
    const cancelChooser = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "取消",
    )
    await act(async () => {
      cancelChooser?.click()
    })
    await flushUi(2)

    const resumeBtnAgain = container!.querySelector<HTMLButtonElement>(
      '[data-testid="directory-project-resume-setup-proj-partial"]',
    )
    await act(async () => {
      resumeBtnAgain!.click()
    })
    await flushUi(10)

    const instCall = mock.calls.find(
      (c) =>
        c.method === "POST" &&
        c.path === "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/instantiate",
    )
    expect(instCall).toBeDefined()
    expect(instCall!.body).toMatchObject({
      workspaceId: "ws-b3-studio",
      creationRequestKey: "req-orig-partial-99",
      resumeProjectId: "proj-partial",
    })
  })

  it("resumes cross-port with empty localStorage using authoritative Core resume-records and displays calm notice for non-open draft", async () => {
    window.localStorage.clear()

    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-older",
          name: "Older Project",
          updatedAt: TIME_OLD,
          volumeId: "vol-older",
          volumeName: "CT Older",
        },
        {
          projectId: "proj-recent",
          name: "Cross-Port Resumed Study",
          updatedAt: TIME_OLD,
          volumeId: "vol-recent",
          volumeName: "CT Resumed",
          nz: 20,
          segmentationId: "seg-recent",
          segmentationLatestRevision: 1,
          drafts: [
            {
              draftId: "draft-submitted-1",
              artifactId: "seg-recent",
              baseRevision: 1,
              headRevision: 1,
              status: "submitted",
            },
          ],
        },
      ],
      resumeRecords: [
        {
          schemaVersion: 1,
          workspaceId: "ws-b3-studio",
          actorId: "tester",
          projectId: "proj-recent",
          volumeRef: { id: "vol-recent", revision: 1 },
          segmentationRef: { id: "seg-recent", revision: 1 },
          draftId: "draft-submitted-1",
          draftHeadRevision: 1,
          draftStatus: "submitted",
          activeModuleId: "analysis",
          viewportState: {
            layout: "refine",
            show3DPanel: true,
            activePlane: "axial",
            crosshairVoxel: [3, 4, 12],
            zoom: 1.5,
            pan: [6, -4],
            windowWidth: 150,
            windowLevel: 30,
            showOverlay: true,
            selectedSegmentId: "seg-tumor-1",
            camera3D: { azimuthRad: -0.5, elevationRad: 0.3, zoomFactor: 1.2 },
            segmentAppearance: [
              { segmentId: "seg-tumor-1", visible: true, opacity: 0.65 },
            ],
          },
          linkedMeshRefs: [],
          linkedMeasurementRefs: [],
          latestSegmentationRevision: 1,
          revisionStale: false,
          updatedAt: TIME_NEW,
        },
      ],
    })

    await act(async () => {
      root!.render(
        <App
          apiBaseUrl="http://127.0.0.1:43255"
          initialWorkspaceId="ws-b3-studio"
          initialToken="tok-studio-b3-test"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    // Authoritative resume record pre-selected proj-recent FIRST even with completely empty localStorage!
    const selectedRecentRow = container!.querySelector(
      '[data-testid="directory-project-row-proj-recent"]',
    )
    expect(selectedRecentRow?.getAttribute("data-selected")).toBe("true")

    // Click primary CTA "继续研究" -> enters study restoring slice 12 & non-open draft notice outside canvas
    const primaryCta = container!.querySelector<HTMLButtonElement>(
      '[data-testid="directory-primary-cta"]',
    )
    await act(async () => {
      primaryCta!.click()
    })
    await flushUi(10)

    const draftNotice = container!.querySelector(
      '[data-testid="resume-draft-status-notice"]',
    )
    expect(draftNotice).not.toBeNull()
    expect(draftNotice?.getAttribute("data-draft-status")).toBe("submitted")
    expect(draftNotice?.textContent).toContain("draft-submitted-1")
    expect(draftNotice?.textContent).toContain("已提交审核")
  })

  it("opens stale @2 vs @3 resume at @2 first, supports 查看差异 and 切换到 @3 (tagging 历史版本), and supports 继续使用 @2", async () => {
    const makeStaleResumeMock = () =>
      createStudioB3MockFetch({
        projects: [
          {
            projectId: "proj-stale",
            name: "Stale Revision Study",
            updatedAt: TIME_NEW,
            volumeId: "vol-stale",
            volumeName: "CT Stale",
            nz: 20,
            segmentationId: "seg-stale",
            segmentationLatestRevision: 3,
          },
        ],
        resumeRecords: [
          {
            schemaVersion: 1,
            workspaceId: "ws-b3-studio",
            actorId: "tester",
            projectId: "proj-stale",
            volumeRef: { id: "vol-stale", revision: 1 },
            segmentationRef: { id: "seg-stale", revision: 2 },
            draftId: null,
            draftHeadRevision: null,
            draftStatus: null,
            activeModuleId: "layers",
            viewportState: {
              layout: "mpr",
              show3DPanel: true,
              activePlane: "axial",
              crosshairVoxel: [4, 4, 8],
              zoom: 1,
              pan: [0, 0],
              windowWidth: 150,
              windowLevel: 30,
              showOverlay: true,
              selectedSegmentId: "seg-tumor-1",
              camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
              segmentAppearance: [],
            },
            linkedMeshRefs: [{ id: "mesh-v2", revision: 1 }],
            linkedMeasurementRefs: [{ id: "meas-v2", revision: 1 }],
            latestSegmentationRevision: 3,
            revisionStale: true,
            updatedAt: TIME_NEW,
          },
        ],
      })

    // --- Path A: Opens at @2 -> 查看差异 -> 切换到 @3 (tags 历史版本) ---
    const mockA = makeStaleResumeMock()
    await act(async () => {
      root!.render(
        <App
          apiBaseUrl="http://127.0.0.1:43255"
          initialWorkspaceId="ws-b3-studio"
          initialToken="tok-studio-b3-test"
          fetchImpl={mockA.fetchImpl}
        />,
      )
    })
    await flushUi()

    const continueBtnA = container!.querySelector<HTMLButtonElement>(
      '[data-testid="directory-primary-cta"]',
    )
    await act(async () => {
      continueBtnA!.click()
    })
    await flushUi(10)

    // Open inspector to verify active segmentation ref starts pinned at @2!
    const inspectorToggleA = container!.querySelector<HTMLButtonElement>(
      '[data-testid="study-inspector-toggle-btn"]',
    )
    if (inspectorToggleA) {
      await act(async () => {
        inspectorToggleA.click()
      })
      await flushUi(3)
    }

    // 1. Opens at @2 first!
    expect(
      container!.querySelector('[data-testid="inspector-seg-ref"]')?.textContent,
    ).toContain("seg-stale@2")

    // 2. Calm banner OUTSIDE canvas showing @2 vs @3
    const banner = container!.querySelector(
      '[data-testid="stale-revision-resume-banner"]',
    )
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain("@2")
    expect(banner?.textContent).toContain("@3")

    // 3. Click 查看差异 -> calls history.diff & opens diff panel
    const diffBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="stale-revision-diff-btn"]',
    )
    await act(async () => {
      diffBtn!.click()
    })
    await flushUi(6)

    expect(
      mockA.calls.some(
        (c) => c.method === "POST" && c.path === "/v1/operations/history.diff",
      ),
    ).toBe(true)
    const diffPanel = container!.querySelector(
      '[data-testid="stale-revision-diff-panel"]',
    )
    expect(diffPanel).not.toBeNull()
    expect(diffPanel?.textContent).toContain("+42")

    // 4. Click 切换到 @3 -> switches to @3 and displays 历史版本 badge for @2-bound measurements/surfaces!
    const switchBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="stale-revision-switch-latest-btn"]',
    )
    await act(async () => {
      switchBtn!.click()
    })
    await flushUi(6)

    expect(
      container!.querySelector('[data-testid="stale-revision-resume-banner"]'),
    ).toBeNull()
    expect(
      container!.querySelector('[data-testid="inspector-seg-ref"]')?.textContent,
    ).toContain("seg-stale@3")
    const histBadges = container!.querySelectorAll(
      '[data-testid="historical-revision-badge"]',
    )
    expect(histBadges.length).toBeGreaterThan(0)
    expect(histBadges[0]?.textContent).toContain("历史版本")

    // --- Path B: Opens at @2 -> 继续使用 @2 (dismisses banner & stays on @2) ---
    await act(async () => {
      root!.unmount()
    })
    window.localStorage.clear()
    window.sessionStorage.clear()
    root = createRoot(container!)

    const mockB = makeStaleResumeMock()
    await act(async () => {
      root!.render(
        <App
          apiBaseUrl="http://127.0.0.1:43255"
          initialWorkspaceId="ws-b3-studio"
          initialToken="tok-studio-b3-test"
          fetchImpl={mockB.fetchImpl}
        />,
      )
    })
    await flushUi()

    const continueBtnB = container!.querySelector<HTMLButtonElement>(
      '[data-testid="directory-primary-cta"]',
    )
    await act(async () => {
      continueBtnB!.click()
    })
    await flushUi(10)

    const keepBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="stale-revision-keep-btn"]',
    )
    expect(keepBtn).not.toBeNull()
    await act(async () => {
      keepBtn!.click()
    })
    await flushUi(4)

    const inspectorToggleB = container!.querySelector<HTMLButtonElement>(
      '[data-testid="study-inspector-toggle-btn"]',
    )
    if (inspectorToggleB) {
      await act(async () => {
        inspectorToggleB.click()
      })
      await flushUi(3)
    }

    expect(
      container!.querySelector('[data-testid="stale-revision-resume-banner"]'),
    ).toBeNull()
    expect(
      container!.querySelector('[data-testid="inspector-seg-ref"]')?.textContent,
    ).toContain("seg-stale@2")
  })

  it("never sends PUT .../resume-record when readOnly is true", async () => {
    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-ro",
          name: "Read-Only Project",
          updatedAt: TIME_NEW,
          volumeId: "vol-ro",
          volumeName: "CT ReadOnly",
          nz: 20,
          segmentationId: "seg-ro",
          segmentationLatestRevision: 1,
        },
      ],
    })

    await act(async () => {
      root!.render(
        <App
          apiBaseUrl="http://127.0.0.1:43255"
          initialWorkspaceId="ws-b3-studio"
          initialToken="tok-studio-ro-test"
          readOnly={true}
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi()

    const continueBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="directory-primary-cta"]',
    )
    await act(async () => {
      continueBtn!.click()
    })
    await flushUi(10)

    // Wait longer than debounce interval (350ms) and navigate back to directory
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450))
    })
    const homeNav = container!.querySelector<HTMLButtonElement>(
      '[data-testid="nav-workbench"]',
    )
    if (homeNav) {
      await act(async () => {
        homeNav.click()
      })
      await flushUi(5)
    }

    const putResumeCalls = mock.calls.filter(
      (c) => c.method === "PUT" && c.path.includes("/resume-record"),
    )
    expect(putResumeCalls).toHaveLength(0)
  })

  it("cancels stale in-flight resume sync callbacks on rapid project switch and auth revocation", async () => {
    let generation = 1
    let readOnly = false
    let persistedRecords: WorkspaceResumeRecord[] = []
    let releaseFirstPut!: () => void
    let putCount = 0

    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://127.0.0.1:43255",
      )
      putCount += 1
      const currentPut = putCount
      const signal = init?.signal
      if (currentPut === 1) {
        await new Promise<void>((resolve, reject) => {
          releaseFirstPut = resolve
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"))
          })
        })
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      const projectId = url.pathname.split("/")[5] ?? "proj-a"
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "projects.saveResumeRecord",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-b3-studio",
            actorId: "tester",
            projectId,
            volumeRef: body.volumeRef,
            segmentationRef: null,
            draftId: null,
            draftHeadRevision: null,
            draftStatus: null,
            activeModuleId: body.activeModuleId ?? null,
            viewportState: body.viewportState ?? null,
            linkedMeshRefs: [],
            linkedMeasurementRefs: [],
            latestSegmentationRevision: null,
            revisionStale: false,
            updatedAt: TIME_NEW,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    const client = createClient({
      baseUrl: "http://127.0.0.1:43255",
      workspaceId: "ws-b3-studio",
      token: "tok-studio-sync-test",
      fetch: fetchImpl,
    })

    const sync = new StudioResumeSyncController({
      debounceMs: 10,
      getClient: () => client,
      isReadOnly: () => readOnly,
      getGeneration: () => generation,
      onPersisted: (rec) => {
        persistedRecords.push(rec)
      },
    })

    const baseViewport = {
      layout: "mpr" as const,
      show3DPanel: true,
      activePlane: "axial" as const,
      crosshairVoxel: [2, 2, 2] as [number, number, number],
      zoom: 1,
      pan: [0, 0] as [number, number],
      windowWidth: 150,
      windowLevel: 30,
      showOverlay: true,
      selectedSegmentId: null,
      camera3D: null,
      segmentAppearance: [],
    }

    // 1. Schedule Project A write & flush -> PUT #1 is now in-flight
    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-a",
      volumeRef: { id: "vol-a", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "layers",
      viewportState: baseViewport,
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    const inflightA = sync.flush()

    // 2. Rapidly switch to Project B -> aborts PUT #1 & sends PUT #2
    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-b",
      volumeRef: { id: "vol-b", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "analysis",
      viewportState: baseViewport,
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    await sync.flush()
    releaseFirstPut?.()
    await inflightA

    // Only Project B persisted; stale Project A was aborted and never clobbered state!
    expect(persistedRecords).toHaveLength(1)
    expect(persistedRecords[0]!.projectId).toBe("proj-b")

    // 3. Auth revocation bumps generation & cancels pending writes -> ZERO further callbacks!
    persistedRecords = []
    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-c",
      volumeRef: { id: "vol-c", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "drafts",
      viewportState: baseViewport,
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    generation += 1
    sync.cancelAll()
    await sync.flush()
    await new Promise((r) => setTimeout(r, 30))
    expect(persistedRecords).toHaveLength(0)

    // 4. Read-only mode blocks scheduling completely
    readOnly = true
    const beforeCalls = putCount
    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-ro",
      volumeRef: { id: "vol-ro", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "layers",
      viewportState: baseViewport,
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    await sync.flush()
    expect(putCount).toBe(beforeCalls)
  })
})
