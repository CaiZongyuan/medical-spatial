import { describe, expect, it } from "vitest"
import geometryVectors from "../vectors/geometry-v1.json"
import {
  ApiErrorResponseSchema,
  ArtifactRefSchema,
  AssetRefSchema,
  CtDecodedSummarySchema,
  DicomDecodePairRequestSchema,
  DicomPairingProbeResultSchema,
  HealthResponseSchema,
  HuSampleSchema,
  PatientSpatialReferenceSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  SegmentDecodedSummarySchema,
  SegmentOverlapEntrySchema,
  SourceFrameMappingSchema,
  SpatialReferenceSchema,
  SurfaceReconstructionRequestSchema,
  SurfaceReconstructionResultSchema,
  VolumeArrayDescriptorSchema,
  WORKER_PROTOCOL_VERSION,
  WorkerDicomDecodePairRequestSchema,
  WorkerDicomDecodePairResponseSchema,
  WorkerProbeRequestSchema,
  WorkerProbeResponseSchema,
  WorkerSurfaceReconstructRequestSchema,
  WorkerSurfaceReconstructResponseSchema,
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
    expect(containsLocalFilesystemPath("/Users/alice/app")).toBe(true)
    expect(containsLocalFilesystemPath("/home/alice/app")).toBe(true)
    expect(containsLocalFilesystemPath("/usr/local/bin/python3")).toBe(true)
    expect(containsLocalFilesystemPath("Spatial worker unavailable.")).toBe(false)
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
})
