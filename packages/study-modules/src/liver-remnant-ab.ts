import {
  type ArtifactRef,
  CtVolumePayloadSchema,
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  DEFAULT_PLANE_TOLERANCE_MM,
  MAX_PLANE_TOLERANCE_MM,
  NiftiVolumePayloadSchema,
  PLANE_NORMAL_ZERO_EPSILON,
  PLANE_UNIT_NORMAL_TOLERANCE,
  type PlaneOnPlaneSide,
  type RegularGrid,
  SPLIT_CLINICAL_DISCLAIMER,
  type SegmentationInspectOutput,
  type SplitConservationReport,
  type SplitPlaneDefinition,
  type Vec3,
  VolumePayloadSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  type ProjectClient,
} from "@medical-spatial/sdk"
import { compareGrids } from "@medical-spatial/spatial"
import {
  STUDY_MODULE_MEASUREMENT_KIND,
  STUDY_MODULE_RECORD_SCHEMA_VERSION,
  type StudyModuleManifest,
  type StudyModuleOperationProvenance,
  type StudyModuleRoleBinding,
  type StudyModuleRunRecord,
} from "./contracts.js"

export const LIVER_REMNANT_AB_MODULE_ID = "liver.remnant-ab" as const
export const LIVER_REMNANT_AB_VERSION = "1.0.0" as const

export const LIVER_REMNANT_AB_MANIFEST: StudyModuleManifest = Object.freeze({
  moduleId: LIVER_REMNANT_AB_MODULE_ID,
  version: LIVER_REMNANT_AB_VERSION,
  title: "肝脏保留区 A/B 对比",
  description:
    "Compare two hepatic remnant planning strategies (Plan A vs Plan B: reference mask / Couinaud segment union or patient-LPS resection plane) with lesion union deduplication, split conservation verification, and exact signed B - A deltas.",
  domain: "hepatobiliary",
  supportedModalities: ["CT", "MR"],
  roles: [
    {
      roleId: "whole_liver",
      label: "全肝 (Whole Liver)",
      required: true,
      multiSelect: true,
      description:
        "One or more segments defining total liver parenchyma (unioned automatically when multiple segments are selected).",
      suggestedLabelPatterns: [
        "^(?:whole[_\\s-]?)?liver$",
        "liver[_\\s-]?parenchyma",
        "whole[_\\s-]?liver",
        "全肝",
      ],
      excludeLabelPatterns: [
        "remnant",
        "flr",
        "vessel",
        "vein",
        "artery",
        "portal",
        "hepatic",
        "tumor",
        "tumour",
        "lesion",
        "metast",
        "nodule",
        "couinaud",
        "segment[_\\s-]?[1-8]",
        "(?:^|[_\\s-])s[1-8](?:$|[_\\s-])",
      ],
    },
    {
      roleId: "reference_remnant",
      label: "参考保留区 / 肝段 (Reference Remnant)",
      required: false,
      multiSelect: true,
      description:
        "Reference remnant mask or one/more Couinaud segments (unioned before intersecting with Whole Liver) used by reference-mask plans.",
      suggestedLabelPatterns: [
        "remnant",
        "\\bflr\\b",
        "保留",
        "couinaud",
        "liver[_\\s-]?s[1-8]\\b",
        "^segment[_\\s-]?[1-8]$",
        "^s[1-8]$",
      ],
    },
    {
      roleId: "lesions",
      label: "病灶 / 肿瘤 (Lesions)",
      required: false,
      multiSelect: true,
      description:
        "Zero or more lesion/tumor segments. When multiple lesions are bound, they are unioned first so overlapping voxels are never double-counted.",
      suggestedLabelPatterns: [
        "tumor",
        "tumour",
        "lesion",
        "metast",
        "nodule",
        "mass",
        "病灶",
        "肿瘤",
      ],
    },
  ],
  metricDefinitions: [
    {
      metricId: "wholeLiverVolumeMl",
      label: "全肝体积",
      unit: "mL",
      description: "Physical volume of Whole Liver mask (count * voxelVolumeMm3 / 1000).",
    },
    {
      metricId: "remnantVolumeMl",
      label: "保留区总体积 (Gross)",
      unit: "mL",
      description: "Physical volume of the candidate remnant region for each plan.",
    },
    {
      metricId: "remnantFractionPct",
      label: "保留区占比 (Gross %)",
      unit: "%",
      description: "remnantVolumeMm3 / wholeLiverVolumeMm3 * 100.",
    },
    {
      metricId: "functionalRemnantVolumeMl",
      label: "无病灶保留区体积 (Functional)",
      unit: "mL",
      description:
        "Remnant volume minus unioned lesion volume intersecting that remnant (zero overlap double-counting).",
    },
    {
      metricId: "functionalRemnantFractionPct",
      label: "无病灶保留区占比 (Functional %)",
      unit: "%",
      description:
        "functionalRemnantVolumeMm3 / functionalWholeLiverVolumeMm3 * 100.",
    },
    {
      metricId: "deltaBMinusA.remnantVolumeMl",
      label: "方案差值 B - A (体积)",
      unit: "mL",
      description: "Exact signed difference Plan B minus Plan A (swapping A/B flips sign identically).",
    },
    {
      metricId: "deltaBMinusA.remnantFractionPct",
      label: "方案差值 B - A (占比)",
      unit: "%",
      description: "Exact signed percentage difference Plan B minus Plan A.",
    },
  ],
  defaultParameters: {
    remnantSide: "positive",
    onPlaneSide: "positive",
    planeToleranceMm: DEFAULT_PLANE_TOLERANCE_MM,
  },
})

export interface LiverRemnantRoleBindingInput {
  readonly segmentation: ArtifactRef
  readonly segmentIds: readonly string[]
}

export interface LiverRemnantReferenceMaskPlanSpec {
  readonly kind: "reference-mask"
  readonly label?: string
  readonly segmentation: ArtifactRef
  readonly segmentIds: readonly string[]
}

export interface LiverRemnantPlanePlanSpec {
  readonly kind: "plane"
  readonly label?: string
  readonly planeOriginLPS: Vec3
  readonly planeNormalLPS: Vec3
  readonly remnantSide: "positive" | "negative"
  readonly onPlaneSide?: PlaneOnPlaneSide
  readonly frameId?: string
  readonly planeToleranceMm?: number
}

export type LiverRemnantPlanSpec =
  | LiverRemnantReferenceMaskPlanSpec
  | LiverRemnantPlanePlanSpec

export interface LiverRemnantAbRunInput {
  readonly volumeRef: ArtifactRef
  readonly wholeLiver: LiverRemnantRoleBindingInput
  readonly lesions?: LiverRemnantRoleBindingInput | null
  readonly planA: LiverRemnantPlanSpec
  readonly planB: LiverRemnantPlanSpec
  readonly persist?: boolean
  readonly idempotencyKeyPrefix?: string
  readonly measurementArtifactId?: string
  readonly name?: string
  readonly signal?: AbortSignal
}

export interface LiverRemnantPlanMetrics {
  readonly kind: LiverRemnantPlanSpec["kind"]
  readonly label: string
  readonly remnantSegmentation: ArtifactRef
  readonly remnantSegmentId: string
  readonly remnantVolumeMeasurementRef: ArtifactRef
  readonly remnantVoxelCount: number
  readonly remnantVolumeMm3: number
  readonly remnantVolumeMl: number
  readonly remnantFractionPct: number
  readonly lesionInRemnantVoxelCount: number
  readonly lesionInRemnantVolumeMm3: number
  readonly lesionInRemnantVolumeMl: number
  readonly lesionInRemnantMeasurementRef: ArtifactRef | null
  readonly functionalRemnantVoxelCount: number
  readonly functionalRemnantVolumeMm3: number
  readonly functionalRemnantVolumeMl: number
  readonly functionalRemnantFractionPct: number
  readonly remnantSide?: "positive" | "negative"
  readonly plane?: SplitPlaneDefinition | null
  readonly conservation?: SplitConservationReport | null
  readonly splitMeasurementRef?: ArtifactRef | null
}

export interface LiverRemnantDelta {
  readonly remnantVoxelCount: number
  readonly remnantVolumeMm3: number
  readonly remnantVolumeMl: number
  readonly remnantFractionPct: number
  readonly lesionInRemnantVolumeMm3: number
  readonly lesionInRemnantVolumeMl: number
  readonly functionalRemnantVolumeMm3: number
  readonly functionalRemnantVolumeMl: number
  readonly functionalRemnantFractionPct: number
}

export interface LiverRemnantAbParameters {
  readonly planA: LiverRemnantPlanSpec
  readonly planB: LiverRemnantPlanSpec
}

export interface LiverRemnantAbResults {
  readonly wholeLiverVoxelCount: number
  readonly wholeLiverVolumeMm3: number
  readonly wholeLiverVolumeMl: number
  readonly voxelVolumeMm3: number
  readonly wholeLiverMeasurementRef: ArtifactRef
  readonly lesionBound: boolean
  readonly lesionSegmentCount: number
  readonly lesionUnionApplied: boolean
  readonly lesionTotalVoxelCount: number
  readonly lesionTotalVolumeMm3: number
  readonly lesionTotalVolumeMl: number
  readonly lesionInWholeLiverVoxelCount: number
  readonly lesionInWholeLiverVolumeMm3: number
  readonly lesionInWholeLiverVolumeMl: number
  readonly functionalWholeLiverVoxelCount: number
  readonly functionalWholeLiverVolumeMm3: number
  readonly functionalWholeLiverVolumeMl: number
  readonly planA: LiverRemnantPlanMetrics
  readonly planB: LiverRemnantPlanMetrics
  readonly deltaBMinusA: LiverRemnantDelta
}

export type LiverRemnantAbRunRecord = StudyModuleRunRecord<
  LiverRemnantAbResults,
  LiverRemnantAbParameters
>

function normalizeZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value
}

function signedDiff(b: number, a: number): number {
  return normalizeZero(b - a)
}

function safePercent(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0
  return normalizeZero((numerator / denominator) * 100)
}

function makeInvalidArg(
  message: string,
  details?: Record<string, unknown>,
): MedicalSpatialApiError {
  return new MedicalSpatialApiError({
    code: "INVALID_ARGUMENT",
    message,
    httpStatus: 400,
    retryable: false,
    details,
    operationId: `module.${LIVER_REMNANT_AB_MODULE_ID}`,
  })
}

function makeSpatialMismatch(
  message: string,
  details?: Record<string, unknown>,
): MedicalSpatialApiError {
  return new MedicalSpatialApiError({
    code: "SPATIAL_MISMATCH",
    message,
    httpStatus: 422,
    retryable: false,
    details,
    operationId: `module.${LIVER_REMNANT_AB_MODULE_ID}`,
  })
}

function assertValidArtifactRef(ref: ArtifactRef, label: string): ArtifactRef {
  if (
    !ref ||
    typeof ref.id !== "string" ||
    ref.id.trim().length === 0 ||
    containsLocalFilesystemPath(ref.id) ||
    !Number.isInteger(ref.revision) ||
    ref.revision < 1
  ) {
    throw makeInvalidArg(`${label} must be a valid ArtifactRef ({ id, revision >= 1 }).`)
  }
  return { id: ref.id.trim(), revision: ref.revision }
}

function assertUniqueSegmentIds(
  segmentIds: readonly string[],
  label: string,
  required: boolean,
): string[] {
  if (!Array.isArray(segmentIds)) {
    throw makeInvalidArg(`${label} segmentIds must be an array of strings.`)
  }
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const raw of segmentIds) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw makeInvalidArg(`${label} contains an empty segmentId.`)
    }
    const id = raw.trim()
    if (containsLocalFilesystemPath(id)) {
      throw makeInvalidArg(`${label} segmentId must not contain local filesystem paths.`)
    }
    if (!seen.has(id)) {
      seen.add(id)
      cleaned.push(id)
    }
  }
  if (required && cleaned.length === 0) {
    throw makeInvalidArg(`${label} requires at least one segmentId.`)
  }
  return cleaned
}

function assertValidVec3(v: unknown, label: string): Vec3 {
  if (
    !Array.isArray(v) ||
    v.length !== 3 ||
    !v.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    throw makeInvalidArg(`${label} must be a 3-element tuple of finite numbers.`)
  }
  return [normalizeZero(v[0]), normalizeZero(v[1]), normalizeZero(v[2])]
}

function validatePlanSpec(
  plan: LiverRemnantPlanSpec,
  slotLabel: string,
): LiverRemnantPlanSpec {
  if (!plan || typeof plan !== "object") {
    throw makeInvalidArg(`${slotLabel} specification is required.`)
  }
  if (plan.label !== undefined && containsLocalFilesystemPath(plan.label)) {
    throw makeInvalidArg(`${slotLabel}.label must not contain local filesystem paths.`)
  }
  if (plan.kind === "reference-mask") {
    const segmentation = assertValidArtifactRef(
      plan.segmentation,
      `${slotLabel}.segmentation`,
    )
    const segmentIds = assertUniqueSegmentIds(
      plan.segmentIds,
      `${slotLabel}`,
      true,
    )
    return {
      kind: "reference-mask",
      ...(plan.label ? { label: plan.label.trim() } : {}),
      segmentation,
      segmentIds,
    }
  }
  if (plan.kind === "plane") {
    const planeOriginLPS = assertValidVec3(
      plan.planeOriginLPS,
      `${slotLabel}.planeOriginLPS`,
    )
    const planeNormalLPS = assertValidVec3(
      plan.planeNormalLPS,
      `${slotLabel}.planeNormalLPS`,
    )
    const norm = Math.hypot(
      planeNormalLPS[0],
      planeNormalLPS[1],
      planeNormalLPS[2],
    )
    if (!Number.isFinite(norm) || norm <= PLANE_NORMAL_ZERO_EPSILON) {
      throw makeInvalidArg(
        `${slotLabel}.planeNormalLPS must be a non-zero unit vector in LPS coordinates.`,
        { norm },
      )
    }
    if (Math.abs(norm - 1) > PLANE_UNIT_NORMAL_TOLERANCE) {
      throw makeInvalidArg(
        `${slotLabel}.planeNormalLPS must be unit-length (||n||=${norm.toFixed(6)}, tolerance=${PLANE_UNIT_NORMAL_TOLERANCE}).`,
        { norm },
      )
    }
    if (plan.remnantSide !== "positive" && plan.remnantSide !== "negative") {
      throw makeInvalidArg(
        `${slotLabel}.remnantSide must be "positive" or "negative".`,
      )
    }
    const onPlaneSide: PlaneOnPlaneSide = plan.onPlaneSide ?? "positive"
    if (onPlaneSide !== "positive" && onPlaneSide !== "negative") {
      throw makeInvalidArg(
        `${slotLabel}.onPlaneSide must be "positive" or "negative".`,
      )
    }
    const planeToleranceMm =
      plan.planeToleranceMm ?? DEFAULT_PLANE_TOLERANCE_MM
    if (
      typeof planeToleranceMm !== "number" ||
      !Number.isFinite(planeToleranceMm) ||
      planeToleranceMm < 0 ||
      planeToleranceMm > MAX_PLANE_TOLERANCE_MM
    ) {
      throw makeInvalidArg(
        `${slotLabel}.planeToleranceMm must be in [0, ${MAX_PLANE_TOLERANCE_MM}].`,
      )
    }
    if (plan.frameId !== undefined && containsLocalFilesystemPath(plan.frameId)) {
      throw makeInvalidArg(
        `${slotLabel}.frameId must not contain local filesystem paths.`,
      )
    }
    return {
      kind: "plane",
      ...(plan.label ? { label: plan.label.trim() } : {}),
      planeOriginLPS,
      planeNormalLPS,
      remnantSide: plan.remnantSide,
      onPlaneSide,
      ...(plan.frameId ? { frameId: plan.frameId.trim() } : {}),
      planeToleranceMm,
    }
  }
  throw makeInvalidArg(
    `${slotLabel}.kind must be "reference-mask" or "plane".`,
  )
}

function assertGridsCompatibleWithVolume(
  volumeGrid: RegularGrid,
  segGrid: RegularGrid,
  label: string,
): void {
  const cmp = compareGrids(volumeGrid, segGrid, DEFAULT_GEOMETRY_TOLERANCE_MM)
  if (
    !cmp.sameFrame ||
    !cmp.sameDimensions ||
    cmp.maxAffineDiffMm > DEFAULT_GEOMETRY_TOLERANCE_MM
  ) {
    throw makeSpatialMismatch(
      `Spatial grid mismatch between pinned volume and ${label}: ${cmp.differences.join("; ")}. Silent resampling is forbidden.`,
      {
        relation: cmp.relation,
        sameFrame: cmp.sameFrame,
        sameDimensions: cmp.sameDimensions,
        maxAffineDiffMm: cmp.maxAffineDiffMm,
        differences: cmp.differences,
      },
    )
  }
}

function extractVolumeGridAndDigest(detail: {
  readonly payload: Record<string, unknown>
  readonly assets: ReadonlyArray<{ readonly assetId: string; readonly sha256: string }>
}): { readonly regularGrid: RegularGrid; readonly volumeDigestSha256: string } {
  const ct = CtVolumePayloadSchema.safeParse(detail.payload)
  if (ct.success) {
    return {
      regularGrid: ct.data.regularGrid,
      volumeDigestSha256: ct.data.ctRawBinarySha256,
    }
  }
  const nifti = NiftiVolumePayloadSchema.safeParse(detail.payload)
  if (nifti.success) {
    return {
      regularGrid: nifti.data.regularGrid,
      volumeDigestSha256: nifti.data.rawBinarySha256,
    }
  }
  const vol = VolumePayloadSchema.safeParse(detail.payload)
  if (vol.success) {
    const assetSha = detail.assets[0]?.sha256
    if (!assetSha) {
      throw makeInvalidArg("Pinned volume revision is missing a binary compute asset digest.")
    }
    return {
      regularGrid: vol.data.grid,
      volumeDigestSha256: assetSha,
    }
  }
  throw makeInvalidArg(
    "Pinned volume artifact does not contain a valid RegularGrid volume payload.",
  )
}

function makeRunNonce(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID().slice(0, 12)
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

interface ResolvedMaskTarget {
  readonly segmentation: ArtifactRef
  readonly segmentId: string
  readonly wasUnioned: boolean
}

function refKey(ref: ArtifactRef): string {
  return `${ref.id}@${ref.revision}`
}

async function unionSegmentsIfMultiple(params: {
  readonly project: ProjectClient
  readonly segmentation: ArtifactRef
  readonly segmentIds: readonly string[]
  readonly labelPrefix: string
  readonly stepPrefix: string
  readonly keyPrefix: string
  readonly executedOperations: StudyModuleOperationProvenance[]
  readonly derivedArtifactRefs: ArtifactRef[]
  readonly signal?: AbortSignal
}): Promise<ResolvedMaskTarget> {
  const {
    project,
    segmentation,
    segmentIds,
    labelPrefix,
    stepPrefix,
    keyPrefix,
    executedOperations,
    derivedArtifactRefs,
    signal,
  } = params

  if (segmentIds.length === 1) {
    return {
      segmentation,
      segmentId: segmentIds[0],
      wasUnioned: false,
    }
  }

  let currentSeg: ArtifactRef = segmentation
  let currentSegmentId: string = segmentIds[0]

  for (let i = 1; i < segmentIds.length; i += 1) {
    const handle = await project.segmentations.union({
      left: { segmentation: currentSeg, segmentId: currentSegmentId },
      right: { segmentation, segmentId: segmentIds[i] },
      outputMode: "derived-segmentation",
      outputSegmentLabel: `${labelPrefix} Union (${i + 1}/${segmentIds.length})`,
      name: `${labelPrefix} Union Step ${i}`,
      idempotencyKey: `${keyPrefix}:${stepPrefix}-union-${i}`,
      signal,
    })
    const res = await handle.waitForResult({ signal })
    executedOperations.push({
      step: `${stepPrefix}.union.${i}`,
      operationId: "segmentation.union",
      jobId: res.jobId,
      receipt: res.receipt,
      artifactRefs: [res.segmentation],
    })
    derivedArtifactRefs.push(res.segmentation)
    currentSeg = res.segmentation
    currentSegmentId = res.outputSegment.segmentId
  }

  return {
    segmentation: currentSeg,
    segmentId: currentSegmentId,
    wasUnioned: true,
  }
}

async function intersectTwoMasks(params: {
  readonly project: ProjectClient
  readonly left: { readonly segmentation: ArtifactRef; readonly segmentId: string }
  readonly right: { readonly segmentation: ArtifactRef; readonly segmentId: string }
  readonly outputSegmentLabel: string
  readonly name: string
  readonly step: string
  readonly key: string
  readonly executedOperations: StudyModuleOperationProvenance[]
  readonly derivedArtifactRefs: ArtifactRef[]
  readonly signal?: AbortSignal
}): Promise<{ readonly segmentation: ArtifactRef; readonly segmentId: string }> {
  const handle = await params.project.segmentations.intersect({
    left: params.left,
    right: params.right,
    outputMode: "derived-segmentation",
    outputSegmentLabel: params.outputSegmentLabel,
    name: params.name,
    idempotencyKey: params.key,
    signal: params.signal,
  })
  const res = await handle.waitForResult({ signal: params.signal })
  params.executedOperations.push({
    step: params.step,
    operationId: "segmentation.intersect",
    jobId: res.jobId,
    receipt: res.receipt,
    artifactRefs: [res.segmentation],
  })
  params.derivedArtifactRefs.push(res.segmentation)
  return {
    segmentation: res.segmentation,
    segmentId: res.outputSegment.segmentId,
  }
}

async function measureSingleSegmentVolume(params: {
  readonly project: ProjectClient
  readonly target: { readonly segmentation: ArtifactRef; readonly segmentId: string }
  readonly step: string
  readonly key: string
  readonly name: string
  readonly executedOperations: StudyModuleOperationProvenance[]
  readonly derivedArtifactRefs: ArtifactRef[]
  readonly signal?: AbortSignal
}) {
  const handle = await params.project.spatial.volume({
    segmentation: params.target.segmentation,
    segmentId: params.target.segmentId,
    name: params.name,
    idempotencyKey: params.key,
    signal: params.signal,
  })
  const res = await handle.waitForResult({ signal: params.signal })
  const segStats =
    res.segments.find((s) => s.segmentId === params.target.segmentId) ??
    res.segments[0]
  if (!segStats) {
    throw new MedicalSpatialApiError({
      code: "INTERNAL_ERROR",
      message: `spatial.volume returned no segment metrics for "${params.target.segmentId}".`,
      httpStatus: 500,
      retryable: false,
      operationId: "spatial.volume",
    })
  }
  params.executedOperations.push({
    step: params.step,
    operationId: "spatial.volume",
    jobId: res.jobId,
    receipt: res.receipt,
    artifactRefs: [res.measurement],
  })
  params.derivedArtifactRefs.push(res.measurement)
  return {
    measurementRef: res.measurement,
    voxelVolumeMm3: res.voxelVolumeMm3,
    voxelCount: segStats.voxelCount,
    volumeMm3: normalizeZero(segStats.volumeMm3),
    volumeMl: normalizeZero(segStats.volumeMl),
  }
}

function buildRoleBindings(params: {
  readonly wholeLiver: LiverRemnantRoleBindingInput
  readonly lesions: LiverRemnantRoleBindingInput | null
  readonly planA: LiverRemnantPlanSpec
  readonly planB: LiverRemnantPlanSpec
}): StudyModuleRoleBinding[] {
  const bindings: StudyModuleRoleBinding[] = [
    {
      roleId: "whole_liver",
      segmentation: params.wholeLiver.segmentation,
      segmentIds: [...params.wholeLiver.segmentIds],
    },
  ]

  const refA =
    params.planA.kind === "reference-mask" ? params.planA : null
  const refB =
    params.planB.kind === "reference-mask" ? params.planB : null

  if (refA && refB) {
    if (
      refA.segmentation.id === refB.segmentation.id &&
      refA.segmentation.revision === refB.segmentation.revision
    ) {
      const mergedIds = Array.from(
        new Set([...refA.segmentIds, ...refB.segmentIds]),
      )
      bindings.push({
        roleId: "reference_remnant",
        segmentation: refA.segmentation,
        segmentIds: mergedIds,
      })
    } else {
      bindings.push({
        roleId: "reference_remnant_a",
        segmentation: refA.segmentation,
        segmentIds: [...refA.segmentIds],
      })
      bindings.push({
        roleId: "reference_remnant_b",
        segmentation: refB.segmentation,
        segmentIds: [...refB.segmentIds],
      })
    }
  } else if (refA) {
    bindings.push({
      roleId: "reference_remnant",
      segmentation: refA.segmentation,
      segmentIds: [...refA.segmentIds],
    })
  } else if (refB) {
    bindings.push({
      roleId: "reference_remnant",
      segmentation: refB.segmentation,
      segmentIds: [...refB.segmentIds],
    })
  }

  if (params.lesions && params.lesions.segmentIds.length > 0) {
    bindings.push({
      roleId: "lesions",
      segmentation: params.lesions.segmentation,
      segmentIds: [...params.lesions.segmentIds],
    })
  }

  return bindings
}

/**
 * Executes the flagship `liver.remnant-ab` specialty study module strictly through
 * public `@medical-spatial/sdk` (`ProjectClient`) operations, enforcing grid integrity,
 * lesion overlap deduplication, exact signed A/B delta symmetry, and Core persistence
 * as an immutable `"derived-measurement"` artifact.
 */
export async function runLiverRemnantAb(
  project: ProjectClient,
  rawInput: LiverRemnantAbRunInput,
): Promise<LiverRemnantAbRunRecord> {
  const signal = rawInput.signal
  const volumeRef = assertValidArtifactRef(rawInput.volumeRef, "volumeRef")
  const wholeLiver: LiverRemnantRoleBindingInput = {
    segmentation: assertValidArtifactRef(
      rawInput.wholeLiver?.segmentation,
      "wholeLiver.segmentation",
    ),
    segmentIds: assertUniqueSegmentIds(
      rawInput.wholeLiver?.segmentIds,
      "wholeLiver",
      true,
    ),
  }

  let lesions: LiverRemnantRoleBindingInput | null = null
  if (rawInput.lesions && rawInput.lesions.segmentIds.length > 0) {
    lesions = {
      segmentation: assertValidArtifactRef(
        rawInput.lesions.segmentation,
        "lesions.segmentation",
      ),
      segmentIds: assertUniqueSegmentIds(
        rawInput.lesions.segmentIds,
        "lesions",
        false,
      ),
    }
  }

  const planA = validatePlanSpec(rawInput.planA, "planA")
  const planB = validatePlanSpec(rawInput.planB, "planB")

  if (rawInput.name !== undefined && containsLocalFilesystemPath(rawInput.name)) {
    throw makeInvalidArg("name must not contain local filesystem paths.")
  }

  // 1. Load pinned volume and extract RegularGrid + compute digest for Core verification
  const volumeDetail = await project.artifacts.getRevision(
    volumeRef.id,
    volumeRef.revision,
    { signal },
  )
  const { regularGrid: volumeGrid, volumeDigestSha256 } =
    extractVolumeGridAndDigest(volumeDetail)

  // Verify plane frameIds against volume frameId up front (fail closed)
  for (const [slotName, plan] of [
    ["planA", planA],
    ["planB", planB],
  ] as const) {
    if (
      plan.kind === "plane" &&
      plan.frameId &&
      plan.frameId !== volumeGrid.spatial.frameId
    ) {
      throw makeSpatialMismatch(
        `${slotName}.frameId "${plan.frameId}" does not match volume frameId "${volumeGrid.spatial.frameId}".`,
        {
          slot: slotName,
          planeFrameId: plan.frameId,
          volumeFrameId: volumeGrid.spatial.frameId,
        },
      )
    }
  }

  // 2. Inspect every referenced segmentation, verify segment IDs exist, and verify exact grid match
  const segCache = new Map<string, SegmentationInspectOutput>()
  const inspectAndVerifySeg = async (
    segRef: ArtifactRef,
    segmentIds: readonly string[],
    roleLabel: string,
  ): Promise<SegmentationInspectOutput> => {
    const key = refKey(segRef)
    let inspected = segCache.get(key)
    if (!inspected) {
      inspected = await project.segmentations.inspect(
        segRef.id,
        segRef.revision,
        { signal },
      )
      assertGridsCompatibleWithVolume(
        volumeGrid,
        inspected.regularGrid,
        `${roleLabel} (${key})`,
      )
      segCache.set(key, inspected)
    }
    const availableIds = new Set(inspected.segments.map((s) => s.segmentId))
    for (const segId of segmentIds) {
      if (!availableIds.has(segId)) {
        throw makeInvalidArg(
          `Segment "${segId}" not found in ${roleLabel} (${key}).`,
          {
            role: roleLabel,
            segmentation: segRef,
            segmentId: segId,
          },
        )
      }
    }
    return inspected
  }

  const wholeLiverSegInfo = await inspectAndVerifySeg(
    wholeLiver.segmentation,
    wholeLiver.segmentIds,
    "whole_liver",
  )
  if (lesions) {
    await inspectAndVerifySeg(
      lesions.segmentation,
      lesions.segmentIds,
      "lesions",
    )
  }
  if (planA.kind === "reference-mask") {
    await inspectAndVerifySeg(
      planA.segmentation,
      planA.segmentIds,
      "planA.reference-mask",
    )
  }
  if (planB.kind === "reference-mask") {
    await inspectAndVerifySeg(
      planB.segmentation,
      planB.segmentIds,
      "planB.reference-mask",
    )
  }

  const keyPrefix =
    rawInput.idempotencyKeyPrefix?.trim() || `mod-liver-ab-${makeRunNonce()}`
  const executedOperations: StudyModuleOperationProvenance[] = []
  const derivedArtifactRefs: ArtifactRef[] = []

  // 3. Whole Liver (union if multiple segments) + formal spatial.volume
  const wholeLiverTarget = await unionSegmentsIfMultiple({
    project,
    segmentation: wholeLiver.segmentation,
    segmentIds: wholeLiver.segmentIds,
    labelPrefix: "Whole Liver",
    stepPrefix: "wholeLiver",
    keyPrefix,
    executedOperations,
    derivedArtifactRefs,
    signal,
  })

  const wholeLiverVol = await measureSingleSegmentVolume({
    project,
    target: wholeLiverTarget,
    step: "wholeLiver.volume",
    key: `${keyPrefix}:whole-liver-vol`,
    name: "Liver Remnant A/B Whole Liver Volume",
    executedOperations,
    derivedArtifactRefs,
    signal,
  })

  // 4. Optional Lesions: ALWAYS union >1 lesion segments first to prevent overlap double-counting!
  let lesionUnionTarget: ResolvedMaskTarget | null = null
  let lesionTotalVoxelCount = 0
  let lesionTotalVolumeMm3 = 0
  let lesionTotalVolumeMl = 0
  let lesionInWholeLiverVoxelCount = 0
  let lesionInWholeLiverVolumeMm3 = 0
  let lesionInWholeLiverVolumeMl = 0

  if (lesions && lesions.segmentIds.length > 0) {
    lesionUnionTarget = await unionSegmentsIfMultiple({
      project,
      segmentation: lesions.segmentation,
      segmentIds: lesions.segmentIds,
      labelPrefix: "Lesions",
      stepPrefix: "lesions",
      keyPrefix,
      executedOperations,
      derivedArtifactRefs,
      signal,
    })

    const lesionTotalVol = await measureSingleSegmentVolume({
      project,
      target: lesionUnionTarget,
      step: "lesions.totalVolume",
      key: `${keyPrefix}:lesions-total-vol`,
      name: "Liver Remnant A/B Lesion Union Volume",
      executedOperations,
      derivedArtifactRefs,
      signal,
    })
    lesionTotalVoxelCount = lesionTotalVol.voxelCount
    lesionTotalVolumeMm3 = lesionTotalVol.volumeMm3
    lesionTotalVolumeMl = lesionTotalVol.volumeMl

    const lesionInWholeTarget = await intersectTwoMasks({
      project,
      left: {
        segmentation: wholeLiverTarget.segmentation,
        segmentId: wholeLiverTarget.segmentId,
      },
      right: {
        segmentation: lesionUnionTarget.segmentation,
        segmentId: lesionUnionTarget.segmentId,
      },
      outputSegmentLabel: "Lesions In Whole Liver",
      name: "Liver Remnant A/B Whole Liver Intersect Lesions",
      step: "lesions.inWholeLiver.intersect",
      key: `${keyPrefix}:lesions-in-whole-intersect`,
      executedOperations,
      derivedArtifactRefs,
      signal,
    })

    const lesionInWholeVol = await measureSingleSegmentVolume({
      project,
      target: lesionInWholeTarget,
      step: "lesions.inWholeLiver.volume",
      key: `${keyPrefix}:lesions-in-whole-vol`,
      name: "Liver Remnant A/B Lesions In Whole Liver Volume",
      executedOperations,
      derivedArtifactRefs,
      signal,
    })
    lesionInWholeLiverVoxelCount = lesionInWholeVol.voxelCount
    lesionInWholeLiverVolumeMm3 = lesionInWholeVol.volumeMm3
    lesionInWholeLiverVolumeMl = lesionInWholeVol.volumeMl
  }

  const functionalWholeLiverVoxelCount = Math.max(
    0,
    wholeLiverVol.voxelCount - lesionInWholeLiverVoxelCount,
  )
  const functionalWholeLiverVolumeMm3 = normalizeZero(
    Math.max(0, wholeLiverVol.volumeMm3 - lesionInWholeLiverVolumeMm3),
  )
  const functionalWholeLiverVolumeMl = normalizeZero(
    functionalWholeLiverVolumeMm3 / 1000,
  )

  // 5. Symmetric plan evaluator (identical code path for Plan A and Plan B -> guarantees exact swap anti-symmetry!)
  const evaluatePlan = async (
    slot: "planA" | "planB",
    plan: LiverRemnantPlanSpec,
  ): Promise<LiverRemnantPlanMetrics> => {
    let remnantTarget: {
      readonly segmentation: ArtifactRef
      readonly segmentId: string
    }
    let planeDef: SplitPlaneDefinition | null = null
    let conservation: SplitConservationReport | null = null
    let splitMeasurementRef: ArtifactRef | null = null
    let remnantSide: "positive" | "negative" | undefined

    if (plan.kind === "reference-mask") {
      const refTarget = await unionSegmentsIfMultiple({
        project,
        segmentation: plan.segmentation,
        segmentIds: plan.segmentIds,
        labelPrefix: `${slot} Reference Remnant`,
        stepPrefix: `${slot}.referenceMask`,
        keyPrefix,
        executedOperations,
        derivedArtifactRefs,
        signal,
      })

      remnantTarget = await intersectTwoMasks({
        project,
        left: {
          segmentation: wholeLiverTarget.segmentation,
          segmentId: wholeLiverTarget.segmentId,
        },
        right: {
          segmentation: refTarget.segmentation,
          segmentId: refTarget.segmentId,
        },
        outputSegmentLabel: `${slot} Remnant`,
        name: `Liver Remnant A/B ${slot} Intersect`,
        step: `${slot}.referenceMask.intersect`,
        key: `${keyPrefix}:${slot}-ref-intersect`,
        executedOperations,
        derivedArtifactRefs,
        signal,
      })
    } else {
      remnantSide = plan.remnantSide
      const splitHandle = await project.spatial.splitByPlane({
        segmentation: wholeLiverTarget.segmentation,
        segmentId: wholeLiverTarget.segmentId,
        planeOriginLPS: plan.planeOriginLPS,
        planeNormalLPS: plan.planeNormalLPS,
        ...(plan.frameId ? { frameId: plan.frameId } : {}),
        planeToleranceMm: plan.planeToleranceMm,
        onPlaneSide: plan.onPlaneSide ?? "positive",
        outputMode: "derived-segmentation",
        positiveSegmentLabel: `${slot} Positive Half`,
        negativeSegmentLabel: `${slot} Negative Half`,
        name: `Liver Remnant A/B ${slot} Split`,
        idempotencyKey: `${keyPrefix}:${slot}-plane-split`,
        signal,
      })
      const splitRes = await splitHandle.waitForResult({ signal })
      executedOperations.push({
        step: `${slot}.plane.splitByPlane`,
        operationId: "spatial.splitByPlane",
        jobId: splitRes.jobId,
        receipt: splitRes.receipt,
        artifactRefs: [splitRes.segmentation, splitRes.measurement],
      })
      derivedArtifactRefs.push(splitRes.segmentation, splitRes.measurement)
      const selectedHalf =
        plan.remnantSide === "positive" ? splitRes.positive : splitRes.negative
      remnantTarget = {
        segmentation: selectedHalf.segmentation,
        segmentId: selectedHalf.segmentId,
      }
      planeDef = splitRes.plane
      conservation = splitRes.conservation
      splitMeasurementRef = splitRes.measurement
    }

    const remnantVol = await measureSingleSegmentVolume({
      project,
      target: remnantTarget,
      step: `${slot}.remnantVolume`,
      key: `${keyPrefix}:${slot}-remnant-vol`,
      name: `Liver Remnant A/B ${slot} Remnant Volume`,
      executedOperations,
      derivedArtifactRefs,
      signal,
    })

    let lesionInRemnantVoxelCount = 0
    let lesionInRemnantVolumeMm3 = 0
    let lesionInRemnantVolumeMl = 0
    let lesionInRemnantMeasurementRef: ArtifactRef | null = null

    if (lesionUnionTarget) {
      const remLesionTarget = await intersectTwoMasks({
        project,
        left: remnantTarget,
        right: {
          segmentation: lesionUnionTarget.segmentation,
          segmentId: lesionUnionTarget.segmentId,
        },
        outputSegmentLabel: `${slot} Lesions In Remnant`,
        name: `Liver Remnant A/B ${slot} Remnant Intersect Lesions`,
        step: `${slot}.lesionsInRemnant.intersect`,
        key: `${keyPrefix}:${slot}-remnant-lesions-intersect`,
        executedOperations,
        derivedArtifactRefs,
        signal,
      })

      const remLesionVol = await measureSingleSegmentVolume({
        project,
        target: remLesionTarget,
        step: `${slot}.lesionsInRemnant.volume`,
        key: `${keyPrefix}:${slot}-remnant-lesions-vol`,
        name: `Liver Remnant A/B ${slot} Lesions In Remnant Volume`,
        executedOperations,
        derivedArtifactRefs,
        signal,
      })
      lesionInRemnantVoxelCount = remLesionVol.voxelCount
      lesionInRemnantVolumeMm3 = remLesionVol.volumeMm3
      lesionInRemnantVolumeMl = remLesionVol.volumeMl
      lesionInRemnantMeasurementRef = remLesionVol.measurementRef
    }

    const functionalRemnantVoxelCount = Math.max(
      0,
      remnantVol.voxelCount - lesionInRemnantVoxelCount,
    )
    const functionalRemnantVolumeMm3 = normalizeZero(
      Math.max(0, remnantVol.volumeMm3 - lesionInRemnantVolumeMm3),
    )
    const functionalRemnantVolumeMl = normalizeZero(
      functionalRemnantVolumeMm3 / 1000,
    )

    const defaultLabel =
      plan.kind === "reference-mask"
        ? plan.segmentIds.length > 1
          ? `参考肝段并集 (${plan.segmentIds.length})`
          : "参考保留区掩膜"
        : `LPS 切除平面 (${plan.remnantSide === "positive" ? "正侧" : "负侧"})`

    return {
      kind: plan.kind,
      label: plan.label ?? defaultLabel,
      remnantSegmentation: remnantTarget.segmentation,
      remnantSegmentId: remnantTarget.segmentId,
      remnantVolumeMeasurementRef: remnantVol.measurementRef,
      remnantVoxelCount: remnantVol.voxelCount,
      remnantVolumeMm3: remnantVol.volumeMm3,
      remnantVolumeMl: remnantVol.volumeMl,
      remnantFractionPct: safePercent(
        remnantVol.volumeMm3,
        wholeLiverVol.volumeMm3,
      ),
      lesionInRemnantVoxelCount,
      lesionInRemnantVolumeMm3,
      lesionInRemnantVolumeMl,
      lesionInRemnantMeasurementRef,
      functionalRemnantVoxelCount,
      functionalRemnantVolumeMm3,
      functionalRemnantVolumeMl,
      functionalRemnantFractionPct: safePercent(
        functionalRemnantVolumeMm3,
        functionalWholeLiverVolumeMm3,
      ),
      ...(remnantSide ? { remnantSide } : {}),
      plane: planeDef,
      conservation,
      splitMeasurementRef,
    }
  }

  const planAResult = await evaluatePlan("planA", planA)
  const planBResult = await evaluatePlan("planB", planB)

  const deltaBMinusA: LiverRemnantDelta = {
    remnantVoxelCount: signedDiff(
      planBResult.remnantVoxelCount,
      planAResult.remnantVoxelCount,
    ),
    remnantVolumeMm3: signedDiff(
      planBResult.remnantVolumeMm3,
      planAResult.remnantVolumeMm3,
    ),
    remnantVolumeMl: signedDiff(
      planBResult.remnantVolumeMl,
      planAResult.remnantVolumeMl,
    ),
    remnantFractionPct: signedDiff(
      planBResult.remnantFractionPct,
      planAResult.remnantFractionPct,
    ),
    lesionInRemnantVolumeMm3: signedDiff(
      planBResult.lesionInRemnantVolumeMm3,
      planAResult.lesionInRemnantVolumeMm3,
    ),
    lesionInRemnantVolumeMl: signedDiff(
      planBResult.lesionInRemnantVolumeMl,
      planAResult.lesionInRemnantVolumeMl,
    ),
    functionalRemnantVolumeMm3: signedDiff(
      planBResult.functionalRemnantVolumeMm3,
      planAResult.functionalRemnantVolumeMm3,
    ),
    functionalRemnantVolumeMl: signedDiff(
      planBResult.functionalRemnantVolumeMl,
      planAResult.functionalRemnantVolumeMl,
    ),
    functionalRemnantFractionPct: signedDiff(
      planBResult.functionalRemnantFractionPct,
      planAResult.functionalRemnantFractionPct,
    ),
  }

  const results: LiverRemnantAbResults = {
    wholeLiverVoxelCount: wholeLiverVol.voxelCount,
    wholeLiverVolumeMm3: wholeLiverVol.volumeMm3,
    wholeLiverVolumeMl: wholeLiverVol.volumeMl,
    voxelVolumeMm3: wholeLiverVol.voxelVolumeMm3,
    wholeLiverMeasurementRef: wholeLiverVol.measurementRef,
    lesionBound: Boolean(lesions && lesions.segmentIds.length > 0),
    lesionSegmentCount: lesions?.segmentIds.length ?? 0,
    lesionUnionApplied: Boolean(lesionUnionTarget?.wasUnioned),
    lesionTotalVoxelCount,
    lesionTotalVolumeMm3,
    lesionTotalVolumeMl,
    lesionInWholeLiverVoxelCount,
    lesionInWholeLiverVolumeMm3,
    lesionInWholeLiverVolumeMl,
    functionalWholeLiverVoxelCount,
    functionalWholeLiverVolumeMm3,
    functionalWholeLiverVolumeMl,
    planA: planAResult,
    planB: planBResult,
    deltaBMinusA,
  }

  const roleBindings = buildRoleBindings({
    wholeLiver,
    lesions,
    planA,
    planB,
  })

  const baseRecord: LiverRemnantAbRunRecord = {
    schemaVersion: STUDY_MODULE_RECORD_SCHEMA_VERSION,
    moduleId: LIVER_REMNANT_AB_MODULE_ID,
    moduleVersion: LIVER_REMNANT_AB_VERSION,
    projectId: project.projectId,
    volumeRef,
    roleBindings,
    parameters: {
      planA,
      planB,
    },
    results,
    provenance: {
      algorithmName: `study-module.${LIVER_REMNANT_AB_MODULE_ID}`,
      algorithmVersion: LIVER_REMNANT_AB_VERSION,
      executedOperations,
      derivedArtifactRefs,
      clinicalDisclaimer: SPLIT_CLINICAL_DISCLAIMER,
    },
    createdAt: new Date().toISOString(),
  }

  if (rawInput.persist === false) {
    return baseRecord
  }

  // 6. Persist immutable StudyModuleRunRecord as Core "derived-measurement" artifact (zero SQLite migration)
  const recordBytes = new TextEncoder().encode(JSON.stringify(baseRecord))
  const uploadSession = await project.uploads.createSession({ signal })
  const stagedFile = await project.uploads.uploadFile(
    uploadSession.uploadSessionId,
    {
      fileName: "study-module-run.json",
      mediaType: "application/json",
      data: recordBytes,
      signal,
    },
  )

  const submitHandle = await project.algorithm.submitResult({
    upload: {
      uploadSessionId: uploadSession.uploadSessionId,
      fileName: stagedFile.file.fileName,
      expectedSha256: stagedFile.file.sha256,
      expectedByteLength: stagedFile.file.byteLength,
    },
    resultType: "derived-measurement",
    declaredAlgorithm: {
      algorithmName: `study-module.${LIVER_REMNANT_AB_MODULE_ID}`,
      algorithmVersion: LIVER_REMNANT_AB_VERSION,
      environment: "medical-spatial-study-modules",
      parameters: {
        moduleId: LIVER_REMNANT_AB_MODULE_ID,
        moduleVersion: LIVER_REMNANT_AB_VERSION,
        planAKind: planA.kind,
        planBKind: planB.kind,
        lesionSegmentCount: lesions?.segmentIds.length ?? 0,
      },
      description:
        "Hepatic remnant A/B volumetric comparison composed via Medical Spatial public SDK.",
    },
    declaredInputs: {
      sourceVolume: volumeRef,
      sourceVolumeDigestSha256: volumeDigestSha256,
      sourceSegmentation: wholeLiver.segmentation,
      sourceSegmentationContentDigestSha256:
        wholeLiverSegInfo.contentDigestSha256,
    },
    targetGrid: volumeGrid,
    measurementPayload: {
      format: "json",
      measurementKind: STUDY_MODULE_MEASUREMENT_KIND,
      unit: "mL",
      ...(rawInput.measurementArtifactId
        ? { measurementArtifactId: rawInput.measurementArtifactId }
        : {}),
    },
    name:
      rawInput.name?.trim() ||
      `Liver Remnant A/B (${LIVER_REMNANT_AB_MODULE_ID})`,
    idempotencyKey: `${keyPrefix}:persist-run`,
    signal,
  })
  const submitRes = await submitHandle.waitForResult({ signal })

  return {
    ...baseRecord,
    recordArtifactRef: {
      id: submitRes.data.publishedArtifact.id,
      revision: submitRes.data.publishedArtifact.revision,
    },
  }
}
