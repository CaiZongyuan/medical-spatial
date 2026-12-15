import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { serve } from "@hono/node-server"
import {
  ApiErrorResponseSchema,
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  GeometryProbeResponseSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { euclideanDistance3D } from "@medical-spatial/spatial"
import { afterEach, describe, expect, it } from "vitest"
import { createServerRuntime, type ServerRuntime } from "../src/app.js"

const VECTORS_PATH = resolve(
  import.meta.dirname,
  "../../../packages/contracts/vectors/geometry-v1.json",
)
const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8"))

async function startLiveServer(runtime: ServerRuntime): Promise<{
  baseUrl: string
  stop: () => Promise<void>
}> {
  return new Promise((resolveStart) => {
    const server = serve(
      {
        fetch: runtime.app.fetch,
        hostname: "127.0.0.1",
        port: 0,
      },
      (info) => {
        resolveStart({
          baseUrl: `http://127.0.0.1:${info.port}`,
          stop: async () => {
            await new Promise<void>((res) => server.close(() => res()))
            await runtime.close()
          },
        })
      },
    )
  })
}

describe("@medical-spatial/server POST /v1/probes/geometry cross-runtime probe", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it("verifies TS, Python/NumPy, and SimpleITK parity on anisotropic flipped phantom, subgrid, T2 landmarks, and T2 solid block", async () => {
    const runtime = createServerRuntime({
      persistentWorker: true,
      workerOptions: { logger: () => {} },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    const phantom = vectors.anisotropicPhantomCase
    const t2 = vectors.t2LandmarkCases
    const block = vectors.t2SolidBlock

    const res = await fetch(`${live.baseUrl}/v1/probes/geometry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 1,
        grid: phantom.grid,
        voxelIndicesXYZ: phantom.voxelIndicesXYZ,
        subgrid: phantom.subgrid,
        subgridVoxelIndicesXYZ: phantom.subgridVoxelIndicesXYZ,
        compareGrid: vectors.gridComparisonCases.differentFrameSameAffine,
        spatialReferences: vectors.spatialReferences,
        landmarkCases: [
          {
            name: t2.orderA_translateThenRotate.name,
            pointsRAS: t2.pointsRAS,
            transformsRAS: [t2.translatePlus10X, t2.rotatePlus90Z],
          },
          {
            name: t2.orderB_rotateThenTranslate.name,
            pointsRAS: t2.pointsRAS,
            transformsRAS: [t2.rotatePlus90Z, t2.translatePlus10X],
          },
        ],
        solidBlock: {
          dimensionsXYZ: block.dimensionsXYZ,
          spacingMm: block.spacingMm,
        },
        samplePhantom: true,
      }),
    })

    expect(res.status).toBe(200)
    const raw = await res.text()
    expect(containsLocalFilesystemPath(raw)).toBe(false)

    const parsed = GeometryProbeResponseSchema.parse(JSON.parse(raw))
    expect(parsed.ok).toBe(true)
    expect(parsed.operationId).toBe("geometry.probe")

    const { typescript, python, parity } = parsed.data
    expect(parity.withinTolerance).toBe(true)
    expect(parity.exactPhantomValueMatch).toBe(true)
    expect(parity.maxWorldLPSDiffMm).toBeLessThanOrEqual(
      DEFAULT_GEOMETRY_TOLERANCE_MM,
    )
    expect(parity.maxRoundtripErrorMm).toBeLessThanOrEqual(
      DEFAULT_GEOMETRY_TOLERANCE_MM,
    )
    expect(parity.maxSimpleItkDiffMm).not.toBeNull()
    expect(parity.maxSimpleItkDiffMm!).toBeLessThanOrEqual(
      DEFAULT_GEOMETRY_TOLERANCE_MM,
    )
    expect(parity.maxLandmarkDiffMm).toBeLessThanOrEqual(
      DEFAULT_GEOMETRY_TOLERANCE_MM,
    )
    expect(parity.maxVolumeDiffMm3).toBeLessThanOrEqual(
      DEFAULT_GEOMETRY_TOLERANCE_MM,
    )

    // Verify gridComparison distinguishes different-frame identically across runtimes
    expect(typescript.gridComparison?.relation).toBe("different-frame")
    expect(python.gridComparison?.relation).toBe("different-frame")

    // Verify T2 swapped transform order mismatch is identical in both runtimes
    const [tsA, tsB] = typescript.landmarkResults!
    const [pyA, pyB] = python.landmarkResults!
    expect(tsA.pairwiseDistanceMm).toBeCloseTo(5.0, 12)
    expect(tsB.pairwiseDistanceMm).toBeCloseTo(5.0, 12)
    expect(pyA.pairwiseDistanceMm).toBeCloseTo(5.0, 12)
    expect(pyB.pairwiseDistanceMm).toBeCloseTo(5.0, 12)
    expect(
      euclideanDistance3D(tsA.worldLPS[0], tsB.worldLPS[0]),
    ).toBeCloseTo(14.142135623730951, 10)
    expect(
      euclideanDistance3D(pyA.worldLPS[0], pyB.worldLPS[0]),
    ).toBeCloseTo(14.142135623730951, 10)

    // Verify T2 solid block parity across TS, Python, and SimpleITK
    expect(typescript.solidBlockResult?.voxelCount).toBe(480)
    expect(typescript.solidBlockResult?.volumeMm3).toBeCloseTo(360.0, 12)
    expect(python.solidBlockResult?.volumeMm3).toBeCloseTo(360.0, 12)
    expect(python.simpleItk?.solidBlockVoxelCount).toBe(480)
    expect(python.simpleItk?.solidBlockVolumeMm3).toBeCloseTo(360.0, 12)
  }, 30_000)

  it("verifies oblique rotated + Z-flipped grid and forward-compatible additive v1 fields over HTTP", async () => {
    const runtime = createServerRuntime({
      persistentWorker: true,
      workerOptions: { logger: () => {} },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    const oblique = vectors.obliqueRotatedFlippedCase
    const res = await fetch(`${live.baseUrl}/v1/probes/geometry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 1,
        futureAdditiveRequestField: "v1.1-forward-compat",
        grid: {
          ...oblique.grid,
          futureAdditiveGridField: "ignored-safely",
        },
        voxelIndicesXYZ: oblique.voxelIndicesXYZ,
        samplePhantom: true,
      }),
    })

    expect(res.status).toBe(200)
    const parsed = GeometryProbeResponseSchema.parse(await res.json())
    expect(parsed.data.parity.withinTolerance).toBe(true)
    expect(parsed.data.parity.exactPhantomValueMatch).toBe(true)
    expect(parsed.data.python.simpleItk?.applicable).toBe(true)
    expect(parsed.data.python.simpleItk?.maxDiscrepancyVsAffineMm).toBeLessThanOrEqual(
      DEFAULT_GEOMETRY_TOLERANCE_MM,
    )
  }, 30_000)

  it("rejects malformed JSON, unsupported schemaVersion, invalid grids, and oversized dims BEFORE allocation without leaking paths", async () => {
    const runtime = createServerRuntime({
      persistentWorker: false,
      workerOptions: { logger: () => {} },
    })
    const live = await startLiveServer(runtime)
    cleanups.push(() => live.stop())

    // Malformed JSON
    const badJsonRes = await fetch(`${live.baseUrl}/v1/probes/geometry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    })
    expect(badJsonRes.status).toBe(400)
    const badJsonBody = ApiErrorResponseSchema.parse(await badJsonRes.json())
    expect(badJsonBody.error.code).toBe("INVALID_ARGUMENT")

    // Outer breaking schemaVersion: 2
    const badOuterVer = await fetch(`${live.baseUrl}/v1/probes/geometry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 2,
        grid: vectors.anisotropicPhantomCase.grid,
        voxelIndicesXYZ: [[0, 0, 0]],
      }),
    })
    expect(badOuterVer.status).toBe(400)
    const badOuterRaw = await badOuterVer.text()
    expect(containsLocalFilesystemPath(badOuterRaw)).toBe(false)
    const badOuterBody = ApiErrorResponseSchema.parse(JSON.parse(badOuterRaw))
    expect(badOuterBody.error.code).toBe("UNSUPPORTED_SCHEMA_VERSION")
    expect(badOuterBody.error.suggestions?.[0]).toContain("schemaVersion 1")

    // Every invalid grid case in shared geometry-v1.json
    for (const invalidCase of vectors.invalidGridCases) {
      const res = await fetch(`${live.baseUrl}/v1/probes/geometry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          grid: invalidCase.grid,
          voxelIndicesXYZ: [[0, 0, 0]],
          samplePhantom: true,
        }),
      })

      const expectedStatus =
        invalidCase.expectedCode === "LIMIT_EXCEEDED" ? 422 : 400
      expect(res.status, invalidCase.name).toBe(expectedStatus)
      const raw = await res.text()
      expect(containsLocalFilesystemPath(raw), invalidCase.name).toBe(false)
      const body = ApiErrorResponseSchema.parse(JSON.parse(raw))
      expect(body.error.code, invalidCase.name).toBe(invalidCase.expectedCode)
    }

    // Oversized solidBlock dimensions (both >256 MiB and >MAX_SAFE_INTEGER) return 422 LIMIT_EXCEEDED pre-allocation
    for (const hugeDims of [
      [100000, 100000, 100000],
      [10000000, 10000000, 10000000],
    ]) {
      const res = await fetch(`${live.baseUrl}/v1/probes/geometry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          grid: vectors.anisotropicPhantomCase.grid,
          voxelIndicesXYZ: [[0, 0, 0]],
          solidBlock: {
            dimensionsXYZ: hugeDims,
            spacingMm: [1, 1, 1],
          },
          samplePhantom: true,
        }),
      })
      expect(res.status, `solidBlock ${hugeDims.join("x")}`).toBe(422)
      const raw = await res.text()
      expect(containsLocalFilesystemPath(raw)).toBe(false)
      const body = ApiErrorResponseSchema.parse(JSON.parse(raw))
      expect(body.error.code).toBe("LIMIT_EXCEEDED")
    }

    // Verify GET /v1/schemas exposes all new spatial schemas
    const schemasRes = await fetch(`${live.baseUrl}/v1/schemas`)
    expect(schemasRes.status).toBe(200)
    const schemasJson = (await schemasRes.json()) as {
      ok: boolean
      data: { schemas: Record<string, unknown> }
    }
    expect(schemasJson.ok).toBe(true)
    for (const name of [
      "ArtifactRef",
      "AssetRef",
      "PatientSpatialReference",
      "SpatialReference",
      "RegularGrid",
      "VolumeArrayDescriptor",
      "GeometryProbeRequest",
      "GeometryProbeResponse",
    ]) {
      expect(schemasJson.data.schemas[name], name).toBeTruthy()
    }
  })
})
