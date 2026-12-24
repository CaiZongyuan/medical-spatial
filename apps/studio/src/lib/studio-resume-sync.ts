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

  private readonly timerByKey = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly pendingByKey = new Map<
    string,
    {
      readonly snapshot: StudioResumeSnapshot
      readonly generation: number
      readonly fingerprint: string
    }
  >()
  private readonly lastSentFingerprintByKey = new Map<string, string>()
  private readonly inFlightByKey = new Map<
    string,
    {
      readonly controller: AbortController
      readonly fingerprint: string
    }
  >()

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

  private clearTimerForKey(key: string): void {
    const existingTimer = this.timerByKey.get(key)
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer)
      this.timerByKey.delete(key)
    }
  }

  schedule(snapshot: StudioResumeSnapshot): void {
    if (this.isReadOnly() || !snapshot.workspaceId) return
    const key = `${snapshot.workspaceId}:${snapshot.projectId}:${snapshot.volumeRef.id}`
    const fp = snapshotFingerprint(snapshot)

    // Short-circuit identical pending snapshot WITHOUT resetting its timer (prevents debounce starvation!)
    const currentPending = this.pendingByKey.get(key)
    if (currentPending && currentPending.fingerprint === fp) {
      return
    }

    const inFlight = this.inFlightByKey.get(key)
    if (inFlight) {
      if (inFlight.fingerprint === fp) {
        this.clearTimerForKey(key)
        this.pendingByKey.delete(key)
        return
      }
      // Abort any older in-flight PUT for this SAME key so a slower stale PUT (e.g. slice 20)
      // cannot supersede a quick revert back to slice 10!
      inFlight.controller.abort()
    } else if (this.lastSentFingerprintByKey.get(key) === fp) {
      this.clearTimerForKey(key)
      this.pendingByKey.delete(key)
      return
    }

    const generation = this.getGeneration()
    this.pendingByKey.set(key, { snapshot, generation, fingerprint: fp })
    this.clearTimerForKey(key)
    const timer = setTimeout(() => {
      this.timerByKey.delete(key)
      void this.flushKey(key)
    }, this.debounceMs)
    this.timerByKey.set(key, timer)
  }

  private flushKey(key: string): Promise<void> {
    this.clearTimerForKey(key)
    const next = this.pendingByKey.get(key)
    this.pendingByKey.delete(key)
    if (!next || this.isReadOnly()) {
      return Promise.resolve()
    }
    if (next.generation !== this.getGeneration()) {
      return Promise.resolve()
    }
    const inFlight = this.inFlightByKey.get(key)
    if (inFlight && inFlight.fingerprint === next.fingerprint) {
      return Promise.resolve()
    }
    if (!inFlight && this.lastSentFingerprintByKey.get(key) === next.fingerprint) {
      return Promise.resolve()
    }
    return this.sendSnapshot(next.snapshot, next.generation, next.fingerprint, key)
  }

  flush(): Promise<void> {
    const keys = [...this.pendingByKey.keys()]
    if (keys.length === 0) {
      return Promise.resolve()
    }
    return Promise.all(keys.map((key) => this.flushKey(key))).then(() => undefined)
  }

  cancelAll(): void {
    for (const timer of this.timerByKey.values()) {
      clearTimeout(timer)
    }
    this.timerByKey.clear()
    this.pendingByKey.clear()
    for (const entry of this.inFlightByKey.values()) {
      entry.controller.abort()
    }
    this.inFlightByKey.clear()
    this.lastSentFingerprintByKey.clear()
  }

  private async sendSnapshot(
    snapshot: StudioResumeSnapshot,
    generation: number,
    fingerprint: string,
    key: string,
  ): Promise<void> {
    if (this.isReadOnly() || generation !== this.getGeneration()) return

    // Abort ONLY an older in-flight PUT for the SAME (workspace, project, volume) key;
    // never abort Study A's flushed save when opening Study B!
    const existingInFlight = this.inFlightByKey.get(key)
    if (existingInFlight) {
      existingInFlight.controller.abort()
    }
    const controller = new AbortController()
    this.inFlightByKey.set(key, { controller, fingerprint })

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
      if (this.inFlightByKey.get(key)?.controller === controller) {
        this.inFlightByKey.delete(key)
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
