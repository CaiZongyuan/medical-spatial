import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  type AssetRef,
  CtVolumePayloadSchema,
  type NiftiImportMaskInput,
  NiftiImportMaskInputSchema,
  type NiftiImportMaskOutput,
  NiftiImportMaskOutputSchema,
  type NiftiImportSource,
  type NiftiImportVolumeInput,
  NiftiImportVolumeInputSchema,
  type NiftiImportVolumeOutput,
  NiftiImportVolumeOutputSchema,
  type NiftiInspectHeaderInput,
  NiftiInspectHeaderInputSchema,
  type NiftiInspectHeaderOutput,
  NiftiInspectHeaderOutputSchema,
  NiftiSegmentationPayloadSchema,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  VolumePayloadSchema,
  type WorkerNiftiDecodeMaskSetData,
  type WorkerNiftiDecodeVolumeData,
  type WorkerNiftiMaskSegmentSpec,
  type WorkerProgressMessage,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"
import type { OperationRegistry } from "./operation-registry.js"
import { resolveContainedPath } from "./paths.js"
import type {
  StagedCasFileInput,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"
import {
  assertDirectoryPathWithinAllowedRoots,
  isPathContainedInCanonicalRoot,
  readUploadSessionRecord,
  resolveAuthorizedImportPath,
  validateUploadSessionForImport,
} from "./uploads.js"

export interface NiftiInspectHeaderWorkerRequest {
  readonly niftiPath: string
  readonly referenceGrid?: RegularGrid
  readonly allowedInputRoot?: string
}

export type NiftiInspectHeaderWorkerResult =
  | { readonly ok: true; readonly result: NiftiInspectHeaderOutput }
  | { readonly ok: false; readonly error: ApiError }

export interface NiftiDecodeVolumeWorkerRequest {
  readonly niftiPath: string
  readonly outputDir: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
}

export type NiftiDecodeVolumeWorkerResult =
  | { readonly ok: true; readonly result: WorkerNiftiDecodeVolumeData }
  | { readonly ok: false; readonly error: ApiError }

export interface NiftiDecodeMaskSetWorkerRequest {
  readonly referenceGrid: RegularGrid
  readonly segments: readonly WorkerNiftiMaskSegmentSpec[]
  readonly outputDir: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
  readonly sampleVoxels?: ReadonlyArray<{
    readonly id: string
    readonly voxelXYZ: [number, number, number]
  }>
}

export type NiftiDecodeMaskSetWorkerResult =
  | { readonly ok: true; readonly result: WorkerNiftiDecodeMaskSetData }
  | { readonly ok: false; readonly error: ApiError }

export interface NiftiWorkerAdapter {
  executeNiftiInspectHeader(
    request: NiftiInspectHeaderWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<NiftiInspectHeaderWorkerResult>
  executeNiftiDecodeVolume(
    request: NiftiDecodeVolumeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<NiftiDecodeVolumeWorkerResult>
  executeNiftiDecodeMaskSet(
    request: NiftiDecodeMaskSetWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<NiftiDecodeMaskSetWorkerResult>
}

export interface NiftiImportOperationOptions {
  readonly niftiWorkerAdapter?: NiftiWorkerAdapter
  readonly allowedImportRoots?: readonly string[]
  readonly nowMs?: () => number
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
}

function isNiftiFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith(".nii") || lower.endsWith(".nii.gz")
}

function assertNiftiSourceAuthorized(params: {
  rawInput: unknown
  allowedImportRoots: readonly string[]
  workspaceId: string
  projectId: string | undefined
  actorId: string
  resolveStore: (workspaceId: string) => WorkspaceStore
}): void {
  const { rawInput, allowedImportRoots, workspaceId, projectId, actorId, resolveStore } =
    params
  if (rawInput === null || typeof rawInput !== "object") return
  const source = (rawInput as { source?: unknown }).source
  if (source === null || typeof source !== "object") return
  const kind = (source as { kind?: unknown }).kind

  if (kind === "path" || kind === "directory") {
    const rawPath = (source as { path?: unknown }).path
    if (typeof rawPath === "string" && rawPath.trim().length > 0) {
      assertDirectoryPathWithinAllowedRoots(rawPath, allowedImportRoots)
    }
  } else if (kind === "upload") {
    const uploadId = (source as { uploadId?: unknown }).uploadId
    if (typeof uploadId === "string" && uploadId.trim().length > 0) {
      const store = resolveStore(workspaceId)
      const session = readUploadSessionRecord(store.paths.rootDir, uploadId.trim())
      if (
        session &&
        (session.workspaceId !== workspaceId ||
          (projectId !== undefined && session.projectId !== projectId) ||
          session.actorId !== actorId)
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Upload session "${uploadId.trim()}" is not accessible for this project or caller.`,
          {
            details: {
              reason: "UPLOAD_SESSION_FORBIDDEN",
              uploadSessionId: uploadId.trim(),
            },
          },
        )
      }
    }
  }
}

function resolveSingleNiftiFileFromSource(params: {
  source: NiftiImportSource
  store: WorkspaceStore
  projectId: string
  actorId: string
  allowedImportRoots: readonly string[]
  nowMs?: () => number
  verifyUploadDigests: boolean
}): { niftiPath: string; allowedInputRoot: string } {
  const {
    source,
    store,
    projectId,
    actorId,
    allowedImportRoots,
    nowMs,
    verifyUploadDigests,
  } = params

  if (source.kind === "upload") {
    const validated = validateUploadSessionForImport(store, {
      uploadSessionId: source.uploadId,
      projectId,
      actorId,
      nowMs,
      verifyFileDigests: verifyUploadDigests,
      minFiles: 1,
    })

    let selectedName = source.fileName
    if (selectedName) {
      const found = validated.session.files.find((f) => f.fileName === selectedName)
      if (!found) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Staged file "${selectedName}" was not found in upload session "${source.uploadId}".`,
          { details: { reason: "UPLOAD_FILE_NOT_FOUND", fileName: selectedName } },
        )
      }
    } else if (validated.session.files.length === 1) {
      selectedName = validated.session.files[0].fileName
    } else {
      const niftiCandidates = validated.session.files.filter((f) =>
        isNiftiFileName(f.fileName),
      )
      if (niftiCandidates.length === 1) {
        selectedName = niftiCandidates[0].fileName
      } else {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Upload session "${source.uploadId}" contains multiple files; specify source.fileName explicitly.`,
          { details: { reason: "AMBIGUOUS_NIFTI_FILE", fileCount: validated.session.files.length } },
        )
      }
    }

    const fullPath = resolveContainedPath(validated.filesDir, selectedName)
    return { niftiPath: fullPath, allowedInputRoot: validated.filesDir }
  }

  const resolved = resolveAuthorizedImportPath(source.path, allowedImportRoots)
  if (!resolved.isDirectory) {
    return {
      niftiPath: resolved.canonicalPath,
      allowedInputRoot: resolved.matchedRoot,
    }
  }

  if (source.fileName) {
    const candidate = resolve(resolved.canonicalPath, source.fileName)
    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `NIfTI file "${source.fileName}" does not exist in authorized directory.`,
        { details: { reason: "NIFTI_FILE_NOT_FOUND", fileName: source.fileName } },
      )
    }
    const canonicalFile = realpathSync(candidate)
    if (!isPathContainedInCanonicalRoot(resolved.matchedRoot, canonicalFile)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        "Resolved NIfTI file falls outside configured authorized import roots.",
        { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" } },
      )
    }
    return { niftiPath: canonicalFile, allowedInputRoot: resolved.matchedRoot }
  }

  const entries = readdirSync(resolved.canonicalPath).filter((name) => {
    if (!isNiftiFileName(name)) return false
    try {
      return statSync(resolve(resolved.canonicalPath, name)).isFile()
    } catch {
      return false
    }
  })
  if (entries.length === 0) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      "Authorized directory contains no .nii or .nii.gz files.",
      { details: { reason: "NIFTI_FILE_NOT_FOUND" } },
    )
  }
  if (entries.length > 1) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Authorized directory contains ${entries.length} NIfTI files; specify source.fileName or pass the exact file path.`,
      { details: { reason: "AMBIGUOUS_NIFTI_FILE", candidateCount: entries.length } },
    )
  }
  const canonicalFile = realpathSync(resolve(resolved.canonicalPath, entries[0]))
  if (!isPathContainedInCanonicalRoot(resolved.matchedRoot, canonicalFile)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      "Resolved NIfTI file falls outside configured authorized import roots.",
      { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" } },
    )
  }
  return { niftiPath: canonicalFile, allowedInputRoot: resolved.matchedRoot }
}

function resolveReferenceVolumeGrid(
  store: WorkspaceStore,
  projectId: string,
  referenceVolume: ArtifactRef,
): RegularGrid {
  const revision = store.getRevision(referenceVolume)
  if (!revision || revision.projectId !== projectId) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Pinned reference volume ${referenceVolume.id}@${referenceVolume.revision} does not exist in project "${projectId}".`,
      {
        details: {
          reason: "REFERENCE_VOLUME_NOT_FOUND",
          referenceVolume,
          projectId,
        },
        suggestions: [
          "Import a volume into this project first and pass its exact { id, revision } as referenceVolume.",
        ],
      },
    )
  }

  if (revision.kind !== "volume") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Reference artifact ${referenceVolume.id}@${referenceVolume.revision} has kind "${revision.kind}", expected "volume".`,
      {
        details: {
          reason: "INVALID_REFERENCE_ARTIFACT_KIND",
          referenceVolume,
          actualKind: revision.kind,
        },
      },
    )
  }

  const ctParsed = CtVolumePayloadSchema.safeParse(revision.payload)
  if (ctParsed.success) {
    return ctParsed.data.regularGrid
  }
  const niftiParsed = NiftiVolumePayloadSchema.safeParse(revision.payload)
  if (niftiParsed.success) {
    return niftiParsed.data.regularGrid
  }
  const volParsed = VolumePayloadSchema.safeParse(revision.payload)
  if (volParsed.success) {
    return volParsed.data.grid
  }

  throw new CoreStoreError(
    "CORRUPT_ASSET",
    `Reference volume ${referenceVolume.id}@${referenceVolume.revision} does not contain a valid RegularGrid payload.`,
    { details: { referenceVolume } },
  )
}

function resolveMaskSegmentFiles(params: {
  source: NiftiImportSource
  segments: NiftiImportMaskInput["segments"]
  store: WorkspaceStore
  projectId: string
  actorId: string
  allowedImportRoots: readonly string[]
  nowMs?: () => number
  verifyUploadDigests: boolean
}): {
  allowedInputRoot: string
  workerSegments: WorkerNiftiMaskSegmentSpec[]
  rawFilePathBySegmentId: Map<string, string>
} {
  const {
    source,
    segments,
    store,
    projectId,
    actorId,
    allowedImportRoots,
    nowMs,
    verifyUploadDigests,
  } = params

  let baseDir: string | null = null
  let singleFilePath: string | null = null
  let allowedInputRoot: string
  let allowedUploadNames: Set<string> | null = null

  if (source.kind === "upload") {
    const validated = validateUploadSessionForImport(store, {
      uploadSessionId: source.uploadId,
      projectId,
      actorId,
      nowMs,
      verifyFileDigests: verifyUploadDigests,
      minFiles: 1,
    })
    baseDir = validated.filesDir
    allowedInputRoot = validated.filesDir
    allowedUploadNames = new Set(validated.session.files.map((f) => f.fileName))
    if (source.fileName) {
      if (!allowedUploadNames.has(source.fileName)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Staged file "${source.fileName}" was not found in upload session "${source.uploadId}".`,
          { details: { reason: "UPLOAD_FILE_NOT_FOUND", fileName: source.fileName } },
        )
      }
      singleFilePath = resolveContainedPath(validated.filesDir, source.fileName)
    } else if (validated.session.files.length === 1) {
      singleFilePath = resolveContainedPath(
        validated.filesDir,
        validated.session.files[0].fileName,
      )
    }
  } else {
    const resolved = resolveAuthorizedImportPath(source.path, allowedImportRoots)
    allowedInputRoot = resolved.matchedRoot
    if (resolved.isDirectory) {
      baseDir = resolved.canonicalPath
      if (source.fileName) {
        const candidate = resolve(baseDir, source.fileName)
        if (!existsSync(candidate) || !statSync(candidate).isFile()) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `NIfTI mask file "${source.fileName}" does not exist in authorized directory.`,
            { details: { reason: "NIFTI_FILE_NOT_FOUND", fileName: source.fileName } },
          )
        }
        const canonical = realpathSync(candidate)
        if (!isPathContainedInCanonicalRoot(allowedInputRoot, canonical)) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            "Resolved NIfTI mask file falls outside configured authorized import roots.",
            { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED" } },
          )
        }
        singleFilePath = canonical
      }
    } else {
      singleFilePath = resolved.canonicalPath
    }
  }

  const workerSegments: WorkerNiftiMaskSegmentSpec[] = []
  const rawFilePathBySegmentId = new Map<string, string>()

  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx]
    let resolvedFile: string
    if (seg.fileName) {
      if (!baseDir) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Segment "${seg.segmentId}" specified fileName "${seg.fileName}", but source points to a single file rather than a directory or upload session.`,
          { details: { segmentId: seg.segmentId, fileName: seg.fileName } },
        )
      }
      if (allowedUploadNames && !allowedUploadNames.has(seg.fileName)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Mask file "${seg.fileName}" for segment "${seg.segmentId}" was not found in the upload session.`,
          { details: { reason: "UPLOAD_FILE_NOT_FOUND", fileName: seg.fileName } },
        )
      }
      const candidate = resolve(baseDir, seg.fileName)
      if (!existsSync(candidate) || !statSync(candidate).isFile()) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Mask file "${seg.fileName}" for segment "${seg.segmentId}" does not exist.`,
          { details: { reason: "NIFTI_FILE_NOT_FOUND", fileName: seg.fileName } },
        )
      }
      resolvedFile = realpathSync(candidate)
      if (!isPathContainedInCanonicalRoot(allowedInputRoot, resolvedFile)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Mask file "${seg.fileName}" resolves outside authorized import roots.`,
          { details: { reason: "IMPORT_PATH_NOT_AUTHORIZED", fileName: seg.fileName } },
        )
      }
    } else if (singleFilePath) {
      resolvedFile = singleFilePath
    } else {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Segment "${seg.segmentId}" must specify fileName when importing from a directory or multi-file upload session.`,
        { details: { segmentId: seg.segmentId, field: `segments[${idx}].fileName` } },
      )
    }

    rawFilePathBySegmentId.set(seg.segmentId, resolvedFile)

    workerSegments.push({
      segmentId: seg.segmentId,
      segmentNumber: seg.segmentNumber ?? idx + 1,
      label: seg.label,
      filePath: resolvedFile,
      ...(seg.labelValue !== undefined ? { labelValue: seg.labelValue } : {}),
      ...(seg.categoryCodeMeaning !== undefined
        ? { categoryCodeMeaning: seg.categoryCodeMeaning }
        : {}),
      ...(seg.propertyTypeCodeMeaning !== undefined
        ? { propertyTypeCodeMeaning: seg.propertyTypeCodeMeaning }
        : {}),
    })
  }

  return { allowedInputRoot, workerSegments, rawFilePathBySegmentId }
}

export function registerBuiltinNiftiImportOperations(
  registry: OperationRegistry,
  options?: NiftiImportOperationOptions,
): OperationRegistry {
  const allowedImportRoots = options?.allowedImportRoots ?? []

  // 1. nifti.inspectHeader (sync read, non-mutating header & conflict diagnostic)
  registry.register<NiftiInspectHeaderInput, NiftiInspectHeaderOutput>({
    id: "nifti.inspectHeader",
    version: "1.0.0",
    description:
      "Inspects a NIfTI-1 or NIfTI-2 (.nii/.nii.gz) header for spatial units, qform/sform selection, conflicts, RAS->LPS calibration, and optional reference volume grid alignment without mutating project state.",
    inputSchema: NiftiInspectHeaderInputSchema,
    outputSchema: NiftiInspectHeaderOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) =>
      assertNiftiSourceAuthorized({
        rawInput,
        allowedImportRoots,
        workspaceId,
        projectId,
        actorId: principal.actorId,
        resolveStore,
      }),
    async execute(input, ctx) {
      if (!options?.niftiWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker NIfTI adapter is not configured for nifti.inspectHeader.",
          { retryable: true },
        )
      }
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "nifti.inspectHeader" requires a projectId.',
        )
      }

      const resolved = resolveSingleNiftiFileFromSource({
        source: input.source,
        store: ctx.store,
        projectId: ctx.projectId,
        actorId: ctx.principal.actorId,
        allowedImportRoots,
        nowMs: options.nowMs,
        verifyUploadDigests: false,
      })

      const referenceGrid = input.referenceVolume
        ? resolveReferenceVolumeGrid(ctx.store, ctx.projectId, input.referenceVolume)
        : undefined

      const workerRes = await options.niftiWorkerAdapter.executeNiftiInspectHeader(
        {
          niftiPath: resolved.niftiPath,
          ...(referenceGrid ? { referenceGrid } : {}),
          allowedInputRoot: resolved.allowedInputRoot,
        },
        { signal: ctx.signal },
      )

      if (!workerRes.ok) {
        throw new CoreStoreError(workerRes.error.code, workerRes.error.message, {
          retryable: workerRes.error.retryable,
          details: workerRes.error.details,
          suggestions: workerRes.error.suggestions,
        })
      }

      return NiftiInspectHeaderOutputSchema.parse(workerRes.result)
    },
  })

  // 2. nifti.importVolume (async job, effect: import)
  registry.register<NiftiImportVolumeInput, NiftiImportVolumeOutput>({
    id: "nifti.importVolume",
    version: "1.0.0",
    description:
      "Imports a NIfTI-1 or NIfTI-2 (.nii/.nii.gz) 3D volume with explicit qform/sform validation, spatial unit calibration, RAS->LPS conversion, local frame assignment, and immutable Layer-1/Layer-2 storage.",
    inputSchema: NiftiImportVolumeInputSchema,
    outputSchema: NiftiImportVolumeOutputSchema,
    mode: "job",
    effect: "import",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.volumeArtifactId,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) =>
      assertNiftiSourceAuthorized({
        rawInput,
        allowedImportRoots,
        workspaceId,
        projectId,
        actorId: principal.actorId,
        resolveStore,
      }),
    validateBeforeEnqueue: (input, ctx) => {
      resolveSingleNiftiFileFromSource({
        source: input.source,
        store: ctx.store,
        projectId: ctx.projectId,
        actorId: ctx.principal.actorId,
        allowedImportRoots,
        nowMs: options?.nowMs,
        verifyUploadDigests: false,
      })
    },
    async execute(input, ctx) {
      if (!options?.niftiWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker NIfTI adapter is not configured for nifti.importVolume.",
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job staging directory or projectId for nifti.importVolume.",
        )
      }

      const resolved = resolveSingleNiftiFileFromSource({
        source: input.source,
        store: ctx.store,
        projectId: ctx.projectId,
        actorId: ctx.principal.actorId,
        allowedImportRoots,
        nowMs: options.nowMs,
        verifyUploadDigests: true,
      })

      const workerRes = await options.niftiWorkerAdapter.executeNiftiDecodeVolume(
        {
          niftiPath: resolved.niftiPath,
          outputDir: ctx.stagingDir,
          allowedInputRoot: resolved.allowedInputRoot,
          allowedOutputRoot: ctx.stagingDir,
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
        throw new CoreStoreError(workerRes.error.code, workerRes.error.message, {
          retryable: workerRes.error.retryable,
          details: workerRes.error.details,
          suggestions: workerRes.error.suggestions,
        })
      }

      const decoded = workerRes.result
      const cal = decoded.calibration
      const projectId = ctx.projectId
      const displayName =
        input.name?.trim() || `NIfTI Volume (${cal.sourceFileName})`

      const rawKey = "raw-nifti-volume"
      const arrayKey = "nifti-volume-binary"
      const stagedFiles: StagedCasFileInput[] = [
        {
          key: rawKey,
          sourcePath: resolved.niftiPath,
          expectedSha256: cal.rawFileSha256,
          expectedByteLength: cal.rawFileByteLength,
          mediaType: cal.compressed
            ? "application/gzip"
            : "application/octet-stream",
          role: "raw-nifti-volume",
          moveSource: false,
        },
        {
          key: arrayKey,
          sourcePath: resolve(ctx.stagingDir, decoded.stagedBinaryFileName),
          expectedSha256: decoded.rawBinarySha256,
          expectedByteLength: decoded.rawBinaryByteLength,
          mediaType: "application/octet-stream",
          role: "volume-data",
          moveSource: true,
        },
      ]

      return {
        kind: "staged-artifacts",
        files: stagedFiles,
        primaryArtifactKey: "volume",
        expectedRevisionArtifactKey: "volume",
        faults: options.getFaultHooks?.(),
        artifacts: [
          {
            key: "volume",
            artifactId: input.volumeArtifactId,
            kind: "volume",
            name: displayName,
            spatial: decoded.regularGrid.spatial,
            assetKeys: [rawKey, arrayKey],
            buildPayload: ({ assetsByKey }) => {
              const rawAsset = assetsByKey[rawKey]
              const arrayAsset = assetsByKey[arrayKey]
              return NiftiVolumePayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "volume",
                sourceFormat: "nifti",
                localFrameId: decoded.localFrameId,
                grid: decoded.regularGrid,
                regularGrid: decoded.regularGrid,
                arrayDescriptor: decoded.arrayDescriptor,
                computeAssetId: arrayAsset.assetId,
                rawAssetId: rawAsset.assetId,
                rawBinarySha256: decoded.rawBinarySha256,
                rescaleSlope: cal.sclSlope,
                rescaleIntercept: cal.sclIntercept,
                ...(input.modality ? { modality: input.modality } : {}),
                ...(input.intensityUnit ? { intensityUnit: input.intensityUnit } : {}),
                ...(decoded.displayWindow
                  ? { displayWindow: decoded.displayWindow }
                  : {}),
                ...(decoded.intensityCalibration
                  ? { intensityCalibration: decoded.intensityCalibration }
                  : {}),
                rawValueRange: decoded.rawValueRange,
                scaledValueRange: decoded.scaledValueRange,
                fovBoundsLPS: decoded.fovBoundsLPS,
                calibration: cal,
              })
            },
          },
        ],
        buildOutput: ({ refsByKey, assetsByKey }) =>
          NiftiImportVolumeOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            volume: refsByKey.volume,
            localFrameId: decoded.localFrameId,
            regularGrid: decoded.regularGrid,
            arrayDescriptor: decoded.arrayDescriptor,
            rawAssetRef: assetsByKey[rawKey],
            arrayAssetRef: assetsByKey[arrayKey],
            calibration: cal,
            qformCode: cal.qformCode,
            sformCode: cal.sformCode,
            selectedTransform: cal.selectedTransform,
            selectionRule: cal.selectionRule,
            spatialUnit: cal.spatialUnit,
            rawDatatype: cal.rawDatatype,
            sclSlope: cal.sclSlope,
            sclIntercept: cal.sclIntercept,
            ...(input.modality ? { modality: input.modality } : {}),
            ...(input.intensityUnit !== undefined
              ? { intensityUnit: input.intensityUnit }
              : {}),
            ...(decoded.displayWindow
              ? { displayWindow: decoded.displayWindow }
              : {}),
            ...(decoded.intensityCalibration
              ? { intensityCalibration: decoded.intensityCalibration }
              : {}),
            voxelToWorld: cal.voxelToWorld,
            dimensionsXYZ: cal.dimensionsXYZ,
            rawValueRange: decoded.rawValueRange,
            scaledValueRange: decoded.scaledValueRange,
            fovBoundsLPS: decoded.fovBoundsLPS,
          }),
      }
    },
  })

  // 3. nifti.importMask (async job, effect: import)
  registry.register<NiftiImportMaskInput, NiftiImportMaskOutput>({
    id: "nifti.importMask",
    version: "1.0.0",
    description:
      "Imports one or more independent per-object or multi-label NIfTI reference label masks strictly bound to an explicitly selected pinned reference volume, encoding each object into D05 Zstd checkpoints.",
    inputSchema: NiftiImportMaskInputSchema,
    outputSchema: NiftiImportMaskOutputSchema,
    mode: "job",
    effect: "import",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.segmentationArtifactId,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) =>
      assertNiftiSourceAuthorized({
        rawInput,
        allowedImportRoots,
        workspaceId,
        projectId,
        actorId: principal.actorId,
        resolveStore,
      }),
    validateBeforeEnqueue: (input, ctx) => {
      resolveReferenceVolumeGrid(ctx.store, ctx.projectId, input.referenceVolume)
      resolveMaskSegmentFiles({
        source: input.source,
        segments: input.segments,
        store: ctx.store,
        projectId: ctx.projectId,
        actorId: ctx.principal.actorId,
        allowedImportRoots,
        nowMs: options?.nowMs,
        verifyUploadDigests: false,
      })
    },
    async execute(input, ctx) {
      if (!options?.niftiWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker NIfTI adapter is not configured for nifti.importMask.",
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job staging directory or projectId for nifti.importMask.",
        )
      }

      const referenceGrid = resolveReferenceVolumeGrid(
        ctx.store,
        ctx.projectId,
        input.referenceVolume,
      )
      const resolvedMasks = resolveMaskSegmentFiles({
        source: input.source,
        segments: input.segments,
        store: ctx.store,
        projectId: ctx.projectId,
        actorId: ctx.principal.actorId,
        allowedImportRoots,
        nowMs: options.nowMs,
        verifyUploadDigests: true,
      })

      const workerRes = await options.niftiWorkerAdapter.executeNiftiDecodeMaskSet(
        {
          referenceGrid,
          segments: resolvedMasks.workerSegments,
          outputDir: ctx.stagingDir,
          allowedInputRoot: resolvedMasks.allowedInputRoot,
          allowedOutputRoot: ctx.stagingDir,
          ...(input.sampleVoxels ? { sampleVoxels: input.sampleVoxels } : {}),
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
        throw new CoreStoreError(workerRes.error.code, workerRes.error.message, {
          retryable: workerRes.error.retryable,
          details: workerRes.error.details,
          suggestions: workerRes.error.suggestions,
        })
      }

      const decoded = workerRes.result
      const projectId = ctx.projectId
      const displayName =
        input.name?.trim() ||
        `NIfTI Reference Segmentation (${decoded.segments.length} objects)`

      const stagedFiles: StagedCasFileInput[] = []
      const allAssetKeys: string[] = []
      const rawKeyBySha = new Map<string, string>()

      for (const seg of decoded.segments) {
        let rawKey = rawKeyBySha.get(seg.rawFileSha256)
        if (!rawKey) {
          rawKey = `raw-nifti-mask-${seg.segmentNumber}`
          rawKeyBySha.set(seg.rawFileSha256, rawKey)
          const rawPath = resolvedMasks.rawFilePathBySegmentId.get(seg.segmentId)
          if (!rawPath) {
            throw new CoreStoreError(
              "INTERNAL_ERROR",
              `Unable to locate raw NIfTI mask source for "${seg.sourceFileName}".`,
            )
          }
          stagedFiles.push({
            key: rawKey,
            sourcePath: rawPath,
            expectedSha256: seg.rawFileSha256,
            expectedByteLength: seg.rawFileByteLength,
            mediaType: seg.calibration.compressed
              ? "application/gzip"
              : "application/octet-stream",
            role: "raw-nifti-mask",
            moveSource: false,
          })
          allAssetKeys.push(rawKey)
        }

        const manifestKey = `mask-manifest-${seg.segmentNumber}`
        stagedFiles.push({
          key: manifestKey,
          sourcePath: resolve(ctx.stagingDir, seg.stagedManifestFileName),
          expectedSha256: seg.stagedManifestSha256,
          expectedByteLength: seg.stagedManifestByteLength,
          mediaType: "application/json",
          role: "mask-checkpoint-manifest",
          moveSource: true,
        })
        allAssetKeys.push(manifestKey)

        if (seg.stagedCheckpointFileName && seg.stagedCheckpointSha256) {
          const ckptKey = `mask-checkpoint-${seg.segmentNumber}`
          stagedFiles.push({
            key: ckptKey,
            sourcePath: resolve(ctx.stagingDir, seg.stagedCheckpointFileName),
            expectedSha256: seg.stagedCheckpointSha256,
            expectedByteLength: seg.checkpointByteLength,
            mediaType: "application/octet-stream",
            role: "mask-checkpoint",
            moveSource: true,
          })
          allAssetKeys.push(ckptKey)
        }
      }

      const buildSegmentRecords = (
        assetsByKey: Readonly<Record<string, AssetRef>>,
      ) =>
        decoded.segments.map((seg) => {
          const rawKey = rawKeyBySha.get(seg.rawFileSha256)!
          const manifestKey = `mask-manifest-${seg.segmentNumber}`
          const ckptKey = `mask-checkpoint-${seg.segmentNumber}`
          return {
            segmentId: seg.segmentId,
            segmentNumber: seg.segmentNumber,
            label: seg.label,
            ...(seg.categoryCodeMeaning
              ? { categoryCodeMeaning: seg.categoryCodeMeaning }
              : {}),
            ...(seg.propertyTypeCodeMeaning
              ? { propertyTypeCodeMeaning: seg.propertyTypeCodeMeaning }
              : {}),
            sourceFileName: seg.sourceFileName,
            labelValue: seg.labelValue,
            rawAssetRef: assetsByKey[rawKey],
            checkpointAssetRef: seg.stagedCheckpointFileName
              ? assetsByKey[ckptKey]
              : null,
            checkpointManifestAssetRef: assetsByKey[manifestKey],
            calibration: seg.calibration,
            gridAlignmentMaxCornerDeltaMm: seg.gridAlignmentMaxCornerDeltaMm,
            voxelCount: seg.voxelCount,
            volumeMm3: seg.volumeMm3,
            volumeMl: seg.volumeMl,
            nonEmptySliceCount: seg.nonEmptySliceCount,
            empty: seg.empty,
            boundingBoxXYZHalfOpen: seg.boundingBoxXYZHalfOpen,
            logicalMaskSha256: seg.logicalMaskSha256,
            chunkCount: seg.chunkCount,
            checkpointByteLength: seg.checkpointByteLength,
            landmarks: seg.landmarks,
          }
        })

      return {
        kind: "staged-artifacts",
        files: stagedFiles,
        primaryArtifactKey: "segmentation",
        expectedRevisionArtifactKey: "segmentation",
        faults: options.getFaultHooks?.(),
        artifacts: [
          {
            key: "segmentation",
            artifactId: input.segmentationArtifactId,
            kind: "segmentation",
            name: displayName,
            spatial: decoded.referenceGrid.spatial,
            externalSources: [input.referenceVolume],
            assetKeys: allAssetKeys,
            buildPayload: ({ assetsByKey }) =>
              NiftiSegmentationPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "segmentation",
                sourceFormat: "nifti",
                referenceVolume: input.referenceVolume,
                referenceGrid: decoded.referenceGrid,
                approvedHead: null,
                allowOverlap: true,
                segmentationLogicalDigestSha256:
                  decoded.segmentationLogicalDigestSha256,
                segments: buildSegmentRecords(assetsByKey),
                overlaps: decoded.overlaps,
                sampleChecks: decoded.sampleChecks,
              }),
          },
        ],
        buildOutput: ({ refsByKey, assetsByKey }) =>
          NiftiImportMaskOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            segmentation: refsByKey.segmentation,
            referenceVolume: input.referenceVolume,
            approvedHead: null,
            referenceGrid: decoded.referenceGrid,
            segmentationLogicalDigestSha256:
              decoded.segmentationLogicalDigestSha256,
            segments: buildSegmentRecords(assetsByKey),
            overlaps: decoded.overlaps,
            sampleChecks: decoded.sampleChecks,
          }),
      }
    },
  })

  return registry
}
