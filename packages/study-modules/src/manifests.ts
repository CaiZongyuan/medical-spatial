import {
  type ArtifactRef,
  DEFAULT_PLANE_TOLERANCE_MM,
  SCHEMA_VERSION,
} from "@medical-spatial/contracts"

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

export interface SuggestibleSegmentLike {
  readonly segmentId: string
  readonly label: string
  readonly segmentNumber?: number
}

export const LIVER_REMNANT_AB_MODULE_ID = "liver.remnant-ab" as const
export const LIVER_REMNANT_AB_VERSION = "1.0.0" as const

export const LIVER_REMNANT_AB_MANIFEST: StudyModuleManifest = Object.freeze({
  moduleId: LIVER_REMNANT_AB_MODULE_ID,
  version: LIVER_REMNANT_AB_VERSION,
  title: "肝脏保留区 A/B 对比",
  description:
    "Compare two hepatic remnant planning strategies (Plan A vs Plan B: reference mask / Couinaud segment union or patient-LPS resection plane) with lesion union deduplication, split conservation verification, and exact signed B - A deltas.",
  domain: "hepatobiliary",
  supportedModalities: ["CT", "MR"],
  roles: [
    {
      roleId: "whole_liver",
      label: "全肝 (Whole Liver)",
      required: true,
      multiSelect: true,
      description:
        "One or more segments defining total liver parenchyma (unioned automatically when multiple segments are selected).",
      suggestedLabelPatterns: [
        "^(?:whole[_\\s-]?)?liver$",
        "liver[_\\s-]?parenchyma",
        "whole[_\\s-]?liver",
        "全肝",
      ],
      excludeLabelPatterns: [
        "remnant",
        "flr",
        "vessel",
        "vein",
        "artery",
        "portal",
        "hepatic",
        "tumor",
        "tumour",
        "lesion",
        "metast",
        "nodule",
        "couinaud",
        "segment[_\\s-]?[1-8]",
        "(?:^|[_\\s-])s[1-8](?:$|[_\\s-])",
      ],
    },
    {
      roleId: "reference_remnant",
      label: "参考保留区 / 肝段 (Reference Remnant)",
      required: false,
      multiSelect: true,
      description:
        "Reference remnant mask or one/more Couinaud segments (unioned before intersecting with Whole Liver) used by reference-mask plans.",
      suggestedLabelPatterns: [
        "remnant",
        "\\bflr\\b",
        "保留",
        "couinaud",
        "liver[_\\s-]?s[1-8]\\b",
        "^segment[_\\s-]?[1-8]$",
        "^s[1-8]$",
      ],
    },
    {
      roleId: "lesions",
      label: "病灶 / 肿瘤 (Lesions)",
      required: false,
      multiSelect: true,
      description:
        "Zero or more lesion/tumor segments. When multiple lesions are bound, they are unioned first so overlapping voxels are never double-counted.",
      suggestedLabelPatterns: [
        "tumor",
        "tumour",
        "lesion",
        "metast",
        "nodule",
        "mass",
        "病灶",
        "肿瘤",
      ],
    },
  ],
  metricDefinitions: [
    {
      metricId: "wholeLiverVolumeMl",
      label: "全肝体积",
      unit: "mL",
      description:
        "Physical volume of Whole Liver mask (count * voxelVolumeMm3 / 1000).",
    },
    {
      metricId: "remnantVolumeMl",
      label: "保留区总体积 (Gross)",
      unit: "mL",
      description: "Physical volume of the candidate remnant region for each plan.",
    },
    {
      metricId: "remnantFractionPct",
      label: "保留区占比 (Gross %)",
      unit: "%",
      description: "remnantVolumeMm3 / wholeLiverVolumeMm3 * 100.",
    },
    {
      metricId: "functionalRemnantVolumeMl",
      label: "无病灶保留区体积 (Functional)",
      unit: "mL",
      description:
        "Remnant volume minus unioned lesion volume intersecting that remnant (zero overlap double-counting).",
    },
    {
      metricId: "functionalRemnantFractionPct",
      label: "无病灶保留区占比 (Functional %)",
      unit: "%",
      description:
        "functionalRemnantVolumeMm3 / functionalWholeLiverVolumeMm3 * 100.",
    },
    {
      metricId: "deltaBMinusA.remnantVolumeMl",
      label: "方案差值 B - A (体积)",
      unit: "mL",
      description:
        "Exact signed difference Plan B minus Plan A (swapping A/B flips sign identically).",
    },
    {
      metricId: "deltaBMinusA.remnantFractionPct",
      label: "方案差值 B - A (占比)",
      unit: "%",
      description: "Exact signed percentage difference Plan B minus Plan A.",
    },
  ],
  defaultParameters: {
    remnantSide: "positive",
    onPlaneSide: "positive",
    planeToleranceMm: DEFAULT_PLANE_TOLERANCE_MM,
  },
})

export const STUDY_MODULE_REGISTRY: Readonly<
  Record<string, StudyModuleManifest>
> = Object.freeze({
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
  if (
    !key ||
    !Object.prototype.hasOwnProperty.call(STUDY_MODULE_REGISTRY, key)
  ) {
    return undefined
  }
  return STUDY_MODULE_REGISTRY[key]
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
