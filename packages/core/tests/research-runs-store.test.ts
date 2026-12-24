import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  AlgorithmMeasurementPayloadSchema,
  type AuthPrincipal,
  ComponentsMeasurementPayloadSchema,
  DistanceMeasurementPayloadSchema,
  MeasurementPayloadSchema,
  MeshPayloadSchema,
  RunCancelOutputSchema,
  RunCompleteOutputSchema,
  RunCreateOutputSchema,
  RunInspectOutputSchema,
  RunListEventsOutputSchema,
  RunListOutputSchema,
  RunRecordStepOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_DISTANCE_MEASUREMENT_KIND,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
  SafeRunParamsSchema,
  SplitByPlaneMeasurementPayloadSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  CoreStoreError,
  OperationRegistry,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"
import { CURRENT_STORE_SCHEMA_VERSION } from "../src/migrations.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePrincipal(
  actorId: string,
  permissions: string[],
  overrides?: Partial<AuthPrincipal>,
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId,
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: ["ws-ms38"],
    allowedProjects: ["ws-ms38:*"],
    permissions,
    ...overrides,
  }
}

const ALL_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.PROJECT_READ,
  SERVICE_PERMISSIONS.PROJECT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
  SERVICE_PERMISSIONS.EVENTS_READ,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_DISPATCH,
  SERVICE_PERMISSIONS.REVIEW_APPROVE,
  SERVICE_PERMISSIONS.REVIEW_REJECT,
]

function makeGrid(frameId = "frame-ms38") {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient" as const,
      frameId,
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [16, 16, 8] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, -8,
      0, 1, 0, -8,
      0, 0, 2, -8,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function seedProjectFixtures(
  store: WorkspaceStore,
  projectId: string,
  suffix: string,
): {
  volumeRef: { id: string; revision: number }
  segRef: { id: string; revision: number }
  segTumorOnlyRef: { id: string; revision: number }
  meshLiverRef: { id: string; revision: number }
  volMeasLiverRef: { id: string; revision: number }
  compMeasLiverRef: { id: string; revision: number }
  distMeasLiverRef: { id: string; revision: number }
  splitMeasLiverRef: { id: string; revision: number }
  algMeasLiverRef: { id: string; revision: number }
  unrecognizedMeasRef: { id: string; revision: number }
  reviewLiverId: string
  reviewTumorId: string
} {
  const grid = makeGrid(`frame-${suffix}`)
  const volBytes = new Uint8Array(16 * 16 * 8 * 2)
  const volPut = store.putVolume({
    projectId,
    artifactId: `vol-${suffix}`,
    name: `CT ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-vol-${suffix}`,
    grid,
    bytes: volBytes,
  })
  const volumeRef = {
    id: volPut.revision.id,
    revision: volPut.revision.revision,
  }

  const dummyMask = new TextEncoder().encode(`MASK-${suffix}`)
  const dummySha = createHash("sha256").update(dummyMask).digest("hex")
  const segGrid = { ...grid, dtype: "uint8" as const }
  const makeSegEntry = (segId: string, num: number, label: string) => ({
    segmentId: segId,
    segmentNumber: num,
    label,
    voxelCount: 0,
    volumeMm3: 0,
    volumeMl: 0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    sliceDigestsSha256: Array.from({ length: 8 }, () => dummySha),
    logicalMaskSha256: dummySha,
    objectDigestSha256: dummySha,
    checkpointIndex: {
      schemaVersion: SCHEMA_VERSION,
      encodingVersion: 1 as const,
      codec: "zstd" as const,
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber: num,
      segmentLabel: label,
      referenceGrid: segGrid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0] as [number, number, number],
      rowStrideBytes: 0,
      voxelCount: 0,
      logicalMaskSha256: dummySha,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    },
    checkpointAssetId: null,
    checkpointAsset: null,
    referencedFrameCount: 0,
    zeroFilledSliceCount: 8,
    sourceFrameCount: 0,
    sourceSopReferences: [],
  })

  const segPut = store.putArtifact({
    projectId,
    artifactId: `seg-${suffix}`,
    kind: "segmentation",
    name: `Seg ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-seg-${suffix}`,
    operationName: "segmentation.import",
    mediaType: "application/octet-stream",
    assetRole: "mask-checkpoint",
    bytes: dummyMask,
    sources: [volumeRef],
    spatial: grid.spatial,
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      targetVolume: volumeRef,
      grid: segGrid,
      regularGrid: segGrid,
      overlapPolicy: "allow-overlap",
      approvedHead: null,
      referenceStatus: "unapproved-reference",
      sourceSeg: null,
      segmentCount: 2,
      segments: [
        makeSegEntry("seg-liver", 1, "Liver"),
        makeSegEntry("seg-tumor", 2, "Tumor"),
      ],
      overlapSummary: [],
      contentDigestSha256: dummySha,
      segmentationLogicalDigestSha256: dummySha,
    },
  })
  const segRef = { id: segPut.revision.id, revision: segPut.revision.revision }

  const segTumorOnlyPut = store.putArtifact({
    projectId,
    artifactId: `seg-tumor-only-${suffix}`,
    kind: "segmentation",
    name: `Seg Tumor Only ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-seg-tumor-${suffix}`,
    operationName: "segmentation.import",
    mediaType: "application/octet-stream",
    assetRole: "mask-checkpoint",
    bytes: dummyMask,
    sources: [volumeRef],
    spatial: grid.spatial,
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      targetVolume: volumeRef,
      grid: segGrid,
      regularGrid: segGrid,
      overlapPolicy: "allow-overlap",
      approvedHead: null,
      referenceStatus: "unapproved-reference",
      sourceSeg: null,
      segmentCount: 1,
      segments: [makeSegEntry("seg-tumor", 1, "Tumor")],
      overlapSummary: [],
      contentDigestSha256: dummySha,
      segmentationLogicalDigestSha256: dummySha,
    },
  })
  const segTumorOnlyRef = {
    id: segTumorOnlyPut.revision.id,
    revision: segTumorOnlyPut.revision.revision,
  }

  const nowIso = new Date().toISOString()
  const meshBytes = new TextEncoder().encode(`MESH-${suffix}`)
  const meshLiverPut = store.putArtifact({
    projectId,
    artifactId: `mesh-liver-${suffix}`,
    kind: "mesh",
    name: `Liver Mesh ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-mesh-liver-${suffix}`,
    operationName: "spatial.reconstruct",
    mediaType: "application/octet-stream",
    assetRole: "surface-binary",
    bytes: meshBytes,
    sources: [segRef],
    spatial: grid.spatial,
    payload: MeshPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "mesh",
      meshRole: "formal",
      sourceSegmentation: segRef,
      sourceSegmentationContentSha256: dummySha,
      sourceSegmentationLogicalDigestSha256: dummySha,
      sourceLogicalMaskSha256: dummySha,
      segmentId: "seg-liver",
      segmentNumber: 1,
      label: "Liver",
      frameId: grid.spatial.frameId,
      unit: "mm",
      coordinateSystem: "LPS",
      grid: segGrid,
      algorithmId: "vtk.flying-edges-3d",
      algorithmVersion: "1.0.0",
      vtkVersion: "9.7.2",
      isovalue: 0.5,
      boundaryPadVoxels: 1,
      parameters: {
        smoothingIterations: 0,
        smoothingPassBand: 0.1,
        decimationTargetReduction: 0,
      },
      cacheKeySha256: dummySha,
      isEmpty: true,
      vertexCount: 0,
      triangleCount: 0,
      rawDegenerateTriangleCount: 0,
      degenerateTriangleCount: 0,
      boundsLPS: null,
      cropGeometry: null,
      surfaceAreaMm2: 0,
      meshEnclosedVolumeMm3: 0,
      sourceMaskVoxelCount: 0,
      sourceMaskVolumeMm3: 0,
      sourceMaskVolumeMl: 0,
      volumeMeasurementNote: "test",
      surfaceSha256: dummySha,
      vtpAssetRef: null,
      binaryGeometryAssetRef: null,
      jobId: "job-seed-1",
      computedAt: nowIso,
    }),
  })
  const meshLiverRef = {
    id: meshLiverPut.revision.id,
    revision: meshLiverPut.revision.revision,
  }

  // All 5 measurement schemas referencing seg-liver (100% schema-valid!)
  const volMeasLiverPut = store.putArtifact({
    projectId,
    artifactId: `meas-vol-${suffix}`,
    kind: "measurement",
    name: `Vol Meas ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-meas-vol-${suffix}`,
    operationName: "spatial.volume",
    mediaType: "application/json",
    assetRole: "measurement-report",
    bytes: new TextEncoder().encode("{}"),
    sources: [segRef],
    spatial: grid.spatial,
    payload: MeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "spatial.volume",
      sourceSegmentation: segRef,
      sourceSegmentationContentSha256: dummySha,
      sourceSegmentationLogicalDigestSha256: dummySha,
      grid: segGrid,
      algorithmId: "spatial.volume.binary-voxel-count",
      algorithmVersion: "1.0.0",
      definition: "count(mask > 0) * abs(det(voxelToWorld[0:3,0:3])) mm^3; mL = mm^3 / 1000",
      toleranceMm3: 1e-6,
      overlapPolicy: "independent-per-segment",
      affineDeterminant: 2.0,
      voxelVolumeMm3: 2.0,
      segments: [
        {
          segmentId: "seg-liver",
          segmentNumber: 1,
          label: "Liver",
          voxelCount: 25,
          voxelVolumeMm3: 2.0,
          affineDeterminant: 2.0,
          volumeMm3: 50,
          volumeMl: 0.05,
          bboxIjk: null,
          isEmpty: false,
          sourceCheckpointAssetId: null,
          sourceLogicalMaskSha256: dummySha,
        },
      ],
      totalMeasuredSegments: 1,
      computedAt: nowIso,
    }),
  })

  const compMeasLiverPut = store.putArtifact({
    projectId,
    artifactId: `meas-comp-${suffix}`,
    kind: "measurement",
    name: `Comp Meas ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-meas-comp-${suffix}`,
    operationName: "segmentation.components",
    mediaType: "application/json",
    assetRole: "measurement-report",
    bytes: new TextEncoder().encode("{}"),
    sources: [segRef],
    spatial: grid.spatial,
    payload: ComponentsMeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "segmentation.components",
      sourceSegmentation: segRef,
      sourceSegmentationContentSha256: dummySha,
      sourceSegmentId: "seg-liver",
      sourceSegmentNumber: 1,
      sourceSegmentLabel: "Liver",
      sourceLogicalMaskSha256: dummySha,
      grid: segGrid,
      connectivity: "26-corner",
      connectivityDescription: "26-connected",
      minVoxels: 1,
      algorithmId: "segmentation.components.connected-labeling",
      algorithmVersion: "1.0.0",
      affineDeterminant: 2.0,
      voxelVolumeMm3: 2.0,
      totalSourceVoxels: 0,
      totalSourceVolumeMm3: 0,
      totalSourceVolumeMl: 0,
      totalComponentCount: 0,
      filteredComponentCount: 0,
      excludedComponentCount: 0,
      components: [],
      computedAt: nowIso,
    }),
  })

  const distMeasLiverPut = store.putArtifact({
    projectId,
    artifactId: `meas-dist-${suffix}`,
    kind: "measurement",
    name: `Dist Meas ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-meas-dist-${suffix}`,
    operationName: "spatial.distance",
    mediaType: "application/json",
    assetRole: "measurement-report",
    bytes: new TextEncoder().encode("{}"),
    sources: [meshLiverRef],
    spatial: grid.spatial,
    payload: DistanceMeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: SPATIAL_DISTANCE_MEASUREMENT_KIND,
      definition: "surface-to-surface",
      definitionDescription: "Minimum distance between surface meshes",
      unit: "mm",
      coordinateSystem: "LPS",
      frameId: grid.spatial.frameId,
      distanceMm: 12.5,
      pointA: [0, 0, 0],
      pointB: [12.5, 0, 0],
      midpointLPS: [6.25, 0, 0],
      deltaLPS: [12.5, 0, 0],
      isCoincident: false,
      surfacesIntersect: false,
      endpointA: {
        role: "A",
        label: "A",
        feature: "face-interior",
        sourceKind: "mesh",
        sourceArtifact: meshLiverRef,
        pointLPS: [0, 0, 0],
        triangleIndex: 0,
        barycentricCoords: [1, 0, 0],
        segmentId: "seg-liver",
        frameId: grid.spatial.frameId,
      },
      endpointB: {
        role: "B",
        label: "B",
        feature: "point",
        sourceKind: "inline",
        sourceArtifact: null,
        pointLPS: [12.5, 0, 0],
        triangleIndex: null,
        barycentricCoords: null,
        segmentId: null,
        frameId: grid.spatial.frameId,
      },
      algorithmId: "spatial.distance.surface-continuous-triangle-bvh",
      algorithmVersion: "1.0.0",
      engineVersion: "0.1.0",
      vtkVersion: "9.7.2",
      approximationMode: "exact-continuous-triangle",
      isApproximation: false,
      approximationSemantics: "exact",
      precisionMm: 1e-6,
      toleranceMm: 1e-4,
      maxErrorBoundMm: 0,
      distanceLowerBoundMm: 12.5,
      distanceUpperBoundMm: 12.5,
      errorModelDescription: "exact",
      simplificationParameters: null,
      sourceProvenance: [
        {
          role: "A",
          kind: "mesh",
          label: "Liver Mesh",
          artifact: meshLiverRef,
          segmentId: "seg-liver",
          sourceSegmentation: segRef,
          sourceLogicalMaskSha256: dummySha,
          surfaceSha256: dummySha,
          referenceArtifact: null,
          localPoint: null,
          localCoordinateSystem: null,
          appliedTransforms: [],
          frameId: grid.spatial.frameId,
          contentSha256: dummySha,
        },
        {
          role: "B",
          kind: "inline",
          label: "Inline Point",
          artifact: null,
          segmentId: null,
          sourceSegmentation: null,
          sourceLogicalMaskSha256: null,
          surfaceSha256: null,
          referenceArtifact: null,
          localPoint: [12.5, 0, 0],
          localCoordinateSystem: "LPS",
          appliedTransforms: [],
          frameId: grid.spatial.frameId,
          contentSha256: null,
        },
      ],
      sources: [meshLiverRef],
      isHistoricalAtComputation: false,
      staleSourcesAtComputation: [],
      diagnosticsAtComputation: [],
      resultDigestSha256: dummySha,
      jobId: "job-dist-seed-1",
      computedAt: nowIso,
    }),
  })

  const splitMeasLiverPut = store.putArtifact({
    projectId,
    artifactId: `meas-split-${suffix}`,
    kind: "measurement",
    name: `Split Meas ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-meas-split-${suffix}`,
    operationName: "spatial.splitByPlane",
    mediaType: "application/json",
    assetRole: "measurement-report",
    bytes: new TextEncoder().encode("{}"),
    sources: [segRef],
    spatial: grid.spatial,
    payload: SplitByPlaneMeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "spatial.splitByPlane",
      operationId: "spatial.splitByPlane",
      operationVersion: "1.0.0",
      algorithmId: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
      algorithmVersion: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
      sourceSegmentation: segRef,
      sourceSegmentationContentSha256: dummySha,
      sourceSegmentId: "seg-liver",
      sourceSegmentNumber: 1,
      sourceSegmentLabel: "Liver",
      sourceLogicalMaskSha256: dummySha,
      outputSegmentation: segRef,
      positiveOutput: {
        side: "positive",
        segmentation: segRef,
        segmentId: "seg-liver-pos",
        segmentNumber: 3,
        label: "Liver Pos",
        voxelCount: 12,
        volumeMm3: 24,
        volumeMl: 0.024,
        geometricRatio: 0.48,
        geometricPercent: 48,
        bboxIjk: null,
        isEmpty: false,
        logicalMaskSha256: dummySha,
      },
      negativeOutput: {
        side: "negative",
        segmentation: segRef,
        segmentId: "seg-liver-neg",
        segmentNumber: 4,
        label: "Liver Neg",
        voxelCount: 13,
        volumeMm3: 26,
        volumeMl: 0.026,
        geometricRatio: 0.52,
        geometricPercent: 52,
        bboxIjk: null,
        isEmpty: false,
        logicalMaskSha256: dummySha,
      },
      grid: segGrid,
      affineDeterminant: 2.0,
      voxelVolumeMm3: 2.0,
      plane: {
        originLPS: [0, 0, 0],
        inputNormalLPS: [0, 0, 1],
        unitNormalLPS: [0, 0, 1],
        inputNormalNorm: 1,
        planeToleranceMm: 1e-6,
        onPlaneSide: "positive",
        frameId: grid.spatial.frameId,
        coordinateSystem: "LPS",
        unit: "mm",
      },
      semantics: {
        coordinateBasis: "voxel-center-lps-mm",
        signedDistanceFormula:
          "d(i,j,k) = (voxelToWorld * [i,j,k,1] - planeOriginLPS) . unitNormalLPS",
        displayClipPlaneUsed: false,
        onPlaneSide: "positive",
        onPlaneOwnershipRule: "assigned to positive side",
        planeToleranceMm: 1e-6,
        unitNormalTolerance: 1e-3,
        zeroNormalEpsilon: 1e-9,
        normalReversalRule:
          "Negating planeNormalLPS negates d(i,j,k) for every voxel center: all strictly off-plane voxels (|d| > planeToleranceMm) swap sides exactly between positive and negative. On-plane voxels (|d| <= planeToleranceMm) continue to follow onPlaneSide; negating planeNormalLPS and flipping onPlaneSide swaps both outputs bit-for-bit identically even when onPlaneVoxelCount > 0.",
      },
      conservation: {
        sourceVoxelCount: 25,
        positiveVoxelCount: 12,
        negativeVoxelCount: 13,
        onPlaneVoxelCount: 0,
        intersectionVoxelCount: 0,
        unionVoxelCount: 25,
        voxelSumEqualsSource: true,
        unionEqualsSource: true,
        unionLogicalMaskSha256: dummySha,
        sourceVolumeMm3: 50,
        sourceVolumeMl: 0.05,
        positiveVolumeMm3: 24,
        positiveVolumeMl: 0.024,
        negativeVolumeMm3: 26,
        negativeVolumeMl: 0.026,
        volumeSumDeltaMm3: 0,
        positiveGeometricRatio: 0.48,
        negativeGeometricRatio: 0.52,
        positiveGeometricPercent: 48,
        negativeGeometricPercent: 52,
        geometricRatioScope: "research-only-geometric-volume",
        clinicalDisclaimer:
          "Geometric volume split ratios are for research-only spatial quantification and do not represent functional liver remnant (FLR), physiological reserve, or clinical resectability advice.",
      },
      computedAt: nowIso,
    }),
  })

  const algMeasLiverPut = store.putArtifact({
    projectId,
    artifactId: `meas-alg-${suffix}`,
    kind: "measurement",
    name: `Alg Meas ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-meas-alg-${suffix}`,
    operationName: "algorithm.submitResult",
    mediaType: "application/json",
    assetRole: "measurement-report",
    bytes: new TextEncoder().encode("{}"),
    sources: [segRef],
    spatial: grid.spatial,
    payload: AlgorithmMeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementType: "external-algorithm",
      measurementKind: "radiomics-stats",
      segmentId: "seg-liver",
      targetVolume: volumeRef,
      sourceSegmentation: segRef,
      regularGrid: grid,
      authorizedRoiIjk: null,
      resultAsset: {
        assetId: "asset-alg-1",
        sha256: dummySha,
        mediaType: "application/json",
        byteLength: 2,
      },
      data: { meanHu: 65 },
      dataDigestSha256: dummySha,
      externalAlgorithmProvenance: {
        schemaVersion: SCHEMA_VERSION,
        resultType: "derived-measurement",
        callerDeclared: {
          algorithmName: "ext-alg",
          algorithmVersion: "1.0.0",
          environment: "python-3.12",
          parameters: {},
          parametersHash: dummySha,
          declaredInputs: {
            sourceVolume: volumeRef,
            sourceVolumeDigestSha256: dummySha,
            sourceSegmentation: segRef,
            sourceSegmentationContentDigestSha256: dummySha,
            sourceSegmentLogicalMaskSha256: null,
            verifiedInputDigestSha256: null,
          },
        },
        coreMeasured: {
          actorId: "clinician-1",
          actorType: "human",
          principalKind: "cli",
          submittedAt: nowIso,
          uploadSessionId: "up-1",
          uploadFileName: "metrics.json",
          uploadExpiresAt: nowIso,
          measuredUploadSha256: dummySha,
          measuredUploadByteLength: 2,
          verifiedInputDigestSha256: dummySha,
          measuredOutputDigestSha256: dummySha,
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
    }),
  })

  const unrecognizedMeasPut = store.putArtifact({
    projectId,
    artifactId: `meas-unknown-${suffix}`,
    kind: "measurement",
    name: `Unknown Meas ${suffix}`,
    actorId: "clinician-1",
    idempotencyKey: `k-meas-unknown-${suffix}`,
    operationName: "probe.asyncCompute",
    mediaType: "application/json",
    assetRole: "probe-binary",
    bytes: new TextEncoder().encode("{}"),
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "probe.asyncCompute",
      seed: "unrecognized-for-segment-filter",
    },
  })

  // Create two drafts & reviews: one with seg-liver + seg-tumor, one with seg-tumor only
  const draftLiver = store.createDraft({
    projectId,
    draftId: `draft-liver-${suffix}`,
    base: segRef,
    actorId: "clinician-1",
    idempotencyKey: `k-dl-${suffix}`,
    inputHash: createHash("sha256").update(`dl-${suffix}`).digest("hex"),
  }).draft
  const emptyDiffSummary = {
    totalSegmentCount: 1,
    changedSegmentCount: 0,
    totalAddedVoxels: 0,
    totalRemovedVoxels: 0,
    netDeltaVoxels: 0,
    netVolumeDeltaMm3: 0,
    netVolumeDeltaMl: 0,
    changedSliceCount: 0,
    changedSlices: [],
    isEmptyDiff: true,
  }
  store.saveValidationReport({
    schemaVersion: SCHEMA_VERSION,
    validationId: `val-liver-${suffix}`,
    workspaceId: store.workspaceId,
    projectId,
    candidate: segRef,
    contentHash: dummySha,
    passed: true,
    checks: [
      {
        checkId: "chk-grid-1",
        kind: "spatial-grid",
        passed: true,
        message: "Grid verified",
      },
    ],
    verifiedAt: new Date().toISOString(),
    engineVersion: "0.1.0",
  })
  const reviewLiver = store.submitReviewRequest({
    projectId,
    draftId: draftLiver.draftId,
    reviewId: `rev-liver-${suffix}`,
    expectedCandidate: segRef,
    comparisonBaseline: segRef,
    contentHash: dummySha,
    validationId: `val-liver-${suffix}`,
    summary: emptyDiffSummary,
    perSegmentDiffs: [],
    actorId: "clinician-1",
    idempotencyKey: `k-rl-${suffix}`,
    inputHash: createHash("sha256").update(`rl-${suffix}`).digest("hex"),
  }).review

  const draftTumor = store.createDraft({
    projectId,
    draftId: `draft-tumor-${suffix}`,
    base: segTumorOnlyRef,
    actorId: "clinician-1",
    idempotencyKey: `k-dt-${suffix}`,
    inputHash: createHash("sha256").update(`dt-${suffix}`).digest("hex"),
  }).draft
  store.saveValidationReport({
    schemaVersion: SCHEMA_VERSION,
    validationId: `val-tumor-${suffix}`,
    workspaceId: store.workspaceId,
    projectId,
    candidate: segTumorOnlyRef,
    contentHash: dummySha,
    passed: true,
    checks: [
      {
        checkId: "chk-grid-1",
        kind: "spatial-grid",
        passed: true,
        message: "Grid verified",
      },
    ],
    verifiedAt: new Date().toISOString(),
    engineVersion: "0.1.0",
  })
  const reviewTumor = store.submitReviewRequest({
    projectId,
    draftId: draftTumor.draftId,
    reviewId: `rev-tumor-${suffix}`,
    expectedCandidate: segTumorOnlyRef,
    comparisonBaseline: segTumorOnlyRef,
    contentHash: dummySha,
    validationId: `val-tumor-${suffix}`,
    summary: emptyDiffSummary,
    perSegmentDiffs: [],
    actorId: "clinician-1",
    idempotencyKey: `k-rt-${suffix}`,
    inputHash: createHash("sha256").update(`rt-${suffix}`).digest("hex"),
  }).review

  return {
    volumeRef,
    segRef,
    segTumorOnlyRef,
    meshLiverRef,
    volMeasLiverRef: {
      id: volMeasLiverPut.revision.id,
      revision: volMeasLiverPut.revision.revision,
    },
    compMeasLiverRef: {
      id: compMeasLiverPut.revision.id,
      revision: compMeasLiverPut.revision.revision,
    },
    distMeasLiverRef: {
      id: distMeasLiverPut.revision.id,
      revision: distMeasLiverPut.revision.revision,
    },
    splitMeasLiverRef: {
      id: splitMeasLiverPut.revision.id,
      revision: splitMeasLiverPut.revision.revision,
    },
    algMeasLiverRef: {
      id: algMeasLiverPut.revision.id,
      revision: algMeasLiverPut.revision.revision,
    },
    unrecognizedMeasRef: {
      id: unrecognizedMeasPut.revision.id,
      revision: unrecognizedMeasPut.revision.revision,
    },
    reviewLiverId: reviewLiver.reviewId,
    reviewTumorId: reviewTumor.reviewId,
  }
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
    } catch {
      // ignore close error
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("MS-38 Research Runs — Migration v7, Monotonic Events, D03 Auth & Atomic Stop Races", () => {
  it("migrates a v6 workspace cleanly to v7 preserving pre-migration comment deliveries and passing verifyWorkspace()", async () => {
    const dir = makeTempDir("ms38-mig-")
    const v6 = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms38",
      targetSchemaVersion: 6,
    })
    openStores.push(v6)
    v6.createProject({ projectId: "proj-a", name: "Project A" })
    const seeded = seedProjectFixtures(v6, "proj-a", "mig")
    const clinician = makePrincipal("clinician-1", ALL_PERMS)
    const v6Reg = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => v6 }),
    )
    await v6Reg.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-cmt-v6",
      input: {
        commentId: "cmt-v6",
        volume: seeded.volumeRef,
        target: seeded.segTumorOnlyRef,
        segmentId: "seg-tumor",
        frameId: "frame-mig",
        anchor: { kind: "point", pointLPS: [0, 0, 0] },
        message: "Pre-migration v6 comment",
      },
    })
    expect(v6.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(6)
    v6.close()

    const v7 = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms38",
    })
    openStores.push(v7)
    expect(CURRENT_STORE_SCHEMA_VERSION).toBe(12)
    expect(v7.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(12)
    expect(v7.getWorkspaceInfo().appliedMigrations.map((m) => m.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ])
    expect(v7.getComment("cmt-v6")?.message).toBe("Pre-migration v6 comment")
    const verified = v7.verifyWorkspace()
    expect(verified.ok).toBe(true)
    expect(verified.foreignKeysOk).toBe(true)
    expect(verified.sqliteIntegrityOk).toBe(true)
  })

  it("pins initiator strictly from ctx.principal, enforces monotonic seq/parentStepId/budget/path-leak guard, distinguishes run/grant/review statuses, and survives restart", async () => {
    const dir = makeTempDir("ms38-lifecycle-")
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms38",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-a", name: "Liver Study" })
    const seeded = seedProjectFixtures(store, "proj-a", "life")
    const clinician = makePrincipal("clinician-1", ALL_PERMS, {
      actorType: "human",
    })
    const agent = makePrincipal("agent-research-1", ALL_PERMS, {
      actorType: "agent",
    })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    // Create comment + edit delivery grant
    await registry.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-cmt-life",
      input: {
        commentId: "cmt-life",
        volume: seeded.volumeRef,
        target: seeded.segTumorOnlyRef,
        segmentId: "seg-tumor",
        frameId: "frame-life",
        anchor: { kind: "point", pointLPS: [0, 0, 0] },
        message: "Inspect tumor border",
      },
    })
    await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-send-life",
      input: {
        commentId: "cmt-life",
        intent: "edit",
        grantId: "cgrant-life",
        deliveryId: "cdeliv-life",
        allowedSegments: ["seg-tumor"],
        roi: { roiIjk: [2, 7, 2, 7, 2, 3] },
      },
    })

    // 1. run.create with SPOOFED initiatorActorId/initiatorActorType -> ignored; pinned from ctx.principal!
    const createdRes = await registry.execute({
      operationId: "run.create",
      principal: agent,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-run-create-1",
      input: {
        runId: "run-life-1",
        title: "Tumor border analysis",
        question: "Check tumor boundary on axial slice 2",
        initiatorActorId: "spoofed-human-admin",
        initiatorActorType: "human",
        inputRevisions: [
          { role: "volume", artifact: seeded.volumeRef },
          {
            role: "segmentation",
            artifact: seeded.segTumorOnlyRef,
            segmentIds: ["seg-tumor"],
          },
        ],
        commentId: "cmt-life",
        deliveryId: "cdeliv-life",
        commentGrantId: "cgrant-life",
        budget: {
          maxSteps: 3,
          maxObservations: 2,
          maxJobs: 2,
          maxDurationMs: 60_000,
        },
      },
    })
    expect(createdRes.kind).toBe("sync")
    const created = RunCreateOutputSchema.parse(
      createdRes.kind === "sync" ? createdRes.response.data : null,
    )
    expect(created.run.initiatorActorId).toBe("agent-research-1")
    expect(created.run.initiatorActorType).toBe("agent")
    expect(created.run.latestSeq).toBe(1)
    expect(created.initialEvent.seq).toBe(1)
    expect(created.initialEvent.eventKind).toBe("run.started")
    expect(created.toolAuthorization.commentGrantId).toBe("cgrant-life")
    expect(created.toolAuthorization.allowMaskWrite).toBe(true)
    expect(created.toolAuthorization.allowReviewVerdict).toBe(false)
    expect(created.reviewSummary.approvedHeadMutatedByRun).toBe(false)

    // 2. Reject local filesystem paths & secret keys in step params!
    await expect(
      registry.execute({
        operationId: "run.recordStep",
        principal: agent,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: "k-step-bad-path",
        input: {
          runId: "run-life-1",
          operationId: "image.slice",
          params: { leakedPath: "D:\\Users\\secret\\scan.dcm" },
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    await expect(
      registry.execute({
        operationId: "run.recordStep",
        principal: agent,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: "k-step-bad-secret",
        input: {
          runId: "run-life-1",
          operationId: "image.slice",
          params: { api_key: "sk-secret-123" },
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // 3. Reject unknown parentStepId
    await expect(
      registry.execute({
        operationId: "run.recordStep",
        principal: agent,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: "k-step-bad-parent",
        input: {
          runId: "run-life-1",
          parentStepId: "nonexistent-parent",
          operationId: "image.slice",
        },
      }),
    ).rejects.toMatchObject({
      code: "RESOURCE_NOT_FOUND",
      details: expect.objectContaining({ reason: "PARENT_STEP_NOT_FOUND" }),
    })

    // 4. Record ordered steps: seq=2 (obs), seq=3 (child with job + receipt), seq=4 (review linked)
    const jobEnq = store.enqueueOperationJob({
      projectId: "proj-a",
      actorId: "agent-research-1",
      operationId: "spatial.volume",
      operationVersion: "1.0.0",
      idempotencyKey: "k-job-life-1",
      inputHash: createHash("sha256").update("job-life-1").digest("hex"),
      input: { segmentId: "seg-tumor" },
    })

    const s2Res = await registry.execute({
      operationId: "run.recordStep",
      principal: agent,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-step-2",
      input: {
        runId: "run-life-1",
        stepId: "step-obs-1",
        parentStepId: "step-init",
        eventKind: "observation.recorded",
        operationId: "image.slice",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: { plane: "axial", sliceIndex: 2 },
        inputs: [seeded.volumeRef],
        observationRef: {
          observationId: "obs-life-1",
          plane: "axial",
          sliceIndex: 2,
          label: "Axial z=2",
        },
        durationMs: 14,
      },
    })
    const s2 = RunRecordStepOutputSchema.parse(
      s2Res.kind === "sync" ? s2Res.response.data : null,
    )
    expect(s2.event.seq).toBe(2)
    expect(s2.event.parentStepId).toBe("step-init")

    const s3Res = await registry.execute({
      operationId: "run.recordStep",
      principal: agent,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-step-3",
      input: {
        runId: "run-life-1",
        stepId: "step-job-1",
        parentStepId: "step-obs-1",
        eventKind: "job.linked",
        operationId: "spatial.volume",
        stepStatus: "succeeded",
        inputs: [seeded.segTumorOnlyRef],
        outputs: [seeded.segTumorOnlyRef],
        jobId: jobEnq.job.jobId,
        receiptOperationId:
          createdRes.kind === "sync"
            ? createdRes.response.receipt?.operationId
            : undefined,
        durationMs: 42,
      },
    })
    const s3 = RunRecordStepOutputSchema.parse(
      s3Res.kind === "sync" ? s3Res.response.data : null,
    )
    expect(s3.event.seq).toBe(3)
    expect(s3.event.jobId).toBe(jobEnq.job.jobId)

    const s4Res = await registry.execute({
      operationId: "run.recordStep",
      principal: agent,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-step-4",
      input: {
        runId: "run-life-1",
        stepId: "step-review-1",
        parentStepId: "step-job-1",
        eventKind: "review.linked",
        operationId: "draft.submitReview",
        stepStatus: "succeeded",
        outputs: [seeded.segTumorOnlyRef],
        reviewId: seeded.reviewTumorId,
      },
    })
    const s4 = RunRecordStepOutputSchema.parse(
      s4Res.kind === "sync" ? s4Res.response.data : null,
    )
    expect(s4.event.seq).toBe(4)
    expect(s4.event.reviewId).toBe(seeded.reviewTumorId)

    // 5. Budget maxSteps=3 exceeded on 4th recorded step!
    await expect(
      registry.execute({
        operationId: "run.recordStep",
        principal: agent,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: "k-step-over-budget",
        input: {
          runId: "run-life-1",
          operationId: "image.slice",
        },
      }),
    ).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
      details: expect.objectContaining({
        reason: "RUN_BUDGET_EXCEEDED",
        budgetField: "maxSteps",
      }),
    })

    // 6. Complete run -> status='completed', pending review STILL pending, approvedHead STILL null!
    const completedRes = await registry.execute({
      operationId: "run.complete",
      principal: agent,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-run-complete-1",
      input: {
        runId: "run-life-1",
        status: "completed",
        terminalReason: "Submitted tumor border candidate for human review.",
      },
    })
    const completed = RunCompleteOutputSchema.parse(
      completedRes.kind === "sync" ? completedRes.response.data : null,
    )
    expect(completed.run.status).toBe("completed")
    expect(completed.run.latestSeq).toBe(5)
    expect(completed.terminalEvent.seq).toBe(5)
    expect(completed.reviewSummary.pendingReviewIds).toEqual([
      seeded.reviewTumorId,
    ])
    expect(completed.reviewSummary.approvedReviewIds).toEqual([])
    expect(completed.reviewSummary.approvedHeadMutatedByRun).toBe(false)
    expect(store.getApprovedHead(seeded.segTumorOnlyRef.id)).toBeNull()

    // Verify all distinct terminal outcomes: completed_no_changes, partial_failure, failed
    for (const [idx, outcome] of (
      ["completed_no_changes", "partial_failure", "failed"] as const
    ).entries()) {
      const rId = `run-outcome-${idx}`
      await registry.execute({
        operationId: "run.create",
        principal: clinician,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: `k-create-${rId}`,
        input: {
          runId: rId,
          title: `Outcome ${outcome}`,
          inputRevisions: [{ role: "volume", artifact: seeded.volumeRef }],
        },
      })
      const done = await registry.execute({
        operationId: "run.complete",
        principal: clinician,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: `k-done-${rId}`,
        input: {
          runId: rId,
          status: outcome,
          terminalReason: `Explicit reason for ${outcome}`,
        },
      })
      const parsed = RunCompleteOutputSchema.parse(
        done.kind === "sync" ? done.response.data : null,
      )
      expect(parsed.run.status).toBe(outcome)
      expect(parsed.run.terminalReason).toBe(`Explicit reason for ${outcome}`)
    }

    // 7. Restart persistence: close and reopen SQLite store on same directory!
    store.close()
    const reopened = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms38",
    })
    openStores.push(reopened)
    const reopenedReg = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => reopened }),
    )
    const inspectedRes = await reopenedReg.execute({
      operationId: "run.inspect",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      input: { runId: "run-life-1" },
    })
    const inspected = RunInspectOutputSchema.parse(
      inspectedRes.kind === "sync" ? inspectedRes.response.data : null,
    )
    expect(inspected.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5])
    expect(inspected.linkedJobs[0]?.jobId).toBe(jobEnq.job.jobId)
    expect(inspected.reviewSummary.pendingReviewIds).toEqual([
      seeded.reviewTumorId,
    ])
    expect(inspected.preservedOutputs.observationIds).toEqual(["obs-life-1"])
    expect(containsLocalFilesystemPath(JSON.stringify(inspected))).toBe(false)
    expect(reopened.verifyWorkspace().ok).toBe(true)
  })

  it("enforces D03 Auth-Before-Idempotency across cross-project, commentGrantId, ask-intent guard, and ALL 5 measurement schemas + mesh + segmentation + review segment scope checks", async () => {
    const dir = makeTempDir("ms38-auth-")
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms38",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })
    const fixA = seedProjectFixtures(store, "proj-a", "pa")
    const fixB = seedProjectFixtures(store, "proj-b", "pb")

    const clinicianA = makePrincipal("clinician-a", ALL_PERMS, {
      allowedProjects: ["proj-a"],
    })
    const clinicianB = makePrincipal("clinician-b", ALL_PERMS, {
      allowedProjects: ["proj-b"],
    })
    const tumorOnlyPrincipal = makePrincipal("agent-tumor-only", ALL_PERMS, {
      actorType: "agent",
      allowedProjects: ["proj-a"],
      allowedSegments: ["seg-tumor"],
    })

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    // Seed ask grant on proj-a
    await registry.execute({
      operationId: "comment.create",
      principal: clinicianA,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-cmt-ask",
      input: {
        commentId: "cmt-ask",
        volume: fixA.volumeRef,
        target: fixA.segTumorOnlyRef,
        segmentId: "seg-tumor",
        frameId: "frame-pa",
        anchor: { kind: "point", pointLPS: [0, 0, 0] },
        message: "Ask only",
      },
    })
    await registry.execute({
      operationId: "comment.send",
      principal: clinicianA,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-send-ask",
      input: {
        commentId: "cmt-ask",
        intent: "ask",
        grantId: "cgrant-ask",
        deliveryId: "cdeliv-ask",
      },
    })

    const askPrincipal = makePrincipal("agent-ask", ALL_PERMS, {
      actorType: "agent",
      allowedProjects: ["proj-a"],
      commentGrantId: "cgrant-ask",
    })

    // Create a run in proj-a bound to cgrant-ask
    await registry.execute({
      operationId: "run.create",
      principal: askPrincipal,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-run-ask",
      input: {
        runId: "run-ask-1",
        title: "Ask run",
        inputRevisions: [{ role: "volume", artifact: fixA.volumeRef }],
        commentGrantId: "cgrant-ask",
      },
    })

    // 1. Ask grant CANNOT attach reviewId or segmentation write outputs (strictly before idempotency!)
    await expect(
      registry.execute({
        operationId: "run.recordStep",
        principal: askPrincipal,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: "k-ask-review-deny",
        input: {
          runId: "run-ask-1",
          operationId: "draft.submitReview",
          reviewId: fixA.reviewTumorId,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
      }),
    })

    // 2. Cross-project run inspection & smuggling proj-a run into proj-b -> 403 CROSS_PROJECT_RUN
    await expect(
      registry.execute({
        operationId: "run.inspect",
        principal: clinicianB,
        workspaceId: "ws-ms38",
        projectId: "proj-b",
        input: { runId: "run-ask-1" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "CROSS_PROJECT_RUN" }),
    })

    // Cross-project inputRevision on run.create -> 403 CROSS_PROJECT_ARTIFACT
    await expect(
      registry.execute({
        operationId: "run.create",
        principal: clinicianB,
        workspaceId: "ws-ms38",
        projectId: "proj-b",
        idempotencyKey: "k-cross-input",
        input: {
          title: "Smuggled input",
          inputRevisions: [{ role: "volume", artifact: fixA.volumeRef }],
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "CROSS_PROJECT_ARTIFACT" }),
    })

    // 3. Create allowed tumor-only run for tumorOnlyPrincipal
    await registry.execute({
      operationId: "run.create",
      principal: tumorOnlyPrincipal,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      idempotencyKey: "k-run-tumor",
      input: {
        runId: "run-tumor-1",
        title: "Tumor-only run",
        inputRevisions: [
          { role: "volume", artifact: fixA.volumeRef },
          { role: "segmentation", artifact: fixA.segTumorOnlyRef },
        ],
      },
    })

    // 4. Test ALL 5 measurement schemas + mesh + segmentation + review containing seg-liver -> ALL rejected 403!
    const forbiddenArtifacts: Array<[string, { id: string; revision: number }]> =
      [
        ["segmentation", fixA.segRef],
        ["mesh", fixA.meshLiverRef],
        ["volume-measurement", fixA.volMeasLiverRef],
        ["components-measurement", fixA.compMeasLiverRef],
        ["distance-measurement", fixA.distMeasLiverRef],
        ["split-measurement", fixA.splitMeasLiverRef],
        ["algorithm-measurement", fixA.algMeasLiverRef],
      ]
    for (const [label, ref] of forbiddenArtifacts) {
      await expect(
        registry.execute({
          operationId: "run.recordStep",
          principal: tumorOnlyPrincipal,
          workspaceId: "ws-ms38",
          projectId: "proj-a",
          idempotencyKey: `k-seg-deny-${label}`,
          input: {
            runId: "run-tumor-1",
            operationId: "spatial.inspect",
            inputs: [ref],
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
      })
    }

    // Unrecognized measurement payload -> fail-closed 403 UNRECOGNIZED_SEGMENT_SCOPE
    await expect(
      registry.execute({
        operationId: "run.recordStep",
        principal: tumorOnlyPrincipal,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: "k-seg-deny-unknown",
        input: {
          runId: "run-tumor-1",
          operationId: "probe.asyncCompute",
          outputs: [fixA.unrecognizedMeasRef],
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "UNRECOGNIZED_SEGMENT_SCOPE",
      }),
    })

    // Review referencing seg-liver -> 403 SEGMENT_NOT_AUTHORIZED
    await expect(
      registry.execute({
        operationId: "run.recordStep",
        principal: tumorOnlyPrincipal,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: "k-seg-deny-review",
        input: {
          runId: "run-tumor-1",
          operationId: "draft.submitReview",
          reviewId: fixA.reviewLiverId,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
    })

    // 5. D03 Auth-Before-Idempotency: revoke WORKSPACE_WRITE and replay previously succeeded key -> 403!
    const revokedTumorPrincipal = makePrincipal(
      "agent-tumor-only",
      [SERVICE_PERMISSIONS.WORKSPACE_READ],
      {
        actorType: "agent",
        allowedProjects: ["proj-a"],
        allowedSegments: ["seg-tumor"],
      },
    )
    await expect(
      registry.execute({
        operationId: "run.create",
        principal: revokedTumorPrincipal,
        workspaceId: "ws-ms38",
        projectId: "proj-a",
        idempotencyKey: "k-run-tumor",
        input: {
          runId: "run-tumor-1",
          title: "Tumor-only run",
          inputRevisions: [
            { role: "volume", artifact: fixA.volumeRef },
            { role: "segmentation", artifact: fixA.segTumorOnlyRef },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 6. Grant-bound run.list returns ONLY runs bound to cgrant-ask
    const askListRes = await registry.execute({
      operationId: "run.list",
      principal: askPrincipal,
      workspaceId: "ws-ms38",
      projectId: "proj-a",
      input: {},
    })
    const askList = RunListOutputSchema.parse(
      askListRes.kind === "sync" ? askListRes.response.data : null,
    )
    expect(askList.items.map((r) => r.runId)).toEqual(["run-ask-1"])

    // Keep fixB referenced so cross-project fixture exists
    expect(fixB.volumeRef.id).toBe("vol-pb")
  })

  it("executes atomic run.cancel with queued+running job cancellation, preserves succeeded outputs, and linearizes concurrent stop-vs-recordStep & stop-vs-complete races", async () => {
    const dir = makeTempDir("ms38-cancel-")
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms38",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-c", name: "Cancel Race Study" })
    const seeded = seedProjectFixtures(store, "proj-c", "cancel")
    const clinician = makePrincipal("clinician-c", ALL_PERMS, {
      allowedProjects: ["proj-c"],
    })
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    await registry.execute({
      operationId: "run.create",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-c",
      idempotencyKey: "k-create-cancel",
      input: {
        runId: "run-cancel-1",
        title: "Cancel Race Test",
        inputRevisions: [{ role: "volume", artifact: seeded.volumeRef }],
      },
    })

    // Step 2: already-succeeded step with artifact output & observation (MUST be preserved!)
    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-c",
      idempotencyKey: "k-step-preserved",
      input: {
        runId: "run-cancel-1",
        stepId: "step-succeeded-1",
        operationId: "image.slice",
        stepStatus: "succeeded",
        inputs: [seeded.volumeRef],
        outputs: [seeded.segTumorOnlyRef],
        observationRef: {
          observationId: "obs-preserved-1",
          plane: "axial",
          sliceIndex: 3,
        },
      },
    })

    // Link one queued job and one running job
    const queuedJob = store.enqueueOperationJob({
      projectId: "proj-c",
      actorId: "clinician-c",
      operationId: "spatial.reconstruct",
      operationVersion: "1.0.0",
      idempotencyKey: "k-job-queued",
      inputHash: createHash("sha256").update("job-queued").digest("hex"),
      input: { segmentId: "seg-tumor" },
    }).job
    const runningJob = store.enqueueOperationJob({
      projectId: "proj-c",
      actorId: "clinician-c",
      operationId: "spatial.reconstruct",
      operationVersion: "1.0.0",
      idempotencyKey: "k-job-running",
      inputHash: createHash("sha256").update("job-running").digest("hex"),
      input: { segmentId: "seg-liver" },
    }).job
    store.transitionJobState(runningJob.jobId, ["queued"], "running", {
      actorId: "clinician-c",
    })

    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-c",
      idempotencyKey: "k-link-q",
      input: {
        runId: "run-cancel-1",
        stepId: "step-job-q",
        eventKind: "job.linked",
        operationId: "spatial.reconstruct",
        stepStatus: "started",
        jobId: queuedJob.jobId,
      },
    })
    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-c",
      idempotencyKey: "k-link-r",
      input: {
        runId: "run-cancel-1",
        stepId: "step-job-r",
        eventKind: "job.linked",
        operationId: "spatial.reconstruct",
        stepStatus: "started",
        jobId: runningJob.jobId,
      },
    })

    // Concurrent race: cancel vs recordStep vs recordStep vs complete!
    const race = await Promise.allSettled([
      registry.execute({
        operationId: "run.cancel",
        principal: clinician,
        workspaceId: "ws-ms38",
        projectId: "proj-c",
        idempotencyKey: "k-race-cancel",
        input: {
          runId: "run-cancel-1",
          reason: "Operator clicked Stop",
        },
      }),
      registry.execute({
        operationId: "run.recordStep",
        principal: clinician,
        workspaceId: "ws-ms38",
        projectId: "proj-c",
        idempotencyKey: "k-race-step-1",
        input: {
          runId: "run-cancel-1",
          stepId: "step-race-late-1",
          operationId: "image.slice",
        },
      }),
      registry.execute({
        operationId: "run.complete",
        principal: clinician,
        workspaceId: "ws-ms38",
        projectId: "proj-c",
        idempotencyKey: "k-race-complete",
        input: {
          runId: "run-cancel-1",
          status: "completed",
          terminalReason: "Attempted late complete",
        },
      }),
    ])

    // Cancel executed first in microtask queue -> run is 'cancelling', step & complete rejected!
    expect(race[0].status).toBe("fulfilled")
    expect(race[1].status).toBe("rejected")
    expect(race[2].status).toBe("rejected")
    if (race[1].status === "rejected") {
      expect(race[1].reason).toMatchObject({
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "RUN_NOT_ACTIVE" }),
      })
    }
    if (race[2].status === "rejected") {
      expect(race[2].reason).toMatchObject({
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "RUN_ALREADY_CANCELLED" }),
      })
    }

    if (race[0].status === "fulfilled" && race[0].value.kind === "sync") {
      const cancelOut = RunCancelOutputSchema.parse(race[0].value.response.data)
      expect(cancelOut.run.status).toBe("cancelling")
      expect(cancelOut.cancelledJobIds).toContain(queuedJob.jobId)
      expect(cancelOut.cancelledJobIds).toContain(runningJob.jobId)
      // Queued job became cancelled immediately; running job became cancelling!
      expect(store.getJob(queuedJob.jobId)?.status).toBe("cancelled")
      expect(store.getJob(runningJob.jobId)?.status).toBe("cancelling")
    }

    // Subsequent step after cancel is ALWAYS rejected!
    await expect(
      registry.execute({
        operationId: "run.recordStep",
        principal: clinician,
        workspaceId: "ws-ms38",
        projectId: "proj-c",
        idempotencyKey: "k-after-cancel",
        input: {
          runId: "run-cancel-1",
          operationId: "image.slice",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "RUN_NOT_ACTIVE" }),
    })

    // Once running job winds down & calls finalizeJobCancelled -> run AUTOMATICALLY finalizes to 'cancelled'!
    store.finalizeJobCancelled(runningJob.jobId, "clinician-c")
    const inspectedRes = await registry.execute({
      operationId: "run.inspect",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-c",
      input: { runId: "run-cancel-1" },
    })
    const inspected = RunInspectOutputSchema.parse(
      inspectedRes.kind === "sync" ? inspectedRes.response.data : null,
    )
    expect(inspected.run.status).toBe("cancelled")
    expect(inspected.run.terminalReason).toBe("Operator clicked Stop")
    expect(inspected.preservedOutputs.observationIds).toEqual([
      "obs-preserved-1",
    ])
    expect(inspected.preservedOutputs.outputArtifacts).toEqual([
      seeded.segTumorOnlyRef,
    ])

    // Monotonic events: strictly 1..N with zero steps after run.cancelling / run.cancelled!
    const eventsRes = await registry.execute({
      operationId: "run.listEvents",
      principal: clinician,
      workspaceId: "ws-ms38",
      projectId: "proj-c",
      input: { runId: "run-cancel-1", afterSeq: 0 },
    })
    const eventsOut = RunListEventsOutputSchema.parse(
      eventsRes.kind === "sync" ? eventsRes.response.data : null,
    )
    expect(eventsOut.events.map((e) => e.seq)).toEqual(
      eventsOut.events.map((_, i) => i + 1),
    )
    const cancelIdx = eventsOut.events.findIndex(
      (e) => e.eventKind === "run.cancelling",
    )
    expect(cancelIdx).toBeGreaterThan(0)
    const afterCancel = eventsOut.events.slice(cancelIdx + 1)
    expect(afterCancel.map((e) => e.eventKind)).toEqual(["run.cancelled"])

    // Also verify CoreStoreError export works cleanly
    expect(CoreStoreError).toBeDefined()
  })

  it("enforces B1 (commentGrant.allowedSegments intersection even when principal.allowedSegments is unset/wider), B2 (run.create existing runId ownership BEFORE idempotency -> 403 not 409), and tightened SafeRunParamsSchema", async () => {
    const dir = makeTempDir("ms38-b1-b2-")
    const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-b12" })
    openStores.push(store)
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    const clinicianA = makePrincipal("clinician-a", ALL_PERMS, {
      actorType: "human",
      allowedWorkspaces: ["ws-b12"],
      allowedProjects: ["proj-a"],
    })
    const clinicianB = makePrincipal("clinician-b", ALL_PERMS, {
      actorType: "human",
      allowedWorkspaces: ["ws-b12"],
      allowedProjects: ["proj-b"],
    })
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })
    const fixA = seedProjectFixtures(store, "proj-a", "b12a")
    const fixB = seedProjectFixtures(store, "proj-b", "b12b")

    // Seed an export asset in proj-a scoped specifically to seg-liver to test observationRef.imageAssetId enforcement
    const obsBytes = Buffer.from("fake-png-liver-overlay")
    const obsSha = createHash("sha256").update(obsBytes).digest("hex")
    const liverObsAssetId = `exp-112233445566-${obsSha}`
    const exportDir = join(dir, "exports", "exp-liver-obs")
    const indexDir = join(
      dir,
      "exports",
      "_index",
      obsSha.slice(0, 2),
      obsSha.slice(2, 4),
    )
    mkdirSync(exportDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })
    writeFileSync(join(exportDir, "slice-liver.png"), obsBytes)
    writeFileSync(
      join(indexDir, `${liverObsAssetId}.json`),
      JSON.stringify({
        assetId: liverObsAssetId,
        sha256: obsSha,
        mediaType: "image/png",
        byteLength: obsBytes.byteLength,
        projectId: "proj-a",
        exportId: "exp-liver-obs",
        fileName: "slice-liver.png",
        segmentIds: ["seg-liver"],
      }),
      "utf8",
    )

    // Create comment + two edit grants: cgrant-tumor-only (allowedSegments: ["seg-tumor"]) and cgrant-other (allowedSegments: ["seg-tumor"])
    await registry.execute({
      operationId: "comment.create",
      principal: clinicianA,
      workspaceId: "ws-b12",
      projectId: "proj-a",
      idempotencyKey: "k-cmt-b12",
      input: {
        commentId: "cmt-b12",
        volume: fixA.volumeRef,
        target: fixA.segTumorOnlyRef,
        segmentId: "seg-tumor",
        frameId: "frame-b12a",
        anchor: { kind: "point", pointLPS: [4, 4, 2] },
        message: "Restrict edits strictly to seg-tumor.",
      },
    })
    await registry.execute({
      operationId: "comment.send",
      principal: clinicianA,
      workspaceId: "ws-b12",
      projectId: "proj-a",
      idempotencyKey: "k-send-b12-1",
      input: {
        commentId: "cmt-b12",
        intent: "edit",
        grantId: "cgrant-tumor-only",
        deliveryId: "cdeliv-tumor-only",
        allowedSegments: ["seg-tumor"],
        roi: { roiIjk: [2, 7, 2, 7, 2, 3] },
      },
    })
    await registry.execute({
      operationId: "comment.send",
      principal: clinicianA,
      workspaceId: "ws-b12",
      projectId: "proj-a",
      idempotencyKey: "k-send-b12-2",
      input: {
        commentId: "cmt-b12",
        intent: "edit",
        grantId: "cgrant-other",
        deliveryId: "cdeliv-other",
        allowedSegments: ["seg-tumor"],
        roi: { roiIjk: [2, 7, 2, 7, 2, 3] },
      },
    })

    // Principals:
    // 1. unsetAllowedPrincipal: allowedSegments is UNSET, bound to cgrant-tumor-only
    const unsetAllowedPrincipal = makePrincipal("agent-unset-seg", ALL_PERMS, {
      actorType: "agent",
      allowedWorkspaces: ["ws-b12"],
      allowedProjects: ["proj-a"],
      commentGrantId: "cgrant-tumor-only",
    })
    // 2. widerAllowedPrincipal: allowedSegments is WIDER (["seg-tumor", "seg-liver"]), bound to cgrant-tumor-only
    const widerAllowedPrincipal = makePrincipal("agent-wider-seg", ALL_PERMS, {
      actorType: "agent",
      allowedWorkspaces: ["ws-b12"],
      allowedProjects: ["proj-a"],
      allowedSegments: ["seg-tumor", "seg-liver"],
      commentGrantId: "cgrant-tumor-only",
    })
    // 3. disjointPrincipal: allowedSegments is DISJOINT (["seg-liver"]), bound to cgrant-tumor-only
    const disjointPrincipal = makePrincipal("agent-disjoint-seg", ALL_PERMS, {
      actorType: "agent",
      allowedWorkspaces: ["ws-b12"],
      allowedProjects: ["proj-a"],
      allowedSegments: ["seg-liver"],
      commentGrantId: "cgrant-tumor-only",
    })
    // 4. otherGrantPrincipal: bound to cgrant-other
    const otherGrantPrincipal = makePrincipal("agent-other-grant", ALL_PERMS, {
      actorType: "agent",
      allowedWorkspaces: ["ws-b12"],
      allowedProjects: ["proj-a"],
      commentGrantId: "cgrant-other",
    })

    // --- B1.1: Disjoint intersection fails closed immediately even on volume-only run.create ---
    await expect(
      registry.execute({
        operationId: "run.create",
        principal: disjointPrincipal,
        workspaceId: "ws-b12",
        projectId: "proj-a",
        idempotencyKey: "k-disjoint-create",
        input: {
          runId: "run-disjoint",
          title: "Disjoint scope attempt",
          inputRevisions: [{ role: "volume", artifact: fixA.volumeRef }],
          commentGrantId: "cgrant-tumor-only",
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
    })

    // --- B1.2: run.create rejects out-of-grant segments (inputRevisions artifact AND explicit segmentIds)
    //     for BOTH unset principal.allowedSegments AND wider principal.allowedSegments ---
    for (const [label, actor] of [
      ["unset", unsetAllowedPrincipal],
      ["wider", widerAllowedPrincipal],
    ] as const) {
      // Out-of-scope artifact (segRef contains seg-liver)
      await expect(
        registry.execute({
          operationId: "run.create",
          principal: actor,
          workspaceId: "ws-b12",
          projectId: "proj-a",
          idempotencyKey: `k-b1-create-art-${label}`,
          input: {
            runId: `run-b1-art-${label}`,
            title: "Out-of-grant seg artifact",
            inputRevisions: [{ role: "segmentation", artifact: fixA.segRef }],
            commentGrantId: "cgrant-tumor-only",
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({
          reason: "SEGMENT_NOT_AUTHORIZED",
          segmentId: "seg-liver",
        }),
      })

      // Out-of-scope explicit segmentIds on volume/seg entry
      await expect(
        registry.execute({
          operationId: "run.create",
          principal: actor,
          workspaceId: "ws-b12",
          projectId: "proj-a",
          idempotencyKey: `k-b1-create-segid-${label}`,
          input: {
            runId: `run-b1-segid-${label}`,
            title: "Out-of-grant segmentIds",
            inputRevisions: [
              {
                role: "segmentation",
                artifact: fixA.segTumorOnlyRef,
                segmentIds: ["seg-liver"],
              },
            ],
            commentGrantId: "cgrant-tumor-only",
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({
          reason: "SEGMENT_NOT_AUTHORIZED",
          segmentId: "seg-liver",
        }),
      })
    }

    // Create a legitimate run bound to cgrant-tumor-only (seg-tumor only)
    const createdOk = await registry.execute({
      operationId: "run.create",
      principal: unsetAllowedPrincipal,
      workspaceId: "ws-b12",
      projectId: "proj-a",
      idempotencyKey: "k-b12-valid-create",
      input: {
        runId: "run-b12-valid",
        title: "Valid tumor-scoped run",
        inputRevisions: [
          { role: "volume", artifact: fixA.volumeRef },
          {
            role: "segmentation",
            artifact: fixA.segTumorOnlyRef,
            segmentIds: ["seg-tumor"],
          },
        ],
        commentGrantId: "cgrant-tumor-only",
      },
    })
    expect(createdOk.kind).toBe("sync")

    // Reusing an ALREADY-SUCCEEDED idempotencyKey with out-of-grant seg-liver in run.create MUST still fail 403 BEFORE idempotency (never 409)!
    await expect(
      registry.execute({
        operationId: "run.create",
        principal: widerAllowedPrincipal,
        workspaceId: "ws-b12",
        projectId: "proj-a",
        idempotencyKey: "k-b12-valid-create",
        input: {
          runId: "run-b12-valid-2",
          title: "Idempotency probe with out-of-grant seg",
          inputRevisions: [{ role: "segmentation", artifact: fixA.segRef }],
          commentGrantId: "cgrant-tumor-only",
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
    })

    // Record one valid step so we have an existing step idempotencyKey to test D03 auth-before-idempotency
    const validStepRes = await registry.execute({
      operationId: "run.recordStep",
      principal: unsetAllowedPrincipal,
      workspaceId: "ws-b12",
      projectId: "proj-a",
      idempotencyKey: "k-b12-valid-step",
      input: {
        runId: "run-b12-valid",
        stepId: "step-tumor-ok",
        operationId: "spatial.volume",
        inputs: [fixA.segTumorOnlyRef],
        reviewId: fixA.reviewTumorId,
      },
    })
    expect(validStepRes.kind).toBe("sync")

    // --- B1.3: run.recordStep rejects out-of-grant inputs, outputs, reviewId, observationRef.imageAssetId
    //     even when principal.allowedSegments is UNSET or WIDER, AND strictly BEFORE idempotency! ---
    for (const [label, actor] of [
      ["unset", unsetAllowedPrincipal],
      ["wider", widerAllowedPrincipal],
    ] as const) {
      // Out-of-grant inputs (mesh referencing seg-liver), reusing k-b12-valid-step -> 403 NOT 409!
      await expect(
        registry.execute({
          operationId: "run.recordStep",
          principal: actor,
          workspaceId: "ws-b12",
          projectId: "proj-a",
          idempotencyKey: "k-b12-valid-step",
          input: {
            runId: "run-b12-valid",
            operationId: "spatial.distance",
            inputs: [fixA.meshLiverRef],
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({
          reason: "SEGMENT_NOT_AUTHORIZED",
          segmentId: "seg-liver",
        }),
      })

      // Out-of-grant outputs (measurement referencing seg-liver)
      await expect(
        registry.execute({
          operationId: "run.recordStep",
          principal: actor,
          workspaceId: "ws-b12",
          projectId: "proj-a",
          idempotencyKey: `k-b1-step-out-${label}`,
          input: {
            runId: "run-b12-valid",
            operationId: "spatial.volume",
            outputs: [fixA.volMeasLiverRef],
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({
          reason: "SEGMENT_NOT_AUTHORIZED",
          segmentId: "seg-liver",
        }),
      })

      // Out-of-grant reviewId (reviewLiverId targets seg-liver)
      await expect(
        registry.execute({
          operationId: "run.recordStep",
          principal: actor,
          workspaceId: "ws-b12",
          projectId: "proj-a",
          idempotencyKey: `k-b1-step-rev-${label}`,
          input: {
            runId: "run-b12-valid",
            operationId: "draft.submitReview",
            reviewId: fixA.reviewLiverId,
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({
          reason: "SEGMENT_NOT_AUTHORIZED",
          segmentId: "seg-liver",
        }),
      })

      // Out-of-grant observationRef.imageAssetId (export asset scoped to seg-liver)
      await expect(
        registry.execute({
          operationId: "run.recordStep",
          principal: actor,
          workspaceId: "ws-b12",
          projectId: "proj-a",
          idempotencyKey: `k-b1-step-obs-${label}`,
          input: {
            runId: "run-b12-valid",
            operationId: "image.slice",
            observationRef: {
              observationId: "obs-liver-forbidden",
              imageAssetId: liverObsAssetId,
            },
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({
          reason: "SEGMENT_NOT_AUTHORIZED",
          segmentId: "seg-liver",
        }),
      })
    }

    // --- B1.4: Disjoint principal cannot inspect, listEvents, complete, cancel, or list the run ---
    for (const opCheck of [
      { opId: "run.inspect", input: { runId: "run-b12-valid" } },
      { opId: "run.listEvents", input: { runId: "run-b12-valid" } },
      {
        opId: "run.complete",
        idempotencyKey: "k-disjoint-complete",
        input: {
          runId: "run-b12-valid",
          status: "completed",
          terminalReason: "Should be denied",
        },
      },
      {
        opId: "run.cancel",
        idempotencyKey: "k-disjoint-cancel",
        input: { runId: "run-b12-valid", reason: "Should be denied" },
      },
      { opId: "run.list", input: {} },
    ] as const) {
      await expect(
        registry.execute({
          operationId: opCheck.opId,
          principal: disjointPrincipal,
          workspaceId: "ws-b12",
          projectId: "proj-a",
          ...("idempotencyKey" in opCheck
            ? { idempotencyKey: opCheck.idempotencyKey }
            : {}),
          input: opCheck.input,
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
      })
    }

    // --- B2: run.create with existing runId belonging to another project OR mismatched commentGrantId
    //     MUST return 403 PERMISSION_DENIED BEFORE Step 2 idempotency (NEVER 409 IDEMPOTENCY_CONFLICT)! ---
    // B2.1: Cross-project caller (proj-b) probing existing proj-a runId with BOTH fresh and reused idempotencyKey
    for (const idemKey of ["k-b12-valid-create", "k-b2-cross-proj-fresh"]) {
      await expect(
        registry.execute({
          operationId: "run.create",
          principal: clinicianB,
          workspaceId: "ws-b12",
          projectId: "proj-b",
          idempotencyKey: idemKey,
          input: {
            runId: "run-b12-valid",
            title: "Cross-project probe",
            inputRevisions: [{ role: "volume", artifact: fixB.volumeRef }],
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "CROSS_PROJECT_RUN" }),
      })
    }

    // B2.2: Same-project caller bound to DIFFERENT commentGrantId probing existing runId
    //       with BOTH reused idempotencyKey AND fresh idempotencyKey -> 403 COMMENT_GRANT_MISMATCH (NEVER 409!)
    for (const idemKey of ["k-b12-valid-create", "k-b2-grant-mismatch-fresh"]) {
      await expect(
        registry.execute({
          operationId: "run.create",
          principal: otherGrantPrincipal,
          workspaceId: "ws-b12",
          projectId: "proj-a",
          idempotencyKey: idemKey,
          input: {
            runId: "run-b12-valid",
            title: "Mismatched grant probe",
            inputRevisions: [{ role: "volume", artifact: fixA.volumeRef }],
            commentGrantId: "cgrant-other",
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "COMMENT_GRANT_MISMATCH" }),
      })
    }

    // B2.3: Same-project unrestricted caller passing mismatched raw commentGrantId against existing runId -> 403 COMMENT_GRANT_MISMATCH!
    await expect(
      registry.execute({
        operationId: "run.create",
        principal: clinicianA,
        workspaceId: "ws-b12",
        projectId: "proj-a",
        idempotencyKey: "k-b12-valid-create",
        input: {
          runId: "run-b12-valid",
          title: "Explicit mismatched grant probe",
          inputRevisions: [{ role: "volume", artifact: fixA.volumeRef }],
          commentGrantId: "cgrant-other",
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "COMMENT_GRANT_MISMATCH" }),
    })

    // --- Quick Polish: SafeRunParamsSchema rejects camelCase secret keys & Bearer <token> values ---
    const forbiddenParamsList: Record<string, unknown>[] = [
      { apiKey: "sk-123456" },
      { accessToken: "tok-abc" },
      { authToken: "tok-xyz" },
      { clientSecret: "sec-999" },
      { privateKey: "pem-body" },
      { refreshToken: "ref-111" },
      { userPassword: "pw!" },
      { sessionCookie: "sid=abc" },
      { nested: { myApiKey: "sk-nested" } },
      { nested: { oauthClientSecret: "sec-nested" } },
      { header: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" },
      { note: "Authorization: Bearer tok-secret-123" },
    ]
    for (const badParams of forbiddenParamsList) {
      expect(SafeRunParamsSchema.safeParse(badParams).success).toBe(false)
    }

    // Benign camelCase medical imaging params remain accepted
    expect(
      SafeRunParamsSchema.safeParse({
        sliceIndex: 3,
        windowWidth: 400,
        windowCenter: 40,
        authorId: "clinician-a",
        idempotencyKey: "k-safe",
        note: "weight-bearing axial slice 3",
      }).success,
    ).toBe(true)
  })

  it("enforces transactional terminal-delivery guard inside WorkspaceStore.createResearchRun (rejectTerminalDelivery true vs false + idempotent replay)", async () => {
    const dir = makeTempDir("ms-a1-store-tx-guard-")
    const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-tx" })
    openStores.push(store)
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )
    const clinician = makePrincipal("clinician-tx", ALL_PERMS, {
      actorType: "human",
      allowedWorkspaces: ["ws-tx"],
      allowedProjects: ["proj-tx"],
    })
    store.createProject({ projectId: "proj-tx", name: "Tx Guard Project" })
    const fix = seedProjectFixtures(store, "proj-tx", "tx1")
    const volRev = store.getRevision(fix.volumeRef)!
    const pinnedInputs = [
      {
        role: "volume" as const,
        artifact: fix.volumeRef,
        kind: volRev.kind,
        contentSha256: volRev.contentSha256,
        segmentIds: [],
      },
    ]

    await registry.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-tx",
      projectId: "proj-tx",
      idempotencyKey: "k-tx-cmt",
      input: {
        commentId: "cmt-tx-1",
        volume: fix.volumeRef,
        target: fix.segTumorOnlyRef,
        segmentId: "seg-tumor",
        frameId: "frame-tx1",
        anchor: { kind: "point", pointLPS: [4, 4, 2] },
        message: "Transactional guard comment",
      },
    })

    // 1. Cancelled delivery -> direct WorkspaceStore.createResearchRun(rejectTerminalDelivery: true) rejects inside BEGIN IMMEDIATE
    await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-tx",
      projectId: "proj-tx",
      idempotencyKey: "k-tx-send-cancel",
      input: {
        commentId: "cmt-tx-1",
        intent: "ask",
        grantId: "cgrant-tx-cancel",
        deliveryId: "cdeliv-tx-cancel",
        targetSessionId: "sess-tx-1",
      },
    })
    await registry.execute({
      operationId: "comment.cancelDelivery",
      principal: clinician,
      workspaceId: "ws-tx",
      projectId: "proj-tx",
      idempotencyKey: "k-tx-cancel",
      input: {
        deliveryId: "cdeliv-tx-cancel",
        reason: "Cancelled concurrently",
      },
    })

    const budget = {
      maxSteps: 100,
      maxObservations: 50,
      maxJobs: 20,
      maxDurationMs: 3_600_000,
    }

    expect(() =>
      store.createResearchRun({
        projectId: "proj-tx",
        runId: "run-tx-cancel-fail",
        title: "Direct store call on cancelled delivery",
        question: null,
        initiatorActorId: "clinician-tx",
        initiatorActorType: "human",
        inputRevisions: pinnedInputs,
        commentId: "cmt-tx-1",
        deliveryId: "cdeliv-tx-cancel",
        commentGrantId: "cgrant-tx-cancel",
        rejectTerminalDelivery: true,
        budget,
        idempotencyKey: "k-store-cancel-1",
        inputHash: "1".repeat(64),
        buildOutput: ({ run }) => ({ run }),
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "DELIVERY_CANCELLED" }),
      }),
    )

    // 2. Replied delivery -> rejects new run (rejectTerminalDelivery: true), preserves idempotent replay, AND allows recompute (rejectTerminalDelivery: false)
    await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-tx",
      projectId: "proj-tx",
      idempotencyKey: "k-tx-send-replied",
      input: {
        commentId: "cmt-tx-1",
        intent: "ask",
        grantId: "cgrant-tx-replied",
        deliveryId: "cdeliv-tx-replied",
        targetSessionId: "sess-tx-2",
      },
    })
    await registry.execute({
      operationId: "comment.claimDelivery",
      principal: clinician,
      workspaceId: "ws-tx",
      projectId: "proj-tx",
      idempotencyKey: "k-tx-claim-replied",
      input: {
        deliveryId: "cdeliv-tx-replied",
        sessionId: "sess-tx-2",
      },
    })

    const initialCreated = store.createResearchRun({
      projectId: "proj-tx",
      runId: "run-tx-orig",
      title: "Valid initial run before reply",
      question: null,
      initiatorActorId: "clinician-tx",
      initiatorActorType: "human",
      inputRevisions: pinnedInputs,
      commentId: "cmt-tx-1",
      deliveryId: "cdeliv-tx-replied",
      commentGrantId: "cgrant-tx-replied",
      rejectTerminalDelivery: true,
      budget,
      idempotencyKey: "k-store-orig",
      inputHash: "2".repeat(64),
      buildOutput: ({ run }) => ({ run }),
    })
    expect(initialCreated.replayed).toBe(false)

    await registry.execute({
      operationId: "comment.reply",
      principal: clinician,
      workspaceId: "ws-tx",
      projectId: "proj-tx",
      idempotencyKey: "k-tx-reply",
      input: {
        commentId: "cmt-tx-1",
        deliveryId: "cdeliv-tx-replied",
        sessionId: "sess-tx-2",
        message: "Done.",
      },
    })

    // Fresh run with rejectTerminalDelivery: true -> 409 DELIVERY_ALREADY_REPLIED
    expect(() =>
      store.createResearchRun({
        projectId: "proj-tx",
        runId: "run-tx-replied-fail",
        title: "Fresh run after reply",
        question: null,
        initiatorActorId: "clinician-tx",
        initiatorActorType: "human",
        inputRevisions: pinnedInputs,
        commentId: "cmt-tx-1",
        deliveryId: "cdeliv-tx-replied",
        commentGrantId: "cgrant-tx-replied",
        rejectTerminalDelivery: true,
        budget,
        idempotencyKey: "k-store-replied-fresh",
        inputHash: "3".repeat(64),
        buildOutput: ({ run }) => ({ run }),
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "REVISION_CONFLICT",
        details: expect.objectContaining({ reason: "DELIVERY_ALREADY_REPLIED" }),
      }),
    )

    // Idempotent replay of original committed run STILL succeeds inside BEGIN IMMEDIATE
    const replayed = store.createResearchRun({
      projectId: "proj-tx",
      runId: "run-tx-orig",
      title: "Valid initial run before reply",
      question: null,
      initiatorActorId: "clinician-tx",
      initiatorActorType: "human",
      inputRevisions: pinnedInputs,
      commentId: "cmt-tx-1",
      deliveryId: "cdeliv-tx-replied",
      commentGrantId: "cgrant-tx-replied",
      rejectTerminalDelivery: true,
      budget,
      idempotencyKey: "k-store-orig",
      inputHash: "2".repeat(64),
      buildOutput: ({ run }) => ({ run }),
    })
    expect(replayed.replayed).toBe(true)
    expect(replayed.run.runId).toBe("run-tx-orig")

    // Recompute run (rejectTerminalDelivery: false) STILL succeeds on replied historical delivery
    const recomputeCreated = store.createResearchRun({
      projectId: "proj-tx",
      runId: "run-tx-recompute",
      title: "Historical recompute",
      question: null,
      initiatorActorId: "clinician-tx",
      initiatorActorType: "human",
      inputRevisions: pinnedInputs,
      commentId: "cmt-tx-1",
      deliveryId: "cdeliv-tx-replied",
      commentGrantId: null,
      rejectTerminalDelivery: false,
      derivedFromRunId: "run-tx-orig",
      budget,
      idempotencyKey: "k-store-recompute",
      inputHash: "4".repeat(64),
      buildOutput: ({ run }) => ({ run }),
    })
    expect(recomputeCreated.replayed).toBe(false)
    expect(recomputeCreated.run.runId).toBe("run-tx-recompute")
  })
})
