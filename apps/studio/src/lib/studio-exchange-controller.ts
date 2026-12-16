import {
  type ArtifactRef,
  type ExportMeshOutput,
  type ExportNiftiOutput,
  type ExportSegOutput,
  type NiftiExportCompression,
  type ProjectExportOutput,
  type ProjectImportDuplicateStrategy,
  type ProjectImportOutput,
  type ProjectImportProvenanceRecord,
  type ReviewSubmitAsIsOutput,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  type MedicalSpatialClient,
} from "@medical-spatial/sdk"
import { isAbortError } from "./studio-core"

export interface StudioExchangeError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly operationId?: string
  readonly duplicateDetected?: boolean
  readonly existingProjectId?: string | null
  readonly suggestions: readonly string[]
}

export interface StudioExportHistoryItem {
  readonly key: string
  readonly kind: "nifti" | "seg" | "mesh" | "project-snapshot"
  readonly exportId: string
  readonly exportedAt: string
  readonly nonClinicalNotice: string
  readonly summary: string
  readonly approvalStatusLabel: string | null
  readonly files: ReadonlyArray<{
    readonly fileName: string
    readonly assetId: string
    readonly mediaType: string
    readonly byteLength: number
    readonly sha256: string
  }>
  readonly rawNifti?: ExportNiftiOutput
  readonly rawSeg?: ExportSegOutput
  readonly rawMesh?: ExportMeshOutput
  readonly rawProject?: ProjectExportOutput
}

function generateClientKey(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `${prefix}-${rand}`
}

export function classifyExchangeError(err: unknown): StudioExchangeError {
  if (err instanceof MedicalSpatialApiError) {
    const details = err.details ?? {}
    if (err.code === "DUPLICATE_IMPORT_SOURCE") {
      const existingId =
        typeof details.existingProjectId === "string"
          ? details.existingProjectId
          : null
      return {
        code: err.code,
        message: sanitizePublicMessage(
          err.message,
          "当前工作空间已存在同一来源快照的导入副本。",
        ),
        retryable: false,
        operationId: err.operationId,
        duplicateDetected: true,
        existingProjectId: existingId,
        suggestions: [
          "可以直接打开已有副本保留本地编辑，或选择「显式另建独立副本 (create_new_copy)」生成全新隔离项目。",
        ],
      }
    }
    const codeStr = String(err.code)
    if (
      codeStr === "CORRUPT_ASSET" ||
      codeStr === "CORRUPT_BUNDLE" ||
      codeStr === "ASSET_SHA256_MISMATCH" ||
      codeStr === "MANIFEST_DIGEST_MISMATCH" ||
      codeStr === "INVALID_CONTAINER" ||
      codeStr === "UNSUPPORTED_FORMAT"
    ) {
      return {
        code: err.code,
        message: sanitizePublicMessage(
          err.message,
          "项目包校验失败（文件损坏或摘要不匹配），已安全中止且原有项目保持完好。",
        ),
        retryable: false,
        operationId: err.operationId,
        suggestions: [
          "已有工作空间项目与修订未被改动。",
          "请重新获取未损坏的 .msproj.tar 项目快照后再导入。",
        ],
      }
    }
    if (err.code === "PERMISSION_DENIED" || err.httpStatus === 403) {
      return {
        code: "PERMISSION_DENIED",
        message: sanitizePublicMessage(
          err.message,
          "当前身份权限不足（403 PERMISSION_DENIED），无权执行导出或导入操作。",
        ),
        retryable: false,
        operationId: err.operationId,
        suggestions: ["请切换具备导出/项目创建权限的身份令牌后重试。"],
      }
    }
    return {
      code: err.code,
      message: sanitizePublicMessage(err.message, "受限交换或迁移操作失败。"),
      retryable: err.retryable,
      operationId: err.operationId,
      suggestions: (err.suggestions ?? []).map((s) =>
        sanitizePublicMessage(s, "请检查输入后重试。"),
      ),
    }
  }
  return {
    code: "INTERNAL_ERROR",
    message: sanitizePublicMessage(
      err instanceof Error ? err.message : String(err),
      "受限交换或迁移操作失败。",
    ),
    retryable: true,
    suggestions: ["检查 Core 服务状态后重试。"],
  }
}

export function formatExportApprovalStatusZh(status: string): string {
  switch (status) {
    case "approved":
      return "已认可"
    case "candidate-pending-review":
      return "待审核候选"
    case "rejected":
      return "已拒绝"
    case "historical-superseded":
      return "历史修订"
    case "unapproved-reference":
    default:
      return "未认可参考"
  }
}

/**
 * Triggers a browser file download from an authorized Core asset ref (zero host paths).
 */
export async function downloadAuthorizedAssetFile(params: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly assetId: string
  readonly fileName: string
  readonly mediaType?: string
  readonly signal?: AbortSignal
}): Promise<{ readonly byteLength: number }> {
  const projectClient = params.client.projects.open(params.projectId, {
    workspaceId: params.workspaceId,
  })
  const assetRes = await projectClient.assets.read(params.assetId, {
    signal: params.signal,
  })
  const bytes = assetRes.bytes
  const mime = params.mediaType || assetRes.mediaType || "application/octet-stream"
  if (
    typeof document !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const blob = new Blob([copy], { type: mime })
    const url = URL.createObjectURL(blob)
    try {
      const link = document.createElement("a")
      link.href = url
      link.download = params.fileName
      link.rel = "noopener"
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  }
  return { byteLength: bytes.byteLength }
}

export async function runRestrictedNiftiExport(params: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly segmentation: ArtifactRef
  readonly compression?: NiftiExportCompression
  readonly signal?: AbortSignal
}): Promise<StudioExportHistoryItem> {
  const pc = params.client.projects.open(params.projectId, {
    workspaceId: params.workspaceId,
  })
  const handle = await pc.exports.nifti({
    segmentation: params.segmentation,
    compression: params.compression ?? "gzip",
    idempotencyKey: generateClientKey("studio-exp-nifti"),
    signal: params.signal,
  })
  const res = await handle.waitForResult({
    pollIntervalMs: 60,
    timeoutMs: 120_000,
    signal: params.signal,
  })
  const out = res.output
  return {
    key: `nifti:${out.exportId}`,
    kind: "nifti",
    exportId: out.exportId,
    exportedAt: out.exportedAt,
    nonClinicalNotice: out.nonClinicalNotice,
    summary: `NIfTI (${out.manifest.segmentCount} 对象 · ${out.sourceSegmentation.id}@${out.sourceSegmentation.revision} · 回读 XOR=0)`,
    approvalStatusLabel: formatExportApprovalStatusZh(out.approvalStatus.status),
    files: out.files.map((f) => ({
      fileName: f.fileName,
      assetId: f.asset.assetId,
      mediaType: f.asset.mediaType,
      byteLength: f.asset.byteLength,
      sha256: f.asset.sha256,
    })),
    rawNifti: out,
  }
}

export async function runRestrictedSegExport(params: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly segmentation: ArtifactRef
  readonly signal?: AbortSignal
}): Promise<StudioExportHistoryItem> {
  const pc = params.client.projects.open(params.projectId, {
    workspaceId: params.workspaceId,
  })
  const handle = await pc.exports.seg({
    segmentation: params.segmentation,
    omitEmptyFrames: true,
    idempotencyKey: generateClientKey("studio-exp-seg"),
    signal: params.signal,
  })
  const res = await handle.waitForResult({
    pollIntervalMs: 60,
    timeoutMs: 120_000,
    signal: params.signal,
  })
  const out = res.output
  return {
    key: `seg:${out.exportId}`,
    kind: "seg",
    exportId: out.exportId,
    exportedAt: out.exportedAt,
    nonClinicalNotice: out.nonClinicalNotice,
    summary: `DICOM BINARY SEG (${out.manifest.segmentCount} 对象 · ${out.manifest.dicom.numberOfFrames} 帧 · 回读 XOR=0)`,
    approvalStatusLabel: formatExportApprovalStatusZh(out.approvalStatus.status),
    files: out.files.map((f) => ({
      fileName: f.fileName,
      assetId: f.asset.assetId,
      mediaType: f.asset.mediaType,
      byteLength: f.asset.byteLength,
      sha256: f.asset.sha256,
    })),
    rawSeg: out,
  }
}

export async function runRestrictedMeshExport(params: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly mesh: ArtifactRef
  readonly signal?: AbortSignal
}): Promise<StudioExportHistoryItem> {
  const pc = params.client.projects.open(params.projectId, {
    workspaceId: params.workspaceId,
  })
  const handle = await pc.exports.mesh({
    mesh: params.mesh,
    idempotencyKey: generateClientKey("studio-exp-mesh"),
    signal: params.signal,
  })
  const res = await handle.waitForResult({
    pollIntervalMs: 60,
    timeoutMs: 120_000,
    signal: params.signal,
  })
  const out = res.output
  return {
    key: `mesh:${out.exportId}`,
    kind: "mesh",
    exportId: out.exportId,
    exportedAt: out.exportedAt,
    nonClinicalNotice: out.nonClinicalNotice,
    summary: `3D 正式网格 VTP (${out.sourceMesh.id}@${out.sourceMesh.revision} · ${out.manifest.geometry.triangleCount.toLocaleString()} 三角面)`,
    approvalStatusLabel: formatExportApprovalStatusZh(out.approvalStatus.status),
    files: out.files.map((f) => ({
      fileName: f.fileName,
      assetId: f.asset.assetId,
      mediaType: f.asset.mediaType,
      byteLength: f.asset.byteLength,
      sha256: f.asset.sha256,
    })),
    rawMesh: out,
  }
}

export async function runProjectSnapshotExport(params: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly signal?: AbortSignal
}): Promise<StudioExportHistoryItem> {
  const pc = params.client.projects.open(params.projectId, {
    workspaceId: params.workspaceId,
  })
  const res = await pc.export({
    idempotencyKey: generateClientKey(`studio-proj-export-${params.projectId}`),
    pollIntervalMs: 60,
    timeoutMs: 180_000,
    signal: params.signal,
  })
  const out = res.output
  return {
    key: `project:${out.exportId}`,
    kind: "project-snapshot",
    exportId: out.exportId,
    exportedAt: out.exportedAt,
    nonClinicalNotice: out.nonClinicalNotice,
    summary: `项目快照 ${out.packageFileName} (${out.snapshotBoundary.artifactCount} 资源 / ${out.snapshotBoundary.revisionCount} 修订 / ${out.snapshotBoundary.commentCount} 评论)`,
    approvalStatusLabel: `快照 ${out.exportSnapshotId}`,
    files: [
      {
        fileName: out.packageFileName,
        assetId: out.packageAsset.assetId,
        mediaType: out.packageAsset.mediaType,
        byteLength: out.packageAsset.byteLength,
        sha256: out.packageAsset.sha256,
      },
      {
        fileName: out.manifestFileName,
        assetId: out.manifestAsset.assetId,
        mediaType: out.manifestAsset.mediaType,
        byteLength: out.manifestAsset.byteLength,
        sha256: out.manifestAsset.sha256,
      },
    ],
    rawProject: out,
  }
}

export async function runProjectBundleImport(params: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly bundleBytes: Uint8Array | Blob
  readonly projectName?: string
  readonly duplicateStrategy?: ProjectImportDuplicateStrategy
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}): Promise<ProjectImportOutput> {
  const res = await params.client.projects.import({
    workspaceId: params.workspaceId,
    bundleBytes: params.bundleBytes,
    ...(params.projectName?.trim()
      ? { projectName: params.projectName.trim() }
      : {}),
    duplicateStrategy: params.duplicateStrategy ?? "prompt",
    idempotencyKey:
      params.idempotencyKey ?? generateClientKey("studio-proj-import"),
    signal: params.signal,
  })
  return res.data
}

export async function loadProjectImportProvenance(params: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly signal?: AbortSignal
}): Promise<ProjectImportProvenanceRecord | null> {
  const pc = params.client.projects.open(params.projectId, {
    workspaceId: params.workspaceId,
  })
  if (typeof pc.inspectProvenance !== "function") return null
  try {
    const out = await pc.inspectProvenance({ signal: params.signal })
    return out.imported ? out.provenance : null
  } catch (err) {
    if (isAbortError(err)) return null
    return null
  }
}

export async function runSubmitImportedReferenceAsIs(params: {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly candidate: ArtifactRef
  readonly note?: string
  readonly signal?: AbortSignal
}): Promise<ReviewSubmitAsIsOutput> {
  const pc = params.client.projects.open(params.projectId, {
    workspaceId: params.workspaceId,
  })
  const res = await pc.submitReviewAsIs(
    {
      candidate: params.candidate,
      ...(params.note?.trim() ? { note: params.note.trim() } : {}),
    },
    {
      idempotencyKey: generateClientKey("studio-submit-asis"),
      signal: params.signal,
    },
  )
  return res.data
}
