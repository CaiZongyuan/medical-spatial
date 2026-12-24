// @vitest-environment happy-dom
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { containsLocalFilesystemPath } from "@medical-spatial/contracts"
import {
  getGlobalCornerstoneAnnotationCount,
  getGlobalCornerstoneToolGroupCount,
} from "@medical-spatial/imaging"
import { createClient } from "@medical-spatial/sdk"
import { describe, expect, it } from "vitest"
import { mountMprHostView } from "../src/mpr-host-view.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const SERVER_MANAGER_URL = pathToFileURL(
  resolve(REPO_ROOT, "apps", "server", "dist", "service-manager.js"),
).href
const CONTRACTS_URL = pathToFileURL(
  resolve(REPO_ROOT, "packages", "contracts", "dist", "index.js"),
).href

function resolveEnginePython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

async function startLiveCoreForHostTest(): Promise<{
  readonly baseUrl: string
  readonly workspaceId: string
  readonly projectId: string
  readonly sessionToken: string
  readonly origin: string
  readonly volumeRef: { readonly id: string; readonly revision: number }
  readonly frameId: string
  readonly preExistingMeasurementRef: { readonly id: string; readonly revision: number }
  readonly stop: () => Promise<void>
}> {
  const wsDir = mkdtempSync(join(tmpdir(), "ms-host-live-ws-"))
  const importDir = mkdtempSync(join(tmpdir(), "ms-host-live-imp-"))
  mkdirSync(importDir, { recursive: true })
  const niftiPath = join(importDir, "host-c1-ct.nii.gz")
  execFileSync(
    resolveEnginePython(),
    [
      "-c",
      `import numpy as np, SimpleITK as sitk
arr = np.full((10, 16, 16), -100, dtype=np.int16)
arr[3:7, 4:12, 4:12] = 77
img = sitk.GetImageFromArray(arr)
img.SetSpacing((1.0, 1.0, 1.0))
img.SetOrigin((0.0, -20.0, 0.0))
sitk.WriteImage(img, ${JSON.stringify(niftiPath)})`,
    ],
    { cwd: ENGINE_DIR, stdio: "pipe", timeout: 60_000 },
  )

  const token = "host-c1-live-session-token"
  const workspaceId = "ws-host-c1-live"
  const browserOrigin =
    typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null"
      ? window.location.origin
      : "http://localhost:3000"
  const script = `
import { ensureWorkspaceService } from ${JSON.stringify(SERVER_MANAGER_URL)};
import { SERVICE_PERMISSIONS } from ${JSON.stringify(CONTRACTS_URL)};
const svc = await ensureWorkspaceService({
  workspaceDir: process.env.MS_LIVE_WS_DIR,
  workspaceId: ${JSON.stringify(workspaceId)},
  hostName: "host-c1-live",
  mode: "standalone",
  port: 0,
  persistentWorker: true,
  allowedOrigins: [${JSON.stringify(browserOrigin)}],
  allowedImportRoots: [process.env.MS_LIVE_IMP_DIR],
  initialCredentials: [{
    token: ${JSON.stringify(token)},
    principal: {
      schemaVersion: 1,
      actorId: "host-c1-tester",
      principalKind: "browser",
      origin: ${JSON.stringify(browserOrigin)},
      allowedWorkspaces: [${JSON.stringify(workspaceId)}],
      allowedProjects: ["*"],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        SERVICE_PERMISSIONS.PROJECT_WRITE,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        SERVICE_PERMISSIONS.ASSET_READ,
        SERVICE_PERMISSIONS.EVENTS_READ,
      ],
    },
  }],
});
process.stdout.write(JSON.stringify({ baseUrl: svc.baseUrl }) + "\\n");
process.stdin.resume();
process.stdin.on("end", async () => {
  await svc.stop();
  process.exit(0);
});
`
  const child: ChildProcess = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      MS_LIVE_WS_DIR: wsDir,
      MS_LIVE_IMP_DIR: importDir,
    },
    stdio: ["pipe", "pipe", "pipe"],
  })

  const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    let buf = ""
    let errBuf = ""
    const timer = setTimeout(() => {
      rejectUrl(new Error(`Live Core startup timed out. stderr=${errBuf}`))
    }, 30_000)
    child.stdout!.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8")
      const nl = buf.indexOf("\n")
      if (nl !== -1) {
        clearTimeout(timer)
        const parsed = JSON.parse(buf.slice(0, nl)) as { baseUrl: string }
        resolveUrl(parsed.baseUrl)
      }
    })
    child.stderr!.on("data", (chunk: Buffer) => {
      errBuf += chunk.toString("utf8")
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      rejectUrl(new Error(`Live Core exited early (code=${code}). stderr=${errBuf}`))
    })
  })

  const client = createClient({
    baseUrl,
    sessionToken: token,
    origin: browserOrigin,
    workspaceId,
  })
  const projCreate = await client.projects.create({
    name: "Host C1 Live Parity",
    projectId: "proj-host-c1-live",
    idempotencyKey: "host-c1-create-proj",
  })
  const proj = client.projects.open(projCreate.projectId)
  const volImp = await proj.nifti.importVolume({
    source: { kind: "path", path: niftiPath },
    idempotencyKey: "host-c1-import-vol",
  })
  const frameId = volImp.regularGrid.spatial.frameId

  // Pre-seed a 5.000000 mm measurement via SDK BEFORE Native Host connects
  const lmA = await proj.annotations.createPoint({
    label: "SDK_Pre_A",
    pointLPS: [3, -12, 4],
    referenceArtifact: volImp.volume,
    idempotencyKey: "host-c1-pre-a",
  })
  const lmB = await proj.annotations.createPoint({
    label: "SDK_Pre_B",
    pointLPS: [7, -15, 4],
    referenceArtifact: volImp.volume,
    idempotencyKey: "host-c1-pre-b",
  })
  const preDist = await (
    await proj.spatial.distance({
      definition: "point-to-point",
      pointA: { kind: "landmark", annotation: lmA.annotation },
      pointB: { kind: "landmark", annotation: lmB.annotation },
      idempotencyKey: "host-c1-pre-dist",
    })
  ).waitForResult()

  const stop = async () => {
    try {
      child.stdin?.end()
    } catch {
      // ignore
    }
    await new Promise<void>((res) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        res()
      }, 5000)
      child.once("exit", () => {
        clearTimeout(killTimer)
        res()
      })
    })
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(importDir, { recursive: true, force: true })
  }

  return {
    baseUrl,
    workspaceId,
    projectId: projCreate.projectId,
    sessionToken: token,
    origin: browserOrigin,
    volumeRef: volImp.volume,
    frameId,
    preExistingMeasurementRef: preDist.measurement,
    stop,
  }
}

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
    frameId: "dicom-for:1.2.826.0.1.3680043.8.498.777",
    coordinateSystem: "LPS" as const,
    unit: "mm" as const,
    dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.8.498.777",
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

function makeFullVolumeBytes(): Uint8Array {
  const buf = new ArrayBuffer(8 * 8 * 5 * 2)
  const view = new DataView(buf)
  for (let z = 0; z < 5; z += 1) {
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        const idx = x + 8 * (y + 8 * z)
        // raw = 1024 + z * 20 + x + y -> with intercept -1024, HU = z * 20 + x + y
        view.setInt16(idx * 2, 1024 + z * 20 + x + y, true)
      }
    }
  }
  return new Uint8Array(buf)
}

function packMaskRoi(
  dx: number,
  dy: number,
  dz: number,
  origin: [number, number, number],
  fn: (x: number, y: number, z: number) => boolean,
): { base64: string; rowStrideBytes: number; byteLength: number; nonEmpty: number } {
  const rowStrideBytes = Math.ceil(dx / 8)
  const bytes = new Uint8Array(dz * dy * rowStrideBytes)
  let nonEmpty = 0
  for (let lz = 0; lz < dz; lz += 1) {
    for (let ly = 0; ly < dy; ly += 1) {
      for (let lx = 0; lx < dx; lx += 1) {
        if (fn(origin[0] + lx, origin[1] + ly, origin[2] + lz)) {
          nonEmpty += 1
          const byteIdx = lz * dy * rowStrideBytes + ly * rowStrideBytes + (lx >> 3)
          bytes[byteIdx] |= 1 << (lx & 7)
        }
      }
    }
  }
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return {
    base64: globalThis.btoa(bin),
    rowStrideBytes,
    byteLength: bytes.byteLength,
    nonEmpty,
  }
}

function createMockCoreFetch(rangeHeadersLog: string[]): typeof fetch {
  const nowIso = "2026-12-15T20:00:00.000Z"
  const fullBytes = makeFullVolumeBytes()

  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString())
    const headers = new Headers(init?.headers)

    if (url.pathname === "/v1/artifacts/vol-ct/revisions/1") {
      return new Response(
        JSON.stringify({
          ok: true,
          operationId: "artifacts.getRevision",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-mpr",
            projectId: "proj-mpr",
            artifactRef: { id: "vol-ct", revision: 1 },
            artifact: {
              schemaVersion: 1,
              workspaceId: "ws-mpr",
              id: "vol-ct",
              projectId: "proj-mpr",
              kind: "volume",
              name: "CT Series",
              latestRevision: 1,
              approvedRevision: null,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            revision: {
              schemaVersion: 1,
              workspaceId: "ws-mpr",
              id: "vol-ct",
              projectId: "proj-mpr",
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
                frameOfReferenceUid: "1.2.826.0.1.3680043.8.498.777",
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
              assets: [{ assetId: "asset-ct-bin", sha256: SHA_A, byteLength: fullBytes.byteLength, mediaType: "application/octet-stream" }],
              assetBindings: [
                {
                  role: "volume-data",
                  asset: { assetId: "asset-ct-bin", sha256: SHA_A, byteLength: fullBytes.byteLength, mediaType: "application/octet-stream" },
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
            assets: [{ assetId: "asset-ct-bin", sha256: SHA_A, byteLength: fullBytes.byteLength, mediaType: "application/octet-stream" }],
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

    if (url.pathname === "/v1/assets/asset-ct-bin") {
      const rangeHeader = headers.get("range") ?? `bytes=0-${fullBytes.byteLength - 1}`
      rangeHeadersLog.push(rangeHeader)
      const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader)
      const start = m ? Number(m[1]) : 0
      const end = m ? Number(m[2]) : fullBytes.byteLength - 1
      const slice = fullBytes.slice(start, end + 1)
      return new Response(slice, {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${fullBytes.byteLength}`,
          "x-ms-asset-sha256": SHA_A,
        },
      })
    }

    if (url.pathname === "/v1/operations/segmentation.inspect") {
      return new Response(
        JSON.stringify({
          ok: true,
          mode: "sync",
          operationId: "segmentation.inspect",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-mpr",
            projectId: "proj-mpr",
            segmentation: { id: "seg-dicom", revision: 1 },
            name: "DICOM BINARY SEG",
            sourceFormat: "dicom-seg",
            targetVolume: { id: "vol-ct", revision: 1 },
            approvedHead: null,
            isApproved: false,
            referenceLabel: "reference-segmentation",
            regularGrid: GRID,
            spatial: GRID.spatial,
            sourceSeg: {
              sopInstanceUid: "1.2.3.9",
              seriesInstanceUid: "1.2.3.8",
              studyInstanceUid: "1.2.3.1",
              frameOfReferenceUid: "1.2.826.0.1.3680043.8.498.777",
              transferSyntaxUid: "1.2.840.10008.1.2.1",
              segmentationType: "BINARY",
              frameCount: 5,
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
                voxelCount: 125,
                volumeMm3: 105.46875,
                volumeMl: 0.10546875,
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
                  voxelCount: 125,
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
                voxelCount: 45,
                volumeMm3: 37.96875,
                volumeMl: 0.03796875,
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
                  voxelCount: 45,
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
            overlapSummary: [],
            contentDigestSha256: SHA_E,
            segmentationLogicalDigestSha256: SHA_F,
            contentSha256: SHA_E,
            sources: [{ id: "vol-ct", revision: 1 }],
            assets: [],
            provenance: {
              actorId: "cli-1",
              operationId: "segmentation.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: SHA_B,
              createdAt: nowIso,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    if (url.pathname === "/v1/operations/segmentation.readMask") {
      const body = JSON.parse((init?.body as string) ?? "{}") as {
        input?: { segmentId?: string; roiIjk?: [number, number, number, number, number, number]; zSlice?: number }
      }
      const segId = String(body.input?.segmentId ?? "seg-1-liver")
      const isLiver = segId === "seg-1-liver"
      const roi = body.input?.roiIjk ?? [0, 8, 0, 8, body.input?.zSlice ?? 0, (body.input?.zSlice ?? 0) + 1]
      const [x0, x1, y0, y1, z0, z1] = roi
      const dx = x1 - x0
      const dy = y1 - y0
      const dz = z1 - z0
      const packed = packMaskRoi(dx, dy, dz, [x0, y0, z0], (x, y, _z) =>
        isLiver
          ? x >= 1 && x < 6 && y >= 1 && y < 6
          : x >= 2 && x < 5 && y >= 2 && y < 5,
      )
      return new Response(
        JSON.stringify({
          ok: true,
          mode: "sync",
          operationId: "segmentation.readMask",
          operationVersion: "1.0.0",
          data: {
            schemaVersion: 1,
            workspaceId: "ws-mpr",
            projectId: "proj-mpr",
            segmentation: { id: "seg-dicom", revision: 1 },
            segmentId: segId,
            segmentNumber: isLiver ? 1 : 5,
            segmentLabel: isLiver ? "Liver" : "Tumor_1",
            empty: false,
            roiIjk: roi,
            originIjk: [x0, y0, z0],
            dimensionsXYZ: [dx, dy, dz],
            rowStrideBytes: packed.rowStrideBytes,
            encoding: "packed-lsb",
            bitOrder: "little",
            dataBase64: packed.base64,
            dataSha256: isLiver ? SHA_C : SHA_D,
            dataByteLength: packed.byteLength,
            nonEmptyVoxelCount: packed.nonEmpty,
            decodedChunkIndices: [0],
            sliceDigestsSha256: Array.from({ length: dz }, (_, i) => ({
              zIndex: z0 + i,
              roiDigestSha256: isLiver ? SHA_C : SHA_D,
              fullSliceCanonicalDigestSha256: isLiver ? SHA_C : SHA_D,
              nonEmptyVoxelCount: isLiver ? 25 : 9,
            })),
            physicalMapping: {
              coordinateSystem: "LPS",
              unit: "mm",
              frameId: GRID.spatial.frameId,
              originLPS: [-100 + x0 * 0.75, -120 + y0 * 0.75, -250 + z0 * 1.5],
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

    return new Response(
      JSON.stringify({
        ok: false,
        error: { code: "RESOURCE_NOT_FOUND", message: `Unhandled ${url.pathname}`, retryable: false },
      }),
      { status: 404, headers: { "content-type": "application/json" } },
    )
  }
}

describe("@medical-spatial/host-example M2 3-Plane MPR Native Host", () => {
  it("opens Core volume via HTTP 206 Range first-frame -> shared-volume 3-plane MPR with overlapping masks and zero host path leaks", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const rangeLog: string[] = []

    const handle = mountMprHostView(container, {
      initialConfig: {
        baseUrl: "http://127.0.0.1:45101",
        workspaceId: "ws-mpr",
        projectId: "proj-mpr",
        sessionToken: "ms_session_valid",
        volumeRef: { id: "vol-ct", revision: 1 },
        segmentationRef: { id: "seg-dicom", revision: 1 },
        landmarkVoxel: [3, 3, 2],
        fetchImpl: createMockCoreFetch(rangeLog),
      },
      autoOpen: false,
    })

    const stage1 = await handle.openCore({ windowWidth: 150, windowLevel: 30 })
    expect(stage1?.interactive).toBe(true)
    expect(stage1?.windowLevel.width).toBe(150)
    expect(stage1?.windowLevel.level).toBe(30)
    expect(handle.getFirstFrameEvents().length).toBe(1)
    expect(handle.getFirstFrameEvents()[0].sliceIndex).toBe(2)
    // First Range request MUST be strictly the single initial axial slice z=2 (bytes 256-383)
    expect(rangeLog[0]).toBe("bytes=256-383")

    const mprEvent = await handle.whenMprReady()
    expect(mprEvent.cachedVolumeCount).toBe(1)
    expect(mprEvent.reusedSliceCount).toBe(1)
    expect(handle.getFirstFrameEvents().length).toBe(1)

    // Subsequent Range reads hydrated z=0..1 (bytes 0-255) and z=3..4 (bytes 384-639) without re-reading z=2!
    expect(rangeLog).toEqual(["bytes=256-383", "bytes=0-255", "bytes=384-639"])

    // Verify 3-plane landmark parity at [3, 3, 2] -> HU = 2*20 + 3 + 3 = 46, both Liver & Tumor_1 hit
    const probes = handle.probePlaneLandmarks()!
    for (const plane of ["axial", "coronal", "sagittal"] as const) {
      expect(probes[plane].active).toBe(true)
      expect(probes[plane].hu).toBe(46)
      expect(probes[plane].worldLPS).toEqual([-97.75, -117.75, -247])
      expect(probes[plane].hitSegmentIds).toEqual(["seg-1-liver", "seg-5-tumor"])
    }
    expect(probes.axial.sliceIndex).toBe(2)
    expect(probes.coronal.sliceIndex).toBe(3)
    expect(probes.sagittal.sliceIndex).toBe(3)

    // Verify DOM displays orientation, slice index, interactive status, and zero local filesystem paths
    expect(
      container.querySelector('[data-testid="mpr-status-banner"]')?.getAttribute("data-interactive"),
    ).toBe("true")
    expect(
      container.querySelector('[data-testid="mpr-hu"]')?.textContent,
    ).toContain("46 HU")
    expect(containsLocalFilesystemPath(container.textContent ?? "")).toBe(false)

    // Independent overlapping segment controls + non-mutating view interactions
    const digestBefore = handle.getDataIntegrityDigest()!
    const opacitySliderBefore = container.querySelector(
      '[data-testid="mpr-seg-opacity-seg-5-tumor"]',
    )
    expect(opacitySliderBefore).not.toBeNull()

    const viewer = handle.getViewer()!
    viewer.setWindowPreset("bone")
    viewer.setZoom(1.75)
    viewer.setPan(12, -8)
    viewer.setSegmentVisibility("seg-1-liver", false)
    viewer.setSegmentColor("seg-5-tumor", [10, 220, 240])
    viewer.setSegmentOpacity("seg-5-tumor", 0.9)
    viewer.setSelectedSegment("seg-5-tumor")

    // Verify in-place DOM update preserves slider element identity during drag/updates
    const opacitySliderAfter = container.querySelector(
      '[data-testid="mpr-seg-opacity-seg-5-tumor"]',
    )
    expect(opacitySliderAfter).toBe(opacitySliderBefore)

    const after = handle.getState()!
    expect(after.segments.find((s) => s.segmentId === "seg-1-liver")?.visible).toBe(false)
    expect(after.segments.find((s) => s.segmentId === "seg-5-tumor")?.colorRgb).toEqual([10, 220, 240])
    expect(after.segments.find((s) => s.segmentId === "seg-5-tumor")?.selected).toBe(true)
    expect(after.crosshair?.hu).toBe(46)
    expect(handle.getDataIntegrityDigest()).toEqual(digestBefore)

    // Clean unmount releases all caches & DOM
    handle.unmount()
    expect(container.children.length).toBe(0)
    expect(handle.getViewer()).toBeNull()
    container.remove()
  })

  it("supports synthetic offline mode, rapid scroll coalescing, and host AbortSignal cleanup", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const handle = mountMprHostView(container, {
      sourceMode: "synthetic",
      autoOpen: false,
    })

    // Open axial-first without hydration to exercise rapid scroll coalescing over async slice reads
    await handle.openSynthetic({
      sliceDelayMs: 5,
      hydrateMpr: false,
      initialCrosshairVoxel: [28, 30, 24],
    })
    expect(handle.getFirstFrameEvents().length).toBe(1)

    const viewer = handle.getViewer()!
    const jumps = [
      viewer.setSlice("axial", 5),
      viewer.setSlice("axial", 12),
      viewer.setSlice("axial", 19),
      viewer.setSlice("axial", 30),
      viewer.setSlice("axial", 30),
    ]
    await Promise.allSettled(jumps)

    const st = handle.getState()!
    expect(st.crosshair?.voxelXYZ[2]).toBe(30)
    expect(st.telemetry.fetchMetrics.finalDisplayedSlice).toBe(30)
    expect(st.telemetry.fetchMetrics.abortedCount).toBeGreaterThanOrEqual(3)
    expect(st.telemetry.fetchMetrics.deduplicatedCount).toBeGreaterThanOrEqual(1)

    // Host aborts injected AbortSignal -> cancels & releases viewer cleanly
    handle.abortHostSignal()
    const afterAbort = handle.getState()!
    expect(afterAbort.disposed).toBe(true)
    expect(afterAbort.telemetry.cachedVolumeCount).toBe(0)

    handle.unmount()
    expect(container.children.length).toBe(0)
    container.remove()
  })

  it("handles MS-18 slow Study A -> B switch isolation, 2D-only & frame-quality UI gating, low-VRAM degradation, and context-loss recovery", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const handle = mountMprHostView(container, {
      sourceMode: "synthetic",
      autoOpen: false,
    })

    // 1. Slow Study A -> Fast Study B switch isolation
    const switchRes = await handle.runSlowStudySwitchDemo({ studyADelayMs: 40 })
    expect(switchRes.stateAfterSwitch?.studySessionId).toBe(switchRes.studyBSessionId)
    expect(switchRes.stateAfterSwitch?.volumeRef?.id).toBe("vol-study-b-fast")
    expect(switchRes.stateAfterSwitch?.activeStudyPermissions).toEqual([
      "artifact:read",
      "observation:read",
    ])
    expect(switchRes.stateAfterSwitch?.crosshair?.hu).toBe(77)
    expect(switchRes.stateAfterSwitch?.isolatedLateEventCount).toBeGreaterThanOrEqual(1)
    expect(switchRes.isolatedLateEvents.length).toBeGreaterThanOrEqual(1)
    expect(switchRes.isolatedLateEvents[0].studySessionId).toBe(switchRes.studyASessionId)
    expect(switchRes.isolatedLateEvents[0].volumeRefKey).toBe("vol-study-a-slow@1")
    expect(
      container.querySelector('[data-testid="mpr-isolated-late-count"]')?.textContent,
    ).toContain(switchRes.studyASessionId)

    // 2. 2D-Only source renders cleanly and disables 3D quantitative buttons in UI
    const twoDState = await handle.openTwoDOnly()
    expect(twoDState?.geometryCapability).toBe("2d-only")
    expect(twoDState?.capabilities.blockReasonCode).toBe("MISSING_3D_GEOMETRY")
    expect(
      container.querySelector('[data-testid="mpr-quality-badge"]')?.textContent,
    ).toContain("2D Only")
    expect(
      (container.querySelector('[data-testid="mpr-tool-edit"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (container.querySelector('[data-testid="mpr-tool-measure3d"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (container.querySelector('[data-testid="mpr-tool-observe"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(handle.tryQuantitativeAction("measure-3d").code).toBe(
      "MISSING_3D_GEOMETRY",
    )

    // 3. Re-open full 3D verified study -> frame quality gating & recovery
    await handle.openSynthetic({
      reuseViewer: true,
      waitForMpr: true,
      initialCrosshairVoxel: [28, 30, 24],
    })
    expect(handle.tryQuantitativeAction("edit").ok).toBe(true)

    handle.setFrameQuality("lossy-placeholder", "Preview downsample")
    expect(handle.tryQuantitativeAction("observe-quantitative").code).toBe(
      "FRAME_QUALITY_BLOCKED",
    )
    expect(
      (container.querySelector('[data-testid="mpr-tool-observe"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    handle.invalidateSpatialMapping("Stale viewport mapping")
    expect(handle.getState()?.frameQuality).toBe("stale-mapping")
    expect(handle.tryQuantitativeAction("measure-3d").code).toBe(
      "FRAME_QUALITY_BLOCKED",
    )

    // Revalidating spatial mapping clears ONLY staleness -> preserves underlying lossy-placeholder block
    handle.revalidateSpatialMapping()
    expect(handle.getState()?.frameQuality).toBe("lossy-placeholder")
    expect(handle.tryQuantitativeAction("measure-3d").code).toBe(
      "FRAME_QUALITY_BLOCKED",
    )

    // Restoring manual demo override on genuinely verified synthetic CT re-enables verified-lossless
    handle.setFrameQuality("verified-lossless")
    expect(handle.getState()?.frameQuality).toBe("verified-lossless")
    expect(handle.tryQuantitativeAction("measure-3d").ok).toBe(true)

    // 4. Low-VRAM 4-step degradation -> local-fullres-reslice with exact landmark parity
    const beforeProbes = handle.probePlaneLandmarks()!
    const lowVram = await handle.simulateLowVram({
      cpuDataBudgetBytes: 120_000,
      imageCacheBudgetBytes: 16_000,
      gpuBudgetBytes: 64_000,
    })
    expect(lowVram?.degradationLevel).toBe(4)
    expect(lowVram?.renderStrategy).toBe("local-fullres-reslice")
    const afterProbes = handle.probePlaneLandmarks()!
    expect(afterProbes.axial.worldLPS).toEqual(beforeProbes.axial.worldLPS)
    expect(afterProbes.axial.hu).toBe(beforeProbes.axial.hu)
    expect(
      container.querySelector('[data-testid="mpr-degradation-banner"]')?.textContent,
    ).toContain("local-fullres-reslice")

    await handle.recoverFromDegradation()
    expect(handle.getState()?.telemetry.renderStrategy).toBe("shared-volume-mpr")

    // 5. Tab hide pause + WebGL context loss & pinned revision recovery
    handle.setDocumentHidden(true)
    expect(handle.getState()?.visibilityPaused).toBe(true)
    handle.setDocumentHidden(false)
    expect(handle.getState()?.visibilityPaused).toBe(false)

    handle.simulateContextLoss()
    expect(handle.getState()?.stage).toBe("context-lost")
    expect(handle.tryQuantitativeAction("measure-3d").code).toBe("CONTEXT_LOST")

    const recovered = await handle.restoreContext()
    expect(recovered?.stage).toBe("mpr-ready")
    expect(recovered?.crosshair?.hu).toBe(77)
    expect(handle.probePlaneLandmarks()?.axial.worldLPS).toEqual(
      beforeProbes.axial.worldLPS,
    )

    expect(containsLocalFilesystemPath(container.textContent ?? "")).toBe(false)

    handle.unmount()
    expect(container.children.length).toBe(0)
    container.remove()
  })

  it("supports Crosshair/Length (R) interaction mode, hydrates Core 5.000000 mm distances, and tears down cleanly", async () => {
    const container = document.createElement("div")
    document.body.append(container)

    const handle = mountMprHostView(container, {
      sourceMode: "synthetic",
      autoOpen: false,
    })

    try {
      await handle.openSynthetic({
        waitForMpr: true,
        initialCrosshairVoxel: [28, 30, 24],
      })
      const frameId = handle.getState()?.grid?.spatial.frameId
      expect(frameId).toBeTruthy()
      expect(handle.getInteractionMode()).toBe("crosshair")

      const lengthBtn = container.querySelector(
        '[data-testid="mpr-mode-length-btn"]',
      ) as HTMLButtonElement
      const crosshairBtn = container.querySelector(
        '[data-testid="mpr-mode-crosshair-btn"]',
      ) as HTMLButtonElement
      expect(lengthBtn.disabled).toBe(false)

      lengthBtn.click()
      expect(handle.getInteractionMode()).toBe("length")
      expect(lengthBtn.getAttribute("aria-pressed")).toBe("true")
      expect(crosshairBtn.getAttribute("aria-pressed")).toBe("false")

      const hydrated = handle.hydrateCoreDistanceMeasurements([
        {
          measurementRef: { id: "meas-host-5mm", revision: 1 },
          pointALps: [3, -12, 4],
          pointBLps: [7, -15, 4],
          distanceMm: 5.0,
          unit: "mm",
          frameId: frameId!,
          labelA: "Slicer_F1",
          labelB: "Slicer_F2",
        },
      ])
      expect(hydrated).toHaveLength(1)
      expect(Math.abs(hydrated[0]!.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)

      const distListText =
        container.querySelector('[data-testid="mpr-distance-list"]')?.textContent ?? ""
      expect(distListText).toContain("Core [meas-host-5mm@1]")
      expect(distListText).toContain("5.000000 mm")

      const viewer = handle.getViewer()!
      handle.unmount()
      const disposedTel = viewer.snapshot().telemetry
      expect(disposedTel.activeListenerCount).toBe(0)
      expect(disposedTel.activeToolAnnotationCount).toBe(0)
      expect(disposedTel.activeToolGroupCount).toBe(0)
    } finally {
      handle.unmount()
      container.remove()
    }
  })

  it(
    "live Core E2E: Native Host openCore() auto-loads pre-existing 5.000000 mm measurement, commits new measurements across reload without 409 conflict, and releases Cornerstone ToolGroup/annotations cleanly on unmount",
    async () => {
      const live = await startLiveCoreForHostTest()
      const container1 = document.createElement("div")
      const container2 = document.createElement("div")
      document.body.append(container1, container2)

      const host1 = mountMprHostView(container1, {
        sourceMode: "core",
        autoOpen: false,
      })
      const host2 = mountMprHostView(container2, {
        sourceMode: "core",
        autoOpen: false,
      })

      try {
        // 1. Open Core study -> auto-loads pre-existing SDK 5.000000 mm measurement immediately!
        const opened1 = await host1.openCore({
          baseUrl: live.baseUrl,
          workspaceId: live.workspaceId,
          projectId: live.projectId,
          sessionToken: live.sessionToken,
          origin: live.origin,
          volumeRef: live.volumeRef,
          waitForMpr: true,
        })
        expect(opened1).toBeTruthy()
        expect(opened1!.distanceMeasurements.length).toBe(1)
        const autoLoaded = opened1!.distanceMeasurements[0]!
        expect(autoLoaded.measurementRef).toEqual(live.preExistingMeasurementRef)
        expect(Math.abs(autoLoaded.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
        expect(autoLoaded.pointALps).toEqual([3, -12, 4])
        expect(autoLoaded.pointBLps).toEqual([7, -15, 4])

        // 2. Create a new 3D oblique 5.000000 mm measurement via Native Host -> Core!
        const created1 = await host1.createCoreDistanceMeasurement(
          [3, -12, 4],
          [6, -12, 8],
          { labelA: "Host_Oblique_A", labelB: "Host_Oblique_B" },
        )
        expect(created1).toBeTruthy()
        expect(Math.abs(created1!.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)
        expect(created1!.measurementRef).toBeTruthy()

        // Unmount host1 -> honest live telemetry drops strictly to 0!
        const viewer1 = host1.getViewer()!
        host1.unmount()
        const tel1 = viewer1.snapshot().telemetry
        expect(tel1.activeListenerCount).toBe(0)
        expect(tel1.activeToolAnnotationCount).toBe(0)
        expect(tel1.activeToolGroupCount).toBe(0)

        // 3. Reload a fresh host2 on the SAME volume -> auto-loads BOTH persisted measurements
        //    AND creates another measurement WITHOUT hitting 409 IDEMPOTENCY_CONFLICT!
        const opened2 = await host2.openCore({
          baseUrl: live.baseUrl,
          workspaceId: live.workspaceId,
          projectId: live.projectId,
          sessionToken: live.sessionToken,
          origin: live.origin,
          volumeRef: live.volumeRef,
          waitForMpr: true,
        })
        expect(opened2!.distanceMeasurements.length).toBeGreaterThanOrEqual(2)
        const reloadedMatch = opened2!.distanceMeasurements.find(
          (m) => m.measurementRef?.id === created1!.measurementRef!.id,
        )
        expect(reloadedMatch).toBeTruthy()
        expect(Math.abs(reloadedMatch!.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)

        // Create a third distinct 5.000000 mm measurement after reload -> must succeed (zero 409!)
        const createdAfterReload = await host2.createCoreDistanceMeasurement(
          [0, -20, 0],
          [3, -16, 0],
          { labelA: "Host_Reload_A", labelB: "Host_Reload_B" },
        )
        expect(createdAfterReload).toBeTruthy()
        expect(Math.abs(createdAfterReload!.distanceMm - 5.0)).toBeLessThanOrEqual(1e-6)

        // Verify zero leaks on host2 unmount too — including real @cornerstonejs/tools global ToolGroup & annotation state!
        const viewer2 = host2.getViewer()!
        // Also verify switching studies mid-load cleanly aborts pending study ops without leaking
        const pendingSwitch = host2.switchStudyCore({
          baseUrl: live.baseUrl,
          workspaceId: live.workspaceId,
          projectId: live.projectId,
          sessionToken: live.sessionToken,
          origin: live.origin,
          volumeRef: live.volumeRef,
          waitForMpr: true,
        })
        host2.unmount()
        await pendingSwitch.catch(() => {})

        const tel2 = viewer2.snapshot().telemetry
        expect(tel2.activeListenerCount).toBe(0)
        expect(tel2.activeToolAnnotationCount).toBe(0)
        expect(tel2.activeToolGroupCount).toBe(0)
        expect(getGlobalCornerstoneToolGroupCount()).toBe(0)
        expect(getGlobalCornerstoneAnnotationCount()).toBe(0)
      } finally {
        host1.unmount()
        host2.unmount()
        container1.remove()
        container2.remove()
        await live.stop()
      }
    },
    120_000,
  )
})
