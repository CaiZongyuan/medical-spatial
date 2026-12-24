import { z } from "zod"
import {
  AlgorithmMeasurementPayloadSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  type OperationReceipt,
  OperationReceiptSchema,
  SafeIdSchema,
  containsLocalFilesystemPath,
  containsNestedLocalFilesystemPath,
} from "@medical-spatial/contracts"
import type { ProjectClient } from "@medical-spatial/sdk"
import {
  STUDY_MODULE_MEASUREMENT_KIND,
  STUDY_MODULE_RECORD_SCHEMA_VERSION,
  type StudyModuleRoleBinding,
} from "./manifests.js"

export {
  STUDY_MODULE_MEASUREMENT_KIND,
  STUDY_MODULE_RECORD_SCHEMA_VERSION,
  autoSuggestRoleBindings,
  type StudyModuleManifest,
  type StudyModuleMetricDefinition,
  type StudyModuleRoleBinding,
  type StudyModuleRoleDefinition,
  type SuggestibleSegmentLike,
} from "./manifests.js"

export const SafeStudyModuleTextSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !containsLocalFilesystemPath(value), {
    message: "Public text must not leak local filesystem paths.",
  })

export const StrictArtifactRefSchema = ArtifactRefSchema.refine(
  (ref) =>
    ref.id.trim().length > 0 &&
    !containsLocalFilesystemPath(ref.id) &&
    !ref.id.includes("..") &&
    !ref.id.includes("/") &&
    !ref.id.includes("\\"),
  {
    message:
      "ArtifactRef.id must be a safe non-empty identifier without local filesystem paths.",
  },
)

export const StudyModuleRoleBindingSchema = z.looseObject({
  roleId: SafeIdSchema,
  segmentation: StrictArtifactRefSchema,
  segmentIds: z.array(SafeStudyModuleTextSchema).min(1),
})

export const StudyModuleOperationProvenanceSchema = z.looseObject({
  step: SafeStudyModuleTextSchema,
  operationId: SafeIdSchema,
  jobId: SafeIdSchema.nullable().optional(),
  receipt: OperationReceiptSchema.nullable().optional(),
  artifactRefs: z.array(StrictArtifactRefSchema),
})

export const StudyModuleRunProvenanceSchema = z.looseObject({
  algorithmName: SafeStudyModuleTextSchema,
  algorithmVersion: SafeStudyModuleTextSchema,
  executedOperations: z.array(StudyModuleOperationProvenanceSchema),
  derivedArtifactRefs: z.array(StrictArtifactRefSchema),
  clinicalDisclaimer: SafeStudyModuleTextSchema,
  idempotencyKeyPrefix: SafeStudyModuleTextSchema.optional(),
})

const PlainObjectRecordSchema = z.record(z.string(), z.unknown())

export const StudyModuleRunRecordSchema = z
  .looseObject({
    schemaVersion: z.literal(STUDY_MODULE_RECORD_SCHEMA_VERSION),
    moduleId: SafeIdSchema,
    moduleVersion: SafeStudyModuleTextSchema,
    projectId: SafeIdSchema,
    volumeRef: StrictArtifactRefSchema,
    roleBindings: z.array(StudyModuleRoleBindingSchema),
    parameters: PlainObjectRecordSchema,
    results: PlainObjectRecordSchema,
    provenance: StudyModuleRunProvenanceSchema,
    createdAt: z.iso.datetime(),
    recordArtifactRef: StrictArtifactRefSchema.optional(),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: "StudyModuleRunRecord must not contain local filesystem paths.",
  })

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
  readonly idempotencyKeyPrefix?: string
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

export function isStudyModuleRunRecord(
  value: unknown,
): value is StudyModuleRunRecord {
  return StudyModuleRunRecordSchema.safeParse(value).success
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
