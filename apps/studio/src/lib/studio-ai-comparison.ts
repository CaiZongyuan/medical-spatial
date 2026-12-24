import type { ArtifactRef } from "@medical-spatial/contracts"
import type {
  StudioSegmentationSummary,
  StudioStudyItem,
} from "@/lib/studio-types"

export interface AiStructuredRecommendation {
  readonly category: "liver" | "thorax" | "abdomen"
  readonly modelId: string
  readonly complementaryModelId: string | null
  readonly reason: string
  readonly signals: {
    readonly modality: string
    readonly intensityUnit: string
    readonly zCoverageMm: number
    readonly existingLabels: readonly string[]
  }
}

export const AI_JOB_STAGES = [
  { id: "preparing", label: "准备影像" },
  { id: "weights", label: "校验权重" },
  { id: "inferring", label: "AI 推理" },
  { id: "publishing", label: "提交候选" },
  { id: "reconstructing", label: "3D 重建" },
] as const

export function mapAiJobPhaseToStageIndex(
  phase: string | undefined,
  status: string,
): number {
  if (status === "succeeded") return AI_JOB_STAGES.length - 1
  const p = (phase ?? "").toLowerCase()
  if (p.includes("reconstruct") || p.includes("done")) return 4
  if (p.includes("publish") || p.includes("validat") || p.includes("import") || p.includes("saving")) return 3
  if (p.includes("infer") || p.includes("predict") || p.includes("resamp")) return 2
  if (p.includes("weight") || p.includes("check") || p.includes("download") || p.includes("verif")) return 1
  return 0
}

/**
 * Structured specialized AI model recommendation grounded in modality, intensity unit,
 * physical Z-axis coverage (mm), and existing segment labels — never raw title guesses alone.
 */
export function recommendAiModelForStudy(
  study: StudioStudyItem,
): AiStructuredRecommendation {
  const modality = (study.modality || "CT").toUpperCase()
  const intensityUnit = study.huRange !== null ? "HU" : "arbitrary"
  const zCoverageMm = Math.round(study.sliceCount * study.spacingMm[2] * 10) / 10
  const existingLabels = Array.from(
    new Set(
      study.segmentations.flatMap((seg) => seg.segments.map((s) => s.label)),
    ),
  )
  const labelHaystack = `${study.name} ${existingLabels.join(" ")}`.toLowerCase()

  if (/lung|nsclc|thorax|chest|nodule|pulmon|肺|胸/.test(labelHaystack)) {
    return {
      category: "thorax",
      modelId: "lung_nodules",
      complementaryModelId: "total_fast",
      reason: `基于 ${modality} (${intensityUnit}) · Z 覆盖 ${zCoverageMm.toFixed(0)} mm 及胸部语义，推荐肺结节检测模型 (Dataset 913)`,
      signals: { modality, intensityUnit, zCoverageMm, existingLabels },
    }
  }

  const hasLiverContext = /liver|hepatic|portal|crlm|couinaud|remnant|tumor|lesion|肝|门静脉|病灶|肿瘤/.test(
    labelHaystack,
  )
  const hasExistingLiverOrTumor = existingLabels.some((lbl) =>
    /liver|tumor|lesion|肝|肿瘤|病灶/i.test(lbl),
  )

  if (hasLiverContext && hasExistingLiverOrTumor) {
    return {
      category: "liver",
      modelId: "liver_lesions",
      complementaryModelId: "liver_vessels",
      reason: `已有肝脏/病灶参考结构（${existingLabels.slice(0, 3).join("、")}），推荐高敏病灶专检模型 (Dataset 591) 辅助对照漏检`,
      signals: { modality, intensityUnit, zCoverageMm, existingLabels },
    }
  }

  if (!hasLiverContext && (zCoverageMm >= 380 || /abdomen|spleen|kidney|pancreas|whole|body|多器官|全身/.test(labelHaystack))) {
    return {
      category: "abdomen",
      modelId: "total_fast",
      complementaryModelId: "liver_fast",
      reason: `检测到宽视野 ${modality}（Z 覆盖 ${zCoverageMm.toFixed(0)} mm），推荐胸腹多器官快速分割 (Dataset 297)`,
      signals: { modality, intensityUnit, zCoverageMm, existingLabels },
    }
  }

  return {
    category: "liver",
    modelId: "liver_vessels",
    complementaryModelId: "liver_lesions",
    reason: `基于 ${modality} (${intensityUnit}) · Z 覆盖 ${zCoverageMm.toFixed(0)} mm，默认推荐肝脏血管与病灶模型 (Dataset 008)，可叠加 591 互补精检`,
    signals: { modality, intensityUnit, zCoverageMm, existingLabels },
  }
}

export interface SegmentationComparisonMetrics {
  readonly comparedRef: ArtifactRef
  readonly comparedLabel: string
  readonly unionDice: number | null
  readonly sliceBothEmpty: boolean
  readonly primaryVolumeMl: number
  readonly comparedVolumeMl: number
  readonly volumeDeltaMl: number
  readonly missedConnectedComponents: number | null
  readonly sliceMeasured: boolean
}

function countMissedConnectedComponents2D(
  primaryMask: Uint8Array,
  comparedMask: Uint8Array,
  width: number,
  height: number,
): number {
  const total = width * height
  const visited = new Uint8Array(total)
  const queue = new Int32Array(total)
  let missed = 0

  for (let i = 0; i < total; i += 1) {
    if (!primaryMask[i] || visited[i]) continue
    let head = 0
    let tail = 0
    queue[tail++] = i
    visited[i] = 1
    let hitCompared = comparedMask[i] !== 0

    while (head < tail) {
      const idx = queue[head++]!
      const x = idx % width
      const y = (idx - x) / width

      if (x > 0) {
        const n = idx - 1
        if (primaryMask[n] && !visited[n]) {
          visited[n] = 1
          if (comparedMask[n]) hitCompared = true
          queue[tail++] = n
        }
      }
      if (x + 1 < width) {
        const n = idx + 1
        if (primaryMask[n] && !visited[n]) {
          visited[n] = 1
          if (comparedMask[n]) hitCompared = true
          queue[tail++] = n
        }
      }
      if (y > 0) {
        const n = idx - width
        if (primaryMask[n] && !visited[n]) {
          visited[n] = 1
          if (comparedMask[n]) hitCompared = true
          queue[tail++] = n
        }
      }
      if (y + 1 < height) {
        const n = idx + width
        if (primaryMask[n] && !visited[n]) {
          visited[n] = 1
          if (comparedMask[n]) hitCompared = true
          queue[tail++] = n
        }
      }
    }

    if (!hitCompared) {
      missed += 1
    }
  }
  return missed
}

export function computeSegmentationComparisonMetrics(params: {
  readonly primarySeg: StudioSegmentationSummary
  readonly comparedSeg: StudioSegmentationSummary
  readonly primarySliceUnionMask?: Uint8Array | null
  readonly comparedSliceUnionMask?: Uint8Array | null
  readonly sliceWidth?: number
  readonly sliceHeight?: number
}): SegmentationComparisonMetrics {
  const primaryVolumeMl = params.primarySeg.segments.reduce(
    (acc, s) => acc + s.volumeMl,
    0,
  )
  const comparedVolumeMl = params.comparedSeg.segments.reduce(
    (acc, s) => acc + s.volumeMl,
    0,
  )
  const volumeDeltaMl =
    Math.round((comparedVolumeMl - primaryVolumeMl) * 1000) / 1000
  const oneVolumeEmptyOnly =
    (primaryVolumeMl > 0 && comparedVolumeMl === 0) ||
    (primaryVolumeMl === 0 && comparedVolumeMl > 0)

  const pMask = params.primarySliceUnionMask
  const cMask = params.comparedSliceUnionMask
  if (
    pMask &&
    cMask &&
    pMask.length === cMask.length &&
    params.sliceWidth &&
    params.sliceHeight &&
    pMask.length === params.sliceWidth * params.sliceHeight
  ) {
    let pCount = 0
    let cCount = 0
    let inter = 0
    for (let i = 0; i < pMask.length; i += 1) {
      const p = pMask[i] !== 0
      const c = cMask[i] !== 0
      if (p) pCount += 1
      if (c) cCount += 1
      if (p && c) inter += 1
    }
    const sliceBothEmpty = pCount === 0 && cCount === 0
    const unionDice = sliceBothEmpty
      ? oneVolumeEmptyOnly
        ? 0.0
        : null
      : Math.round(((2 * inter) / (pCount + cCount)) * 10000) / 10000
    const missedConnectedComponents = countMissedConnectedComponents2D(
      pMask,
      cMask,
      params.sliceWidth,
      params.sliceHeight,
    )
    return {
      comparedRef: params.comparedSeg.ref,
      comparedLabel: params.comparedSeg.name,
      unionDice,
      sliceBothEmpty,
      primaryVolumeMl,
      comparedVolumeMl,
      volumeDeltaMl,
      missedConnectedComponents,
      sliceMeasured: true,
    }
  }

  // Fallback when masks are still streaming: compute metadata-level volume delta & empty-detection estimate
  const primaryNonEmpty = params.primarySeg.segments.filter(
    (s) => s.voxelCount > 0,
  ).length
  const comparedNonEmpty = params.comparedSeg.segments.filter(
    (s) => s.voxelCount > 0,
  ).length
  return {
    comparedRef: params.comparedSeg.ref,
    comparedLabel: params.comparedSeg.name,
    unionDice: oneVolumeEmptyOnly ? 0 : null,
    sliceBothEmpty: false,
    primaryVolumeMl,
    comparedVolumeMl,
    volumeDeltaMl,
    missedConnectedComponents:
      comparedNonEmpty === 0 && primaryNonEmpty > 0
        ? primaryNonEmpty
        : null,
    sliceMeasured: false,
  }
}
