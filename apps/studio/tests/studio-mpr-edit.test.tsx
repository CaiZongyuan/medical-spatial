// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { App } from "../src/App.js"
import {
  computeContinuousStripIndices,
  computePhysicalScaleBar,
  computeViewportDrawRect,
  describePlaneGeometry,
  mapImagePixelToLocalPoint,
  mapLocalPointToImagePixel,
  planePixelToVoxel,
  voxelToPlanePixel,
} from "../src/lib/studio-mpr-geometry.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA = "b".repeat(64)
const MOCK_TIME = "2026-12-16T01:30:00.000Z"

function makeTestGrid(nz = 10) {
  return {
    schemaVersion: 1 as const,
    spatial: {
      schemaVersion: 1 as const,
      kind: "patient" as const,
      frameId: "frame-ms25-test",
      dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.2500",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [16, 16, nz] as [number, number, number],
    voxelToWorld: [
      1.0, 0, 0, -100,
      0, 1.0, 0, -100,
      0, 0, 2.5, -50,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function makeArrayDescriptor(nz = 10) {
  return {
    schemaVersion: 1 as const,
    dtype: "int16" as const,
    endianness: "little" as const,
    memoryOrder: "zyx" as const,
    storageOrder: "x-fastest" as const,
    shapeZYX: [nz, 16, 16] as [number, number, number],
    byteOffset: 0,
    byteLength: 16 * 16 * nz * 2,
  }
}

interface StrokeCallRecord {
  readonly projectId: string
  readonly idempotencyKey: string | null
  readonly input: Record<string, unknown>
}

function createInteractiveMockCoreFetch(options?: {
  failNextStrokeNetwork?: boolean
  failNextStrokeConflict?: boolean
  strokeDelayMs?: number
  includeProjectB?: boolean
}) {
  const workspaceId = "ws-ms25-unit"
  let failNetworkLeft = options?.failNextStrokeNetwork ? 1 : 0
  let failConflictLeft = options?.failNextStrokeConflict ? 1 : 0
  let strokeDelayMs = options?.strokeDelayMs ?? 0

  const strokeCalls: StrokeCallRecord[] = []
  const contourCalls: StrokeCallRecord[] = []
  const undoCalls: StrokeCallRecord[] = []
  const redoCalls: StrokeCallRecord[] = []

  const draftStateById = new Map<
    string,
    {
      projectId: string
      artifactId: string
      baseRev: number
      headRev: number
      approvedHead: { id: string; revision: number } | null
      historyRevs: number[]
      redoRevs: number[]
      voxels: Record<string, number>
    }
  >()

  const projects = [
    {
      projectId: "proj-ms25-a",
      name: "肝脏精修项目 A",
      volumeId: "vol-crlm-a",
      segId: "seg-crlm-a",
      draftId: "draft-a-1",
    },
    ...(options?.includeProjectB
      ? [
          {
            projectId: "proj-ms25-b",
            name: "独立隔离项目 B",
            volumeId: "vol-crlm-b",
            segId: "seg-crlm-b",
            draftId: "draft-b-1",
          },
        ]
      : []),
  ]

  for (const p of projects) {
    draftStateById.set(p.draftId, {
      projectId: p.projectId,
      artifactId: p.segId,
      baseRev: 1,
      headRev: 1,
      approvedHead: null,
      historyRevs: [1],
      redoRevs: [],
      voxels: { "seg-1-liver": 400, "seg-5-tumor": 80 },
    })
  }

  const grid = makeTestGrid(10)
  const arrDesc = makeArrayDescriptor(10)

  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    })

  const makeReceipt = (opId: string, projectId: string, key: string | null) => ({
    schemaVersion: 1,
    operationId: opId,
    operationName: opId,
    operationVersion: "1.0.0",
    workspaceId,
    projectId,
    actorId: "studio-tester",
    idempotencyKey: key ?? "k",
    inputHash: MOCK_SHA,
    status: "succeeded",
    artifactRef: null,
    result: {},
    error: null,
    createdAt: MOCK_TIME,
    completedAt: MOCK_TIME,
  })

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:42501")
    const method = (init?.method ?? "GET").toUpperCase()
    const headers = new Headers(init?.headers)

    if (method === "GET" && url.pathname === "/v1/health") {
      return jsonRes({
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
          checkedAt: MOCK_TIME,
        },
      })
    }

    // Asset range reads (CT volume binary)
    const assetMatch = /^\/v1\/assets\/([^/]+)$/.exec(url.pathname)
    if (method === "GET" && assetMatch) {
      const rangeHeader = headers.get("range")
      const fullBytes = new Uint8Array(arrDesc.byteLength)
      if (rangeHeader) {
        const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader)
        const start = m ? Number(m[1]) : 0
        const end = m ? Number(m[2]) : fullBytes.byteLength - 1
        const slice = fullBytes.slice(start, end + 1)
        return new Response(slice, {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": `bytes ${start}-${end}/${fullBytes.byteLength}`,
          },
        })
      }
      return new Response(fullBytes, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      })
    }

    // Artifact revision detail
    const artRevMatch = /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.exec(url.pathname)
    if (method === "GET" && artRevMatch) {
      const artifactId = artRevMatch[1]
      const rev = Number(artRevMatch[2])
      const proj = projects.find((p) => p.volumeId === artifactId || p.segId === artifactId) ?? projects[0]
      if (artifactId === proj.volumeId) {
        const volPayload = {
          schemaVersion: 1,
          kind: "volume",
          grid,
          arrayDescriptor: arrDesc,
          rescaleSlope: 1,
          rescaleIntercept: -1024,
        }
        const volAsset = {
          assetId: `asset-ct-${proj.projectId}`,
          sha256: MOCK_SHA,
          mediaType: "application/octet-stream",
          byteLength: arrDesc.byteLength,
        }
        const prov = {
          operationId: "study.import",
          operationVersion: "1.0.0",
          engineVersion: "0.1.0",
          parametersHash: MOCK_SHA,
          actorId: "studio-tester",
          createdAt: MOCK_TIME,
        }
        return jsonRes({
          ok: true,
          operationId: "artifacts.getRevision",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: proj.projectId,
            artifactRef: { id: artifactId, revision: rev },
            artifact: {
              schemaVersion: 1,
              workspaceId,
              projectId: proj.projectId,
              id: artifactId,
              kind: "volume",
              name: `${proj.name} · CRLM-CT`,
              latestRevision: 1,
              approvedRevision: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            revision: {
              schemaVersion: 1,
              workspaceId,
              projectId: proj.projectId,
              id: artifactId,
              artifactId,
              kind: "volume",
              name: `${proj.name} · CRLM-CT`,
              revision: rev,
              parentRevision: null,
              restoredFrom: null,
              contentSha256: MOCK_SHA,
              sources: [],
              payload: volPayload,
              assets: [volAsset],
              assetBindings: [{ role: "volume-data", asset: volAsset }],
              provenance: prov,
              createdAt: MOCK_TIME,
            },
            payload: volPayload,
            assets: [volAsset],
            sources: [],
            provenance: prov,
          },
        })
      }

      const draft = draftStateById.get(proj.draftId)!
      const segProv = {
        operationId: "segmentation.import",
        operationVersion: "1.0.0",
        engineVersion: "0.1.0",
        parametersHash: MOCK_SHA,
        actorId: "studio-tester",
        createdAt: MOCK_TIME,
      }
      return jsonRes({
        ok: true,
        operationId: "artifacts.getRevision",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId: proj.projectId,
          artifactRef: { id: artifactId, revision: rev },
          artifact: {
            schemaVersion: 1,
            workspaceId,
            projectId: proj.projectId,
            id: artifactId,
            kind: "segmentation",
            name: "CRLM-CT-1005 SEG",
            latestRevision: draft.headRev,
            approvedRevision: null,
            createdAt: MOCK_TIME,
            updatedAt: MOCK_TIME,
          },
          revision: {
            schemaVersion: 1,
            workspaceId,
            projectId: proj.projectId,
            id: artifactId,
            artifactId,
            kind: "segmentation",
            name: "CRLM-CT-1005 SEG",
            revision: rev,
            parentRevision: rev > 1 ? rev - 1 : null,
            restoredFrom: null,
            contentSha256: MOCK_SHA,
            sources: [{ id: proj.volumeId, revision: 1 }],
            payload: {},
            assets: [],
            assetBindings: [],
            provenance: segProv,
            createdAt: MOCK_TIME,
          },
          sources: [{ id: proj.volumeId, revision: 1 }],
          provenance: segProv,
          payload: {
            schemaVersion: 1,
            kind: "segmentation",
            targetVolume: { id: proj.volumeId, revision: 1 },
            grid,
            regularGrid: grid,
            overlapPolicy: "allow-overlap",
            approvedHead: draft.approvedHead,
            referenceStatus: draft.approvedHead ? "approved" : "unapproved-reference",
            sourceFormat: "dicom-seg",
            sourceSeg: null,
            segmentCount: 2,
            segments: [
              {
                segmentId: "seg-1-liver",
                segmentNumber: 1,
                label: "Liver",
                voxelCount: draft.voxels["seg-1-liver"],
                volumeMm3: draft.voxels["seg-1-liver"] * 2.5,
                volumeMl: (draft.voxels["seg-1-liver"] * 2.5) / 1000,
                bboxIjk: [2, 14, 2, 14, 0, 10],
                nonEmptySlices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
                nonEmptySliceCount: 10,
                sliceDigestsSha256: Array.from({ length: 10 }, () => MOCK_SHA),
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
                  segmentNumber: 1,
                  segmentLabel: "Liver",
                  referenceGrid: grid,
                  empty: true,
                  bboxXYZ: null,
                  localDimsXYZ: [0, 0, 0],
                  rowStrideBytes: 0,
                  voxelCount: 0,
                  logicalMaskSha256: MOCK_SHA,
                  payloadByteLength: 0,
                  indexByteLength: 64,
                  chunks: [],
                },
                referencedFrameCount: 10,
                zeroFilledSliceCount: 0,
                sourceFrameCount: 10,
                sourceSopReferences: [],
              },
              {
                segmentId: "seg-5-tumor",
                segmentNumber: 5,
                label: "Tumor_1",
                voxelCount: draft.voxels["seg-5-tumor"],
                volumeMm3: draft.voxels["seg-5-tumor"] * 2.5,
                volumeMl: (draft.voxels["seg-5-tumor"] * 2.5) / 1000,
                bboxIjk: [4, 12, 4, 12, 2, 8],
                nonEmptySlices: [2, 3, 4, 5, 6, 7],
                nonEmptySliceCount: 6,
                sliceDigestsSha256: Array.from({ length: 10 }, () => MOCK_SHA),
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
                  indexByteLength: 64,
                  chunks: [],
                },
                referencedFrameCount: 6,
                zeroFilledSliceCount: 4,
                sourceFrameCount: 6,
                sourceSopReferences: [],
              },
            ],
            overlapSummary: [],
            contentDigestSha256: MOCK_SHA,
            segmentationLogicalDigestSha256: MOCK_SHA,
          },
          assets: [],
        },
      })
    }

    // POST /v1/operations/:opId
    const opMatch = /^\/v1\/operations\/([^/]+)$/.exec(url.pathname)
    if (method === "POST" && opMatch) {
      const opId = decodeURIComponent(opMatch[1])
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        projectId?: string
        idempotencyKey?: string
        input?: Record<string, unknown>
      }
      const projectId = body.projectId ?? projects[0].projectId
      const opInput = body.input ?? {}
      const idemKey = body.idempotencyKey ?? headers.get("idempotency-key")

      if (opId === "workspace.inspect") {
        return jsonRes({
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
              createdAt: MOCK_TIME,
              sqlite: {
                driver: "node:sqlite",
                sqliteVersion: "3.53.1",
                schemaUserVersion: 1,
                foreignKeysEnabled: true,
                journalMode: "wal",
                synchronousMode: "NORMAL",
                busyTimeoutMs: 5000,
              },
              appliedMigrations: [{ version: 1, name: "init", appliedAt: MOCK_TIME }],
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
              artifactCount: 2,
              entrySceneRef: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            })),
            totalProjectCount: projects.length,
            nextProjectCursor: null,
            activeJobs: [],
            availableOperationIds: [
              "annotation.applyStroke",
              "annotation.applyContour",
              "draft.undo",
              "draft.redo",
            ],
            latestEventSequence: 1,
          },
        })
      }

      if (opId === "project.inspect") {
        const proj = projects.find((p) => p.projectId === projectId) ?? projects[0]
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: proj.projectId,
            project: {
              schemaVersion: 1,
              workspaceId,
              projectId: proj.projectId,
              name: proj.name,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            entrySceneRef: null,
            totalArtifactCount: 2,
            nextCursor: null,
            artifacts: [
              {
                schemaVersion: 1,
                artifact: {
                  schemaVersion: 1,
                  workspaceId,
                  projectId: proj.projectId,
                  id: proj.volumeId,
                  kind: "volume",
                  name: `${proj.name} · CRLM-CT`,
                  latestRevision: 1,
                  approvedRevision: null,
                  createdAt: MOCK_TIME,
                  updatedAt: MOCK_TIME,
                },
                pinnedRef: { id: proj.volumeId, revision: 1 },
                latestContentSha256: MOCK_SHA,
                sources: [],
                assets: [],
                latestSources: [],
                provenance: {
                  operationId: "study.import",
                  operationVersion: "1.0.0",
                  engineVersion: "0.1.0",
                  parametersHash: MOCK_SHA,
                  actorId: "studio-tester",
                  createdAt: MOCK_TIME,
                },
              },
              {
                schemaVersion: 1,
                artifact: {
                  schemaVersion: 1,
                  workspaceId,
                  projectId: proj.projectId,
                  id: proj.segId,
                  kind: "segmentation",
                  name: "CRLM-CT-1005 SEG",
                  latestRevision: draftStateById.get(proj.draftId)!.headRev,
                  approvedRevision: null,
                  createdAt: MOCK_TIME,
                  updatedAt: MOCK_TIME,
                },
                pinnedRef: { id: proj.segId, revision: 1 },
                latestContentSha256: MOCK_SHA,
                sources: [{ id: proj.volumeId, revision: 1 }],
                assets: [],
                latestSources: [{ id: proj.volumeId, revision: 1 }],
                provenance: {
                  operationId: "segmentation.import",
                  operationVersion: "1.0.0",
                  engineVersion: "0.1.0",
                  parametersHash: MOCK_SHA,
                  actorId: "studio-tester",
                  createdAt: MOCK_TIME,
                },
              },
            ],
            availableOperationIds: [
              "annotation.applyStroke",
              "annotation.applyContour",
              "draft.undo",
              "draft.redo",
            ],
          },
        })
      }

      if (opId === "draft.list") {
        const proj = projects.find((p) => p.projectId === projectId) ?? projects[0]
        const d = draftStateById.get(proj.draftId)!
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: proj.projectId,
            totalCount: 1,
            items: [
              {
                schemaVersion: 1,
                draftId: proj.draftId,
                workspaceId,
                projectId: proj.projectId,
                artifactId: d.artifactId,
                base: { id: d.artifactId, revision: d.baseRev },
                baseApproved: d.approvedHead,
                head: { id: d.artifactId, revision: d.headRev },
                authorId: "studio-tester",
                status: "open",
                createdAt: MOCK_TIME,
                updatedAt: MOCK_TIME,
              },
            ],
          },
        })
      }

      if (opId === "draft.inspect") {
        const draftId = String(opInput.draftId)
        const d = draftStateById.get(draftId)!
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: d.projectId,
            draft: {
              schemaVersion: 1,
              draftId,
              workspaceId,
              projectId: d.projectId,
              artifactId: d.artifactId,
              base: { id: d.artifactId, revision: d.baseRev },
              baseApproved: d.approvedHead,
              head: { id: d.artifactId, revision: d.headRev },
              authorId: "studio-tester",
              status: "open",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            approvedHead: d.approvedHead,
            headRevision: {
              schemaVersion: 1,
              workspaceId,
              projectId: d.projectId,
              id: d.artifactId,
              artifactId: d.artifactId,
              kind: "segmentation",
              name: "CRLM-CT-1005 SEG",
              revision: d.headRev,
              parentRevision: d.headRev > 1 ? d.headRev - 1 : null,
              restoredFrom: null,
              contentSha256: MOCK_SHA,
              sources: [],
              payload: {},
              assets: [],
              assetBindings: [],
              provenance: {
                operationId: "annotation.applyStroke",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: MOCK_SHA,
                actorId: "studio-tester",
                createdAt: MOCK_TIME,
              },
              createdAt: MOCK_TIME,
            },
            sources: [],
            segmentSummary: [
              {
                segmentId: "seg-1-liver",
                segmentNumber: 1,
                label: "Liver",
                voxelCount: d.voxels["seg-1-liver"],
                volumeMm3: d.voxels["seg-1-liver"] * 2.5,
                volumeMl: (d.voxels["seg-1-liver"] * 2.5) / 1000,
                bboxIjk: [2, 14, 2, 14, 0, 10],
                logicalMaskSha256: MOCK_SHA,
                objectDigestSha256: MOCK_SHA,
              },
              {
                segmentId: "seg-5-tumor",
                segmentNumber: 5,
                label: "Tumor_1",
                voxelCount: d.voxels["seg-5-tumor"],
                volumeMm3: d.voxels["seg-5-tumor"] * 2.5,
                volumeMl: (d.voxels["seg-5-tumor"] * 2.5) / 1000,
                bboxIjk: [4, 12, 4, 12, 2, 8],
                logicalMaskSha256: MOCK_SHA,
                objectDigestSha256: MOCK_SHA,
              },
            ],
            edits: [],
            receipts: [],
            totals: {
              editCount: Math.max(0, d.historyRevs.length - 1),
              addedVoxels: 0,
              removedVoxels: 0,
              netDeltaVoxels: 0,
            },
          },
        })
      }

      if (opId === "segmentation.readMask") {
        const segId = String(opInput.segmentId ?? "seg-1-liver")
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            segmentation: opInput.segmentation,
            segmentId: segId,
            segmentNumber: segId === "seg-1-liver" ? 1 : 5,
            label: segId === "seg-1-liver" ? "Liver" : "Tumor_1",
            roiIjk: [0, 16, 0, 16, 0, 1],
            dimensionsXYZ: [16, 16, 1],
            encoding: "u8-base64",
            rowStrideBytes: 16,
            empty: true,
            nonEmptyVoxelCount: 0,
            byteLength: 0,
            dataBase64: "",
            logicalMaskSha256: MOCK_SHA,
            regularGrid: grid,
          },
        })
      }

      if (opId === "annotation.applyStroke") {
        strokeCalls.push({ projectId, idempotencyKey: idemKey, input: opInput })
        if (strokeDelayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, strokeDelayMs)
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t)
                const e = new Error("Aborted")
                e.name = "AbortError"
                reject(e)
              },
              { once: true },
            )
          })
        }

        if (failNetworkLeft > 0) {
          failNetworkLeft -= 1
          throw new TypeError("Failed to fetch: simulated network outage")
        }

        const draftId = String(opInput.draftId)
        const d = draftStateById.get(draftId)!

        if (failConflictLeft > 0) {
          failConflictLeft -= 1
          d.headRev += 1
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "REVISION_CONFLICT",
                message: `Expected head rev ${(opInput.expectedHead as { revision: number }).revision}, actual ${d.headRev}`,
                retryable: false,
                details: {
                  currentHead: { id: d.artifactId, revision: d.headRev },
                },
              },
            },
            409,
          )
        }

        const expected = opInput.expectedHead as { id: string; revision: number }
        if (expected.revision !== d.headRev) {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "REVISION_CONFLICT",
                message: `Expected head rev ${expected.revision}, actual ${d.headRev}`,
                retryable: false,
                details: { currentHead: { id: d.artifactId, revision: d.headRev } },
              },
            },
            409,
          )
        }

        const segId = String(opInput.segmentId)
        const isErase = opInput.operation === "erase"
        const prevHead = { id: d.artifactId, revision: d.headRev }
        const before = d.voxels[segId] ?? 0
        const added = isErase ? 0 : 12
        const removed = isErase ? Math.min(before, 5) : 0
        const after = before + added - removed
        d.voxels[segId] = after
        d.headRev += 1
        d.historyRevs.push(d.headRev)
        d.redoRevs = []
        const nextHead = { id: d.artifactId, revision: d.headRev }

        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          replayed: false,
          receipt: makeReceipt(opId, d.projectId, idemKey),
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: d.projectId,
            draftId,
            commandId: String(opInput.commandId ?? "cmd-1"),
            authorId: "studio-tester",
            changed: true,
            noChange: false,
            previousHead: prevHead,
            head: nextHead,
            approvedHead: d.approvedHead,
            segmentId: segId,
            addedVoxels: added,
            removedVoxels: removed,
            netDeltaVoxels: added - removed,
            voxelCountBefore: before,
            voxelCountAfter: after,
            patch: {
              schemaVersion: 1,
              commandId: String(opInput.commandId ?? "cmd-1"),
              draftId,
              segmentId: segId,
              operation: isErase ? "erase" : "paint",
              plane: opInput.plane ?? "axial",
              sliceIndex: Number(opInput.sliceIndex ?? 5),
              radiusMm: Number(opInput.radiusMm ?? 6),
              unit: "mm",
              sourceRevision: prevHead,
              resultingRevision: nextHead,
              bboxIjk: [4, 10, 4, 10, 5, 6],
              beforeDigestSha256: MOCK_SHA,
              afterDigestSha256: MOCK_SHA,
              beforeObjectDigestSha256: MOCK_SHA,
              afterObjectDigestSha256: MOCK_SHA,
              changedSlices: [Number(opInput.sliceIndex ?? 5)],
              recomputedSlices: [Number(opInput.sliceIndex ?? 5)],
              encoding: "rle-xor",
              patchByteLength: 32,
              rleXorByteLength: 32,
              bitmapXorByteLength: 64,
              patchAssetRef: null,
              addedVoxels: added,
              removedVoxels: removed,
              netDeltaVoxels: added - removed,
              voxelCountBefore: before,
              voxelCountAfter: after,
              noChange: false,
              authoritativeAppliedOnce: true,
              clientPatchSuperseded: false,
              inputDigestSha256: MOCK_SHA,
              roiIjk: null,
              actorId: "studio-tester",
              createdAt: MOCK_TIME,
            },
            contentDigestSha256: MOCK_SHA,
            segmentationLogicalDigestSha256: MOCK_SHA,
            sources: [prevHead],
            recomputedSlices: [Number(opInput.sliceIndex ?? 5)],
          },
        })
      }

      if (opId === "annotation.applyContour") {
        contourCalls.push({ projectId, idempotencyKey: idemKey, input: opInput })
        const draftId = String(opInput.draftId)
        const d = draftStateById.get(draftId)!
        const segId = String(opInput.segmentId)
        const prevHead = { id: d.artifactId, revision: d.headRev }
        const before = d.voxels[segId] ?? 0
        const added = opInput.action === "fill" ? 18 : 0
        const removed = opInput.action === "fill" ? 0 : Math.min(before, 10)
        const after = before + added - removed
        d.voxels[segId] = after
        d.headRev += 1
        d.historyRevs.push(d.headRev)
        d.redoRevs = []
        const nextHead = { id: d.artifactId, revision: d.headRev }

        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          replayed: false,
          receipt: makeReceipt(opId, d.projectId, idemKey),
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: d.projectId,
            draftId,
            commandId: String(opInput.commandId ?? "contour-1"),
            authorId: "studio-tester",
            changed: true,
            noChange: false,
            previousHead: prevHead,
            head: nextHead,
            approvedHead: d.approvedHead,
            segmentId: segId,
            action: opInput.action,
            plane: opInput.plane,
            sliceIndex: Number(opInput.sliceIndex ?? 5),
            areaMm2: 24.5,
            perimeterMm: 20.0,
            partitionPolicy: { mode: "allow-overlap" },
            displayState: opInput.displayState ?? null,
            vectorAnnotationRef: { id: "ann-1", revision: 1 },
            vectorAnnotationAssetRef: null,
            affectedSegmentIds: [segId],
            segmentPatches: [
              {
                schemaVersion: 1,
                commandId: String(opInput.commandId ?? "contour-1"),
                draftId,
                segmentId: segId,
                segmentNumber: segId === "seg-1-liver" ? 1 : 5,
                label: segId === "seg-1-liver" ? "Liver" : "Tumor_1",
                role: "primary",
                operation: `contour.${String(opInput.action)}`,
                plane: opInput.plane,
                sliceIndex: Number(opInput.sliceIndex ?? 5),
                sourceRevision: prevHead,
                resultingRevision: nextHead,
                bboxIjk: [4, 12, 4, 12, 5, 6],
                beforeDigestSha256: MOCK_SHA,
                afterDigestSha256: MOCK_SHA,
                beforeRegionDigestSha256: MOCK_SHA,
                afterRegionDigestSha256: MOCK_SHA,
                beforeObjectDigestSha256: MOCK_SHA,
                afterObjectDigestSha256: MOCK_SHA,
                changedSlices: [Number(opInput.sliceIndex ?? 5)],
                recomputedSlices: [Number(opInput.sliceIndex ?? 5)],
                encoding: "rle-xor",
                patchByteLength: 32,
                rleXorByteLength: 32,
                bitmapXorByteLength: 64,
                patchAssetRef: null,
                addedVoxels: added,
                removedVoxels: removed,
                netDeltaVoxels: added - removed,
                voxelCountBefore: before,
                voxelCountAfter: after,
                noChange: false,
                roiIjk: null,
                actorId: "studio-tester",
                createdAt: MOCK_TIME,
              },
            ],
            overlapSummary: [],
            contentDigestSha256: MOCK_SHA,
            segmentationLogicalDigestSha256: MOCK_SHA,
            sources: [prevHead],
            recomputedSlices: [Number(opInput.sliceIndex ?? 5)],
            regularGrid: grid,
          },
        })
      }

      if (opId === "draft.undo") {
        undoCalls.push({ projectId, idempotencyKey: idemKey, input: opInput })
        const draftId = String(opInput.draftId)
        const d = draftStateById.get(draftId)!
        const expected = opInput.expectedHead as { id: string; revision: number }
        if (expected.revision !== d.headRev) {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "REVISION_CONFLICT",
                message: `Undo conflict: expected ${expected.revision}, actual ${d.headRev}`,
                retryable: false,
              },
            },
            409,
          )
        }
        const prevHead = { id: d.artifactId, revision: d.headRev }
        if (d.historyRevs.length <= 1) {
          return jsonRes({
            ok: true,
            operationId: opId,
            operationVersion: "1.0.0",
            replayed: false,
            receipt: makeReceipt(opId, d.projectId, idemKey),
            data: {
              schemaVersion: 1,
              workspaceId,
              projectId: d.projectId,
              draftId,
              commandId: String(opInput.commandId ?? "undo-noop"),
              authorId: "studio-tester",
              historyAction: "undo",
              changed: false,
              noChange: true,
              reason: "NOTHING_TO_UNDO",
              previousHead: prevHead,
              head: prevHead,
              approvedHead: d.approvedHead,
              revertedRevision: null,
              revertedAction: null,
              preValueVerified: true,
              affectedSegmentIds: [],
              patches: [],
              addedVoxels: 0,
              removedVoxels: 0,
              netDeltaVoxels: 0,
              undoDepthRemaining: 0,
              redoDepthAvailable: d.redoRevs.length,
              contentDigestSha256: MOCK_SHA,
              segmentationLogicalDigestSha256: MOCK_SHA,
              replayDurationMs: 1.2,
              recoveryDiagnostics: [],
            },
          })
        }
        const popped = d.historyRevs.pop()!
        d.redoRevs.push(popped)
        d.headRev += 1
        const nextHead = { id: d.artifactId, revision: d.headRev }
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          replayed: false,
          receipt: makeReceipt(opId, d.projectId, idemKey),
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: d.projectId,
            draftId,
            commandId: String(opInput.commandId ?? "undo-1"),
            authorId: "studio-tester",
            historyAction: "undo",
            changed: true,
            noChange: false,
            reason: "APPLIED",
            previousHead: prevHead,
            head: nextHead,
            approvedHead: d.approvedHead,
            revertedRevision: { id: d.artifactId, revision: popped },
            revertedAction: "stroke",
            preValueVerified: true,
            affectedSegmentIds: ["seg-5-tumor"],
            patches: [],
            addedVoxels: 0,
            removedVoxels: 12,
            netDeltaVoxels: -12,
            undoDepthRemaining: d.historyRevs.length - 1,
            redoDepthAvailable: d.redoRevs.length,
            contentDigestSha256: MOCK_SHA,
            segmentationLogicalDigestSha256: MOCK_SHA,
            replayDurationMs: 1.5,
            recoveryDiagnostics: [],
          },
        })
      }

      if (opId === "draft.redo") {
        redoCalls.push({ projectId, idempotencyKey: idemKey, input: opInput })
        const draftId = String(opInput.draftId)
        const d = draftStateById.get(draftId)!
        const expected = opInput.expectedHead as { id: string; revision: number }
        if (expected.revision !== d.headRev) {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "REVISION_CONFLICT",
                message: `Redo conflict: expected ${expected.revision}, actual ${d.headRev}`,
                retryable: false,
              },
            },
            409,
          )
        }
        const prevHead = { id: d.artifactId, revision: d.headRev }
        if (d.redoRevs.length === 0) {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "INVALID_ARGUMENT",
                message: "No undone step available to redo.",
                retryable: false,
              },
            },
            400,
          )
        }
        const redone = d.redoRevs.pop()!
        d.historyRevs.push(redone)
        d.headRev += 1
        const nextHead = { id: d.artifactId, revision: d.headRev }
        return jsonRes({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          replayed: false,
          receipt: makeReceipt(opId, d.projectId, idemKey),
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: d.projectId,
            draftId,
            commandId: String(opInput.commandId ?? "redo-1"),
            authorId: "studio-tester",
            historyAction: "redo",
            changed: true,
            noChange: false,
            previousHead: prevHead,
            head: nextHead,
            approvedHead: d.approvedHead,
            reappliedRevision: { id: d.artifactId, revision: redone },
            reappliedAction: "stroke",
            preValueVerified: true,
            affectedSegmentIds: ["seg-5-tumor"],
            patches: [],
            addedVoxels: 12,
            removedVoxels: 0,
            netDeltaVoxels: 12,
            undoDepthRemaining: d.historyRevs.length - 1,
            redoDepthAvailable: d.redoRevs.length,
            contentDigestSha256: MOCK_SHA,
            segmentationLogicalDigestSha256: MOCK_SHA,
            replayDurationMs: 1.4,
            recoveryDiagnostics: [],
          },
        })
      }
    }

    return jsonRes(
      { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: `Unhandled ${method} ${url.pathname}`, retryable: false } },
      404,
    )
  }

  return {
    workspaceId,
    fetchImpl,
    strokeCalls,
    contourCalls,
    undoCalls,
    redoCalls,
    setStrokeDelayMs(ms: number) {
      strokeDelayMs = ms
    },
  }
}

async function flushUi(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15))
    })
  }
}

describe("MS-25 · Spatial MPR Geometry Math", () => {
  it("computes accurate L/R/A/P/S/I orientation markers, voxel roundtrips, scale bars, and continuous strip", () => {
    const grid = makeTestGrid(10)
    const axial = describePlaneGeometry(grid, "axial")
    const coronal = describePlaneGeometry(grid, "coronal")
    const sagittal = describePlaneGeometry(grid, "sagittal")

    expect(axial.orientationLabels).toEqual({ top: "A", bottom: "P", left: "R", right: "L" })
    expect(coronal.orientationLabels).toEqual({ top: "S", bottom: "I", left: "R", right: "L" })
    expect(sagittal.orientationLabels).toEqual({ top: "S", bottom: "I", left: "A", right: "P" })

    const sampleVoxel: [number, number, number] = [5, 9, 7]
    for (const plane of ["axial", "coronal", "sagittal"] as const) {
      const px = voxelToPlanePixel(grid, plane, sampleVoxel)
      const sliceIdx = plane === "axial" ? sampleVoxel[2] : plane === "coronal" ? sampleVoxel[1] : sampleVoxel[0]
      const back = planePixelToVoxel(grid, plane, sliceIdx, px[0], px[1])
      expect(back).toEqual(sampleVoxel)
    }

    const drawRect = computeViewportDrawRect(600, 500, axial, 2.0, [20, -15], 28)
    const localPt = mapImagePixelToLocalPoint(7, 11, drawRect, axial)
    const backPx = mapLocalPointToImagePixel(localPt[0], localPt[1], drawRect, axial)
    expect(backPx[0]).toBeCloseTo(7, 4)
    expect(backPx[1]).toBeCloseTo(11, 4)

    const scale1x = computePhysicalScaleBar(drawRect.pxPerMmU / 2)
    const scale2x = computePhysicalScaleBar(drawRect.pxPerMmU)
    expect(scale1x.lengthPx).toBeGreaterThanOrEqual(24)
    expect(scale2x.lengthPx).toBeGreaterThanOrEqual(24)

    expect(computeContinuousStripIndices(0, 10, 2)).toEqual([null, null, 0, 1, 2])
    expect(computeContinuousStripIndices(5, 10, 2)).toEqual([3, 4, 5, 6, 7])
    expect(computeContinuousStripIndices(9, 10, 2)).toEqual([7, 8, 9, null, null])
  })
})

describe("MS-25 · Studio 3-Plane MPR, Auto-Refinement, Retry/Conflict, Undo/Redo & Unsaved Guard", () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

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
  })

  async function mountAndOpenStudyA(mock: ReturnType<typeof createInteractiveMockCoreFetch>) {
    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:42501"
          initialWorkspaceId={mock.workspaceId}
          initialToken="ms25-test-token"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushUi(8)

    const projBtn = container.querySelector('[data-testid="rail-project-proj-ms25-a"]') as HTMLButtonElement | null
    if (!projBtn) {
      throw new Error(`Project button missing. DOM text: ${container.textContent}`)
    }
    expect(projBtn).toBeTruthy()
    await act(async () => {
      projBtn.click()
    })
    await flushUi(6)

    const openBtn = container.querySelector('[data-testid="open-study-vol-crlm-a"]') as HTMLButtonElement
    expect(openBtn).toBeTruthy()
    await act(async () => {
      openBtn.click()
    })
    await flushUi(10)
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
        pointerId: 1,
        clientX: 260,
        clientY: 200,
      }),
    )
    canvas.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: 260,
        clientY: 200,
      }),
    )
  }

  it("renders default 3-plane MPR, auto-switches to single-slice + strip on Brush while preserving slice/zoom/segment/layers/draft, and supports Contour + serialized rapid Undo/Redo", async () => {
    const mock = createInteractiveMockCoreFetch()
    await mountAndOpenStudyA(mock)

    // 1. Default 3-plane orthogonal MPR with orientation markers and physical mm scale bars
    const studyView = container.querySelector('[data-testid="study-workspace-view"]')!
    expect(studyView.getAttribute("data-view-mode")).toBe("mpr")
    expect(container.querySelector('[data-testid="mpr-3plane-grid"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="mpr-viewport-axial"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="mpr-viewport-coronal"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="mpr-viewport-sagittal"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="orient-axial-top"]')?.textContent).toBe("A")
    expect(container.querySelector('[data-testid="orient-coronal-top"]')?.textContent).toBe("S")
    expect(container.querySelector('[data-testid="scale-bar-axial"]')).toBeTruthy()

    // Authoritative status pills: approvedHead explicitly null -> "未认可 / null"
    expect(container.querySelector('[data-testid="status-approved-head"]')?.textContent).toContain(
      "未认可 / null",
    )
    expect(container.querySelector('[data-testid="status-current-revision"]')?.textContent).toContain(
      "seg-crlm-a@1",
    )

    // Adjust slice, zoom, select Tumor_1, hide Liver (verify hidden-segment preservation!)
    await act(async () => {
      ;(container.querySelector('[data-testid="slice-next-btn"]') as HTMLButtonElement).click()
      ;(container.querySelector('[data-testid="zoom-in-btn"]') as HTMLButtonElement).click()
      ;(container.querySelector('[data-testid="segment-select-seg-5-tumor"]') as HTMLButtonElement).click()
      ;(container.querySelector('[data-testid="segment-vis-seg-1-liver"]') as HTMLButtonElement).click()
    })
    await flushUi(4)

    const sliceBeforeSwitch = container.querySelector('[data-testid="slice-indicator"]')?.textContent
    const zoomBeforeSwitch = container.querySelector('[data-testid="zoom-readout"]')?.textContent

    // 2. Press 'b' -> auto-enter Single-Slice + Continuous Slice-Strip Refinement Mode
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true }))
    })
    await flushUi(4)

    expect(studyView.getAttribute("data-view-mode")).toBe("refine")
    expect(studyView.getAttribute("data-active-tool")).toBe("brush")
    expect(container.querySelector('[data-testid="single-slice-refine-view"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="continuous-slice-strip"]')).toBeTruthy()

    // Verify ALL state preserved across mode switch!
    expect(container.querySelector('[data-testid="slice-indicator"]')?.textContent).toBe(sliceBeforeSwitch)
    expect(container.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe(zoomBeforeSwitch)
    expect(studyView.getAttribute("data-active-segment")).toBe("seg-5-tumor")
    expect(
      container.querySelector('[data-testid="segment-row-seg-1-liver"]')?.getAttribute("data-visible"),
    ).toBe("false")

    // Adjust physical brush radius via ']' key
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }))
    })
    expect(container.querySelector('[data-testid="brush-radius-readout"]')?.textContent).toBe("7.0mm")

    // 3. Draw brush stroke -> commits against Core, updates revision to @2, leaves Liver untouched
    const canvas = container.querySelector('[data-testid="axial-slice-canvas"]') as HTMLCanvasElement
    await act(async () => {
      simulateCanvasStroke(canvas)
    })
    await flushUi(8)

    expect(mock.strokeCalls.length).toBe(1)
    expect(mock.strokeCalls[0].input.segmentId).toBe("seg-5-tumor")
    expect(mock.strokeCalls[0].input.radiusMm).toBe(7)
    expect(container.querySelector('[data-testid="status-current-revision"]')?.textContent).toContain(
      "seg-crlm-a@2",
    )
    expect(container.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state")).toBe(
      "saved",
    )

    // 4. Contour Fill ('c') with Liver hidden -> passes displayState.hiddenSegmentIds = ['seg-1-liver']
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }))
    })
    await flushUi(2)
    await act(async () => {
      const refineCanvas = container.querySelector('[data-testid="axial-slice-canvas"]') as HTMLCanvasElement
      refineCanvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 500, height: 400, right: 500, bottom: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
      for (const [cx, cy] of [
        [200, 180],
        [280, 180],
        [240, 260],
      ]) {
        refineCanvas.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 2, clientX: cx, clientY: cy }),
        )
      }
    })
    await flushUi(2)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })
    await flushUi(8)

    expect(mock.contourCalls.length).toBe(1)
    expect(mock.contourCalls[0].input.action).toBe("fill")
    expect(
      (mock.contourCalls[0].input.displayState as { hiddenSegmentIds?: string[] })?.hiddenSegmentIds,
    ).toEqual(["seg-1-liver"])
    expect(container.querySelector('[data-testid="status-current-revision"]')?.textContent).toContain(
      "seg-crlm-a@3",
    )

    // 5. Rapid repeated Ctrl+Z (x2) & Ctrl+Y (x1) stay strictly serialized without 409 conflict
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "y", ctrlKey: true, bubbles: true }))
    })
    await flushUi(12)

    expect(mock.undoCalls.length).toBe(2)
    expect(mock.redoCalls.length).toBe(1)
    expect(container.querySelector('[data-testid="status-current-revision"]')?.textContent).toContain(
      "seg-crlm-a@6",
    )
    expect(container.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state")).toBe(
      "saved",
    )

    // 6. Switch back to 3-plane MPR ('m') -> preserves slice, zoom, hidden segment & same draft head!
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }))
    })
    await flushUi(4)
    expect(studyView.getAttribute("data-view-mode")).toBe("mpr")
    expect(container.querySelector('[data-testid="slice-indicator"]')?.textContent).toBe(sliceBeforeSwitch)
    expect(container.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe(zoomBeforeSwitch)
    expect(container.querySelector('[data-testid="status-current-revision"]')?.textContent).toContain(
      "seg-crlm-a@6",
    )
  }, 20_000)

  it("handles network failure same-key Retry, 409 Conflict Rebase & Retry, and Unsaved-Leave Guard", async () => {
    const mock = createInteractiveMockCoreFetch({
      failNextStrokeNetwork: true,
      failNextStrokeConflict: true,
      includeProjectB: true,
    })
    await mountAndOpenStudyA(mock)

    await act(async () => {
      ;(container.querySelector('[data-testid="tool-brush-btn"]') as HTMLButtonElement).click()
    })
    await flushUi(3)

    // Stroke 1 fails with network error -> shows 失败重试 badge & recovery banner
    const canvas = container.querySelector('[data-testid="axial-slice-canvas"]') as HTMLCanvasElement
    await act(async () => {
      simulateCanvasStroke(canvas)
    })
    await flushUi(8)

    expect(
      container.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state"),
    ).toBe("retry")
    expect(container.querySelector('[data-testid="commit-retry-btn"]')).toBeTruthy()
    const firstKey = mock.strokeCalls[0].idempotencyKey

    // Attempt to leave while unconfirmed -> UnsavedLeaveDialog intercepts!
    await act(async () => {
      ;(container.querySelector('[data-testid="study-back-project-btn"]') as HTMLButtonElement).click()
    })
    await flushUi(3)
    expect(container.querySelector('[data-testid="unsaved-leave-dialog"]')).toBeTruthy()

    // Click Stay -> remains on study with failed preview preserved
    await act(async () => {
      ;(container.querySelector('[data-testid="unsaved-leave-stay-btn"]') as HTMLButtonElement).click()
    })
    await flushUi(3)
    expect(container.querySelector('[data-testid="unsaved-leave-dialog"]')).toBeNull()
    expect(container.querySelector('[data-testid="study-workspace-view"]')).toBeTruthy()

    // Same-key Retry -> sends EXACT SAME idempotencyKey, hits simulated 409 REVISION_CONFLICT!
    await act(async () => {
      ;(container.querySelector('[data-testid="commit-retry-btn"]') as HTMLButtonElement).click()
    })
    await flushUi(8)

    expect(mock.strokeCalls.length).toBe(2)
    expect(mock.strokeCalls[1].idempotencyKey).toBe(firstKey)
    expect(
      container.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state"),
    ).toBe("conflict")
    expect(container.querySelector('[data-testid="commit-rebase-retry-btn"]')).toBeTruthy()

    // Rebase & Retry -> uses new head & new key, succeeds!
    await act(async () => {
      ;(container.querySelector('[data-testid="commit-rebase-retry-btn"]') as HTMLButtonElement).click()
    })
    await flushUi(8)

    expect(mock.strokeCalls.length).toBe(3)
    expect(mock.strokeCalls[2].idempotencyKey).not.toBe(firstKey)
    expect(
      container.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state"),
    ).toBe("saved")
    expect(container.querySelector('[data-testid="status-current-revision"]')?.textContent).toContain(
      "seg-crlm-a@3",
    )

    // Verify leaving while slow commit is in-flight can discard & leave cleanly
    mock.setStrokeDelayMs(300)
    await act(async () => {
      simulateCanvasStroke(canvas)
    })
    await flushUi(2)
    expect(
      container.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state"),
    ).toBe("submitting")

    await act(async () => {
      ;(container.querySelector('[data-testid="study-back-project-btn"]') as HTMLButtonElement).click()
    })
    await flushUi(2)
    expect(container.querySelector('[data-testid="unsaved-leave-dialog"]')).toBeTruthy()

    await act(async () => {
      ;(container.querySelector('[data-testid="unsaved-leave-discard-btn"]') as HTMLButtonElement).click()
    })
    await flushUi(6)
    expect(container.querySelector('[data-testid="project-detail-view"]')).toBeTruthy()
  }, 20_000)
})
