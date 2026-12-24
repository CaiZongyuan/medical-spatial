import { existsSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  type AssetRef,
  type AuthPrincipal,
  CtVolumePayloadSchema,
  type DraftRecord,
  type MaskBboxXYZHalfOpen,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  RegistrationPayloadSchema,
  type RevisionRecord,
  type RoiPolygonConstraint,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  type SegmentationFilterIslandsInput,
  SegmentationFilterIslandsInputSchema,
  type SegmentationFilterIslandsOutput,
  SegmentationFilterIslandsOutputSchema,
  type SegmentationInterpolateInput,
  SegmentationInterpolateInputSchema,
  type SegmentationInterpolateOutput,
  SegmentationInterpolateOutputSchema,
  type SegmentationMorphologyInput,
  SegmentationMorphologyInputSchema,
  type SegmentationMorphologyOutput,
  SegmentationMorphologyOutputSchema,
  type SegmentationOverlapEntry,
  SegmentationPayloadSchema,
  type SegmentationRegionGrowInput,
  SegmentationRegionGrowInputSchema,
  type SegmentationRegionGrowOutput,
  SegmentationRegionGrowOutputSchema,
  type SegmentationSegmentRecord,
  SegmentationSegmentRecordSchema,
  type SpatialImportFlirtRegistrationInput,
  SpatialImportFlirtRegistrationInputSchema,
  type SpatialImportFlirtRegistrationOutput,
  SpatialImportFlirtRegistrationOutputSchema,
  type SpatialRegisterInput,
  SpatialRegisterInputSchema,
  type SpatialRegisterOutput,
  SpatialRegisterOutputSchema,
  type VascularTerritoryInput,
  VascularTerritoryInputSchema,
  VascularTerritoryMeasurementPayloadSchema,
  type VascularTerritoryOutput,
  VascularTerritoryOutputSchema,
  VolumePayloadSchema,
  type WorkerAnnotationOtherSegmentInput,
  type WorkerAnnotationTargetSegmentInput,
  type WorkerP1UpdatedSegment,
  type WorkerP1VolumeSpec,
  type WorkerProgressMessage,
  type WorkerSegmentationFilterIslandsData,
  type WorkerSegmentationFilterIslandsPayload,
  type WorkerSegmentationInterpolateData,
  type WorkerSegmentationInterpolatePayload,
  type WorkerSegmentationMorphologyData,
  type WorkerSegmentationMorphologyPayload,
  type WorkerSegmentationRegionGrowData,
  type WorkerSegmentationRegionGrowPayload,
  type WorkerSpatialImportFlirtData,
  type WorkerSpatialImportFlirtPayload,
  type WorkerSpatialRegisterData,
  type WorkerSpatialRegisterPayload,
  type WorkerVascularTerritoryData,
  type WorkerVascularTerritoryPayload,
} from "@medical-spatial/contracts"
import { assertGridsMatchForBoolean } from "./boolean-operations.js"
import { canonicalJsonStringify, sha256Bytes } from "./canonical.js"
import {
  assertCommentGrantAuthorizedInAuthHook,
  resolveAndEnforceEditGrantScope,
} from "./comment-operations.js"
import { CoreStoreError } from "./errors.js"
import {
  type CoreResourceBudget,
  type OperationExecutionContext,
  type OperationRegistry,
  type ResolvedCoreResourceBudget,
  type StagedDraftNoOpCommitSpec,
  type StagedMultiArtifactCommitSpec,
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
  StagedDraftAdvanceSpec,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"

// =============================================================================
// Worker Adapter Contracts
// =============================================================================

export type WorkerP1Result<T> =
  | { readonly ok: true; readonly result: T }
  | { readonly ok: false; readonly error: ApiError }

export interface WorkerP1CallOptions {
  readonly onProgress?: (progress: WorkerProgressMessage) => void
  readonly signal?: AbortSignal
}

export interface P1SpatialWorkerAdapter {
  executeSegmentationMorphology(
    request: Omit<WorkerSegmentationMorphologyPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSegmentationMorphologyData>>
  executeSegmentationFilterIslands(
    request: Omit<WorkerSegmentationFilterIslandsPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSegmentationFilterIslandsData>>
  executeSegmentationInterpolate(
    request: Omit<WorkerSegmentationInterpolatePayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSegmentationInterpolateData>>
  executeSegmentationRegionGrow(
    request: Omit<WorkerSegmentationRegionGrowPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSegmentationRegionGrowData>>
  executeSpatialRegister(
    request: Omit<WorkerSpatialRegisterPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerSpatialRegisterData>>
  executeSpatialImportFlirt?(
    request: Omit<WorkerSpatialImportFlirtPayload, "schemaVersion">,
    options?: { readonly signal?: AbortSignal },
  ): Promise<WorkerP1Result<WorkerSpatialImportFlirtData>>
  executeVascularTerritory(
    request: Omit<WorkerVascularTerritoryPayload, "schemaVersion">,
    options?: WorkerP1CallOptions,
  ): Promise<WorkerP1Result<WorkerVascularTerritoryData>>
}

export interface P1SpatialOperationsOptions {
  readonly p1SpatialWorkerAdapter?: P1SpatialWorkerAdapter
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
}

// =============================================================================
// Shared Auth, Resource Loading & Staging Helpers
// =============================================================================

function assertArtifactRefOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawRef: unknown,
  label: string,
): void {
  if (rawRef === null || typeof rawRef !== "object") return
  const refObj = rawRef as { id?: unknown; revision?: unknown }
  if (typeof refObj.id !== "string" || refObj.id.trim().length === 0) return
  const id = refObj.id.trim()
  if (
    typeof refObj.revision === "number" &&
    Number.isInteger(refObj.revision) &&
    refObj.revision >= 1
  ) {
    const rev = store.getRevision({ id, revision: refObj.revision })
    if (rev && rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${label} ${id}@${refObj.revision} does not belong to project "${projectId}".`,
        { details: { projectId, artifactId: id, revision: refObj.revision } },
      )
    }
  }
  const art = store.getArtifact(id)
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${id}" does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: id } },
    )
  }
}

function assertArtifactIdOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawId: unknown,
  label: string,
): void {
  if (typeof rawId !== "string" || rawId.trim().length === 0) return
  const art = store.getArtifact(rawId.trim())
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${rawId.trim()}" does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: rawId.trim() } },
    )
  }
}

function assertDraftOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawDraftId: unknown,
): void {
  const parsed = SafeIdSchema.safeParse(rawDraftId)
  if (!parsed.success) return
  const draft = store.getDraft(parsed.data)
  if (draft && draft.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${parsed.data}" does not belong to project "${projectId}".`,
      { details: { projectId, draftId: parsed.data } },
    )
  }
}

function assertPrincipalSegmentsAllowed(
  principal: AuthPrincipal,
  segmentIds: readonly (string | undefined)[],
  inputAllowedSegmentIds?: readonly string[],
): void {
  const principalRaw = (principal as { allowedSegments?: unknown }).allowedSegments
  const principalSet = Array.isArray(principalRaw)
    ? new Set(
        principalRaw.filter(
          (s): s is string => typeof s === "string" && s.trim().length > 0,
        ),
      )
    : null
  const inputSet =
    Array.isArray(inputAllowedSegmentIds) && inputAllowedSegmentIds.length > 0
      ? new Set(
          inputAllowedSegmentIds.filter(
            (s): s is string => typeof s === "string" && s.trim().length > 0,
          ),
        )
      : null
  const effective =
    principalSet && inputSet
      ? new Set([...principalSet].filter((s) => inputSet.has(s)))
      : (principalSet ?? inputSet)
  if (!effective) return

  for (const raw of segmentIds) {
    if (!raw) continue
    const segId = raw.trim()
    if (segId && !effective.has(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to mutate or access segment "${segId}".`,
        {
          details: { reason: "SEGMENT_NOT_AUTHORIZED", segmentId: segId },
          suggestions: [
            "Ensure the principal and allowedSegmentIds include all target segments.",
          ],
        },
      )
    }
  }
}

function assertNoCommentGrantOnUnscopedOp(
  principal: AuthPrincipal,
  operationId: string,
): void {
  if (
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Operation "${operationId}" is not permitted under comment grant "${principal.commentGrantId.trim()}".`,
      {
        details: {
          reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
          commentGrantId: principal.commentGrantId.trim(),
          operationId,
        },
      },
    )
  }
}

function loadPinnedVolumeSpec(
  store: WorkspaceStore,
  projectId: string,
  ref: ArtifactRef,
  pinnedAssetIds: string[],
): { readonly revision: RevisionRecord; readonly volumeSpec: WorkerP1VolumeSpec } {
  const rev = store.getRevision(ref)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Volume revision ${ref.id}@${ref.revision} does not exist.`,
      { details: { artifactId: ref.id, revision: ref.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Volume ${ref.id}@${ref.revision} does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: ref.id, revision: ref.revision } },
    )
  }
  if (rev.kind !== "volume") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${ref.id}@${ref.revision} has kind "${rev.kind}", expected "volume".`,
      { details: { artifactId: ref.id, revision: ref.revision, actualKind: rev.kind } },
    )
  }

  let regularGrid: RegularGrid
  let computeAssetId: string | undefined
  let rescaleSlope: number | undefined
  let rescaleIntercept: number | undefined
  let sliceRescale: Array<{ zIndex: number; slope: number; intercept: number }> | undefined

  const ct = CtVolumePayloadSchema.safeParse(rev.payload)
  if (ct.success) {
    regularGrid = ct.data.regularGrid
    computeAssetId = ct.data.computeAssetId
    rescaleSlope = ct.data.rescaleSlope
    rescaleIntercept = ct.data.rescaleIntercept
    sliceRescale = ct.data.sliceRescale.map((s) => ({
      zIndex: s.zIndex,
      slope: s.slope,
      intercept: s.intercept,
    }))
  } else {
    const nifti = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (nifti.success) {
      regularGrid = nifti.data.regularGrid
      computeAssetId = nifti.data.computeAssetId
      rescaleSlope = nifti.data.rescaleSlope
      rescaleIntercept = nifti.data.rescaleIntercept
    } else {
      const vol = VolumePayloadSchema.safeParse(rev.payload)
      if (!vol.success) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Volume ${ref.id}@${ref.revision} payload failed schema validation.`,
          { details: { artifactId: ref.id, revision: ref.revision } },
        )
      }
      regularGrid = vol.data.grid
      const binding =
        rev.assetBindings.find((b) => b.role === "volume-data") ??
        rev.assetBindings[0]
      computeAssetId = binding?.asset.assetId ?? rev.assets[0]?.assetId
      rescaleSlope = vol.data.rescaleSlope
      rescaleIntercept = vol.data.rescaleIntercept
    }
  }

  if (!computeAssetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${ref.id}@${ref.revision} has no attached binary asset.`,
      { details: { artifactId: ref.id, revision: ref.revision } },
    )
  }
  const resolved = store.getAssetDiskPath(computeAssetId)
  if (!resolved || !existsSync(resolved.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${ref.id}@${ref.revision} binary asset "${computeAssetId}" is missing from storage.`,
      { details: { artifactId: ref.id, revision: ref.revision, assetId: computeAssetId } },
    )
  }
  pinnedAssetIds.push(computeAssetId)

  return {
    revision: rev,
    volumeSpec: {
      volumePath: resolved.diskPath,
      regularGrid,
      ...(rescaleSlope !== undefined ? { rescaleSlope } : {}),
      ...(rescaleIntercept !== undefined ? { rescaleIntercept } : {}),
      ...(sliceRescale && sliceRescale.length > 0 ? { sliceRescale } : {}),
    },
  }
}

function toWorkerTargetSegment(
  store: WorkspaceStore,
  seg: SegmentationSegmentRecord,
  pinnedAssetIds: string[],
): WorkerAnnotationTargetSegmentInput {
  let checkpointPayloadPath: string | null = null
  if (!seg.checkpointIndex.empty) {
    const ckptAsset =
      seg.checkpointAsset ??
      (seg.checkpointAssetId ? store.getAssetMetadata(seg.checkpointAssetId) : null)
    if (!ckptAsset) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Non-empty segment "${seg.segmentId}" is missing its checkpoint asset.`,
        { details: { segmentId: seg.segmentId } },
      )
    }
    const diskPath = assetDiskPath(store.paths.rootDir, ckptAsset.sha256)
    if (!existsSync(diskPath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Checkpoint asset "${ckptAsset.assetId}" for segment "${seg.segmentId}" is missing from storage.`,
        { details: { segmentId: seg.segmentId, assetId: ckptAsset.assetId } },
      )
    }
    checkpointPayloadPath = diskPath
    pinnedAssetIds.push(ckptAsset.assetId)
  }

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
    checkpointPayloadPath,
    referencedFrameCount: seg.referencedFrameCount,
    zeroFilledSliceCount: seg.zeroFilledSliceCount,
    sourceFrameCount: seg.sourceFrameCount,
    sourceSopReferences: seg.sourceSopReferences,
  }
}

function toWorkerOtherSegment(
  store: WorkspaceStore,
  seg: SegmentationSegmentRecord,
  pinnedAssetIds: string[],
): WorkerAnnotationOtherSegmentInput {
  const base = toWorkerTargetSegment(store, seg, pinnedAssetIds)
  return {
    segmentId: base.segmentId,
    segmentNumber: base.segmentNumber,
    label: base.label,
    voxelCount: seg.voxelCount,
    checkpointIndex: base.checkpointIndex,
    checkpointPayloadPath: base.checkpointPayloadPath,
    logicalMaskSha256: seg.logicalMaskSha256,
    objectDigestSha256: seg.objectDigestSha256,
  }
}

function validateRoiBoundsInGrid(
  grid: RegularGrid,
  roiIjk: MaskBboxXYZHalfOpen | undefined,
): void {
  if (!roiIjk) return
  const [nx, ny, nz] = grid.dimensionsXYZ
  const [x0, x1, y0, y1, z0, z1] = roiIjk
  if (x0 < 0 || x1 > nx || y0 < 0 || y1 > ny || z0 < 0 || z1 > nz) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `roiIjk [${roiIjk.join(", ")}] falls outside grid bounds [${nx}, ${ny}, ${nz}].`,
      { details: { reason: "INVALID_ROI_BOUNDS", roiIjk, dimensionsXYZ: [nx, ny, nz] } },
    )
  }
}

interface ResolvedP1SegmentationTarget {
  readonly outputMode: "draft" | "derived-segmentation"
  readonly draft: DraftRecord | null
  readonly expectedHead: ArtifactRef | null
  readonly sourceRef: ArtifactRef
  readonly revision: RevisionRecord
  readonly segPayload: NormalizedSegmentationPayload
  readonly targetSegment: SegmentationSegmentRecord
  readonly effectiveRoiIjk?: MaskBboxXYZHalfOpen
  readonly effectiveRoiPolygon?: RoiPolygonConstraint
}

function resolveP1SegmentationTarget(params: {
  readonly store: WorkspaceStore
  readonly principal: AuthPrincipal
  readonly projectId: string
  readonly operationId: string
  readonly input: {
    readonly segmentation?: ArtifactRef
    readonly draftId?: string
    readonly expectedHead?: ArtifactRef
    readonly expectedRevision?: number
    readonly segmentId: string
    readonly roiIjk?: MaskBboxXYZHalfOpen
    readonly allowedSegmentIds?: readonly string[]
    readonly commentGrantId?: string
  }
}): ResolvedP1SegmentationTarget {
  const { store, principal, projectId, operationId, input } = params
  assertPrincipalSegmentsAllowed(
    principal,
    [input.segmentId],
    input.allowedSegmentIds,
  )

  if (input.draftId) {
    const draft = store.getDraft(input.draftId)
    if (!draft) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Draft "${input.draftId}" does not exist.`,
        { details: { draftId: input.draftId } },
      )
    }
    if (draft.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Draft "${input.draftId}" does not belong to project "${projectId}".`,
        { details: { draftId: input.draftId, projectId } },
      )
    }
    if (draft.status !== "open") {
      throw new CoreStoreError(
        "REVISION_CONFLICT",
        `Draft "${draft.draftId}" has status "${draft.status}" and is no longer open for edits.`,
        { details: { reason: "DRAFT_NOT_OPEN", draftId: draft.draftId, status: draft.status } },
      )
    }

    const expectedHead: ArtifactRef =
      input.expectedHead ?? {
        id: draft.artifactId,
        revision: input.expectedRevision!,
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
            "Inspect the current draft head via draft.inspect and re-submit with the latest revision.",
          ],
        },
      )
    }

    inspectRawSegmentationPayloadGuards(store, projectId, expectedHead, operationId)
    const { revision, segPayload } = loadPinnedSegmentationForProject(
      store,
      projectId,
      expectedHead,
    )
    validateRoiBoundsInGrid(segPayload.regularGrid, input.roiIjk)

    const targetSegment = segPayload.segments.find(
      (s) => s.segmentId === input.segmentId,
    )
    if (!targetSegment) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Segment "${input.segmentId}" does not exist in draft head ${expectedHead.id}@${expectedHead.revision}.`,
        {
          details: {
            reason: "SEGMENT_NOT_FOUND",
            segmentId: input.segmentId,
            availableSegmentIds: segPayload.segments.map((s) => s.segmentId),
          },
        },
      )
    }

    const grantScope = resolveAndEnforceEditGrantScope({
      store,
      principal,
      projectId,
      operationId,
      inputCommentGrantId: input.commentGrantId,
      draftCommentGrantId: draft.commentGrantId,
      targetArtifactId: draft.artifactId,
      inputAllowedSegmentIds: input.allowedSegmentIds,
      inputRoiIjk: input.roiIjk,
      targetSegmentIds: [targetSegment.segmentId],
    })

    return {
      outputMode: "draft",
      draft,
      expectedHead,
      sourceRef: expectedHead,
      revision,
      segPayload,
      targetSegment,
      effectiveRoiIjk: grantScope ? grantScope.effectiveRoiIjk : input.roiIjk,
      ...(grantScope?.effectiveRoiPolygon
        ? { effectiveRoiPolygon: grantScope.effectiveRoiPolygon }
        : {}),
    }
  }

  // Derived segmentation mode: comment-grant-scoped tokens cannot bypass draft isolation
  if (
    (typeof principal.commentGrantId === "string" &&
      principal.commentGrantId.trim().length > 0) ||
    input.commentGrantId
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment-grant-scoped edits for "${operationId}" must target a grant-bound open draft ("draftId").`,
      {
        details: {
          reason: "COMMENT_GRANT_DRAFT_REQUIRED",
          operationId,
        },
      },
    )
  }

  const sourceRef = input.segmentation!
  inspectRawSegmentationPayloadGuards(store, projectId, sourceRef, operationId)
  const { revision, segPayload } = loadPinnedSegmentationForProject(
    store,
    projectId,
    sourceRef,
  )
  validateRoiBoundsInGrid(segPayload.regularGrid, input.roiIjk)

  const targetSegment = segPayload.segments.find(
    (s) => s.segmentId === input.segmentId,
  )
  if (!targetSegment) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Segment "${input.segmentId}" does not exist in segmentation ${sourceRef.id}@${sourceRef.revision}.`,
      {
        details: {
          reason: "SEGMENT_NOT_FOUND",
          segmentId: input.segmentId,
          availableSegmentIds: segPayload.segments.map((s) => s.segmentId),
        },
      },
    )
  }

  return {
    outputMode: "derived-segmentation",
    draft: null,
    expectedHead: null,
    sourceRef,
    revision,
    segPayload,
    targetSegment,
    effectiveRoiIjk: input.roiIjk,
  }
}

function buildUpdatedSegmentRecord(
  base: SegmentationSegmentRecord,
  staged: WorkerP1UpdatedSegment,
  ckptAsset: AssetRef | null,
): SegmentationSegmentRecord {
  return SegmentationSegmentRecordSchema.parse({
    ...base,
    voxelCount: staged.voxelCount,
    volumeMm3: staged.volumeMm3,
    volumeMl: staged.volumeMl,
    bboxIjk: staged.bboxIjk,
    nonEmptySlices: staged.nonEmptySlices,
    nonEmptySliceCount: staged.nonEmptySliceCount,
    sliceDigestsSha256: staged.sliceDigestsSha256,
    logicalMaskSha256: staged.logicalMaskSha256,
    objectDigestSha256: staged.objectDigestSha256,
    checkpointAssetId: ckptAsset?.assetId ?? null,
    checkpointAsset: ckptAsset,
    checkpointIndex: staged.checkpointIndex,
  })
}

function buildFreshSegmentRecord(
  staged: WorkerP1UpdatedSegment,
  ckptAsset: AssetRef | null,
): SegmentationSegmentRecord {
  return SegmentationSegmentRecordSchema.parse({
    segmentId: staged.segmentId,
    segmentNumber: staged.segmentNumber,
    label: staged.label,
    voxelCount: staged.voxelCount,
    volumeMm3: staged.volumeMm3,
    volumeMl: staged.volumeMl,
    bboxIjk: staged.bboxIjk,
    nonEmptySlices: staged.nonEmptySlices,
    nonEmptySliceCount: staged.nonEmptySliceCount,
    referencedFrameCount: 0,
    zeroFilledSliceCount: 0,
    sliceDigestsSha256: staged.sliceDigestsSha256,
    logicalMaskSha256: staged.logicalMaskSha256,
    objectDigestSha256: staged.objectDigestSha256,
    checkpointAssetId: ckptAsset?.assetId ?? null,
    checkpointAsset: ckptAsset,
    checkpointIndex: staged.checkpointIndex,
    sourceFrameCount: 0,
    sourceSopReferences: [],
  })
}

function collectPreservedAssetsForUpdatedSegmentation(
  segPayload: NormalizedSegmentationPayload,
  replacedSegmentId: string,
): Array<{ readonly role: string; readonly asset: AssetRef }> {
  const out: Array<{ readonly role: string; readonly asset: AssetRef }> = []
  if (segPayload.sourceSeg?.rawAsset) {
    out.push({ role: "source-seg", asset: segPayload.sourceSeg.rawAsset })
  }
  for (const seg of segPayload.segments) {
    if (seg.segmentId !== replacedSegmentId && seg.checkpointAsset) {
      out.push({
        role: `mask-checkpoint.${seg.segmentId}`,
        asset: seg.checkpointAsset,
      })
    }
  }
  return out
}

function buildSegmentationMutationCommitSpec<TOutput extends Record<string, unknown>>(params: {
  readonly store: WorkspaceStore
  readonly stagingDir: string
  readonly target: ResolvedP1SegmentationTarget
  readonly updatedSegment: WorkerP1UpdatedSegment
  readonly overlapSummary: readonly SegmentationOverlapEntry[]
  readonly contentDigestSha256: string
  readonly segmentationLogicalDigestSha256: string
  readonly derivation: Record<string, unknown>
  readonly extraSources?: readonly ArtifactRef[]
  readonly displayName: string
  readonly explicitArtifactId?: string
  readonly faults?: StoreFaultHooks
  readonly buildOutput: (ref: ArtifactRef) => TOutput
}): StagedMultiArtifactCommitSpec<TOutput> {
  const {
    store,
    stagingDir,
    target,
    updatedSegment,
    overlapSummary,
    contentDigestSha256,
    segmentationLogicalDigestSha256,
    derivation,
    extraSources,
    displayName,
    explicitArtifactId,
    faults,
    buildOutput,
  } = params

  const files: StagedCasFileInput[] = []
  const assetKeys: string[] = []
  const ckptKey = `ckpt-${updatedSegment.segmentId}`
  if (
    updatedSegment.stagedCheckpointFileName &&
    updatedSegment.checkpointFileSha256 &&
    updatedSegment.checkpointFileByteLength > 0
  ) {
    files.push({
      key: ckptKey,
      sourcePath: resolve(stagingDir, updatedSegment.stagedCheckpointFileName),
      expectedSha256: updatedSegment.checkpointFileSha256,
      expectedByteLength: updatedSegment.checkpointFileByteLength,
      mediaType: "application/octet-stream",
      role: `mask-checkpoint.${updatedSegment.segmentId}`,
      moveSource: true,
    })
    assetKeys.push(ckptKey)
  }

  const isDraft = target.outputMode === "draft" && target.draft !== null && target.expectedHead !== null
  const approvedHead = isDraft
    ? store.getApprovedHead(target.draft.artifactId)
    : null

  const draftAdvance: StagedDraftAdvanceSpec | undefined = isDraft
    ? {
        draftId: target.draft.draftId,
        expectedHead: target.expectedHead,
        artifactKey: "segmentation",
      }
    : undefined

  const sources: ArtifactRef[] = [
    target.segPayload.targetVolume,
    target.sourceRef,
    ...(extraSources ?? []),
  ]
  const dedupedSources = sources.filter(
    (ref, idx, arr) =>
      arr.findIndex((x) => x.id === ref.id && x.revision === ref.revision) === idx,
  )

  return {
    kind: "staged-artifacts",
    files,
    primaryArtifactKey: "segmentation",
    expectedRevisionArtifactKey: "segmentation",
    ...(draftAdvance ? { draftAdvance } : {}),
    ...(faults ? { faults } : {}),
    artifacts: [
      {
        key: "segmentation",
        artifactId: isDraft ? target.draft.artifactId : explicitArtifactId,
        kind: "segmentation",
        name: isDraft ? target.revision.name : displayName,
        spatial: target.segPayload.regularGrid.spatial,
        ...(isDraft ? { parentRevisionOverride: target.expectedHead.revision } : {}),
        externalSources: dedupedSources,
        assetKeys,
        existingAssets: collectPreservedAssetsForUpdatedSegmentation(
          target.segPayload,
          target.targetSegment.segmentId,
        ),
        buildPayload: ({ assetsByKey }) => {
          const newCkptAsset = assetsByKey[ckptKey] ?? null
          const newSegments = target.segPayload.segments.map((seg) =>
            seg.segmentId === target.targetSegment.segmentId
              ? buildUpdatedSegmentRecord(seg, updatedSegment, newCkptAsset)
              : seg,
          )
          return SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            sourceFormat: target.segPayload.sourceFormat,
            targetVolume: target.segPayload.targetVolume,
            grid: target.segPayload.regularGrid,
            regularGrid: target.segPayload.regularGrid,
            overlapPolicy: "allow-overlap",
            approvedHead,
            referenceStatus:
              approvedHead !== null ? "approved" : "unapproved-reference",
            sourceSeg: target.segPayload.sourceSeg,
            ...(target.segPayload.sourceNifti
              ? { sourceNifti: target.segPayload.sourceNifti }
              : {}),
            segmentCount: newSegments.length,
            segments: newSegments,
            overlapSummary: [...overlapSummary],
            contentDigestSha256,
            segmentationLogicalDigestSha256,
            ...(isDraft ? { draftId: target.draft.draftId } : {}),
            derivation,
          })
        },
      },
    ],
    buildOutput: ({ refsByKey }) => buildOutput(refsByKey.segmentation),
  }
}

function authorizeP1SegOpHook(params: {
  readonly operationId: string
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId?: string
  readonly rawInput: unknown
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
}): void {
  if (!params.projectId || params.rawInput === null || typeof params.rawInput !== "object") {
    return
  }
  const store = params.resolveStore(params.workspaceId)
  const raw = params.rawInput as {
    segmentation?: unknown
    volume?: unknown
    draftId?: unknown
    expectedHead?: unknown
    segmentationArtifactId?: unknown
    segmentId?: unknown
    allowedSegmentIds?: unknown
    commentGrantId?: unknown
  }

  assertArtifactRefOwnedByProject(store, params.projectId, raw.segmentation, "Segmentation")
  assertArtifactRefOwnedByProject(store, params.projectId, raw.expectedHead, "Expected head")
  assertArtifactRefOwnedByProject(store, params.projectId, raw.volume, "Volume")
  assertArtifactIdOwnedByProject(
    store,
    params.projectId,
    raw.segmentationArtifactId,
    "Target segmentation artifact",
  )
  assertDraftOwnedByProject(store, params.projectId, raw.draftId)

  const targetSegIds =
    typeof raw.segmentId === "string" && raw.segmentId.trim().length > 0
      ? [raw.segmentId.trim()]
      : []
  const allowedList = Array.isArray(raw.allowedSegmentIds)
    ? raw.allowedSegmentIds.filter((s): s is string => typeof s === "string")
    : undefined

  assertPrincipalSegmentsAllowed(params.principal, targetSegIds, allowedList)

  const grant = assertCommentGrantAuthorizedInAuthHook({
    principal: params.principal,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    resolveStore: params.resolveStore,
    operationId: params.operationId,
    operationKind: "write",
    rawCommentGrantId: raw.commentGrantId,
    rawDraftId: raw.draftId,
    targetSegmentIds: targetSegIds,
  })

  if (grant !== null) {
    const parsedDraftId = SafeIdSchema.safeParse(
      typeof raw.draftId === "string" ? raw.draftId.trim() : raw.draftId,
    )
    if (!parsedDraftId.success) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment-grant-scoped edits for "${params.operationId}" must target a grant-bound open draft ("draftId").`,
        {
          details: {
            reason: "COMMENT_GRANT_DRAFT_REQUIRED",
            operationId: params.operationId,
            grantId: grant.grantId,
          },
        },
      )
    }
    const draft = store.getDraft(parsedDraftId.data)
    if (draft && grant.target && draft.artifactId !== grant.target.id) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment edit grant "${grant.grantId}" targets segmentation "${grant.target.id}", not draft artifact "${draft.artifactId}".`,
        {
          details: {
            reason: "GRANT_TARGET_MISMATCH",
            grantId: grant.grantId,
            draftId: draft.draftId,
            grantTarget: grant.target,
            draftArtifactId: draft.artifactId,
          },
        },
      )
    }
  }
}

function resolveP1SegTargetArtifactId(
  input: {
    readonly draftId?: string
    readonly expectedHead?: ArtifactRef
    readonly segmentationArtifactId?: string
  },
  ctx?: { readonly store: WorkspaceStore },
): string | undefined {
  if (input.draftId) {
    return input.expectedHead?.id ?? ctx?.store.getDraft(input.draftId)?.artifactId
  }
  return input.segmentationArtifactId
}

function buildDraftNoOpCommitSpec<TOutput extends Record<string, unknown>>(
  target: ResolvedP1SegmentationTarget,
  inputCommentGrantId: string | undefined,
  output: TOutput,
): StagedDraftNoOpCommitSpec<TOutput> {
  return {
    kind: "staged-draft-noop",
    draftId: target.draft!.draftId,
    expectedHead: target.expectedHead!,
    commentGrantId: target.draft!.commentGrantId ?? inputCommentGrantId ?? null,
    output,
  }
}

function toWorkerBudgetLimits(budget: ResolvedCoreResourceBudget): {
  readonly maxMemoryBytes: number
  readonly reservedInteractiveBytes: number
} {
  return {
    maxMemoryBytes: budget.maxWorkerBytes,
    reservedInteractiveBytes: budget.reservedInteractiveBytes,
  }
}

function requireP1JobContext(
  options: P1SpatialOperationsOptions | undefined,
  ctx: OperationExecutionContext,
  operationId: string,
): {
  readonly adapter: P1SpatialWorkerAdapter
  readonly stagingDir: string
  readonly projectId: string
  readonly resolvedBudget: ResolvedCoreResourceBudget
  readonly workerCallOptions: WorkerP1CallOptions
} {
  if (!options?.p1SpatialWorkerAdapter) {
    throw new CoreStoreError(
      "WORKER_UNAVAILABLE",
      `Spatial worker P1 adapter is not configured for ${operationId}.`,
      { retryable: true },
    )
  }
  if (!ctx.stagingDir || !ctx.projectId) {
    throw new CoreStoreError(
      "INTERNAL_ERROR",
      "Missing job stagingDir or projectId.",
    )
  }
  return {
    adapter: options.p1SpatialWorkerAdapter,
    stagingDir: ctx.stagingDir,
    projectId: ctx.projectId,
    resolvedBudget: resolveCoreResourceBudget(options.resourceBudget),
    workerCallOptions: {
      signal: ctx.signal,
      onProgress: (m) =>
        ctx.reportProgress({
          percent: m.progress,
          phase: m.phase,
          ...(m.message ? { message: m.message } : {}),
        }),
    },
  }
}

function unwrapWorkerP1Result<T>(wr: WorkerP1Result<T>): T {
  if (!wr.ok) {
    throw new CoreStoreError(wr.error.code, wr.error.message, {
      retryable: wr.error.retryable,
      details: wr.error.details,
      suggestions: wr.error.suggestions,
    })
  }
  return wr.result
}

function prepareP1SegmentationWorkerInputs(
  ctx: OperationExecutionContext,
  target: ResolvedP1SegmentationTarget,
  pinnedAssets: string[],
): {
  readonly workerTarget: WorkerAnnotationTargetSegmentInput
  readonly otherSegs: WorkerAnnotationOtherSegmentInput[]
} {
  const workerTarget = toWorkerTargetSegment(
    ctx.store,
    target.targetSegment,
    pinnedAssets,
  )
  const otherSegs = target.segPayload.segments
    .filter((s) => s.segmentId !== target.targetSegment.segmentId)
    .map((s) => toWorkerOtherSegment(ctx.store, s, pinnedAssets))
  if (ctx.jobId && pinnedAssets.length > 0) {
    ctx.store.pinJobAssets(ctx.jobId, pinnedAssets)
  }
  return { workerTarget, otherSegs }
}

// =============================================================================
// Operation Registration
// =============================================================================

export function registerBuiltinP1SpatialOperations(
  registry: OperationRegistry,
  options?: P1SpatialOperationsOptions,
): OperationRegistry {
  // 1. segmentation.morphology
  registry.register<SegmentationMorphologyInput, SegmentationMorphologyOutput>({
    id: "segmentation.morphology",
    version: "1.0.0",
    description:
      "Applies exact physical-millimeter SDF morphology (dilate, erode, open, close via SignedMaurerDistanceMap) or BinaryFillhole with strict roiIjk clipping, committing into an open draft or derived segmentation.",
    inputSchema: SegmentationMorphologyInputSchema,
    outputSchema: SegmentationMorphologyOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: resolveP1SegTargetArtifactId,
    assertAuthorized: (ctx) =>
      authorizeP1SegOpHook({ operationId: "segmentation.morphology", ...ctx }),
    validateBeforeEnqueue: (input, ctx) => {
      resolveP1SegmentationTarget({
        store: ctx.store,
        principal: ctx.principal,
        projectId: ctx.projectId,
        operationId: "segmentation.morphology",
        input,
      })
    },
    async execute(input, ctx) {
      const { adapter, stagingDir, projectId, resolvedBudget, workerCallOptions } =
        requireP1JobContext(options, ctx, "segmentation.morphology")

      const target = resolveP1SegmentationTarget({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "segmentation.morphology",
        input,
      })
      const [nx, ny, nz] = target.segPayload.regularGrid.dimensionsXYZ
      evaluateHeavyMemoryBudget({
        estimatedBytes: nx * ny * nz * 4 + 65_536,
        budget: resolvedBudget,
        contextLabel: `segmentation.morphology (${input.operation} ${nx}x${ny}x${nz})`,
        details: { operation: input.operation, dimensionsXYZ: [nx, ny, nz] },
        suggestions: [
          "Reduce radiusMm, narrow roiIjk, or increase worker memory budget (maxWorkerBytes).",
        ],
      })
      const { workerTarget, otherSegs } = prepareP1SegmentationWorkerInputs(
        ctx,
        target,
        [],
      )

      const r = unwrapWorkerP1Result(
        await adapter.executeSegmentationMorphology(
          {
            regularGrid: target.segPayload.regularGrid,
            targetSegment: workerTarget,
            otherSegments: otherSegs,
            existingOverlapSummary: target.segPayload.overlapSummary,
            operation: input.operation,
            ...(input.radiusMm !== undefined ? { radiusMm: input.radiusMm } : {}),
            fillHolesMode: input.fillHolesMode,
            ...(target.effectiveRoiIjk ? { roiIjk: target.effectiveRoiIjk } : {}),
            ...(target.effectiveRoiPolygon
              ? { roiPolygon: target.effectiveRoiPolygon }
              : {}),
            skipStageOnNoChange: target.outputMode === "draft",
            outputDir: stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: stagingDir,
            limits: toWorkerBudgetLimits(resolvedBudget),
          },
          workerCallOptions,
        ),
      )

      const makeOut = (segRef: ArtifactRef): SegmentationMorphologyOutput =>
        SegmentationMorphologyOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          outputMode: target.outputMode,
          draftId: target.draft?.draftId ?? null,
          segmentation: segRef,
          head: target.outputMode === "draft" ? segRef : null,
          sourceSegmentation: target.sourceRef,
          segmentId: target.targetSegment.segmentId,
          operation: r.operation,
          radiusMm: r.radiusMm,
          fillHolesMode: r.fillHolesMode,
          roiIjk: r.roiIjk,
          changed: r.changed,
          voxelCountBefore: r.voxelCountBefore,
          voxelCountAfter: r.voxelCountAfter,
          addedVoxelCount: r.addedVoxelCount,
          removedVoxelCount: r.removedVoxelCount,
          changedSlices: r.changedSlices,
          contentDigestSha256: r.contentDigestSha256,
          segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
        })

      if (target.outputMode === "draft" && !r.changed) {
        return buildDraftNoOpCommitSpec(
          target,
          input.commentGrantId,
          makeOut(target.expectedHead!),
        )
      }

      return buildSegmentationMutationCommitSpec({
        store: ctx.store,
        stagingDir,
        target,
        updatedSegment: r.updatedSegment,
        overlapSummary: r.overlapSummary,
        contentDigestSha256: r.contentDigestSha256,
        segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
        derivation: {
          operationId: "segmentation.morphology",
          operation: r.operation,
          radiusMm: r.radiusMm,
          fillHolesMode: r.fillHolesMode,
          roiIjk: r.roiIjk,
          sourceSegmentation: target.sourceRef,
          segmentId: target.targetSegment.segmentId,
        },
        displayName:
          input.name?.trim() ||
          `Morphology ${input.operation} (${target.targetSegment.label})`,
        explicitArtifactId: input.segmentationArtifactId,
        faults: options?.getFaultHooks?.(),
        buildOutput: makeOut,
      })
    },
  })

  // 2. segmentation.filterIslands
  registry.register<
    SegmentationFilterIslandsInput,
    SegmentationFilterIslandsOutput
  >({
    id: "segmentation.filterIslands",
    version: "1.0.0",
    description:
      "Filters 3D connected components (keep-largest, keep-top-k, or min-volume-mm3) with 6/18/26 connectivity and optional ROI bounds, committing into an open draft or derived segmentation.",
    inputSchema: SegmentationFilterIslandsInputSchema,
    outputSchema: SegmentationFilterIslandsOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: resolveP1SegTargetArtifactId,
    assertAuthorized: (ctx) =>
      authorizeP1SegOpHook({ operationId: "segmentation.filterIslands", ...ctx }),
    validateBeforeEnqueue: (input, ctx) => {
      resolveP1SegmentationTarget({
        store: ctx.store,
        principal: ctx.principal,
        projectId: ctx.projectId,
        operationId: "segmentation.filterIslands",
        input,
      })
    },
    async execute(input, ctx) {
      const { adapter, stagingDir, projectId, resolvedBudget, workerCallOptions } =
        requireP1JobContext(options, ctx, "segmentation.filterIslands")

      const target = resolveP1SegmentationTarget({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "segmentation.filterIslands",
        input,
      })
      const [nx, ny, nz] = target.segPayload.regularGrid.dimensionsXYZ
      evaluateHeavyMemoryBudget({
        estimatedBytes: nx * ny * nz * 6 + 65_536,
        budget: resolvedBudget,
        contextLabel: `segmentation.filterIslands (${input.mode} ${nx}x${ny}x${nz})`,
        details: { mode: input.mode, connectivity: input.connectivity, dimensionsXYZ: [nx, ny, nz] },
        suggestions: [
          "Narrow roiIjk or increase worker memory budget (maxWorkerBytes).",
        ],
      })
      const { workerTarget, otherSegs } = prepareP1SegmentationWorkerInputs(
        ctx,
        target,
        [],
      )

      const r = unwrapWorkerP1Result(
        await adapter.executeSegmentationFilterIslands(
          {
            regularGrid: target.segPayload.regularGrid,
            targetSegment: workerTarget,
            otherSegments: otherSegs,
            existingOverlapSummary: target.segPayload.overlapSummary,
            mode: input.mode,
            ...(input.topK !== undefined ? { topK: input.topK } : {}),
            ...(input.minVolumeMm3 !== undefined
              ? { minVolumeMm3: input.minVolumeMm3 }
              : {}),
            connectivity: input.connectivity,
            ...(target.effectiveRoiIjk ? { roiIjk: target.effectiveRoiIjk } : {}),
            ...(target.effectiveRoiPolygon
              ? { roiPolygon: target.effectiveRoiPolygon }
              : {}),
            skipStageOnNoChange: target.outputMode === "draft",
            outputDir: stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: stagingDir,
            limits: toWorkerBudgetLimits(resolvedBudget),
          },
          workerCallOptions,
        ),
      )

      const makeOut = (segRef: ArtifactRef): SegmentationFilterIslandsOutput =>
        SegmentationFilterIslandsOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          outputMode: target.outputMode,
          draftId: target.draft?.draftId ?? null,
          segmentation: segRef,
          head: target.outputMode === "draft" ? segRef : null,
          sourceSegmentation: target.sourceRef,
          segmentId: target.targetSegment.segmentId,
          mode: r.mode,
          connectivity: r.connectivity,
          keptComponentCount: r.keptComponentCount,
          removedComponentCount: r.removedComponentCount,
          keptVoxelCount: r.keptVoxelCount,
          removedVoxelCount: r.removedVoxelCount,
          keptVolumeMl: r.keptVolumeMl,
          removedVolumeMl: r.removedVolumeMl,
          roiIjk: r.roiIjk,
          changed: r.changed,
          contentDigestSha256: r.contentDigestSha256,
          segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
        })

      if (target.outputMode === "draft" && !r.changed) {
        return buildDraftNoOpCommitSpec(
          target,
          input.commentGrantId,
          makeOut(target.expectedHead!),
        )
      }

      return buildSegmentationMutationCommitSpec({
        store: ctx.store,
        stagingDir,
        target,
        updatedSegment: r.updatedSegment,
        overlapSummary: r.overlapSummary,
        contentDigestSha256: r.contentDigestSha256,
        segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
        derivation: {
          operationId: "segmentation.filterIslands",
          mode: r.mode,
          connectivity: r.connectivity,
          keptComponentCount: r.keptComponentCount,
          removedComponentCount: r.removedComponentCount,
          roiIjk: r.roiIjk,
          sourceSegmentation: target.sourceRef,
          segmentId: target.targetSegment.segmentId,
        },
        displayName:
          input.name?.trim() ||
          `Filter Islands ${input.mode} (${target.targetSegment.label})`,
        explicitArtifactId: input.segmentationArtifactId,
        faults: options?.getFaultHooks?.(),
        buildOutput: makeOut,
      })
    },
  })

  // 3. segmentation.interpolate
  registry.register<SegmentationInterpolateInput, SegmentationInterpolateOutput>({
    id: "segmentation.interpolate",
    version: "1.0.0",
    description:
      "Interpolates sparse key slices along z/y/x using centroid-aligned 2D physical Signed Distance Fields while strictly preserving drawn key slices bit-for-bit.",
    inputSchema: SegmentationInterpolateInputSchema,
    outputSchema: SegmentationInterpolateOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: resolveP1SegTargetArtifactId,
    assertAuthorized: (ctx) =>
      authorizeP1SegOpHook({ operationId: "segmentation.interpolate", ...ctx }),
    validateBeforeEnqueue: (input, ctx) => {
      resolveP1SegmentationTarget({
        store: ctx.store,
        principal: ctx.principal,
        projectId: ctx.projectId,
        operationId: "segmentation.interpolate",
        input,
      })
    },
    async execute(input, ctx) {
      const { adapter, stagingDir, projectId, resolvedBudget, workerCallOptions } =
        requireP1JobContext(options, ctx, "segmentation.interpolate")

      const target = resolveP1SegmentationTarget({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "segmentation.interpolate",
        input,
      })
      const [nx, ny, nz] = target.segPayload.regularGrid.dimensionsXYZ
      evaluateHeavyMemoryBudget({
        estimatedBytes: nx * ny * nz * 3 + Math.max(nx * ny, nx * nz, ny * nz) * 24 + 65_536,
        budget: resolvedBudget,
        contextLabel: `segmentation.interpolate (axis=${input.axis} ${nx}x${ny}x${nz})`,
        details: { axis: input.axis, dimensionsXYZ: [nx, ny, nz] },
        suggestions: [
          "Narrow roiIjk or increase worker memory budget (maxWorkerBytes).",
        ],
      })
      const { workerTarget, otherSegs } = prepareP1SegmentationWorkerInputs(
        ctx,
        target,
        [],
      )

      const r = unwrapWorkerP1Result(
        await adapter.executeSegmentationInterpolate(
          {
            regularGrid: target.segPayload.regularGrid,
            targetSegment: workerTarget,
            otherSegments: otherSegs,
            existingOverlapSummary: target.segPayload.overlapSummary,
            axis: input.axis,
            ...(input.keySlices ? { keySlices: input.keySlices } : {}),
            ...(target.effectiveRoiIjk ? { roiIjk: target.effectiveRoiIjk } : {}),
            ...(target.effectiveRoiPolygon
              ? { roiPolygon: target.effectiveRoiPolygon }
              : {}),
            skipStageOnNoChange: target.outputMode === "draft",
            outputDir: stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: stagingDir,
            limits: toWorkerBudgetLimits(resolvedBudget),
          },
          workerCallOptions,
        ),
      )

      const makeOut = (segRef: ArtifactRef): SegmentationInterpolateOutput =>
        SegmentationInterpolateOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          outputMode: target.outputMode,
          draftId: target.draft?.draftId ?? null,
          segmentation: segRef,
          head: target.outputMode === "draft" ? segRef : null,
          sourceSegmentation: target.sourceRef,
          segmentId: target.targetSegment.segmentId,
          axis: r.axis,
          keySlices: r.keySlices,
          interpolatedSliceCount: r.interpolatedSliceCount,
          addedVoxelCount: r.addedVoxelCount,
          totalVoxelCount: r.totalVoxelCount,
          roiIjk: r.roiIjk,
          changed: r.changed,
          contentDigestSha256: r.contentDigestSha256,
          segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
        })

      if (target.outputMode === "draft" && !r.changed) {
        return buildDraftNoOpCommitSpec(
          target,
          input.commentGrantId,
          makeOut(target.expectedHead!),
        )
      }

      return buildSegmentationMutationCommitSpec({
        store: ctx.store,
        stagingDir,
        target,
        updatedSegment: r.updatedSegment,
        overlapSummary: r.overlapSummary,
        contentDigestSha256: r.contentDigestSha256,
        segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
        derivation: {
          operationId: "segmentation.interpolate",
          axis: r.axis,
          keySlices: r.keySlices,
          interpolatedSliceCount: r.interpolatedSliceCount,
          roiIjk: r.roiIjk,
          sourceSegmentation: target.sourceRef,
          segmentId: target.targetSegment.segmentId,
        },
        displayName:
          input.name?.trim() ||
          `Interpolate ${input.axis} (${target.targetSegment.label})`,
        explicitArtifactId: input.segmentationArtifactId,
        faults: options?.getFaultHooks?.(),
        buildOutput: makeOut,
      })
    },
  })

  // 4. segmentation.regionGrow
  registry.register<SegmentationRegionGrowInput, SegmentationRegionGrowOutput>({
    id: "segmentation.regionGrow",
    version: "1.0.0",
    description:
      "Performs bounded 3D region growing (connected-threshold or confidence-connected) from LPS seeds with mandatory maxRadiusMm envelope and maxGrowthVoxels leak-protection fuse.",
    inputSchema: SegmentationRegionGrowInputSchema,
    outputSchema: SegmentationRegionGrowOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: resolveP1SegTargetArtifactId,
    assertAuthorized: (ctx) =>
      authorizeP1SegOpHook({ operationId: "segmentation.regionGrow", ...ctx }),
    validateBeforeEnqueue: (input, ctx) => {
      const target = resolveP1SegmentationTarget({
        store: ctx.store,
        principal: ctx.principal,
        projectId: ctx.projectId,
        operationId: "segmentation.regionGrow",
        input,
      })
      const { volumeSpec } = loadPinnedVolumeSpec(
        ctx.store,
        ctx.projectId,
        input.volume,
        [],
      )
      assertGridsMatchForBoolean(
        volumeSpec.regularGrid,
        target.segPayload.regularGrid,
        "regionGrow volume and target segmentation",
      )
    },
    async execute(input, ctx) {
      const { adapter, stagingDir, projectId, resolvedBudget, workerCallOptions } =
        requireP1JobContext(options, ctx, "segmentation.regionGrow")

      const target = resolveP1SegmentationTarget({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "segmentation.regionGrow",
        input,
      })
      const pinnedAssets: string[] = []
      const { volumeSpec } = loadPinnedVolumeSpec(
        ctx.store,
        projectId,
        input.volume,
        pinnedAssets,
      )
      assertGridsMatchForBoolean(
        volumeSpec.regularGrid,
        target.segPayload.regularGrid,
        "regionGrow volume and target segmentation",
      )

      const [nx, ny, nz] = target.segPayload.regularGrid.dimensionsXYZ
      evaluateHeavyMemoryBudget({
        estimatedBytes: nx * ny * nz * 4 + 65_536,
        budget: resolvedBudget,
        contextLabel: `segmentation.regionGrow (${input.method} ${nx}x${ny}x${nz})`,
        details: { method: input.method, maxRadiusMm: input.maxRadiusMm, dimensionsXYZ: [nx, ny, nz] },
        suggestions: [
          "Reduce maxRadiusMm, narrow roiIjk, or increase worker memory budget (maxWorkerBytes).",
        ],
      })

      const { workerTarget, otherSegs } = prepareP1SegmentationWorkerInputs(
        ctx,
        target,
        pinnedAssets,
      )

      const r = unwrapWorkerP1Result(
        await adapter.executeSegmentationRegionGrow(
          {
            regularGrid: target.segPayload.regularGrid,
            volume: volumeSpec,
            targetSegment: workerTarget,
            otherSegments: otherSegs,
            existingOverlapSummary: target.segPayload.overlapSummary,
            seedsLPS: input.seedsLPS,
            method: input.method,
            ...(input.lowerIntensity !== undefined
              ? { lowerIntensity: input.lowerIntensity }
              : {}),
            ...(input.upperIntensity !== undefined
              ? { upperIntensity: input.upperIntensity }
              : {}),
            ...(input.multiplier !== undefined
              ? { multiplier: input.multiplier }
              : {}),
            ...(input.iterations !== undefined
              ? { iterations: input.iterations }
              : {}),
            ...(input.initialNeighborhoodRadius !== undefined
              ? { initialNeighborhoodRadius: input.initialNeighborhoodRadius }
              : {}),
            combineMode: input.combineMode,
            maxRadiusMm: input.maxRadiusMm,
            maxGrowthVoxels: input.maxGrowthVoxels,
            ...(target.effectiveRoiIjk ? { roiIjk: target.effectiveRoiIjk } : {}),
            ...(target.effectiveRoiPolygon
              ? { roiPolygon: target.effectiveRoiPolygon }
              : {}),
            skipStageOnNoChange: target.outputMode === "draft",
            outputDir: stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: stagingDir,
            limits: toWorkerBudgetLimits(resolvedBudget),
          },
          workerCallOptions,
        ),
      )

      const makeOut = (segRef: ArtifactRef): SegmentationRegionGrowOutput =>
        SegmentationRegionGrowOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          outputMode: target.outputMode,
          draftId: target.draft?.draftId ?? null,
          volume: input.volume,
          segmentation: segRef,
          head: target.outputMode === "draft" ? segRef : null,
          sourceSegmentation: target.sourceRef,
          segmentId: target.targetSegment.segmentId,
          method: r.method,
          combineMode: r.combineMode,
          seedVoxelsIjk: r.seedVoxelsIjk,
          grownVoxelCount: r.grownVoxelCount,
          grownVolumeMl: r.grownVolumeMl,
          maxRadiusMm: r.maxRadiusMm,
          maxGrowthVoxels: r.maxGrowthVoxels,
          roiIjk: r.roiIjk,
          changed: r.changed,
          addedVoxelCount: r.addedVoxelCount,
          removedVoxelCount: r.removedVoxelCount,
          voxelCountAfter: r.voxelCountAfter,
          contentDigestSha256: r.contentDigestSha256,
          segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
        })

      if (target.outputMode === "draft" && !r.changed) {
        return buildDraftNoOpCommitSpec(
          target,
          input.commentGrantId,
          makeOut(target.expectedHead!),
        )
      }

      return buildSegmentationMutationCommitSpec({
        store: ctx.store,
        stagingDir,
        target,
        updatedSegment: r.updatedSegment,
        overlapSummary: r.overlapSummary,
        contentDigestSha256: r.contentDigestSha256,
        segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
        derivation: {
          operationId: "segmentation.regionGrow",
          method: r.method,
          combineMode: r.combineMode,
          maxRadiusMm: r.maxRadiusMm,
          maxGrowthVoxels: r.maxGrowthVoxels,
          grownVoxelCount: r.grownVoxelCount,
          volume: input.volume,
          sourceSegmentation: target.sourceRef,
          segmentId: target.targetSegment.segmentId,
        },
        extraSources: [input.volume],
        displayName:
          input.name?.trim() ||
          `Region Grow ${input.method} (${target.targetSegment.label})`,
        explicitArtifactId: input.segmentationArtifactId,
        faults: options?.getFaultHooks?.(),
        buildOutput: makeOut,
      })
    },
  })

  // 5. spatial.register
  registry.register<SpatialRegisterInput, SpatialRegisterOutput>({
    id: "spatial.register",
    version: "1.0.0",
    description:
      "Performs deterministic multi-resolution 3D Rigid (Euler3D) or Affine registration via Mattes Mutual Information and persists an immutable 'registration' artifact with invertible patient-LPS mm 4x4 matrices.",
    inputSchema: SpatialRegisterInputSchema,
    outputSchema: SpatialRegisterOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.registrationArtifactId,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      assertNoCommentGrantOnUnscopedOp(principal, "spatial.register")
      if (!projectId || rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      const raw = rawInput as {
        fixedVolume?: unknown
        movingVolume?: unknown
        registrationArtifactId?: unknown
      }
      assertArtifactRefOwnedByProject(store, projectId, raw.fixedVolume, "Fixed volume")
      assertArtifactRefOwnedByProject(store, projectId, raw.movingVolume, "Moving volume")
      assertArtifactIdOwnedByProject(
        store,
        projectId,
        raw.registrationArtifactId,
        "Target registration artifact",
      )
    },
    validateBeforeEnqueue: (input, ctx) => {
      loadPinnedVolumeSpec(ctx.store, ctx.projectId, input.fixedVolume, [])
      loadPinnedVolumeSpec(ctx.store, ctx.projectId, input.movingVolume, [])
    },
    async execute(input, ctx) {
      const { adapter, stagingDir, projectId, resolvedBudget, workerCallOptions } =
        requireP1JobContext(options, ctx, "spatial.register")

      const pinnedAssets: string[] = []
      const fixed = loadPinnedVolumeSpec(
        ctx.store,
        projectId,
        input.fixedVolume,
        pinnedAssets,
      )
      const moving = loadPinnedVolumeSpec(
        ctx.store,
        projectId,
        input.movingVolume,
        pinnedAssets,
      )
      const fDims = fixed.volumeSpec.regularGrid.dimensionsXYZ
      const mDims = moving.volumeSpec.regularGrid.dimensionsXYZ
      const estRegBytes =
        (fDims[0] * fDims[1] * fDims[2] + mDims[0] * mDims[1] * mDims[2]) * 12 +
        65_536
      evaluateHeavyMemoryBudget({
        estimatedBytes: estRegBytes,
        budget: resolvedBudget,
        contextLabel: `spatial.register (${input.transformType} ${fDims.join("x")} + ${mDims.join("x")})`,
        details: {
          transformType: input.transformType,
          fixedDimensionsXYZ: fDims,
          movingDimensionsXYZ: mDims,
        },
        suggestions: [
          "Resample volumes to a coarser spacing before registration, or increase worker memory budget.",
        ],
      })
      if (ctx.jobId && pinnedAssets.length > 0) {
        ctx.store.pinJobAssets(ctx.jobId, pinnedAssets)
      }

      const r = unwrapWorkerP1Result(
        await adapter.executeSpatialRegister(
          {
            fixedVolume: fixed.volumeSpec,
            movingVolume: moving.volumeSpec,
            transformType: input.transformType,
            histogramBins: input.histogramBins,
            maxIterations: input.maxIterations,
            ...(input.samplingPercentage !== undefined
              ? { samplingPercentage: input.samplingPercentage }
              : {}),
            samplingSeed: input.samplingSeed,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            limits: toWorkerBudgetLimits(resolvedBudget),
          },
          workerCallOptions,
        ),
      )

      const regPayload = RegistrationPayloadSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        kind: "registration",
        fixedVolumeRef: input.fixedVolume,
        movingVolumeRef: input.movingVolume,
        fixedFrameId: r.fixedFrameId,
        movingFrameId: r.movingFrameId,
        transformType: r.transformType,
        coordinateSystem: "LPS",
        unit: "mm",
        movingToFixedLPS: r.movingToFixedLPS,
        fixedToMovingLPS: r.fixedToMovingLPS,
        metric: r.metric,
        initialMetricValue: r.initialMetricValue,
        finalMetricValue: r.finalMetricValue,
        optimizerStopCondition: r.optimizerStopCondition,
        iterations: r.iterations,
        inverseRoundTripMaxErrorMm: r.inverseRoundTripMaxErrorMm,
        matrixInverseMaxError: r.matrixInverseMaxError,
        pyramidShrinkFactors: r.pyramidShrinkFactors,
        pyramidSmoothingSigmasMm: r.pyramidSmoothingSigmasMm,
        histogramBins: r.histogramBins,
        computedAt: r.computedAt,
      })

      const regBytes = Buffer.from(canonicalJsonStringify(regPayload), "utf8")
      const regPath = resolve(stagingDir, "registration-transform.json")
      writeFileSync(regPath, regBytes)

      return {
        kind: "staged-artifacts",
        files: [
          {
            key: "registration-json",
            sourcePath: regPath,
            expectedSha256: sha256Bytes(regBytes),
            expectedByteLength: regBytes.byteLength,
            mediaType: "application/json",
            role: "registration-transform",
            moveSource: true,
          },
        ],
        primaryArtifactKey: "registration",
        expectedRevisionArtifactKey: "registration",
        faults: options?.getFaultHooks?.(),
        artifacts: [
          {
            key: "registration",
            artifactId: input.registrationArtifactId,
            kind: "registration",
            name:
              input.name?.trim() ||
              `Registration (${input.transformType}, ${input.movingVolume.id} -> ${input.fixedVolume.id})`,
            spatial: fixed.volumeSpec.regularGrid.spatial,
            externalSources: [input.fixedVolume, input.movingVolume],
            assetKeys: ["registration-json"],
            buildPayload: () => regPayload as Record<string, unknown>,
          },
        ],
        buildOutput: ({ refsByKey }) =>
          SpatialRegisterOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            registration: refsByKey.registration,
            fixedVolumeRef: input.fixedVolume,
            movingVolumeRef: input.movingVolume,
            fixedFrameId: r.fixedFrameId,
            movingFrameId: r.movingFrameId,
            transformType: r.transformType,
            metric: r.metric,
            movingToFixedLPS: r.movingToFixedLPS,
            fixedToMovingLPS: r.fixedToMovingLPS,
            initialMetricValue: r.initialMetricValue,
            finalMetricValue: r.finalMetricValue,
            optimizerStopCondition: r.optimizerStopCondition,
            iterations: r.iterations,
            inverseRoundTripMaxErrorMm: r.inverseRoundTripMaxErrorMm,
            computedAt: r.computedAt,
          }),
      }
    },
  })

  // 6. vascular.territory
  registry.register<VascularTerritoryInput, VascularTerritoryOutput>({
    id: "vascular.territory",
    version: "1.0.0",
    description:
      "Computes exact physical-mm masked Voronoi vascular territories inside an organ segment (DanielssonDistanceMap) with exact organ volume conservation and optional medial-ridge Dijkstra centerline extraction.",
    inputSchema: VascularTerritoryInputSchema,
    outputSchema: VascularTerritoryOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.segmentationArtifactId,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      assertNoCommentGrantOnUnscopedOp(principal, "vascular.territory")
      if (!projectId || rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      const raw = rawInput as {
        segmentation?: unknown
        organSegmentId?: unknown
        vesselSegmentIds?: unknown
        centerlineSegmentId?: unknown
        segmentationArtifactId?: unknown
        measurementArtifactId?: unknown
      }
      assertArtifactRefOwnedByProject(store, projectId, raw.segmentation, "Segmentation")
      assertArtifactIdOwnedByProject(
        store,
        projectId,
        raw.segmentationArtifactId,
        "Target territory segmentation artifact",
      )
      assertArtifactIdOwnedByProject(
        store,
        projectId,
        raw.measurementArtifactId,
        "Target measurement artifact",
      )
      const segIds: (string | undefined)[] = [
        typeof raw.organSegmentId === "string" ? raw.organSegmentId : undefined,
        typeof raw.centerlineSegmentId === "string" ? raw.centerlineSegmentId : undefined,
        ...(Array.isArray(raw.vesselSegmentIds)
          ? raw.vesselSegmentIds.filter((v): v is string => typeof v === "string")
          : []),
      ]
      assertPrincipalSegmentsAllowed(principal, segIds)
    },
    validateBeforeEnqueue: (input, ctx) => {
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        ctx.projectId,
        input.segmentation,
        "vascular.territory",
      )
      const { segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      const segIds = new Set(segPayload.segments.map((s) => s.segmentId))
      if (!segIds.has(input.organSegmentId)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Organ segment "${input.organSegmentId}" does not exist in segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
          { details: { reason: "SEGMENT_NOT_FOUND", segmentId: input.organSegmentId } },
        )
      }
      for (const vid of input.vesselSegmentIds) {
        if (!segIds.has(vid)) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Vessel segment "${vid}" does not exist in segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
            { details: { reason: "SEGMENT_NOT_FOUND", segmentId: vid } },
          )
        }
      }
      if (
        input.centerlineSegmentId !== undefined &&
        !input.vesselSegmentIds.includes(input.centerlineSegmentId)
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `centerlineSegmentId "${input.centerlineSegmentId}" must be one of the supplied vesselSegmentIds.`,
          {
            details: {
              reason: "INVALID_CENTERLINE_SEGMENT",
              field: "centerlineSegmentId",
              centerlineSegmentId: input.centerlineSegmentId,
            },
          },
        )
      }
    },
    async execute(input, ctx) {
      const { adapter, stagingDir, projectId, resolvedBudget, workerCallOptions } =
        requireP1JobContext(options, ctx, "vascular.territory")

      inspectRawSegmentationPayloadGuards(
        ctx.store,
        projectId,
        input.segmentation,
        "vascular.territory",
      )
      const { segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        input.segmentation,
      )
      const segById = new Map(segPayload.segments.map((s) => [s.segmentId, s]))
      const organSeg = segById.get(input.organSegmentId)
      if (!organSeg) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Organ segment "${input.organSegmentId}" does not exist in segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
        )
      }
      const vesselSegs = input.vesselSegmentIds.map((vid) => {
        const s = segById.get(vid)
        if (!s) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Vessel segment "${vid}" does not exist in segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
          )
        }
        return s
      })
      if (
        input.centerlineSegmentId !== undefined &&
        !input.vesselSegmentIds.includes(input.centerlineSegmentId)
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `centerlineSegmentId "${input.centerlineSegmentId}" must be one of the supplied vesselSegmentIds.`,
          {
            details: {
              reason: "INVALID_CENTERLINE_SEGMENT",
              field: "centerlineSegmentId",
              centerlineSegmentId: input.centerlineSegmentId,
            },
          },
        )
      }

      const [nx, ny, nz] = segPayload.regularGrid.dimensionsXYZ
      evaluateHeavyMemoryBudget({
        estimatedBytes: nx * ny * nz * 3 + 65_536,
        budget: resolvedBudget,
        contextLabel: `vascular.territory (${vesselSegs.length} branches on ${nx}x${ny}x${nz})`,
        details: { vesselBranchCount: vesselSegs.length, dimensionsXYZ: [nx, ny, nz] },
        suggestions: [
          "Reduce the number of vessel branches or increase worker memory budget (maxWorkerBytes).",
        ],
      })

      const pinnedAssets: string[] = []
      const workerOrgan = toWorkerTargetSegment(ctx.store, organSeg, pinnedAssets)
      const workerVessels = vesselSegs.map((vs) =>
        toWorkerTargetSegment(ctx.store, vs, pinnedAssets),
      )
      if (ctx.jobId && pinnedAssets.length > 0) {
        ctx.store.pinJobAssets(ctx.jobId, pinnedAssets)
      }

      const r = unwrapWorkerP1Result(
        await adapter.executeVascularTerritory(
          {
            regularGrid: segPayload.regularGrid,
            organSegment: workerOrgan,
            vesselSegments: workerVessels,
            computeCenterline: input.computeCenterline,
            ...(input.centerlineSegmentId
              ? { centerlineSegmentId: input.centerlineSegmentId }
              : {}),
            ...(input.centerlineEndpointsLPS
              ? { centerlineEndpointsLPS: input.centerlineEndpointsLPS }
              : {}),
            outputDir: stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: stagingDir,
            limits: toWorkerBudgetLimits(resolvedBudget),
          },
          workerCallOptions,
        ),
      )

      const files: StagedCasFileInput[] = [
        {
          key: "territory-report",
          sourcePath: resolve(stagingDir, r.stagedReportFileName),
          expectedSha256: r.stagedReportSha256,
          expectedByteLength: r.stagedReportByteLength,
          mediaType: "application/json",
          role: "vascular-territory-report",
          moveSource: true,
        },
      ]
      const segAssetKeys: string[] = []
      for (const t of r.territories) {
        const st = t.stagedSegment
        if (
          st.stagedCheckpointFileName &&
          st.checkpointFileSha256 &&
          st.checkpointFileByteLength > 0
        ) {
          const k = `ckpt-${st.segmentId}`
          files.push({
            key: k,
            sourcePath: resolve(stagingDir, st.stagedCheckpointFileName),
            expectedSha256: st.checkpointFileSha256,
            expectedByteLength: st.checkpointFileByteLength,
            mediaType: "application/octet-stream",
            role: `mask-checkpoint.${st.segmentId}`,
            moveSource: true,
          })
          segAssetKeys.push(k)
        }
      }

      const publicTerritories = r.territories.map(
        ({ stagedSegment: _st, ...metric }) => metric,
      )

      return {
        kind: "staged-artifacts",
        files,
        primaryArtifactKey: "territory-segmentation",
        expectedRevisionArtifactKey: "territory-segmentation",
        faults: options?.getFaultHooks?.(),
        artifacts: [
          {
            key: "territory-segmentation",
            artifactId: input.segmentationArtifactId,
            kind: "segmentation",
            name:
              input.name?.trim() ||
              `Vascular Territories (${organSeg.label}, ${vesselSegs.length} branches)`,
            spatial: segPayload.regularGrid.spatial,
            externalSources: [segPayload.targetVolume, input.segmentation],
            assetKeys: segAssetKeys,
            buildPayload: ({ assetsByKey }) => {
              const territorySegments = r.territories.map((t) =>
                buildFreshSegmentRecord(
                  t.stagedSegment,
                  assetsByKey[`ckpt-${t.stagedSegment.segmentId}`] ?? null,
                ),
              )
              return SegmentationPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "segmentation",
                targetVolume: segPayload.targetVolume,
                grid: segPayload.regularGrid,
                regularGrid: segPayload.regularGrid,
                overlapPolicy: "allow-overlap",
                approvedHead: null,
                referenceStatus: "unapproved-reference",
                sourceSeg: null,
                segmentCount: territorySegments.length,
                segments: territorySegments,
                overlapSummary: r.overlapSummary,
                contentDigestSha256: r.contentDigestSha256,
                segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
                derivation: {
                  operationId: "vascular.territory",
                  sourceSegmentation: input.segmentation,
                  organSegmentId: input.organSegmentId,
                  vesselSegmentIds: input.vesselSegmentIds,
                  conserved: r.conserved,
                  computedAt: r.computedAt,
                },
              })
            },
          },
          {
            key: "measurement",
            artifactId: input.measurementArtifactId,
            kind: "measurement",
            name: `${input.name?.trim() || `Vascular Territory (${organSeg.label})`} — Metrics`,
            spatial: segPayload.regularGrid.spatial,
            sourceKeys: ["territory-segmentation"],
            externalSources: [input.segmentation],
            assetKeys: ["territory-report"],
            buildPayload: ({ refsByKey }) =>
              VascularTerritoryMeasurementPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "measurement",
                measurementKind: "vascular.territory",
                sourceSegmentation: input.segmentation,
                territorySegmentation: refsByKey["territory-segmentation"],
                organSegmentId: r.organSegmentId,
                vesselSegmentIds: input.vesselSegmentIds,
                grid: segPayload.regularGrid,
                organVoxelCount: r.organVoxelCount,
                organVolumeMm3: r.organVolumeMm3,
                organVolumeMl: r.organVolumeMl,
                territoryVoxelSum: r.territoryVoxelSum,
                conserved: r.conserved,
                territories: publicTerritories,
                centerline: r.centerline,
                computedAt: r.computedAt,
              }),
          },
        ],
        buildOutput: ({ refsByKey }) =>
          VascularTerritoryOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            sourceSegmentation: input.segmentation,
            territorySegmentation: refsByKey["territory-segmentation"],
            measurement: refsByKey.measurement,
            organSegmentId: r.organSegmentId,
            organVoxelCount: r.organVoxelCount,
            organVolumeMm3: r.organVolumeMm3,
            organVolumeMl: r.organVolumeMl,
            territoryVoxelSum: r.territoryVoxelSum,
            conserved: r.conserved,
            territories: publicTerritories,
            centerline: r.centerline,
            contentDigestSha256: r.contentDigestSha256,
            segmentationLogicalDigestSha256: r.segmentationLogicalDigestSha256,
            computedAt: r.computedAt,
          }),
      }
    },
  })

  // 7. spatial.importFlirtRegistration (sync, pure-NumPy FLIRT -> LPS converter persisting immutable "registration" artifact)
  registry.register<
    SpatialImportFlirtRegistrationInput,
    SpatialImportFlirtRegistrationOutput
  >({
    id: "spatial.importFlirtRegistration",
    version: "1.0.0",
    description:
      "Converts an external FSL FLIRT 4x4 affine matrix (.mat text or 16-number array) into exact invertible patient-LPS mm transforms accounting for individual moving/fixed radiological vs neurological handedness, and persists an immutable 'registration' artifact compatible with spatial.transformPoint and spatial.resample.",
    inputSchema: SpatialImportFlirtRegistrationInputSchema,
    outputSchema: SpatialImportFlirtRegistrationOutputSchema,
    mode: "sync",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.registrationArtifactId,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      assertNoCommentGrantOnUnscopedOp(principal, "spatial.importFlirtRegistration")
      if (!projectId || rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      const raw = rawInput as {
        fixedVolume?: unknown
        movingVolume?: unknown
        registrationArtifactId?: unknown
      }
      assertArtifactRefOwnedByProject(store, projectId, raw.fixedVolume, "Fixed volume")
      assertArtifactRefOwnedByProject(store, projectId, raw.movingVolume, "Moving volume")
      assertArtifactIdOwnedByProject(
        store,
        projectId,
        raw.registrationArtifactId,
        "Target registration artifact",
      )
    },
    async execute(input, ctx) {
      if (!options?.p1SpatialWorkerAdapter?.executeSpatialImportFlirt) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker FLIRT registration adapter is not configured.",
          { retryable: true },
        )
      }
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing projectId or idempotencyKey for spatial.importFlirtRegistration.",
        )
      }
      const projectId = ctx.projectId
      const fixed = loadPinnedVolumeSpec(
        ctx.store,
        projectId,
        input.fixedVolume,
        [],
      )
      const moving = loadPinnedVolumeSpec(
        ctx.store,
        projectId,
        input.movingVolume,
        [],
      )

      const r = unwrapWorkerP1Result(
        await options.p1SpatialWorkerAdapter.executeSpatialImportFlirt(
          {
            fixedGrid: fixed.volumeSpec.regularGrid,
            movingGrid: moving.volumeSpec.regularGrid,
            ...(input.flirtMatrix !== undefined
              ? { flirtMatrix: input.flirtMatrix }
              : {}),
            ...(input.flirtMatrixText !== undefined
              ? { flirtMatrixText: input.flirtMatrixText }
              : {}),
            transformType: input.transformType,
          },
          { signal: ctx.signal },
        ),
      )

      const regPayload = RegistrationPayloadSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        kind: "registration",
        fixedVolumeRef: input.fixedVolume,
        movingVolumeRef: input.movingVolume,
        fixedFrameId: r.fixedFrameId,
        movingFrameId: r.movingFrameId,
        transformType: r.transformType,
        coordinateSystem: "LPS",
        unit: "mm",
        movingToFixedLPS: r.movingToFixedLPS,
        fixedToMovingLPS: r.fixedToMovingLPS,
        metric: "external-flirt",
        sourceMethod: "fsl-flirt",
        flirtMatrix: r.flirtMatrix,
        movingHandedness: r.movingHandedness,
        fixedHandedness: r.fixedHandedness,
        xAxisFlipAppliedMoving: r.xAxisFlipAppliedMoving,
        xAxisFlipAppliedFixed: r.xAxisFlipAppliedFixed,
        determinantMovingToFixed: r.determinantMovingToFixed,
        matrixInverseMaxError: r.matrixInverseMaxError,
        inverseRoundTripMaxErrorMm: r.inverseRoundTripMaxErrorMm,
        computedAt: r.computedAt,
      })

      const regBytes = Buffer.from(canonicalJsonStringify(regPayload), "utf8")
      const displayName =
        input.name?.trim() ||
        `FLIRT Registration (${input.movingVolume.id} -> ${input.fixedVolume.id})`

      const committed = ctx.store.putArtifact(
        {
          projectId,
          artifactId: input.registrationArtifactId,
          kind: "registration",
          name: displayName,
          actorId: ctx.principal.actorId,
          idempotencyKey: ctx.idempotencyKey,
          operationName: "spatial.importFlirtRegistration",
          operationVersion: "1.0.0",
          bytes: regBytes,
          mediaType: "application/json",
          assetRole: "registration-transform",
          sources: [input.fixedVolume, input.movingVolume],
          spatial: fixed.volumeSpec.regularGrid.spatial,
          payload: regPayload as unknown as Record<string, unknown>,
          inputHashOverride: ctx.inputHash,
          buildResult: ({ artifactRef }) =>
            SpatialImportFlirtRegistrationOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              registration: artifactRef,
              fixedVolumeRef: input.fixedVolume,
              movingVolumeRef: input.movingVolume,
              fixedFrameId: r.fixedFrameId,
              movingFrameId: r.movingFrameId,
              transformType: r.transformType,
              sourceMethod: "fsl-flirt",
              metric: "external-flirt",
              flirtMatrix: r.flirtMatrix,
              movingToFixedLPS: r.movingToFixedLPS,
              fixedToMovingLPS: r.fixedToMovingLPS,
              movingHandedness: r.movingHandedness,
              fixedHandedness: r.fixedHandedness,
              xAxisFlipAppliedMoving: r.xAxisFlipAppliedMoving,
              xAxisFlipAppliedFixed: r.xAxisFlipAppliedFixed,
              determinantMovingToFixed: r.determinantMovingToFixed,
              matrixInverseMaxError: r.matrixInverseMaxError,
              inverseRoundTripMaxErrorMm: r.inverseRoundTripMaxErrorMm,
              computedAt: r.computedAt,
            }) as unknown as Record<string, unknown>,
        },
        options?.getFaultHooks?.(),
      )

      const output = SpatialImportFlirtRegistrationOutputSchema.parse(
        committed.receipt.result,
      )
      return {
        kind: "sync-with-receipt",
        output,
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  return registry
}
