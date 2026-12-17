// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { App } from "../src/App.js"
import {
  extractSpacingMm,
  filterAuthorizedSearchResults,
} from "../src/lib/studio-core.js"
import {
  pruneRecentPositionsByAuthorization,
  resolveAndScrubBootstrap,
  sanitizeUploadFileName,
  savePersistedWorkspaceState,
} from "../src/lib/studio-storage.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA = "a".repeat(64)
const MOCK_TIME = "2026-12-16T00:00:00.000Z"

function makeRegularGrid(nz: number, spacing: [number, number, number]) {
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
      spacing[0], 0, 0, -100,
      0, spacing[1], 0, -100,
      0, 0, spacing[2], -50,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function makeArrayDescriptor(nz: number) {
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

interface MockProjectState {
  projectId: string
  name: string
  studies: Array<{
    volumeId: string
    volumeName: string
    nz: number
    spacing: [number, number, number]
    segId?: string
    segName?: string
    drafts: Array<{
      draftId: string
      artifactId: string
      baseRev: number
      headRev: number
    }>
  }>
}

function createMockCoreFetch(options: {
  workspaceId?: string
  projects?: MockProjectState[]
  allowedProjectIds?: string[] | "all"
  resolveTokenAccess?: (
    credential: string | null,
  ) => "all" | string[] | "unauthorized" | "forbidden"
  failHealthOnce?: boolean
  failNextImport?: boolean
  delayProjectInspect?: (projectId: string) => Promise<void> | void
  delayDraftCreate?: (projectId: string) => Promise<void> | void
}) {
  const workspaceId = options.workspaceId ?? "ws-ms24-test"
  const projects: MockProjectState[] = structuredClone(options.projects ?? [])
  const defaultAllowedProjectIds = options.allowedProjectIds ?? "all"
  let healthFailuresLeft = options.failHealthOnce ? 1 : 0
  let importShouldFail = Boolean(options.failNextImport)
  let seq = 1
  const uploadSessions = new Map<
    string,
    { projectId: string; files: Array<{ fileName: string; byteLength: number }> }
  >()
  const capturedAuthHeaders: string[] = []
  const capturedCalls: string[] = []

  const extractCredential = (headers: Headers): string | null => {
    const session = headers.get("x-ms-session")
    if (session) return session
    const bearer = headers.get("authorization")
    if (bearer?.startsWith("Bearer ")) return bearer.slice(7)
    return bearer
  }

  const resolveAllowed = (headers: Headers) => {
    if (options.resolveTokenAccess) {
      return options.resolveTokenAccess(extractCredential(headers))
    }
    return defaultAllowedProjectIds
  }

  const isAllowed = (headers: Headers, projectId: string) => {
    const access = resolveAllowed(headers)
    if (access === "unauthorized" || access === "forbidden") return false
    return access === "all" || access.includes(projectId)
  }

  const jsonResponse = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    })

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:42401")
    const method = (init?.method ?? "GET").toUpperCase()
    const headers = new Headers(init?.headers)
    const auth = headers.get("authorization")
    if (auth) capturedAuthHeaders.push(auth)
    capturedCalls.push(`${method} ${url.pathname}`)

    // GET /v1/health
    if (method === "GET" && url.pathname === "/v1/health") {
      if (healthFailuresLeft > 0) {
        healthFailuresLeft -= 1
        return jsonResponse(
          {
            ok: false,
            error: {
              code: "SERVICE_UNREACHABLE",
              message: "Core service temporarily restarting.",
              retryable: true,
            },
          },
          503,
        )
      }
      return jsonResponse({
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

    // POST /v1/uploads
    if (method === "POST" && url.pathname === "/v1/uploads") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        projectId: string
      }
      const uploadSessionId = `up-${seq++}`
      uploadSessions.set(uploadSessionId, {
        projectId: body.projectId,
        files: [],
      })
      return jsonResponse(
        {
          ok: true,
          operationId: "uploads.createSession",
          data: {
            schemaVersion: 1,
            uploadSessionId,
            workspaceId,
            projectId: body.projectId,
            actorId: "studio-tester",
            createdAt: MOCK_TIME,
            expiresAt: "2026-12-17T00:00:00.000Z",
            maxBytes: 1024 * 1024 * 512,
            maxFileBytes: 1024 * 1024 * 128,
            maxFiles: 2048,
            totalBytes: 0,
            fileCount: 0,
            files: [],
          },
        },
        201,
      )
    }

    // POST /v1/uploads/:id/files
    const uploadFileMatch = /^\/v1\/uploads\/([^/]+)\/files$/.exec(url.pathname)
    if (method === "POST" && uploadFileMatch) {
      const sessionId = uploadFileMatch[1]
      const session = uploadSessions.get(sessionId)
      const fileName =
        url.searchParams.get("fileName") ?? headers.get("x-ms-file-name") ?? "slice.dcm"
      const byteLength = 128
      session?.files.push({ fileName, byteLength })
      return jsonResponse(
        {
          ok: true,
          operationId: "uploads.stageFile",
          data: {
            schemaVersion: 1,
            uploadSessionId: sessionId,
            workspaceId,
            projectId: session?.projectId ?? "unknown",
            file: {
              fileName,
              sha256: MOCK_SHA,
              byteLength,
              mediaType: "application/dicom",
              uploadedAt: MOCK_TIME,
            },
            totalBytes: (session?.files.length ?? 1) * byteLength,
            fileCount: session?.files.length ?? 1,
            expiresAt: "2026-12-17T00:00:00.000Z",
          },
        },
        201,
      )
    }

    // GET /v1/artifacts/:id/revisions/:rev
    const revMatch = /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.exec(
      url.pathname,
    )
    if (method === "GET" && revMatch) {
      const artifactId = decodeURIComponent(revMatch[1])
      const rev = Number(revMatch[2])
      const projectId = url.searchParams.get("projectId") ?? ""
      const proj = projects.find((p) => p.projectId === projectId)
      const study = proj?.studies.find(
        (s) => s.volumeId === artifactId || s.segId === artifactId,
      )
      if (!proj || !study) {
        return jsonResponse(
          {
            ok: false,
            error: {
              code: "RESOURCE_NOT_FOUND",
              message: "Artifact not found.",
              retryable: false,
            },
          },
          404,
        )
      }

      if (study.volumeId === artifactId) {
        const grid = makeRegularGrid(study.nz, study.spacing)
        return jsonResponse({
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
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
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
                arrayDescriptor: makeArrayDescriptor(study.nz),
                rescaleSlope: 1,
                rescaleIntercept: -1024,
              },
              assets: [
                {
                  assetId: `asset-${projectId}-${artifactId}`,
                  sha256: MOCK_SHA,
                  mediaType: "application/octet-stream",
                  byteLength: 8 * 8 * study.nz * 2,
                },
              ],
              assetBindings: [
                {
                  role: "volume-data",
                  asset: {
                    assetId: `asset-${projectId}-${artifactId}`,
                    sha256: MOCK_SHA,
                    mediaType: "application/octet-stream",
                    byteLength: 8 * 8 * study.nz * 2,
                  },
                },
              ],
              sources: [],
              provenance: {
                operationId: "study.import",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: MOCK_SHA,
                actorId: "studio-tester",
                createdAt: MOCK_TIME,
              },
              createdAt: MOCK_TIME,
            },
            assets: [
              {
                assetId: `asset-${projectId}-${artifactId}`,
                sha256: MOCK_SHA,
                mediaType: "application/octet-stream",
                byteLength: 8 * 8 * study.nz * 2,
              },
            ],
            sources: [],
            provenance: {
              operationId: "study.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: MOCK_SHA,
              actorId: "studio-tester",
              createdAt: MOCK_TIME,
            },
            payload: {
              schemaVersion: 1,
              kind: "volume",
              grid,
              arrayDescriptor: makeArrayDescriptor(study.nz),
              rescaleSlope: 1,
              rescaleIntercept: -1024,
            },
          },
        })
      }

      // Segmentation revision
      const grid = makeRegularGrid(study.nz, study.spacing)
      return jsonResponse({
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
            name: study.segName ?? "CRLM SEG",
            latestRevision: rev,
            approvedRevision: null,
            createdAt: MOCK_TIME,
            updatedAt: MOCK_TIME,
          },
          revision: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            id: artifactId,
            artifactId,
            kind: "segmentation",
            name: study.segName ?? "CRLM SEG",
            revision: rev,
            parentRevision: null,
            restoredFrom: null,
            contentSha256: MOCK_SHA,
            payload: {},
            assets: [],
            assetBindings: [],
            sources: [{ id: study.volumeId, revision: 1 }],
            provenance: {
              operationId: "segmentation.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: MOCK_SHA,
              actorId: "studio-tester",
              createdAt: MOCK_TIME,
            },
            createdAt: MOCK_TIME,
          },
          assets: [],
          sources: [{ id: study.volumeId, revision: 1 }],
          provenance: {
            operationId: "segmentation.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: MOCK_SHA,
            actorId: "studio-tester",
            createdAt: MOCK_TIME,
          },
          payload: {
            schemaVersion: 1,
            kind: "segmentation",
            sourceFormat: "dicom-seg",
            targetVolume: { id: study.volumeId, revision: 1 },
            grid,
            regularGrid: grid,
            overlapPolicy: "allow-overlap",
            approvedHead: null,
            referenceStatus: "unapproved-reference",
            sourceSeg: null,
            segmentCount: 1,
            segments: [
              {
                segmentId: "seg-liver",
                segmentNumber: 1,
                label: "Liver",
                voxelCount: 240,
                volumeMm3: 960,
                volumeMl: 0.96,
                bboxIjk: [1, 6, 1, 6, 0, study.nz],
                nonEmptySlices: [0, 1, 2],
                nonEmptySliceCount: 3,
                referencedFrameCount: 3,
                zeroFilledSliceCount: Math.max(0, study.nz - 3),
                sliceDigestsSha256: Array.from({ length: study.nz }, () => MOCK_SHA),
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
                sourceFrameCount: 3,
                sourceSopReferences: [],
              },
            ],
            overlapSummary: [],
            contentDigestSha256: MOCK_SHA,
            segmentationLogicalDigestSha256: MOCK_SHA,
          },
        },
      })
    }

    // GET /v1/assets/:assetId (for axial slice range reads)
    if (method === "GET" && url.pathname.startsWith("/v1/assets/")) {
      const sliceBytes = new Uint8Array(8 * 8 * 2)
      return new Response(sliceBytes, {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-range": `bytes 0-${sliceBytes.byteLength - 1}/${sliceBytes.byteLength * 10}`,
          "accept-ranges": "bytes",
        },
      })
    }

    // GET /v1/jobs/:jobId
    const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(url.pathname)
    if (method === "GET" && jobMatch) {
      const jobId = jobMatch[1]
      const savedJob = jobs.get(jobId)
      return jsonResponse({
        ok: true,
        operationId: "jobs.get",
        data: savedJob,
      })
    }

    // POST /v1/operations/:opId
    const opMatch = /^\/v1\/operations\/([^/]+)$/.exec(url.pathname)
    if (method === "POST" && opMatch) {
      const opId = opMatch[1]
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        workspaceId?: string
        projectId?: string
        input?: Record<string, unknown>
      }

      if (opId === "workspace.inspect") {
        const access = resolveAllowed(headers)
        if (access === "unauthorized") {
          return jsonResponse(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "UNAUTHORIZED",
                message: "Authentication credential has been revoked or is invalid.",
                retryable: false,
              },
            },
            401,
          )
        }
        if (access === "forbidden") {
          return jsonResponse(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "PERMISSION_DENIED",
                message: "Principal lacks workspace.read permission.",
                retryable: false,
              },
            },
            403,
          )
        }
        const visibleProjects = projects.filter((p) =>
          isAllowed(headers, p.projectId),
        )
        return jsonResponse({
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
              appliedMigrations: [
                { version: 1, name: "init", appliedAt: MOCK_TIME },
              ],
              layout: {
                databaseFile: "core.sqlite",
                assetsDir: "assets/sha256",
                stagingDir: "staging",
                cacheDir: "cache/derived",
                exportsDir: "exports",
              },
            },
            projects: visibleProjects.map((p) => ({
              schemaVersion: 1,
              workspaceId,
              projectId: p.projectId,
              name: p.name,
              artifactCount: p.studies.length * 2,
              entrySceneRef: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            })),
            totalProjectCount: visibleProjects.length,
            nextProjectCursor: null,
            activeJobs: [],
            availableOperationIds: [
              "project.create",
              "project.list",
              "project.inspect",
              "study.import",
              "segmentation.import",
              "draft.create",
            ],
            latestEventSequence: 1,
          },
        })
      }

      if (opId === "project.create") {
        const input = (body.input ?? {}) as { name: string; projectId?: string }
        const projectId = input.projectId ?? `proj-${seq++}`
        const created: MockProjectState = {
          projectId,
          name: input.name,
          studies: [],
        }
        projects.push(created)
        return jsonResponse({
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
              name: input.name,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
          },
          receipt: {
            schemaVersion: 1,
            operationId: opId,
            operationName: opId,
            operationVersion: "1.0.0",
            workspaceId,
            projectId,
            actorId: "studio-tester",
            idempotencyKey: "k",
            inputHash: MOCK_SHA,
            status: "succeeded",
            artifactRef: null,
            result: {},
            error: null,
            createdAt: MOCK_TIME,
            completedAt: MOCK_TIME,
          },
          replayed: false,
        })
      }

      if (opId === "project.inspect") {
        const projectId = body.projectId ?? ""
        if (options.delayProjectInspect) {
          await options.delayProjectInspect(projectId)
        }
        const proj = projects.find((p) => p.projectId === projectId)
        if (!proj || !isAllowed(headers, projectId)) {
          return jsonResponse(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "PERMISSION_DENIED",
                message: "Project is not authorized.",
                retryable: false,
              },
            },
            403,
          )
        }
        const artifacts = proj.studies.flatMap((s) => {
          const list = [
            {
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
                createdAt: MOCK_TIME,
                updatedAt: MOCK_TIME,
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
                actorId: "studio-tester",
                createdAt: MOCK_TIME,
              },
            },
          ]
          if (s.segId) {
            list.push({
              schemaVersion: 1,
              artifact: {
                schemaVersion: 1,
                workspaceId,
                projectId,
                id: s.segId,
                kind: "segmentation",
                name: s.segName ?? "CRLM SEG",
                latestRevision: 1,
                approvedRevision: null,
                createdAt: MOCK_TIME,
                updatedAt: MOCK_TIME,
              },
              pinnedRef: { id: s.segId, revision: 1 },
              latestContentSha256: MOCK_SHA,
              sources: [{ id: s.volumeId, revision: 1 }],
              assets: [],
              provenance: {
                operationId: "segmentation.import",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: MOCK_SHA,
                actorId: "studio-tester",
                createdAt: MOCK_TIME,
              },
            })
          }
          return list
        })
        return jsonResponse({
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
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            entrySceneRef: null,
            artifacts,
            totalArtifactCount: artifacts.length,
            nextCursor: null,
            availableOperationIds: ["study.import", "segmentation.import", "draft.create"],
          },
        })
      }

      if (opId === "draft.list") {
        const projectId = body.projectId ?? ""
        const proj = projects.find((p) => p.projectId === projectId)
        const items = (proj?.studies ?? []).flatMap((s) =>
          s.drafts.map((d) => ({
            schemaVersion: 1,
            draftId: d.draftId,
            workspaceId,
            projectId,
            artifactId: d.artifactId,
            base: { id: d.artifactId, revision: d.baseRev },
            baseApproved: null,
            head: { id: d.artifactId, revision: d.headRev },
            authorId: "studio-tester",
            status: "open",
            createdAt: MOCK_TIME,
            updatedAt: MOCK_TIME,
          })),
        )
        return jsonResponse({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            totalCount: items.length,
            items,
          },
        })
      }

      if (opId === "draft.create") {
        const projectId = body.projectId ?? ""
        if (options.delayDraftCreate) {
          await options.delayDraftCreate(projectId)
        }
        const input = (body.input ?? {}) as { base: { id: string; revision: number } }
        const proj = projects.find((p) => p.projectId === projectId)
        const study = proj?.studies.find((s) => s.segId === input.base.id)
        const draftId = `draft-${projectId}-${seq++}`
        study?.drafts.push({
          draftId,
          artifactId: input.base.id,
          baseRev: input.base.revision,
          headRev: input.base.revision,
        })
        const draft = {
          schemaVersion: 1,
          draftId,
          workspaceId,
          projectId,
          artifactId: input.base.id,
          base: input.base,
          baseApproved: null,
          head: input.base,
          authorId: "studio-tester",
          status: "open",
          createdAt: MOCK_TIME,
          updatedAt: MOCK_TIME,
        }
        return jsonResponse({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            draft,
            base: input.base,
            baseApproved: null,
            head: input.base,
            authorId: "studio-tester",
          },
          receipt: {
            schemaVersion: 1,
            operationId: opId,
            operationName: opId,
            operationVersion: "1.0.0",
            workspaceId,
            projectId,
            actorId: "studio-tester",
            idempotencyKey: "k",
            inputHash: MOCK_SHA,
            status: "succeeded",
            artifactRef: input.base,
            result: {},
            error: null,
            createdAt: MOCK_TIME,
            completedAt: MOCK_TIME,
          },
          replayed: false,
        })
      }

      if (opId === "segmentation.readMask") {
        return jsonResponse({
          ok: true,
          operationId: opId,
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId,
            projectId: body.projectId ?? "proj",
            segmentation: { id: "seg", revision: 1 },
            segmentId: "seg-liver",
            segmentNumber: 1,
            segmentLabel: "Liver",
            empty: true,
            roiIjk: [0, 8, 0, 8, 0, 1],
            originIjk: [0, 0, 0],
            dimensionsXYZ: [8, 8, 1],
            rowStrideBytes: 1,
            encoding: "packed-lsb",
            bitOrder: "little",
            dataBase64: "AAAAAAAAAAA=",
            dataSha256: MOCK_SHA,
            dataByteLength: 8,
            nonEmptyVoxelCount: 0,
            decodedChunkIndices: [],
            sliceDigestsSha256: [
              {
                zIndex: 0,
                roiDigestSha256: MOCK_SHA,
                fullSliceCanonicalDigestSha256: MOCK_SHA,
                nonEmptyVoxelCount: 0,
              },
            ],
            physicalMapping: {
              coordinateSystem: "LPS",
              unit: "mm",
              frameId: "frame-crlm-1005",
              originLPS: [-100, -100, -50],
              stepXLPS: [0.816, 0, 0],
              stepYLPS: [0, 0.816, 0],
              stepZLPS: [0, 0, 5],
              voxelToWorld: makeRegularGrid(75, [0.816, 0.816, 5]).voxelToWorld,
            },
          },
        })
      }

      if (opId === "study.import") {
        const projectId = body.projectId ?? ""
        const jobId = `job-study-${seq++}`
        if (importShouldFail) {
          importShouldFail = false
          jobs.set(jobId, {
            schemaVersion: 1,
            jobId,
            workspaceId,
            projectId,
            actorId: "studio-tester",
            operationId: opId,
            operationName: opId,
            operationVersion: "1.0.0",
            idempotencyKey: `key-${jobId}`,
            inputHash: MOCK_SHA,
            status: "failed",
            progress: null,
            result: null,
            receipt: null,
            createdAt: MOCK_TIME,
            updatedAt: MOCK_TIME,
            completedAt: MOCK_TIME,
            error: {
              code: "CORRUPT_ASSET",
              message: "Invalid DICOM preamble in uploaded file.",
              retryable: true,
              suggestions: ["Upload a valid regular single-frame DICOM CT series."],
            },
          })
          return jsonResponse(
            {
              ok: true,
              operationId: opId,
              operationVersion: "1.0.0",
              jobId,
              status: "queued",
              replayed: false,
            },
            202,
          )
        }

        const proj = projects.find((p) => p.projectId === projectId)
        const volumeId = `vol-${projectId}-${seq++}`
        const studyId = `study-${projectId}-${seq++}`
        const name = String(body.input?.name ?? "CRLM-CT-1005")
        proj?.studies.push({
          volumeId,
          volumeName: name,
          nz: 75,
          spacing: [0.816, 0.816, 5.0],
          drafts: [],
        })
        const grid = makeRegularGrid(75, [0.816, 0.816, 5.0])
        jobs.set(jobId, {
          schemaVersion: 1,
          jobId,
          workspaceId,
          projectId,
          actorId: "studio-tester",
          operationId: opId,
          operationName: opId,
          operationVersion: "1.0.0",
          idempotencyKey: `key-${jobId}`,
          inputHash: MOCK_SHA,
          status: "succeeded",
          progress: null,
          receipt: null,
          error: null,
          createdAt: MOCK_TIME,
          updatedAt: MOCK_TIME,
          completedAt: MOCK_TIME,
          result: {
            schemaVersion: 1,
            workspaceId,
            projectId,
            study: { id: studyId, revision: 1 },
            volume: { id: volumeId, revision: 1 },
            studyInstanceUid: "1.2.3.4",
            seriesInstanceUid: "1.2.3.5",
            frameOfReferenceUid: "1.2.3.6",
            regularGrid: grid,
            arrayDescriptor: makeArrayDescriptor(75),
            computeAsset: {
              assetId: `asset-${projectId}-${volumeId}`,
              sha256: MOCK_SHA,
              mediaType: "application/octet-stream",
              byteLength: 8 * 8 * 75 * 2,
            },
            rawSliceCount: 75,
            sourceSeriesDigestSha256: MOCK_SHA,
            ctRawBinarySha256: MOCK_SHA,
            huRange: { min: -1024, max: 1400 },
            physicalSliceSpacingMm: 5.0,
            sliceThicknessTagMm: 5.0,
            instanceNumberOrderRelativeToNormal: "ascending",
            sliceRescale: [
              {
                zIndex: 0,
                sopInstanceUid: "1.2.3.7.0",
                instanceNumber: 1,
                imagePositionPatient: [-100, -100, -50],
                slope: 1,
                intercept: -1024,
                rawAssetId: "raw-0",
                sourceSha256: MOCK_SHA,
                sourceByteLength: 128,
                sourceFileName: "slice-0.dcm",
              },
              {
                zIndex: 1,
                sopInstanceUid: "1.2.3.7.1",
                instanceNumber: 2,
                imagePositionPatient: [-100, -100, -45],
                slope: 1,
                intercept: -1024,
                rawAssetId: "raw-1",
                sourceSha256: MOCK_SHA,
                sourceByteLength: 128,
                sourceFileName: "slice-1.dcm",
              },
            ],
          },
        })
        return jsonResponse(
          {
            ok: true,
            operationId: opId,
            operationVersion: "1.0.0",
            jobId,
            status: "queued",
            replayed: false,
          },
          202,
        )
      }
    }

    return jsonResponse(
      {
        ok: false,
        error: {
          code: "RESOURCE_NOT_FOUND",
          message: `Unhandled route ${method} ${url.pathname}`,
          retryable: false,
        },
      },
      404,
    )
  }

  const jobs = new Map<string, Record<string, unknown>>()

  return {
    fetchImpl,
    capturedAuthHeaders,
    capturedCalls,
    setFailNextImport(value: boolean) {
      importShouldFail = value
    },
  }
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
}

describe("@medical-spatial/studio MS-24 workbench, navigation & isolation", () => {
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    window.history.replaceState(null, "", "/")
  })

  afterEach(() => {
    container?.remove()
    container = null
    document.documentElement.classList.remove("dark", "light")
  })

  it("opens the local launcher session on this origin and keeps it across reloads", () => {
    window.history.replaceState(null, "", "/#sessionToken=ms_browser_test")
    const launch = resolveAndScrubBootstrap({})
    expect(launch.connection.sessionToken).toBe("ms_browser_test")
    expect(window.location.hash).toBe("")
    expect(resolveAndScrubBootstrap({}).connection).toEqual(launch.connection)
  })

  it("scrubs bearer tokens from URL immediately on bootstrap and sanitizes upload filenames", () => {
    window.history.replaceState(
      null,
      "",
      "/?apiBaseUrl=http://127.0.0.1:42401&workspaceId=ws-demo&token=top-secret-token&view=library",
    )

    const resolved = resolveAndScrubBootstrap({})
    expect(resolved.scrubbedUrlToken).toBe(true)
    expect(resolved.connection.token).toBe("top-secret-token")
    expect(resolved.connection.workspaceId).toBe("ws-demo")
    expect(resolved.initialRouteHint?.view).toBe("library")
    expect(window.location.href).not.toContain("top-secret-token")
    expect(window.location.search).not.toContain("token=")

    expect(sanitizeUploadFileName("C:\\Users\\alice\\crlm\\001.dcm")).toBe(
      "001.dcm",
    )
    expect(sanitizeUploadFileName("../secret/seg.dcm")).toBe("seg.dcm")

    const spacing = extractSpacingMm(makeRegularGrid(75, [0.816, 0.816, 5.0]))
    expect(spacing).toEqual([0.816, 0.816, 5])
  })

  it("renders empty Warm Atelier workbench, toggles light/dark clay theme, collapses sidebar, and recovers from Core error via Retry", async () => {
    const mock = createMockCoreFetch({ failHealthOnce: true, projects: [] })
    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:42401"
          initialWorkspaceId="ws-ms24-test"
          initialToken="tok-main"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushMicrotasks()

    // Initial failure exposes explicit error banner + Retry control
    expect(
      container.querySelector('[data-testid="workspace-error-alert"]'),
    ).not.toBeNull()
    const retryBtn = container.querySelector(
      '[data-testid="workspace-retry-btn"]',
    ) as HTMLButtonElement | null
    expect(retryBtn).not.toBeNull()

    // Click Retry -> recovers into clean empty Workbench
    await act(async () => {
      retryBtn?.click()
    })
    await flushMicrotasks()

    expect(
      container.querySelector('[data-testid="workbench-empty-state"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="nav-workbench"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="nav-projects"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="nav-library"]'),
    ).not.toBeNull()
    expect(mock.capturedAuthHeaders).toContain("Bearer tok-main")

    // Light / Dark clay theme toggle
    const themeToggle = container.querySelector(
      '[data-testid="theme-toggle"]',
    ) as HTMLButtonElement
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    await act(async () => {
      themeToggle.click()
    })
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    await act(async () => {
      themeToggle.click()
    })
    expect(document.documentElement.classList.contains("dark")).toBe(false)

    // Collapsible left navigation rail
    const rail = container.querySelector('[data-testid="studio-rail"]')
    const sidebarToggle = container.querySelector(
      '[data-testid="sidebar-toggle"]',
    ) as HTMLButtonElement
    expect(rail?.getAttribute("data-collapsed")).toBe("false")
    await act(async () => {
      sidebarToggle.click()
    })
    expect(rail?.getAttribute("data-collapsed")).toBe("true")

    await act(async () => {
      root.unmount()
    })
  })

  it("discards late Project A response when user switches to Project B (monotonic race guard)", async () => {
    let releaseProjectA!: () => void
    const projectADeferred = new Promise<void>((resolve) => {
      releaseProjectA = resolve
    })
    let inspectACount = 0

    const mock = createMockCoreFetch({
      projects: [
        {
          projectId: "proj-a",
          name: "肝脏项目 A",
          studies: [
            {
              volumeId: "vol-a",
              volumeName: "CRLM-A",
              nz: 75,
              spacing: [0.816, 0.816, 5.0],
              segId: "seg-a",
              segName: "CRLM-SEG-A",
              drafts: [],
            },
          ],
        },
        {
          projectId: "proj-b",
          name: "肝脏项目 B",
          studies: [
            {
              volumeId: "vol-b",
              volumeName: "CRLM-B",
              nz: 75,
              spacing: [0.816, 0.816, 5.0],
              segId: "seg-b",
              segName: "CRLM-SEG-B",
              drafts: [],
            },
          ],
        },
      ],
      delayProjectInspect: async (projectId) => {
        if (projectId === "proj-a") {
          inspectACount += 1
          if (inspectACount > 1) {
            await projectADeferred
          }
        }
      },
    })

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:42401"
          initialWorkspaceId="ws-ms24-test"
          initialToken="tok-main"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushMicrotasks()

    // Click Project A (triggers delayed project.inspect #2), then immediately switch to Project B
    const railProjA = container.querySelector(
      '[data-testid="rail-project-proj-a"]',
    ) as HTMLButtonElement
    const railProjB = container.querySelector(
      '[data-testid="rail-project-proj-b"]',
    ) as HTMLButtonElement

    await act(async () => {
      railProjA.click()
    })
    await act(async () => {
      railProjB.click()
    })
    await flushMicrotasks()

    // Now release the late Project A response
    releaseProjectA()
    await flushMicrotasks()

    const detailView = container.querySelector(
      '[data-testid="project-detail-view"]',
    )
    expect(detailView?.getAttribute("data-project-id")).toBe("proj-b")
    expect(
      container.querySelector('[data-testid="project-detail-title"]')
        ?.textContent,
    ).toBe("肝脏项目 B")

    await act(async () => {
      root.unmount()
    })
  })

  it("prunes unauthorized recent studies and restricts Ctrl+K search strictly to authorized projects", async () => {
    // Seed localStorage with stale recent entries for both proj-a and proj-b
    savePersistedWorkspaceState("ws-ms24-test", {
      schemaVersion: 1,
      activeView: "workbench",
      activeProjectId: "proj-b",
      activeStudy: null,
      sidebarCollapsed: false,
      recentStudies: [
        {
          workspaceId: "ws-ms24-test",
          projectId: "proj-a",
          projectName: "授权项目 A",
          volumeId: "vol-a",
          volumeRevision: 1,
          volumeName: "CRLM-A",
          segmentationId: "seg-a",
          segmentationRevision: 1,
          draftId: null,
          sliceIndex: 32,
          sliceCount: 75,
          spacingMm: [0.816, 0.816, 5.0],
          status: "reference",
          visitedAt: MOCK_TIME,
        },
        {
          workspaceId: "ws-ms24-test",
          projectId: "proj-b",
          projectName: "未授权机密项目 B",
          volumeId: "vol-b",
          volumeRevision: 1,
          volumeName: "SECRET-CRLM-B",
          segmentationId: "seg-b",
          segmentationRevision: 1,
          draftId: null,
          sliceIndex: 18,
          sliceCount: 75,
          spacingMm: [0.816, 0.816, 5.0],
          status: "draft",
          visitedAt: MOCK_TIME,
        },
      ],
    })

    // Pure helper check
    const pruned = pruneRecentPositionsByAuthorization(
      [
        {
          workspaceId: "ws-ms24-test",
          projectId: "proj-a",
          projectName: "授权项目 A",
          volumeId: "vol-a",
          volumeRevision: 1,
          volumeName: "CRLM-A",
          segmentationId: null,
          segmentationRevision: null,
          draftId: null,
          sliceIndex: 32,
          sliceCount: 75,
          spacingMm: [0.816, 0.816, 5.0],
          status: "reference",
          visitedAt: MOCK_TIME,
        },
        {
          workspaceId: "ws-ms24-test",
          projectId: "proj-b",
          projectName: "未授权机密项目 B",
          volumeId: "vol-b",
          volumeRevision: 1,
          volumeName: "SECRET-CRLM-B",
          segmentationId: null,
          segmentationRevision: null,
          draftId: null,
          sliceIndex: 18,
          sliceCount: 75,
          spacingMm: [0.816, 0.816, 5.0],
          status: "draft",
          visitedAt: MOCK_TIME,
        },
      ],
      new Set(["proj-a"]),
    )
    expect(pruned.map((r) => r.projectId)).toEqual(["proj-a"])

    const filtered = filterAuthorizedSearchResults(
      "SECRET",
      [
        {
          schemaVersion: 1,
          workspaceId: "ws-ms24-test",
          projectId: "proj-a",
          name: "授权项目 A",
          artifactCount: 2,
          entrySceneRef: null,
          createdAt: MOCK_TIME,
          updatedAt: MOCK_TIME,
        },
      ],
      [],
      pruned,
    )
    expect(filtered.projects).toHaveLength(0)
    expect(filtered.studies).toHaveLength(0)
    expect(filtered.recents).toHaveLength(0)

    // Render App with restricted token allowing ONLY proj-a
    const mock = createMockCoreFetch({
      allowedProjectIds: ["proj-a"],
      projects: [
        {
          projectId: "proj-a",
          name: "授权项目 A",
          studies: [
            {
              volumeId: "vol-a",
              volumeName: "CRLM-A",
              nz: 75,
              spacing: [0.816, 0.816, 5.0],
              segId: "seg-a",
              segName: "CRLM-SEG-A",
              drafts: [],
            },
          ],
        },
        {
          projectId: "proj-b",
          name: "未授权机密项目 B",
          studies: [
            {
              volumeId: "vol-b",
              volumeName: "SECRET-CRLM-B",
              nz: 75,
              spacing: [0.816, 0.816, 5.0],
              segId: "seg-b",
              segName: "SECRET-SEG-B",
              drafts: [],
            },
          ],
        },
      ],
    })

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:42401"
          initialWorkspaceId="ws-ms24-test"
          initialToken="tok-restricted-a"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushMicrotasks()

    // Unauthorized Project B must NOT appear anywhere in Workbench
    expect(container.textContent).toContain("授权项目 A")
    expect(container.textContent).not.toContain("未授权机密项目 B")
    expect(container.textContent).not.toContain("SECRET-CRLM-B")

    // Trigger Ctrl+K global search
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      )
    })
    await flushMicrotasks(2)

    const searchDialog = container.querySelector(
      '[data-testid="global-search-dialog"]',
    )
    expect(searchDialog).not.toBeNull()
    expect(searchDialog?.textContent).toContain("授权项目 A")
    expect(searchDialog?.textContent).not.toContain("未授权机密项目 B")
    expect(searchDialog?.textContent).not.toContain("SECRET-CRLM-B")

    // Click recent study entry in Ctrl+K to return directly to slice 32
    const recentItem = container.querySelector(
      '[data-testid="search-recent-proj-a-vol-a"]',
    ) as HTMLButtonElement | null
    expect(recentItem).not.toBeNull()
    await act(async () => {
      recentItem?.click()
    })
    await flushMicrotasks()

    expect(
      container.querySelector('[data-testid="study-workspace-view"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="slice-indicator"]')?.textContent,
    ).toContain("33 / 75")

    await act(async () => {
      root.unmount()
    })
  })

  it("handles failed streaming import with sanitized error, safe return to project, and independent draft creation", async () => {
    const mock = createMockCoreFetch({
      failNextImport: true,
      projects: [
        {
          projectId: "proj-origin",
          name: "原始项目",
          studies: [
            {
              volumeId: "vol-existing",
              volumeName: "Existing CT",
              nz: 40,
              spacing: [1.0, 1.0, 2.5],
              segId: "seg-existing",
              segName: "Existing SEG",
              drafts: [],
            },
          ],
        },
      ],
    })

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:42401"
          initialWorkspaceId="ws-ms24-test"
          initialToken="tok-main"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushMicrotasks()

    // Enter proj-origin
    const railProj = container.querySelector(
      '[data-testid="rail-project-proj-origin"]',
    ) as HTMLButtonElement
    await act(async () => {
      railProj.click()
    })
    await flushMicrotasks()

    // Open Import Dialog
    const importBtn = container.querySelector(
      '[data-testid="project-import-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      importBtn.click()
    })
    await flushMicrotasks(2)

    const ctInput = container.querySelector(
      '[data-testid="import-ct-files-input"]',
    ) as HTMLInputElement
    const badFile = new File([new Uint8Array([1, 2, 3, 4])], "corrupt.dcm", {
      type: "application/dicom",
    })
    const dt = new DataTransfer()
    dt.items.add(badFile)
    Object.defineProperty(ctInput, "files", { value: dt.files })
    await act(async () => {
      ctInput.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await flushMicrotasks(2)

    const submitBtn = container.querySelector(
      '[data-testid="import-submit-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      submitBtn.click()
    })
    await flushMicrotasks(12)

    // Failure alert is shown, host path is sanitized, and Return to Project restores proj-origin cleanly
    const errAlert = container.querySelector('[data-testid="import-error-alert"]')
    expect(errAlert).not.toBeNull()
    expect(errAlert?.textContent).toContain("CORRUPT_ASSET")
    expect(errAlert?.textContent).not.toContain("C:\\Users")

    const returnBtn = container.querySelector(
      '[data-testid="import-return-project-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      returnBtn.click()
    })
    await flushMicrotasks()

    expect(
      container
        .querySelector('[data-testid="project-detail-view"]')
        ?.getAttribute("data-project-id"),
    ).toBe("proj-origin")
    expect(
      container.querySelector('[data-testid="project-study-card-vol-existing"]'),
    ).not.toBeNull()

    // Open existing study and create an independent draft
    const openStudyBtn = container.querySelector(
      '[data-testid="open-study-vol-existing"]',
    ) as HTMLButtonElement
    await act(async () => {
      openStudyBtn.click()
    })
    await flushMicrotasks()

    expect(
      container.querySelector('[data-testid="medical-canvas"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="inspector-slice-count"]')?.textContent,
    ).toContain("40 层")
    expect(
      container.querySelector('[data-testid="inspector-spacing-mm"]')?.textContent,
    ).toContain("1.00 × 1.00 × 2.50 mm")

    const createDraftBtn = container.querySelector(
      '[data-testid="study-create-draft-btn"]',
    ) as HTMLButtonElement
    await act(async () => {
      createDraftBtn.click()
    })
    await flushMicrotasks()

    const draftsList = container.querySelector('[data-testid="study-drafts-list"]')
    expect(draftsList?.textContent).toContain("draft-proj-origin-")

    await act(async () => {
      root.unmount()
    })
  })

  it("prevents delayed draft.create from Study A from hijacking Study B or overwriting localStorage", async () => {
    let releaseDraftA!: () => void
    const draftADeferred = new Promise<void>((resolve) => {
      releaseDraftA = resolve
    })

    const mock = createMockCoreFetch({
      projects: [
        {
          projectId: "proj-a",
          name: "研究项目 A",
          studies: [
            {
              volumeId: "vol-a",
              volumeName: "CRLM-Study-A",
              nz: 60,
              spacing: [0.8, 0.8, 2.0],
              segId: "seg-a",
              segName: "SEG-A",
              drafts: [],
            },
          ],
        },
        {
          projectId: "proj-b",
          name: "研究项目 B",
          studies: [
            {
              volumeId: "vol-b",
              volumeName: "CRLM-Study-B",
              nz: 60,
              spacing: [0.8, 0.8, 2.0],
              segId: "seg-b",
              segName: "SEG-B",
              drafts: [
                {
                  draftId: "draft-existing-b",
                  artifactId: "seg-b",
                  baseRev: 1,
                  headRev: 1,
                },
              ],
            },
          ],
        },
      ],
      delayDraftCreate: async (projectId) => {
        if (projectId === "proj-a") {
          await draftADeferred
        }
      },
    })

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:42401"
          initialWorkspaceId="ws-ms24-test"
          initialToken="tok-owner"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushMicrotasks()

    // Enter Project A -> Open Study A
    await act(async () => {
      ;(
        container?.querySelector(
          '[data-testid="rail-project-proj-a"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    await act(async () => {
      ;(
        container?.querySelector(
          '[data-testid="open-study-vol-a"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()

    // Trigger slow draft.create on Study A
    await act(async () => {
      ;(
        container?.querySelector(
          '[data-testid="study-create-draft-btn"]',
        ) as HTMLButtonElement
      ).click()
    })

    // Immediately switch to Study B via Ctrl+K while Study A draft.create is still pending
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      )
    })
    await flushMicrotasks(2)
    await act(async () => {
      ;(
        container?.querySelector(
          '[data-testid="search-study-proj-b-vol-b"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()

    // Now release Study A's delayed draft.create
    releaseDraftA()
    await flushMicrotasks(10)

    // Active view MUST still be Study B with Study B's own draft intact
    const studyView = container.querySelector('[data-testid="study-workspace-view"]')
    expect(studyView?.getAttribute("data-project-id")).toBe("proj-b")
    expect(studyView?.getAttribute("data-volume-id")).toBe("vol-b")
    expect(
      container.querySelector('[data-testid="study-drafts-list"]')?.textContent,
    ).toContain("draft-existing-b")
    expect(
      container.querySelector('[data-testid="study-drafts-list"]')?.textContent,
    ).not.toContain("draft-proj-a-")

    // Persisted localStorage MUST still point to Study B and Study B's draft
    const persistedRaw = window.localStorage.getItem(
      "medical-spatial:studio:workspace:v1:ws-ms24-test",
    )
    expect(persistedRaw).not.toBeNull()
    const persisted = JSON.parse(persistedRaw!) as {
      activeProjectId: string
      activeStudy: { projectId: string; volumeId: string; draftId: string | null }
    }
    expect(persisted.activeProjectId).toBe("proj-b")
    expect(persisted.activeStudy.projectId).toBe("proj-b")
    expect(persisted.activeStudy.volumeId).toBe("vol-b")
    expect(persisted.activeStudy.draftId).toBe("draft-existing-b")

    await act(async () => {
      root.unmount()
    })
  })

  it("clears stale projects from DOM, rail, and Ctrl+K on credential switch to 401/403 or restricted token", async () => {
    const mock = createMockCoreFetch({
      projects: [
        {
          projectId: "proj-a",
          name: "授权项目 A",
          studies: [
            {
              volumeId: "vol-a",
              volumeName: "Study-A",
              nz: 32,
              spacing: [1, 1, 2],
              drafts: [],
            },
          ],
        },
        {
          projectId: "proj-b",
          name: "机密项目 B",
          studies: [
            {
              volumeId: "vol-b",
              volumeName: "Secret-Study-B",
              nz: 32,
              spacing: [1, 1, 2],
              drafts: [],
            },
          ],
        },
      ],
      resolveTokenAccess: (cred) => {
        if (cred === "tok-owner") return "all"
        if (cred === "tok-restricted-a") return ["proj-a"]
        if (cred === "tok-forbidden-403") return "forbidden"
        return "unauthorized"
      },
    })

    container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:42401"
          initialWorkspaceId="ws-ms24-test"
          initialToken="tok-owner"
          fetchImpl={mock.fetchImpl}
        />,
      )
    })
    await flushMicrotasks()

    expect(container.textContent).toContain("授权项目 A")
    expect(container.textContent).toContain("机密项目 B")

    // Helper to apply a new token via ConnectionDialog
    const switchCredentialViaDialog = async (nextToken: string) => {
      await act(async () => {
        ;(
          container?.querySelector(
            '[data-testid="connection-btn"]',
          ) as HTMLButtonElement
        ).click()
      })
      await flushMicrotasks(2)
      const tokenInput = container?.querySelector(
        '[data-testid="conn-token-input"]',
      ) as HTMLInputElement
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set
      await act(async () => {
        valueSetter?.call(tokenInput, nextToken)
        tokenInput.dispatchEvent(new Event("input", { bubbles: true }))
        tokenInput.dispatchEvent(new Event("change", { bubbles: true }))
      })
      await act(async () => {
        ;(
          container?.querySelector(
            '[data-testid="conn-apply-btn"]',
          ) as HTMLButtonElement
        ).click()
      })
      await flushMicrotasks(10)
    }

    // 1) Switch to revoked/invalid 401 token -> stale projects MUST be completely purged
    await switchCredentialViaDialog("tok-revoked-401")
    expect(
      container.querySelector('[data-testid="workspace-error-alert"]')?.textContent,
    ).toContain("UNAUTHORIZED")
    expect(container.textContent).not.toContain("授权项目 A")
    expect(container.textContent).not.toContain("机密项目 B")

    // Verify Ctrl+K has zero stale entries after 401
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      )
    })
    await flushMicrotasks(2)
    expect(
      container.querySelector('[data-testid="global-search-empty"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="global-search-dialog"]')?.textContent,
    ).not.toContain("授权项目 A")
    expect(
      container.querySelector('[data-testid="global-search-dialog"]')?.textContent,
    ).not.toContain("机密项目 B")

    // Close Ctrl+K
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      )
    })

    // 2) Switch to restricted single-project token via ConnectionDialog -> ONLY proj-a visible
    await switchCredentialViaDialog("tok-restricted-a")
    expect(container.textContent).toContain("授权项目 A")
    expect(container.textContent).not.toContain("机密项目 B")

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      )
    })
    await flushMicrotasks(2)
    const searchText =
      container.querySelector('[data-testid="global-search-dialog"]')?.textContent ??
      ""
    expect(searchText).toContain("授权项目 A")
    expect(searchText).not.toContain("机密项目 B")

    await act(async () => {
      root.unmount()
    })
  })
})
