import type {
  ArtifactRef,
  SceneViewportState,
  WorkspaceResumeRecord,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { isAbortError } from "./studio-core"
import type { StudioRecentPosition, StudioStudyItem } from "./studio-types"

export interface StudioResumeSnapshot {
  readonly workspaceId: string
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly segmentationRef: ArtifactRef | null
  readonly draftId: string | null
  readonly draftHeadRevision: number | null
  readonly activeModuleId: string | null
  readonly viewportState: SceneViewportState
  readonly linkedMeshRefs: readonly ArtifactRef[]
  readonly linkedMeasurementRefs: readonly ArtifactRef[]
}

export interface StudioResumeSyncOptions {
  readonly debounceMs?: number
  readonly getClient: () => MedicalSpatialClient
  readonly isReadOnly: () => boolean
  readonly getGeneration: () => number
  readonly onPersisted?: (record: WorkspaceResumeRecord) => void
}

function snapshotFingerprint(snapshot: StudioResumeSnapshot): string {
  return JSON.stringify(snapshot)
}

/**
 * Debounced, flushable, generation-guarded resume record writer.
 * Strictly skips all writes in read-only mode and aborts stale in-flight requests
 * whenever the workspace generation advances (e.g. auth revocation or reconnect).
 */
export class StudioResumeSyncController {
  private readonly debounceMs: number
  private readonly getClient: () => MedicalSpatialClient
  private readonly isReadOnly: () => boolean
  private readonly getGeneration: () => number
  private readonly onPersisted?: (record: WorkspaceResumeRecord) => void

  private timerId: ReturnType<typeof setTimeout> | null = null
  private pending: {
    readonly snapshot: StudioResumeSnapshot
    readonly generation: number
    readonly fingerprint: string
  } | null = null
  private lastSentFingerprintByKey = new Map<string, string>()
  private activeAbort: AbortController | null = null

  constructor(options: StudioResumeSyncOptions) {
    this.debounceMs = options.debounceMs ?? 400
    this.getClient = options.getClient
    this.isReadOnly = options.isReadOnly
    this.getGeneration = options.getGeneration
    this.onPersisted = options.onPersisted
  }

  seedFromAuthoritativeRecord(record: WorkspaceResumeRecord): void {
    if (!record.viewportState) return
    const key = `${record.workspaceId}:${record.projectId}:${record.volumeRef.id}`
    const seeded: StudioResumeSnapshot = {
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      volumeRef: record.volumeRef,
      segmentationRef: record.segmentationRef,
      draftId: record.draftId,
      draftHeadRevision: record.draftHeadRevision,
      activeModuleId: record.activeModuleId,
      viewportState: record.viewportState,
      linkedMeshRefs: record.linkedMeshRefs,
      linkedMeasurementRefs: record.linkedMeasurementRefs,
    }
    this.lastSentFingerprintByKey.set(key, snapshotFingerprint(seeded))
  }

  schedule(snapshot: StudioResumeSnapshot): void {
    if (this.isReadOnly() || !snapshot.workspaceId) return
    const key = `${snapshot.workspaceId}:${snapshot.projectId}:${snapshot.volumeRef.id}`
    const fp = snapshotFingerprint(snapshot)
    if (this.lastSentFingerprintByKey.get(key) === fp) return

    const generation = this.getGeneration()
    this.pending = { snapshot, generation, fingerprint: fp }
    if (this.timerId !== null) {
      clearTimeout(this.timerId)
    }
    this.timerId = setTimeout(() => {
      this.timerId = null
      void this.flush()
    }, this.debounceMs)
  }

  flush(): Promise<void> {
    if (this.timerId !== null) {
      clearTimeout(this.timerId)
      this.timerId = null
    }
    const next = this.pending
    this.pending = null
    if (!next || this.isReadOnly()) {
      return Promise.resolve()
    }
    if (next.generation !== this.getGeneration()) {
      return Promise.resolve()
    }
    const key = `${next.snapshot.workspaceId}:${next.snapshot.projectId}:${next.snapshot.volumeRef.id}`
    if (this.lastSentFingerprintByKey.get(key) === next.fingerprint) {
      return Promise.resolve()
    }
    return this.sendSnapshot(next.snapshot, next.generation, next.fingerprint, key)
  }

  cancelAll(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId)
      this.timerId = null
    }
    this.pending = null
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    this.lastSentFingerprintByKey.clear()
  }

  private async sendSnapshot(
    snapshot: StudioResumeSnapshot,
    generation: number,
    fingerprint: string,
    key: string,
  ): Promise<void> {
    if (this.isReadOnly() || generation !== this.getGeneration()) return

    this.activeAbort?.abort()
    const controller = new AbortController()
    this.activeAbort = controller

    try {
      const client = this.getClient()
      const projectClient = client.projects.open(snapshot.projectId, {
        workspaceId: snapshot.workspaceId,
      })
      const saved = await projectClient.saveResumeRecord(
        {
          volumeRef: snapshot.volumeRef,
          segmentationRef: snapshot.segmentationRef,
          draftId: snapshot.draftId,
          draftHeadRevision: snapshot.draftHeadRevision,
          activeModuleId: snapshot.activeModuleId,
          viewportState: snapshot.viewportState,
          linkedMeshRefs: [...snapshot.linkedMeshRefs],
          linkedMeasurementRefs: [...snapshot.linkedMeasurementRefs],
        },
        { signal: controller.signal },
      )
      if (controller.signal.aborted || generation !== this.getGeneration()) {
        return
      }
      this.lastSentFingerprintByKey.set(key, fingerprint)
      this.onPersisted?.(saved)
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) return
      // Non-fatal background sync error; study editing & viewing remain unaffected
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null
      }
    }
  }
}

/**
 * Merges authoritative Core resume records ahead of port-scoped localStorage entries
 * while strictly filtering against currently authorized projects & studies.
 */
export function mergeAuthoritativeResumeRecords(params: {
  readonly workspaceId: string
  readonly records: readonly WorkspaceResumeRecord[]
  readonly localRecents: readonly StudioRecentPosition[]
  readonly authorizedProjectIds: ReadonlySet<string>
  readonly authorizedStudiesByKey: ReadonlyMap<string, StudioStudyItem>
}): StudioRecentPosition[] {
  const {
    workspaceId,
    records,
    localRecents,
    authorizedProjectIds,
    authorizedStudiesByKey,
  } = params

  const merged: StudioRecentPosition[] = []
  const seenKeys = new Set<string>()

  const sortedRecords = [...records].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  )

  for (const rec of sortedRecords) {
    if (!authorizedProjectIds.has(rec.projectId)) continue
    const studyKey = `${rec.projectId}:${rec.volumeRef.id}`
    const liveStudy = authorizedStudiesByKey.get(studyKey)
    if (!liveStudy) continue
    if (seenKeys.has(studyKey)) continue
    seenKeys.add(studyKey)

    const maxSlice = Math.max(0, liveStudy.sliceCount - 1)
    const rawSlice =
      rec.viewportState?.crosshairVoxel?.[2] ??
      Math.floor(liveStudy.sliceCount / 2)

    merged.push({
      workspaceId: rec.workspaceId || workspaceId,
      projectId: rec.projectId,
      projectName: liveStudy.projectName,
      volumeId: liveStudy.volumeRef.id,
      volumeRevision: rec.volumeRef.revision,
      volumeName: liveStudy.name,
      segmentationId: rec.segmentationRef?.id ?? null,
      segmentationRevision: rec.segmentationRef?.revision ?? null,
      draftId: rec.draftId,
      sliceIndex: Math.min(Math.max(0, Math.trunc(rawSlice)), maxSlice),
      sliceCount: liveStudy.sliceCount,
      spacingMm: liveStudy.spacingMm,
      status: liveStudy.status,
      visitedAt: rec.updatedAt,
    })
  }

  for (const local of localRecents) {
    if (!authorizedProjectIds.has(local.projectId)) continue
    const studyKey = `${local.projectId}:${local.volumeId}`
    if (seenKeys.has(studyKey)) continue
    const liveStudy = authorizedStudiesByKey.get(studyKey)
    if (!liveStudy) continue
    seenKeys.add(studyKey)

    const maxSlice = Math.max(0, liveStudy.sliceCount - 1)
    merged.push({
      ...local,
      projectName: liveStudy.projectName,
      volumeName: liveStudy.name,
      volumeRevision: liveStudy.volumeRef.revision,
      sliceCount: liveStudy.sliceCount,
      spacingMm: liveStudy.spacingMm,
      status: liveStudy.status,
      sliceIndex: Math.min(Math.max(0, local.sliceIndex), maxSlice),
    })
  }

  return merged.slice(0, 8)
}
