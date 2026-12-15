import { describe, expect, it } from "vitest"
import geometryVectors from "../vectors/geometry-v1.json"
import {
  ApiErrorResponseSchema,
  ArtifactRefSchema,
  AssetRefSchema,
  HealthResponseSchema,
  PatientSpatialReferenceSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  SpatialReferenceSchema,
  VolumeArrayDescriptorSchema,
  WORKER_PROTOCOL_VERSION,
  WorkerProbeRequestSchema,
  WorkerProbeResponseSchema,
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
})
