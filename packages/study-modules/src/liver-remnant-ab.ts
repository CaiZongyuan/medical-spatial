import { z } from "zod"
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
  PlaneOnPlaneSideSchema,
  type RegularGrid,
  SPLIT_CLINICAL_DISCLAIMER,
  SafeIdSchema,
  type SegmentationInspectOutput,
  type SplitConservationReport,
  type SplitPlaneDefinition,
  type Vec3,
  Vec3Schema,
  VolumePayloadSchema,
  containsNestedLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  type ProjectClient,
} from "@medical-spatial/sdk"
import { compareGrids } from "@medical-spatial/spatial"
import {
  STUDY_MODULE_MEASUREMENT_KIND,
  STUDY_MODULE_RECORD_SCHEMA_VERSION,
  SafeStudyModuleTextSchema,
  StrictArtifactRefSchema,
  type StudyModuleOperationProvenance,
  type StudyModuleRoleBinding,
  type StudyModuleRunRecord,
  listStudyModuleRuns,
} from "./contracts.js"
import {
  LIVER_REMNANT_AB_MODULE_ID,
  LIVER_REMNANT_AB_VERSION,
} from "./manifests.js"

export {
  LIVER_REMNANT_AB_MANIFEST,
  LIVER_REMNANT_AB_MODULE_ID,
  LIVER_REMNANT_AB_VERSION,
} from "./manifests.js"

export const LiverRemnantRoleBindingInputSchema = z.strictObject({
  segmentation: StrictArtifactRefSchema,
  segmentIds: z.array(SafeStudyModuleTextSchema).min(1),
})

export const LiverRemnantOptionalLesionsInputSchema = z.strictObject({
  segmentation: StrictArtifactRefSchema,
  segmentIds: z.array(SafeStudyModuleTextSchema),
})

export const LiverRemnantReferenceMaskPlanSpecSchema = z.strictObject({
  kind: z.literal("reference-mask"),
  label: SafeStudyModuleTextSchema.optional(),
  segmentation: StrictArtifactRefSchema,
  segmentIds: z.array(SafeStudyModuleTextSchema).min(1),
})

export const LiverRemnantPlanePlanSpecSchema = z
  .strictObject({
    kind: z.literal("plane"),
    label: SafeStudyModuleTextSchema.optional(),
    planeOriginLPS: Vec3Schema,
    planeNormalLPS: Vec3Schema,
    remnantSide: z.enum(["positive", "negative"]),
    onPlaneSide: PlaneOnPlaneSideSchema.optional(),
    frameId: SafeStudyModuleTextSchema.optional(),
    planeToleranceMm: z
      .number()
      .finite()
      .min(0)
      .max(MAX_PLANE_TOLERANCE_MM)
      .optional(),
  })
  .superRefine((plan, ctx) => {
    const norm = Math.hypot(
      plan.planeNormalLPS[0],
      plan.planeNormalLPS[1],
      plan.planeNormalLPS[2],
    )
    if (!Number.isFinite(norm) || norm <= PLANE_NORMAL_ZERO_EPSILON) {
      ctx.addIssue({
        code: "custom",
        path: ["planeNormalLPS"],
        message:
          "planeNormalLPS must be a non-zero unit vector in LPS coordinates.",
      })
      return
    }
    if (Math.abs(norm - 1) > PLANE_UNIT_NORMAL_TOLERANCE) {
      ctx.addIssue({
        code: "custom",
        path: ["planeNormalLPS"],
        message: `planeNormalLPS must be unit-length (||n||=${norm.toFixed(6)}, tolerance=${PLANE_UNIT_NORMAL_TOLERANCE}).`,
      })
    }
  })

export const LiverRemnantPlanSpecSchema = z.discriminatedUnion("kind", [
  LiverRemnantReferenceMaskPlanSpecSchema,
  LiverRemnantPlanePlanSpecSchema,
])

export const LiverRemnantAbRunInputSchema = z
  .strictObject({
    volumeRef: StrictArtifactRefSchema,
    wholeLiver: LiverRemnantRoleBindingInputSchema,
    lesions: LiverRemnantOptionalLesionsInputSchema.nullable().optional(),
    planA: LiverRemnantPlanSpecSchema,
    planB: LiverRemnantPlanSpecSchema,
    persist: z.boolean().optional(),
    idempotencyKeyPrefix: SafeStudyModuleTextSchema.max(200).optional(),
    measurementArtifactId: SafeIdSchema.optional(),
    name: SafeStudyModuleTextSchema.optional(),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: "Run input must not contain local filesystem paths.",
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

export interface LiverRemnantDerivedRunOptions {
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
    message: sanitizePublicMessage(
      message,
      "Invalid liver.remnant-ab run input.",
    ),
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
    message: sanitizePublicMessage(message, "Spatial grid mismatch detected."),
    httpStatus: 422,
    retryable: false,
    details,
    operationId: `module.${LIVER_REMNANT_AB_MODULE_ID}`,
  })
}

function makeIdempotencyConflict(
  message: string,
  details?: Record<string, unknown>,
): MedicalSpatialApiError {
  return new MedicalSpatialApiError({
    code: "IDEMPOTENCY_CONFLICT",
    message: sanitizePublicMessage(
      message,
      "Idempotency key prefix was already used with different inputs.",
    ),
    httpStatus: 409,
    retryable: false,
    details,
    operationId: `module.${LIVER_REMNANT_AB_MODULE_ID}`,
  })
}

function dedupeSegmentIds(segmentIds: readonly string[]): string[] {
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const id of segmentIds) {
    if (!seen.has(id)) {
      seen.add(id)
      cleaned.push(id)
    }
  }
  return cleaned
}

function normalizeArtifactRef(ref: ArtifactRef): ArtifactRef {
  return { id: ref.id.trim(), revision: ref.revision }
}

function normalizeVec3(v: Vec3): Vec3 {
  return [normalizeZero(v[0]), normalizeZero(v[1]), normalizeZero(v[2])]
}

function normalizePlanSpec(plan: LiverRemnantPlanSpec): LiverRemnantPlanSpec {
  if (plan.kind === "reference-mask") {
    return {
      kind: "reference-mask",
      ...(plan.label ? { label: plan.label } : {}),
      segmentation: normalizeArtifactRef(plan.segmentation),
      segmentIds: dedupeSegmentIds(plan.segmentIds),
    }
  }
  return {
    kind: "plane",
    ...(plan.label ? { label: plan.label } : {}),
    planeOriginLPS: normalizeVec3(plan.planeOriginLPS),
    planeNormalLPS: normalizeVec3(plan.planeNormalLPS),
    remnantSide: plan.remnantSide,
    onPlaneSide: plan.onPlaneSide ?? "positive",
    ...(plan.frameId ? { frameId: plan.frameId } : {}),
    planeToleranceMm: plan.planeToleranceMm ?? DEFAULT_PLANE_TOLERANCE_MM,
  }
}

function formatZodError(error: z.ZodError): string {
  const first = error.issues[0]
  if (!first) return "Invalid liver.remnant-ab run input."
  const path = first.path.length > 0 ? `${first.path.join(".")}: ` : ""
  return sanitizePublicMessage(
    `${path}${first.message}`,
    "Invalid liver.remnant-ab run input.",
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
  readonly assets: ReadonlyArray<{
    readonly assetId: string
    readonly sha256: string
  }>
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
      throw makeInvalidArg(
        "Pinned volume revision is missing a binary compute asset digest.",
      )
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

interface CancellableJobHandle<TResult> {
  readonly waitForResult: (options?: {
    readonly signal?: AbortSignal
  }) => Promise<TResult>
  readonly cancel: () => Promise<unknown>
}

async function awaitJobWithAbortCancel<TResult>(
  handle: CancellableJobHandle<TResult>,
  signal?: AbortSignal,
): Promise<TResult> {
  if (!signal) {
    return handle.waitForResult()
  }
  const onAbort = () => {
    void handle.cancel().catch(() => {})
  }
  if (signal.aborted) {
    onAbort()
  } else {
    signal.addEventListener("abort", onAbort, { once: true })
  }
  try {
    return await handle.waitForResult({ signal })
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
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
    const res = await awaitJobWithAbortCancel(handle, signal)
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
  readonly left: {
    readonly segmentation: ArtifactRef
    readonly segmentId: string
  }
  readonly right: {
    readonly segmentation: ArtifactRef
    readonly segmentId: string
  }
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
  const res = await awaitJobWithAbortCancel(handle, params.signal)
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
  readonly target: {
    readonly segmentation: ArtifactRef
    readonly segmentId: string
  }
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
  const res = await awaitJobWithAbortCancel(handle, params.signal)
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

  const refA = params.planA.kind === "reference-mask" ? params.planA : null
  const refB = params.planB.kind === "reference-mask" ? params.planB : null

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

function canonicalRequestSignature(params: {
  readonly volumeRef: ArtifactRef
  readonly roleBindings: readonly StudyModuleRoleBinding[]
  readonly parameters: LiverRemnantAbParameters
}): string {
  return JSON.stringify({
    volumeRef: normalizeArtifactRef(params.volumeRef),
    roleBindings: params.roleBindings.map((b) => ({
      roleId: b.roleId,
      segmentation: normalizeArtifactRef(b.segmentation),
      segmentIds: [...b.segmentIds],
    })),
    parameters: {
      planA: normalizePlanSpec(params.parameters.planA),
      planB: normalizePlanSpec(params.parameters.planB),
    },
  })
}

async function findExistingPersistedRunByKeyPrefix(params: {
  readonly project: ProjectClient
  readonly explicitKeyPrefix: string
  readonly expectedSignature: string
  readonly expectedMeasurementArtifactId?: string
  readonly signal?: AbortSignal
}): Promise<LiverRemnantAbRunRecord | null> {
  const existingRuns = (await listStudyModuleRuns<
    LiverRemnantAbResults,
    LiverRemnantAbParameters
  >(params.project, {
    moduleId: LIVER_REMNANT_AB_MODULE_ID,
    signal: params.signal,
  })) as LiverRemnantAbRunRecord[]

  const matched = existingRuns.find(
    (run) => run.provenance.idempotencyKeyPrefix === params.explicitKeyPrefix,
  )
  if (!matched) return null

  const existingSig = canonicalRequestSignature({
    volumeRef: matched.volumeRef,
    roleBindings: matched.roleBindings,
    parameters: matched.parameters,
  })
  const artifactIdMismatch =
    params.expectedMeasurementArtifactId !== undefined &&
    matched.recordArtifactRef !== undefined &&
    matched.recordArtifactRef.id !== params.expectedMeasurementArtifactId

  if (existingSig !== params.expectedSignature || artifactIdMismatch) {
    throw makeIdempotencyConflict(
      `Idempotency key prefix "${params.explicitKeyPrefix}" was already committed with different liver.remnant-ab inputs.`,
      { idempotencyKeyPrefix: params.explicitKeyPrefix },
    )
  }

  return matched
}

function remapArtifactRefFromHeads(
  ref: ArtifactRef,
  currentHeads: Readonly<Record<string, ArtifactRef>>,
  roleId?: string,
): ArtifactRef {
  const byRole =
    roleId && Object.prototype.hasOwnProperty.call(currentHeads, roleId)
      ? currentHeads[roleId]
      : undefined
  const byId =
    byRole === undefined &&
    Object.prototype.hasOwnProperty.call(currentHeads, ref.id)
      ? currentHeads[ref.id]
      : undefined
  const resolved = byRole ?? byId
  return resolved
    ? { id: resolved.id, revision: resolved.revision }
    : { id: ref.id, revision: ref.revision }
}

function remapPlanSpecFromHeads(
  plan: LiverRemnantPlanSpec,
  currentHeads: Readonly<Record<string, ArtifactRef>>,
  roleId?: string,
): LiverRemnantPlanSpec {
  if (plan.kind === "reference-mask") {
    return {
      ...plan,
      segmentation: remapArtifactRefFromHeads(
        plan.segmentation,
        currentHeads,
        roleId,
      ),
      segmentIds: [...plan.segmentIds],
    }
  }
  return {
    ...plan,
    planeOriginLPS: [...plan.planeOriginLPS] as Vec3,
    planeNormalLPS: [...plan.planeNormalLPS] as Vec3,
  }
}

/**
 * Pure shared builder that swaps Plan A and Plan B on an existing
 * `LiverRemnantAbRunRecord` while preserving all pinned revisions and bindings.
 */
export function buildLiverRemnantSwapInput(
  record: LiverRemnantAbRunRecord,
  options?: LiverRemnantDerivedRunOptions,
): LiverRemnantAbRunInput | null {
  const wholeBinding = record.roleBindings.find(
    (b) => b.roleId === "whole_liver",
  )
  if (!wholeBinding) return null
  const lesionsBinding = record.roleBindings.find((b) => b.roleId === "lesions")
  return {
    volumeRef: { id: record.volumeRef.id, revision: record.volumeRef.revision },
    wholeLiver: {
      segmentation: {
        id: wholeBinding.segmentation.id,
        revision: wholeBinding.segmentation.revision,
      },
      segmentIds: [...wholeBinding.segmentIds],
    },
    ...(lesionsBinding && lesionsBinding.segmentIds.length > 0
      ? {
          lesions: {
            segmentation: {
              id: lesionsBinding.segmentation.id,
              revision: lesionsBinding.segmentation.revision,
            },
            segmentIds: [...lesionsBinding.segmentIds],
          },
        }
      : {}),
    planA: record.parameters.planB,
    planB: record.parameters.planA,
    persist: options?.persist ?? true,
    ...(options?.idempotencyKeyPrefix
      ? { idempotencyKeyPrefix: options.idempotencyKeyPrefix }
      : {}),
    ...(options?.measurementArtifactId
      ? { measurementArtifactId: options.measurementArtifactId }
      : {}),
    ...(options?.name ? { name: options.name } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  }
}

/**
 * Pure shared builder that remaps an existing `LiverRemnantAbRunRecord` to the
 * latest segmentation heads (`currentHeads`) for explicit non-destructive recompute.
 */
export function buildLiverRemnantRecomputeInput(
  record: LiverRemnantAbRunRecord,
  currentHeads: Readonly<Record<string, ArtifactRef>>,
  options?: LiverRemnantDerivedRunOptions & { readonly swapPlans?: boolean },
): LiverRemnantAbRunInput | null {
  const wholeBinding = record.roleBindings.find(
    (b) => b.roleId === "whole_liver",
  )
  if (!wholeBinding) return null
  const lesionsBinding = record.roleBindings.find((b) => b.roleId === "lesions")
  const hasSplitRefRoles = record.roleBindings.some(
    (b) =>
      b.roleId === "reference_remnant_a" || b.roleId === "reference_remnant_b",
  )
  const remappedPlanA = remapPlanSpecFromHeads(
    record.parameters.planA,
    currentHeads,
    hasSplitRefRoles ? "reference_remnant_a" : "reference_remnant",
  )
  const remappedPlanB = remapPlanSpecFromHeads(
    record.parameters.planB,
    currentHeads,
    hasSplitRefRoles ? "reference_remnant_b" : "reference_remnant",
  )
  const swapPlans = options?.swapPlans === true
  return {
    volumeRef: { id: record.volumeRef.id, revision: record.volumeRef.revision },
    wholeLiver: {
      segmentation: remapArtifactRefFromHeads(
        wholeBinding.segmentation,
        currentHeads,
        "whole_liver",
      ),
      segmentIds: [...wholeBinding.segmentIds],
    },
    ...(lesionsBinding && lesionsBinding.segmentIds.length > 0
      ? {
          lesions: {
            segmentation: remapArtifactRefFromHeads(
              lesionsBinding.segmentation,
              currentHeads,
              "lesions",
            ),
            segmentIds: [...lesionsBinding.segmentIds],
          },
        }
      : {}),
    planA: swapPlans ? remappedPlanB : remappedPlanA,
    planB: swapPlans ? remappedPlanA : remappedPlanB,
    persist: options?.persist ?? true,
    ...(options?.idempotencyKeyPrefix
      ? { idempotencyKeyPrefix: options.idempotencyKeyPrefix }
      : {}),
    ...(options?.measurementArtifactId
      ? { measurementArtifactId: options.measurementArtifactId }
      : {}),
    ...(options?.name ? { name: options.name } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  }
}

/**
 * Executes the flagship `liver.remnant-ab` specialty study module strictly through
 * public `@medical-spatial/sdk` (`ProjectClient`) operations, enforcing grid integrity,
 * lesion overlap deduplication, exact signed A/B delta symmetry, idempotent retries,
 * and Core persistence as an immutable `"derived-measurement"` artifact.
 */
export async function runLiverRemnantAb(
  project: ProjectClient,
  rawInput: LiverRemnantAbRunInput,
): Promise<LiverRemnantAbRunRecord> {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    throw makeInvalidArg("liver.remnant-ab run input must be an object.")
  }
  const { signal, ...serializableInput } = rawInput
  const parsed = LiverRemnantAbRunInputSchema.safeParse(serializableInput)
  if (!parsed.success) {
    throw makeInvalidArg(formatZodError(parsed.error))
  }

  const validated = parsed.data
  const volumeRef = normalizeArtifactRef(validated.volumeRef)
  const wholeLiver: LiverRemnantRoleBindingInput = {
    segmentation: normalizeArtifactRef(validated.wholeLiver.segmentation),
    segmentIds: dedupeSegmentIds(validated.wholeLiver.segmentIds),
  }

  let lesions: LiverRemnantRoleBindingInput | null = null
  if (validated.lesions && validated.lesions.segmentIds.length > 0) {
    lesions = {
      segmentation: normalizeArtifactRef(validated.lesions.segmentation),
      segmentIds: dedupeSegmentIds(validated.lesions.segmentIds),
    }
  }

  const planA = normalizePlanSpec(validated.planA)
  const planB = normalizePlanSpec(validated.planB)
  const roleBindings = buildRoleBindings({
    wholeLiver,
    lesions,
    planA,
    planB,
  })
  const explicitKeyPrefix = validated.idempotencyKeyPrefix
  const requestSignature = canonicalRequestSignature({
    volumeRef,
    roleBindings,
    parameters: { planA, planB },
  })

  // Idempotent retry fast-path: return the previously persisted record without creating a duplicate upload session
  if (explicitKeyPrefix && validated.persist !== false) {
    const existing = await findExistingPersistedRunByKeyPrefix({
      project,
      explicitKeyPrefix,
      expectedSignature: requestSignature,
      expectedMeasurementArtifactId: validated.measurementArtifactId,
      signal,
    })
    if (existing) {
      return existing
    }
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

  const keyPrefix = explicitKeyPrefix || `mod-liver-ab-${makeRunNonce()}`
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
      const splitRes = await awaitJobWithAbortCancel(splitHandle, signal)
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
      ...(explicitKeyPrefix ? { idempotencyKeyPrefix: explicitKeyPrefix } : {}),
    },
    createdAt: new Date().toISOString(),
  }

  if (validated.persist === false) {
    return baseRecord
  }

  // Re-check before staging an upload session to guard against concurrent retries with the same keyPrefix
  if (explicitKeyPrefix) {
    const raced = await findExistingPersistedRunByKeyPrefix({
      project,
      explicitKeyPrefix,
      expectedSignature: requestSignature,
      expectedMeasurementArtifactId: validated.measurementArtifactId,
      signal,
    })
    if (raced) {
      return raced
    }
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

  try {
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
        ...(validated.measurementArtifactId
          ? { measurementArtifactId: validated.measurementArtifactId }
          : {}),
      },
      name:
        validated.name ||
        `Liver Remnant A/B (${LIVER_REMNANT_AB_MODULE_ID})`,
      idempotencyKey: `${keyPrefix}:persist-run`,
      signal,
    })
    const submitRes = await awaitJobWithAbortCancel(submitHandle, signal)

    return {
      ...baseRecord,
      recordArtifactRef: {
        id: submitRes.data.publishedArtifact.id,
        revision: submitRes.data.publishedArtifact.revision,
      },
    }
  } catch (err) {
    if (
      explicitKeyPrefix &&
      err instanceof MedicalSpatialApiError &&
      err.code === "IDEMPOTENCY_CONFLICT"
    ) {
      const recovered = await findExistingPersistedRunByKeyPrefix({
        project,
        explicitKeyPrefix,
        expectedSignature: requestSignature,
        expectedMeasurementArtifactId: validated.measurementArtifactId,
        signal,
      })
      if (recovered) {
        return recovered
      }
    }
    throw err
  }
}
