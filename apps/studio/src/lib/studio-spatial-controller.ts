import {
  type ArtifactRef,
  type AssetRef,
  type HistoryDiffOutput,
  type JobRecord,
  MeasurementPayloadSchema,
  type MeshBoundsLPSTuple,
  type MeshParameters,
  type MeshRole,
  PointLandmarkAnnotationPayloadSchema,
  type RegularGrid,
  type SceneInspectOutput,
  type SceneListItem,
  type SceneSaveOutput,
  type SceneViewportState,
  type SpatialInspectMeshOutput,
  type SpatialReconstructOutput,
  type SpatialVolumeOutput,
  type Vec3,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  type ParsedMsbgSurface,
  parseMsbgBinarySurface,
} from "@medical-spatial/imaging/surface-viewport"
import {
  MedicalSpatialApiError,
  type MedicalSpatialClient,
  type ProjectClient,
} from "@medical-spatial/sdk"
import { isAbortError } from "./studio-core"
import {
  type SurfaceReconstructionCriteria,
  matchesReusableMeshRecord,
} from "./studio-surface-queue"

export interface StudioVolumeMeasurementRecord {
  readonly key: string
  readonly measurementRef: ArtifactRef
  readonly sourceSegmentation: ArtifactRef
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly voxelCount: number
  readonly voxelVolumeMm3: number
  readonly volumeMm3: number
  readonly volumeMl: number
  readonly isEmpty: boolean
  readonly sourceLogicalMaskSha256: string
  readonly algorithmId: string
  readonly algorithmVersion: string
  readonly definition: string
  readonly computedAt: string
}

export interface StudioVolumeDeltaComparison {
  readonly segmentId: string
  readonly label: string
  readonly fromRef: ArtifactRef
  readonly toRef: ArtifactRef
  readonly fromVoxelCount: number
  readonly toVoxelCount: number
  readonly addedVoxels: number
  readonly removedVoxels: number
  readonly netDeltaVoxels: number
  readonly voxelVolumeMm3: number
  readonly fromVolumeMm3: number
  readonly fromVolumeMl: number
  readonly toVolumeMm3: number
  readonly toVolumeMl: number
  readonly displayedDeltaMm3: number
  readonly displayedDeltaMl: number
  readonly expectedDeltaFromNetVoxelsMm3: number
  readonly deltaParityResidualMm3: number
  readonly deltaParityOk: boolean
  readonly diffSource: "core-history-diff" | "measurement-pair"
}

export interface StudioFormalMeshRecord {
  readonly key: string
  readonly projectId: string
  readonly meshRef: ArtifactRef
  readonly meshRole: MeshRole
  readonly sourceSegmentation: ArtifactRef
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly frameId: string
  readonly algorithmId: string
  readonly algorithmVersion: string
  readonly vtkVersion: string
  readonly parameters: MeshParameters
  readonly isEmpty: boolean
  readonly vertexCount: number
  readonly triangleCount: number
  readonly degenerateTriangleCount: number
  readonly boundsLPS: { readonly minLPS: Vec3; readonly maxLPS: Vec3 } | null
  readonly surfaceAreaMm2: number
  readonly meshEnclosedVolumeMm3: number
  readonly sourceMaskVoxelCount: number
  readonly sourceMaskVolumeMm3: number
  readonly sourceMaskVolumeMl: number
  readonly volumeMeasurementNote: string
  readonly surfaceSha256: string
  readonly vtpAssetRef: AssetRef | null
  readonly binaryGeometryAssetRef: AssetRef | null
  readonly jobId: string
  readonly computedAt: string
}

export interface StudioSpatialJobState {
  readonly jobId: string
  readonly operationId: "spatial.volume" | "spatial.reconstruct"
  readonly segmentId: string
  readonly segmentLabel: string
  readonly targetSourceRef: ArtifactRef
  readonly status: JobRecord["status"]
  readonly percent: number | null
  readonly phase: string
  readonly message: string
  readonly startedAtMs: number
  readonly elapsedMs: number
  readonly cancelRequested: boolean
}

export interface StudioPointLandmarkRecord {
  readonly key: string
  readonly landmarkRef: ArtifactRef
  readonly label: string
  readonly description: string | null
  readonly pointLPS: Vec3
  readonly frameId: string
  readonly referenceArtifact: ArtifactRef | null
  readonly segmentId: string | null
  readonly createdAt: string
}

export interface StudioSpatialNotice {
  readonly kind: "info" | "warning" | "error"
  readonly code?: string
  readonly message: string
  readonly timestamp: string
}

export interface StudioSpatialControllerState {
  readonly activeSourceRef: ArtifactRef | null
  readonly hydratedSourceKey: string | null
  readonly activeSegmentationLogicalDigestSha256: string | null
  readonly activeSegmentLogicalMaskSha256ById: Readonly<Record<string, string>>
  readonly measurements: readonly StudioVolumeMeasurementRecord[]
  readonly activeMeasurementKeyBySegment: Readonly<Record<string, string>>
  readonly inspectedMeasurementKey: string | null
  readonly deltaBySegment: Readonly<Record<string, StudioVolumeDeltaComparison>>
  readonly meshes: readonly StudioFormalMeshRecord[]
  readonly activeMeshKeyBySegment: Readonly<Record<string, string>>
  readonly inspectedMeshKey: string | null
  readonly meshGeometryByKey: Readonly<Record<string, ParsedMsbgSurface>>
  readonly activeJobs: readonly StudioSpatialJobState[]
  readonly scenes: readonly SceneListItem[]
  readonly activeSceneRef: ArtifactRef | null
  readonly activeSceneRestoredInfo: SceneInspectOutput | null
  readonly scenesLoading: boolean
  readonly sceneSaving: boolean
  readonly landmarks: readonly StudioPointLandmarkRecord[]
  readonly landmarkSaving: boolean
  readonly guardedLateCompletionCount: number
  readonly lastCancelledJobId: string | null
  readonly lastNotice: StudioSpatialNotice | null
}

export interface StudioSpatialControllerOptions {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly grid: RegularGrid
  readonly initialSourceRef: ArtifactRef | null
}

function generateId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `${prefix}-${rand}`
}

function meshKey(ref: ArtifactRef): string {
  return `${ref.id}@${ref.revision}`
}

function measurementKey(ref: ArtifactRef, segmentId: string): string {
  return `${ref.id}@${ref.revision}:${segmentId}`
}

function tupleBoundsToObject(
  tuple: MeshBoundsLPSTuple | null,
): { readonly minLPS: Vec3; readonly maxLPS: Vec3 } | null {
  if (!tuple) return null
  return {
    minLPS: [tuple[0], tuple[2], tuple[4]],
    maxLPS: [tuple[1], tuple[3], tuple[5]],
  }
}

function voxelVolumeMm3FromGrid(grid: RegularGrid): number {
  const m = grid.voxelToWorld
  const det =
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8])
  return Math.abs(det)
}

export function isArtifactRefHistorical(
  pinnedRef: ArtifactRef,
  activeSourceRef: ArtifactRef | null,
): boolean {
  if (!activeSourceRef) return false
  return (
    pinnedRef.id === activeSourceRef.id &&
    pinnedRef.revision < activeSourceRef.revision
  )
}

function buildMeshRecordFromOutput(
  out: SpatialReconstructOutput | SpatialInspectMeshOutput,
): StudioFormalMeshRecord {
  return {
    key: meshKey(out.mesh),
    projectId: out.projectId,
    meshRef: { ...out.mesh },
    meshRole: out.meshRole,
    sourceSegmentation: { ...out.sourceSegmentation },
    segmentId: out.segmentId,
    segmentNumber: out.segmentNumber,
    label: out.label,
    frameId: out.frameId,
    algorithmId: out.algorithmId,
    algorithmVersion: out.algorithmVersion,
    vtkVersion: out.vtkVersion,
    parameters: { ...out.parameters },
    isEmpty: out.isEmpty,
    vertexCount: out.vertexCount,
    triangleCount: out.triangleCount,
    degenerateTriangleCount: out.degenerateTriangleCount,
    boundsLPS: tupleBoundsToObject(out.boundsLPS),
    surfaceAreaMm2: out.surfaceAreaMm2,
    meshEnclosedVolumeMm3: out.meshEnclosedVolumeMm3,
    sourceMaskVoxelCount: out.sourceMaskVoxelCount,
    sourceMaskVolumeMm3: out.sourceMaskVolumeMm3,
    sourceMaskVolumeMl: out.sourceMaskVolumeMl,
    volumeMeasurementNote: out.volumeMeasurementNote,
    surfaceSha256: out.surfaceSha256,
    vtpAssetRef: out.vtpAssetRef ? { ...out.vtpAssetRef } : null,
    binaryGeometryAssetRef: out.binaryGeometryAssetRef
      ? { ...out.binaryGeometryAssetRef }
      : null,
    jobId: out.jobId,
    computedAt: out.computedAt,
  }
}

/**
 * Per-study controller for:
 * 1. Mask-based quantitative volume (`spatial.volume`) & before/after delta parity (`history.diff`)
 * 2. Formal 3D VTK surface reconstruction (`spatial.reconstruct` / `spatial.inspectMesh`) + MSBG binary geometry caching
 * 3. Live background job progress, mid-job cancellation (`jobs.cancel`) preserving prior results,
 *    and strict stale-completion protection so delayed older-revision completions NEVER overwrite newer revisions
 * 4. Independent saved Scenes (`scene.save`, `scene.inspect`, `scene.list`) separate from medical revisions
 */
export class StudioSpatialController {
  readonly workspaceId: string
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly grid: RegularGrid
  readonly voxelVolumeMm3: number
  private readonly projectClient: ProjectClient

  private readonly listeners = new Set<() => void>()
  private readonly lifecycleAbort = new AbortController()
  private disposed = false
  private cachedState: StudioSpatialControllerState | null = null

  private activeSourceRef: ArtifactRef | null
  private hydratedSourceKey: string | null = null
  private hydrateGeneration = 0
  private activeSegmentationLogicalDigestSha256: string | null = null
  private activeSegmentLogicalMaskSha256ById: Record<string, string> = {}
  private digestFetchGeneration = 0
  private readonly measurementsByKey = new Map<
    string,
    StudioVolumeMeasurementRecord
  >()
  private readonly activeMeasurementKeyBySegment = new Map<string, string>()
  private inspectedMeasurementKey: string | null = null
  private readonly deltaBySegment = new Map<
    string,
    StudioVolumeDeltaComparison
  >()
  private readonly diffCache = new Map<string, HistoryDiffOutput>()

  private readonly meshesByKey = new Map<string, StudioFormalMeshRecord>()
  private readonly activeMeshKeyBySegment = new Map<string, string>()
  private inspectedMeshKey: string | null = null
  private readonly meshGeometryByKey = new Map<string, ParsedMsbgSurface>()
  private readonly geometryLoadingPromises = new Map<
    string,
    Promise<ParsedMsbgSurface | null>
  >()

  private readonly jobsById = new Map<string, StudioSpatialJobState>()
  private readonly cancelHandlersByJobId = new Map<
    string,
    () => Promise<JobRecord>
  >()
  private elapsedTimer: ReturnType<typeof setInterval> | null = null

  private scenes: SceneListItem[] = []
  private activeSceneRef: ArtifactRef | null = null
  private activeSceneRestoredInfo: SceneInspectOutput | null = null
  private scenesLoading = false
  private sceneSaving = false
  private readonly landmarksByKey = new Map<string, StudioPointLandmarkRecord>()
  private landmarkSaving = false
  private guardedLateCompletionCount = 0
  private lastCancelledJobId: string | null = null
  private lastNotice: StudioSpatialNotice | null = null

  constructor(options: StudioSpatialControllerOptions) {
    this.workspaceId = options.workspaceId
    this.projectId = options.projectId
    this.volumeRef = { ...options.volumeRef }
    this.grid = options.grid
    this.voxelVolumeMm3 = voxelVolumeMm3FromGrid(options.grid)
    this.activeSourceRef = options.initialSourceRef
      ? { ...options.initialSourceRef }
      : null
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

  /**
   * Updates the active pinned segmentation revision (e.g. when user edits `@1 -> @2`).
   * Automatically marks older measurements/surfaces historical (via `isArtifactRefHistorical`)
   * and refreshes before/after voxel deltas if a baseline measurement exists!
   */
  setActiveSourceRef(nextRef: ArtifactRef | null): void {
    if (this.disposed) return
    const prev = this.activeSourceRef
    if (
      prev?.id === nextRef?.id &&
      prev?.revision === nextRef?.revision
    ) {
      return
    }
    this.activeSourceRef = nextRef ? { ...nextRef } : null
    this.hydratedSourceKey = null
    // Recompute delta cards for segments with baseline measurements if revision advanced
    if (nextRef && prev && nextRef.id === prev.id && nextRef.revision > prev.revision) {
      this.recomputeAllDeltas(nextRef)
    }
    if (nextRef) {
      void this.refreshActiveSegmentationDigests(nextRef)
    } else {
      this.activeSegmentationLogicalDigestSha256 = null
      this.activeSegmentLogicalMaskSha256ById = {}
    }
    this.emit()
  }

  /**
   * Hydrates existing persisted measurements, formal meshes, landmarks, digests, and saved scenes for this study from Core.
   */
  async hydrateFromCore(): Promise<void> {
    if (this.disposed) return
    await Promise.all([
      this.refreshScenes(),
      this.loadPersistedArtifacts(),
      this.refreshLandmarks(),
      this.activeSourceRef
        ? this.refreshActiveSegmentationDigests(this.activeSourceRef)
        : Promise.resolve(),
    ])
  }

  private async refreshActiveSegmentationDigests(ref: ArtifactRef): Promise<void> {
    if (
      this.disposed ||
      typeof this.projectClient.segmentations?.inspect !== "function"
    ) {
      return
    }
    const gen = ++this.digestFetchGeneration
    try {
      const inspected = await this.projectClient.segmentations.inspect(
        ref.id,
        ref.revision,
        { signal: this.lifecycleAbort.signal },
      )
      if (this.disposed || gen !== this.digestFetchGeneration) return
      if (
        !this.activeSourceRef ||
        this.activeSourceRef.id !== ref.id ||
        this.activeSourceRef.revision !== ref.revision
      ) {
        return
      }
      this.activeSegmentationLogicalDigestSha256 =
        inspected.segmentationLogicalDigestSha256
      const nextMap: Record<string, string> = {}
      for (const seg of inspected.segments) {
        nextMap[seg.segmentId] = seg.logicalMaskSha256
      }
      this.activeSegmentLogicalMaskSha256ById = nextMap
      this.emit()
    } catch {
      // Non-fatal digest lookup error; measurement/UI remains functional
    }
  }

  async refreshLandmarks(): Promise<void> {
    if (
      this.disposed ||
      typeof this.projectClient.artifacts?.list !== "function"
    ) {
      return
    }
    try {
      const annList = await this.projectClient.artifacts
        .list({ kind: "annotation", limit: 100, signal: this.lifecycleAbort.signal })
        .catch(() => null)
      if (!annList || this.disposed) return
      for (const art of annList.items) {
        const key = meshKey({ id: art.id, revision: art.latestRevision })
        if (this.landmarksByKey.has(key)) continue
        try {
          const rev = await this.projectClient.artifacts.getRevision(
            art.id,
            art.latestRevision,
            { signal: this.lifecycleAbort.signal },
          )
          if (this.disposed) return
          const parsed = PointLandmarkAnnotationPayloadSchema.safeParse(rev.payload)
          if (!parsed.success) continue
          const payload = parsed.data
          if (payload.frameId !== this.grid.spatial.frameId) continue
          this.landmarksByKey.set(key, {
            key,
            landmarkRef: { ...rev.artifactRef },
            label: payload.label,
            description: payload.description,
            pointLPS: [...payload.pointLPS] as Vec3,
            frameId: payload.frameId,
            referenceArtifact: payload.referenceArtifact
              ? { ...payload.referenceArtifact }
              : null,
            segmentId: payload.segmentId,
            createdAt: payload.createdAt,
          })
        } catch {
          // Skip unreadable or non-point annotations
        }
      }
      this.emit()
    } catch (err) {
      if (isAbortError(err) || this.disposed) return
    }
  }

  async savePointLandmark(params: {
    readonly label: string
    readonly pointLPS: Vec3
    readonly referenceArtifact?: ArtifactRef | null
    readonly segmentId?: string | null
    readonly description?: string
    readonly idempotencyKey?: string
  }): Promise<StudioPointLandmarkRecord | null> {
    if (
      this.disposed ||
      typeof this.projectClient.annotations?.createPoint !== "function"
    ) {
      return null
    }
    const cleanLabel = params.label.trim()
    if (!cleanLabel) return null
    this.landmarkSaving = true
    this.emit()
    try {
      const res = await this.projectClient.annotations.createPoint({
        label: cleanLabel,
        pointLPS: params.pointLPS,
        frameId: this.grid.spatial.frameId,
        dicomFrameOfReferenceUID:
          this.grid.spatial.dicomFrameOfReferenceUID ?? undefined,
        referenceArtifact: params.referenceArtifact ?? this.volumeRef,
        segmentId: params.segmentId ?? undefined,
        description: params.description,
        idempotencyKey:
          params.idempotencyKey ?? generateId("studio-landmark-pt"),
        signal: this.lifecycleAbort.signal,
      })
      if (this.disposed) return null
      const out = res.output
      const key = meshKey(out.annotation)
      const record: StudioPointLandmarkRecord = {
        key,
        landmarkRef: { ...out.annotation },
        label: out.label,
        description: out.description,
        pointLPS: [...out.pointLPS] as Vec3,
        frameId: out.frameId,
        referenceArtifact: out.referenceArtifact
          ? { ...out.referenceArtifact }
          : null,
        segmentId: out.segmentId,
        createdAt: out.createdAt,
      }
      this.landmarksByKey.set(key, record)
      this.setNotice(
        "info",
        `已保存物理标志点「${record.label}」(${record.pointLPS.map((v) => v.toFixed(2)).join(", ")} mm LPS)`,
        "LANDMARK_SAVED",
      )
      return record
    } catch (err) {
      if (this.disposed || isAbortError(err)) return null
      const msg = sanitizePublicMessage(
        err instanceof Error ? err.message : String(err),
        "保存物理标志点失败。",
      )
      this.setNotice("error", msg, err instanceof MedicalSpatialApiError ? err.code : undefined)
      return null
    } finally {
      if (!this.disposed) {
        this.landmarkSaving = false
        this.emit()
      }
    }
  }

  private async loadPersistedArtifacts(): Promise<void> {
    if (this.disposed || !this.activeSourceRef) return
    const targetRef: ArtifactRef = { ...this.activeSourceRef }
    const segId = targetRef.id
    const gen = ++this.hydrateGeneration
    try {
      const [meshList, measList] = await Promise.all([
        this.projectClient.artifacts
          .list({ kind: "mesh", limit: 100, signal: this.lifecycleAbort.signal })
          .catch(() => null),
        this.projectClient.artifacts
          .list({
            kind: "measurement",
            limit: 100,
            signal: this.lifecycleAbort.signal,
          })
          .catch(() => null),
      ])

      if (this.disposed || gen !== this.hydrateGeneration) return

      if (meshList) {
        for (const art of meshList.items) {
          const ref: ArtifactRef = { id: art.id, revision: art.latestRevision }
          const key = meshKey(ref)
          if (this.meshesByKey.has(key)) continue
          try {
            const inspected = await this.projectClient.spatial.inspectMesh(ref, {
              signal: this.lifecycleAbort.signal,
            })
            if (this.disposed || gen !== this.hydrateGeneration) return
            if (inspected.sourceSegmentation.id !== segId) continue
            const record = buildMeshRecordFromOutput(inspected)
            this.ingestMeshRecord(record, false)
            if (
              this.activeMeshKeyBySegment.get(record.segmentId) === record.key &&
              record.binaryGeometryAssetRef &&
              !record.isEmpty
            ) {
              void this.ensureMeshGeometryLoaded(record)
            }
          } catch {
            // Skip unreadable or unrelated meshes
          }
        }
      }

      if (measList) {
        for (const art of measList.items) {
          try {
            const rev = await this.projectClient.artifacts.getRevision(
              art.id,
              art.latestRevision,
              { signal: this.lifecycleAbort.signal },
            )
            if (this.disposed || gen !== this.hydrateGeneration) return
            const parsed = MeasurementPayloadSchema.safeParse(rev.payload)
            if (!parsed.success) continue
            const payload = parsed.data
            if (payload.sourceSegmentation.id !== segId) continue
            for (const seg of payload.segments) {
              const rec: StudioVolumeMeasurementRecord = {
                key: measurementKey(rev.artifactRef, seg.segmentId),
                measurementRef: { ...rev.artifactRef },
                sourceSegmentation: { ...payload.sourceSegmentation },
                segmentId: seg.segmentId,
                segmentNumber: seg.segmentNumber,
                label: seg.label,
                voxelCount: seg.voxelCount,
                voxelVolumeMm3: seg.voxelVolumeMm3,
                volumeMm3: seg.volumeMm3,
                volumeMl: seg.volumeMl,
                isEmpty: seg.isEmpty,
                sourceLogicalMaskSha256: seg.sourceLogicalMaskSha256,
                algorithmId: payload.algorithmId,
                algorithmVersion: payload.algorithmVersion,
                definition: payload.definition,
                computedAt: payload.computedAt,
              }
              this.ingestMeasurementRecord(rec, false)
            }
          } catch {
            // Skip non-volume measurements
          }
        }
      }

      if (
        !this.disposed &&
        gen === this.hydrateGeneration &&
        this.activeSourceRef?.id === targetRef.id &&
        this.activeSourceRef?.revision === targetRef.revision
      ) {
        this.hydratedSourceKey = `${targetRef.id}@${targetRef.revision}`
        this.recomputeAllDeltas(this.activeSourceRef)
        this.emit()
      }
    } catch (err) {
      if (isAbortError(err) || this.disposed) return
    }
  }

  /**
   * Strict mesh reuse lookup across all loaded meshes in this project.
   * Returns a mesh record ONLY when project, sourceSegmentation id/revision,
   * segmentId, algorithm, smoothingIterations, smoothingPassBand, and decimationTargetRatio all match.
   */
  findReusableMesh(
    criteria: SurfaceReconstructionCriteria,
  ): StudioFormalMeshRecord | null {
    let best: StudioFormalMeshRecord | null = null
    for (const rec of this.meshesByKey.values()) {
      if (!matchesReusableMeshRecord(rec, criteria)) continue
      if (!best || rec.computedAt > best.computedAt) {
        best = rec
      }
    }
    return best
  }

  /**
   * Ensures a reused matching mesh is active for its segment and has its MSBG geometry cached.
   */
  async prepareReusedMeshForDisplay(
    record: StudioFormalMeshRecord,
    externalSignal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || externalSignal?.aborted) return
    if (
      this.activeSourceRef &&
      record.sourceSegmentation.id === this.activeSourceRef.id &&
      record.sourceSegmentation.revision === this.activeSourceRef.revision &&
      this.activeMeshKeyBySegment.get(record.segmentId) !== record.key
    ) {
      this.activeMeshKeyBySegment.set(record.segmentId, record.key)
      this.emit()
    }
    if (record.binaryGeometryAssetRef && !record.isEmpty) {
      await this.ensureMeshGeometryLoaded(record)
    }
  }

  /**
   * Executes a single formal 3D surface reconstruction on behalf of the background ordered queue.
   * Respects both controller lifecycle and per-batch AbortSignals, and throws sanitized errors
   * without clobbering the global manual spatial notice banner.
   */
  async reconstructSurfaceForQueue(params: {
    readonly segmentationRef: ArtifactRef
    readonly segmentId: string
    readonly segmentLabel: string
    readonly smoothingIterations: number
    readonly smoothingPassBand: number
    readonly decimationTargetReduction: number
    readonly attempt: number
    readonly signal: AbortSignal
  }): Promise<StudioFormalMeshRecord> {
    if (this.disposed || params.signal.aborted) {
      throw new DOMException("Aborted", "AbortError")
    }
    const targetRef: ArtifactRef = { ...params.segmentationRef }
    const combined = new AbortController()
    const onAbort = () => combined.abort()
    if (this.lifecycleAbort.signal.aborted || params.signal.aborted) {
      combined.abort()
    } else {
      this.lifecycleAbort.signal.addEventListener("abort", onAbort, { once: true })
      params.signal.addEventListener("abort", onAbort, { once: true })
    }

    const cleanPart = (raw: string, maxLen: number) =>
      raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, maxLen)
    const idempotencyKey = [
      "b4q",
      cleanPart(this.projectId, 20),
      cleanPart(targetRef.id, 20),
      `r${targetRef.revision}`,
      cleanPart(params.segmentId, 24),
      `s${params.smoothingIterations}`,
      `d${Math.round(params.decimationTargetReduction * 100)}`,
      `a${params.attempt}`,
    ].join("-")

    let submittedJobId: string | null = null
    try {
      const handle = await this.projectClient.spatial.reconstruct({
        segmentation: targetRef,
        segmentId: params.segmentId,
        meshRole: "formal",
        smoothingIterations: params.smoothingIterations,
        smoothingPassBand: params.smoothingPassBand,
        decimationTargetReduction: params.decimationTargetReduction,
        includeVtp: true,
        includeBrowserBinary: true,
        idempotencyKey,
        signal: combined.signal,
      })
      submittedJobId = handle.jobId

      const startedAtMs = Date.now()
      this.registerActiveJob(
        {
          jobId: handle.jobId,
          operationId: "spatial.reconstruct",
          segmentId: params.segmentId,
          segmentLabel: params.segmentLabel,
          targetSourceRef: targetRef,
          status: "queued",
          percent: 0,
          phase: "queued",
          message: `正在后台顺序重建 ${params.segmentLabel} (${targetRef.id}@${targetRef.revision}) 3D 表面…`,
          startedAtMs,
          elapsedMs: 0,
          cancelRequested: false,
        },
        () => handle.cancel({ signal: this.lifecycleAbort.signal }),
      )

      const result = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 180_000,
        signal: combined.signal,
        onProgress: (job) => {
          this.updateJobFromRecord(handle.jobId, job)
        },
      })

      this.finishActiveJob(handle.jobId)
      if (this.disposed || combined.signal.aborted) {
        throw new DOMException("Aborted", "AbortError")
      }

      const record = buildMeshRecordFromOutput(result.output)
      this.ingestMeshRecord(record, true)
      if (record.binaryGeometryAssetRef && !record.isEmpty) {
        await this.ensureMeshGeometryLoaded(record)
      }
      if (this.disposed || combined.signal.aborted) {
        throw new DOMException("Aborted", "AbortError")
      }
      this.emit()
      return record
    } catch (err) {
      if (submittedJobId) {
        this.finishActiveJob(submittedJobId)
        this.emit()
      }
      throw err
    } finally {
      this.lifecycleAbort.signal.removeEventListener("abort", onAbort)
      params.signal.removeEventListener("abort", onAbort)
    }
  }

  /**
   * Computes authoritative mask-based physical volume (`spatial.volume`) for a pinned revision & segment.
   * Respects stale-completion guard: if a newer revision becomes active while this job is running,
   * the delayed completion is archived as historical and NEVER overwrites the newer active display!
   */
  async computeSegmentVolume(params: {
    readonly segmentationRef: ArtifactRef
    readonly segmentId: string
    readonly segmentLabel: string
    readonly idempotencyKey?: string
  }): Promise<StudioVolumeMeasurementRecord | null> {
    if (this.disposed) return null
    const targetRef: ArtifactRef = { ...params.segmentationRef }
    const idempotencyKey =
      params.idempotencyKey ??
      generateId(`studio-vol-${params.segmentId}-r${targetRef.revision}`)

    try {
      const handle = await this.projectClient.spatial.volume({
        segmentation: targetRef,
        segmentId: params.segmentId,
        idempotencyKey,
        signal: this.lifecycleAbort.signal,
      })

      const startedAtMs = Date.now()
      this.registerActiveJob(
        {
          jobId: handle.jobId,
          operationId: "spatial.volume",
          segmentId: params.segmentId,
          segmentLabel: params.segmentLabel,
          targetSourceRef: targetRef,
          status: "queued",
          percent: 0,
          phase: "queued",
          message: `正在排队计算 ${params.segmentLabel} (${targetRef.id}@${targetRef.revision}) 掩膜体积…`,
          startedAtMs,
          elapsedMs: 0,
          cancelRequested: false,
        },
        () => handle.cancel({ signal: this.lifecycleAbort.signal }),
      )

      const result = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 120_000,
        signal: this.lifecycleAbort.signal,
        onProgress: (job) => {
          this.updateJobFromRecord(handle.jobId, job)
        },
      })

      this.finishActiveJob(handle.jobId)
      if (this.disposed) return null

      const out: SpatialVolumeOutput = result.output
      const segResult =
        out.segments.find((s) => s.segmentId === params.segmentId) ??
        out.segments[0]
      if (!segResult) return null

      const record: StudioVolumeMeasurementRecord = {
        key: measurementKey(out.measurement, segResult.segmentId),
        measurementRef: { ...out.measurement },
        sourceSegmentation: { ...out.sourceSegmentation },
        segmentId: segResult.segmentId,
        segmentNumber: segResult.segmentNumber,
        label: segResult.label,
        voxelCount: segResult.voxelCount,
        voxelVolumeMm3: segResult.voxelVolumeMm3,
        volumeMm3: segResult.volumeMm3,
        volumeMl: segResult.volumeMl,
        isEmpty: segResult.isEmpty,
        sourceLogicalMaskSha256: segResult.sourceLogicalMaskSha256,
        algorithmId: out.algorithmId,
        algorithmVersion: out.algorithmVersion,
        definition: out.definition,
        computedAt: out.computedAt,
      }

      const appliedAsActive = this.ingestMeasurementRecord(record, true)
      if (appliedAsActive) {
        this.inspectedMeasurementKey = null
        this.setNotice(
          "info",
          `已由 Core 完成 ${record.label} (${record.sourceSegmentation.id}@${record.sourceSegmentation.revision}) 掩膜体积计算：${record.volumeMl.toFixed(3)} mL（${record.voxelCount.toLocaleString()} 体素）。`,
        )
      }

      await this.refreshDeltaForSegment(record.segmentId, record.sourceSegmentation)
      this.emit()
      return record
    } catch (err) {
      if (isAbortError(err) || this.disposed) return null
      if (err instanceof MedicalSpatialApiError && err.code === "CANCELLED") {
        this.setNotice(
          "warning",
          `已取消 ${params.segmentLabel} (${targetRef.id}@${targetRef.revision}) 的体积计算任务，原有测量结果已保留。`,
          "CANCELLED",
        )
        this.emit()
        return null
      }
      const msg = sanitizePublicMessage(
        err instanceof Error ? err.message : String(err),
        "体积计算失败。",
      )
      this.setNotice(
        "error",
        msg,
        err instanceof MedicalSpatialApiError ? err.code : undefined,
      )
      this.emit()
      return null
    } finally {
      this.cleanupFinishedJobsIfAny(params.segmentId, "spatial.volume", targetRef)
    }
  }

  /**
   * Triggers real Core formal 3D VTK surface reconstruction (`spatial.reconstruct`, `meshRole: "formal"`).
   * - Supports live progress and mid-job cancellation (`jobs.cancel`) preserving previous formal 3D surface.
   * - Enforces strict stale-completion guard: delayed `@1` reconstruction NEVER overwrites `@2` active surface!
   */
  async reconstructFormalSurface(params: {
    readonly segmentationRef: ArtifactRef
    readonly segmentId: string
    readonly segmentLabel: string
    readonly smoothingIterations?: number
    readonly smoothingPassBand?: number
    readonly decimationTargetReduction?: number
    readonly idempotencyKey?: string
  }): Promise<StudioFormalMeshRecord | null> {
    if (this.disposed) return null
    const targetRef: ArtifactRef = { ...params.segmentationRef }
    const smoothingIterations = params.smoothingIterations ?? 0
    const smoothingPassBand = params.smoothingPassBand ?? 0.1
    const decimationTargetReduction = params.decimationTargetReduction ?? 0
    const idempotencyKey =
      params.idempotencyKey ??
      generateId(
        `studio-mesh-${params.segmentId}-r${targetRef.revision}-s${smoothingIterations}`,
      )

    let submittedJobId: string | null = null
    try {
      const handle = await this.projectClient.spatial.reconstruct({
        segmentation: targetRef,
        segmentId: params.segmentId,
        meshRole: "formal",
        smoothingIterations,
        smoothingPassBand,
        decimationTargetReduction,
        includeVtp: true,
        includeBrowserBinary: true,
        idempotencyKey,
        signal: this.lifecycleAbort.signal,
      })
      submittedJobId = handle.jobId

      const startedAtMs = Date.now()
      this.registerActiveJob(
        {
          jobId: handle.jobId,
          operationId: "spatial.reconstruct",
          segmentId: params.segmentId,
          segmentLabel: params.segmentLabel,
          targetSourceRef: targetRef,
          status: "queued",
          percent: 0,
          phase: "queued",
          message: `正在排队重建 ${params.segmentLabel} (${targetRef.id}@${targetRef.revision}) 正式 3D 表面…`,
          startedAtMs,
          elapsedMs: 0,
          cancelRequested: false,
        },
        () => handle.cancel({ signal: this.lifecycleAbort.signal }),
      )

      const result = await handle.waitForResult({
        pollIntervalMs: 60,
        timeoutMs: 180_000,
        signal: this.lifecycleAbort.signal,
        onProgress: (job) => {
          this.updateJobFromRecord(handle.jobId, job)
        },
      })

      this.finishActiveJob(handle.jobId)
      if (this.disposed) return null

      const record = buildMeshRecordFromOutput(result.output)
      const appliedAsActive = this.ingestMeshRecord(record, true)

      if (record.binaryGeometryAssetRef && !record.isEmpty) {
        await this.ensureMeshGeometryLoaded(record)
      }

      if (appliedAsActive) {
        this.inspectedMeshKey = null
        this.setNotice(
          "info",
          `已重建正式 3D 表面 ${record.meshRef.id}@${record.meshRef.revision}（${record.triangleCount.toLocaleString()} 三角面，源 ${record.sourceSegmentation.id}@${record.sourceSegmentation.revision}）。`,
        )
      }

      this.emit()
      return record
    } catch (err) {
      if (submittedJobId) {
        this.finishActiveJob(submittedJobId)
      }
      if (isAbortError(err) || this.disposed) return null
      if (err instanceof MedicalSpatialApiError && err.code === "CANCELLED") {
        if (submittedJobId) {
          this.lastCancelledJobId = submittedJobId
        }
        this.setNotice(
          "warning",
          `已取消 ${params.segmentLabel} (${targetRef.id}@${targetRef.revision}) 的表面重建，原有正式 3D 表面与测量结果保持不变。`,
          "CANCELLED",
        )
        this.emit()
        return null
      }
      const msg = sanitizePublicMessage(
        err instanceof Error ? err.message : String(err),
        "正式 3D 表面重建失败。",
      )
      this.setNotice(
        "error",
        msg,
        err instanceof MedicalSpatialApiError ? err.code : undefined,
      )
      this.emit()
      return null
    }
  }

  /**
   * Cancels an in-flight Core background job via real `POST /v1/jobs/:id/cancel`.
   * Preserves all previously committed formal 3D surfaces and measurements intact!
   */
  async cancelJob(jobId: string): Promise<boolean> {
    if (this.disposed) return false
    const existing = this.jobsById.get(jobId)
    const cancelFn = this.cancelHandlersByJobId.get(jobId)
    if (!existing || !cancelFn) return false

    this.jobsById.set(jobId, {
      ...existing,
      status: "cancelling",
      cancelRequested: true,
      message: `正在取消任务 ${jobId}…`,
    })
    this.emit()

    try {
      const updated = await cancelFn()
      if (this.disposed) return false
      this.lastCancelledJobId = jobId
      if (updated.status === "cancelled") {
        this.finishActiveJob(jobId)
        this.setNotice(
          "warning",
          `任务 ${jobId} 已取消，原有正式 3D 表面与体积测量已保留。`,
          "CANCELLED",
        )
      } else {
        this.updateJobFromRecord(jobId, updated)
      }
      this.emit()
      return true
    } catch (err) {
      if (isAbortError(err) || this.disposed) return false
      this.setNotice(
        "warning",
        sanitizePublicMessage(
          err instanceof Error ? err.message : String(err),
          "取消请求返回异常状态，请查看最新任务结果。",
        ),
        err instanceof MedicalSpatialApiError ? err.code : undefined,
      )
      this.emit()
      return false
    }
  }

  /**
   * Fetches and parses the real MSBG v1 binary geometry asset for a formal mesh from Core.
   */
  async ensureMeshGeometryLoaded(
    record: StudioFormalMeshRecord,
  ): Promise<ParsedMsbgSurface | null> {
    if (this.disposed || record.isEmpty || !record.binaryGeometryAssetRef) {
      return null
    }
    const existing = this.meshGeometryByKey.get(record.key)
    if (existing) return existing
    const inFlight = this.geometryLoadingPromises.get(record.key)
    if (inFlight) return inFlight

    const loadPromise = (async (): Promise<ParsedMsbgSurface | null> => {
      try {
        const assetRes = await this.projectClient.assets.read(
          record.binaryGeometryAssetRef!.assetId,
          { signal: this.lifecycleAbort.signal },
        )
        if (this.disposed) return null
        const parsed = parseMsbgBinarySurface(assetRes.bytes)
        this.meshGeometryByKey.set(record.key, parsed)
        this.emit()
        return parsed
      } catch (err) {
        if (!isAbortError(err) && !this.disposed) {
          this.setNotice(
            "error",
            sanitizePublicMessage(
              err instanceof Error ? err.message : String(err),
              "读取正式网格二进制资产失败。",
            ),
          )
          this.emit()
        }
        return null
      } finally {
        this.geometryLoadingPromises.delete(record.key)
      }
    })()

    this.geometryLoadingPromises.set(record.key, loadPromise)
    return loadPromise
  }

  /**
   * Selects a historical or specific mesh record for inspection in the 3D panel.
   * Pass `null` to return to the current active revision's mesh.
   */
  async inspectMeshRecord(key: string | null): Promise<void> {
    if (this.disposed) return
    if (key === null) {
      this.inspectedMeshKey = null
      this.emit()
      return
    }
    const record = this.meshesByKey.get(key)
    if (!record) return
    this.inspectedMeshKey = key
    this.emit()
    if (!this.meshGeometryByKey.has(key) && record.binaryGeometryAssetRef && !record.isEmpty) {
      await this.ensureMeshGeometryLoaded(record)
    }
  }

  /**
   * Selects a historical or specific volume measurement record for inspection.
   * Pass `null` to return to the current active revision's measurement.
   */
  inspectMeasurementRecord(key: string | null): void {
    if (this.disposed) return
    this.inspectedMeasurementKey = key
    this.emit()
  }

  /**
   * Lists saved scenes for this study's volume from Core (`scene.list`).
   */
  async refreshScenes(): Promise<void> {
    if (this.disposed) return
    this.scenesLoading = true
    this.emit()
    try {
      const listed = await this.projectClient.scenes.list({
        volumeId: this.volumeRef.id,
        limit: 50,
        signal: this.lifecycleAbort.signal,
      })
      if (this.disposed) return
      this.scenes = [...listed.items]
    } catch (err) {
      if (!isAbortError(err) && !this.disposed) {
        this.setNotice(
          "error",
          sanitizePublicMessage(
            err instanceof Error ? err.message : String(err),
            "读取已保存场景列表失败。",
          ),
        )
      }
    } finally {
      if (!this.disposed) {
        this.scenesLoading = false
        this.emit()
      }
    }
  }

  /**
   * Saves a presentation Scene via Core `scene.save` strictly separate from medical revisions.
   * NEVER increments segmentation or volume revision numbers!
   */
  async saveScene(params: {
    readonly name: string
    readonly description?: string | null
    readonly segmentationRef: ArtifactRef | null
    readonly meshRefs: readonly ArtifactRef[]
    readonly measurementRefs: readonly ArtifactRef[]
    readonly draftId: string | null
    readonly viewport: SceneViewportState
    readonly idempotencyKey?: string
  }): Promise<SceneSaveOutput | null> {
    if (this.disposed) return null
    const trimmedName = params.name.trim()
    if (!trimmedName) {
      this.setNotice("warning", "请先输入场景名称再保存。")
      this.emit()
      return null
    }
    this.sceneSaving = true
    this.emit()
    try {
      const saved = await this.projectClient.scenes.save({
        name: trimmedName,
        description: params.description ?? null,
        volumeRef: this.volumeRef,
        segmentationRef: params.segmentationRef,
        meshRefs: params.meshRefs,
        measurementRefs: params.measurementRefs,
        draftId: params.draftId,
        viewport: params.viewport,
        idempotencyKey:
          params.idempotencyKey ?? generateId(`studio-scene-${this.projectId}`),
        signal: this.lifecycleAbort.signal,
      })
      if (this.disposed) return null
      this.activeSceneRef = { ...saved.scene }
      this.setNotice(
        "info",
        `已独立保存场景「${saved.name}」(${saved.scene.id}@${saved.scene.revision})，原始影像与分割修订摘要未变更。`,
      )
      await this.refreshScenes()
      return saved
    } catch (err) {
      if (!isAbortError(err) && !this.disposed) {
        this.setNotice(
          "error",
          sanitizePublicMessage(
            err instanceof Error ? err.message : String(err),
            "保存场景失败。",
          ),
          err instanceof MedicalSpatialApiError ? err.code : undefined,
        )
      }
      return null
    } finally {
      if (!this.disposed) {
        this.sceneSaving = false
        this.emit()
      }
    }
  }

  /**
   * Inspects & loads a saved Scene via Core `scene.inspect` so StudyWorkspaceView can
   * deterministically restore its layout, 3D orbit camera, W/L, visibility, and pinned revisions.
   */
  async reopenScene(sceneRef: ArtifactRef): Promise<SceneInspectOutput | null> {
    if (this.disposed) return null
    try {
      const inspected = await this.projectClient.scenes.inspect(sceneRef, {
        signal: this.lifecycleAbort.signal,
      })
      if (this.disposed) return null

      // Ensure pinned formal meshes referenced by this scene are loaded & selectable
      let firstMeshKey: string | null = null
      for (const mRef of inspected.meshRefs) {
        const k = meshKey(mRef)
        let record = this.meshesByKey.get(k)
        if (!record) {
          try {
            const meshOut = await this.projectClient.spatial.inspectMesh(mRef, {
              signal: this.lifecycleAbort.signal,
            })
            if (this.disposed) return null
            record = buildMeshRecordFromOutput(meshOut)
            this.meshesByKey.set(record.key, record)
          } catch {
            // Best-effort mesh load
          }
        }
        if (record) {
          if (!firstMeshKey) firstMeshKey = record.key
          if (record.binaryGeometryAssetRef && !record.isEmpty) {
            await this.ensureMeshGeometryLoaded(record)
          }
        }
      }

      this.activeSceneRef = { ...inspected.scene }
      this.activeSceneRestoredInfo = inspected
      const firstMeshRec = firstMeshKey ? this.meshesByKey.get(firstMeshKey) : null
      const isFirstMeshHistorical = firstMeshRec
        ? isArtifactRefHistorical(firstMeshRec.sourceSegmentation, this.activeSourceRef)
        : false
      this.inspectedMeshKey = isFirstMeshHistorical ? firstMeshKey : null
      this.setNotice(
        "info",
        `已重开场景「${inspected.name}」(${inspected.scene.id}@${inspected.scene.revision})，医学摘要核验：${inspected.medicalDigestUnchanged ? "一致 ✓" : "异常"}。`,
      )
      this.emit()
      return inspected
    } catch (err) {
      if (!isAbortError(err) && !this.disposed) {
        this.setNotice(
          "error",
          sanitizePublicMessage(
            err instanceof Error ? err.message : String(err),
            "重开场景失败。",
          ),
          err instanceof MedicalSpatialApiError ? err.code : undefined,
        )
        this.emit()
      }
      return null
    }
  }

  /**
   * Computes/refreshes before-after voxel & mask-volume delta comparison for a segment
   * using real Core `history.diff` whenever multiple revisions exist.
   */
  async refreshDeltaForSegment(
    segmentId: string,
    latestRef: ArtifactRef,
  ): Promise<StudioVolumeDeltaComparison | null> {
    if (this.disposed) return null
    const segMeasurements = Array.from(this.measurementsByKey.values())
      .filter(
        (m) =>
          m.segmentId === segmentId &&
          m.sourceSegmentation.id === latestRef.id,
      )
      .sort(
        (a, b) => a.sourceSegmentation.revision - b.sourceSegmentation.revision,
      )

    if (segMeasurements.length === 0) return null

    const baseline = segMeasurements[0]
    const current = segMeasurements[segMeasurements.length - 1]
    const fromRev = baseline.sourceSegmentation.revision
    const toRev = Math.max(current.sourceSegmentation.revision, latestRef.revision)

    if (toRev <= fromRev) {
      return null
    }

    const diffKey = `${latestRef.id}:${fromRev}->${toRev}`
    let diffOut = this.diffCache.get(diffKey)
    if (!diffOut) {
      try {
        diffOut = await this.projectClient.history.diff({
          from: { id: latestRef.id, revision: fromRev },
          to: { id: latestRef.id, revision: toRev },
          signal: this.lifecycleAbort.signal,
        })
        if (this.disposed) return null
        this.diffCache.set(diffKey, diffOut)
      } catch {
        // Fallback to measurement pair if diff unavailable
      }
    }

    const diffSeg = diffOut?.segments.find((s) => s.segmentId === segmentId)
    const voxelVolMm3 = current.voxelVolumeMm3 || this.voxelVolumeMm3

    if (diffSeg) {
      const fromVoxels = diffSeg.voxelCountBefore
      const toVoxels = diffSeg.voxelCountAfter
      const addedVoxels = diffSeg.addedVoxels
      const removedVoxels = diffSeg.removedVoxels
      const netDeltaVoxels = diffSeg.netDeltaVoxels
      const fromVolMm3 = diffSeg.volumeBeforeMm3
      const toVolMm3 = diffSeg.volumeAfterMm3
      const displayedDeltaMm3 = diffSeg.volumeDeltaMm3
      const expectedDeltaMm3 = netDeltaVoxels * voxelVolMm3
      const residual = Math.abs(displayedDeltaMm3 - expectedDeltaMm3)

      const comparison: StudioVolumeDeltaComparison = {
        segmentId,
        label: current.label,
        fromRef: { id: latestRef.id, revision: fromRev },
        toRef: { id: latestRef.id, revision: toRev },
        fromVoxelCount: fromVoxels,
        toVoxelCount: toVoxels,
        addedVoxels,
        removedVoxels,
        netDeltaVoxels,
        voxelVolumeMm3: voxelVolMm3,
        fromVolumeMm3: fromVolMm3,
        fromVolumeMl: fromVolMm3 / 1000,
        toVolumeMm3: toVolMm3,
        toVolumeMl: toVolMm3 / 1000,
        displayedDeltaMm3,
        displayedDeltaMl: displayedDeltaMm3 / 1000,
        expectedDeltaFromNetVoxelsMm3: expectedDeltaMm3,
        deltaParityResidualMm3: residual,
        deltaParityOk: residual <= 1e-4,
        diffSource: "core-history-diff",
      }
      this.deltaBySegment.set(segmentId, comparison)
      this.emit()
      return comparison
    }

    if (current.sourceSegmentation.revision > baseline.sourceSegmentation.revision) {
      const netDeltaVoxels = current.voxelCount - baseline.voxelCount
      const displayedDeltaMm3 = current.volumeMm3 - baseline.volumeMm3
      const expectedDeltaMm3 = netDeltaVoxels * voxelVolMm3
      const residual = Math.abs(displayedDeltaMm3 - expectedDeltaMm3)
      const comparison: StudioVolumeDeltaComparison = {
        segmentId,
        label: current.label,
        fromRef: baseline.sourceSegmentation,
        toRef: current.sourceSegmentation,
        fromVoxelCount: baseline.voxelCount,
        toVoxelCount: current.voxelCount,
        addedVoxels: Math.max(0, netDeltaVoxels),
        removedVoxels: Math.max(0, -netDeltaVoxels),
        netDeltaVoxels,
        voxelVolumeMm3: voxelVolMm3,
        fromVolumeMm3: baseline.volumeMm3,
        fromVolumeMl: baseline.volumeMl,
        toVolumeMm3: current.volumeMm3,
        toVolumeMl: current.volumeMl,
        displayedDeltaMm3,
        displayedDeltaMl: displayedDeltaMm3 / 1000,
        expectedDeltaFromNetVoxelsMm3: expectedDeltaMm3,
        deltaParityResidualMm3: residual,
        deltaParityOk: residual <= 1e-4,
        diffSource: "measurement-pair",
      }
      this.deltaBySegment.set(segmentId, comparison)
      this.emit()
      return comparison
    }

    return null
  }

  getState(): StudioSpatialControllerState {
    if (this.cachedState) return this.cachedState

    const measurements = Array.from(this.measurementsByKey.values()).sort(
      (a, b) =>
        b.sourceSegmentation.revision - a.sourceSegmentation.revision ||
        b.computedAt.localeCompare(a.computedAt),
    )

    const meshes = Array.from(this.meshesByKey.values()).sort(
      (a, b) =>
        b.sourceSegmentation.revision - a.sourceSegmentation.revision ||
        b.computedAt.localeCompare(a.computedAt),
    )

    const activeMeasurementKeyBySegment: Record<string, string> = {}
    for (const [segId, key] of this.activeMeasurementKeyBySegment.entries()) {
      activeMeasurementKeyBySegment[segId] = key
    }

    const activeMeshKeyBySegment: Record<string, string> = {}
    for (const [segId, key] of this.activeMeshKeyBySegment.entries()) {
      activeMeshKeyBySegment[segId] = key
    }

    const deltaBySegment: Record<string, StudioVolumeDeltaComparison> = {}
    for (const [segId, delta] of this.deltaBySegment.entries()) {
      deltaBySegment[segId] = delta
    }

    const meshGeometryByKey: Record<string, ParsedMsbgSurface> = {}
    for (const [key, geom] of this.meshGeometryByKey.entries()) {
      meshGeometryByKey[key] = geom
    }

    const landmarks = Array.from(this.landmarksByKey.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    )

    this.cachedState = {
      activeSourceRef: this.activeSourceRef ? { ...this.activeSourceRef } : null,
      hydratedSourceKey: this.hydratedSourceKey,
      activeSegmentationLogicalDigestSha256:
        this.activeSegmentationLogicalDigestSha256,
      activeSegmentLogicalMaskSha256ById: {
        ...this.activeSegmentLogicalMaskSha256ById,
      },
      measurements,
      activeMeasurementKeyBySegment,
      inspectedMeasurementKey: this.inspectedMeasurementKey,
      deltaBySegment,
      meshes,
      activeMeshKeyBySegment,
      inspectedMeshKey: this.inspectedMeshKey,
      meshGeometryByKey,
      activeJobs: Array.from(this.jobsById.values()),
      scenes: this.scenes,
      activeSceneRef: this.activeSceneRef ? { ...this.activeSceneRef } : null,
      activeSceneRestoredInfo: this.activeSceneRestoredInfo,
      scenesLoading: this.scenesLoading,
      sceneSaving: this.sceneSaving,
      landmarks,
      landmarkSaving: this.landmarkSaving,
      guardedLateCompletionCount: this.guardedLateCompletionCount,
      lastCancelledJobId: this.lastCancelledJobId,
      lastNotice: this.lastNotice,
    }
    return this.cachedState
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycleAbort.abort()
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer)
      this.elapsedTimer = null
    }
    this.jobsById.clear()
    this.cancelHandlersByJobId.clear()
    this.listeners.clear()
  }

  /**
   * Core stale-completion guard for measurements:
   * Returns `true` if `record` became the active displayed measurement;
   * returns `false` if archived as historical because a newer revision is active/displayed.
   */
  private ingestMeasurementRecord(
    record: StudioVolumeMeasurementRecord,
    fromLiveJob: boolean,
  ): boolean {
    this.measurementsByKey.set(record.key, record)
    const currentActiveKey = this.activeMeasurementKeyBySegment.get(
      record.segmentId,
    )
    const currentActive = currentActiveKey
      ? this.measurementsByKey.get(currentActiveKey)
      : undefined

    const behindActiveSource = isArtifactRefHistorical(
      record.sourceSegmentation,
      this.activeSourceRef,
    )
    const behindDisplayed =
      currentActive !== undefined &&
      currentActive.sourceSegmentation.id === record.sourceSegmentation.id &&
      record.sourceSegmentation.revision <
        currentActive.sourceSegmentation.revision

    if (fromLiveJob && (behindActiveSource || behindDisplayed)) {
      this.guardedLateCompletionCount += 1
      this.setNotice(
        "warning",
        `延迟完成的旧修订测量 (${record.sourceSegmentation.id}@${record.sourceSegmentation.revision}) 已标记为历史版本，未覆盖当前较新修订。`,
        "STALE_COMPLETION_GUARDED",
      )
      return false
    }

    if (
      !currentActive ||
      record.sourceSegmentation.revision >=
        currentActive.sourceSegmentation.revision
    ) {
      this.activeMeasurementKeyBySegment.set(record.segmentId, record.key)
      return true
    }
    return false
  }

  /**
   * Core stale-completion guard for formal 3D surfaces:
   * Delayed `@1` reconstruction NEVER overwrites `@2` active display!
   */
  private ingestMeshRecord(
    record: StudioFormalMeshRecord,
    fromLiveJob: boolean,
  ): boolean {
    this.meshesByKey.set(record.key, record)
    const currentActiveKey = this.activeMeshKeyBySegment.get(record.segmentId)
    const currentActive = currentActiveKey
      ? this.meshesByKey.get(currentActiveKey)
      : undefined

    const behindActiveSource = isArtifactRefHistorical(
      record.sourceSegmentation,
      this.activeSourceRef,
    )
    const behindDisplayed =
      currentActive !== undefined &&
      currentActive.sourceSegmentation.id === record.sourceSegmentation.id &&
      record.sourceSegmentation.revision <
        currentActive.sourceSegmentation.revision

    if (fromLiveJob && (behindActiveSource || behindDisplayed)) {
      this.guardedLateCompletionCount += 1
      this.setNotice(
        "warning",
        `延迟完成的旧修订表面 (${record.meshRef.id}@${record.meshRef.revision} · 源 ${record.sourceSegmentation.id}@${record.sourceSegmentation.revision}) 已标记为历史版本，未覆盖当前较新修订。`,
        "STALE_COMPLETION_GUARDED",
      )
      return false
    }

    if (
      !currentActive ||
      record.sourceSegmentation.revision >=
        currentActive.sourceSegmentation.revision
    ) {
      this.activeMeshKeyBySegment.set(record.segmentId, record.key)
      return true
    }
    return false
  }

  private recomputeAllDeltas(latestRef: ArtifactRef): void {
    const segmentIds = new Set<string>()
    for (const m of this.measurementsByKey.values()) {
      if (m.sourceSegmentation.id === latestRef.id) {
        segmentIds.add(m.segmentId)
      }
    }
    for (const segId of segmentIds) {
      void this.refreshDeltaForSegment(segId, latestRef)
    }
  }

  private registerActiveJob(
    job: StudioSpatialJobState,
    cancelFn: () => Promise<JobRecord>,
  ): void {
    this.jobsById.set(job.jobId, job)
    this.cancelHandlersByJobId.set(job.jobId, cancelFn)
    this.ensureElapsedTimer()
    this.emit()
  }

  private updateJobFromRecord(jobId: string, record: JobRecord): void {
    if (this.disposed) return
    const existing = this.jobsById.get(jobId)
    if (!existing) return
    const now = Date.now()
    this.jobsById.set(jobId, {
      ...existing,
      status: record.status,
      percent: record.progress?.percent ?? existing.percent,
      phase: record.progress?.phase ?? record.status,
      message: sanitizePublicMessage(
        record.progress?.message ?? existing.message,
        existing.message,
      ),
      elapsedMs: Math.max(0, now - existing.startedAtMs),
    })
    this.emit()
  }

  private finishActiveJob(jobId: string): void {
    this.jobsById.delete(jobId)
    this.cancelHandlersByJobId.delete(jobId)
    if (this.jobsById.size === 0 && this.elapsedTimer) {
      clearInterval(this.elapsedTimer)
      this.elapsedTimer = null
    }
  }

  private cleanupFinishedJobsIfAny(
    segmentId: string,
    opId: "spatial.volume" | "spatial.reconstruct",
    targetRef: ArtifactRef,
  ): void {
    for (const [id, j] of this.jobsById.entries()) {
      if (
        j.segmentId === segmentId &&
        j.operationId === opId &&
        j.targetSourceRef.id === targetRef.id &&
        j.targetSourceRef.revision === targetRef.revision
      ) {
        this.finishActiveJob(id)
      }
    }
    this.emit()
  }

  private ensureElapsedTimer(): void {
    if (this.elapsedTimer || this.disposed) return
    this.elapsedTimer = setInterval(() => {
      if (this.disposed || this.jobsById.size === 0) {
        if (this.elapsedTimer) {
          clearInterval(this.elapsedTimer)
          this.elapsedTimer = null
        }
        return
      }
      const now = Date.now()
      for (const [id, job] of this.jobsById.entries()) {
        this.jobsById.set(id, {
          ...job,
          elapsedMs: Math.max(0, now - job.startedAtMs),
        })
      }
      this.emit()
    }, 500)
  }

  private setNotice(
    kind: StudioSpatialNotice["kind"],
    message: string,
    code?: string,
  ): void {
    this.lastNotice = {
      kind,
      code,
      message,
      timestamp: new Date().toISOString(),
    }
  }

  private emit(): void {
    this.cachedState = null
    for (const listener of this.listeners) {
      listener()
    }
  }
}
