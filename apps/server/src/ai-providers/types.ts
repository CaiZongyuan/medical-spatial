import { type ChildProcess, spawn } from "node:child_process"
import type {
  AiComputeDevice,
  AiDatasetWeightCheck,
  AiModelConfig,
  AiPromptItem,
  AiProviderBackendId,
  AiProviderDescriptor,
  AlgorithmPredictionStatus,
  MaskBboxXYZHalfOpen,
  RegularGrid,
  VoxelDtype,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"

export interface AiDatasetRequirementSpec {
  readonly datasetId: string
  readonly datasetPrefix: string
  readonly taskId: number
}

export interface AiModelCatalogSpec {
  readonly id: string
  readonly category: "liver" | "thorax" | "abdomen" | "neuro" | "general"
  readonly organLabel: string
  readonly modality: string
  readonly defaultLabel: string
  readonly taskId: number
  readonly requiredDatasets: readonly AiDatasetRequirementSpec[]
  readonly outputs: readonly string[]
  readonly description: string
  readonly license: string
  readonly licenseUrl?: string
  readonly nonCommercial: boolean
  readonly estimatedSecondsGpu: number
  readonly estimatedSecondsCpu: number
  readonly vramRequiredMb: number
  readonly providerId: string
}

export const AI_MODEL_CATALOG: readonly AiModelCatalogSpec[] = [
  {
    id: "liver_vessels",
    category: "liver",
    organLabel: "肝脏 · 血管与肿瘤",
    modality: "CT",
    defaultLabel: "肝脏血管与病灶分割 (Dataset 008)",
    taskId: 8,
    requiredDatasets: [
      {
        datasetId: "Dataset008",
        datasetPrefix: "Dataset008_HepaticVessel",
        taskId: 8,
      },
    ],
    outputs: ["liver_vessels", "liver_tumor"],
    description: "检测门静脉/肝静脉血管树与肝脏占位病灶",
    license: "Apache-2.0",
    nonCommercial: false,
    estimatedSecondsGpu: 18,
    estimatedSecondsCpu: 110,
    vramRequiredMb: 4096,
    providerId: "uv-python",
  },
  {
    id: "liver_lesions",
    category: "liver",
    organLabel: "肝脏 · 病灶精检 (591)",
    modality: "CT",
    defaultLabel: "肝脏小病灶专检模型 (Dataset 591)",
    taskId: 591,
    requiredDatasets: [
      {
        datasetId: "Dataset591",
        datasetPrefix: "Dataset591_liver_lesions",
        taskId: 591,
      },
    ],
    outputs: ["liver_lesions"],
    description: "高灵敏度肝脏病灶专检模型（互补 Dataset 008 漏检与空预测病例）",
    license: "Apache-2.0",
    nonCommercial: false,
    estimatedSecondsGpu: 22,
    estimatedSecondsCpu: 130,
    vramRequiredMb: 4608,
    providerId: "uv-python",
  },
  {
    id: "liver_fast",
    category: "liver",
    organLabel: "肝脏 · 全肝与病灶",
    modality: "CT",
    defaultLabel: "全肝轮廓与血管病灶联合分割 (297+008)",
    taskId: 297,
    requiredDatasets: [
      {
        datasetId: "Dataset297",
        datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
        taskId: 297,
      },
      {
        datasetId: "Dataset008",
        datasetPrefix: "Dataset008_HepaticVessel",
        taskId: 8,
      },
    ],
    outputs: ["liver", "liver_vessels", "liver_tumor"],
    description: "联合提取肝脏整体轮廓、肝内血管与占位病灶",
    license: "Apache-2.0",
    nonCommercial: false,
    estimatedSecondsGpu: 28,
    estimatedSecondsCpu: 165,
    vramRequiredMb: 5120,
    providerId: "uv-python",
  },
  {
    id: "liver_segments",
    category: "liver",
    organLabel: "肝脏 · Couinaud 8 肝段",
    modality: "CT",
    defaultLabel: "Couinaud 8 肝段联合分割 (297+008+570)",
    taskId: 570,
    requiredDatasets: [
      {
        datasetId: "Dataset297",
        datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
        taskId: 297,
      },
      {
        datasetId: "Dataset008",
        datasetPrefix: "Dataset008_HepaticVessel",
        taskId: 8,
      },
      {
        datasetId: "Dataset570",
        datasetPrefix: "Dataset570_ct_liver_segments",
        taskId: 570,
      },
    ],
    outputs: [
      "liver",
      "liver_vessels",
      "liver_tumor",
      "liver_segment_1",
      "liver_segment_2",
      "liver_segment_3",
      "liver_segment_4",
      "liver_segment_5",
      "liver_segment_6",
      "liver_segment_7",
      "liver_segment_8",
    ],
    description: "全肝轮廓 + 血管病灶 + Couinaud S1–S8 八肝段自动划分",
    license: "Academic / Non-Commercial (Dataset 570)",
    nonCommercial: true,
    estimatedSecondsGpu: 45,
    estimatedSecondsCpu: 260,
    vramRequiredMb: 6144,
    providerId: "uv-python",
  },
  {
    id: "lung_nodules",
    category: "thorax",
    organLabel: "胸部 · 肺结节",
    modality: "CT",
    defaultLabel: "肺结节与肺实质检测 (Dataset 913)",
    taskId: 913,
    requiredDatasets: [
      {
        datasetId: "Dataset913",
        datasetPrefix: "Dataset913_lung_nodules",
        taskId: 913,
      },
    ],
    outputs: ["lung", "lung_nodules"],
    description: "胸部 CT 肺结节自动检出与 3D 定位",
    license: "Apache-2.0",
    nonCommercial: false,
    estimatedSecondsGpu: 24,
    estimatedSecondsCpu: 140,
    vramRequiredMb: 4608,
    providerId: "uv-python",
  },
  {
    id: "total_fast",
    category: "abdomen",
    organLabel: "全身 · 胸腹多器官",
    modality: "CT",
    defaultLabel: "胸腹多器官快速分割 (Dataset 297)",
    taskId: 297,
    requiredDatasets: [
      {
        datasetId: "Dataset297",
        datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
        taskId: 297,
      },
    ],
    outputs: [
      "liver",
      "spleen",
      "kidney_left",
      "kidney_right",
      "pancreas",
      "aorta",
      "stomach",
    ],
    description: "3mm 快速提取肝、脾、双肾、胰腺、主动脉与胃部轮廓",
    license: "Apache-2.0",
    nonCommercial: false,
    estimatedSecondsGpu: 14,
    estimatedSecondsCpu: 75,
    vramRequiredMb: 4096,
    providerId: "uv-python",
  },
  {
    id: "fsl_bet",
    category: "neuro",
    organLabel: "脑部 · MRI 脑提取 (FSL BET)",
    modality: "MR",
    defaultLabel: "FSL BET 脑组织提取 (外部非商业 CLI)",
    taskId: 0,
    requiredDatasets: [],
    outputs: ["brain"],
    description:
      "调用用户自行安装的外部 FSL BET（Linux/macOS 或 Windows WSL2）提取 3D T1 MRI 脑掩膜，经全卷格网校验后作为待审候选进入 Core",
    license: "FSL Academic / Non-Commercial License (External User-Installed Binary — Not Bundled)",
    nonCommercial: true,
    estimatedSecondsGpu: 8,
    estimatedSecondsCpu: 8,
    vramRequiredMb: 0,
    providerId: "external-cli",
  },
] as const

export const AI_BACKEND_DEFAULTS: ReadonlyArray<{
  readonly id: AiProviderBackendId
  readonly defaultLabel: string
  readonly providerId: string
  readonly supportsPrompts: boolean
  readonly licenseBoundary: string
}> = [
  {
    id: "totalsegmentator",
    defaultLabel: "本机深度学习引擎 (GPU/CPU)",
    providerId: "uv-python",
    supportsPrompts: false,
    licenseBoundary: "Apache-2.0 / Academic (Dataset 570)",
  },
  {
    id: "heuristic-smoke",
    defaultLabel: "快速烟测引擎 (零 GPU)",
    providerId: "uv-python",
    supportsPrompts: false,
    licenseBoundary: "Built-in deterministic smoke predictor",
  },
  {
    id: "http",
    defaultLabel: "远程 HTTP 推理服务",
    providerId: "http-inference",
    supportsPrompts: false,
    licenseBoundary: "Allowlist-governed external HTTP endpoint",
  },
  {
    id: "external-cli",
    defaultLabel: "外部非商业 CLI 工具 (FSL 隔离边界)",
    providerId: "external-cli",
    supportsPrompts: false,
    licenseBoundary: "Non-commercial external binary only (never bundled)",
  },
  {
    id: "interactive-prompt",
    defaultLabel: "交互式 3D 提示分割 (nnInteractive 预留)",
    providerId: "interactive-prompt",
    supportsPrompts: true,
    licenseBoundary: "ROI-bounded patient-LPS prompt adapter",
  },
]

export interface AiProviderAvailability {
  readonly descriptor: AiProviderDescriptor
  readonly torchInstalled?: boolean
  readonly totalsegmentatorInstalled?: boolean
  readonly cudaAvailable?: boolean
  readonly gpuName?: string | null
  readonly freeVramMb?: number | null
  readonly totalVramMb?: number | null
  readonly installAiHint?: string
  readonly configuredToolIds?: readonly string[]
  readonly datasetChecksByModelId?: Readonly<
    Record<string, readonly AiDatasetWeightCheck[]>
  >
}

export interface AiProviderPredictedMask {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly empty: boolean
  readonly voxelCount: number
  readonly maskFilePath: string | null
  readonly fileName: string | null
  readonly sha256: string | null
  readonly byteLength: number
  readonly dimensionsXYZ: readonly [number, number, number]
  readonly offsetIjk: readonly [number, number, number]
}

export interface AiProviderSegmentationRequest {
  readonly modelSpec: AiModelCatalogSpec
  readonly backend: AiProviderBackendId
  readonly device: AiComputeDevice
  readonly fallbackToCpu: boolean
  readonly config: AiModelConfig
  readonly volumePath: string
  readonly regularGrid: RegularGrid
  readonly volumeDtype: VoxelDtype
  readonly rescaleSlope?: number
  readonly rescaleIntercept?: number
  readonly sliceRescale?: ReadonlyArray<{
    readonly zIndex: number
    readonly slope: number
    readonly intercept: number
  }>
  readonly authorizedRoiIjk?: MaskBboxXYZHalfOpen
  readonly prompts?: readonly AiPromptItem[]
  readonly stagingDir: string
  readonly signal: AbortSignal
  readonly reportProgress: (progress: {
    percent: number
    phase: string
    message?: string
  }) => void
}

export interface AiProviderSegmentationResult {
  readonly algorithmName: string
  readonly modelId: string
  readonly modelVersion: string
  readonly weightsSha256?: string
  readonly deviceUsed: string
  readonly fellBackToCpu: boolean
  readonly durationMs: number
  readonly predictionStatus: AlgorithmPredictionStatus
  readonly segments: readonly AiProviderPredictedMask[]
  readonly parameters?: Record<string, unknown>
}

export interface AiProviderPrepareWeightsRequest {
  readonly modelSpec: AiModelCatalogSpec
  readonly verifyOnly: boolean
  readonly config: AiModelConfig
  readonly signal: AbortSignal
  readonly reportProgress: (progress: {
    percent: number
    phase: string
    message?: string
  }) => void
}

export interface AiProviderPrepareWeightsResult {
  readonly modelId: string
  readonly ready: boolean
  readonly weightsSha256: string | null
  readonly datasets: readonly AiDatasetWeightCheck[]
}

export interface AiModelProviderAdapter {
  readonly id: string
  readonly kind: "uv-python" | "http" | "external-cli" | "interactive-prompt"
  readonly displayName: string
  readonly supportsPrompts: boolean
  readonly supportedBackends: readonly AiProviderBackendId[]
  inspectAvailability(config: AiModelConfig): Promise<AiProviderAvailability>
  prepareWeights?(
    request: AiProviderPrepareWeightsRequest,
  ): Promise<AiProviderPrepareWeightsResult>
  runSegmentation(
    request: AiProviderSegmentationRequest,
  ): Promise<AiProviderSegmentationResult>
  close?(): void | Promise<void>
}

// --- Process-Tree Termination Helper (Windows taskkill /T /F & POSIX process-group SIGKILL) ---

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.signalCode !== null) {
    return
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      })
      killer.unref()
      return
    } catch {
      // fall through to direct kill
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL")
      return
    } catch {
      // fall through if child was not spawned as process-group leader
    }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // ignore already-exited child
  }
}

// --- GPU Concurrency Mutex (1-slot default, isolated from 2D interactive pool) ---

interface GpuWaiter {
  readonly resolve: () => void
  readonly reject: (err: Error) => void
  readonly cleanup: () => void
}

export class GpuConcurrencyMutex {
  private active = 0
  private currentLimit = 1
  private readonly queue: GpuWaiter[] = []

  get activeCount(): number {
    return this.active
  }

  get queuedCount(): number {
    return this.queue.length
  }

  get limit(): number {
    return this.currentLimit
  }

  setLimit(concurrencyLimit: number): void {
    const nextLimit = Math.max(1, Math.min(4, Math.trunc(concurrencyLimit || 1)))
    this.currentLimit = nextLimit
    this.drain()
  }

  async acquire(
    concurrencyLimit: number,
    options?: {
      signal?: AbortSignal
      onQueued?: (position: number) => void
    },
  ): Promise<() => void> {
    this.setLimit(concurrencyLimit)
    if (options?.signal?.aborted) {
      throw new CoreStoreError(
        "CANCELLED",
        "AI segmentation job was cancelled while awaiting GPU slot.",
        { retryable: false },
      )
    }

    if (this.active < this.currentLimit) {
      this.active += 1
      return this.makeReleaser()
    }

    const position = this.queue.length + 1
    options?.onQueued?.(position)

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter)
        if (idx !== -1) {
          this.queue.splice(idx, 1)
        }
        reject(
          new CoreStoreError(
            "CANCELLED",
            "AI segmentation job was cancelled while queued for GPU slot.",
            { retryable: false },
          ),
        )
      }
      const waiter: GpuWaiter = {
        resolve: () => {
          waiter.cleanup()
          resolve()
        },
        reject: (err) => {
          waiter.cleanup()
          reject(err)
        },
        cleanup: () => {
          options?.signal?.removeEventListener("abort", onAbort)
        },
      }
      options?.signal?.addEventListener("abort", onAbort, { once: true })
      this.queue.push(waiter)
    })

    return this.makeReleaser()
  }

  private drain(): void {
    while (this.active < this.currentLimit && this.queue.length > 0) {
      const next = this.queue.shift()!
      this.active += 1
      next.resolve()
    }
  }

  private makeReleaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.drain()
    }
  }
}
