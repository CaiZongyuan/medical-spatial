import {
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  type GeometryProbeParity,
  type GeometryProbeRequest,
  GeometryProbeRequestSchema,
  type GeometryProbeRuntimeResult,
  GeometryProbeRuntimeResultSchema,
  type GridPointProbeResult,
  type RegularGrid,
  SPATIAL_SCHEMA_VERSION,
  type Vec3,
  checkSchemaVersion,
} from "@medical-spatial/contracts"
import {
  DEFAULT_MAX_ALLOCATION_BYTES,
  SpatialValidationError,
  type VoxelTypedArray,
  compareGrids,
  computeGridVoxelVolumeMm3,
  computeSolidBlockVolume,
  createSubgrid,
  describeVolumeArray,
  euclideanDistance3D,
  flatOffsetZYX,
  generateAnisotropicPhantomBuffer,
  transformRasPointsToWorldLPS,
  validateRegularGrid,
  voxelToWorldLPS,
  worldLPSToVoxel,
} from "./geometry.js"

function isInBoundsIntegerIndex(
  indexXYZ: Vec3,
  dimensionsXYZ: readonly [number, number, number],
): indexXYZ is [number, number, number] {
  return (
    Number.isSafeInteger(indexXYZ[0]) &&
    Number.isSafeInteger(indexXYZ[1]) &&
    Number.isSafeInteger(indexXYZ[2]) &&
    indexXYZ[0] >= 0 &&
    indexXYZ[0] < dimensionsXYZ[0] &&
    indexXYZ[1] >= 0 &&
    indexXYZ[1] < dimensionsXYZ[1] &&
    indexXYZ[2] >= 0 &&
    indexXYZ[2] < dimensionsXYZ[2]
  )
}

function probePointsOnGrid(
  grid: RegularGrid,
  indices: readonly Vec3[],
  phantomData: VoxelTypedArray | null,
): GridPointProbeResult[] {
  return indices.map((indexXYZ) => {
    const worldLPS = voxelToWorldLPS(grid, indexXYZ)
    const roundtripIndexXYZ = worldLPSToVoxel(grid, worldLPS)
    const worldFromRoundtrip = voxelToWorldLPS(grid, roundtripIndexXYZ)
    const roundtripErrorMm = euclideanDistance3D(worldLPS, worldFromRoundtrip)

    if (isInBoundsIntegerIndex(indexXYZ, grid.dimensionsXYZ)) {
      const offset = flatOffsetZYX(grid, indexXYZ)
      return {
        indexXYZ,
        worldLPS,
        roundtripIndexXYZ,
        roundtripErrorMm,
        flatOffsetZYX: offset,
        phantomValue: phantomData ? phantomData[offset] : null,
      }
    }

    return {
      indexXYZ,
      worldLPS,
      roundtripIndexXYZ,
      roundtripErrorMm,
      flatOffsetZYX: null,
      phantomValue: null,
    }
  })
}

export function validateGeometryProbeRequest(
  requestInput: unknown,
): GeometryProbeRequest {
  const outerCheck = checkSchemaVersion(requestInput, SPATIAL_SCHEMA_VERSION)
  if (!outerCheck.ok) {
    throw new SpatialValidationError(outerCheck.code, outerCheck.message, {
      details: outerCheck.details,
      suggestions: outerCheck.suggestions,
    })
  }

  const record = requestInput as Record<string, unknown>
  if (record.grid !== undefined) {
    validateRegularGrid(record.grid)
  }
  if (record.compareGrid !== undefined) {
    validateRegularGrid(record.compareGrid)
  }

  const parsed = GeometryProbeRequestSchema.safeParse(requestInput)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const issuePath = issue?.path.join(".") || "request"
    const issueMessage = issue?.message ?? "Invalid GeometryProbeRequest."
    throw new SpatialValidationError(
      "INVALID_ARGUMENT",
      `Invalid GeometryProbeRequest at "${issuePath}": ${issueMessage}`,
      {
        details: {
          field: issuePath,
          issueCount: parsed.error.issues.length,
        },
        suggestions: [
          "Provide a valid schemaVersion: 1 GeometryProbeRequest with a valid RegularGrid and voxelIndicesXYZ.",
        ],
      },
    )
  }

  return parsed.data
}

export function runGeometryProbe(
  requestInput: unknown,
  options?: { maxAllocationBytes?: number },
): GeometryProbeRuntimeResult {
  const maxAllocationBytes =
    options?.maxAllocationBytes ?? DEFAULT_MAX_ALLOCATION_BYTES
  const request = validateGeometryProbeRequest(requestInput)
  const samplePhantom = request.samplePhantom ?? true

  // Validate ALL request sections, bounds, and allocation budgets BEFORE creating any buffer.
  const arrayDescriptor = describeVolumeArray(request.grid, maxAllocationBytes)
  const voxelVolumeMm3 = computeGridVoxelVolumeMm3(request.grid)

  const validatedSubgrid = request.subgrid
    ? (() => {
        const subGrid = createSubgrid(
          request.grid,
          request.subgrid.offsetXYZ,
          request.subgrid.dimensionsXYZ,
        )
        const subDescriptor = describeVolumeArray(subGrid, maxAllocationBytes)
        const subIndices =
          request.subgridVoxelIndicesXYZ &&
          request.subgridVoxelIndicesXYZ.length > 0
            ? request.subgridVoxelIndicesXYZ
            : ([[0, 0, 0]] as Vec3[])
        return {
          offsetXYZ: request.subgrid.offsetXYZ,
          subGrid,
          subDescriptor,
          subIndices,
        }
      })()
    : undefined

  const gridComparison = request.compareGrid
    ? compareGrids(request.grid, request.compareGrid)
    : undefined

  const spatialReferenceChecks = request.spatialReferences?.map((ref) => ({
    kind: ref.kind,
    isPatientLPS: ref.kind === "patient",
    coordinateSystem: ref.coordinateSystem,
    unit: ref.unit,
  }))

  const landmarkResults = request.landmarkCases?.map((item) =>
    transformRasPointsToWorldLPS(item.name, item.pointsRAS, item.transformsRAS),
  )

  const solidBlockResult = request.solidBlock
    ? computeSolidBlockVolume(
        request.solidBlock.dimensionsXYZ,
        request.solidBlock.spacingMm,
        maxAllocationBytes,
      )
    : undefined

  // All validations & pre-allocation caps passed; now allocate buffers if requested.
  const parentBuffer = samplePhantom
    ? generateAnisotropicPhantomBuffer(request.grid, { maxAllocationBytes })
    : null
  const points = probePointsOnGrid(
    request.grid,
    request.voxelIndicesXYZ,
    parentBuffer?.data ?? null,
  )

  let subgridResult: GeometryProbeRuntimeResult["subgrid"]
  if (validatedSubgrid) {
    const subBuffer = samplePhantom
      ? generateAnisotropicPhantomBuffer(validatedSubgrid.subGrid, {
          maxAllocationBytes,
          sourceOffsetXYZ: validatedSubgrid.offsetXYZ,
        })
      : null

    subgridResult = {
      grid: validatedSubgrid.subGrid,
      arrayDescriptor: validatedSubgrid.subDescriptor,
      points: probePointsOnGrid(
        validatedSubgrid.subGrid,
        validatedSubgrid.subIndices,
        subBuffer?.data ?? null,
      ),
    }
  }

  return GeometryProbeRuntimeResultSchema.parse({
    schemaVersion: SPATIAL_SCHEMA_VERSION,
    runtime: "typescript",
    voxelVolumeMm3,
    arrayDescriptor,
    points,
    ...(subgridResult ? { subgrid: subgridResult } : {}),
    ...(gridComparison ? { gridComparison } : {}),
    ...(spatialReferenceChecks ? { spatialReferenceChecks } : {}),
    ...(landmarkResults ? { landmarkResults } : {}),
    ...(solidBlockResult ? { solidBlockResult } : {}),
  })
}

export function computeCrossRuntimeParity(
  tsResult: GeometryProbeRuntimeResult,
  pyResult: GeometryProbeRuntimeResult,
  toleranceMm: number = DEFAULT_GEOMETRY_TOLERANCE_MM,
): GeometryProbeParity {
  let maxWorldLPSDiffMm = 0
  let maxRoundtripErrorMm = 0
  let exactPhantomValueMatch = true

  const comparePointLists = (
    tsPoints: readonly GridPointProbeResult[],
    pyPoints: readonly GridPointProbeResult[],
  ) => {
    if (tsPoints.length !== pyPoints.length) {
      exactPhantomValueMatch = false
      maxWorldLPSDiffMm = Number.POSITIVE_INFINITY
      return
    }
    for (let i = 0; i < tsPoints.length; i += 1) {
      const tp = tsPoints[i]
      const pp = pyPoints[i]
      maxWorldLPSDiffMm = Math.max(
        maxWorldLPSDiffMm,
        euclideanDistance3D(tp.worldLPS, pp.worldLPS),
      )
      maxRoundtripErrorMm = Math.max(
        maxRoundtripErrorMm,
        tp.roundtripErrorMm,
        pp.roundtripErrorMm,
      )
      if (
        tp.flatOffsetZYX !== pp.flatOffsetZYX ||
        tp.phantomValue !== pp.phantomValue
      ) {
        exactPhantomValueMatch = false
      }
    }
  }

  comparePointLists(tsResult.points, pyResult.points)
  if (tsResult.subgrid && pyResult.subgrid) {
    comparePointLists(tsResult.subgrid.points, pyResult.subgrid.points)
  }

  let maxSimpleItkDiffMm: number | null = null
  if (pyResult.simpleItk?.applicable) {
    let sitkMax = pyResult.simpleItk.maxDiscrepancyVsAffineMm ?? 0
    if (pyResult.simpleItk.points) {
      for (let i = 0; i < pyResult.simpleItk.points.length; i += 1) {
        const sp = pyResult.simpleItk.points[i]
        const tp = tsResult.points[i]
        if (tp) {
          sitkMax = Math.max(
            sitkMax,
            euclideanDistance3D(tp.worldLPS, sp.worldLPS),
          )
          maxRoundtripErrorMm = Math.max(
            maxRoundtripErrorMm,
            sp.roundtripErrorMm,
          )
          if (tp.phantomValue !== sp.pixelValue) {
            exactPhantomValueMatch = false
          }
        }
      }
    }
    if (pyResult.simpleItk.subgridPoints && tsResult.subgrid) {
      for (let i = 0; i < pyResult.simpleItk.subgridPoints.length; i += 1) {
        const sp = pyResult.simpleItk.subgridPoints[i]
        const tp = tsResult.subgrid.points[i]
        if (tp) {
          sitkMax = Math.max(
            sitkMax,
            euclideanDistance3D(tp.worldLPS, sp.worldLPS),
          )
          maxRoundtripErrorMm = Math.max(
            maxRoundtripErrorMm,
            sp.roundtripErrorMm,
          )
          if (tp.phantomValue !== sp.pixelValue) {
            exactPhantomValueMatch = false
          }
        }
      }
    }
    maxSimpleItkDiffMm = sitkMax
  }

  let maxLandmarkDiffMm = 0
  if (tsResult.landmarkResults && pyResult.landmarkResults) {
    const count = Math.min(
      tsResult.landmarkResults.length,
      pyResult.landmarkResults.length,
    )
    for (let i = 0; i < count; i += 1) {
      const tl = tsResult.landmarkResults[i]
      const pl = pyResult.landmarkResults[i]
      for (let j = 0; j < tl.worldLPS.length; j += 1) {
        maxLandmarkDiffMm = Math.max(
          maxLandmarkDiffMm,
          euclideanDistance3D(tl.worldLPS[j], pl.worldLPS[j]),
        )
      }
      maxLandmarkDiffMm = Math.max(
        maxLandmarkDiffMm,
        Math.abs(tl.pairwiseDistanceMm - pl.pairwiseDistanceMm),
      )
    }
  }

  let maxVolumeDiffMm3 = Math.abs(
    tsResult.voxelVolumeMm3 - pyResult.voxelVolumeMm3,
  )
  if (tsResult.solidBlockResult && pyResult.solidBlockResult) {
    maxVolumeDiffMm3 = Math.max(
      maxVolumeDiffMm3,
      Math.abs(
        tsResult.solidBlockResult.volumeMm3 -
          pyResult.solidBlockResult.volumeMm3,
      ),
    )
  }
  if (
    tsResult.solidBlockResult &&
    pyResult.simpleItk?.solidBlockVolumeMm3 !== undefined
  ) {
    maxVolumeDiffMm3 = Math.max(
      maxVolumeDiffMm3,
      Math.abs(
        tsResult.solidBlockResult.volumeMm3 -
          pyResult.simpleItk.solidBlockVolumeMm3,
      ),
    )
  }

  const withinTolerance =
    maxWorldLPSDiffMm <= toleranceMm &&
    maxRoundtripErrorMm <= toleranceMm &&
    (maxSimpleItkDiffMm === null || maxSimpleItkDiffMm <= toleranceMm) &&
    maxLandmarkDiffMm <= toleranceMm &&
    maxVolumeDiffMm3 <= toleranceMm &&
    exactPhantomValueMatch

  return {
    maxWorldLPSDiffMm,
    maxRoundtripErrorMm,
    maxSimpleItkDiffMm,
    maxLandmarkDiffMm,
    maxVolumeDiffMm3,
    exactPhantomValueMatch,
    withinTolerance,
    toleranceMm,
  }
}
