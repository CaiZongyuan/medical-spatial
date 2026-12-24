import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type AssetRef,
  CtVolumePayloadSchema,
  type MaskCheckpointManifest,
  MaskCheckpointManifestSchema,
  type MaskReadEncoding,
  NiftiSegmentationPayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SegmentationImportInput,
  SegmentationImportInputSchema,
  type SegmentationImportOutput,
  SegmentationImportOutputSchema,
  type SegmentationImportSource,
  type SegmentationInspectInput,
  SegmentationInspectInputSchema,
  type SegmentationInspectOutput,
  SegmentationInspectOutputSchema,
  type SegmentationOverlapEntry,
  SegmentationOverlapEntrySchema,
  SegmentationPayloadSchema,
  type SegmentationReadMaskInput,
  SegmentationReadMaskInputSchema,
  type SegmentationReadMaskOutput,
  SegmentationReadMaskOutputSchema,
  type SegmentationSegmentRecord,
  SegmentationSegmentRecordSchema,
  type SegmentationSourceMetadata,
  type SegmentationSourceNiftiSummary,
  type WorkerProgressMessage,
  type WorkerSegImportData,
  type WorkerSegReadMaskData,
  type WorkerTargetCtReference,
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
  readUploadSessionRecord,
  resolveAuthorizedImportFilePath,
  validateUploadSessionForImport,
} from "./uploads.js"

export interface SegImportWorkerRequest {
  readonly segFile: string
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
  readonly fractionalThreshold?: number
  readonly targetCt: WorkerTargetCtReference
}

export type SegImportWorkerResult =
  | { readonly ok: true; readonly result: WorkerSegImportData }
  | { readonly ok: false; readonly error: ApiError }

export interface SegImportWorkerAdapter {
  executeSegImport(
    request: SegImportWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SegImportWorkerResult>
}

export interface SegReadMaskWorkerRequest {
  readonly checkpointManifest: MaskCheckpointManifest
  readonly checkpointPayloadPath: string | null
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly roiIjk: [number, number, number, number, number, number]
  readonly encoding: MaskReadEncoding
  readonly expectedFullSliceDigests?: readonly string[]
}

export type SegReadMaskWorkerResult =
  | { readonly ok: true; readonly result: WorkerSegReadMaskData }
  | { readonly ok: false; readonly error: ApiError }

export interface SegReadMaskWorkerAdapter {
  executeSegReadMask(
    request: SegReadMaskWorkerRequest,
    options?: {
      signal?: AbortSignal
    },
  ): Promise<SegReadMaskWorkerResult>
}

export interface SegmentationOperationsOptions {
  readonly segImportWorkerAdapter?: SegImportWorkerAdapter
  readonly segReadMaskWorkerAdapter?: SegReadMaskWorkerAdapter
  readonly allowedImportRoots?: readonly string[]
  readonly nowMs?: () => number
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
}

function extractDirectoryPath(source: SegmentationImportSource): string | null {
  if (source.kind !== "directory") return null
  return source.path?.trim() || source.directoryPath?.trim() || null
}

function extractUploadRef(
  source: SegmentationImportSource,
): { uploadSessionId: string; fileName?: string } | null {
  if (source.kind === "upload") {
    return { uploadSessionId: source.uploadId, fileName: source.fileName }
  }
  if (source.kind === "uploadSession") {
    return {
      uploadSessionId: source.uploadSessionId,
      fileName: source.fileName,
    }
  }
  return null
}

function resolveUploadSegFilePath(
  store: WorkspaceStore,
  input: {
    uploadSessionId: string
    fileName?: string
    projectId: string
    actorId: string
    nowMs?: () => number
    verifyFileDigests: boolean
  },
): { segFilePath: string; allowedInputRoot: string } {
  const validated = validateUploadSessionForImport(store, {
    uploadSessionId: input.uploadSessionId,
    projectId: input.projectId,
    actorId: input.actorId,
    nowMs: input.nowMs,
    verifyFileDigests: input.verifyFileDigests,
    minFiles: 1,
  })

  let chosenFileName = input.fileName
  if (chosenFileName) {
    const match = validated.session.files.find(
      (f) => f.fileName === chosenFileName,
    )
    if (!match) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Staged file "${chosenFileName}" does not exist in upload session "${input.uploadSessionId}".`,
        {
          details: {
            reason: "UPLOAD_FILE_NOT_FOUND",
            uploadSessionId: input.uploadSessionId,
            fileName: chosenFileName,
          },
        },
      )
    }
  } else if (validated.session.files.length === 1) {
    chosenFileName = validated.session.files[0].fileName
  } else {
    const dcmFiles = validated.session.files.filter((f) =>
      f.fileName.toLowerCase().endsWith(".dcm"),
    )
    if (dcmFiles.length === 1) {
      chosenFileName = dcmFiles[0].fileName
    } else {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Upload session "${input.uploadSessionId}" contains ${validated.session.files.length} files; specify "fileName" for the SEG DICOM file.`,
        {
          details: {
            reason: "SEG_FILE_AMBIGUOUS",
            uploadSessionId: input.uploadSessionId,
            fileCount: validated.session.files.length,
          },
        },
      )
    }
  }

  const segFilePath = resolveContainedPath(
    store.paths.rootDir,
    "staging",
    "uploads",
    input.uploadSessionId,
    "files",
    chosenFileName,
  )
  return { segFilePath, allowedInputRoot: validated.filesDir }
}

function loadPinnedCtVolumeForProject(
  store: WorkspaceStore,
  projectId: string,
  volumeRef: { id: string; revision: number },
) {
  const rev = store.getRevision(volumeRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Target CT volume revision ${volumeRef.id}@${volumeRef.revision} does not exist.`,
      {
        details: {
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
        },
      },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Target CT volume ${volumeRef.id}@${volumeRef.revision} does not belong to project "${projectId}".`,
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
      `Target artifact ${volumeRef.id}@${volumeRef.revision} has kind "${rev.kind}", expected "volume".`,
      {
        details: {
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
          actualKind: rev.kind,
        },
      },
    )
  }

  const parsedCt = CtVolumePayloadSchema.safeParse(rev.payload)
  if (!parsedCt.success) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Target volume ${volumeRef.id}@${volumeRef.revision} is not a DICOM CT volume with per-slice SOP geometry.`,
      {
        details: {
          reason: "TARGET_VOLUME_NOT_DICOM_CT",
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
        },
        suggestions: [
          "Import a single-frame DICOM CT via study.import before binding a DICOM SEG.",
        ],
      },
    )
  }

  return { revision: rev, ctPayload: parsedCt.data }
}

export interface NormalizedSegmentationPayload {
  readonly sourceFormat: "dicom-seg" | "nifti"
  readonly targetVolume: { readonly id: string; readonly revision: number }
  readonly regularGrid: ReturnType<typeof SegmentationPayloadSchema.parse>["regularGrid"]
  readonly sourceSeg: SegmentationSourceMetadata | null
  readonly sourceNifti?: SegmentationSourceNiftiSummary
  readonly segmentCount: number
  readonly segments: SegmentationSegmentRecord[]
  readonly overlapSummary: SegmentationOverlapEntry[]
  readonly contentDigestSha256: string
  readonly segmentationLogicalDigestSha256: string
}

export function loadPinnedSegmentationForProject(
  store: WorkspaceStore,
  projectId: string,
  segRef: { id: string; revision: number },
): {
  revision: NonNullable<ReturnType<WorkspaceStore["getRevision"]>>
  segPayload: NormalizedSegmentationPayload
} {
  const rev = store.getRevision(segRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Segmentation revision ${segRef.id}@${segRef.revision} does not exist.`,
      {
        details: {
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Segmentation ${segRef.id}@${segRef.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }
  if (rev.kind !== "segmentation") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${segRef.id}@${segRef.revision} has kind "${rev.kind}", expected "segmentation".`,
      {
        details: {
          artifactId: segRef.id,
          revision: segRef.revision,
          actualKind: rev.kind,
        },
      },
    )
  }

  const parsedSeg = SegmentationPayloadSchema.safeParse(rev.payload)
  if (parsedSeg.success) {
    return {
      revision: rev,
      segPayload: {
        sourceFormat:
          parsedSeg.data.sourceFormat ??
          (parsedSeg.data.sourceSeg !== null ? "dicom-seg" : "nifti"),
        targetVolume: parsedSeg.data.targetVolume,
        regularGrid: parsedSeg.data.regularGrid,
        sourceSeg: parsedSeg.data.sourceSeg,
        ...(parsedSeg.data.sourceNifti
          ? { sourceNifti: parsedSeg.data.sourceNifti }
          : {}),
        segmentCount: parsedSeg.data.segmentCount,
        segments: parsedSeg.data.segments,
        overlapSummary: parsedSeg.data.overlapSummary,
        contentDigestSha256: parsedSeg.data.contentDigestSha256,
        segmentationLogicalDigestSha256:
          parsedSeg.data.segmentationLogicalDigestSha256,
      },
    }
  }

  const parsedNifti = NiftiSegmentationPayloadSchema.safeParse(rev.payload)
  if (parsedNifti.success) {
    const niftiData = parsedNifti.data
    const segIdByNumber = new Map<number, string>()
    const normalizedSegments: SegmentationSegmentRecord[] = niftiData.segments.map(
      (seg) => {
        segIdByNumber.set(seg.segmentNumber, seg.segmentId)
        const manifestBytes = store.readAsset(
          seg.checkpointManifestAssetRef.assetId,
        ).bytes
        let manifestJson: unknown
        try {
          manifestJson = JSON.parse(new TextDecoder().decode(manifestBytes))
        } catch {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `NIfTI segmentation ${segRef.id}@${segRef.revision} segment "${seg.segmentId}" has corrupt checkpoint manifest JSON.`,
            {
              details: {
                artifactId: segRef.id,
                revision: segRef.revision,
                segmentId: seg.segmentId,
                assetId: seg.checkpointManifestAssetRef.assetId,
              },
            },
          )
        }
        const parsedManifest = MaskCheckpointManifestSchema.safeParse(manifestJson)
        if (!parsedManifest.success) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `NIfTI segmentation ${segRef.id}@${segRef.revision} segment "${seg.segmentId}" checkpoint manifest failed schema validation.`,
            {
              details: {
                artifactId: segRef.id,
                revision: segRef.revision,
                segmentId: seg.segmentId,
                assetId: seg.checkpointManifestAssetRef.assetId,
              },
            },
          )
        }

        const checkpointIndex = parsedManifest.data
        return SegmentationSegmentRecordSchema.parse({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          voxelCount: seg.voxelCount,
          volumeMm3: seg.volumeMm3,
          volumeMl: seg.volumeMl,
          bboxIjk: checkpointIndex.bboxXYZ,
          nonEmptySlices: [],
          nonEmptySliceCount: seg.nonEmptySliceCount,
          referencedFrameCount: 0,
          zeroFilledSliceCount: 0,
          sliceDigestsSha256: [],
          logicalMaskSha256: seg.logicalMaskSha256,
          objectDigestSha256: seg.logicalMaskSha256,
          checkpointAssetId: seg.checkpointAssetRef?.assetId ?? null,
          checkpointAsset: seg.checkpointAssetRef,
          checkpointIndex,
          sourceFrameCount: 0,
          sourceSopReferences: [],
        })
      },
    )

    const overlapSummary: SegmentationOverlapEntry[] = niftiData.overlaps.map(
      (ov) =>
        SegmentationOverlapEntrySchema.parse({
          segmentIds: [
            segIdByNumber.get(ov.segmentNumbers[0]) ?? `seg-${ov.segmentNumbers[0]}`,
            segIdByNumber.get(ov.segmentNumbers[1]) ?? `seg-${ov.segmentNumbers[1]}`,
          ],
          segmentNumbers: ov.segmentNumbers,
          segmentLabels: ov.segmentLabels,
          overlapVoxelCount: ov.overlapVoxelCount,
          overlapVolumeMm3: ov.overlapVolumeMm3,
          overlapVolumeMl: ov.overlapVolumeMl,
          relation: ov.relation,
        }),
    )

    const sourceFiles = Array.from(
      new Set(niftiData.segments.map((s) => s.sourceFileName)),
    )

    return {
      revision: rev,
      segPayload: {
        sourceFormat: "nifti",
        targetVolume: niftiData.referenceVolume,
        regularGrid: niftiData.referenceGrid,
        sourceSeg: null,
        sourceNifti: {
          referenceVolume: niftiData.referenceVolume,
          segmentCount: niftiData.segments.length,
          sourceFiles,
        },
        segmentCount: normalizedSegments.length,
        segments: normalizedSegments,
        overlapSummary,
        contentDigestSha256: rev.contentSha256,
        segmentationLogicalDigestSha256:
          niftiData.segmentationLogicalDigestSha256,
      },
    }
  }

  throw new CoreStoreError(
    "CORRUPT_ASSET",
    `Segmentation ${segRef.id}@${segRef.revision} payload failed schema validation.`,
    {
      details: {
        artifactId: segRef.id,
        revision: segRef.revision,
      },
    },
  )
}

export function registerBuiltinSegmentationOperations(
  registry: OperationRegistry,
  options?: SegmentationOperationsOptions,
): OperationRegistry {
  const allowedImportRoots = options?.allowedImportRoots ?? []

  registry.register<SegmentationImportInput, SegmentationImportOutput>({
    id: "segmentation.import",
    version: "1.0.0",
    description:
      "Imports a multi-frame DICOM SEG (BINARY, LABELMAP, or explicitly thresholded FRACTIONAL) bound to an already-imported pinned CT volume, encoding D05 8-slice Zstd checkpoints per segment with initial approvedHead = null.",
    inputSchema: SegmentationImportInputSchema,
    outputSchema: SegmentationImportOutputSchema,
    mode: "job",
    effect: "import",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.segmentationArtifactId,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const source = (rawInput as { source?: unknown }).source
      if (source === null || typeof source !== "object") return
      const kind = (source as { kind?: unknown }).kind

      if (kind === "directory") {
        const trimmedPath =
          typeof (source as { path?: unknown }).path === "string"
            ? (source as { path: string }).path.trim()
            : ""
        const trimmedDirPath =
          typeof (source as { directoryPath?: unknown }).directoryPath ===
          "string"
            ? (source as { directoryPath: string }).directoryPath.trim()
            : ""
        const rawPath = trimmedPath || trimmedDirPath
        if (rawPath.length > 0) {
          assertDirectoryPathWithinAllowedRoots(rawPath, allowedImportRoots)
        }
      } else if (kind === "upload" || kind === "uploadSession") {
        const rawUploadId =
          kind === "upload"
            ? (source as { uploadId?: unknown }).uploadId
            : (source as { uploadSessionId?: unknown }).uploadSessionId
        if (typeof rawUploadId === "string" && rawUploadId.trim().length > 0) {
          const store = resolveStore(workspaceId)
          const session = readUploadSessionRecord(
            store.paths.rootDir,
            rawUploadId.trim(),
          )
          if (
            session &&
            (session.workspaceId !== workspaceId ||
              (projectId !== undefined && session.projectId !== projectId) ||
              session.actorId !== principal.actorId)
          ) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Upload session "${rawUploadId.trim()}" is not accessible for this project or caller.`,
              {
                details: {
                  reason: "UPLOAD_SESSION_FORBIDDEN",
                  uploadSessionId: rawUploadId.trim(),
                },
              },
            )
          }
        }
      }
    },
    validateBeforeEnqueue: (input, ctx) => {
      loadPinnedCtVolumeForProject(ctx.store, ctx.projectId, input.volume)
      const dirPath = extractDirectoryPath(input.source)
      if (dirPath !== null) {
        resolveAuthorizedImportFilePath(dirPath, allowedImportRoots)
      } else {
        const uploadRef = extractUploadRef(input.source)!
        resolveUploadSegFilePath(ctx.store, {
          uploadSessionId: uploadRef.uploadSessionId,
          fileName: uploadRef.fileName,
          projectId: ctx.projectId,
          actorId: ctx.principal.actorId,
          nowMs: options?.nowMs,
          verifyFileDigests: false,
        })
      }
    },
    async execute(input, ctx) {
      if (!options?.segImportWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker SEG import adapter is not configured for segmentation.import.",
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job staging directory or projectId for segmentation.import.",
        )
      }

      const projectId = ctx.projectId
      const { ctPayload } = loadPinnedCtVolumeForProject(
        ctx.store,
        projectId,
        input.volume,
      )

      let segFilePath: string
      let allowedInputRoot: string
      const dirPath = extractDirectoryPath(input.source)
      if (dirPath !== null) {
        const resolved = resolveAuthorizedImportFilePath(
          dirPath,
          allowedImportRoots,
        )
        segFilePath = resolved.canonicalFilePath
        allowedInputRoot = resolved.matchedRoot
      } else {
        const uploadRef = extractUploadRef(input.source)!
        const resolved = resolveUploadSegFilePath(ctx.store, {
          uploadSessionId: uploadRef.uploadSessionId,
          fileName: uploadRef.fileName,
          projectId,
          actorId: ctx.principal.actorId,
          nowMs: options.nowMs,
          verifyFileDigests: true,
        })
        segFilePath = resolved.segFilePath
        allowedInputRoot = resolved.allowedInputRoot
      }

      const targetCt: WorkerTargetCtReference = {
        studyInstanceUid: ctPayload.studyInstanceUid,
        seriesInstanceUid: ctPayload.seriesInstanceUid,
        frameOfReferenceUid: ctPayload.frameOfReferenceUid,
        regularGrid: ctPayload.regularGrid,
        slices: ctPayload.sliceRescale.map((s) => ({
          zIndex: s.zIndex,
          sopInstanceUid: s.sopInstanceUid,
          instanceNumber: s.instanceNumber,
          imagePositionPatient: s.imagePositionPatient,
        })),
      }

      const workerResult =
        await options.segImportWorkerAdapter.executeSegImport(
          {
            segFile: segFilePath,
            outputDir: ctx.stagingDir,
            allowedInputRoot,
            allowedOutputRoot: ctx.stagingDir,
            ...(input.fractionalThreshold !== undefined
              ? { fractionalThreshold: input.fractionalThreshold }
              : {}),
            targetCt,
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

      const decoded = workerResult.result
      const displayName =
        input.name?.trim() ||
        `SEG (${decoded.sourceSeg.seriesInstanceUid.slice(-12)})`

      const rawSegKey = "source-seg"
      const stagedFiles: StagedCasFileInput[] = [
        {
          key: rawSegKey,
          sourcePath: segFilePath,
          expectedSha256: decoded.sourceSeg.sourceSha256,
          expectedByteLength: decoded.sourceSeg.sourceByteLength,
          mediaType: "application/dicom",
          role: "source-seg",
          moveSource: false,
        },
      ]
      const artifactAssetKeys: string[] = [rawSegKey]

      for (const seg of decoded.segments) {
        if (
          seg.stagedCheckpointFileName !== null &&
          seg.checkpointFileSha256 !== null &&
          seg.checkpointFileByteLength > 0
        ) {
          const ckptKey = `ckpt-${seg.segmentId}`
          stagedFiles.push({
            key: ckptKey,
            sourcePath: resolve(ctx.stagingDir, seg.stagedCheckpointFileName),
            expectedSha256: seg.checkpointFileSha256,
            expectedByteLength: seg.checkpointFileByteLength,
            mediaType: "application/octet-stream",
            role: `mask-checkpoint.${seg.segmentId}`,
            moveSource: true,
          })
          artifactAssetKeys.push(ckptKey)
        }
      }

      const buildSegments = (
        assetsByKey: Readonly<Record<string, AssetRef>>,
      ): SegmentationSegmentRecord[] =>
        decoded.segments.map((seg) => {
          const ckptAsset =
            seg.stagedCheckpointFileName !== null
              ? (assetsByKey[`ckpt-${seg.segmentId}`] ?? null)
              : null
          return SegmentationSegmentRecordSchema.parse({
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
            volumeMm3: seg.volumeMm3,
            volumeMl: seg.volumeMl,
            bboxIjk: seg.bboxIjk,
            nonEmptySlices: seg.nonEmptySlices,
            nonEmptySliceCount: seg.nonEmptySliceCount,
            referencedFrameCount: seg.referencedFrameCount,
            zeroFilledSliceCount: seg.zeroFilledSliceCount,
            sliceDigestsSha256: seg.sliceDigestsSha256,
            logicalMaskSha256: seg.logicalMaskSha256,
            objectDigestSha256: seg.objectDigestSha256,
            checkpointAssetId: ckptAsset?.assetId ?? null,
            checkpointAsset: ckptAsset,
            checkpointIndex: seg.checkpointIndex,
            sourceFrameCount: seg.sourceFrameCount,
            sourceSopReferences: seg.sourceSopReferences,
          })
        })

      const buildSourceSeg = (
        assetsByKey: Readonly<Record<string, AssetRef>>,
      ) => ({
        ...decoded.sourceSeg,
        rawAsset: assetsByKey[rawSegKey],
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
            spatial: decoded.regularGrid.spatial,
            externalSources: [input.volume],
            assetKeys: artifactAssetKeys,
            buildPayload: ({ assetsByKey }) =>
              SegmentationPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "segmentation",
                targetVolume: input.volume,
                grid: decoded.regularGrid,
                regularGrid: decoded.regularGrid,
                overlapPolicy: "allow-overlap",
                approvedHead: null,
                referenceStatus: "unapproved-reference",
                sourceSeg: buildSourceSeg(assetsByKey),
                segmentCount: decoded.segmentCount,
                segments: buildSegments(assetsByKey),
                overlapSummary: decoded.overlapSummary,
                contentDigestSha256: decoded.contentDigestSha256,
                segmentationLogicalDigestSha256:
                  decoded.segmentationLogicalDigestSha256,
              }),
          },
        ],
        buildOutput: ({ refsByKey, assetsByKey }) =>
          SegmentationImportOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            segmentation: refsByKey.segmentation,
            targetVolume: input.volume,
            approvedHead: null,
            regularGrid: decoded.regularGrid,
            sourceSeg: buildSourceSeg(assetsByKey),
            segmentCount: decoded.segmentCount,
            segments: buildSegments(assetsByKey),
            overlapSummary: decoded.overlapSummary,
            contentDigestSha256: decoded.contentDigestSha256,
            segmentationLogicalDigestSha256:
              decoded.segmentationLogicalDigestSha256,
          }),
      }
    },
  })

  registry.register<SegmentationInspectInput, SegmentationInspectOutput>({
    id: "segmentation.inspect",
    version: "1.0.0",
    description:
      "Inspects a pinned segmentation revision: segment metadata, labels, DICOM coded entries, D05 checkpoint index, pairwise overlaps, target CT reference, and live approvedHead (null on initial import).",
    inputSchema: SegmentationInspectInputSchema,
    outputSchema: SegmentationInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "segmentation.inspect" requires a projectId.',
          { details: { operationId: "segmentation.inspect", field: "projectId" } },
        )
      }

      const { revision, segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      const approvedHead = ctx.store.getApprovedHead(input.segmentation.id)
      const isApproved =
        approvedHead !== null &&
        approvedHead.id === input.segmentation.id &&
        approvedHead.revision === input.segmentation.revision

      return SegmentationInspectOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        segmentation: input.segmentation,
        name: revision.name,
        sourceFormat: segPayload.sourceFormat,
        targetVolume: segPayload.targetVolume,
        approvedHead,
        isApproved,
        referenceLabel: isApproved
          ? "approved-segmentation"
          : "reference-segmentation",
        regularGrid: segPayload.regularGrid,
        spatial: revision.spatial ?? segPayload.regularGrid.spatial,
        sourceSeg: segPayload.sourceSeg,
        ...(segPayload.sourceNifti ? { sourceNifti: segPayload.sourceNifti } : {}),
        segmentCount: segPayload.segmentCount,
        segments: segPayload.segments,
        overlapSummary: segPayload.overlapSummary,
        contentDigestSha256: segPayload.contentDigestSha256,
        segmentationLogicalDigestSha256:
          segPayload.segmentationLogicalDigestSha256,
        contentSha256: revision.contentSha256,
        sources: revision.sources,
        assets: revision.assets,
        provenance: revision.provenance,
      })
    },
  })

  registry.register<SegmentationReadMaskInput, SegmentationReadMaskOutput>({
    id: "segmentation.readMask",
    version: "1.0.0",
    description:
      "Decodes ONLY intersecting D05 8-slice Zstd checkpoint chunk(s) for a segment and requested slice/zRange/ROI, returning the local bitmap, per-slice canonical SHA-256 digests, and LPS physical mapping.",
    inputSchema: SegmentationReadMaskInputSchema,
    outputSchema: SegmentationReadMaskOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    idempotencyRequired: false,
    projectScoped: true,
    async execute(input, ctx) {
      if (!options?.segReadMaskWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker mask read adapter is not configured for segmentation.readMask.",
          { retryable: true },
        )
      }
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "segmentation.readMask" requires a projectId.',
          { details: { operationId: "segmentation.readMask", field: "projectId" } },
        )
      }

      const { segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )

      const segment = segPayload.segments.find((s) => {
        if (input.segmentId !== undefined && input.segmentNumber !== undefined) {
          return (
            s.segmentId === input.segmentId &&
            s.segmentNumber === input.segmentNumber
          )
        }
        if (input.segmentId !== undefined) {
          return s.segmentId === input.segmentId
        }
        return s.segmentNumber === input.segmentNumber
      })

      if (!segment) {
        if (input.segmentId !== undefined && input.segmentNumber !== undefined) {
          const byId = segPayload.segments.find(
            (s) => s.segmentId === input.segmentId,
          )
          const byNum = segPayload.segments.find(
            (s) => s.segmentNumber === input.segmentNumber,
          )
          if (byId && byNum && byId.segmentId !== byNum.segmentId) {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              `segmentId "${input.segmentId}" and segmentNumber ${input.segmentNumber} refer to different segments.`,
              {
                details: {
                  segmentId: input.segmentId,
                  segmentNumber: input.segmentNumber,
                },
              },
            )
          }
        }
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Segment ${input.segmentId ?? `#${input.segmentNumber}`} does not exist in segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
          {
            details: {
              segmentation: input.segmentation,
              ...(input.segmentId ? { segmentId: input.segmentId } : {}),
              ...(input.segmentNumber !== undefined
                ? { segmentNumber: input.segmentNumber }
                : {}),
            },
          },
        )
      }

      const [nx, ny, nz] = segPayload.regularGrid.dimensionsXYZ
      let roiIjk: [number, number, number, number, number, number]
      if (input.roiIjk) {
        roiIjk = [...input.roiIjk] as [
          number,
          number,
          number,
          number,
          number,
          number,
        ]
      } else {
        const [z0, z1] =
          input.zSlice !== undefined
            ? [input.zSlice, input.zSlice + 1]
            : input.zRange!
        const [x0, x1, y0, y1] = input.bbox2d ?? [0, nx, 0, ny]
        roiIjk = [x0, x1, y0, y1, z0, z1]
      }

      const [rx0, rx1, ry0, ry1, rz0, rz1] = roiIjk
      if (
        rx0 < 0 ||
        rx1 > nx ||
        rx1 <= rx0 ||
        ry0 < 0 ||
        ry1 > ny ||
        ry1 <= ry0 ||
        rz0 < 0 ||
        rz1 > nz ||
        rz1 <= rz0
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Requested ROI [${roiIjk.join(", ")}] is out of bounds for grid [${nx}, ${ny}, ${nz}].`,
          {
            details: { roiIjk, dimensionsXYZ: [nx, ny, nz] },
          },
        )
      }

      let checkpointPayloadPath: string | null = null
      if (!segment.checkpointIndex.empty) {
        if (!segment.checkpointAssetId) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Non-empty segment "${segment.segmentId}" is missing checkpointAssetId.`,
            { details: { segmentId: segment.segmentId } },
          )
        }
        const assetInfo = ctx.store.getAssetDiskPath(segment.checkpointAssetId)
        if (!assetInfo || !existsSync(assetInfo.diskPath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Checkpoint asset "${segment.checkpointAssetId}" is missing from immutable storage.`,
            {
              details: {
                segmentId: segment.segmentId,
                assetId: segment.checkpointAssetId,
              },
            },
          )
        }
        checkpointPayloadPath = assetInfo.diskPath
      }

      const expectedFullSliceDigests =
        segment.sliceDigestsSha256.length >= rz1
          ? segment.sliceDigestsSha256.slice(rz0, rz1)
          : undefined

      const workerResult =
        await options.segReadMaskWorkerAdapter.executeSegReadMask(
          {
            checkpointManifest: segment.checkpointIndex,
            checkpointPayloadPath,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            roiIjk,
            encoding: input.encoding ?? "packed-lsb",
            ...(expectedFullSliceDigests !== undefined
              ? { expectedFullSliceDigests }
              : {}),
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

      const data = workerResult.result
      return SegmentationReadMaskOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        segmentation: input.segmentation,
        segmentId: segment.segmentId,
        segmentNumber: segment.segmentNumber,
        segmentLabel: segment.label,
        empty: data.empty,
        roiIjk: data.roiIjk,
        originIjk: data.originIjk,
        dimensionsXYZ: data.dimensionsXYZ,
        rowStrideBytes: data.rowStrideBytes,
        encoding: data.encoding,
        bitOrder: data.bitOrder,
        dataBase64: data.dataBase64,
        dataSha256: data.dataSha256,
        dataByteLength: data.dataByteLength,
        nonEmptyVoxelCount: data.nonEmptyVoxelCount,
        decodedChunkIndices: data.decodedChunkIndices,
        sliceDigestsSha256: data.sliceDigestsSha256,
        physicalMapping: data.physicalMapping,
      })
    },
  })

  return registry
}
