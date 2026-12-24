import {
  AlgorithmMeasurementPayloadSchema,
  type ArtifactRef,
  type OperationReceipt,
  SCHEMA_VERSION,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import type { ProjectClient } from "@medical-spatial/sdk"

export const STUDY_MODULE_RECORD_SCHEMA_VERSION = SCHEMA_VERSION
export const STUDY_MODULE_MEASUREMENT_KIND = "study-module-run" as const

export interface StudyModuleRoleDefinition {
  readonly roleId: string
  readonly label: string
  readonly required: boolean
  readonly multiSelect: boolean
  readonly description: string
  readonly suggestedLabelPatterns: readonly string[]
  readonly excludeLabelPatterns?: readonly string[]
}

export interface StudyModuleMetricDefinition {
  readonly metricId: string
  readonly label: string
  readonly unit: string
  readonly description: string
}

export interface StudyModuleManifest {
  readonly moduleId: string
  readonly version: string
  readonly title: string
  readonly description: string
  readonly domain: string
  readonly supportedModalities: readonly string[]
  readonly roles: readonly StudyModuleRoleDefinition[]
  readonly metricDefinitions: readonly StudyModuleMetricDefinition[]
  readonly defaultParameters: Readonly<Record<string, unknown>>
}

export interface StudyModuleRoleBinding {
  readonly roleId: string
  readonly segmentation: ArtifactRef
  readonly segmentIds: readonly string[]
}

export interface StudyModuleOperationProvenance {
  readonly step: string
  readonly operationId: string
  readonly jobId?: string | null
  readonly receipt?: OperationReceipt | null
  readonly artifactRefs: readonly ArtifactRef[]
}

export interface StudyModuleRunProvenance {
  readonly algorithmName: string
  readonly algorithmVersion: string
  readonly executedOperations: readonly StudyModuleOperationProvenance[]
  readonly derivedArtifactRefs: readonly ArtifactRef[]
  readonly clinicalDisclaimer: string
}

export interface StudyModuleRunRecord<
  TResults = Record<string, unknown>,
  TParams = Record<string, unknown>,
> {
  readonly schemaVersion: typeof STUDY_MODULE_RECORD_SCHEMA_VERSION
  readonly moduleId: string
  readonly moduleVersion: string
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly roleBindings: readonly StudyModuleRoleBinding[]
  readonly parameters: TParams
  readonly results: TResults
  readonly provenance: StudyModuleRunProvenance
  readonly createdAt: string
  readonly recordArtifactRef?: ArtifactRef
}

export type StaleBindingReason =
  | "revision-advanced"
  | "artifact-replaced"
  | "missing"

export interface StaleBindingEntry {
  readonly roleId: string
  readonly recordedRef: ArtifactRef
  readonly currentRef: ArtifactRef
  readonly reason: StaleBindingReason
}

export interface StalenessCheckResult {
  readonly isStale: boolean
  readonly staleBindings: StaleBindingEntry[]
  readonly summary: string
}

export interface SuggestibleSegmentLike {
  readonly segmentId: string
  readonly label: string
  readonly segmentNumber?: number
}

function formatRef(ref: ArtifactRef): string {
  return `${ref.id}@${ref.revision}`
}

/**
 * Checks whether any segmentation revision recorded in `record.roleBindings` has
 * drifted relative to `currentHeads` (keyed either by `roleId` or by `segmentation.id`).
 *
 * When a binding's artifact is absent from `currentHeads`, `reason` is `"missing"`
 * and `currentRef` carries `{ id: recordedRef.id, revision: recordedRef.revision }`
 * so callers always receive a well-formed `ArtifactRef`.
 */
export function checkStaleness(
  record: StudyModuleRunRecord<unknown, unknown>,
  currentHeads: Readonly<Record<string, ArtifactRef>>,
): StalenessCheckResult {
  const staleBindings: StaleBindingEntry[] = []

  for (const binding of record.roleBindings) {
    const recorded = binding.segmentation
    const byRole = Object.prototype.hasOwnProperty.call(
      currentHeads,
      binding.roleId,
    )
      ? currentHeads[binding.roleId]
      : undefined
    const byArtifactId =
      byRole === undefined &&
      Object.prototype.hasOwnProperty.call(currentHeads, recorded.id)
        ? currentHeads[recorded.id]
        : undefined
    const current = byRole ?? byArtifactId

    if (!current) {
      staleBindings.push({
        roleId: binding.roleId,
        recordedRef: { id: recorded.id, revision: recorded.revision },
        currentRef: { id: recorded.id, revision: recorded.revision },
        reason: "missing",
      })
      continue
    }

    if (current.id !== recorded.id) {
      staleBindings.push({
        roleId: binding.roleId,
        recordedRef: { id: recorded.id, revision: recorded.revision },
        currentRef: { id: current.id, revision: current.revision },
        reason: "artifact-replaced",
      })
      continue
    }

    if (current.revision !== recorded.revision) {
      staleBindings.push({
        roleId: binding.roleId,
        recordedRef: { id: recorded.id, revision: recorded.revision },
        currentRef: { id: current.id, revision: current.revision },
        reason: "revision-advanced",
      })
    }
  }

  if (staleBindings.length === 0) {
    return {
      isStale: false,
      staleBindings: [],
      summary: `All ${record.roleBindings.length} role binding(s) match current revisions.`,
    }
  }

  const parts = staleBindings.map((entry) => {
    if (entry.reason === "missing") {
      return `${entry.roleId} (${formatRef(entry.recordedRef)} missing)`
    }
    return `${entry.roleId} (${formatRef(entry.recordedRef)} -> ${formatRef(entry.currentRef)})`
  })

  return {
    isStale: true,
    staleBindings,
    summary: `${staleBindings.length} stale role binding(s): ${parts.join(", ")}.`,
  }
}

function compilePatterns(patterns: readonly string[] | undefined): RegExp[] {
  if (!patterns || patterns.length === 0) return []
  const compiled: RegExp[] = []
  for (const raw of patterns) {
    try {
      compiled.push(new RegExp(raw, "i"))
    } catch {
      // Ignore malformed pattern defensively
    }
  }
  return compiled
}

function matchesRolePatterns(
  seg: SuggestibleSegmentLike,
  includePatterns: readonly RegExp[],
  excludePatterns: readonly RegExp[],
): boolean {
  const candidates = [seg.label.trim(), seg.segmentId.trim()].filter(Boolean)
  if (candidates.length === 0) return false
  const excluded = excludePatterns.some((re) =>
    candidates.some((text) => re.test(text)),
  )
  if (excluded) return false
  return includePatterns.some((re) => candidates.some((text) => re.test(text)))
}

/**
 * Suggests initial `StudyModuleRoleBinding[]` for a module manifest from available
 * segment labels/IDs on a pinned segmentation artifact.
 */
export function autoSuggestRoleBindings(
  manifest: StudyModuleManifest,
  segments: readonly SuggestibleSegmentLike[],
  segmentationRef: ArtifactRef,
): StudyModuleRoleBinding[] {
  const bindings: StudyModuleRoleBinding[] = []
  const pinnedSegRef: ArtifactRef = {
    id: segmentationRef.id,
    revision: segmentationRef.revision,
  }

  for (const role of manifest.roles) {
    const includePatterns = compilePatterns(role.suggestedLabelPatterns)
    const excludePatterns = compilePatterns(role.excludeLabelPatterns)
    const matchedIds: string[] = []
    const seen = new Set<string>()

    for (const seg of segments) {
      if (seen.has(seg.segmentId)) continue
      if (matchesRolePatterns(seg, includePatterns, excludePatterns)) {
        seen.add(seg.segmentId)
        matchedIds.push(seg.segmentId)
        if (!role.multiSelect) break
      }
    }

    if (matchedIds.length > 0) {
      bindings.push({
        roleId: role.roleId,
        segmentation: pinnedSegRef,
        segmentIds: matchedIds,
      })
    }
  }

  return bindings
}

function isArtifactRefLike(value: unknown): value is ArtifactRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.id === "string" &&
    obj.id.trim().length > 0 &&
    !containsLocalFilesystemPath(obj.id) &&
    typeof obj.revision === "number" &&
    Number.isInteger(obj.revision) &&
    obj.revision >= 1
  )
}

export function isStudyModuleRunRecord(
  value: unknown,
): value is StudyModuleRunRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  if (obj.schemaVersion !== STUDY_MODULE_RECORD_SCHEMA_VERSION) return false
  if (typeof obj.moduleId !== "string" || obj.moduleId.trim().length === 0) {
    return false
  }
  if (
    typeof obj.moduleVersion !== "string" ||
    obj.moduleVersion.trim().length === 0
  ) {
    return false
  }
  if (typeof obj.projectId !== "string" || obj.projectId.trim().length === 0) {
    return false
  }
  if (!isArtifactRefLike(obj.volumeRef)) return false
  if (!Array.isArray(obj.roleBindings)) return false
  for (const binding of obj.roleBindings) {
    if (!binding || typeof binding !== "object") return false
    const b = binding as Record<string, unknown>
    if (
      typeof b.roleId !== "string" ||
      !isArtifactRefLike(b.segmentation) ||
      !Array.isArray(b.segmentIds) ||
      !b.segmentIds.every((id) => typeof id === "string" && id.length > 0)
    ) {
      return false
    }
  }
  if (!obj.parameters || typeof obj.parameters !== "object") return false
  if (!obj.results || typeof obj.results !== "object") return false
  if (!obj.provenance || typeof obj.provenance !== "object") return false
  if (typeof obj.createdAt !== "string" || obj.createdAt.trim().length === 0) {
    return false
  }
  return true
}

export interface ListStudyModuleRunsOptions {
  readonly moduleId?: string
  readonly volumeId?: string
  readonly limit?: number
  readonly signal?: AbortSignal
}

/**
 * Reloads persisted `StudyModuleRunRecord` entries stored as Core `"derived-measurement"`
 * artifacts (`measurementKind: "study-module-run"`) through public `ProjectClient` APIs.
 */
export async function listStudyModuleRuns<
  TResults = Record<string, unknown>,
  TParams = Record<string, unknown>,
>(
  project: ProjectClient,
  options?: ListStudyModuleRunsOptions,
): Promise<Array<StudyModuleRunRecord<TResults, TParams>>> {
  const results: Array<StudyModuleRunRecord<TResults, TParams>> = []
  let cursor: string | undefined
  const maxRecords = options?.limit

  while (true) {
    const page = await project.artifacts.list({
      kind: "measurement",
      limit: 100,
      ...(cursor ? { cursor } : {}),
      signal: options?.signal,
    })

    for (const item of page.items) {
      const detail = await project.artifacts.getRevision(
        item.id,
        item.latestRevision,
        { signal: options?.signal },
      )
      const parsedMeas = AlgorithmMeasurementPayloadSchema.safeParse(
        detail.payload,
      )
      if (!parsedMeas.success) continue
      if (parsedMeas.data.measurementKind !== STUDY_MODULE_MEASUREMENT_KIND) {
        continue
      }
      const data = parsedMeas.data.data
      if (!isStudyModuleRunRecord(data)) continue
      if (options?.moduleId && data.moduleId !== options.moduleId) continue
      if (options?.volumeId && data.volumeRef.id !== options.volumeId) continue

      results.push({
        ...(data as StudyModuleRunRecord<TResults, TParams>),
        recordArtifactRef: {
          id: detail.artifactRef.id,
          revision: detail.artifactRef.revision,
        },
      })
    }

    if (!page.nextCursor) break
    cursor = page.nextCursor
  }

  results.sort((a, b) => {
    const timeCmp = b.createdAt.localeCompare(a.createdAt)
    if (timeCmp !== 0) return timeCmp
    const idA = a.recordArtifactRef?.id ?? ""
    const idB = b.recordArtifactRef?.id ?? ""
    return idB.localeCompare(idA)
  })

  if (maxRecords !== undefined && maxRecords >= 0) {
    return results.slice(0, maxRecords)
  }
  return results
}
