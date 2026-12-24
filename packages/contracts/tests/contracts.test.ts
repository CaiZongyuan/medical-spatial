import { describe, expect, it } from "vitest"
import geometryVectors from "../vectors/geometry-v1.json"
import {
  ApiErrorResponseSchema,
  ArtifactRecordSchema,
  ArtifactRefSchema,
  AssetRefSchema,
  AuthPrincipalSchema,
  CtDecodedSummarySchema,
  DicomDecodePairRequestSchema,
  DicomPairingProbeResultSchema,
  HealthResponseSchema,
  HostLeaseSchema,
  HuSampleSchema,
  MASK_CHECKPOINT_ENCODING_VERSION,
  MaskCheckpointManifestSchema,
  MaskChunkIndexEntrySchema,
  OperationReceiptSchema,
  PatientSpatialReferenceSchema,
  ProjectRecordSchema,
  ProvenanceSchema,
  RegularGridSchema,
  RevisionRecordSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SERVICE_PROTOCOL_VERSION,
  SegmentDecodedSummarySchema,
  SegmentOverlapEntrySchema,
  ServiceDiscoveryRecordSchema,
  ServiceRecoverySummarySchema,
  SourceFrameMappingSchema,
  SpatialReferenceSchema,
  StorageBenchmarkReportSchema,
  StoreGcReportSchema,
  StoreVerifyReportSchema,
  SurfaceReconstructionRequestSchema,
  SurfaceReconstructionResultSchema,
  VolumeArrayDescriptorSchema,
  VolumePayloadSchema,
  WORKER_PROTOCOL_VERSION,
  WorkerDicomDecodePairRequestSchema,
  WorkerDicomDecodePairResponseSchema,
  WorkerProbeRequestSchema,
  WorkerProbeResponseSchema,
  WorkerSurfaceReconstructRequestSchema,
  WorkerSurfaceReconstructResponseSchema,
  WorkspaceEventSchema,
  WorkspaceInfoSchema,
  checkSchemaVersion,
  containsLocalFilesystemPath,
  exportContractJsonSchemas,
  sanitizePublicMessage,
} from "../src/index.js"

describe("@medical-spatial/contracts", () => {
  it("exposes Standard Schema v1 interface and validates HealthResponse", () => {
    expect(HealthResponseSchema["~standard"].version).toBe(1)
    expect(HealthResponseSchema["~standard"].vendor).toBe("zod")

    const sample = {
      ok: true as const,
      operationId: "system.health" as const,
      data: {
        schemaVersion: SCHEMA_VERSION,
        status: "ok" as const,
        service: {
          name: "medical-spatial-core" as const,
          version: "0.1.0",
          runtime: "node" as const,
          nodeVersion: "v24.18.0",
        },
        sqlite: {
          driver: "node:sqlite" as const,
          status: "ok" as const,
          sqliteVersion: "3.53.1",
          journalMode: "wal",
          foreignKeysEnabled: true,
        },
        worker: {
          status: "ok" as const,
          protocolVersion: WORKER_PROTOCOL_VERSION,
          expectedProtocolVersion: WORKER_PROTOCOL_VERSION,
          engineVersion: "0.1.0",
          pythonVersion: "3.12.13",
          libraries: {
            numpy: "2.5.5",
            SimpleITK: "2.5.8",
            vtk: "9.7.2",
            pydicom: "3.0.2",
            zstandard: "0.26.0",
          },
        },
        checkedAt: "2026-12-15T11:00:00.000Z",
      },
    }

    const parsed = HealthResponseSchema.parse(sample)
    expect(parsed.data.status).toBe("ok")
    expect(parsed.data.schemaVersion).toBe(1)

    const standardResult = HealthResponseSchema["~standard"].validate(sample)
    expect("value" in standardResult).toBe(true)
  })

  it("rejects degradedReason messages that leak local filesystem paths", () => {
    const leaky = {
      ok: true,
      operationId: "system.health",
      data: {
        schemaVersion: 1,
        status: "degraded",
        service: {
          name: "medical-spatial-core",
          version: "0.1.0",
          runtime: "node",
          nodeVersion: "v24.18.0",
        },
        sqlite: {
          driver: "node:sqlite",
          status: "ok",
        },
        worker: {
          status: "degraded",
          protocolVersion: null,
          expectedProtocolVersion: 1,
          degradedReason: {
            code: "WORKER_UNAVAILABLE",
            message: "ENOENT spawn D:\\Projects\\secret\\python.exe",
          },
        },
        checkedAt: "2026-12-15T11:00:00.000Z",
      },
    }

    const result = HealthResponseSchema.safeParse(leaky)
    expect(result.success).toBe(false)
    expect(containsLocalFilesystemPath("C:\\Users\\alice\\app")).toBe(true)
    expect(containsLocalFilesystemPath("D:/datasets/liver/ct.nii.gz")).toBe(true)
    expect(containsLocalFilesystemPath("path=C:\\Users\\alice\\weights")).toBe(true)
    expect(containsLocalFilesystemPath("http://127.0.0.1:8080/infer?dir=D:\\weights")).toBe(true)
    expect(containsLocalFilesystemPath("file:///D:/weights/model.pth")).toBe(true)
    expect(containsLocalFilesystemPath("file:///Users/alice/weights")).toBe(true)
    expect(containsLocalFilesystemPath("/Users/alice/app")).toBe(true)
    expect(containsLocalFilesystemPath("/home/alice/app")).toBe(true)
    expect(containsLocalFilesystemPath("/usr/local/bin/python3")).toBe(true)
    expect(containsLocalFilesystemPath("/Volumes/Data/liver-atlas")).toBe(true)
    expect(containsLocalFilesystemPath("/mnt/c/Users/alice/weights")).toBe(true)
    expect(containsLocalFilesystemPath("/srv/models/totalseg")).toBe(true)
    expect(containsLocalFilesystemPath("/media/usb/dicom")).toBe(true)
    expect(containsLocalFilesystemPath("/private/var/folders/xx/weights")).toBe(true)
    expect(containsLocalFilesystemPath("Spatial worker unavailable.")).toBe(false)
    expect(containsLocalFilesystemPath("http://127.0.0.1:43210/v1/infer")).toBe(false)
    expect(containsLocalFilesystemPath("uv sync --directory examples/liver-ai-workbench --extra ai")).toBe(false)
    expect(
      sanitizePublicMessage("Failed at C:\\Users\\alice\\x.py", "Safe fallback"),
    ).toBe("Safe fallback")
  })

  it("validates worker probe request/response and ApiErrorResponse", () => {
    const req = WorkerProbeRequestSchema.parse({
      schemaVersion: 1,
      id: "probe-1",
      type: "probe",
      verifyImports: false,
    })
    expect(req.type).toBe("probe")

    const res = WorkerProbeResponseSchema.parse({
      schemaVersion: 1,
      id: "probe-1",
      ok: true,
      protocolVersion: 1,
      engineVersion: "0.1.0",
      pythonVersion: "3.12.13",
      libraries: { numpy: "2.5.5" },
    })
    expect(res.protocolVersion).toBe(1)

    const err = ApiErrorResponseSchema.parse({
      ok: false,
      operationId: "system.health",
      error: {
        code: "WORKER_UNAVAILABLE",
        message: "Spatial worker is unavailable.",
        retryable: true,
        suggestions: ["Run uv sync --directory engine/spatial --locked"],
      },
    })
    expect(err.error.code).toBe("WORKER_UNAVAILABLE")
  })

  it("exports JSON Schemas from the same Zod schema definitions", () => {
    const exported = exportContractJsonSchemas()
    expect(exported.schemaVersion).toBe(1)
    expect(exported.schemas.HealthResponse).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.WorkerProbeRequest).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.ApiError).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.RegularGrid).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.VolumeArrayDescriptor).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.SpatialReference).toBeTruthy()
    expect(exported.schemas.GeometryProbeRequest).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.GeometryProbeResponse).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.DicomDecodePairRequest).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.DicomPairingProbeResult).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.CtDecodedSummary).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.SegmentDecodedSummary).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.SegmentOverlapEntry).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.HuSample).toMatchObject({
      type: "object",
    })
    expect(exported.schemas.SourceFrameMapping).toMatchObject({
      type: "object",
    })
  })

  it("validates shared geometry-v1.json spatial vectors, non-patient spaces, and version compatibility", () => {
    const artifactRef = ArtifactRefSchema.parse(geometryVectors.artifactRefSample)
    expect(artifactRef).toEqual({ id: "vol-phantom-001", revision: 1 })

    const assetRef = AssetRefSchema.parse(geometryVectors.assetRefSample)
    expect(assetRef.byteLength).toBe(3978)

    // Reject path-leaking assetId
    expect(
      AssetRefSchema.safeParse({
        ...geometryVectors.assetRefSample,
        assetId: "C:\\Users\\alice\\secret.dcm",
      }).success,
    ).toBe(false)

    // Discriminated union allows patient LPS and non-patient slide/image-pixel spaces
    const refs = geometryVectors.spatialReferences.map((ref) =>
      SpatialReferenceSchema.parse(ref),
    )
    expect(refs.map((r) => r.kind)).toEqual(["patient", "slide", "image-pixel"])
    expect(refs[1]).toMatchObject({
      kind: "slide",
      coordinateSystem: "level0-pixel",
      unit: "pixel",
    })
    // PatientSpatialReferenceSchema strictly rejects slide/non-LPS
    expect(PatientSpatialReferenceSchema.safeParse(refs[1]).success).toBe(false)

    // Physical RegularGrid vs VolumeArrayDescriptor remain distinct schemas
    const grid = RegularGridSchema.parse(
      geometryVectors.anisotropicPhantomCase.grid,
    )
    const arrDesc = VolumeArrayDescriptorSchema.parse(
      geometryVectors.anisotropicPhantomCase.expectedArrayDescriptor,
    )
    expect(grid.dimensionsXYZ).toEqual([17, 13, 9])
    expect(arrDesc.shapeZYX).toEqual([9, 13, 17])
    expect(arrDesc.memoryOrder).toBe("zyx")
    expect(grid.storageOrder).toBe("x-fastest")

    // Forward-compatible additive field on schemaVersion: 1 is preserved
    const v1Check = checkSchemaVersion(
      geometryVectors.versionCompatibilityCases.forwardCompatibleAdditiveV1,
    )
    expect(v1Check.ok).toBe(true)
    const parsedAdditive = RegularGridSchema.parse(
      geometryVectors.versionCompatibilityCases.forwardCompatibleAdditiveV1,
    ) as Record<string, unknown>
    expect(parsedAdditive.futureAdditiveField).toBe("v1.1-extra-metadata")

    // Breaking schemaVersion: 2 fails explicitly with UNSUPPORTED_SCHEMA_VERSION + migration guidance
    const v2Check = checkSchemaVersion(
      geometryVectors.versionCompatibilityCases.unsupportedSchemaVersionV2,
    )
    expect(v2Check.ok).toBe(false)
    if (!v2Check.ok) {
      expect(v2Check.code).toBe("UNSUPPORTED_SCHEMA_VERSION")
      expect(v2Check.suggestions[0]).toContain("schemaVersion 1")
    }
    expect(
      RegularGridSchema.safeParse(
        geometryVectors.versionCompatibilityCases.unsupportedSchemaVersionV2,
      ).success,
    ).toBe(false)
  })

  it("validates DICOM CT + BINARY SEG pairing probe contracts, rejects path leaks, and distinguishes error codes", () => {
    const shaA = "a".repeat(64)
    const shaB = "b".repeat(64)
    const shaC = "c".repeat(64)
    const shaD = "d".repeat(64)
    const shaE = "e".repeat(64)

    const sampleCt = {
      schemaVersion: 1 as const,
      patientId: "CRLM-CT-1005",
      studyInstanceUID: "1.3.6.1.4.1.14519.5.2.1.1",
      seriesInstanceUID: "1.3.6.1.4.1.14519.5.2.1.2",
      frameOfReferenceUID: "1.3.6.1.4.1.14519.5.2.1.3",
      modality: "CT" as const,
      transferSyntaxUID: "1.2.840.10008.1.2.1",
      sliceCount: 2,
      sliceThicknessTagMm: 2.5,
      physicalSliceSpacingMm: 1.5,
      physicalSpacingMaxDeviationMm: 0,
      maxLateralDriftMm: 0,
      instanceNumberOrderRelativeToNormal: "descending" as const,
      grid: {
        schemaVersion: 1 as const,
        spatial: {
          kind: "patient" as const,
          frameId: "dicom-for:1.3.6.1.4.1.14519.5.2.1.3",
          dicomFrameOfReferenceUID: "1.3.6.1.4.1.14519.5.2.1.3",
          coordinateSystem: "LPS" as const,
          unit: "mm" as const,
        },
        dimensionsXYZ: [512, 512, 2] as [number, number, number],
        voxelToWorld: [
          0.771484, 0, 0, -197.5,
          0, 0.771484, 0, -213.5,
          0, 0, 1.5, -423.0,
          0, 0, 0, 1,
        ],
        voxelConvention: "zero-based-voxel-center" as const,
        storageOrder: "x-fastest" as const,
        dtype: "int16" as const,
      },
      arrayDescriptor: {
        schemaVersion: 1 as const,
        memoryOrder: "zyx" as const,
        storageOrder: "x-fastest" as const,
        endianness: "little" as const,
        shapeZYX: [2, 512, 512] as [number, number, number],
        dtype: "int16" as const,
        byteLength: 2 * 512 * 512 * 2,
      },
      rawBinarySha256: shaA,
      relativeBinaryPath: "ct.int16.bin",
      relativeManifestPath: "ct-manifest.json",
      rescaleUniform: true,
      rescaleSlopeRange: [1, 1] as [number, number],
      rescaleInterceptRange: [-1024, -1024] as [number, number],
      huRange: { min: -3024, max: 1400 },
      fovComparison: {
        originalFovBoundsLPS: {
          minLPS: [-197.5, -213.5, -423.0] as [number, number, number],
          maxLPS: [196.728324, 180.728324, -421.5] as [number, number, number],
        },
        reconstructedFovBoundsLPS: {
          minLPS: [-197.5, -213.5, -423.0] as [number, number, number],
          maxLPS: [196.728324, 180.728324, -421.5] as [number, number, number],
        },
        maxBoundsDiffMm: 0,
        extentMmXYZ: [394.228324, 394.228324, 1.5] as [number, number, number],
        matchesOriginalFov: true,
      },
      sourceSeriesDigestSha256: shaB,
      sliceOrder: [
        {
          zIndex: 0,
          sopInstanceUID: "1.3.6.1.4.1.14519.5.2.1.10",
          instanceNumber: 183,
          imagePositionPatient: [-197.5, -213.5, -423.0] as [number, number, number],
          rescaleSlope: 1,
          rescaleIntercept: -1024,
          sourceSha256: shaC,
        },
        {
          zIndex: 1,
          sopInstanceUID: "1.3.6.1.4.1.14519.5.2.1.11",
          instanceNumber: 182,
          imagePositionPatient: [-197.5, -213.5, -421.5] as [number, number, number],
          rescaleSlope: 1,
          rescaleIntercept: -1024,
          sourceSha256: shaD,
        },
      ],
    }

    const sampleSeg = {
      segmentNumber: 1,
      segmentLabel: "Liver",
      voxelCount: 100,
      volumeMm3: 89.278134,
      volumeMl: 0.089278,
      nonEmptySliceCount: 1,
      referencedFrameCount: 1,
      zeroFilledSliceCount: 1,
      boundingBoxXYZHalfOpen: {
        minXYZ: [10, 20, 0] as [number, number, number],
        maxXYZ: [20, 30, 1] as [number, number, number],
      },
      logicalMaskSha256: shaE,
      relativeMaskPath: "masks/segment_1.u8.bin",
      maskByteLength: 2 * 512 * 512,
      maskFileSha256: shaE,
    }

    const sampleOverlap = {
      segmentNumbers: [1, 5] as [number, number],
      segmentLabels: ["Liver", "Tumor_1"] as [string, string],
      overlapVoxelCount: 50,
      overlapVolumeMm3: 44.639067,
      overlapVolumeMl: 0.044639,
      relation: "a_contains_b" as const,
    }

    const sampleHu = {
      id: "tumor_1_interior",
      voxelXYZ: [124, 167, 1] as [number, number, number],
      lpsMm: [-101.835984, -84.662172, -421.5] as [number, number, number],
      rawValue: 1101,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      hu: 77,
      segmentNumbers: [1, 5],
      segmentLabels: ["Liver", "Tumor_1"],
    }

    const sampleMapping = {
      frameIndex: 0,
      segmentNumber: 1,
      referencedSopInstanceUid: "1.3.6.1.4.1.14519.5.2.1.10",
      ctSliceIndex: 0,
      sourceSegSopInstanceUid: "1.3.6.1.4.1.14519.5.2.1.99",
      imagePositionPatient: [-197.5, -213.5, -423.0] as [number, number, number],
      positionErrorMm: 0,
      nonZeroVoxelCount: 100,
    }

    const probeResult = {
      schemaVersion: 1 as const,
      status: "ok" as const,
      caseSummary: {
        patientId: "CRLM-CT-1005",
        studyInstanceUID: sampleCt.studyInstanceUID,
        frameOfReferenceUID: sampleCt.frameOfReferenceUID,
        segSeriesInstanceUID: "1.3.6.1.4.1.14519.5.2.1.88",
        segSopInstanceUID: "1.3.6.1.4.1.14519.5.2.1.99",
        segSourceSha256: shaA,
        segTransferSyntaxUID: "1.2.840.10008.1.2.1",
        segSegmentationType: "BINARY" as const,
        segFrameCount: 1,
        segmentCount: 1,
      },
      ct: sampleCt,
      segments: [sampleSeg],
      overlaps: [sampleOverlap],
      huSamples: [sampleHu],
      sourceFrameMappings: [sampleMapping],
      segmentationLogicalDigestSha256: shaE,
      relativeSegManifestPath: "seg-manifest.json",
      futureAdditiveField: "v1.1-forward-compat",
    }

    expect(CtDecodedSummarySchema.parse(sampleCt).physicalSliceSpacingMm).toBe(1.5)
    expect(SegmentDecodedSummarySchema.parse(sampleSeg).segmentLabel).toBe("Liver")
    expect(SegmentOverlapEntrySchema.parse(sampleOverlap).relation).toBe("a_contains_b")
    expect(HuSampleSchema.parse(sampleHu).hu).toBe(77)
    expect(SourceFrameMappingSchema.parse(sampleMapping).ctSliceIndex).toBe(0)

    const parsedProbe = DicomPairingProbeResultSchema.parse(probeResult) as Record<string, unknown>
    expect(parsedProbe.status).toBe("ok")
    expect(parsedProbe.futureAdditiveField).toBe("v1.1-forward-compat")
    expect(DicomPairingProbeResultSchema["~standard"].version).toBe(1)

    // Worker request/response schemas
    const workerReq = WorkerDicomDecodePairRequestSchema.parse({
      schemaVersion: 1,
      id: "decode-1",
      type: "operation",
      operation: "dicom.decodePair",
      payload: DicomDecodePairRequestSchema.parse({
        schemaVersion: 1,
        ctDir: "ct",
        segFile: "seg/seg.dcm",
      }),
    })
    expect(workerReq.operation).toBe("dicom.decodePair")
    const workerRes = WorkerDicomDecodePairResponseSchema.parse({
      schemaVersion: 1,
      id: "decode-1",
      ok: true,
      operation: "dicom.decodePair",
      result: probeResult,
    })
    expect(workerRes.result.caseSummary.segSegmentationType).toBe("BINARY")

    // Reject path leaks and traversal in relative output paths
    expect(
      SegmentDecodedSummarySchema.safeParse({
        ...sampleSeg,
        relativeMaskPath: "C:\\Users\\alice\\masks\\segment_1.u8.bin",
      }).success,
    ).toBe(false)
    expect(
      CtDecodedSummarySchema.safeParse({
        ...sampleCt,
        relativeBinaryPath: "../escape/ct.int16.bin",
      }).success,
    ).toBe(false)

    // Reject breaking schemaVersion: 2
    expect(
      DicomPairingProbeResultSchema.safeParse({
        ...probeResult,
        schemaVersion: 2,
      }).success,
    ).toBe(false)

    // Verify SPATIAL_MISMATCH, UNSUPPORTED_FORMAT, and INVALID_ARGUMENT remain distinct
    for (const code of ["SPATIAL_MISMATCH", "UNSUPPORTED_FORMAT", "INVALID_ARGUMENT"] as const) {
      const err = ApiErrorResponseSchema.parse({
        ok: false,
        operationId: "dicom.decodePair",
        error: {
          code,
          message: `Rejected with ${code}.`,
          retryable: false,
        },
      })
      expect(err.error.code).toBe(code)
    }
  })

  it("validates SurfaceReconstruction schemas and exports them in JSON Schema bundle", () => {
    const exported = exportContractJsonSchemas()
    expect(exported.schemas.SurfaceReconstructionRequest).toBeDefined()
    expect(exported.schemas.SurfaceReconstructionResult).toBeDefined()
    expect(exported.schemas.SurfaceCropGeometry).toBeDefined()

    const req = SurfaceReconstructionRequestSchema.parse({
      schemaVersion: 1,
      decodedDir: "m0-decoded",
      segmentNumber: 5,
      isoValue: 0.5,
      padBackgroundVoxels: 1,
    })
    expect(req.segmentNumber).toBe(5)

    const workerReq = WorkerSurfaceReconstructRequestSchema.parse({
      schemaVersion: 1,
      id: "surf-1",
      type: "operation",
      operation: "spatial.reconstructSurface",
      payload: req,
    })
    expect(workerReq.operation).toBe("spatial.reconstructSurface")

    const sampleResult = {
      schemaVersion: 1 as const,
      status: "ok" as const,
      algorithm: "vtkFlyingEdges3D" as const,
      vtkVersion: "9.7.2",
      isoValue: 0.5,
      segmentNumber: 5,
      segmentLabel: "Tumor_1",
      spatial: {
        kind: "patient" as const,
        frameId: "frame-1",
        coordinateSystem: "LPS" as const,
        unit: "mm" as const,
      },
      sourceGrid: {
        schemaVersion: 1 as const,
        spatial: {
          kind: "patient" as const,
          frameId: "frame-1",
          coordinateSystem: "LPS" as const,
          unit: "mm" as const,
        },
        dimensionsXYZ: [16, 14, 12] as [number, number, number],
        voxelToWorld: [
          1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          0, 0, 0, 1,
        ],
        storageOrder: "x-fastest" as const,
        dtype: "int16" as const,
      },
      sourceMaskSha256: "a".repeat(64),
      maskVoxelCount: 480,
      maskVolumeMm3: 360,
      maskVolumeMl: 0.36,
      emptyMask: false,
      cropGeometry: {
        croppedOffsetXYZ: [1, 1, 1] as [number, number, number],
        croppedDimensionsXYZ: [10, 8, 6] as [number, number, number],
        paddedOffsetXYZ: [0, 0, 0] as [number, number, number],
        paddedDimensionsXYZ: [12, 10, 8] as [number, number, number],
        padBackgroundVoxels: 1,
        paddedOriginLPS: [0, 0, 0] as [number, number, number],
        spacingMm: [0.5, 0.75, 2.0] as [number, number, number],
        directionMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        affineDeterminantSign: 1 as const,
        touchedGridBoundary: false,
      },
      vertexCount: 100,
      triangleCount: 196,
      rawDegenerateTriangleCount: 0,
      degenerateTriangleCount: 0,
      boundsLPS: {
        minLPS: [0, 0, 0] as [number, number, number],
        maxLPS: [5, 6, 12] as [number, number, number],
      },
      surfaceEnclosedVolumeMm3: 351.5,
      surfaceEnclosedVolumeMl: 0.3515,
      surfaceAreaMm2: 303.0,
      volumeMeasurementNote: "Surface enclosed volume does not replace mask volume.",
      surfaceSha256: "b".repeat(64),
      files: null,
    }
    expect(SurfaceReconstructionResultSchema.parse(sampleResult).triangleCount).toBe(196)
    expect(
      WorkerSurfaceReconstructResponseSchema.parse({
        schemaVersion: 1,
        id: "surf-1",
        ok: true,
        operation: "spatial.reconstructSurface",
        result: sampleResult,
      }).ok,
    ).toBe(true)
  })

  it("validates MaskChunkIndexEntry, MaskCheckpointManifest, StorageBenchmarkReport, and rejects path leaks and encodingVersion mismatches", () => {
    const exported = exportContractJsonSchemas()
    expect(exported.schemas.MaskChunkIndexEntry).toMatchObject({ type: "object" })
    expect(exported.schemas.MaskCheckpointManifest).toMatchObject({ type: "object" })
    expect(exported.schemas.StorageBenchmarkReport).toMatchObject({ type: "object" })
    expect(MaskCheckpointManifestSchema["~standard"].version).toBe(1)
    expect(StorageBenchmarkReportSchema["~standard"].version).toBe(1)

    const shaA = "a".repeat(64)
    const shaB = "b".repeat(64)
    const shaC = "c".repeat(64)

    const referenceGrid = {
      schemaVersion: 1 as const,
      spatial: {
        kind: "patient" as const,
        frameId: "frame-crlm-1005",
        coordinateSystem: "LPS" as const,
        unit: "mm" as const,
      },
      dimensionsXYZ: [32, 24, 16] as [number, number, number],
      voxelToWorld: [
        0.77, 0, 0, -197.5,
        0, 0.77, 0, -213.5,
        0, 0, 1.5, -423.0,
        0, 0, 0, 1,
      ],
      storageOrder: "x-fastest" as const,
      dtype: "int16" as const,
    }

    // Non-empty manifest with non-multiple-of-8 width (lx = 13 -> rowStrideBytes = 2) and tail chunk (lz = 11 -> 8 + 3)
    const chunk0 = MaskChunkIndexEntrySchema.parse({
      chunkIndex: 0,
      localZStart: 0,
      localZEnd: 8,
      globalZStart: 2,
      globalZEnd: 10,
      byteOffset: 0,
      compressedByteLength: 42,
      uncompressedByteLength: 8 * 10 * 2,
      compressedSha256: shaA,
      uncompressedSha256: shaB,
    })
    const chunk1 = MaskChunkIndexEntrySchema.parse({
      chunkIndex: 1,
      localZStart: 8,
      localZEnd: 11,
      globalZStart: 10,
      globalZEnd: 13,
      byteOffset: 42,
      compressedByteLength: 20,
      uncompressedByteLength: 3 * 10 * 2,
      compressedSha256: shaB,
      uncompressedSha256: shaC,
    })

    const nonEmptyManifest = MaskCheckpointManifestSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      encodingVersion: MASK_CHECKPOINT_ENCODING_VERSION,
      codec: "zstd",
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber: 5,
      segmentLabel: "Tumor_1",
      referenceGrid,
      empty: false,
      bboxXYZ: [5, 18, 4, 14, 2, 13],
      localDimsXYZ: [13, 10, 11],
      rowStrideBytes: 2,
      voxelCount: 150,
      logicalMaskSha256: shaC,
      payloadByteLength: 62,
      indexByteLength: 420,
      chunks: [chunk0, chunk1],
      futureAdditiveField: "v1.1-ok",
    }) as Record<string, unknown>
    expect(nonEmptyManifest.rowStrideBytes).toBe(2)
    expect(nonEmptyManifest.futureAdditiveField).toBe("v1.1-ok")

    // Empty mask manifest (metadata only)
    const emptyManifest = MaskCheckpointManifestSchema.parse({
      schemaVersion: 1,
      encodingVersion: 1,
      codec: "zstd",
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber: 1,
      segmentLabel: "Empty_Obj",
      referenceGrid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0],
      rowStrideBytes: 0,
      voxelCount: 0,
      logicalMaskSha256: shaA,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    })
    expect(emptyManifest.empty).toBe(true)

    // Reject unknown encodingVersion: 2, chunk coverage gap, and wrong rowStrideBytes
    expect(
      MaskCheckpointManifestSchema.safeParse({
        ...nonEmptyManifest,
        encodingVersion: 2,
      }).success,
    ).toBe(false)
    expect(
      MaskCheckpointManifestSchema.safeParse({
        ...nonEmptyManifest,
        chunks: [chunk0],
      }).success,
    ).toBe(false)
    expect(
      MaskCheckpointManifestSchema.safeParse({
        ...nonEmptyManifest,
        rowStrideBytes: 1,
      }).success,
    ).toBe(false)

    // Validate CORRUPT_ASSET in ApiErrorResponseSchema
    expect(
      ApiErrorResponseSchema.parse({
        ok: false,
        error: {
          code: "CORRUPT_ASSET",
          message: "Chunk SHA-256 verification failed.",
          retryable: false,
        },
      }).error.code,
    ).toBe("CORRUPT_ASSET")

    // Validate StorageBenchmarkReportSchema & recursive path-leak guard
    const sampleReport = {
      schemaVersion: 1 as const,
      status: "ok" as const,
      mode: "synthetic" as const,
      generatedAt: "2026-12-15T14:00:00.000Z",
      seed: 20261215,
      runCount: 3,
      traceSummary: {
        traceVersion: 1 as const,
        seed: 20261215,
        ctReadsPerPlane: 32,
        maskReadsPerObject: 32,
        traceSha256: shaA,
      },
      environment: {
        osPlatform: "Windows-11",
        osRelease: "11",
        cpuModel: "Intel Core i7-12700H",
        logicalCpuCount: 20,
        totalMemoryGiB: 31.73,
        storageNote: "Local NVMe SSD",
        pythonVersion: "3.12.13",
        numpyVersion: "2.5.5",
        pydicomVersion: "3.0.2",
        zstandardVersion: "0.26.0",
        libzstdVersion: "1.6.0",
        zlibVersion: "1.3.2",
        seed: 20261215,
        runCount: 3,
        measurementBoundaryNote: "Local worker decode and disk read microbenchmark only.",
      },
      ct: {
        caseId: "synthetic-smoke",
        shapeZYX: [16, 24, 32] as [number, number, number],
        dimensionsXYZ: [32, 24, 16] as [number, number, number],
        dtype: "int16" as const,
        volumeByteLength: 16 * 24 * 32 * 2,
        rawBinarySha256: shaA,
        rawDicomDecode: null,
        coldRead: {
          method: "win32-file-flag-no-buffering",
          pageCacheBoundaryNote: "Bypasses OS page cache via FILE_FLAG_NO_BUFFERING.",
          runCount: 3,
          perRunMs: [1.1, 1.0, 1.2],
          medianMs: 1.1,
          throughputMiBPerSec: 100.0,
          verifiedSha256Match: true,
          peakRssDeltaMiB: 0.5,
          tracemallocPeakMiB: 0.2,
        },
        warmMemmapRead: {
          runCount: 3,
          perRunFullScanMs: [0.2, 0.2, 0.2],
          medianFullScanMs: 0.2,
          throughputMiBPerSec: 500.0,
          verifiedSha256Match: true,
          peakRssDeltaMiB: 0.1,
          tracemallocPeakMiB: 0.05,
        },
        planeSliceCopy: [
          {
            plane: "axial" as const,
            sliceShape: [24, 32] as [number, number],
            sliceByteLength: 24 * 32 * 2,
            sampleCountPerRun: 32,
            checksumVerifiedCountPerRun: 32,
            perRunP50Ms: [0.01, 0.01, 0.01],
            perRunP95Ms: [0.02, 0.02, 0.02],
            medianOfRunsP50Ms: 0.01,
            medianOfRunsP95Ms: 0.02,
            minMs: 0.005,
            maxMs: 0.03,
          },
          {
            plane: "coronal" as const,
            sliceShape: [16, 32] as [number, number],
            sliceByteLength: 16 * 32 * 2,
            sampleCountPerRun: 32,
            checksumVerifiedCountPerRun: 32,
            perRunP50Ms: [0.02, 0.02, 0.02],
            perRunP95Ms: [0.03, 0.03, 0.03],
            medianOfRunsP50Ms: 0.02,
            medianOfRunsP95Ms: 0.03,
            minMs: 0.01,
            maxMs: 0.04,
          },
          {
            plane: "sagittal" as const,
            sliceShape: [16, 24] as [number, number],
            sliceByteLength: 16 * 24 * 2,
            sampleCountPerRun: 32,
            checksumVerifiedCountPerRun: 32,
            perRunP50Ms: [0.03, 0.03, 0.03],
            perRunP95Ms: [0.04, 0.04, 0.04],
            medianOfRunsP50Ms: 0.03,
            medianOfRunsP95Ms: 0.04,
            minMs: 0.01,
            maxMs: 0.05,
          },
        ],
        peakMemory: {
          processRssBeforeMiB: 40.0,
          processRssPeakMiB: 45.0,
          tracemallocPeakMiB: 1.5,
        },
      },
      maskBaseline: {
        objectCount: 1,
        totalVoxelCount: 150,
        uint8FullVolumeBytes: 32 * 24 * 16,
        fullGridBitPackedBytes: 4 * 24 * 16,
        bboxBitPackedBytes: 220,
      },
      maskLayouts: [
        {
          layoutId: "zstd-l1-d8",
          codec: "zstd" as const,
          compressionLevel: 1,
          chunkDepthZ: 8,
          isDefault: true,
          totalPayloadBytes: 62,
          totalIndexBytes: 420,
          totalChunkCount: 2,
          compressionRatioVsUint8: 198.19,
          compressionRatioVsBboxPacked: 3.55,
          encodeMedianMs: 0.25,
          peakDecompressKiB: 12.5,
          perRunP50Us: [40.0, 41.0, 42.0],
          perRunP95Us: [75.0, 76.0, 77.0],
          medianOfRunsP50Us: 41.0,
          medianOfRunsP95Us: 76.0,
          totalReadsPerRun: 32,
          allBitExactXorZero: true,
          allLogicalSha256Match: true,
          perObject: [
            {
              segmentNumber: 1,
              segmentLabel: "Tumor_1",
              voxelCount: 150,
              bboxXYZ: [5, 18, 4, 14, 2, 13] as [number, number, number, number, number, number],
              localDimsXYZ: [13, 10, 11] as [number, number, number],
              rowStrideBytes: 2,
              chunkCount: 2,
              hasTailChunk: true,
              nonMultipleOf8Width: true,
              payloadByteLength: 62,
              indexByteLength: 420,
              encodeMedianMs: 0.25,
              peakDecompressKiB: 12.5,
              randomSliceP50Us: 41.0,
              randomSliceP95Us: 76.0,
              bitExactXorCount: 0,
              logicalMaskSha256: shaC,
              matchesReferenceLogicalSha256: true,
            },
          ],
        },
      ],
      edgeCases: [],
      corruptionCases: [],
    }

    expect(StorageBenchmarkReportSchema.parse(sampleReport).mode).toBe("synthetic")

    // Reject path leaks anywhere inside StorageBenchmarkReport (including additive fields)
    expect(
      StorageBenchmarkReportSchema.safeParse({
        ...sampleReport,
        environment: {
          ...sampleReport.environment,
          storageNote: "NVMe at D:\\Projects\\secret\\ct.int16.bin",
        },
      }).success,
    ).toBe(false)
    expect(
      StorageBenchmarkReportSchema.safeParse({
        ...sampleReport,
        extraLeak: "/Users/alice/private/report.json",
      }).success,
    ).toBe(false)
  })

  it("validates Store contracts, JSON Schema exports, IDEMPOTENCY_CONFLICT, and rejects path leaks", () => {
    const exported = exportContractJsonSchemas()
    for (const key of [
      "ProjectRecord",
      "ArtifactRecord",
      "RevisionRecord",
      "VolumePayload",
      "Provenance",
      "OperationReceipt",
      "WorkspaceEvent",
      "WorkspaceInfo",
      "StoreGcReport",
      "StoreVerifyReport",
    ] as const) {
      expect(exported.schemas[key]).toMatchObject({ type: "object" })
    }

    expect(RevisionRecordSchema["~standard"].version).toBe(1)
    expect(OperationReceiptSchema["~standard"].version).toBe(1)
    expect(StoreVerifyReportSchema["~standard"].version).toBe(1)

    const shaA = "a".repeat(64)
    const shaB = "b".repeat(64)
    const now = "2026-12-15T15:00:00.000Z"

    const project = ProjectRecordSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      projectId: "proj-01",
      name: "Liver Study",
      createdAt: now,
      updatedAt: now,
    })
    expect(project.projectId).toBe("proj-01")

    const artifact = ArtifactRecordSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      projectId: "proj-01",
      id: "vol-001",
      kind: "volume",
      name: "Phantom CT",
      latestRevision: 1,
      approvedRevision: null,
      createdAt: now,
      updatedAt: now,
    })
    expect(artifact.kind).toBe("volume")

    const provenance = ProvenanceSchema.parse({
      operationId: "op-001",
      operationVersion: "1.0.0",
      engineVersion: "0.1.0",
      parametersHash: shaA,
      actorId: "researcher-1",
      createdAt: now,
    })
    expect(provenance.actorId).toBe("researcher-1")

    const grid = geometryVectors.anisotropicPhantomCase.grid
    const arrayDescriptor = geometryVectors.anisotropicPhantomCase.expectedArrayDescriptor
    const payload = VolumePayloadSchema.parse({
      schemaVersion: 1,
      kind: "volume",
      grid,
      arrayDescriptor,
    })

    const revision = RevisionRecordSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      projectId: "proj-01",
      id: "vol-001",
      revision: 1,
      kind: "volume",
      name: "Phantom CT",
      parentRevision: null,
      restoredFrom: null,
      sources: [],
      assets: [
        {
          assetId: `asset-${shaA}`,
          sha256: shaA,
          mediaType: "application/octet-stream",
          byteLength: arrayDescriptor.byteLength,
        },
      ],
      assetBindings: [
        {
          role: "volume-data",
          asset: {
            assetId: `asset-${shaA}`,
            sha256: shaA,
            mediaType: "application/octet-stream",
            byteLength: arrayDescriptor.byteLength,
          },
        },
      ],
      spatial: grid.spatial,
      provenance,
      payload,
      contentSha256: shaB,
      additiveMeta: "forward-compatible",
    }) as Record<string, unknown>
    expect(revision.additiveMeta).toBe("forward-compatible")

    const receipt = OperationReceiptSchema.parse({
      schemaVersion: 1,
      operationId: "op-001",
      operationName: "volume.put",
      operationVersion: "1.0.0",
      workspaceId: "ws-01",
      projectId: "proj-01",
      actorId: "researcher-1",
      idempotencyKey: "key-001",
      inputHash: shaA,
      status: "succeeded",
      artifactRef: { id: "vol-001", revision: 1 },
      result: { id: "vol-001", revision: 1 },
      error: null,
      replayed: false,
      createdAt: now,
      completedAt: now,
    })
    expect(receipt.status).toBe("succeeded")

    const event = WorkspaceEventSchema.parse({
      schemaVersion: 1,
      sequence: 1,
      workspaceId: "ws-01",
      projectId: "proj-01",
      eventType: "artifact.revision.committed",
      operationId: "op-001",
      artifactRef: { id: "vol-001", revision: 1 },
      actorId: "researcher-1",
      payload: { kind: "volume" },
      createdAt: now,
    })
    expect(event.sequence).toBe(1)

    const wsInfo = WorkspaceInfoSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      createdAt: now,
      sqlite: {
        driver: "node:sqlite",
        sqliteVersion: "3.53.1",
        schemaUserVersion: 2,
        foreignKeysEnabled: true,
        journalMode: "wal",
        synchronousMode: "FULL",
        busyTimeoutMs: 5000,
      },
      appliedMigrations: [
        { version: 1, name: "v1_core_baseline", appliedAt: now },
        { version: 2, name: "v2_backup_pins_and_restore_lineage", appliedAt: now },
      ],
      layout: {
        databaseFile: "core.sqlite",
        assetsDir: "assets/sha256",
        stagingDir: "staging",
        cacheDir: "cache/derived",
        exportsDir: "exports",
      },
    })
    expect(wsInfo.sqlite.synchronousMode).toBe("FULL")

    const gcReport = StoreGcReportSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      dryRun: false,
      stagingRemovedCount: 1,
      stagingProtectedCount: 0,
      orphanAssetsRemovedCount: 1,
      orphanAssetsRemovedBytes: 128,
      protectedByRevisionsCount: 2,
      protectedByActiveJobsCount: 1,
      protectedByBackupPinsCount: 1,
      removedStagingIds: ["op-stale-1"],
      removedAssetSha256s: [shaB],
      executedAt: now,
    })
    expect(gcReport.orphanAssetsRemovedCount).toBe(1)

    const verifyReport = StoreVerifyReportSchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-01",
      ok: false,
      sqliteIntegrityOk: true,
      foreignKeysOk: true,
      schemaUserVersion: 2,
      checkedAssetCount: 1,
      verifiedAssetCount: 0,
      missingAssetCount: 1,
      corruptAssetCount: 0,
      orphanAssetCount: 0,
      staleStagingCount: 0,
      issues: [
        {
          code: "MISSING_ASSET",
          severity: "error",
          assetId: `asset-${shaA}`,
          sha256: shaA,
          relativeRef: `assets/sha256/aa/aa/${shaA}`,
          message: "Referenced asset payload is missing from storage.",
        },
      ],
      checkedAt: now,
    })
    expect(verifyReport.missingAssetCount).toBe(1)

    // Reject path leaks in verify issues and IDs
    expect(
      StoreVerifyReportSchema.safeParse({
        ...verifyReport,
        issues: [
          {
            code: "MISSING_ASSET",
            severity: "error",
            message: "Missing file D:\\Projects\\secret\\core.sqlite",
          },
        ],
      }).success,
    ).toBe(false)

    // IDEMPOTENCY_CONFLICT is supported in ApiErrorResponseSchema
    expect(
      ApiErrorResponseSchema.parse({
        ok: false,
        error: {
          code: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency key reused with different canonical input.",
          retryable: false,
        },
      }).error.code,
    ).toBe("IDEMPOTENCY_CONFLICT")
  })

  it("validates MS-09 service discovery, auth principal, host lease, recovery summary schemas, and distinct service error codes", () => {
    const exported = exportContractJsonSchemas()
    for (const key of [
      "ServiceDiscoveryRecord",
      "AuthPrincipal",
      "HostLease",
      "ServiceRecoverySummary",
    ] as const) {
      expect(exported.schemas[key]).toMatchObject({ type: "object" })
    }

    const now = "2026-12-15T15:40:00.000Z"

    const discovery = ServiceDiscoveryRecordSchema.parse({
      schemaVersion: 1,
      protocolVersion: SERVICE_PROTOCOL_VERSION,
      serviceId: "svc-alpha-01",
      pid: 4242,
      host: "127.0.0.1",
      port: 44101,
      workspaceId: "ws-alpha",
      mode: "host-managed",
      startedAt: now,
      heartbeatAt: now,
      futureAdditiveField: "v1.1-ok",
    }) as Record<string, unknown>
    expect(discovery.serviceId).toBe("svc-alpha-01")
    expect(discovery.futureAdditiveField).toBe("v1.1-ok")

    // Reject secret/token fields, non-loopback host, and local paths in discovery record
    expect(
      ServiceDiscoveryRecordSchema.safeParse({
        ...discovery,
        authToken: "secret-bearer-token",
      }).success,
    ).toBe(false)
    expect(
      ServiceDiscoveryRecordSchema.safeParse({
        ...discovery,
        host: "0.0.0.0",
      }).success,
    ).toBe(false)
    expect(
      ServiceDiscoveryRecordSchema.safeParse({
        ...discovery,
        workspaceDir: "C:\\Users\\alice\\workspace",
      }).success,
    ).toBe(false)

    // CLI principal & browser principal (browser MUST declare origin)
    const cliPrincipal = AuthPrincipalSchema.parse({
      schemaVersion: 1,
      actorId: "cli-host-1",
      principalKind: "cli",
      allowedWorkspaces: ["ws-alpha"],
      allowedProjects: ["proj-alpha"],
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      ],
    })
    expect(cliPrincipal.principalKind).toBe("cli")

    const browserPrincipal = AuthPrincipalSchema.parse({
      schemaVersion: 1,
      actorId: "browser-host-1",
      principalKind: "browser",
      allowedWorkspaces: ["ws-alpha"],
      allowedProjects: ["proj-alpha"],
      permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ, SERVICE_PERMISSIONS.ASSET_READ],
      origin: "http://127.0.0.1:43102",
      expiresAt: "2026-12-16T15:40:00.000Z",
    })
    expect(browserPrincipal.origin).toBe("http://127.0.0.1:43102")

    // Browser principal without origin MUST fail
    expect(
      AuthPrincipalSchema.safeParse({
        schemaVersion: 1,
        actorId: "browser-no-origin",
        principalKind: "browser",
        allowedWorkspaces: ["ws-alpha"],
        allowedProjects: ["proj-alpha"],
        permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
      }).success,
    ).toBe(false)

    const lease = HostLeaseSchema.parse({
      schemaVersion: 1,
      leaseId: "lease-01",
      hostName: "studio-host",
      actorId: "browser-host-1",
      workspaceId: "ws-alpha",
      connectedAt: now,
      lastSeenAt: now,
    })
    expect(lease.leaseId).toBe("lease-01")

    const recovery = ServiceRecoverySummarySchema.parse({
      schemaVersion: 1,
      workspaceId: "ws-alpha",
      status: "ok",
      staleLockReclaimed: true,
      previousOwnerPid: 99999,
      previousServiceId: "svc-crashed-00",
      verifiedReceiptCount: 3,
      verifiedAssetCount: 2,
      missingAssetCount: 0,
      corruptAssetCount: 0,
      staleStagingCount: 1,
      orphanAssetCount: 0,
      verifiedAt: now,
      issues: [],
    })
    expect(recovery.staleLockReclaimed).toBe(true)

    // Verify UNAUTHORIZED, PERMISSION_DENIED, and service error codes are distinct
    for (const code of [
      "UNAUTHORIZED",
      "PERMISSION_DENIED",
      "SERVICE_PROTOCOL_INCOMPATIBLE",
      "SERVICE_UNREACHABLE",
      "SERVICE_LOCK_CONFLICT",
    ] as const) {
      const parsedErr = ApiErrorResponseSchema.parse({
        ok: false,
        error: {
          code,
          message: `Failed with ${code}.`,
          retryable: code === "SERVICE_UNREACHABLE",
        },
      })
      expect(parsedErr.error.code).toBe(code)
    }
  })
})
