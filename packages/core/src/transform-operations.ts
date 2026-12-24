import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  type AssetRef,
  CtVolumePayloadSchema,
  DEFAULT_CT_OUTSIDE_VALUE_HU,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  RegistrationPayloadSchema,
  type ResampleInterpolation,
  type RevisionRecord,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_COMPARE_GRIDS_ALGORITHM_ID,
  SPATIAL_COMPARE_GRIDS_ALGORITHM_VERSION,
  SegmentationPayloadSchema,
  type SegmentationSegmentRecord,
  type SpatialAffineTransformStep,
  type SpatialCompareGridsInput,
  SpatialCompareGridsInputSchema,
  type SpatialCompareGridsOutput,
  SpatialCompareGridsOutputSchema,
  type SpatialExplicitTransformSpec,
  type SpatialResampleInput,
  SpatialResampleInputSchema,
  type SpatialResampleOutput,
  SpatialResampleOutputSchema,
  type SpatialResourceKind,
  type SpatialTransformPointInput,
  SpatialTransformPointInputSchema,
  type SpatialTransformPointOutput,
  SpatialTransformPointOutputSchema,
  type Vec3,
  VolumePayloadSchema,
  type VoxelDtype,
  type WorkerProgressMessage,
  type WorkerSpatialResampleData,
  type WorkerSpatialResamplePayload,
  type WorkerSpatialResampleSegmentInput,
  type WorkerSpatialResampleVolumeSpec,
  type WorkerSpatialTransformPointData,
  type WorkerSpatialTransformPointPayload,
} from "@medical-spatial/contracts"
import {
  DTYPE_BYTE_SIZES,
  applyAffine4x4,
  euclideanDistance3D,
  validateRegularGrid,
} from "@medical-spatial/spatial"
import { CoreStoreError } from "./errors.js"
import {
  type CoreResourceBudget,
  type OperationRegistry,
  evaluateHeavyMemoryBudget,
  resolveCoreResourceBudget,
} from "./operation-registry.js"
import { assetDiskPath } from "./paths.js"
import {
  type NormalizedSegmentationPayload,
  loadPinnedSegmentationForProject,
} from "./seg-operations.js"
import { inspectRawSegmentationPayloadGuards } from "./spatial-operations.js"
import type {
  StagedCasFileInput,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"

export type SpatialTransformPointWorkerResult =
  | { readonly ok: true; readonly result: WorkerSpatialTransformPointData }
  | { readonly ok: false; readonly error: ApiError }

export type SpatialResampleWorkerResult =
  | { readonly ok: true; readonly result: WorkerSpatialResampleData }
  | { readonly ok: false; readonly error: ApiError }

export interface SpatialTransformWorkerAdapter {
  executeSpatialTransformPoint(
    request: WorkerSpatialTransformPointPayload,
    options?: { signal?: AbortSignal },
  ): Promise<SpatialTransformPointWorkerResult>
  executeSpatialResample(
    request: WorkerSpatialResamplePayload,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialResampleWorkerResult>
}

export interface TransformOperationsOptions {
  readonly spatialTransformWorkerAdapter?: SpatialTransformWorkerAdapter
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
}

interface LoadedVolumeResource {
  readonly kind: "volume"
  readonly revision: RevisionRecord
  readonly regularGrid: RegularGrid
  readonly computeAssetId: string
  readonly diskPath: string
  readonly rescaleSlope?: number
  readonly rescaleIntercept?: number
  readonly sliceRescale?: Array<{ zIndex: number; slope: number; intercept: number }>
  readonly intensityUnit: string | null
  readonly isCtHu: boolean
}

interface LoadedSegmentationResource {
  readonly kind: "segmentation"
  readonly revision: RevisionRecord
  readonly regularGrid: RegularGrid
  readonly segPayload: NormalizedSegmentationPayload
}

type LoadedSpatialResource = LoadedVolumeResource | LoadedSegmentationResource

const INTEGER_DTYPE_BOUNDS: Partial<
  Record<VoxelDtype, readonly [number, number]>
> = {
  uint8: [0, 255],
  int16: [-32768, 32767],
  uint16: [0, 65535],
}

function isVolumeIntensityCalibrated(vol: LoadedVolumeResource): boolean {
  if (vol.sliceRescale && vol.sliceRescale.length > 0) {
    return vol.sliceRescale.some(
      (s) => Math.abs(s.slope - 1) > 1e-12 || Math.abs(s.intercept) > 1e-12,
    )
  }
  const hasSlope =
    vol.rescaleSlope !== undefined && Math.abs(vol.rescaleSlope - 1) > 1e-12
  const hasIntercept =
    vol.rescaleIntercept !== undefined && Math.abs(vol.rescaleIntercept) > 1e-12
  return hasSlope || hasIntercept
}

function assertRawArtifactRefOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawRef: unknown,
  label: string,
): void {
  if (rawRef === null || typeof rawRef !== "object") {
    return
  }
  const refObj = rawRef as { id?: unknown; revision?: unknown }
  if (typeof refObj.id !== "string" || refObj.id.trim().length === 0) {
    return
  }
  const artifactId = refObj.id.trim()
  if (
    typeof refObj.revision === "number" &&
    Number.isInteger(refObj.revision) &&
    refObj.revision >= 1
  ) {
    const rev = store.getRevision({ id: artifactId, revision: refObj.revision })
    if (rev && rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${label} ${artifactId}@${refObj.revision} does not belong to project "${projectId}".`,
        {
          details: {
            projectId,
            artifactId,
            revision: refObj.revision,
          },
        },
      )
    }
  }
  const art = store.getArtifact(artifactId)
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${artifactId}" does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId,
        },
      },
    )
  }
}

function loadPinnedVolumeResource(
  store: WorkspaceStore,
  projectId: string,
  ref: ArtifactRef,
  revision: RevisionRecord,
): LoadedVolumeResource {
  let regularGrid: RegularGrid
  let computeAssetId: string | undefined
  let rescaleSlope: number | undefined
  let rescaleIntercept: number | undefined
  let sliceRescale:
    | Array<{ zIndex: number; slope: number; intercept: number }>
    | undefined
  let intensityUnit: string | null = null
  let isCtHu = false

  const ctParsed = CtVolumePayloadSchema.safeParse(revision.payload)
  if (ctParsed.success) {
    regularGrid = ctParsed.data.regularGrid
    computeAssetId = ctParsed.data.computeAssetId
    rescaleSlope = ctParsed.data.rescaleSlope
    rescaleIntercept = ctParsed.data.rescaleIntercept
    sliceRescale = ctParsed.data.sliceRescale.map((s) => ({
      zIndex: s.zIndex,
      slope: s.slope,
      intercept: s.intercept,
    }))
    intensityUnit = ctParsed.data.intensityUnit
    isCtHu = true
  } else {
    const niftiParsed = NiftiVolumePayloadSchema.safeParse(revision.payload)
    if (niftiParsed.success) {
      regularGrid = niftiParsed.data.regularGrid
      computeAssetId = niftiParsed.data.computeAssetId
      rescaleSlope = niftiParsed.data.rescaleSlope
      rescaleIntercept = niftiParsed.data.rescaleIntercept
      intensityUnit = niftiParsed.data.intensityUnit ?? null
      isCtHu = intensityUnit === "HU"
    } else {
      const volParsed = VolumePayloadSchema.safeParse(revision.payload)
      if (!volParsed.success) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Volume ${ref.id}@${ref.revision} payload failed schema validation.`,
          { details: { artifactId: ref.id, revision: ref.revision } },
        )
      }
      regularGrid = volParsed.data.grid
      const dataBinding =
        revision.assetBindings.find((b) => b.role === "volume-data") ??
        revision.assetBindings[0]
      computeAssetId = dataBinding?.asset.assetId ?? revision.assets[0]?.assetId
      rescaleSlope = volParsed.data.rescaleSlope
      rescaleIntercept = volParsed.data.rescaleIntercept
      intensityUnit = volParsed.data.intensityUnit ?? null
      isCtHu = intensityUnit === "HU"
    }
  }

  if (!computeAssetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${ref.id}@${ref.revision} has no attached binary asset.`,
      { details: { artifactId: ref.id, revision: ref.revision, projectId } },
    )
  }

  const resolvedAsset = store.getAssetDiskPath(computeAssetId)
  if (!resolvedAsset || !existsSync(resolvedAsset.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${ref.id}@${ref.revision} binary asset "${computeAssetId}" is missing from immutable storage.`,
      {
        details: {
          artifactId: ref.id,
          revision: ref.revision,
          assetId: computeAssetId,
        },
      },
    )
  }

  return {
    kind: "volume",
    revision,
    regularGrid,
    computeAssetId,
    diskPath: resolvedAsset.diskPath,
    rescaleSlope,
    rescaleIntercept,
    sliceRescale,
    intensityUnit,
    isCtHu,
  }
}

function loadPinnedSpatialResource(
  store: WorkspaceStore,
  projectId: string,
  ref: ArtifactRef,
  operationLabel: string,
  options?: { readonly requireBinaryFiles?: boolean },
): LoadedSpatialResource {
  const rev = store.getRevision(ref)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Artifact revision ${ref.id}@${ref.revision} does not exist.`,
      { details: { artifactId: ref.id, revision: ref.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Artifact ${ref.id}@${ref.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: ref.id,
          revision: ref.revision,
        },
      },
    )
  }

  if (rev.kind === "volume") {
    if (options?.requireBinaryFiles === false) {
      // Metadata-only path for compareGrids / transformPoint frame lookup
      const ctParsed = CtVolumePayloadSchema.safeParse(rev.payload)
      const niftiParsed = !ctParsed.success
        ? NiftiVolumePayloadSchema.safeParse(rev.payload)
        : null
      const volParsed =
        !ctParsed.success && !niftiParsed?.success
          ? VolumePayloadSchema.safeParse(rev.payload)
          : null
      const regularGrid = ctParsed.success
        ? ctParsed.data.regularGrid
        : niftiParsed?.success
          ? niftiParsed.data.regularGrid
          : volParsed?.success
            ? volParsed.data.grid
            : null
      if (!regularGrid) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Volume ${ref.id}@${ref.revision} payload failed schema validation.`,
          { details: { artifactId: ref.id, revision: ref.revision } },
        )
      }
      const intensityUnit = ctParsed.success
        ? ctParsed.data.intensityUnit
        : niftiParsed?.success
          ? (niftiParsed.data.intensityUnit ?? null)
          : volParsed?.success
            ? (volParsed.data.intensityUnit ?? null)
            : null
      return {
        kind: "volume",
        revision: rev,
        regularGrid,
        computeAssetId: "",
        diskPath: "",
        ...(ctParsed.success
          ? {
              rescaleSlope: ctParsed.data.rescaleSlope,
              rescaleIntercept: ctParsed.data.rescaleIntercept,
              sliceRescale: ctParsed.data.sliceRescale.map((s) => ({
                zIndex: s.zIndex,
                slope: s.slope,
                intercept: s.intercept,
              })),
            }
          : niftiParsed?.success
            ? {
                rescaleSlope: niftiParsed.data.rescaleSlope,
                rescaleIntercept: niftiParsed.data.rescaleIntercept,
              }
            : volParsed?.success
              ? {
                  rescaleSlope: volParsed.data.rescaleSlope,
                  rescaleIntercept: volParsed.data.rescaleIntercept,
                }
              : {}),
        intensityUnit,
        isCtHu: ctParsed.success || intensityUnit === "HU",
      }
    }
    return loadPinnedVolumeResource(store, projectId, ref, rev)
  }

  if (rev.kind === "segmentation") {
    inspectRawSegmentationPayloadGuards(store, projectId, ref, operationLabel)
    const { revision, segPayload } = loadPinnedSegmentationForProject(
      store,
      projectId,
      ref,
    )
    return {
      kind: "segmentation",
      revision,
      regularGrid: segPayload.regularGrid,
      segPayload,
    }
  }

  throw new CoreStoreError(
    "INVALID_ARGUMENT",
    `Artifact ${ref.id}@${ref.revision} has kind "${rev.kind}"; ${operationLabel} requires a "volume" or "segmentation" artifact.`,
    {
      details: {
        artifactId: ref.id,
        revision: ref.revision,
        actualKind: rev.kind,
      },
    },
  )
}

function normZero(n: number): number {
  return Object.is(n, -0) ? 0 : n
}

function columnVec3(m: readonly number[], col: 0 | 1 | 2): Vec3 {
  return [m[col], m[4 + col], m[8 + col]]
}

function vec3Norm(v: Vec3): number {
  return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
}

function angleDegBetweenUnitVectors(u: Vec3, v: Vec3): number {
  const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
  const clamped = Math.max(-1, Math.min(1, dot))
  const deg = (Math.acos(clamped) * 180) / Math.PI
  return normZero(Number.isFinite(deg) ? deg : 0)
}

export function computeDetailedGridComparison(params: {
  readonly sourceGrid: RegularGrid
  readonly targetGrid: RegularGrid
  readonly toleranceMm: number
}): {
  readonly relation: "same-grid" | "same-frame-different-grid" | "different-frame"
  readonly sameFrameId: boolean
  readonly sameDicomFrameOfReferenceUID: boolean
  readonly sameDimensions: boolean
  readonly sameDtype: boolean
  readonly sameVoxelToWorld: boolean
  readonly maxMatrixEntryDelta: number
  readonly maxCornerDeltaMm: number
  readonly originDeltaMm: number
  readonly originDeltaXYZMm: Vec3
  readonly sourceSpacingMm: Vec3
  readonly targetSpacingMm: Vec3
  readonly spacingRatioXYZ: Vec3
  readonly orientationDeltaDeg: number
  readonly axisAngleDeltaDegXYZ: Vec3
  readonly requiresResample: boolean
  readonly requiresExplicitFrameTransform: boolean
  readonly differences: string[]
  readonly explanation: string
} {
  const src = validateRegularGrid(params.sourceGrid)
  const tgt = validateRegularGrid(params.targetGrid)
  const tol = params.toleranceMm

  const sameFrameId = src.spatial.frameId === tgt.spatial.frameId
  const srcUid = src.spatial.dicomFrameOfReferenceUID
  const tgtUid = tgt.spatial.dicomFrameOfReferenceUID
  const sameDicomUid =
    srcUid === undefined || tgtUid === undefined || srcUid === tgtUid
  const sameFrame = sameFrameId && sameDicomUid

  const sameDimensions =
    src.dimensionsXYZ[0] === tgt.dimensionsXYZ[0] &&
    src.dimensionsXYZ[1] === tgt.dimensionsXYZ[1] &&
    src.dimensionsXYZ[2] === tgt.dimensionsXYZ[2]
  const sameDtype = src.dtype === tgt.dtype

  const srcOrigin: Vec3 = [
    src.voxelToWorld[3],
    src.voxelToWorld[7],
    src.voxelToWorld[11],
  ]
  const tgtOrigin: Vec3 = [
    tgt.voxelToWorld[3],
    tgt.voxelToWorld[7],
    tgt.voxelToWorld[11],
  ]
  const originDeltaXYZMm: Vec3 = [
    normZero(tgtOrigin[0] - srcOrigin[0]),
    normZero(tgtOrigin[1] - srcOrigin[1]),
    normZero(tgtOrigin[2] - srcOrigin[2]),
  ]
  const originDeltaMm = normZero(euclideanDistance3D(srcOrigin, tgtOrigin))

  const srcCols: [Vec3, Vec3, Vec3] = [
    columnVec3(src.voxelToWorld, 0),
    columnVec3(src.voxelToWorld, 1),
    columnVec3(src.voxelToWorld, 2),
  ]
  const tgtCols: [Vec3, Vec3, Vec3] = [
    columnVec3(tgt.voxelToWorld, 0),
    columnVec3(tgt.voxelToWorld, 1),
    columnVec3(tgt.voxelToWorld, 2),
  ]
  const sourceSpacingMm: Vec3 = [
    normZero(vec3Norm(srcCols[0])),
    normZero(vec3Norm(srcCols[1])),
    normZero(vec3Norm(srcCols[2])),
  ]
  const targetSpacingMm: Vec3 = [
    normZero(vec3Norm(tgtCols[0])),
    normZero(vec3Norm(tgtCols[1])),
    normZero(vec3Norm(tgtCols[2])),
  ]
  const spacingRatioXYZ: Vec3 = [
    normZero(targetSpacingMm[0] / sourceSpacingMm[0]),
    normZero(targetSpacingMm[1] / sourceSpacingMm[1]),
    normZero(targetSpacingMm[2] / sourceSpacingMm[2]),
  ]

  const axisAngles: [number, number, number] = [0, 0, 0]
  for (let axis = 0; axis < 3; axis += 1) {
    const s = sourceSpacingMm[axis]
    const t = targetSpacingMm[axis]
    const u: Vec3 = [
      srcCols[axis][0] / s,
      srcCols[axis][1] / s,
      srcCols[axis][2] / s,
    ]
    const v: Vec3 = [
      tgtCols[axis][0] / t,
      tgtCols[axis][1] / t,
      tgtCols[axis][2] / t,
    ]
    axisAngles[axis] = angleDegBetweenUnitVectors(u, v)
  }
  const orientationDeltaDeg = normZero(Math.max(...axisAngles))

  let maxMatrixEntryDelta = 0
  for (let i = 0; i < 16; i += 1) {
    const d = Math.abs(src.voxelToWorld[i] - tgt.voxelToWorld[i])
    if (d > maxMatrixEntryDelta) {
      maxMatrixEntryDelta = d
    }
  }
  maxMatrixEntryDelta = normZero(maxMatrixEntryDelta)

  const cornerMaxX = Math.min(src.dimensionsXYZ[0], tgt.dimensionsXYZ[0]) - 1
  const cornerMaxY = Math.min(src.dimensionsXYZ[1], tgt.dimensionsXYZ[1]) - 1
  const cornerMaxZ = Math.min(src.dimensionsXYZ[2], tgt.dimensionsXYZ[2]) - 1
  let maxCornerDeltaMm = 0
  for (const cx of [0, cornerMaxX]) {
    for (const cy of [0, cornerMaxY]) {
      for (const cz of [0, cornerMaxZ]) {
        const ptA = applyAffine4x4(src.voxelToWorld, [cx, cy, cz])
        const ptB = applyAffine4x4(tgt.voxelToWorld, [cx, cy, cz])
        const dist = euclideanDistance3D(ptA, ptB)
        if (dist > maxCornerDeltaMm) {
          maxCornerDeltaMm = dist
        }
      }
    }
  }
  maxCornerDeltaMm = normZero(maxCornerDeltaMm)

  const sameVoxelToWorld = Math.max(maxMatrixEntryDelta, maxCornerDeltaMm) <= tol
  const requiresExplicitFrameTransform = !sameFrame
  const requiresResample = !sameFrame || !sameDimensions || !sameVoxelToWorld

  const differences: string[] = []
  if (!sameFrameId) {
    differences.push(
      `frameId differs (${src.spatial.frameId} vs ${tgt.spatial.frameId})`,
    )
  }
  if (!sameDicomUid) {
    differences.push("dicomFrameOfReferenceUID differs")
  }
  if (!sameDimensions) {
    differences.push(
      `dimensionsXYZ differs (${src.dimensionsXYZ.join("x")} vs ${tgt.dimensionsXYZ.join("x")})`,
    )
  }
  if (originDeltaMm > tol) {
    differences.push(
      `origin differs by ${originDeltaMm.toFixed(6)} mm (deltaXYZ=[${originDeltaXYZMm.map((v) => v.toFixed(4)).join(", ")}])`,
    )
  }
  if (
    Math.abs(spacingRatioXYZ[0] - 1) > 1e-6 ||
    Math.abs(spacingRatioXYZ[1] - 1) > 1e-6 ||
    Math.abs(spacingRatioXYZ[2] - 1) > 1e-6
  ) {
    differences.push(
      `spacing differs (source=[${sourceSpacingMm.map((v) => v.toFixed(4)).join(", ")}] mm vs target=[${targetSpacingMm.map((v) => v.toFixed(4)).join(", ")}] mm; ratio=[${spacingRatioXYZ.map((v) => v.toFixed(4)).join(", ")}])`,
    )
  }
  if (orientationDeltaDeg > 1e-4) {
    differences.push(
      `orientation differs by ${orientationDeltaDeg.toFixed(4)} deg`,
    )
  }
  if (!sameVoxelToWorld && differences.length === 0) {
    differences.push(
      `voxelToWorld differs (maxCornerDelta=${maxCornerDeltaMm.toExponential(3)} mm, maxMatrixEntryDelta=${maxMatrixEntryDelta.toExponential(3)} > tolerance ${tol} mm)`,
    )
  }
  if (!sameDtype) {
    differences.push(`dtype differs (${src.dtype} vs ${tgt.dtype}; grid geometry unaffected)`)
  }

  let relation: "same-grid" | "same-frame-different-grid" | "different-frame"
  let explanation: string
  if (!sameFrame) {
    relation = "different-frame"
    explanation = `Source and target reside in different spatial frames (${src.spatial.frameId} vs ${tgt.spatial.frameId}); an explicit cross-frame affine transform and spatial.resample are required before grid-level operations.`
  } else if (!requiresResample) {
    relation = "same-grid"
    explanation = `Source and target share spatial frame "${src.spatial.frameId}" and matching regular grid (${src.dimensionsXYZ.join("x")}, maxCornerDelta=${maxCornerDeltaMm.toExponential(3)} mm <= ${tol} mm); no resampling required.`
  } else {
    relation = "same-frame-different-grid"
    explanation = `Source and target share spatial frame "${src.spatial.frameId}" but differ in sampling grid (${sameDimensions ? "same dimensions" : "different dimensions"}, originDelta=${originDeltaMm.toFixed(4)} mm, maxCornerDelta=${maxCornerDeltaMm.toFixed(4)} mm, orientationDelta=${orientationDeltaDeg.toFixed(4)} deg); explicit spatial.resample onto the target grid is required.`
  }

  return {
    relation,
    sameFrameId,
    sameDicomFrameOfReferenceUID: sameDicomUid,
    sameDimensions,
    sameDtype,
    sameVoxelToWorld,
    maxMatrixEntryDelta,
    maxCornerDeltaMm,
    originDeltaMm,
    originDeltaXYZMm,
    sourceSpacingMm,
    targetSpacingMm,
    spacingRatioXYZ,
    orientationDeltaDeg,
    axisAngleDeltaDegXYZ: axisAngles,
    requiresResample,
    requiresExplicitFrameTransform,
    differences,
    explanation,
  }
}

interface ResolvedResamplePlan {
  readonly sourceResource: LoadedSpatialResource
  readonly targetGrid: RegularGrid
  readonly targetGridArtifactRef: ArtifactRef | null
  readonly targetVolumeRefForSeg: ArtifactRef | null
  readonly registrationRef: ArtifactRef | null
  readonly resolvedTransform?: SpatialExplicitTransformSpec
  readonly interpolation: ResampleInterpolation
  readonly outsideValue: number
  readonly toleranceMm: number
}

function loadAndResolveRegistrationTransform(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly registrationRef: ArtifactRef
  readonly sourceFrameId: string
  readonly targetFrameId: string
  readonly sourceArtifact?: ArtifactRef | null
  readonly targetArtifact?: ArtifactRef | null
}): {
  readonly sourceToTargetMatrix: number[]
  readonly targetToSourceMatrix: number[]
  readonly stepName: string
} {
  const {
    store,
    projectId,
    registrationRef,
    sourceFrameId,
    targetFrameId,
    sourceArtifact,
    targetArtifact,
  } = params
  const rev = store.getRevision(registrationRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Registration revision ${registrationRef.id}@${registrationRef.revision} does not exist.`,
      { details: { artifactId: registrationRef.id, revision: registrationRef.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Registration ${registrationRef.id}@${registrationRef.revision} does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: registrationRef.id, revision: registrationRef.revision } },
    )
  }
  if (rev.kind !== "registration") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${registrationRef.id}@${registrationRef.revision} has kind "${rev.kind}", expected "registration".`,
      {
        details: {
          artifactId: registrationRef.id,
          revision: registrationRef.revision,
          actualKind: rev.kind,
        },
      },
    )
  }

  const parsed = RegistrationPayloadSchema.safeParse(rev.payload)
  if (!parsed.success) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Registration ${registrationRef.id}@${registrationRef.revision} payload failed schema validation.`,
      { details: { artifactId: registrationRef.id, revision: registrationRef.revision } },
    )
  }
  const reg = parsed.data
  const stepName = `registration:${registrationRef.id}@${registrationRef.revision}`

  const matchesMovingToFixed =
    sourceFrameId === reg.movingFrameId && targetFrameId === reg.fixedFrameId
  const matchesFixedToMoving =
    sourceFrameId === reg.fixedFrameId && targetFrameId === reg.movingFrameId

  if (!matchesMovingToFixed && !matchesFixedToMoving) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Registration ${registrationRef.id}@${registrationRef.revision} maps between frames "${reg.movingFrameId}" and "${reg.fixedFrameId}", which does not match source="${sourceFrameId}" -> target="${targetFrameId}".`,
      {
        details: {
          reason: "REGISTRATION_FRAME_MISMATCH",
          registration: registrationRef,
          registrationMovingFrameId: reg.movingFrameId,
          registrationFixedFrameId: reg.fixedFrameId,
          sourceFrameId,
          targetFrameId,
        },
      },
    )
  }

  // If both moving and fixed share a frameId, disambiguate direction via source/target artifact IDs when available.
  let useFixedToMoving = false
  if (matchesMovingToFixed && matchesFixedToMoving) {
    if (
      sourceArtifact?.id === reg.fixedVolumeRef.id &&
      targetArtifact?.id === reg.movingVolumeRef.id
    ) {
      useFixedToMoving = true
    } else if (
      sourceArtifact?.id === reg.fixedVolumeRef.id &&
      targetArtifact?.id !== reg.fixedVolumeRef.id
    ) {
      useFixedToMoving = true
    }
  } else if (matchesFixedToMoving) {
    useFixedToMoving = true
  }

  return useFixedToMoving
    ? {
        sourceToTargetMatrix: [...reg.fixedToMovingLPS],
        targetToSourceMatrix: [...reg.movingToFixedLPS],
        stepName,
      }
    : {
        sourceToTargetMatrix: [...reg.movingToFixedLPS],
        targetToSourceMatrix: [...reg.fixedToMovingLPS],
        stepName,
      }
}

function resolveAndValidateResamplePlan(
  store: WorkspaceStore,
  projectId: string,
  input: SpatialResampleInput,
  options?: { readonly requireBinaryFiles?: boolean },
): ResolvedResamplePlan {
  const sourceResource = loadPinnedSpatialResource(
    store,
    projectId,
    input.source,
    "spatial.resample",
    { requireBinaryFiles: options?.requireBinaryFiles },
  )

  let rawTargetGrid: RegularGrid
  let targetGridArtifactRef: ArtifactRef | null = null
  let targetVolumeRefForSeg: ArtifactRef | null = null

  if (input.targetGridArtifact) {
    const targetRes = loadPinnedSpatialResource(
      store,
      projectId,
      input.targetGridArtifact,
      "spatial.resample",
      { requireBinaryFiles: false },
    )
    rawTargetGrid = targetRes.regularGrid
    targetGridArtifactRef = input.targetGridArtifact
    if (targetRes.kind === "volume") {
      targetVolumeRefForSeg = input.targetGridArtifact
    }
  } else if (input.targetGrid) {
    rawTargetGrid = validateRegularGrid(input.targetGrid)
  } else {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      'Specify exactly one of "targetGrid" or "targetGridArtifact".',
    )
  }

  // Check cross-frame transform requirement BEFORE enqueue (supporting pinned registration@rev)!
  const srcFrame = sourceResource.regularGrid.spatial.frameId
  const tgtFrame = rawTargetGrid.spatial.frameId
  const srcUid = sourceResource.regularGrid.spatial.dicomFrameOfReferenceUID
  const tgtUid = rawTargetGrid.spatial.dicomFrameOfReferenceUID
  const sameUid =
    srcUid === undefined || tgtUid === undefined || srcUid === tgtUid
  const sameFrame = srcFrame === tgtFrame && sameUid

  let resolvedTransform: SpatialExplicitTransformSpec | undefined = input.transform
  let registrationRef: ArtifactRef | null = null
  if (input.registration) {
    const resolvedReg = loadAndResolveRegistrationTransform({
      store,
      projectId,
      registrationRef: input.registration,
      sourceFrameId: srcFrame,
      targetFrameId: tgtFrame,
      sourceArtifact: input.source,
      targetArtifact: targetGridArtifactRef,
    })
    registrationRef = input.registration
    resolvedTransform = {
      direction: "source-to-target",
      transforms: [
        {
          kind: "affine4x4",
          matrix: resolvedReg.sourceToTargetMatrix,
          name: resolvedReg.stepName,
          orderIndex: 0,
        },
      ],
    }
  }

  const transformCount = resolvedTransform?.transforms?.length ?? 0

  if (!sameFrame && transformCount === 0) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Missing explicit cross-frame transform between source frame "${srcFrame}" and target frame "${tgtFrame}".`,
      {
        details: {
          reason: "MISSING_CROSS_FRAME_TRANSFORM",
          sourceFrameId: srcFrame,
          targetFrameId: tgtFrame,
        },
        suggestions: [
          'Provide a pinned "registration" artifact or an explicit "transform" with declared "direction" ("source-to-target" or "target-to-source") and ordered invertible affine4x4 matrices.',
        ],
      },
    )
  }

  // Resolve and validate interpolation, outsideValue & targetGrid dtype per source kind
  let interpolation: ResampleInterpolation
  let outsideValue: number
  let targetGrid: RegularGrid
  if (sourceResource.kind === "segmentation") {
    interpolation = input.interpolation ?? "nearest"
    if (interpolation !== "nearest") {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Binary segmentation resampling requires label-preserving interpolation="nearest" (received "${interpolation}").`,
        {
          details: {
            reason: "NON_LABEL_PRESERVING_INTERPOLATION_FOR_MASK",
            interpolation,
          },
          suggestions: [
            'Set interpolation="nearest" for binary segmentation resampling to preserve strict {0, 1} label semantics.',
          ],
        },
      )
    }
    outsideValue = input.outsideValue ?? 0
    if (outsideValue !== 0) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Binary segmentation resampling requires outsideValue=0 (received ${outsideValue}).`,
        {
          details: {
            reason: "NON_ZERO_OUTSIDE_VALUE_FOR_BINARY_MASK",
            outsideValue,
          },
          suggestions: ["Set outsideValue=0 when resampling binary masks."],
        },
      )
    }
    targetGrid = { ...rawTargetGrid, dtype: "uint8" }
  } else {
    interpolation = input.interpolation ?? "linear"
    outsideValue =
      input.outsideValue ??
      (sourceResource.isCtHu ? DEFAULT_CT_OUTSIDE_VALUE_HU : 0)

    let resolvedDtype: VoxelDtype
    if (input.outputDtype !== undefined) {
      resolvedDtype = input.outputDtype
    } else {
      const srcDtype = sourceResource.regularGrid.dtype
      const calibrated = isVolumeIntensityCalibrated(sourceResource)
      const srcBounds = INTEGER_DTYPE_BOUNDS[srcDtype]
      const outsideIncompatibleWithSrcDtype =
        srcBounds !== undefined &&
        (!Number.isInteger(outsideValue) ||
          outsideValue < srcBounds[0] ||
          outsideValue > srcBounds[1])
      resolvedDtype =
        calibrated || srcDtype === "float32" || outsideIncompatibleWithSrcDtype
          ? "float32"
          : srcDtype
    }

    const tgtBounds = INTEGER_DTYPE_BOUNDS[resolvedDtype]
    if (
      tgtBounds !== undefined &&
      (outsideValue < tgtBounds[0] || outsideValue > tgtBounds[1])
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `outsideValue (${outsideValue}) falls outside the representable range [${tgtBounds[0]}, ${tgtBounds[1]}] of integer dtype "${resolvedDtype}".`,
        {
          details: {
            reason: "OUTSIDE_VALUE_OUT_OF_DTYPE_RANGE",
            dtype: resolvedDtype,
            outsideValue,
            minAllowed: tgtBounds[0],
            maxAllowed: tgtBounds[1],
          },
          suggestions: [
            'Use outputDtype="float32" (or omit outputDtype) or choose an outsideValue inside the target integer dtype range.',
          ],
        },
      )
    }

    targetGrid = { ...rawTargetGrid, dtype: resolvedDtype }
  }

  return {
    sourceResource,
    targetGrid,
    targetGridArtifactRef,
    targetVolumeRefForSeg,
    registrationRef,
    resolvedTransform,
    interpolation,
    outsideValue,
    toleranceMm: input.toleranceMm,
  }
}

export function registerBuiltinTransformOperations(
  registry: OperationRegistry,
  options?: TransformOperationsOptions,
): OperationRegistry {
  // 1. spatial.compareGrids (sync read)
  registry.register<SpatialCompareGridsInput, SpatialCompareGridsOutput>({
    id: "spatial.compareGrids",
    version: "1.0.0",
    description:
      "Inspects two pinned resources' (volume@rev or segmentation@rev) spatial reference frames and regular sampling grids, returning explainable physical geometry diffs and whether resampling or an explicit cross-frame transform is required.",
    inputSchema: SpatialCompareGridsInputSchema,
    outputSchema: SpatialCompareGridsOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ workspaceId, projectId, rawInput, resolveStore }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as { source?: unknown; target?: unknown }
      assertRawArtifactRefOwnedByProject(store, projectId, body.source, "Source artifact")
      assertRawArtifactRefOwnedByProject(store, projectId, body.target, "Target artifact")
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "spatial.compareGrids" requires a projectId.',
        )
      }
      const projectId = ctx.projectId
      const srcRes = loadPinnedSpatialResource(
        ctx.store,
        projectId,
        input.source,
        "spatial.compareGrids",
        { requireBinaryFiles: false },
      )
      const tgtRes = loadPinnedSpatialResource(
        ctx.store,
        projectId,
        input.target,
        "spatial.compareGrids",
        { requireBinaryFiles: false },
      )

      const cmp = computeDetailedGridComparison({
        sourceGrid: srcRes.regularGrid,
        targetGrid: tgtRes.regularGrid,
        toleranceMm: input.toleranceMm,
      })

      return SpatialCompareGridsOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        algorithmId: SPATIAL_COMPARE_GRIDS_ALGORITHM_ID,
        algorithmVersion: SPATIAL_COMPARE_GRIDS_ALGORITHM_VERSION,
        source: input.source,
        sourceKind: srcRes.kind,
        target: input.target,
        targetKind: tgtRes.kind,
        sourceGrid: srcRes.regularGrid,
        targetGrid: tgtRes.regularGrid,
        toleranceMm: input.toleranceMm,
        ...cmp,
      })
    },
  })

  // 2. spatial.transformPoint (sync read, interactive worker pool)
  registry.register<SpatialTransformPointInput, SpatialTransformPointOutput>({
    id: "spatial.transformPoint",
    version: "1.0.0",
    description:
      "Explicitly transforms 3D physical LPS millimeter points across spatial frames using an ordered invertible affine transform chain with declared direction ('source-to-target' | 'target-to-source') and inverse round-trip verification; rejects missing cross-frame transform evidence with SPATIAL_MISMATCH.",
    inputSchema: SpatialTransformPointInputSchema,
    outputSchema: SpatialTransformPointOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ workspaceId, projectId, rawInput, resolveStore }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        sourceArtifact?: unknown
        targetArtifact?: unknown
        registration?: unknown
      }
      assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.sourceArtifact,
        "Source artifact",
      )
      assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.targetArtifact,
        "Target artifact",
      )
      assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.registration,
        "Registration artifact",
      )
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "spatial.transformPoint" requires a projectId.',
        )
      }
      const projectId = ctx.projectId

      let resolvedSourceFrameId = input.sourceFrameId
      if (input.sourceArtifact) {
        const srcRes = loadPinnedSpatialResource(
          ctx.store,
          projectId,
          input.sourceArtifact,
          "spatial.transformPoint",
          { requireBinaryFiles: false },
        )
        const artFrameId = srcRes.regularGrid.spatial.frameId
        if (resolvedSourceFrameId && resolvedSourceFrameId !== artFrameId) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Declared sourceFrameId "${resolvedSourceFrameId}" does not match sourceArtifact ${input.sourceArtifact.id}@${input.sourceArtifact.revision} frameId "${artFrameId}".`,
            {
              details: {
                reason: "FRAME_ID_CONFLICT",
                declaredFrameId: resolvedSourceFrameId,
                artifactFrameId: artFrameId,
              },
            },
          )
        }
        resolvedSourceFrameId = artFrameId
      }

      let resolvedTargetFrameId = input.targetFrameId
      if (input.targetArtifact) {
        const tgtRes = loadPinnedSpatialResource(
          ctx.store,
          projectId,
          input.targetArtifact,
          "spatial.transformPoint",
          { requireBinaryFiles: false },
        )
        const artFrameId = tgtRes.regularGrid.spatial.frameId
        if (resolvedTargetFrameId && resolvedTargetFrameId !== artFrameId) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Declared targetFrameId "${resolvedTargetFrameId}" does not match targetArtifact ${input.targetArtifact.id}@${input.targetArtifact.revision} frameId "${artFrameId}".`,
            {
              details: {
                reason: "FRAME_ID_CONFLICT",
                declaredFrameId: resolvedTargetFrameId,
                artifactFrameId: artFrameId,
              },
            },
          )
        }
        resolvedTargetFrameId = artFrameId
      }

      if (!resolvedSourceFrameId || !resolvedTargetFrameId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Both source and target spatial frame IDs must be provided directly or via pinned artifacts.",
        )
      }

      let resolvedTransforms: SpatialAffineTransformStep[] = [...input.transforms]
      if (input.registration) {
        const resolvedReg = loadAndResolveRegistrationTransform({
          store: ctx.store,
          projectId,
          registrationRef: input.registration,
          sourceFrameId: resolvedSourceFrameId,
          targetFrameId: resolvedTargetFrameId,
          sourceArtifact: input.sourceArtifact ?? null,
          targetArtifact: input.targetArtifact ?? null,
        })
        resolvedTransforms = [
          {
            kind: "affine4x4",
            matrix:
              input.direction === "target-to-source"
                ? resolvedReg.targetToSourceMatrix
                : resolvedReg.sourceToTargetMatrix,
            name: resolvedReg.stepName,
            orderIndex: 0,
          },
        ]
      }

      if (
        resolvedSourceFrameId !== resolvedTargetFrameId &&
        resolvedTransforms.length === 0
      ) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          `Missing explicit cross-frame transform between source frame "${resolvedSourceFrameId}" and target frame "${resolvedTargetFrameId}".`,
          {
            details: {
              reason: "MISSING_CROSS_FRAME_TRANSFORM",
              sourceFrameId: resolvedSourceFrameId,
              targetFrameId: resolvedTargetFrameId,
            },
            suggestions: [
              "Provide a pinned registration artifact or one or more explicit invertible affine4x4 transforms with declared direction.",
            ],
          },
        )
      }

      if (!options?.spatialTransformWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker transform adapter is not configured for spatial.transformPoint.",
          { retryable: true },
        )
      }

      const workerResult =
        await options.spatialTransformWorkerAdapter.executeSpatialTransformPoint(
          {
            schemaVersion: SCHEMA_VERSION,
            points: input.points,
            sourceFrameId: resolvedSourceFrameId,
            targetFrameId: resolvedTargetFrameId,
            unit: input.unit,
            coordinateSystem: input.coordinateSystem,
            direction: input.direction,
            transforms: resolvedTransforms,
            verifyInverse: input.verifyInverse,
            inverseToleranceMm: input.inverseToleranceMm,
          },
          { signal: ctx.signal },
        )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const r = workerResult.result
      return SpatialTransformPointOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        algorithmId: r.algorithmId,
        algorithmVersion: r.algorithmVersion,
        sourceFrameId: r.sourceFrameId,
        targetFrameId: r.targetFrameId,
        inputFrameId: r.inputFrameId,
        outputFrameId: r.outputFrameId,
        sourceArtifact: input.sourceArtifact ?? null,
        targetArtifact: input.targetArtifact ?? null,
        registration: input.registration ?? null,
        unit: r.unit,
        coordinateSystem: r.coordinateSystem,
        direction: r.direction,
        transformCount: r.transformCount,
        appliedTransforms: r.appliedTransforms,
        compositeMatrix: r.compositeMatrix,
        inverseMatrix: r.inverseMatrix,
        sourceToTargetMatrix: r.sourceToTargetMatrix,
        targetToSourceMatrix: r.targetToSourceMatrix,
        compositeDeterminant3x3: r.compositeDeterminant3x3,
        verifyInverse: r.verifyInverse,
        inverseToleranceMm: r.inverseToleranceMm,
        maxInverseErrorMm: r.maxInverseErrorMm,
        inverseVerified: r.inverseVerified,
        points: r.points,
        transformedPoints: r.transformedPoints,
      })
    },
  })

  // 3. spatial.resample (async job, effect: derive, background worker pool)
  registry.register<SpatialResampleInput, SpatialResampleOutput>({
    id: "spatial.resample",
    version: "1.0.0",
    description:
      "Asynchronously resamples a pinned volume@rev (linear/bspline/nearest with declared outside padding) or pinned BINARY segmentation@rev (strictly label-preserving nearest per object, preserving overlaps and full label set) onto an explicit target grid via SimpleITK, publishing a NEW immutable revision while keeping the source revision untouched.",
    inputSchema: SpatialResampleInputSchema,
    outputSchema: SpatialResampleOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.outputArtifactId,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      // D03 Step 1: enforce cross-project ownership AND principal.allowedSegments narrowing BEFORE idempotency replay or conflict!
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        source?: unknown
        targetGridArtifact?: unknown
        registration?: unknown
        outputArtifactId?: unknown
      }
      assertRawArtifactRefOwnedByProject(store, projectId, body.source, "Source artifact")
      assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.targetGridArtifact,
        "Target grid artifact",
      )
      assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.registration,
        "Registration artifact",
      )
      if (
        typeof body.outputArtifactId === "string" &&
        body.outputArtifactId.trim().length > 0
      ) {
        assertRawArtifactRefOwnedByProject(
          store,
          projectId,
          { id: body.outputArtifactId.trim() },
          "Output artifact",
        )
      }

      // Enforce principal.allowedSegments narrowing when resampling a segmentation
      const principalAllowedSegments = (
        principal as { allowedSegments?: unknown }
      ).allowedSegments
      if (
        Array.isArray(principalAllowedSegments) &&
        body.source !== null &&
        typeof body.source === "object"
      ) {
        const srcObj = body.source as { id?: unknown; revision?: unknown }
        if (
          typeof srcObj.id === "string" &&
          srcObj.id.trim().length > 0 &&
          typeof srcObj.revision === "number" &&
          Number.isInteger(srcObj.revision) &&
          srcObj.revision >= 1
        ) {
          const rev = store.getRevision({
            id: srcObj.id.trim(),
            revision: srcObj.revision,
          })
          if (rev && rev.projectId === projectId && rev.kind === "segmentation") {
            const allowedSet = new Set(
              principalAllowedSegments.filter(
                (s): s is string => typeof s === "string" && s.trim().length > 0,
              ),
            )
            const rawPayload = rev.payload as { segments?: unknown }
            const rawSegs = Array.isArray(rawPayload?.segments)
              ? rawPayload.segments
              : []
            if (allowedSet.size === 0) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Principal "${principal.actorId}" is not authorized to resample any segments in segmentation ${rev.id}@${rev.revision}.`,
                {
                  details: {
                    reason: "SEGMENT_NOT_AUTHORIZED",
                    artifactId: rev.id,
                    revision: rev.revision,
                  },
                },
              )
            }
            for (const seg of rawSegs) {
              const segId =
                seg !== null &&
                typeof seg === "object" &&
                typeof (seg as { segmentId?: unknown }).segmentId === "string"
                  ? (seg as { segmentId: string }).segmentId
                  : null
              if (segId && !allowedSet.has(segId)) {
                throw new CoreStoreError(
                  "PERMISSION_DENIED",
                  `Principal "${principal.actorId}" is not authorized to resample segment "${segId}" in segmentation ${rev.id}@${rev.revision}.`,
                  {
                    details: {
                      reason: "SEGMENT_NOT_AUTHORIZED",
                      artifactId: rev.id,
                      revision: rev.revision,
                      segmentId: segId,
                    },
                  },
                )
              }
            }
          }
        }
      }
    },
    validateBeforeEnqueue: (input, ctx) => {
      resolveAndValidateResamplePlan(ctx.store, ctx.projectId, input, {
        requireBinaryFiles: false,
      })
    },
    async execute(input, ctx) {
      if (!options?.spatialTransformWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker transform adapter is not configured for spatial.resample.",
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job staging directory or projectId for spatial.resample.",
        )
      }

      const projectId = ctx.projectId
      const plan = resolveAndValidateResamplePlan(ctx.store, projectId, input, {
        requireBinaryFiles: true,
      })

      // Pre-allocation resource budget check
      const resolvedBudget = resolveCoreResourceBudget(options.resourceBudget)
      const srcDims = plan.sourceResource.regularGrid.dimensionsXYZ
      const tgtDims = plan.targetGrid.dimensionsXYZ
      const srcVoxels = srcDims[0] * srcDims[1] * srcDims[2]
      const tgtVoxels = tgtDims[0] * tgtDims[1] * tgtDims[2]
      const estimatedBytes =
        plan.sourceResource.kind === "volume"
          ? srcVoxels * 4 + tgtVoxels * (4 + DTYPE_BYTE_SIZES[plan.targetGrid.dtype])
          : tgtVoxels * 2 + 65_536

      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget: resolvedBudget,
        contextLabel: `spatial.resample (${plan.sourceResource.kind} ${tgtDims.join("x")})`,
        details: {
          sourceKind: plan.sourceResource.kind,
          targetDimensionsXYZ: tgtDims,
        },
        suggestions: [
          "Resample onto a coarser target grid or smaller ROI.",
          "Increase worker memory budget (maxWorkerBytes) if workstation RAM permits.",
        ],
      })

      const pinnedAssetIds: string[] = []
      let volumeSpec: WorkerSpatialResampleVolumeSpec | undefined
      let segInputs: WorkerSpatialResampleSegmentInput[] | undefined

      if (plan.sourceResource.kind === "volume") {
        pinnedAssetIds.push(plan.sourceResource.computeAssetId)
        volumeSpec = {
          volumeBinaryPath: plan.sourceResource.diskPath,
          regularGrid: plan.sourceResource.regularGrid,
          ...(plan.sourceResource.rescaleSlope !== undefined
            ? { rescaleSlope: plan.sourceResource.rescaleSlope }
            : {}),
          ...(plan.sourceResource.rescaleIntercept !== undefined
            ? { rescaleIntercept: plan.sourceResource.rescaleIntercept }
            : {}),
          ...(plan.sourceResource.sliceRescale !== undefined
            ? { sliceRescale: plan.sourceResource.sliceRescale }
            : {}),
          intensityUnit: plan.sourceResource.intensityUnit,
        }
      } else {
        const sortedSegs = [...plan.sourceResource.segPayload.segments].sort(
          (a, b) => a.segmentNumber - b.segmentNumber,
        )
        segInputs = sortedSegs.map((seg) => {
          let checkpointPayloadPath: string | null = null
          if (!seg.checkpointIndex.empty) {
            const ckptAsset =
              seg.checkpointAsset ??
              (seg.checkpointAssetId
                ? ctx.store.getAssetMetadata(seg.checkpointAssetId)
                : null)
            if (!ckptAsset) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Non-empty segment "${seg.segmentId}" in ${input.source.id}@${input.source.revision} is missing its checkpoint asset.`,
              )
            }
            const diskPath = assetDiskPath(ctx.store.paths.rootDir, ckptAsset.sha256)
            if (!existsSync(diskPath)) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Checkpoint asset "${ckptAsset.assetId}" for segment "${seg.segmentId}" is missing from immutable storage.`,
              )
            }
            checkpointPayloadPath = diskPath
            pinnedAssetIds.push(ckptAsset.assetId)
          }

          return {
            segmentId: seg.segmentId,
            segmentNumber: seg.segmentNumber,
            label: seg.label,
            ...(seg.description !== undefined ? { description: seg.description } : {}),
            ...(seg.algorithmType !== undefined
              ? { algorithmType: seg.algorithmType }
              : {}),
            ...(seg.algorithmName !== undefined
              ? { algorithmName: seg.algorithmName }
              : {}),
            ...(seg.segmentedPropertyCategory !== undefined
              ? { segmentedPropertyCategory: seg.segmentedPropertyCategory }
              : {}),
            ...(seg.segmentedPropertyType !== undefined
              ? { segmentedPropertyType: seg.segmentedPropertyType }
              : {}),
            checkpointAssetId: seg.checkpointAssetId,
            checkpointPayloadPath,
            checkpointManifest: seg.checkpointIndex,
            sourceLogicalMaskSha256: seg.logicalMaskSha256,
          }
        })
      }

      if (ctx.jobId && pinnedAssetIds.length > 0) {
        ctx.store.pinJobAssets(ctx.jobId, pinnedAssetIds)
      }

      const workerRes =
        await options.spatialTransformWorkerAdapter.executeSpatialResample(
          {
            schemaVersion: SCHEMA_VERSION,
            sourceKind: plan.sourceResource.kind,
            sourceGrid: plan.sourceResource.regularGrid,
            targetGrid: plan.targetGrid,
            ...(plan.resolvedTransform ? { transform: plan.resolvedTransform } : {}),
            interpolation: plan.interpolation,
            outsideValue: plan.outsideValue,
            toleranceMm: plan.toleranceMm,
            ...(volumeSpec ? { volume: volumeSpec } : {}),
            ...(segInputs ? { segments: segInputs } : {}),
            outputDir: ctx.stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: ctx.stagingDir,
            limits: {
              maxMemoryBytes: resolvedBudget.maxWorkerBytes,
              reservedInteractiveBytes: resolvedBudget.reservedInteractiveBytes,
            },
          },
          {
            signal: ctx.signal,
            onProgress: (msg) => {
              ctx.reportProgress({
                percent: msg.progress,
                phase: msg.phase,
                ...(msg.message ? { message: msg.message } : {}),
              })
            },
          },
        )

      if (!workerRes.ok) {
        throw new CoreStoreError(
          workerRes.error.code,
          workerRes.error.message,
          {
            retryable: workerRes.error.retryable,
            details: workerRes.error.details,
            suggestions: workerRes.error.suggestions,
          },
        )
      }

      const computed = workerRes.result
      const externalSources: ArtifactRef[] = [input.source]
      if (
        plan.targetGridArtifactRef &&
        (plan.targetGridArtifactRef.id !== input.source.id ||
          plan.targetGridArtifactRef.revision !== input.source.revision)
      ) {
        externalSources.push(plan.targetGridArtifactRef)
      }
      if (
        plan.registrationRef &&
        !externalSources.some(
          (s) =>
            s.id === plan.registrationRef!.id &&
            s.revision === plan.registrationRef!.revision,
        )
      ) {
        externalSources.push(plan.registrationRef)
      }

      const sourceKind: SpatialResourceKind = plan.sourceResource.kind
      const resampleMetadata = {
        source: input.source,
        sourceKind,
        targetGridArtifact: plan.targetGridArtifactRef,
        ...(plan.registrationRef ? { registration: plan.registrationRef } : {}),
        algorithmId: computed.algorithmId,
        algorithmVersion: computed.algorithmVersion,
        simpleItkVersion: computed.simpleItkVersion,
        interpolation: computed.interpolation,
        outsideValue: computed.outsideValue,
        toleranceMm: computed.toleranceMm,
        transform: computed.transform,
        computedAt: computed.computedAt,
      }

      // --- Publish Volume Resample Result ---
      if (sourceKind === "volume") {
        if (
          !computed.stagedVolumeFileName ||
          !computed.stagedVolumeSha256 ||
          !computed.stagedVolumeByteLength ||
          !computed.arrayDescriptor ||
          !computed.valueRange ||
          computed.outsideVoxelCount === undefined
        ) {
          throw new CoreStoreError(
            "WORKER_FAILED",
            "Worker volume resample result is missing required staged volume fields.",
          )
        }

        const stagedFileName = computed.stagedVolumeFileName
        const stagedSha256 = computed.stagedVolumeSha256
        const stagedByteLength = computed.stagedVolumeByteLength
        const arrayDescriptor = computed.arrayDescriptor
        const valueRange = computed.valueRange
        const outsideVoxelCount = computed.outsideVoxelCount
        const intensityUnit = computed.intensityUnit ?? null

        const displayName =
          input.name?.trim() ||
          `Resampled Volume (${input.source.id}@${input.source.revision})`

        return {
          kind: "staged-artifacts",
          files: [
            {
              key: "volume-data",
              sourcePath: resolve(ctx.stagingDir, stagedFileName),
              expectedSha256: stagedSha256,
              expectedByteLength: stagedByteLength,
              mediaType: "application/octet-stream",
              role: "volume-data",
              moveSource: true,
            },
          ],
          primaryArtifactKey: "resampled",
          expectedRevisionArtifactKey: "resampled",
          faults: options.getFaultHooks?.(),
          artifacts: [
            {
              key: "resampled",
              artifactId: input.outputArtifactId,
              kind: "volume",
              name: displayName,
              spatial: computed.targetGrid.spatial,
              externalSources,
              assetKeys: ["volume-data"],
              buildPayload: ({ assetsByKey }) =>
                VolumePayloadSchema.parse({
                  schemaVersion: SCHEMA_VERSION,
                  kind: "volume",
                  grid: computed.targetGrid,
                  regularGrid: computed.targetGrid,
                  arrayDescriptor,
                  computeAssetId: assetsByKey["volume-data"].assetId,
                  rescaleSlope: 1,
                  rescaleIntercept: 0,
                  ...(intensityUnit ? { intensityUnit } : {}),
                  metadata: {
                    resampledFrom: input.source,
                    resample: resampleMetadata,
                    valueRange,
                    outsideVoxelCount,
                  },
                }),
            },
          ],
          buildOutput: ({ refsByKey, revisionsByKey, assetsByKey }) =>
            SpatialResampleOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              source: input.source,
              sourceKind: "volume",
              targetGridArtifact: plan.targetGridArtifactRef,
              registration: plan.registrationRef,
              output: refsByKey.resampled,
              outputKind: "volume",
              algorithmId: computed.algorithmId,
              algorithmVersion: computed.algorithmVersion,
              simpleItkVersion: computed.simpleItkVersion,
              interpolation: computed.interpolation,
              outsideValue: computed.outsideValue,
              toleranceMm: computed.toleranceMm,
              sourceGrid: computed.sourceGrid,
              targetGrid: computed.targetGrid,
              transform: computed.transform,
              sourceContentSha256: plan.sourceResource.revision.contentSha256,
              outputContentSha256: revisionsByKey.resampled.contentSha256,
              volumeSummary: {
                computeAsset: assetsByKey["volume-data"],
                arrayDescriptor,
                binarySha256: stagedSha256,
                intensityUnit,
                valueRange,
                outsideVoxelCount,
              },
              computedAt: computed.computedAt,
            }),
        }
      }

      // --- Publish Binary Segmentation Resample Result ---
      if (
        !computed.segments ||
        computed.segments.length === 0 ||
        !computed.overlapSummary ||
        !computed.contentDigestSha256 ||
        !computed.segmentationLogicalDigestSha256
      ) {
        throw new CoreStoreError(
          "WORKER_FAILED",
          "Worker segmentation resample result is missing required segment checkpoints or digests.",
        )
      }

      const segSource = plan.sourceResource as LoadedSegmentationResource
      const stagedFiles: StagedCasFileInput[] = []
      const assetKeys: string[] = []
      const segFileKeyBySegmentId = new Map<string, string>()

      for (const segOut of computed.segments) {
        if (
          segOut.stagedCheckpointFileName &&
          segOut.checkpointFileSha256 &&
          segOut.checkpointFileByteLength > 0
        ) {
          const key = `ckpt-${segOut.segmentNumber}-${segOut.segmentId}`
          stagedFiles.push({
            key,
            sourcePath: resolve(ctx.stagingDir, segOut.stagedCheckpointFileName),
            expectedSha256: segOut.checkpointFileSha256,
            expectedByteLength: segOut.checkpointFileByteLength,
            mediaType: "application/vnd.medical-spatial.mask-checkpoint+zstd",
            role: "mask-checkpoint",
            moveSource: true,
          })
          assetKeys.push(key)
          segFileKeyBySegmentId.set(segOut.segmentId, key)
        }
      }

      const buildSegmentRecords = (
        assetsByKey: Readonly<Record<string, AssetRef>>,
      ): SegmentationSegmentRecord[] =>
        computed.segments!.map((segOut) => {
          const fileKey = segFileKeyBySegmentId.get(segOut.segmentId)
          const ckptAsset = fileKey ? (assetsByKey[fileKey] ?? null) : null
          return {
            segmentId: segOut.segmentId,
            segmentNumber: segOut.segmentNumber,
            label: segOut.label,
            ...(segOut.description !== undefined
              ? { description: segOut.description }
              : {}),
            ...(segOut.algorithmType !== undefined
              ? { algorithmType: segOut.algorithmType }
              : {}),
            ...(segOut.algorithmName !== undefined
              ? { algorithmName: segOut.algorithmName }
              : {}),
            ...(segOut.segmentedPropertyCategory !== undefined
              ? { segmentedPropertyCategory: segOut.segmentedPropertyCategory }
              : {}),
            ...(segOut.segmentedPropertyType !== undefined
              ? { segmentedPropertyType: segOut.segmentedPropertyType }
              : {}),
            voxelCount: segOut.voxelCount,
            volumeMm3: segOut.volumeMm3,
            volumeMl: segOut.volumeMl,
            bboxIjk: segOut.bboxIjk,
            nonEmptySlices: segOut.nonEmptySlices,
            nonEmptySliceCount: segOut.nonEmptySliceCount,
            referencedFrameCount: segOut.referencedFrameCount,
            zeroFilledSliceCount: segOut.zeroFilledSliceCount,
            sliceDigestsSha256: segOut.sliceDigestsSha256,
            logicalMaskSha256: segOut.logicalMaskSha256,
            objectDigestSha256: segOut.objectDigestSha256,
            checkpointAssetId: ckptAsset?.assetId ?? null,
            checkpointAsset: ckptAsset,
            checkpointIndex: segOut.checkpointIndex,
            sourceFrameCount: 0,
            sourceSopReferences: [],
          }
        })

      const targetVolumeRef =
        plan.targetVolumeRefForSeg ?? segSource.segPayload.targetVolume
      const displayName =
        input.name?.trim() ||
        `Resampled Segmentation (${input.source.id}@${input.source.revision})`

      return {
        kind: "staged-artifacts",
        files: stagedFiles,
        primaryArtifactKey: "resampled",
        expectedRevisionArtifactKey: "resampled",
        faults: options.getFaultHooks?.(),
        artifacts: [
          {
            key: "resampled",
            artifactId: input.outputArtifactId,
            kind: "segmentation",
            name: displayName,
            spatial: computed.targetGrid.spatial,
            externalSources,
            assetKeys,
            buildPayload: ({ assetsByKey }) => {
              const segments = buildSegmentRecords(assetsByKey)
              return SegmentationPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "segmentation",
                targetVolume: targetVolumeRef,
                grid: computed.targetGrid,
                regularGrid: computed.targetGrid,
                overlapPolicy: "allow-overlap",
                approvedHead: null,
                referenceStatus: "unapproved-reference",
                sourceSeg: null,
                segmentCount: segments.length,
                segments,
                overlapSummary: computed.overlapSummary!,
                contentDigestSha256: computed.contentDigestSha256!,
                segmentationLogicalDigestSha256:
                  computed.segmentationLogicalDigestSha256!,
                resampleMetadata,
              })
            },
          },
        ],
        buildOutput: ({ refsByKey, revisionsByKey, assetsByKey }) => {
          const segments = buildSegmentRecords(assetsByKey)
          return SpatialResampleOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            source: input.source,
            sourceKind: "segmentation",
            targetGridArtifact: plan.targetGridArtifactRef,
            registration: plan.registrationRef,
            output: refsByKey.resampled,
            outputKind: "segmentation",
            algorithmId: computed.algorithmId,
            algorithmVersion: computed.algorithmVersion,
            simpleItkVersion: computed.simpleItkVersion,
            interpolation: computed.interpolation,
            outsideValue: computed.outsideValue,
            toleranceMm: computed.toleranceMm,
            sourceGrid: computed.sourceGrid,
            targetGrid: computed.targetGrid,
            transform: computed.transform,
            sourceContentSha256: plan.sourceResource.revision.contentSha256,
            outputContentSha256: revisionsByKey.resampled.contentSha256,
            segmentationSummary: {
              approvedHead: null,
              segmentCount: segments.length,
              segments,
              overlapSummary: computed.overlapSummary!,
              contentDigestSha256: computed.contentDigestSha256!,
              segmentationLogicalDigestSha256:
                computed.segmentationLogicalDigestSha256!,
            },
            computedAt: computed.computedAt,
          })
        },
      }
    },
  })

  return registry
}
