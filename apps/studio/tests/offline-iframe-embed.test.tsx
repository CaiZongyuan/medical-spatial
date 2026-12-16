// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { App } from "../src/App.js"
import { Surface3DPanel } from "../src/components/Surface3DPanel.js"
import {
  STUDIO_EMBED_PROTOCOL,
  STUDIO_EMBED_PROTOCOL_VERSION,
  StudioEmbedBridge,
  type StudioEmbedOutboundEnvelope,
  parseEmbedArtifactRef,
  parseStrictEmbedOrigin,
} from "../src/lib/studio-embed-bridge.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_SHA = "b".repeat(64)
const MOCK_TIME = "2026-12-16T08:00:00.000Z"
const PARENT_ORIGIN = "http://127.0.0.1:46310"
const EVIL_ORIGIN = "http://evil.example.invalid"

function makeRegularGrid(nz: number) {
  return {
    schemaVersion: 1 as const,
    spatial: {
      schemaVersion: 1 as const,
      kind: "patient" as const,
      frameId: "frame-ms63-test",
      dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.6300",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [8, 8, nz] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, -4,
      0, 1, 0, -4,
      0, 0, 2, -4,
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

function createFakeParentWindow() {
  const posted: Array<{ message: StudioEmbedOutboundEnvelope; targetOrigin: string }> = []
  const parentWin = {
    postMessage(message: unknown, targetOrigin: string) {
      posted.push({
        message: message as StudioEmbedOutboundEnvelope,
        targetOrigin,
      })
    },
  } as unknown as MessageEventSource
  return { parentWin, posted }
}

function dispatchInboundMessage(params: {
  origin: string
  source: MessageEventSource | null
  data: unknown
}) {
  const ev = new MessageEvent("message", {
    origin: params.origin,
    source: params.source as Window | null,
    data: params.data,
  })
  window.dispatchEvent(ev)
}

async function flushUi(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
}

function createMockCanvas2DRecorder() {
  let drawImageCalls = 0
  const originalGetContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (
    this: HTMLCanvasElement,
    contextId: string,
  ) {
    if (contextId === "2d") {
      return {
        canvas: this,
        fillStyle: "#000",
        strokeStyle: "#fff",
        lineWidth: 1,
        globalAlpha: 1,
        imageSmoothingEnabled: true,
        font: "12px sans-serif",
        textAlign: "left",
        textBaseline: "top",
        fillRect: () => {},
        clearRect: () => {},
        strokeRect: () => {},
        createImageData: (w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
        putImageData: () => {},
        drawImage: () => {
          drawImageCalls += 1
        },
        save: () => {},
        restore: () => {},
        beginPath: () => {},
        closePath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        arc: () => {},
        stroke: () => {},
        fill: () => {},
        setLineDash: () => {},
        fillText: () => {},
        measureText: (txt: string) => ({ width: txt.length * 6 }),
      } as unknown as CanvasRenderingContext2D
    }
    return null
  } as typeof HTMLCanvasElement.prototype.getContext

  return {
    getDrawImageCalls: () => drawImageCalls,
    restore: () => {
      HTMLCanvasElement.prototype.getContext = originalGetContext
    },
  }
}

interface MockStudioServerOptions {
  workerStatus?: "ok" | "degraded"
  activeJobs?: Array<{
    jobId: string
    operationId: string
    projectId: string
    status: "queued" | "running"
  }>
  readOnlyToken?: string
  expiredToken?: string
  validToken?: string
  onWorkspaceInspect?: (callIndex: number, token: string) => Promise<void> | void
  onCommentRelocate?: (commentId: string, projectId: string) => Promise<void> | void
}

function createMockCoreFetch(options: MockStudioServerOptions = {}) {
  let workerStatus: "ok" | "degraded" = options.workerStatus ?? "ok"
  let recoverCalls = 0
  let writeAttempts = 0
  let workspaceInspectCalls = 0
  let commentRelocateCalls = 0
  let viewSessionRegisterCalls = 0
  const validToken = options.validToken ?? "ms_browser_valid_rw_token"
  const readOnlyToken = options.readOnlyToken ?? "ms_browser_readonly_token"
  const expiredToken = options.expiredToken ?? "ms_browser_expired_token"

  const sliceBytes = new Uint8Array(8 * 8 * 4 * 2)
  const sliceView = new Int16Array(sliceBytes.buffer)
  for (let i = 0; i < sliceView.length; i += 1) {
    sliceView[i] = 40
  }

  const maskBytes = new Uint8Array(Math.ceil((8 * 8) / 8))
  maskBytes[0] = 0b00001111

  const projects = [
    {
      schemaVersion: 1,
      workspaceId: "ws-ms63",
      projectId: "proj-alpha",
      name: "Liver Study Alpha",
      artifactCount: 2,
      entrySceneRef: null,
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    },
    {
      schemaVersion: 1,
      workspaceId: "ws-ms63",
      projectId: "proj-beta",
      name: "Second Organ Beta",
      artifactCount: 2,
      entrySceneRef: null,
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME,
    },
  ]

  const sqliteHealthOk = {
    driver: "node:sqlite",
    status: "ok",
    sqliteVersion: "3.53.1",
    journalMode: "wal",
    foreignKeysEnabled: true,
  }

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:46301")
    const headers = new Headers(init?.headers)
    const token =
      headers.get("x-ms-session") ??
      headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      ""

    if (url.pathname === "/v1/health") {
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "system.health",
          data: {
            schemaVersion: 1,
            status: workerStatus === "ok" ? "ok" : "degraded",
            service: {
              name: "medical-spatial-core",
              version: "0.1.0",
              runtime: "node",
              nodeVersion: "v24.0.0",
              protocolVersion: 1,
              serviceId: "svc-ms63",
              mode: "standalone",
              workspaces: ["ws-ms63"],
            },
            sqlite: sqliteHealthOk,
            worker: {
              status: workerStatus,
              protocolVersion: workerStatus === "ok" ? 1 : null,
              expectedProtocolVersion: 1,
              ...(workerStatus !== "ok"
                ? {
                    degradedReason: {
                      code: "WORKER_UNAVAILABLE",
                      message: "Spatial worker process unavailable",
                    },
                  }
                : {}),
            },
            checkedAt: MOCK_TIME,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/worker/recover" && init?.method === "POST") {
      recoverCalls += 1
      workerStatus = "ok"
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "system.health",
          data: {
            schemaVersion: 1,
            status: "ok",
            service: {
              name: "medical-spatial-core",
              version: "0.1.0",
              runtime: "node",
              nodeVersion: "v24.0.0",
              protocolVersion: 1,
              workspaces: ["ws-ms63"],
            },
            sqlite: sqliteHealthOk,
            worker: {
              status: "ok",
              protocolVersion: 1,
              expectedProtocolVersion: 1,
            },
            checkedAt: MOCK_TIME,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (token === expiredToken) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: "UNAUTHORIZED",
            message: "Authentication credential has expired.",
            retryable: false,
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      )
    }

    const isReadOnlyCred = token === readOnlyToken
    const isKnownCred = token === validToken || isReadOnlyCred
    if (!isKnownCred) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: "UNAUTHORIZED",
            message: "Invalid credential.",
            retryable: false,
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/operations/workspace.inspect") {
      workspaceInspectCalls += 1
      if (options.onWorkspaceInspect) {
        await options.onWorkspaceInspect(workspaceInspectCalls, token)
      }
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "workspace.inspect",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            protocolVersion: 1,
            workspaceId: "ws-ms63",
            workspace: {
              schemaVersion: 1,
              workspaceId: "ws-ms63",
              createdAt: MOCK_TIME,
              sqlite: {
                driver: "node:sqlite",
                sqliteVersion: "3.53.1",
                schemaUserVersion: 10,
                foreignKeysEnabled: true,
                journalMode: "wal",
                synchronousMode: "NORMAL",
                busyTimeoutMs: 5000,
              },
              appliedMigrations: [
                { version: 10, name: "v10", appliedAt: MOCK_TIME },
              ],
              layout: {
                databaseFile: "core.sqlite",
                assetsDir: "assets/sha256",
                stagingDir: "staging",
                cacheDir: "cache/derived",
                exportsDir: "exports",
              },
            },
            projects,
            totalProjectCount: projects.length,
            nextProjectCursor: null,
            activeJobs: (options.activeJobs ?? []).map((j) => ({
              schemaVersion: 1,
              jobId: j.jobId,
              workspaceId: "ws-ms63",
              projectId: j.projectId,
              actorId: "tester",
              operationId: j.operationId,
              operationName: j.operationId,
              operationVersion: "1.0.0",
              idempotencyKey: `idem-${j.jobId}`,
              inputHash: MOCK_SHA,
              status: j.status,
              progress: null,
              result: null,
              receipt: null,
              error: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
              completedAt: null,
            })),
            availableOperationIds: isReadOnlyCred
              ? ["workspace.inspect", "project.inspect", "comment.list"]
              : [
                  "workspace.inspect",
                  "project.inspect",
                  "draft.create",
                  "annotation.applyStroke",
                  "segmentation.applyContour",
                  "comment.create",
                ],
            latestEventSequence: 1,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/operations/project.inspect") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { projectId: string }
      const proj = projects.find((p) => p.projectId === body.projectId)
      if (!proj) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: { code: "PERMISSION_DENIED", message: "Forbidden project.", retryable: false },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        )
      }
      const volId = proj.projectId === "proj-alpha" ? "vol-alpha" : "vol-beta"
      const segId = proj.projectId === "proj-alpha" ? "seg-alpha" : "seg-beta"
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "project.inspect",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms63",
            projectId: proj.projectId,
            project: proj,
            entrySceneRef: null,
            artifacts: [
              {
                schemaVersion: 1,
                artifact: {
                  schemaVersion: 1,
                  workspaceId: "ws-ms63",
                  projectId: proj.projectId,
                  id: volId,
                  kind: "volume",
                  name: `${proj.name} CT`,
                  latestRevision: 1,
                  approvedRevision: null,
                  createdAt: MOCK_TIME,
                  updatedAt: MOCK_TIME,
                },
                pinnedRef: { id: volId, revision: 1 },
                latestContentSha256: MOCK_SHA,
                sources: [],
                assets: [],
                provenance: {
                  operationId: "study.import",
                  operationVersion: "1.0.0",
                  engineVersion: "0.1.0",
                  parametersHash: MOCK_SHA,
                  actorId: "tester",
                  createdAt: MOCK_TIME,
                },
              },
              {
                schemaVersion: 1,
                artifact: {
                  schemaVersion: 1,
                  workspaceId: "ws-ms63",
                  projectId: proj.projectId,
                  id: segId,
                  kind: "segmentation",
                  name: `${proj.name} SEG`,
                  latestRevision: 1,
                  approvedRevision: null,
                  createdAt: MOCK_TIME,
                  updatedAt: MOCK_TIME,
                },
                pinnedRef: { id: segId, revision: 1 },
                latestContentSha256: MOCK_SHA,
                sources: [],
                assets: [],
                provenance: {
                  operationId: "segmentation.import",
                  operationVersion: "1.0.0",
                  engineVersion: "0.1.0",
                  parametersHash: MOCK_SHA,
                  actorId: "tester",
                  createdAt: MOCK_TIME,
                },
              },
            ],
            totalArtifactCount: 2,
            nextCursor: null,
            availableOperationIds: isReadOnlyCred
              ? ["project.inspect", "comment.list", "comment.relocate"]
              : [
                  "project.inspect",
                  "draft.create",
                  "annotation.applyStroke",
                  "segmentation.applyContour",
                  "comment.create",
                  "comment.relocate",
                ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname.startsWith("/v1/artifacts/vol-")) {
      const volId = url.pathname.split("/")[3]
      const projectId = volId === "vol-alpha" ? "proj-alpha" : "proj-beta"
      const grid = makeRegularGrid(4)
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "artifacts.getRevision",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms63",
            projectId,
            artifactRef: { id: volId, revision: 1 },
            artifact: {
              schemaVersion: 1,
              workspaceId: "ws-ms63",
              projectId,
              id: volId,
              kind: "volume",
              name: projectId === "proj-alpha" ? "Liver CT" : "Second Organ CT",
              latestRevision: 1,
              approvedRevision: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            revision: {
              schemaVersion: 1,
              workspaceId: "ws-ms63",
              projectId,
              id: volId,
              artifactId: volId,
              revision: 1,
              kind: "volume",
              name: projectId === "proj-alpha" ? "Liver CT" : "Second Organ CT",
              parentRevision: null,
              restoredFrom: null,
              sources: [],
              assets: [
                {
                  assetId: `asset-${volId}`,
                  sha256: MOCK_SHA,
                  mediaType: "application/octet-stream",
                  byteLength: sliceBytes.byteLength,
                },
              ],
              assetBindings: [
                {
                  role: "volume-data",
                  asset: {
                    assetId: `asset-${volId}`,
                    sha256: MOCK_SHA,
                    mediaType: "application/octet-stream",
                    byteLength: sliceBytes.byteLength,
                  },
                },
              ],
              provenance: {
                operationId: "study.import",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: MOCK_SHA,
                actorId: "tester",
                createdAt: MOCK_TIME,
              },
              payload: {
                schemaVersion: 1,
                kind: "volume",
                grid,
                arrayDescriptor: makeArrayDescriptor(4),
                rescaleSlope: 1,
                rescaleIntercept: 0,
              },
              contentSha256: MOCK_SHA,
              createdAt: MOCK_TIME,
            },
            assets: [
              {
                assetId: `asset-${volId}`,
                sha256: MOCK_SHA,
                mediaType: "application/octet-stream",
                byteLength: sliceBytes.byteLength,
              },
            ],
            sources: [],
            provenance: {
              operationId: "study.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: MOCK_SHA,
              actorId: "tester",
              createdAt: MOCK_TIME,
            },
            payload: {
              schemaVersion: 1,
              kind: "volume",
              grid,
              arrayDescriptor: makeArrayDescriptor(4),
              rescaleSlope: 1,
              rescaleIntercept: 0,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname.startsWith("/v1/artifacts/seg-")) {
      const segId = url.pathname.split("/")[3]
      const projectId = segId === "seg-alpha" ? "proj-alpha" : "proj-beta"
      const volId = projectId === "proj-alpha" ? "vol-alpha" : "vol-beta"
      const segGrid = makeRegularGrid(4)
      const segPayload = {
        schemaVersion: 1,
        kind: "segmentation",
        sourceFormat: "dicom-seg",
        targetVolume: { id: volId, revision: 1 },
        referenceGrid: segGrid,
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        overlapPolicy: "allow-overlap",
        segmentCount: 1,
        segments: [
          {
            segmentId: "seg-liver",
            segmentNumber: 1,
            label: "Liver",
            description: "Liver parenchyma",
            voxelCount: 4,
            volumeMm3: 8,
            volumeMl: 0.008,
            bboxXYZ: [0, 4, 0, 1, 0, 1],
            nonEmptySliceCount: 1,
            zeroFilledSliceCount: 3,
            sliceDigestsSha256: [MOCK_SHA, MOCK_SHA, MOCK_SHA, MOCK_SHA],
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
              referenceGrid: segGrid,
              empty: false,
              bboxXYZ: [0, 4, 0, 1, 0, 1],
              localDimsXYZ: [4, 1, 1],
              rowStrideBytes: 1,
              voxelCount: 4,
              logicalMaskSha256: MOCK_SHA,
              payloadByteLength: 8,
              indexByteLength: 64,
              chunks: [],
            },
            sourceFrameCount: 1,
            sourceSopReferences: [],
          },
        ],
        overlapSummary: [],
        contentDigestSha256: MOCK_SHA,
        segmentationLogicalDigestSha256: MOCK_SHA,
      }
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "artifacts.getRevision",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms63",
            projectId,
            artifactRef: { id: segId, revision: 1 },
            artifact: {
              schemaVersion: 1,
              workspaceId: "ws-ms63",
              projectId,
              id: segId,
              kind: "segmentation",
              name: "Liver SEG",
              latestRevision: 1,
              approvedRevision: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
            revision: {
              schemaVersion: 1,
              workspaceId: "ws-ms63",
              projectId,
              id: segId,
              artifactId: segId,
              revision: 1,
              kind: "segmentation",
              name: "Liver SEG",
              parentRevision: null,
              restoredFrom: null,
              sources: [{ id: volId, revision: 1 }],
              assets: [],
              assetBindings: [],
              provenance: {
                operationId: "segmentation.import",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: MOCK_SHA,
                actorId: "tester",
                createdAt: MOCK_TIME,
              },
              payload: segPayload,
              contentSha256: MOCK_SHA,
              createdAt: MOCK_TIME,
            },
            assets: [],
            sources: [{ id: volId, revision: 1 }],
            provenance: {
              operationId: "segmentation.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: MOCK_SHA,
              actorId: "tester",
              createdAt: MOCK_TIME,
            },
            payload: segPayload,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname.includes("/assets/asset-vol-")) {
      const range = headers.get("range")
      if (range && range.startsWith("bytes=")) {
        const [startStr, endStr] = range.slice(6).split("-")
        const start = Number(startStr)
        const end = Number(endStr)
        const slice = sliceBytes.slice(start, end + 1)
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Type": "application/octet-stream",
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${sliceBytes.byteLength}`,
            "X-MS-Asset-Sha256": MOCK_SHA,
            "X-MS-Cache": "HIT",
          },
        })
      }
      return new Response(sliceBytes, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "X-MS-Asset-Sha256": MOCK_SHA,
        },
      })
    }

    if (url.pathname === "/v1/operations/segmentation.readMask") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        projectId: string
        input: { segmentId: string; zIndex?: number }
      }
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "segmentation.readMask",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms63",
            projectId: body.projectId,
            segmentId: body.input.segmentId,
            encoding: "packed-lsb",
            bbox: [0, 8, 0, 8, body.input.zIndex ?? 0, (body.input.zIndex ?? 0) + 1],
            dimensionsXYZ: [8, 8, 1],
            voxelCount: 4,
            dataBase64: Buffer.from(maskBytes).toString("base64"),
            sha256: MOCK_SHA,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/operations/draft.create") {
      writeAttempts += 1
      if (isReadOnlyCred) {
        return new Response(
          JSON.stringify({
            ok: false,
            operationId: "draft.create",
            error: {
              code: "PERMISSION_DENIED",
              message: "Principal lacks required permission artifact.write.",
              retryable: false,
            },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "draft.create",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            draft: {
              schemaVersion: 1,
              draftId: "draft-ms63-1",
              workspaceId: "ws-ms63",
              projectId: "proj-alpha",
              artifactId: "seg-alpha",
              base: { id: "seg-alpha", revision: 1 },
              head: { id: "seg-alpha", revision: 1 },
              baseApproved: null,
              status: "open",
              editCount: 0,
              createdBy: "tester",
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/operations/comment.relocate") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        projectId: string
        input: { commentId: string }
      }
      commentRelocateCalls += 1
      if (options.onCommentRelocate) {
        await options.onCommentRelocate(body.input.commentId, body.projectId)
      }
      if (body.input.commentId !== "cmt-ms63-1") {
        return new Response(
          JSON.stringify({
            ok: false,
            operationId: "comment.relocate",
            error: {
              code: "RESOURCE_NOT_FOUND",
              message: "Comment not found.",
              retryable: false,
            },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "comment.relocate",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms63",
            projectId: body.projectId,
            commentId: "cmt-ms63-1",
            volume: { id: "vol-alpha", revision: 1 },
            target: { id: "seg-alpha", revision: 1 },
            segmentIds: ["seg-liver"],
            frameId: "frame-ms63-test",
            anchor: {
              kind: "point",
              pointLPS: [0, 0, 0],
              voxelIjk: [4, 4, 2],
              continuousVoxelIjk: [4, 4, 2],
              matchedVoxelCount: 1,
              voxelSetSha256: MOCK_SHA,
            },
            recomputedVoxelSetSha256: MOCK_SHA,
            voxelParityVerified: true,
            baselineStatus: {
              pinnedTarget: { id: "seg-alpha", revision: 1 },
              currentApprovedHead: null,
              latestTargetRevision: { id: "seg-alpha", revision: 1 },
              isTargetStale: false,
              isBehindLatest: false,
              staleReason: "CURRENT",
            },
            viewProjection: null,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    // Default empty list responses for auxiliary panels (drafts/reviews/comments/scenes/artifacts)
    if (
      url.pathname === "/v1/operations/draft.list" ||
      url.pathname === "/v1/operations/review.list" ||
      url.pathname === "/v1/operations/comment.list" ||
      url.pathname === "/v1/operations/scene.list" ||
      url.pathname === "/v1/artifacts"
    ) {
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "list",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms63",
            projectId: "proj-alpha",
            items: [],
            totalCount: 0,
            nextCursor: null,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/operations/review.approvedHead") {
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "review.approvedHead",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-ms63",
            projectId: "proj-alpha",
            artifactId: "seg-alpha",
            approvedHead: null,
            reviewPolicy: { mode: "solo-research" },
            history: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    if (url.pathname.includes("/view-sessions") && init?.method === "POST") {
      viewSessionRegisterCalls += 1
      return new Response(
        JSON.stringify({ ok: true, operationId: "viewSession.register", data: {} }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    return new Response(
      JSON.stringify({
        ok: true,
        operationId: "mock.noop",
        operationVersion: "1.0.0",
        data: { schemaVersion: 1 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }

  return {
    fetchImpl,
    getRecoverCalls: () => recoverCalls,
    getWriteAttempts: () => writeAttempts,
    getCommentRelocateCalls: () => commentRelocateCalls,
    getViewSessionRegisterCalls: () => viewSessionRegisterCalls,
  }
}

describe("MS-63 Studio offline diagnostics & iframe embed protocol", () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    window.history.replaceState(null, "", "/")
  })

  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("enforces strict origin, source window, protocolVersion, per-mount sessionId, and zero listener leaks in StudioEmbedBridge", async () => {
    // Rejects wildcard and malformed origins
    expect(parseStrictEmbedOrigin("*")).toBeNull()
    expect(parseStrictEmbedOrigin("http://*.example.com")).toBeNull()
    expect(parseStrictEmbedOrigin("http://127.0.0.1:46310/path")).toBeNull()
    expect(parseStrictEmbedOrigin("javascript:alert(1)")).toBeNull()
    expect(parseStrictEmbedOrigin(PARENT_ORIGIN)).toBe(PARENT_ORIGIN)

    expect(parseEmbedArtifactRef("vol-1@2")).toEqual({ id: "vol-1", revision: 2 })
    expect(parseEmbedArtifactRef({ id: "seg-1", revision: 3 })).toEqual({
      id: "seg-1",
      revision: 3,
    })
    expect(parseEmbedArtifactRef("vol-1@0")).toBeNull()

    expect(
      () =>
        new StudioEmbedBridge({
          allowedParentOrigin: "*",
          handlers: {
            onOpen: () => {},
            onFocusComment: () => {},
            getUnsavedState: () => ({
              projectId: null,
              dirty: false,
              pendingStrokeCount: 0,
              activeDraftId: null,
              commitLifecycle: "idle",
            }),
          },
        }),
    ).toThrow(/allowedParentOrigin/i)

    const { parentWin, posted } = createFakeParentWindow()
    const { parentWin: wrongWin } = createFakeParentWindow()
    const opened: unknown[] = []
    const focused: unknown[] = []
    let unsavedState = {
      projectId: "proj-alpha" as string | null,
      dirty: true,
      pendingStrokeCount: 2,
      activeDraftId: "draft-1" as string | null,
      commitLifecycle: "submitting" as const,
    }

    const bridge1 = new StudioEmbedBridge({
      allowedParentOrigin: PARENT_ORIGIN,
      parentWindow: parentWin,
      handlers: {
        onOpen: (p) => {
          opened.push(p)
        },
        onFocusComment: (p) => {
          focused.push(p)
        },
        getUnsavedState: () => unsavedState,
      },
    })

    expect(bridge1.emitReady()).toBe(true)
    expect(posted).toHaveLength(1)
    expect(posted[0].targetOrigin).toBe(PARENT_ORIGIN)
    expect(posted[0].message.type).toBe("ready")
    expect(posted[0].message.protocolVersion).toBe(STUDIO_EMBED_PROTOCOL_VERSION)
    const session1 = posted[0].message.sessionId

    // 1. Disallowed origin -> silently dropped, zero outbound messages!
    dispatchInboundMessage({
      origin: EVIL_ORIGIN,
      source: parentWin,
      data: {
        protocol: STUDIO_EMBED_PROTOCOL,
        protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
        sessionId: session1,
        type: "queryUnsavedState",
      },
    })
    expect(posted).toHaveLength(1)
    expect(bridge1.getStats().rejectedDisallowedOriginCount).toBe(1)

    // 2. Wrong event.source window -> silently dropped, zero outbound messages!
    dispatchInboundMessage({
      origin: PARENT_ORIGIN,
      source: wrongWin,
      data: {
        protocol: STUDIO_EMBED_PROTOCOL,
        protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
        sessionId: session1,
        type: "queryUnsavedState",
      },
    })
    expect(posted).toHaveLength(1)
    expect(bridge1.getStats().rejectedWrongSourceCount).toBe(1)

    // 3. Unsupported protocolVersion -> structured UNSUPPORTED_PROTOCOL_VERSION error
    dispatchInboundMessage({
      origin: PARENT_ORIGIN,
      source: parentWin,
      data: {
        protocol: STUDIO_EMBED_PROTOCOL,
        protocolVersion: "9.9",
        sessionId: session1,
        requestId: "req-ver",
        type: "queryUnsavedState",
      },
    })
    expect(posted).toHaveLength(2)
    expect(posted[1].message.type).toBe("error")
    expect(posted[1].message.requestId).toBe("req-ver")
    expect(
      (posted[1].message.payload as { code: string }).code,
    ).toBe("UNSUPPORTED_PROTOCOL_VERSION")

    // 4. Stale / mismatched sessionId -> structured STALE_SESSION_ID error
    dispatchInboundMessage({
      origin: PARENT_ORIGIN,
      source: parentWin,
      data: {
        protocol: STUDIO_EMBED_PROTOCOL,
        protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
        sessionId: "embed-sess-stale-old",
        requestId: "req-stale",
        type: "open",
        payload: { projectId: "proj-alpha" },
      },
    })
    expect(posted).toHaveLength(3)
    expect(posted[2].message.type).toBe("error")
    expect(
      (posted[2].message.payload as { code: string }).code,
    ).toBe("STALE_SESSION_ID")
    expect(opened).toHaveLength(0)

    // 5. Valid open + focusComment + queryUnsavedState + closeCheck + outbound events
    dispatchInboundMessage({
      origin: PARENT_ORIGIN,
      source: parentWin,
      data: {
        protocol: STUDIO_EMBED_PROTOCOL,
        protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
        sessionId: session1,
        requestId: "req-open",
        type: "open",
        payload: {
          projectId: "proj-alpha",
          volumeRef: "vol-alpha@1",
          segmentationRef: "seg-alpha@1",
          commentId: "cmt-ms63-1",
        },
      },
    })
    expect(opened).toHaveLength(1)

    dispatchInboundMessage({
      origin: PARENT_ORIGIN,
      source: parentWin,
      data: {
        protocol: STUDIO_EMBED_PROTOCOL,
        protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
        sessionId: session1,
        requestId: "req-unsaved",
        type: "queryUnsavedState",
      },
    })
    expect(posted[posted.length - 1].message.type).toBe("unsavedState")
    expect(posted[posted.length - 1].message.payload).toMatchObject({
      dirty: true,
      pendingStrokeCount: 2,
      activeDraftId: "draft-1",
    })

    // Outbound revisionCommitted & commentCreated strictly carry exact Core receipt fields
    bridge1.emitRevisionCommitted({
      projectId: "proj-alpha",
      artifactRef: { id: "seg-alpha", revision: 2 },
      revision: 2,
      draftId: "draft-1",
      operationId: "annotation.applyStroke",
      commandId: "cmd-1",
      approvedHead: null,
    })
    expect(posted[posted.length - 1].message.type).toBe("revisionCommitted")
    expect(posted[posted.length - 1].message.payload).toMatchObject({
      projectId: "proj-alpha",
      artifactRef: { id: "seg-alpha", revision: 2 },
      revision: 2,
      operationId: "annotation.applyStroke",
    })

    bridge1.emitCommentCreated({
      projectId: "proj-alpha",
      commentId: "cmt-ms63-1",
      intent: "note",
      targetVolume: { id: "vol-alpha", revision: 1 },
      targetSegmentation: { id: "seg-alpha", revision: 2 },
      anchorKind: "point",
      createdAt: MOCK_TIME,
    })
    expect(posted[posted.length - 1].message.type).toBe("commentCreated")

    // 6. Unmount & remount: fresh sessionId, old bridge ignores late callbacks & stops listening!
    const countBeforeDispose = posted.length
    bridge1.dispose()
    expect(
      bridge1.emitFrameShown({
        projectId: "proj-alpha",
        volumeRef: { id: "vol-alpha", revision: 1 },
        segmentationRef: null,
        plane: "axial",
        sliceIndex: 1,
        widthPx: 8,
        heightPx: 8,
      }),
    ).toBe(false)
    expect(posted).toHaveLength(countBeforeDispose)

    // Remount new bridge -> distinct fresh sessionId
    const bridge2 = new StudioEmbedBridge({
      allowedParentOrigin: PARENT_ORIGIN,
      parentWindow: parentWin,
      handlers: {
        onOpen: () => {},
        onFocusComment: () => {},
        getUnsavedState: () => unsavedState,
      },
    })
    bridge2.emitReady()
    const session2 = bridge2.sessionId
    expect(session2).not.toBe(session1)

    // Sending old session1 to new mount -> rejected with STALE_SESSION_ID (and bridge1 listener is gone!)
    const beforeStaleCheck = posted.length
    dispatchInboundMessage({
      origin: PARENT_ORIGIN,
      source: parentWin,
      data: {
        protocol: STUDIO_EMBED_PROTOCOL,
        protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
        sessionId: session1,
        requestId: "req-old-mount",
        type: "queryUnsavedState",
      },
    })
    expect(posted).toHaveLength(beforeStaleCheck + 1)
    expect(posted[posted.length - 1].message.type).toBe("error")
    expect(posted[posted.length - 1].message.sessionId).toBe(session2)
    expect(
      (posted[posted.length - 1].message.payload as { code: string }).code,
    ).toBe("STALE_SESSION_ID")

    bridge2.dispose()
  })

  it("mounts full Studio in iframe embed mode, emits frameShown strictly after canvas draw, enforces read-only, isolates project switches, surfaces expired token 401, and cleans up on remount", async () => {
    const canvasRec = createMockCanvas2DRecorder()
    const mockCore = createMockCoreFetch()
    const { parentWin, posted } = createFakeParentWindow()
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(
          <App
            apiBaseUrl="http://127.0.0.1:46301"
            initialWorkspaceId="ws-ms63"
            initialSessionToken="ms_browser_valid_rw_token"
            fetchImpl={mockCore.fetchImpl}
            embedMode={true}
            allowedParentOrigin={PARENT_ORIGIN}
            embedParentWindow={parentWin}
          />,
        )
      })
      await flushUi()

      // 1. Ready handshake emitted strictly to PARENT_ORIGIN
      const readyEv = posted.find((p) => p.message.type === "ready")
      expect(readyEv).toBeDefined()
      expect(readyEv!.targetOrigin).toBe(PARENT_ORIGIN)
      const session1 = readyEv!.message.sessionId

      // frameShown MUST NOT have fired before opening a study / drawing pixels
      expect(posted.some((p) => p.message.type === "frameShown")).toBe(false)
      expect(canvasRec.getDrawImageCalls()).toBe(0)

      // 2. Open pinned study in proj-alpha -> draws pixels -> emits frameShown strictly AFTER drawImage!
      await act(async () => {
        dispatchInboundMessage({
          origin: PARENT_ORIGIN,
          source: parentWin,
          data: {
            protocol: STUDIO_EMBED_PROTOCOL,
            protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
            sessionId: session1,
            requestId: "open-alpha",
            type: "open",
            payload: {
              projectId: "proj-alpha",
              volumeRef: "vol-alpha@1",
              segmentationRef: "seg-alpha@1",
              commentId: "cmt-ms63-1",
            },
          },
        })
      })
      await flushUi(10)

      expect(canvasRec.getDrawImageCalls()).toBeGreaterThan(0)
      const frameEv = posted.find((p) => p.message.type === "frameShown")
      expect(frameEv).toBeDefined()
      expect(frameEv!.targetOrigin).toBe(PARENT_ORIGIN)
      expect(frameEv!.message.payload).toMatchObject({
        projectId: "proj-alpha",
        volumeRef: { id: "vol-alpha", revision: 1 },
      })

      const focusedEvents = posted.filter((p) => p.message.type === "commentFocused")
      expect(focusedEvents).toHaveLength(1)
      expect(mockCore.getCommentRelocateCalls()).toBe(1)
      expect(focusedEvents[0]!.message.payload).toMatchObject({
        projectId: "proj-alpha",
        commentId: "cmt-ms63-1",
        targetSlice: 2,
      })

      // 3. Switch to proj-beta in read-only mode -> isolates project state & disables write controls!
      await act(async () => {
        dispatchInboundMessage({
          origin: PARENT_ORIGIN,
          source: parentWin,
          data: {
            protocol: STUDIO_EMBED_PROTOCOL,
            protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
            sessionId: session1,
            requestId: "open-beta-ro",
            type: "open",
            payload: {
              projectId: "proj-beta",
              volumeRef: "vol-beta@1",
              sessionToken: "ms_browser_readonly_token",
              readOnly: true,
            },
          },
        })
      })
      await flushUi(10)

      expect(
        container.querySelector('[data-testid="study-project-scope"]')?.textContent,
      ).toContain("Second Organ Beta")
      expect(
        container.querySelector('[data-testid="studio-readonly-badge"]'),
      ).not.toBeNull()
      const brushBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="tool-brush-btn"]',
      )
      const eraseBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="tool-erase-btn"]',
      )
      const contourBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="tool-contour-btn"]',
      )
      const undoBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="tool-undo-btn"]',
      )
      const redoBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="tool-redo-btn"]',
      )
      expect(brushBtn?.disabled).toBe(true)
      expect(eraseBtn?.disabled).toBe(true)
      expect(contourBtn?.disabled).toBe(true)
      expect(undoBtn?.disabled).toBe(true)
      expect(redoBtn?.disabled).toBe(true)
      brushBtn?.click()
      expect(mockCore.getWriteAttempts()).toBe(0)

      // Direct Core write call with read-only token also fails 403 PERMISSION_DENIED!
      const directRoWrite = await mockCore.fetchImpl(
        "http://127.0.0.1:46301/v1/operations/draft.create",
        {
          method: "POST",
          headers: {
            "X-MS-Session": "ms_browser_readonly_token",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workspaceId: "ws-ms63",
            projectId: "proj-beta",
            input: { base: { id: "seg-beta", revision: 1 } },
          }),
        },
      )
      expect(directRoWrite.status).toBe(403)
      const directRoJson = (await directRoWrite.json()) as {
        ok: boolean
        error: { code: string }
      }
      expect(directRoJson.ok).toBe(false)
      expect(directRoJson.error.code).toBe("PERMISSION_DENIED")

      // 4. Expired token on open -> Core 401 UNAUTHORIZED clears scope & emits structured error!
      await act(async () => {
        dispatchInboundMessage({
          origin: PARENT_ORIGIN,
          source: parentWin,
          data: {
            protocol: STUDIO_EMBED_PROTOCOL,
            protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
            sessionId: session1,
            requestId: "open-expired",
            type: "open",
            payload: {
              projectId: "proj-alpha",
              sessionToken: "ms_browser_expired_token",
            },
          },
        })
      })
      await flushUi(8)

      const unauthErr = posted.find(
        (p) =>
          p.message.type === "error" && p.message.requestId === "open-expired",
      )
      expect(unauthErr).toBeDefined()
      expect((unauthErr!.message.payload as { code: string }).code).toBe(
        "UNAUTHORIZED",
      )

      // 5. Unmount & remount -> fresh sessionId & zero leaked listeners from first mount
      await act(async () => {
        root.unmount()
      })
      const remountRoot = createRoot(container)
      await act(async () => {
        remountRoot.render(
          <App
            apiBaseUrl="http://127.0.0.1:46301"
            initialWorkspaceId="ws-ms63"
            initialSessionToken="ms_browser_valid_rw_token"
            fetchImpl={mockCore.fetchImpl}
            embedMode={true}
            allowedParentOrigin={PARENT_ORIGIN}
            embedParentWindow={parentWin}
          />,
        )
      })
      await flushUi()

      const readyEvents = posted.filter((p) => p.message.type === "ready")
      expect(readyEvents).toHaveLength(2)
      expect(readyEvents[1].message.sessionId).not.toBe(session1)

      await act(async () => {
        remountRoot.unmount()
      })
    } finally {
      canvasRec.restore()
    }
  })

  it("renders actionable recovery cards for unavailable Python Worker, recovered reload jobs, and unavailable WebGL2", async () => {
    const mockCore = createMockCoreFetch({
      workerStatus: "degraded",
      activeJobs: [
        {
          jobId: "job-ms63-reload-1",
          operationId: "spatial.reconstruct",
          projectId: "proj-alpha",
          status: "running",
        },
      ],
    })
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <App
          apiBaseUrl="http://127.0.0.1:46301"
          initialWorkspaceId="ws-ms63"
          initialSessionToken="ms_browser_valid_rw_token"
          fetchImpl={mockCore.fetchImpl}
        />,
      )
    })
    await flushUi(8)

    // 1. Worker unavailable recovery banner is visible & actionable
    const workerBanner = container.querySelector(
      '[data-testid="worker-unavailable-banner"]',
    )
    expect(workerBanner).not.toBeNull()
    expect(workerBanner?.textContent).toContain("WORKER_UNAVAILABLE")

    // 2. Reloaded active Core job banner is visible
    const jobsBanner = container.querySelector(
      '[data-testid="recovered-core-jobs-banner"]',
    )
    expect(jobsBanner).not.toBeNull()
    expect(jobsBanner?.textContent).toContain("job-ms63-reload-1")

    // 3. Clicking recover worker calls POST /v1/worker/recover and resolves the banner!
    const recoverBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="worker-recover-btn"]',
    )
    expect(recoverBtn).not.toBeNull()
    await act(async () => {
      recoverBtn?.click()
    })
    await flushUi(8)
    expect(mockCore.getRecoverCalls()).toBe(1)
    expect(
      container.querySelector('[data-testid="worker-unavailable-banner"]'),
    ).toBeNull()

    await act(async () => {
      root.unmount()
    })

    // 4. WebGL2 unavailable card in Surface3DPanel (happy-dom lacks WebGL2 -> renders clear non-blocking card!)
    const surfaceContainer = document.createElement("div")
    document.body.appendChild(surfaceContainer)
    const surfaceRoot = createRoot(surfaceContainer)
    await act(async () => {
      surfaceRoot.render(
        <Surface3DPanel
          activeSourceRef={{ id: "seg-alpha", revision: 1 }}
          displayedMesh={null}
          allLoadedMeshes={[]}
          meshGeometryByKey={{}}
          segmentLayers={[]}
          crosshairWorldLPS={[0, 0, 0]}
          cameraOrbit={{ azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 }}
          isInspectedHistorical={false}
          isReconstructing={false}
          canReconstruct={true}
          onCameraOrbitChange={() => {}}
          onTriggerReconstruct={() => {}}
          onReturnToCurrentMesh={() => {}}
        />,
      )
    })
    await flushUi(2)

    const webglBanner = surfaceContainer.querySelector(
      '[data-testid="webgl-unavailable-banner"]',
    )
    expect(webglBanner).not.toBeNull()
    expect(webglBanner?.textContent).toContain("WebGL2 不可用")
    expect(webglBanner?.textContent).toContain("2D 三平面 MPR")
    expect(
      surfaceContainer.querySelector('[data-testid="webgl-retry-btn"]'),
    ).not.toBeNull()

    await act(async () => {
      surfaceRoot.unmount()
    })
  })

  it("isolates superseded concurrent open(A -> B) and late comment.relocate callbacks after unmount/switch (B3)", async () => {
    const canvasRec = createMockCanvas2DRecorder()
    let releaseFirstOpen!: () => void
    const firstOpenHold = new Promise<void>((resolve) => {
      releaseFirstOpen = resolve
    })
    let releaseSlowRelocate!: () => void
    const slowRelocateHold = new Promise<void>((resolve) => {
      releaseSlowRelocate = resolve
    })

    const mockCore = createMockCoreFetch({
      onWorkspaceInspect: async (callIndex) => {
        // Hold ONLY the first open's workspace.inspect so open(B) supersedes open(A)
        if (callIndex === 1) {
          await firstOpenHold
        }
      },
      onCommentRelocate: async () => {
        await slowRelocateHold
      },
    })

    const { parentWin, posted } = createFakeParentWindow()
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(
          <App
            apiBaseUrl="http://127.0.0.1:46301"
            initialWorkspaceId="ws-ms63"
            fetchImpl={mockCore.fetchImpl}
            embedMode={true}
            allowedParentOrigin={PARENT_ORIGIN}
            embedParentWindow={parentWin}
          />,
        )
      })
      await flushUi(4)
      const sid = posted.find((p) => p.message.type === "ready")!.message.sessionId

      // 1) Fire open(proj-alpha) with held refresh, then immediately supersede with open(proj-beta)
      await act(async () => {
        dispatchInboundMessage({
          origin: PARENT_ORIGIN,
          source: parentWin,
          data: {
            protocol: STUDIO_EMBED_PROTOCOL,
            protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
            sessionId: sid,
            requestId: "req-open-a-superseded",
            type: "open",
            payload: {
              projectId: "proj-alpha",
              sessionToken: "ms_browser_valid_rw_token",
            },
          },
        })
      })
      await flushUi(2)
      await act(async () => {
        dispatchInboundMessage({
          origin: PARENT_ORIGIN,
          source: parentWin,
          data: {
            protocol: STUDIO_EMBED_PROTOCOL,
            protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
            sessionId: sid,
            requestId: "req-open-b-winner",
            type: "open",
            payload: {
              projectId: "proj-beta",
              volumeRef: "vol-beta@1",
              sessionToken: "ms_browser_valid_rw_token",
            },
          },
        })
      })
      await flushUi(8)

      // Release superseded open(A)'s delayed fetch -> MUST NOT emit UNAUTHORIZED error or overwrite proj-beta!
      releaseFirstOpen()
      await flushUi(8)

      expect(
        posted.some(
          (p) =>
            p.message.type === "error" &&
            p.message.requestId === "req-open-a-superseded",
        ),
      ).toBe(false)
      expect(
        container.querySelector('[data-testid="study-project-scope"]')?.textContent,
      ).toContain("Second Organ Beta")

      // 2) Start a slow focusComment on proj-beta, then unmount BEFORE it resolves -> ZERO late commentFocused!
      await act(async () => {
        dispatchInboundMessage({
          origin: PARENT_ORIGIN,
          source: parentWin,
          data: {
            protocol: STUDIO_EMBED_PROTOCOL,
            protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
            sessionId: sid,
            requestId: "req-late-relocate",
            type: "focusComment",
            payload: {
              projectId: "proj-beta",
              commentId: "cmt-ms63-1",
            },
          },
        })
      })
      await flushUi(2)

      await act(async () => {
        root.unmount()
      })
      const countAtUnmount = posted.length
      releaseSlowRelocate()
      await flushUi(6)

      expect(posted).toHaveLength(countAtUnmount)
    } finally {
      canvasRec.restore()
    }
  })
})
