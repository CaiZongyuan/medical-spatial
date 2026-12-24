import {
  type ArtifactRef,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { isAbortError } from "./studio-core"

export const CRLM_RECONSTRUCTION_ORDER: readonly number[] = [1, 5, 3, 4, 2]

export interface SurfaceQueueSegmentInput {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
}

export interface SurfaceQueueReconstructParams {
  readonly algorithm: string
  readonly smoothingIterations: number
  readonly smoothingPassBand: number
  readonly decimationTargetReduction: number
}

export const DEFAULT_SURFACE_QUEUE_PARAMS: SurfaceQueueReconstructParams = {
  algorithm: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  smoothingIterations: 0,
  smoothingPassBand: 0.1,
  decimationTargetReduction: 0,
}

export interface SurfaceReconstructionCriteria extends SurfaceQueueReconstructParams {
  readonly projectId: string
  readonly sourceSegmentation: ArtifactRef
  readonly segmentId: string
}

export interface ReusableMeshCandidate {
  readonly meshRef: ArtifactRef
  readonly meshRole: string
  readonly projectId: string
  readonly sourceSegmentation: ArtifactRef
  readonly segmentId: string
  readonly algorithmId: string
  readonly parameters: {
    readonly smoothingIterations: number
    readonly smoothingPassBand: number
    readonly decimationTargetReduction: number
  }
}

export type SurfaceQueueItemStatus = "queued" | "running" | "ready" | "failed"

export interface SurfaceQueueItemState {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly order: number
  readonly status: SurfaceQueueItemStatus
  readonly reused: boolean
  readonly meshRef: ArtifactRef | null
  readonly errorMessage: string | null
  readonly attempts: number
}

export interface SurfaceQueueState {
  readonly activeKey: string | null
  readonly readOnly: boolean
  readonly items: readonly SurfaceQueueItemState[]
  readonly itemsBySegmentId: Readonly<Record<string, SurfaceQueueItemState>>
  readonly inFlightSegmentId: string | null
}

export interface SurfaceQueueStartBatchParams {
  readonly projectId: string
  readonly sourceSegmentation: ArtifactRef
  readonly segments: readonly SurfaceQueueSegmentInput[]
  readonly params?: Partial<SurfaceQueueReconstructParams>
  readonly reconstructionOrder?: readonly number[]
  readonly readOnly: boolean
}

export interface SurfaceQueueExecutor<
  TMesh extends ReusableMeshCandidate = ReusableMeshCandidate,
> {
  readonly findMatchingMesh: (
    criteria: SurfaceReconstructionCriteria,
  ) => TMesh | null
  readonly ensureGeometryLoaded: (
    record: TMesh,
    signal: AbortSignal,
  ) => Promise<void>
  readonly reconstruct: (params: {
    readonly projectId: string
    readonly sourceSegmentation: ArtifactRef
    readonly segmentId: string
    readonly segmentLabel: string
    readonly algorithm: string
    readonly smoothingIterations: number
    readonly smoothingPassBand: number
    readonly decimationTargetReduction: number
    readonly attempt: number
    readonly retryNonce: string
    readonly signal: AbortSignal
  }) => Promise<TMesh>
}

function isCrlmFiveObjectSegmentSet(
  segments: readonly SurfaceQueueSegmentInput[],
): boolean {
  const byNumber = new Map<number, string>()
  for (const seg of segments) {
    byNumber.set(seg.segmentNumber, seg.label.trim().toLowerCase())
  }
  const s1 = byNumber.get(1)
  const s2 = byNumber.get(2)
  const s3 = byNumber.get(3)
  const s4 = byNumber.get(4)
  const s5 = byNumber.get(5)
  if (!s1 || !s2 || !s3 || !s4 || !s5) return false
  return (
    s1.includes("liver") &&
    s2.includes("remnant") &&
    s3.includes("hepatic") &&
    s4.includes("portal") &&
    (s5.includes("tumor") || s5.includes("lesion"))
  )
}

/**
 * Orders segments for sequential background 3D reconstruction:
 * 1. Explicit `preferredSegmentNumbers` (e.g. case preset `reconstructionOrder`), if provided
 * 2. Canonical CRLM-CT-1005 5-object order (#1 Liver -> #5 Tumor_1 -> #3 Hepatic -> #4 Portal -> #2 Liver Remnant)
 * 3. Numeric `segmentNumber` ascending fallback for all other studies
 */
export function orderSegmentsForSurfaceReconstruction<
  T extends SurfaceQueueSegmentInput,
>(
  segments: readonly T[],
  preferredSegmentNumbers?: readonly number[],
): T[] {
  const explicitOrder =
    preferredSegmentNumbers && preferredSegmentNumbers.length > 0
      ? preferredSegmentNumbers
      : isCrlmFiveObjectSegmentSet(segments)
        ? CRLM_RECONSTRUCTION_ORDER
        : null

  const rankByNumber = new Map<number, number>()
  if (explicitOrder) {
    explicitOrder.forEach((segNum, index) => {
      if (!rankByNumber.has(segNum)) {
        rankByNumber.set(segNum, index)
      }
    })
  }

  return [...segments].sort((a, b) => {
    const rankA = rankByNumber.get(a.segmentNumber)
    const rankB = rankByNumber.get(b.segmentNumber)
    if (rankA !== undefined && rankB !== undefined && rankA !== rankB) {
      return rankA - rankB
    }
    if (rankA !== undefined && rankB === undefined) return -1
    if (rankA === undefined && rankB !== undefined) return 1
    if (a.segmentNumber !== b.segmentNumber) {
      return a.segmentNumber - b.segmentNumber
    }
    return a.segmentId.localeCompare(b.segmentId)
  })
}

/**
 * Strict formal mesh reuse predicate: ALL of
 * (projectId, sourceSegmentation.id, sourceSegmentation.revision, segmentId,
 * algorithm, smoothingIterations, smoothingPassBand, decimationTargetReduction)
 * must match before skipping `spatial.reconstruct`.
 */
export function matchesReusableMeshRecord(
  mesh: ReusableMeshCandidate,
  criteria: SurfaceReconstructionCriteria,
): boolean {
  if (mesh.meshRole !== "formal") return false
  if (mesh.projectId !== criteria.projectId) return false
  if (mesh.sourceSegmentation.id !== criteria.sourceSegmentation.id) return false
  if (mesh.sourceSegmentation.revision !== criteria.sourceSegmentation.revision) {
    return false
  }
  if (mesh.segmentId !== criteria.segmentId) return false
  if (mesh.algorithmId !== criteria.algorithm) return false
  if (mesh.parameters.smoothingIterations !== criteria.smoothingIterations) {
    return false
  }
  if (
    Math.abs(mesh.parameters.smoothingPassBand - criteria.smoothingPassBand) >
    1e-6
  ) {
    return false
  }
  if (
    Math.abs(
      mesh.parameters.decimationTargetReduction -
        criteria.decimationTargetReduction,
    ) > 1e-6
  ) {
    return false
  }
  return true
}

function makeQueueNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 12)
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

interface ActiveBatchConfig {
  readonly key: string
  readonly nonce: string
  readonly projectId: string
  readonly sourceSegmentation: ArtifactRef
  readonly params: SurfaceQueueReconstructParams
  readonly readOnly: boolean
}

/**
 * Ordered `concurrency = 1` background 3D surface reconstruction queue:
 * - Strictly executes at most 1 `spatial.reconstruct` call at a time in priority order
 * - Reuses existing meshes only under strict provenance + parameter match
 * - Isolates single-object failures with sanitized inline error messages & per-object retry
 * - Skips all write dispatches in read-only mode while still loading existing meshes
 * - Cancels/ignores in-flight continuations on project/study/revision switch or unmount
 */
export class StudioSurfaceReconstructionQueue<
  TMesh extends ReusableMeshCandidate = ReusableMeshCandidate,
> {
  private readonly executor: SurfaceQueueExecutor<TMesh>
  private readonly listeners = new Set<() => void>()
  private disposed = false

  private batchGeneration = 0
  private batchAbort: AbortController | null = null
  private activeBatch: ActiveBatchConfig | null = null
  private items: SurfaceQueueItemState[] = []
  private inFlightSegmentId: string | null = null
  private drainingGeneration: number | null = null
  private activeInFlightPromise: Promise<void> | null = null
  private cachedState: SurfaceQueueState | null = null

  constructor(executor: SurfaceQueueExecutor<TMesh>) {
    this.executor = executor
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState(): SurfaceQueueState {
    if (this.cachedState) return this.cachedState
    const itemsCopy = [...this.items]
    const itemsBySegmentId: Record<string, SurfaceQueueItemState> = {}
    for (const item of itemsCopy) {
      itemsBySegmentId[item.segmentId] = item
    }
    this.cachedState = {
      activeKey: this.activeBatch?.key ?? null,
      readOnly: this.activeBatch?.readOnly ?? false,
      items: itemsCopy,
      itemsBySegmentId,
      inFlightSegmentId: this.inFlightSegmentId,
    }
    return this.cachedState
  }

  startBatch(input: SurfaceQueueStartBatchParams): void {
    if (this.disposed) return
    const params: SurfaceQueueReconstructParams = {
      algorithm:
        input.params?.algorithm ?? DEFAULT_SURFACE_QUEUE_PARAMS.algorithm,
      smoothingIterations:
        input.params?.smoothingIterations ??
        DEFAULT_SURFACE_QUEUE_PARAMS.smoothingIterations,
      smoothingPassBand:
        input.params?.smoothingPassBand ??
        DEFAULT_SURFACE_QUEUE_PARAMS.smoothingPassBand,
      decimationTargetReduction:
        input.params?.decimationTargetReduction ??
        DEFAULT_SURFACE_QUEUE_PARAMS.decimationTargetReduction,
    }
    const ordered = orderSegmentsForSurfaceReconstruction(
      input.segments,
      input.reconstructionOrder,
    )
    const batchKey = [
      input.projectId,
      `${input.sourceSegmentation.id}@${input.sourceSegmentation.revision}`,
      params.algorithm,
      params.smoothingIterations,
      params.smoothingPassBand,
      params.decimationTargetReduction,
      input.readOnly ? "ro" : "rw",
      ordered.map((s) => `${s.segmentNumber}:${s.segmentId}`).join(","),
    ].join("::")

    if (this.activeBatch?.key === batchKey) {
      return
    }

    this.abortCurrentBatch()
    const generation = ++this.batchGeneration
    const controller = new AbortController()
    this.batchAbort = controller
    this.activeBatch = {
      key: batchKey,
      nonce: makeQueueNonce(),
      projectId: input.projectId,
      sourceSegmentation: { ...input.sourceSegmentation },
      params,
      readOnly: input.readOnly,
    }
    this.inFlightSegmentId = null

    const nextItems: SurfaceQueueItemState[] = []
    const matchedToLoad: TMesh[] = []

    ordered.forEach((seg, idx) => {
      const criteria: SurfaceReconstructionCriteria = {
        projectId: input.projectId,
        sourceSegmentation: input.sourceSegmentation,
        segmentId: seg.segmentId,
        ...params,
      }
      const existing = this.executor.findMatchingMesh(criteria)
      if (existing) {
        matchedToLoad.push(existing)
        nextItems.push({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          order: idx + 1,
          status: "ready",
          reused: true,
          meshRef: { ...existing.meshRef },
          errorMessage: null,
          attempts: 0,
        })
      } else if (!input.readOnly) {
        nextItems.push({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          order: idx + 1,
          status: "queued",
          reused: false,
          meshRef: null,
          errorMessage: null,
          attempts: 0,
        })
      }
    })

    this.items = nextItems
    this.emit()

    for (const rec of matchedToLoad) {
      void this.executor.ensureGeometryLoaded(rec, controller.signal).catch(() => {
        // Non-fatal geometry preload error for reused mesh
      })
    }

    if (!input.readOnly && nextItems.some((item) => item.status === "queued")) {
      void this.drain(generation)
    }
  }

  retrySegment(segmentId: string): void {
    if (this.disposed || !this.activeBatch || this.activeBatch.readOnly) return
    const idx = this.items.findIndex((item) => item.segmentId === segmentId)
    if (idx === -1) return
    const current = this.items[idx]!
    if (current.status !== "failed") return

    this.items[idx] = {
      ...current,
      status: "queued",
      errorMessage: null,
    }
    this.emit()
    void this.drain(this.batchGeneration)
  }

  syncExternalMesh(record: TMesh): void {
    if (this.disposed || !this.activeBatch) return
    const idx = this.items.findIndex((item) => item.segmentId === record.segmentId)
    if (idx === -1) return
    const current = this.items[idx]!
    if (current.status === "ready" || current.status === "running") return
    const criteria: SurfaceReconstructionCriteria = {
      projectId: this.activeBatch.projectId,
      sourceSegmentation: this.activeBatch.sourceSegmentation,
      segmentId: current.segmentId,
      ...this.activeBatch.params,
    }
    if (!matchesReusableMeshRecord(record, criteria)) return
    this.items[idx] = {
      ...current,
      status: "ready",
      reused: true,
      meshRef: { ...record.meshRef },
      errorMessage: null,
    }
    this.emit()
  }

  cancel(): void {
    if (this.disposed) return
    const hadState =
      this.activeBatch !== null ||
      this.items.length > 0 ||
      this.inFlightSegmentId !== null
    this.abortCurrentBatch()
    this.batchGeneration += 1
    this.activeBatch = null
    this.items = []
    this.inFlightSegmentId = null
    if (hadState) {
      this.emit()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortCurrentBatch()
    this.batchGeneration += 1
    this.activeBatch = null
    this.items = []
    this.inFlightSegmentId = null
    this.listeners.clear()
  }

  private abortCurrentBatch(): void {
    if (this.batchAbort) {
      this.batchAbort.abort()
      this.batchAbort = null
    }
  }

  private updateItem(
    segmentId: string,
    patch: Partial<SurfaceQueueItemState>,
  ): void {
    const idx = this.items.findIndex((item) => item.segmentId === segmentId)
    if (idx !== -1) {
      this.items[idx] = { ...this.items[idx]!, ...patch }
    }
  }

  private async drain(generation: number): Promise<void> {
    if (
      this.drainingGeneration === generation ||
      this.disposed ||
      generation !== this.batchGeneration
    ) {
      return
    }
    const batch = this.activeBatch
    const controller = this.batchAbort
    if (!batch || !controller || batch.readOnly) return

    this.drainingGeneration = generation
    try {
      while (
        !this.disposed &&
        generation === this.batchGeneration &&
        !controller.signal.aborted
      ) {
        const nextIdx = this.items.findIndex((item) => item.status === "queued")
        if (nextIdx === -1) break

        const current = this.items[nextIdx]!
        const criteria: SurfaceReconstructionCriteria = {
          projectId: batch.projectId,
          sourceSegmentation: batch.sourceSegmentation,
          segmentId: current.segmentId,
          ...batch.params,
        }

        // Strict reuse check immediately before dispatching spatial.reconstruct
        const reusable = this.executor.findMatchingMesh(criteria)
        if (reusable) {
          await this.executor
            .ensureGeometryLoaded(reusable, controller.signal)
            .catch(() => {})
          if (
            this.disposed ||
            generation !== this.batchGeneration ||
            controller.signal.aborted
          ) {
            return
          }
          this.updateItem(current.segmentId, {
            status: "ready",
            reused: true,
            meshRef: { ...reusable.meshRef },
            errorMessage: null,
          })
          this.emit()
          continue
        }

        // Enforce strict global concurrency = 1 across superseded batch generations:
        // wait for any prior generation's in-flight reconstruct/cancel to settle BEFORE launching next!
        if (this.activeInFlightPromise) {
          await this.activeInFlightPromise.catch(() => {})
          if (
            this.disposed ||
            generation !== this.batchGeneration ||
            controller.signal.aborted
          ) {
            return
          }
        }

        const attempt = current.attempts + 1
        this.items[nextIdx] = {
          ...current,
          status: "running",
          errorMessage: null,
          attempts: attempt,
        }
        this.inFlightSegmentId = current.segmentId
        this.emit()

        const runPromise = this.executor.reconstruct({
          projectId: batch.projectId,
          sourceSegmentation: batch.sourceSegmentation,
          segmentId: current.segmentId,
          segmentLabel: current.label,
          algorithm: batch.params.algorithm,
          smoothingIterations: batch.params.smoothingIterations,
          smoothingPassBand: batch.params.smoothingPassBand,
          decimationTargetReduction: batch.params.decimationTargetReduction,
          attempt,
          retryNonce: attempt > 1 ? `${batch.nonce}-r${attempt}` : batch.nonce,
          signal: controller.signal,
        })
        const trackedSettlement = runPromise.then(
          () => undefined,
          () => undefined,
        )
        this.activeInFlightPromise = trackedSettlement

        try {
          const record = await runPromise

          if (
            this.disposed ||
            generation !== this.batchGeneration ||
            controller.signal.aborted
          ) {
            return
          }

          this.updateItem(current.segmentId, {
            status: "ready",
            reused: false,
            meshRef: { ...record.meshRef },
            errorMessage: null,
          })
          this.inFlightSegmentId = null
          this.emit()
        } catch (err) {
          if (
            this.disposed ||
            generation !== this.batchGeneration ||
            controller.signal.aborted ||
            isAbortError(err)
          ) {
            return
          }
          const rawMsg = err instanceof Error ? err.message : String(err)
          const safeError = sanitizePublicMessage(
            rawMsg,
            `对象 ${current.label} 3D 表面重建失败。`,
          )
          this.updateItem(current.segmentId, {
            status: "failed",
            errorMessage: safeError,
          })
          this.inFlightSegmentId = null
          this.emit()
          // Continue draining remaining queued objects despite single-object failure
        } finally {
          if (this.activeInFlightPromise === trackedSettlement) {
            this.activeInFlightPromise = null
          }
        }
      }
    } finally {
      if (this.drainingGeneration === generation) {
        this.drainingGeneration = null
      }
      if (generation === this.batchGeneration && this.inFlightSegmentId !== null) {
        this.inFlightSegmentId = null
      }
      // If a retry was queued while transitioning out of draining on the same generation, pick it up
      if (
        !this.disposed &&
        generation === this.batchGeneration &&
        this.activeBatch &&
        !this.activeBatch.readOnly &&
        this.batchAbort &&
        !this.batchAbort.signal.aborted &&
        this.items.some((item) => item.status === "queued")
      ) {
        void this.drain(generation)
      }
    }
  }

  private emit(): void {
    this.cachedState = null
    for (const listener of this.listeners) {
      listener()
    }
  }
}
