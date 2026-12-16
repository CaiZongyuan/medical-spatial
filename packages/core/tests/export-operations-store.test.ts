import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  CtVolumePayloadSchema,
  EXPORT_DICOM_SEG_MEDIA_TYPE,
  EXPORT_MANIFEST_JSON_MEDIA_TYPE,
  EXPORT_MESH_FORMAT_ID,
  EXPORT_NIFTI_FORMAT_ID,
  EXPORT_NIFTI_GZ_MEDIA_TYPE,
  EXPORT_NON_CLINICAL_NOTICE,
  EXPORT_SEG_FORMAT_ID,
  MeshPayloadSchema,
  NiftiVolumePayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
  SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
  SPATIAL_RECONSTRUCT_ISOVALUE,
  SURFACE_VTP_MEDIA_TYPE,
  SegmentationPayloadSchema,
  type WorkerExportMeshPayload,
  type WorkerExportNiftiPayload,
  type WorkerExportSegPayload,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  type ExportWorkerAdapter,
  OperationRegistry,
  type StoreFaultHooks,
  WorkspaceStore,
  computeExportApprovalStatus,
  registerDefaultCoreOperations,
} from "../src/index.js"

const EXPORTER_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "researcher-ms52",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms52-store"],
  allowedProjects: ["proj-a"],
  permissions: [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
  ],
}

const WRITER_NO_EXPORT_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "writer-no-export",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms52-store"],
  allowedProjects: ["proj-a"],
  permissions: [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    SERVICE_PERMISSIONS.ASSET_READ,
  ],
}

const READONLY_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "viewer-ms52",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms52-store"],
  allowedProjects: ["proj-a"],
  permissions: [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ASSET_READ,
  ],
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function makeGrid(options?: { shearXy?: number; frameId?: string; dicomForUid?: string }) {
  const shear = options?.shearXy ?? 0
  return {
    schemaVersion: 1 as const,
    spatial: {
      kind: "patient" as const,
      frameId: options?.frameId ?? "frame-ms52-core",
      ...(options?.dicomForUid ? { dicomFrameOfReferenceUID: options.dicomForUid } : {}),
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [12, 10, 4] as [number, number, number],
    voxelToWorld: [
      1, shear, 0, -10,
      0, 1, 0, -20,
      0, 0, 2, 100,
      0, 0, 0, 1,
    ] as [
      number, number, number, number,
      number, number, number, number,
      number, number, number, number,
      number, number, number, number,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function makeEmptyCheckpointManifest(grid: ReturnType<typeof makeGrid>, segNum: number, label: string) {
  return {
    schemaVersion: 1 as const,
    encodingVersion: 1 as const,
    codec: "zstd" as const,
    compressionLevel: 1 as const,
    chunkDepthZ: 8 as const,
    bitOrder: "little" as const,
    rowPaddingZero: true as const,
    segmentNumber: segNum,
    segmentLabel: label,
    referenceGrid: grid,
    empty: true,
    bboxXYZ: null,
    localDimsXYZ: [0, 0, 0] as [number, number, number],
    rowStrideBytes: 0,
    voxelCount: 0,
    payloadByteLength: 0,
    indexByteLength: 0,
    payloadSha256: null,
    logicalMaskSha256: sha256Hex(`empty-${segNum}`),
    chunks: [],
  }
}

function seedCtAndSegmentation(
  store: WorkspaceStore,
  options: {
    projectId: string
    volId: string
    segId: string
    sourceVolumeKind?: "dicom-ct" | "nifti"
    shearXy?: number
    revisionCount?: number
  },
) {
  const forUid = "2.25.52000000000000000000000000001"
  const grid = makeGrid({
    shearXy: options.shearXy,
    dicomForUid: options.sourceVolumeKind === "nifti" ? undefined : forUid,
  })
  const volBytes = new Uint8Array(12 * 10 * 4 * 2)
  const volSha = sha256Hex(volBytes)

  const arrayDescriptor = {
    schemaVersion: 1 as const,
    dtype: "int16" as const,
    endianness: "little" as const,
    storageOrder: "x-fastest" as const,
    memoryOrder: "zyx" as const,
    shapeZYX: [4, 10, 12] as [number, number, number],
    byteOffset: 0,
    byteLength: volBytes.byteLength,
  }

  const volRes = store.putArtifact({
    projectId: options.projectId,
    artifactId: options.volId,
    kind: "volume",
    name: `Volume ${options.volId}`,
    actorId: "researcher-ms52",
    idempotencyKey: `seed-vol-${options.projectId}-${options.volId}`,
    operationName: options.sourceVolumeKind === "nifti" ? "nifti.importVolume" : "study.import",
    bytes: volBytes,
    mediaType: "application/octet-stream",
    spatial: grid.spatial,
    payload:
      options.sourceVolumeKind === "nifti"
        ? NiftiVolumePayloadSchema.parse({
            schemaVersion: 1,
            kind: "volume",
            sourceFormat: "nifti",
            localFrameId: "frame-ms52-core",
            grid,
            regularGrid: grid,
            arrayDescriptor,
            computeAssetId: `asset-${volSha}`,
            rawAssetId: `asset-${volSha}`,
            rawBinarySha256: volSha,
            rescaleSlope: 1,
            rescaleIntercept: 0,
            rawValueRange: { min: 0, max: 0 },
            scaledValueRange: { min: 0, max: 0 },
            fovBoundsLPS: { minLPS: [-10, -20, 100], maxLPS: [1, -11, 106] },
            calibration: {
              schemaVersion: 1,
              formatVersion: "nifti-1",
              compressed: true,
              endianness: "little",
              dimensionsXYZ: [12, 10, 4],
              pixdimMm: [1, 1, 2],
              qfac: 1,
              spatialUnitCode: 2,
              spatialUnit: "mm",
              unitScaleToMm: 1,
              rawDatatypeCode: 4,
              rawDatatype: "int16",
              storedDtype: "int16",
              bitpix: 16,
              voxOffset: 352,
              sclSlope: 1,
              sclIntercept: 0,
              headerSclSlope: 1,
              headerSclIntercept: 0,
              scalingApplied: false,
              qformCode: 1,
              sformCode: 1,
              selectedTransform: "sform",
              selectionRule: "sform_preferred_consistent_with_qform",
              qformLps: grid.voxelToWorld,
              sformLps: grid.voxelToWorld,
              voxelToWorld: grid.voxelToWorld,
              voxelToWorldRas: grid.voxelToWorld,
              linearDetLps: 2,
              handednessLps: "right-handed",
              transformMaxDeltaMm: 0,
              transformToleranceMm: 1e-3,
              sourceFileName: "vol.nii.gz",
              rawFileSha256: volSha,
              rawFileByteLength: volBytes.byteLength,
            },
          })
        : CtVolumePayloadSchema.parse({
            schemaVersion: 1,
            kind: "volume",
            modality: "CT",
            studyRef: { id: options.volId, revision: 1 },
            studyInstanceUid: "2.25.52000000000000000000000000010",
            seriesInstanceUid: "2.25.52000000000000000000000000011",
            frameOfReferenceUid: forUid,
            transferSyntaxUid: "1.2.840.10008.1.2.1",
            grid,
            regularGrid: grid,
            arrayDescriptor,
            computeAssetId: `asset-${volSha}`,
            ctRawBinarySha256: volSha,
            sourceSeriesDigestSha256: volSha,
            rescaleSlope: 1,
            rescaleIntercept: 0,
            rescaleUniform: true,
            displayWindowLevelAppliedToRawSamples: false,
            intensityUnit: "HU",
            huRange: { min: 0, max: 0 },
            physicalSliceSpacingMm: 2,
            sliceThicknessTagMm: 2,
            instanceNumberOrderRelativeToNormal: "ascending",
            fovComparison: {
              originalFovBoundsLPS: { minLPS: [-10, -20, 100], maxLPS: [1, -11, 106] },
              reconstructedFovBoundsLPS: { minLPS: [-10, -20, 100], maxLPS: [1, -11, 106] },
              maxBoundsDiffMm: 0,
              extentMmXYZ: [11, 9, 6],
              matchesOriginalFov: true,
            },
            sliceRescale: [0, 1, 2, 3].map((z) => ({
              zIndex: z,
              sopInstanceUid: `2.25.52000000000000000000000001${z}`,
              instanceNumber: z + 1,
              imagePositionPatient: [-10, -20, 100 + z * 2] as [number, number, number],
              slope: 1,
              intercept: 0,
              rawAssetId: `asset-${volSha}`,
              sourceSha256: volSha,
              sourceByteLength: 240,
              sourceFileName: `slice_${z}.dcm`,
            })),
          }),
  })

  const segCount = options.revisionCount ?? 1
  const segRefs: Array<{ id: string; revision: number }> = []
  for (let r = 1; r <= segCount; r += 1) {
    const segPayload = SegmentationPayloadSchema.parse({
      schemaVersion: 1,
      kind: "segmentation",
      sourceFormat: options.sourceVolumeKind === "nifti" ? "nifti" : "dicom-seg",
      targetVolume: { id: volRes.revision.id, revision: volRes.revision.revision },
      grid,
      regularGrid: grid,
      overlapPolicy: "allow-overlap",
      approvedHead: null,
      referenceStatus: "unapproved-reference",
      sourceSeg: null,
      segmentCount: 2,
      segments: [
        {
          segmentId: "seg-1-liver",
          segmentNumber: 1,
          label: "Liver",
          voxelCount: 0,
          volumeMm3: 0,
          volumeMl: 0,
          bboxIjk: null,
          nonEmptySlices: [],
          nonEmptySliceCount: 0,
          referencedFrameCount: 0,
          zeroFilledSliceCount: 4,
          sliceDigestsSha256: [],
          logicalMaskSha256: sha256Hex(`empty-1-r${r}`),
          objectDigestSha256: sha256Hex(`obj-1-r${r}`),
          checkpointAssetId: null,
          checkpointAsset: null,
          checkpointIndex: makeEmptyCheckpointManifest(grid, 1, "Liver"),
          sourceFrameCount: 0,
          sourceSopReferences: [],
        },
        {
          segmentId: "seg-2-tumor",
          segmentNumber: 2,
          label: "Tumor_1",
          voxelCount: 0,
          volumeMm3: 0,
          volumeMl: 0,
          bboxIjk: null,
          nonEmptySlices: [],
          nonEmptySliceCount: 0,
          referencedFrameCount: 0,
          zeroFilledSliceCount: 4,
          sliceDigestsSha256: [],
          logicalMaskSha256: sha256Hex(`empty-2-r${r}`),
          objectDigestSha256: sha256Hex(`obj-2-r${r}`),
          checkpointAssetId: null,
          checkpointAsset: null,
          checkpointIndex: makeEmptyCheckpointManifest(grid, 2, "Tumor_1"),
          sourceFrameCount: 0,
          sourceSopReferences: [],
        },
      ],
      overlapSummary: [],
      contentDigestSha256: sha256Hex(`content-r${r}`),
      segmentationLogicalDigestSha256: sha256Hex(`logical-r${r}`),
    })
    const segRes = store.putArtifact({
      projectId: options.projectId,
      artifactId: options.segId,
      kind: "segmentation",
      name: `Segmentation ${options.segId}`,
      actorId: "researcher-ms52",
      idempotencyKey: `seed-seg-${options.projectId}-${options.segId}-r${r}`,
      operationName: "segmentation.import",
      bytes: new TextEncoder().encode(`seg-${options.segId}-r${r}`),
      mediaType: "application/json",
      parentRevision: r > 1 ? r - 1 : null,
      spatial: grid.spatial,
      payload: segPayload,
    })
    segRefs.push({ id: segRes.revision.id, revision: segRes.revision.revision })
  }

  return { grid, volRef: { id: volRes.revision.id, revision: volRes.revision.revision }, segRefs }
}

function seedMesh(
  store: WorkspaceStore,
  options: {
    projectId: string
    meshId: string
    segRef: { id: string; revision: number }
    segmentId: string
    meshRole: "formal" | "preview"
    includeVtp?: boolean
    isEmpty?: boolean
  },
) {
  const grid = makeGrid()
  const vtpBytes = new TextEncoder().encode("<VTKFile type='PolyData'/>")
  const vtpSha = sha256Hex(vtpBytes)
  const isEmpty = options.isEmpty ?? false
  const includeVtp = options.includeVtp ?? true

  const res = store.putArtifact({
    projectId: options.projectId,
    artifactId: options.meshId,
    kind: "mesh",
    name: `Mesh ${options.meshId}`,
    actorId: "researcher-ms52",
    idempotencyKey: `seed-mesh-${options.projectId}-${options.meshId}`,
    operationName: "spatial.reconstruct",
    bytes: vtpBytes,
    mediaType: SURFACE_VTP_MEDIA_TYPE,
    spatial: grid.spatial,
    payload: MeshPayloadSchema.parse({
      schemaVersion: 1,
      kind: "mesh",
      meshRole: options.meshRole,
      sourceSegmentation: options.segRef,
      sourceSegmentationContentSha256: sha256Hex("seg-content"),
      sourceSegmentationLogicalDigestSha256: sha256Hex("seg-logical"),
      sourceLogicalMaskSha256: sha256Hex("mask-logical"),
      segmentId: options.segmentId,
      segmentNumber: 1,
      label: "Liver",
      frameId: grid.spatial.frameId,
      unit: "mm",
      coordinateSystem: "LPS",
      grid,
      algorithmId: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
      algorithmVersion: SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
      vtkVersion: "9.7.2",
      isovalue: SPATIAL_RECONSTRUCT_ISOVALUE,
      boundaryPadVoxels: SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
      parameters: {
        smoothingIterations: 0,
        smoothingPassBand: 0.1,
        decimationTargetReduction: 0,
      },
      cacheKeySha256: sha256Hex(`cache-${options.meshId}`),
      isEmpty,
      vertexCount: isEmpty ? 0 : 12,
      triangleCount: isEmpty ? 0 : 20,
      rawDegenerateTriangleCount: 0,
      degenerateTriangleCount: 0,
      boundsLPS: isEmpty ? null : [-10, 0, -20, -10, 100, 106],
      cropGeometry: null,
      surfaceAreaMm2: isEmpty ? 0 : 120,
      meshEnclosedVolumeMm3: isEmpty ? 0 : 100,
      sourceMaskVoxelCount: isEmpty ? 0 : 50,
      sourceMaskVolumeMm3: isEmpty ? 0 : 100,
      sourceMaskVolumeMl: isEmpty ? 0 : 0.1,
      volumeMeasurementNote: "Mask voxel volume is authoritative.",
      surfaceSha256: sha256Hex(`surf-${options.meshId}`),
      vtpAssetRef: includeVtp
        ? {
            assetId: `asset-${vtpSha}`,
            sha256: vtpSha,
            mediaType: SURFACE_VTP_MEDIA_TYPE,
            byteLength: vtpBytes.byteLength,
          }
        : null,
      binaryGeometryAssetRef: null,
      jobId: "job-seed-mesh",
      computedAt: "2026-12-16T00:00:00.000Z",
    }),
  })
  return { id: res.revision.id, revision: res.revision.revision }
}

function createFakeExportWorker(counter: { calls: number }): ExportWorkerAdapter {
  return {
    async executeExportNifti(req: WorkerExportNiftiPayload) {
      counter.calls += 1
      const stagedFiles = []
      const manifestSegments = []
      for (const seg of req.segments) {
        const fileName = `seg-00${seg.segmentNumber}-${seg.segmentId}.nii.gz`
        // Reproduce NIfTI-1 80-byte descrip truncation for long exportIds on empty segments:
        // two empty segments produce byte-identical NIfTI payloads and identical SHA-256!
        const raw =
          seg.voxelCount === 0 && req.exportId.length >= 70
            ? new TextEncoder().encode(`fake-nifti:${req.exportId.slice(0, 74)}:empty`)
            : new TextEncoder().encode(`fake-nifti:${req.exportId}:${seg.segmentId}`)
        writeFileSync(join(req.outputDir, fileName), raw)
        const sha = sha256Hex(raw)
        stagedFiles.push({
          fileName,
          role: "nifti-segment-mask" as const,
          sha256: sha,
          byteLength: raw.byteLength,
          mediaType: EXPORT_NIFTI_GZ_MEDIA_TYPE,
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
        })
        manifestSegments.push({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          fileName,
          sha256: sha,
          byteLength: raw.byteLength,
          compression: req.compression,
          niftiVersion: req.niftiVersion,
          dtype: "uint8" as const,
          empty: seg.voxelCount === 0,
          voxelCount: seg.voxelCount,
          volumeMm3: seg.volumeMm3,
          volumeMl: seg.volumeMl,
          bboxIjk: seg.bboxIjk,
          nonEmptySliceCount: 0,
          nonEmptySlices: [],
          logicalMaskSha256: seg.logicalMaskSha256,
          objectDigestSha256: seg.objectDigestSha256,
          verifiedXorVoxels: 0 as const,
          verifiedCornerMaxDeltaMm: 0,
        })
      }
      const spatial = {
        coordinateSystem: "LPS" as const,
        niftiCoordinateSystem: "RAS+" as const,
        rasToLpsConversion: "diag(-1,-1,1,1)" as const,
        unit: "mm" as const,
        frameId: req.grid.spatial.frameId,
        dimensionsXYZ: req.grid.dimensionsXYZ,
        voxelToWorld: req.grid.voxelToWorld,
        voxelToWorldRas: req.grid.voxelToWorld,
        spacingMm: [1, 1, 2] as [number, number, number],
        hasShear: false,
        qformCode: 1,
        sformCode: 1,
        qformOmittedDueToShear: false,
      }
      const manifest = {
        schemaVersion: SCHEMA_VERSION,
        format: EXPORT_NIFTI_FORMAT_ID,
        exportId: req.exportId,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        sourceSegmentation: req.sourceSegmentation,
        sourceVolume: req.sourceVolume,
        approvalStatus: req.approvalStatus,
        spatial,
        overlapPolicy: "allow-overlap" as const,
        segmentCount: manifestSegments.length,
        segments: manifestSegments,
        overlapSummary: req.overlapSummary,
        provenance: req.provenance,
      }
      const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest))
      writeFileSync(join(req.outputDir, "label-manifest.json"), manifestBytes)
      const manifestSha = sha256Hex(manifestBytes)
      stagedFiles.push({
        fileName: "label-manifest.json",
        role: "nifti-label-manifest" as const,
        sha256: manifestSha,
        byteLength: manifestBytes.byteLength,
        mediaType: EXPORT_MANIFEST_JSON_MEDIA_TYPE,
      })
      return {
        ok: true as const,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok" as const,
          exportId: req.exportId,
          spatial,
          manifestFileName: "label-manifest.json",
          manifestSha256: manifestSha,
          manifestByteLength: manifestBytes.byteLength,
          manifest,
          stagedFiles,
        },
      }
    },

    async executeExportSeg(req: WorkerExportSegPayload) {
      counter.calls += 1
      const dcmBytes = new TextEncoder().encode(`fake-seg:${req.exportId}`)
      writeFileSync(join(req.outputDir, "segmentation.dcm"), dcmBytes)
      const dcmSha = sha256Hex(dcmBytes)
      const manifest = {
        schemaVersion: SCHEMA_VERSION,
        format: EXPORT_SEG_FORMAT_ID,
        exportId: req.exportId,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        sourceSegmentation: req.sourceSegmentation,
        sourceVolume: req.sourceVolume,
        approvalStatus: req.approvalStatus,
        dicom: {
          sopClassUid: "1.2.840.10008.5.1.4.1.1.66.4" as const,
          transferSyntaxUid: "1.2.840.10008.1.2.1" as const,
          segmentationType: "BINARY" as const,
          bitsAllocated: 1 as const,
          bitsStored: 1 as const,
          highBit: 0 as const,
          studyInstanceUid: req.targetCt.studyInstanceUid,
          seriesInstanceUid: "2.25.9999",
          sopInstanceUid: "2.25.9998",
          frameOfReferenceUid: req.targetCt.frameOfReferenceUid,
          referencedCtSeriesInstanceUid: req.targetCt.seriesInstanceUid,
          referencedCtInstanceCount: 1,
          rows: 10,
          columns: 12,
          numberOfFrames: 1,
          omitEmptyFrames: req.omitEmptyFrames,
          emptyFallbackFrame: true,
          seriesDescription: "Research Only SEG",
        },
        spatial: {
          coordinateSystem: "LPS" as const,
          unit: "mm" as const,
          frameId: req.targetCt.regularGrid.spatial.frameId,
          dicomFrameOfReferenceUID: req.targetCt.frameOfReferenceUid,
          regularGrid: req.targetCt.regularGrid,
          imageOrientationPatient: [1, 0, 0, 0, 1, 0],
          pixelSpacingMm: [1, 1] as [number, number],
          sliceSpacingMm: 2,
        },
        overlapPolicy: "allow-overlap" as const,
        segmentCount: req.segments.length,
        segments: req.segments.map((s, i) => ({
          segmentId: s.segmentId,
          sourceSegmentNumber: s.segmentNumber,
          exportedSegmentNumber: i + 1,
          label: s.label,
          recommendedDisplayCIELab: [40000, 40000, 40000] as [number, number, number],
          algorithmType: "MANUAL",
          segmentedPropertyCategory: {
            codeValue: "123037004",
            codingSchemeDesignator: "SCT",
            codeMeaning: "Anatomical Structure",
          },
          segmentedPropertyType: {
            codeValue: "85756007",
            codingSchemeDesignator: "SCT",
            codeMeaning: "Tissue",
          },
          empty: true,
          voxelCount: 0,
          volumeMm3: 0,
          volumeMl: 0,
          bboxIjk: null,
          nonEmptySliceCount: 0,
          nonEmptySlices: [],
          emittedFrameCount: i === 0 ? 1 : 0,
          zeroFilledSliceCount: i === 0 ? 3 : 4,
          logicalMaskSha256: s.logicalMaskSha256,
          objectDigestSha256: s.objectDigestSha256,
          verifiedXorVoxels: 0 as const,
        })),
        overlapSummary: req.overlapSummary,
        dicomFile: {
          fileName: "segmentation.dcm",
          sha256: dcmSha,
          byteLength: dcmBytes.byteLength,
          mediaType: EXPORT_DICOM_SEG_MEDIA_TYPE,
        },
        provenance: req.provenance,
      }
      const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest))
      writeFileSync(join(req.outputDir, "seg-manifest.json"), manifestBytes)
      const manifestSha = sha256Hex(manifestBytes)
      return {
        ok: true as const,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok" as const,
          exportId: req.exportId,
          dicomFileName: "segmentation.dcm",
          dicomSha256: dcmSha,
          dicomByteLength: dcmBytes.byteLength,
          manifestFileName: "seg-manifest.json",
          manifestSha256: manifestSha,
          manifestByteLength: manifestBytes.byteLength,
          manifest,
          stagedFiles: [
            {
              fileName: "segmentation.dcm",
              role: "dicom-binary-seg" as const,
              sha256: dcmSha,
              byteLength: dcmBytes.byteLength,
              mediaType: EXPORT_DICOM_SEG_MEDIA_TYPE,
            },
            {
              fileName: "seg-manifest.json",
              role: "dicom-seg-manifest" as const,
              sha256: manifestSha,
              byteLength: manifestBytes.byteLength,
              mediaType: EXPORT_MANIFEST_JSON_MEDIA_TYPE,
            },
          ],
        },
      }
    },

    async executeExportMesh(req: WorkerExportMeshPayload) {
      counter.calls += 1
      const vtpBytes = new TextEncoder().encode(`<VTKFile export="${req.exportId}"/>`)
      writeFileSync(join(req.outputDir, "surface.vtp"), vtpBytes)
      const vtpSha = sha256Hex(vtpBytes)
      const manifest = {
        schemaVersion: SCHEMA_VERSION,
        format: EXPORT_MESH_FORMAT_ID,
        exportId: req.exportId,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        sourceMesh: {
          ref: req.sourceMesh.ref,
          name: req.sourceMesh.name,
          meshRole: "formal" as const,
          contentSha256: req.sourceMesh.contentSha256,
          surfaceSha256: req.sourceMesh.surfaceSha256,
          cacheKeySha256: req.sourceMesh.cacheKeySha256,
        },
        sourceSegmentation: {
          ref: req.sourceSegmentation.ref,
          contentSha256: req.sourceSegmentation.contentSha256,
          logicalDigestSha256: req.sourceSegmentation.logicalDigestSha256,
          sourceLogicalMaskSha256: req.sourceSegmentation.sourceLogicalMaskSha256,
          segmentId: req.sourceSegmentation.segmentId,
          segmentNumber: req.sourceSegmentation.segmentNumber,
          label: req.sourceSegmentation.label,
        },
        approvalStatus: req.approvalStatus,
        spatial: {
          coordinateSystem: "LPS" as const,
          unit: "mm" as const,
          frameId: req.grid.spatial.frameId,
          boundsLPS: req.sourceMesh.expectedBoundsLPS,
          grid: req.grid,
        },
        algorithm: {
          algorithmId: req.sourceMesh.algorithmId,
          algorithmVersion: req.sourceMesh.algorithmVersion,
          vtkVersion: req.sourceMesh.vtkVersion,
          isovalue: req.sourceMesh.isovalue,
          boundaryPadVoxels: req.sourceMesh.boundaryPadVoxels,
        },
        simplification: {
          isSimplifiedOrSmoothed: false,
          parameters: req.sourceMesh.parameters,
          errorMeasurementMethod: "exact-zero-unsimplified" as const,
          maxSimplificationErrorMm: 0,
          meanSimplificationErrorMm: 0,
          rmsSimplificationErrorMm: 0,
          rawReferenceVertexCount: req.sourceMesh.expectedVertexCount,
          rawReferenceTriangleCount: req.sourceMesh.expectedTriangleCount,
          vertexReductionRatio: 0,
          triangleReductionRatio: 0,
          enclosedVolumeDeltaMm3: 0,
          enclosedVolumeRelativeErrorPct: 0,
          volumeMeasurementNote: req.sourceMesh.volumeMeasurementNote,
        },
        geometry: {
          vertexCount: req.sourceMesh.expectedVertexCount,
          triangleCount: req.sourceMesh.expectedTriangleCount,
          degenerateTriangleCount: 0 as const,
          surfaceAreaMm2: req.sourceMesh.surfaceAreaMm2,
          meshEnclosedVolumeMm3: req.sourceMesh.meshEnclosedVolumeMm3,
          sourceMaskVoxelCount: req.sourceMesh.sourceMaskVoxelCount,
          sourceMaskVolumeMm3: req.sourceMesh.sourceMaskVolumeMm3,
          sourceMaskVolumeMl: req.sourceMesh.sourceMaskVolumeMl,
          verifiedBoundsMaxDeltaMm: 0,
        },
        vtpFile: {
          fileName: "surface.vtp",
          sha256: vtpSha,
          byteLength: vtpBytes.byteLength,
          mediaType: SURFACE_VTP_MEDIA_TYPE,
          embeddedFieldDataKeys: ["ms_coordinate_system", "ms_unit"],
        },
        provenance: req.provenance,
      }
      const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest))
      writeFileSync(join(req.outputDir, "surface-manifest.json"), manifestBytes)
      const manifestSha = sha256Hex(manifestBytes)
      return {
        ok: true as const,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok" as const,
          exportId: req.exportId,
          vtpFileName: "surface.vtp",
          vtpSha256: vtpSha,
          vtpByteLength: vtpBytes.byteLength,
          manifestFileName: "surface-manifest.json",
          manifestSha256: manifestSha,
          manifestByteLength: manifestBytes.byteLength,
          manifest,
          stagedFiles: [
            {
              fileName: "surface.vtp",
              role: "formal-surface-vtp" as const,
              sha256: vtpSha,
              byteLength: vtpBytes.byteLength,
              mediaType: SURFACE_VTP_MEDIA_TYPE,
              segmentId: req.sourceSegmentation.segmentId,
              segmentNumber: req.sourceSegmentation.segmentNumber,
            },
            {
              fileName: "surface-manifest.json",
              role: "formal-surface-manifest" as const,
              sha256: manifestSha,
              byteLength: manifestBytes.byteLength,
              mediaType: EXPORT_MANIFEST_JSON_MEDIA_TYPE,
            },
          ],
        },
      }
    },
  }
}

async function waitForJobTerminal(store: WorkspaceStore, jobId: string) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const job = store.getJob(jobId)
    if (
      job &&
      (job.status === "succeeded" ||
        job.status === "failed" ||
        job.status === "cancelled")
    ) {
      return job
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for job ${jobId}`)
}

function listPublishedExports(store: WorkspaceStore): string[] {
  if (!existsSync(store.paths.exportsDir)) return []
  return readdirSync(store.paths.exportsDir).filter(
    (name) => name !== "_index" && !name.startsWith(".tmp-"),
  )
}

describe("MS-52 Export Operations — D03 Auth-Before-Idempotency, Memory Budget, and Fail-Before-Publish Atomicity", () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
  })

  function setupTestEnv(options?: {
    resourceBudget?: { maxWorkerBytes: number; reservedInteractiveBytes: number }
    faults?: StoreFaultHooks
  }) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms52-core-ws-"))
    const store = WorkspaceStore.open({ workspaceDir: wsDir, workspaceId: "ws-ms52-store" })
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })

    const counter = { calls: 0 }
    let activeFaults: StoreFaultHooks | undefined = options?.faults
    const fakeWorker = createFakeExportWorker(counter)
    const registry = new OperationRegistry({
      resolveStore: () => store,
      listWorkspaceIds: () => [store.workspaceId],
    })
    registerDefaultCoreOperations(registry, {
      workerAdapter: {
        executeProbeCompute: async () => {
          throw new Error("unused")
        },
        ...fakeWorker,
      },
      resourceBudget: options?.resourceBudget,
      getFaultHooks: () => activeFaults,
    })

    cleanups.push(() => {
      store.close()
      rmSync(wsDir, { recursive: true, force: true })
    })

    return {
      store,
      registry,
      counter,
      setFaults: (f: StoreFaultHooks | undefined) => {
        activeFaults = f
      },
    }
  }

  it("enforces D03 Auth-Before-Idempotency for missing artifact.export, cross-project refs, restricted allowedSegments, and mid-job revocation", async () => {
    const { store, registry, counter } = setupTestEnv()
    const { segRefs } = seedCtAndSegmentation(store, {
      projectId: "proj-a",
      volId: "vol-a",
      segId: "seg-a",
      revisionCount: 2,
    })
    const { segRefs: foreignSegRefs } = seedCtAndSegmentation(store, {
      projectId: "proj-b",
      volId: "vol-b",
      segId: "seg-b",
    })
    const formalMesh = seedMesh(store, {
      projectId: "proj-a",
      meshId: "mesh-a",
      segRef: segRefs[1],
      segmentId: "seg-2-tumor",
      meshRole: "formal",
    })

    // 1. Writer WITHOUT artifact.export and read-only viewer MUST fail PERMISSION_DENIED before idempotency & with zero published exports
    for (const unauthPrincipal of [WRITER_NO_EXPORT_PRINCIPAL, READONLY_PRINCIPAL]) {
      await expect(
        registry.execute({
          operationId: "export.nifti",
          principal: unauthPrincipal,
          workspaceId: "ws-ms52-store",
          projectId: "proj-a",
          idempotencyKey: "k-unauth-nifti",
          input: { segmentation: segRefs[1] },
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      await expect(
        registry.execute({
          operationId: "export.seg",
          principal: unauthPrincipal,
          workspaceId: "ws-ms52-store",
          projectId: "proj-a",
          idempotencyKey: "k-unauth-seg",
          input: { segmentation: segRefs[1] },
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      await expect(
        registry.execute({
          operationId: "export.mesh",
          principal: unauthPrincipal,
          workspaceId: "ws-ms52-store",
          projectId: "proj-a",
          idempotencyKey: "k-unauth-mesh",
          input: { mesh: formalMesh },
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
    }
    expect(counter.calls).toBe(0)
    expect(listPublishedExports(store)).toEqual([])

    // 2. Commit a valid NIfTI export with EXPORTER_PRINCIPAL (includes both seg-1-liver and seg-2-tumor)
    const validRes = await registry.execute({
      operationId: "export.nifti",
      principal: EXPORTER_PRINCIPAL,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      idempotencyKey: "k-valid-nifti",
      input: { segmentation: segRefs[0], exportId: "exp-hist-r1" },
    })
    expect(validRes.kind).toBe("job")
    const doneJob = await waitForJobTerminal(store, validRes.kind === "job" ? validRes.job.jobId : "")
    expect(doneJob.status).toBe("succeeded")
    expect(listPublishedExports(store)).toEqual(["exp-hist-r1"])

    // Verify historical flag recorded cleanly without modifying input seg@1 or seg@2
    const inspected = await registry.execute({
      operationId: "export.inspect",
      principal: EXPORTER_PRINCIPAL,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      input: { exportId: "exp-hist-r1" },
    })
    expect(inspected.kind).toBe("sync")
    const inspectedData = (inspected.kind === "sync" ? inspected.response.data : null) as {
      approvalStatus: { isHistorical: boolean; latestRevision: number; approvedHead: null }
    }
    expect(inspectedData.approvalStatus.isHistorical).toBe(true)
    expect(inspectedData.approvalStatus.latestRevision).toBe(2)
    expect(inspectedData.approvalStatus.approvedHead).toBeNull()

    // 3. Cross-project segmentation ref reusing an already-committed idempotencyKey -> PERMISSION_DENIED (NOT IDEMPOTENCY_CONFLICT!)
    await expect(
      registry.execute({
        operationId: "export.nifti",
        principal: EXPORTER_PRINCIPAL,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-valid-nifti",
        input: { segmentation: foreignSegRefs[0] },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4. Restricted principal.allowedSegments:
    const liverOnlyPrincipal = {
      ...EXPORTER_PRINCIPAL,
      allowedSegments: ["seg-1-liver"],
    } as AuthPrincipal

    // 4a. Replaying SAME idempotencyKey for whole segmentation (contains seg-2-tumor!) -> PERMISSION_DENIED BEFORE idempotency replay!
    await expect(
      registry.execute({
        operationId: "export.nifti",
        principal: liverOnlyPrincipal,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-valid-nifti",
        input: { segmentation: segRefs[0], exportId: "exp-hist-r1" },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4b. Explicitly requesting unauthorized segment -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "export.seg",
        principal: liverOnlyPrincipal,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-seg-unauth",
        input: { segmentation: segRefs[1], segmentIds: ["seg-2-tumor"] },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4c. Exporting mesh of unauthorized segment -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "export.mesh",
        principal: liverOnlyPrincipal,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-mesh-unauth",
        input: { mesh: formalMesh },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4d. Inspecting an existing export containing unauthorized segment -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "export.inspect",
        principal: liverOnlyPrincipal,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        input: { exportId: "exp-hist-r1" },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4e. Exporting ONLY the authorized segment subset -> SUCCEEDS!
    const subsetRes = await registry.execute({
      operationId: "export.nifti",
      principal: liverOnlyPrincipal,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      idempotencyKey: "k-subset-liver",
      input: { segmentation: segRefs[1], segmentIds: ["seg-1-liver"], exportId: "exp-liver-only" },
    })
    expect(subsetRes.kind).toBe("job")
    const subsetJob = await waitForJobTerminal(store, subsetRes.kind === "job" ? subsetRes.job.jobId : "")
    expect(subsetJob.status).toBe("succeeded")

    // 5. Mid-job revocation (assertPublishAuthorized throws at publish) -> job fails with PERMISSION_DENIED & ZERO files published!
    const revokedRes = await registry.execute({
      operationId: "export.nifti",
      principal: EXPORTER_PRINCIPAL,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      idempotencyKey: "k-revoked-midjob",
      input: { segmentation: segRefs[1], exportId: "exp-should-not-publish" },
      assertPublishAuthorized: () => {
        throw new CoreStoreError("PERMISSION_DENIED", "Export token revoked mid-job.")
      },
    })
    expect(revokedRes.kind).toBe("job")
    const revokedJob = await waitForJobTerminal(store, revokedRes.kind === "job" ? revokedRes.job.jobId : "")
    expect(revokedJob.status).toBe("failed")
    expect(revokedJob.error?.code).toBe("PERMISSION_DENIED")
    expect(listPublishedExports(store)).not.toContain("exp-should-not-publish")
  })

  it("enforces pre-allocation memory budget (LIMIT_EXCEEDED) BEFORE calling worker and fails-before-publish on unsupported formats & fault injection", async () => {
    // 1. Tight memory budget -> LIMIT_EXCEEDED synchronously BEFORE enqueuing / calling worker!
    const tight = setupTestEnv({
      resourceBudget: { maxWorkerBytes: 128_000, reservedInteractiveBytes: 64_000 },
    })
    const { segRefs: tightSegs } = seedCtAndSegmentation(tight.store, {
      projectId: "proj-a",
      volId: "vol-tight",
      segId: "seg-tight",
    })
    await expect(
      tight.registry.execute({
        operationId: "export.nifti",
        principal: EXPORTER_PRINCIPAL,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-tight-budget",
        input: { segmentation: tightSegs[0] },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })
    expect(tight.counter.calls).toBe(0)
    expect(listPublishedExports(tight.store)).toEqual([])

    // 2. Format & spatial preconditions + fault injection -> ZERO published exports, input revisions untouched!
    const env = setupTestEnv()
    const { segRefs: niftiSegs } = seedCtAndSegmentation(env.store, {
      projectId: "proj-a",
      volId: "vol-nifti",
      segId: "seg-nifti",
      sourceVolumeKind: "nifti",
    })
    const { segRefs: shearedSegs } = seedCtAndSegmentation(env.store, {
      projectId: "proj-a",
      volId: "vol-sheared",
      segId: "seg-sheared",
      shearXy: 0.25,
    })
    const { segRefs: dicomSegs } = seedCtAndSegmentation(env.store, {
      projectId: "proj-a",
      volId: "vol-dicom",
      segId: "seg-dicom",
    })

    // 2a. NIfTI-sourced segmentation cannot export to DICOM BINARY SEG
    await expect(
      env.registry.execute({
        operationId: "export.seg",
        principal: EXPORTER_PRINCIPAL,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-nifti-to-seg",
        input: { segmentation: niftiSegs[0] },
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" })

    // 2b. Sheared grid cannot export to DICOM BINARY SEG
    await expect(
      env.registry.execute({
        operationId: "export.seg",
        principal: EXPORTER_PRINCIPAL,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-sheared-to-seg",
        input: { segmentation: shearedSegs[0] },
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

    // 2c. Preview mesh rejected before publish
    const previewMesh = seedMesh(env.store, {
      projectId: "proj-a",
      meshId: "mesh-preview",
      segRef: dicomSegs[0],
      segmentId: "seg-1-liver",
      meshRole: "preview",
    })
    await expect(
      env.registry.execute({
        operationId: "export.mesh",
        principal: EXPORTER_PRINCIPAL,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-preview-mesh",
        input: { mesh: previewMesh },
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" })

    // 2d. Empty formal mesh and missing-VTP formal mesh rejected before publish
    const emptyMesh = seedMesh(env.store, {
      projectId: "proj-a",
      meshId: "mesh-empty",
      segRef: dicomSegs[0],
      segmentId: "seg-1-liver",
      meshRole: "formal",
      isEmpty: true,
    })
    await expect(
      env.registry.execute({
        operationId: "export.mesh",
        principal: EXPORTER_PRINCIPAL,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-empty-mesh",
        input: { mesh: emptyMesh },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    const noVtpMesh = seedMesh(env.store, {
      projectId: "proj-a",
      meshId: "mesh-novtp",
      segRef: dicomSegs[0],
      segmentId: "seg-1-liver",
      meshRole: "formal",
      includeVtp: false,
    })
    await expect(
      env.registry.execute({
        operationId: "export.mesh",
        principal: EXPORTER_PRINCIPAL,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: "k-novtp-mesh",
        input: { mesh: noVtpMesh },
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" })

    expect(env.counter.calls).toBe(0)
    expect(listPublishedExports(env.store)).toEqual([])

    // 3. Fault injection (simulateEnospc, failAfterStage, failAfterRename) -> ZERO published exports, input untouched!
    const beforeContentSha = env.store.getRevision(dicomSegs[0])!.contentSha256
    for (const [label, faults, expectedCode] of [
      ["enospc", { simulateEnospc: true }, "LIMIT_EXCEEDED"],
      ["after-stage", { failAfterStage: true }, "WORKER_FAILED"],
      ["after-rename", { failAfterRename: true }, "WORKER_FAILED"],
    ] as const) {
      env.setFaults(faults)
      const res = await env.registry.execute({
        operationId: "export.nifti",
        principal: EXPORTER_PRINCIPAL,
        workspaceId: "ws-ms52-store",
        projectId: "proj-a",
        idempotencyKey: `k-fault-${label}`,
        input: { segmentation: dicomSegs[0], exportId: `exp-fault-${label}` },
      })
      expect(res.kind).toBe("job")
      const job = await waitForJobTerminal(env.store, res.kind === "job" ? res.job.jobId : "")
      expect(job.status).toBe("failed")
      expect(job.error?.code).toBe(expectedCode)
      expect(listPublishedExports(env.store)).toEqual([])
      expect(env.store.getExportRecord(`exp-fault-${label}`)).toBeNull()
    }
    expect(env.store.getRevision(dicomSegs[0])!.contentSha256).toBe(beforeContentSha)
  })

  it("distinguishes historical-superseded vs approved vs newer unapproved draft and avoids assetId collision on byte-identical empty segments", async () => {
    const env = setupTestEnv()
    const { segRefs } = seedCtAndSegmentation(env.store, {
      projectId: "proj-a",
      volId: "vol-rev",
      segId: "seg-rev",
      sourceVolumeKind: "dicom-ct",
      revisionCount: 3,
    })
    const [r1, r2, r3] = segRefs

    // Create a draft pinned to r2 and approve r2 (r1 < r2 < r3) so approvedHead = r2 while r3 is an unsubmitted newer revision
    const reviewPrincipal: AuthPrincipal = {
      ...EXPORTER_PRINCIPAL,
      actorId: "reviewer-ms52",
      actorType: "human",
      permissions: [
        ...EXPORTER_PRINCIPAL.permissions,
        SERVICE_PERMISSIONS.REVIEW_APPROVE,
      ],
    }
    const draftRes = await env.registry.execute({
      operationId: "draft.create",
      principal: EXPORTER_PRINCIPAL,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      idempotencyKey: "k-draft-r2",
      input: { base: r2, name: "Review r2" },
    })
    expect(draftRes.kind).toBe("sync")
    const draftId = (
      (draftRes.kind === "sync" ? draftRes.response.data : null) as {
        draft: { draftId: string }
      }
    ).draft.draftId

    const validationRes = await env.registry.execute({
      operationId: "review.validateCandidate",
      principal: EXPORTER_PRINCIPAL,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      idempotencyKey: "k-val-r2",
      input: { candidate: r2, draftId },
    })
    expect(validationRes.kind).toBe("sync")
    const valOutput = (validationRes.kind === "sync" ? validationRes.response.data : null) as {
      validationId: string
      contentHash: string
    }

    const submitRes = await env.registry.execute({
      operationId: "draft.submitReview",
      principal: EXPORTER_PRINCIPAL,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      idempotencyKey: "k-sub-r2",
      input: {
        draftId,
        expectedCandidate: r2,
        validationId: valOutput.validationId,
        expectedContentHash: valOutput.contentHash,
      },
    })
    expect(submitRes.kind).toBe("sync")
    const reviewId = (
      (submitRes.kind === "sync" ? submitRes.response.data : null) as {
        review: { reviewId: string }
      }
    ).review.reviewId

    const approveRes = await env.registry.execute({
      operationId: "review.approve",
      principal: reviewPrincipal,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      idempotencyKey: "k-app-r2",
      input: {
        reviewId,
        expectedCandidate: r2,
        expectedBaseApproved: null,
        expectedContentHash: valOutput.contentHash,
        validationId: valOutput.validationId,
        reason: "Approve r2 as reference",
      },
    })
    expect(approveRes.kind).toBe("sync")

    // Blocker #2 regression: r1 -> historical-superseded, r2 -> approved, r3 (newer than r2, unsubmitted) -> unapproved-reference
    const s1 = computeExportApprovalStatus(env.store, "proj-a", r1)
    const s2 = computeExportApprovalStatus(env.store, "proj-a", r2)
    const s3 = computeExportApprovalStatus(env.store, "proj-a", r3)

    expect(s1.status).toBe("historical-superseded")
    expect(s1.isPinnedRevisionApproved).toBe(false)
    expect(s1.isHistorical).toBe(true)
    expect(s1.approvedHead).toEqual(r2)

    expect(s2.status).toBe("approved")
    expect(s2.isPinnedRevisionApproved).toBe(true)
    expect(s2.isHistorical).toBe(true)
    expect(s2.approvedHead).toEqual(r2)

    expect(s3.status).toBe("unapproved-reference")
    expect(s3.isPinnedRevisionApproved).toBe(false)
    expect(s3.isHistorical).toBe(false)
    expect(s3.approvedHead).toEqual(r2)

    // Blocker #3 regression: 74-char exportId with two byte-identical empty segments produces distinct assetIds & _index scopes
    const longExportId = `exp-${"a".repeat(70)}` // 74 chars
    expect(longExportId.length).toBe(74)
    const expRes = await env.registry.execute({
      operationId: "export.nifti",
      principal: EXPORTER_PRINCIPAL,
      workspaceId: "ws-ms52-store",
      projectId: "proj-a",
      idempotencyKey: "k-exp-identical-empty",
      input: {
        segmentation: r3,
        exportId: longExportId,
      },
    })
    expect(expRes.kind).toBe("job")
    const job = await waitForJobTerminal(env.store, expRes.kind === "job" ? expRes.job.jobId : "")
    expect(job.status).toBe("succeeded")

    const bundle = env.store.getExportRecord(longExportId)
    expect(bundle).not.toBeNull()
    expect(bundle!.approvalStatus.status).toBe("unapproved-reference")
    expect(bundle!.approvalStatus.approvedHead).toEqual(r2)

    const liverFile = bundle!.files.find((f) => f.segmentId === "seg-1-liver")!
    const tumorFile = bundle!.files.find((f) => f.segmentId === "seg-2-tumor")!
    expect(liverFile).toBeDefined()
    expect(tumorFile).toBeDefined()
    // Byte-identical payloads (same SHA-256) MUST still have distinct assetIds and independent per-segment _index entries!
    expect(liverFile.asset.sha256).toBe(tumorFile.asset.sha256)
    expect(liverFile.asset.assetId).not.toBe(tumorFile.asset.assetId)
    expect(env.store.getExportAssetScope(liverFile.asset.assetId)?.segmentIds).toEqual(["seg-1-liver"])
    expect(env.store.getExportAssetScope(tumorFile.asset.assetId)?.segmentIds).toEqual(["seg-2-tumor"])
    expect(env.store.readAsset(liverFile.asset.assetId).bytes.byteLength).toBe(liverFile.asset.byteLength)
    expect(env.store.readAsset(tumorFile.asset.assetId).bytes.byteLength).toBe(tumorFile.asset.byteLength)
  })
})
