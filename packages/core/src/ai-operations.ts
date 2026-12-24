import {
  AI_CONFIGURE_MODELS_OP_ID,
  AI_LIST_MODELS_OP_ID,
  AI_PLATFORM_VERSION,
  AI_PREPARE_WEIGHTS_OP_ID,
  AI_RUN_SEGMENTATION_OP_ID,
  type AiBackendOption,
  type AiConfigureModelsInput,
  AiConfigureModelsInputSchema,
  type AiConfigureModelsOutput,
  AiConfigureModelsOutputSchema,
  type AiListModelsInput,
  AiListModelsInputSchema,
  type AiListModelsOutput,
  AiListModelsOutputSchema,
  type AiModelCatalogEntry,
  type AiModelConfig,
  type AiPrepareWeightsInput,
  AiPrepareWeightsInputSchema,
  type AiPrepareWeightsOutput,
  AiPrepareWeightsOutputSchema,
  type AiProviderDescriptor,
  type AiRunSegmentationInput,
  AiRunSegmentationInputSchema,
  type AiRunSegmentationOutput,
  AiRunSegmentationOutputSchema,
  type AiRuntimeSummary,
  type AuthPrincipal,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"
import type {
  OperationExecutionContext,
  OperationRegistry,
} from "./operation-registry.js"
import type { WorkspaceStore } from "./store.js"

// --- Decoupled AI Platform Runtime Port (implemented by apps/server/src/ai-providers/) ---

export interface AiPlatformInspectResult {
  readonly runtime: AiRuntimeSummary
  readonly backends: readonly AiBackendOption[]
  readonly providers: readonly AiProviderDescriptor[]
  readonly models: readonly AiModelCatalogEntry[]
}

export interface AiPlatformPrepareWeightsRequest {
  readonly workspaceId: string
  readonly config: AiModelConfig
  readonly input: AiPrepareWeightsInput
  readonly principal: AuthPrincipal
  readonly signal: AbortSignal
  readonly reportProgress: OperationExecutionContext["reportProgress"]
}

export interface AiPlatformRunSegmentationRequest {
  readonly workspaceId: string
  readonly projectId: string
  readonly config: AiModelConfig
  readonly input: AiRunSegmentationInput
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly jobId: string | null
  readonly signal: AbortSignal
  readonly reportProgress: OperationExecutionContext["reportProgress"]
}

export interface AiPlatformRuntimeAdapter {
  inspectModels(params: {
    readonly workspaceId: string
    readonly config: AiModelConfig
    readonly includeDisabled: boolean
  }): Promise<AiPlatformInspectResult>
  prepareWeights(
    request: AiPlatformPrepareWeightsRequest,
  ): Promise<AiPrepareWeightsOutput>
  runSegmentation(
    request: AiPlatformRunSegmentationRequest,
  ): Promise<AiRunSegmentationOutput>
}

export interface AiOperationsOptions {
  readonly aiRuntimeAdapter?: AiPlatformRuntimeAdapter
  readonly now?: () => string
}

// --- Built-in Safe Fallback Metadata (used in pure-Core environments without server adapter) ---

const FALLBACK_CATALOG_SPECS = [
  {
    id: "liver_vessels",
    category: "liver" as const,
    organLabel: "肝脏 · 血管与肿瘤",
    modality: "CT",
    defaultLabel: "肝脏血管与病灶分割 (Dataset 008)",
    taskId: 8,
    requiredDatasets: [
      {
        datasetId: "Dataset008",
        datasetPrefix: "Dataset008_HepaticVessel",
        taskId: 8,
        ready: false,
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
    category: "liver" as const,
    organLabel: "肝脏 · 病灶精检 (591)",
    modality: "CT",
    defaultLabel: "肝脏小病灶专检模型 (Dataset 591)",
    taskId: 591,
    requiredDatasets: [
      {
        datasetId: "Dataset591",
        datasetPrefix: "Dataset591_liver_lesions",
        taskId: 591,
        ready: false,
      },
    ],
    outputs: ["liver_lesions"],
    description: "高灵敏度肝脏病灶专检模型（互补 008 漏检与空预测病例）",
    license: "Apache-2.0",
    nonCommercial: false,
    estimatedSecondsGpu: 22,
    estimatedSecondsCpu: 130,
    vramRequiredMb: 4608,
    providerId: "uv-python",
  },
  {
    id: "liver_fast",
    category: "liver" as const,
    organLabel: "肝脏 · 全肝与病灶",
    modality: "CT",
    defaultLabel: "全肝轮廓与血管病灶联合分割 (297+008)",
    taskId: 297,
    requiredDatasets: [
      {
        datasetId: "Dataset297",
        datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
        taskId: 297,
        ready: false,
      },
      {
        datasetId: "Dataset008",
        datasetPrefix: "Dataset008_HepaticVessel",
        taskId: 8,
        ready: false,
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
    category: "liver" as const,
    organLabel: "肝脏 · Couinaud 8 肝段",
    modality: "CT",
    defaultLabel: "Couinaud 8 肝段联合分割 (297+008+570)",
    taskId: 570,
    requiredDatasets: [
      {
        datasetId: "Dataset297",
        datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
        taskId: 297,
        ready: false,
      },
      {
        datasetId: "Dataset008",
        datasetPrefix: "Dataset008_HepaticVessel",
        taskId: 8,
        ready: false,
      },
      {
        datasetId: "Dataset570",
        datasetPrefix: "Dataset570_ct_liver_segments",
        taskId: 570,
        ready: false,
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
    description: "全肝轮廓 + 血管病灶 + Couinaud S1–S8 肝段划分",
    license: "Academic / Non-Commercial (Dataset 570)",
    nonCommercial: true,
    estimatedSecondsGpu: 45,
    estimatedSecondsCpu: 260,
    vramRequiredMb: 6144,
    providerId: "uv-python",
  },
  {
    id: "lung_nodules",
    category: "thorax" as const,
    organLabel: "胸部 · 肺结节",
    modality: "CT",
    defaultLabel: "肺结节与肺实质检测 (Dataset 913)",
    taskId: 913,
    requiredDatasets: [
      {
        datasetId: "Dataset913",
        datasetPrefix: "Dataset913_lung_nodules",
        taskId: 913,
        ready: false,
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
    category: "abdomen" as const,
    organLabel: "全身 · 胸腹多器官",
    modality: "CT",
    defaultLabel: "胸腹多器官快速分割 (Dataset 297)",
    taskId: 297,
    requiredDatasets: [
      {
        datasetId: "Dataset297",
        datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
        taskId: 297,
        ready: false,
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
] as const

function buildFallbackInspect(
  config: AiModelConfig,
  includeDisabled: boolean,
): AiPlatformInspectResult {
  const models: AiModelCatalogEntry[] = FALLBACK_CATALOG_SPECS.map((spec) => {
    const preset = config.modelPresets[spec.id]
    const displayName = preset?.displayName || spec.defaultLabel
    return {
      id: spec.id,
      category: spec.category,
      organLabel: spec.organLabel,
      modality: spec.modality,
      label: displayName,
      displayName,
      defaultLabel: spec.defaultLabel,
      customAlias: preset?.displayName ?? "",
      customNote: preset?.note ?? "",
      enabled: preset?.enabled !== false,
      isDefault: config.defaultModelId === spec.id,
      taskId: spec.taskId,
      requiredDatasets: spec.requiredDatasets.map((d) => ({ ...d, sha256: null })),
      outputs: [...spec.outputs],
      description: preset?.note || spec.description,
      license: spec.license,
      nonCommercial: spec.nonCommercial,
      estimatedSecondsGpu: spec.estimatedSecondsGpu,
      estimatedSecondsCpu: spec.estimatedSecondsCpu,
      vramRequiredMb: spec.vramRequiredMb,
      weightsReady: false,
      runtimeReady: false,
      providerId: spec.providerId,
    }
  }).filter((m) => includeDisabled || m.enabled)

  const backends: AiBackendOption[] = [
    {
      id: "totalsegmentator",
      label: config.backendLabels.totalsegmentator || "本机深度学习引擎 (GPU/CPU)",
      defaultLabel: "本机深度学习引擎 (GPU/CPU)",
      customLabel: config.backendLabels.totalsegmentator ?? "",
      available: false,
      supportsPrompts: false,
      licenseBoundary: "Apache-2.0 / Academic (Dataset 570)",
    },
    {
      id: "heuristic-smoke",
      label: config.backendLabels["heuristic-smoke"] || "快速烟测引擎 (零 GPU)",
      defaultLabel: "快速烟测引擎 (零 GPU)",
      customLabel: config.backendLabels["heuristic-smoke"] ?? "",
      available: true,
      supportsPrompts: false,
      licenseBoundary: "Built-in deterministic smoke predictor",
    },
    {
      id: "http",
      label: config.backendLabels.http || "远程 HTTP 推理服务",
      defaultLabel: "远程 HTTP 推理服务",
      customLabel: config.backendLabels.http ?? "",
      available: Boolean(config.modelEndpoint),
      supportsPrompts: false,
      licenseBoundary: "External HTTP endpoint (allowlist-governed)",
    },
  ]

  const providers: AiProviderDescriptor[] = [
    {
      id: "uv-python",
      kind: "uv-python",
      displayName: "Managed uv Python AI Provider",
      available: true,
      supportsPrompts: false,
      bundled: false,
      licenseBoundary: "Apache-2.0 / Dataset-specific",
      supportedBackends: ["totalsegmentator", "heuristic-smoke"],
    },
    {
      id: "http-inference",
      kind: "http",
      displayName: "HTTP / Triton / ONNX Inference Provider",
      available: Boolean(config.modelEndpoint),
      supportsPrompts: false,
      bundled: false,
      licenseBoundary: "External remote inference boundary",
      supportedBackends: ["http"],
    },
    {
      id: "external-cli",
      kind: "external-cli",
      displayName: "External CLI Provider (FSL BET/FLIRT Boundary)",
      available: false,
      supportsPrompts: false,
      bundled: false,
      licenseBoundary: "Non-commercial external binary only (never bundled)",
      supportedBackends: ["external-cli"],
    },
    {
      id: "interactive-prompt",
      kind: "interactive-prompt",
      displayName: "Interactive Prompt 3D Provider (nnInteractive Boundary)",
      available: false,
      supportsPrompts: true,
      bundled: false,
      licenseBoundary: "Reserved ROI-bounded patient-LPS prompt adapter",
      supportedBackends: ["interactive-prompt"],
    },
  ]

  return {
    runtime: {
      torchInstalled: false,
      totalsegmentatorInstalled: false,
      cudaAvailable: false,
      gpuName: null,
      freeVramMb: null,
      totalVramMb: null,
      gpuConcurrencyLimit: config.gpuConcurrencyLimit,
      activeGpuJobs: 0,
      queuedGpuJobs: 0,
      installAiHint: "uv sync --directory engine/spatial --extra ai",
    },
    backends,
    providers,
    models,
  }
}

function isAiWorkerChildPrincipal(principal: AuthPrincipal): boolean {
  return (
    principal.actorId.startsWith("ai-worker-child-") ||
    principal.actorId.startsWith("uv-study-segment-")
  )
}

function assertUnscopedWorkspaceAiAdmin(
  principal: AuthPrincipal,
  operationId: string,
): void {
  if (isAiWorkerChildPrincipal(principal)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `AI worker child principal "${principal.actorId}" is not authorized to invoke "${operationId}".`,
      {
        details: {
          reason: "AI_CHILD_PRINCIPAL_FORBIDDEN",
          operationId,
        },
      },
    )
  }
  if (
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment-grant-scoped principal "${principal.actorId}" is not authorized to invoke "${operationId}".`,
      {
        details: {
          reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
          operationId,
          grantId: principal.commentGrantId.trim(),
        },
      },
    )
  }
  if (Array.isArray(principal.allowedSegments)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Segment-restricted principal "${principal.actorId}" is not authorized to invoke "${operationId}".`,
      {
        details: {
          reason: "SEGMENT_RESTRICTED_PRINCIPAL_FORBIDDEN",
          operationId,
        },
      },
    )
  }
}

export function registerBuiltinAiOperations(
  registry: OperationRegistry,
  options?: AiOperationsOptions,
): OperationRegistry {
  // 1. ai.listModels (sync read)
  registry.register<AiListModelsInput, AiListModelsOutput>({
    id: AI_LIST_MODELS_OP_ID,
    version: AI_PLATFORM_VERSION,
    description:
      "Lists specialized medical AI models, composite dataset weight verification status (including Dataset 591 liver_lesions), license metadata, live GPU/VRAM runtime summary, and sanitized workspace model configuration (zero local paths).",
    inputSchema: AiListModelsInputSchema,
    outputSchema: AiListModelsOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: false,
    async execute(input, ctx) {
      const config = ctx.store.getAiModelConfig(input.configKey)
      const inspected = options?.aiRuntimeAdapter
        ? await options.aiRuntimeAdapter.inspectModels({
            workspaceId: ctx.workspaceId,
            config,
            includeDisabled: input.includeDisabled,
          })
        : buildFallbackInspect(config, input.includeDisabled)

      return AiListModelsOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        config,
        runtime: inspected.runtime,
        backends: [...inspected.backends],
        providers: [...inspected.providers],
        models: [...inspected.models],
      })
    },
  })

  // 2. ai.configureModels (sync workspace config write)
  registry.register<AiConfigureModelsInput, AiConfigureModelsOutput>({
    id: AI_CONFIGURE_MODELS_OP_ID,
    version: AI_PLATFORM_VERSION,
    description:
      "Updates workspace-scoped AI model configuration (defaultModelId, backend, device, gpuConcurrencyLimit 1..4, autoReconstruct3d, sanitized modelEndpoint, hospital displayName presets, and backend labels) persisted in SQLite v12 ai_model_configs without storing local filesystem paths.",
    inputSchema: AiConfigureModelsInputSchema,
    outputSchema: AiConfigureModelsOutputSchema,
    mode: "sync",
    effect: "workspace-admin",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: false,
    dedupScope: "workspace",
    assertAuthorized: ({ principal }) => {
      assertUnscopedWorkspaceAiAdmin(principal, AI_CONFIGURE_MODELS_OP_ID)
    },
    async execute(input, ctx) {
      const updatedConfig = ctx.store.upsertAiModelConfig({
        configKey: input.configKey,
        ...(input.defaultModelId !== undefined
          ? { defaultModelId: input.defaultModelId }
          : {}),
        ...(input.backend !== undefined ? { backend: input.backend } : {}),
        ...(input.device !== undefined ? { device: input.device } : {}),
        ...(input.gpuConcurrencyLimit !== undefined
          ? { gpuConcurrencyLimit: input.gpuConcurrencyLimit }
          : {}),
        ...(input.autoReconstruct3d !== undefined
          ? { autoReconstruct3d: input.autoReconstruct3d }
          : {}),
        ...(input.modelEndpoint !== undefined
          ? { modelEndpoint: input.modelEndpoint }
          : {}),
        ...(input.modelPresets !== undefined
          ? { modelPresets: input.modelPresets }
          : {}),
        ...(input.backendLabels !== undefined
          ? { backendLabels: input.backendLabels }
          : {}),
        updatedBy: ctx.principal.actorId,
      })

      const inspected = options?.aiRuntimeAdapter
        ? await options.aiRuntimeAdapter.inspectModels({
            workspaceId: ctx.workspaceId,
            config: updatedConfig,
            includeDisabled: true,
          })
        : buildFallbackInspect(updatedConfig, true)

      return AiConfigureModelsOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        config: updatedConfig,
        runtime: inspected.runtime,
        backends: [...inspected.backends],
        providers: [...inspected.providers],
        models: [...inspected.models],
      })
    },
  })

  // 3. ai.prepareWeights (async workspace-scoped persistent Core job)
  registry.register<AiPrepareWeightsInput, AiPrepareWeightsOutput>({
    id: AI_PREPARE_WEIGHTS_OP_ID,
    version: AI_PLATFORM_VERSION,
    description:
      "Prepares and SHA-256 verifies all required dataset weights for a specialized AI model (including composite multi-dataset models) as a cancellable persistent Core job with per-model download mutex and SSE progress.",
    inputSchema: AiPrepareWeightsInputSchema,
    outputSchema: AiPrepareWeightsOutputSchema,
    mode: "job",
    effect: "workspace-admin",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: false,
    dedupScope: "workspace",
    bypassJobScheduler: true,
    assertAuthorized: ({ principal }) => {
      assertUnscopedWorkspaceAiAdmin(principal, AI_PREPARE_WEIGHTS_OP_ID)
    },
    async execute(input, ctx) {
      if (!options?.aiRuntimeAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "AI platform runtime adapter is not configured for ai.prepareWeights.",
          { retryable: true },
        )
      }
      const config = ctx.store.getAiModelConfig(input.configKey)
      const result = await options.aiRuntimeAdapter.prepareWeights({
        workspaceId: ctx.workspaceId,
        config,
        input,
        principal: ctx.principal,
        signal: ctx.signal,
        reportProgress: ctx.reportProgress,
      })
      return AiPrepareWeightsOutputSchema.parse(result)
    },
  })

  // 4. ai.runSegmentation (async project-scoped persistent Core job)
  registry.register<AiRunSegmentationInput, AiRunSegmentationOutput>({
    id: AI_RUN_SEGMENTATION_OP_ID,
    version: AI_PLATFORM_VERSION,
    description:
      "Runs a Core-governed specialized medical AI segmentation job on a pinned project volume using GPU concurrency mutex, process-tree cancellation, CUDA OOM LIMIT_EXCEEDED detection (with optional CPU fallback), atomic algorithm.submitResult publishing (supporting legal 0-voxel empty predictions), optional 3D reconstruction, and optional ResearchRun linkage.",
    inputSchema: AiRunSegmentationInputSchema,
    outputSchema: AiRunSegmentationOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.PROJECT_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    bypassJobScheduler: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (isAiWorkerChildPrincipal(principal)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          "AI worker child tokens cannot recursively launch ai.runSegmentation.",
          { details: { reason: "RECURSIVE_AI_EXECUTION_FORBIDDEN" } },
        )
      }
      if (
        typeof principal.commentGrantId === "string" &&
        principal.commentGrantId.trim().length > 0
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment-grant-scoped principal "${principal.actorId}" cannot launch full-project ai.runSegmentation.`,
          {
            details: {
              reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
              operationId: AI_RUN_SEGMENTATION_OP_ID,
              grantId: principal.commentGrantId.trim(),
            },
          },
        )
      }
      if (Array.isArray(principal.allowedSegments)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Segment-restricted principal "${principal.actorId}" cannot launch full-project ai.runSegmentation.`,
          {
            details: {
              reason: "SEGMENT_RESTRICTED_PRINCIPAL_FORBIDDEN",
              operationId: AI_RUN_SEGMENTATION_OP_ID,
            },
          },
        )
      }
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        volume?: { id?: unknown; revision?: unknown }
        draftId?: unknown
        runId?: unknown
      }

      if (body.volume && typeof body.volume.id === "string" && body.volume.id.trim()) {
        const volArt = store.getArtifact(body.volume.id.trim())
        if (volArt && volArt.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Volume "${body.volume.id}" does not belong to project "${projectId}".`,
            { details: { projectId, artifactId: body.volume.id } },
          )
        }
      }

      if (typeof body.draftId === "string" && body.draftId.trim()) {
        const draft = store.getDraft(body.draftId.trim())
        if (draft && draft.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Draft "${body.draftId}" does not belong to project "${projectId}".`,
            { details: { projectId, draftId: body.draftId } },
          )
        }
      }

      if (typeof body.runId === "string" && body.runId.trim()) {
        const run = store.getResearchRun(body.runId.trim())
        if (run && run.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Research run "${body.runId}" does not belong to project "${projectId}".`,
            { details: { projectId, runId: body.runId } },
          )
        }
      }
    },
    validateBeforeEnqueue: (input, { store, projectId }) => {
      if (!projectId) return
      const volRev = store.getRevision(input.volume)
      if (!volRev) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Volume revision ${input.volume.id}@${input.volume.revision} does not exist.`,
          {
            details: {
              artifactId: input.volume.id,
              revision: input.volume.revision,
            },
          },
        )
      }
      if (volRev.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Volume ${input.volume.id}@${input.volume.revision} does not belong to project "${projectId}".`,
          { details: { projectId, artifactId: input.volume.id } },
        )
      }
      if (volRev.kind !== "volume") {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Artifact ${input.volume.id}@${input.volume.revision} has kind "${volRev.kind}", expected "volume".`,
        )
      }
    },
    async execute(input, ctx) {
      if (!options?.aiRuntimeAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "AI platform runtime adapter is not configured for ai.runSegmentation.",
          { retryable: true },
        )
      }
      const projectId = ctx.projectId!
      const config = ctx.store.getAiModelConfig(input.configKey)
      const result = await options.aiRuntimeAdapter.runSegmentation({
        workspaceId: ctx.workspaceId,
        projectId,
        config,
        input,
        principal: ctx.principal,
        store: ctx.store,
        jobId: ctx.jobId,
        signal: ctx.signal,
        reportProgress: ctx.reportProgress,
      })
      return AiRunSegmentationOutputSchema.parse(result)
    },
  })

  return registry
}
