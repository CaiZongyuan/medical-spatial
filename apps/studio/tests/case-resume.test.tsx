// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  type CasePackageSummary,
  type ProjectCaseOrigin,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
  SPATIAL_RECONSTRUCT_ISOVALUE,
  SPATIAL_VOLUME_ALGORITHM_ID,
  SPATIAL_VOLUME_ALGORITHM_VERSION,
  SPATIAL_VOLUME_DEFINITION,
  SPATIAL_VOLUME_TOLERANCE_MM3,
  type WorkspaceResumeRecord,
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
  extraSegmentations?: Array<{
    id: string
    name: string
    latestRevision: number
  }>
  measurements?: Array<{
    id: string
    revision: number
    sourceSegmentation: { id: string; revision: number }
    segmentId: string
    segmentNumber: number
    label: string
    voxelCount: number
    volumeMl: number
  }>
  meshes?: Array<{
    id: string
    revision: number
    sourceSegmentation: { id: string; revision: number }
    segmentId: string
    segmentNumber: number
    label: string
    triangleCount: number
    sourceMaskVolumeMl: number
  }>
  entrySceneRef?: { id: string; revision: number } | null
  entrySceneViewport?: {
    windowWidth: number
    windowLevel: number
    crosshairVoxel: [number, number, number]
    selectedSegmentId: string | null
  }
  drafts?: Array<{
    draftId: string
    artifactId: string
    baseRevision: number
    headRevision: number
    status: "open" | "submitted" | "closed"
  }>
}

function simulateCanvasStroke(canvas: HTMLCanvasElement) {
  canvas.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: 500,
      height: 400,
      right: 500,
      bottom: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect
  canvas.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      pointerId: 1,
      clientX: 220,
      clientY: 200,
    }),
  )
  canvas.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      button: 0,
      buttons: 1,
      pointerId: 1,
      clientX: 250,
      clientY: 210,
    }),
  )
  canvas.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      button: 0,
      pointerId: 1,
      clientX: 250,
      clientY: 210,
    }),
  )
}

function createStudioB3MockFetch(options: {
  workspaceId?: string
  projects: MockStudioProject[]
  resumeRecords?: WorkspaceResumeRecord[]
  casePackages?: CasePackageSummary[]
  unreadableRevisions?: ReadonlyMap<string, number>
  onGetCasePackage?: (
    caseId: string,
    version: string,
    callCount: number,
  ) => CasePackageSummary | null | undefined
  onPrepareCasePackage?: (
    caseId: string,
    version: string,
  ) => CasePackageSummary | null | undefined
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
  let getCasePackageCalls = 0
  let createdDraftSeq = 0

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

    const getCaseMatch = /^\/v1\/case-packages\/([^/]+)\/([^/]+)$/.exec(url.pathname)
    if (method === "GET" && getCaseMatch) {
      getCasePackageCalls += 1
      const cId = decodeURIComponent(getCaseMatch[1])
      const cVer = decodeURIComponent(getCaseMatch[2])
      const basePkg =
        options.onGetCasePackage?.(cId, cVer, getCasePackageCalls) ??
        casePackages.find((c) => c.caseId === cId && c.caseVersion === cVer)
      if (!basePkg) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Not found", retryable: false } },
          404,
        )
      }
      return json({
        ok: true,
        operationId: "casePackages.get",
        data: {
          ...basePkg,
          publishedAvailable: basePkg.cacheStatus === "ready",
          licenseNoticeText: "CC BY 4.0",
          initialDisplayScene: {
            schemaVersion: 1,
            originCategory: "initial-display-scene",
            name: "Initial Scene",
            layout: "mpr",
            show3DPanel: true,
            windowWidth: 150,
            windowLevel: 30,
            crosshairVoxel: [4, 4, 8],
            camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
            segmentAppearance: [
              { segmentNumber: 5, segmentLabel: "Tumor_1", visible: true, opacity: 0.65 },
            ],
          },
        },
      })
    }

    const prepCaseMatch = /^\/v1\/case-packages\/([^/]+)\/([^/]+)\/prepare$/.exec(
      url.pathname,
    )
    if (method === "POST" && prepCaseMatch) {
      const cId = decodeURIComponent(prepCaseMatch[1])
      const cVer = decodeURIComponent(prepCaseMatch[2])
      const basePkg =
        options.onPrepareCasePackage?.(cId, cVer) ??
        casePackages.find((c) => c.caseId === cId && c.caseVersion === cVer)
      if (!basePkg) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Not found", retryable: false } },
          404,
        )
      }
      return json({
        ok: true,
        operationId: "casePackages.prepare",
        data: {
          schemaVersion: 1,
          action: "prepare",
          accepted: true,
          casePackage: {
            ...basePkg,
            publishedAvailable: basePkg.cacheStatus === "ready",
            licenseNoticeText: "CC BY 4.0",
            initialDisplayScene: {
              schemaVersion: 1,
              originCategory: "initial-display-scene",
              name: "Initial Scene",
              layout: "mpr",
              show3DPanel: true,
              windowWidth: 150,
              windowLevel: 30,
              crosshairVoxel: [4, 4, 8],
              camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
              segmentAppearance: [
                { segmentNumber: 5, segmentLabel: "Tumor_1", visible: true, opacity: 0.65 },
              ],
            },
          },
        },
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
            entrySceneRef: p.entrySceneRef ?? null,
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
      for (const extraSeg of proj.extraSegmentations ?? []) {
        artifacts.push({
          schemaVersion: 1,
          artifact: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: extraSeg.id,
            kind: "segmentation",
            name: extraSeg.name,
            latestRevision: extraSeg.latestRevision,
            approvedRevision: null,
            createdAt: TIME_OLD,
            updatedAt: proj.updatedAt ?? TIME_OLD,
          },
          pinnedRef: { id: extraSeg.id, revision: extraSeg.latestRevision },
          latestContentSha256: MOCK_SHA,
          sources: proj.volumeId ? [{ id: proj.volumeId, revision: 1 }] : [],
          assets: [],
          provenance: {
            operationId: "segmentation.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: MOCK_SHA,
            actorId: "tester",
            createdAt: TIME_OLD,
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
          entrySceneRef: proj.entrySceneRef ?? null,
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

    if (method === "POST" && url.pathname === "/v1/operations/scene.inspect") {
      const projectId = String(parsedBody?.projectId ?? "")
      const proj = projects.find((p) => p.projectId === projectId)
      const sceneRef = (parsedBody?.input as { scene?: { id: string; revision: number } } | undefined)?.scene ?? {
        id: "scene-entry-1",
        revision: 1,
      }
      // Small async delay to simulate real scene.inspect latency for C3 race testing!
      await new Promise((r) => setTimeout(r, 40))
      const vp = proj?.entrySceneViewport ?? {
        windowWidth: 150,
        windowLevel: 30,
        crosshairVoxel: [3, 4, 11] as [number, number, number],
        selectedSegmentId: "seg-tumor-1",
      }
      return json({
        ok: true,
        operationId: "scene.inspect",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId,
          scene: sceneRef,
          contentSha256: MOCK_SHA,
          name: "Initial Display Scene",
          description: "Preset scene",
          volumeRef: { id: proj?.volumeId ?? "vol-1", revision: 1 },
          segmentationRef: proj?.segmentationId
            ? { id: proj.segmentationId, revision: proj.segmentationLatestRevision ?? 1 }
            : null,
          meshRefs: [],
          measurementRefs: [],
          draftId: null,
          viewport: {
            layout: "mpr",
            show3DPanel: true,
            activePlane: "axial",
            crosshairVoxel: vp.crosshairVoxel,
            zoom: 1,
            pan: [0, 0],
            windowWidth: vp.windowWidth,
            windowLevel: vp.windowLevel,
            showOverlay: true,
            selectedSegmentId: vp.selectedSegmentId,
            camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
            segmentAppearance: [
              { segmentId: "seg-tumor-1", visible: true, opacity: 0.65 },
            ],
          },
          pinnedDigests: {
            volumeContentSha256: MOCK_SHA,
            segmentationContentSha256: proj?.segmentationId ? MOCK_SHA : null,
            segmentationLogicalDigestSha256: proj?.segmentationId ? MOCK_SHA : null,
          },
          isHistorical: false,
          latestSegmentationRevision: proj?.segmentationId
            ? (proj.segmentationLatestRevision ?? 1)
            : null,
          latestVolumeRevision: 1,
          medicalDigestUnchanged: true,
          savedAt: TIME_NEW,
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

    if (method === "POST" && url.pathname === "/v1/operations/draft.create") {
      const projectId = String(parsedBody?.projectId ?? "")
      const proj = projects.find((p) => p.projectId === projectId)
      const inp = (parsedBody?.input as { base: { id: string; revision: number } })
      createdDraftSeq += 1
      const newDraft = {
        draftId: `draft-created-${createdDraftSeq}`,
        artifactId: inp.base.id,
        baseRevision: inp.base.revision,
        headRevision: inp.base.revision,
        status: "open" as const,
      }
      if (proj) {
        proj.drafts = [...(proj.drafts ?? []), newDraft]
      }
      return json({
        ok: true,
        operationId: "draft.create",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId,
          draft: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            draftId: newDraft.draftId,
            artifactId: newDraft.artifactId,
            base: { id: newDraft.artifactId, revision: newDraft.baseRevision },
            baseApproved: null,
            head: { id: newDraft.artifactId, revision: newDraft.headRevision },
            authorId: "tester",
            status: "open",
            createdAt: TIME_NEW,
            updatedAt: TIME_NEW,
          },
        },
      })
    }

    if (method === "POST" && url.pathname === "/v1/operations/annotation.applyStroke") {
      const projectId = String(parsedBody?.projectId ?? "")
      const proj = projects.find((p) => p.projectId === projectId)
      const inp = parsedBody?.input as {
        draftId: string
        expectedHead: { id: string; revision: number }
        segmentId: string
        operation: "paint" | "erase"
        plane?: string
        sliceIndex?: number
        radiusMm?: number
        commandId?: string
      }
      const nextHead = {
        id: inp.expectedHead.id,
        revision: inp.expectedHead.revision + 1,
      }
      const matchedDraft = proj?.drafts?.find((d) => d.draftId === inp.draftId)
      if (matchedDraft) {
        matchedDraft.headRevision = nextHead.revision
      }
      if (proj && proj.segmentationId === inp.expectedHead.id) {
        proj.segmentationLatestRevision = Math.max(
          proj.segmentationLatestRevision ?? 1,
          nextHead.revision,
        )
      }
      return json({
        ok: true,
        operationId: "annotation.applyStroke",
        operationVersion: "1.0.0",
        replayed: false,
        receipt: {
          schemaVersion: 1,
          operationId: "op-stroke-1",
          operationName: "annotation.applyStroke",
          operationVersion: "1.0.0",
          workspaceId,
          projectId,
          actorId: "tester",
          idempotencyKey: String(parsedBody?.idempotencyKey ?? "stroke-key-1"),
          inputHash: MOCK_SHA,
          status: "succeeded",
          artifactRef: nextHead,
          result: null,
          error: null,
          replayed: false,
          createdAt: TIME_NEW,
          completedAt: TIME_NEW,
        },
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId,
          draftId: inp.draftId,
          commandId: String(inp.commandId ?? "cmd-1"),
          authorId: "tester",
          changed: true,
          noChange: false,
          previousHead: inp.expectedHead,
          head: nextHead,
          approvedHead: null,
          segmentId: inp.segmentId,
          addedVoxels: 10,
          removedVoxels: 0,
          netDeltaVoxels: 10,
          voxelCountBefore: 0,
          voxelCountAfter: 10,
          patch: {
            schemaVersion: 1,
            commandId: String(inp.commandId ?? "cmd-1"),
            draftId: inp.draftId,
            segmentId: inp.segmentId,
            operation: inp.operation,
            plane: inp.plane ?? "axial",
            sliceIndex: Number(inp.sliceIndex ?? 5),
            radiusMm: Number(inp.radiusMm ?? 6),
            unit: "mm",
            sourceRevision: inp.expectedHead,
            resultingRevision: nextHead,
            bboxIjk: [2, 6, 2, 6, 5, 6],
            beforeDigestSha256: MOCK_SHA,
            afterDigestSha256: MOCK_SHA,
            beforeObjectDigestSha256: MOCK_SHA,
            afterObjectDigestSha256: MOCK_SHA,
            changedSlices: [Number(inp.sliceIndex ?? 5)],
            recomputedSlices: [Number(inp.sliceIndex ?? 5)],
            encoding: "rle-xor",
            patchByteLength: 16,
            rleXorByteLength: 16,
            bitmapXorByteLength: 32,
            patchAssetRef: null,
            addedVoxels: 10,
            removedVoxels: 0,
            netDeltaVoxels: 10,
            voxelCountBefore: 0,
            voxelCountAfter: 10,
            noChange: false,
            authoritativeAppliedOnce: true,
            clientPatchSuperseded: false,
            inputDigestSha256: MOCK_SHA,
            roiIjk: null,
            actorId: "tester",
            createdAt: TIME_NEW,
          },
          contentDigestSha256: MOCK_SHA,
          segmentationLogicalDigestSha256: MOCK_SHA,
          sources: [inp.expectedHead],
          recomputedSlices: [Number(inp.sliceIndex ?? 5)],
        },
      })
    }

    if (method === "POST" && url.pathname === "/v1/operations/segmentation.readMask") {
      const projectId = String(parsedBody?.projectId ?? "")
      const inp = parsedBody?.input as {
        segmentation: { id: string; revision: number }
        segmentId: string
      }
      return json({
        ok: true,
        operationId: "segmentation.readMask",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId,
          segmentation: inp.segmentation,
          segmentId: inp.segmentId,
          segmentNumber: 5,
          label: "Tumor_1",
          roiIjk: [0, 8, 0, 8, 0, 1],
          dimensionsXYZ: [8, 8, 1],
          encoding: "u8-base64",
          rowStrideBytes: 8,
          empty: true,
          nonEmptyVoxelCount: 0,
          byteLength: 0,
          dataBase64: "",
          logicalMaskSha256: MOCK_SHA,
          regularGrid: makeGrid(20),
        },
      })
    }

    if (method === "POST" && url.pathname === "/v1/operations/spatial.inspectMesh") {
      const projectId = String(parsedBody?.projectId ?? "")
      const proj = projects.find((p) => p.projectId === projectId)
      const meshRef = (parsedBody?.input as { mesh?: { id: string; revision: number } } | undefined)?.mesh
      const found = proj?.meshes?.find(
        (m) => m.id === meshRef?.id && m.revision === meshRef?.revision,
      )
      if (!found) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Mesh not found", retryable: false } },
          404,
        )
      }
      const meshGrid = makeGrid(proj?.nz ?? 20)
      return json({
        ok: true,
        operationId: "spatial.inspectMesh",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId,
          mesh: { id: found.id, revision: found.revision },
          name: `${found.label} Surface`,
          contentSha256: MOCK_SHA,
          isHistorical: true,
          latestSourceRevision: proj?.segmentationLatestRevision ?? 3,
          meshRole: "formal",
          sourceSegmentation: found.sourceSegmentation,
          sourceSegmentationContentSha256: MOCK_SHA,
          sourceSegmentationLogicalDigestSha256: MOCK_SHA,
          sourceLogicalMaskSha256: MOCK_SHA,
          segmentId: found.segmentId,
          segmentNumber: found.segmentNumber,
          label: found.label,
          frameId: "frame-b3-studio",
          unit: "mm",
          coordinateSystem: "LPS",
          grid: meshGrid,
          algorithmId: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
          algorithmVersion: "1.0.0",
          vtkVersion: "9.3.0",
          isovalue: SPATIAL_RECONSTRUCT_ISOVALUE,
          boundaryPadVoxels: SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
          parameters: {
            smoothingIterations: 0,
            smoothingPassBand: 0.1,
            decimationTargetReduction: 0,
          },
          cacheKeySha256: MOCK_SHA,
          isEmpty: false,
          vertexCount: 120,
          triangleCount: found.triangleCount,
          rawDegenerateTriangleCount: 0,
          degenerateTriangleCount: 0,
          boundsLPS: [-2, 2, -2, 2, -2, 2],
          cropGeometry: null,
          surfaceAreaMm2: 120,
          meshEnclosedVolumeMm3: found.sourceMaskVolumeMl * 1000,
          sourceMaskVoxelCount: 1000,
          sourceMaskVolumeMm3: found.sourceMaskVolumeMl * 1000,
          sourceMaskVolumeMl: found.sourceMaskVolumeMl,
          volumeMeasurementNote: "mask-voxel-count",
          surfaceSha256: MOCK_SHA,
          vtpAssetRef: null,
          binaryGeometryAssetRef: null,
          jobId: "job-mesh-1",
          computedAt: TIME_OLD,
        },
      })
    }

    if (method === "GET" && url.pathname === "/v1/artifacts") {
      const projectId = url.searchParams.get("projectId") ?? ""
      const kind = url.searchParams.get("kind") ?? ""
      const proj = projects.find((p) => p.projectId === projectId)
      const items: unknown[] = []
      if (proj && kind === "measurement") {
        for (const m of proj.measurements ?? []) {
          items.push({
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: m.id,
            kind: "measurement",
            name: `${m.label} Volume`,
            latestRevision: m.revision,
            approvedRevision: null,
            createdAt: TIME_OLD,
            updatedAt: TIME_OLD,
          })
        }
      } else if (proj && kind === "mesh") {
        for (const m of proj.meshes ?? []) {
          items.push({
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: m.id,
            kind: "mesh",
            name: `${m.label} Surface`,
            latestRevision: m.revision,
            approvedRevision: null,
            createdAt: TIME_OLD,
            updatedAt: TIME_OLD,
          })
        }
      }
      return json({
        ok: true,
        operationId: "artifacts.list",
        data: {
          schemaVersion: 1,
          workspaceId,
          items,
          totalCount: items.length,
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
      const blockedStatus = options.unreadableRevisions?.get(`${artifactId}@${rev}`)
      if (blockedStatus) {
        return json(
          {
            ok: false,
            error: {
              code: blockedStatus === 403 ? "PERMISSION_DENIED" : "RESOURCE_NOT_FOUND",
              message: `Revision ${artifactId}@${rev} unreadable (${blockedStatus}).`,
              retryable: false,
            },
          },
          blockedStatus,
        )
      }
      const proj = projects.find((p) => p.projectId === projectId)
      if (!proj) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Not found", retryable: false } },
          404,
        )
      }
      const matchedMeas = proj.measurements?.find(
        (m) => m.id === artifactId && m.revision === rev,
      )
      if (matchedMeas) {
        const measGrid = makeGrid(proj.nz ?? 20)
        const measPayload = {
          schemaVersion: 1,
          kind: "measurement",
          measurementKind: "spatial.volume",
          sourceSegmentation: matchedMeas.sourceSegmentation,
          sourceSegmentationContentSha256: MOCK_SHA,
          sourceSegmentationLogicalDigestSha256: MOCK_SHA,
          grid: measGrid,
          algorithmId: SPATIAL_VOLUME_ALGORITHM_ID,
          algorithmVersion: SPATIAL_VOLUME_ALGORITHM_VERSION,
          definition: SPATIAL_VOLUME_DEFINITION,
          toleranceMm3: SPATIAL_VOLUME_TOLERANCE_MM3,
          overlapPolicy: "independent-per-segment",
          affineDeterminant: 1.5,
          voxelVolumeMm3: 1.5,
          totalMeasuredSegments: 1,
          computedAt: TIME_OLD,
          segments: [
            {
              segmentId: matchedMeas.segmentId,
              segmentNumber: matchedMeas.segmentNumber,
              label: matchedMeas.label,
              voxelCount: matchedMeas.voxelCount,
              voxelVolumeMm3: 1.5,
              affineDeterminant: 1.5,
              volumeMm3: matchedMeas.volumeMl * 1000,
              volumeMl: matchedMeas.volumeMl,
              bboxIjk: null,
              isEmpty: matchedMeas.voxelCount === 0,
              sourceCheckpointAssetId: null,
              sourceLogicalMaskSha256: MOCK_SHA,
            },
          ],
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
              kind: "measurement",
              name: `${matchedMeas.label} Volume`,
              latestRevision: rev,
              approvedRevision: null,
              createdAt: TIME_OLD,
              updatedAt: TIME_OLD,
            },
            revision: {
              schemaVersion: 1,
              workspaceId,
              projectId,
              id: artifactId,
              revision: rev,
              kind: "measurement",
              name: `${matchedMeas.label} Volume`,
              parentRevision: null,
              restoredFrom: null,
              sources: [matchedMeas.sourceSegmentation],
              assets: [],
              assetBindings: [],
              provenance: {
                operationId: "spatial.volume",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: MOCK_SHA,
                actorId: "tester",
                createdAt: TIME_OLD,
              },
              payload: measPayload,
              contentSha256: MOCK_SHA,
            },
            assets: [],
            sources: [matchedMeas.sourceSegmentation],
            provenance: {
              operationId: "spatial.volume",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: MOCK_SHA,
              actorId: "tester",
              createdAt: TIME_OLD,
            },
            payload: measPayload,
          },
        })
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

      const extraSegMatch = proj.extraSegmentations?.find(
        (s) => s.id === artifactId,
      )
      if (artifactId === proj.segmentationId || extraSegMatch) {
        const segDisplayName = extraSegMatch?.name ?? "Reference SEG"
        const segLatestRev =
          extraSegMatch?.latestRevision ?? proj.segmentationLatestRevision ?? rev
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
              name: segDisplayName,
              latestRevision: segLatestRev,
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
              name: segDisplayName,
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

async function flushUi(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 0))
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

  it(
    "shows completed steps, sanitized error, and '继续准备' CTA for failed partial setup and resumes with original creationRequestKey + resumeProjectId",
    async () => {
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
    // A4: Chooser labels incomplete setup rows with "继续准备" instead of "继续"
    const chooserContinueBtn = container!.querySelector(
      '[data-testid="case-chooser-continue-proj-partial"]',
    )
    expect(chooserContinueBtn?.getAttribute("data-incomplete-setup")).toBe("true")
    expect(chooserContinueBtn?.textContent).toContain("继续准备")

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
  }, 15_000)

  it(
    "resumes cross-port with empty localStorage using authoritative Core resume-records and displays calm notice for non-open draft",
    async () => {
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

    // Click primary CTA "继续研究" -> enters study restoring slice 12, W150/L30, zoom 150%,
    // activeModuleId "analysis" (auto-expanded inspector!), selected segment & non-open draft notice
    const primaryCta = container!.querySelector<HTMLButtonElement>(
      '[data-testid="directory-primary-cta"]',
    )
    await act(async () => {
      primaryCta!.click()
    })
    await flushUi(10)

    const studyView = container!.querySelector('[data-testid="study-workspace-view"]')
    expect(studyView).not.toBeNull()
    expect(studyView?.getAttribute("data-inspector-collapsed")).toBe("false")

    // Restored slice (0-based 12 -> 1-based 13 / 20), zoom 150%, activeModuleId "analysis"
    expect(
      container!.querySelector('[data-testid="slice-indicator"]')?.textContent,
    ).toContain("13 / 20")
    expect(
      container!.querySelector('[data-testid="zoom-readout"]')?.textContent,
    ).toContain("150%")
    expect(
      container!
        .querySelector('[data-testid="inspector-rail-tab-analysis"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true")

    // Switch to layers tab to verify restored selectedSegmentId & liver narrow W150/L30 preset
    const layersTabBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-rail-tab-layers"]',
    )
    await act(async () => {
      layersTabBtn!.click()
    })
    await flushUi(3)
    expect(
      container!
        .querySelector('[data-testid="segment-row-seg-tumor-1"]')
        ?.getAttribute("data-selected"),
    ).toBe("true")
    // Verify W150/L30 was restored (not default W400/L40) via emitted PUT snapshot or toolbar preset
    await act(async () => {
      await new Promise((r) => setTimeout(r, 420))
    })
    const putCalls = mock.calls.filter(
      (c) => c.method === "PUT" && c.path.includes("/resume-record"),
    )
    const lastPutBody = putCalls[putCalls.length - 1]?.body as
      | { viewportState?: { windowWidth?: number; windowLevel?: number; zoom?: number; crosshairVoxel?: number[]; selectedSegmentId?: string } }
      | undefined
    expect(lastPutBody?.viewportState?.windowWidth).toBe(150)
    expect(lastPutBody?.viewportState?.windowLevel).toBe(30)
    expect(lastPutBody?.viewportState?.zoom).toBe(1.5)
    expect(lastPutBody?.viewportState?.crosshairVoxel?.[2]).toBe(12)
    expect(lastPutBody?.viewportState?.selectedSegmentId).toBe("seg-tumor-1")

    const draftNotice = container!.querySelector(
      '[data-testid="resume-draft-status-notice"]',
    )
    expect(draftNotice).not.toBeNull()
    expect(draftNotice?.getAttribute("data-draft-status")).toBe("submitted")
    expect(draftNotice?.textContent).toContain("draft-submitted-1")
    expect(draftNotice?.textContent).toContain("已提交审核")
  }, 15_000)

  it(
    "handles missing activeModuleId with calm notice, falls back to layers, and does NOT persist unknown module ID back",
    async () => {
    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-mod",
          name: "Missing Module Study",
          updatedAt: TIME_NEW,
          volumeId: "vol-mod",
          volumeName: "CT Mod",
          nz: 6,
          segmentationId: "seg-mod",
          segmentationLatestRevision: 1,
        },
      ],
      resumeRecords: [
        {
          schemaVersion: 1,
          workspaceId: "ws-b3-studio",
          actorId: "tester",
          projectId: "proj-mod",
          volumeRef: { id: "vol-mod", revision: 1 },
          segmentationRef: { id: "seg-mod", revision: 1 },
          draftId: null,
          draftHeadRevision: null,
          draftStatus: null,
          activeModuleId: "legacy-removed-plugin-v0",
          viewportState: {
            layout: "mpr",
            show3DPanel: false,
            activePlane: "axial",
            crosshairVoxel: [4, 4, 3],
            zoom: 1,
            pan: [0, 0],
            windowWidth: 150,
            windowLevel: 30,
            showOverlay: true,
            selectedSegmentId: "seg-tumor-1",
            camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
            segmentAppearance: [],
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

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')!
        .click()
    })
    await flushUi(8)

    const missingNotice = container!.querySelector(
      '[data-testid="resume-missing-module-notice"]',
    )
    expect(missingNotice).not.toBeNull()
    expect(missingNotice?.getAttribute("data-missing-module-id")).toBe(
      "legacy-removed-plugin-v0",
    )

    // Wait past debounce interval -> PUT resume-record MUST persist "layers", NEVER the unknown module ID!
    await act(async () => {
      await new Promise((r) => setTimeout(r, 420))
    })
    const putCalls = mock.calls.filter(
      (c) => c.method === "PUT" && c.path.includes("/resume-record"),
    )
    expect(putCalls.length).toBeGreaterThan(0)
    for (const call of putCalls) {
      expect((call.body as { activeModuleId?: string }).activeModuleId).toBe(
        "layers",
      )
    }
  }, 15_000)

  it(
    "keeps effectiveSegRef live after non-stale resume (layer switches & draft brush edits advance cleanly)",
    async () => {
    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-live",
          name: "Post-Resume Live Edit Study",
          updatedAt: TIME_NEW,
          volumeId: "vol-live",
          volumeName: "CT Live",
          nz: 6,
          segmentationId: "seg-primary",
          segmentationLatestRevision: 1,
          extraSegmentations: [
            { id: "seg-secondary", name: "AI Liver SEG", latestRevision: 1 },
          ],
          drafts: [
            {
              draftId: "draft-live-1",
              artifactId: "seg-primary",
              baseRevision: 1,
              headRevision: 1,
              status: "open",
            },
          ],
        },
      ],
      resumeRecords: [
        {
          schemaVersion: 1,
          workspaceId: "ws-b3-studio",
          actorId: "tester",
          projectId: "proj-live",
          volumeRef: { id: "vol-live", revision: 1 },
          segmentationRef: { id: "seg-primary", revision: 1 },
          draftId: "draft-live-1",
          draftHeadRevision: 1,
          draftStatus: "open",
          activeModuleId: "layers",
          viewportState: {
            layout: "refine",
            show3DPanel: false,
            activePlane: "axial",
            crosshairVoxel: [4, 4, 5],
            zoom: 1,
            pan: [0, 0],
            windowWidth: 150,
            windowLevel: 30,
            showOverlay: true,
            selectedSegmentId: "seg-tumor-1",
            camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
            segmentAppearance: [],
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

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')!
        .click()
    })
    await flushUi(10)

    // Open inspector
    const toggleBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="study-inspector-toggle-btn"]',
    )
    if (toggleBtn) {
      await act(async () => {
        toggleBtn.click()
      })
      await flushUi(3)
    }

    expect(
      container!.querySelector('[data-testid="inspector-seg-ref"]')?.textContent,
    ).toContain("seg-primary@1")

    // 1. Apply a real brush stroke on non-stale resumed study -> head MUST advance to seg-primary@2 (NOT frozen at @1!)
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="tool-brush-btn"]')!
        .click()
    })
    await flushUi(3)
    const canvas = container!.querySelector<HTMLCanvasElement>(
      '[data-testid="axial-slice-canvas"]',
    )
    expect(canvas).not.toBeNull()
    await act(async () => {
      simulateCanvasStroke(canvas!)
    })
    await flushUi(10)

    expect(
      mock.calls.some(
        (c) =>
          c.method === "POST" && c.path === "/v1/operations/annotation.applyStroke",
      ),
    ).toBe(true)
    expect(
      container!.querySelector('[data-testid="inspector-seg-ref"]')?.textContent,
    ).toContain("seg-primary@2")

    // 2. Switch layer via inspector-seg-selector to seg-secondary -> ref MUST update cleanly!
    const segSelector = container!.querySelector<HTMLSelectElement>(
      '[data-testid="inspector-seg-selector"]',
    )
    expect(segSelector).not.toBeNull()
    await act(async () => {
      // Also clear active draft selection or verify seg selector updates activeSeg
      segSelector!.value = "seg-secondary"
      segSelector!.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await flushUi(5)
    expect(segSelector!.value).toBe("seg-secondary")
  }, 15_000)

  it(
    "surfaces draftHeadRevision mismatch warning (@2 vs live open draft head @3) without silently binding @3 until switched",
    async () => {
    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-mismatch",
          name: "Draft Head Mismatch Study",
          updatedAt: TIME_NEW,
          volumeId: "vol-mis",
          volumeName: "CT Mismatch",
          nz: 6,
          segmentationId: "seg-mis",
          segmentationLatestRevision: 3,
          drafts: [
            {
              draftId: "draft-open-mis",
              artifactId: "seg-mis",
              baseRevision: 1,
              headRevision: 3,
              status: "open",
            },
          ],
        },
      ],
      resumeRecords: [
        {
          schemaVersion: 1,
          workspaceId: "ws-b3-studio",
          actorId: "tester",
          projectId: "proj-mismatch",
          volumeRef: { id: "vol-mis", revision: 1 },
          segmentationRef: { id: "seg-mis", revision: 2 },
          draftId: "draft-open-mis",
          draftHeadRevision: 2,
          draftStatus: "open",
          activeModuleId: "layers",
          viewportState: {
            layout: "mpr",
            show3DPanel: false,
            activePlane: "axial",
            crosshairVoxel: [4, 4, 3],
            zoom: 1,
            pan: [0, 0],
            windowWidth: 150,
            windowLevel: 30,
            showOverlay: true,
            selectedSegmentId: "seg-tumor-1",
            camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
            segmentAppearance: [],
          },
          linkedMeshRefs: [],
          linkedMeasurementRefs: [],
          latestSegmentationRevision: 3,
          revisionStale: true,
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

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')!
        .click()
    })
    await flushUi(10)

    const mismatchNotice = container!.querySelector(
      '[data-testid="resume-draft-head-mismatch-notice"]',
    )
    expect(mismatchNotice).not.toBeNull()
    expect(mismatchNotice?.getAttribute("data-saved-head")).toBe("2")
    expect(mismatchNotice?.getAttribute("data-live-head")).toBe("3")

    // Must NOT silently bind @3 draft while viewing @2!
    const studyEl = container!.querySelector('[data-testid="study-workspace-view"]')
    expect(studyEl?.getAttribute("data-draft-id")).toBe("")
    expect(studyEl?.getAttribute("data-displayed-seg-ref")).toBe("seg-mis@2")

    // Click switch button -> switches cleanly to @3 and binds live draft-open-mis!
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="resume-draft-head-switch-btn"]')!
        .click()
    })
    await flushUi(6)

    expect(
      container!.querySelector('[data-testid="resume-draft-head-mismatch-notice"]'),
    ).toBeNull()
    expect(studyEl?.getAttribute("data-displayed-seg-ref")).toBe("seg-mis@3")
    expect(studyEl?.getAttribute("data-draft-id")).toBe("draft-open-mis")
  }, 15_000)

  it(
    "awaits downloading case package until ready and then automatically instantiates and opens the study",
    async () => {
    const downloadingPkg: CasePackageSummary = {
      ...makeCrlmCasePkg(),
      cacheStatus: "downloading",
      progress: {
        ...makeCrlmCasePkg().progress,
        verifiedFiles: 70,
        percent: 50,
      },
      associatedProjectCount: 0,
    }
    const readyPkg = { ...makeCrlmCasePkg(), associatedProjectCount: 0 }

    let readyReached = false
    const mock = createStudioB3MockFetch({
      projects: [],
      casePackages: [downloadingPkg],
      onGetCasePackage: (_caseId, _ver, callCount) => {
        if (callCount >= 2) {
          readyReached = true
          return readyPkg
        }
        return downloadingPkg
      },
      onInstantiate: (caseId, version, body) => {
        expect(readyReached).toBe(true)
        const origin: ProjectCaseOrigin = {
          schemaVersion: 1,
          workspaceId: "ws-b3-studio",
          projectId: "proj-auto-1",
          caseId,
          caseVersion: version,
          manifestSha256: MOCK_SHA,
          creationRequestKey: String(body.creationRequestKey),
          setupStatus: "ready",
          ctImportIdempotencyKey: "k:ct",
          segImportIdempotencyKey: "k:seg",
          sceneInitIdempotencyKey: "k:scene",
          studyRef: { id: "study-auto", revision: 1 },
          volumeRef: { id: "vol-auto", revision: 1 },
          segmentationRef: { id: "seg-auto", revision: 1 },
          sceneRef: { id: "scene-auto", revision: 1 },
          segmentNumberMap: { "5": "seg-tumor-1" },
          lastError: null,
          createdAt: TIME_NEW,
          updatedAt: TIME_NEW,
        }
        mock.projects.push({
          projectId: "proj-auto-1",
          name: String(body.projectName ?? "CRLM Auto"),
          caseOrigin: origin,
          volumeId: "vol-auto",
          volumeName: "CRLM Auto CT",
          segmentationId: "seg-auto",
          segmentationLatestRevision: 1,
        })
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "casePackages.instantiate",
            data: {
              schemaVersion: 1,
              workspaceId: "ws-b3-studio",
              projectId: "proj-auto-1",
              replayed: false,
              resumed: false,
              project: {
                schemaVersion: 1,
                workspaceId: "ws-b3-studio",
                projectId: "proj-auto-1",
                name: "CRLM Auto",
                caseOrigin: origin,
                createdAt: TIME_NEW,
                updatedAt: TIME_NEW,
              },
              caseOrigin: origin,
              studyRef: origin.studyRef,
              volumeRef: origin.volumeRef,
              segmentationRef: origin.segmentationRef,
              sceneRef: origin.sceneRef,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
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

    // Click "选择案例" while cacheStatus === "downloading"
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')!
        .click()
    })

    // Wait for polling transitions (2 * 200ms) + instantiate + workspace refresh
    await act(async () => {
      await new Promise((r) => setTimeout(r, 700))
    })
    await flushUi(8)

    expect(readyReached).toBe(true)
    expect(
      mock.calls.some(
        (c) =>
          c.method === "POST" &&
          c.path === "/v1/case-packages/default-case-crlm-ct-1005/1.0.0/instantiate",
      ),
    ).toBe(true)
    expect(
      container!.querySelector('[data-testid="study-workspace-view"]'),
    ).not.toBeNull()
  }, 15_000)

  it(
    "catches '继续准备' errors without unhandled rejections and reuses the same creationRequestKey on retry after transient start failure",
    async () => {
    const unhandledErrors: unknown[] = []
    const onUnhandled = (e: PromiseRejectionEvent) => {
      unhandledErrors.push(e.reason)
    }
    window.addEventListener("unhandledrejection", onUnhandled)

    try {
      // Part A: "继续准备" failure displays sanitized error and throws ZERO unhandled rejections
      const failedOrigin: ProjectCaseOrigin = {
        schemaVersion: 1,
        workspaceId: "ws-b3-studio",
        projectId: "proj-fail-resume",
        caseId: "default-case-crlm-ct-1005",
        caseVersion: "1.0.0",
        manifestSha256: MOCK_SHA,
        creationRequestKey: "req-fail-resume-1",
        setupStatus: "failed",
        ctImportIdempotencyKey: "req-fail-resume-1:import-ct",
        segImportIdempotencyKey: "req-fail-resume-1:import-seg",
        sceneInitIdempotencyKey: "req-fail-resume-1:init-scene",
        studyRef: { id: "study-f1", revision: 1 },
        volumeRef: { id: "vol-f1", revision: 1 },
        segmentationRef: null,
        sceneRef: null,
        segmentNumberMap: {},
        lastError: { code: "WORKER_FAILED", message: "SEG 导入中断" },
        createdAt: TIME_OLD,
        updatedAt: TIME_NEW,
      }

      const mockFailResume = createStudioB3MockFetch({
        projects: [
          {
            projectId: "proj-fail-resume",
            name: "Failed Setup Study",
            caseOrigin: failedOrigin,
            volumeId: "vol-f1",
          },
        ],
        onInstantiate: () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: {
                code: "WORKER_FAILED",
                message: "Worker failed reading C:\\Users\\secret\\seg.dcm",
                retryable: true,
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
      })

      await act(async () => {
        root!.render(
          <App
            apiBaseUrl="http://127.0.0.1:43255"
            initialWorkspaceId="ws-b3-studio"
            initialToken="tok-studio-b3-test"
            fetchImpl={mockFailResume.fetchImpl}
          />,
        )
      })
      await flushUi()

      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>(
            '[data-testid="directory-project-resume-setup-proj-fail-resume"]',
          )!
          .click()
      })
      await flushUi(8)

      const errBanner = container!.querySelector(
        '[data-testid="project-resume-setup-error"]',
      )
      expect(errBanner).not.toBeNull()
      expect(errBanner!.textContent).not.toContain("C:\\Users\\secret")
      expect(unhandledErrors).toHaveLength(0)

      // Part B: Retry after transient failure on fresh case reuses EXACT SAME creationRequestKey
      await act(async () => {
        root!.unmount()
      })
      window.localStorage.clear()
      root = createRoot(container!)

      const observedKeys: string[] = []
      let attempt = 0
      const mockRetryKey = createStudioB3MockFetch({
        projects: [],
        casePackages: [{ ...makeCrlmCasePkg(), associatedProjectCount: 0 }],
        onInstantiate: (caseId, version, body) => {
          attempt += 1
          const key = String(body.creationRequestKey)
          observedKeys.push(key)
          if (attempt === 1) {
            return new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: "WORKER_UNAVAILABLE",
                  message: "Transient worker restart",
                  retryable: true,
                },
              }),
              { status: 503, headers: { "content-type": "application/json" } },
            )
          }
          const origin: ProjectCaseOrigin = {
            schemaVersion: 1,
            workspaceId: "ws-b3-studio",
            projectId: "proj-retry-ok",
            caseId,
            caseVersion: version,
            manifestSha256: MOCK_SHA,
            creationRequestKey: key,
            setupStatus: "ready",
            ctImportIdempotencyKey: `${key}:import-ct`,
            segImportIdempotencyKey: `${key}:import-seg`,
            sceneInitIdempotencyKey: `${key}:init-scene`,
            studyRef: { id: "study-r", revision: 1 },
            volumeRef: { id: "vol-r", revision: 1 },
            segmentationRef: { id: "seg-r", revision: 1 },
            sceneRef: { id: "scene-r", revision: 1 },
            segmentNumberMap: { "5": "seg-tumor-1" },
            lastError: null,
            createdAt: TIME_NEW,
            updatedAt: TIME_NEW,
          }
          mockRetryKey.projects.push({
            projectId: "proj-retry-ok",
            name: "Retry OK",
            caseOrigin: origin,
            volumeId: "vol-r",
            segmentationId: "seg-r",
            segmentationLatestRevision: 1,
          })
          return new Response(
            JSON.stringify({
              ok: true,
              operationId: "casePackages.instantiate",
              data: {
                schemaVersion: 1,
                workspaceId: "ws-b3-studio",
                projectId: "proj-retry-ok",
                replayed: false,
                resumed: false,
                project: {
                  schemaVersion: 1,
                  workspaceId: "ws-b3-studio",
                  projectId: "proj-retry-ok",
                  name: "Retry OK",
                  caseOrigin: origin,
                  createdAt: TIME_NEW,
                  updatedAt: TIME_NEW,
                },
                caseOrigin: origin,
                studyRef: origin.studyRef,
                volumeRef: origin.volumeRef,
                segmentationRef: origin.segmentationRef,
                sceneRef: origin.sceneRef,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        },
      })

      await act(async () => {
        root!.render(
          <App
            apiBaseUrl="http://127.0.0.1:43255"
            initialWorkspaceId="ws-b3-studio"
            initialToken="tok-studio-b3-test"
            fetchImpl={mockRetryKey.fetchImpl}
          />,
        )
      })
      await flushUi()

      // First click fails transiently with 503
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')!
          .click()
      })
      await flushUi(8)
      expect(observedKeys).toHaveLength(1)

      // Second click retries and MUST reuse the EXACT SAME creationRequestKey!
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')!
          .click()
      })
      await flushUi(10)
      expect(observedKeys).toHaveLength(2)
      expect(observedKeys[1]).toBe(observedKeys[0])
      expect(unhandledErrors).toHaveLength(0)
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled)
    }
  }, 15_000)

  it(
    "shows a calm return-to-directory notice when a resumed pinned revision is unreadable (403/404)",
    async () => {
    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-unreadable",
          name: "Unreadable Revision Study",
          updatedAt: TIME_NEW,
          volumeId: "vol-u",
          volumeName: "CT Unreadable",
          nz: 6,
          segmentationId: "seg-u",
          segmentationLatestRevision: 3,
        },
      ],
      unreadableRevisions: new Map([["seg-u@2", 404]]),
      resumeRecords: [
        {
          schemaVersion: 1,
          workspaceId: "ws-b3-studio",
          actorId: "tester",
          projectId: "proj-unreadable",
          volumeRef: { id: "vol-u", revision: 1 },
          segmentationRef: { id: "seg-u", revision: 2 },
          draftId: null,
          draftHeadRevision: null,
          draftStatus: null,
          activeModuleId: "layers",
          viewportState: {
            layout: "mpr",
            show3DPanel: false,
            activePlane: "axial",
            crosshairVoxel: [4, 4, 3],
            zoom: 1,
            pan: [0, 0],
            windowWidth: 150,
            windowLevel: 30,
            showOverlay: true,
            selectedSegmentId: "seg-tumor-1",
            camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
            segmentAppearance: [],
          },
          linkedMeshRefs: [],
          linkedMeasurementRefs: [],
          latestSegmentationRevision: 3,
          revisionStale: true,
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

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')!
        .click()
    })
    await flushUi(10)

    const notice = container!.querySelector(
      '[data-testid="resume-revision-unreadable-notice"]',
    )
    expect(notice).not.toBeNull()
    expect(notice?.getAttribute("data-http-status")).toBe("404")

    const returnDirBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="resume-unreadable-return-directory-btn"]',
    )
    expect(returnDirBtn).not.toBeNull()
    await act(async () => {
      returnDirBtn!.click()
    })
    await flushUi(5)
    expect(
      container!.querySelector('[data-testid="research-directory-view"]'),
    ).not.toBeNull()
  }, 15_000)

  it(
    "holds off initial resume PUT until initialEntrySceneRef finishes applying so default W400/L40 never overwrites W150/L30",
    async () => {
    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-entry-scene",
          name: "Fresh Entry Scene Study",
          updatedAt: TIME_NEW,
          volumeId: "vol-entry",
          volumeName: "CT Entry",
          nz: 20,
          segmentationId: "seg-entry",
          segmentationLatestRevision: 1,
          entrySceneRef: { id: "scene-entry-1", revision: 1 },
          entrySceneViewport: {
            windowWidth: 150,
            windowLevel: 30,
            crosshairVoxel: [3, 4, 11],
            selectedSegmentId: "seg-tumor-1",
          },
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

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="directory-primary-cta"]')!
        .click()
    })
    // Wait for delayed scene.inspect (80ms) + debounce (350ms)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 600))
    })
    await flushUi(5)

    const putCalls = mock.calls.filter(
      (c) => c.method === "PUT" && c.path.includes("/resume-record"),
    )
    expect(putCalls.length).toBeGreaterThan(0)
    // EVERY emitted resume PUT must carry W150/L30 from the entry scene, NEVER default W400/L40!
    for (const call of putCalls) {
      const vp = (call.body as { viewportState?: { windowWidth?: number; windowLevel?: number; crosshairVoxel?: number[] } }).viewportState
      expect(vp?.windowWidth).toBe(150)
      expect(vp?.windowLevel).toBe(30)
      expect(vp?.crosshairVoxel?.[2]).toBe(11)
    }
  }, 15_000)

  it(
    "opens stale @2 vs @3 resume at @2 first, supports 查看差异 and 切换到 @3 (tagging 历史版本), and supports 继续使用 @2",
    async () => {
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
            extraSegmentations: [
              { id: "seg-alt", name: "Alternative AI SEG", latestRevision: 1 },
            ],
            measurements: [
              {
                id: "meas-v2",
                revision: 1,
                sourceSegmentation: { id: "seg-stale", revision: 2 },
                segmentId: "seg-tumor-1",
                segmentNumber: 5,
                label: "Tumor_1",
                voxelCount: 1000,
                volumeMl: 1.5,
              },
            ],
            meshes: [
              {
                id: "mesh-v2",
                revision: 1,
                sourceSegmentation: { id: "seg-stale", revision: 2 },
                segmentId: "seg-tumor-1",
                segmentNumber: 5,
                label: "Tumor_1",
                triangleCount: 240,
                sourceMaskVolumeMl: 1.5,
              },
            ],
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

    // Switch to Quantitative 3D / Analysis tab -> verify hydrated @2 volume card preserves BOTH
    // volume-historical-badge (MS-31/MS-33 compatibility!) AND historical-revision-badge on mesh/strip!
    const analysisTabBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-rail-tab-analysis"]',
    )
    await act(async () => {
      analysisTabBtn!.click()
    })
    await flushUi(6)

    const volHistBadge = container!.querySelector(
      '[data-testid="volume-historical-badge"]',
    )
    expect(volHistBadge).not.toBeNull()
    expect(volHistBadge?.getAttribute("data-historical-revision")).toBe("true")
    expect(volHistBadge?.textContent).toContain("历史版本")

    const histBadges = container!.querySelectorAll(
      '[data-testid="historical-revision-badge"]',
    )
    expect(histBadges.length).toBeGreaterThanOrEqual(2)
    expect(histBadges[0]?.textContent).toContain("历史版本")

    // C1/HV-4: After clicking "切换到 @3", switching layers via inspector-seg-selector MUST NOT stay frozen at seg-stale@3!
    const layersTabBack = container!.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-rail-tab-layers"]',
    )
    await act(async () => {
      layersTabBack!.click()
    })
    await flushUi(3)
    const segSelectorA = container!.querySelector<HTMLSelectElement>(
      '[data-testid="inspector-seg-selector"]',
    )
    expect(segSelectorA).not.toBeNull()
    await act(async () => {
      segSelectorA!.value = "seg-alt"
      segSelectorA!.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await flushUi(4)
    expect(
      container!.querySelector('[data-testid="inspector-seg-ref"]')?.textContent,
    ).toContain("seg-alt@1")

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
  }, 15_000)

  it("never sends PUT .../resume-record when readOnly is true", async () => {
    const mock = createStudioB3MockFetch({
      projects: [
        {
          projectId: "proj-ro",
          name: "Read-Only Project",
          updatedAt: TIME_NEW,
          volumeId: "vol-ro",
          volumeName: "CT ReadOnly",
          nz: 6,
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
  }, 15_000)

  it("prevents debounce starvation, isolates per-study aborts, cancels stale slice PUT on quick revert, and respects auth revocation & readOnly", async () => {
    let generation = 1
    let readOnly = false
    let persistedRecords: WorkspaceResumeRecord[] = []
    const pendingResolvers: Array<{
      readonly projectId: string
      readonly slice: number
      readonly aborted: () => boolean
      readonly resolve: () => void
    }> = []
    let holdNextPuts = false
    let putCount = 0

    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://127.0.0.1:43255",
      )
      putCount += 1
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      const projectId = url.pathname.split("/")[5] ?? "proj-a"
      const vp = body.viewportState as { crosshairVoxel?: number[] } | undefined
      const slice = vp?.crosshairVoxel?.[2] ?? 0
      const signal = init?.signal
      if (holdNextPuts) {
        await new Promise<void>((resolve, reject) => {
          pendingResolvers.push({
            projectId,
            slice,
            aborted: () => Boolean(signal?.aborted),
            resolve,
          })
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"))
          })
        })
      }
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
      debounceMs: 30,
      getClient: () => client,
      isReadOnly: () => readOnly,
      getGeneration: () => generation,
      onPersisted: (rec) => {
        persistedRecords.push(rec)
      },
    })

    const makeViewport = (z: number) => ({
      layout: "mpr" as const,
      show3DPanel: true,
      activePlane: "axial" as const,
      crosshairVoxel: [2, 2, z] as [number, number, number],
      zoom: 1,
      pan: [0, 0] as [number, number],
      windowWidth: 150,
      windowLevel: 30,
      showOverlay: true,
      selectedSegmentId: null,
      camera3D: null,
      segmentAppearance: [],
    })

    // 1. Rapid identical re-renders MUST NOT starve the debounce timer!
    for (let i = 0; i < 6; i += 1) {
      sync.schedule({
        workspaceId: "ws-b3-studio",
        projectId: "proj-starve",
        volumeRef: { id: "vol-starve", revision: 1 },
        segmentationRef: null,
        draftId: null,
        draftHeadRevision: null,
        activeModuleId: "layers",
        viewportState: makeViewport(10),
        linkedMeshRefs: [],
        linkedMeasurementRefs: [],
      })
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(persistedRecords.some((r) => r.projectId === "proj-starve")).toBe(true)

    // 2. Cross-study switch: opening Study B MUST NOT abort Study A's flushed save!
    persistedRecords = []
    holdNextPuts = true
    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-a",
      volumeRef: { id: "vol-a", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "layers",
      viewportState: makeViewport(10),
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    const inflightA = sync.flush()

    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-b",
      volumeRef: { id: "vol-b", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "analysis",
      viewportState: makeViewport(4),
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    const inflightB = sync.flush()
    await new Promise((r) => setTimeout(r, 10))

    // Study A's in-flight request MUST NOT have been aborted by Study B!
    const reqA = pendingResolvers.find((p) => p.projectId === "proj-a")
    const reqB = pendingResolvers.find((p) => p.projectId === "proj-b")
    expect(reqA?.aborted()).toBe(false)
    expect(reqB?.aborted()).toBe(false)
    reqA?.resolve()
    reqB?.resolve()
    await Promise.all([inflightA, inflightB])
    expect(persistedRecords.map((r) => r.projectId).sort()).toEqual([
      "proj-a",
      "proj-b",
    ])

    // 3. Revert to previous slice (10) while newer slice (20) PUT is in-flight:
    //    slice 20 MUST be aborted and slice 10 MUST be sent & win!
    persistedRecords = []
    pendingResolvers.length = 0
    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-a",
      volumeRef: { id: "vol-a", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "layers",
      viewportState: makeViewport(20),
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    const inflightSlice20 = sync.flush()
    await new Promise((r) => setTimeout(r, 5))
    const req20 = pendingResolvers.find(
      (p) => p.projectId === "proj-a" && p.slice === 20,
    )
    expect(req20).toBeDefined()
    expect(req20!.aborted()).toBe(false)

    // User immediately reverts back to slice 10 (which matches lastSentFingerprint!)
    holdNextPuts = false
    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-a",
      volumeRef: { id: "vol-a", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "layers",
      viewportState: makeViewport(10),
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    expect(req20!.aborted()).toBe(true)
    await sync.flush()
    await inflightSlice20

    expect(persistedRecords).toHaveLength(1)
    expect(persistedRecords[0]!.viewportState?.crosshairVoxel[2]).toBe(10)

    // 4. Auth revocation bumps generation & cancels pending writes -> ZERO further callbacks!
    persistedRecords = []
    sync.schedule({
      workspaceId: "ws-b3-studio",
      projectId: "proj-c",
      volumeRef: { id: "vol-c", revision: 1 },
      segmentationRef: null,
      draftId: null,
      draftHeadRevision: null,
      activeModuleId: "drafts",
      viewportState: makeViewport(2),
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    generation += 1
    sync.cancelAll()
    await sync.flush()
    await new Promise((r) => setTimeout(r, 40))
    expect(persistedRecords).toHaveLength(0)

    // 5. Read-only mode blocks scheduling completely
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
      viewportState: makeViewport(2),
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
    })
    await sync.flush()
    expect(putCount).toBe(beforeCalls)
  })
})
