import {
  type ArtifactRef,
  CtVolumePayloadSchema,
  type DraftRecord,
  NiftiSegmentationPayloadSchema,
  NiftiVolumePayloadSchema,
  type ProjectSummary,
  type RegularGrid,
  SegmentationPayloadSchema,
  VolumePayloadSchema,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  type MedicalSpatialClient,
  createClient,
} from "@medical-spatial/sdk"
import { sanitizeUploadFileName } from "./studio-storage"
import type {
  StudioConnectionConfig,
  StudioDiagnosticError,
  StudioDisplayWindow,
  StudioProjectDetail,
  StudioRecentPosition,
  StudioSearchResults,
  StudioSegmentationSummary,
  StudioStudyItem,
  StudioStudyStatus,
  StudioWorkspaceSnapshot,
} from "./studio-types"

export function createStudioClient(
  config: StudioConnectionConfig,
  fetchImpl?: typeof globalThis.fetch,
): MedicalSpatialClient {
  return createClient({
    baseUrl: config.baseUrl,
    ...(config.workspaceId ? { workspaceId: config.workspaceId } : {}),
    ...(config.token ? { token: config.token } : {}),
    ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
}

export function toStudioDiagnosticError(
  err: unknown,
  fallbackMessage = "无法完成 Core 服务请求。",
): StudioDiagnosticError {
  if (err instanceof MedicalSpatialApiError) {
    return {
      code: err.code,
      message: sanitizePublicMessage(err.message, fallbackMessage),
      retryable: err.retryable,
      operationId: err.operationId,
      suggestions: err.suggestions?.map((s) =>
        sanitizePublicMessage(s, "请检查连接或重试。"),
      ),
    }
  }
  if (err instanceof Error) {
    if (err.name === "AbortError") {
      return {
        code: "CANCELLED",
        message: "请求已取消。",
        retryable: true,
      }
    }
    return {
      code: "SERVICE_UNREACHABLE",
      message: sanitizePublicMessage(err.message, fallbackMessage),
      retryable: true,
    }
  }
  return {
    code: "INTERNAL_ERROR",
    message: fallbackMessage,
    retryable: true,
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === "AbortError") ||
    (err instanceof DOMException && err.name === "AbortError")
  )
}

export function extractSpacingMm(
  grid: RegularGrid,
): readonly [number, number, number] {
  const m = grid.voxelToWorld
  const sx = Math.hypot(m[0] ?? 1, m[4] ?? 0, m[8] ?? 0)
  const sy = Math.hypot(m[1] ?? 0, m[5] ?? 1, m[9] ?? 0)
  const sz = Math.hypot(m[2] ?? 0, m[6] ?? 0, m[10] ?? 1)
  return [
    Math.round(sx * 1000) / 1000,
    Math.round(sy * 1000) / 1000,
    Math.round(sz * 1000) / 1000,
  ]
}

export function formatSpacingMm(
  spacing: readonly [number, number, number],
): string {
  return `${spacing[0].toFixed(2)} × ${spacing[1].toFixed(2)} × ${spacing[2].toFixed(2)} mm`
}

export function formatArtifactRef(ref: ArtifactRef): string {
  return `${ref.id}@${ref.revision}`
}

export function studyStatusLabel(status: StudioStudyStatus): string {
  switch (status) {
    case "approved":
      return "已批准"
    case "draft":
      return "草稿中"
    case "reference":
      return "参考分割"
    case "volume-only":
      return "仅 CT 影像"
  }
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (true) {
        const idx = nextIndex
        nextIndex += 1
        if (idx >= items.length) return
        results[idx] = await worker(items[idx], idx)
      }
    },
  )
  await Promise.all(workers)
  return results
}

export async function loadProjectDetail(
  client: MedicalSpatialClient,
  workspaceId: string,
  summary: ProjectSummary,
  signal?: AbortSignal,
): Promise<StudioProjectDetail> {
  const projectClient = client.projects.open(summary.projectId, { workspaceId })
  const [inspectOut, draftsOut] = await Promise.all([
    projectClient.inspect({ limit: 200, signal }),
    projectClient.drafts.list({ signal }).catch(() => ({
      schemaVersion: 1 as const,
      workspaceId,
      projectId: summary.projectId,
      items: [] as DraftRecord[],
      totalCount: 0,
    })),
  ])

  const volumeEntries = inspectOut.artifacts.filter(
    (entry) => entry.artifact.kind === "volume",
  )
  const segEntries = inspectOut.artifacts.filter(
    (entry) => entry.artifact.kind === "segmentation",
  )

  const [volumeDetails, segDetails] = await Promise.all([
    mapBounded(volumeEntries, 4, (entry) =>
      projectClient.artifacts.getRevision(
        entry.pinnedRef.id,
        entry.pinnedRef.revision,
        { signal },
      ),
    ),
    mapBounded(segEntries, 4, (entry) =>
      projectClient.artifacts.getRevision(
        entry.pinnedRef.id,
        entry.pinnedRef.revision,
        { signal },
      ),
    ),
  ])

  const segmentationsByVolumeId = new Map<string, StudioSegmentationSummary[]>()
  for (const detail of segDetails) {
    const segParsed = SegmentationPayloadSchema.safeParse(detail.payload)
    if (segParsed.success) {
      const payload = segParsed.data
      const summaryEntry: StudioSegmentationSummary = {
        ref: detail.artifactRef,
        name: detail.artifact.name,
        targetVolume: payload.targetVolume,
        approvedHead: payload.approvedHead,
        referenceStatus: payload.referenceStatus,
        sourceFormat: payload.sourceFormat ?? "dicom-seg",
        segmentCount: payload.segmentCount,
        segments: payload.segments.map((seg) => ({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          voxelCount: seg.voxelCount,
          volumeMl: seg.volumeMl,
        })),
        contentDigestSha256: payload.contentDigestSha256,
        updatedAt: detail.artifact.updatedAt,
      }
      const list = segmentationsByVolumeId.get(payload.targetVolume.id) ?? []
      list.push(summaryEntry)
      segmentationsByVolumeId.set(payload.targetVolume.id, list)
      continue
    }

    const niftiSegParsed = NiftiSegmentationPayloadSchema.safeParse(detail.payload)
    if (niftiSegParsed.success) {
      const payload = niftiSegParsed.data
      const summaryEntry: StudioSegmentationSummary = {
        ref: detail.artifactRef,
        name: detail.artifact.name,
        targetVolume: payload.referenceVolume,
        approvedHead: payload.approvedHead,
        referenceStatus: "unapproved-reference",
        sourceFormat: "nifti",
        segmentCount: payload.segments.length,
        segments: payload.segments.map((seg) => ({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          voxelCount: seg.voxelCount,
          volumeMl: seg.volumeMl,
        })),
        contentDigestSha256: payload.segmentationLogicalDigestSha256,
        updatedAt: detail.artifact.updatedAt,
      }
      const list = segmentationsByVolumeId.get(payload.referenceVolume.id) ?? []
      list.push(summaryEntry)
      segmentationsByVolumeId.set(payload.referenceVolume.id, list)
    }
  }

  const draftsByArtifactId = new Map<string, DraftRecord[]>()
  for (const draft of draftsOut.items) {
    const list = draftsByArtifactId.get(draft.artifactId) ?? []
    list.push(draft)
    draftsByArtifactId.set(draft.artifactId, list)
  }

  const studies: StudioStudyItem[] = []
  for (const detail of volumeDetails) {
    let grid: RegularGrid | null = null
    let studyRef: ArtifactRef | null = null
    let modality = "CT"
    let intensityUnit: string | null = "HU"
    let displayWindow: StudioDisplayWindow | null = null
    let huRange: { readonly min: number; readonly max: number } | null = null
    let sourceSeriesDigestSha256: string | null = null

    const ctParsed = CtVolumePayloadSchema.safeParse(detail.payload)
    if (ctParsed.success) {
      grid = ctParsed.data.regularGrid
      studyRef = ctParsed.data.studyRef
      modality = ctParsed.data.modality
      intensityUnit = modality.toUpperCase() === "CT" ? "HU" : "arbitrary"
      huRange = ctParsed.data.huRange
      sourceSeriesDigestSha256 = ctParsed.data.sourceSeriesDigestSha256
    } else {
      const niftiParsed = NiftiVolumePayloadSchema.safeParse(detail.payload)
      if (niftiParsed.success) {
        grid = niftiParsed.data.regularGrid
        modality = niftiParsed.data.modality ?? "NIfTI"
        intensityUnit =
          niftiParsed.data.intensityUnit ??
          (modality.toUpperCase() === "CT" ? "HU" : "arbitrary")
        displayWindow =
          niftiParsed.data.displayWindow ??
          niftiParsed.data.intensityCalibration ??
          null
      } else {
        const genericParsed = VolumePayloadSchema.safeParse(detail.payload)
        if (genericParsed.success) {
          grid = genericParsed.data.grid
          const metaMod =
            typeof genericParsed.data.metadata?.modality === "string"
              ? genericParsed.data.metadata.modality.trim()
              : ""
          const genUnit = genericParsed.data.intensityUnit?.trim()
          if (metaMod) {
            modality = metaMod
          } else if (genUnit && genUnit.toUpperCase() !== "HU") {
            modality = "OT"
          }
          intensityUnit =
            genUnit ?? (modality.toUpperCase() === "CT" ? "HU" : "arbitrary")
        }
      }
    }

    if (!grid) continue

    const pairedSegs = [
      ...(segmentationsByVolumeId.get(detail.artifactRef.id) ?? []),
    ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const pairedDrafts: DraftRecord[] = []
    for (const seg of pairedSegs) {
      const segDrafts = draftsByArtifactId.get(seg.ref.id) ?? []
      pairedDrafts.push(...segDrafts)
    }

    const hasOpenDraft = pairedDrafts.some((d) => d.status === "open")
    const hasApproved = pairedSegs.some((s) => s.approvedHead !== null)
    const status: StudioStudyStatus = hasOpenDraft
      ? "draft"
      : hasApproved
        ? "approved"
        : pairedSegs.length > 0
          ? "reference"
          : "volume-only"

    studies.push({
      key: `${summary.projectId}:${detail.artifactRef.id}`,
      projectId: summary.projectId,
      projectName: summary.name,
      name: detail.artifact.name,
      modality,
      intensityUnit,
      displayWindow,
      studyRef,
      volumeRef: detail.artifactRef,
      dimensionsXYZ: grid.dimensionsXYZ,
      sliceCount: grid.dimensionsXYZ[2],
      spacingMm: extractSpacingMm(grid),
      frameId: grid.spatial.frameId,
      regularGrid: grid,
      huRange,
      sourceSeriesDigestSha256,
      segmentations: pairedSegs,
      drafts: pairedDrafts,
      status,
      updatedAt: detail.artifact.updatedAt,
    })
  }

  studies.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const openDraftCount = draftsOut.items.filter((d) => d.status === "open").length

  return {
    summary,
    studies,
    totalArtifactCount: inspectOut.totalArtifactCount,
    openDraftCount,
    availableOperationIds: inspectOut.availableOperationIds,
    importProvenance: inspectOut.importProvenance ?? null,
  }
}

/**
 * Loads live authorized workspace projects and enriches each authorized project's studies.
 * Strictly honors Core principal authorization — unauthorized projects are never returned.
 */
export async function loadAuthorizedWorkspaceSnapshot(
  client: MedicalSpatialClient,
  requestedWorkspaceId: string,
  signal?: AbortSignal,
): Promise<StudioWorkspaceSnapshot> {
  const health = await client.health({ signal })
  const discoveredWorkspaceId =
    requestedWorkspaceId.trim() || health.data.service.workspaces?.[0] || ""

  if (!discoveredWorkspaceId) {
    return {
      health,
      workspaceId: "",
      workspaceName: "未指定工作空间",
      projects: [],
      projectDetails: {},
      allStudies: [],
      activeJobCount: 0,
      activeJobs: [],
    }
  }

  const wsInspect = await client.workspaceInspect({
    workspaceId: discoveredWorkspaceId,
    includeJobs: true,
    projectLimit: 200,
    signal,
  })

  const detailsList = await mapBounded(wsInspect.projects, 3, (proj) =>
    loadProjectDetail(client, wsInspect.workspaceId, proj, signal),
  )

  const projectDetails: Record<string, StudioProjectDetail> = {}
  const allStudies: StudioStudyItem[] = []
  for (const detail of detailsList) {
    projectDetails[detail.summary.projectId] = detail
    allStudies.push(...detail.studies)
  }
  allStudies.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  return {
    health,
    workspaceId: wsInspect.workspaceId,
    workspaceName: wsInspect.workspace.workspaceId,
    projects: wsInspect.projects,
    projectDetails,
    allStudies,
    activeJobCount: wsInspect.activeJobs.length,
    activeJobs: wsInspect.activeJobs,
  }
}

export interface StreamingImportProgress {
  readonly phase:
    | "creating-ct-session"
    | "uploading-ct"
    | "importing-ct"
    | "creating-seg-session"
    | "uploading-seg"
    | "importing-seg"
    | "done"
  readonly message: string
  readonly uploadedCount?: number
  readonly totalCount?: number
  readonly jobPercent?: number
}

export interface StreamingImportParams {
  readonly workspaceId: string
  readonly projectId: string
  readonly studyName?: string
  readonly ctFiles: readonly File[]
  readonly segFile?: File | null
  readonly targetVolumeRef?: ArtifactRef | null
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: StreamingImportProgress) => void
}

export interface StreamingImportOutcome {
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly studyRef: ArtifactRef | null
  readonly segmentationRef: ArtifactRef | null
  readonly sliceCount: number
}

function isNiftiFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith(".nii") || lower.endsWith(".nii.gz")
}

function inferMediaType(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith(".nii.gz")) return "application/gzip"
  if (lower.endsWith(".nii")) return "application/octet-stream"
  return "application/dicom"
}

function generateIdempotencyKey(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `${prefix}-${rand}`
}

/**
 * Streams browser File inputs to Core `POST /v1/uploads` & `POST /v1/uploads/:id/files`,
 * then executes real Core `study.import` / `nifti.importVolume` and optional `segmentation.import`.
 */
export async function streamUploadAndImport(
  client: MedicalSpatialClient,
  params: StreamingImportParams,
): Promise<StreamingImportOutcome> {
  const { workspaceId, projectId, ctFiles, segFile, targetVolumeRef, signal, onProgress } =
    params
  const projectClient = client.projects.open(projectId, { workspaceId })

  let resolvedVolumeRef: ArtifactRef | null = targetVolumeRef ?? null
  let resolvedStudyRef: ArtifactRef | null = null
  let resolvedSliceCount = 0

  if (ctFiles.length > 0) {
    onProgress?.({
      phase: "creating-ct-session",
      message: "正在创建 CT 流式上传暂存会话…",
    })
    const uploadSession = await client.uploads.createSession({
      workspaceId,
      projectId,
      signal,
    })

    const usedNames = new Set<string>()
    const preparedFiles = ctFiles.map((file, idx) => {
      let fileName = sanitizeUploadFileName(file.name, idx)
      if (usedNames.has(fileName)) {
        fileName = `${idx}-${fileName}`
      }
      usedNames.add(fileName)
      return { file, fileName }
    })

    let uploaded = 0
    await mapBounded(preparedFiles, 4, async ({ file, fileName }) => {
      await client.uploads.uploadFile(uploadSession.uploadSessionId, {
        fileName,
        data: file,
        mediaType: inferMediaType(fileName),
        workspaceId,
        projectId,
        signal,
      })
      uploaded += 1
      onProgress?.({
        phase: "uploading-ct",
        message: `正在流式上传 CT 文件 (${uploaded}/${preparedFiles.length})…`,
        uploadedCount: uploaded,
        totalCount: preparedFiles.length,
      })
    })

    const isSingleNifti =
      preparedFiles.length === 1 && isNiftiFileName(preparedFiles[0].fileName)

    onProgress?.({
      phase: "importing-ct",
      message: isSingleNifti
        ? "正在由 Core 校验并导入 NIfTI 体数据…"
        : "正在由 Core 解码并验证 DICOM CT 序列几何与 HU 映射…",
    })

    if (isSingleNifti) {
      const niftiOut = await projectClient.nifti.importVolume({
        source: {
          kind: "upload",
          uploadId: uploadSession.uploadSessionId,
          fileName: preparedFiles[0].fileName,
        },
        ...(params.studyName?.trim() ? { name: params.studyName.trim() } : {}),
        idempotencyKey: generateIdempotencyKey(`studio-nifti-${projectId}`),
        signal,
        onProgress: (job) => {
          onProgress?.({
            phase: "importing-ct",
            message: sanitizePublicMessage(
              job.progress?.message ?? "Core 正在处理 NIfTI 导入任务…",
              "Core 正在处理 NIfTI 导入任务…",
            ),
            jobPercent: job.progress?.percent,
          })
        },
      })
      resolvedVolumeRef = niftiOut.volume
      resolvedSliceCount = niftiOut.regularGrid.dimensionsXYZ[2]
    } else {
      const studyOut = await projectClient.studies.importFromUpload({
        uploadSessionId: uploadSession.uploadSessionId,
        ...(params.studyName?.trim() ? { name: params.studyName.trim() } : {}),
        idempotencyKey: generateIdempotencyKey(`studio-study-${projectId}`),
        signal,
        onProgress: (job) => {
          onProgress?.({
            phase: "importing-ct",
            message: sanitizePublicMessage(
              job.progress?.message ?? "Core 正在解码 DICOM CT 序列…",
              "Core 正在解码 DICOM CT 序列…",
            ),
            jobPercent: job.progress?.percent,
          })
        },
      })
      resolvedVolumeRef = studyOut.volume
      resolvedStudyRef = studyOut.study
      resolvedSliceCount = studyOut.regularGrid.dimensionsXYZ[2]
    }
  }

  if (!resolvedVolumeRef) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: "请至少选择 CT 影像文件，或为已有 CT 体数据指定分割文件。",
      httpStatus: 400,
      retryable: false,
    })
  }

  let resolvedSegRef: ArtifactRef | null = null
  if (segFile) {
    onProgress?.({
      phase: "creating-seg-session",
      message: "正在创建分割流式上传暂存会话…",
    })
    const segSession = await client.uploads.createSession({
      workspaceId,
      projectId,
      signal,
    })
    const segFileName = sanitizeUploadFileName(segFile.name, 0)
    onProgress?.({
      phase: "uploading-seg",
      message: `正在流式上传分割文件 (${segFileName})…`,
      uploadedCount: 0,
      totalCount: 1,
    })
    await client.uploads.uploadFile(segSession.uploadSessionId, {
      fileName: segFileName,
      data: segFile,
      mediaType: inferMediaType(segFileName),
      workspaceId,
      projectId,
      signal,
    })
    onProgress?.({
      phase: "importing-seg",
      message: "正在由 Core 校验参考系并导入匹配分割…",
      uploadedCount: 1,
      totalCount: 1,
    })

    if (isNiftiFileName(segFileName)) {
      const maskOut = await projectClient.nifti.importMask({
        referenceVolume: resolvedVolumeRef,
        source: {
          kind: "upload",
          uploadId: segSession.uploadSessionId,
          fileName: segFileName,
        },
        segments: [
          {
            segmentId: "seg-1",
            labelValue: 1,
            label: "Segment 1",
          },
        ],
        ...(params.studyName?.trim()
          ? { name: `${params.studyName.trim()} · 分割` }
          : {}),
        idempotencyKey: generateIdempotencyKey(`studio-nifti-seg-${projectId}`),
        signal,
      })
      resolvedSegRef = maskOut.segmentation
    } else {
      const segOut = await projectClient.segmentations.importFromUpload({
        volume: resolvedVolumeRef,
        uploadSessionId: segSession.uploadSessionId,
        fileName: segFileName,
        ...(params.studyName?.trim()
          ? { name: `${params.studyName.trim()} · SEG` }
          : {}),
        idempotencyKey: generateIdempotencyKey(`studio-seg-${projectId}`),
        signal,
        onProgress: (job) => {
          onProgress?.({
            phase: "importing-seg",
            message: sanitizePublicMessage(
              job.progress?.message ?? "Core 正在验证 DICOM SEG 帧映射…",
              "Core 正在验证 DICOM SEG 帧映射…",
            ),
            jobPercent: job.progress?.percent,
          })
        },
      })
      resolvedSegRef = segOut.segmentation
      if (resolvedSliceCount === 0) {
        resolvedSliceCount = segOut.regularGrid.dimensionsXYZ[2]
      }
    }
  }

  onProgress?.({
    phase: "done",
    message: "导入完成，正在刷新项目资源…",
  })

  return {
    projectId,
    volumeRef: resolvedVolumeRef,
    studyRef: resolvedStudyRef,
    segmentationRef: resolvedSegRef,
    sliceCount: resolvedSliceCount,
  }
}

/**
 * Pure permission-scoped search filter for Ctrl+K global command dialog & Imaging Library.
 * Inputs MUST come exclusively from the live authorized snapshot for the current principal.
 */
export function filterAuthorizedSearchResults(
  rawQuery: string,
  authorizedProjects: readonly ProjectSummary[],
  authorizedStudies: readonly StudioStudyItem[],
  authorizedRecents: readonly StudioRecentPosition[],
): StudioSearchResults {
  const q = rawQuery.trim().toLowerCase()
  const authorizedIds = new Set(authorizedProjects.map((p) => p.projectId))

  const scopedProjects = authorizedProjects.filter((p) => {
    if (!q) return true
    return (
      p.name.toLowerCase().includes(q) || p.projectId.toLowerCase().includes(q)
    )
  })

  const scopedStudies = authorizedStudies.filter((s) => {
    if (!authorizedIds.has(s.projectId)) return false
    if (!q) return true
    const haystack = [
      s.name,
      s.projectName,
      s.projectId,
      s.volumeRef.id,
      `${s.volumeRef.id}@${s.volumeRef.revision}`,
      s.modality,
      studyStatusLabel(s.status),
      ...s.segmentations.flatMap((seg) => [
        seg.name,
        seg.ref.id,
        ...seg.segments.map((item) => item.label),
      ]),
    ]
      .join(" ")
      .toLowerCase()
    return haystack.includes(q)
  })

  const scopedRecents = authorizedRecents.filter((r) => {
    if (!authorizedIds.has(r.projectId)) return false
    if (!q) return true
    const haystack = [
      r.volumeName,
      r.projectName,
      r.projectId,
      r.volumeId,
      `${r.volumeId}@${r.volumeRevision}`,
      `层 ${r.sliceIndex + 1}`,
    ]
      .join(" ")
      .toLowerCase()
    return haystack.includes(q)
  })

  return {
    projects: scopedProjects,
    studies: scopedStudies,
    recents: scopedRecents,
  }
}
