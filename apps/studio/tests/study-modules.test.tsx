// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ALGORITHM_GATEWAY_VERSION,
  SCHEMA_VERSION,
  SEGMENTATION_BOOLEAN_ALGORITHM_ID,
  SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
  SPATIAL_VOLUME_ALGORITHM_ID,
  SPATIAL_VOLUME_ALGORITHM_VERSION,
  SPATIAL_VOLUME_DEFINITION,
  SPATIAL_VOLUME_TOLERANCE_MM3,
  SPLIT_CLINICAL_DISCLAIMER,
  SPLIT_GEOMETRIC_RATIO_SCOPE,
  PLANE_SPLIT_NORMAL_REVERSAL_RULE,
  PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
  type ArtifactRef,
  type RegularGrid,
  type WorkspaceResumeRecord,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import {
  LIVER_REMNANT_AB_MODULE_ID,
  STUDY_MODULE_MEASUREMENT_KIND,
  type LiverRemnantAbRunRecord,
  runLiverRemnantAb,
} from "@medical-spatial/study-modules"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView.js"
import LiverRemnantModulePanel from "../src/components/modules/LiverRemnantModulePanel.js"
import type { StudioResumeSnapshot } from "../src/lib/studio-resume-sync.js"
import type { StudioStudyItem } from "../src/lib/studio-types.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const NOW = "2026-12-24T06:00:00.000Z"
const WORKSPACE_ID = "ws-d1-studio"
const PROJECT_ID = "proj-d1-studio"
const FRAME_ID = "frame-d1-liver"
const VOL_REF: ArtifactRef = { id: "vol-d1-ct", revision: 1 }
const SEG_ID = "seg-d1-liver"

function makeSha(seed: string): string {
  let acc = ""
  for (let i = 0; i < 64; i += 1) {
    const code = (seed.charCodeAt(i % seed.length) + i * 7) % 16
    acc += code.toString(16)
  }
  return acc
}

// 16 x 12 x 8 grid, spacing (1, 1, 2) mm -> voxelVolumeMm3 = 2.0 mm^3
function makeGrid(): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId: FRAME_ID,
      dicomFrameOfReferenceUID: "1.2.840.113619.2.55.3.4001",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [16, 12, 8],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 2, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function makeMask(
  grid: RegularGrid,
  pred: (x: number, y: number, z: number) => boolean,
): Uint8Array {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const out = new Uint8Array(nx * ny * nz)
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        if (pred(x, y, z)) {
          out[x + nx * (y + ny * z)] = 1
        }
      }
    }
  }
  return out
}

function countVoxels(mask: Uint8Array): number {
  let c = 0
  for (let i = 0; i < mask.length; i += 1) {
    if (mask[i] > 0) c += 1
  }
  return c
}

function makeStudy(grid: RegularGrid, segRevision: number): StudioStudyItem {
  const [nx, ny, nz] = grid.dimensionsXYZ
  return {
    key: `${PROJECT_ID}:${VOL_REF.id}@${VOL_REF.revision}`,
    projectId: PROJECT_ID,
    projectName: "D1 Liver Study Project",
    name: "CRLM Liver Planning CT",
    modality: "CT",
    studyRef: null,
    volumeRef: VOL_REF,
    dimensionsXYZ: [nx, ny, nz],
    sliceCount: nz,
    spacingMm: [1, 1, 2],
    frameId: FRAME_ID,
    regularGrid: grid,
    huRange: { min: -1000, max: 1000 },
    sourceSeriesDigestSha256: makeSha("series"),
    segmentations: [
      {
        ref: { id: SEG_ID, revision: segRevision },
        name: "Liver Couinaud + Lesions",
        targetVolume: VOL_REF,
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceFormat: "nifti",
        segmentCount: 5,
        segments: [
          {
            segmentId: "whole-liver",
            segmentNumber: 1,
            label: "Liver",
            voxelCount: segRevision === 1 ? 576 : 600,
            volumeMl: segRevision === 1 ? 1.152 : 1.2,
          },
          {
            segmentId: "couinaud-s2",
            segmentNumber: 2,
            label: "Liver_S2",
            voxelCount: 192,
            volumeMl: 0.384,
          },
          {
            segmentId: "couinaud-s3",
            segmentNumber: 3,
            label: "Liver_S3",
            voxelCount: 96,
            volumeMl: 0.192,
          },
          {
            segmentId: "lesion-1",
            segmentNumber: 4,
            label: "Tumor_1",
            voxelCount: 27,
            volumeMl: 0.054,
          },
          {
            segmentId: "lesion-2",
            segmentNumber: 5,
            label: "Tumor_2",
            voxelCount: 36,
            volumeMl: 0.072,
          },
        ],
        contentDigestSha256: makeSha(`seg-v${segRevision}`),
        updatedAt: NOW,
      },
    ],
    drafts: [],
    status: "reference",
    updatedAt: NOW,
  }
}

interface StoredSeg {
  readonly ref: ArtifactRef
  readonly name: string
  readonly segments: Map<
    string,
    {
      readonly segmentId: string
      readonly segmentNumber: number
      readonly label: string
      readonly mask: Uint8Array
    }
  >
}

interface StoredMeasurement {
  readonly ref: ArtifactRef
  readonly name: string
  readonly payload: Record<string, unknown>
}

/**
 * In-memory Core HTTP mock implementing exact volumetric voxel algebra
 * (union, intersect, splitByPlane, volume, uploads, derived-measurement persistence)
 * so Studio UI + `@medical-spatial/study-modules` execute identically to live Core.
 */
function createLiverCoreMockFetch(
  grid: RegularGrid,
  initialPersistedRecords: LiverRemnantAbRunRecord[] = [],
) {
  const segGrid: RegularGrid = { ...grid, dtype: "uint8" }
  const [nx, ny, nz] = grid.dimensionsXYZ
  const voxelVolMm3 = 2.0
  const volBytes = new Uint8Array(nx * ny * nz * 2)
  const volSha = makeSha("vol-raw-binary")

  const segs = new Map<string, StoredSeg>()
  const addBaseSegRev = (revision: number) => {
    const map = new Map<
      string,
      {
        readonly segmentId: string
        readonly segmentNumber: number
        readonly label: string
        readonly mask: Uint8Array
      }
    >()
    // Rev 1: whole liver x in [2,14), y in [2,10), z in [1,7) -> 576 vx
    // Rev 2: whole liver grows by 24 vx at x=14 (y in [2,6), z in [1,7)) -> 600 vx
    const whole = makeMask(
      grid,
      (x, y, z) =>
        (x >= 2 && x < 14 && y >= 2 && y < 10 && z >= 1 && z < 7) ||
        (revision >= 2 && x === 14 && y >= 2 && y < 6 && z >= 1 && z < 7),
    )
    const s2 = makeMask(
      grid,
      (x, y, z) => x >= 2 && x < 6 && y >= 2 && y < 10 && z >= 1 && z < 7,
    )
    const s3 = makeMask(
      grid,
      (x, y, z) => x >= 6 && x < 8 && y >= 2 && y < 10 && z >= 1 && z < 7,
    )
    // Overlapping lesions (overlap at x=5 -> 9 voxels!)
    const l1 = makeMask(
      grid,
      (x, y, z) => x >= 3 && x < 6 && y >= 4 && y < 7 && z >= 2 && z < 5,
    )
    const l2 = makeMask(
      grid,
      (x, y, z) => x >= 5 && x < 9 && y >= 4 && y < 7 && z >= 2 && z < 5,
    )
    map.set("whole-liver", {
      segmentId: "whole-liver",
      segmentNumber: 1,
      label: "Liver",
      mask: whole,
    })
    map.set("couinaud-s2", {
      segmentId: "couinaud-s2",
      segmentNumber: 2,
      label: "Liver_S2",
      mask: s2,
    })
    map.set("couinaud-s3", {
      segmentId: "couinaud-s3",
      segmentNumber: 3,
      label: "Liver_S3",
      mask: s3,
    })
    map.set("lesion-1", {
      segmentId: "lesion-1",
      segmentNumber: 4,
      label: "Tumor_1",
      mask: l1,
    })
    map.set("lesion-2", {
      segmentId: "lesion-2",
      segmentNumber: 5,
      label: "Tumor_2",
      mask: l2,
    })
    segs.set(`${SEG_ID}@${revision}`, {
      ref: { id: SEG_ID, revision },
      name: "Liver Couinaud + Lesions",
      segments: map,
    })
  }
  addBaseSegRev(1)
  addBaseSegRev(2)

  const measurements = new Map<string, StoredMeasurement>()
  let nextSeq = 1
  const uploads = new Map<string, Map<string, Uint8Array>>()
  const jobs = new Map<string, Record<string, unknown>>()

  const addDerivedMeasurement = (
    id: string,
    name: string,
    data: Record<string, unknown>,
  ): ArtifactRef => {
    const ref: ArtifactRef = { id, revision: 1 }
    const assetSha = makeSha(`meas-${id}`)
    const payload = {
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementType: "external-algorithm",
      measurementKind: STUDY_MODULE_MEASUREMENT_KIND,
      unit: "mL",
      targetVolume: VOL_REF,
      sourceSegmentation: { id: SEG_ID, revision: 1 },
      regularGrid: grid,
      authorizedRoiIjk: null,
      resultAsset: {
        assetId: `asset-${id}`,
        sha256: assetSha,
        mediaType: "application/json",
        byteLength: JSON.stringify(data).length,
      },
      data,
      dataDigestSha256: assetSha,
      externalAlgorithmProvenance: {
        schemaVersion: SCHEMA_VERSION,
        resultType: "derived-measurement",
        callerDeclared: {
          algorithmName: "study-module.liver.remnant-ab",
          algorithmVersion: "1.0.0",
          environment: "medical-spatial-study-modules",
          parameters: {},
          parametersHash: makeSha("params"),
          declaredInputs: {
            sourceVolume: VOL_REF,
            sourceVolumeDigestSha256: volSha,
            sourceSegmentation: { id: SEG_ID, revision: 1 },
            sourceSegmentationContentDigestSha256: makeSha("seg-v1"),
            sourceSegmentLogicalMaskSha256: null,
            verifiedInputDigestSha256: null,
          },
        },
        coreMeasured: {
          actorId: "studio-user",
          actorType: "human",
          principalKind: "browser",
          submittedAt: NOW,
          uploadSessionId: "up-seed",
          uploadFileName: "study-module-run.json",
          uploadExpiresAt: NOW,
          measuredUploadSha256: assetSha,
          measuredUploadByteLength: JSON.stringify(data).length,
          verifiedInputDigestSha256: makeSha("in"),
          measuredOutputDigestSha256: assetSha,
          changedVoxelCount: null,
          addedVoxelCount: null,
          removedVoxelCount: null,
          netDeltaVoxels: null,
          actualChangedBboxIjk: null,
          authorizedRoiIjk: null,
          outOfRoiChangedVoxelCount: 0,
          executablePluginRejectedCheckPassed: true,
        },
      },
    }
    measurements.set(`${ref.id}@${ref.revision}`, { ref, name, payload })
    return ref
  }

  for (const rec of initialPersistedRecords) {
    const id = rec.recordArtifactRef?.id ?? `meas-seed-${nextSeq++}`
    addDerivedMeasurement(
      id,
      "Seeded Liver Remnant Run",
      rec as unknown as Record<string, unknown>,
    )
  }

  const makeSegRecord = (
    entry: {
      segmentId: string
      segmentNumber: number
      label: string
      mask: Uint8Array
    },
  ) => {
    const vc = countVoxels(entry.mask)
    const mm3 = vc * voxelVolMm3
    const logicalSha = makeSha(`${entry.segmentId}-logical-${vc}`)
    const isEmpty = vc === 0
    return {
      segmentId: entry.segmentId,
      segmentNumber: entry.segmentNumber,
      label: entry.label,
      voxelCount: vc,
      volumeMm3: mm3,
      volumeMl: mm3 / 1000,
      bboxIjk: isEmpty ? null : [0, nx, 0, ny, 0, nz],
      nonEmptySlices: isEmpty ? [] : [1, 2, 3, 4, 5, 6],
      nonEmptySliceCount: isEmpty ? 0 : 6,
      sliceDigestsSha256: Array.from({ length: nz }, (_, z) =>
        makeSha(`${entry.segmentId}-z${z}`),
      ),
      logicalMaskSha256: logicalSha,
      objectDigestSha256: makeSha(`${entry.segmentId}-obj-${vc}`),
      checkpointAssetId: null,
      checkpointAsset: null,
      checkpointIndex: {
        schemaVersion: SCHEMA_VERSION,
        encodingVersion: 1,
        codec: "zstd",
        compressionLevel: 1,
        chunkDepthZ: isEmpty ? 0 : nz,
        segmentNumber: entry.segmentNumber,
        segmentLabel: entry.label,
        referenceGrid: segGrid,
        empty: isEmpty,
        bboxXYZ: isEmpty ? null : [0, nx, 0, ny, 0, nz],
        localDimsXYZ: isEmpty ? [0, 0, 0] : [nx, ny, nz],
        rowStrideBytes: isEmpty ? 0 : Math.ceil(nx / 8),
        voxelCount: vc,
        logicalMaskSha256: logicalSha,
        payloadByteLength: isEmpty ? 0 : 32,
        indexByteLength: 64,
        chunks: isEmpty
          ? []
          : [
              {
                chunkIndex: 0,
                localZStart: 0,
                localZEnd: nz,
                globalZStart: 0,
                globalZEnd: nz,
                byteOffset: 0,
                compressedByteLength: 32,
                uncompressedByteLength: Math.ceil(nx / 8) * ny * nz,
                compressedSha256: makeSha(`${entry.segmentId}-cmp`),
                uncompressedSha256: makeSha(`${entry.segmentId}-raw`),
              },
            ],
      },
      referencedFrameCount: nz,
      zeroFilledSliceCount: 0,
      sourceFrameCount: nz,
      sourceSopReferences: [],
    }
  }

  const makeProvenance = (opId: string) => ({
    operationId: opId,
    operationVersion: "1.0.0",
    engineVersion: "0.1.0",
    parametersHash: makeSha(`prov-${opId}`),
    actorId: "studio-user",
    createdAt: NOW,
  })

  const makeJobRecord = (
    jobId: string,
    operationId: string,
    result: Record<string, unknown>,
  ) => ({
    schemaVersion: SCHEMA_VERSION,
    jobId,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    operationId,
    operationName: operationId,
    operationVersion: "1.0.0",
    idempotencyKey: `key-${jobId}`,
    inputHash: makeSha(`in-${jobId}`),
    actorId: "studio-user",
    status: "succeeded",
    progress: {
      phase: "completed",
      percent: 100,
      message: "done",
      updatedAt: NOW,
    },
    createdAt: NOW,
    startedAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    result,
    error: null,
    receipt: {
      schemaVersion: SCHEMA_VERSION,
      operationId,
      operationName: operationId,
      operationVersion: "1.0.0",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: "studio-user",
      idempotencyKey: `key-${jobId}`,
      inputHash: makeSha(`in-${jobId}`),
      status: "succeeded",
      artifactRef: null,
      result: null,
      error: null,
      createdAt: NOW,
      completedAt: NOW,
    },
  })

  const syncOpRes = (operationId: string, data: unknown) =>
    jsonRes({ ok: true, operationId, operationVersion: "1.0.0", data })

  const asyncOpRes = (operationId: string, jobId: string) =>
    jsonRes(
      {
        ok: true,
        operationId,
        operationVersion: "1.0.0",
        jobId,
        status: "queued",
      },
      202,
    )

  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })

  const fetchMock: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    const path = url.pathname
    const method = (init?.method ?? "GET").toUpperCase()

    // Volume raw slice / asset read
    if (path.startsWith("/v1/assets/")) {
      return new Response(volBytes.slice(0, nx * ny * 2), {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "X-MS-Asset-Sha256": volSha,
        },
      })
    }

    // Artifact list
    if (path === "/v1/artifacts" && method === "GET") {
      const kind = url.searchParams.get("kind")
      const items: unknown[] = []
      if (!kind || kind === "measurement") {
        for (const m of measurements.values()) {
          items.push({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: WORKSPACE_ID,
            projectId: PROJECT_ID,
            id: m.ref.id,
            kind: "measurement",
            name: m.name,
            latestRevision: m.ref.revision,
            approvedRevision: null,
            createdAt: NOW,
            updatedAt: NOW,
          })
        }
      }
      return jsonRes({
        ok: true,
        operationId: "artifacts.list",
        data: {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          ...(kind ? { kind } : {}),
          items,
          totalCount: items.length,
          nextCursor: null,
        },
      })
    }

    // Artifact revision detail
    const revMatch = /^\/v1\/artifacts\/([^/]+)\/revisions\/(\d+)$/.exec(path)
    if (revMatch && method === "GET") {
      const id = decodeURIComponent(revMatch[1])
      const revision = Number(revMatch[2])
      if (id === VOL_REF.id && revision === VOL_REF.revision) {
        const volAsset = {
          assetId: "asset-vol-1",
          sha256: volSha,
          mediaType: "application/octet-stream",
          byteLength: volBytes.byteLength,
        }
        const volPayload = {
          schemaVersion: SCHEMA_VERSION,
          kind: "volume",
          grid,
          arrayDescriptor: {
            schemaVersion: SCHEMA_VERSION,
            memoryOrder: "zyx",
            storageOrder: "x-fastest",
            endianness: "little",
            shapeZYX: [nz, ny, nx],
            dtype: "int16",
            byteLength: volBytes.byteLength,
          },
          rescaleSlope: 1,
          rescaleIntercept: 0,
          intensityUnit: "HU",
        }
        const volProv = makeProvenance("nifti.importVolume")
        return jsonRes({
          ok: true,
          operationId: "artifacts.getRevision",
          data: {
            schemaVersion: SCHEMA_VERSION,
            workspaceId: WORKSPACE_ID,
            projectId: PROJECT_ID,
            artifactRef: VOL_REF,
            artifact: {
              schemaVersion: SCHEMA_VERSION,
              workspaceId: WORKSPACE_ID,
              projectId: PROJECT_ID,
              id: VOL_REF.id,
              kind: "volume",
              name: "CRLM Liver Planning CT",
              latestRevision: 1,
              approvedRevision: null,
              createdAt: NOW,
              updatedAt: NOW,
            },
            revision: {
              schemaVersion: SCHEMA_VERSION,
              workspaceId: WORKSPACE_ID,
              projectId: PROJECT_ID,
              id: VOL_REF.id,
              revision: 1,
              kind: "volume",
              name: "CRLM Liver Planning CT",
              parentRevision: null,
              restoredFrom: null,
              sources: [],
              assets: [volAsset],
              assetBindings: [{ role: "volume-data", asset: volAsset }],
              provenance: volProv,
              payload: volPayload,
              contentSha256: volSha,
            },
            assets: [volAsset],
            sources: [],
            provenance: volProv,
            payload: volPayload,
          },
        })
      }

      const meas = measurements.get(`${id}@${revision}`)
      if (meas) {
        const measProv = makeProvenance("algorithm.submitResult")
        return jsonRes({
          ok: true,
          operationId: "artifacts.getRevision",
          data: {
            schemaVersion: SCHEMA_VERSION,
            workspaceId: WORKSPACE_ID,
            projectId: PROJECT_ID,
            artifactRef: meas.ref,
            artifact: {
              schemaVersion: SCHEMA_VERSION,
              workspaceId: WORKSPACE_ID,
              projectId: PROJECT_ID,
              id: meas.ref.id,
              kind: "measurement",
              name: meas.name,
              latestRevision: meas.ref.revision,
              approvedRevision: null,
              createdAt: NOW,
              updatedAt: NOW,
            },
            revision: {
              schemaVersion: SCHEMA_VERSION,
              workspaceId: WORKSPACE_ID,
              projectId: PROJECT_ID,
              id: meas.ref.id,
              revision: meas.ref.revision,
              kind: "measurement",
              name: meas.name,
              parentRevision: null,
              restoredFrom: null,
              sources: [VOL_REF],
              assets: [],
              assetBindings: [],
              provenance: measProv,
              payload: meas.payload,
              contentSha256: makeSha(`rev-${id}`),
            },
            assets: [],
            sources: [VOL_REF],
            provenance: measProv,
            payload: meas.payload,
          },
        })
      }
      return jsonRes(
        {
          ok: false,
          error: {
            code: "RESOURCE_NOT_FOUND",
            message: `Artifact ${id}@${revision} not found`,
            retryable: false,
          },
        },
        404,
      )
    }

    // Uploads
    if (path === "/v1/uploads" && method === "POST") {
      const uploadSessionId = `up-${nextSeq++}`
      uploads.set(uploadSessionId, new Map())
      return jsonRes({
        ok: true,
        operationId: "uploads.createSession",
        data: {
          schemaVersion: SCHEMA_VERSION,
          uploadSessionId,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          actorId: "studio-user",
          status: "open",
          maxBytes: 64 * 1024 * 1024,
          maxFileBytes: 16 * 1024 * 1024,
          maxFiles: 64,
          createdAt: NOW,
          expiresAt: NOW,
          files: [],
          totalBytes: 0,
          fileCount: 0,
        },
      })
    }

    const upFileMatch = /^\/v1\/uploads\/([^/]+)\/files$/.exec(path)
    if (upFileMatch && method === "POST") {
      const sid = decodeURIComponent(upFileMatch[1])
      const fileName = url.searchParams.get("fileName") ?? "upload.json"
      const rawBuf =
        init?.body instanceof Uint8Array
          ? init.body
          : new TextEncoder().encode(String(init?.body ?? ""))
      uploads.get(sid)?.set(fileName, rawBuf)
      const sha = makeSha(`${sid}-${fileName}-${rawBuf.byteLength}`)
      return jsonRes({
        ok: true,
        operationId: "uploads.stageFile",
        data: {
          schemaVersion: SCHEMA_VERSION,
          uploadSessionId: sid,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          file: {
            fileName,
            byteLength: rawBuf.byteLength,
            sha256: sha,
            mediaType: "application/json",
            uploadedAt: NOW,
          },
          totalBytes: rawBuf.byteLength,
          fileCount: 1,
          expiresAt: NOW,
        },
      })
    }

    // Jobs poll
    const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(path)
    if (jobMatch && method === "GET") {
      const job = jobs.get(decodeURIComponent(jobMatch[1]))
      if (!job) {
        return jsonRes(
          {
            ok: false,
            error: {
              code: "RESOURCE_NOT_FOUND",
              message: "Job not found",
              retryable: false,
            },
          },
          404,
        )
      }
      return jsonRes({ ok: true, operationId: "jobs.get", data: job })
    }

    // Operations
    const opMatch = /^\/v1\/operations\/([^/]+)$/.exec(path)
    if (opMatch && method === "POST") {
      const opId = decodeURIComponent(opMatch[1])
      const rawEnvelope = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >
      const body = (
        rawEnvelope.input &&
        typeof rawEnvelope.input === "object" &&
        !Array.isArray(rawEnvelope.input)
          ? rawEnvelope.input
          : rawEnvelope
      ) as Record<string, unknown>

      if (opId === "segmentation.inspect") {
        const segRef = body.segmentation as ArtifactRef
        const stored = segs.get(`${segRef.id}@${segRef.revision}`)
        if (!stored) {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "RESOURCE_NOT_FOUND",
                message: `Segmentation ${segRef.id}@${segRef.revision} not found`,
                retryable: false,
              },
            },
            404,
          )
        }
        const segRecords = [...stored.segments.values()].map(makeSegRecord)
        return syncOpRes(opId, {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          segmentation: stored.ref,
          name: stored.name,
          sourceFormat: "nifti",
          targetVolume: VOL_REF,
          approvedHead: null,
          isApproved: false,
          referenceLabel: "reference-segmentation",
          regularGrid: segGrid,
          spatial: segGrid.spatial,
          sourceSeg: null,
          segmentCount: segRecords.length,
          segments: segRecords,
          overlapSummary: [],
          contentDigestSha256: makeSha(`seg-v${stored.ref.revision}`),
          segmentationLogicalDigestSha256: makeSha(`seg-log-${stored.ref.revision}`),
          contentSha256: makeSha(`seg-content-${stored.ref.revision}`),
          sources: [VOL_REF],
          assets: [],
          provenance: makeProvenance("nifti.importMask"),
        })
      }

      if (opId === "segmentation.union" || opId === "segmentation.intersect") {
        const isUnion = opId === "segmentation.union"
        const left = body.left as { segmentation: ArtifactRef; segmentId: string }
        const right = body.right as { segmentation: ArtifactRef; segmentId: string }
        const lSeg = segs
          .get(`${left.segmentation.id}@${left.segmentation.revision}`)
          ?.segments.get(left.segmentId)
        const rSeg = segs
          .get(`${right.segmentation.id}@${right.segmentation.revision}`)
          ?.segments.get(right.segmentId)
        if (!lSeg || !rSeg) {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "RESOURCE_NOT_FOUND",
                message: "Boolean operand missing",
                retryable: false,
              },
            },
            404,
          )
        }
        const outMask = new Uint8Array(lSeg.mask.length)
        for (let i = 0; i < outMask.length; i += 1) {
          outMask[i] = isUnion
            ? lSeg.mask[i] | rSeg.mask[i]
            : lSeg.mask[i] & rSeg.mask[i]
        }
        const newRef: ArtifactRef = {
          id: `seg-bool-${nextSeq++}`,
          revision: 1,
        }
        const outSegId = `out-${nextSeq++}`
        const outEntry = {
          segmentId: outSegId,
          segmentNumber: 1,
          label: String(body.outputSegmentLabel ?? "Boolean Result"),
          mask: outMask,
        }
        segs.set(`${newRef.id}@1`, {
          ref: newRef,
          name: String(body.name ?? "Boolean"),
          segments: new Map([[outSegId, outEntry]]),
        })
        const outRec = makeSegRecord(outEntry)
        const jobId = `job-bool-${nextSeq++}`
        const result = {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          operation: isUnion ? "union" : "intersect",
          outputMode: "derived-segmentation",
          segmentation: newRef,
          approvedHead: null,
          draft: null,
          left: {
            segmentation: left.segmentation,
            segmentId: lSeg.segmentId,
            segmentNumber: lSeg.segmentNumber,
            label: lSeg.label,
            voxelCount: countVoxels(lSeg.mask),
            logicalMaskSha256: makeSha("l"),
            contentSha256: makeSha("lc"),
          },
          right: {
            segmentation: right.segmentation,
            segmentId: rSeg.segmentId,
            segmentNumber: rSeg.segmentNumber,
            label: rSeg.label,
            voxelCount: countVoxels(rSeg.mask),
            logicalMaskSha256: makeSha("r"),
            contentSha256: makeSha("rc"),
          },
          operandOrder: ["left", "right"],
          sources: [left.segmentation, right.segmentation],
          outputSegment: outRec,
          leftVoxelCount: countVoxels(lSeg.mask),
          rightVoxelCount: countVoxels(rSeg.mask),
          resultVoxelCount: outRec.voxelCount,
          resultVolumeMm3: outRec.volumeMm3,
          resultVolumeMl: outRec.volumeMl,
          resultBboxIjk: outRec.bboxIjk,
          resultLogicalMaskSha256: outRec.logicalMaskSha256,
          isEmpty: outRec.voxelCount === 0,
          grid: segGrid,
          algorithmId: SEGMENTATION_BOOLEAN_ALGORITHM_ID,
          algorithmVersion: SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
          displayStateIgnored: true,
          computedAt: NOW,
        }
        jobs.set(jobId, makeJobRecord(jobId, opId, result))
        return asyncOpRes(opId, jobId)
      }

      if (opId === "spatial.splitByPlane") {
        const segRef = body.segmentation as ArtifactRef
        const segmentId = String(body.segmentId)
        const origin = body.planeOriginLPS as [number, number, number]
        const normal = body.planeNormalLPS as [number, number, number]
        const tol = Number(body.planeToleranceMm ?? 1e-6)
        const onPlaneSide = (body.onPlaneSide ?? "positive") as
          | "positive"
          | "negative"
        const src = segs
          .get(`${segRef.id}@${segRef.revision}`)
          ?.segments.get(segmentId)
        if (!src) {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "RESOURCE_NOT_FOUND",
                message: "Source segment not found",
                retryable: false,
              },
            },
            404,
          )
        }
        const normLen = Math.hypot(normal[0], normal[1], normal[2])
        const un: [number, number, number] = [
          normal[0] / normLen,
          normal[1] / normLen,
          normal[2] / normLen,
        ]
        const posMask = new Uint8Array(src.mask.length)
        const negMask = new Uint8Array(src.mask.length)
        let onPlaneCount = 0
        for (let z = 0; z < nz; z += 1) {
          for (let y = 0; y < ny; y += 1) {
            for (let x = 0; x < nx; x += 1) {
              const idx = x + nx * (y + ny * z)
              if (src.mask[idx] === 0) continue
              const wx = x
              const wy = y
              const wz = z * 2
              const d =
                (wx - origin[0]) * un[0] +
                (wy - origin[1]) * un[1] +
                (wz - origin[2]) * un[2]
              if (Math.abs(d) <= tol) {
                onPlaneCount += 1
                if (onPlaneSide === "positive") posMask[idx] = 1
                else negMask[idx] = 1
              } else if (d > tol) {
                posMask[idx] = 1
              } else {
                negMask[idx] = 1
              }
            }
          }
        }
        const outSegRef: ArtifactRef = {
          id: `seg-split-${nextSeq++}`,
          revision: 1,
        }
        const measRef: ArtifactRef = {
          id: `meas-split-${nextSeq++}`,
          revision: 1,
        }
        const posEntry = {
          segmentId: `pos-${nextSeq++}`,
          segmentNumber: 1,
          label: String(body.positiveSegmentLabel ?? "Positive"),
          mask: posMask,
        }
        const negEntry = {
          segmentId: `neg-${nextSeq++}`,
          segmentNumber: 2,
          label: String(body.negativeSegmentLabel ?? "Negative"),
          mask: negMask,
        }
        segs.set(`${outSegRef.id}@1`, {
          ref: outSegRef,
          name: "Split Result",
          segments: new Map([
            [posEntry.segmentId, posEntry],
            [negEntry.segmentId, negEntry],
          ]),
        })
        const srcVc = countVoxels(src.mask)
        const posVc = countVoxels(posMask)
        const negVc = countVoxels(negMask)
        const srcMm3 = srcVc * voxelVolMm3
        const posMm3 = posVc * voxelVolMm3
        const negMm3 = negVc * voxelVolMm3
        const jobId = `job-split-${nextSeq++}`
        const result = {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          outputMode: "derived-segmentation",
          segmentation: outSegRef,
          measurement: measRef,
          measurementAsset: {
            assetId: `asset-${measRef.id}`,
            sha256: makeSha(measRef.id),
            mediaType: "application/json",
            byteLength: 128,
          },
          approvedHead: null,
          draft: null,
          source: {
            segmentation: segRef,
            segmentId: src.segmentId,
            segmentNumber: src.segmentNumber,
            label: src.label,
            voxelCount: srcVc,
            logicalMaskSha256: makeSha("src-split"),
            contentSha256: makeSha("src-c"),
          },
          sources: [segRef],
          positive: {
            side: "positive",
            segmentation: outSegRef,
            segmentId: posEntry.segmentId,
            segmentNumber: 1,
            label: posEntry.label,
            voxelCount: posVc,
            volumeMm3: posMm3,
            volumeMl: posMm3 / 1000,
            geometricRatio: srcVc > 0 ? posVc / srcVc : null,
            geometricPercent: srcVc > 0 ? (posVc / srcVc) * 100 : null,
            bboxIjk: posVc > 0 ? [0, nx, 0, ny, 0, nz] : null,
            logicalMaskSha256: makeSha(`pos-${posVc}`),
            isEmpty: posVc === 0,
            nonEmptySliceCount: posVc > 0 ? 6 : 0,
            checkpointAssetId: null,
          },
          negative: {
            side: "negative",
            segmentation: outSegRef,
            segmentId: negEntry.segmentId,
            segmentNumber: 2,
            label: negEntry.label,
            voxelCount: negVc,
            volumeMm3: negMm3,
            volumeMl: negMm3 / 1000,
            geometricRatio: srcVc > 0 ? negVc / srcVc : null,
            geometricPercent: srcVc > 0 ? (negVc / srcVc) * 100 : null,
            bboxIjk: negVc > 0 ? [0, nx, 0, ny, 0, nz] : null,
            logicalMaskSha256: makeSha(`neg-${negVc}`),
            isEmpty: negVc === 0,
            nonEmptySliceCount: negVc > 0 ? 6 : 0,
            checkpointAssetId: null,
          },
          plane: {
            frameId: FRAME_ID,
            coordinateSystem: "LPS",
            unit: "mm",
            originLPS: origin,
            inputNormalLPS: normal,
            unitNormalLPS: un,
            inputNormalNorm: normLen,
            planeToleranceMm: tol,
            onPlaneSide,
          },
          semantics: {
            coordinateBasis: "voxel-center-lps-mm",
            signedDistanceFormula: PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
            displayClipPlaneUsed: false,
            onPlaneSide,
            onPlaneOwnershipRule: "on-plane -> positive",
            planeToleranceMm: tol,
            unitNormalTolerance: 1e-3,
            zeroNormalEpsilon: 1e-9,
            normalReversalRule: PLANE_SPLIT_NORMAL_REVERSAL_RULE,
          },
          conservation: {
            sourceVoxelCount: srcVc,
            positiveVoxelCount: posVc,
            negativeVoxelCount: negVc,
            onPlaneVoxelCount: onPlaneCount,
            intersectionVoxelCount: 0,
            voxelSumEqualsSource: true,
            unionEqualsSource: true,
            unionLogicalMaskSha256: makeSha("union"),
            sourceVolumeMm3: srcMm3,
            sourceVolumeMl: srcMm3 / 1000,
            positiveVolumeMm3: posMm3,
            positiveVolumeMl: posMm3 / 1000,
            negativeVolumeMm3: negMm3,
            negativeVolumeMl: negMm3 / 1000,
            volumeSumDeltaMm3: 0,
            positiveGeometricRatio: srcVc > 0 ? posVc / srcVc : null,
            negativeGeometricRatio: srcVc > 0 ? negVc / srcVc : null,
            positiveGeometricPercent: srcVc > 0 ? (posVc / srcVc) * 100 : null,
            negativeGeometricPercent: srcVc > 0 ? (negVc / srcVc) * 100 : null,
            geometricRatioScope: SPLIT_GEOMETRIC_RATIO_SCOPE,
            clinicalDisclaimer: SPLIT_CLINICAL_DISCLAIMER,
          },
          grid: segGrid,
          affineDeterminant: voxelVolMm3,
          voxelVolumeMm3: voxelVolMm3,
          operationId: "spatial.splitByPlane",
          operationVersion: "1.0.0",
          algorithmId: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
          algorithmVersion: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
          displayStateIgnored: true,
          computedAt: NOW,
        }
        jobs.set(jobId, makeJobRecord(jobId, opId, result))
        return asyncOpRes(opId, jobId)
      }

      if (opId === "spatial.volume") {
        const segRef = body.segmentation as ArtifactRef
        const segId = body.segmentId as string | undefined
        const stored = segs.get(`${segRef.id}@${segRef.revision}`)
        const target = segId ? stored?.segments.get(segId) : undefined
        if (!stored || !target) {
          return jsonRes(
            {
              ok: false,
              operationId: opId,
              error: {
                code: "RESOURCE_NOT_FOUND",
                message: "Volume target not found",
                retryable: false,
              },
            },
            404,
          )
        }
        const vc = countVoxels(target.mask)
        const mm3 = vc * voxelVolMm3
        const measRef: ArtifactRef = {
          id: `meas-vol-${nextSeq++}`,
          revision: 1,
        }
        const jobId = `job-vol-${nextSeq++}`
        const result = {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          measurement: measRef,
          measurementAsset: {
            assetId: `asset-${measRef.id}`,
            sha256: makeSha(measRef.id),
            mediaType: "application/json",
            byteLength: 128,
          },
          sourceSegmentation: segRef,
          sourceSegmentationContentSha256: makeSha("vol-src"),
          sourceSegmentationLogicalDigestSha256: makeSha("vol-log"),
          grid: segGrid,
          algorithmId: SPATIAL_VOLUME_ALGORITHM_ID,
          algorithmVersion: SPATIAL_VOLUME_ALGORITHM_VERSION,
          definition: SPATIAL_VOLUME_DEFINITION,
          toleranceMm3: SPATIAL_VOLUME_TOLERANCE_MM3,
          overlapPolicy: "independent-per-segment",
          affineDeterminant: voxelVolMm3,
          voxelVolumeMm3: voxelVolMm3,
          segments: [
            {
              segmentId: target.segmentId,
              segmentNumber: target.segmentNumber,
              label: target.label,
              voxelCount: vc,
              voxelVolumeMm3: voxelVolMm3,
              affineDeterminant: voxelVolMm3,
              volumeMm3: mm3,
              volumeMl: mm3 / 1000,
              bboxIjk: vc > 0 ? [0, nx, 0, ny, 0, nz] : null,
              isEmpty: vc === 0,
              sourceCheckpointAssetId: null,
              sourceLogicalMaskSha256: makeSha(`${target.segmentId}-${vc}`),
            },
          ],
          totalMeasuredSegments: 1,
          computedAt: NOW,
        }
        jobs.set(jobId, makeJobRecord(jobId, opId, result))
        return asyncOpRes(opId, jobId)
      }

      if (opId === "algorithm.submitResult") {
        const up = body.upload as { uploadSessionId: string; fileName: string }
        const bytes = uploads.get(up.uploadSessionId)?.get(up.fileName)
        const parsedData = bytes
          ? (JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>)
          : {}
        const measId = `meas-mod-${nextSeq++}`
        const ref = addDerivedMeasurement(
          measId,
          String(body.name ?? "Study Module Run"),
          parsedData,
        )
        const storedMeas = measurements.get(`${ref.id}@1`)!
        const jobId = `job-alg-${nextSeq++}`
        const result = {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          resultType: "derived-measurement",
          publishedArtifact: ref,
          publishedArtifactKind: "measurement",
          draft: null,
          segmentation: null,
          measurement: ref,
          targetGrid: grid,
          maskDelta: null,
          measurementSummary: {
            measurementKind: STUDY_MODULE_MEASUREMENT_KIND,
            unit: "mL",
            resultAsset: storedMeas.payload.resultAsset,
            dataDigestSha256: storedMeas.payload.dataDigestSha256,
            topLevelKeys: Object.keys(parsedData).sort(),
          },
          externalAlgorithmProvenance:
            storedMeas.payload.externalAlgorithmProvenance,
          algorithmGatewayVersion: ALGORITHM_GATEWAY_VERSION,
        }
        jobs.set(jobId, makeJobRecord(jobId, opId, result))
        return asyncOpRes(opId, jobId)
      }

      // Default stubs for Studio workspace background polls (comments, reviews, scenes, drafts)
      if (opId === "comment.list") {
        return syncOpRes(opId, {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          comments: [],
          totalCount: 0,
        })
      }
      if (opId === "review.list") {
        return syncOpRes(opId, {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          reviews: [],
          totalCount: 0,
        })
      }
      if (opId === "scene.list") {
        return syncOpRes(opId, {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          scenes: [],
          totalCount: 0,
        })
      }
      if (opId === "draft.list") {
        return syncOpRes(opId, {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          drafts: [],
        })
      }
      if (opId === "segmentation.readMask") {
        return syncOpRes(opId, {
          schemaVersion: SCHEMA_VERSION,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          segmentation: { id: SEG_ID, revision: 1 },
          segmentId: String(body.segmentId ?? "whole-liver"),
          segmentNumber: 1,
          label: "Liver",
          encoding: "u8-base64",
          bitOrder: "uint8-boolean",
          rowStrideBytes: nx,
          dimensionsXYZ: [nx, ny, nz],
          nonEmptyVoxelCount: 0,
          byteLength: nx * ny * nz,
          sha256: makeSha("mask-empty"),
          dataBase64: Buffer.from(new Uint8Array(nx * ny * nz)).toString("base64"),
          sliceDigestsSha256: Array.from({ length: nz }, () => makeSha("s")),
        })
      }
    }

    return jsonRes({ ok: true, data: {} })
  }

  return {
    fetch: fetchMock,
    getMeasurementCount: () => measurements.size,
  }
}

async function flushEffects(ms = 60) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

async function waitForSelector<T extends Element = HTMLElement>(
  container: HTMLElement,
  selector: string,
  timeoutMs = 5000,
): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const el = container.querySelector<T>(selector)
    if (el) return el
    await flushEffects(40)
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

describe("Studio D1 Lazy Study Modules Mode, Parity & Staleness Banner", () => {
  let container: HTMLDivElement | null = null
  let root: Root | null = null

  beforeEach(() => {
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
    if (container) {
      container.remove()
      container = null
    }
  })

  it("lazy-loads liver.remnant-ab inside single right inspector preserving slice/crosshair, runs A/B & swap with exact sign flip parity vs SDK, and handles @1->@2 staleness outside canvas", async () => {
    const grid = makeGrid()
    const mock = createLiverCoreMockFetch(grid)
    const client = createClient({
      baseUrl: "http://127.0.0.1:43191",
      token: "d1-studio-token",
      workspaceId: WORKSPACE_ID,
      fetch: mock.fetch,
    })

    const onOpenInspector = vi.fn()
    const resumeSnapshots: StudioResumeSnapshot[] = []
    const studyV1 = makeStudy(grid, 1)

    const renderView = async (study: StudioStudyItem) => {
      await act(async () => {
        root!.render(
          <StudyWorkspaceView
            client={client}
            workspaceId={WORKSPACE_ID}
            study={study}
            sliceIndex={4}
            activeDraftId={null}
            onSliceChange={() => {}}
            onSelectDraft={() => {}}
            onCreateDraft={async () => {
              throw new Error("not used")
            }}
            onOpenImportSeg={() => {}}
            onReturnToProject={() => {}}
            onRefreshStudy={async () => {}}
            onOpenInspector={onOpenInspector}
            onResumeSnapshotChange={(snap) => resumeSnapshots.push(snap)}
          />,
        )
      })
    }

    await renderView(studyV1)
    await flushEffects(80)

    // 1. Single-row h-12 toolbar, default "通用阅片", lazy module NOT mounted yet, max 1 right inspector
    const toolbar = container!.querySelector<HTMLElement>('[data-testid="study-toolbar"]')
    expect(toolbar).not.toBeNull()
    expect(toolbar!.className).toContain("h-12")
    expect(container!.querySelectorAll('[data-testid="study-inspector"]').length).toBe(1)
    expect(
      container!.querySelector('[data-testid="liver-remnant-module-panel"]'),
    ).toBeNull()

    const switcherBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="study-module-switcher-btn"]',
    )
    expect(switcherBtn?.textContent).toContain("通用阅片")
    const sliceBefore = container!.querySelector('[data-testid="slice-indicator"]')?.textContent
    expect(sliceBefore).toContain("5 / 8")

    // 2. Escape & outside-click dismiss study-module-switcher-menu cleanly
    await act(async () => {
      switcherBtn!.click()
    })
    await waitForSelector(container!, '[data-testid="study-module-switcher-menu"]')
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(
      container!.querySelector('[data-testid="study-module-switcher-menu"]'),
    ).toBeNull()

    await act(async () => {
      switcherBtn!.click()
    })
    await waitForSelector(container!, '[data-testid="study-module-switcher-menu"]')
    await act(async () => {
      toolbar!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })
    expect(
      container!.querySelector('[data-testid="study-module-switcher-menu"]'),
    ).toBeNull()

    // 2b. Activate liver.remnant-ab via top-bar switcher pill -> lazy loads inside existing inspector
    await act(async () => {
      switcherBtn!.click()
    })
    const liverOption = await waitForSelector<HTMLButtonElement>(
      container!,
      `[data-testid="study-module-option-${LIVER_REMNANT_AB_MODULE_ID}"]`,
    )
    await act(async () => {
      liverOption.click()
    })

    const modulePanel = await waitForSelector(
      container!,
      '[data-testid="liver-remnant-module-panel"]',
    )
    expect(modulePanel).not.toBeNull()
    expect(onOpenInspector).toHaveBeenCalled()
    expect(container!.querySelectorAll('[data-testid="study-inspector"]').length).toBe(1)

    // Slice preserved identically on module enter!
    expect(
      container!.querySelector('[data-testid="slice-indicator"]')?.textContent,
    ).toBe(sliceBefore)

    // B3 resume snapshot records activeModuleId = "liver.remnant-ab"
    await flushEffects(60)
    expect(
      resumeSnapshots.some((s) => s.activeModuleId === LIVER_REMNANT_AB_MODULE_ID),
    ).toBe(true)

    // Live resection plane preview is wired to MedicalMprViewport
    const mprWithPreview = container!.querySelector(
      '[data-resection-plane-preview="active"]',
    )
    expect(mprWithPreview).not.toBeNull()

    // 3. Auto-suggested roles match whole_liver, Couinaud S2+S3, and overlapping Tumor_1 + Tumor_2!
    expect(
      container!
        .querySelector('[data-testid="liver-role-whole-whole-liver"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true")
    expect(
      container!
        .querySelector('[data-testid="liver-role-ref-couinaud-s2"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true")
    expect(
      container!
        .querySelector('[data-testid="liver-role-ref-couinaud-s3"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true")
    expect(
      container!
        .querySelector('[data-testid="liver-role-lesion-lesion-1"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true")
    expect(
      container!
        .querySelector('[data-testid="liver-role-lesion-lesion-2"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true")

    // Set exact Plane Origin X = 9.5 (normal already [-1, 0, 0], remnantSide = positive)
    const originXInput = container!.querySelector<HTMLInputElement>(
      '[data-testid="liver-plane-origin-x"]',
    )!
    const setInputValue = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set
      setter?.call(el, val)
      el.dispatchEvent(new Event("input", { bubbles: true }))
      el.dispatchEvent(new Event("change", { bubbles: true }))
    }
    await act(async () => {
      setInputValue(originXInput, "9.5")
      setInputValue(
        container!.querySelector<HTMLInputElement>('[data-testid="liver-plane-origin-y"]')!,
        "0",
      )
      setInputValue(
        container!.querySelector<HTMLInputElement>('[data-testid="liver-plane-origin-z"]')!,
        "0",
      )
    })

    // 4. Execute Plan A vs Plan B via Studio UI and compare bit-for-bit against direct SDK call!
    const runBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="liver-module-run-btn"]',
    )!
    expect(runBtn.getAttribute("data-agent-confirm")).toBeTruthy()
    expect(
      container!
        .querySelector('[data-testid="liver-module-swap-btn"]')
        ?.getAttribute("data-agent-confirm"),
    ).toBeTruthy()
    await act(async () => {
      runBtn.click()
    })

    const resultCard = await waitForSelector(
      container!,
      '[data-testid="liver-module-result-card"]',
    )
    expect(resultCard).not.toBeNull()
    expect(
      container!.querySelector('[data-testid="liver-conservation-badge"]'),
    ).not.toBeNull()

    const deltaEl = container!.querySelector<HTMLElement>(
      '[data-testid="liver-delta-summary"]',
    )!
    const origDeltaMl = Number(deltaEl.getAttribute("data-delta-remnant-ml"))
    const origDeltaPct = Number(deltaEl.getAttribute("data-delta-remnant-pct"))
    const origFuncDeltaMl = Number(deltaEl.getAttribute("data-delta-functional-ml"))
    const origFuncDeltaPct = Number(deltaEl.getAttribute("data-delta-functional-pct"))

    // Direct SDK parity check on same mock Core
    const sdkDirect = await runLiverRemnantAb(
      client.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID }),
      {
        volumeRef: VOL_REF,
        wholeLiver: {
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["whole-liver"],
        },
        lesions: {
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["lesion-1", "lesion-2"],
        },
        planA: {
          kind: "reference-mask",
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["couinaud-s2", "couinaud-s3"],
        },
        planB: {
          kind: "plane",
          planeOriginLPS: [9.5, 0, 0],
          planeNormalLPS: [-1, 0, 0],
          remnantSide: "positive",
          frameId: FRAME_ID,
        },
        persist: false,
      },
    )
    expect(origDeltaMl).toBeCloseTo(sdkDirect.results.deltaBMinusA.remnantVolumeMl, 6)
    expect(origDeltaPct).toBeCloseTo(sdkDirect.results.deltaBMinusA.remnantFractionPct, 6)
    expect(origFuncDeltaMl).toBeCloseTo(
      sdkDirect.results.deltaBMinusA.functionalRemnantVolumeMl,
      6,
    )
    expect(origFuncDeltaPct).toBeCloseTo(
      sdkDirect.results.deltaBMinusA.functionalRemnantFractionPct,
      6,
    )
    expect(origDeltaMl).toBeCloseTo(0.192, 6)
    expect(origFuncDeltaMl).toBeCloseTo(0.174, 6)

    // 5. Click Swap A/B -> signed B - A deltas flip sign identically!
    const swapBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="liver-module-swap-btn"]',
    )!
    const prevRecordRef = resultCard.getAttribute("data-record-ref")
    await act(async () => {
      swapBtn.click()
    })
    await flushEffects(120)
    const swappedCard = container!.querySelector<HTMLElement>(
      '[data-testid="liver-module-result-card"]',
    )!
    expect(swappedCard.getAttribute("data-record-ref")).not.toBe(prevRecordRef)
    const swappedDeltaEl = container!.querySelector<HTMLElement>(
      '[data-testid="liver-delta-summary"]',
    )!
    expect(Number(swappedDeltaEl.getAttribute("data-delta-remnant-ml"))).toBeCloseTo(
      -origDeltaMl,
      6,
    )
    expect(Number(swappedDeltaEl.getAttribute("data-delta-remnant-pct"))).toBeCloseTo(
      -origDeltaPct,
      6,
    )
    expect(Number(swappedDeltaEl.getAttribute("data-delta-functional-ml"))).toBeCloseTo(
      -origFuncDeltaMl,
      6,
    )
    expect(Number(swappedDeltaEl.getAttribute("data-delta-functional-pct"))).toBeCloseTo(
      -origFuncDeltaPct,
      6,
    )

    // 6. Revision advances @1 -> @2 -> Staleness Banner appears OUTSIDE dark #0f1115 canvas!
    const studyV2 = makeStudy(grid, 2)
    await renderView(studyV2)
    await flushEffects(80)

    const staleBanner = await waitForSelector<HTMLElement>(
      container!,
      '[data-testid="study-module-staleness-banner"]',
    )
    expect(staleBanner.textContent).toContain("@1 →")
    expect(staleBanner.textContent).toContain("@2")
    const mprGrid = container!.querySelector<HTMLElement>('[data-testid="mpr-3plane-grid"]')
    expect(mprGrid?.contains(staleBanner)).toBe(false)

    // 6a. Action "保留旧结果" dismisses banner while keeping historical result intact
    const keepOldBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="study-module-keep-old-btn"]',
    )!
    await act(async () => {
      keepOldBtn.click()
    })
    await flushEffects(40)
    expect(
      container!.querySelector('[data-testid="study-module-staleness-banner"]'),
    ).toBeNull()
    expect(
      container!.querySelector('[data-testid="liver-result-stale-badge"]'),
    ).not.toBeNull()

    // 6b. Switch to earlier @1 run -> banner reappears -> click "基于新版重算" -> new Core artifact created & old preserved!
    const earlierHistoryBtn = container!.querySelector<HTMLButtonElement>(
      `[data-testid="liver-history-item-${prevRecordRef}"]`,
    )!
    await act(async () => {
      earlierHistoryBtn.click()
    })
    const staleBannerAgain = await waitForSelector<HTMLElement>(
      container!,
      '[data-testid="study-module-staleness-banner"]',
    )
    expect(staleBannerAgain).not.toBeNull()

    const countBeforeRecompute = mock.getMeasurementCount()
    const recomputeBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="study-module-recompute-btn"]',
    )!
    expect(recomputeBtn.getAttribute("data-agent-confirm")).toBeTruthy()
    await act(async () => {
      recomputeBtn.click()
    })
    await flushEffects(150)

    // Fresh @2 artifact persisted while previous @1 records remain immutable in Core!
    expect(mock.getMeasurementCount()).toBe(countBeforeRecompute + 1)
    expect(
      container!.querySelector('[data-testid="study-module-staleness-banner"]'),
    ).toBeNull()
    expect(
      container!.querySelector('[data-testid="liver-result-fresh-badge"]'),
    ).not.toBeNull()

    // 7. Clicking comment tool while study module is active exits module cleanly so review panel is visible
    const commentBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="tool-comment-point-btn"]',
    )!
    await act(async () => {
      commentBtn.click()
    })
    await flushEffects(60)
    expect(
      container!.querySelector('[data-testid="liver-remnant-module-panel"]'),
    ).toBeNull()
    expect(switcherBtn?.textContent).toContain("通用阅片")

    // 7b. Re-enter & exit via `退出模块` button -> returns to "通用阅片", preserves slice, clears resection plane preview
    await act(async () => {
      switcherBtn!.click()
    })
    const liverOptionAgain = await waitForSelector<HTMLButtonElement>(
      container!,
      `[data-testid="study-module-option-${LIVER_REMNANT_AB_MODULE_ID}"]`,
    )
    await act(async () => {
      liverOptionAgain.click()
    })
    await waitForSelector(container!, '[data-testid="liver-remnant-module-panel"]')
    const exitBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="study-module-exit-btn"]',
    )!
    await act(async () => {
      exitBtn.click()
    })
    await flushEffects(60)
    expect(
      container!.querySelector('[data-testid="liver-remnant-module-panel"]'),
    ).toBeNull()
    expect(switcherBtn?.textContent).toContain("通用阅片")
    expect(
      container!.querySelector('[data-testid="slice-indicator"]')?.textContent,
    ).toBe(sliceBefore)
    expect(
      container!.querySelector('[data-resection-plane-preview="active"]'),
    ).toBeNull()
  }, 30_000)

  it("restores activeModuleId from B3 resume record and enforces readOnly mode while still inspecting persisted historical runs", async () => {
    const grid = makeGrid()
    const seedMock = createLiverCoreMockFetch(grid)
    const seedClient = createClient({
      baseUrl: "http://127.0.0.1:43192",
      token: "seed-token",
      workspaceId: WORKSPACE_ID,
      fetch: seedMock.fetch,
    })
    const seededRun = await runLiverRemnantAb(
      seedClient.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID }),
      {
        volumeRef: VOL_REF,
        wholeLiver: {
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["whole-liver"],
        },
        planA: {
          kind: "reference-mask",
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["couinaud-s2"],
        },
        planB: {
          kind: "plane",
          planeOriginLPS: [9.5, 0, 0],
          planeNormalLPS: [-1, 0, 0],
          remnantSide: "positive",
          frameId: FRAME_ID,
        },
        persist: true,
      },
    )

    // Now mount Studio in readOnly mode on v2 segmentation with resume record pointing at liver.remnant-ab
    const roMock = createLiverCoreMockFetch(grid, [seededRun])
    const roClient = createClient({
      baseUrl: "http://127.0.0.1:43193",
      token: "ro-token",
      workspaceId: WORKSPACE_ID,
      fetch: roMock.fetch,
    })

    const resumeRecord: WorkspaceResumeRecord = {
      schemaVersion: SCHEMA_VERSION,
      workspaceId: WORKSPACE_ID,
      actorId: "clinician-ro",
      projectId: PROJECT_ID,
      volumeRef: VOL_REF,
      segmentationRef: { id: SEG_ID, revision: 2 },
      draftId: null,
      draftHeadRevision: null,
      draftStatus: null,
      activeModuleId: LIVER_REMNANT_AB_MODULE_ID,
      viewportState: null,
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
      latestSegmentationRevision: 2,
      revisionStale: false,
      updatedAt: NOW,
    }

    await act(async () => {
      root!.render(
        <StudyWorkspaceView
          client={roClient}
          workspaceId={WORKSPACE_ID}
          study={makeStudy(grid, 2)}
          sliceIndex={3}
          activeDraftId={null}
          readOnly
          initialResumeRecord={resumeRecord}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("read-only")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })

    // Automatically restored module without "missing module" warning!
    await waitForSelector(container!, '[data-testid="liver-remnant-module-panel"]')
    expect(
      container!.querySelector('[data-testid="resume-missing-module-notice"]'),
    ).toBeNull()
    expect(
      container!.querySelector('[data-testid="liver-module-readonly-notice"]'),
    ).not.toBeNull()

    // Historical @1 run loaded & inspectable in read-only mode, writes disabled!
    await waitForSelector(container!, '[data-testid="liver-module-result-card"]')
    expect(
      container!.querySelector<HTMLButtonElement>('[data-testid="liver-module-run-btn"]')
        ?.disabled,
    ).toBe(true)

    const staleBanner = await waitForSelector(
      container!,
      '[data-testid="study-module-staleness-banner"]',
    )
    expect(staleBanner).not.toBeNull()
    expect(
      container!.querySelector<HTMLButtonElement>('[data-testid="study-module-recompute-btn"]')
        ?.disabled,
    ).toBe(true)
  }, 20_000)

  it("isolates cross-study state on Study A -> Study B switch (zero stale result/banner/plane bleed)", async () => {
    const grid = makeGrid()
    const seedMock = createLiverCoreMockFetch(grid)
    const seedClient = createClient({
      baseUrl: "http://127.0.0.1:43194",
      token: "seed-token",
      workspaceId: WORKSPACE_ID,
      fetch: seedMock.fetch,
    })
    const studyARun = await runLiverRemnantAb(
      seedClient.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID }),
      {
        volumeRef: VOL_REF,
        wholeLiver: {
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["whole-liver"],
        },
        planA: {
          kind: "reference-mask",
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["couinaud-s2"],
        },
        planB: {
          kind: "plane",
          planeOriginLPS: [9.5, 0, 0],
          planeNormalLPS: [-1, 0, 0],
          remnantSide: "positive",
          frameId: FRAME_ID,
        },
        persist: true,
      },
    )

    const mock = createLiverCoreMockFetch(grid, [studyARun])
    const client = createClient({
      baseUrl: "http://127.0.0.1:43195",
      token: "switch-token",
      workspaceId: WORKSPACE_ID,
      fetch: mock.fetch,
    })

    const studyA = makeStudy(grid, 2)
    const studyB: StudioStudyItem = {
      ...makeStudy(grid, 1),
      key: "proj-d1-b:vol-d1-ct-b@1",
      projectId: "proj-d1-b",
      projectName: "Study B Project",
      name: "Study B CT",
      volumeRef: { id: "vol-d1-ct-b", revision: 1 },
      segmentations: [],
      drafts: [],
    }

    const resumeForModule = (st: StudioStudyItem): WorkspaceResumeRecord => ({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: WORKSPACE_ID,
      actorId: "clinician-switch",
      projectId: st.projectId,
      volumeRef: st.volumeRef,
      segmentationRef: st.segmentations[0]?.ref ?? null,
      draftId: null,
      draftHeadRevision: null,
      draftStatus: null,
      activeModuleId: LIVER_REMNANT_AB_MODULE_ID,
      viewportState: null,
      linkedMeshRefs: [],
      linkedMeasurementRefs: [],
      latestSegmentationRevision: st.segmentations[0]?.ref.revision ?? null,
      revisionStale: false,
      updatedAt: NOW,
    })

    const renderStudy = async (st: StudioStudyItem) => {
      await act(async () => {
        root!.render(
          <StudyWorkspaceView
            client={client}
            workspaceId={WORKSPACE_ID}
            study={st}
            sliceIndex={4}
            activeDraftId={null}
            initialResumeRecord={resumeForModule(st)}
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
    }

    // Mount Study A -> shows Study A's persisted @1 run + staleness banner (@1 -> @2)
    await renderStudy(studyA)
    await waitForSelector(container!, '[data-testid="liver-module-result-card"]')
    await waitForSelector(container!, '[data-testid="study-module-staleness-banner"]')

    // Switch to Study B -> Study A's run, staleness banner, and plane preview are cleanly gone!
    await renderStudy(studyB)
    await flushEffects(100)
    expect(
      container!.querySelector('[data-testid="liver-module-result-card"]'),
    ).toBeNull()
    expect(
      container!.querySelector('[data-testid="study-module-staleness-banner"]'),
    ).toBeNull()
  }, 20_000)

  it("respects B3 pinned @1 WYSIWYG, uses edited form on Swap A/B instead of stale @1 record, and aborts in-flight runs cleanly on unmount", async () => {
    const grid = makeGrid()
    const seedMock = createLiverCoreMockFetch(grid)
    const seedClient = createClient({
      baseUrl: "http://127.0.0.1:43196",
      token: "wysiwyg-seed",
      workspaceId: WORKSPACE_ID,
      fetch: seedMock.fetch,
    })
    const staleV1Run = await runLiverRemnantAb(
      seedClient.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID }),
      {
        volumeRef: VOL_REF,
        wholeLiver: {
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["whole-liver"],
        },
        planA: {
          kind: "reference-mask",
          segmentation: { id: SEG_ID, revision: 1 },
          segmentIds: ["couinaud-s2"],
        },
        planB: {
          kind: "plane",
          planeOriginLPS: [9.5, 0, 0],
          planeNormalLPS: [-1, 0, 0],
          remnantSide: "positive",
          frameId: FRAME_ID,
        },
        persist: true,
      },
    )

    // 1. Pinned @1 WYSIWYG when study.segmentations & currentHeads are already at @2
    const mock = createLiverCoreMockFetch(grid, [staleV1Run])
    const client = createClient({
      baseUrl: "http://127.0.0.1:43197",
      token: "wysiwyg-token",
      workspaceId: WORKSPACE_ID,
      fetch: mock.fetch,
    })

    const completedRuns: LiverRemnantAbRunRecord[] = []
    await act(async () => {
      root!.render(
        <LiverRemnantModulePanel
          client={client}
          workspaceId={WORKSPACE_ID}
          study={makeStudy(grid, 2)}
          activeSegmentationRef={{ id: SEG_ID, revision: 1 }}
          crosshairVoxel={[8, 6, 4]}
          readOnly={false}
          currentHeads={{ [SEG_ID]: { id: SEG_ID, revision: 2 } }}
          onResectionPlanePreviewChange={() => {}}
          onStalenessStateChange={() => {}}
          onRunCompleted={(rec) => completedRuns.push(rec)}
        />,
      )
    })

    const panelV1 = await waitForSelector(
      container!,
      '[data-testid="liver-remnant-module-panel"]',
    )
    // Must stay pinned on @1 WYSIWYG, NOT silently jump to @2!
    expect(panelV1.getAttribute("data-effective-seg-ref")).toBe(`${SEG_ID}@1`)

    // 2. Now switch activeSegmentationRef to @2 while selectedRun is still stale @1, edit remnantSide -> negative, and click Swap A/B
    await act(async () => {
      root!.render(
        <LiverRemnantModulePanel
          client={client}
          workspaceId={WORKSPACE_ID}
          study={makeStudy(grid, 2)}
          activeSegmentationRef={{ id: SEG_ID, revision: 2 }}
          crosshairVoxel={[8, 6, 4]}
          readOnly={false}
          currentHeads={{ [SEG_ID]: { id: SEG_ID, revision: 2 } }}
          onResectionPlanePreviewChange={() => {}}
          onStalenessStateChange={() => {}}
          onRunCompleted={(rec) => completedRuns.push(rec)}
        />,
      )
    })
    await waitForSelector(container!, '[data-testid="liver-module-result-card"]')
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="liver-plane-side-negative"]')!
        .click()
    })
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="liver-module-swap-btn"]')!
        .click()
    })
    await flushEffects(150)

    expect(completedRuns.length).toBeGreaterThanOrEqual(1)
    const latestRun = completedRuns[completedRuns.length - 1]
    // Executed on @2 (active seg) with edited remnantSide = "negative" (NOT stale @1)!
    expect(latestRun.roleBindings[0]?.segmentation).toEqual({
      id: SEG_ID,
      revision: 2,
    })
    expect(latestRun.parameters.planA.kind).toBe("plane")
    if (latestRun.parameters.planA.kind === "plane") {
      expect(latestRun.parameters.planA.remnantSide).toBe("negative")
    }

    // 3. Unmounting during an in-flight run aborts its AbortSignal cleanly with zero React warnings
    let capturedAbortSignal: AbortSignal | undefined
    const hangingFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.includes("/v1/operations/spatial.volume")) {
        capturedAbortSignal = init?.signal ?? undefined
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"))
          })
        })
      }
      return mock.fetch(input, init)
    }
    const hangClient = createClient({
      baseUrl: "http://127.0.0.1:43198",
      token: "abort-token",
      workspaceId: WORKSPACE_ID,
      fetch: hangingFetch,
    })

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await act(async () => {
        root!.render(
          <LiverRemnantModulePanel
            client={hangClient}
            workspaceId={WORKSPACE_ID}
            study={makeStudy(grid, 2)}
            activeSegmentationRef={{ id: SEG_ID, revision: 2 }}
            crosshairVoxel={[8, 6, 4]}
            readOnly={false}
            currentHeads={{ [SEG_ID]: { id: SEG_ID, revision: 2 } }}
            onResectionPlanePreviewChange={() => {}}
            onStalenessStateChange={() => {}}
          />,
        )
      })
      await flushEffects(40)
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-testid="liver-module-run-btn"]')!
          .click()
      })
      await flushEffects(60)
      expect(capturedAbortSignal).toBeDefined()
      expect(capturedAbortSignal?.aborted).toBe(false)

      await act(async () => {
        root!.unmount()
        root = null
      })
      await flushEffects(40)
      expect(capturedAbortSignal?.aborted).toBe(true)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  }, 20_000)
})
