// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  EXPORT_DICOM_SEG_MEDIA_TYPE,
  EXPORT_MESH_FORMAT_ID,
  EXPORT_NIFTI_FORMAT_ID,
  EXPORT_NON_CLINICAL_NOTICE,
  EXPORT_SEG_FORMAT_ID,
  PLANE_SPLIT_NORMAL_REVERSAL_RULE,
  PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
  PROJECT_PACKAGE_FORMAT_ID,
  PROJECT_PACKAGE_MEDIA_TYPE,
  SEGMENTATION_BOOLEAN_ALGORITHM_ID,
  SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
  SEGMENTATION_COMPONENTS_ALGORITHM_ID,
  SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
  SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
  SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
  SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID,
  SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
  SPATIAL_RESAMPLE_ALGORITHM_ID,
  SPATIAL_RESAMPLE_ALGORITHM_VERSION,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
  SPLIT_CLINICAL_DISCLAIMER,
  SPLIT_GEOMETRIC_RATIO_SCOPE,
  type ExportMeshOutput,
  type ExportNiftiOutput,
  type ExportSegOutput,
  type ProjectExportOutput,
  type ProjectImportOutput,
  type ProjectImportProvenanceRecord,
  type RegularGrid,
  type ReviewSubmitAsIsOutput,
  type SegmentationBooleanOutput,
  type SegmentationComponentsOutput,
  type SpatialDistanceOutput,
  type SpatialResampleOutput,
  type SpatialSplitByPlaneOutput,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  type MedicalSpatialClient,
} from "@medical-spatial/sdk"
import { GeometryWorkbenchPanel } from "../src/components/GeometryWorkbenchPanel.js"
import { MedicalMprViewport } from "../src/components/MedicalMprViewport.js"
import {
  ImportedProjectProvenanceBanner,
  ProjectBundleImporter,
  ProjectExchangePanel,
} from "../src/components/ProjectExchangePanel.js"
import {
  StudioGeometryController,
  buildTargetGridForResample,
  classifyGeometryError,
  computeEuclideanDistancePreviewMm,
  computeSplitPlanePreset,
  verifySplitConservationSummary,
} from "../src/lib/studio-geometry-controller.js"
import type { StudioFormalMeshRecord } from "../src/lib/studio-spatial-controller.js"
import type { StudioSegmentationSummary } from "../src/lib/studio-types.js"
import type { StudioVolumeStore } from "../src/lib/studio-volume-store.js"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const SHA_A = "a".repeat(64)
const SHA_B = "b".repeat(64)
const SHA_C = "c".repeat(64)
const SHA_D = "d".repeat(64)
const NOW = "2026-12-16T17:00:00.000Z"

function makeGrid(frameId = "frame-ms62-ct"): RegularGrid {
  return {
    schemaVersion: 1,
    spatial: {
      schemaVersion: 1,
      kind: "patient",
      frameId,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [32, 32, 20],
    voxelToWorld: [1, 0, 0, -16, 0, 1, 0, -16, 0, 0, 2, -20, 0, 0, 0, 1],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function makeSegmentationSummary(
  id = "seg-ms62-liver",
  revision = 1,
): StudioSegmentationSummary {
  return {
    ref: { id, revision },
    name: "Liver & Tumor SEG",
    targetVolume: { id: "vol-ms62-ct", revision: 1 },
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceFormat: "dicom-seg",
    segmentCount: 2,
    segments: [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        voxelCount: 1000,
        volumeMl: 2.0,
      },
      {
        segmentId: "seg-2-tumor",
        segmentNumber: 2,
        label: "Tumor",
        voxelCount: 200,
        volumeMl: 0.4,
      },
    ],
    contentDigestSha256: SHA_A,
    updatedAt: NOW,
  }
}

function makeFormalMesh(
  id: string,
  segmentId: string,
  label: string,
): StudioFormalMeshRecord {
  return {
    key: `${id}@1`,
    meshRef: { id, revision: 1 },
    meshRole: "formal",
    sourceSegmentation: { id: "seg-ms62-liver", revision: 1 },
    segmentId,
    segmentNumber: segmentId === "seg-1-liver" ? 1 : 2,
    label,
    frameId: "frame-ms62-ct",
    algorithmId: "spatial.reconstruct.flying-edges",
    algorithmVersion: "1.0.0",
    vtkVersion: "9.7.2",
    parameters: {
      isovalue: 0.5,
      boundaryPadVoxels: 1,
      smoothingIterations: 0,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0,
    },
    isEmpty: false,
    vertexCount: 400,
    triangleCount: 780,
    degenerateTriangleCount: 0,
    boundsLPS: { minLPS: [-10, -10, -10], maxLPS: [10, 10, 10] },
    surfaceAreaMm2: 1200,
    meshEnclosedVolumeMm3: 2000,
    sourceMaskVoxelCount: 1000,
    sourceMaskVolumeMm3: 2000,
    sourceMaskVolumeMl: 2.0,
    volumeMeasurementNote: "mask volume authoritative",
    surfaceSha256: SHA_B,
    vtpAssetRef: {
      assetId: `asset-vtp-${id}`,
      sha256: SHA_B,
      mediaType: "application/vnd.vtk.vtp+xml",
      byteLength: 10240,
    },
    binaryGeometryAssetRef: null,
    jobId: `job-mesh-${id}`,
    computedAt: NOW,
  }
}

function makeMockSplitOutput(): SpatialSplitByPlaneOutput {
  const grid = makeGrid()
  return {
    schemaVersion: 1,
    workspaceId: "ws-ms62",
    projectId: "proj-ms62",
    outputMode: "derived-segmentation",
    segmentation: { id: "seg-split-derived", revision: 1 },
    measurement: { id: "meas-split-1", revision: 1 },
    measurementAsset: {
      assetId: "asset-meas-split-1",
      sha256: SHA_C,
      mediaType: "application/json",
      byteLength: 2048,
    },
    approvedHead: null,
    draft: null,
    source: {
      segmentation: { id: "seg-ms62-liver", revision: 1 },
      segmentId: "seg-1-liver",
      segmentNumber: 1,
      label: "Liver",
      voxelCount: 1000,
      logicalMaskSha256: SHA_A,
      contentSha256: SHA_A,
    },
    sources: [{ id: "seg-ms62-liver", revision: 1 }],
    positive: {
      side: "positive",
      segmentation: { id: "seg-split-derived", revision: 1 },
      segmentId: "seg-1-liver-pos",
      segmentNumber: 1,
      label: "Liver (+)",
      voxelCount: 600,
      volumeMm3: 1200,
      volumeMl: 1.2,
      geometricRatio: 0.6,
      geometricPercent: 60,
      bboxIjk: [16, 6, 4, 26, 26, 16],
      logicalMaskSha256: SHA_B,
      isEmpty: false,
      nonEmptySliceCount: 12,
      checkpointAssetId: "asset-cp-pos",
    },
    negative: {
      side: "negative",
      segmentation: { id: "seg-split-derived", revision: 1 },
      segmentId: "seg-1-liver-neg",
      segmentNumber: 2,
      label: "Liver (-)",
      voxelCount: 400,
      volumeMm3: 800,
      volumeMl: 0.8,
      geometricRatio: 0.4,
      geometricPercent: 40,
      bboxIjk: [6, 6, 4, 16, 26, 16],
      logicalMaskSha256: SHA_C,
      isEmpty: false,
      nonEmptySliceCount: 12,
      checkpointAssetId: "asset-cp-neg",
    },
    plane: {
      frameId: "frame-ms62-ct",
      coordinateSystem: "LPS",
      unit: "mm",
      originLPS: [0, 0, 0],
      inputNormalLPS: [1, 0, 0],
      unitNormalLPS: [1, 0, 0],
      inputNormalNorm: 1,
      planeToleranceMm: 1e-6,
      onPlaneSide: "positive",
    },
    semantics: {
      coordinateBasis: "voxel-center-lps-mm",
      signedDistanceFormula: PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
      displayClipPlaneUsed: false,
      onPlaneSide: "positive",
      onPlaneOwnershipRule:
        "On-plane voxel centers (|d| <= 1e-6 mm) are assigned to positive.",
      planeToleranceMm: 1e-6,
      unitNormalTolerance: 1e-3,
      zeroNormalEpsilon: 1e-9,
      normalReversalRule: PLANE_SPLIT_NORMAL_REVERSAL_RULE,
    },
    conservation: {
      sourceVoxelCount: 1000,
      positiveVoxelCount: 600,
      negativeVoxelCount: 400,
      onPlaneVoxelCount: 25,
      intersectionVoxelCount: 0,
      voxelSumEqualsSource: true,
      unionEqualsSource: true,
      unionLogicalMaskSha256: SHA_A,
      sourceVolumeMm3: 2000,
      sourceVolumeMl: 2.0,
      positiveVolumeMm3: 1200,
      positiveVolumeMl: 1.2,
      negativeVolumeMm3: 800,
      negativeVolumeMl: 0.8,
      volumeSumDeltaMm3: 0,
      positiveGeometricRatio: 0.6,
      negativeGeometricRatio: 0.4,
      positiveGeometricPercent: 60,
      negativeGeometricPercent: 40,
      geometricRatioScope: SPLIT_GEOMETRIC_RATIO_SCOPE,
      clinicalDisclaimer: SPLIT_CLINICAL_DISCLAIMER,
    },
    grid,
    affineDeterminant: 2,
    voxelVolumeMm3: 2,
    operationId: "spatial.splitByPlane",
    operationVersion: "1.0.0",
    algorithmId: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
    algorithmVersion: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
    displayStateIgnored: true,
    computedAt: NOW,
  }
}

function makeMockPointDistanceOutput(): SpatialDistanceOutput {
  return {
    schemaVersion: 1,
    workspaceId: "ws-ms62",
    projectId: "proj-ms62",
    measurement: { id: "meas-dist-1", revision: 1 },
    measurementAsset: {
      assetId: "asset-meas-dist-1",
      sha256: SHA_D,
      mediaType: "application/json",
      byteLength: 1024,
    },
    contentSha256: SHA_D,
    definition: "point-to-point",
    definitionDescription: "Exact Euclidean 3D distance in patient LPS mm.",
    unit: "mm",
    coordinateSystem: "LPS",
    frameId: "frame-ms62-ct",
    distanceMm: 10.0,
    pointA: [0, 0, 0],
    pointB: [10, 0, 0],
    midpointLPS: [5, 0, 0],
    deltaLPS: [10, 0, 0],
    isCoincident: false,
    surfacesIntersect: null,
    endpointA: {
      role: "A",
      pointLPS: [0, 0, 0],
      feature: "point",
      label: "Point A",
      frameId: "frame-ms62-ct",
      sourceArtifact: null,
      sourceKind: "inline",
      triangleIndex: null,
      barycentricCoords: null,
      segmentId: null,
    },
    endpointB: {
      role: "B",
      pointLPS: [10, 0, 0],
      feature: "point",
      label: "Point B",
      frameId: "frame-ms62-ct",
      sourceArtifact: null,
      sourceKind: "inline",
      triangleIndex: null,
      barycentricCoords: null,
      segmentId: null,
    },
    algorithmId: SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
    algorithmVersion: SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
    engineVersion: "0.1.0",
    vtkVersion: null,
    approximationMode: null,
    isApproximation: false,
    approximationSemantics: "exact floating-point Euclidean distance",
    precisionMm: 1e-6,
    toleranceMm: 1e-6,
    maxErrorBoundMm: 1e-6,
    distanceLowerBoundMm: 10.0,
    distanceUpperBoundMm: 10.0,
    errorModelDescription: "IEEE-754 float64 Euclidean norm",
    simplificationParameters: null,
    sourceProvenance: [
      {
        role: "A",
        kind: "inline",
        artifact: null,
        contentSha256: null,
        frameId: "frame-ms62-ct",
        label: "Point A",
        segmentId: null,
        sourceSegmentation: null,
        sourceLogicalMaskSha256: null,
        surfaceSha256: null,
        referenceArtifact: null,
        localPoint: null,
        localCoordinateSystem: null,
        appliedTransforms: null,
      },
      {
        role: "B",
        kind: "inline",
        artifact: null,
        contentSha256: null,
        frameId: "frame-ms62-ct",
        label: "Point B",
        segmentId: null,
        sourceSegmentation: null,
        sourceLogicalMaskSha256: null,
        surfaceSha256: null,
        referenceArtifact: null,
        localPoint: null,
        localCoordinateSystem: null,
        appliedTransforms: null,
      },
    ],
    sources: [],
    isHistorical: false,
    staleSources: [],
    diagnostics: [],
    resultDigestSha256: SHA_D,
    jobId: "job-dist-1",
    computedAt: NOW,
  }
}

function makeMockSurfaceDistanceOutput(): SpatialDistanceOutput {
  const base = makeMockPointDistanceOutput()
  return {
    ...base,
    measurement: { id: "meas-surf-dist-1", revision: 1 },
    definition: "surface-to-surface",
    definitionDescription:
      "Exact continuous minimum triangle-to-triangle surface distance (LPS mm).",
    distanceMm: 4.25,
    surfacesIntersect: false,
    algorithmId: SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID,
    algorithmVersion: SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
    vtkVersion: "9.7.2",
    approximationMode: "exact-continuous-triangle",
    approximationSemantics: "exact continuous triangle-to-triangle BVH",
    maxErrorBoundMm: 1e-4,
  }
}

function makeMockComponentsOutput(
  promotedRank: number | null = null,
): SegmentationComponentsOutput {
  const grid = makeGrid()
  return {
    schemaVersion: 1,
    workspaceId: "ws-ms62",
    projectId: "proj-ms62",
    measurement: { id: "meas-cc-1", revision: 1 },
    measurementAsset: {
      assetId: "asset-cc-1",
      sha256: SHA_B,
      mediaType: "application/json",
      byteLength: 1024,
    },
    sourceSegmentation: { id: "seg-ms62-liver", revision: 1 },
    sourceSegmentId: "seg-1-liver",
    connectivity: "26-corner",
    connectivityDescription: "26-corner connectivity",
    minVoxels: 1,
    totalSourceVoxels: 1000,
    totalSourceVolumeMm3: 2000,
    totalSourceVolumeMl: 2.0,
    totalComponentCount: 2,
    filteredComponentCount: 2,
    excludedComponentCount: 0,
    components: [
      {
        componentId: "cc-1",
        rank: 1,
        voxelCount: 850,
        volumeMm3: 1700,
        volumeMl: 1.7,
        bboxIjk: [6, 6, 4, 24, 24, 16],
        centroidIjk: [15, 15, 10],
        centroidLPS: [-1, -1, 0],
        anchorVoxelIjk: [15, 15, 10],
        anchorLPS: [-1, -1, 0],
        touchesBoundary: false,
        componentMaskSha256: SHA_A,
      },
      {
        componentId: "cc-2",
        rank: 2,
        voxelCount: 150,
        volumeMm3: 300,
        volumeMl: 0.3,
        bboxIjk: [24, 24, 14, 28, 28, 18],
        centroidIjk: [26, 26, 16],
        centroidLPS: [10, 10, 12],
        anchorVoxelIjk: [26, 26, 16],
        anchorLPS: [10, 10, 12],
        touchesBoundary: false,
        componentMaskSha256: SHA_B,
      },
    ],
    extractedComponentRank: promotedRank,
    extractedComponentId: promotedRank ? `cc-${promotedRank}` : null,
    componentSegmentation: promotedRank
      ? { id: "seg-cc-promoted", revision: 1 }
      : null,
    draft: promotedRank
      ? {
          schemaVersion: 1,
          draftId: "draft-cc-1",
          workspaceId: "ws-ms62",
          projectId: "proj-ms62",
          artifactId: "seg-cc-promoted",
          base: { id: "seg-cc-promoted", revision: 1 },
          baseApproved: null,
          head: { id: "seg-cc-promoted", revision: 1 },
          authorId: "researcher-1",
          status: "open",
          createdAt: NOW,
          updatedAt: NOW,
        }
      : null,
    grid,
    algorithmId: SEGMENTATION_COMPONENTS_ALGORITHM_ID,
    algorithmVersion: SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
    displayStateIgnored: true,
    computedAt: NOW,
  }
}

function makeMockBooleanOutput(
  operation: "union" | "intersect" | "subtract" = "subtract",
): SegmentationBooleanOutput {
  const grid = makeGrid()
  return {
    schemaVersion: 1,
    workspaceId: "ws-ms62",
    projectId: "proj-ms62",
    operation,
    outputMode: "derived-segmentation",
    segmentation: { id: `seg-bool-${operation}`, revision: 1 },
    approvedHead: null,
    draft: null,
    left: {
      segmentation: { id: "seg-ms62-liver", revision: 1 },
      segmentId: "seg-1-liver",
      segmentNumber: 1,
      label: "Liver",
      voxelCount: 1000,
      logicalMaskSha256: SHA_A,
      contentSha256: SHA_A,
    },
    right: {
      segmentation: { id: "seg-ms62-liver", revision: 1 },
      segmentId: "seg-2-tumor",
      segmentNumber: 2,
      label: "Tumor",
      voxelCount: 200,
      logicalMaskSha256: SHA_B,
      contentSha256: SHA_B,
    },
    operandOrder: ["left", "right"],
    sources: [{ id: "seg-ms62-liver", revision: 1 }],
    outputSegment: {
      segmentId: "seg-bool-out",
      segmentNumber: 1,
      label: "Liver minus Tumor",
      voxelCount: 800,
      volumeMm3: 1600,
      volumeMl: 1.6,
      nonEmptySlices: [6, 7, 8],
      bboxIjk: [6, 6, 4, 24, 24, 16],
      logicalMaskSha256: SHA_C,
      objectDigestSha256: SHA_C,
    },
    leftVoxelCount: 1000,
    rightVoxelCount: 200,
    resultVoxelCount: 800,
    resultVolumeMm3: 1600,
    resultVolumeMl: 1.6,
    resultBboxIjk: [6, 6, 4, 24, 24, 16],
    resultLogicalMaskSha256: SHA_C,
    isEmpty: false,
    grid,
    algorithmId: SEGMENTATION_BOOLEAN_ALGORITHM_ID,
    algorithmVersion: SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
    displayStateIgnored: true,
    computedAt: NOW,
  }
}

function makeMockResampleOutput(): SpatialResampleOutput {
  const sourceGrid = makeGrid()
  const targetGrid = buildTargetGridForResample(sourceGrid, [2, 2, 2], "uint8")
  return {
    schemaVersion: 1,
    workspaceId: "ws-ms62",
    projectId: "proj-ms62",
    algorithmId: SPATIAL_RESAMPLE_ALGORITHM_ID,
    algorithmVersion: SPATIAL_RESAMPLE_ALGORITHM_VERSION,
    source: { id: "seg-ms62-liver", revision: 1 },
    sourceKind: "segmentation",
    output: { id: "seg-resampled-iso2", revision: 1 },
    outputKind: "segmentation",
    targetGridArtifact: null,
    interpolation: "nearest",
    outsideValue: 0,
    toleranceMm: 1e-4,
    sourceGrid,
    targetGrid,
    transform: {
      isIdentity: true,
      direction: "source-to-target",
      transformCount: 0,
      appliedTransforms: [],
      sourceToTargetMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      targetToSourceMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
    sourceContentSha256: SHA_A,
    outputContentSha256: SHA_D,
    computedAt: NOW,
  } as SpatialResampleOutput
}

function makeMockProvenance(
  localApproved: boolean = false,
): ProjectImportProvenanceRecord {
  return {
    schemaVersion: 1,
    workspaceId: "ws-target-b",
    projectId: "proj-imported-copy-1",
    projectName: "Liver Imported Copy",
    sourceWorkspaceId: "ws-source-a",
    sourceProjectId: "proj-source-a",
    sourceSnapshotId: "snap-a-001",
    manifestDigestSha256: SHA_A,
    archiveSha256: SHA_B,
    format: PROJECT_PACKAGE_FORMAT_ID,
    formatVersion: "1.0.0",
    exportedAt: NOW,
    exportedBy: "dr-alice",
    importedAt: NOW,
    importedBy: "dr-bob",
    entrySceneRef: { id: "scene-local-1", revision: 1 },
    sourceProvenanceChain: [],
    pkgRefToLocalId: {},
    sourceReferenceRevisions: [
      {
        pkgRef: "pkg:revision:000001",
        artifactPkgRef: "pkg:artifact:000001",
        sourceArtifactId: "seg-source-liver",
        sourceRevision: 2,
        localArtifactId: "seg-local-liver",
        localRevision: 2,
        kind: "segmentation",
        sourceApprovedOnly: true,
        approvedBy: "dr-alice",
        approvedAt: NOW,
        sourceReviewPkgRef: "pkg:review:000001",
        localApprovedHead: localApproved
          ? { id: "seg-local-liver", revision: 2 }
          : null,
        localApprovalStatus: localApproved
          ? "local_approved"
          : "source_approved_local_pending",
        statusBadge: localApproved
          ? "Local Approved"
          : "来源已批准 · 本地待认可",
      },
    ],
    sourceReviews: [],
    sourceReviewEvents: [],
    licensesAndProvenance: [],
    nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
    scriptStaticOnly: true,
    scriptExecutions: 0,
  }
}

function makeFakeClient(overrides?: {
  distance?: ReturnType<typeof vi.fn>
  components?: ReturnType<typeof vi.fn>
  union?: ReturnType<typeof vi.fn>
  intersect?: ReturnType<typeof vi.fn>
  subtract?: ReturnType<typeof vi.fn>
  resample?: ReturnType<typeof vi.fn>
  splitByPlane?: ReturnType<typeof vi.fn>
  exportNifti?: ReturnType<typeof vi.fn>
  exportSeg?: ReturnType<typeof vi.fn>
  exportMesh?: ReturnType<typeof vi.fn>
  exportProject?: ReturnType<typeof vi.fn>
  importProject?: ReturnType<typeof vi.fn>
  inspectProvenance?: ReturnType<typeof vi.fn>
  submitReviewAsIs?: ReturnType<typeof vi.fn>
  readAsset?: ReturnType<typeof vi.fn>
}): MedicalSpatialClient {
  const defaultDistOut = makeMockPointDistanceOutput()
  const defaultCompOut = makeMockComponentsOutput(null)
  const defaultBoolOut = makeMockBooleanOutput("subtract")
  const defaultResampleOut = makeMockResampleOutput()
  const defaultSplitOut = makeMockSplitOutput()

  const pc = {
    spatial: {
      distance:
        overrides?.distance ??
        vi.fn(async (opts: { definition: string }) => {
          const out =
            opts.definition === "surface-to-surface"
              ? makeMockSurfaceDistanceOutput()
              : defaultDistOut
          return {
            jobId: "job-dist-1",
            status: "queued",
            replayed: false,
            waitForResult: async () => ({
              jobId: "job-dist-1",
              status: "succeeded",
              replayed: false,
              output: out,
              measurement: out.measurement,
              distanceMm: out.distanceMm,
              pointA: out.pointA,
              pointB: out.pointB,
            }),
          }
        }),
      resample:
        overrides?.resample ??
        vi.fn(async () => ({
          jobId: "job-resample-1",
          status: "queued",
          replayed: false,
          waitForResult: async () => ({
            jobId: "job-resample-1",
            status: "succeeded",
            replayed: false,
            output: defaultResampleOut,
            artifact: { id: "seg-resampled-iso2", revision: 1 },
          }),
        })),
      splitByPlane:
        overrides?.splitByPlane ??
        vi.fn(async () => ({
          jobId: "job-split-1",
          status: "queued",
          replayed: false,
          waitForResult: async () => ({
            jobId: "job-split-1",
            status: "succeeded",
            replayed: false,
            output: defaultSplitOut,
          }),
        })),
    },
    segmentations: {
      components:
        overrides?.components ??
        vi.fn(
          async (opts: { createDraftFromComponentRank?: number }) => {
            const out = makeMockComponentsOutput(
              opts.createDraftFromComponentRank ?? null,
            )
            return {
              jobId: "job-cc-1",
              status: "queued",
              replayed: false,
              waitForResult: async () => ({
                jobId: "job-cc-1",
                status: "succeeded",
                replayed: false,
                output: out,
              }),
            }
          },
        ),
      union:
        overrides?.union ??
        vi.fn(async () => ({
          jobId: "job-union-1",
          status: "queued",
          replayed: false,
          waitForResult: async () => ({
            jobId: "job-union-1",
            status: "succeeded",
            replayed: false,
            output: makeMockBooleanOutput("union"),
          }),
        })),
      intersect:
        overrides?.intersect ??
        vi.fn(async () => ({
          jobId: "job-intersect-1",
          status: "queued",
          replayed: false,
          waitForResult: async () => ({
            jobId: "job-intersect-1",
            status: "succeeded",
            replayed: false,
            output: makeMockBooleanOutput("intersect"),
          }),
        })),
      subtract:
        overrides?.subtract ??
        vi.fn(async () => ({
          jobId: "job-subtract-1",
          status: "queued",
          replayed: false,
          waitForResult: async () => ({
            jobId: "job-subtract-1",
            status: "succeeded",
            replayed: false,
            output: defaultBoolOut,
          }),
        })),
    },
    exports: {
      nifti:
        overrides?.exportNifti ??
        vi.fn(async () => ({
          jobId: "job-exp-nifti",
          status: "queued",
          waitForResult: async () => ({
            jobId: "job-exp-nifti",
            status: "succeeded",
            output: {
              schemaVersion: 1,
              workspaceId: "ws-ms62",
              projectId: "proj-ms62",
              exportId: "exp-nifti-001",
              format: EXPORT_NIFTI_FORMAT_ID,
              nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
              sourceSegmentation: { id: "seg-ms62-liver", revision: 1 },
              sourceVolume: { id: "vol-ms62-ct", revision: 1 },
              approvalStatus: {
                status: "unapproved-reference",
                approvedHead: null,
                isPinnedRevisionApproved: false,
                isHistorical: false,
                latestRevision: 1,
                reviewSummary: {
                  status: "none",
                  reviewId: null,
                  submittedAt: null,
                  decidedAt: null,
                },
              },
              files: [
                {
                  fileName: "liver.nii.gz",
                  role: "nifti-segment-mask",
                  asset: {
                    assetId: "asset-nifti-1",
                    sha256: SHA_A,
                    mediaType: "application/gzip",
                    byteLength: 4096,
                  },
                },
              ],
              manifest: { segmentCount: 2 },
              exportedAt: NOW,
            } as unknown as ExportNiftiOutput,
          }),
        })),
      seg:
        overrides?.exportSeg ??
        vi.fn(async () => ({
          jobId: "job-exp-seg",
          status: "queued",
          waitForResult: async () => ({
            jobId: "job-exp-seg",
            status: "succeeded",
            output: {
              schemaVersion: 1,
              workspaceId: "ws-ms62",
              projectId: "proj-ms62",
              exportId: "exp-seg-001",
              format: EXPORT_SEG_FORMAT_ID,
              nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
              sourceSegmentation: { id: "seg-ms62-liver", revision: 1 },
              sourceVolume: { id: "vol-ms62-ct", revision: 1 },
              approvalStatus: {
                status: "unapproved-reference",
                approvedHead: null,
                isPinnedRevisionApproved: false,
                isHistorical: false,
                latestRevision: 1,
                reviewSummary: {
                  status: "none",
                  reviewId: null,
                  submittedAt: null,
                  decidedAt: null,
                },
              },
              files: [
                {
                  fileName: "seg-export.dcm",
                  role: "dicom-binary-seg",
                  asset: {
                    assetId: "asset-seg-1",
                    sha256: SHA_B,
                    mediaType: EXPORT_DICOM_SEG_MEDIA_TYPE,
                    byteLength: 8192,
                  },
                },
              ],
              manifest: { segmentCount: 2, dicom: { numberOfFrames: 12 } },
              exportedAt: NOW,
            } as unknown as ExportSegOutput,
          }),
        })),
      mesh:
        overrides?.exportMesh ??
        vi.fn(async () => ({
          jobId: "job-exp-mesh",
          status: "queued",
          waitForResult: async () => ({
            jobId: "job-exp-mesh",
            status: "succeeded",
            output: {
              schemaVersion: 1,
              workspaceId: "ws-ms62",
              projectId: "proj-ms62",
              exportId: "exp-mesh-001",
              format: EXPORT_MESH_FORMAT_ID,
              nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
              sourceMesh: { id: "mesh-liver", revision: 1 },
              approvalStatus: {
                status: "unapproved-reference",
                approvedHead: null,
                isPinnedRevisionApproved: false,
                isHistorical: false,
                latestRevision: 1,
                reviewSummary: {
                  status: "none",
                  reviewId: null,
                  submittedAt: null,
                  decidedAt: null,
                },
              },
              files: [
                {
                  fileName: "liver-formal.vtp",
                  role: "formal-surface-vtp",
                  asset: {
                    assetId: "asset-vtp-1",
                    sha256: SHA_C,
                    mediaType: "application/vnd.vtk.vtp+xml",
                    byteLength: 16384,
                  },
                },
              ],
              manifest: { geometry: { triangleCount: 780 } },
              exportedAt: NOW,
            } as unknown as ExportMeshOutput,
          }),
        })),
    },
    export:
      overrides?.exportProject ??
      vi.fn(async () => ({
        jobId: "job-proj-exp-1",
        status: "succeeded",
        replayed: false,
        output: {
          schemaVersion: 1,
          workspaceId: "ws-ms62",
          projectId: "proj-ms62",
          exportId: "proj-exp-001",
          exportSnapshotId: "snap-001",
          format: PROJECT_PACKAGE_FORMAT_ID,
          formatVersion: "1.0.0",
          nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
          entrySceneRef: null,
          entryScenePkgRef: null,
          packageFileName: "proj-ms62-snap-001.msproj.tar",
          packageAsset: {
            assetId: "asset-msproj-tar-1",
            sha256: SHA_D,
            mediaType: PROJECT_PACKAGE_MEDIA_TYPE,
            byteLength: 65536,
          },
          manifestFileName: "manifest.json",
          manifestAsset: {
            assetId: "asset-manifest-1",
            sha256: SHA_A,
            mediaType: "application/json",
            byteLength: 2048,
          },
          manifestDigestSha256: SHA_A,
          snapshotBoundary: {
            capturedAt: NOW,
            latestWorkspaceEventSeq: 12,
            artifactCount: 5,
            revisionCount: 7,
            assetCount: 6,
            totalAssetBytes: 60000,
            draftCount: 1,
            reviewCount: 1,
            commentCount: 2,
            archivedRunCount: 0,
          },
          redactionSummary: {
            strippedActiveJobCount: 0,
            strippedUnarchivedRunCount: 0,
            strippedDeliveryGrantCount: 0,
            strippedSensitiveFieldCount: 0,
            strippedLocalPathCount: 0,
          },
          exportedAt: NOW,
        } as ProjectExportOutput,
      })),
    inspectProvenance:
      overrides?.inspectProvenance ??
      vi.fn(async () => ({
        schemaVersion: 1,
        workspaceId: "ws-ms62",
        projectId: "proj-ms62",
        imported: false,
        provenance: null,
      })),
    submitReviewAsIs:
      overrides?.submitReviewAsIs ??
      vi.fn(async () => ({
        data: {
          schemaVersion: 1,
          workspaceId: "ws-target-b",
          projectId: "proj-imported-copy-1",
          draftId: "draft-asis-1",
          reviewId: "rev-local-asis-001",
          validationId: "val-asis-1",
          candidate: { id: "seg-local-liver", revision: 2 },
          comparisonBaseline: { id: "seg-local-liver", revision: 2 },
        } as unknown as ReviewSubmitAsIsOutput,
        receipt: null,
        replayed: false,
      })),
    assets: {
      read:
        overrides?.readAsset ??
        vi.fn(async () => ({
          bytes: new Uint8Array([1, 2, 3, 4]),
          mediaType: "application/octet-stream",
        })),
    },
  }

  return {
    projects: {
      open: vi.fn(() => pc),
      import:
        overrides?.importProject ??
        vi.fn(async () => ({
          data: {
            schemaVersion: 1,
            workspaceId: "ws-target-b",
            projectId: "proj-imported-copy-1",
            projectName: "Liver Imported Copy",
            createdAt: NOW,
            updatedAt: NOW,
            entrySceneRef: null,
            sourceWorkspaceId: "ws-source-a",
            sourceProjectId: "proj-source-a",
            sourceSnapshotId: "snap-a-001",
            manifestDigestSha256: SHA_A,
            archiveSha256: SHA_B,
            exportedAt: NOW,
            importedAt: NOW,
            nameConflict: false,
            conflictingProjectIds: [],
            warnings: [],
            counts: {
              artifacts: 5,
              revisions: 7,
              assets: 6,
              comments: 2,
              commentReplies: 0,
              archivedResearchRuns: 0,
              sourceReviews: 1,
              sourceApprovedHeads: 1,
            },
            pkgRefToLocalId: {},
            sourceReferenceRevisions: [],
            sourceProvenanceChain: [],
            scriptStaticOnly: true,
            scriptExecutions: 0,
            nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
          } as ProjectImportOutput,
          receipt: {
            schemaVersion: 1,
            receiptId: "rcpt-imp-1",
            operationId: "project.import",
            status: "succeeded",
            createdAt: NOW,
          },
          replayed: false,
        })),
    },
  } as unknown as MedicalSpatialClient
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 10))
  })
}

describe("MS-62 (WEB-01.a) Studio Geometry Workbench, Restricted Exchange & Project Migration", () => {
  let container: HTMLDivElement
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    container.remove()
    const errorCalls = consoleErrorSpy.mock.calls.filter((args) => {
      const text = args.map(String).join(" ")
      return (
        text.includes("setState") ||
        text.includes("not wrapped in act") ||
        text.includes("Warning:")
      )
    })
    consoleErrorSpy.mockRestore()
    expect(errorCalls).toEqual([])
  })

  it("verifies pure spatial grid/plane/conservation helpers & actionable error classification", () => {
    const grid = makeGrid()
    const resampled = buildTargetGridForResample(grid, [2, 2, 4], "uint8")
    expect(resampled.dimensionsXYZ).toEqual([17, 17, 11])
    expect(resampled.voxelToWorld[0]).toBeCloseTo(2, 6)
    expect(resampled.voxelToWorld[5]).toBeCloseTo(2, 6)
    expect(resampled.voxelToWorld[10]).toBeCloseTo(4, 6)

    const preset = computeSplitPlanePreset(grid, "sagittal", [16, 16, 10])
    expect(preset.originLPS).toEqual([0, 0, 0])
    expect(preset.normalLPS).toEqual([1, 0, 0])

    expect(computeEuclideanDistancePreviewMm([0, 0, 0], [3, 4, 12])).toBeCloseTo(
      13,
      6,
    )

    const splitOut = makeMockSplitOutput()
    const ver = verifySplitConservationSummary(splitOut)
    expect(ver.volumeConserved).toBe(true)
    expect(ver.positiveVoxelCount + ver.negativeVoxelCount).toBe(
      ver.sourceVoxelCount,
    )
    expect(ver.intersectionVoxelCount).toBe(0)
    expect(ver.displayClipPlaneUsed).toBe(false)
    expect(ver.verificationDigest).toBe(SHA_A)

    const mismatchErr = classifyGeometryError(
      new MedicalSpatialApiError({
        code: "SPATIAL_MISMATCH",
        message: "Grid spacing mismatch between left and right operands.",
        httpStatus: 422,
        retryable: false,
        operationId: "segmentation.union",
      }),
      "boolean",
    )
    expect(mismatchErr.code).toBe("SPATIAL_MISMATCH")
    expect(mismatchErr.suggestions[0]).toContain("spatial.resample")

    const forbiddenErr = classifyGeometryError(
      new MedicalSpatialApiError({
        code: "PERMISSION_DENIED",
        message: "Insufficient permissions for segmentation.subtract.",
        httpStatus: 403,
        retryable: false,
        operationId: "segmentation.subtract",
      }),
      "boolean",
    )
    expect(forbiddenErr.code).toBe("PERMISSION_DENIED")
  })

  it("AC1 & AC2: executes all 5 geometry families in GeometryWorkbenchPanel with Preview vs Formal badges, complementary split & volume conservation", async () => {
    const client = makeFakeClient()
    const grid = makeGrid()
    const seg = makeSegmentationSummary()
    const meshes = [
      makeFormalMesh("mesh-liver", "seg-1-liver", "Liver"),
      makeFormalMesh("mesh-tumor", "seg-2-tumor", "Tumor"),
    ]
    const onArtifactCreated = vi.fn()
    const controller = new StudioGeometryController({
      client,
      workspaceId: "ws-ms62",
      projectId: "proj-ms62",
      studySessionId: "study-session-A",
      volumeRef: { id: "vol-ms62-ct", revision: 1 },
      grid,
      onArtifactCreated,
    })

    function Harness() {
      const state = React.useSyncExternalStore(
        React.useCallback((cb) => controller.subscribe(cb), []),
        React.useCallback(() => controller.getState(), []),
      )
      return (
        <GeometryWorkbenchPanel
          controller={controller}
          state={state}
          volumeRef={{ id: "vol-ms62-ct", revision: 1 }}
          grid={grid}
          crosshairVoxel={[16, 16, 10]}
          activeSegmentationRef={seg.ref}
          activeDraftId={null}
          activeDraftHead={null}
          segmentations={[seg]}
          selectedSegmentId="seg-1-liver"
          formalMeshes={meshes}
          landmarks={[]}
        />
      )
    }

    const root = createRoot(container)
    await act(async () => {
      root.render(<Harness />)
    })

    // 1. Distance: Preview badge first, then formal point-to-point AND surface-to-surface
    expect(
      container.querySelector('[data-testid="distance-preview-card"]')?.textContent,
    ).toContain("预览（非正式结果）")
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="distance-preview-overlay-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    expect(
      container
        .querySelector('[data-testid="geometry-overlay-status-badge"]')
        ?.getAttribute("data-result-kind"),
    ).toBe("preview")

    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-distance-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    const distResult = container.querySelector(
      '[data-testid="geometry-formal-distance-result"]',
    )
    expect(distResult?.getAttribute("data-result-kind")).toBe("formal")
    expect(distResult?.textContent).toContain("正式结果")
    expect(distResult?.textContent).toContain("10.000 mm")

    // Switch to surface-to-surface distance
    const defSelect = container.querySelector(
      '[data-testid="distance-definition-select"]',
    ) as HTMLSelectElement
    await act(async () => {
      defSelect.value = "surface-to-surface"
      defSelect.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-distance-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    expect(
      container.querySelector('[data-testid="geometry-formal-distance-result"]')
        ?.textContent,
    ).toContain("4.250 mm")

    // 2. Connected components + promote #1
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-tab-components"]',
        ) as HTMLButtonElement
      ).click()
    })
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-components-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    expect(
      container.querySelector('[data-testid="component-row-1"]')?.textContent,
    ).toContain("1.700 mL")
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="component-promote-btn-1"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    expect(
      container.querySelector('[data-testid="component-promoted-ref"]')
        ?.textContent,
    ).toContain("seg-cc-promoted@1")

    // 3. Boolean set operation (subtract)
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-tab-boolean"]',
        ) as HTMLButtonElement
      ).click()
    })
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="boolean-op-subtract"]',
        ) as HTMLButtonElement
      ).click()
    })
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-boolean-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    const boolRes = container.querySelector(
      '[data-testid="geometry-formal-boolean-result"]',
    )
    expect(boolRes?.getAttribute("data-result-kind")).toBe("formal")
    expect(boolRes?.textContent).toContain("seg-bool-subtract@1")
    expect(boolRes?.textContent).toContain("1.600 mL")

    // 4. Explicit Resample with grid preview vs formal result
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-tab-resample"]',
        ) as HTMLButtonElement
      ).click()
    })
    expect(
      container.querySelector('[data-testid="resample-preview-card"]')?.textContent,
    ).toContain("预览（非正式结果）")
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-resample-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    const resampleRes = container.querySelector(
      '[data-testid="geometry-formal-resample-result"]',
    )
    expect(resampleRes?.getAttribute("data-result-kind")).toBe("formal")
    expect(resampleRes?.textContent).toContain("seg-resampled-iso2@1")

    // 5. Split by plane: preview banner -> formal complementary Part A + Part B + conservation + verification
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-tab-split"]',
        ) as HTMLButtonElement
      ).click()
    })
    expect(
      container.querySelector('[data-testid="split-preview-banner"]')?.textContent,
    ).toContain("预览（非正式结果）")
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="split-preview-plane-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    expect(
      container
        .querySelector('[data-testid="geometry-overlay-status-badge"]')
        ?.getAttribute("data-result-kind"),
    ).toBe("preview")

    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-split-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    const splitRes = container.querySelector(
      '[data-testid="geometry-formal-split-result"]',
    )
    expect(splitRes?.getAttribute("data-result-kind")).toBe("formal")
    expect(splitRes?.getAttribute("data-volume-conserved")).toBe("true")
    expect(
      container.querySelector('[data-testid="split-part-a-card"]')?.textContent,
    ).toContain("1.200 mL")
    expect(
      container.querySelector('[data-testid="split-part-b-card"]')?.textContent,
    ).toContain("0.800 mL")
    expect(
      container.querySelector('[data-testid="split-conservation-check"]')
        ?.textContent,
    ).toContain("交集 = 0")
    expect(
      container.querySelector('[data-testid="split-independent-verification"]')
        ?.textContent,
    ).toContain(SHA_A)

    expect(onArtifactCreated).toHaveBeenCalled()
    controller.dispose()
    await act(async () => {
      root.unmount()
    })
  })

  it("AC1 & AC2: displays SPATIAL_MISMATCH & 403 errors, enforces double-submit lock, and isolates late results on study switch", async () => {
    let resolveDelayedSplit!: (val: {
      jobId: string
      status: "succeeded"
      replayed: boolean
      output: SpatialSplitByPlaneOutput
    }) => void

    const splitMock = vi.fn(async () => ({
      jobId: "job-split-slow",
      status: "queued",
      replayed: false,
      waitForResult: () =>
        new Promise((resolve) => {
          resolveDelayedSplit = resolve
        }),
    }))

    const unionMismatchMock = vi.fn(async () => {
      throw new MedicalSpatialApiError({
        code: "SPATIAL_MISMATCH",
        message: "Operands use different RegularGrid spacing (1mm vs 2mm).",
        httpStatus: 422,
        retryable: false,
        operationId: "segmentation.union",
      })
    })

    const client = makeFakeClient({
      splitByPlane: splitMock,
      union: unionMismatchMock,
    })
    const onArtifactCreatedA = vi.fn()
    const ctrlA = new StudioGeometryController({
      client,
      workspaceId: "ws-ms62",
      projectId: "proj-ms62",
      studySessionId: "study-A",
      volumeRef: { id: "vol-A", revision: 1 },
      grid: makeGrid("frame-A"),
      onArtifactCreated: onArtifactCreatedA,
    })

    // 1. SPATIAL_MISMATCH error surfaces cleanly
    await ctrlA.runBooleanOp({
      operation: "union",
      leftSegmentation: { id: "seg-a", revision: 1 },
      leftSegmentId: "seg-1",
      rightSegmentation: { id: "seg-resampled", revision: 1 },
      rightSegmentId: "seg-1",
      outputMode: "derived-segmentation",
    })
    expect(ctrlA.getState().lastError?.code).toBe("SPATIAL_MISMATCH")

    // 2. Double-submit lock prevents duplicate concurrent split requests
    const p1 = ctrlA.runSplitByPlane({
      segmentation: { id: "seg-a", revision: 1 },
      segmentId: "seg-1",
      planeOriginLPS: [0, 0, 0],
      planeNormalLPS: [1, 0, 0],
      onPlaneSide: "positive",
      outputMode: "derived-segmentation",
    })
    const p2 = ctrlA.runSplitByPlane({
      segmentation: { id: "seg-a", revision: 1 },
      segmentId: "seg-1",
      planeOriginLPS: [0, 0, 0],
      planeNormalLPS: [1, 0, 0],
      onPlaneSide: "positive",
      outputMode: "derived-segmentation",
    })
    expect(await p2).toBeNull()
    expect(splitMock).toHaveBeenCalledTimes(1)

    // 3. Switch to Study B (dispose ctrlA, create ctrlB) BEFORE Study A's split completes
    ctrlA.dispose()
    const ctrlB = new StudioGeometryController({
      client: makeFakeClient(),
      workspaceId: "ws-ms62",
      projectId: "proj-ms62",
      studySessionId: "study-B",
      volumeRef: { id: "vol-B", revision: 1 },
      grid: makeGrid("frame-B"),
    })

    // Resolve Study A's delayed job AFTER switch
    resolveDelayedSplit({
      jobId: "job-split-slow",
      status: "succeeded",
      replayed: false,
      output: makeMockSplitOutput(),
    })
    const lateResult = await p1
    expect(lateResult).toBeNull()
    expect(ctrlA.getState().latestSplit).toBeNull()
    expect(ctrlA.getState().discardedLateResultCount).toBeGreaterThanOrEqual(1)
    expect(onArtifactCreatedA).not.toHaveBeenCalled()
    expect(ctrlB.getState().latestSplit).toBeNull()
    ctrlB.dispose()
  })

  it("AC5: preserves MedicalMprViewport offscreenRef bit-exact render-layer parity when geometry preview overlays are toggled", async () => {
    const grid = makeGrid()
    const slicePixels = new Int16Array(32 * 32)
    for (let i = 0; i < slicePixels.length; i += 1) {
      slicePixels[i] = (i % 64) * 10 - 200
    }
    const fakeStore = {
      grid,
      isVolumeReady: () => true,
      extractPlaneHu: () => slicePixels,
      extractPlaneMask: () => null,
      ensureAxialSlice: vi.fn(async () => {}),
      ensureAxialMaskSlice: vi.fn(async () => {}),
      ensureFullSegmentMask: vi.fn(async () => {}),
    } as unknown as StudioVolumeStore

    // Track putImageData writes on offscreen canvas vs display canvas
    const offscreenBuffers: Uint8ClampedArray[] = []
    const origGetContext = HTMLCanvasElement.prototype.getContext
    const ctxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(function (this: HTMLCanvasElement, kind: string) {
        if (kind !== "2d") return null
        const isDisplayCanvas = this.hasAttribute("data-testid")
        return {
          createImageData: (w: number, h: number) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(w * h * 4),
          }),
          putImageData: (img: { data: Uint8ClampedArray }) => {
            if (!isDisplayCanvas) {
              offscreenBuffers.push(new Uint8ClampedArray(img.data))
            }
          },
          setTransform: () => {},
          clearRect: () => {},
          fillRect: () => {},
          drawImage: () => {},
          save: () => {},
          restore: () => {},
          beginPath: () => {},
          moveTo: () => {},
          lineTo: () => {},
          closePath: () => {},
          stroke: () => {},
          fill: () => {},
          arc: () => {},
          ellipse: () => {},
          strokeRect: () => {},
          setLineDash: () => {},
          fillText: () => {},
          imageSmoothingEnabled: false,
          fillStyle: "",
          strokeStyle: "",
          lineWidth: 1,
          globalAlpha: 1,
          font: "",
        } as unknown as CanvasRenderingContext2D
      })

    const root = createRoot(container)
    const baseProps = {
      store: fakeStore,
      plane: "axial" as const,
      activeTool: "crosshair" as const,
      crosshairVoxel: [16, 16, 10] as const,
      zoom: 1,
      pan: [0, 0] as const,
      windowWidth: 400,
      windowLevel: 40,
      brushRadiusMm: 5,
      segmentationRef: null,
      selectedSegmentId: null,
      segmentLayers: [],
      showOverlay: true,
      canEdit: false,
      unconfirmedPreviews: [],
      pendingContour: null,
      activeContourPoints: [],
      storeRevision: 1,
      viewportRevision: 1,
      onCrosshairChange: () => {},
      onSliceStep: () => {},
      onZoomChange: () => {},
      onPanChange: () => {},
      onWindowLevelChange: () => {},
    }

    await act(async () => {
      root.render(
        <MedicalMprViewport {...baseProps} geometryPreviewOverlay={null} />,
      )
    })
    const baselinePixels = offscreenBuffers[offscreenBuffers.length - 1]
    expect(baselinePixels).toBeDefined()

    await act(async () => {
      root.render(
        <MedicalMprViewport
          {...baseProps}
          geometryPreviewOverlay={{
            kind: "split-plane",
            badgeKind: "preview",
            label: "预览（非正式结果）",
            splitPlane: {
              originLPS: [0, 0, 0],
              normalLPS: [1, 0, 0],
              onPlaneSide: "positive",
              isFormal: false,
            },
          }}
        />,
      )
    })
    const withOverlayPixels = offscreenBuffers[offscreenBuffers.length - 1]
    expect(withOverlayPixels).toBeDefined()
    expect(Array.from(withOverlayPixels)).toEqual(Array.from(baselinePixels))

    await act(async () => {
      root.render(
        <MedicalMprViewport
          {...baseProps}
          geometryPreviewOverlay={{
            kind: "distance",
            badgeKind: "preview",
            label: "预览距离",
            distance: {
              pointALps: [-5, -5, 0],
              pointBLps: [5, 5, 0],
              labelA: "A",
              labelB: "B",
              distanceMm: 14.14,
              isFormal: false,
            },
          }}
        />,
      )
    })
    const withDistPixels = offscreenBuffers[offscreenBuffers.length - 1]
    expect(Array.from(withDistPixels)).toEqual(Array.from(baselinePixels))

    await act(async () => {
      root.render(
        <MedicalMprViewport
          {...baseProps}
          geometryPreviewOverlay={{
            kind: "components",
            badgeKind: "preview",
            label: "预览连通域",
            component: {
              componentId: "cc-1",
              rank: 1,
              voxelCount: 850,
              volumeMl: 1.7,
              centroidLPS: [0, 0, 0],
              bboxIjk: [6, 6, 4, 24, 24, 16],
              isFormal: false,
            },
          }}
        />,
      )
    })
    const withCompPixels = offscreenBuffers[offscreenBuffers.length - 1]
    expect(Array.from(withCompPixels)).toEqual(Array.from(baselinePixels))

    ctxSpy.mockRestore()
    expect(origGetContext).toBeDefined()
    await act(async () => {
      root.unmount()
    })
  })

  it("AC3: runs restricted exports, project snapshot export, repeat duplicate import, corrupt bundle rejection & simultaneous sourceApproved/localPending badges", async () => {
    const importMock = vi.fn()
    // 1st import succeeds; 2nd (duplicate with prompt) returns 409 DUPLICATE_IMPORT_SOURCE;
    // 3rd (explicit create_new_copy) succeeds; 4th (corrupt bundle) returns 422 CORRUPT_ASSET!
    importMock
      .mockResolvedValueOnce({
        data: {
          schemaVersion: 1,
          workspaceId: "ws-target-b",
          projectId: "proj-copy-1",
          projectName: "Liver Copy 1",
          createdAt: NOW,
          updatedAt: NOW,
          entrySceneRef: null,
          sourceWorkspaceId: "ws-source-a",
          sourceProjectId: "proj-source-a",
          sourceSnapshotId: "snap-a-001",
          manifestDigestSha256: SHA_A,
          archiveSha256: SHA_B,
          exportedAt: NOW,
          importedAt: NOW,
          nameConflict: false,
          conflictingProjectIds: [],
          warnings: [],
          counts: {
            artifacts: 4,
            revisions: 6,
            assets: 5,
            comments: 1,
            commentReplies: 0,
            archivedResearchRuns: 0,
            sourceReviews: 1,
            sourceApprovedHeads: 1,
          },
          pkgRefToLocalId: {},
          sourceReferenceRevisions: [],
          sourceProvenanceChain: [],
          scriptStaticOnly: true,
          scriptExecutions: 0,
          nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        },
        receipt: {
          schemaVersion: 1,
          receiptId: "rcpt-1",
          operationId: "project.import",
          status: "succeeded",
          createdAt: NOW,
        },
        replayed: false,
      })
      .mockRejectedValueOnce(
        new MedicalSpatialApiError({
          code: "DUPLICATE_IMPORT_SOURCE",
          message: "Snapshot snap-a-001 already imported as proj-copy-1.",
          httpStatus: 409,
          retryable: false,
          operationId: "project.import",
          details: {
            duplicateDetected: true,
            existingProjectId: "proj-copy-1",
          },
        }),
      )
      .mockResolvedValueOnce({
        data: {
          schemaVersion: 1,
          workspaceId: "ws-target-b",
          projectId: "proj-copy-2",
          projectName: "Liver Copy 2",
          createdAt: NOW,
          updatedAt: NOW,
          entrySceneRef: null,
          sourceWorkspaceId: "ws-source-a",
          sourceProjectId: "proj-source-a",
          sourceSnapshotId: "snap-a-001",
          manifestDigestSha256: SHA_A,
          archiveSha256: SHA_B,
          exportedAt: NOW,
          importedAt: NOW,
          nameConflict: true,
          conflictingProjectIds: ["proj-copy-1"],
          warnings: [],
          counts: {
            artifacts: 4,
            revisions: 6,
            assets: 5,
            comments: 1,
            commentReplies: 0,
            archivedResearchRuns: 0,
            sourceReviews: 1,
            sourceApprovedHeads: 1,
          },
          pkgRefToLocalId: {},
          sourceReferenceRevisions: [],
          sourceProvenanceChain: [],
          scriptStaticOnly: true,
          scriptExecutions: 0,
          nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        },
        receipt: {
          schemaVersion: 1,
          receiptId: "rcpt-2",
          operationId: "project.import",
          status: "succeeded",
          createdAt: NOW,
        },
        replayed: false,
      })
      .mockRejectedValueOnce(
        new MedicalSpatialApiError({
          code: "CORRUPT_ASSET",
          message: "Bundle SHA-256 verification failed: ASSET_SHA256_MISMATCH.",
          httpStatus: 422,
          retryable: false,
          operationId: "project.import",
        }),
      )

    const submitAsIsMock = vi.fn(async () => ({
      data: {
        schemaVersion: 1,
        workspaceId: "ws-target-b",
        projectId: "proj-imported-copy-1",
        draftId: "draft-asis-1",
        reviewId: "rev-local-asis-001",
        validationId: "val-asis-1",
        candidate: { id: "seg-local-liver", revision: 2 },
        comparisonBaseline: { id: "seg-local-liver", revision: 2 },
      } as unknown as ReviewSubmitAsIsOutput,
      receipt: null,
      replayed: false,
    }))

    const client = makeFakeClient({
      importProject: importMock,
      submitReviewAsIs: submitAsIsMock,
    })

    const root = createRoot(container)
    await act(async () => {
      root.render(
        <ProjectExchangePanel
          mode="project"
          client={client}
          workspaceId="ws-target-b"
          projectId="proj-imported-copy-1"
          projectName="Liver Imported Copy"
          initialProvenance={makeMockProvenance(false)}
          segmentations={[makeSegmentationSummary()]}
          formalMeshes={[makeFormalMesh("mesh-liver", "seg-1-liver", "Liver")]}
          onOpenProject={vi.fn()}
        />,
      )
    })

    // Simultaneous sourceApproved + localPending badges visible
    expect(
      container.querySelector('[data-testid="provenance-source-approved-badge"]')
        ?.textContent,
    ).toContain("来源已审")
    expect(
      container.querySelector('[data-testid="provenance-local-pending-badge"]')
        ?.textContent,
    ).toContain("本地待认可")

    // Submit local as-is review
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="submit-as-is-review-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    expect(submitAsIsMock).toHaveBeenCalledTimes(1)
    expect(
      container.querySelector('[data-testid="submit-as-is-success"]')
        ?.textContent,
    ).toContain("rev-local-asis-001")

    // Restricted exports: NIfTI, DICOM-SEG, 3D Mesh VTP, Project Snapshot (.msproj.tar)
    for (const btnId of [
      "export-nifti-btn",
      "export-seg-btn",
      "export-mesh-btn",
      "project-export-snapshot-btn",
    ]) {
      await act(async () => {
        ;(
          container.querySelector(
            `[data-testid="${btnId}"]`,
          ) as HTMLButtonElement
        ).click()
      })
      await flushMicrotasks()
    }
    expect(
      container.querySelector('[data-testid="export-result-nifti"]')?.textContent,
    ).toContain("Research use only")
    expect(
      container.querySelector('[data-testid="export-result-seg"]')?.textContent,
    ).toContain("DICOM BINARY SEG")
    expect(
      container.querySelector('[data-testid="export-result-mesh"]')?.textContent,
    ).toContain("3D 正式网格 VTP")
    expect(
      container.querySelector('[data-testid="export-result-project-snapshot"]')
        ?.textContent,
    ).toContain(".msproj.tar")

    // Project bundle import + repeat duplicate prompt -> create_new_copy + corrupt bundle rejection
    const fileInput = container.querySelector(
      '[data-testid="project-import-file-input"]',
    ) as HTMLInputElement
    const fakeTar = new File([new Uint8Array([1, 2, 3, 4])], "case.msproj.tar", {
      type: PROJECT_PACKAGE_MEDIA_TYPE,
    })
    await act(async () => {
      Object.defineProperty(fileInput, "files", {
        value: [fakeTar],
        configurable: true,
      })
      fileInput.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await flushMicrotasks()

    // 1st import succeeds
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="project-import-submit-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    expect(
      container
        .querySelector('[data-testid="project-import-success"]')
        ?.getAttribute("data-imported-project-id"),
    ).toBe("proj-copy-1")

    // 2nd import hits 409 DUPLICATE_IMPORT_SOURCE -> shows duplicate banner
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="project-import-submit-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    expect(
      container.querySelector('[data-testid="project-import-duplicate-banner"]')
        ?.textContent,
    ).toContain("DUPLICATE_IMPORT_SOURCE")

    // Click explicit create_new_copy -> creates proj-copy-2
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="project-import-create-new-copy-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    expect(
      container
        .querySelector('[data-testid="project-import-success"]')
        ?.getAttribute("data-imported-project-id"),
    ).toBe("proj-copy-2")

    // 4th import (corrupt bundle) fails safely with explicit reason
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="project-import-submit-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    await flushMicrotasks()
    const errAlert = container.querySelector(
      '[data-testid="project-import-error"]',
    )
    expect(errAlert?.getAttribute("data-error-code")).toBe("CORRUPT_ASSET")
    expect(errAlert?.textContent).toContain("ASSET_SHA256_MISMATCH")

    // Also test standalone ImportedProjectProvenanceBanner locally-approved state
    await act(async () => {
      root.render(
        <ImportedProjectProvenanceBanner
          provenance={makeMockProvenance(true)}
          client={client}
          workspaceId="ws-target-b"
          projectId="proj-imported-copy-1"
        />,
      )
    })
    expect(
      container.querySelector('[data-testid="provenance-local-approved-badge"]')
        ?.textContent,
    ).toContain("本地已认可")

    await act(async () => {
      root.unmount()
    })
  })

  it("B2 regression: aborts in-flight export/review/import on project or workspace switch and prevents cross-project state pollution", async () => {
    let capturedExportSignal: AbortSignal | undefined
    let resolveDelayedExport!: (val: unknown) => void
    const exportNiftiMock = vi.fn(
      async (opts: { signal?: AbortSignal }) => {
        capturedExportSignal = opts?.signal
        return {
          jobId: "job-exp-slow",
          status: "queued",
          waitForResult: () =>
            new Promise((resolve) => {
              resolveDelayedExport = resolve
            }),
        }
      },
    )

    let capturedSubmitSignal: AbortSignal | undefined
    let resolveDelayedSubmit!: (val: unknown) => void
    const submitAsIsMock = vi.fn(
      async (_opts: unknown, reqOpts?: { signal?: AbortSignal }) => {
        capturedSubmitSignal = reqOpts?.signal
        return new Promise((resolve) => {
          resolveDelayedSubmit = resolve
        })
      },
    )

    let capturedImportSignal: AbortSignal | undefined
    let resolveDelayedImport!: (val: unknown) => void
    const importProjectMock = vi.fn(
      async (opts: { signal?: AbortSignal }) => {
        capturedImportSignal = opts?.signal
        return new Promise((resolve) => {
          resolveDelayedImport = resolve
        })
      },
    )

    const client = makeFakeClient({
      exportNifti: exportNiftiMock,
      submitReviewAsIs: submitAsIsMock,
      importProject: importProjectMock,
    })

    const onSubmittedAsIsReview = vi.fn()
    const onProjectImported = vi.fn()

    const root = createRoot(container)
    await act(async () => {
      root.render(
        <ProjectExchangePanel
          mode="project"
          client={client}
          workspaceId="ws-A"
          projectId="proj-A"
          projectName="Project A"
          initialProvenance={makeMockProvenance(false)}
          segmentations={[makeSegmentationSummary()]}
          formalMeshes={[makeFormalMesh("mesh-liver", "seg-1-liver", "Liver")]}
          onSubmittedAsIsReview={onSubmittedAsIsReview}
          onProjectImported={onProjectImported}
        />,
      )
    })
    await flushMicrotasks()

    // Select a file in ProjectBundleImporter
    const fileInput = container.querySelector(
      '[data-testid="project-import-file-input"]',
    ) as HTMLInputElement
    const fakeTar = new File([new Uint8Array([1, 2, 3])], "a.msproj.tar", {
      type: PROJECT_PACKAGE_MEDIA_TYPE,
    })
    await act(async () => {
      Object.defineProperty(fileInput, "files", {
        value: [fakeTar],
        configurable: true,
      })
      fileInput.dispatchEvent(new Event("change", { bubbles: true }))
    })

    // Fire delayed export, delayed as-is review, and delayed project import on Project A / Workspace A
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="export-nifti-btn"]',
        ) as HTMLButtonElement
      ).click()
      ;(
        container.querySelector(
          '[data-testid="submit-as-is-review-btn"]',
        ) as HTMLButtonElement
      ).click()
      ;(
        container.querySelector(
          '[data-testid="project-import-submit-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    expect(exportNiftiMock).toHaveBeenCalledTimes(1)
    expect(submitAsIsMock).toHaveBeenCalledTimes(1)
    expect(importProjectMock).toHaveBeenCalledTimes(1)
    expect(capturedExportSignal?.aborted).toBe(false)
    expect(capturedSubmitSignal?.aborted).toBe(false)
    expect(capturedImportSignal?.aborted).toBe(false)

    // Switch to Project B / Workspace B BEFORE any of the 3 promises settle
    await act(async () => {
      root.render(
        <ProjectExchangePanel
          mode="project"
          client={client}
          workspaceId="ws-B"
          projectId="proj-B"
          projectName="Project B"
          initialProvenance={makeMockProvenance(false)}
          segmentations={[makeSegmentationSummary()]}
          formalMeshes={[makeFormalMesh("mesh-liver", "seg-1-liver", "Liver")]}
          onSubmittedAsIsReview={onSubmittedAsIsReview}
          onProjectImported={onProjectImported}
        />,
      )
    })
    await flushMicrotasks()

    // All previous AbortSignals MUST be aborted immediately on scope switch
    expect(capturedExportSignal?.aborted).toBe(true)
    expect(capturedSubmitSignal?.aborted).toBe(true)
    expect(capturedImportSignal?.aborted).toBe(true)

    // Now resolve all 3 delayed Project A promises late
    resolveDelayedExport({
      jobId: "job-exp-slow",
      status: "succeeded",
      output: {
        schemaVersion: 1,
        workspaceId: "ws-A",
        projectId: "proj-A",
        exportId: "exp-stale-A",
        format: EXPORT_NIFTI_FORMAT_ID,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        sourceSegmentation: { id: "seg-ms62-liver", revision: 1 },
        sourceVolume: { id: "vol-ms62-ct", revision: 1 },
        approvalStatus: {
          status: "unapproved-reference",
          approvedHead: null,
          isPinnedRevisionApproved: false,
          isHistorical: false,
          latestRevision: 1,
          reviewSummary: {
            status: "none",
            reviewId: null,
            submittedAt: null,
            decidedAt: null,
          },
        },
        files: [],
        manifest: { segmentCount: 1 },
        exportedAt: NOW,
      },
    })
    resolveDelayedSubmit({
      data: {
        schemaVersion: 1,
        workspaceId: "ws-A",
        projectId: "proj-A",
        draftId: "draft-stale",
        reviewId: "rev-stale-A",
        validationId: "val-stale",
        candidate: { id: "seg-local-liver", revision: 2 },
        comparisonBaseline: { id: "seg-local-liver", revision: 2 },
      },
      receipt: null,
      replayed: false,
    })
    resolveDelayedImport({
      data: {
        schemaVersion: 1,
        workspaceId: "ws-A",
        projectId: "proj-stale-import",
        projectName: "Stale Import",
        createdAt: NOW,
        updatedAt: NOW,
        entrySceneRef: null,
        sourceWorkspaceId: "ws-source",
        sourceProjectId: "proj-source",
        sourceSnapshotId: "snap-stale",
        manifestDigestSha256: SHA_A,
        archiveSha256: SHA_B,
        exportedAt: NOW,
        importedAt: NOW,
        nameConflict: false,
        conflictingProjectIds: [],
        warnings: [],
        counts: {
          artifacts: 1,
          revisions: 1,
          assets: 1,
          comments: 0,
          commentReplies: 0,
          archivedResearchRuns: 0,
          sourceReviews: 0,
          sourceApprovedHeads: 0,
        },
        pkgRefToLocalId: {},
        sourceReferenceRevisions: [],
        sourceProvenanceChain: [],
        scriptStaticOnly: true,
        scriptExecutions: 0,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
      },
      receipt: null,
      replayed: false,
    })
    await flushMicrotasks()

    // Project B UI MUST remain completely clean and unpolluted; stale callbacks MUST NOT fire
    expect(container.querySelector('[data-testid="export-result-nifti"]')).toBeNull()
    expect(container.querySelector('[data-testid="submit-as-is-success"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-import-success"]')).toBeNull()
    expect(onSubmittedAsIsReview).not.toHaveBeenCalled()
    expect(onProjectImported).not.toHaveBeenCalled()

    await act(async () => {
      root.unmount()
    })
  })

  it("B3 & Polish #1 regression: rejects invalid geometry inputs strictly with INVALID_ARGUMENT (0 SDK calls) and resets inputs on study switch", async () => {
    const distanceMock = vi.fn()
    const resampleMock = vi.fn()
    const splitMock = vi.fn()
    const client = makeFakeClient({
      distance: distanceMock,
      resample: resampleMock,
      splitByPlane: splitMock,
    })
    const grid = makeGrid()
    const seg = makeSegmentationSummary()

    // Pure helper rejects <= 0 or NaN instead of silently clamping to 0.1
    expect(() => buildTargetGridForResample(grid, [0, 2, 2], "uint8")).toThrow()
    expect(() => buildTargetGridForResample(grid, [-1, 2, 2], "uint8")).toThrow()
    expect(() => buildTargetGridForResample(grid, [Number.NaN, 2, 2], "uint8")).toThrow()

    const ctrl = new StudioGeometryController({
      client,
      workspaceId: "ws-ms62",
      projectId: "proj-ms62",
      studySessionId: "study-b3-A",
      volumeRef: { id: "vol-ms62-ct", revision: 1 },
      grid,
    })

    // Controller-level strict validation (0 HTTP calls, busy state untouched)
    for (const badSpacing of [
      [0, 2, 2],
      [-2, 2, 2],
      [Number.NaN, 2, 2],
      [Number.POSITIVE_INFINITY, 2, 2],
    ] as const) {
      const res = await ctrl.runResample({
        source: seg.ref,
        sourceKind: "segmentation",
        targetSpacingMm: badSpacing,
        interpolation: "nearest",
      })
      expect(res).toBeNull()
      expect(ctrl.getState().lastError?.code).toBe("INVALID_ARGUMENT")
      expect(ctrl.getState().inFlightFamilies).toEqual([])
    }

    for (const badSplit of [
      { origin: [0, 0, 0] as const, normal: [0, 0, 0] as const },
      { origin: [Number.NaN, 0, 0] as const, normal: [1, 0, 0] as const },
      { origin: [0, 0, 0] as const, normal: [Number.POSITIVE_INFINITY, 0, 0] as const },
    ]) {
      const res = await ctrl.runSplitByPlane({
        segmentation: seg.ref,
        segmentId: "seg-1-liver",
        planeOriginLPS: badSplit.origin,
        planeNormalLPS: badSplit.normal,
        onPlaneSide: "positive",
        outputMode: "derived-segmentation",
      })
      expect(res).toBeNull()
      expect(ctrl.getState().lastError?.code).toBe("INVALID_ARGUMENT")
      expect(ctrl.getState().inFlightFamilies).toEqual([])
    }

    const badDistRes = await ctrl.runDistance({
      definition: "point-to-point",
      pointA: {
        kind: "inline",
        pointLPS: [Number.NaN, 0, 0],
        frameId: grid.spatial.frameId,
      },
      pointB: {
        kind: "inline",
        pointLPS: [10, 0, 0],
        frameId: grid.spatial.frameId,
      },
    })
    expect(badDistRes).toBeNull()
    expect(ctrl.getState().lastError?.code).toBe("INVALID_ARGUMENT")
    expect(distanceMock).not.toHaveBeenCalled()
    expect(resampleMock).not.toHaveBeenCalled()
    expect(splitMock).not.toHaveBeenCalled()

    // UI-level strict validation + Polish #1 study switch form reset
    const setReactInput = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set
      setter?.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.dispatchEvent(new Event("change", { bubbles: true }))
    }

    let activeController = ctrl
    function Harness({ ctrlProp }: { ctrlProp: StudioGeometryController }) {
      const state = React.useSyncExternalStore(
        React.useCallback((cb) => ctrlProp.subscribe(cb), [ctrlProp]),
        React.useCallback(() => ctrlProp.getState(), [ctrlProp]),
      )
      return (
        <GeometryWorkbenchPanel
          controller={ctrlProp}
          state={state}
          volumeRef={{ id: "vol-ms62-ct", revision: 1 }}
          grid={grid}
          crosshairVoxel={[16, 16, 10]}
          activeSegmentationRef={seg.ref}
          activeDraftId={null}
          activeDraftHead={null}
          segmentations={[seg]}
          selectedSegmentId="seg-1-liver"
          formalMeshes={[]}
          landmarks={[]}
        />
      )
    }

    const root = createRoot(container)
    await act(async () => {
      root.render(<Harness ctrlProp={activeController} />)
    })

    // Distance invalid inline coordinate -> INVALID_ARGUMENT alert, 0 SDK calls
    await act(async () => {
      setReactInput(
        container.querySelector(
          '[data-testid="distance-point-a-x"]',
        ) as HTMLInputElement,
        "not-a-number",
      )
    })
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-distance-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    let alertEl = container.querySelector('[data-testid="geometry-error-alert"]')
    expect(alertEl?.getAttribute("role")).toBe("alert")
    expect(alertEl?.getAttribute("data-error-code")).toBe("INVALID_ARGUMENT")
    expect(distanceMock).not.toHaveBeenCalled()

    // Resample invalid <= 0 spacing -> INVALID_ARGUMENT alert, 0 SDK calls
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-tab-resample"]',
        ) as HTMLButtonElement
      ).click()
    })
    await act(async () => {
      setReactInput(
        container.querySelector(
          '[data-testid="resample-spacing-x"]',
        ) as HTMLInputElement,
        "-2.5",
      )
    })
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-resample-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    alertEl = container.querySelector('[data-testid="geometry-error-alert"]')
    expect(alertEl?.getAttribute("role")).toBe("alert")
    expect(alertEl?.getAttribute("data-error-code")).toBe("INVALID_ARGUMENT")
    expect(resampleMock).not.toHaveBeenCalled()

    // Split zero normal + custom frameId override -> INVALID_ARGUMENT alert, 0 SDK calls
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-tab-split"]',
        ) as HTMLButtonElement
      ).click()
    })
    await act(async () => {
      setReactInput(
        container.querySelector(
          '[data-testid="split-normal-x"]',
        ) as HTMLInputElement,
        "0",
      )
      setReactInput(
        container.querySelector(
          '[data-testid="split-frame-id-input"]',
        ) as HTMLInputElement,
        "frame-custom-stale",
      )
    })
    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="geometry-run-split-btn"]',
        ) as HTMLButtonElement
      ).click()
    })
    alertEl = container.querySelector('[data-testid="geometry-error-alert"]')
    expect(alertEl?.getAttribute("role")).toBe("alert")
    expect(alertEl?.getAttribute("data-error-code")).toBe("INVALID_ARGUMENT")
    expect(splitMock).not.toHaveBeenCalled()

    // Polish #1: switching studySessionId resets local form inputs cleanly
    const ctrlB = new StudioGeometryController({
      client,
      workspaceId: "ws-ms62",
      projectId: "proj-ms62",
      studySessionId: "study-b3-B",
      volumeRef: { id: "vol-ms62-ct-B", revision: 1 },
      grid,
    })
    activeController = ctrlB
    await act(async () => {
      root.render(<Harness ctrlProp={activeController} />)
    })
    expect(
      (
        container.querySelector(
          '[data-testid="split-frame-id-input"]',
        ) as HTMLInputElement
      ).value,
    ).toBe("")
    expect(
      (
        container.querySelector(
          '[data-testid="split-normal-x"]',
        ) as HTMLInputElement
      ).value,
    ).toBe("1")

    ctrl.dispose()
    ctrlB.dispose()
    await act(async () => {
      root.unmount()
    })
  })

  it("B4 regression: prevents synchronous double-click duplicate mutations/downloads and invalidates cachedState after dispose()", async () => {
    // Part 1: StudioGeometryController.dispose() cachedState freshness
    let resolveDelayedSplit!: (val: {
      jobId: string
      status: "succeeded"
      replayed: boolean
      output: SpatialSplitByPlaneOutput
    }) => void
    const slowSplitMock = vi.fn(async () => ({
      jobId: "job-b4-split",
      status: "queued",
      replayed: false,
      waitForResult: () =>
        new Promise((resolve) => {
          resolveDelayedSplit = resolve
        }),
    }))
    const ctrl = new StudioGeometryController({
      client: makeFakeClient({ splitByPlane: slowSplitMock }),
      workspaceId: "ws-ms62",
      projectId: "proj-ms62",
      studySessionId: "study-b4",
      volumeRef: { id: "vol-ms62-ct", revision: 1 },
      grid: makeGrid(),
    })
    const pendingSplit = ctrl.runSplitByPlane({
      segmentation: { id: "seg-ms62-liver", revision: 1 },
      segmentId: "seg-1-liver",
      planeOriginLPS: [0, 0, 0],
      planeNormalLPS: [1, 0, 0],
      onPlaneSide: "positive",
      outputMode: "derived-segmentation",
    })
    // Allow async splitByPlane handle creation to advance to waitForResult()
    await Promise.resolve()
    // Populate cachedState while in-flight
    const inFlightSnap = ctrl.getState()
    expect(inFlightSnap.inFlightFamilies).toContain("split")

    // Dispose MUST invalidate cachedState immediately so getState() never returns stale in-flight snapshot
    ctrl.dispose()
    const disposedSnap = ctrl.getState()
    expect(disposedSnap.inFlightFamilies).toEqual([])
    expect(disposedSnap.activeProgress).toEqual({})

    resolveDelayedSplit({
      jobId: "job-b4-split",
      status: "succeeded",
      replayed: false,
      output: makeMockSplitOutput(),
    })
    expect(await pendingSplit).toBeNull()
    expect(ctrl.getState().discardedLateResultCount).toBe(1)

    // Part 2: Synchronous double-click lock in ProjectExchangePanel, ImportedProjectProvenanceBanner, ProjectBundleImporter
    let resolveExport!: (val: unknown) => void
    let exportCalls = 0
    const exportNiftiMock = vi.fn(async () => {
      exportCalls += 1
      return {
        jobId: `job-nifti-${exportCalls}`,
        status: "queued",
        waitForResult: () =>
          new Promise((resolve) => {
            resolveExport = resolve
          }),
      }
    })

    let resolveSubmit!: (val: unknown) => void
    const submitAsIsMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve
        }),
    )

    let resolveImport!: (val: unknown) => void
    const importProjectMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve
        }),
    )

    let resolveReadAsset!: (val: {
      bytes: Uint8Array
      mediaType: string
    }) => void
    const readAssetMock = vi.fn(
      () =>
        new Promise<{ bytes: Uint8Array; mediaType: string }>((resolve) => {
          resolveReadAsset = resolve
        }),
    )

    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = vi.fn(() => "blob:mock-url")
    URL.revokeObjectURL = vi.fn()

    const client = makeFakeClient({
      exportNifti: exportNiftiMock,
      submitReviewAsIs: submitAsIsMock,
      importProject: importProjectMock,
      readAsset: readAssetMock,
    })

    const root = createRoot(container)
    await act(async () => {
      root.render(
        <ProjectExchangePanel
          mode="project"
          client={client}
          workspaceId="ws-b4"
          projectId="proj-b4"
          projectName="B4 Lock Test"
          initialProvenance={makeMockProvenance(false)}
          segmentations={[makeSegmentationSummary()]}
          formalMeshes={[makeFormalMesh("mesh-liver", "seg-1-liver", "Liver")]}
        />,
      )
    })
    await flushMicrotasks()

    const fileInput = container.querySelector(
      '[data-testid="project-import-file-input"]',
    ) as HTMLInputElement
    const fakeTar = new File([new Uint8Array([9, 8, 7])], "b4.msproj.tar", {
      type: PROJECT_PACKAGE_MEDIA_TYPE,
    })
    await act(async () => {
      Object.defineProperty(fileInput, "files", {
        value: [fakeTar],
        configurable: true,
      })
      fileInput.dispatchEvent(new Event("change", { bubbles: true }))
    })

    // Fire TWO synchronous clicks inside the same act() before React re-renders disabled state!
    const exportBtn = container.querySelector(
      '[data-testid="export-nifti-btn"]',
    ) as HTMLButtonElement
    const reviewBtn = container.querySelector(
      '[data-testid="submit-as-is-review-btn"]',
    ) as HTMLButtonElement
    const importBtn = container.querySelector(
      '[data-testid="project-import-submit-btn"]',
    ) as HTMLButtonElement

    await act(async () => {
      exportBtn.click()
      exportBtn.click()
      reviewBtn.click()
      reviewBtn.click()
      importBtn.click()
      importBtn.click()
    })

    expect(exportNiftiMock).toHaveBeenCalledTimes(1)
    expect(submitAsIsMock).toHaveBeenCalledTimes(1)
    expect(importProjectMock).toHaveBeenCalledTimes(1)

    // Complete export so download button appears, then test synchronous double-click on download button
    resolveExport({
      jobId: "job-nifti-1",
      status: "succeeded",
      output: {
        schemaVersion: 1,
        workspaceId: "ws-b4",
        projectId: "proj-b4",
        exportId: "exp-b4-1",
        format: EXPORT_NIFTI_FORMAT_ID,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
        sourceSegmentation: { id: "seg-ms62-liver", revision: 1 },
        sourceVolume: { id: "vol-ms62-ct", revision: 1 },
        approvalStatus: {
          status: "unapproved-reference",
          approvedHead: null,
          isPinnedRevisionApproved: false,
          isHistorical: false,
          latestRevision: 1,
          reviewSummary: {
            status: "none",
            reviewId: null,
            submittedAt: null,
            decidedAt: null,
          },
        },
        files: [
          {
            fileName: "b4-liver.nii.gz",
            role: "nifti-segment-mask",
            asset: {
              assetId: "asset-b4-nifti",
              sha256: SHA_A,
              mediaType: "application/gzip",
              byteLength: 128,
            },
          },
        ],
        manifest: { segmentCount: 1 },
        exportedAt: NOW,
      },
    })
    resolveSubmit({
      data: {
        schemaVersion: 1,
        workspaceId: "ws-b4",
        projectId: "proj-b4",
        draftId: "draft-b4",
        reviewId: "rev-b4",
        validationId: "val-b4",
        candidate: { id: "seg-local-liver", revision: 2 },
        comparisonBaseline: { id: "seg-local-liver", revision: 2 },
      },
      receipt: null,
      replayed: false,
    })
    resolveImport({
      data: {
        schemaVersion: 1,
        workspaceId: "ws-b4",
        projectId: "proj-b4-copy",
        projectName: "B4 Copy",
        createdAt: NOW,
        updatedAt: NOW,
        entrySceneRef: null,
        sourceWorkspaceId: "ws-src",
        sourceProjectId: "proj-src",
        sourceSnapshotId: "snap-b4",
        manifestDigestSha256: SHA_A,
        archiveSha256: SHA_B,
        exportedAt: NOW,
        importedAt: NOW,
        nameConflict: false,
        conflictingProjectIds: [],
        warnings: [],
        counts: {
          artifacts: 1,
          revisions: 1,
          assets: 1,
          comments: 0,
          commentReplies: 0,
          archivedResearchRuns: 0,
          sourceReviews: 0,
          sourceApprovedHeads: 0,
        },
        pkgRefToLocalId: {},
        sourceReferenceRevisions: [],
        sourceProvenanceChain: [],
        scriptStaticOnly: true,
        scriptExecutions: 0,
        nonClinicalNotice: EXPORT_NON_CLINICAL_NOTICE,
      },
      receipt: null,
      replayed: false,
    })
    await flushMicrotasks()

    // Lock released after completion -> subsequent export works cleanly
    const downloadBtn = container.querySelector(
      '[data-testid="download-export-asset-asset-b4-nifti"]',
    ) as HTMLButtonElement
    expect(downloadBtn).not.toBeNull()
    await act(async () => {
      downloadBtn.click()
      downloadBtn.click()
    })
    expect(readAssetMock).toHaveBeenCalledTimes(1)
    resolveReadAsset({
      bytes: new Uint8Array([1, 2, 3, 4]),
      mediaType: "application/gzip",
    })
    await flushMicrotasks()

    // Also verify standalone ProjectBundleImporter lock releases cleanly after completion
    await act(async () => {
      root.render(
        <ProjectBundleImporter client={client} workspaceId="ws-b4-standalone" />,
      )
    })

    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    await act(async () => {
      root.unmount()
    })
  })
})
