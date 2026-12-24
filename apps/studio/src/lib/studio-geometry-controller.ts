import {
  type ArtifactRef,
  type BooleanOperationKind,
  type BooleanOutputMode,
  type ConnectedComponentRecord,
  type ConnectivityRule,
  type DistanceDefinition,
  DistanceMeasurementPayloadSchema,
  type DistancePointOperand,
  type PlaneOnPlaneSide,
  type RegularGrid,
  type ResampleInterpolation,
  type SegmentationBooleanOutput,
  type SegmentationComponentsOutput,
  type SpatialDistanceOutput,
  type SpatialResampleOutput,
  type SpatialSplitByPlaneOutput,
  type SplitByPlaneOutputMode,
  type SurfaceDistanceApproximationMode,
  type Vec3,
  type VoxelDtype,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  type MedicalSpatialClient,
  type ProjectClient,
} from "@medical-spatial/sdk"
import { isAbortError } from "./studio-core"
import { createDistanceIdempotencyKey, type MprPlane } from "./studio-mpr-geometry"

export type GeometryWorkbenchTab =
  | "distance"
  | "components"
  | "boolean"
  | "resample"
  | "split"

export type GeometryResultBadgeKind = "preview" | "formal"

export interface StudioGeometryError {
  readonly code: string
  readonly family: GeometryWorkbenchTab
  readonly message: string
  readonly retryable: boolean
  readonly operationId?: string
  readonly suggestions: readonly string[]
  readonly timestamp: string
}

export interface SplitConservationVerification {
  readonly sourceVoxelCount: number
  readonly positiveVoxelCount: number
  readonly negativeVoxelCount: number
  readonly onPlaneVoxelCount: number
  readonly intersectionVoxelCount: number
  readonly voxelSumEqualsSource: boolean
  readonly unionEqualsSource: boolean
  readonly sourceVolumeMm3: number
  readonly sourceVolumeMl: number
  readonly positiveVolumeMm3: number
  readonly positiveVolumeMl: number
  readonly negativeVolumeMm3: number
  readonly negativeVolumeMl: number
  readonly volumeSumDeltaMm3: number
  readonly volumeConserved: boolean
  readonly verificationDigest: string
  readonly algorithmId: string
  readonly algorithmVersion: string
  readonly onPlaneOwnershipRule: string
  readonly displayClipPlaneUsed: boolean
  readonly clinicalDisclaimer: string
}

export interface GeometryDistancePreviewSpec {
  readonly pointALps: Vec3
  readonly pointBLps: Vec3
  readonly labelA: string
  readonly labelB: string
  readonly distanceMm: number
  readonly isFormal: boolean
  readonly measurementRef?: ArtifactRef
  readonly isOblique3D?: boolean
}

export interface GeometryComponentPreviewSpec {
  readonly componentId: string
  readonly rank: number
  readonly voxelCount: number
  readonly volumeMl: number
  readonly centroidLPS: Vec3
  readonly bboxIjk: readonly [number, number, number, number, number, number]
  readonly isFormal: boolean
}

export interface GeometrySplitPlanePreviewSpec {
  readonly originLPS: Vec3
  readonly normalLPS: Vec3
  readonly onPlaneSide: PlaneOnPlaneSide
  readonly isFormal: boolean
}

export interface GeometryResamplePreviewSpec {
  readonly sourceDimensionsXYZ: readonly [number, number, number]
  readonly sourceSpacingMm: readonly [number, number, number]
  readonly targetDimensionsXYZ: readonly [number, number, number]
  readonly targetSpacingMm: readonly [number, number, number]
  readonly interpolation: ResampleInterpolation
}

export interface GeometryPreviewOverlaySpec {
  readonly kind: "none" | "distance" | "components" | "split-plane" | "resample"
  readonly badgeKind: GeometryResultBadgeKind
  readonly label: string
  readonly distance?: GeometryDistancePreviewSpec
  readonly component?: GeometryComponentPreviewSpec
  readonly splitPlane?: GeometrySplitPlanePreviewSpec
  readonly resample?: GeometryResamplePreviewSpec
}

export interface StudioGeometryFormalDistanceRecord {
  readonly key: string
  readonly resultKind: "formal"
  readonly measurementRef: ArtifactRef
  readonly output: SpatialDistanceOutput
}

export interface StudioGeometryFormalComponentsRecord {
  readonly key: string
  readonly resultKind: "formal"
  readonly measurementRef: ArtifactRef
  readonly output: SegmentationComponentsOutput
}

export interface StudioGeometryFormalBooleanRecord {
  readonly key: string
  readonly resultKind: "formal"
  readonly segmentationRef: ArtifactRef
  readonly output: SegmentationBooleanOutput
}

export interface StudioGeometryFormalResampleRecord {
  readonly key: string
  readonly resultKind: "formal"
  readonly artifactRef: ArtifactRef
  readonly output: SpatialResampleOutput
}

export interface StudioGeometryFormalSplitRecord {
  readonly key: string
  readonly resultKind: "formal"
  readonly segmentationRef: ArtifactRef
  readonly measurementRef: ArtifactRef
  readonly output: SpatialSplitByPlaneOutput
  readonly verification: SplitConservationVerification
}

export interface StudioGeometryJobProgress {
  readonly family: GeometryWorkbenchTab
  readonly jobId: string | null
  readonly operationId: string
  readonly status: string
  readonly percent: number | null
  readonly message: string
}

export interface StudioGeometryControllerState {
  readonly studySessionId: string
  readonly studyEpoch: number
  readonly inFlightFamilies: readonly GeometryWorkbenchTab[]
  readonly activeProgress: Readonly<
    Partial<Record<GeometryWorkbenchTab, StudioGeometryJobProgress>>
  >
  readonly previewOverlay: GeometryPreviewOverlaySpec | null
  readonly latestDistance: StudioGeometryFormalDistanceRecord | null
  readonly distanceHistory: readonly StudioGeometryFormalDistanceRecord[]
  readonly latestComponents: StudioGeometryFormalComponentsRecord | null
  readonly latestBoolean: StudioGeometryFormalBooleanRecord | null
  readonly booleanHistory: readonly StudioGeometryFormalBooleanRecord[]
  readonly latestResample: StudioGeometryFormalResampleRecord | null
  readonly resampleHistory: readonly StudioGeometryFormalResampleRecord[]
  readonly latestSplit: StudioGeometryFormalSplitRecord | null
  readonly splitHistory: readonly StudioGeometryFormalSplitRecord[]
  readonly lastError: StudioGeometryError | null
  readonly discardedLateResultCount: number
}

export interface StudioGeometryControllerOptions {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly studySessionId: string
  readonly volumeRef: ArtifactRef
  readonly grid: RegularGrid
  readonly onArtifactCreated?: (info: {
    readonly family: GeometryWorkbenchTab
    readonly artifactRef: ArtifactRef
    readonly draftId?: string | null
  }) => void
}

function generateClientKey(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `${prefix}-${rand}`
}

function refKey(ref: ArtifactRef): string {
  return `${ref.id}@${ref.revision}`
}

export function gridSpacingMmFromGrid(
  grid: RegularGrid,
): readonly [number, number, number] {
  const m = grid.voxelToWorld
  return [
    Math.hypot(m[0] ?? 1, m[4] ?? 0, m[8] ?? 0),
    Math.hypot(m[1] ?? 0, m[5] ?? 1, m[9] ?? 0),
    Math.hypot(m[2] ?? 0, m[6] ?? 0, m[10] ?? 1),
  ]
}

export function voxelCenterToLps(
  grid: RegularGrid,
  voxel: readonly [number, number, number],
): Vec3 {
  const m = grid.voxelToWorld
  const [i, j, k] = voxel
  return [
    m[0] * i + m[1] * j + m[2] * k + m[3],
    m[4] * i + m[5] * j + m[6] * k + m[7],
    m[8] * i + m[9] * j + m[10] * k + m[11],
  ]
}

export function computeEuclideanDistancePreviewMm(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

export function normalizeVector3(v: Vec3): Vec3 | null {
  if (
    !Number.isFinite(v[0]) ||
    !Number.isFinite(v[1]) ||
    !Number.isFinite(v[2])
  ) {
    return null
  }
  const norm = Math.hypot(v[0], v[1], v[2])
  if (!Number.isFinite(norm) || norm <= 1e-9) return null
  return [v[0] / norm, v[1] / norm, v[2] / norm]
}

export function parseStrictFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

export function isFiniteVec3(v: readonly number[]): v is Vec3 {
  return (
    v.length === 3 &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  )
}

export function validateResampleSpacingMm(
  spacing: readonly [number, number, number],
): string | null {
  const labels = ["X", "Y", "Z"] as const
  for (let i = 0; i < 3; i += 1) {
    const val = spacing[i]
    if (!Number.isFinite(val) || val <= 0) {
      return `重采样目标物理间距 ${labels[i]} 必须为严格大于 0 的有限数值（mm），拒绝静默修正或零/负值输入。`
    }
  }
  return null
}

export function validateSplitPlaneInputs(
  originLPS: Vec3,
  normalLPS: Vec3,
):
  | { readonly ok: true; readonly unitNormal: Vec3 }
  | { readonly ok: false; readonly message: string } {
  if (!isFiniteVec3(originLPS)) {
    return {
      ok: false,
      message: "平面原点 originLPS 必须包含 3 个有限数值（mm），拒绝静默回退。",
    }
  }
  if (!isFiniteVec3(normalLPS)) {
    return {
      ok: false,
      message: "平面法向量 normalLPS 必须包含 3 个有限数值，拒绝静默回退。",
    }
  }
  const unitNormal = normalizeVector3(normalLPS)
  if (!unitNormal) {
    return {
      ok: false,
      message:
        "平面法向量 normalLPS 不能为零向量（||n|| <= 1e-9），请输入有效非零方向向量。",
    }
  }
  return { ok: true, unitNormal }
}

export function validateDistanceOperand(
  operand: DistancePointOperand | undefined,
  roleLabel: string,
): string | null {
  if (!operand) return null
  if (operand.kind === "inline" && !isFiniteVec3(operand.pointLPS)) {
    return `${roleLabel} 的 LPS 坐标必须包含 3 个有限数值（mm），拒绝静默回退。`
  }
  return null
}

export function computeSplitPlanePreset(
  grid: RegularGrid,
  preset: "axial" | "coronal" | "sagittal",
  crosshairVoxel: readonly [number, number, number],
): { readonly originLPS: Vec3; readonly normalLPS: Vec3 } {
  const originLPS = voxelCenterToLps(grid, crosshairVoxel)
  const [sx, sy, sz] = gridSpacingMmFromGrid(grid)
  const m = grid.voxelToWorld
  if (preset === "sagittal") {
    const ux: Vec3 = [m[0] / sx, m[4] / sx, m[8] / sx]
    return { originLPS, normalLPS: normalizeVector3(ux) ?? [1, 0, 0] }
  }
  if (preset === "coronal") {
    const uy: Vec3 = [m[1] / sy, m[5] / sy, m[9] / sy]
    return { originLPS, normalLPS: normalizeVector3(uy) ?? [0, 1, 0] }
  }
  const uz: Vec3 = [m[2] / sz, m[6] / sz, m[10] / sz]
  return { originLPS, normalLPS: normalizeVector3(uz) ?? [0, 0, 1] }
}

/**
 * Constructs an explicit RegularGrid in the same LPS spatial frame with requested physical spacing (mm).
 * Preserves origin and axis direction cosines while updating spacing and integer dimensions.
 */
export function buildTargetGridForResample(
  sourceGrid: RegularGrid,
  targetSpacingMm: readonly [number, number, number],
  targetDtype?: VoxelDtype,
): RegularGrid {
  const spacingErr = validateResampleSpacingMm(targetSpacingMm)
  if (spacingErr) {
    throw new MedicalSpatialApiError({
      code: "INVALID_ARGUMENT",
      message: spacingErr,
      httpStatus: 400,
      retryable: false,
      operationId: "spatial.resample",
    })
  }
  const [nx, ny, nz] = sourceGrid.dimensionsXYZ
  const [sx, sy, sz] = gridSpacingMmFromGrid(sourceGrid)
  const [tx, ty, tz] = targetSpacingMm
  const m = sourceGrid.voxelToWorld
  const ux = [m[0] / sx, m[4] / sx, m[8] / sx]
  const uy = [m[1] / sy, m[5] / sy, m[9] / sy]
  const uz = [m[2] / sz, m[6] / sz, m[10] / sz]

  const outNx = Math.max(2, Math.round(((nx - 1) * sx) / tx) + 1)
  const outNy = Math.max(2, Math.round(((ny - 1) * sy) / ty) + 1)
  const outNz = Math.max(2, Math.round(((nz - 1) * sz) / tz) + 1)

  return {
    schemaVersion: 1,
    spatial: { ...sourceGrid.spatial },
    dimensionsXYZ: [outNx, outNy, outNz],
    voxelToWorld: [
      ux[0] * tx,
      uy[0] * ty,
      uz[0] * tz,
      m[3],
      ux[1] * tx,
      uy[1] * ty,
      uz[1] * tz,
      m[7],
      ux[2] * tx,
      uy[2] * ty,
      uz[2] * tz,
      m[11],
      0,
      0,
      0,
      1,
    ],
    storageOrder: "x-fastest",
    dtype: targetDtype ?? sourceGrid.dtype,
  }
}

export function verifySplitConservationSummary(
  output: SpatialSplitByPlaneOutput,
): SplitConservationVerification {
  const c = output.conservation
  const voxelSumMatches =
    c.positiveVoxelCount + c.negativeVoxelCount === c.sourceVoxelCount
  const volumeConserved =
    voxelSumMatches &&
    c.intersectionVoxelCount === 0 &&
    c.unionEqualsSource === true &&
    c.volumeSumDeltaMm3 <= 1e-3

  return {
    sourceVoxelCount: c.sourceVoxelCount,
    positiveVoxelCount: c.positiveVoxelCount,
    negativeVoxelCount: c.negativeVoxelCount,
    onPlaneVoxelCount: c.onPlaneVoxelCount,
    intersectionVoxelCount: c.intersectionVoxelCount,
    voxelSumEqualsSource: voxelSumMatches && c.voxelSumEqualsSource,
    unionEqualsSource: c.unionEqualsSource,
    sourceVolumeMm3: c.sourceVolumeMm3,
    sourceVolumeMl: c.sourceVolumeMl,
    positiveVolumeMm3: c.positiveVolumeMm3,
    positiveVolumeMl: c.positiveVolumeMl,
    negativeVolumeMm3: c.negativeVolumeMm3,
    negativeVolumeMl: c.negativeVolumeMl,
    volumeSumDeltaMm3: c.volumeSumDeltaMm3,
    volumeConserved,
    verificationDigest: c.unionLogicalMaskSha256,
    algorithmId: output.algorithmId,
    algorithmVersion: output.algorithmVersion,
    onPlaneOwnershipRule: output.semantics.onPlaneOwnershipRule,
    displayClipPlaneUsed: output.semantics.displayClipPlaneUsed,
    clinicalDisclaimer: c.clinicalDisclaimer,
  }
}

export function classifyGeometryError(
  err: unknown,
  family: GeometryWorkbenchTab,
): StudioGeometryError {
  const timestamp = new Date().toISOString()
  if (err instanceof MedicalSpatialApiError) {
    const baseSuggestions = (err.suggestions ?? []).map((s) =>
      sanitizePublicMessage(s, "请核对参数与权限后重试。"),
    )
    if (err.code === "SPATIAL_MISMATCH") {
      return {
        code: err.code,
        family,
        message: sanitizePublicMessage(
          err.message,
          "网格或空间参考系不一致（SPATIAL_MISMATCH），Core 已拒绝隐式计算。",
        ),
        retryable: false,
        operationId: err.operationId,
        suggestions:
          baseSuggestions.length > 0
            ? baseSuggestions
            : [
                "先执行显式重采样（spatial.resample）将两个对象对齐到同一 RegularGrid，再重新执行运算。",
                "核对 LPS 参考系（frameId）、维度与物理间距（mm）是否一致。",
              ],
        timestamp,
      }
    }
    if (err.code === "PERMISSION_DENIED" || err.httpStatus === 403) {
      return {
        code: "PERMISSION_DENIED",
        family,
        message: sanitizePublicMessage(
          err.message,
          "当前身份权限不足（403 PERMISSION_DENIED），无法执行该几何写入或派生操作。",
        ),
        retryable: false,
        operationId: err.operationId,
        suggestions:
          baseSuggestions.length > 0
            ? baseSuggestions
            : [
                "当前连接令牌可能为只读权限；请切换具备项目写入/计算权限的研究令牌后重试。",
              ],
        timestamp,
      }
    }
    if (err.code === "REVISION_CONFLICT") {
      return {
        code: err.code,
        family,
        message: sanitizePublicMessage(
          err.message,
          "草稿版本已推进（REVISION_CONFLICT），预期修订与当前草稿头不一致。",
        ),
        retryable: true,
        operationId: err.operationId,
        suggestions:
          baseSuggestions.length > 0
            ? baseSuggestions
            : ["刷新检查并同步最新草稿修订，或切换为输出独立派生分割。"],
        timestamp,
      }
    }
    return {
      code: err.code,
      family,
      message: sanitizePublicMessage(err.message, "几何计算参数无效或执行失败。"),
      retryable: err.retryable,
      operationId: err.operationId,
      suggestions:
        baseSuggestions.length > 0
          ? baseSuggestions
          : ["检查物理参数（mm / 单位法向量 / 插值策略）并重试。"],
      timestamp,
    }
  }

  return {
    code: "INTERNAL_ERROR",
    family,
    message: sanitizePublicMessage(
      err instanceof Error ? err.message : String(err),
      "几何运算请求失败。",
    ),
    retryable: true,
    suggestions: ["检查 Core 服务连接与 Python Spatial Worker 状态后重试。"],
    timestamp,
  }
}

let globalStudyEpochCounter = 0

/**
 * Per-study authoritative geometry workbench controller (MS-62 AC1 & AC2).
 * - Executes all 5 deterministic geometry families via `@medical-spatial/sdk`
 * - Enforces monotonic study/request generation guards + AbortController so late-arriving
 *   results after switching studies/projects NEVER pollute the active study state
 * - Enforces per-family double-submit lock
 */
export class StudioGeometryController {
  readonly workspaceId: string
  readonly projectId: string
  readonly studySessionId: string
  readonly studyEpoch: number
  readonly volumeRef: ArtifactRef
  readonly grid: RegularGrid

  private readonly projectClient: ProjectClient
  private readonly onArtifactCreated?: StudioGeometryControllerOptions["onArtifactCreated"]
  private readonly listeners = new Set<() => void>()
  private readonly lifecycleAbort = new AbortController()
  private disposed = false
  private cachedState: StudioGeometryControllerState | null = null

  private readonly inFlightFamilies = new Set<GeometryWorkbenchTab>()
  private readonly requestGenByFamily: Record<GeometryWorkbenchTab, number> = {
    distance: 0,
    components: 0,
    boolean: 0,
    resample: 0,
    split: 0,
  }
  private readonly activeProgress: Partial<
    Record<GeometryWorkbenchTab, StudioGeometryJobProgress>
  > = {}

  private previewOverlay: GeometryPreviewOverlaySpec | null = null
  private latestDistance: StudioGeometryFormalDistanceRecord | null = null
  private distanceHistory: StudioGeometryFormalDistanceRecord[] = []
  private latestComponents: StudioGeometryFormalComponentsRecord | null = null
  private latestBoolean: StudioGeometryFormalBooleanRecord | null = null
  private booleanHistory: StudioGeometryFormalBooleanRecord[] = []
  private latestResample: StudioGeometryFormalResampleRecord | null = null
  private resampleHistory: StudioGeometryFormalResampleRecord[] = []
  private latestSplit: StudioGeometryFormalSplitRecord | null = null
  private splitHistory: StudioGeometryFormalSplitRecord[] = []
  private lastError: StudioGeometryError | null = null
  private discardedLateResultCount = 0
  private interactiveDistanceSeq = 0

  constructor(options: StudioGeometryControllerOptions) {
    this.workspaceId = options.workspaceId
    this.projectId = options.projectId
    this.studySessionId = options.studySessionId
    this.studyEpoch = ++globalStudyEpochCounter
    this.volumeRef = { ...options.volumeRef }
    this.grid = options.grid
    this.onArtifactCreated = options.onArtifactCreated
    this.projectClient = options.client.projects.open(options.projectId, {
      workspaceId: options.workspaceId,
    })
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState(): StudioGeometryControllerState {
    if (!this.cachedState) {
      this.cachedState = {
        studySessionId: this.studySessionId,
        studyEpoch: this.studyEpoch,
        inFlightFamilies: Array.from(this.inFlightFamilies),
        activeProgress: { ...this.activeProgress },
        previewOverlay: this.previewOverlay,
        latestDistance: this.latestDistance,
        distanceHistory: [...this.distanceHistory],
        latestComponents: this.latestComponents,
        latestBoolean: this.latestBoolean,
        booleanHistory: [...this.booleanHistory],
        latestResample: this.latestResample,
        resampleHistory: [...this.resampleHistory],
        latestSplit: this.latestSplit,
        splitHistory: [...this.splitHistory],
        lastError: this.lastError,
        discardedLateResultCount: this.discardedLateResultCount,
      }
    }
    return this.cachedState
  }

  private emit(): void {
    this.cachedState = null
    for (const listener of this.listeners) {
      listener()
    }
  }

  setPreviewOverlay(spec: GeometryPreviewOverlaySpec | null): void {
    if (this.disposed) return
    this.previewOverlay = spec
    this.emit()
  }

  clearError(): void {
    if (this.disposed || !this.lastError) return
    this.lastError = null
    this.emit()
  }

  reportValidationError(
    family: GeometryWorkbenchTab,
    message: string,
    suggestions: readonly string[] = [
      "请修正无效参数（有限数值、正物理间距 mm、非零法向量）后重新提交。",
    ],
  ): void {
    if (this.disposed) return
    this.lastError = {
      code: "INVALID_ARGUMENT",
      family,
      message: sanitizePublicMessage(message, "参数无效。"),
      retryable: false,
      suggestions,
      timestamp: new Date().toISOString(),
    }
    this.emit()
  }

  private isCurrentRequest(
    family: GeometryWorkbenchTab,
    reqGen: number,
  ): boolean {
    if (this.disposed || this.lifecycleAbort.signal.aborted) {
      this.discardedLateResultCount += 1
      this.cachedState = null
      return false
    }
    if (this.requestGenByFamily[family] !== reqGen) {
      this.discardedLateResultCount += 1
      this.cachedState = null
      return false
    }
    return true
  }

  /**
   * Hydrates pre-existing persisted `spatial.distance` measurements from Core
   * (e.g. created via CLI, TS/Python SDK, Agent, or prior Studio session) so
   * they appear immediately in GeometryWorkbenchPanel and on MPR viewports.
   */
  async hydratePersistedDistances(): Promise<void> {
    if (
      this.disposed ||
      this.lifecycleAbort.signal.aborted ||
      typeof this.projectClient.artifacts?.list !== "function"
    ) {
      return
    }
    const maxPages = 10
    const hydrated: StudioGeometryFormalDistanceRecord[] = []
    const seenKeys = new Set(this.distanceHistory.map((item) => item.key))
    let cursor: string | undefined

    try {
      for (let page = 0; page < maxPages; page += 1) {
        if (this.disposed || this.lifecycleAbort.signal.aborted) break
        const listed = await this.projectClient.artifacts.list({
          kind: "measurement",
          limit: 100,
          ...(cursor ? { cursor } : {}),
          signal: this.lifecycleAbort.signal,
        })
        if (this.disposed || this.lifecycleAbort.signal.aborted) break

        for (const art of listed.items) {
          if (this.disposed || this.lifecycleAbort.signal.aborted) break
          const ref: ArtifactRef = { id: art.id, revision: art.latestRevision }
          const key = refKey(ref)
          if (seenKeys.has(key)) continue
          seenKeys.add(key)
          try {
            const rev = await this.projectClient.artifacts.getRevision(
              art.id,
              art.latestRevision,
              { signal: this.lifecycleAbort.signal },
            )
            if (this.disposed || this.lifecycleAbort.signal.aborted) break
            const parsed = DistanceMeasurementPayloadSchema.safeParse(
              rev.payload ?? rev.revision?.payload,
            )
            if (!parsed.success || parsed.data.frameId !== this.grid.spatial.frameId) {
              continue
            }
            const output: SpatialDistanceOutput =
              typeof this.projectClient.spatial?.inspectDistance === "function"
                ? await this.projectClient.spatial.inspectDistance(ref, {
                    signal: this.lifecycleAbort.signal,
                  })
                : {
                    ...parsed.data,
                    workspaceId: this.workspaceId,
                    projectId: this.projectId,
                    measurement: ref,
                    measurementAsset: {
                      assetId: `asset-${ref.id}-r${ref.revision}`,
                      sha256: parsed.data.resultDigestSha256,
                      mediaType: "application/json",
                      byteLength: 0,
                    },
                    contentSha256: parsed.data.resultDigestSha256,
                    isHistorical: parsed.data.isHistoricalAtComputation,
                    staleSources: parsed.data.staleSourcesAtComputation,
                    diagnostics: parsed.data.diagnosticsAtComputation,
                  }
            if (this.disposed || this.lifecycleAbort.signal.aborted) break
            if (output.frameId !== this.grid.spatial.frameId) continue
            hydrated.push({
              key,
              resultKind: "formal",
              measurementRef: { ...output.measurement },
              output,
            })
          } catch (itemErr) {
            if (isAbortError(itemErr) || this.disposed || this.lifecycleAbort.signal.aborted) {
              break
            }
            // Non-distance measurement artifacts (e.g. spatial.volume) are skipped cleanly
          }
        }

        if (!listed.nextCursor || this.disposed || this.lifecycleAbort.signal.aborted) {
          break
        }
        cursor = listed.nextCursor
      }

      if (this.disposed || this.lifecycleAbort.signal.aborted || hydrated.length === 0) {
        return
      }
      const existingKeys = new Set(this.distanceHistory.map((item) => item.key))
      const merged = [
        ...this.distanceHistory,
        ...hydrated.filter((item) => !existingKeys.has(item.key)),
      ]
      this.distanceHistory = merged
      if (!this.latestDistance && merged.length > 0) {
        this.latestDistance = merged[0]
      }
      this.emit()
    } catch (err) {
      if (isAbortError(err) || this.disposed || this.lifecycleAbort.signal.aborted) {
        return
      }
      this.lastError = classifyGeometryError(err, "distance")
      this.emit()
    }
  }

  /**
   * Serial interactive 2-point distance commit for Studio Canvas 2D picking:
   *   1. `annotation.createPoint` (Point A, `:pt-a`)
   *   2. `annotation.createPoint` (Point B, `:pt-b`)
   *   3. `spatial.distance` (`:dist`)
   */
  async commitInteractivePointDistance(params: {
    readonly pointALps: Vec3
    readonly pointBLps: Vec3
    readonly labelA?: string
    readonly labelB?: string
    readonly planeA?: MprPlane
    readonly sliceA?: number
    readonly planeB?: MprPlane
    readonly sliceB?: number
    readonly idempotencyKey?: string
  }): Promise<StudioGeometryFormalDistanceRecord | null> {
    const family: GeometryWorkbenchTab = "distance"
    if (this.disposed || this.inFlightFamilies.has(family)) return null
    if (!isFiniteVec3(params.pointALps) || !isFiniteVec3(params.pointBLps)) {
      this.reportValidationError(
        family,
        "交互拾取端点 A / B 的 LPS 坐标必须均为有限数值（mm）。",
      )
      return null
    }
    const reqGen = ++this.requestGenByFamily[family]
    const seq = ++this.interactiveDistanceSeq
    const baseKey =
      params.idempotencyKey ??
      createDistanceIdempotencyKey(
        this.projectId,
        this.volumeRef,
        params.pointALps,
        params.pointBLps,
        seq,
      )
    const labelA = params.labelA ?? `Dist_${seq}_A`
    const labelB = params.labelB ?? `Dist_${seq}_B`
    const isOblique3D =
      params.planeA !== undefined &&
      params.planeB !== undefined &&
      (params.planeA !== params.planeB || params.sliceA !== params.sliceB)

    this.inFlightFamilies.add(family)
    this.lastError = null
    this.activeProgress[family] = {
      family,
      jobId: null,
      operationId: "spatial.distance",
      status: "submitting",
      percent: 0,
      message: "正在串行提交 Core 标志点 A / B 与正式 3D 距离计算…",
    }
    this.emit()

    try {
      const lmA = await this.projectClient.annotations.createPoint({
        label: labelA,
        pointLPS: params.pointALps,
        frameId: this.grid.spatial.frameId,
        dicomFrameOfReferenceUID:
          this.grid.spatial.dicomFrameOfReferenceUID ?? undefined,
        referenceArtifact: this.volumeRef,
        idempotencyKey: `${baseKey}:pt-a`,
        signal: this.lifecycleAbort.signal,
      })
      if (!this.isCurrentRequest(family, reqGen)) return null

      const lmB = await this.projectClient.annotations.createPoint({
        label: labelB,
        pointLPS: params.pointBLps,
        frameId: this.grid.spatial.frameId,
        dicomFrameOfReferenceUID:
          this.grid.spatial.dicomFrameOfReferenceUID ?? undefined,
        referenceArtifact: this.volumeRef,
        idempotencyKey: `${baseKey}:pt-b`,
        signal: this.lifecycleAbort.signal,
      })
      if (!this.isCurrentRequest(family, reqGen)) return null

      const handle = await this.projectClient.spatial.distance({
        definition: "point-to-point",
        pointA: { kind: "landmark", annotation: lmA.annotation },
        pointB: { kind: "landmark", annotation: lmB.annotation },
        idempotencyKey: `${baseKey}:dist`,
        signal: this.lifecycleAbort.signal,
      })
      if (!this.isCurrentRequest(family, reqGen)) return null

      const res = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 120_000,
        signal: this.lifecycleAbort.signal,
      })
      if (!this.isCurrentRequest(family, reqGen)) return null

      const record: StudioGeometryFormalDistanceRecord = {
        key: refKey(res.output.measurement),
        resultKind: "formal",
        measurementRef: { ...res.output.measurement },
        output: res.output,
      }
      this.latestDistance = record
      this.distanceHistory = [
        record,
        ...this.distanceHistory.filter((item) => item.key !== record.key),
      ]
      this.previewOverlay = {
        kind: "distance",
        badgeKind: "formal",
        label: `Core [${refKey(res.output.measurement)}] · ${res.output.distanceMm.toFixed(2)} mm`,
        distance: {
          pointALps: res.output.pointA,
          pointBLps: res.output.pointB,
          labelA: res.output.endpointA.label,
          labelB: res.output.endpointB.label,
          distanceMm: res.output.distanceMm,
          isFormal: true,
          measurementRef: { ...res.output.measurement },
          isOblique3D,
        },
      }
      this.onArtifactCreated?.({
        family,
        artifactRef: record.measurementRef,
      })
      return record
    } catch (err) {
      if (
        !this.disposed &&
        this.previewOverlay?.kind === "distance" &&
        this.previewOverlay.badgeKind === "preview"
      ) {
        this.previewOverlay = null
      }
      if (isAbortError(err) || !this.isCurrentRequest(family, reqGen)) {
        return null
      }
      this.lastError = classifyGeometryError(err, family)
      return null
    } finally {
      if (!this.disposed && this.requestGenByFamily[family] === reqGen) {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.emit()
      } else {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.cachedState = null
      }
    }
  }

  /**
   * 1. Point-to-point & minimum surface-to-surface distance (`spatial.distance`)
   */
  async runDistance(params: {
    readonly definition: DistanceDefinition
    readonly pointA?: DistancePointOperand
    readonly pointB?: DistancePointOperand
    readonly meshA?: ArtifactRef
    readonly meshB?: ArtifactRef
    readonly approximationMode?: SurfaceDistanceApproximationMode
    readonly name?: string
    readonly idempotencyKey?: string
  }): Promise<StudioGeometryFormalDistanceRecord | null> {
    const family: GeometryWorkbenchTab = "distance"
    if (this.disposed || this.inFlightFamilies.has(family)) return null
    if (params.definition === "point-to-point") {
      const errA = validateDistanceOperand(params.pointA, "端点 A")
      const errB = validateDistanceOperand(params.pointB, "端点 B")
      const validationErr = errA ?? errB
      if (validationErr) {
        this.reportValidationError(family, validationErr)
        return null
      }
    }
    const reqGen = ++this.requestGenByFamily[family]
    this.inFlightFamilies.add(family)
    this.lastError = null
    this.activeProgress[family] = {
      family,
      jobId: null,
      operationId: "spatial.distance",
      status: "submitting",
      percent: 0,
      message: "正在提交正式空间距离计算（spatial.distance）…",
    }
    this.emit()

    try {
      const handle = await this.projectClient.spatial.distance({
        definition: params.definition,
        ...(params.pointA ? { pointA: params.pointA } : {}),
        ...(params.pointB ? { pointB: params.pointB } : {}),
        ...(params.meshA ? { meshA: params.meshA } : {}),
        ...(params.meshB ? { meshB: params.meshB } : {}),
        ...(params.approximationMode
          ? { approximationMode: params.approximationMode }
          : {}),
        ...(params.name ? { name: params.name } : {}),
        idempotencyKey:
          params.idempotencyKey ?? generateClientKey("studio-dist"),
        signal: this.lifecycleAbort.signal,
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      this.activeProgress[family] = {
        family,
        jobId: handle.jobId,
        operationId: "spatial.distance",
        status: handle.status,
        percent: 10,
        message: `任务 ${handle.jobId} 已受理，等待 Core 权威距离结果…`,
      }
      this.emit()

      const res = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 120_000,
        signal: this.lifecycleAbort.signal,
        onProgress: (job) => {
          if (this.disposed || this.requestGenByFamily[family] !== reqGen) return
          this.activeProgress[family] = {
            family,
            jobId: job.jobId,
            operationId: "spatial.distance",
            status: job.status,
            percent: job.progress?.percent ?? null,
            message: sanitizePublicMessage(
              job.progress?.message ?? "Core 正在执行权威距离计算…",
              "Core 正在执行权威距离计算…",
            ),
          }
          this.emit()
        },
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      const record: StudioGeometryFormalDistanceRecord = {
        key: refKey(res.output.measurement),
        resultKind: "formal",
        measurementRef: { ...res.output.measurement },
        output: res.output,
      }
      this.latestDistance = record
      this.distanceHistory = [
        record,
        ...this.distanceHistory.filter((item) => item.key !== record.key),
      ]
      this.previewOverlay = {
        kind: "distance",
        badgeKind: "formal",
        label: `Core [${refKey(res.output.measurement)}] · ${res.output.distanceMm.toFixed(2)} mm`,
        distance: {
          pointALps: res.output.pointA,
          pointBLps: res.output.pointB,
          labelA: res.output.endpointA.label,
          labelB: res.output.endpointB.label,
          distanceMm: res.output.distanceMm,
          isFormal: true,
          measurementRef: { ...res.output.measurement },
        },
      }
      this.onArtifactCreated?.({
        family,
        artifactRef: record.measurementRef,
      })
      return record
    } catch (err) {
      if (isAbortError(err) || !this.isCurrentRequest(family, reqGen)) {
        return null
      }
      this.lastError = classifyGeometryError(err, family)
      return null
    } finally {
      if (!this.disposed && this.requestGenByFamily[family] === reqGen) {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.emit()
      } else {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.cachedState = null
      }
    }
  }

  /**
   * 2. Connected components breakdown & optional promotion to draft/derived (`segmentation.components`)
   */
  async runComponents(params: {
    readonly segmentation: ArtifactRef
    readonly segmentId: string
    readonly connectivity: ConnectivityRule
    readonly minVoxels?: number
    readonly createDraftFromComponentRank?: number
    readonly draftId?: string
    readonly expectedHead?: ArtifactRef
    readonly componentSegmentLabel?: string
    readonly idempotencyKey?: string
  }): Promise<StudioGeometryFormalComponentsRecord | null> {
    const family: GeometryWorkbenchTab = "components"
    if (this.disposed || this.inFlightFamilies.has(family)) return null
    const reqGen = ++this.requestGenByFamily[family]
    this.inFlightFamilies.add(family)
    this.lastError = null
    this.activeProgress[family] = {
      family,
      jobId: null,
      operationId: "segmentation.components",
      status: "submitting",
      percent: 0,
      message: params.createDraftFromComponentRank
        ? `正在将第 #${params.createDraftFromComponentRank} 连通域提升为正式分割/草稿…`
        : `正在按 ${params.connectivity} 邻接规则统计连通域…`,
    }
    this.emit()

    try {
      const handle = await this.projectClient.segmentations.components({
        segmentation: params.segmentation,
        segmentId: params.segmentId,
        connectivity: params.connectivity,
        minVoxels: params.minVoxels ?? 1,
        ...(params.createDraftFromComponentRank !== undefined
          ? { createDraftFromComponentRank: params.createDraftFromComponentRank }
          : {}),
        ...(params.draftId ? { draftId: params.draftId } : {}),
        ...(params.expectedHead ? { expectedHead: params.expectedHead } : {}),
        ...(params.componentSegmentLabel
          ? { componentSegmentLabel: params.componentSegmentLabel }
          : {}),
        idempotencyKey:
          params.idempotencyKey ?? generateClientKey("studio-cc"),
        signal: this.lifecycleAbort.signal,
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      this.activeProgress[family] = {
        family,
        jobId: handle.jobId,
        operationId: "segmentation.components",
        status: handle.status,
        percent: 15,
        message: `任务 ${handle.jobId} 正在统计连通域…`,
      }
      this.emit()

      const res = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 120_000,
        signal: this.lifecycleAbort.signal,
        onProgress: (job) => {
          if (this.disposed || this.requestGenByFamily[family] !== reqGen) return
          this.activeProgress[family] = {
            family,
            jobId: job.jobId,
            operationId: "segmentation.components",
            status: job.status,
            percent: job.progress?.percent ?? null,
            message: sanitizePublicMessage(
              job.progress?.message ?? "Core 正在标记连通区域…",
              "Core 正在标记连通区域…",
            ),
          }
          this.emit()
        },
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      const record: StudioGeometryFormalComponentsRecord = {
        key: refKey(res.output.measurement),
        resultKind: "formal",
        measurementRef: { ...res.output.measurement },
        output: res.output,
      }
      this.latestComponents = record
      const firstComp: ConnectedComponentRecord | undefined =
        res.output.components[0]
      if (firstComp) {
        this.previewOverlay = {
          kind: "components",
          badgeKind: "formal",
          label: `正式结果 · 连通域 #${firstComp.rank} (${firstComp.volumeMl.toFixed(3)} mL)`,
          component: {
            componentId: firstComp.componentId,
            rank: firstComp.rank,
            voxelCount: firstComp.voxelCount,
            volumeMl: firstComp.volumeMl,
            centroidLPS: firstComp.centroidLPS,
            bboxIjk: firstComp.bboxIjk,
            isFormal: true,
          },
        }
      }
      this.onArtifactCreated?.({
        family,
        artifactRef:
          res.output.componentSegmentation ?? record.measurementRef,
        draftId: res.output.draft?.draftId ?? null,
      })
      return record
    } catch (err) {
      if (isAbortError(err) || !this.isCurrentRequest(family, reqGen)) {
        return null
      }
      this.lastError = classifyGeometryError(err, family)
      return null
    } finally {
      if (!this.disposed && this.requestGenByFamily[family] === reqGen) {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.emit()
      } else {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.cachedState = null
      }
    }
  }

  /**
   * 3. Non-destructive Boolean set operations (`segmentation.union` / `intersect` / `subtract`)
   */
  async runBooleanOp(params: {
    readonly operation: BooleanOperationKind
    readonly leftSegmentation: ArtifactRef
    readonly leftSegmentId: string
    readonly rightSegmentation: ArtifactRef
    readonly rightSegmentId: string
    readonly outputMode: BooleanOutputMode
    readonly outputSegmentLabel?: string
    readonly draftId?: string
    readonly expectedHead?: ArtifactRef
    readonly idempotencyKey?: string
  }): Promise<StudioGeometryFormalBooleanRecord | null> {
    const family: GeometryWorkbenchTab = "boolean"
    if (this.disposed || this.inFlightFamilies.has(family)) return null
    const reqGen = ++this.requestGenByFamily[family]
    this.inFlightFamilies.add(family)
    this.lastError = null
    const opId = `segmentation.${params.operation}`
    this.activeProgress[family] = {
      family,
      jobId: null,
      operationId: opId,
      status: "submitting",
      percent: 0,
      message: `正在提交布尔集合运算（${opId}）…`,
    }
    this.emit()

    try {
      const opts = {
        left: {
          segmentation: params.leftSegmentation,
          segmentId: params.leftSegmentId,
        },
        right: {
          segmentation: params.rightSegmentation,
          segmentId: params.rightSegmentId,
        },
        outputMode: params.outputMode,
        ...(params.outputSegmentLabel
          ? { outputSegmentLabel: params.outputSegmentLabel }
          : {}),
        ...(params.outputMode === "draft-segment" && params.draftId
          ? { draftId: params.draftId }
          : {}),
        ...(params.outputMode === "draft-segment" && params.expectedHead
          ? { expectedHead: params.expectedHead }
          : {}),
        idempotencyKey:
          params.idempotencyKey ??
          generateClientKey(`studio-bool-${params.operation}`),
        signal: this.lifecycleAbort.signal,
      }

      const handle =
        params.operation === "union"
          ? await this.projectClient.segmentations.union(opts)
          : params.operation === "intersect"
            ? await this.projectClient.segmentations.intersect(opts)
            : await this.projectClient.segmentations.subtract(opts)

      if (!this.isCurrentRequest(family, reqGen)) return null

      this.activeProgress[family] = {
        family,
        jobId: handle.jobId,
        operationId: opId,
        status: handle.status,
        percent: 15,
        message: `任务 ${handle.jobId} 正在执行同网格体素集合运算…`,
      }
      this.emit()

      const res = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 120_000,
        signal: this.lifecycleAbort.signal,
        onProgress: (job) => {
          if (this.disposed || this.requestGenByFamily[family] !== reqGen) return
          this.activeProgress[family] = {
            family,
            jobId: job.jobId,
            operationId: opId,
            status: job.status,
            percent: job.progress?.percent ?? null,
            message: sanitizePublicMessage(
              job.progress?.message ?? "Core 正在执行布尔集合运算…",
              "Core 正在执行布尔集合运算…",
            ),
          }
          this.emit()
        },
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      const record: StudioGeometryFormalBooleanRecord = {
        key: `${res.output.operation}:${refKey(res.output.segmentation)}:${res.output.outputSegment.segmentId}`,
        resultKind: "formal",
        segmentationRef: { ...res.output.segmentation },
        output: res.output,
      }
      this.latestBoolean = record
      this.booleanHistory = [
        record,
        ...this.booleanHistory.filter((item) => item.key !== record.key),
      ]
      this.onArtifactCreated?.({
        family,
        artifactRef: record.segmentationRef,
        draftId: res.output.draft?.draftId ?? null,
      })
      return record
    } catch (err) {
      if (isAbortError(err) || !this.isCurrentRequest(family, reqGen)) {
        return null
      }
      this.lastError = classifyGeometryError(err, family)
      return null
    } finally {
      if (!this.disposed && this.requestGenByFamily[family] === reqGen) {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.emit()
      } else {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.cachedState = null
      }
    }
  }

  /**
   * 4. Explicit physical-grid resampling (`spatial.resample`)
   */
  async runResample(params: {
    readonly source: ArtifactRef
    readonly sourceKind: "volume" | "segmentation"
    readonly targetSpacingMm: readonly [number, number, number]
    readonly interpolation: ResampleInterpolation
    readonly name?: string
    readonly idempotencyKey?: string
  }): Promise<StudioGeometryFormalResampleRecord | null> {
    const family: GeometryWorkbenchTab = "resample"
    if (this.disposed || this.inFlightFamilies.has(family)) return null
    const spacingErr = validateResampleSpacingMm(params.targetSpacingMm)
    if (spacingErr) {
      this.reportValidationError(family, spacingErr)
      return null
    }
    const reqGen = ++this.requestGenByFamily[family]
    this.inFlightFamilies.add(family)
    this.lastError = null
    const targetGrid = buildTargetGridForResample(
      this.grid,
      params.targetSpacingMm,
      params.sourceKind === "segmentation" ? "uint8" : this.grid.dtype,
    )
    this.activeProgress[family] = {
      family,
      jobId: null,
      operationId: "spatial.resample",
      status: "submitting",
      percent: 0,
      message: `正在提交显式重采样（${params.interpolation} · ${params.targetSpacingMm.map((v) => v.toFixed(2)).join("×")} mm）…`,
    }
    this.emit()

    try {
      const handle = await this.projectClient.spatial.resample({
        source: params.source,
        targetGrid,
        interpolation: params.interpolation,
        ...(params.name ? { name: params.name } : {}),
        idempotencyKey:
          params.idempotencyKey ?? generateClientKey("studio-resample"),
        signal: this.lifecycleAbort.signal,
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      this.activeProgress[family] = {
        family,
        jobId: handle.jobId,
        operationId: "spatial.resample",
        status: handle.status,
        percent: 15,
        message: `任务 ${handle.jobId} 正在由 SimpleITK 执行显式重采样…`,
      }
      this.emit()

      const res = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 180_000,
        signal: this.lifecycleAbort.signal,
        onProgress: (job) => {
          if (this.disposed || this.requestGenByFamily[family] !== reqGen) return
          this.activeProgress[family] = {
            family,
            jobId: job.jobId,
            operationId: "spatial.resample",
            status: job.status,
            percent: job.progress?.percent ?? null,
            message: sanitizePublicMessage(
              job.progress?.message ?? "Core 正在执行显式物理网格重采样…",
              "Core 正在执行显式物理网格重采样…",
            ),
          }
          this.emit()
        },
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      const record: StudioGeometryFormalResampleRecord = {
        key: refKey(res.artifact),
        resultKind: "formal",
        artifactRef: { ...res.artifact },
        output: res.output,
      }
      this.latestResample = record
      this.resampleHistory = [
        record,
        ...this.resampleHistory.filter((item) => item.key !== record.key),
      ]
      this.previewOverlay = {
        kind: "resample",
        badgeKind: "formal",
        label: `正式结果 · ${res.output.targetGrid.dimensionsXYZ.join("×")} (${params.targetSpacingMm.map((v) => v.toFixed(2)).join("×")} mm)`,
        resample: {
          sourceDimensionsXYZ: res.output.sourceGrid.dimensionsXYZ,
          sourceSpacingMm: gridSpacingMmFromGrid(res.output.sourceGrid),
          targetDimensionsXYZ: res.output.targetGrid.dimensionsXYZ,
          targetSpacingMm: gridSpacingMmFromGrid(res.output.targetGrid),
          interpolation: res.output.interpolation,
        },
      }
      this.onArtifactCreated?.({
        family,
        artifactRef: record.artifactRef,
      })
      return record
    } catch (err) {
      if (isAbortError(err) || !this.isCurrentRequest(family, reqGen)) {
        return null
      }
      this.lastError = classifyGeometryError(err, family)
      return null
    } finally {
      if (!this.disposed && this.requestGenByFamily[family] === reqGen) {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.emit()
      } else {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.cachedState = null
      }
    }
  }

  /**
   * 5. Authoritative voxel-center LPS plane split (`spatial.splitByPlane`)
   */
  async runSplitByPlane(params: {
    readonly segmentation: ArtifactRef
    readonly segmentId: string
    readonly planeOriginLPS: Vec3
    readonly planeNormalLPS: Vec3
    readonly frameId?: string
    readonly onPlaneSide: PlaneOnPlaneSide
    readonly planeToleranceMm?: number
    readonly outputMode: SplitByPlaneOutputMode
    readonly positiveSegmentLabel?: string
    readonly negativeSegmentLabel?: string
    readonly draftId?: string
    readonly expectedHead?: ArtifactRef
    readonly idempotencyKey?: string
  }): Promise<StudioGeometryFormalSplitRecord | null> {
    const family: GeometryWorkbenchTab = "split"
    if (this.disposed || this.inFlightFamilies.has(family)) return null
    const planeValidation = validateSplitPlaneInputs(
      params.planeOriginLPS,
      params.planeNormalLPS,
    )
    if (!planeValidation.ok) {
      this.reportValidationError(family, planeValidation.message)
      return null
    }
    const reqGen = ++this.requestGenByFamily[family]
    this.inFlightFamilies.add(family)
    this.lastError = null
    this.activeProgress[family] = {
      family,
      jobId: null,
      operationId: "spatial.splitByPlane",
      status: "submitting",
      percent: 0,
      message: "正在原始体素网格上执行权威 LPS 平面划分与体积守恒校验…",
    }
    this.emit()

    try {
      const handle = await this.projectClient.spatial.splitByPlane({
        segmentation: params.segmentation,
        segmentId: params.segmentId,
        planeOriginLPS: params.planeOriginLPS,
        planeNormalLPS: planeValidation.unitNormal,
        frameId: params.frameId ?? this.grid.spatial.frameId,
        onPlaneSide: params.onPlaneSide,
        ...(params.planeToleranceMm !== undefined
          ? { planeToleranceMm: params.planeToleranceMm }
          : {}),
        outputMode: params.outputMode,
        ...(params.positiveSegmentLabel
          ? { positiveSegmentLabel: params.positiveSegmentLabel }
          : {}),
        ...(params.negativeSegmentLabel
          ? { negativeSegmentLabel: params.negativeSegmentLabel }
          : {}),
        ...(params.outputMode === "draft-segment" && params.draftId
          ? { draftId: params.draftId }
          : {}),
        ...(params.outputMode === "draft-segment" && params.expectedHead
          ? { expectedHead: params.expectedHead }
          : {}),
        idempotencyKey:
          params.idempotencyKey ?? generateClientKey("studio-split"),
        signal: this.lifecycleAbort.signal,
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      this.activeProgress[family] = {
        family,
        jobId: handle.jobId,
        operationId: "spatial.splitByPlane",
        status: handle.status,
        percent: 20,
        message: `任务 ${handle.jobId} 正在核验互补分区与体积守恒…`,
      }
      this.emit()

      const res = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 120_000,
        signal: this.lifecycleAbort.signal,
        onProgress: (job) => {
          if (this.disposed || this.requestGenByFamily[family] !== reqGen) return
          this.activeProgress[family] = {
            family,
            jobId: job.jobId,
            operationId: "spatial.splitByPlane",
            status: job.status,
            percent: job.progress?.percent ?? null,
            message: sanitizePublicMessage(
              job.progress?.message ?? "Core 正在执行体素中心 LPS 平面划分…",
              "Core 正在执行体素中心 LPS 平面划分…",
            ),
          }
          this.emit()
        },
      })

      if (!this.isCurrentRequest(family, reqGen)) return null

      const verification = verifySplitConservationSummary(res.output)
      const record: StudioGeometryFormalSplitRecord = {
        key: `${refKey(res.output.segmentation)}:${refKey(res.output.measurement)}`,
        resultKind: "formal",
        segmentationRef: { ...res.output.segmentation },
        measurementRef: { ...res.output.measurement },
        output: res.output,
        verification,
      }
      this.latestSplit = record
      this.splitHistory = [
        record,
        ...this.splitHistory.filter((item) => item.key !== record.key),
      ]
      this.previewOverlay = {
        kind: "split-plane",
        badgeKind: "formal",
        label: `正式结果 · 互补分区 (${res.output.positive.volumeMl.toFixed(2)} + ${res.output.negative.volumeMl.toFixed(2)} mL)`,
        splitPlane: {
          originLPS: res.output.plane.originLPS,
          normalLPS: res.output.plane.unitNormalLPS,
          onPlaneSide: res.output.plane.onPlaneSide,
          isFormal: true,
        },
      }
      this.onArtifactCreated?.({
        family,
        artifactRef: record.segmentationRef,
        draftId: res.output.draft?.draftId ?? null,
      })
      return record
    } catch (err) {
      if (isAbortError(err) || !this.isCurrentRequest(family, reqGen)) {
        return null
      }
      this.lastError = classifyGeometryError(err, family)
      return null
    } finally {
      if (!this.disposed && this.requestGenByFamily[family] === reqGen) {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.emit()
      } else {
        this.inFlightFamilies.delete(family)
        delete this.activeProgress[family]
        this.cachedState = null
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.lifecycleAbort.abort()
    this.inFlightFamilies.clear()
    for (const key of Object.keys(this.activeProgress)) {
      delete this.activeProgress[key as GeometryWorkbenchTab]
    }
    this.cachedState = null
    this.listeners.clear()
  }
}
