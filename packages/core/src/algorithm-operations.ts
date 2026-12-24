import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  ALGORITHM_GATEWAY_VERSION,
  ALGORITHM_INSPECT_RESULT_OP_ID,
  ALGORITHM_READ_ROI_OP_ID,
  ALGORITHM_SUBMIT_OP_ID,
  type AlgorithmInspectResultInput,
  AlgorithmInspectResultInputSchema,
  type AlgorithmInspectResultOutput,
  AlgorithmInspectResultOutputSchema,
  type AlgorithmMaskDeltaSummary,
  AlgorithmMeasurementPayloadSchema,
  type AlgorithmPredictionStatus,
  type AlgorithmReadRoiInput,
  type AlgorithmReadRoiInputOutput,
  AlgorithmReadRoiInputOutputSchema,
  AlgorithmReadRoiInputSchema,
  type AlgorithmSubmitResultInput,
  AlgorithmSubmitResultInputSchema,
  type AlgorithmSubmitResultOutput,
  AlgorithmSubmitResultOutputSchema,
  type ApiError,
  type ArtifactRef,
  type AssetRef,
  type AuthPrincipal,
  type CoreMeasuredSegmentSummary,
  CtVolumePayloadSchema,
  type ExternalAlgorithmProvenance,
  ExternalAlgorithmProvenanceSchema,
  MASK_CHECKPOINT_ENCODING_VERSION,
  MAX_MEASUREMENT_JSON_BYTES,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  SegmentationPayloadSchema,
  type SegmentationSegmentRecord,
  SegmentationSegmentRecordSchema,
  VolumePayloadSchema,
  type VoxelDtype,
  type WorkerAlgorithmApplyMaskData,
  type WorkerAlgorithmApplyMaskPayload,
  type WorkerAlgorithmApplyMaskSetData,
  type WorkerAlgorithmApplyMaskSetPayload,
  type WorkerAlgorithmApplyMaskSetSegmentInput,
  type WorkerAlgorithmReadRoiData,
  type WorkerAlgorithmReadRoiPayload,
  type WorkerBooleanExistingSegmentInput,
  type WorkerProgressMessage,
  type WorkerStagedSegmentResult,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { assertGridsMatchForBoolean } from "./boolean-operations.js"
import { sha256Bytes, sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import {
  type CoreResourceBudget,
  type OperationRegistry,
  evaluateHeavyMemoryBudget,
  resolveCoreResourceBudget,
} from "./operation-registry.js"
import { assetDiskPath, resolveContainedPath } from "./paths.js"
import {
  type NormalizedSegmentationPayload,
  loadPinnedSegmentationForProject,
} from "./seg-operations.js"
import type {
  StagedCasFileInput,
  StagedDraftAdvanceSpec,
  StagedMultiArtifactEntry,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"
import {
  assertStagedFileNotExecutableOrPlugin,
  hashFileStreamingSync,
  isUploadSessionExpired,
  readUploadSessionRecord,
  uploadSessionFilesDir,
} from "./uploads.js"

// --- Worker Adapter Contracts ---

export type AlgorithmReadRoiWorkerRequest = Omit<
  WorkerAlgorithmReadRoiPayload,
  "schemaVersion"
>

export type AlgorithmReadRoiWorkerResult =
  | { readonly ok: true; readonly result: WorkerAlgorithmReadRoiData }
  | { readonly ok: false; readonly error: ApiError }

export type AlgorithmApplyMaskWorkerRequest = Omit<
  WorkerAlgorithmApplyMaskPayload,
  "schemaVersion"
>

export type AlgorithmApplyMaskWorkerResult =
  | { readonly ok: true; readonly result: WorkerAlgorithmApplyMaskData }
  | { readonly ok: false; readonly error: ApiError }

export interface AlgorithmApplyMaskSetWorkerRequest {
  readonly targetGrid: WorkerAlgorithmApplyMaskSetPayload["targetGrid"]
  readonly authorizedRoiIjk: WorkerAlgorithmApplyMaskSetPayload["authorizedRoiIjk"]
  readonly segments: WorkerAlgorithmApplyMaskSetPayload["segments"]
  readonly outputDir: WorkerAlgorithmApplyMaskSetPayload["outputDir"]
  readonly allowedRoot?: WorkerAlgorithmApplyMaskSetPayload["allowedRoot"]
  readonly allowedUploadRoot?: WorkerAlgorithmApplyMaskSetPayload["allowedUploadRoot"]
  readonly allowedOutputRoot?: WorkerAlgorithmApplyMaskSetPayload["allowedOutputRoot"]
  readonly limits?: WorkerAlgorithmApplyMaskSetPayload["limits"]
}

export type AlgorithmApplyMaskSetWorkerResult =
  | { readonly ok: true; readonly result: WorkerAlgorithmApplyMaskSetData }
  | { readonly ok: false; readonly error: ApiError }

export interface AlgorithmGatewayWorkerAdapter {
  executeAlgorithmReadRoi(
    request: AlgorithmReadRoiWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<AlgorithmReadRoiWorkerResult>
  executeAlgorithmApplyMask(
    request: AlgorithmApplyMaskWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<AlgorithmApplyMaskWorkerResult>
  executeAlgorithmApplyMaskSet?(
    request: AlgorithmApplyMaskSetWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<AlgorithmApplyMaskSetWorkerResult>
}

export interface AlgorithmGatewayOperationsOptions {
  readonly algorithmGatewayWorkerAdapter?: AlgorithmGatewayWorkerAdapter
  readonly nowMs?: () => number
  readonly now?: () => string
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
}

// --- Shared Helpers ---

interface LoadedPinnedVolume {
  readonly regularGrid: RegularGrid
  readonly computeAsset: AssetRef
  readonly computeAssetDiskPath: string
  readonly volumeDigestSha256: string
  readonly revisionContentSha256: string
  readonly dtype: VoxelDtype
  readonly intensityUnit: string
  readonly rescaleUniform: boolean
  readonly rescaleSlope?: number
  readonly rescaleIntercept?: number
  readonly sliceRescale?: ReadonlyArray<{
    readonly zIndex: number
    readonly slope: number
    readonly intercept: number
  }>
}

function bytesPerVoxelForDtype(dtype: VoxelDtype): number {
  if (dtype === "float32") return 4
  if (dtype === "int16" || dtype === "uint16") return 2
  return 1
}

function hasLeakedPathInValue(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInValue(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInValue(entry),
    )
  }
  return false
}

function loadPinnedVolumeForProject(
  store: WorkspaceStore,
  projectId: string,
  volumeRef: ArtifactRef,
): LoadedPinnedVolume {
  const rev = store.getRevision(volumeRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Volume revision ${volumeRef.id}@${volumeRef.revision} does not exist.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Volume ${volumeRef.id}@${volumeRef.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
        },
      },
    )
  }
  if (rev.kind !== "volume") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${volumeRef.id}@${volumeRef.revision} has kind "${rev.kind}", expected "volume".`,
      {
        details: {
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
          actualKind: rev.kind,
        },
      },
    )
  }

  let regularGrid: RegularGrid
  let computeAssetId: string | undefined
  let volumeDigestSha256: string | undefined
  let intensityUnit = "unknown"
  let rescaleUniform = true
  let rescaleSlope: number | undefined
  let rescaleIntercept: number | undefined
  let sliceRescale:
    | Array<{ zIndex: number; slope: number; intercept: number }>
    | undefined

  const ctParsed = CtVolumePayloadSchema.safeParse(rev.payload)
  if (ctParsed.success) {
    regularGrid = ctParsed.data.regularGrid
    computeAssetId = ctParsed.data.computeAssetId
    volumeDigestSha256 = ctParsed.data.ctRawBinarySha256
    intensityUnit = ctParsed.data.intensityUnit
    rescaleUniform = ctParsed.data.rescaleUniform
    rescaleSlope = ctParsed.data.rescaleSlope
    rescaleIntercept = ctParsed.data.rescaleIntercept
    sliceRescale = ctParsed.data.sliceRescale.map((s) => ({
      zIndex: s.zIndex,
      slope: s.slope,
      intercept: s.intercept,
    }))
  } else {
    const niftiParsed = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (niftiParsed.success) {
      regularGrid = niftiParsed.data.regularGrid
      computeAssetId = niftiParsed.data.computeAssetId
      volumeDigestSha256 = niftiParsed.data.rawBinarySha256
      intensityUnit = niftiParsed.data.intensityUnit ?? "arbitrary"
      rescaleSlope = niftiParsed.data.rescaleSlope
      rescaleIntercept = niftiParsed.data.rescaleIntercept
    } else {
      const volParsed = VolumePayloadSchema.safeParse(rev.payload)
      if (!volParsed.success) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Volume ${volumeRef.id}@${volumeRef.revision} payload failed schema validation.`,
          { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
        )
      }
      regularGrid = volParsed.data.grid
      const dataBinding =
        rev.assetBindings.find((b) => b.role === "volume-data") ??
        rev.assetBindings[0]
      computeAssetId = dataBinding?.asset.assetId ?? rev.assets[0]?.assetId
      intensityUnit = volParsed.data.intensityUnit ?? "arbitrary"
      rescaleSlope = volParsed.data.rescaleSlope
      rescaleIntercept = volParsed.data.rescaleIntercept
    }
  }

  if (!computeAssetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${volumeRef.id}@${volumeRef.revision} has no attached binary compute asset.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }

  const assetInfo = store.getAssetDiskPath(computeAssetId)
  if (!assetInfo || !existsSync(assetInfo.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${volumeRef.id}@${volumeRef.revision} binary asset "${computeAssetId}" is missing from immutable storage.`,
      {
        details: {
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
          assetId: computeAssetId,
        },
      },
    )
  }

  return {
    regularGrid,
    computeAsset: assetInfo.asset,
    computeAssetDiskPath: assetInfo.diskPath,
    volumeDigestSha256: volumeDigestSha256 ?? assetInfo.asset.sha256,
    revisionContentSha256: rev.contentSha256,
    dtype: regularGrid.dtype,
    intensityUnit,
    rescaleUniform,
    rescaleSlope,
    rescaleIntercept,
    sliceRescale,
  }
}

function assertArtifactRefOwnedInAuthHook(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawRef: unknown
  readonly label: string
}): void {
  if (params.rawRef === null || typeof params.rawRef !== "object") return
  const refObj = params.rawRef as { id?: unknown; revision?: unknown }
  if (typeof refObj.id !== "string" || refObj.id.trim().length === 0) return
  const artId = refObj.id.trim()

  if (
    typeof refObj.revision === "number" &&
    Number.isInteger(refObj.revision) &&
    refObj.revision >= 1
  ) {
    const rev = params.store.getRevision({ id: artId, revision: refObj.revision })
    if (rev && rev.projectId !== params.projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${params.label} ${artId}@${refObj.revision} does not belong to project "${params.projectId}".`,
        {
          details: {
            projectId: params.projectId,
            artifactId: artId,
            revision: refObj.revision,
          },
        },
      )
    }
  }

  const art = params.store.getArtifact(artId)
  if (art && art.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${params.label} "${artId}" does not belong to project "${params.projectId}".`,
      {
        details: {
          projectId: params.projectId,
          artifactId: artId,
        },
      },
    )
  }
}

function assertArtifactIdOwnedInAuthHook(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawArtifactId: unknown
  readonly label: string
}): void {
  if (
    typeof params.rawArtifactId !== "string" ||
    params.rawArtifactId.trim().length === 0
  ) {
    return
  }
  const artId = params.rawArtifactId.trim()
  const art = params.store.getArtifact(artId)
  if (art && art.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${params.label} "${artId}" does not belong to project "${params.projectId}".`,
      {
        details: {
          projectId: params.projectId,
          artifactId: artId,
        },
      },
    )
  }
}

function assertDraftOwnedInAuthHook(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawDraftId: unknown
}): void {
  const parsed = SafeIdSchema.safeParse(params.rawDraftId)
  if (!parsed.success) return
  const draft = params.store.getDraft(parsed.data)
  if (draft && draft.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${parsed.data}" does not belong to project "${params.projectId}".`,
      {
        details: {
          projectId: params.projectId,
          draftId: parsed.data,
        },
      },
    )
  }
  if (draft && draft.commentGrantId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${parsed.data}" is scoped to comment grant "${draft.commentGrantId}"; external algorithm submissions cannot mutate a grant-scoped draft outside per-voxel ROI enforcement.`,
      {
        details: {
          reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
          draftId: parsed.data,
          commentGrantId: draft.commentGrantId,
        },
      },
    )
  }
}

function assertUploadSessionOwnedInAuthHook(params: {
  readonly store: WorkspaceStore
  readonly workspaceId: string
  readonly projectId: string
  readonly principal: AuthPrincipal
  readonly rawUploadSessionId: unknown
}): void {
  const parsed = SafeIdSchema.safeParse(params.rawUploadSessionId)
  if (!parsed.success) return
  const session = readUploadSessionRecord(params.store.paths.rootDir, parsed.data)
  if (!session) return
  if (
    session.workspaceId !== params.workspaceId ||
    session.projectId !== params.projectId ||
    session.actorId !== params.principal.actorId
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Upload session "${parsed.data}" is not accessible for project "${params.projectId}" or caller "${params.principal.actorId}".`,
      {
        details: {
          reason: "UPLOAD_SESSION_FORBIDDEN",
          uploadSessionId: parsed.data,
          projectId: params.projectId,
        },
      },
    )
  }
}

function assertPrincipalSegmentsAllowed(
  principal: AuthPrincipal,
  segmentIds: readonly (string | undefined)[],
): void {
  const allowedRaw = (principal as { allowedSegments?: unknown }).allowedSegments
  if (!Array.isArray(allowedRaw)) return
  const allowed = new Set(
    allowedRaw.filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    ),
  )
  for (const rawSegId of segmentIds) {
    if (!rawSegId) continue
    const segId = rawSegId.trim()
    if (!segId) continue
    if (!allowed.has(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to access or submit segment "${segId}".`,
        {
          details: {
            reason: "SEGMENT_NOT_AUTHORIZED",
            segmentId: segId,
          },
          suggestions: [
            "Ensure the principal's allowedSegments scope includes the target segment.",
          ],
        },
      )
    }
  }
}

function validateStagedUploadFile(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly actorId: string
  readonly uploadSessionId: string
  readonly fileName: string
  readonly expectedSha256?: string
  readonly expectedByteLength?: number
  readonly nowMs?: () => number
}): {
  readonly sessionExpiresAt: string
  readonly stagedFilePath: string
  readonly uploadFilesDir: string
  readonly measuredSha256: string
  readonly measuredByteLength: number
  readonly mediaType: string
} {
  const session = readUploadSessionRecord(
    params.store.paths.rootDir,
    params.uploadSessionId,
  )
  if (!session) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Upload session "${params.uploadSessionId}" does not exist in workspace "${params.store.workspaceId}".`,
      {
        details: {
          reason: "UPLOAD_SESSION_NOT_FOUND",
          uploadSessionId: params.uploadSessionId,
        },
      },
    )
  }

  if (
    session.workspaceId !== params.store.workspaceId ||
    session.projectId !== params.projectId ||
    session.actorId !== params.actorId
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Upload session "${params.uploadSessionId}" is not accessible for this project or caller.`,
      {
        details: {
          reason: "UPLOAD_SESSION_FORBIDDEN",
          uploadSessionId: params.uploadSessionId,
        },
      },
    )
  }

  const nowMs = params.nowMs ? params.nowMs() : Date.now()
  if (isUploadSessionExpired(session, nowMs)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Upload session "${params.uploadSessionId}" expired at ${session.expiresAt} and cannot be submitted.`,
      {
        details: {
          reason: "UPLOAD_EXPIRED",
          uploadSessionId: params.uploadSessionId,
          expiresAt: session.expiresAt,
        },
        suggestions: [
          "Create a fresh scoped upload session via POST /v1/uploads and re-upload the external algorithm output.",
        ],
      },
    )
  }

  const fileMeta = session.files.find((f) => f.fileName === params.fileName)
  if (!fileMeta) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Staged file "${params.fileName}" was not found in upload session "${params.uploadSessionId}".`,
      {
        details: {
          reason: "UPLOAD_FILE_NOT_FOUND",
          uploadSessionId: params.uploadSessionId,
          fileName: params.fileName,
          availableFiles: session.files.map((f) => f.fileName),
        },
      },
    )
  }

  const filesDir = uploadSessionFilesDir(
    params.store.paths.rootDir,
    params.uploadSessionId,
  )
  const stagedFilePath = resolveContainedPath(
    params.store.paths.rootDir,
    "staging",
    "uploads",
    params.uploadSessionId,
    "files",
    fileMeta.fileName,
  )
  if (!existsSync(stagedFilePath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Staged file "${fileMeta.fileName}" is missing from disk in upload session "${params.uploadSessionId}".`,
      {
        details: {
          reason: "UPLOAD_FILE_MISSING",
          uploadSessionId: params.uploadSessionId,
          fileName: fileMeta.fileName,
        },
      },
    )
  }

  // Defense-in-depth D11 / AC3 executable/plugin check BEFORE reading/parsing payload!
  assertStagedFileNotExecutableOrPlugin(
    stagedFilePath,
    fileMeta.fileName,
    fileMeta.mediaType,
  )

  // Re-measure actual bytes and SHA-256 directly from disk
  const measured = hashFileStreamingSync(stagedFilePath)
  if (
    measured.byteLength !== fileMeta.byteLength ||
    measured.sha256 !== fileMeta.sha256
  ) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Staged file "${fileMeta.fileName}" failed integrity verification against server-measured upload digest.`,
      {
        details: {
          reason: "UPLOAD_DIGEST_MISMATCH",
          uploadSessionId: params.uploadSessionId,
          fileName: fileMeta.fileName,
        },
      },
    )
  }

  if (
    params.expectedSha256 !== undefined &&
    params.expectedSha256 !== measured.sha256
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Caller expectedSha256 does not match Core-measured uploaded file SHA-256 digest.",
      {
        details: {
          reason: "UPLOAD_DIGEST_MISMATCH",
          expectedSha256: params.expectedSha256,
          measuredSha256: measured.sha256,
        },
      },
    )
  }

  if (
    params.expectedByteLength !== undefined &&
    params.expectedByteLength !== measured.byteLength
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Caller expectedByteLength (${params.expectedByteLength}) does not match Core-measured uploaded file size (${measured.byteLength} bytes).`,
      {
        details: {
          reason: "UPLOAD_BYTE_LENGTH_MISMATCH",
          expectedByteLength: params.expectedByteLength,
          measuredByteLength: measured.byteLength,
        },
      },
    )
  }

  return {
    sessionExpiresAt: session.expiresAt,
    stagedFilePath,
    uploadFilesDir: filesDir,
    measuredSha256: measured.sha256,
    measuredByteLength: measured.byteLength,
    mediaType: fileMeta.mediaType,
  }
}

function validateDeclaredInputsAndGrid(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly input: AlgorithmSubmitResultInput
}): {
  readonly loadedVolume: LoadedPinnedVolume
  readonly loadedSegmentation: {
    readonly revision: ReturnType<WorkspaceStore["getRevision"]>
    readonly segPayload: NormalizedSegmentationPayload
  } | null
  readonly verifiedInputDigestSha256: string
} {
  const { store, projectId, input } = params
  const loadedVolume = loadPinnedVolumeForProject(
    store,
    projectId,
    input.declaredInputs.sourceVolume,
  )

  if (
    input.declaredInputs.sourceVolumeDigestSha256 !==
      loadedVolume.volumeDigestSha256 &&
    input.declaredInputs.sourceVolumeDigestSha256 !==
      loadedVolume.computeAsset.sha256
  ) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Declared sourceVolumeDigestSha256 does not match pinned volume ${input.declaredInputs.sourceVolume.id}@${input.declaredInputs.sourceVolume.revision}.`,
      {
        details: {
          reason: "INPUT_DIGEST_MISMATCH",
          field: "declaredInputs.sourceVolumeDigestSha256",
          declaredDigest: input.declaredInputs.sourceVolumeDigestSha256,
          verifiedDigest: loadedVolume.volumeDigestSha256,
        },
        suggestions: [
          "Fetch the pinned source volume digest via algorithm.readRoiInput or GET /v1/artifacts/:id/revisions/:rev before submitting.",
        ],
      },
    )
  }

  // Strict spatial frameId + RegularGrid equality check
  assertGridsMatchForBoolean(
    loadedVolume.regularGrid,
    input.targetGrid,
    "algorithm.submitResult targetGrid vs pinned sourceVolume",
  )

  let loadedSegmentation: {
    readonly revision: ReturnType<WorkspaceStore["getRevision"]>
    readonly segPayload: NormalizedSegmentationPayload
  } | null = null

  if (input.declaredInputs.sourceSegmentation) {
    const segRef = input.declaredInputs.sourceSegmentation
    const loaded = loadPinnedSegmentationForProject(store, projectId, segRef)
    assertGridsMatchForBoolean(
      loaded.segPayload.regularGrid,
      input.targetGrid,
      "algorithm.submitResult targetGrid vs pinned sourceSegmentation",
    )

    if (input.declaredInputs.sourceSegmentationContentDigestSha256) {
      const declSegDigest =
        input.declaredInputs.sourceSegmentationContentDigestSha256
      if (
        declSegDigest !== loaded.segPayload.contentDigestSha256 &&
        declSegDigest !== loaded.segPayload.segmentationLogicalDigestSha256
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Declared sourceSegmentationContentDigestSha256 does not match pinned segmentation ${segRef.id}@${segRef.revision}.`,
          {
            details: {
              reason: "INPUT_DIGEST_MISMATCH",
              field: "declaredInputs.sourceSegmentationContentDigestSha256",
              declaredDigest: declSegDigest,
              verifiedContentDigest: loaded.segPayload.contentDigestSha256,
              verifiedLogicalDigest:
                loaded.segPayload.segmentationLogicalDigestSha256,
            },
          },
        )
      }
    }

    loadedSegmentation = loaded
  } else if (input.declaredInputs.sourceSegmentationContentDigestSha256) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Declared sourceSegmentationContentDigestSha256 requires declaredInputs.sourceSegmentation to be specified.",
      {
        details: {
          reason: "INPUT_DIGEST_MISMATCH",
          field: "declaredInputs.sourceSegmentationContentDigestSha256",
        },
      },
    )
  }

  if (input.declaredInputs.sourceSegmentLogicalMaskSha256) {
    const declMaskDigest = input.declaredInputs.sourceSegmentLogicalMaskSha256
    const targetSegId =
      input.maskPayload?.targetSegmentId ?? input.measurementPayload?.segmentId
    if (!loadedSegmentation || !input.declaredInputs.sourceSegmentation) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Declared sourceSegmentLogicalMaskSha256 requires declaredInputs.sourceSegmentation to be specified.",
        {
          details: {
            reason: "INPUT_DIGEST_MISMATCH",
            field: "declaredInputs.sourceSegmentLogicalMaskSha256",
            declaredDigest: declMaskDigest,
          },
        },
      )
    }
    if (!targetSegId) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Declared sourceSegmentLogicalMaskSha256 requires a target segmentId (maskPayload.targetSegmentId or measurementPayload.segmentId).",
        {
          details: {
            reason: "INPUT_DIGEST_MISMATCH",
            field: "declaredInputs.sourceSegmentLogicalMaskSha256",
            declaredDigest: declMaskDigest,
          },
        },
      )
    }
    const segRef = input.declaredInputs.sourceSegmentation
    const seg = loadedSegmentation.segPayload.segments.find(
      (s) => s.segmentId === targetSegId,
    )
    if (!seg) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Declared sourceSegmentLogicalMaskSha256 cannot be verified because segment "${targetSegId}" does not exist in ${segRef.id}@${segRef.revision}.`,
        {
          details: {
            reason: "INPUT_DIGEST_MISMATCH",
            field: "declaredInputs.sourceSegmentLogicalMaskSha256",
            segmentId: targetSegId,
            declaredDigest: declMaskDigest,
          },
        },
      )
    }
    if (seg.logicalMaskSha256 !== declMaskDigest) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Declared sourceSegmentLogicalMaskSha256 does not match segment "${seg.segmentId}" in ${segRef.id}@${segRef.revision}.`,
        {
          details: {
            reason: "INPUT_DIGEST_MISMATCH",
            field: "declaredInputs.sourceSegmentLogicalMaskSha256",
            segmentId: seg.segmentId,
            declaredDigest: declMaskDigest,
            verifiedDigest: seg.logicalMaskSha256,
          },
        },
      )
    }
  }

  const verifiedInputDigestSha256 = sha256CanonicalJson({
    version: 1,
    sourceVolume: input.declaredInputs.sourceVolume,
    sourceVolumeDigestSha256: loadedVolume.volumeDigestSha256,
    sourceSegmentation: input.declaredInputs.sourceSegmentation ?? null,
    sourceSegmentationContentDigestSha256:
      loadedSegmentation?.segPayload.contentDigestSha256 ?? null,
    authorizedRoiIjk: input.authorizedRoiIjk ?? null,
  })

  return {
    loadedVolume,
    loadedSegmentation,
    verifiedInputDigestSha256,
  }
}

function validateOpenDraftForAlgorithmMask(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly targetGrid: RegularGrid
  readonly targetSegmentId: string
}) {
  const draft = params.store.getDraft(params.draftId)
  if (!draft) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Draft "${params.draftId}" does not exist.`,
      { details: { draftId: params.draftId } },
    )
  }
  if (draft.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${params.draftId}" does not belong to project "${params.projectId}".`,
      { details: { draftId: params.draftId, projectId: params.projectId } },
    )
  }
  if (draft.commentGrantId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${draft.draftId}" is scoped to comment grant "${draft.commentGrantId}"; external algorithm submissions cannot mutate a grant-scoped draft outside per-voxel ROI enforcement.`,
      {
        details: {
          reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
          draftId: draft.draftId,
          commentGrantId: draft.commentGrantId,
        },
      },
    )
  }
  if (draft.status !== "open") {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft "${draft.draftId}" has status "${draft.status}" and is no longer open for external algorithm updates.`,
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
    draft.artifactId !== params.expectedHead.id ||
    draft.head.revision !== params.expectedHead.revision
  ) {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft "${draft.draftId}" head is ${draft.head.id}@${draft.head.revision}, expected ${params.expectedHead.id}@${params.expectedHead.revision}.`,
      {
        details: {
          reason: "STALE_DRAFT_HEAD",
          draftId: draft.draftId,
          artifactId: draft.artifactId,
          expectedRevision: params.expectedHead.revision,
          currentHeadRevision: draft.head.revision,
        },
        suggestions: [
          "Inspect the current draft head via draft.inspect and resubmit against the latest head revision.",
        ],
      },
    )
  }

  const { revision: draftHeadRev, segPayload: draftPayload } =
    loadPinnedSegmentationForProject(
      params.store,
      params.projectId,
      params.expectedHead,
    )
  assertGridsMatchForBoolean(
    params.targetGrid,
    draftPayload.regularGrid,
    "algorithm.submitResult targetGrid vs open draft head",
  )

  const targetSegment = draftPayload.segments.find(
    (s) => s.segmentId === params.targetSegmentId,
  )
  if (!targetSegment) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Target segment "${params.targetSegmentId}" does not exist in draft head ${params.expectedHead.id}@${params.expectedHead.revision}.`,
      {
        details: {
          reason: "SEGMENT_NOT_FOUND",
          draftId: draft.draftId,
          segmentId: params.targetSegmentId,
          availableSegmentIds: draftPayload.segments.map((s) => s.segmentId),
        },
      },
    )
  }

  return { draft, draftHeadRev, draftPayload, targetSegment }
}

function validateMaskGeometryAndLength(params: {
  readonly targetGrid: RegularGrid
  readonly maskPayload: NonNullable<AlgorithmSubmitResultInput["maskPayload"]>
  readonly authorizedRoiIjk?: [number, number, number, number, number, number]
  readonly measuredByteLength: number
}): void {
  const { targetGrid, maskPayload, authorizedRoiIjk, measuredByteLength } =
    params

  if (maskPayload.dtype !== "uint8") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Unsupported mask dtype "${maskPayload.dtype}". Binary mask submissions require dtype "uint8" with values strictly in {0, 1}.`,
      {
        details: {
          reason: "UNSUPPORTED_MASK_DTYPE",
          declaredDtype: maskPayload.dtype,
          supportedDtypes: ["uint8"],
        },
        suggestions: [
          'Encode binary masks as uint8 ({0, 1}) and specify maskPayload.dtype = "uint8".',
        ],
      },
    )
  }

  const [nx, ny, nz] = targetGrid.dimensionsXYZ
  const [rx, ry, rz] = maskPayload.dimensionsXYZ
  const [ox, oy, oz] = maskPayload.offsetIjk ?? [0, 0, 0]

  if (ox + rx > nx || oy + ry > ny || oz + rz > nz) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Submitted mask ROI [${ox}..${ox + rx}, ${oy}..${oy + ry}, ${oz}..${oz + rz}] exceeds targetGrid dimensions [${nx}, ${ny}, ${nz}].`,
      {
        details: {
          reason: "OUT_OF_GRID_BOUNDS",
          submittedRoiIjk: [ox, ox + rx, oy, oy + ry, oz, oz + rz],
          dimensionsXYZ: [nx, ny, nz],
        },
      },
    )
  }

  if (authorizedRoiIjk) {
    const [, ax1, , ay1, , az1] = authorizedRoiIjk
    if (ax1 > nx || ay1 > ny || az1 > nz) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `authorizedRoiIjk [${authorizedRoiIjk.join(", ")}] exceeds targetGrid dimensions [${nx}, ${ny}, ${nz}].`,
        {
          details: {
            reason: "OUT_OF_GRID_BOUNDS",
            authorizedRoiIjk,
            dimensionsXYZ: [nx, ny, nz],
          },
        },
      )
    }
  }

  const format = maskPayload.format ?? "raw-u8"
  const expectedBytes =
    format === "raw-u8" ? rx * ry * rz : rz * ry * Math.ceil(rx / 8)
  if (measuredByteLength !== expectedBytes) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Uploaded ${format} mask byte length (${measuredByteLength}) does not match declared dimensionsXYZ [${rx}, ${ry}, ${rz}] (expected ${expectedBytes} bytes).`,
      {
        details: {
          reason: "MASK_BYTE_LENGTH_MISMATCH",
          format,
          dimensionsXYZ: [rx, ry, rz],
          expectedByteLength: expectedBytes,
          actualByteLength: measuredByteLength,
        },
      },
    )
  }
}

function parseVerifiedMeasurementJson(params: {
  readonly stagedFilePath: string
  readonly measuredByteLength: number
}): { readonly data: Record<string, unknown>; readonly dataDigestSha256: string } {
  if (params.measuredByteLength > MAX_MEASUREMENT_JSON_BYTES) {
    throw new CoreStoreError(
      "LIMIT_EXCEEDED",
      `Uploaded measurement JSON (${params.measuredByteLength} bytes) exceeds maximum limit of ${MAX_MEASUREMENT_JSON_BYTES} bytes.`,
      {
        details: {
          reason: "MEASUREMENT_JSON_TOO_LARGE",
          byteLength: params.measuredByteLength,
          maxBytes: MAX_MEASUREMENT_JSON_BYTES,
        },
      },
    )
  }

  let parsed: unknown
  try {
    const rawText = readFileSync(params.stagedFilePath, "utf8")
    parsed = JSON.parse(rawText)
  } catch {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Uploaded derived-measurement file is not valid UTF-8 JSON.",
      { details: { reason: "INVALID_MEASUREMENT_JSON" } },
    )
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Uploaded derived-measurement JSON payload must be a top-level JSON object.",
      { details: { reason: "INVALID_MEASUREMENT_JSON_ROOT" } },
    )
  }

  if (hasLeakedPathInValue(parsed)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Uploaded derived-measurement JSON payload must not contain local filesystem paths.",
      { details: { reason: "LOCAL_PATH_IN_MEASUREMENT_JSON" } },
    )
  }

  const data = parsed as Record<string, unknown>
  return {
    data,
    dataDigestSha256: sha256CanonicalJson(data),
  }
}

function resolveSegmentCheckpointPath(
  store: WorkspaceStore,
  seg: SegmentationSegmentRecord,
): string | null {
  if (seg.checkpointIndex.empty) return null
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
      `Checkpoint asset "${ckptAsset.assetId}" for segment "${seg.segmentId}" is missing from immutable storage.`,
      { details: { segmentId: seg.segmentId, assetId: ckptAsset.assetId } },
    )
  }
  return diskPath
}

function buildUpdatedSegmentRecord(
  staged: WorkerStagedSegmentResult,
  ckptAsset: AssetRef | null,
  previous?: SegmentationSegmentRecord,
  declaredAlgorithm?: { algorithmName: string; algorithmVersion: string },
): SegmentationSegmentRecord {
  return SegmentationSegmentRecordSchema.parse({
    segmentId: staged.segmentId,
    segmentNumber: staged.segmentNumber,
    label: staged.label,
    ...(previous?.description ? { description: previous.description } : {}),
    algorithmType: "AUTOMATIC",
    algorithmName: declaredAlgorithm
      ? `${declaredAlgorithm.algorithmName}@${declaredAlgorithm.algorithmVersion}`
      : previous?.algorithmName,
    ...(previous?.segmentedPropertyCategory
      ? { segmentedPropertyCategory: previous.segmentedPropertyCategory }
      : {}),
    ...(previous?.segmentedPropertyType
      ? { segmentedPropertyType: previous.segmentedPropertyType }
      : {}),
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
    checkpointIndex: staged.checkpointManifest,
    sourceFrameCount: 0,
    sourceSopReferences: [],
  })
}

function computeCollectionDigests(
  regularGrid: RegularGrid,
  segments: readonly SegmentationSegmentRecord[],
): { contentDigestSha256: string; segmentationLogicalDigestSha256: string } {
  const sorted = [...segments].sort((a, b) =>
    a.segmentId.localeCompare(b.segmentId),
  )
  const contentDigestSha256 = sha256CanonicalJson({
    version: 1,
    grid: regularGrid,
    segments: sorted.map((s) => ({
      segmentId: s.segmentId,
      objectDigestSha256: s.objectDigestSha256,
    })),
  })
  const segmentationLogicalDigestSha256 = sha256CanonicalJson({
    version: 1,
    grid: regularGrid,
    segments: sorted.map((s) => ({
      segmentId: s.segmentId,
      logicalMaskSha256: s.logicalMaskSha256,
    })),
  })
  return { contentDigestSha256, segmentationLogicalDigestSha256 }
}

function collectPreservedSegmentAssets(
  segments: readonly SegmentationSegmentRecord[],
): Array<{ readonly role: string; readonly asset: AssetRef }> {
  const out: Array<{ readonly role: string; readonly asset: AssetRef }> = []
  for (const seg of segments) {
    if (seg.checkpointAsset) {
      out.push({
        role: `segment-${seg.segmentNumber}-checkpoint`,
        asset: seg.checkpointAsset,
      })
    }
  }
  return out
}

function dedupArtifactRefs(refs: readonly ArtifactRef[]): ArtifactRef[] {
  const seen = new Set<string>()
  const out: ArtifactRef[] = []
  for (const ref of refs) {
    const key = `${ref.id}@${ref.revision}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push(ref)
    }
  }
  return out
}

export function estimateAlgorithmMaskMemoryBytes(
  targetGrid: RegularGrid,
  subDimsXYZ: readonly [number, number, number],
  existingTargetSeg?: SegmentationSegmentRecord | null,
): number {
  const [nx, ny] = targetGrid.dimensionsXYZ
  const subVoxels = subDimsXYZ[0] * subDimsXYZ[1] * subDimsXYZ[2]
  let unionVoxels = subVoxels
  const oldBbox = existingTargetSeg?.checkpointIndex.bboxXYZ
  if (oldBbox && !existingTargetSeg?.checkpointIndex.empty) {
    const oldVoxels =
      (oldBbox[1] - oldBbox[0]) *
      (oldBbox[3] - oldBbox[2]) *
      (oldBbox[5] - oldBbox[4])
    unionVoxels = Math.max(subVoxels, oldVoxels + subVoxels)
  }
  return Math.max(4096, unionVoxels * 2 + subVoxels * 2 + nx * ny)
}

function buildEmptyStagedSegmentResult(params: {
  readonly targetGrid: RegularGrid
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
}): {
  readonly staged: WorkerStagedSegmentResult
  readonly delta: AlgorithmMaskDeltaSummary
} {
  const [nx, ny, nz] = params.targetGrid.dimensionsXYZ
  const emptySliceDigest = sha256Bytes(
    Buffer.from(`empty-slice\0${ny}x${nx}`, "ascii"),
  )
  const sliceDigestsSha256 = Array.from({ length: nz }, () => emptySliceDigest)
  const logicalMaskSha256 = sha256CanonicalJson({
    version: 1,
    dimensionsXYZ: [nx, ny, nz],
    sliceDigests: sliceDigestsSha256,
  })
  const objectDigestSha256 = sha256CanonicalJson({
    version: 1,
    grid: params.targetGrid,
    segmentId: params.segmentId,
    segmentNumber: params.segmentNumber,
    label: params.label,
    segmentedPropertyCategory: null,
    segmentedPropertyType: null,
    sliceDigestsSha256,
  })
  const checkpointManifest = {
    schemaVersion: SCHEMA_VERSION,
    encodingVersion: MASK_CHECKPOINT_ENCODING_VERSION,
    codec: "zstd" as const,
    compressionLevel: 3,
    chunkDepthZ: 16,
    segmentNumber: params.segmentNumber,
    segmentLabel: params.label,
    referenceGrid: params.targetGrid,
    empty: true,
    bboxXYZ: null,
    localDimsXYZ: [0, 0, 0] as [number, number, number],
    rowStrideBytes: 0,
    voxelCount: 0,
    logicalMaskSha256,
    payloadByteLength: 0,
    indexByteLength: 0,
    chunks: [],
  }
  const staged: WorkerStagedSegmentResult = {
    segmentId: params.segmentId,
    segmentNumber: params.segmentNumber,
    label: params.label,
    voxelCount: 0,
    volumeMm3: 0,
    volumeMl: 0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    sliceDigestsSha256,
    logicalMaskSha256,
    objectDigestSha256,
    checkpointManifest,
    stagedCheckpointFileName: null,
    stagedCheckpointSha256: null,
    stagedCheckpointByteLength: 0,
  }
  const delta: AlgorithmMaskDeltaSummary = {
    segmentId: params.segmentId,
    segmentNumber: params.segmentNumber,
    label: params.label,
    beforeVoxelCount: 0,
    afterVoxelCount: 0,
    addedVoxelCount: 0,
    removedVoxelCount: 0,
    changedVoxelCount: 0,
    netDeltaVoxels: 0,
    beforeVolumeMm3: 0,
    afterVolumeMm3: 0,
    afterVolumeMl: 0,
    actualChangedBboxIjk: null,
    changedSlices: [],
    outOfRoiChangedVoxelCount: 0,
    logicalMaskSha256,
    objectDigestSha256,
    isNoOp: true,
  }
  return { staged, delta }
}

function buildCoreMeasuredSegmentSummary(
  seg: SegmentationSegmentRecord,
): CoreMeasuredSegmentSummary {
  return {
    segmentId: seg.segmentId,
    segmentNumber: seg.segmentNumber,
    label: seg.label,
    empty: seg.voxelCount === 0,
    voxelCount: seg.voxelCount,
    volumeMm3: seg.volumeMm3,
    volumeMl: seg.volumeMl,
    bboxIjk: seg.bboxIjk,
    logicalMaskSha256: seg.logicalMaskSha256,
    objectDigestSha256: seg.objectDigestSha256,
  }
}

function buildExternalAlgorithmProvenance(params: {
  readonly input: AlgorithmSubmitResultInput
  readonly principal: AuthPrincipal
  readonly submittedAt: string
  readonly uploadSessionId: string | null
  readonly uploadFileName: string | null
  readonly uploadExpiresAt: string | null
  readonly measuredUploadSha256: string | null
  readonly measuredUploadByteLength: number
  readonly verifiedInputDigestSha256: string
  readonly measuredOutputDigestSha256: string
  readonly maskDelta: AlgorithmMaskDeltaSummary | null
  readonly predictionStatus?: AlgorithmPredictionStatus
  readonly segmentSummaries?: readonly CoreMeasuredSegmentSummary[]
  readonly overlapPairCount?: number
}): ExternalAlgorithmProvenance {
  const { input, principal, maskDelta } = params
  const summaries = params.segmentSummaries
  const segmentCount = summaries ? summaries.length : undefined
  const nonEmptySegmentCount = summaries
    ? summaries.filter((s) => !s.empty).length
    : undefined
  const emptySegmentCount = summaries
    ? summaries.filter((s) => s.empty).length
    : undefined

  return ExternalAlgorithmProvenanceSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    resultType: input.resultType,
    callerDeclared: {
      algorithmName: input.declaredAlgorithm.algorithmName,
      algorithmVersion: input.declaredAlgorithm.algorithmVersion,
      environment: input.declaredAlgorithm.environment,
      ...(input.declaredAlgorithm.modelId
        ? { modelId: input.declaredAlgorithm.modelId }
        : {}),
      ...(input.declaredAlgorithm.modelVersion
        ? { modelVersion: input.declaredAlgorithm.modelVersion }
        : {}),
      ...(input.declaredAlgorithm.weightsSha256
        ? { weightsSha256: input.declaredAlgorithm.weightsSha256 }
        : {}),
      ...(input.declaredAlgorithm.device
        ? { device: input.declaredAlgorithm.device }
        : {}),
      ...(input.declaredAlgorithm.durationMs !== undefined
        ? { durationMs: input.declaredAlgorithm.durationMs }
        : {}),
      parameters: input.declaredAlgorithm.parameters,
      parametersHash: sha256CanonicalJson(input.declaredAlgorithm.parameters),
      ...(input.declaredAlgorithm.description
        ? { description: input.declaredAlgorithm.description }
        : {}),
      declaredInputs: {
        sourceVolume: input.declaredInputs.sourceVolume,
        sourceVolumeDigestSha256: input.declaredInputs.sourceVolumeDigestSha256,
        sourceSegmentation: input.declaredInputs.sourceSegmentation ?? null,
        sourceSegmentationContentDigestSha256:
          input.declaredInputs.sourceSegmentationContentDigestSha256 ?? null,
        sourceSegmentLogicalMaskSha256:
          input.declaredInputs.sourceSegmentLogicalMaskSha256 ?? null,
        verifiedInputDigestSha256:
          input.declaredInputs.verifiedInputDigestSha256 ?? null,
      },
    },
    coreMeasured: {
      actorId: principal.actorId,
      actorType: principal.actorType ?? "service",
      principalKind: principal.principalKind,
      submittedAt: params.submittedAt,
      uploadSessionId: params.uploadSessionId,
      uploadFileName: params.uploadFileName,
      uploadExpiresAt: params.uploadExpiresAt,
      measuredUploadSha256: params.measuredUploadSha256,
      measuredUploadByteLength: params.measuredUploadByteLength,
      verifiedInputDigestSha256: params.verifiedInputDigestSha256,
      measuredOutputDigestSha256: params.measuredOutputDigestSha256,
      changedVoxelCount: maskDelta ? maskDelta.changedVoxelCount : null,
      addedVoxelCount: maskDelta ? maskDelta.addedVoxelCount : null,
      removedVoxelCount: maskDelta ? maskDelta.removedVoxelCount : null,
      netDeltaVoxels: maskDelta ? maskDelta.netDeltaVoxels : null,
      actualChangedBboxIjk: maskDelta ? maskDelta.actualChangedBboxIjk : null,
      authorizedRoiIjk: input.authorizedRoiIjk ?? null,
      outOfRoiChangedVoxelCount: 0,
      executablePluginRejectedCheckPassed: true,
      ...(params.predictionStatus !== undefined
        ? { predictionStatus: params.predictionStatus }
        : {}),
      ...(segmentCount !== undefined ? { segmentCount } : {}),
      ...(nonEmptySegmentCount !== undefined ? { nonEmptySegmentCount } : {}),
      ...(emptySegmentCount !== undefined ? { emptySegmentCount } : {}),
      ...(params.overlapPairCount !== undefined
        ? { overlapPairCount: params.overlapPairCount }
        : {}),
      ...(summaries ? { segmentSummaries: [...summaries] } : {}),
    },
  })
}

// --- Operation Registration ---

export function registerBuiltinAlgorithmOperations(
  registry: OperationRegistry,
  options?: AlgorithmGatewayOperationsOptions,
): OperationRegistry {
  // 1. algorithm.readRoiInput (sync read)
  registry.register<AlgorithmReadRoiInput, AlgorithmReadRoiInputOutput>({
    id: ALGORITHM_READ_ROI_OP_ID,
    version: ALGORITHM_GATEWAY_VERSION,
    description:
      "Reads an authorized pinned ROI subvolume (and optional binary segment mask) with exact voxel offset, shifted RegularGrid, crop-to-source affine transform, and Core-measured SHA-256 input digests for external algorithms.",
    inputSchema: AlgorithmReadRoiInputSchema,
    outputSchema: AlgorithmReadRoiInputOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        sourceVolume?: unknown
        sourceSegmentation?: unknown
        segmentId?: unknown
      }
      assertArtifactRefOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.sourceVolume,
        label: "Source volume",
      })
      assertArtifactRefOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.sourceSegmentation,
        label: "Source segmentation",
      })
      if (typeof body.segmentId === "string" && body.segmentId.trim()) {
        assertPrincipalSegmentsAllowed(principal, [body.segmentId])
      }
    },
    async execute(input, ctx) {
      if (!options?.algorithmGatewayWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker algorithm gateway adapter is not configured for algorithm.readRoiInput.",
          { retryable: true },
        )
      }
      const projectId = ctx.projectId!
      const loadedVol = loadPinnedVolumeForProject(
        ctx.store,
        projectId,
        input.sourceVolume,
      )
      const [nx, ny, nz] = loadedVol.regularGrid.dimensionsXYZ
      const [x0, x1, y0, y1, z0, z1] = input.roiIjk
      if (x1 > nx || y1 > ny || z1 > nz) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Requested roiIjk [${input.roiIjk.join(", ")}] is out of bounds for volume grid [${nx}, ${ny}, ${nz}].`,
          {
            details: {
              reason: "OUT_OF_GRID_BOUNDS",
              roiIjk: input.roiIjk,
              dimensionsXYZ: [nx, ny, nz],
            },
          },
        )
      }

      let segPayload: NormalizedSegmentationPayload | null = null
      let targetSeg: SegmentationSegmentRecord | null = null
      let workerSegInput:
        | AlgorithmReadRoiWorkerRequest["segment"]
        | null = null

      if (input.sourceSegmentation && input.segmentId) {
        const loadedSeg = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.sourceSegmentation,
        )
        assertGridsMatchForBoolean(
          loadedVol.regularGrid,
          loadedSeg.segPayload.regularGrid,
          "algorithm.readRoiInput sourceVolume vs sourceSegmentation",
        )
        segPayload = loadedSeg.segPayload
        const foundSeg = segPayload.segments.find(
          (s) => s.segmentId === input.segmentId,
        )
        if (!foundSeg) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Segment "${input.segmentId}" does not exist in segmentation ${input.sourceSegmentation.id}@${input.sourceSegmentation.revision}.`,
            {
              details: {
                reason: "SEGMENT_NOT_FOUND",
                segmentId: input.segmentId,
                availableSegmentIds: segPayload.segments.map((s) => s.segmentId),
              },
            },
          )
        }
        targetSeg = foundSeg
        workerSegInput = {
          segmentId: foundSeg.segmentId,
          segmentNumber: foundSeg.segmentNumber,
          label: foundSeg.label,
          checkpointPayloadPath: resolveSegmentCheckpointPath(
            ctx.store,
            foundSeg,
          ),
          checkpointManifest: foundSeg.checkpointIndex,
        }
      }

      const roiVoxels = (x1 - x0) * (y1 - y0) * (z1 - z0)
      const estBytes =
        4096 +
        (input.includeVolumeData
          ? roiVoxels * bytesPerVoxelForDtype(loadedVol.dtype) * 2
          : 0) +
        (workerSegInput ? roiVoxels * 2 + nx * ny : 0)
      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      evaluateHeavyMemoryBudget({
        estimatedBytes: estBytes,
        budget,
        contextLabel: ALGORITHM_READ_ROI_OP_ID,
        suggestions: [
          "Request a smaller roiIjk or set includeVolumeData=false to inspect metadata only.",
        ],
        details: { roiIjk: input.roiIjk },
      })

      const workerRes =
        await options.algorithmGatewayWorkerAdapter.executeAlgorithmReadRoi(
          {
            grid: loadedVol.regularGrid,
            roiIjk: input.roiIjk,
            includeVolumeData: input.includeVolumeData,
            volumeAssetPath: input.includeVolumeData
              ? loadedVol.computeAssetDiskPath
              : null,
            volumeDtype: loadedVol.dtype,
            segment: workerSegInput,
            maskEncoding: input.maskEncoding,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            limits: {
              maxMemoryBytes: budget.maxWorkerBytes,
              reservedInteractiveBytes: budget.reservedInteractiveBytes,
            },
          },
          { signal: ctx.signal },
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

      const data = workerRes.result
      const roiSliceRescale = loadedVol.sliceRescale
        ? loadedVol.sliceRescale
            .filter((s) => s.zIndex >= z0 && s.zIndex < z1)
            .map((s) => ({
              zIndex: s.zIndex,
              slope: s.slope,
              intercept: s.intercept,
            }))
        : undefined

      const volumeRoi = data.volumeRoi
        ? {
            ...data.volumeRoi,
            rescaleUniform: loadedVol.rescaleUniform,
            ...(loadedVol.rescaleSlope !== undefined
              ? { rescaleSlope: loadedVol.rescaleSlope }
              : {}),
            ...(loadedVol.rescaleIntercept !== undefined
              ? { rescaleIntercept: loadedVol.rescaleIntercept }
              : {}),
            ...(roiSliceRescale && roiSliceRescale.length > 0
              ? { sliceRescale: roiSliceRescale }
              : {}),
          }
        : null

      const verifiedInputDigestSha256 = sha256CanonicalJson({
        version: 1,
        sourceVolume: input.sourceVolume,
        sourceVolumeDigestSha256: loadedVol.volumeDigestSha256,
        sourceSegmentation: input.sourceSegmentation ?? null,
        segmentId: targetSeg?.segmentId ?? null,
        sourceSegmentationContentDigestSha256:
          segPayload?.contentDigestSha256 ?? null,
        sourceSegmentLogicalMaskSha256: targetSeg?.logicalMaskSha256 ?? null,
        roiIjk: input.roiIjk,
        volumeRoiSha256: volumeRoi?.sha256 ?? null,
        maskRoiSha256: data.maskRoi?.sha256 ?? null,
      })

      const measuredAt = options?.now
        ? options.now()
        : new Date(options?.nowMs ? options.nowMs() : Date.now()).toISOString()

      return AlgorithmReadRoiInputOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        actorId: ctx.principal.actorId,
        measuredAt,
        sourceVolume: input.sourceVolume,
        sourceVolumeDigestSha256: loadedVol.volumeDigestSha256,
        sourceVolumeContentSha256: loadedVol.revisionContentSha256,
        sourceGrid: loadedVol.regularGrid,
        intensityUnit: loadedVol.intensityUnit,
        volumeDtype: loadedVol.dtype,
        computeAsset: loadedVol.computeAsset,
        sourceSegmentation: input.sourceSegmentation ?? null,
        segmentId: targetSeg?.segmentId ?? null,
        sourceSegmentationContentDigestSha256:
          segPayload?.contentDigestSha256 ?? null,
        sourceSegmentLogicalMaskSha256: targetSeg?.logicalMaskSha256 ?? null,
        roiIjk: data.roiIjk,
        roiOffsetIjk: data.roiOffsetIjk,
        roiDimensionsXYZ: data.roiDimensionsXYZ,
        roiGrid: data.roiGrid,
        cropToSourceOffsetIjk: data.cropToSourceOffsetIjk,
        cropToSourceAffine: data.cropToSourceAffine,
        volumeRoi,
        maskRoi: data.maskRoi,
        verifiedInputDigestSha256,
      })
    },
  })

  // 2. algorithm.submitResult (async job, atomic pre-publish validation & commit)
  registry.register<AlgorithmSubmitResultInput, AlgorithmSubmitResultOutput>({
    id: ALGORITHM_SUBMIT_OP_ID,
    version: ALGORITHM_GATEWAY_VERSION,
    description:
      "Validates an externally computed binary mask or structured JSON measurement uploaded to a scoped expiring upload session (strictly rejecting executable plugins, input/grid/dtype mismatches, stale heads, and out-of-ROI edits) and atomically publishes a derived artifact or open-draft candidate revision with separated caller-declared vs Core-measured provenance.",
    inputSchema: AlgorithmSubmitResultInputSchema,
    outputSchema: AlgorithmSubmitResultOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => {
      if (input.resultType === "local-mask-draft") {
        return input.maskPayload?.expectedHead?.id
      }
      if (input.resultType === "derived-segmentation") {
        return input.maskPayload?.segmentationArtifactId
      }
      if (input.resultType === "derived-segmentation-set") {
        return input.maskSetPayload?.segmentationArtifactId
      }
      return input.measurementPayload?.measurementArtifactId
    },
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      // D03 Step 1: enforce ALL ownership & segment scopes STRICTLY BEFORE idempotency lookup!
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        upload?: { uploadSessionId?: unknown }
        declaredInputs?: {
          sourceVolume?: unknown
          sourceSegmentation?: unknown
        }
        maskPayload?: {
          draftId?: unknown
          expectedHead?: unknown
          targetSegmentId?: unknown
          segmentationArtifactId?: unknown
        }
        maskSetPayload?: {
          segmentationArtifactId?: unknown
          segments?: Array<{
            upload?: { uploadSessionId?: unknown }
            targetSegmentId?: unknown
          }>
        }
        measurementPayload?: {
          segmentId?: unknown
          measurementArtifactId?: unknown
        }
      }

      assertUploadSessionOwnedInAuthHook({
        store,
        workspaceId,
        projectId,
        principal,
        rawUploadSessionId: body.upload?.uploadSessionId,
      })
      assertArtifactRefOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.declaredInputs?.sourceVolume,
        label: "Source volume",
      })
      assertArtifactRefOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.declaredInputs?.sourceSegmentation,
        label: "Source segmentation",
      })
      assertDraftOwnedInAuthHook({
        store,
        projectId,
        rawDraftId: body.maskPayload?.draftId,
      })
      assertArtifactRefOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.maskPayload?.expectedHead,
        label: "Expected draft head",
      })
      assertArtifactIdOwnedInAuthHook({
        store,
        projectId,
        rawArtifactId: body.maskPayload?.segmentationArtifactId,
        label: "Target segmentation artifact",
      })
      assertArtifactIdOwnedInAuthHook({
        store,
        projectId,
        rawArtifactId: body.maskSetPayload?.segmentationArtifactId,
        label: "Target segmentation set artifact",
      })
      assertArtifactIdOwnedInAuthHook({
        store,
        projectId,
        rawArtifactId: body.measurementPayload?.measurementArtifactId,
        label: "Target measurement artifact",
      })

      const segmentIdsToCheck: string[] = []
      if (
        typeof body.maskPayload?.targetSegmentId === "string" &&
        body.maskPayload.targetSegmentId.trim()
      ) {
        segmentIdsToCheck.push(body.maskPayload.targetSegmentId.trim())
      }
      if (Array.isArray(body.maskSetPayload?.segments)) {
        for (const seg of body.maskSetPayload.segments) {
          if (seg && typeof seg === "object") {
            assertUploadSessionOwnedInAuthHook({
              store,
              workspaceId,
              projectId,
              principal,
              rawUploadSessionId: seg.upload?.uploadSessionId,
            })
            if (
              typeof seg.targetSegmentId === "string" &&
              seg.targetSegmentId.trim()
            ) {
              segmentIdsToCheck.push(seg.targetSegmentId.trim())
            }
          }
        }
      }
      if (
        typeof body.measurementPayload?.segmentId === "string" &&
        body.measurementPayload.segmentId.trim()
      ) {
        segmentIdsToCheck.push(body.measurementPayload.segmentId.trim())
      }
      if (segmentIdsToCheck.length > 0) {
        assertPrincipalSegmentsAllowed(principal, segmentIdsToCheck)
      }
    },
    validateBeforeEnqueue: (input, { store, principal, projectId }) => {
      if (!projectId) return
      validateDeclaredInputsAndGrid({ store, projectId, input })

      if (input.resultType === "derived-segmentation-set") {
        const maskSet = input.maskSetPayload!
        const budget = resolveCoreResourceBudget(options?.resourceBudget)
        const [nx, ny] = input.targetGrid.dimensionsXYZ
        let totalEstBytes = 4096 + nx * ny
        for (const seg of maskSet.segments) {
          if (seg.upload) {
            const staged = validateStagedUploadFile({
              store,
              projectId,
              actorId: principal.actorId,
              uploadSessionId: seg.upload.uploadSessionId,
              fileName: seg.upload.fileName,
              expectedSha256: seg.upload.expectedSha256,
              expectedByteLength: seg.upload.expectedByteLength,
              nowMs: options?.nowMs,
            })
            validateMaskGeometryAndLength({
              targetGrid: input.targetGrid,
              maskPayload: {
                format: seg.format ?? "raw-u8",
                dtype: seg.dtype ?? "uint8",
                dimensionsXYZ: seg.dimensionsXYZ!,
                offsetIjk: seg.offsetIjk ?? [0, 0, 0],
                storageOrder: "x-fastest",
                targetSegmentId: seg.targetSegmentId,
              },
              authorizedRoiIjk: input.authorizedRoiIjk,
              measuredByteLength: staged.measuredByteLength,
            })
            const [rx, ry, rz] = seg.dimensionsXYZ!
            totalEstBytes += rx * ry * rz * 2
          }
        }
        evaluateHeavyMemoryBudget({
          estimatedBytes: totalEstBytes,
          budget,
          contextLabel: ALGORITHM_SUBMIT_OP_ID,
          suggestions: [
            "Reduce segment ROI extents or increase worker memory budget.",
          ],
          details: {
            resultType: input.resultType,
            segmentCount: maskSet.segments.length,
          },
        })
        return
      }

      // Fail-fast synchronous validation BEFORE enqueuing a background job
      const stagedUpload = validateStagedUploadFile({
        store,
        projectId,
        actorId: principal.actorId,
        uploadSessionId: input.upload!.uploadSessionId,
        fileName: input.upload!.fileName,
        expectedSha256: input.upload!.expectedSha256,
        expectedByteLength: input.upload!.expectedByteLength,
        nowMs: options?.nowMs,
      })

      if (
        input.resultType === "local-mask-draft" ||
        input.resultType === "derived-segmentation"
      ) {
        const maskPayload = input.maskPayload!
        validateMaskGeometryAndLength({
          targetGrid: input.targetGrid,
          maskPayload,
          authorizedRoiIjk: input.authorizedRoiIjk,
          measuredByteLength: stagedUpload.measuredByteLength,
        })

        let existingTargetSeg: SegmentationSegmentRecord | null = null
        if (input.resultType === "local-mask-draft") {
          const validatedDraft = validateOpenDraftForAlgorithmMask({
            store,
            projectId,
            draftId: maskPayload.draftId!,
            expectedHead: maskPayload.expectedHead!,
            targetGrid: input.targetGrid,
            targetSegmentId: maskPayload.targetSegmentId,
          })
          existingTargetSeg = validatedDraft.targetSegment
        }

        const budget = resolveCoreResourceBudget(options?.resourceBudget)
        const estBytes = estimateAlgorithmMaskMemoryBytes(
          input.targetGrid,
          maskPayload.dimensionsXYZ,
          existingTargetSeg,
        )
        evaluateHeavyMemoryBudget({
          estimatedBytes: estBytes,
          budget,
          contextLabel: ALGORITHM_SUBMIT_OP_ID,
          suggestions: [
            "Narrow the submitted mask ROI or increase worker memory budget.",
          ],
          details: {
            resultType: input.resultType,
            dimensionsXYZ: maskPayload.dimensionsXYZ,
          },
        })
      } else {
        parseVerifiedMeasurementJson({
          stagedFilePath: stagedUpload.stagedFilePath,
          measuredByteLength: stagedUpload.measuredByteLength,
        })
      }
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId!
      if (!ctx.stagingDir) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "algorithm.submitResult requires an active job staging directory.",
        )
      }

      ctx.reportProgress({
        percent: 5,
        phase: "validating-upload",
        message: "Verifying scoped upload reference, expiry, and digest.",
      })

      const { verifiedInputDigestSha256 } = validateDeclaredInputsAndGrid({
        store: ctx.store,
        projectId,
        input,
      })

      const submittedAt = options?.now
        ? options.now()
        : new Date(options?.nowMs ? options.nowMs() : Date.now()).toISOString()

      // --- Path C: Multi-Segment Atomic Set (`derived-segmentation-set`, 1..64 segments + legal 0-voxel empty predictions) ---
      if (input.resultType === "derived-segmentation-set") {
        const maskSet = input.maskSetPayload!
        const usedNumbers = new Set<number>()
        for (const s of maskSet.segments) {
          if (s.targetSegmentNumber !== undefined) {
            usedNumbers.add(s.targetSegmentNumber)
          }
        }
        let nextAutoNum = 1
        const allocateSegNumber = (explicit?: number): number => {
          if (explicit !== undefined) return explicit
          while (usedNumbers.has(nextAutoNum)) nextAutoNum += 1
          usedNumbers.add(nextAutoNum)
          return nextAutoNum
        }

        const workerSegments: WorkerAlgorithmApplyMaskSetSegmentInput[] = []
        let firstUploadSessionId: string | null = null
        let firstUploadFileName: string | null = null
        let firstUploadExpiresAt: string | null = null
        let hasAnyUpload = false

        for (const seg of maskSet.segments) {
          const segNumber = allocateSegNumber(seg.targetSegmentNumber)
          const segLabel = seg.targetSegmentLabel?.trim() || seg.targetSegmentId
          if (seg.upload) {
            hasAnyUpload = true
            const validated = validateStagedUploadFile({
              store: ctx.store,
              projectId,
              actorId: ctx.principal.actorId,
              uploadSessionId: seg.upload.uploadSessionId,
              fileName: seg.upload.fileName,
              expectedSha256: seg.upload.expectedSha256,
              expectedByteLength: seg.upload.expectedByteLength,
              nowMs: options?.nowMs,
            })
            validateMaskGeometryAndLength({
              targetGrid: input.targetGrid,
              maskPayload: {
                format: seg.format ?? "raw-u8",
                dtype: seg.dtype ?? "uint8",
                dimensionsXYZ: seg.dimensionsXYZ!,
                offsetIjk: seg.offsetIjk ?? [0, 0, 0],
                storageOrder: "x-fastest",
                targetSegmentId: seg.targetSegmentId,
              },
              authorizedRoiIjk: input.authorizedRoiIjk,
              measuredByteLength: validated.measuredByteLength,
            })
            if (firstUploadSessionId === null) {
              firstUploadSessionId = seg.upload.uploadSessionId
              firstUploadFileName = seg.upload.fileName
              firstUploadExpiresAt = validated.sessionExpiresAt
            }
            workerSegments.push({
              targetSegmentId: seg.targetSegmentId,
              targetSegmentNumber: segNumber,
              targetSegmentLabel: segLabel,
              empty: Boolean(seg.empty),
              stagedUploadFilePath: validated.stagedFilePath,
              uploadFileName: seg.upload.fileName,
              expectedUploadSha256: validated.measuredSha256,
              expectedUploadByteLength: validated.measuredByteLength,
              allowedUploadRoot: validated.uploadFilesDir,
              maskFormat: seg.format ?? "raw-u8",
              maskDtype: seg.dtype ?? "uint8",
              dimensionsXYZ: seg.dimensionsXYZ!,
              offsetIjk: seg.offsetIjk ?? [0, 0, 0],
            })
          } else {
            workerSegments.push({
              targetSegmentId: seg.targetSegmentId,
              targetSegmentNumber: segNumber,
              targetSegmentLabel: segLabel,
              empty: true,
              stagedUploadFilePath: null,
              uploadFileName: null,
              expectedUploadSha256: null,
              expectedUploadByteLength: 0,
              allowedUploadRoot: null,
              maskFormat: seg.format ?? "raw-u8",
              maskDtype: seg.dtype ?? "uint8",
              dimensionsXYZ: null,
              offsetIjk: seg.offsetIjk ?? [0, 0, 0],
            })
          }
        }

        const budget = resolveCoreResourceBudget(options?.resourceBudget)
        let stagedSegments: WorkerStagedSegmentResult[]
        let deltas: AlgorithmMaskDeltaSummary[]
        let overlapSummary: NormalizedSegmentationPayload["overlapSummary"]
        let predictionStatus: AlgorithmPredictionStatus
        let totalUploadBytes: number
        let combinedUploadSha: string | null

        if (options?.algorithmGatewayWorkerAdapter?.executeAlgorithmApplyMaskSet) {
          const workerRes =
            await options.algorithmGatewayWorkerAdapter.executeAlgorithmApplyMaskSet(
              {
                targetGrid: input.targetGrid,
                authorizedRoiIjk: input.authorizedRoiIjk ?? null,
                segments: workerSegments,
                outputDir: ctx.stagingDir,
                allowedUploadRoot: resolve(
                  ctx.store.paths.rootDir,
                  "staging",
                  "uploads",
                ),
                allowedOutputRoot: ctx.stagingDir,
                limits: {
                  maxMemoryBytes: budget.maxWorkerBytes,
                  reservedInteractiveBytes: budget.reservedInteractiveBytes,
                },
              },
              {
                onProgress: (p) =>
                  ctx.reportProgress({
                    percent: p.progress,
                    phase: p.phase,
                    message: p.message,
                  }),
                signal: ctx.signal,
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
          stagedSegments = workerRes.result.stagedSegments
          deltas = workerRes.result.deltas
          overlapSummary = workerRes.result.overlapSummary
          predictionStatus = workerRes.result.predictionStatus
          totalUploadBytes = workerRes.result.totalMeasuredUploadByteLength
          combinedUploadSha = workerRes.result.combinedUploadDigestSha256
        } else if (!hasAnyUpload) {
          // All-empty legal 0-voxel prediction set can be staged deterministically without worker I/O
          stagedSegments = []
          deltas = []
          for (const ws of workerSegments) {
            const built = buildEmptyStagedSegmentResult({
              targetGrid: input.targetGrid,
              segmentId: ws.targetSegmentId,
              segmentNumber: ws.targetSegmentNumber,
              label: ws.targetSegmentLabel,
            })
            stagedSegments.push(built.staged)
            deltas.push(built.delta)
          }
          overlapSummary = []
          predictionStatus = "empty"
          totalUploadBytes = 0
          combinedUploadSha = null
        } else {
          throw new CoreStoreError(
            "WORKER_UNAVAILABLE",
            "Spatial worker multi-segment adapter (algorithm.applyMaskSet) is not configured.",
            { retryable: true },
          )
        }

        const stagedFiles: StagedCasFileInput[] = []
        const newAssetKeys: string[] = []
        const keyBySegId = new Map<string, string>()

        for (const stagedSeg of stagedSegments) {
          const ckptKey = `alg-ckpt-${stagedSeg.segmentId}`
          keyBySegId.set(stagedSeg.segmentId, ckptKey)
          if (
            stagedSeg.stagedCheckpointFileName !== null &&
            stagedSeg.stagedCheckpointSha256 !== null &&
            stagedSeg.stagedCheckpointByteLength > 0
          ) {
            stagedFiles.push({
              key: ckptKey,
              sourcePath: resolve(
                ctx.stagingDir,
                stagedSeg.stagedCheckpointFileName,
              ),
              expectedSha256: stagedSeg.stagedCheckpointSha256,
              expectedByteLength: stagedSeg.stagedCheckpointByteLength,
              mediaType: "application/octet-stream",
              role: `segment-${stagedSeg.segmentNumber}-checkpoint`,
              moveSource: true,
            })
            newAssetKeys.push(ckptKey)
          }
        }

        const previewSegRecords = stagedSegments.map((stagedSeg) =>
          buildUpdatedSegmentRecord(stagedSeg, null, undefined, {
            algorithmName: input.declaredAlgorithm.algorithmName,
            algorithmVersion: input.declaredAlgorithm.algorithmVersion,
          }),
        )
        const { segmentationLogicalDigestSha256: setLogicalDigest } =
          computeCollectionDigests(input.targetGrid, previewSegRecords)

        const totalAdded = deltas.reduce((acc, d) => acc + d.addedVoxelCount, 0)
        const totalChanged = deltas.reduce(
          (acc, d) => acc + d.changedVoxelCount,
          0,
        )
        const provenance = buildExternalAlgorithmProvenance({
          input,
          principal: ctx.principal,
          submittedAt,
          uploadSessionId: firstUploadSessionId,
          uploadFileName: firstUploadFileName,
          uploadExpiresAt: firstUploadExpiresAt,
          measuredUploadSha256: combinedUploadSha,
          measuredUploadByteLength: totalUploadBytes,
          verifiedInputDigestSha256,
          measuredOutputDigestSha256: setLogicalDigest,
          maskDelta: {
            segmentId: stagedSegments[0]!.segmentId,
            segmentNumber: stagedSegments[0]!.segmentNumber,
            label: stagedSegments[0]!.label,
            beforeVoxelCount: 0,
            afterVoxelCount: totalAdded,
            addedVoxelCount: totalAdded,
            removedVoxelCount: 0,
            changedVoxelCount: totalChanged,
            netDeltaVoxels: totalAdded,
            beforeVolumeMm3: 0,
            afterVolumeMm3: deltas.reduce((acc, d) => acc + d.afterVolumeMm3, 0),
            afterVolumeMl: deltas.reduce((acc, d) => acc + d.afterVolumeMl, 0),
            actualChangedBboxIjk: null,
            changedSlices: [],
            outOfRoiChangedVoxelCount: 0,
            logicalMaskSha256: setLogicalDigest,
            objectDigestSha256: setLogicalDigest,
            isNoOp: totalChanged === 0,
          },
          predictionStatus,
          segmentSummaries: previewSegRecords.map(buildCoreMeasuredSegmentSummary),
          overlapPairCount: overlapSummary.length,
        })

        const displayName =
          input.name?.trim() ||
          `${input.declaredAlgorithm.algorithmName} (${stagedSegments.length} segments)`
        const externalSources = dedupArtifactRefs([
          input.declaredInputs.sourceVolume,
          ...(input.declaredInputs.sourceSegmentation
            ? [input.declaredInputs.sourceSegmentation]
            : []),
        ])

        return {
          kind: "staged-artifacts",
          files: stagedFiles,
          primaryArtifactKey: "segmentation",
          expectedRevisionArtifactKey: "segmentation",
          faults: options?.getFaultHooks?.(),
          artifacts: [
            {
              key: "segmentation",
              artifactId: maskSet.segmentationArtifactId,
              kind: "segmentation",
              name: displayName,
              spatial: input.targetGrid.spatial,
              externalSources,
              assetKeys: newAssetKeys,
              buildPayload: ({ assetsByKey }) => {
                const segRecords = stagedSegments.map((stagedSeg) => {
                  const ckptKey = keyBySegId.get(stagedSeg.segmentId)!
                  const newCkptAsset =
                    stagedSeg.stagedCheckpointFileName !== null
                      ? (assetsByKey[ckptKey] ?? null)
                      : null
                  return buildUpdatedSegmentRecord(
                    stagedSeg,
                    newCkptAsset,
                    undefined,
                    {
                      algorithmName: input.declaredAlgorithm.algorithmName,
                      algorithmVersion: input.declaredAlgorithm.algorithmVersion,
                    },
                  )
                })
                const { contentDigestSha256, segmentationLogicalDigestSha256 } =
                  computeCollectionDigests(input.targetGrid, segRecords)
                return SegmentationPayloadSchema.parse({
                  schemaVersion: SCHEMA_VERSION,
                  kind: "segmentation",
                  targetVolume: input.declaredInputs.sourceVolume,
                  grid: input.targetGrid,
                  regularGrid: input.targetGrid,
                  overlapPolicy: "allow-overlap",
                  approvedHead: null,
                  referenceStatus: "unapproved-reference",
                  sourceSeg: null,
                  segmentCount: segRecords.length,
                  segments: segRecords,
                  overlapSummary,
                  contentDigestSha256,
                  segmentationLogicalDigestSha256,
                  externalAlgorithmProvenance: provenance,
                })
              },
            },
          ],
          buildOutput: ({ refsByKey }) =>
            AlgorithmSubmitResultOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              resultType: "derived-segmentation-set",
              publishedArtifact: refsByKey.segmentation,
              publishedArtifactKind: "segmentation",
              draft: null,
              segmentation: refsByKey.segmentation,
              measurement: null,
              targetGrid: input.targetGrid,
              predictionStatus,
              maskDelta: deltas[0] ?? null,
              maskSetDeltas: deltas,
              overlapSummary,
              measurementSummary: null,
              externalAlgorithmProvenance: provenance,
            }),
        }
      }

      const stagedUpload = validateStagedUploadFile({
        store: ctx.store,
        projectId,
        actorId: ctx.principal.actorId,
        uploadSessionId: input.upload!.uploadSessionId,
        fileName: input.upload!.fileName,
        expectedSha256: input.upload!.expectedSha256,
        expectedByteLength: input.upload!.expectedByteLength,
        nowMs: options?.nowMs,
      })

      // --- Path A: Derived JSON Measurement (no worker needed; pure validated JSON data) ---
      if (input.resultType === "derived-measurement") {
        const measSpec = input.measurementPayload!
        const { data: measData, dataDigestSha256 } =
          parseVerifiedMeasurementJson({
            stagedFilePath: stagedUpload.stagedFilePath,
            measuredByteLength: stagedUpload.measuredByteLength,
          })

        const provenance = buildExternalAlgorithmProvenance({
          input,
          principal: ctx.principal,
          submittedAt,
          uploadSessionId: input.upload!.uploadSessionId,
          uploadFileName: input.upload!.fileName,
          uploadExpiresAt: stagedUpload.sessionExpiresAt,
          measuredUploadSha256: stagedUpload.measuredSha256,
          measuredUploadByteLength: stagedUpload.measuredByteLength,
          verifiedInputDigestSha256,
          measuredOutputDigestSha256: dataDigestSha256,
          maskDelta: null,
        })

        const stagedJsonFileName = "external-algorithm-measurement.json"
        const stagedJsonPath = resolve(ctx.stagingDir, stagedJsonFileName)
        const rawUploadBytes = readFileSync(stagedUpload.stagedFilePath)
        writeFileSync(stagedJsonPath, rawUploadBytes)
        const rawSha = sha256Bytes(rawUploadBytes)

        const displayName =
          input.name?.trim() ||
          `${input.declaredAlgorithm.algorithmName} (${measSpec.measurementKind})`

        const externalSources = dedupArtifactRefs([
          input.declaredInputs.sourceVolume,
          ...(input.declaredInputs.sourceSegmentation
            ? [input.declaredInputs.sourceSegmentation]
            : []),
        ])

        const measFileKey = "measurement-json"
        const stagedFiles: StagedCasFileInput[] = [
          {
            key: measFileKey,
            sourcePath: stagedJsonPath,
            expectedSha256: rawSha,
            expectedByteLength: rawUploadBytes.byteLength,
            mediaType: "application/json",
            role: "external-algorithm-measurement",
            moveSource: true,
          },
        ]

        const topLevelKeys = Object.keys(measData).sort()

        return {
          kind: "staged-artifacts",
          files: stagedFiles,
          primaryArtifactKey: "measurement",
          expectedRevisionArtifactKey: "measurement",
          faults: options?.getFaultHooks?.(),
          artifacts: [
            {
              key: "measurement",
              artifactId: measSpec.measurementArtifactId,
              kind: "measurement",
              name: displayName,
              spatial: input.targetGrid.spatial,
              externalSources,
              assetKeys: [measFileKey],
              buildPayload: ({ assetsByKey }) =>
                AlgorithmMeasurementPayloadSchema.parse({
                  schemaVersion: SCHEMA_VERSION,
                  kind: "measurement",
                  measurementType: "external-algorithm",
                  measurementKind: measSpec.measurementKind,
                  ...(measSpec.unit ? { unit: measSpec.unit } : {}),
                  ...(measSpec.segmentId
                    ? { segmentId: measSpec.segmentId }
                    : {}),
                  targetVolume: input.declaredInputs.sourceVolume,
                  sourceSegmentation:
                    input.declaredInputs.sourceSegmentation ?? null,
                  regularGrid: input.targetGrid,
                  authorizedRoiIjk: input.authorizedRoiIjk ?? null,
                  resultAsset: assetsByKey[measFileKey],
                  data: measData,
                  dataDigestSha256,
                  externalAlgorithmProvenance: provenance,
                }),
            },
          ],
          buildOutput: ({ refsByKey, assetsByKey }) =>
            AlgorithmSubmitResultOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              resultType: "derived-measurement",
              publishedArtifact: refsByKey.measurement,
              publishedArtifactKind: "measurement",
              draft: null,
              segmentation: null,
              measurement: refsByKey.measurement,
              targetGrid: input.targetGrid,
              maskDelta: null,
              measurementSummary: {
                measurementKind: measSpec.measurementKind,
                ...(measSpec.unit ? { unit: measSpec.unit } : {}),
                ...(measSpec.segmentId
                  ? { segmentId: measSpec.segmentId }
                  : {}),
                resultAsset: assetsByKey[measFileKey],
                dataDigestSha256,
                topLevelKeys,
              },
              externalAlgorithmProvenance: provenance,
            }),
        }
      }

      // --- Path B: Binary Mask Result (`local-mask-draft` or `derived-segmentation`) ---
      if (!options?.algorithmGatewayWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker algorithm gateway adapter is not configured for algorithm.submitResult.",
          { retryable: true },
        )
      }

      const maskPayload = input.maskPayload!
      validateMaskGeometryAndLength({
        targetGrid: input.targetGrid,
        maskPayload,
        authorizedRoiIjk: input.authorizedRoiIjk,
        measuredByteLength: stagedUpload.measuredByteLength,
      })

      let draftState: ReturnType<typeof validateOpenDraftForAlgorithmMask> | null =
        null
      let existingTargetSeg: SegmentationSegmentRecord | null = null
      let otherDraftSegments: WorkerBooleanExistingSegmentInput[] = []
      let preservedOverlapSummary: NormalizedSegmentationPayload["overlapSummary"] =
        []

      if (input.resultType === "local-mask-draft") {
        draftState = validateOpenDraftForAlgorithmMask({
          store: ctx.store,
          projectId,
          draftId: maskPayload.draftId!,
          expectedHead: maskPayload.expectedHead!,
          targetGrid: input.targetGrid,
          targetSegmentId: maskPayload.targetSegmentId,
        })
        existingTargetSeg = draftState.targetSegment
        preservedOverlapSummary = draftState.draftPayload.overlapSummary
        otherDraftSegments = draftState.draftPayload.segments
          .filter((s) => s.segmentId !== maskPayload.targetSegmentId)
          .map((s) => ({
            segmentId: s.segmentId,
            segmentNumber: s.segmentNumber,
            label: s.label,
            voxelCount: s.voxelCount,
            bboxIjk: s.bboxIjk,
            checkpointPayloadPath: resolveSegmentCheckpointPath(ctx.store, s),
            checkpointManifest: s.checkpointIndex,
          }))
      }

      const budget = resolveCoreResourceBudget(options?.resourceBudget)
      const estBytes = estimateAlgorithmMaskMemoryBytes(
        input.targetGrid,
        maskPayload.dimensionsXYZ,
        existingTargetSeg,
      )
      evaluateHeavyMemoryBudget({
        estimatedBytes: estBytes,
        budget,
        contextLabel: ALGORITHM_SUBMIT_OP_ID,
        suggestions: [
          "Narrow the submitted mask ROI or increase worker memory budget.",
        ],
        details: {
          resultType: input.resultType,
          dimensionsXYZ: maskPayload.dimensionsXYZ,
        },
      })

      const targetSegNumber =
        existingTargetSeg?.segmentNumber ?? maskPayload.targetSegmentNumber ?? 1
      const targetSegLabel =
        existingTargetSeg?.label ??
        maskPayload.targetSegmentLabel?.trim() ??
        maskPayload.targetSegmentId

      const workerRes =
        await options.algorithmGatewayWorkerAdapter.executeAlgorithmApplyMask(
          {
            resultType: input.resultType,
            targetGrid: input.targetGrid,
            stagedUploadFilePath: stagedUpload.stagedFilePath,
            uploadFileName: input.upload!.fileName,
            expectedUploadSha256: stagedUpload.measuredSha256,
            expectedUploadByteLength: stagedUpload.measuredByteLength,
            maskFormat: maskPayload.format ?? "raw-u8",
            maskDtype: maskPayload.dtype,
            dimensionsXYZ: maskPayload.dimensionsXYZ,
            offsetIjk: maskPayload.offsetIjk ?? [0, 0, 0],
            authorizedRoiIjk: input.authorizedRoiIjk ?? null,
            targetSegmentId: maskPayload.targetSegmentId,
            targetSegmentNumber: targetSegNumber,
            targetSegmentLabel: targetSegLabel,
            segmentedPropertyCategory:
              existingTargetSeg?.segmentedPropertyCategory ?? null,
            segmentedPropertyType:
              existingTargetSeg?.segmentedPropertyType ?? null,
            existingTargetSegment: existingTargetSeg
              ? {
                  segmentId: existingTargetSeg.segmentId,
                  segmentNumber: existingTargetSeg.segmentNumber,
                  label: existingTargetSeg.label,
                  checkpointPayloadPath: resolveSegmentCheckpointPath(
                    ctx.store,
                    existingTargetSeg,
                  ),
                  checkpointManifest: existingTargetSeg.checkpointIndex,
                }
              : null,
            otherDraftSegments,
            preservedOverlapSummary,
            outputDir: ctx.stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedUploadRoot: stagedUpload.uploadFilesDir,
            allowedOutputRoot: ctx.stagingDir,
            limits: {
              maxMemoryBytes: budget.maxWorkerBytes,
              reservedInteractiveBytes: budget.reservedInteractiveBytes,
            },
          },
          {
            onProgress: (p) =>
              ctx.reportProgress({
                percent: p.progress,
                phase: p.phase,
                message: p.message,
              }),
            signal: ctx.signal,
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

      const applied = workerRes.result
      const stagedSeg = applied.stagedSegment
      const singlePredictionStatus: AlgorithmPredictionStatus =
        stagedSeg.voxelCount === 0 ? "empty" : "ok"

      const provenance = buildExternalAlgorithmProvenance({
        input,
        principal: ctx.principal,
        submittedAt,
        uploadSessionId: input.upload!.uploadSessionId,
        uploadFileName: input.upload!.fileName,
        uploadExpiresAt: stagedUpload.sessionExpiresAt,
        measuredUploadSha256: applied.measuredUploadSha256,
        measuredUploadByteLength: applied.measuredUploadByteLength,
        verifiedInputDigestSha256,
        measuredOutputDigestSha256: stagedSeg.logicalMaskSha256,
        maskDelta: applied.delta,
        predictionStatus: singlePredictionStatus,
        segmentSummaries: [
          {
            segmentId: stagedSeg.segmentId,
            segmentNumber: stagedSeg.segmentNumber,
            label: stagedSeg.label,
            empty: stagedSeg.voxelCount === 0,
            voxelCount: stagedSeg.voxelCount,
            volumeMm3: stagedSeg.volumeMm3,
            volumeMl: stagedSeg.volumeMl,
            bboxIjk: stagedSeg.bboxIjk,
            logicalMaskSha256: stagedSeg.logicalMaskSha256,
            objectDigestSha256: stagedSeg.objectDigestSha256,
          },
        ],
        overlapPairCount: applied.overlapSummary.length,
      })

      const stagedFiles: StagedCasFileInput[] = []
      const newAssetKeys: string[] = []
      const ckptKey = `alg-ckpt-${stagedSeg.segmentId}`
      if (
        stagedSeg.stagedCheckpointFileName !== null &&
        stagedSeg.stagedCheckpointSha256 !== null &&
        stagedSeg.stagedCheckpointByteLength > 0
      ) {
        stagedFiles.push({
          key: ckptKey,
          sourcePath: resolve(
            ctx.stagingDir,
            stagedSeg.stagedCheckpointFileName,
          ),
          expectedSha256: stagedSeg.stagedCheckpointSha256,
          expectedByteLength: stagedSeg.stagedCheckpointByteLength,
          mediaType: "application/octet-stream",
          role: `segment-${stagedSeg.segmentNumber}-checkpoint`,
          moveSource: true,
        })
        newAssetKeys.push(ckptKey)
      }

      if (input.resultType === "local-mask-draft" && draftState) {
        const preservedSegments = draftState.draftPayload.segments.filter(
          (s) => s.segmentId !== stagedSeg.segmentId,
        )
        const preservedAssets = collectPreservedSegmentAssets(preservedSegments)
        const externalSources = dedupArtifactRefs([
          input.declaredInputs.sourceVolume,
          draftState.draft.head,
          ...(input.declaredInputs.sourceSegmentation
            ? [input.declaredInputs.sourceSegmentation]
            : []),
        ])

        const draftAdvance: StagedDraftAdvanceSpec = {
          draftId: draftState.draft.draftId,
          expectedHead: maskPayload.expectedHead!,
          artifactKey: "segmentation",
        }

        const segEntry: StagedMultiArtifactEntry = {
          key: "segmentation",
          artifactId: draftState.draft.artifactId,
          parentRevisionOverride: draftState.draft.head.revision,
          kind: "segmentation",
          name: draftState.draftHeadRev.name,
          spatial: input.targetGrid.spatial,
          externalSources,
          assetKeys: newAssetKeys,
          existingAssets: preservedAssets,
          buildPayload: ({ assetsByKey }) => {
            const newCkptAsset =
              stagedSeg.stagedCheckpointFileName !== null
                ? (assetsByKey[ckptKey] ?? null)
                : null
            const updatedSegRecord = buildUpdatedSegmentRecord(
              stagedSeg,
              newCkptAsset,
              existingTargetSeg ?? undefined,
              {
                algorithmName: input.declaredAlgorithm.algorithmName,
                algorithmVersion: input.declaredAlgorithm.algorithmVersion,
              },
            )
            const nextSegments = draftState!.draftPayload.segments.map((s) =>
              s.segmentId === updatedSegRecord.segmentId ? updatedSegRecord : s,
            )
            const { contentDigestSha256, segmentationLogicalDigestSha256 } =
              computeCollectionDigests(input.targetGrid, nextSegments)
            return SegmentationPayloadSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              kind: "segmentation",
              ...(draftState!.draftPayload.sourceFormat
                ? { sourceFormat: draftState!.draftPayload.sourceFormat }
                : {}),
              targetVolume: draftState!.draftPayload.targetVolume,
              grid: input.targetGrid,
              regularGrid: input.targetGrid,
              overlapPolicy: "allow-overlap",
              approvedHead: ctx.store.getApprovedHead(
                draftState!.draft.artifactId,
              ),
              referenceStatus: "unapproved-reference",
              sourceSeg: draftState!.draftPayload.sourceSeg,
              ...(draftState!.draftPayload.sourceNifti
                ? { sourceNifti: draftState!.draftPayload.sourceNifti }
                : {}),
              segmentCount: nextSegments.length,
              segments: nextSegments,
              overlapSummary: applied.overlapSummary,
              contentDigestSha256,
              segmentationLogicalDigestSha256,
              externalAlgorithmProvenance: provenance,
            })
          },
        }

        return {
          kind: "staged-artifacts",
          files: stagedFiles,
          primaryArtifactKey: "segmentation",
          draftAdvance,
          faults: options?.getFaultHooks?.(),
          artifacts: [segEntry],
          buildOutput: ({ refsByKey, draft }) =>
            AlgorithmSubmitResultOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              resultType: "local-mask-draft",
              publishedArtifact: refsByKey.segmentation,
              publishedArtifactKind: "segmentation",
              draft: draft ?? null,
              segmentation: refsByKey.segmentation,
              measurement: null,
              targetGrid: input.targetGrid,
              maskDelta: applied.delta,
              measurementSummary: null,
              externalAlgorithmProvenance: provenance,
            }),
        }
      }

      // Derived standalone segmentation artifact
      const displayName =
        input.name?.trim() ||
        `${input.declaredAlgorithm.algorithmName} (${targetSegLabel})`
      const externalSources = dedupArtifactRefs([
        input.declaredInputs.sourceVolume,
        ...(input.declaredInputs.sourceSegmentation
          ? [input.declaredInputs.sourceSegmentation]
          : []),
      ])

      return {
        kind: "staged-artifacts",
        files: stagedFiles,
        primaryArtifactKey: "segmentation",
        expectedRevisionArtifactKey: "segmentation",
        faults: options?.getFaultHooks?.(),
        artifacts: [
          {
            key: "segmentation",
            artifactId: maskPayload.segmentationArtifactId,
            kind: "segmentation",
            name: displayName,
            spatial: input.targetGrid.spatial,
            externalSources,
            assetKeys: newAssetKeys,
            buildPayload: ({ assetsByKey }) => {
              const newCkptAsset =
                stagedSeg.stagedCheckpointFileName !== null
                  ? (assetsByKey[ckptKey] ?? null)
                  : null
              const segRecord = buildUpdatedSegmentRecord(
                stagedSeg,
                newCkptAsset,
                undefined,
                {
                  algorithmName: input.declaredAlgorithm.algorithmName,
                  algorithmVersion: input.declaredAlgorithm.algorithmVersion,
                },
              )
              const segments = [segRecord]
              const { contentDigestSha256, segmentationLogicalDigestSha256 } =
                computeCollectionDigests(input.targetGrid, segments)
              return SegmentationPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "segmentation",
                targetVolume: input.declaredInputs.sourceVolume,
                grid: input.targetGrid,
                regularGrid: input.targetGrid,
                overlapPolicy: "allow-overlap",
                approvedHead: null,
                referenceStatus: "unapproved-reference",
                sourceSeg: null,
                segmentCount: 1,
                segments,
                overlapSummary: [],
                contentDigestSha256,
                segmentationLogicalDigestSha256,
                externalAlgorithmProvenance: provenance,
              })
            },
          },
        ],
        buildOutput: ({ refsByKey }) =>
          AlgorithmSubmitResultOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            resultType: "derived-segmentation",
            publishedArtifact: refsByKey.segmentation,
            publishedArtifactKind: "segmentation",
            draft: null,
            segmentation: refsByKey.segmentation,
            measurement: null,
            targetGrid: input.targetGrid,
            predictionStatus: singlePredictionStatus,
            maskDelta: applied.delta,
            measurementSummary: null,
            externalAlgorithmProvenance: provenance,
          }),
      }
    },
  })

  // 3. algorithm.inspectResult (sync read)
  registry.register<AlgorithmInspectResultInput, AlgorithmInspectResultOutput>({
    id: ALGORITHM_INSPECT_RESULT_OP_ID,
    version: ALGORITHM_GATEWAY_VERSION,
    description:
      "Inspects a pinned segmentation or measurement artifact revision published by algorithm.submitResult, returning separated caller-declared vs Core-measured provenance, approval state, and measurement data.",
    inputSchema: AlgorithmInspectResultInputSchema,
    outputSchema: AlgorithmInspectResultOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as { artifact?: unknown }
      assertArtifactRefOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.artifact,
        label: "Algorithm result artifact",
      })
    },
    async execute(input, ctx) {
      const projectId = ctx.projectId!
      const rev = ctx.store.getRevision(input.artifact)
      if (!rev) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Artifact revision ${input.artifact.id}@${input.artifact.revision} does not exist.`,
          {
            details: {
              artifactId: input.artifact.id,
              revision: input.artifact.revision,
            },
          },
        )
      }
      if (rev.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Artifact revision ${input.artifact.id}@${input.artifact.revision} does not belong to project "${projectId}".`,
          {
            details: {
              projectId,
              artifactId: input.artifact.id,
              revision: input.artifact.revision,
            },
          },
        )
      }

      const rawProv = (
        rev.payload as { externalAlgorithmProvenance?: unknown }
      ).externalAlgorithmProvenance
      const parsedProv = ExternalAlgorithmProvenanceSchema.safeParse(rawProv)
      if (!parsedProv.success) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Artifact revision ${input.artifact.id}@${input.artifact.revision} was not produced by algorithm.submitResult.`,
          {
            details: {
              reason: "NOT_EXTERNAL_ALGORITHM_RESULT",
              artifactId: input.artifact.id,
              revision: input.artifact.revision,
            },
          },
        )
      }

      const approvedHead = ctx.store.getApprovedHead(input.artifact.id)
      const isApproved =
        approvedHead !== null &&
        approvedHead.id === input.artifact.id &&
        approvedHead.revision === input.artifact.revision

      const measParsed = AlgorithmMeasurementPayloadSchema.safeParse(rev.payload)
      const measurementData = measParsed.success ? measParsed.data.data : null

      return AlgorithmInspectResultOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        artifact: input.artifact,
        artifactKind: rev.kind,
        name: rev.name,
        resultType: parsedProv.data.resultType,
        approvedHead,
        isApproved,
        sources: rev.sources,
        assets: rev.assets,
        externalAlgorithmProvenance: parsedProv.data,
        measurementData,
      })
    },
  })

  return registry
}
