// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  type ArtifactRef,
  type RegularGrid,
  SCHEMA_VERSION,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
  SPATIAL_RECONSTRUCT_ISOVALUE,
  type SceneSegmentAppearance,
  type SpatialReconstructOutput,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  Surface3DViewport,
  parseMsbgBinarySurface,
} from "@medical-spatial/imaging/surface-viewport"
import { createClient } from "@medical-spatial/sdk"
import { Surface3DPanel } from "../src/components/Surface3DPanel.js"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import {
  MedicalMprViewport,
  type ViewportSegmentLayer,
} from "../src/components/MedicalMprViewport.js"
import type { StudioResumeSnapshot } from "../src/lib/studio-resume-sync.js"
import {
  type StudioFormalMeshRecord,
  computeSurfaceQueueIdempotencyKey,
} from "../src/lib/studio-spatial-controller.js"
import {
  StudioSurfaceReconstructionQueue,
  matchesReusableMeshRecord,
  orderSegmentsForSurfaceReconstruction,
} from "../src/lib/studio-surface-queue.js"
import type { StudioStudyItem } from "../src/lib/studio-types.js"
import { StudioVolumeStore } from "../src/lib/studio-volume-store.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const SHA_A = "a".repeat(64)
const SHA_B = "b".repeat(64)
const NOW_ISO = "2026-12-24T05:00:00.000Z"

const CRLM_SEGMENTS = [
  { segmentId: "seg-1-liver", segmentNumber: 1, label: "Liver", voxelCount: 1413327, volumeMl: 1261.79 },
  { segmentId: "seg-2-remnant", segmentNumber: 2, label: "Liver Remnant", voxelCount: 1043907, volumeMl: 931.98 },
  { segmentId: "seg-3-hepatic", segmentNumber: 3, label: "Hepatic", voxelCount: 15027, volumeMl: 13.42 },
  { segmentId: "seg-4-portal", segmentNumber: 4, label: "Portal", voxelCount: 10136, volumeMl: 9.05 },
  { segmentId: "seg-5-tumor", segmentNumber: 5, label: "Tumor_1", voxelCount: 52187, volumeMl: 46.59 },
] as const

const CRLM_PRESET_APPEARANCE: readonly SceneSegmentAppearance[] = [
  {
    segmentId: "seg-1-liver",
    visible: true,
    opacity: 0.35,
    color: "#C96D53",
    visible3D: true,
    opacity3D: 0.34,
  },
  {
    segmentId: "seg-2-remnant",
    visible: true,
    opacity: 0.45,
    color: "#14B8A6",
    visible3D: false,
    opacity3D: 0.55,
  },
  {
    segmentId: "seg-3-hepatic",
    visible: true,
    opacity: 0.45,
    color: "#3B82F6",
    visible3D: true,
    opacity3D: 0.85,
  },
  {
    segmentId: "seg-4-portal",
    visible: true,
    opacity: 0.45,
    color: "#9333EA",
    visible3D: true,
    opacity3D: 0.85,
  },
  {
    segmentId: "seg-5-tumor",
    visible: true,
    opacity: 0.65,
    color: "#EAB308",
    visible3D: true,
    opacity3D: 0.95,
  },
]

function buildValidMsbgBytes(): Uint8Array {
  const vertexCount = 3
  const triangleCount = 1
  const vertsBytes = vertexCount * 3 * 4
  const normsBytes = vertexCount * 3 * 4
  const idxBytes = triangleCount * 3 * 4
  const buf = new ArrayBuffer(24 + vertsBytes + normsBytes + idxBytes)
  const u8 = new Uint8Array(buf)
  u8[0] = 0x4d
  u8[1] = 0x53
  u8[2] = 0x42
  u8[3] = 0x47
  const dv = new DataView(buf)
  dv.setUint32(4, 1, true)
  dv.setUint32(8, vertexCount, true)
  dv.setUint32(12, triangleCount, true)
  dv.setUint32(16, 1, true)
  dv.setUint32(20, 0, true)
  new Float32Array(buf, 24, 9).set([0, 0, 0, 10, 0, 0, 0, 10, 0])
  new Float32Array(buf, 24 + vertsBytes, 9).set([0, 0, 1, 0, 0, 1, 0, 0, 1])
  new Uint32Array(buf, 24 + vertsBytes + normsBytes, 3).set([0, 1, 2])
  return u8
}

const VALID_MSBG_BYTES = buildValidMsbgBytes()
const VALID_PARSED_MSBG = parseMsbgBinarySurface(VALID_MSBG_BYTES)

function makeGrid(dims: [number, number, number] = [8, 8, 20]): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      schemaVersion: 1,
      kind: "patient",
      frameId: "frame-crlm-1005",
      dicomFrameOfReferenceUID: "1.3.6.1.4.1.14519.5.2.1.9203.8273.314498",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: dims,
    voxelToWorld: [
      0.771484, 0, 0, -197.5,
      0, 0.771484, 0, -213.5,
      0, 0, 1.5, -423,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function makeArrayDescriptor(dims: [number, number, number] = [8, 8, 20]) {
  const [nx, ny, nz] = dims
  return {
    schemaVersion: 1 as const,
    dtype: "int16" as const,
    endianness: "little" as const,
    memoryOrder: "zyx" as const,
    storageOrder: "x-fastest" as const,
    shapeZYX: [nz, ny, nx] as [number, number, number],
    byteOffset: 0,
    byteLength: nx * ny * nz * 2,
  }
}

function makeStudy(params?: {
  projectId?: string
  volumeId?: string
  segId?: string
  segRevision?: number
  segments?: StudioStudyItem["segmentations"][number]["segments"]
}): StudioStudyItem {
  const projectId = params?.projectId ?? "proj-crlm-1"
  const volumeId = params?.volumeId ?? "vol-crlm-1"
  const segId = params?.segId ?? "seg-crlm-1"
  const segRevision = params?.segRevision ?? 1
  const dims: [number, number, number] = [8, 8, 20]
  const grid = makeGrid(dims)
  return {
    projectId,
    projectName: `Project ${projectId}`,
    volumeRef: { id: volumeId, revision: 1 },
    name: "CRLM-CT-1005 CT",
    modality: "CT",
    regularGrid: grid,
    dimensionsXYZ: dims,
    spacingMm: [0.771484, 0.771484, 1.5],
    voxelCount: dims[0] * dims[1] * dims[2],
    sliceCount: dims[2],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    segmentations: [
      {
        ref: { id: segId, revision: segRevision },
        name: "CRLM-CT-1005 Reference SEG",
        sourceKind: "dicom-seg",
        status: "reference-imported",
        approvedHead: null,
        segments: params?.segments ?? [...CRLM_SEGMENTS],
      },
    ],
    drafts: [],
    status: "reference-imported",
  }
}

function makeFormalMeshRecord(params: {
  projectId?: string
  meshId: string
  meshRevision?: number
  segRef: ArtifactRef
  segmentId: string
  segmentNumber: number
  label: string
  algorithmId?: string
  smoothingIterations?: number
  smoothingPassBand?: number
  decimationTargetReduction?: number
}): StudioFormalMeshRecord {
  const meshRef = { id: params.meshId, revision: params.meshRevision ?? 1 }
  return {
    key: `${meshRef.id}@${meshRef.revision}`,
    projectId: params.projectId ?? "proj-crlm-1",
    meshRef,
    meshRole: "formal",
    sourceSegmentation: { ...params.segRef },
    segmentId: params.segmentId,
    segmentNumber: params.segmentNumber,
    label: params.label,
    frameId: "frame-crlm-1005",
    algorithmId: params.algorithmId ?? SPATIAL_RECONSTRUCT_ALGORITHM_ID,
    algorithmVersion: "1.0.0",
    vtkVersion: "9.7.2",
    parameters: {
      smoothingIterations: params.smoothingIterations ?? 0,
      smoothingPassBand: params.smoothingPassBand ?? 0.1,
      decimationTargetReduction: params.decimationTargetReduction ?? 0,
    },
    isEmpty: false,
    vertexCount: 3,
    triangleCount: 1,
    degenerateTriangleCount: 0,
    boundsLPS: { minLPS: [-10, -10, -10], maxLPS: [10, 10, 10] },
    surfaceAreaMm2: 120,
    meshEnclosedVolumeMm3: 1000,
    sourceMaskVoxelCount: 1000,
    sourceMaskVolumeMm3: 892.78,
    sourceMaskVolumeMl: 0.893,
    volumeMeasurementNote: "Audit volume uses exact binary mask voxel count.",
    surfaceSha256: SHA_B,
    vtpAssetRef: null,
    binaryGeometryAssetRef: {
      assetId: `asset-msbg-${params.meshId}`,
      sha256: SHA_B,
      byteLength: VALID_MSBG_BYTES.byteLength,
      mediaType: "application/vnd.medical-spatial.surface-bin+v1",
    },
    jobId: `job-${params.meshId}`,
    computedAt: NOW_ISO,
  }
}

function makeReconstructOutput(params: {
  workspaceId: string
  projectId: string
  meshId: string
  segRef: ArtifactRef
  segmentId: string
  segmentNumber: number
  label: string
  algorithmId?: string
  smoothingIterations?: number
  smoothingPassBand?: number
  decimationTargetReduction?: number
}): SpatialReconstructOutput {
  return {
    schemaVersion: SCHEMA_VERSION,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    mesh: { id: params.meshId, revision: 1 },
    cacheHit: false,
    cachedFromMesh: null,
    isHistorical: false,
    latestSourceRevision: params.segRef.revision,
    meshRole: "formal",
    sourceSegmentation: { ...params.segRef },
    sourceSegmentationContentSha256: SHA_A,
    sourceSegmentationLogicalDigestSha256: SHA_A,
    sourceLogicalMaskSha256: SHA_B,
    segmentId: params.segmentId,
    segmentNumber: params.segmentNumber,
    label: params.label,
    frameId: "frame-crlm-1005",
    unit: "mm",
    coordinateSystem: "LPS",
    grid: makeGrid([8, 8, 20]),
    algorithmId: (params.algorithmId ?? SPATIAL_RECONSTRUCT_ALGORITHM_ID) as typeof SPATIAL_RECONSTRUCT_ALGORITHM_ID,
    algorithmVersion: "1.0.0",
    vtkVersion: "9.7.2",
    isovalue: SPATIAL_RECONSTRUCT_ISOVALUE,
    boundaryPadVoxels: SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
    parameters: {
      smoothingIterations: params.smoothingIterations ?? 0,
      smoothingPassBand: params.smoothingPassBand ?? 0.1,
      decimationTargetReduction: params.decimationTargetReduction ?? 0,
    },
    cacheKeySha256: SHA_A,
    isEmpty: false,
    vertexCount: 3,
    triangleCount: 1,
    rawDegenerateTriangleCount: 0,
    degenerateTriangleCount: 0,
    boundsLPS: [-10, 10, -10, 10, -10, 10],
    cropGeometry: null,
    surfaceAreaMm2: 120,
    meshEnclosedVolumeMm3: 1000,
    sourceMaskVoxelCount: 1000,
    sourceMaskVolumeMm3: 892.78,
    sourceMaskVolumeMl: 0.893,
    volumeMeasurementNote: "Audit volume uses exact binary mask voxel count.",
    surfaceSha256: SHA_B,
    vtpAssetRef: null,
    binaryGeometryAssetRef: {
      assetId: `asset-msbg-${params.meshId}`,
      sha256: SHA_B,
      byteLength: VALID_MSBG_BYTES.byteLength,
      mediaType: "application/vnd.medical-spatial.surface-bin+v1",
    },
    jobId: `job-${params.meshId}`,
    computedAt: NOW_ISO,
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

let activeTestEpoch = 0

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 8000,
): Promise<void> {
  const epoch = activeTestEpoch
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (epoch !== activeTestEpoch) {
      throw new Error("Test ended while waiting for condition.")
    }
    if (predicate()) return
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15))
    })
  }
  throw new Error("Timed out waiting for condition.")
}

function createB4MockFetch(options: {
  workspaceId?: string
  projectId?: string
  volumeId?: string
  segId?: string
  segRevision?: number
  entrySceneAppearance?: readonly SceneSegmentAppearance[]
  entrySceneSelectedSegmentId?: string | null
  entrySceneReconstructionOrder?: readonly number[]
  shouldFailMeshList?: () => boolean
  existingMeshes?: ReadonlyArray<{
    projectId?: string
    meshId: string
    segRef: ArtifactRef
    segmentId: string
    segmentNumber: number
    label: string
    smoothingIterations?: number
    smoothingPassBand?: number
    decimationTargetReduction?: number
  }>
  onReconstruct?: (req: {
    projectId: string
    segmentId: string
    segmentation: ArtifactRef
    smoothingIterations: number
    smoothingPassBand: number
    decimationTargetReduction: number
    idempotencyKey: string
    attemptIndex: number
    signal?: AbortSignal | null
  }) => Promise<
    | { ok: true; output: SpatialReconstructOutput }
    | { ok: false; code: string; message: string; status?: number }
  >
  onCancelJob?: (jobId: string) => void | Promise<void>
}) {
  const workspaceId = options.workspaceId ?? "ws-b4"
  const defaultProjectId = options.projectId ?? "proj-crlm-1"
  const defaultVolumeId = options.volumeId ?? "vol-crlm-1"
  const defaultSegId = options.segId ?? "seg-crlm-1"
  const defaultSegRev = options.segRevision ?? 1
  const existingMeshes = [...(options.existingMeshes ?? [])]

  const reconstructCalls: Array<{
    projectId: string
    segmentId: string
    segmentation: ArtifactRef
    smoothingIterations: number
    smoothingPassBand: number
    decimationTargetReduction: number
    idempotencyKey: string
  }> = []
  const cancelledJobIds: string[] = []
  let activeReconstructCount = 0
  let maxConcurrentReconstruct = 0
  const attemptsBySegment = new Map<string, number>()

  const jobs = new Map<
    string,
    {
      status: "queued" | "running" | "succeeded" | "failed" | "cancelled"
      result?: SpatialReconstructOutput
      error?: { code: string; message: string; retryable: boolean }
    }
  >()
  let jobSeq = 0

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    })

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString()
    const url = new URL(rawUrl, "http://127.0.0.1:43255")
    const method = (init?.method ?? "GET").toUpperCase()
    const body =
      typeof init?.body === "string" && init.body.trim().startsWith("{")
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined

    // Binary asset reads (MSBG surfaces vs CT volume slices)
    if (method === "GET" && url.pathname.startsWith("/v1/assets/")) {
      const assetId = decodeURIComponent(url.pathname.slice("/v1/assets/".length))
      if (assetId.startsWith("asset-msbg-")) {
        const copy = new Uint8Array(VALID_MSBG_BYTES.byteLength)
        copy.set(VALID_MSBG_BYTES)
        return new Response(copy, {
          status: 200,
          headers: {
            "content-type": "application/vnd.medical-spatial.surface-bin+v1",
          },
        })
      }
      const sliceBytes = new Uint8Array(8 * 8 * 2)
      return new Response(sliceBytes, {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-range": `bytes 0-${sliceBytes.byteLength - 1}/${sliceBytes.byteLength * 20}`,
        },
      })
    }

    // Artifact revision detail (for volumeStore CT hydration)
    const revMatch = /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.exec(
      url.pathname,
    )
    if (method === "GET" && revMatch) {
      const artifactId = decodeURIComponent(revMatch[1]!)
      const rev = Number(revMatch[2])
      const reqProj = url.searchParams.get("projectId") ?? defaultProjectId
      const grid = makeGrid([8, 8, 20])
      const totalBytes = 8 * 8 * 20 * 2
      return json({
        ok: true,
        operationId: "artifacts.getRevision",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId: reqProj,
          artifactRef: { id: artifactId, revision: rev },
          artifact: {
            schemaVersion: 1,
            workspaceId,
            projectId: reqProj,
            id: artifactId,
            kind: "volume",
            name: "CRLM-CT-1005 CT",
            latestRevision: rev,
            approvedRevision: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          revision: {
            schemaVersion: 1,
            workspaceId,
            projectId: reqProj,
            id: artifactId,
            revision: rev,
            kind: "volume",
            name: "CRLM-CT-1005 CT",
            parentRevision: null,
            restoredFrom: null,
            sources: [],
            assets: [
              {
                assetId: `asset-${artifactId}`,
                sha256: SHA_A,
                mediaType: "application/octet-stream",
                byteLength: totalBytes,
              },
            ],
            assetBindings: [
              {
                role: "volume-data",
                asset: {
                  assetId: `asset-${artifactId}`,
                  sha256: SHA_A,
                  mediaType: "application/octet-stream",
                  byteLength: totalBytes,
                },
              },
            ],
            provenance: {
              operationId: "study.import",
              operationVersion: "1.0.0",
              engineVersion: "0.1.0",
              parametersHash: SHA_A,
              actorId: "tester",
              createdAt: NOW_ISO,
            },
            payload: {
              schemaVersion: 1,
              kind: "volume",
              grid,
              arrayDescriptor: makeArrayDescriptor([8, 8, 20]),
              rescaleSlope: 1,
              rescaleIntercept: 0,
            },
            contentSha256: SHA_A,
          },
          assets: [
            {
              assetId: `asset-${artifactId}`,
              sha256: SHA_A,
              mediaType: "application/octet-stream",
              byteLength: totalBytes,
            },
          ],
          sources: [],
          provenance: {
            operationId: "study.import",
            operationVersion: "1.0.0",
            engineVersion: "0.1.0",
            parametersHash: SHA_A,
            actorId: "tester",
            createdAt: NOW_ISO,
          },
          payload: {
            schemaVersion: 1,
            kind: "volume",
            grid,
            arrayDescriptor: makeArrayDescriptor([8, 8, 20]),
            rescaleSlope: 1,
            rescaleIntercept: 0,
          },
        },
      })
    }

    // Segmentation mask read (for 2D overlay hydration)
    if (method === "POST" && url.pathname === "/v1/operations/segmentation.readMask") {
      return json({
        ok: true,
        operationId: "segmentation.readMask",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId: String(body?.projectId ?? defaultProjectId),
          segmentation: { id: defaultSegId, revision: defaultSegRev },
          segmentId: String((body?.input as { segmentId?: string } | undefined)?.segmentId ?? "seg-1-liver"),
          encoding: "rle-u32",
          dimensionsXYZ: [8, 8, 20],
          runs: [0, 8 * 8 * 20],
          voxelCount: 0,
        },
      })
    }

    // Artifacts list (meshes / measurements / annotations)
    if (method === "GET" && url.pathname === "/v1/artifacts") {
      const kind = url.searchParams.get("kind") ?? ""
      const reqProj = url.searchParams.get("projectId") ?? defaultProjectId
      if (kind === "mesh" && options.shouldFailMeshList?.()) {
        return json(
          {
            ok: false,
            error: {
              code: "WORKER_UNAVAILABLE",
              message: "Temporary mesh inventory lookup failure (503).",
              retryable: true,
            },
          },
          503,
        )
      }
      const items =
        kind === "mesh"
          ? existingMeshes
              .filter((m) => (m.projectId ?? defaultProjectId) === reqProj)
              .map((m) => ({
                schemaVersion: 1,
                workspaceId,
                projectId: m.projectId ?? defaultProjectId,
                id: m.meshId,
                kind: "mesh",
                name: `${m.label} Surface`,
                latestRevision: 1,
                approvedRevision: null,
                createdAt: NOW_ISO,
                updatedAt: NOW_ISO,
              }))
          : []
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

    // Scene list
    if (method === "POST" && url.pathname === "/v1/operations/scene.list") {
      return json({
        ok: true,
        operationId: "scene.list",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId: String(body?.projectId ?? defaultProjectId),
          items: [],
          totalCount: 0,
        },
      })
    }

    // Scene inspect (initial entry scene or legacy scene)
    if (method === "POST" && url.pathname === "/v1/operations/scene.inspect") {
      const reqProj = String(body?.projectId ?? defaultProjectId)
      const sceneRef = (body?.input as { scene?: ArtifactRef } | undefined)?.scene ?? {
        id: "scene-entry-1",
        revision: 1,
      }
      return json({
        ok: true,
        operationId: "scene.inspect",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId: reqProj,
          scene: sceneRef,
          contentSha256: SHA_A,
          name: "Initial Display Scene · CRLM-CT-1005",
          description: null,
          volumeRef: { id: defaultVolumeId, revision: 1 },
          segmentationRef: { id: defaultSegId, revision: defaultSegRev },
          meshRefs: [],
          measurementRefs: [],
          draftId: null,
          viewport: {
            layout: "mpr",
            show3DPanel: true,
            activePlane: "axial",
            crosshairVoxel: [4, 4, 10],
            zoom: 1,
            pan: [0, 0],
            windowWidth: 150,
            windowLevel: 30,
            showOverlay: true,
            selectedSegmentId:
              options.entrySceneSelectedSegmentId !== undefined
                ? options.entrySceneSelectedSegmentId
                : "seg-5-tumor",
            camera3D: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 },
            segmentAppearance: options.entrySceneAppearance ?? CRLM_PRESET_APPEARANCE,
            ...(options.entrySceneReconstructionOrder
              ? { reconstructionOrder: [...options.entrySceneReconstructionOrder] }
              : {}),
          },
          pinnedDigests: {
            volumeContentSha256: SHA_A,
            segmentationContentSha256: SHA_A,
            segmentationLogicalDigestSha256: SHA_A,
          },
          isHistorical: false,
          latestSegmentationRevision: defaultSegRev,
          latestVolumeRevision: 1,
          medicalDigestUnchanged: true,
          savedAt: NOW_ISO,
        },
      })
    }

    // Spatial inspectMesh
    if (method === "POST" && url.pathname === "/v1/operations/spatial.inspectMesh") {
      const meshRef = (body?.input as { mesh?: ArtifactRef } | undefined)?.mesh
      const found = existingMeshes.find((m) => m.meshId === meshRef?.id)
      if (!found) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Mesh not found", retryable: false } },
          404,
        )
      }
      const out = makeReconstructOutput({
        workspaceId,
        projectId: found.projectId ?? defaultProjectId,
        meshId: found.meshId,
        segRef: found.segRef,
        segmentId: found.segmentId,
        segmentNumber: found.segmentNumber,
        label: found.label,
        smoothingIterations: found.smoothingIterations ?? 0,
        smoothingPassBand: found.smoothingPassBand ?? 0.1,
        decimationTargetReduction: found.decimationTargetReduction ?? 0,
      })
      return json({
        ok: true,
        operationId: "spatial.inspectMesh",
        operationVersion: "1.0.0",
        data: {
          ...out,
          name: `${found.label} Surface`,
          contentSha256: SHA_A,
        },
      })
    }

    // Spatial reconstruct (async job)
    if (method === "POST" && url.pathname === "/v1/operations/spatial.reconstruct") {
      const reqProj = String(body?.projectId ?? defaultProjectId)
      const inp = (body?.input ?? {}) as {
        segmentation: ArtifactRef
        segmentId: string
        smoothingIterations?: number
        smoothingPassBand?: number
        decimationTargetReduction?: number
      }
      const segMeta =
        CRLM_SEGMENTS.find((s) => s.segmentId === inp.segmentId) ?? {
          segmentId: inp.segmentId,
          segmentNumber: 1,
          label: inp.segmentId,
        }
      const smoothingIterations = inp.smoothingIterations ?? 0
      const smoothingPassBand = inp.smoothingPassBand ?? 0.1
      const decimationTargetReduction = inp.decimationTargetReduction ?? 0
      const headerMap = new Headers(init?.headers)
      const idempotencyKey =
        headerMap.get("idempotency-key") ??
        headerMap.get("Idempotency-Key") ??
        String(body?.idempotencyKey ?? "")
      const attemptIndex = (attemptsBySegment.get(inp.segmentId) ?? 0) + 1
      attemptsBySegment.set(inp.segmentId, attemptIndex)

      reconstructCalls.push({
        projectId: reqProj,
        segmentId: inp.segmentId,
        segmentation: { ...inp.segmentation },
        smoothingIterations,
        smoothingPassBand,
        decimationTargetReduction,
        idempotencyKey,
      })

      activeReconstructCount += 1
      maxConcurrentReconstruct = Math.max(
        maxConcurrentReconstruct,
        activeReconstructCount,
      )

      const jobId = `job-rec-${++jobSeq}`
      jobs.set(jobId, { status: "running" })

      const finishJob = async () => {
        try {
          if (options.onReconstruct) {
            const res = await options.onReconstruct({
              projectId: reqProj,
              segmentId: inp.segmentId,
              segmentation: inp.segmentation,
              smoothingIterations,
              smoothingPassBand,
              decimationTargetReduction,
              idempotencyKey,
              attemptIndex,
              signal: init?.signal,
            })
            if (jobs.get(jobId)?.status === "cancelled") {
              return
            }
            if (res.ok) {
              jobs.set(jobId, { status: "succeeded", result: res.output })
            } else {
              jobs.set(jobId, {
                status: "failed",
                error: {
                  code: res.code,
                  message: res.message,
                  retryable: true,
                },
              })
            }
          } else {
            const output = makeReconstructOutput({
              workspaceId,
              projectId: reqProj,
              meshId: `mesh-${inp.segmentId}-r${inp.segmentation.revision}-a${attemptIndex}`,
              segRef: inp.segmentation,
              segmentId: inp.segmentId,
              segmentNumber: segMeta.segmentNumber,
              label: segMeta.label,
              smoothingIterations,
              smoothingPassBand,
              decimationTargetReduction,
            })
            if (jobs.get(jobId)?.status !== "cancelled") {
              jobs.set(jobId, { status: "succeeded", result: output })
            }
          }
        } catch (err) {
          if (jobs.get(jobId)?.status !== "cancelled") {
            jobs.set(jobId, {
              status: "failed",
              error: {
                code: "WORKER_FAILED",
                message: err instanceof Error ? err.message : String(err),
                retryable: true,
              },
            })
          }
        } finally {
          activeReconstructCount -= 1
        }
      }
      void finishJob()

      return json(
        {
          ok: true,
          operationId: "spatial.reconstruct",
          operationVersion: "1.0.0",
          jobId,
          status: "running",
          replayed: false,
        },
        202,
      )
    }

    // Job cancellation (POST /v1/jobs/:jobId/cancel)
    const cancelMatch = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(url.pathname)
    if (method === "POST" && cancelMatch) {
      const jobId = cancelMatch[1]!
      cancelledJobIds.push(jobId)
      const existing = jobs.get(jobId)
      if (existing && existing.status === "running") {
        jobs.set(jobId, { status: "cancelled" })
      }
      await options.onCancelJob?.(jobId)
      return json({
        ok: true,
        data: {
          schemaVersion: 1,
          jobId,
          workspaceId,
          projectId: defaultProjectId,
          actorId: "clinician-1",
          operationId: "spatial.reconstruct",
          operationName: "spatial.reconstruct",
          operationVersion: "1.0.0",
          idempotencyKey: `idem-${jobId}`,
          inputHash: null,
          status: "cancelled",
          progress: null,
          result: null,
          receipt: null,
          error: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          completedAt: NOW_ISO,
        },
      })
    }

    // Job polling
    const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(url.pathname)
    if (method === "GET" && jobMatch) {
      const jobId = jobMatch[1]!
      const j = jobs.get(jobId)
      if (!j) {
        return json(
          { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Job not found", retryable: false } },
          404,
        )
      }
      return json({
        ok: true,
        data: {
          schemaVersion: 1,
          jobId,
          workspaceId,
          projectId: defaultProjectId,
          actorId: "clinician-1",
          operationId: "spatial.reconstruct",
          operationName: "spatial.reconstruct",
          operationVersion: "1.0.0",
          idempotencyKey: `idem-${jobId}`,
          inputHash: null,
          status: j.status,
          progress: null,
          result: j.result ?? null,
          receipt: null,
          error: j.error ?? null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          completedAt: j.status === "succeeded" || j.status === "failed" ? NOW_ISO : null,
        },
      })
    }

    // Segmentation inspect (digests)
    if (method === "POST" && url.pathname === "/v1/operations/segmentation.inspect") {
      return json({
        ok: true,
        operationId: "segmentation.inspect",
        operationVersion: "1.0.0",
        data: {
          schemaVersion: 1,
          workspaceId,
          projectId: defaultProjectId,
          segmentation: { id: defaultSegId, revision: defaultSegRev },
          segmentationLogicalDigestSha256: SHA_A,
          segments: CRLM_SEGMENTS.map((s) => ({
            ...s,
            logicalMaskSha256: SHA_B,
          })),
        },
      })
    }

    // Comments / reviews / view sessions -> empty harmless responses
    if (url.pathname.includes("comment") || url.pathname.includes("review")) {
      return json({
        ok: true,
        data: { schemaVersion: 1, items: [], totalCount: 0 },
      })
    }

    return json(
      { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "Not found", retryable: false } },
      404,
    )
  }

  return {
    fetchImpl,
    reconstructCalls,
    cancelledJobIds,
    getMaxConcurrentReconstruct: () => maxConcurrentReconstruct,
  }
}

describe("B4: 5-Object 2D/3D Presets, Surface3DPanel Opacity Fix & Concurrency=1 Reconstruction Queue", () => {
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    activeTestEpoch += 1
    container = document.createElement("div")
    document.body.appendChild(container)
  })

  afterEach(async () => {
    activeTestEpoch += 1
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    container.remove()
    vi.restoreAllMocks()
  })

  it("fixes Surface3DPanel selected-primary opacity override bug (Liver #1 stays 0.34, NOT 0.75), honors hex colors & hides Liver Remnant #2 in 3D", async () => {
    const setSurfacesSpy = vi.spyOn(Surface3DViewport.prototype, "setSurfaces")
    const segRef: ArtifactRef = { id: "seg-crlm-1", revision: 1 }

    const meshes = CRLM_SEGMENTS.map((seg) =>
      makeFormalMeshRecord({
        meshId: `mesh-${seg.segmentNumber}`,
        segRef,
        segmentId: seg.segmentId,
        segmentNumber: seg.segmentNumber,
        label: seg.label,
      }),
    )
    const geomByKey = Object.fromEntries(
      meshes.map((m) => [m.key, VALID_PARSED_MSBG]),
    )

    const layers: ViewportSegmentLayer[] = [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        visible: true,
        opacity: 0.35,
        colorRgb: [217, 119, 87],
        color: "#C96D53",
        visible3D: true,
        opacity3D: 0.34,
      },
      {
        segmentId: "seg-2-remnant",
        segmentNumber: 2,
        label: "Liver Remnant",
        visible: true,
        opacity: 0.45,
        colorRgb: [255, 203, 90],
        color: "#14B8A6",
        visible3D: false,
        opacity3D: 0.55,
      },
      {
        segmentId: "seg-3-hepatic",
        segmentNumber: 3,
        label: "Hepatic",
        visible: true,
        opacity: 0.45,
        colorRgb: [44, 248, 204],
        color: "#3B82F6",
        visible3D: true,
        opacity3D: 0.85,
      },
      {
        segmentId: "seg-4-portal",
        segmentNumber: 4,
        label: "Portal",
        visible: true,
        opacity: 0.45,
        colorRgb: [124, 179, 255],
        color: "#9333EA",
        visible3D: true,
        opacity3D: 0.85,
      },
      {
        segmentId: "seg-5-tumor",
        segmentNumber: 5,
        label: "Tumor_1",
        visible: true,
        opacity: 0.65,
        colorRgb: [226, 134, 255],
        color: "#EAB308",
        visible3D: true,
        opacity3D: 0.95,
      },
    ]

    // Explicitly select Liver #1 as the primary displayedMesh to directly prove the old 0.75 override bug is gone!
    root = createRoot(container)
    await act(async () => {
      root!.render(
        <Surface3DPanel
          activeSourceRef={segRef}
          displayedMesh={meshes[0]!}
          allLoadedMeshes={meshes}
          meshGeometryByKey={geomByKey}
          segmentLayers={layers}
          crosshairWorldLPS={[-101.84, -84.66, -292.5]}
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

    expect(setSurfacesSpy).toHaveBeenCalled()
    const uploaded = setSurfacesSpy.mock.calls.at(-1)?.[0] ?? []
    expect(uploaded).toHaveLength(5)

    const bySegNum = new Map(uploaded.map((s) => [s.segmentNumber, s]))
    // Primary selected Liver #1 MUST stay semi-transparent at exact 0.34 (NOT clamped to 0.75!)
    expect(bySegNum.get(1)).toMatchObject({
      visible: true,
      opacity: 0.34,
      colorRgb: [201, 109, 83], // #C96D53
    })
    expect(bySegNum.get(5)).toMatchObject({
      visible: true,
      opacity: 0.95,
      colorRgb: [234, 179, 8], // #EAB308
    })
    expect(bySegNum.get(3)).toMatchObject({
      visible: true,
      opacity: 0.85,
      colorRgb: [59, 130, 246], // #3B82F6
    })
    expect(bySegNum.get(4)).toMatchObject({
      visible: true,
      opacity: 0.85,
      colorRgb: [147, 51, 234], // #9333EA
    })
    // Liver Remnant #2 is HIDDEN in 3D while its 2D layer.visible is true
    expect(bySegNum.get(2)).toMatchObject({
      visible: false,
      opacity: 0.55,
      colorRgb: [20, 184, 166], // #14B8A6
    })

    const panel = container.querySelector('[data-testid="surface-3d-panel"]')
    expect(panel?.getAttribute("data-rendered-surfaces")).toBe("5")
    expect(panel?.getAttribute("data-visible-3d-surfaces")).toBe("4")
  })

  it("inherits 2D visible, opacity, and palette colorRgb cleanly for legacy scenes omitting color/visible3D/opacity3D", async () => {
    const setSurfacesSpy = vi.spyOn(Surface3DViewport.prototype, "setSurfaces")
    const segRef: ArtifactRef = { id: "seg-legacy-1", revision: 1 }
    const liverMesh = makeFormalMeshRecord({
      meshId: "mesh-legacy-1",
      segRef,
      segmentId: "seg-1-liver",
      segmentNumber: 1,
      label: "Liver",
    })
    const hiddenMesh = makeFormalMeshRecord({
      meshId: "mesh-legacy-2",
      segRef,
      segmentId: "seg-2-remnant",
      segmentNumber: 2,
      label: "Liver Remnant",
    })

    // Strictly omit color, visible3D, opacity3D (legacy scene)
    const legacyLayers: ViewportSegmentLayer[] = [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        visible: true,
        opacity: 0.35,
        colorRgb: [217, 119, 87],
      },
      {
        segmentId: "seg-2-remnant",
        segmentNumber: 2,
        label: "Liver Remnant",
        visible: false,
        opacity: 0.45,
        colorRgb: [255, 203, 90],
      },
    ]

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <Surface3DPanel
          activeSourceRef={segRef}
          displayedMesh={liverMesh}
          allLoadedMeshes={[liverMesh, hiddenMesh]}
          meshGeometryByKey={{
            [liverMesh.key]: VALID_PARSED_MSBG,
            [hiddenMesh.key]: VALID_PARSED_MSBG,
          }}
          segmentLayers={legacyLayers}
          crosshairWorldLPS={null}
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

    const uploaded = setSurfacesSpy.mock.calls.at(-1)?.[0] ?? []
    const bySeg = new Map(uploaded.map((s) => [s.segmentNumber, s]))
    expect(bySeg.get(1)).toMatchObject({
      visible: true,
      opacity: 0.35,
      colorRgb: [217, 119, 87],
    })
    expect(bySeg.get(2)).toMatchObject({
      visible: false,
      opacity: 0.45,
      colorRgb: [255, 203, 90],
    })
  })

  it("enforces priority ordering (#1 -> #5 -> #3 -> #4 -> #2 for CRLM, numeric fallback for non-CRLM) and strict 7-tuple mesh reuse", async () => {
    // 1. CRLM 5-object priority order
    const orderedCrlm = orderSegmentsForSurfaceReconstruction(CRLM_SEGMENTS)
    expect(orderedCrlm.map((s) => s.segmentNumber)).toEqual([1, 5, 3, 4, 2])

    // 2. Non-CRLM study falls back to numeric segmentNumber order
    const nonCrlm = orderSegmentsForSurfaceReconstruction([
      { segmentId: "seg-spleen", segmentNumber: 3, label: "Spleen" },
      { segmentId: "seg-kidney-l", segmentNumber: 1, label: "Kidney_L" },
      { segmentId: "seg-kidney-r", segmentNumber: 2, label: "Kidney_R" },
    ])
    expect(nonCrlm.map((s) => s.segmentNumber)).toEqual([1, 2, 3])

    // 3. Strict mesh reuse predicate: ALL of (projectId, seg.id, seg.rev, segmentId, algorithm, smoothingIterations, smoothingPassBand, decimationTargetRatio)
    const segRef: ArtifactRef = { id: "seg-crlm-1", revision: 2 }
    const candidate = makeFormalMeshRecord({
      projectId: "proj-A",
      meshId: "mesh-liver-r2",
      segRef,
      segmentId: "seg-1-liver",
      segmentNumber: 1,
      label: "Liver",
      algorithmId: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
      smoothingIterations: 0,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0,
    })

    const exactCriteria = {
      projectId: "proj-A",
      sourceSegmentation: { id: "seg-crlm-1", revision: 2 },
      segmentId: "seg-1-liver",
      algorithm: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
      smoothingIterations: 0,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0,
    }
    expect(matchesReusableMeshRecord(candidate, exactCriteria)).toBe(true)

    // Mismatch projectId
    expect(
      matchesReusableMeshRecord(candidate, { ...exactCriteria, projectId: "proj-B" }),
    ).toBe(false)
    // Mismatch segmentation id
    expect(
      matchesReusableMeshRecord(candidate, {
        ...exactCriteria,
        sourceSegmentation: { id: "seg-other", revision: 2 },
      }),
    ).toBe(false)
    // Mismatch segmentation revision (@1 vs @2)
    expect(
      matchesReusableMeshRecord(candidate, {
        ...exactCriteria,
        sourceSegmentation: { id: "seg-crlm-1", revision: 1 },
      }),
    ).toBe(false)
    // Mismatch segmentId
    expect(
      matchesReusableMeshRecord(candidate, { ...exactCriteria, segmentId: "seg-5-tumor" }),
    ).toBe(false)
    // Mismatch algorithm
    expect(
      matchesReusableMeshRecord(candidate, { ...exactCriteria, algorithm: "vtk.marching-cubes" }),
    ).toBe(false)
    // Mismatch smoothingIterations
    expect(
      matchesReusableMeshRecord(candidate, { ...exactCriteria, smoothingIterations: 10 }),
    ).toBe(false)
    // Mismatch decimationTargetReduction
    expect(
      matchesReusableMeshRecord(candidate, { ...exactCriteria, decimationTargetReduction: 0.5 }),
    ).toBe(false)

    // 4. Queue integration with strict reuse: matching mesh reused (0 reconstruct calls), mismatched rev or params reconstructed!
    const existingBySeg = new Map<string, StudioFormalMeshRecord>([
      // Exact match for #1 Liver -> REUSED!
      [
        "seg-1-liver",
        makeFormalMeshRecord({
          projectId: "proj-A",
          meshId: "mesh-1-exact",
          segRef: { id: "seg-crlm-1", revision: 2 },
          segmentId: "seg-1-liver",
          segmentNumber: 1,
          label: "Liver",
          smoothingIterations: 0,
          decimationTargetReduction: 0,
        }),
      ],
      // Stale revision (@1 != @2) for #5 Tumor_1 -> MUST RECONSTRUCT!
      [
        "seg-5-tumor",
        makeFormalMeshRecord({
          projectId: "proj-A",
          meshId: "mesh-5-stale",
          segRef: { id: "seg-crlm-1", revision: 1 },
          segmentId: "seg-5-tumor",
          segmentNumber: 5,
          label: "Tumor_1",
        }),
      ],
      // Mismatched smoothingIterations (10 != 0) for #3 Hepatic -> MUST RECONSTRUCT!
      [
        "seg-3-hepatic",
        makeFormalMeshRecord({
          projectId: "proj-A",
          meshId: "mesh-3-smooth10",
          segRef: { id: "seg-crlm-1", revision: 2 },
          segmentId: "seg-3-hepatic",
          segmentNumber: 3,
          label: "Hepatic",
          smoothingIterations: 10,
        }),
      ],
    ])

    const dispatched: string[] = []
    const queue = new StudioSurfaceReconstructionQueue<StudioFormalMeshRecord>({
      findMatchingMesh: (criteria) => {
        const cand = existingBySeg.get(criteria.segmentId)
        return cand && matchesReusableMeshRecord(cand, criteria) ? cand : null
      },
      ensureGeometryLoaded: vi.fn(async () => {}),
      reconstruct: async (req) => {
        dispatched.push(req.segmentId)
        return makeFormalMeshRecord({
          projectId: req.projectId,
          meshId: `mesh-fresh-${req.segmentId}`,
          segRef: req.sourceSegmentation,
          segmentId: req.segmentId,
          segmentNumber:
            CRLM_SEGMENTS.find((s) => s.segmentId === req.segmentId)?.segmentNumber ?? 1,
          label: req.segmentLabel,
        })
      },
    })

    queue.startBatch({
      projectId: "proj-A",
      sourceSegmentation: { id: "seg-crlm-1", revision: 2 },
      segments: CRLM_SEGMENTS,
      readOnly: false,
    })

    await waitForCondition(() =>
      queue.getState().items.every((item) => item.status === "ready"),
    )

    // #1 Liver was reused; #5, #3, #4, #2 were reconstructed strictly in priority order!
    expect(dispatched).toEqual([
      "seg-5-tumor",
      "seg-3-hepatic",
      "seg-4-portal",
      "seg-2-remnant",
    ])
    expect(queue.getState().itemsBySegmentId["seg-1-liver"]?.reused).toBe(true)
    expect(queue.getState().itemsBySegmentId["seg-5-tumor"]?.reused).toBe(false)
    expect(queue.getState().itemsBySegmentId["seg-3-hepatic"]?.reused).toBe(false)
    // Also verify retrySegment on an already-ready item is a strict no-op!
    queue.retrySegment("seg-1-liver")
    await flushMicrotasks(4)
    expect(dispatched).toEqual([
      "seg-5-tumor",
      "seg-3-hepatic",
      "seg-4-portal",
      "seg-2-remnant",
    ])
    queue.dispose()
  })

  it("runs StudyWorkspaceView ordered concurrency=1 queue (#1 -> #5 -> #3 -> #4 -> #2), isolates #3 failure with sanitized retry, preserves user camera & manual 2D/3D toggles when late meshes arrive, and toggles #2 3D independently of 2D", async () => {
    const setSurfacesSpy = vi.spyOn(Surface3DViewport.prototype, "setSurfaces")

    const gates = new Map<string, Deferred<void>>()
    for (const seg of CRLM_SEGMENTS) {
      gates.set(seg.segmentId, createDeferred<void>())
    }
    const startedOrder: string[] = []
    let failHepaticOnce = true
    const resumeSnapshots: StudioResumeSnapshot[] = []

    const mock = createB4MockFetch({
      workspaceId: "ws-b4",
      projectId: "proj-crlm-1",
      onReconstruct: async (req) => {
        startedOrder.push(req.segmentId)
        if (req.attemptIndex === 1) {
          await gates.get(req.segmentId)?.promise
        }
        if (req.segmentId === "seg-3-hepatic" && failHepaticOnce) {
          failHepaticOnce = false
          return {
            ok: false,
            code: "WORKER_FAILED",
            // Intentionally include local Windows path to verify sanitization!
            message:
              "VTK FlyingEdges failed reading C:\\Users\\clinician\\secret\\hepatic.vtp",
          }
        }
        const meta = CRLM_SEGMENTS.find((s) => s.segmentId === req.segmentId)!
        return {
          ok: true,
          output: makeReconstructOutput({
            workspaceId: "ws-b4",
            projectId: req.projectId,
            meshId: `mesh-${meta.segmentNumber}-a${req.attemptIndex}`,
            segRef: req.segmentation,
            segmentId: req.segmentId,
            segmentNumber: meta.segmentNumber,
            label: meta.label,
          }),
        }
      },
    })

    const client = createClient({
      baseUrl: "http://127.0.0.1:43255",
      workspaceId: "ws-b4",
      fetch: mock.fetchImpl,
    })

    const study = makeStudy()
    const onSliceChange = vi.fn()

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-b4"
          study={study}
          sliceIndex={10}
          activeDraftId={null}
          initialEntrySceneRef={{ id: "scene-entry-1", revision: 1 }}
          onSliceChange={onSliceChange}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unused")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
          onResumeSnapshotChange={(snap) => resumeSnapshots.push(snap)}
        />,
      )
    })

    // Wait for initialEntrySceneRef to apply and #1 Liver to start reconstructing first
    await waitForCondition(() => startedOrder.length === 1)
    expect(startedOrder).toEqual(["seg-1-liver"])
    expect(mock.getMaxConcurrentReconstruct()).toBe(1)

    // Verify initial presets applied once: #5 Tumor_1 selected, #2 Liver Remnant 2D ON / 3D OFF
    const workspaceEl = container.querySelector('[data-testid="study-workspace-view"]')
    expect(workspaceEl?.getAttribute("data-active-segment")).toBe("seg-5-tumor")
    const remnantRow = () =>
      container.querySelector('[data-testid="segment-row-seg-2-remnant"]')
    expect(remnantRow()?.getAttribute("data-visible")).toBe("true")
    expect(remnantRow()?.getAttribute("data-visible-3d")).toBe("false")
    expect(remnantRow()?.getAttribute("data-opacity-3d")).toBe("0.55")
    expect(
      container
        .querySelector('[data-testid="segment-row-seg-1-liver"]')
        ?.getAttribute("data-opacity-3d"),
    ).toBe("0.34")

    // Release #1 Liver -> strictly starts #5 Tumor_1 next (never > 1 concurrent!)
    gates.get("seg-1-liver")!.resolve()
    await waitForCondition(() => startedOrder.length === 2)
    expect(startedOrder).toEqual(["seg-1-liver", "seg-5-tumor"])
    expect(mock.getMaxConcurrentReconstruct()).toBe(1)

    // Release #5 Tumor_1 -> starts #3 Hepatic
    gates.get("seg-5-tumor")!.resolve()
    await waitForCondition(() => startedOrder.length === 3)
    expect(startedOrder).toEqual(["seg-1-liver", "seg-5-tumor", "seg-3-hepatic"])
    expect(mock.getMaxConcurrentReconstruct()).toBe(1)

    // While queue is running:
    // (a) User rotates 3D camera to Lateral preset (az=1.57, el=0.12, zoom=1.15)
    const lateralBtn = container.querySelector(
      '[data-testid="camera3d-preset-lateral"]',
    ) as HTMLButtonElement
    expect(lateralBtn).not.toBeNull()
    await act(async () => {
      lateralBtn.click()
    })

    // (b) User independently toggles #2 Liver Remnant 3D ON (must NOT touch its 2D visible=true!)
    const remnant3dToggle = container.querySelector(
      '[data-testid="segment-3d-toggle-seg-2-remnant"]',
    ) as HTMLButtonElement
    expect(remnant3dToggle).not.toBeNull()
    await act(async () => {
      remnant3dToggle.click()
    })
    expect(remnantRow()?.getAttribute("data-visible")).toBe("true")
    expect(remnantRow()?.getAttribute("data-visible-3d")).toBe("true")

    // (c) User independently toggles #5 Tumor_1 2D OFF (must NOT touch its 3D visible3D=true!)
    const tumor2dToggle = container.querySelector(
      '[data-testid="segment-vis-seg-5-tumor"]',
    ) as HTMLButtonElement
    await act(async () => {
      tumor2dToggle.click()
    })
    const tumorRow = () =>
      container.querySelector('[data-testid="segment-row-seg-5-tumor"]')
    expect(tumorRow()?.getAttribute("data-visible")).toBe("false")
    expect(tumorRow()?.getAttribute("data-visible-3d")).toBe("true")

    // Release #3 Hepatic -> FAILS (with sanitized error), queue MUST continue to #4 Portal -> #2 Liver Remnant!
    gates.get("seg-3-hepatic")!.resolve()
    await waitForCondition(() => startedOrder.length === 4)
    expect(startedOrder).toEqual([
      "seg-1-liver",
      "seg-5-tumor",
      "seg-3-hepatic",
      "seg-4-portal",
    ])
    expect(mock.getMaxConcurrentReconstruct()).toBe(1)

    // Verify sanitized inline error & retry button on #3 Hepatic (ZERO local path leak!)
    const errEl = container.querySelector(
      '[data-testid="surface-queue-error-seg-3-hepatic"]',
    )
    expect(errEl).not.toBeNull()
    expect(containsLocalFilesystemPath(errEl?.textContent ?? "")).toBe(false)
    const retryBtn = container.querySelector(
      '[data-testid="surface-queue-retry-seg-3-hepatic"]',
    ) as HTMLButtonElement
    expect(retryBtn).not.toBeNull()

    // Release #4 Portal -> starts #2 Liver Remnant
    gates.get("seg-4-portal")!.resolve()
    await waitForCondition(() => startedOrder.length === 5)
    expect(startedOrder).toEqual([
      "seg-1-liver",
      "seg-5-tumor",
      "seg-3-hepatic",
      "seg-4-portal",
      "seg-2-remnant",
    ])

    // Release #2 Liver Remnant -> finishes ready!
    gates.get("seg-2-remnant")!.resolve()
    await waitForCondition(
      () =>
        container
          .querySelector('[data-testid="surface-queue-item-seg-2-remnant"]')
          ?.getAttribute("data-queue-status") === "ready",
    )
    expect(mock.getMaxConcurrentReconstruct()).toBe(1)

    // Camera & Toggle Invariance: late-arriving #4 and #2 MUST NOT have overwritten user's camera or manual toggles!
    const panelEl = container.querySelector('[data-testid="surface-3d-panel"]')
    expect(panelEl?.getAttribute("data-camera-azimuth")).toBe("1.570")
    expect(panelEl?.getAttribute("data-camera-elevation")).toBe("0.120")
    expect(panelEl?.getAttribute("data-camera-zoom")).toBe("1.150")
    expect(remnantRow()?.getAttribute("data-visible")).toBe("true")
    expect(remnantRow()?.getAttribute("data-visible-3d")).toBe("true")
    expect(tumorRow()?.getAttribute("data-visible")).toBe("false")
    expect(tumorRow()?.getAttribute("data-visible-3d")).toBe("true")

    // Verify 2D MPR reading remains operational while/after a surface failed (keyboard slice step ArrowUp)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }))
    })
    expect(onSliceChange).toHaveBeenCalled()

    // Click inline retry on #3 Hepatic -> recovers #3 cleanly to ready!
    await act(async () => {
      retryBtn.click()
    })
    await waitForCondition(
      () =>
        container
          .querySelector('[data-testid="surface-queue-item-seg-3-hepatic"]')
          ?.getAttribute("data-queue-status") === "ready",
    )
    expect(mock.getMaxConcurrentReconstruct()).toBe(1)

    // Verify Surface3DViewport received all 5 surfaces with user's toggled #2 visible=true, #1 opacity=0.34, #5 visible3D=true!
    const lastSurfaces = setSurfacesSpy.mock.calls.at(-1)?.[0] ?? []
    expect(lastSurfaces).toHaveLength(5)
    const byNum = new Map(lastSurfaces.map((s) => [s.segmentNumber, s]))
    expect(byNum.get(1)?.opacity).toBe(0.34)
    expect(byNum.get(2)?.visible).toBe(true)
    expect(byNum.get(2)?.opacity).toBe(0.55)
    expect(byNum.get(5)?.visible).toBe(true)
    expect(byNum.get(5)?.opacity).toBe(0.95)

    // Verify B3 resume snapshot preserves color, visible3D, opacity3D!
    const latestSnap = resumeSnapshots.at(-1)
    expect(latestSnap).toBeDefined()
    const snapRemnant = latestSnap?.viewportState.segmentAppearance.find(
      (s) => s.segmentId === "seg-2-remnant",
    )
    expect(snapRemnant).toMatchObject({
      segmentId: "seg-2-remnant",
      visible: true,
      visible3D: true,
      opacity3D: 0.55,
      color: "#14B8A6",
    })
  }, 15_000)

  it("skips automatic spatial.reconstruct writes in readOnly mode (0 calls) while still loading existing project meshes", async () => {
    const setSurfacesSpy = vi.spyOn(Surface3DViewport.prototype, "setSurfaces")
    const segRef: ArtifactRef = { id: "seg-crlm-1", revision: 1 }

    const mock = createB4MockFetch({
      workspaceId: "ws-b4-ro",
      projectId: "proj-crlm-ro",
      existingMeshes: [
        {
          projectId: "proj-crlm-ro",
          meshId: "mesh-existing-liver",
          segRef,
          segmentId: "seg-1-liver",
          segmentNumber: 1,
          label: "Liver",
        },
      ],
    })

    const client = createClient({
      baseUrl: "http://127.0.0.1:43255",
      workspaceId: "ws-b4-ro",
      fetch: mock.fetchImpl,
    })

    const study = makeStudy({ projectId: "proj-crlm-ro" })

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-b4-ro"
          study={study}
          sliceIndex={10}
          activeDraftId={null}
          readOnly={true}
          initialEntrySceneRef={{ id: "scene-entry-1", revision: 1 }}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unused")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })

    await waitForCondition(
      () =>
        Number(
          container
            .querySelector('[data-testid="surface-3d-panel"]')
            ?.getAttribute("data-rendered-surfaces") ?? "0",
        ) === 1,
    )
    await flushMicrotasks(10)

    // ZERO spatial.reconstruct calls in readOnly mode!
    expect(mock.reconstructCalls).toHaveLength(0)
    // Existing Liver #1 mesh WAS loaded & displayed at exact 0.34 opacity!
    const lastSurfaces = setSurfacesSpy.mock.calls.at(-1)?.[0] ?? []
    expect(lastSurfaces).toHaveLength(1)
    expect(lastSurfaces[0]).toMatchObject({
      segmentNumber: 1,
      visible: true,
      opacity: 0.34,
      colorRgb: [201, 109, 83],
    })
  })

  it("cancels remaining queued reconstructions and discards late responses on study/project switch, revision change, or unmount", async () => {
    const firstGate = createDeferred<void>()
    let startedCount = 0

    const mock = createB4MockFetch({
      workspaceId: "ws-b4-cancel",
      projectId: "proj-A",
      onReconstruct: async (req) => {
        startedCount += 1
        if (req.projectId === "proj-A" && req.segmentId === "seg-1-liver") {
          await firstGate.promise
        }
        const meta = CRLM_SEGMENTS.find((s) => s.segmentId === req.segmentId)!
        return {
          ok: true,
          output: makeReconstructOutput({
            workspaceId: "ws-b4-cancel",
            projectId: req.projectId,
            meshId: `mesh-${req.projectId}-${meta.segmentNumber}`,
            segRef: req.segmentation,
            segmentId: req.segmentId,
            segmentNumber: meta.segmentNumber,
            label: meta.label,
          }),
        }
      },
    })

    const client = createClient({
      baseUrl: "http://127.0.0.1:43255",
      workspaceId: "ws-b4-cancel",
      fetch: mock.fetchImpl,
    })

    const studyA = makeStudy({ projectId: "proj-A", volumeId: "vol-A" })

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-b4-cancel"
          study={studyA}
          sliceIndex={10}
          activeDraftId={null}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unused")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })

    await waitForCondition(() => startedCount === 1)
    expect(mock.reconstructCalls.map((c) => `${c.projectId}:${c.segmentId}`)).toEqual([
      "proj-A:seg-1-liver",
    ])

    // Unmount mid-flight before #1 finishes -> must cancel remaining 4 objects & discard late #1 completion!
    await act(async () => {
      root!.unmount()
    })
    root = null

    firstGate.resolve()
    await flushMicrotasks(12)

    // Still ONLY 1 reconstruct call — #5, #3, #4, #2 were NEVER dispatched after unmount!
    expect(mock.reconstructCalls).toHaveLength(1)

    // Also verify study/project switch enforces cross-generation global concurrency=1 (gen 2 waits for gen 1 settle!)
    const switchGate = createDeferred<StudioFormalMeshRecord>()
    const switchCalls: string[] = []
    let crossGenActive = 0
    let crossGenMaxActive = 0
    const queue = new StudioSurfaceReconstructionQueue<StudioFormalMeshRecord>({
      findMatchingMesh: () => null,
      ensureGeometryLoaded: async () => {},
      reconstruct: async (req) => {
        switchCalls.push(`${req.projectId}:${req.sourceSegmentation.revision}:${req.segmentId}`)
        crossGenActive += 1
        crossGenMaxActive = Math.max(crossGenMaxActive, crossGenActive)
        try {
          if (req.projectId === "proj-1" && req.segmentId === "seg-1-liver") {
            return await switchGate.promise
          }
          return makeFormalMeshRecord({
            projectId: req.projectId,
            meshId: `mesh-${req.projectId}-${req.segmentId}`,
            segRef: req.sourceSegmentation,
            segmentId: req.segmentId,
            segmentNumber: 1,
            label: req.segmentLabel,
          })
        } finally {
          crossGenActive -= 1
        }
      },
    })

    queue.startBatch({
      projectId: "proj-1",
      sourceSegmentation: { id: "seg-1", revision: 1 },
      segments: CRLM_SEGMENTS,
      readOnly: false,
    })
    await waitForCondition(() => switchCalls.length === 1)
    expect(switchCalls).toEqual(["proj-1:1:seg-1-liver"])

    // Switch to proj-2 mid-flight while proj-1 is still in-flight -> proj-2 MUST wait for proj-1 to settle (global concurrency=1)!
    queue.startBatch({
      projectId: "proj-2",
      sourceSegmentation: { id: "seg-2", revision: 2 },
      segments: [{ segmentId: "seg-a", segmentNumber: 1, label: "Organ" }],
      readOnly: false,
    })
    await flushMicrotasks(8)
    expect(switchCalls).toEqual(["proj-1:1:seg-1-liver"])
    expect(crossGenMaxActive).toBe(1)

    // Once proj-1 settles, its late result is discarded AND proj-2 starts & completes with global concurrency=1!
    switchGate.resolve(
      makeFormalMeshRecord({
        projectId: "proj-1",
        meshId: "mesh-proj1-late",
        segRef: { id: "seg-1", revision: 1 },
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
      }),
    )

    await waitForCondition(
      () => queue.getState().itemsBySegmentId["seg-a"]?.status === "ready",
    )
    await flushMicrotasks(6)

    expect(switchCalls).toEqual(["proj-1:1:seg-1-liver", "proj-2:2:seg-a"])
    expect(crossGenMaxActive).toBe(1)
    expect(queue.getState().items).toHaveLength(1)
    expect(queue.getState().items[0]?.segmentId).toBe("seg-a")
    queue.dispose()

    // Direct error-path sanitization check on StudioSurfaceReconstructionQueue (Windows + POSIX local paths)
    const sanitizeQueue = new StudioSurfaceReconstructionQueue<StudioFormalMeshRecord>({
      findMatchingMesh: () => null,
      ensureGeometryLoaded: async () => {},
      reconstruct: async (req) => {
        if (req.segmentId === "seg-win") {
          throw new Error("VTK crashed at C:\\Users\\doctor\\dicom\\secret.vtp")
        }
        throw new Error("Worker failed reading /Users/doctor/private/mask.nii")
      },
    })
    sanitizeQueue.startBatch({
      projectId: "proj-san",
      sourceSegmentation: { id: "seg-san", revision: 1 },
      segments: [
        { segmentId: "seg-win", segmentNumber: 1, label: "Liver" },
        { segmentId: "seg-posix", segmentNumber: 2, label: "Tumor" },
      ],
      readOnly: false,
    })
    await waitForCondition(() =>
      sanitizeQueue.getState().items.every((item) => item.status === "failed"),
    )
    const winErr = sanitizeQueue.getState().itemsBySegmentId["seg-win"]?.errorMessage ?? ""
    const posixErr = sanitizeQueue.getState().itemsBySegmentId["seg-posix"]?.errorMessage ?? ""
    expect(winErr.length).toBeGreaterThan(0)
    expect(posixErr.length).toBeGreaterThan(0)
    expect(containsLocalFilesystemPath(winErr)).toBe(false)
    expect(containsLocalFilesystemPath(posixErr)).toBe(false)
    sanitizeQueue.dispose()
  })

  it("parses custom #RRGGBB layer.color in 2D MedicalMprViewport and pins Surface3DPanel strictly to activeSourceRef (@2 vs @3)", async () => {
    // 1. Verify MedicalMprViewport parses layer.color (#C96D53 -> [201, 109, 83]) even when layer.colorRgb is [0, 0, 0]
    const capturedRgba: Uint8ClampedArray[] = []
    const origGetContext = HTMLCanvasElement.prototype.getContext
    const fakeCtx = {
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      putImageData: (imgData: { data: Uint8ClampedArray }) => {
        capturedRgba.push(new Uint8ClampedArray(imgData.data))
      },
      clearRect: () => {},
      fillRect: () => {},
      drawImage: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      arc: () => {},
      fill: () => {},
      closePath: () => {},
      setLineDash: () => {},
      fillText: () => {},
      strokeRect: () => {},
      imageSmoothingEnabled: true,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      font: "",
      textAlign: "left",
      textBaseline: "top",
    } as unknown as CanvasRenderingContext2D
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      function (this: HTMLCanvasElement, kind: string) {
        if (kind === "2d") return fakeCtx
        return origGetContext.call(this, kind as "2d")
      } as typeof HTMLCanvasElement.prototype.getContext,
    )

    const grid = makeGrid([4, 4, 2])
    const mock = createB4MockFetch({ workspaceId: "ws-2d-hex", projectId: "proj-2d" })
    const client = createClient({
      baseUrl: "http://127.0.0.1:43255",
      workspaceId: "ws-2d-hex",
      fetch: mock.fetchImpl,
    })
    const store = new StudioVolumeStore({
      client,
      workspaceId: "ws-2d-hex",
      projectId: "proj-2d",
      volumeRef: { id: "vol-2d", revision: 1 },
      grid,
    })
    const segRef2d: ArtifactRef = { id: "seg-2d", revision: 1 }
    // Seed CT slice = 0 HU (greyscale ~128 under W400/L0) and full 4x4 binary mask = 1
    vi.spyOn(store, "extractPlaneHu").mockReturnValue(new Int16Array(16).fill(0))
    vi.spyOn(store, "extractPlaneMask").mockReturnValue(new Uint8Array(16).fill(1))

    const layers2d: ViewportSegmentLayer[] = [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        visible: true,
        opacity: 1.0,
        colorRgb: [0, 0, 0], // deliberately zeroed so ONLY parsed #C96D53 produces brown-red!
        color: "#C96D53",
      },
    ]

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <MedicalMprViewport
          store={store}
          plane="axial"
          isPrimary
          activeTool="crosshair"
          crosshairVoxel={[2, 2, 0]}
          zoom={1}
          pan={[0, 0]}
          windowWidth={400}
          windowLevel={0}
          brushRadiusMm={6}
          segmentationRef={segRef2d}
          selectedSegmentId="seg-1-liver"
          segmentLayers={layers2d}
          showOverlay={true}
          overlayRenderMode="fill"
          canEdit={false}
          unconfirmedPreviews={[]}
          pendingContour={null}
          activeContourPoints={[]}
          storeRevision={1}
          viewportRevision={1}
          onCrosshairChange={() => {}}
          onSliceStep={() => {}}
          onZoomChange={() => {}}
          onPanChange={() => {}}
          onWindowLevelChange={() => {}}
        />,
      )
    })

    expect(capturedRgba.length).toBeGreaterThan(0)
    const blended = capturedRgba.at(-1)!
    // With opacity=1.0 (clamped to fillAlpha=0.95) and base grey ~128, #C96D53 ([201,109,83]) produces R > 190, G ~ 110, B < 90
    expect(blended[0]).toBeGreaterThan(190)
    expect(blended[1]).toBeGreaterThan(100)
    expect(blended[1]).toBeLessThan(125)
    expect(blended[2]).toBeLessThan(95)
    store.dispose()

    // 2. Verify Surface3DPanel pins strictly to activeSourceRef (@2) and NEVER leaks @3 surfaces!
    const setSurfacesSpy = vi.spyOn(Surface3DViewport.prototype, "setSurfaces")
    const segV2: ArtifactRef = { id: "seg-crlm-1", revision: 2 }
    const segV3: ArtifactRef = { id: "seg-crlm-1", revision: 3 }
    const meshLiverV2 = makeFormalMeshRecord({
      meshId: "mesh-liver-v2",
      segRef: segV2,
      segmentId: "seg-1-liver",
      segmentNumber: 1,
      label: "Liver",
    })
    const meshLiverV3 = makeFormalMeshRecord({
      meshId: "mesh-liver-v3",
      segRef: segV3,
      segmentId: "seg-1-liver",
      segmentNumber: 1,
      label: "Liver",
    })
    const meshTumorOnlyV3 = makeFormalMeshRecord({
      meshId: "mesh-tumor-v3",
      segRef: segV3,
      segmentId: "seg-5-tumor",
      segmentNumber: 5,
      label: "Tumor_1",
    })

    await act(async () => {
      root!.render(
        <Surface3DPanel
          activeSourceRef={segV2}
          displayedMesh={meshLiverV2}
          allLoadedMeshes={[meshLiverV2, meshLiverV3, meshTumorOnlyV3]}
          meshGeometryByKey={{
            [meshLiverV2.key]: VALID_PARSED_MSBG,
            [meshLiverV3.key]: VALID_PARSED_MSBG,
            [meshTumorOnlyV3.key]: VALID_PARSED_MSBG,
          }}
          segmentLayers={[
            {
              segmentId: "seg-1-liver",
              segmentNumber: 1,
              label: "Liver",
              visible: true,
              opacity: 0.35,
              colorRgb: [201, 109, 83],
              color: "#C96D53",
              visible3D: true,
              opacity3D: 0.34,
            },
            {
              segmentId: "seg-5-tumor",
              segmentNumber: 5,
              label: "Tumor_1",
              visible: true,
              opacity: 0.65,
              colorRgb: [234, 179, 8],
              color: "#EAB308",
              visible3D: true,
              opacity3D: 0.95,
            },
          ]}
          crosshairWorldLPS={null}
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

    const pinnedSurfaces = setSurfacesSpy.mock.calls.at(-1)?.[0] ?? []
    expect(pinnedSurfaces).toHaveLength(1)
    expect(pinnedSurfaces[0]?.label).toContain("mesh-liver-v2@1")
    expect(pinnedSurfaces[0]?.label).not.toContain("v3")
  })

  it("plumbs scene reconstructionOrder for non-CRLM studies, survives React 19 <StrictMode>, uses collision-free idempotencyKeys, cancels Core jobs on revision switch, and fails closed on 503 mesh-list errors", async () => {
    // 1. Collision-free full-parameter idempotencyKey assertions
    const baseKeyParams = {
      projectId: "proj-1",
      segmentationRef: { id: "seg-1", revision: 1 },
      segmentId: "segment_long_shared_prefix_0001_alpha",
      algorithm: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
      smoothingIterations: 0,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0.001,
      attempt: 1,
      retryNonce: "n1",
    }
    const kBase = computeSurfaceQueueIdempotencyKey(baseKeyParams)
    const kLongDiff = computeSurfaceQueueIdempotencyKey({
      ...baseKeyParams,
      segmentId: "segment_long_shared_prefix_0001_beta",
    })
    const kPassBandDiff = computeSurfaceQueueIdempotencyKey({
      ...baseKeyParams,
      smoothingPassBand: 0.25,
    })
    const kSubPctDecDiff = computeSurfaceQueueIdempotencyKey({
      ...baseKeyParams,
      decimationTargetReduction: 0.002,
    })
    const kRetryDiff = computeSurfaceQueueIdempotencyKey({
      ...baseKeyParams,
      attempt: 2,
      retryNonce: "n1-r2",
    })
    expect(new Set([kBase, kLongDiff, kPassBandDiff, kSubPctDecDiff, kRetryDiff]).size).toBe(5)
    expect(kBase.length).toBeLessThanOrEqual(64)

    // 2. Non-CRLM study with custom scene reconstructionOrder [3, 1, 2], long >24-char segmentIds,
    //    wrapped in React 19 <StrictMode>, with 1 reused mesh and 1 transient 503 mesh-list failure first!
    const customSegments = [
      {
        segmentId: "organ_shared_prefix_00000001_kidney",
        segmentNumber: 1,
        label: "Kidney",
        voxelCount: 5000,
        volumeMl: 5.0,
      },
      {
        segmentId: "organ_shared_prefix_00000001_spleen",
        segmentNumber: 2,
        label: "Spleen",
        voxelCount: 4000,
        volumeMl: 4.0,
      },
      {
        segmentId: "organ_shared_prefix_00000001_aorta",
        segmentNumber: 3,
        label: "Aorta",
        voxelCount: 3000,
        volumeMl: 3.0,
      },
    ]

    const resumeSnaps: StudioResumeSnapshot[] = []
    const rev1Gate = createDeferred<void>()
    let cancelSignalled = false
    let failMeshList = true
    const mock = createB4MockFetch({
      workspaceId: "ws-b4-strict",
      projectId: "proj-strict",
      segId: "seg-custom",
      segRevision: 1,
      shouldFailMeshList: () => failMeshList, // Stays 503 across StrictMode double-mount until user clicks retry!
      entrySceneReconstructionOrder: [3, 1, 2],
      entrySceneSelectedSegmentId: "organ_shared_prefix_00000001_aorta",
      entrySceneAppearance: customSegments.map((s) => ({
        segmentId: s.segmentId,
        visible: true,
        opacity: 0.5,
      })),
      existingMeshes: [
        // #1 Kidney already exists for @1 -> strict reuse MUST skip spatial.reconstruct for Kidney!
        {
          projectId: "proj-strict",
          meshId: "mesh-kidney-existing",
          segRef: { id: "seg-custom", revision: 1 },
          segmentId: "organ_shared_prefix_00000001_kidney",
          segmentNumber: 1,
          label: "Kidney",
        },
      ],
      onReconstruct: async (req) => {
        if (req.segmentation.revision === 1 && req.segmentId === "organ_shared_prefix_00000001_spleen") {
          await rev1Gate.promise
        }
        const meta = customSegments.find((s) => s.segmentId === req.segmentId)!
        return {
          ok: true,
          output: makeReconstructOutput({
            workspaceId: "ws-b4-strict",
            projectId: req.projectId,
            meshId: `mesh-${meta.segmentNumber}-r${req.segmentation.revision}`,
            segRef: req.segmentation,
            segmentId: req.segmentId,
            segmentNumber: meta.segmentNumber,
            label: meta.label,
          }),
        }
      },
      onCancelJob: () => {
        cancelSignalled = true
        rev1Gate.resolve()
      },
    })

    const client = createClient({
      baseUrl: "http://127.0.0.1:43255",
      workspaceId: "ws-b4-strict",
      fetch: mock.fetchImpl,
    })

    const studyRev1 = makeStudy({
      projectId: "proj-strict",
      volumeId: "vol-strict",
      segId: "seg-custom",
      segRevision: 1,
      segments: customSegments,
    })

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <React.StrictMode>
          <StudyWorkspaceView
            client={client}
            workspaceId="ws-b4-strict"
            study={studyRev1}
            sliceIndex={10}
            activeDraftId={null}
            initialEntrySceneRef={{ id: "scene-custom-order", revision: 1 }}
            onSliceChange={() => {}}
            onSelectDraft={() => {}}
            onCreateDraft={async () => {
              throw new Error("unused")
            }}
            onOpenImportSeg={() => {}}
            onReturnToProject={() => {}}
            onRefreshStudy={async () => {}}
            onResumeSnapshotChange={(s) => resumeSnaps.push(s)}
          />
        </React.StrictMode>,
      )
    })

    // Fail-closed: 503 on GET /v1/artifacts?kind=mesh MUST show retry banner and trigger ZERO spatial.reconstruct writes!
    await waitForCondition(
      () =>
        container.querySelector('[data-testid="surface-hydration-error-banner"]') !==
        null,
    )
    await flushMicrotasks(8)
    expect(mock.reconstructCalls).toHaveLength(0)

    // Click retry mesh hydration -> succeeds -> StrictMode queue starts in exact scene reconstructionOrder [3, 1(reused), 2]!
    failMeshList = false
    const retryHydrateBtn = container.querySelector(
      '[data-testid="surface-hydration-retry-btn"]',
    ) as HTMLButtonElement
    expect(retryHydrateBtn).not.toBeNull()
    await act(async () => {
      retryHydrateBtn.click()
    })

    // Wait until #3 Aorta finishes AND #2 Spleen starts (while #1 Kidney is strictly reused!)
    await waitForCondition(() => mock.reconstructCalls.length === 2)
    expect(mock.reconstructCalls.map((c) => c.segmentId)).toEqual([
      "organ_shared_prefix_00000001_aorta",
      "organ_shared_prefix_00000001_spleen",
    ])
    // Distinct collision-free idempotencyKeys despite sharing >24-char prefix!
    expect(mock.reconstructCalls[0]?.idempotencyKey).not.toBe(
      mock.reconstructCalls[1]?.idempotencyKey,
    )
    expect(
      container
        .querySelector('[data-testid="surface-queue-item-organ_shared_prefix_00000001_kidney"]')
        ?.getAttribute("data-queue-reused"),
    ).toBe("true")
    expect(resumeSnaps.at(-1)?.viewportState.reconstructionOrder).toEqual([3, 1, 2])

    // Advance segmentation revision @1 -> @2 mid-flight while #2 Spleen (@1) is still running:
    // MUST dispatch POST /v1/jobs/:jobId/cancel for the aborted @1 job AND keep global max concurrency === 1!
    const studyRev2 = makeStudy({
      projectId: "proj-strict",
      volumeId: "vol-strict",
      segId: "seg-custom",
      segRevision: 2,
      segments: customSegments,
    })

    await act(async () => {
      root!.render(
        <React.StrictMode>
          <StudyWorkspaceView
            client={client}
            workspaceId="ws-b4-strict"
            study={studyRev2}
            sliceIndex={10}
            activeDraftId={null}
            initialEntrySceneRef={{ id: "scene-custom-order", revision: 1 }}
            onSliceChange={() => {}}
            onSelectDraft={() => {}}
            onCreateDraft={async () => {
              throw new Error("unused")
            }}
            onOpenImportSeg={() => {}}
            onReturnToProject={() => {}}
            onRefreshStudy={async () => {}}
            onResumeSnapshotChange={(s) => resumeSnaps.push(s)}
          />
        </React.StrictMode>,
      )
    })

    await waitForCondition(() => cancelSignalled)
    expect(mock.cancelledJobIds.length).toBeGreaterThanOrEqual(1)

    // Wait for @2 reconstructions (#3 -> #1 -> #2 since @1 Kidney mesh does NOT match @2!) to finish
    await waitForCondition(
      () =>
        mock.reconstructCalls.filter((c) => c.segmentation.revision === 2)
          .length === 3,
    )
    expect(
      mock.reconstructCalls
        .filter((c) => c.segmentation.revision === 2)
        .map((c) => c.segmentId),
    ).toEqual([
      "organ_shared_prefix_00000001_aorta",
      "organ_shared_prefix_00000001_kidney",
      "organ_shared_prefix_00000001_spleen",
    ])
    expect(mock.getMaxConcurrentReconstruct()).toBe(1)
  }, 15_000)
})
