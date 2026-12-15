import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  type RegularGrid,
  type SpatialReference,
} from "@medical-spatial/contracts"
import {
  SpatialValidationError,
  compareGrids,
  computeGridVoxelVolumeMm3,
  computeSolidBlockVolume,
  createSubgrid,
  describeVolumeArray,
  euclideanDistance3D,
  flatOffsetZYX,
  generateAnisotropicPhantomBuffer,
  lpsToRas,
  rasToLps,
  runGeometryProbe,
  sampleAnisotropicPhantom,
  transformRasPointsToWorldLPS,
  validateRegularGrid,
  voxelToWorldLPS,
  worldLPSToVoxel,
} from "../src/index.js"

const VECTORS_PATH = resolve(
  import.meta.dirname,
  "../../contracts/vectors/geometry-v1.json",
)
const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8"))

function expectVec3Close(
  actual: readonly number[],
  expected: readonly number[],
  tolerance = DEFAULT_GEOMETRY_TOLERANCE_MM,
) {
  expect(actual).toHaveLength(3)
  expect(
    euclideanDistance3D(
      [actual[0], actual[1], actual[2]],
      [expected[0], expected[1], expected[2]],
    ),
  ).toBeLessThanOrEqual(tolerance)
}

describe("@medical-spatial/spatial geometry engine", () => {
  it("matches hand-calculated anisotropic asymmetric phantom with axis flip, non-zero origin, and cropped subgrid", () => {
    const phantom = vectors.anisotropicPhantomCase
    const grid = validateRegularGrid(phantom.grid)

    expect(computeGridVoxelVolumeMm3(grid)).toBeCloseTo(
      phantom.expectedVoxelVolumeMm3,
      12,
    )

    const desc = describeVolumeArray(grid)
    expect(desc).toEqual(phantom.expectedArrayDescriptor)
    expect(desc.memoryOrder).toBe("zyx")
    expect(desc.shapeZYX).toEqual([9, 13, 17])

    const probe = runGeometryProbe({
      schemaVersion: 1,
      grid,
      voxelIndicesXYZ: phantom.voxelIndicesXYZ,
      subgrid: phantom.subgrid,
      subgridVoxelIndicesXYZ: phantom.subgridVoxelIndicesXYZ,
      spatialReferences: vectors.spatialReferences,
      samplePhantom: true,
    })

    expect(probe.runtime).toBe("typescript")
    expect(probe.points).toHaveLength(phantom.expectedPoints.length)

    for (let i = 0; i < phantom.expectedPoints.length; i += 1) {
      const actual = probe.points[i]
      const expected = phantom.expectedPoints[i]
      expectVec3Close(actual.worldLPS, expected.worldLPS, 1e-12)
      expectVec3Close(actual.roundtripIndexXYZ, expected.indexXYZ, 1e-12)
      expect(actual.roundtripErrorMm).toBeLessThanOrEqual(
        DEFAULT_GEOMETRY_TOLERANCE_MM,
      )
      expect(actual.flatOffsetZYX).toBe(expected.flatOffsetZYX)
      expect(actual.phantomValue).toBe(expected.phantomValue)
    }

    // Verify subgrid origin and exact world LPS + phantom value correspondence with parent
    expect(probe.subgrid).toBeDefined()
    const subOrigin: [number, number, number] = [
      probe.subgrid!.grid.voxelToWorld[3],
      probe.subgrid!.grid.voxelToWorld[7],
      probe.subgrid!.grid.voxelToWorld[11],
    ]
    expectVec3Close(subOrigin, phantom.expectedSubgridOriginLPS, 1e-12)

    for (let i = 0; i < phantom.expectedSubgridPoints.length; i += 1) {
      const actual = probe.subgrid!.points[i]
      const expected = phantom.expectedSubgridPoints[i]
      expectVec3Close(actual.worldLPS, expected.worldLPS, 1e-12)
      expectVec3Close(actual.roundtripIndexXYZ, expected.indexXYZ, 1e-12)
      expect(actual.roundtripErrorMm).toBeLessThanOrEqual(
        DEFAULT_GEOMETRY_TOLERANCE_MM,
      )
      expect(actual.flatOffsetZYX).toBe(expected.flatOffsetZYX)
      expect(actual.phantomValue).toBe(expected.phantomValue)

      // Check direct parent equivalence: parent[lx+ox, ly+oy, lz+oz] == subgrid[lx, ly, lz]
      const [ox, oy, oz] = phantom.subgrid.offsetXYZ as [number, number, number]
      const parentIdx: [number, number, number] = [
        expected.indexXYZ[0] + ox,
        expected.indexXYZ[1] + oy,
        expected.indexXYZ[2] + oz,
      ]
      const parentWorld = voxelToWorldLPS(grid, parentIdx)
      expectVec3Close(actual.worldLPS, parentWorld, 1e-12)
      if (expected.phantomValue !== null) {
        const sampledParent = sampleAnisotropicPhantom(grid, [
          parentIdx[0],
          parentIdx[1],
          parentIdx[2],
        ])
        expect(sampledParent.value).toBe(actual.phantomValue)
      }
    }

    // Verify non-patient spatial references are NOT forced into patient LPS
    expect(probe.spatialReferenceChecks).toEqual([
      {
        kind: "patient",
        isPatientLPS: true,
        coordinateSystem: "LPS",
        unit: "mm",
      },
      {
        kind: "slide",
        isPatientLPS: false,
        coordinateSystem: "level0-pixel",
        unit: "pixel",
      },
      {
        kind: "image-pixel",
        isPatientLPS: false,
        coordinateSystem: "pixel",
        unit: "pixel",
      },
    ])
  })

  it("handles oblique rotated + Z-axis-flipped orthogonal grid within 1e-4 mm", () => {
    const oblique = vectors.obliqueRotatedFlippedCase
    const grid = validateRegularGrid(oblique.grid)

    expect(computeGridVoxelVolumeMm3(grid)).toBeCloseTo(
      oblique.expectedVoxelVolumeMm3,
      12,
    )

    for (const expected of oblique.expectedPoints) {
      const world = voxelToWorldLPS(grid, expected.indexXYZ)
      expectVec3Close(world, expected.worldLPS, 1e-12)
      const roundtrip = worldLPSToVoxel(grid, world)
      expectVec3Close(roundtrip, expected.indexXYZ, 1e-12)
      expect(flatOffsetZYX(grid, expected.indexXYZ)).toBe(
        expected.flatOffsetZYX,
      )
      expect(sampleAnisotropicPhantom(grid, expected.indexXYZ).value).toBe(
        expected.phantomValue,
      )
    }
  })

  it("verifies T2 Slicer landmark transform order and detects swapped-order mismatch despite equal 5 mm distance", () => {
    const t2 = vectors.t2LandmarkCases
    const orderA = transformRasPointsToWorldLPS(
      t2.orderA_translateThenRotate.name,
      t2.pointsRAS,
      [t2.translatePlus10X, t2.rotatePlus90Z],
    )
    const orderB = transformRasPointsToWorldLPS(
      t2.orderB_rotateThenTranslate.name,
      t2.pointsRAS,
      [t2.rotatePlus90Z, t2.translatePlus10X],
    )

    // Order A: translate +10 X then rotate +90° Z -> LPS (3,-12,4) and (7,-15,4), distance 5 mm
    expectVec3Close(
      orderA.transformedRAS[0],
      t2.orderA_translateThenRotate.expectedTransformedRAS[0],
      1e-12,
    )
    expectVec3Close(
      orderA.worldLPS[0],
      t2.orderA_translateThenRotate.expectedWorldLPS[0],
      1e-12,
    )
    expectVec3Close(
      orderA.worldLPS[1],
      t2.orderA_translateThenRotate.expectedWorldLPS[1],
      1e-12,
    )
    expect(orderA.pairwiseDistanceMm).toBeCloseTo(5.0, 12)

    // Order B: rotate +90° Z then translate +10 X -> LPS (-7,-2,4) and (-3,-5,4), distance STILL 5 mm
    expectVec3Close(
      orderB.worldLPS[0],
      t2.orderB_rotateThenTranslate.expectedWorldLPS[0],
      1e-12,
    )
    expectVec3Close(
      orderB.worldLPS[1],
      t2.orderB_rotateThenTranslate.expectedWorldLPS[1],
      1e-12,
    )
    expect(orderB.pairwiseDistanceMm).toBeCloseTo(5.0, 12)

    // Distance alone cannot distinguish order A vs order B, but point-wise LPS detects 10*sqrt(2) mm shift!
    expect(
      Math.abs(orderA.pairwiseDistanceMm - orderB.pairwiseDistanceMm),
    ).toBeLessThan(1e-12)
    const p0Discrepancy = euclideanDistance3D(
      orderA.worldLPS[0],
      orderB.worldLPS[0],
    )
    const p1Discrepancy = euclideanDistance3D(
      orderA.worldLPS[1],
      orderB.worldLPS[1],
    )
    expect(p0Discrepancy).toBeCloseTo(
      t2.orderB_rotateThenTranslate.expectedPositionDiscrepancyVsOrderAMm,
      12,
    )
    expect(p1Discrepancy).toBeCloseTo(
      t2.orderB_rotateThenTranslate.expectedPositionDiscrepancyVsOrderAMm,
      12,
    )
    expect(p0Discrepancy).toBeGreaterThan(DEFAULT_GEOMETRY_TOLERANCE_MM)

    // Verify rasToLps / lpsToRas involution
    expect(lpsToRas(rasToLps([2, 3, 4]))).toEqual([2, 3, 4])
  })

  it("verifies T2 solid block volume parity (10x8x6 at 0.5x0.75x2.0 mm -> 480 voxels, 360 mm³, 0.36 mL)", () => {
    const block = vectors.t2SolidBlock
    const result = computeSolidBlockVolume(block.dimensionsXYZ, block.spacingMm)
    expect(result.voxelCount).toBe(block.expectedVoxelCount)
    expect(result.voxelVolumeMm3).toBeCloseTo(block.expectedVoxelVolumeMm3, 12)
    expect(result.volumeMm3).toBeCloseTo(block.expectedVolumeMm3, 12)
    expect(result.volumeMl).toBeCloseTo(block.expectedVolumeMl, 12)
  })

  it("distinguishes same-grid, same-frame-different-grid, and different-frame comparisons", () => {
    const base = validateRegularGrid(vectors.anisotropicPhantomCase.grid)
    const diffSpacing = validateRegularGrid(
      vectors.gridComparisonCases.sameFrameDifferentSpacing,
    )
    const unflipped = validateRegularGrid(
      vectors.gridComparisonCases.sameFrameAxisUnflipped,
    )
    const diffFrame = validateRegularGrid(
      vectors.gridComparisonCases.differentFrameSameAffine,
    )
    const sub = createSubgrid(base, [3, 4, 2], [7, 5, 4])

    expect(compareGrids(base, base).relation).toBe("same-grid")
    expect(compareGrids(base, diffSpacing)).toMatchObject({
      relation: "same-frame-different-grid",
      sameFrame: true,
      sameDimensions: true,
    })
    expect(compareGrids(base, unflipped)).toMatchObject({
      relation: "same-frame-different-grid",
      sameFrame: true,
    })
    expect(compareGrids(base, sub)).toMatchObject({
      relation: "same-frame-different-grid",
      sameFrame: true,
      sameDimensions: false,
    })
    expect(compareGrids(base, diffFrame)).toMatchObject({
      relation: "different-frame",
      sameFrame: false,
    })
  })

  it("preserves forward-compatible additive v1 fields and rejects breaking schemaVersion: 2", () => {
    const additive = validateRegularGrid(
      vectors.versionCompatibilityCases.forwardCompatibleAdditiveV1,
    ) as RegularGrid & Record<string, unknown>
    expect(additive.futureAdditiveField).toBe("v1.1-extra-metadata")

    expect(() =>
      validateRegularGrid(
        vectors.versionCompatibilityCases.unsupportedSchemaVersionV2,
      ),
    ).toThrowError(SpatialValidationError)

    try {
      validateRegularGrid(
        vectors.versionCompatibilityCases.unsupportedSchemaVersionV2,
      )
    } catch (err) {
      expect(err).toBeInstanceOf(SpatialValidationError)
      const spatialErr = err as SpatialValidationError
      expect(spatialErr.code).toBe("UNSUPPORTED_SCHEMA_VERSION")
      expect(spatialErr.suggestions?.[0]).toContain("schemaVersion 1")
    }
  })

  it("rejects every invalid grid, NaN/Infinity affine, and oversized dimension BEFORE allocating buffers", () => {
    for (const invalidCase of vectors.invalidGridCases) {
      try {
        generateAnisotropicPhantomBuffer(invalidCase.grid as RegularGrid)
        throw new Error(`Expected failure for ${invalidCase.name}`)
      } catch (err) {
        expect(err, invalidCase.name).toBeInstanceOf(SpatialValidationError)
        expect((err as SpatialValidationError).code, invalidCase.name).toBe(
          invalidCase.expectedCode,
        )
      }
    }

    // Non-finite NaN & Infinity entries (not representable directly in JSON)
    const baseGrid = vectors.anisotropicPhantomCase.grid
    for (const badScalar of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const badAffine = [...baseGrid.voxelToWorld]
      badAffine[0] = badScalar
      const badGrid = { ...baseGrid, voxelToWorld: badAffine }
      try {
        generateAnisotropicPhantomBuffer(badGrid as RegularGrid)
        throw new Error(`Expected failure for scalar ${String(badScalar)}`)
      } catch (err) {
        expect(err).toBeInstanceOf(SpatialValidationError)
        expect((err as SpatialValidationError).code).toBe("INVALID_ARGUMENT")
      }
    }

    // Verify slide spatial reference cannot be passed as a patient RegularGrid
    const slideRef: SpatialReference = vectors.spatialReferences[1]
    expect(() =>
      validateRegularGrid({
        ...baseGrid,
        spatial: slideRef,
      }),
    ).toThrowError(SpatialValidationError)

    // Oversized solidBlock dimensions (both >256 MiB and >MAX_SAFE_INTEGER) fail with LIMIT_EXCEEDED pre-allocation
    for (const hugeDims of [
      [100000, 100000, 100000] as [number, number, number],
      [10000000, 10000000, 10000000] as [number, number, number],
    ]) {
      try {
        runGeometryProbe({
          schemaVersion: 1,
          grid: baseGrid,
          voxelIndicesXYZ: [[0, 0, 0]],
          solidBlock: {
            dimensionsXYZ: hugeDims,
            spacingMm: [1, 1, 1],
          },
          samplePhantom: true,
        })
        throw new Error(`Expected LIMIT_EXCEEDED for solidBlock ${hugeDims.join("x")}`)
      } catch (err) {
        expect(err).toBeInstanceOf(SpatialValidationError)
        expect((err as SpatialValidationError).code).toBe("LIMIT_EXCEEDED")
      }
    }

    // Out-of-bounds subgrid fails BEFORE allocating parent buffer
    try {
      runGeometryProbe({
        schemaVersion: 1,
        grid: baseGrid,
        voxelIndicesXYZ: [[0, 0, 0]],
        subgrid: {
          offsetXYZ: [15, 0, 0],
          dimensionsXYZ: [5, 1, 1],
        },
        samplePhantom: true,
      })
      throw new Error("Expected INVALID_ARGUMENT for out-of-bounds subgrid")
    } catch (err) {
      expect(err).toBeInstanceOf(SpatialValidationError)
      expect((err as SpatialValidationError).code).toBe("INVALID_ARGUMENT")
    }
  })
})
