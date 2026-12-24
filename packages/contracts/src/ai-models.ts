import { z } from "zod"
import {
  AlgorithmPredictionStatusSchema,
  CoreMeasuredSegmentSummarySchema,
} from "./algorithm-gateway.js"
import { Sha256HexSchema } from "./dicom-decode.js"
import { MaskBboxXYZHalfOpenSchema } from "./mask-checkpoint.js"
import { containsLocalFilesystemPath } from "./paths.js"
import { ScenePlaneSchema } from "./scene.js"
import { ArtifactRefSchema, SCHEMA_VERSION, Vec3Schema } from "./spatial.js"
import { SafeIdSchema, SafePublicTextSchema } from "./store.js"

// --- Constants (Phase 2 / B5 Specialized Medical AI Platform) ---

export const AI_PLATFORM_VERSION = "1.0.0" as const
export const AI_LIST_MODELS_OP_ID = "ai.listModels" as const
export const AI_CONFIGURE_MODELS_OP_ID = "ai.configureModels" as const
export const AI_PREPARE_WEIGHTS_OP_ID = "ai.prepareWeights" as const
export const AI_RUN_SEGMENTATION_OP_ID = "ai.runSegmentation" as const
export const DEFAULT_AI_CONFIG_KEY = "default" as const
export const MAX_AI_GPU_CONCURRENCY = 4

export const AiProviderBackendIdSchema = z.enum([
  "totalsegmentator",
  "heuristic-smoke",
  "http",
  "external-cli",
  "interactive-prompt",
])
export type AiProviderBackendId = z.infer<typeof AiProviderBackendIdSchema>

export const AiComputeDeviceSchema = z.enum(["auto", "gpu", "cpu"])
export type AiComputeDevice = z.infer<typeof AiComputeDeviceSchema>

export const AiSegmentationResultModeSchema = z.enum([
  "derived-segmentation-set",
  "derived-segmentation",
  "local-mask-draft",
])
export type AiSegmentationResultMode = z.infer<
  typeof AiSegmentationResultModeSchema
>

const HTTP_URL_RE =
  /^https?:\/\/(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?(?:\/[^\s]*)?$/

export function isValidPublicAiModelEndpoint(raw: string): boolean {
  if (raw === "") return true
  if (containsLocalFilesystemPath(raw)) return false
  if (!HTTP_URL_RE.test(raw)) return false
  const authority = raw.replace(/^https?:\/\//i, "").split("/")[0] ?? ""
  const portMatch = /:(\d+)$/.exec(authority)
  if (portMatch) {
    const port = Number(portMatch[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  }
  return true
}

export const SafeAiModelEndpointSchema = z
  .string()
  .max(512)
  .refine(isValidPublicAiModelEndpoint, {
    message:
      "modelEndpoint must be empty or an http(s) URL without local filesystem paths.",
  })

// --- Interactive Prompt Schemas (reserved for future nnInteractive / InteractivePromptAiProviderAdapter) ---

export const AiPromptPolaritySchema = z.enum(["positive", "negative"])
export type AiPromptPolarity = z.infer<typeof AiPromptPolaritySchema>

export const AiPointPromptItemSchema = z.looseObject({
  kind: z.literal("point"),
  polarity: AiPromptPolaritySchema,
  pointLPS: Vec3Schema.describe("3D patient-LPS prompt coordinate in mm."),
  label: SafePublicTextSchema.max(128).optional(),
})
export type AiPointPromptItem = z.infer<typeof AiPointPromptItemSchema>

export const AiBoxPromptItemSchema = z.looseObject({
  kind: z.literal("box"),
  polarity: AiPromptPolaritySchema,
  minLPS: Vec3Schema.describe("Minimum corner of patient-LPS prompt box in mm."),
  maxLPS: Vec3Schema.describe("Maximum corner of patient-LPS prompt box in mm."),
  label: SafePublicTextSchema.max(128).optional(),
})
export type AiBoxPromptItem = z.infer<typeof AiBoxPromptItemSchema>

export const AiScribblePromptItemSchema = z.looseObject({
  kind: z.literal("scribble"),
  polarity: AiPromptPolaritySchema,
  pointsLPS: z
    .array(Vec3Schema)
    .min(2)
    .max(512)
    .describe("Ordered patient-LPS scribble polyline vertices in mm."),
  plane: ScenePlaneSchema.optional(),
  sliceIndex: z.number().int().nonnegative().optional(),
  label: SafePublicTextSchema.max(128).optional(),
})
export type AiScribblePromptItem = z.infer<typeof AiScribblePromptItemSchema>

export const AiPromptItemSchema = z.discriminatedUnion("kind", [
  AiPointPromptItemSchema,
  AiBoxPromptItemSchema,
  AiScribblePromptItemSchema,
])
export type AiPromptItem = z.infer<typeof AiPromptItemSchema>

// --- Persisted SQLite v12 Workspace AI Config (Zero Local Path Columns) ---

export const AiModelPresetSchema = z.looseObject({
  displayName: SafePublicTextSchema.max(80).optional(),
  enabled: z.boolean().optional(),
  note: SafePublicTextSchema.max(200).optional(),
})
export type AiModelPreset = z.infer<typeof AiModelPresetSchema>

export const AiModelConfigSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  configKey: SafeIdSchema.default(DEFAULT_AI_CONFIG_KEY),
  defaultModelId: SafeIdSchema,
  backend: AiProviderBackendIdSchema,
  device: AiComputeDeviceSchema,
  gpuConcurrencyLimit: z.number().int().min(1).max(MAX_AI_GPU_CONCURRENCY),
  autoReconstruct3d: z.boolean(),
  modelEndpoint: SafeAiModelEndpointSchema,
  modelPresets: z.record(SafeIdSchema, AiModelPresetSchema),
  backendLabels: z.record(SafeIdSchema, SafePublicTextSchema.max(80)),
  updatedBy: SafeIdSchema.nullable(),
  updatedAt: z.iso.datetime(),
})
export type AiModelConfig = z.infer<typeof AiModelConfigSchema>

export const AiDatasetWeightCheckSchema = z.looseObject({
  datasetId: SafeIdSchema,
  datasetPrefix: SafePublicTextSchema.max(128),
  taskId: z.number().int().nonnegative(),
  ready: z.boolean(),
  sha256: Sha256HexSchema.nullable().optional(),
})
export type AiDatasetWeightCheck = z.infer<typeof AiDatasetWeightCheckSchema>

export const AiModelCatalogEntrySchema = z.looseObject({
  id: SafeIdSchema,
  category: z.enum(["liver", "thorax", "abdomen", "neuro", "general"]),
  organLabel: SafePublicTextSchema.max(80),
  modality: SafePublicTextSchema.max(32),
  label: SafePublicTextSchema.max(128),
  displayName: SafePublicTextSchema.max(128),
  defaultLabel: SafePublicTextSchema.max(128),
  customAlias: z
    .string()
    .max(80)
    .refine((v) => !containsLocalFilesystemPath(v), {
      message: "customAlias must not contain local filesystem paths.",
    }),
  customNote: z
    .string()
    .max(200)
    .refine((v) => !containsLocalFilesystemPath(v), {
      message: "customNote must not contain local filesystem paths.",
    }),
  enabled: z.boolean(),
  isDefault: z.boolean(),
  taskId: z.number().int().nonnegative(),
  requiredDatasets: z.array(AiDatasetWeightCheckSchema),
  outputs: z.array(SafePublicTextSchema.max(80)),
  description: SafePublicTextSchema.max(320),
  license: SafePublicTextSchema.max(128),
  licenseUrl: SafeAiModelEndpointSchema.optional(),
  nonCommercial: z.boolean().default(false),
  estimatedSecondsGpu: z.number().finite().nonnegative().optional(),
  estimatedSecondsCpu: z.number().finite().nonnegative().optional(),
  vramRequiredMb: z.number().int().nonnegative().optional(),
  weightsReady: z.boolean(),
  runtimeReady: z.boolean(),
  providerId: SafeIdSchema,
})
export type AiModelCatalogEntry = z.infer<typeof AiModelCatalogEntrySchema>

export const AiBackendOptionSchema = z.looseObject({
  id: AiProviderBackendIdSchema,
  label: SafePublicTextSchema.max(80),
  defaultLabel: SafePublicTextSchema.max(80),
  customLabel: z
    .string()
    .max(80)
    .refine((v) => !containsLocalFilesystemPath(v), {
      message: "customLabel must not contain local filesystem paths.",
    }),
  available: z.boolean(),
  supportsPrompts: z.boolean().default(false),
  licenseBoundary: SafePublicTextSchema.max(128).optional(),
})
export type AiBackendOption = z.infer<typeof AiBackendOptionSchema>

export const AiProviderDescriptorSchema = z.looseObject({
  id: SafeIdSchema,
  kind: z.enum(["uv-python", "http", "external-cli", "interactive-prompt"]),
  displayName: SafePublicTextSchema.max(80),
  available: z.boolean(),
  supportsPrompts: z.boolean(),
  bundled: z.boolean(),
  licenseBoundary: SafePublicTextSchema.max(128),
  supportedBackends: z.array(AiProviderBackendIdSchema),
  note: SafePublicTextSchema.max(256).optional(),
})
export type AiProviderDescriptor = z.infer<typeof AiProviderDescriptorSchema>

export const AiRuntimeSummarySchema = z.looseObject({
  torchInstalled: z.boolean(),
  totalsegmentatorInstalled: z.boolean(),
  cudaAvailable: z.boolean(),
  gpuName: SafePublicTextSchema.max(128).nullable(),
  freeVramMb: z.number().int().nonnegative().nullable(),
  totalVramMb: z.number().int().nonnegative().nullable(),
  gpuConcurrencyLimit: z.number().int().min(1).max(MAX_AI_GPU_CONCURRENCY),
  activeGpuJobs: z.number().int().nonnegative(),
  queuedGpuJobs: z.number().int().nonnegative(),
  installAiHint: SafePublicTextSchema.max(256),
})
export type AiRuntimeSummary = z.infer<typeof AiRuntimeSummarySchema>

// --- Core Operation 1: ai.listModels ---

export const AiListModelsInputSchema = z.looseObject({
  configKey: SafeIdSchema.optional()
    .default(DEFAULT_AI_CONFIG_KEY)
    .describe("Optional workspace AI config profile key (default 'default')."),
  includeDisabled: z
    .boolean()
    .optional()
    .default(true)
    .describe("Whether to include disabled model presets in the returned catalog."),
})
export type AiListModelsInput = z.infer<typeof AiListModelsInputSchema>

export const AiListModelsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  config: AiModelConfigSchema,
  runtime: AiRuntimeSummarySchema,
  backends: z.array(AiBackendOptionSchema),
  providers: z.array(AiProviderDescriptorSchema),
  models: z.array(AiModelCatalogEntrySchema),
})
export type AiListModelsOutput = z.infer<typeof AiListModelsOutputSchema>

// --- Core Operation 2: ai.configureModels ---

export const AiModelPresetPatchSchema = z.looseObject({
  displayName: z
    .string()
    .max(80)
    .refine((v) => !containsLocalFilesystemPath(v), {
      message: "Model displayName must not contain local filesystem paths.",
    })
    .optional(),
  enabled: z.boolean().optional(),
  note: z
    .string()
    .max(200)
    .refine((v) => !containsLocalFilesystemPath(v), {
      message: "Model note must not contain local filesystem paths.",
    })
    .optional(),
})
export type AiModelPresetPatch = z.infer<typeof AiModelPresetPatchSchema>

export const AiConfigureModelsInputSchema = z.looseObject({
  configKey: SafeIdSchema.optional()
    .default(DEFAULT_AI_CONFIG_KEY)
    .describe("Workspace AI config profile key (default 'default')."),
  defaultModelId: SafeIdSchema.optional().describe(
    "Default model ID selected for new segmentation runs.",
  ),
  backend: AiProviderBackendIdSchema.optional().describe(
    "Default inference provider backend ('totalsegmentator' | 'heuristic-smoke' | 'http' | 'external-cli' | 'interactive-prompt').",
  ),
  device: AiComputeDeviceSchema.optional().describe(
    "Default compute device ('auto' | 'gpu' | 'cpu').",
  ),
  gpuConcurrencyLimit: z
    .number()
    .int()
    .min(1)
    .max(MAX_AI_GPU_CONCURRENCY)
    .optional()
    .describe("Maximum concurrent GPU inference jobs (1..4, default 1)."),
  autoReconstruct3d: z
    .boolean()
    .optional()
    .describe("Whether to automatically reconstruct formal 3D VTK surfaces after segmentation."),
  modelEndpoint: SafeAiModelEndpointSchema.optional().describe(
    "Optional remote HTTP(S) inference endpoint URL (zero local paths).",
  ),
  modelPresets: z
    .record(SafeIdSchema, AiModelPresetPatchSchema.nullable())
    .optional()
    .describe("Hospital/institution display names, enable flags, and notes keyed by model ID."),
  backendLabels: z
    .record(
      SafeIdSchema,
      z
        .string()
        .max(80)
        .refine((v) => !containsLocalFilesystemPath(v), {
          message: "Backend label must not contain local filesystem paths.",
        })
        .nullable(),
    )
    .optional()
    .describe("Optional custom display labels for inference backends."),
})
export type AiConfigureModelsInput = z.infer<typeof AiConfigureModelsInputSchema>

export const AiConfigureModelsOutputSchema = AiListModelsOutputSchema
export type AiConfigureModelsOutput = z.infer<
  typeof AiConfigureModelsOutputSchema
>

// --- Core Operation 3: ai.prepareWeights ---

export const AiPrepareWeightsInputSchema = z.looseObject({
  modelId: SafePublicTextSchema.max(128).describe(
    "Model ID (or configured display alias) whose required dataset weights should be prepared and verified.",
  ),
  verifyOnly: z
    .boolean()
    .optional()
    .default(false)
    .describe("If true, verify existing local weights and SHA-256 digests without downloading."),
  configKey: SafeIdSchema.optional().default(DEFAULT_AI_CONFIG_KEY),
})
export type AiPrepareWeightsInput = z.infer<typeof AiPrepareWeightsInputSchema>

export const AiPrepareWeightsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  modelId: SafeIdSchema,
  displayName: SafePublicTextSchema.max(128),
  ready: z.boolean(),
  verifiedAt: z.iso.datetime(),
  weightsSha256: Sha256HexSchema.nullable(),
  datasets: z.array(AiDatasetWeightCheckSchema),
})
export type AiPrepareWeightsOutput = z.infer<
  typeof AiPrepareWeightsOutputSchema
>

// --- Core Operation 4: ai.runSegmentation ---

export const AiRunSegmentationInputSchema = z
  .looseObject({
    volume: ArtifactRefSchema.describe(
      "Pinned source volume artifact reference ({ id, revision }) to segment.",
    ),
    modelId: SafePublicTextSchema.max(128).describe(
      "Specialized AI model ID or configured alias (e.g. 'liver_vessels', 'liver_lesions', 'liver_fast', 'liver_segments', 'lung_nodules', 'total_fast').",
    ),
    backend: AiProviderBackendIdSchema.optional().describe(
      "Optional backend override; defaults to workspace ai_model_configs.backend.",
    ),
    device: AiComputeDeviceSchema.optional().describe(
      "Optional compute device override ('auto' | 'gpu' | 'cpu').",
    ),
    fallbackToCpu: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "If true and CUDA OOM occurs on GPU, automatically retry once on CPU instead of failing with LIMIT_EXCEEDED.",
      ),
    resultMode: AiSegmentationResultModeSchema.optional()
      .default("derived-segmentation-set")
      .describe(
        "How inference masks are published through Core algorithm.submitResult: 'derived-segmentation-set' (multi-segment atomic, default), 'derived-segmentation' (single segment), or 'local-mask-draft' (update open draft).",
      ),
    draftId: SafeIdSchema.optional().describe(
      "Target open draftId (required when resultMode is 'local-mask-draft').",
    ),
    expectedHead: ArtifactRefSchema.optional().describe(
      "Expected open draft head ({ id, revision }) for CAS-safe 'local-mask-draft' updates.",
    ),
    targetSegmentId: SafeIdSchema.optional().describe(
      "Optional target segmentId (required for 'local-mask-draft'; selects one segment for 'derived-segmentation').",
    ),
    authorizedRoiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Optional half-open voxel ROI [x0, x1, y0, y1, z0, z1] bounding allowed predictions.",
    ),
    prompts: z
      .array(AiPromptItemSchema)
      .max(128)
      .optional()
      .describe(
        "Optional positive/negative patient-LPS prompts (point/box/scribble) for interactive prompt models.",
      ),
    autoReconstruct3d: z
      .boolean()
      .optional()
      .describe(
        "Whether to automatically reconstruct formal VTK 3D surfaces for non-empty predicted segments.",
      ),
    runId: SafeIdSchema.optional().describe(
      "Optional active ResearchRun ID to link this AI inference step and outputs.",
    ),
    name: SafePublicTextSchema.max(128)
      .optional()
      .describe("Optional human-readable display name for the published candidate segmentation."),
    configKey: SafeIdSchema.optional().default(DEFAULT_AI_CONFIG_KEY),
  })
  .superRefine((val, ctx) => {
    if (val.resultMode === "local-mask-draft") {
      if (!val.draftId) {
        ctx.addIssue({
          code: "custom",
          path: ["draftId"],
          message: 'draftId is required when resultMode is "local-mask-draft".',
        })
      }
      if (!val.expectedHead) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedHead"],
          message:
            'expectedHead is required when resultMode is "local-mask-draft".',
        })
      }
      if (!val.targetSegmentId) {
        ctx.addIssue({
          code: "custom",
          path: ["targetSegmentId"],
          message:
            'targetSegmentId is required when resultMode is "local-mask-draft".',
        })
      }
    }
  })
export type AiRunSegmentationInput = z.infer<
  typeof AiRunSegmentationInputSchema
>

export const AiRunSegmentationOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  volume: ArtifactRefSchema,
  modelId: SafeIdSchema,
  displayName: SafePublicTextSchema.max(128),
  backend: AiProviderBackendIdSchema,
  providerId: SafeIdSchema,
  deviceUsed: SafePublicTextSchema.max(64),
  fellBackToCpu: z.boolean(),
  durationMs: z.number().finite().nonnegative(),
  resultMode: AiSegmentationResultModeSchema,
  predictionStatus: AlgorithmPredictionStatusSchema,
  segmentation: ArtifactRefSchema,
  draftId: SafeIdSchema.nullable(),
  submitJobId: SafeIdSchema.nullable(),
  segmentCount: z.number().int().nonnegative(),
  nonEmptySegmentCount: z.number().int().nonnegative(),
  emptySegmentCount: z.number().int().nonnegative(),
  segments: z.array(CoreMeasuredSegmentSummarySchema),
  surfaceRefs: z.array(ArtifactRefSchema),
  runId: SafeIdSchema.nullable(),
})
export type AiRunSegmentationOutput = z.infer<
  typeof AiRunSegmentationOutputSchema
>
