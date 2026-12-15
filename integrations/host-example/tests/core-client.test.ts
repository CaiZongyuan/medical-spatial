// @vitest-environment happy-dom
import { containsLocalFilesystemPath } from "@medical-spatial/contracts"
import { describe, expect, it } from "vitest"
import { mountCoreHostView } from "../src/core-view.js"

const SHA_A = "a".repeat(64)
const SHA_B = "b".repeat(64)
const SHA_C = "c".repeat(64)
const SHA_D = "d".repeat(64)
const SHA_E = "e".repeat(64)
const SHA_F = "f".repeat(64)

const GRID = {
  schemaVersion: 1 as const,
  dimensionsXYZ: [8, 8, 5] as [number, number, number],
  storageOrder: "x-fastest" as const,
  dtype: "int16" as const,
  voxelToWorld: [
    0.75, 0, 0, -100,
    0, 0.75, 0, -120,
    0, 0, 1.5, -250,
    0, 0, 0, 1,
  ] as [
    number, number, number, number,
    number, number, number, number,
    number, number, number, number,
    number, number, number, number,
  ],
  spatial: {
    kind: "patient" as const,
    frameId: "dicom-for:1.2.826.0.1.3680043.8.498.999",
    coordinateSystem: "LPS" as const,
    unit: "mm" as const,
    dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.8.498.999",
  },
}

const ARRAY_DESC = {
  schemaVersion: 1 as const,
  dtype: "int16" as const,
  endianness: "little" as const,
  shapeZYX: [5, 8, 8] as [number, number, number],
  memoryOrder: "zyx" as const,
  storageOrder: "x-fastest" as const,
  byteLength: 8 * 8 * 5 * 2,
  byteOffset: 0,
}

function makeSliceBytes(z: number): Uint8Array {
  const buf = new ArrayBuffer(8 * 8 * 2)
  const view = new DataView(buf)
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      // raw = 1024 + z * 20 + x + y -> with intercept -1024, HU = z * 20 + x + y
      view.setInt16((x + y * 8) * 2, 1024 + z * 20 + x + y, true)
    }
  }
  return new Uint8Array(buf)
}

function packMaskPlane(fn: (x: number, y: number) => boolean): string {
  const bytes = new Uint8Array(8) // 8 cols -> 1 byte/row * 8 rows
  for (let y = 0; y < 8; y += 1) {
    let row = 0
    for (let x = 0; x < 8; x += 1) {
      if (fn(x, y)) row |= 1 << x
    }
    bytes[y] = row
  }
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return globalThis.btoa(bin)
}

interface MockServerControls {
  revokedTokens: Set<string>
  delaySliceZ1?: {
    promise: Promise<void>
    resolve: () => void
  }
}

function createMockCoreFetch(controls: MockServerControls): typeof fetch {
  const nowIso = "2026-12-15T19:00:00.000Z"

  const makeAuthError = (status: 401 | 403, code: "UNAUTHORIZED" | "PERMISSION_DENIED", message: string, operationId?: string) =>
    new Response(
      JSON.stringify({
        ok: false,
        ...(operationId ? { operationId } : {}),
        error: { code, message, retryable: false },
      }),
      { status, headers: { "content-type": "application/json" } },
    )

  return async (input, init) => {
    const urlStr = typeof input === "string" ? input : input.toString()
    const url = new URL(urlStr)
    const headers = new Headers(init?.headers)
    const session = headers.get("x-ms-session") ?? ""

    if (url.pathname === "/v1/health") {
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
              nodeVersion: "v24.18.0",
              protocolVersion: 1,
            },
            sqlite: { driver: "node:sqlite", status: "ok" },
            worker: {
              status: "ok",
              protocolVersion: 1,
              expectedProtocolVersion: 1,
            },
            checkedAt: nowIso,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    if (!session || controls.revokedTokens.has(session)) {
      return makeAuthError(401, "UNAUTHORIZED", "Session token has been revoked.")
    }

    if (url.pathname === "/v1/artifacts") {
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "artifacts.list",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-demo",
            projectId: "proj-demo",
            items: [
              {
                schemaVersion: 1,
                workspaceId: "ws-demo",
                id: "vol-ct",
                projectId: "proj-demo",
                kind: "volume",
                name: "CT Series",
                latestRevision: 1,
                approvedRevision: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
              {
                schemaVersion: 1,
                workspaceId: "ws-demo",
                id: "seg-dicom",
                projectId: "proj-demo",
                kind: "segmentation",
                name: "DICOM BINARY SEG",
                latestRevision: 1,
                approvedRevision: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            ],
            totalCount: 2,
            nextCursor: null,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/artifacts/vol-ct/revisions/1") {
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "artifacts.getRevision",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-demo",
            projectId: "proj-demo",
            artifactRef: { id: "vol-ct", revision: 1 },
            artifact: {
              schemaVersion: 1,
              workspaceId: "ws-demo",
              id: "vol-ct",
              projectId: "proj-demo",
              kind: "volume",
              name: "CT Series",
              latestRevision: 1,
              approvedRevision: null,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            revision: {
              schemaVersion: 1,
              workspaceId: "ws-demo",
              id: "vol-ct",
              projectId: "proj-demo",
              revision: 1,
              kind: "volume",
              name: "CT Series",
              parentRevision: null,
              restoredFrom: null,
              payload: {
                schemaVersion: 1,
                kind: "volume",
                studyRef: { id: "study-1", revision: 1 },
                modality: "CT",
                studyInstanceUid: "1.2.3.1",
                seriesInstanceUid: "1.2.3.2",
                frameOfReferenceUid: "1.2.826.0.1.3680043.8.498.999",
                transferSyntaxUid: "1.2.840.10008.1.2.1",
                regularGrid: GRID,
                grid: GRID,
                arrayDescriptor: ARRAY_DESC,
                computeAssetId: "asset-ct-bin",
                ctRawBinarySha256: SHA_A,
                sourceSeriesDigestSha256: SHA_A,
                rescaleUniform: true,
                rescaleSlope: 1,
                rescaleIntercept: -1024,
                intensityUnit: "HU",
                huRange: { min: 0, max: 120 },
                displayWindowLevelAppliedToRawSamples: false,
                physicalSliceSpacingMm: 1.5,
                sliceThicknessTagMm: 1.5,
                instanceNumberOrderRelativeToNormal: "ascending",
                fovComparison: {
                  originalFovBoundsLPS: { minLPS: [-100, -120, -250], maxLPS: [-94.75, -114.75, -244] },
                  reconstructedFovBoundsLPS: { minLPS: [-100, -120, -250], maxLPS: [-94.75, -114.75, -244] },
                  maxBoundsDiffMm: 0,
                  extentMmXYZ: [5.25, 5.25, 6],
                  matchesOriginalFov: true,
                },
                sliceRescale: Array.from({ length: 5 }, (_, z) => ({
                  zIndex: z,
                  sopInstanceUid: `1.2.3.4.${z}`,
                  instanceNumber: z + 1,
                  imagePositionPatient: [-100, -120, -250 + z * 1.5],
                  slope: 1,
                  intercept: -1024,
                  rawAssetId: `asset-dcm-${z}`,
                  sourceSha256: SHA_A,
                  sourceByteLength: 512,
                  sourceFileName: `slice_${z}.dcm`,
                })),
              },
              spatial: GRID.spatial,
              sources: [],
              assets: [{ assetId: "asset-ct-bin", sha256: SHA_A, byteLength: 640, mediaType: "application/octet-stream" }],
              assetBindings: [
                {
                  role: "volume-data",
                  asset: { assetId: "asset-ct-bin", sha256: SHA_A, byteLength: 640, mediaType: "application/octet-stream" },
                },
              ],
              provenance: {
                actorId: "cli-1",
                operationId: "study.import",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: SHA_A,
                createdAt: nowIso,
              },
              contentSha256: SHA_A,
              createdAt: nowIso,
            },
            assets: [{ assetId: "asset-ct-bin", sha256: SHA_A, byteLength: 640, mediaType: "application/octet-stream" }],
            sources: [],
            provenance: {
              actorId: "cli-1",
              operationId: "study.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: SHA_A,
              createdAt: nowIso,
            },
            payload: { kind: "volume" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/artifacts/seg-dicom/revisions/1") {
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "artifacts.getRevision",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-demo",
            projectId: "proj-demo",
            artifactRef: { id: "seg-dicom", revision: 1 },
            artifact: {
              schemaVersion: 1,
              workspaceId: "ws-demo",
              id: "seg-dicom",
              projectId: "proj-demo",
              kind: "segmentation",
              name: "DICOM BINARY SEG",
              latestRevision: 1,
              approvedRevision: null,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            revision: {
              schemaVersion: 1,
              workspaceId: "ws-demo",
              id: "seg-dicom",
              projectId: "proj-demo",
              revision: 1,
              kind: "segmentation",
              name: "DICOM BINARY SEG",
              parentRevision: null,
              restoredFrom: null,
              payload: {
                schemaVersion: 1,
                kind: "segmentation",
                targetVolume: { id: "vol-ct", revision: 1 },
                grid: GRID,
                regularGrid: GRID,
                overlapPolicy: "allow-overlap",
                approvedHead: null,
                referenceStatus: "unapproved-reference",
                sourceSeg: {
                  sopInstanceUid: "1.2.3.9",
                  seriesInstanceUid: "1.2.3.8",
                  studyInstanceUid: "1.2.3.1",
                  frameOfReferenceUid: "1.2.826.0.1.3680043.8.498.999",
                  transferSyntaxUid: "1.2.840.10008.1.2.1",
                  segmentationType: "BINARY",
                  frameCount: 2,
                  sourceFileName: "seg.dcm",
                  sourceSha256: SHA_B,
                  sourceByteLength: 1024,
                  rawAsset: { assetId: "asset-seg-raw", sha256: SHA_B, byteLength: 1024, mediaType: "application/dicom" },
                },
                segmentCount: 2,
                segments: [
                  {
                    segmentId: "seg-1-liver",
                    segmentNumber: 1,
                    label: "Liver",
                    voxelCount: 20,
                    volumeMm3: 16.875,
                    volumeMl: 0.016875,
                    bboxIjk: [1, 6, 1, 6, 0, 5],
                    nonEmptySlices: [0, 1, 2, 3, 4],
                    nonEmptySliceCount: 5,
                    referencedFrameCount: 5,
                    zeroFilledSliceCount: 0,
                    sliceDigestsSha256: [SHA_C, SHA_C, SHA_C, SHA_C, SHA_C],
                    logicalMaskSha256: SHA_C,
                    objectDigestSha256: SHA_C,
                    checkpointAssetId: "asset-ckpt-1",
                    checkpointAsset: null,
                    checkpointIndex: {
                      schemaVersion: 1,
                      encodingVersion: 1,
                      codec: "zstd",
                      compressionLevel: 1,
                      chunkDepthZ: 8,
                      segmentNumber: 1,
                      segmentLabel: "Liver",
                      referenceGrid: GRID,
                      empty: false,
                      bboxXYZ: [1, 6, 1, 6, 0, 5],
                      localDimsXYZ: [5, 5, 5],
                      rowStrideBytes: 1,
                      voxelCount: 20,
                      logicalMaskSha256: SHA_C,
                      payloadByteLength: 32,
                      indexByteLength: 64,
                      chunks: [
                        {
                          chunkIndex: 0,
                          localZStart: 0,
                          localZEnd: 5,
                          globalZStart: 0,
                          globalZEnd: 5,
                          byteOffset: 0,
                          compressedByteLength: 32,
                          uncompressedByteLength: 25,
                          compressedSha256: SHA_C,
                          uncompressedSha256: SHA_C,
                        },
                      ],
                    },
                    sourceFrameCount: 5,
                    sourceSopReferences: [],
                  },
                  {
                    segmentId: "seg-5-tumor",
                    segmentNumber: 5,
                    label: "Tumor_1",
                    voxelCount: 4,
                    volumeMm3: 3.375,
                    volumeMl: 0.003375,
                    bboxIjk: [2, 5, 2, 5, 0, 5],
                    nonEmptySlices: [0, 1, 2, 3, 4],
                    nonEmptySliceCount: 5,
                    referencedFrameCount: 5,
                    zeroFilledSliceCount: 0,
                    sliceDigestsSha256: [SHA_D, SHA_D, SHA_D, SHA_D, SHA_D],
                    logicalMaskSha256: SHA_D,
                    objectDigestSha256: SHA_D,
                    checkpointAssetId: "asset-ckpt-5",
                    checkpointAsset: null,
                    checkpointIndex: {
                      schemaVersion: 1,
                      encodingVersion: 1,
                      codec: "zstd",
                      compressionLevel: 1,
                      chunkDepthZ: 8,
                      segmentNumber: 5,
                      segmentLabel: "Tumor_1",
                      referenceGrid: GRID,
                      empty: false,
                      bboxXYZ: [2, 5, 2, 5, 0, 5],
                      localDimsXYZ: [3, 3, 5],
                      rowStrideBytes: 1,
                      voxelCount: 4,
                      logicalMaskSha256: SHA_D,
                      payloadByteLength: 24,
                      indexByteLength: 64,
                      chunks: [
                        {
                          chunkIndex: 0,
                          localZStart: 0,
                          localZEnd: 5,
                          globalZStart: 0,
                          globalZEnd: 5,
                          byteOffset: 0,
                          compressedByteLength: 24,
                          uncompressedByteLength: 15,
                          compressedSha256: SHA_D,
                          uncompressedSha256: SHA_D,
                        },
                      ],
                    },
                    sourceFrameCount: 5,
                    sourceSopReferences: [],
                  },
                ],
                overlapSummary: [
                  {
                    segmentIds: ["seg-1-liver", "seg-5-tumor"],
                    segmentNumbers: [1, 5],
                    segmentLabels: ["Liver", "Tumor_1"],
                    overlapVoxelCount: 4,
                    overlapVolumeMm3: 3.375,
                    overlapVolumeMl: 0.003375,
                    relation: "a_contains_b",
                  },
                ],
                contentDigestSha256: SHA_E,
                segmentationLogicalDigestSha256: SHA_F,
              },
              spatial: GRID.spatial,
              sources: [{ id: "vol-ct", revision: 1 }],
              assets: [],
              assetBindings: [],
              provenance: {
                actorId: "cli-1",
                operationId: "segmentation.import",
                operationVersion: "1.0.0",
                engineVersion: "0.1.0",
                parametersHash: SHA_B,
                createdAt: nowIso,
              },
              contentSha256: SHA_E,
              createdAt: nowIso,
            },
            assets: [],
            sources: [{ id: "vol-ct", revision: 1 }],
            provenance: {
              actorId: "cli-1",
              operationId: "segmentation.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: SHA_B,
              createdAt: nowIso,
            },
            payload: { kind: "segmentation" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/assets/asset-ct-bin") {
      const rangeHeader = headers.get("range") ?? "bytes=0-127"
      const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader)
      const start = m ? Number(m[1]) : 0
      const end = m ? Number(m[2]) : 127
      const z = Math.floor(start / 128)
      if (z === 1 && controls.delaySliceZ1) {
        // Deliberately wait without aborting to simulate a delayed in-flight response
        await controls.delaySliceZ1.promise
      }
      const bytes = makeSliceBytes(z)
      return new Response(new Uint8Array(bytes), {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/640`,
          "x-ms-asset-sha256": SHA_A,
          "x-ms-cache": "miss",
        },
      })
    }

    if (url.pathname.startsWith("/v1/operations/")) {
      const opId = decodeURIComponent(url.pathname.slice("/v1/operations/".length))
      const body = JSON.parse((init?.body as string) ?? "{}") as { input?: Record<string, unknown> }

      if (opId === "workspace.inspect") {
        return new Response(
          JSON.stringify({
            ok: true,
            mode: "sync",
            operationId: opId,
            operationVersion: "1.0.0",
            data: {
              schemaVersion: 1,
              workspaceId: "ws-demo",
              protocolVersion: 1,
              workspace: {
                schemaVersion: 1,
                workspaceId: "ws-demo",
                createdAt: nowIso,
                sqlite: {
                  driver: "node:sqlite",
                  sqliteVersion: "3.53.1",
                  schemaUserVersion: 4,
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
              projects: [
                {
                  schemaVersion: 1,
                  workspaceId: "ws-demo",
                  projectId: "proj-demo",
                  name: "CRLM Demo Project",
                  entrySceneRef: null,
                  artifactCount: 2,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
              totalProjectCount: 1,
              nextProjectCursor: null,
              activeJobs: [],
              latestEventSequence: 1,
              availableOperationIds: ["workspace.inspect", "project.inspect", "segmentation.inspect", "segmentation.readMask"],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }

      if (opId === "project.inspect") {
        return new Response(
          JSON.stringify({
            ok: true,
            mode: "sync",
            operationId: opId,
            operationVersion: "1.0.0",
            data: {
              schemaVersion: 1,
              workspaceId: "ws-demo",
              projectId: "proj-demo",
              project: {
                schemaVersion: 1,
                workspaceId: "ws-demo",
                projectId: "proj-demo",
                name: "CRLM Demo Project",
                entrySceneRef: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
              entrySceneRef: null,
              artifacts: [],
              totalArtifactCount: 2,
              nextCursor: null,
              availableOperationIds: ["project.inspect", "segmentation.inspect", "segmentation.readMask"],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }

      if (opId === "segmentation.inspect") {
        const revResp = await createMockCoreFetch(controls)(
          "http://127.0.0.1:44701/v1/artifacts/seg-dicom/revisions/1?workspaceId=ws-demo&projectId=proj-demo",
          { headers: { "x-ms-session": session } },
        )
        const revJson = (await revResp.json()) as { data: { revision: { payload: Record<string, unknown>; provenance: unknown } } }
        const p = revJson.data.revision.payload
        return new Response(
          JSON.stringify({
            ok: true,
            mode: "sync",
            operationId: opId,
            operationVersion: "1.0.0",
            data: {
              schemaVersion: 1,
              workspaceId: "ws-demo",
              projectId: "proj-demo",
              segmentation: { id: "seg-dicom", revision: 1 },
              name: "DICOM BINARY SEG",
              sourceFormat: "dicom-seg",
              targetVolume: p.targetVolume,
              approvedHead: null,
              isApproved: false,
              referenceLabel: "reference-segmentation",
              regularGrid: p.regularGrid,
              spatial: GRID.spatial,
              sourceSeg: p.sourceSeg,
              segmentCount: 2,
              segments: p.segments,
              overlapSummary: p.overlapSummary,
              contentDigestSha256: SHA_E,
              segmentationLogicalDigestSha256: SHA_F,
              contentSha256: SHA_E,
              sources: [{ id: "vol-ct", revision: 1 }],
              assets: [],
              provenance: revJson.data.revision.provenance,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }

      if (opId === "segmentation.readMask") {
        const segId = String(body.input?.segmentId ?? "seg-1-liver")
        const zSlice = Number(body.input?.zSlice ?? 0)
        const isLiver = segId === "seg-1-liver"
        const packed = isLiver
          ? packMaskPlane((x, y) => x >= 1 && x < 6 && y >= 1 && y < 6)
          : packMaskPlane((x, y) => x >= 2 && x < 5 && y >= 2 && y < 5)
        return new Response(
          JSON.stringify({
            ok: true,
            mode: "sync",
            operationId: opId,
            operationVersion: "1.0.0",
            data: {
              schemaVersion: 1,
              workspaceId: "ws-demo",
              projectId: "proj-demo",
              segmentation: { id: "seg-dicom", revision: 1 },
              segmentId: segId,
              segmentNumber: isLiver ? 1 : 5,
              segmentLabel: isLiver ? "Liver" : "Tumor_1",
              empty: false,
              roiIjk: [0, 8, 0, 8, zSlice, zSlice + 1],
              originIjk: [0, 0, zSlice],
              dimensionsXYZ: [8, 8, 1],
              rowStrideBytes: 1,
              encoding: "packed-lsb",
              bitOrder: "little",
              dataBase64: packed,
              dataSha256: isLiver ? SHA_C : SHA_D,
              dataByteLength: 8,
              nonEmptyVoxelCount: isLiver ? 25 : 9,
              decodedChunkIndices: [0],
              sliceDigestsSha256: [
                {
                  zIndex: zSlice,
                  roiDigestSha256: isLiver ? SHA_C : SHA_D,
                  fullSliceCanonicalDigestSha256: isLiver ? SHA_C : SHA_D,
                  nonEmptyVoxelCount: isLiver ? 25 : 9,
                },
              ],
              physicalMapping: {
                coordinateSystem: "LPS",
                unit: "mm",
                frameId: GRID.spatial.frameId,
                originLPS: [-100, -120, -250 + zSlice * 1.5],
                stepXLPS: [0.75, 0, 0],
                stepYLPS: [0, 0.75, 0],
                stepZLPS: [0, 0, 1.5],
                voxelToWorld: GRID.voxelToWorld,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }

      if (opId === "segmentation.import") {
        return makeAuthError(
          403,
          "PERMISSION_DENIED",
          'Principal "browser-readonly" lacks required permission "artifact:write".',
          opId,
        )
      }
    }

    return makeAuthError(403, "PERMISSION_DENIED", "Unhandled mock route")
  }
}

describe("@medical-spatial/host-example M1 Public Core Client view", () => {
  it("renders workspace, project, pinned revisions, grid, HTTP 206 slice, HU, overlapping labels, and zero host paths", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const controls: MockServerControls = { revokedTokens: new Set() }

    const handle = mountCoreHostView(container, {
      initialConfig: {
        baseUrl: "http://127.0.0.1:44701",
        workspaceId: "ws-demo",
        projectId: "proj-demo",
        sessionToken: "ms_browser_readonly_valid_token",
        landmarkVoxel: [3, 3, 2],
        fetchImpl: createMockCoreFetch(controls),
      },
      autoConnect: false,
    })

    const state = await handle.connect()
    expect(state.lastError).toBeNull()
    expect(state.status).toBe("ready")
    expect(state.workspaceId).toBe("ws-demo")
    expect(state.projectId).toBe("proj-demo")
    expect(state.manifest.map((m) => `${m.artifactId}@${m.revision}`)).toEqual([
      "vol-ct@1",
      "seg-dicom@1",
    ])
    expect(state.slice?.httpStatus).toBe(206)
    expect(state.slice?.contentRange).toBe("bytes 256-383/640")
    // At [3, 3, 2]: HU = 2*20 + 3 + 3 = 46; both Liver & Tumor_1 hit!
    expect(state.landmarkReadout?.hu).toBe(46)
    expect(state.landmarkReadout?.hitSegments.map((s) => s.label)).toEqual([
      "Liver",
      "Tumor_1",
    ])
    expect(state.segmentation?.approvedHead).toBeNull()
    expect(state.segmentation?.referenceLabel).toBe("reference-segmentation")

    // Verify rendered canvas RGBA shows overlap highlight at (3,3) vs single-segment at (1,1)
    const overlapPx = handle.getCanvasPixelRgba(3, 3)
    const liverOnlyPx = handle.getCanvasPixelRgba(1, 1)
    expect(overlapPx).not.toBeNull()
    expect(liverOnlyPx).not.toBeNull()
    expect(overlapPx![0]).toBeGreaterThan(liverOnlyPx![0]) // warm gold overlap highlight has high red

    // Verify DOM text contains key readouts and ZERO local filesystem paths
    expect(
      container.querySelector('[data-testid="core-landmark-hu"]')?.textContent,
    ).toContain("46 HU")
    expect(
      container.querySelector('[data-testid="core-landmark-labels"]')
        ?.textContent,
    ).toContain("Liver")
    expect(
      container.querySelector('[data-testid="core-landmark-labels"]')
        ?.textContent,
    ).toContain("Tumor_1")
    expect(containsLocalFilesystemPath(container.textContent ?? "")).toBe(false)

    handle.unmount()
    container.remove()
  })

  it("discards delayed out-of-order slice responses without corrupting active inspection", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    let releaseZ1!: () => void
    const delayZ1 = new Promise<void>((resolve) => {
      releaseZ1 = resolve
    })
    const controls: MockServerControls = {
      revokedTokens: new Set(),
      delaySliceZ1: { promise: delayZ1, resolve: releaseZ1 },
    }

    const handle = mountCoreHostView(container, {
      initialConfig: {
        baseUrl: "http://127.0.0.1:44701",
        workspaceId: "ws-demo",
        projectId: "proj-demo",
        sessionToken: "ms_browser_readonly_valid_token",
        landmarkVoxel: [3, 3, 2],
        fetchImpl: createMockCoreFetch(controls),
      },
      autoConnect: false,
    })

    await handle.connect()
    expect(handle.getState().slice?.sliceIndex).toBe(2)

    // Kick off slow request #1 (z=1) then immediately supersede with fast request #2 (z=3)
    const slowReq = handle.setLandmarkVoxel([3, 3, 1])
    const fastReq = handle.setLandmarkVoxel([3, 3, 3])
    await fastReq

    expect(handle.getState().slice?.sliceIndex).toBe(3)
    expect(handle.getState().landmarkReadout?.hu).toBe(3 * 20 + 3 + 3)

    // Now release the delayed z=1 response -> MUST be discarded!
    releaseZ1()
    await slowReq

    const finalState = handle.getState()
    expect(finalState.slice?.sliceIndex).toBe(3)
    expect(finalState.landmarkReadout?.hu).toBe(66)
    expect(finalState.discardedStaleResponses).toBeGreaterThanOrEqual(1)

    handle.unmount()
    container.remove()
  })

  it("enforces read-only write rejection and handles revoked auth without mutating state", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const controls: MockServerControls = { revokedTokens: new Set() }

    const handle = mountCoreHostView(container, {
      initialConfig: {
        baseUrl: "http://127.0.0.1:44701",
        workspaceId: "ws-demo",
        projectId: "proj-demo",
        sessionToken: "ms_browser_readonly_valid_token",
        landmarkVoxel: [3, 3, 2],
        fetchImpl: createMockCoreFetch(controls),
      },
      autoConnect: false,
    })

    await handle.connect()
    const probe = await handle.probeReadOnlyMutation()
    expect(probe.rejected).toBe(true)
    expect(probe.code).toBe("PERMISSION_DENIED")
    expect(probe.httpStatus).toBe(403)
    expect(probe.artifactCountBefore).toBe(2)
    expect(probe.artifactCountAfter).toBe(2)
    expect(probe.revisionsUnchanged).toBe(true)

    // Now revoke token -> EVERY subsequent navigation/reopen MUST enter auth-error
    // while keeping ALL prior inspection state & DOM labels 100% unchanged!
    controls.revokedTokens.add("ms_browser_readonly_valid_token")

    const sliceLabelBefore = container.querySelector(
      '[data-testid="core-slice-label"]',
    )?.textContent
    const pinnedPairBefore = container.querySelector(
      '[data-testid="core-pinned-pair"]',
    )?.textContent
    const huBefore = container.querySelector(
      '[data-testid="core-landmark-hu"]',
    )?.textContent
    expect(sliceLabelBefore).toBe("Z: 2/4")
    expect(pinnedPairBefore).toBe("vol=vol-ct@1 | seg=seg-dicom@1")

    // 1. Revoked setLandmarkVoxel (different Z slice)
    const afterRevokedLandmark = await handle.setLandmarkVoxel([1, 1, 4])
    expect(afterRevokedLandmark.status).toBe("auth-error")
    expect(afterRevokedLandmark.lastError?.code).toBe("UNAUTHORIZED")
    expect(afterRevokedLandmark.lastError?.httpStatus).toBe(401)
    expect(afterRevokedLandmark.landmarkVoxel).toEqual([3, 3, 2])
    expect(afterRevokedLandmark.slice?.sliceIndex).toBe(2)
    expect(afterRevokedLandmark.landmarkReadout?.hu).toBe(46)
    expect(
      container.querySelector('[data-testid="core-slice-label"]')?.textContent,
    ).toBe(sliceLabelBefore)
    expect(
      container.querySelector('[data-testid="core-landmark-hu"]')?.textContent,
    ).toBe(huBefore)

    // 2. Revoked selectArtifacts
    const afterRevokedSelect = await handle.selectArtifacts(
      { id: "vol-other", revision: 1 },
      null,
    )
    expect(afterRevokedSelect.status).toBe("auth-error")
    expect(afterRevokedSelect.lastError?.code).toBe("UNAUTHORIZED")
    expect(afterRevokedSelect.selectedVolumeRef).toEqual({
      id: "vol-ct",
      revision: 1,
    })
    expect(afterRevokedSelect.selectedSegmentationRef).toEqual({
      id: "seg-dicom",
      revision: 1,
    })
    expect(
      container.querySelector('[data-testid="core-pinned-pair"]')?.textContent,
    ).toBe(pinnedPairBefore)

    // 3. Revoked connectAndLoad with different workspace/project/window/landmark
    const afterRevokedConnect = await handle.connect({
      baseUrl: "http://127.0.0.1:44799",
      workspaceId: "ws-other",
      projectId: "proj-other",
      landmarkVoxel: [0, 0, 0],
      windowWidth: 1500,
      windowLevel: -600,
    })
    expect(afterRevokedConnect.status).toBe("auth-error")
    expect(afterRevokedConnect.lastError?.code).toBe("UNAUTHORIZED")
    expect(afterRevokedConnect.lastError?.httpStatus).toBe(401)
    expect(afterRevokedConnect.baseUrl).toBe("http://127.0.0.1:44701")
    expect(afterRevokedConnect.workspaceId).toBe("ws-demo")
    expect(afterRevokedConnect.projectId).toBe("proj-demo")
    expect(afterRevokedConnect.windowWidth).toBe(400)
    expect(afterRevokedConnect.windowLevel).toBe(40)
    expect(afterRevokedConnect.landmarkVoxel).toEqual([3, 3, 2])
    expect(afterRevokedConnect.manifest).toHaveLength(2)
    expect(
      container.querySelector('[data-testid="core-slice-label"]')?.textContent,
    ).toBe(sliceLabelBefore)
    expect(
      container.querySelector('[data-testid="core-pinned-pair"]')?.textContent,
    ).toBe(pinnedPairBefore)

    // 4. Revoked reopenFromPinnedRefs
    const afterRevoke = await handle.reopenFromPinnedRefs()
    expect(afterRevoke.status).toBe("auth-error")
    expect(afterRevoke.lastError?.code).toBe("UNAUTHORIZED")
    expect(afterRevoke.lastError?.httpStatus).toBe(401)
    expect(afterRevoke.manifest).toHaveLength(2)
    expect(afterRevoke.landmarkVoxel).toEqual([3, 3, 2])

    handle.unmount()
    container.remove()
  })
})
