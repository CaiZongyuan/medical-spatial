import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  type AnnotationPlane,
  type ApiError,
  type ApplyContourInput,
  ApplyContourInputSchema,
  type ApplyContourOutput,
  ApplyContourOutputSchema,
  type ApplyPatchInput,
  ApplyPatchInputSchema,
  type ApplyPatchOutput,
  ApplyPatchOutputSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  type AssetRef,
  type AuthPrincipal,
  type ContourAction,
  type DisplayLayerState,
  type ObjectFailureDiagnostic,
  type PartitionMode,
  type PartitionPolicy,
  type RegularGrid,
  type RoiPolygonConstraint,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  type SegmentPatchEntry,
  SegmentPatchEntrySchema,
  type SegmentationOverlapEntry,
  SegmentationPatchRecordSchema,
  SegmentationPayloadSchema,
  type SegmentationSegmentRecord,
  SegmentationSegmentRecordSchema,
  type UpdateSegmentSemanticsInput,
  UpdateSegmentSemanticsInputSchema,
  type UpdateSegmentSemanticsOutput,
  UpdateSegmentSemanticsOutputSchema,
  type Vec3,
  VectorContourAnnotationPayloadSchema,
  type WorkerAnnotationApplyContourData,
  type WorkerAnnotationOtherSegmentInput,
  type WorkerAnnotationTargetSegmentInput,
  type WorkerPatchItemInput,
  type WorkerSegmentationApplyPatchData,
  checkObservationWriteEligibility,
} from "@medical-spatial/contracts"
import {
  canonicalJsonStringify,
  sha256Bytes,
  sha256CanonicalJson,
} from "./canonical.js"
import {
  assertCommentGrantAuthorizedInAuthHook,
  resolveAndEnforceEditGrantScope,
} from "./comment-operations.js"
import { CoreStoreError } from "./errors.js"
import { buildAndPersistAutoPostWriteVerification } from "./obs-bundle-operations.js"
import type { OperationRegistry } from "./operation-registry.js"
import { stagingDirPath } from "./paths.js"
import {
  type SegReadMaskWorkerAdapter,
  loadPinnedSegmentationForProject,
} from "./seg-operations.js"
import type { StagedCasFileInput, WorkspaceStore } from "./store.js"

const GRID_MATRIX_TOLERANCE = 1e-5
const PYTHON_FLOAT_ARRAY_KEYS = new Set(["voxelToWorld"])

function formatPythonFloat(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError("Canonical JSON cannot encode non-finite numbers.")
  }
  const norm = Object.is(value, -0) ? 0 : value
  const str = String(norm)
  if (
    Number.isInteger(norm) &&
    !str.includes(".") &&
    !str.includes("e") &&
    !str.includes("E")
  ) {
    return `${str}.0`
  }
  return str
}

function stringifyPythonCanonicalJson(
  value: unknown,
  forceFloat = false,
): string {
  if (value === null || value === undefined) {
    return "null"
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false"
  }
  if (typeof value === "number") {
    if (forceFloat) {
      return formatPythonFloat(value)
    }
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON cannot encode non-finite numbers.")
    }
    return String(Object.is(value, -0) ? 0 : value)
  }
  if (typeof value === "string") {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stringifyPythonCanonicalJson(item, forceFloat)).join(",")}]`
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort()
    const entries = keys.map(
      (k) =>
        `${JSON.stringify(k)}:${stringifyPythonCanonicalJson(
          rec[k],
          PYTHON_FLOAT_ARRAY_KEYS.has(k),
        )}`,
    )
    return `{${entries.join(",")}}`
  }
  throw new TypeError(`Unsupported value type in canonical JSON: ${typeof value}`)
}

function sha256PythonCanonicalJson(value: unknown): string {
  return createHash("sha256")
    .update(stringifyPythonCanonicalJson(value), "utf8")
    .digest("hex")
}

export interface SegmentOpsApplyContourWorkerRequest {
  readonly regularGrid: RegularGrid
  readonly targetSegment: WorkerAnnotationTargetSegmentInput
  readonly mutexSegments: readonly WorkerAnnotationTargetSegmentInput[]
  readonly otherSegments: readonly WorkerAnnotationOtherSegmentInput[]
  readonly existingOverlapSummary: readonly SegmentationOverlapEntry[]
  readonly contour: {
    readonly commandId: string
    readonly action: ContourAction
    readonly plane: AnnotationPlane
    readonly sliceIndex: number
    readonly polygonLPS: readonly Vec3[]
    readonly normalLPS: Vec3
    readonly roiIjk?: [number, number, number, number, number, number]
    readonly roiPolygon?: RoiPolygonConstraint
    readonly partitionMode: PartitionMode
    readonly mutexSegmentIds: readonly string[]
    readonly authorizedSegmentIds?: readonly string[]
  }
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
}

export type SegmentOpsApplyContourWorkerResult =
  | { readonly ok: true; readonly result: WorkerAnnotationApplyContourData }
  | { readonly ok: false; readonly error: ApiError }

export interface SegmentOpsApplyPatchWorkerRequest {
  readonly regularGrid: RegularGrid
  readonly targetSegments: readonly WorkerAnnotationTargetSegmentInput[]
  readonly mutexSegments: readonly WorkerAnnotationTargetSegmentInput[]
  readonly otherSegments: readonly WorkerAnnotationOtherSegmentInput[]
  readonly existingOverlapSummary: readonly SegmentationOverlapEntry[]
  readonly patchRequest: {
    readonly commandId: string
    readonly patches: readonly WorkerPatchItemInput[]
    readonly roiIjk?: [number, number, number, number, number, number]
    readonly roiPolygon?: RoiPolygonConstraint
    readonly partitionMode: PartitionMode
    readonly mutexSegmentIds: readonly string[]
    readonly authorizedSegmentIds?: readonly string[]
    readonly isInverse?: boolean
  }
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
}

export type SegmentOpsApplyPatchWorkerResult =
  | { readonly ok: true; readonly result: WorkerSegmentationApplyPatchData }
  | { readonly ok: false; readonly error: ApiError }

export interface SegmentOpsWorkerAdapter {
  executeAnnotationApplyContour(
    request: SegmentOpsApplyContourWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SegmentOpsApplyContourWorkerResult>
  executeSegmentationApplyPatch(
    request: SegmentOpsApplyPatchWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SegmentOpsApplyPatchWorkerResult>
}

export interface SegmentOpsOperationsOptions {
  readonly segmentOpsWorkerAdapter?: SegmentOpsWorkerAdapter
  readonly segReadMaskWorkerAdapter?: SegReadMaskWorkerAdapter
}

function planeToAxis(plane: AnnotationPlane): 0 | 1 | 2 {
  if (plane === "axial") return 2
  if (plane === "coronal") return 1
  return 0
}

function makeObjDiag(
  segmentId: string,
  code: string,
  reason: string,
  message: string,
  details?: Record<string, unknown>,
): ObjectFailureDiagnostic {
  return {
    segmentId,
    code,
    reason,
    message,
    ...(details ? { details } : {}),
  }
}

function assertExpectedGridMatches(
  actual: RegularGrid,
  input: {
    expectedGrid?: RegularGrid
    expectedFrameId?: string
    expectedGridDigestSha256?: string
  },
  segmentIdForDiag: string,
): void {
  if (
    input.expectedFrameId !== undefined &&
    input.expectedFrameId !== actual.spatial.frameId
  ) {
    const msg = `Expected frameId "${input.expectedFrameId}" does not match target segmentation frameId "${actual.spatial.frameId}".`
    throw new CoreStoreError("SPATIAL_MISMATCH", msg, {
      details: {
        reason: "FRAME_ID_MISMATCH",
        expectedFrameId: input.expectedFrameId,
        actualFrameId: actual.spatial.frameId,
        failedObjects: [
          makeObjDiag(segmentIdForDiag, "SPATIAL_MISMATCH", "FRAME_ID_MISMATCH", msg),
        ],
      },
    })
  }

  if (input.expectedGridDigestSha256 !== undefined) {
    const actualDigest = sha256CanonicalJson(actual)
    if (actualDigest !== input.expectedGridDigestSha256) {
      const msg =
        "Expected RegularGrid digest does not match target segmentation grid."
      throw new CoreStoreError("SPATIAL_MISMATCH", msg, {
        details: {
          reason: "GRID_DIGEST_MISMATCH",
          expectedGridDigestSha256: input.expectedGridDigestSha256,
          actualGridDigestSha256: actualDigest,
          failedObjects: [
            makeObjDiag(segmentIdForDiag, "SPATIAL_MISMATCH", "GRID_DIGEST_MISMATCH", msg),
          ],
        },
      })
    }
  }

  if (input.expectedGrid !== undefined) {
    const exp = input.expectedGrid
    if (exp.spatial.frameId !== actual.spatial.frameId) {
      const msg = `Expected grid frameId "${exp.spatial.frameId}" does not match target segmentation frameId "${actual.spatial.frameId}".`
      throw new CoreStoreError("SPATIAL_MISMATCH", msg, {
        details: {
          reason: "EXPECTED_GRID_FRAME_MISMATCH",
          failedObjects: [
            makeObjDiag(
              segmentIdForDiag,
              "SPATIAL_MISMATCH",
              "EXPECTED_GRID_FRAME_MISMATCH",
              msg,
            ),
          ],
        },
      })
    }
    if (
      exp.dimensionsXYZ[0] !== actual.dimensionsXYZ[0] ||
      exp.dimensionsXYZ[1] !== actual.dimensionsXYZ[1] ||
      exp.dimensionsXYZ[2] !== actual.dimensionsXYZ[2]
    ) {
      const msg = `Expected grid dimensions [${exp.dimensionsXYZ.join(", ")}] do not match target segmentation [${actual.dimensionsXYZ.join(", ")}].`
      throw new CoreStoreError("SPATIAL_MISMATCH", msg, {
        details: {
          reason: "EXPECTED_GRID_DIMENSIONS_MISMATCH",
          failedObjects: [
            makeObjDiag(
              segmentIdForDiag,
              "SPATIAL_MISMATCH",
              "EXPECTED_GRID_DIMENSIONS_MISMATCH",
              msg,
            ),
          ],
        },
      })
    }
    if (exp.storageOrder !== actual.storageOrder) {
      const msg = `Expected grid storageOrder "${exp.storageOrder}" does not match target "${actual.storageOrder}".`
      throw new CoreStoreError("SPATIAL_MISMATCH", msg, {
        details: {
          reason: "EXPECTED_GRID_STORAGE_ORDER_MISMATCH",
          failedObjects: [
            makeObjDiag(
              segmentIdForDiag,
              "SPATIAL_MISMATCH",
              "EXPECTED_GRID_STORAGE_ORDER_MISMATCH",
              msg,
            ),
          ],
        },
      })
    }
    for (let i = 0; i < 16; i += 1) {
      if (
        Math.abs(exp.voxelToWorld[i] - actual.voxelToWorld[i]) >
        GRID_MATRIX_TOLERANCE
      ) {
        const msg =
          "Expected grid voxelToWorld affine matrix does not match target segmentation grid."
        throw new CoreStoreError("SPATIAL_MISMATCH", msg, {
          details: {
            reason: "EXPECTED_GRID_AFFINE_MISMATCH",
            matrixElementIndex: i,
            failedObjects: [
              makeObjDiag(
                segmentIdForDiag,
                "SPATIAL_MISMATCH",
                "EXPECTED_GRID_AFFINE_MISMATCH",
                msg,
              ),
            ],
          },
        })
      }
    }
  }
}

function getEffectiveAuthorizedSegments(
  principal: AuthPrincipal,
  inputAllowedSegments?: readonly string[],
): Set<string> | null {
  const principalAllowedRaw = (principal as { allowedSegments?: unknown })
    .allowedSegments
  const principalSet = Array.isArray(principalAllowedRaw)
    ? new Set(
        principalAllowedRaw.filter(
          (s): s is string => typeof s === "string" && s.trim().length > 0,
        ),
      )
    : null
  const inputSet =
    Array.isArray(inputAllowedSegments) && inputAllowedSegments.length > 0
      ? new Set(
          inputAllowedSegments.filter(
            (s): s is string => typeof s === "string" && s.trim().length > 0,
          ),
        )
      : null

  if (principalSet && inputSet) {
    return new Set([...principalSet].filter((s) => inputSet.has(s)))
  }
  return principalSet ?? inputSet
}

function assertSegmentsAuthorized(params: {
  readonly principal: AuthPrincipal
  readonly primarySegmentIds: readonly string[]
  readonly neighborSegmentIds: readonly string[]
  readonly inputAllowedSegmentIds?: readonly string[]
}): void {
  const effectiveAllowed = getEffectiveAuthorizedSegments(
    params.principal,
    params.inputAllowedSegmentIds,
  )
  if (effectiveAllowed === null) {
    return
  }

  const failedObjects: ObjectFailureDiagnostic[] = []
  const seen = new Set<string>()
  const primarySet = new Set(params.primarySegmentIds)

  for (const segId of params.primarySegmentIds) {
    if (seen.has(segId)) continue
    seen.add(segId)
    if (!effectiveAllowed.has(segId)) {
      failedObjects.push(
        makeObjDiag(
          segId,
          "PERMISSION_DENIED",
          "SEGMENT_NOT_AUTHORIZED",
          `Principal "${params.principal.actorId}" is not authorized to edit target segment "${segId}".`,
        ),
      )
    }
  }

  for (const segId of params.neighborSegmentIds) {
    if (seen.has(segId) || primarySet.has(segId)) continue
    seen.add(segId)
    if (!effectiveAllowed.has(segId)) {
      failedObjects.push(
        makeObjDiag(
          segId,
          "PERMISSION_DENIED",
          "UNAUTHORIZED_NEIGHBOR_SEGMENT",
          `Principal "${params.principal.actorId}" is not authorized to mutate mutually-exclusive neighbor segment "${segId}".`,
        ),
      )
    }
  }

  if (failedObjects.length > 0) {
    const primaryReason = failedObjects[0].reason
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      failedObjects[0].message,
      {
        details: {
          reason: primaryReason,
          failedObjects,
        },
        suggestions: [
          "Ensure the principal and allowedSegmentIds authorize every primary and mutually-exclusive neighbor segment.",
        ],
      },
    )
  }
}

function assertDraftProjectOwnedInAuthHook(params: {
  readonly workspaceId: string
  readonly projectId?: string
  readonly rawDraftId: unknown
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
}): void {
  if (params.projectId === undefined) return
  const parsedDraftId = SafeIdSchema.safeParse(params.rawDraftId)
  if (!parsedDraftId.success) return
  const store = params.resolveStore(params.workspaceId)
  const draft = store.getDraft(parsedDraftId.data)
  if (draft && draft.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${parsedDraftId.data}" does not belong to project "${params.projectId}".`,
      {
        details: {
          draftId: parsedDraftId.data,
          projectId: params.projectId,
        },
      },
    )
  }
}

function assertIntensitySourcesProjectOwnedInAuthHook(params: {
  readonly workspaceId: string
  readonly projectId?: string
  readonly rawRefs: readonly unknown[]
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
}): void {
  if (params.projectId === undefined) return
  let store: WorkspaceStore | null = null
  for (const rawRef of params.rawRefs) {
    if (rawRef === undefined || rawRef === null) continue
    const parsed = ArtifactRefSchema.safeParse(rawRef)
    if (!parsed.success) continue
    store ??= params.resolveStore(params.workspaceId)
    const rev = store.getRevision(parsed.data)
    if (rev && rev.projectId !== params.projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Intensity source ${parsed.data.id}@${parsed.data.revision} does not belong to project "${params.projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_INTENSITY_SOURCE",
            intensitySourceRef: parsed.data,
            projectId: params.projectId,
          },
        },
      )
    }
  }
}

function resolveMutexNeighborIdsInAuthHook(params: {
  readonly workspaceId: string
  readonly projectId?: string
  readonly rawDraftId: unknown
  readonly rawExpectedHead: unknown
  readonly rawPartitionPolicy: unknown
  readonly primaryIds: readonly string[]
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
}): string[] {
  if (
    params.rawPartitionPolicy === null ||
    typeof params.rawPartitionPolicy !== "object"
  ) {
    return []
  }
  const policy = params.rawPartitionPolicy as {
    mode?: unknown
    mutexSegmentIds?: unknown
    partitionGroup?: unknown
  }
  if (policy.mode !== "mutually-exclusive") {
    return []
  }

  const primarySet = new Set(params.primaryIds)
  const neighborSet = new Set<string>()
  if (Array.isArray(policy.mutexSegmentIds)) {
    for (const s of policy.mutexSegmentIds) {
      if (typeof s === "string" && s.trim().length > 0 && !primarySet.has(s.trim())) {
        neighborSet.add(s.trim())
      }
    }
  }

  if (
    typeof policy.partitionGroup === "string" &&
    policy.partitionGroup.trim().length > 0 &&
    params.projectId !== undefined
  ) {
    const groupName = policy.partitionGroup.trim()
    const parsedDraftId = SafeIdSchema.safeParse(params.rawDraftId)
    if (parsedDraftId.success) {
      const store = params.resolveStore(params.workspaceId)
      const draft = store.getDraft(parsedDraftId.data)
      if (draft && draft.projectId === params.projectId) {
        const parsedExpected = ArtifactRefSchema.safeParse(params.rawExpectedHead)
        const targetRef: ArtifactRef =
          parsedExpected.success && parsedExpected.data.id === draft.artifactId
            ? parsedExpected.data
            : draft.head
        const rev = store.getRevision(targetRef)
        if (rev && rev.projectId === params.projectId) {
          const rawSegments = (rev.payload as { segments?: unknown }).segments
          if (Array.isArray(rawSegments)) {
            for (const seg of rawSegments) {
              if (seg === null || typeof seg !== "object") continue
              const sRec = seg as { segmentId?: unknown; partitionGroup?: unknown }
              if (
                typeof sRec.segmentId === "string" &&
                typeof sRec.partitionGroup === "string" &&
                sRec.partitionGroup === groupName &&
                !primarySet.has(sRec.segmentId)
              ) {
                neighborSet.add(sRec.segmentId)
              }
            }
          }
        }
      }
    }
  }

  return [...neighborSet]
}

function resolveSegmentCheckpointDiskPath(
  store: WorkspaceStore,
  segment: SegmentationSegmentRecord,
): string | null {
  if (segment.checkpointIndex.empty) {
    return null
  }
  if (!segment.checkpointAssetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Non-empty segment "${segment.segmentId}" is missing checkpointAssetId.`,
      { details: { segmentId: segment.segmentId } },
    )
  }
  const info = store.getAssetDiskPath(segment.checkpointAssetId)
  if (!info || !existsSync(info.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Checkpoint asset "${segment.checkpointAssetId}" for segment "${segment.segmentId}" is missing from immutable storage.`,
      {
        details: {
          segmentId: segment.segmentId,
          assetId: segment.checkpointAssetId,
        },
      },
    )
  }
  return info.diskPath
}

function toWorkerTargetSegment(
  store: WorkspaceStore,
  seg: SegmentationSegmentRecord,
): WorkerAnnotationTargetSegmentInput {
  return {
    segmentId: seg.segmentId,
    segmentNumber: seg.segmentNumber,
    label: seg.label,
    ...(seg.description ? { description: seg.description } : {}),
    ...(seg.algorithmType ? { algorithmType: seg.algorithmType } : {}),
    ...(seg.algorithmName ? { algorithmName: seg.algorithmName } : {}),
    ...(seg.segmentedPropertyCategory
      ? { segmentedPropertyCategory: seg.segmentedPropertyCategory }
      : {}),
    ...(seg.segmentedPropertyType
      ? { segmentedPropertyType: seg.segmentedPropertyType }
      : {}),
    voxelCount: seg.voxelCount,
    sliceDigestsSha256: seg.sliceDigestsSha256,
    logicalMaskSha256: seg.logicalMaskSha256,
    objectDigestSha256: seg.objectDigestSha256,
    checkpointIndex: seg.checkpointIndex,
    checkpointPayloadPath: resolveSegmentCheckpointDiskPath(store, seg),
    referencedFrameCount: seg.referencedFrameCount,
    zeroFilledSliceCount: seg.zeroFilledSliceCount,
    sourceFrameCount: seg.sourceFrameCount,
    sourceSopReferences: seg.sourceSopReferences,
  }
}

function toWorkerOtherSegment(
  store: WorkspaceStore,
  seg: SegmentationSegmentRecord,
): WorkerAnnotationOtherSegmentInput {
  return {
    segmentId: seg.segmentId,
    segmentNumber: seg.segmentNumber,
    label: seg.label,
    voxelCount: seg.voxelCount,
    logicalMaskSha256: seg.logicalMaskSha256,
    objectDigestSha256: seg.objectDigestSha256,
    checkpointIndex: seg.checkpointIndex,
    checkpointPayloadPath: resolveSegmentCheckpointDiskPath(store, seg),
  }
}

function resolveMutexNeighbors(
  segments: readonly SegmentationSegmentRecord[],
  primaryIds: readonly string[],
  policy: PartitionPolicy,
): SegmentationSegmentRecord[] {
  if (policy.mode !== "mutually-exclusive") {
    return []
  }
  const primarySet = new Set(primaryIds)
  const segById = new Map(segments.map((s) => [s.segmentId, s]))
  const resolvedIds = new Set<string>()

  for (const id of policy.mutexSegmentIds ?? []) {
    if (!segById.has(id)) {
      const msg = `Mutually-exclusive neighbor segment "${id}" does not exist in segmentation.`
      throw new CoreStoreError("RESOURCE_NOT_FOUND", msg, {
        details: {
          reason: "SEGMENT_NOT_FOUND",
          segmentId: id,
          failedObjects: [
            makeObjDiag(id, "RESOURCE_NOT_FOUND", "SEGMENT_NOT_FOUND", msg),
          ],
        },
      })
    }
    if (!primarySet.has(id)) {
      resolvedIds.add(id)
    }
  }

  if (policy.partitionGroup) {
    for (const seg of segments) {
      const segGroup = (seg as { partitionGroup?: unknown }).partitionGroup
      if (
        typeof segGroup === "string" &&
        segGroup === policy.partitionGroup &&
        !primarySet.has(seg.segmentId)
      ) {
        resolvedIds.add(seg.segmentId)
      }
    }
  }

  return [...resolvedIds].map((id) => segById.get(id)!)
}

function loadOpenDraftAtExpectedHead(
  store: WorkspaceStore,
  projectId: string,
  draftId: string,
  expectedHead: ArtifactRef,
) {
  const draft = store.getDraft(draftId)
  if (!draft) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Draft "${draftId}" does not exist.`,
      { details: { draftId } },
    )
  }
  if (draft.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${draftId}" does not belong to project "${projectId}".`,
      { details: { draftId, projectId } },
    )
  }
  if (draft.status !== "open") {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft "${draft.draftId}" has status "${draft.status}" and is no longer open for edits.`,
      {
        details: {
          reason: "DRAFT_NOT_OPEN",
          draftId: draft.draftId,
          status: draft.status,
        },
      },
    )
  }
  if (
    draft.artifactId !== expectedHead.id ||
    draft.head.revision !== expectedHead.revision
  ) {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft "${draft.draftId}" head is ${draft.head.id}@${draft.head.revision}, expected ${expectedHead.id}@${expectedHead.revision}.`,
      {
        details: {
          reason: "STALE_DRAFT_HEAD",
          draftId: draft.draftId,
          artifactId: draft.artifactId,
          expectedRevision: expectedHead.revision,
          currentHeadRevision: draft.head.revision,
        },
        suggestions: [
          "Inspect the current draft head via draft.inspect and re-submit against the latest revision.",
        ],
      },
    )
  }
  return draft
}

function extractPatchEntriesFromRevision(
  store: WorkspaceStore,
  projectId: string,
  artifactId: string,
  revisionNumber: number,
): {
  readonly revisionRef: ArtifactRef
  readonly entries: readonly {
    readonly segmentId: string
    readonly bboxIjk: [number, number, number, number, number, number]
    readonly expectedBeforeDigestSha256: string
    readonly patchEncoding: "rle-xor" | "bitmap-xor"
    readonly patchAssetId: string
  }[]
} {
  const targetRef: ArtifactRef = { id: artifactId, revision: revisionNumber }
  const rev = store.getRevision(targetRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Source patch revision ${artifactId}@${revisionNumber} does not exist.`,
      { details: { artifactRef: targetRef } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Source patch revision ${artifactId}@${revisionNumber} does not belong to project "${projectId}".`,
      { details: { artifactRef: targetRef, projectId } },
    )
  }

  const payload = rev.payload as {
    segmentPatches?: unknown
    lastPatch?: unknown
  }

  const out: Array<{
    segmentId: string
    bboxIjk: [number, number, number, number, number, number]
    expectedBeforeDigestSha256: string
    patchEncoding: "rle-xor" | "bitmap-xor"
    patchAssetId: string
  }> = []

  if (Array.isArray(payload.segmentPatches) && payload.segmentPatches.length > 0) {
    for (const rawEntry of payload.segmentPatches) {
      const parsed = SegmentPatchEntrySchema.safeParse(rawEntry)
      if (!parsed.success || parsed.data.noChange) continue
      const entry = parsed.data
      if (!entry.bboxIjk || !entry.patchAssetRef) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Stored patch entry for segment "${entry.segmentId}" in revision ${artifactId}@${revisionNumber} is missing bboxIjk or patchAssetRef.`,
          {
            details: {
              segmentId: entry.segmentId,
              artifactRef: targetRef,
            },
          },
        )
      }
      out.push({
        segmentId: entry.segmentId,
        bboxIjk: entry.bboxIjk,
        expectedBeforeDigestSha256:
          entry.afterRegionDigestSha256 ?? entry.afterDigestSha256,
        patchEncoding: entry.encoding,
        patchAssetId: entry.patchAssetRef.assetId,
      })
    }
  } else if (payload.lastPatch !== undefined && payload.lastPatch !== null) {
    const parsed = SegmentationPatchRecordSchema.safeParse(payload.lastPatch)
    if (
      parsed.success &&
      !parsed.data.noChange &&
      parsed.data.bboxIjk &&
      parsed.data.patchAssetRef
    ) {
      out.push({
        segmentId: parsed.data.segmentId,
        bboxIjk: parsed.data.bboxIjk,
        expectedBeforeDigestSha256: parsed.data.afterDigestSha256,
        patchEncoding: parsed.data.encoding,
        patchAssetId: parsed.data.patchAssetRef.assetId,
      })
    }
  }

  if (out.length === 0) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Revision ${artifactId}@${revisionNumber} does not contain any reversible XOR segment patches.`,
      { details: { artifactRef: targetRef, reason: "NO_REVERSIBLE_PATCHES" } },
    )
  }

  return { revisionRef: targetRef, entries: out }
}

export function registerBuiltinSegmentOpsOperations(
  registry: OperationRegistry,
  options?: SegmentOpsOperationsOptions,
): OperationRegistry {
  // --- annotation.applyContour ---
  registry.register<ApplyContourInput, ApplyContourOutput>({
    id: "annotation.applyContour",
    version: "1.0.0",
    description:
      "Applies a closed vector contour (fill, erase, scissors-keep-inside, scissors-cut-inside) on an orthogonal slice with optional mutually-exclusive partition linkage committed atomically in one revision and linked vector annotation provenance.",
    inputSchema: ApplyContourInputSchema,
    outputSchema: ApplyContourOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        segmentId?: unknown
        allowedSegmentIds?: unknown
        draftId?: unknown
        expectedHead?: unknown
        partitionPolicy?: unknown
        displayState?: { intensitySourceRef?: unknown }
        commentGrantId?: unknown
      }
      assertDraftProjectOwnedInAuthHook({
        workspaceId,
        projectId,
        rawDraftId: rawObj.draftId,
        resolveStore,
      })
      assertIntensitySourcesProjectOwnedInAuthHook({
        workspaceId,
        projectId,
        rawRefs: [rawObj.displayState?.intensitySourceRef],
        resolveStore,
      })
      const primaryIds =
        typeof rawObj.segmentId === "string" && rawObj.segmentId.trim().length > 0
          ? [rawObj.segmentId.trim()]
          : []
      const neighborIds = resolveMutexNeighborIdsInAuthHook({
        workspaceId,
        projectId,
        rawDraftId: rawObj.draftId,
        rawExpectedHead: rawObj.expectedHead,
        rawPartitionPolicy: rawObj.partitionPolicy,
        primaryIds,
        resolveStore,
      })
      const allowedList = Array.isArray(rawObj.allowedSegmentIds)
        ? rawObj.allowedSegmentIds.filter((s): s is string => typeof s === "string")
        : undefined
      if (primaryIds.length > 0 || neighborIds.length > 0) {
        assertSegmentsAuthorized({
          principal,
          primarySegmentIds: primaryIds,
          neighborSegmentIds: neighborIds,
          inputAllowedSegmentIds: allowedList,
        })
      }
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "annotation.applyContour",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
        rawDraftId: rawObj.draftId,
        targetSegmentIds: [...primaryIds, ...neighborIds],
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "annotation.applyContour" requires a projectId.',
          { details: { operationId: "annotation.applyContour", field: "projectId" } },
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "annotation.applyContour" requires an idempotencyKey.',
          {
            details: {
              operationId: "annotation.applyContour",
              field: "idempotencyKey",
            },
          },
        )
      }
      if (!options?.segmentOpsWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker segment-ops adapter is not configured for annotation.applyContour.",
          { retryable: true },
        )
      }

      const projectId = ctx.projectId
      const actorId = ctx.principal.actorId
      const idempotencyKey = ctx.idempotencyKey
      const partitionPolicy: PartitionPolicy = input.partitionPolicy ?? {
        mode: "allow-overlap",
      }
      const displayState: DisplayLayerState | null = input.displayState ?? null

      // 1. Validate draft & expectedHead
      const draft = loadOpenDraftAtExpectedHead(
        ctx.store,
        projectId,
        input.draftId,
        input.expectedHead,
      )

      // 2. Load pinned segmentation at expectedHead & verify expected grid
      const { revision: headRev, segPayload } =
        loadPinnedSegmentationForProject(ctx.store, projectId, input.expectedHead)
      const grid = segPayload.regularGrid
      assertExpectedGridMatches(grid, input, input.segmentId)

      // 3. Validate primary segment existence & resolve mutex neighbors (including partitionGroup)
      const targetSegment = segPayload.segments.find(
        (s) => s.segmentId === input.segmentId,
      )
      if (!targetSegment) {
        const msg = `Segment "${input.segmentId}" does not exist in segmentation ${input.expectedHead.id}@${input.expectedHead.revision}.`
        throw new CoreStoreError("RESOURCE_NOT_FOUND", msg, {
          details: {
            reason: "SEGMENT_NOT_FOUND",
            segmentId: input.segmentId,
            failedObjects: [
              makeObjDiag(input.segmentId, "RESOURCE_NOT_FOUND", "SEGMENT_NOT_FOUND", msg),
            ],
          },
        })
      }

      const mutexSegments = resolveMutexNeighbors(
        segPayload.segments,
        [targetSegment.segmentId],
        partitionPolicy,
      )
      const mutexSegmentIds = mutexSegments.map((s) => s.segmentId)

      // Re-verify authorization on primary + ALL resolved mutex neighbors (including partitionGroup members!)
      assertSegmentsAuthorized({
        principal: ctx.principal,
        primarySegmentIds: [targetSegment.segmentId],
        neighborSegmentIds: mutexSegmentIds,
        inputAllowedSegmentIds: input.allowedSegmentIds,
      })

      // MS-40 AC2: Reject ineligible observation grounding on precise contour edits
      if (input.observation !== undefined) {
        const eligibility = checkObservationWriteEligibility(input.observation)
        if (!eligibility.ok) {
          throw new CoreStoreError(eligibility.code, eligibility.message, {
            details: eligibility.details,
            suggestions: [
              "Request a native-resolution, non-missing-frame image.crop before applying precise contour edits.",
            ],
          })
        }
      }

      // Quick vertex-count pre-check with structured per-object diagnostic
      if (input.polygonLPS.length < 3) {
        const msg = `Closed polygon requires at least 3 distinct vertices (received ${input.polygonLPS.length}).`
        throw new CoreStoreError("INVALID_ARGUMENT", msg, {
          details: {
            reason: "TOO_FEW_VERTICES",
            vertexCount: input.polygonLPS.length,
            failedObjects: [
              makeObjDiag(input.segmentId, "INVALID_ARGUMENT", "TOO_FEW_VERTICES", msg),
            ],
          },
        })
      }

      // Validate roiIjk against grid bounds before invoking Worker
      if (input.roiIjk !== undefined) {
        const [nx, ny, nz] = grid.dimensionsXYZ
        const [rx0, rx1, ry0, ry1, rz0, rz1] = input.roiIjk
        if (
          rx0 < 0 ||
          rx1 > nx ||
          ry0 < 0 ||
          ry1 > ny ||
          rz0 < 0 ||
          rz1 > nz
        ) {
          const msg = `Authorized roiIjk [${input.roiIjk.join(", ")}] exceeds grid bounds [${nx}, ${ny}, ${nz}].`
          throw new CoreStoreError("INVALID_ARGUMENT", msg, {
            details: {
              reason: "INVALID_ROI_BOUNDS",
              roiIjk: input.roiIjk,
              dimensionsXYZ: grid.dimensionsXYZ,
              failedObjects: [
                makeObjDiag(input.segmentId, "INVALID_ARGUMENT", "INVALID_ROI_BOUNDS", msg),
              ],
            },
          })
        }
        const axis = planeToAxis(input.plane)
        const axisRange: [number, number] =
          axis === 0 ? [rx0, rx1] : axis === 1 ? [ry0, ry1] : [rz0, rz1]
        if (input.sliceIndex < axisRange[0] || input.sliceIndex >= axisRange[1]) {
          const msg = `Contour sliceIndex ${input.sliceIndex} on ${input.plane} plane falls outside authorized roiIjk.`
          throw new CoreStoreError("PERMISSION_DENIED", msg, {
            details: {
              reason: "STROKE_OUT_OF_ROI",
              plane: input.plane,
              sliceIndex: input.sliceIndex,
              roiIjk: input.roiIjk,
              failedObjects: [
                makeObjDiag(input.segmentId, "PERMISSION_DENIED", "STROKE_OUT_OF_ROI", msg),
              ],
            },
          })
        }
      }

      // 4. Dispatch to Python Spatial Worker
      const commandId =
        input.commandId ?? `cmd-${randomUUID().replaceAll("-", "").slice(0, 14)}`
      const stagingOpId = `contour-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const stagingDir = stagingDirPath(ctx.store.paths.rootDir, stagingOpId)
      mkdirSync(stagingDir, { recursive: true })

      const loadedSet = new Set([targetSegment.segmentId, ...mutexSegmentIds])
      const otherSegmentsWorker = segPayload.segments
        .filter((s) => !loadedSet.has(s.segmentId))
        .map((s) => toWorkerOtherSegment(ctx.store, s))

      const grantScope = resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "annotation.applyContour",
        inputCommentGrantId: input.commentGrantId,
        draftCommentGrantId: draft.commentGrantId,
        targetArtifactId: draft.artifactId,
        inputAllowedSegmentIds: input.allowedSegmentIds,
        inputRoiIjk: input.roiIjk,
        targetSegmentIds: [targetSegment.segmentId, ...mutexSegmentIds],
      })
      const effectiveRoiIjk = grantScope ? grantScope.effectiveRoiIjk : input.roiIjk
      const effectiveRoiPolygon = grantScope?.effectiveRoiPolygon ?? null
      const effectiveAuth = grantScope
        ? new Set(grantScope.effectiveAllowedSegments)
        : getEffectiveAuthorizedSegments(ctx.principal, input.allowedSegmentIds)

      let workerRes: SegmentOpsApplyContourWorkerResult
      try {
        workerRes =
          await options.segmentOpsWorkerAdapter.executeAnnotationApplyContour(
            {
              regularGrid: grid,
              targetSegment: toWorkerTargetSegment(ctx.store, targetSegment),
              mutexSegments: mutexSegments.map((s) =>
                toWorkerTargetSegment(ctx.store, s),
              ),
              otherSegments: otherSegmentsWorker,
              existingOverlapSummary: segPayload.overlapSummary,
              contour: {
                commandId,
                action: input.action,
                plane: input.plane,
                sliceIndex: input.sliceIndex,
                polygonLPS: input.polygonLPS,
                normalLPS: input.normalLPS,
                ...(effectiveRoiIjk ? { roiIjk: effectiveRoiIjk } : {}),
                ...(effectiveRoiPolygon
                  ? { roiPolygon: effectiveRoiPolygon }
                  : {}),
                partitionMode: partitionPolicy.mode,
                mutexSegmentIds,
                ...(effectiveAuth
                  ? { authorizedSegmentIds: [...effectiveAuth] }
                  : {}),
              },
              outputDir: stagingDir,
              allowedInputRoot: ctx.store.paths.assetsRootDir,
              allowedOutputRoot: stagingDir,
            },
            { signal: ctx.signal },
          )
      } catch (err) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        throw err
      }

      if (!workerRes.ok) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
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

      const wr = workerRes.result
      const approvedHead = ctx.store.getApprovedHead(draft.artifactId)

      // 5a. Clean NO-OP contour: record receipt without advancing draft head
      if (wr.noChange) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }

        const recorded = ctx.store.recordDraftNoOpReceipt({
          projectId,
          draftId: draft.draftId,
          expectedHead: input.expectedHead,
          actorId,
          operationName: "annotation.applyContour",
          operationVersion: "1.0.0",
          idempotencyKey,
          inputHash: ctx.inputHash,
          buildOutput: (committedAt) => {
            const entries: SegmentPatchEntry[] = wr.segmentUpdates.map((u) =>
              SegmentPatchEntrySchema.parse({
                schemaVersion: SCHEMA_VERSION,
                commandId,
                draftId: draft.draftId,
                segmentId: u.segmentId,
                segmentNumber: u.segmentNumber,
                label: u.label,
                role: u.role,
                operation: u.operation,
                plane: input.plane,
                sliceIndex: input.sliceIndex,
                sourceRevision: input.expectedHead,
                resultingRevision: input.expectedHead,
                bboxIjk: null,
                beforeDigestSha256: u.beforeDigestSha256,
                afterDigestSha256: u.afterDigestSha256,
                beforeRegionDigestSha256: null,
                afterRegionDigestSha256: null,
                beforeObjectDigestSha256: u.beforeObjectDigestSha256,
                afterObjectDigestSha256: u.afterObjectDigestSha256,
                changedSlices: [],
                recomputedSlices: [],
                encoding: u.encoding,
                patchByteLength: 0,
                rleXorByteLength: 0,
                bitmapXorByteLength: 0,
                patchAssetRef: null,
                addedVoxels: 0,
                removedVoxels: 0,
                netDeltaVoxels: 0,
                voxelCountBefore: u.voxelCountBefore,
                voxelCountAfter: u.voxelCountAfter,
                noChange: true,
                roiIjk: input.roiIjk ?? null,
                actorId,
                createdAt: committedAt,
              }),
            )

            const output = ApplyContourOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              draftId: draft.draftId,
              commandId,
              authorId: actorId,
              changed: false,
              noChange: true,
              previousHead: input.expectedHead,
              head: input.expectedHead,
              approvedHead,
              segmentId: targetSegment.segmentId,
              action: input.action,
              plane: input.plane,
              sliceIndex: input.sliceIndex,
              areaMm2: wr.areaMm2,
              perimeterMm: wr.perimeterMm,
              partitionPolicy,
              displayState,
              vectorAnnotationRef: null,
              vectorAnnotationAssetRef: null,
              affectedSegmentIds: [],
              segmentPatches: entries,
              overlapSummary: wr.overlapSummary,
              contentDigestSha256: wr.contentDigestSha256,
              segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
              sources: headRev.sources,
              recomputedSlices: [],
              regularGrid: grid,
            })

            return {
              output: output as Record<string, unknown>,
              eventPayload: {
                draftId: draft.draftId,
                commandId,
                segmentId: targetSegment.segmentId,
                action: input.action,
                noChange: true,
                head: input.expectedHead,
              },
            }
          },
        })

        return {
          kind: "sync-with-receipt",
          output: ApplyContourOutputSchema.parse(recorded.output),
          receipt: recorded.receipt,
          replayed: recorded.replayed,
        }
      }

      // 5b. Stage all changed segment patches + checkpoints (+ optional immutable vector contour JSON asset)
      const stagedFiles: StagedCasFileInput[] = []
      const replacedRoles = new Set<string>()
      const updateBySegId = new Map(wr.segmentUpdates.map((u) => [u.segmentId, u]))

      for (const u of wr.segmentUpdates) {
        if (!u.changed) continue
        replacedRoles.add(`mask-checkpoint.${u.segmentId}`)
        replacedRoles.add(`mask-patch.${u.segmentId}`)

        if (u.stagedPatchFileName && u.patchFileSha256 && u.patchByteLength > 0) {
          stagedFiles.push({
            key: `patch-${u.segmentId}`,
            sourcePath: resolve(stagingDir, u.stagedPatchFileName),
            expectedSha256: u.patchFileSha256,
            expectedByteLength: u.patchByteLength,
            mediaType: "application/octet-stream",
            role: `mask-patch.${u.segmentId}`,
            moveSource: true,
          })
        }
        if (
          u.updatedSegment.stagedCheckpointFileName !== null &&
          u.updatedSegment.checkpointFileSha256 !== null &&
          u.updatedSegment.checkpointFileByteLength > 0
        ) {
          stagedFiles.push({
            key: `ckpt-${u.segmentId}`,
            sourcePath: resolve(
              stagingDir,
              u.updatedSegment.stagedCheckpointFileName,
            ),
            expectedSha256: u.updatedSegment.checkpointFileSha256,
            expectedByteLength: u.updatedSegment.checkpointFileByteLength,
            mediaType: "application/octet-stream",
            role: `mask-checkpoint.${u.segmentId}`,
            moveSource: true,
          })
        }
      }

      const preserveVector = input.preserveVectorAnnotation !== false
      const vectorAssetKey = "vector-contour-json"
      if (preserveVector) {
        const vectorDoc = {
          schemaVersion: SCHEMA_VERSION,
          annotationType: "closed-contour",
          draftId: draft.draftId,
          commandId,
          segmentId: targetSegment.segmentId,
          action: input.action,
          plane: input.plane,
          sliceIndex: input.sliceIndex,
          polygonLPS: input.polygonLPS,
          normalLPS: input.normalLPS,
          areaMm2: wr.areaMm2,
          perimeterMm: wr.perimeterMm,
          partitionPolicy,
        }
        const vectorBytes = Buffer.from(canonicalJsonStringify(vectorDoc), "utf8")
        const vectorPath = resolve(stagingDir, "vector-contour.json")
        writeFileSync(vectorPath, vectorBytes)
        stagedFiles.push({
          key: vectorAssetKey,
          sourcePath: vectorPath,
          expectedSha256: sha256Bytes(vectorBytes),
          expectedByteLength: vectorBytes.byteLength,
          mediaType: "application/json",
          role: "vector-contour",
          moveSource: true,
        })
      }

      const inheritedAssetBindings = headRev.assetBindings
        .filter((b) => !replacedRoles.has(b.role))
        .map((b) => ({
          role: b.role,
          assetId: b.asset.assetId,
          mediaType: b.asset.mediaType,
        }))

      const sourceEdges: Array<{ ref: ArtifactRef; relation: string }> = [
        { ref: segPayload.targetVolume, relation: "derived-from" },
        { ref: input.expectedHead, relation: "edited-from" },
      ]

      const committed = ctx.store.commitDraftRevision({
        projectId,
        draftId: draft.draftId,
        expectedHead: input.expectedHead,
        actorId,
        operationName: "annotation.applyContour",
        operationVersion: "1.0.0",
        idempotencyKey,
        inputHash: ctx.inputHash,
        stagingOpId,
        stagedFiles,
        inheritedAssetBindings,
        sources: sourceEdges,
        spatial: headRev.spatial ?? grid.spatial,
        artifactName: headRev.name,
        eventType: "draft.contour.applied",
        ...(preserveVector
          ? {
              companionAnnotation: {
                name:
                  input.annotationName ??
                  `Contour ${input.action} (${targetSegment.label}, ${input.plane} #${input.sliceIndex})`,
                spatial: headRev.spatial ?? grid.spatial,
                assetKey: vectorAssetKey,
                relation: "derived-from-annotation",
                sources: [
                  { ref: segPayload.targetVolume, relation: "anchored-to" },
                  { ref: input.expectedHead, relation: "drawn-on" },
                ],
                buildPayload: ({ resultingRevision, committedAt }) =>
                  VectorContourAnnotationPayloadSchema.parse({
                    schemaVersion: SCHEMA_VERSION,
                    kind: "annotation",
                    annotationType: "closed-contour",
                    draftId: draft.draftId,
                    commandId,
                    targetVolume: segPayload.targetVolume,
                    targetSegmentation: input.expectedHead,
                    resultingSegmentation: resultingRevision,
                    segmentId: targetSegment.segmentId,
                    action: input.action,
                    plane: input.plane,
                    sliceIndex: input.sliceIndex,
                    polygonLPS: input.polygonLPS,
                    normalLPS: input.normalLPS,
                    areaMm2: wr.areaMm2,
                    perimeterMm: wr.perimeterMm,
                    partitionPolicy,
                    displayState,
                    regularGrid: grid,
                    actorId,
                    createdAt: committedAt,
                  }) as Record<string, unknown>,
              },
            }
          : {}),
        buildRevisionPayloadAndOutput: ({
          resultingRevision,
          assetsByKey,
          committedAt,
          companionAnnotationRef,
        }) => {
          const vectorAnnotationAssetRef: AssetRef | null = preserveVector
            ? (assetsByKey[vectorAssetKey] ?? null)
            : null

          const patchEntries: SegmentPatchEntry[] = wr.segmentUpdates
            .filter((u) => u.changed)
            .map((u) =>
              SegmentPatchEntrySchema.parse({
                schemaVersion: SCHEMA_VERSION,
                commandId,
                draftId: draft.draftId,
                segmentId: u.segmentId,
                segmentNumber: u.segmentNumber,
                label: u.label,
                role: u.role,
                operation: u.operation,
                plane: input.plane,
                sliceIndex: input.sliceIndex,
                sourceRevision: input.expectedHead,
                resultingRevision,
                bboxIjk: u.patchBboxIjk,
                beforeDigestSha256: u.beforeDigestSha256,
                afterDigestSha256: u.afterDigestSha256,
                beforeRegionDigestSha256: u.beforeRegionDigestSha256,
                afterRegionDigestSha256: u.afterRegionDigestSha256,
                beforeObjectDigestSha256: u.beforeObjectDigestSha256,
                afterObjectDigestSha256: u.afterObjectDigestSha256,
                changedSlices: u.changedSlices,
                recomputedSlices: u.recomputedSlices,
                encoding: u.encoding,
                patchByteLength: u.patchByteLength,
                rleXorByteLength: u.rleXorByteLength,
                bitmapXorByteLength: u.bitmapXorByteLength,
                patchAssetRef: assetsByKey[`patch-${u.segmentId}`] ?? null,
                addedVoxels: u.addedVoxels,
                removedVoxels: u.removedVoxels,
                netDeltaVoxels: u.netDeltaVoxels,
                voxelCountBefore: u.voxelCountBefore,
                voxelCountAfter: u.voxelCountAfter,
                noChange: false,
                roiIjk: input.roiIjk ?? null,
                actorId,
                createdAt: committedAt,
              }),
            )

          const updatedSegments: SegmentationSegmentRecord[] =
            segPayload.segments.map((seg) => {
              const upd = updateBySegId.get(seg.segmentId)
              if (!upd || !upd.changed) {
                return seg
              }
              const newCkptAsset: AssetRef | null =
                assetsByKey[`ckpt-${seg.segmentId}`] ?? null
              return SegmentationSegmentRecordSchema.parse({
                ...seg,
                voxelCount: upd.voxelCountAfter,
                volumeMm3: upd.volumeMm3After,
                volumeMl: upd.volumeMlAfter,
                bboxIjk: upd.updatedSegment.bboxIjk,
                nonEmptySlices: upd.updatedSegment.nonEmptySlices,
                nonEmptySliceCount: upd.updatedSegment.nonEmptySliceCount,
                sliceDigestsSha256: upd.updatedSegment.sliceDigestsSha256,
                logicalMaskSha256: upd.updatedSegment.logicalMaskSha256,
                objectDigestSha256: upd.updatedSegment.objectDigestSha256,
                checkpointAssetId: newCkptAsset?.assetId ?? null,
                checkpointAsset: newCkptAsset,
                checkpointIndex: upd.updatedSegment.checkpointIndex,
              })
            })

          const sourcesOut: ArtifactRef[] = [
            segPayload.targetVolume,
            input.expectedHead,
            ...(companionAnnotationRef ? [companionAnnotationRef] : []),
          ]

          const newPayload = SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            sourceFormat: segPayload.sourceFormat,
            targetVolume: segPayload.targetVolume,
            grid,
            regularGrid: grid,
            overlapPolicy: "allow-overlap",
            approvedHead,
            referenceStatus:
              approvedHead !== null ? "approved" : "unapproved-reference",
            sourceSeg: segPayload.sourceSeg,
            ...(segPayload.sourceNifti
              ? { sourceNifti: segPayload.sourceNifti }
              : {}),
            segmentCount: updatedSegments.length,
            segments: updatedSegments,
            overlapSummary: wr.overlapSummary,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            draftId: draft.draftId,
            lastOperation: "annotation.applyContour",
            partitionPolicy,
            ...(displayState ? { displayState } : {}),
            ...(companionAnnotationRef
              ? { vectorAnnotationRef: companionAnnotationRef }
              : {}),
            segmentPatches: patchEntries,
          })

          const output = ApplyContourOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            draftId: draft.draftId,
            commandId,
            authorId: actorId,
            changed: true,
            noChange: false,
            previousHead: input.expectedHead,
            head: resultingRevision,
            approvedHead,
            segmentId: targetSegment.segmentId,
            action: input.action,
            plane: input.plane,
            sliceIndex: input.sliceIndex,
            areaMm2: wr.areaMm2,
            perimeterMm: wr.perimeterMm,
            partitionPolicy,
            displayState,
            vectorAnnotationRef: companionAnnotationRef,
            vectorAnnotationAssetRef,
            affectedSegmentIds: wr.affectedSegmentIds,
            segmentPatches: patchEntries,
            overlapSummary: wr.overlapSummary,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            sources: sourcesOut,
            recomputedSlices: wr.recomputedSlices,
            regularGrid: grid,
          })

          return {
            payload: newPayload as Record<string, unknown>,
            output: output as Record<string, unknown>,
            eventPayload: {
              draftId: draft.draftId,
              commandId,
              segmentId: targetSegment.segmentId,
              action: input.action,
              partitionMode: partitionPolicy.mode,
              affectedSegmentIds: wr.affectedSegmentIds,
              vectorAnnotationRef: companionAnnotationRef,
              previousHead: input.expectedHead,
              head: resultingRevision,
            },
          }
        },
      })

      const parsedContourOutput = ApplyContourOutputSchema.parse(
        committed.output,
      )
      const contourVer = committed.replayed
        ? ctx.store.getLatestVerificationBundleForDraftCandidate(
            draft.draftId,
            parsedContourOutput.head,
          )?.evidence
        : buildAndPersistAutoPostWriteVerification({
            store: ctx.store,
            projectId,
            draftId: draft.draftId,
            baseline: draft.baseApproved ?? draft.base,
            candidate: parsedContourOutput.head,
            volume: segPayload.targetVolume,
            plane: input.plane,
            sliceIndex: input.sliceIndex,
            addedVoxels: parsedContourOutput.segmentPatches.reduce(
              (acc, p) => acc + p.addedVoxels,
              0,
            ),
            removedVoxels: parsedContourOutput.segmentPatches.reduce(
              (acc, p) => acc + p.removedVoxels,
              0,
            ),
            changedSlices: parsedContourOutput.recomputedSlices,
            changedSegmentIds: parsedContourOutput.affectedSegmentIds,
            changedBboxIjk: parsedContourOutput.segmentPatches.reduce<
              [number, number, number, number, number, number] | null
            >((acc, p) => {
              if (!p.bboxIjk) return acc
              if (!acc) return [...p.bboxIjk]
              return [
                Math.min(acc[0], p.bboxIjk[0]),
                Math.max(acc[1], p.bboxIjk[1]),
                Math.min(acc[2], p.bboxIjk[2]),
                Math.max(acc[3], p.bboxIjk[3]),
                Math.min(acc[4], p.bboxIjk[4]),
                Math.max(acc[5], p.bboxIjk[5]),
              ]
            }, null),
            roiIjk: effectiveRoiIjk ?? null,
            allowedSegmentIds: input.allowedSegmentIds ?? null,
          })

      return {
        kind: "sync-with-receipt",
        output: ApplyContourOutputSchema.parse({
          ...parsedContourOutput,
          ...(contourVer ? { verificationEvidence: contourVer } : {}),
        }),
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  // --- segmentation.applyPatch ---
  registry.register<ApplyPatchInput, ApplyPatchOutput>({
    id: "segmentation.applyPatch",
    version: "1.0.0",
    description:
      "Applies one or more local binary XOR patches (or atomically inverts a prior single/multi-object patch revision) with strict pre-value digest/bitmap verification and zero partial success.",
    inputSchema: ApplyPatchInputSchema,
    outputSchema: ApplyPatchOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        segmentId?: unknown
        segmentPatches?: unknown
        inverseOfPatchRevision?: unknown
        allowedSegmentIds?: unknown
        draftId?: unknown
        expectedHead?: unknown
        partitionPolicy?: unknown
        displayState?: { intensitySourceRef?: unknown }
        commentGrantId?: unknown
      }
      assertDraftProjectOwnedInAuthHook({
        workspaceId,
        projectId,
        rawDraftId: rawObj.draftId,
        resolveStore,
      })
      assertIntensitySourcesProjectOwnedInAuthHook({
        workspaceId,
        projectId,
        rawRefs: [rawObj.displayState?.intensitySourceRef],
        resolveStore,
      })

      const primaryIds: string[] = []
      if (typeof rawObj.segmentId === "string" && rawObj.segmentId.trim().length > 0) {
        primaryIds.push(rawObj.segmentId.trim())
      }
      if (Array.isArray(rawObj.segmentPatches)) {
        for (const item of rawObj.segmentPatches) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { segmentId?: unknown }).segmentId === "string"
          ) {
            primaryIds.push((item as { segmentId: string }).segmentId.trim())
          }
        }
      }
      if (
        typeof rawObj.inverseOfPatchRevision === "number" &&
        Number.isInteger(rawObj.inverseOfPatchRevision) &&
        projectId !== undefined
      ) {
        const parsedDraftId = SafeIdSchema.safeParse(rawObj.draftId)
        if (parsedDraftId.success) {
          const store = resolveStore(workspaceId)
          const draft = store.getDraft(parsedDraftId.data)
          if (draft && draft.projectId === projectId) {
            const rev = store.getRevision({
              id: draft.artifactId,
              revision: rawObj.inverseOfPatchRevision,
            })
            if (rev && rev.projectId === projectId) {
              const p = rev.payload as {
                segmentPatches?: unknown
                lastPatch?: { segmentId?: unknown }
              }
              if (Array.isArray(p.segmentPatches)) {
                for (const entry of p.segmentPatches) {
                  if (
                    entry &&
                    typeof entry === "object" &&
                    typeof (entry as { segmentId?: unknown }).segmentId === "string"
                  ) {
                    primaryIds.push((entry as { segmentId: string }).segmentId)
                  }
                }
              } else if (typeof p.lastPatch?.segmentId === "string") {
                primaryIds.push(p.lastPatch.segmentId)
              }
            }
          }
        }
      }

      const neighborIds = resolveMutexNeighborIdsInAuthHook({
        workspaceId,
        projectId,
        rawDraftId: rawObj.draftId,
        rawExpectedHead: rawObj.expectedHead,
        rawPartitionPolicy: rawObj.partitionPolicy,
        primaryIds,
        resolveStore,
      })
      const allowedList = Array.isArray(rawObj.allowedSegmentIds)
        ? rawObj.allowedSegmentIds.filter((s): s is string => typeof s === "string")
        : undefined
      if (primaryIds.length > 0 || neighborIds.length > 0) {
        assertSegmentsAuthorized({
          principal,
          primarySegmentIds: primaryIds,
          neighborSegmentIds: neighborIds,
          inputAllowedSegmentIds: allowedList,
        })
      }
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "segmentation.applyPatch",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
        rawDraftId: rawObj.draftId,
        targetSegmentIds: [...primaryIds, ...neighborIds],
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "segmentation.applyPatch" requires a projectId.',
          { details: { operationId: "segmentation.applyPatch", field: "projectId" } },
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "segmentation.applyPatch" requires an idempotencyKey.',
          {
            details: {
              operationId: "segmentation.applyPatch",
              field: "idempotencyKey",
            },
          },
        )
      }
      if (!options?.segmentOpsWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker segment-ops adapter is not configured for segmentation.applyPatch.",
          { retryable: true },
        )
      }

      const projectId = ctx.projectId
      const actorId = ctx.principal.actorId
      const idempotencyKey = ctx.idempotencyKey
      const partitionPolicy: PartitionPolicy = input.partitionPolicy ?? {
        mode: "allow-overlap",
      }
      const displayState: DisplayLayerState | null = input.displayState ?? null

      // 1. Validate draft & expectedHead
      const draft = loadOpenDraftAtExpectedHead(
        ctx.store,
        projectId,
        input.draftId,
        input.expectedHead,
      )

      // 2. Load pinned segmentation at expectedHead
      const { revision: headRev, segPayload } =
        loadPinnedSegmentationForProject(ctx.store, projectId, input.expectedHead)
      const grid = segPayload.regularGrid
      const segById = new Map(segPayload.segments.map((s) => [s.segmentId, s]))

      // MS-40 AC2: Reject ineligible observation grounding on precise patch edits
      if (input.observation !== undefined) {
        const eligibility = checkObservationWriteEligibility(input.observation)
        if (!eligibility.ok) {
          throw new CoreStoreError(eligibility.code, eligibility.message, {
            details: eligibility.details,
            suggestions: [
              "Request a native-resolution, non-missing-frame image.crop before applying precise patch edits.",
            ],
          })
        }
      }

      // 3. Build normalized WorkerPatchItemInput list from single / batch / inverse mode
      const workerPatches: WorkerPatchItemInput[] = []
      const isInverse = input.inverseOfPatchRevision !== undefined
      let inverseSourceRef: ArtifactRef | null = null

      const resolveAssetPathOrThrow = (
        assetId: string,
        segId: string,
      ): string => {
        const info = ctx.store.getAssetDiskPath(assetId)
        if (!info || !existsSync(info.diskPath)) {
          const msg = `Patch asset "${assetId}" for segment "${segId}" was not found in immutable storage.`
          throw new CoreStoreError("RESOURCE_NOT_FOUND", msg, {
            details: {
              reason: "PATCH_ASSET_NOT_FOUND",
              assetId,
              segmentId: segId,
              failedObjects: [
                makeObjDiag(segId, "RESOURCE_NOT_FOUND", "PATCH_ASSET_NOT_FOUND", msg),
              ],
            },
          })
        }
        return info.diskPath
      }

      if (input.inverseOfPatchRevision !== undefined) {
        const extracted = extractPatchEntriesFromRevision(
          ctx.store,
          projectId,
          draft.artifactId,
          input.inverseOfPatchRevision,
        )
        inverseSourceRef = extracted.revisionRef
        for (const item of extracted.entries) {
          workerPatches.push({
            segmentId: item.segmentId,
            bboxIjk: item.bboxIjk,
            expectedBeforeDigestSha256: item.expectedBeforeDigestSha256,
            patchEncoding: item.patchEncoding,
            patchPayloadPath: resolveAssetPathOrThrow(
              item.patchAssetId,
              item.segmentId,
            ),
            role: "inverse-target",
            operationLabel: "inverse-patch",
          })
        }
      } else if (input.segmentPatches && input.segmentPatches.length > 0) {
        for (const item of input.segmentPatches) {
          const inlineB64 = item.payloadBase64 ?? item.xorBitsBase64
          workerPatches.push({
            segmentId: item.segmentId,
            bboxIjk: item.bboxIjk,
            ...(item.expectedBeforeDigestSha256 !== undefined
              ? { expectedBeforeDigestSha256: item.expectedBeforeDigestSha256 }
              : {}),
            ...(item.expectedBeforeBitsBase64 !== undefined
              ? { expectedBeforeBitsBase64: item.expectedBeforeBitsBase64 }
              : {}),
            patchEncoding: item.patchEncoding,
            ...(inlineB64 !== undefined ? { payloadBase64: inlineB64 } : {}),
            ...(item.patchAssetId !== undefined
              ? {
                  patchPayloadPath: resolveAssetPathOrThrow(
                    item.patchAssetId,
                    item.segmentId,
                  ),
                }
              : {}),
            role: "patch-target",
            operationLabel: "apply-patch",
          })
        }
      } else {
        const sid = input.segmentId!
        const inlineB64 = input.payloadBase64 ?? input.xorBitsBase64
        workerPatches.push({
          segmentId: sid,
          bboxIjk: input.bboxIjk!,
          ...(input.expectedBeforeDigestSha256 !== undefined
            ? { expectedBeforeDigestSha256: input.expectedBeforeDigestSha256 }
            : {}),
          ...(input.expectedBeforeBitsBase64 !== undefined
            ? { expectedBeforeBitsBase64: input.expectedBeforeBitsBase64 }
            : {}),
          patchEncoding: input.patchEncoding!,
          ...(inlineB64 !== undefined ? { payloadBase64: inlineB64 } : {}),
          ...(input.patchAssetId !== undefined
            ? { patchPayloadPath: resolveAssetPathOrThrow(input.patchAssetId, sid) }
            : {}),
          role: "patch-target",
          operationLabel: "apply-patch",
        })
      }

      const primarySegIds = workerPatches.map((p) => p.segmentId)
      assertExpectedGridMatches(grid, input, primarySegIds[0] ?? "target")

      // Verify all primary target segments exist
      const targetSegments: SegmentationSegmentRecord[] = []
      const missingTargets: ObjectFailureDiagnostic[] = []
      for (const sid of primarySegIds) {
        const found = segById.get(sid)
        if (!found) {
          missingTargets.push(
            makeObjDiag(
              sid,
              "RESOURCE_NOT_FOUND",
              "SEGMENT_NOT_FOUND",
              `Segment "${sid}" does not exist in segmentation ${input.expectedHead.id}@${input.expectedHead.revision}.`,
            ),
          )
        } else if (!targetSegments.some((t) => t.segmentId === sid)) {
          targetSegments.push(found)
        }
      }
      if (missingTargets.length > 0) {
        throw new CoreStoreError("RESOURCE_NOT_FOUND", missingTargets[0].message, {
          details: {
            reason: "SEGMENT_NOT_FOUND",
            failedObjects: missingTargets,
          },
        })
      }

      const mutexSegments = isInverse
        ? []
        : resolveMutexNeighbors(segPayload.segments, primarySegIds, partitionPolicy)
      const mutexSegmentIds = mutexSegments.map((s) => s.segmentId)

      assertSegmentsAuthorized({
        principal: ctx.principal,
        primarySegmentIds: primarySegIds,
        neighborSegmentIds: mutexSegmentIds,
        inputAllowedSegmentIds: input.allowedSegmentIds,
      })

      // 4. Dispatch to Python Spatial Worker
      const commandId =
        input.commandId ?? `cmd-${randomUUID().replaceAll("-", "").slice(0, 14)}`
      const stagingOpId = `patch-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const stagingDir = stagingDirPath(ctx.store.paths.rootDir, stagingOpId)
      mkdirSync(stagingDir, { recursive: true })

      const loadedSet = new Set([...primarySegIds, ...mutexSegmentIds])
      const otherSegmentsWorker = segPayload.segments
        .filter((s) => !loadedSet.has(s.segmentId))
        .map((s) => toWorkerOtherSegment(ctx.store, s))

      const grantScope = resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "segmentation.applyPatch",
        inputCommentGrantId: input.commentGrantId,
        draftCommentGrantId: draft.commentGrantId,
        targetArtifactId: draft.artifactId,
        inputAllowedSegmentIds: input.allowedSegmentIds,
        inputRoiIjk: input.roiIjk,
        targetSegmentIds: [...primarySegIds, ...mutexSegmentIds],
      })
      const effectiveRoiIjk = grantScope ? grantScope.effectiveRoiIjk : input.roiIjk
      const effectiveRoiPolygon = grantScope?.effectiveRoiPolygon ?? null
      const effectiveAuth = grantScope
        ? new Set(grantScope.effectiveAllowedSegments)
        : getEffectiveAuthorizedSegments(ctx.principal, input.allowedSegmentIds)

      let workerRes: SegmentOpsApplyPatchWorkerResult
      try {
        workerRes =
          await options.segmentOpsWorkerAdapter.executeSegmentationApplyPatch(
            {
              regularGrid: grid,
              targetSegments: targetSegments.map((s) =>
                toWorkerTargetSegment(ctx.store, s),
              ),
              mutexSegments: mutexSegments.map((s) =>
                toWorkerTargetSegment(ctx.store, s),
              ),
              otherSegments: otherSegmentsWorker,
              existingOverlapSummary: segPayload.overlapSummary,
              patchRequest: {
                commandId,
                patches: workerPatches,
                ...(effectiveRoiIjk ? { roiIjk: effectiveRoiIjk } : {}),
                ...(effectiveRoiPolygon
                  ? { roiPolygon: effectiveRoiPolygon }
                  : {}),
                partitionMode: isInverse ? "allow-overlap" : partitionPolicy.mode,
                mutexSegmentIds,
                ...(effectiveAuth
                  ? { authorizedSegmentIds: [...effectiveAuth] }
                  : {}),
                isInverse,
              },
              outputDir: stagingDir,
              allowedInputRoot: ctx.store.paths.assetsRootDir,
              allowedOutputRoot: stagingDir,
            },
            { signal: ctx.signal },
          )
      } catch (err) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        throw err
      }

      if (!workerRes.ok) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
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

      const wr = workerRes.result
      const approvedHead = ctx.store.getApprovedHead(draft.artifactId)

      if (wr.noChange) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        const recorded = ctx.store.recordDraftNoOpReceipt({
          projectId,
          draftId: draft.draftId,
          expectedHead: input.expectedHead,
          actorId,
          operationName: "segmentation.applyPatch",
          operationVersion: "1.0.0",
          idempotencyKey,
          inputHash: ctx.inputHash,
          buildOutput: (committedAt) => {
            const entries: SegmentPatchEntry[] = wr.segmentUpdates.map((u) =>
              SegmentPatchEntrySchema.parse({
                schemaVersion: SCHEMA_VERSION,
                commandId,
                draftId: draft.draftId,
                segmentId: u.segmentId,
                segmentNumber: u.segmentNumber,
                label: u.label,
                role: u.role,
                operation: u.operation,
                sourceRevision: input.expectedHead,
                resultingRevision: input.expectedHead,
                bboxIjk: null,
                beforeDigestSha256: u.beforeDigestSha256,
                afterDigestSha256: u.afterDigestSha256,
                beforeRegionDigestSha256: null,
                afterRegionDigestSha256: null,
                beforeObjectDigestSha256: u.beforeObjectDigestSha256,
                afterObjectDigestSha256: u.afterObjectDigestSha256,
                changedSlices: [],
                recomputedSlices: [],
                encoding: u.encoding,
                patchByteLength: 0,
                rleXorByteLength: 0,
                bitmapXorByteLength: 0,
                patchAssetRef: null,
                addedVoxels: 0,
                removedVoxels: 0,
                netDeltaVoxels: 0,
                voxelCountBefore: u.voxelCountBefore,
                voxelCountAfter: u.voxelCountAfter,
                noChange: true,
                roiIjk: input.roiIjk ?? null,
                actorId,
                createdAt: committedAt,
              }),
            )

            const output = ApplyPatchOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              draftId: draft.draftId,
              commandId,
              authorId: actorId,
              changed: false,
              noChange: true,
              previousHead: input.expectedHead,
              head: input.expectedHead,
              approvedHead,
              inverseOfPatchRevision: input.inverseOfPatchRevision ?? null,
              partitionPolicy,
              displayState,
              affectedSegmentIds: [],
              segmentPatches: entries,
              overlapSummary: wr.overlapSummary,
              contentDigestSha256: wr.contentDigestSha256,
              segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
              sources: headRev.sources,
              recomputedSlices: [],
              regularGrid: grid,
            })

            return {
              output: output as Record<string, unknown>,
              eventPayload: {
                draftId: draft.draftId,
                commandId,
                noChange: true,
                head: input.expectedHead,
              },
            }
          },
        })

        return {
          kind: "sync-with-receipt",
          output: ApplyPatchOutputSchema.parse(recorded.output),
          receipt: recorded.receipt,
          replayed: recorded.replayed,
        }
      }

      // Stage all changed segment patches + checkpoints atomically
      const stagedFiles: StagedCasFileInput[] = []
      const replacedRoles = new Set<string>()
      const updateBySegId = new Map(wr.segmentUpdates.map((u) => [u.segmentId, u]))

      for (const u of wr.segmentUpdates) {
        if (!u.changed) continue
        replacedRoles.add(`mask-checkpoint.${u.segmentId}`)
        replacedRoles.add(`mask-patch.${u.segmentId}`)

        if (u.stagedPatchFileName && u.patchFileSha256 && u.patchByteLength > 0) {
          stagedFiles.push({
            key: `patch-${u.segmentId}`,
            sourcePath: resolve(stagingDir, u.stagedPatchFileName),
            expectedSha256: u.patchFileSha256,
            expectedByteLength: u.patchByteLength,
            mediaType: "application/octet-stream",
            role: `mask-patch.${u.segmentId}`,
            moveSource: true,
          })
        }
        if (
          u.updatedSegment.stagedCheckpointFileName !== null &&
          u.updatedSegment.checkpointFileSha256 !== null &&
          u.updatedSegment.checkpointFileByteLength > 0
        ) {
          stagedFiles.push({
            key: `ckpt-${u.segmentId}`,
            sourcePath: resolve(
              stagingDir,
              u.updatedSegment.stagedCheckpointFileName,
            ),
            expectedSha256: u.updatedSegment.checkpointFileSha256,
            expectedByteLength: u.updatedSegment.checkpointFileByteLength,
            mediaType: "application/octet-stream",
            role: `mask-checkpoint.${u.segmentId}`,
            moveSource: true,
          })
        }
      }

      const inheritedAssetBindings = headRev.assetBindings
        .filter((b) => !replacedRoles.has(b.role))
        .map((b) => ({
          role: b.role,
          assetId: b.asset.assetId,
          mediaType: b.asset.mediaType,
        }))

      const sourceEdges: Array<{ ref: ArtifactRef; relation: string }> = [
        { ref: segPayload.targetVolume, relation: "derived-from" },
        { ref: input.expectedHead, relation: "edited-from" },
        ...(inverseSourceRef
          ? [{ ref: inverseSourceRef, relation: "inverse-of" }]
          : []),
      ]

      const committed = ctx.store.commitDraftRevision({
        projectId,
        draftId: draft.draftId,
        expectedHead: input.expectedHead,
        actorId,
        operationName: "segmentation.applyPatch",
        operationVersion: "1.0.0",
        idempotencyKey,
        inputHash: ctx.inputHash,
        stagingOpId,
        stagedFiles,
        inheritedAssetBindings,
        sources: sourceEdges,
        spatial: headRev.spatial ?? grid.spatial,
        artifactName: headRev.name,
        eventType: "draft.patch.applied",
        buildRevisionPayloadAndOutput: ({
          resultingRevision,
          assetsByKey,
          committedAt,
        }) => {
          const patchEntries: SegmentPatchEntry[] = wr.segmentUpdates
            .filter((u) => u.changed)
            .map((u) =>
              SegmentPatchEntrySchema.parse({
                schemaVersion: SCHEMA_VERSION,
                commandId,
                draftId: draft.draftId,
                segmentId: u.segmentId,
                segmentNumber: u.segmentNumber,
                label: u.label,
                role: u.role,
                operation: u.operation,
                sourceRevision: input.expectedHead,
                resultingRevision,
                bboxIjk: u.patchBboxIjk,
                beforeDigestSha256: u.beforeDigestSha256,
                afterDigestSha256: u.afterDigestSha256,
                beforeRegionDigestSha256: u.beforeRegionDigestSha256,
                afterRegionDigestSha256: u.afterRegionDigestSha256,
                beforeObjectDigestSha256: u.beforeObjectDigestSha256,
                afterObjectDigestSha256: u.afterObjectDigestSha256,
                changedSlices: u.changedSlices,
                recomputedSlices: u.recomputedSlices,
                encoding: u.encoding,
                patchByteLength: u.patchByteLength,
                rleXorByteLength: u.rleXorByteLength,
                bitmapXorByteLength: u.bitmapXorByteLength,
                patchAssetRef: assetsByKey[`patch-${u.segmentId}`] ?? null,
                addedVoxels: u.addedVoxels,
                removedVoxels: u.removedVoxels,
                netDeltaVoxels: u.netDeltaVoxels,
                voxelCountBefore: u.voxelCountBefore,
                voxelCountAfter: u.voxelCountAfter,
                noChange: false,
                roiIjk: input.roiIjk ?? null,
                actorId,
                createdAt: committedAt,
              }),
            )

          const updatedSegments: SegmentationSegmentRecord[] =
            segPayload.segments.map((seg) => {
              const upd = updateBySegId.get(seg.segmentId)
              if (!upd || !upd.changed) {
                return seg
              }
              const newCkptAsset: AssetRef | null =
                assetsByKey[`ckpt-${seg.segmentId}`] ?? null
              return SegmentationSegmentRecordSchema.parse({
                ...seg,
                voxelCount: upd.voxelCountAfter,
                volumeMm3: upd.volumeMm3After,
                volumeMl: upd.volumeMlAfter,
                bboxIjk: upd.updatedSegment.bboxIjk,
                nonEmptySlices: upd.updatedSegment.nonEmptySlices,
                nonEmptySliceCount: upd.updatedSegment.nonEmptySliceCount,
                sliceDigestsSha256: upd.updatedSegment.sliceDigestsSha256,
                logicalMaskSha256: upd.updatedSegment.logicalMaskSha256,
                objectDigestSha256: upd.updatedSegment.objectDigestSha256,
                checkpointAssetId: newCkptAsset?.assetId ?? null,
                checkpointAsset: newCkptAsset,
                checkpointIndex: upd.updatedSegment.checkpointIndex,
              })
            })

          const sourcesOut: ArtifactRef[] = [
            segPayload.targetVolume,
            input.expectedHead,
            ...(inverseSourceRef ? [inverseSourceRef] : []),
          ]

          const newPayload = SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            sourceFormat: segPayload.sourceFormat,
            targetVolume: segPayload.targetVolume,
            grid,
            regularGrid: grid,
            overlapPolicy: "allow-overlap",
            approvedHead,
            referenceStatus:
              approvedHead !== null ? "approved" : "unapproved-reference",
            sourceSeg: segPayload.sourceSeg,
            ...(segPayload.sourceNifti
              ? { sourceNifti: segPayload.sourceNifti }
              : {}),
            segmentCount: updatedSegments.length,
            segments: updatedSegments,
            overlapSummary: wr.overlapSummary,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            draftId: draft.draftId,
            lastOperation: "segmentation.applyPatch",
            ...(input.inverseOfPatchRevision !== undefined
              ? { inverseOfPatchRevision: input.inverseOfPatchRevision }
              : {}),
            partitionPolicy,
            ...(displayState ? { displayState } : {}),
            segmentPatches: patchEntries,
          })

          const output = ApplyPatchOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            draftId: draft.draftId,
            commandId,
            authorId: actorId,
            changed: true,
            noChange: false,
            previousHead: input.expectedHead,
            head: resultingRevision,
            approvedHead,
            inverseOfPatchRevision: input.inverseOfPatchRevision ?? null,
            partitionPolicy,
            displayState,
            affectedSegmentIds: wr.affectedSegmentIds,
            segmentPatches: patchEntries,
            overlapSummary: wr.overlapSummary,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            sources: sourcesOut,
            recomputedSlices: wr.recomputedSlices,
            regularGrid: grid,
          })

          return {
            payload: newPayload as Record<string, unknown>,
            output: output as Record<string, unknown>,
            eventPayload: {
              draftId: draft.draftId,
              commandId,
              inverseOfPatchRevision: input.inverseOfPatchRevision ?? null,
              affectedSegmentIds: wr.affectedSegmentIds,
              previousHead: input.expectedHead,
              head: resultingRevision,
            },
          }
        },
      })

      const parsedPatchOutput = ApplyPatchOutputSchema.parse(committed.output)
      const patchVer = committed.replayed
        ? ctx.store.getLatestVerificationBundleForDraftCandidate(
            draft.draftId,
            parsedPatchOutput.head,
          )?.evidence
        : buildAndPersistAutoPostWriteVerification({
            store: ctx.store,
            projectId,
            draftId: draft.draftId,
            baseline: draft.baseApproved ?? draft.base,
            candidate: parsedPatchOutput.head,
            volume: segPayload.targetVolume,
            plane: "axial",
            sliceIndex:
              parsedPatchOutput.recomputedSlices[0] ??
              Math.floor(grid.dimensionsXYZ[2] / 2),
            addedVoxels: parsedPatchOutput.segmentPatches.reduce(
              (acc, p) => acc + p.addedVoxels,
              0,
            ),
            removedVoxels: parsedPatchOutput.segmentPatches.reduce(
              (acc, p) => acc + p.removedVoxels,
              0,
            ),
            changedSlices: parsedPatchOutput.recomputedSlices,
            changedSegmentIds: parsedPatchOutput.affectedSegmentIds,
            changedBboxIjk: parsedPatchOutput.segmentPatches.reduce<
              [number, number, number, number, number, number] | null
            >((acc, p) => {
              if (!p.bboxIjk) return acc
              if (!acc) return [...p.bboxIjk]
              return [
                Math.min(acc[0], p.bboxIjk[0]),
                Math.max(acc[1], p.bboxIjk[1]),
                Math.min(acc[2], p.bboxIjk[2]),
                Math.max(acc[3], p.bboxIjk[3]),
                Math.min(acc[4], p.bboxIjk[4]),
                Math.max(acc[5], p.bboxIjk[5]),
              ]
            }, null),
            roiIjk: effectiveRoiIjk ?? null,
            allowedSegmentIds: input.allowedSegmentIds ?? null,
          })

      return {
        kind: "sync-with-receipt",
        output: ApplyPatchOutputSchema.parse({
          ...parsedPatchOutput,
          ...(patchVer ? { verificationEvidence: patchVer } : {}),
        }),
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  // --- segmentation.updateSegmentSemantics ---
  registry.register<UpdateSegmentSemanticsInput, UpdateSegmentSemanticsOutput>({
    id: "segmentation.updateSegmentSemantics",
    version: "1.0.0",
    description:
      "Updates segment selection, label, description, codedEntry, partitionGroup, display layer metadata, or intensity source reference on a draft while strictly preserving the RegularGrid, voxel masks, and per-slice digests.",
    inputSchema: UpdateSegmentSemanticsInputSchema,
    outputSchema: UpdateSegmentSemanticsOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        segmentId?: unknown
        allowedSegmentIds?: unknown
        draftId?: unknown
        intensitySourceRef?: unknown
        displayState?: { intensitySourceRef?: unknown }
        commentGrantId?: unknown
      }
      assertDraftProjectOwnedInAuthHook({
        workspaceId,
        projectId,
        rawDraftId: rawObj.draftId,
        resolveStore,
      })
      assertIntensitySourcesProjectOwnedInAuthHook({
        workspaceId,
        projectId,
        rawRefs: [
          rawObj.intensitySourceRef,
          rawObj.displayState?.intensitySourceRef,
        ],
        resolveStore,
      })
      const primaryIds =
        typeof rawObj.segmentId === "string" && rawObj.segmentId.trim().length > 0
          ? [rawObj.segmentId.trim()]
          : []
      const allowedList = Array.isArray(rawObj.allowedSegmentIds)
        ? rawObj.allowedSegmentIds.filter((s): s is string => typeof s === "string")
        : undefined
      if (primaryIds.length > 0) {
        assertSegmentsAuthorized({
          principal,
          primarySegmentIds: primaryIds,
          neighborSegmentIds: [],
          inputAllowedSegmentIds: allowedList,
        })
      }
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "segmentation.updateSegmentSemantics",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
        rawDraftId: rawObj.draftId,
        targetSegmentIds: primaryIds,
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "segmentation.updateSegmentSemantics" requires a projectId.',
          {
            details: {
              operationId: "segmentation.updateSegmentSemantics",
              field: "projectId",
            },
          },
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "segmentation.updateSegmentSemantics" requires an idempotencyKey.',
          {
            details: {
              operationId: "segmentation.updateSegmentSemantics",
              field: "idempotencyKey",
            },
          },
        )
      }

      const projectId = ctx.projectId
      const actorId = ctx.principal.actorId
      const idempotencyKey = ctx.idempotencyKey

      const draft = loadOpenDraftAtExpectedHead(
        ctx.store,
        projectId,
        input.draftId,
        input.expectedHead,
      )
      resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "segmentation.updateSegmentSemantics",
        inputCommentGrantId: input.commentGrantId,
        draftCommentGrantId: draft.commentGrantId,
        targetArtifactId: draft.artifactId,
        inputAllowedSegmentIds: input.allowedSegmentIds,
        targetSegmentIds: [input.segmentId],
      })
      const { revision: headRev, segPayload } =
        loadPinnedSegmentationForProject(ctx.store, projectId, input.expectedHead)
      const grid = segPayload.regularGrid
      assertExpectedGridMatches(grid, input, input.segmentId)

      assertSegmentsAuthorized({
        principal: ctx.principal,
        primarySegmentIds: [input.segmentId],
        neighborSegmentIds: [],
        inputAllowedSegmentIds: input.allowedSegmentIds,
      })

      const targetSegment = segPayload.segments.find(
        (s) => s.segmentId === input.segmentId,
      )
      if (!targetSegment) {
        const msg = `Segment "${input.segmentId}" does not exist in segmentation ${input.expectedHead.id}@${input.expectedHead.revision}.`
        throw new CoreStoreError("RESOURCE_NOT_FOUND", msg, {
          details: {
            reason: "SEGMENT_NOT_FOUND",
            segmentId: input.segmentId,
            failedObjects: [
              makeObjDiag(input.segmentId, "RESOURCE_NOT_FOUND", "SEGMENT_NOT_FOUND", msg),
            ],
          },
        })
      }

      // Optional intensitySourceRef validation (must exist & belong to project; NEVER alters RegularGrid!)
      const nextIntensitySourceRef: ArtifactRef | null =
        input.intensitySourceRef ??
        input.displayState?.intensitySourceRef ??
        ((segPayload as { intensitySourceRef?: ArtifactRef | null })
          .intensitySourceRef ??
          null)
      if (nextIntensitySourceRef !== null) {
        const volRev = ctx.store.getRevision(nextIntensitySourceRef)
        if (!volRev) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Intensity source ${nextIntensitySourceRef.id}@${nextIntensitySourceRef.revision} does not exist.`,
            { details: { intensitySourceRef: nextIntensitySourceRef } },
          )
        }
        if (volRev.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Intensity source ${nextIntensitySourceRef.id}@${nextIntensitySourceRef.revision} does not belong to project "${projectId}".`,
            { details: { intensitySourceRef: nextIntensitySourceRef, projectId } },
          )
        }
      }

      const nextLabel = input.label ?? targetSegment.label
      const nextDescription =
        input.description === undefined
          ? (targetSegment.description ?? null)
          : input.description
      const nextCategory =
        input.segmentedPropertyCategory ??
        targetSegment.segmentedPropertyCategory ??
        null
      const nextPropType =
        input.segmentedPropertyType ??
        input.codedEntry ??
        targetSegment.segmentedPropertyType ??
        null
      const rawPrevPartitionGroup = targetSegment["partitionGroup"]
      const prevPartitionGroup =
        typeof rawPrevPartitionGroup === "string" ? rawPrevPartitionGroup : null
      const nextPartitionGroup =
        input.partitionGroup === undefined
          ? prevPartitionGroup
          : input.partitionGroup

      const semanticDigestFieldsChanged =
        nextLabel !== targetSegment.label ||
        canonicalJsonStringify(nextCategory) !==
          canonicalJsonStringify(targetSegment.segmentedPropertyCategory ?? null) ||
        canonicalJsonStringify(nextPropType) !==
          canonicalJsonStringify(targetSegment.segmentedPropertyType ?? null)

      let effectiveSliceDigests = targetSegment.sliceDigestsSha256
      if (
        semanticDigestFieldsChanged &&
        effectiveSliceDigests.length !== grid.dimensionsXYZ[2] &&
        options?.segReadMaskWorkerAdapter
      ) {
        const ckptPath = resolveSegmentCheckpointDiskPath(
          ctx.store,
          targetSegment,
        )
        const readRes =
          await options.segReadMaskWorkerAdapter.executeSegReadMask(
            {
              checkpointManifest: targetSegment.checkpointIndex,
              checkpointPayloadPath: ckptPath,
              allowedInputRoot: ctx.store.paths.assetsRootDir,
              roiIjk: [0, 1, 0, 1, 0, grid.dimensionsXYZ[2]],
              encoding: "packed-lsb",
            },
            { signal: ctx.signal },
          )
        if (readRes.ok) {
          effectiveSliceDigests = readRes.result.sliceDigestsSha256.map(
            (entry) => entry.fullSliceCanonicalDigestSha256,
          )
        }
      }

      const nextObjectDigest = semanticDigestFieldsChanged
        ? sha256PythonCanonicalJson({
            version: 1,
            grid,
            segmentId: targetSegment.segmentId,
            segmentNumber: targetSegment.segmentNumber,
            label: nextLabel,
            segmentedPropertyCategory: nextCategory,
            segmentedPropertyType: nextPropType,
            sliceDigestsSha256: effectiveSliceDigests,
          })
        : targetSegment.objectDigestSha256

      const updatedSegments: SegmentationSegmentRecord[] =
        segPayload.segments.map((seg) => {
          if (seg.segmentId !== targetSegment.segmentId) {
            return seg
          }
          const baseCopy: Record<string, unknown> = {
            ...seg,
            label: nextLabel,
            sliceDigestsSha256: effectiveSliceDigests,
            objectDigestSha256: nextObjectDigest,
          }
          if (nextDescription !== null) {
            baseCopy.description = nextDescription
          } else {
            delete baseCopy.description
          }
          if (nextCategory !== null) {
            baseCopy.segmentedPropertyCategory = nextCategory
          } else {
            delete baseCopy.segmentedPropertyCategory
          }
          if (nextPropType !== null) {
            baseCopy.segmentedPropertyType = nextPropType
          } else {
            delete baseCopy.segmentedPropertyType
          }
          if (nextPartitionGroup !== null) {
            baseCopy.partitionGroup = nextPartitionGroup
          } else {
            delete baseCopy.partitionGroup
          }
          return SegmentationSegmentRecordSchema.parse(baseCopy)
        })

      const updatedOverlapSummary: SegmentationOverlapEntry[] =
        segPayload.overlapSummary.map((ov) => ({
          ...ov,
          segmentLabels: [
            ov.segmentIds[0] === targetSegment.segmentId
              ? nextLabel
              : ov.segmentLabels[0],
            ov.segmentIds[1] === targetSegment.segmentId
              ? nextLabel
              : ov.segmentLabels[1],
          ] as [string, string],
        }))

      const nextContentDigest = semanticDigestFieldsChanged
        ? sha256PythonCanonicalJson({
            version: 1,
            grid,
            segments: [...updatedSegments]
              .sort((a, b) =>
                a.segmentId < b.segmentId ? -1 : a.segmentId > b.segmentId ? 1 : 0,
              )
              .map((s) => ({
                segmentId: s.segmentId,
                objectDigestSha256: s.objectDigestSha256,
              })),
          })
        : segPayload.contentDigestSha256

      const nextSegLogicalDigest =
        nextLabel !== targetSegment.label
          ? sha256PythonCanonicalJson({
              version: 1,
              grid,
              segments: [...updatedSegments]
                .sort((a, b) => a.segmentNumber - b.segmentNumber)
                .map((s) => ({
                  segmentNumber: s.segmentNumber,
                  segmentLabel: s.label,
                  logicalMaskSha256: s.logicalMaskSha256,
                })),
            })
          : segPayload.segmentationLogicalDigestSha256

      const approvedHead = ctx.store.getApprovedHead(draft.artifactId)
      const commandId =
        input.commandId ?? `cmd-${randomUUID().replaceAll("-", "").slice(0, 14)}`
      const stagingOpId = `sem-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const nextDisplayState: DisplayLayerState | null =
        input.displayState ??
        ((segPayload as { displayState?: DisplayLayerState | null })
          .displayState ??
          null)
      const isSelected = input.selected ?? true

      const inheritedAssetBindings = headRev.assetBindings.map((b) => ({
        role: b.role,
        assetId: b.asset.assetId,
        mediaType: b.asset.mediaType,
      }))

      const sourceEdges: Array<{ ref: ArtifactRef; relation: string }> = [
        { ref: segPayload.targetVolume, relation: "derived-from" },
        { ref: input.expectedHead, relation: "edited-from" },
      ]

      const regularGridDigestSha256 = sha256CanonicalJson(grid)

      const committed = ctx.store.commitDraftRevision({
        projectId,
        draftId: draft.draftId,
        expectedHead: input.expectedHead,
        actorId,
        operationName: "segmentation.updateSegmentSemantics",
        operationVersion: "1.0.0",
        idempotencyKey,
        inputHash: ctx.inputHash,
        stagingOpId,
        stagedFiles: [],
        inheritedAssetBindings,
        sources: sourceEdges,
        spatial: headRev.spatial ?? grid.spatial,
        artifactName: headRev.name,
        eventType: "draft.semantics.updated",
        buildRevisionPayloadAndOutput: ({ resultingRevision }) => {
          const newPayload = SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            sourceFormat: segPayload.sourceFormat,
            targetVolume: segPayload.targetVolume,
            grid,
            regularGrid: grid,
            overlapPolicy: "allow-overlap",
            approvedHead,
            referenceStatus:
              approvedHead !== null ? "approved" : "unapproved-reference",
            sourceSeg: segPayload.sourceSeg,
            ...(segPayload.sourceNifti
              ? { sourceNifti: segPayload.sourceNifti }
              : {}),
            segmentCount: updatedSegments.length,
            segments: updatedSegments,
            overlapSummary: updatedOverlapSummary,
            contentDigestSha256: nextContentDigest,
            segmentationLogicalDigestSha256: nextSegLogicalDigest,
            draftId: draft.draftId,
            lastOperation: "segmentation.updateSegmentSemantics",
            ...(isSelected ? { selectedSegmentId: targetSegment.segmentId } : {}),
            ...(nextDisplayState ? { displayState: nextDisplayState } : {}),
            ...(nextIntensitySourceRef
              ? { intensitySourceRef: nextIntensitySourceRef }
              : {}),
          })

          const output = UpdateSegmentSemanticsOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            draftId: draft.draftId,
            commandId,
            authorId: actorId,
            previousHead: input.expectedHead,
            head: resultingRevision,
            approvedHead,
            segmentId: targetSegment.segmentId,
            selected: isSelected,
            segment: {
              segmentId: targetSegment.segmentId,
              segmentNumber: targetSegment.segmentNumber,
              label: nextLabel,
              description: nextDescription,
              segmentedPropertyCategory: nextCategory,
              segmentedPropertyType: nextPropType,
              partitionGroup: nextPartitionGroup,
              voxelCount: targetSegment.voxelCount,
              logicalMaskSha256: targetSegment.logicalMaskSha256,
              objectDigestSha256: nextObjectDigest,
            },
            regularGrid: grid,
            regularGridDigestSha256,
            gridPreserved: true,
            maskDigestsPreserved: true,
            displayState: nextDisplayState,
            intensitySourceRef: nextIntensitySourceRef,
            contentDigestSha256: nextContentDigest,
            segmentationLogicalDigestSha256: nextSegLogicalDigest,
            sources: [segPayload.targetVolume, input.expectedHead],
          })

          return {
            payload: newPayload as Record<string, unknown>,
            output: output as Record<string, unknown>,
            eventPayload: {
              draftId: draft.draftId,
              commandId,
              segmentId: targetSegment.segmentId,
              label: nextLabel,
              partitionGroup: nextPartitionGroup,
              gridPreserved: true,
              previousHead: input.expectedHead,
              head: resultingRevision,
            },
          }
        },
      })

      return {
        kind: "sync-with-receipt",
        output: UpdateSegmentSemanticsOutputSchema.parse(committed.output),
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  return registry
}
