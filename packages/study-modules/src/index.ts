import type { StudyModuleManifest } from "./contracts.js"
import {
  LIVER_REMNANT_AB_MANIFEST,
  LIVER_REMNANT_AB_MODULE_ID,
} from "./liver-remnant-ab.js"

export {
  STUDY_MODULE_MEASUREMENT_KIND,
  STUDY_MODULE_RECORD_SCHEMA_VERSION,
  autoSuggestRoleBindings,
  checkStaleness,
  isStudyModuleRunRecord,
  listStudyModuleRuns,
  type ListStudyModuleRunsOptions,
  type StaleBindingEntry,
  type StaleBindingReason,
  type StalenessCheckResult,
  type StudyModuleManifest,
  type StudyModuleMetricDefinition,
  type StudyModuleOperationProvenance,
  type StudyModuleRoleBinding,
  type StudyModuleRoleDefinition,
  type StudyModuleRunProvenance,
  type StudyModuleRunRecord,
  type SuggestibleSegmentLike,
} from "./contracts.js"

export {
  LIVER_REMNANT_AB_MANIFEST,
  LIVER_REMNANT_AB_MODULE_ID,
  LIVER_REMNANT_AB_VERSION,
  runLiverRemnantAb,
  type LiverRemnantAbParameters,
  type LiverRemnantAbResults,
  type LiverRemnantAbRunInput,
  type LiverRemnantAbRunRecord,
  type LiverRemnantDelta,
  type LiverRemnantPlanMetrics,
  type LiverRemnantPlanSpec,
  type LiverRemnantPlanePlanSpec,
  type LiverRemnantReferenceMaskPlanSpec,
  type LiverRemnantRoleBindingInput,
} from "./liver-remnant-ab.js"

export const STUDY_MODULE_REGISTRY: Readonly<Record<string, StudyModuleManifest>> =
  Object.freeze({
    [LIVER_REMNANT_AB_MODULE_ID]: LIVER_REMNANT_AB_MANIFEST,
  })

export function listStudyModules(): readonly StudyModuleManifest[] {
  return Object.values(STUDY_MODULE_REGISTRY)
}

export function getStudyModule(
  moduleId: string,
): StudyModuleManifest | undefined {
  if (typeof moduleId !== "string") return undefined
  const key = moduleId.trim()
  if (!key || !Object.prototype.hasOwnProperty.call(STUDY_MODULE_REGISTRY, key)) {
    return undefined
  }
  return STUDY_MODULE_REGISTRY[key]
}
